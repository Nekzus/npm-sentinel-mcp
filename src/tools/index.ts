import type {
	CallToolResult,
	McpServer,
	ResourceLink,
	ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
	defaultStderrLogger,
	type ExecutionContext,
	extractTraceId,
	type HandlerExecutionOptions,
} from '../core/context.js';
import { parsePackageInput } from '../handlers/common.js';
import {
	handleNpmAlternatives,
	handleNpmChangelogAnalysis,
	handleNpmCompare,
	handleNpmDeprecated,
	handleNpmDeps,
	handleNpmLatest,
	handleNpmLicenseCompatibility,
	handleNpmMaintainers,
	handleNpmMaintenance,
	handleNpmPackageReadme,
	handleNpmQuality,
	handleNpmRepoStats,
	handleNpmScore,
	handleNpmSearch,
	handleNpmSize,
	handleNpmTrends,
	handleNpmTypes,
	handleNpmVersions,
	handleNpmVulnerabilities,
} from '../handlers/index.js';
import { NPM_METRICS_ICON, NPM_REGISTRY_ICON, NPM_SECURITY_ICON } from '../icons.js';
import { isValidNpmPackageName, PackageListSchema, SearchQuerySchema } from '../schemas.js';

// Helper schemas for structured outputs (MCP v2)
const BatchItemResultSchema = z.object({
	packageInput: z.string().optional(),
	packageName: z.string().optional(),
	package: z.string().optional(),
	versionQueried: z.string().optional(),
	versionFetched: z.union([z.string().describe('Resolved package version'), z.null()]).optional(),
	isDependency: z.boolean().optional(),
	status: z.string().optional(),
	error: z
		.union([z.string().describe('Error message if the operation failed'), z.null()])
		.optional(),
	data: z.json().nullable().optional(),
	vulnerabilities: z.array(z.json()).optional(),
	count: z.number().optional(),
	message: z.string().optional(),
});

const BatchResultOutputSchema = z.object({
	queryPackages: z.array(z.string()).optional(),
	query: z.record(z.string(), z.json()).optional(),
	results: z.array(BatchItemResultSchema).optional(),
	summary: z.union([z.string(), z.record(z.string(), z.json())]).optional(),
	message: z.string().optional(),
});

const SearchResultOutputSchema = z.object({
	query: z.string().optional(),
	limitUsed: z.number().optional(),
	totalResults: z.number().optional(),
	resultsCount: z.number().optional(),
	results: z.array(z.record(z.string(), z.json())).optional(),
	message: z.string().optional(),
});

const CompareResultOutputSchema = z.object({
	queryPackages: z.array(z.string()).optional(),
	results: z.array(BatchItemResultSchema).optional(),
	message: z.string().optional(),
});

const LicenseCompatibilityResultOutputSchema = z.object({
	queryPackages: z.array(z.string()).optional(),
	packagesAnalyzed: z.array(z.string()).optional(),
	results: z.array(BatchItemResultSchema).optional(),
	analysis: z.record(z.string(), z.json()).optional(),
	compatibility: z.record(z.string(), z.json()).optional(),
	licenseDetails: z.array(z.record(z.string(), z.json())).optional(),
	message: z.string().optional(),
});

export async function withStructuredOutput(
	handlerPromise: Promise<CallToolResult>,
): Promise<CallToolResult> {
	const res = await handlerPromise;
	try {
		const text = (res.content[0] as { type: string; text?: string })?.text;
		if (text && (text.startsWith('{') || text.startsWith('['))) {
			const parsed = JSON.parse(text);
			return {
				...res,
				structuredContent: parsed,
			};
		}
	} catch {}
	return res;
}

type PackageResourceKind = 'readme' | 'deps' | 'manifest' | 'security';

const RESOURCE_LINK_DESCRIPTIONS: Record<PackageResourceKind, (pkgLabel: string) => string> = {
	readme: (pkgLabel) => `README resource for npm package ${pkgLabel}`,
	deps: (pkgLabel) => `Dependency graph resource for npm package ${pkgLabel}`,
	manifest: (pkgLabel) =>
		`Consolidated manifest and TypeScript types resource for npm package ${pkgLabel}`,
	security: (pkgLabel) =>
		`Consolidated security posture resource (OSV, deprecation, Scorecard) for npm package ${pkgLabel}`,
};

function extractErroredPackageKeys(result: CallToolResult): Set<string> {
	const errored = new Set<string>();
	const structured = result.structuredContent as {
		results?: Array<{
			packageInput?: unknown;
			packageName?: unknown;
			package?: unknown;
			status?: unknown;
		}>;
	} | null;
	if (!structured || !Array.isArray(structured.results)) {
		return errored;
	}
	for (const item of structured.results) {
		if (item?.status !== 'error') continue;
		for (const candidate of [item.packageInput, item.package, item.packageName]) {
			if (typeof candidate === 'string' && candidate.trim().length > 0) {
				errored.add(candidate.trim());
			}
		}
	}
	return errored;
}

function appendResourceLinks(
	result: CallToolResult,
	packages: string[],
	kind: PackageResourceKind,
): CallToolResult {
	if (result.isError) return result;
	const erroredKeys = extractErroredPackageKeys(result);
	const links = buildResourceLinks(packages, kind, erroredKeys);
	return links.length > 0 ? { ...result, content: [...result.content, ...links] } : result;
}

function buildResourceLinks(
	packages: string[],
	kind: PackageResourceKind,
	erroredKeys: Set<string> = new Set(),
): ResourceLink[] {
	const seen = new Set<string>();
	const links: ResourceLink[] = [];

	for (const rawInput of packages) {
		if (typeof rawInput !== 'string') continue;
		const trimmed = rawInput.trim();
		if (trimmed.length === 0) continue;

		const parsed = parsePackageInput(trimmed);
		if (!isValidNpmPackageName(parsed.name)) continue;

		const atIdx = trimmed.lastIndexOf('@');
		const explicitVersion = atIdx > 0 ? trimmed.slice(atIdx + 1).trim() : '';
		const hasExplicitVersion = explicitVersion.length > 0 && !/[\s\0/?#]/.test(explicitVersion);
		const resourceKey = hasExplicitVersion ? `${parsed.name}@${explicitVersion}` : parsed.name;

		if (erroredKeys.has(trimmed) || erroredKeys.has(resourceKey)) continue;
		if (seen.has(resourceKey)) continue;
		seen.add(resourceKey);

		const normalizedLinkName = `${resourceKey.replace(/^@/, '').replaceAll('/', '-')}-${kind}`;

		links.push({
			type: 'resource_link',
			uri: `npm://package/${encodeURIComponent(resourceKey)}/${kind}`,
			name: normalizedLinkName,
			mimeType: kind === 'readme' ? 'text/markdown' : 'application/json',
			description: RESOURCE_LINK_DESCRIPTIONS[kind](resourceKey),
		});
	}

	return links;
}

function createInvocationOptions(
	toolName: string,
	detail: string,
	ctx: ServerContext | undefined,
	execContext?: ExecutionContext,
): HandlerExecutionOptions {
	const logger = execContext?.logger ?? defaultStderrLogger;
	const traceId = extractTraceId(ctx);
	logger.info(`Executing ${toolName}: ${detail}`, traceId ? { traceId } : undefined);

	const progressToken = ctx?.mcpReq?._meta?.progressToken;
	const notify = ctx?.mcpReq?.notify;

	return {
		signal: ctx?.mcpReq?.signal,
		npmRegistryUrl: execContext?.npmRegistryUrl,
		cache: execContext?.cache,
		logger,
		onProgress:
			progressToken !== undefined && typeof notify === 'function'
				? async (progress, total, message) => {
						try {
							await notify({
								method: 'notifications/progress',
								params: {
									progressToken,
									progress,
									total,
									...(message ? { message } : {}),
								},
							});
						} catch {
							// Ignorar fallos de notificación si el transporte se cerró
						}
					}
				: undefined,
	};
}

export function registerAllTools(server: McpServer, execContext?: ExecutionContext): void {
	server.registerTool(
		'npmVersions',
		{
			description: 'Get all available versions of an NPM package',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to get versions for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_REGISTRY_ICON,
			annotations: {
				title: 'Get All Package Versions',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmVersions',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			return await withStructuredOutput(handleNpmVersions(args, opts));
		},
	);

	server.registerTool(
		'npmLatest',
		{
			description: 'Get the latest version and changelog of an NPM package',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to get latest versions for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_REGISTRY_ICON,
			annotations: {
				title: 'Get Latest Package Information',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions('npmLatest', args.packages.join(', '), ctx, execContext);
			const result = await withStructuredOutput(handleNpmLatest(args, opts));
			return appendResourceLinks(result, args.packages, 'manifest');
		},
	);

	server.registerTool(
		'npmDeps',
		{
			description: 'Analyze dependencies and devDependencies of an NPM package',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to analyze dependencies for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
				includeFullContent: z
					.boolean()
					.optional()
					.describe(
						'Include transitiveGraph inline in response (default: true). Set false to keep payload compact and use the returned resource_link.',
					),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_REGISTRY_ICON,
			annotations: {
				title: 'Get Package Dependencies',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions('npmDeps', args.packages.join(', '), ctx, execContext);
			const result = await withStructuredOutput(handleNpmDeps(args, opts));
			return appendResourceLinks(result, args.packages, 'deps');
		},
	);

	server.registerTool(
		'npmTypes',
		{
			description: 'Check TypeScript types availability and version for a package',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to check types for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_REGISTRY_ICON,
			annotations: {
				title: 'Check TypeScript Type Availability',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions('npmTypes', args.packages.join(', '), ctx, execContext);
			return await withStructuredOutput(handleNpmTypes(args, opts));
		},
	);

	server.registerTool(
		'npmSize',
		{
			description: 'Get package size information including dependencies and bundle size',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to get size information for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_METRICS_ICON,
			annotations: {
				title: 'Get Package Size (Bundlephobia)',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions('npmSize', args.packages.join(', '), ctx, execContext);
			return await withStructuredOutput(handleNpmSize(args, opts));
		},
	);

	server.registerTool(
		'npmVulnerabilities',
		{
			description: 'Check for known vulnerabilities in packages',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to check for vulnerabilities'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_SECURITY_ICON,
			annotations: {
				title: 'Check Package Vulnerabilities (OSV.dev)',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: false,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmVulnerabilities',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			const result = await withStructuredOutput(handleNpmVulnerabilities(args, opts));
			return appendResourceLinks(result, args.packages, 'security');
		},
	);

	server.registerTool(
		'npmTrends',
		{
			description: 'Get download trends and popularity metrics for packages',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to get trends for'),
				period: z
					.enum(['last-week', 'last-month', 'last-year'])
					.describe('Time period for trends. Options: "last-week", "last-month", "last-year"')
					.optional()
					.default('last-month'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_METRICS_ICON,
			annotations: {
				title: 'Get NPM Package Download Trends',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions('npmTrends', args.packages.join(', '), ctx, execContext);
			return await withStructuredOutput(handleNpmTrends(args, opts));
		},
	);

	server.registerTool(
		'npmCompare',
		{
			description: 'Compare multiple NPM packages based on various metrics',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to compare'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: CompareResultOutputSchema,
			icons: NPM_METRICS_ICON,
			annotations: {
				title: 'Compare NPM Packages',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmCompare',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			return await withStructuredOutput(handleNpmCompare(args, opts));
		},
	);

	server.registerTool(
		'npmMaintainers',
		{
			description: 'Get maintainers information for NPM packages',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to get maintainers for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_METRICS_ICON,
			annotations: {
				title: 'Get NPM Package Maintainers',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmMaintainers',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			return await withStructuredOutput(handleNpmMaintainers(args, opts));
		},
	);

	server.registerTool(
		'npmScore',
		{
			description:
				'Get consolidated package score based on quality, maintenance, and popularity metrics',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to get scores for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_METRICS_ICON,
			annotations: {
				title: 'Get NPM Package Score (NPMS.io)',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions('npmScore', args.packages.join(', '), ctx, execContext);
			return await withStructuredOutput(handleNpmScore(args, opts));
		},
	);

	server.registerTool(
		'npmPackageReadme',
		{
			description: 'Get the README content for NPM packages',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to get READMEs for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
				includeFullContent: z
					.boolean()
					.optional()
					.describe(
						'Include full README body inline in response (default: true). Set false to keep payload compact and use the returned resource_link.',
					),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_REGISTRY_ICON,
			annotations: {
				title: 'Get NPM Package README',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmPackageReadme',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			const result = await withStructuredOutput(handleNpmPackageReadme(args, opts));
			return appendResourceLinks(result, args.packages, 'readme');
		},
	);

	server.registerTool(
		'npmSearch',
		{
			description: 'Search for NPM packages with optional limit',
			inputSchema: z.object({
				query: SearchQuerySchema.describe('Search query for packages'),
				limit: z
					.number()
					.min(1)
					.max(50)
					.optional()
					.describe('Maximum number of results to return (default: 10)'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: SearchResultOutputSchema,
			icons: NPM_REGISTRY_ICON,
			annotations: {
				title: 'Search NPM Packages',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: false,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions('npmSearch', `"${args.query}"`, ctx, execContext);
			return await withStructuredOutput(handleNpmSearch(args, opts));
		},
	);

	server.registerTool(
		'npmLicenseCompatibility',
		{
			description: 'Check license compatibility between multiple packages',
			inputSchema: z.object({
				packages: PackageListSchema.describe(
					'List of package names to check for license compatibility',
				),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: LicenseCompatibilityResultOutputSchema,
			icons: NPM_REGISTRY_ICON,
			annotations: {
				title: 'Check NPM License Compatibility',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmLicenseCompatibility',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			return await withStructuredOutput(handleNpmLicenseCompatibility(args, opts));
		},
	);

	server.registerTool(
		'npmRepoStats',
		{
			description: 'Get repository statistics for NPM packages',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to get repository stats for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_SECURITY_ICON,
			annotations: {
				title: 'Get NPM Package Repository Stats (GitHub)',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmRepoStats',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			const result = await withStructuredOutput(handleNpmRepoStats(args, opts));
			return appendResourceLinks(result, args.packages, 'security');
		},
	);

	server.registerTool(
		'npmDeprecated',
		{
			description: 'Check if packages are deprecated',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to check for deprecation'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_SECURITY_ICON,
			annotations: {
				title: 'Check NPM Package Deprecation Status',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmDeprecated',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			return await withStructuredOutput(handleNpmDeprecated(args, opts));
		},
	);

	server.registerTool(
		'npmChangelogAnalysis',
		{
			description: 'Analyze changelog and release history of packages',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to analyze changelogs for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_SECURITY_ICON,
			annotations: {
				title: 'Analyze NPM Package Changelog (GitHub)',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmChangelogAnalysis',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			return await withStructuredOutput(handleNpmChangelogAnalysis(args, opts));
		},
	);

	server.registerTool(
		'npmAlternatives',
		{
			description: 'Find alternative packages with similar functionality',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to find alternatives for'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_SECURITY_ICON,
			annotations: {
				title: 'Find NPM Package Alternatives',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: false,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmAlternatives',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			return await withStructuredOutput(handleNpmAlternatives(args, opts));
		},
	);

	server.registerTool(
		'npmQuality',
		{
			description: 'Analyze package quality metrics',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to analyze'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_METRICS_ICON,
			annotations: {
				title: 'Analyze NPM Package Quality (NPMS.io)',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmQuality',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			return await withStructuredOutput(handleNpmQuality(args, opts));
		},
	);

	server.registerTool(
		'npmMaintenance',
		{
			description: 'Analyze package maintenance metrics',
			inputSchema: z.object({
				packages: PackageListSchema.describe('List of package names to analyze'),
				ignoreCache: z.boolean().optional().describe('Force a fresh lookup, ignoring the cache'),
			}),
			outputSchema: BatchResultOutputSchema,
			icons: NPM_METRICS_ICON,
			annotations: {
				title: 'Analyze NPM Package Maintenance (NPMS.io)',
				readOnlyHint: true,
				openWorldHint: true,
				idempotentHint: true,
			},
		},
		async (args, ctx) => {
			const opts = createInvocationOptions(
				'npmMaintenance',
				args.packages.join(', '),
				ctx,
				execContext,
			);
			return await withStructuredOutput(handleNpmMaintenance(args, opts));
		},
	);
}
