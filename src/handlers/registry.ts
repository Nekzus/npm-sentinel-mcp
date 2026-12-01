import type { CallToolResult } from '@modelcontextprotocol/server';
import { CACHE_TTL_LONG, CACHE_TTL_MEDIUM } from '../cache.js';
import { buildRegistryCacheKey } from '../core/context.js';
import {
	isNpmPackageInfo,
	isNpmPackageVersionData,
	isValidNpmPackageName,
	NpmSearchResultSchema,
} from '../schemas.js';
import { fetchWithRetry } from '../utils/fetch-retry.js';
import {
	extractAuthorString,
	extractBugsUrl,
	extractLicenseString,
	extractRepositoryUrl,
	extractTypesPath,
} from '../utils/normalize-package.js';
import { resolvePackageVersion } from '../utils/version-resolver.js';
import {
	createEmptyArrayErrorResponse,
	type HandlerExecutionOptions,
	isAbortError,
	parsePackageInput,
	type ResolvedHandlerContext,
	resolveHandlerContext,
	resolveVersionIfShorthand,
	runBatchWithProgress,
	throwIfAborted,
	wrapUntrustedContent,
} from './common.js';

export async function handleNpmVersions(
	args: {
		packages: string[];
		ignoreCache?: boolean;
	},
	options?: HandlerExecutionOptions,
): Promise<CallToolResult> {
	const ctx = resolveHandlerContext(options);
	try {
		throwIfAborted(ctx.signal);
		const packagesToProcess = args.packages || [];
		if (packagesToProcess.length === 0) {
			return createEmptyArrayErrorResponse('npmVersions');
		}

		const processedResults = await runBatchWithProgress(
			packagesToProcess,
			async (pkgInput) => {
				let name = '';

				if (typeof pkgInput === 'string') {
					name = parsePackageInput(pkgInput).name;
				} else {
					return {
						packageInput: JSON.stringify(pkgInput),
						packageName: 'unknown_package_input',
						status: 'error',
						error: 'Invalid package input type',
						data: null,
						message: 'Package input was not a string.',
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'error',
						error: 'Invalid package name format',
						data: null,
						message: `The package name "${name}" is invalid/malformed.`,
					};
				}

				if (!name) {
					return {
						packageInput: pkgInput,
						packageName: 'empty_package_name',
						status: 'error',
						error: 'Empty package name derived from input',
						data: null,
						message: 'Package name could not be determined from input.',
					};
				}

				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmVersions', name);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success_cache',
						error: null,
						data: cachedData,
						message: `Successfully fetched versions for ${name} from cache.`,
					};
				}
				try {
					const response = await fetchWithRetry(`${ctx.registryUrl}/${encodeURIComponent(name)}`, {
						headers: { Accept: 'application/vnd.npm.install-v1+json' },
						signal: ctx.signal,
					});

					if (!response.ok) {
						return {
							packageInput: pkgInput,
							packageName: name,
							status: 'error',
							error: `Failed to fetch package info: ${response.status} ${response.statusText}`,
							data: null,
							message: `Could not retrieve information for package ${name}.`,
						};
					}

					const data = (await response.json()) as Record<string, any>;
					if (!data || typeof data !== 'object' || (!data.versions && !data['dist-tags'])) {
						return {
							packageInput: pkgInput,
							packageName: name,
							status: 'error',
							error: 'Invalid package info format received from registry',
							data: null,
							message: `Received malformed data for package ${name}.`,
						};
					}

					const allVersions = Object.keys(data.versions || {});
					const tags = (data['dist-tags'] as Record<string, string>) || {};
					const latestVersionTag =
						tags.latest || (allVersions.length > 0 ? allVersions[allVersions.length - 1] : null);

					const resultData = {
						allVersions,
						tags,
						latestVersionTag,
					};

					await ctx.cache.set(cacheKey, resultData, CACHE_TTL_MEDIUM);

					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success',
						error: null,
						data: resultData,
						message: `Successfully fetched versions for ${name}.`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'error',
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while processing ${name}.`,
					};
				}
			},
			ctx,
			'npmVersions',
		);

		const responseJson = JSON.stringify({ results: processedResults }, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				results: [],
				error: `General error fetching versions: ${error instanceof Error ? error.message : 'Unknown error'}`,
			},
			null,
			2,
		);
		return {
			content: [{ type: 'text', text: errorResponse }],
			isError: true,
		};
	}
}

export async function handleNpmLatest(
	args: {
		packages: string[];
		ignoreCache?: boolean;
	},
	options?: HandlerExecutionOptions,
): Promise<CallToolResult> {
	const ctx = resolveHandlerContext(options);
	try {
		throwIfAborted(ctx.signal);
		const packagesToProcess = args.packages || [];
		if (packagesToProcess.length === 0) {
			return createEmptyArrayErrorResponse('npmLatest');
		}

		const processedResults = await runBatchWithProgress(
			packagesToProcess,
			async (pkgInput) => {
				let name = '';
				let versionTag = 'latest';

				if (typeof pkgInput === 'string') {
					const parsed = parsePackageInput(pkgInput);
					name = parsed.name;
					versionTag = parsed.version;
				} else {
					return {
						packageInput: JSON.stringify(pkgInput),
						packageName: 'unknown_package_input',
						versionQueried: versionTag,
						status: 'error',
						error: 'Invalid package input type',
						data: null,
						message: 'Package input was not a string.',
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						status: 'error',
						error: 'Invalid package name format',
						data: null,
						message: `The package name "${name}" is invalid/malformed.`,
					};
				}

				if (!name) {
					return {
						packageInput: pkgInput,
						packageName: 'empty_package_name',
						versionQueried: versionTag,
						status: 'error',
						error: 'Empty package name derived from input',
						data: null,
						message: 'Package name could not be determined from input.',
					};
				}

				const cacheKey = buildRegistryCacheKey(
					ctx.registryUrl,
					'handleNpmLatest',
					name,
					versionTag,
				);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						status: 'success_cache',
						error: null,
						data: cachedData,
						message: `Successfully fetched details for ${name}@${versionTag} from cache.`,
					};
				}

				try {
					const resolvedVersion = await resolveVersionIfShorthand(name, versionTag, ctx);
					const response = await fetchWithRetry(
						`${ctx.registryUrl}/${encodeURIComponent(name)}/${encodeURIComponent(resolvedVersion)}`,
						{ signal: ctx.signal },
					);

					if (!response.ok) {
						let errorMsg = `Failed to fetch package version: ${response.status} ${response.statusText}`;
						if (response.status === 404) {
							errorMsg = `Package ${name}@${versionTag} not found.`;
						}
						return {
							packageInput: pkgInput,
							packageName: name,
							versionQueried: versionTag,
							status: 'error',
							error: errorMsg,
							data: null,
							message: `Could not retrieve version ${versionTag} for package ${name}.`,
						};
					}

					const data = await response.json();

					if (!isNpmPackageVersionData(data)) {
						return {
							packageInput: pkgInput,
							packageName: name,
							versionQueried: versionTag,
							status: 'error',
							error: 'Invalid package data format received for version',
							data: null,
							message: `Received malformed data for ${name}@${versionTag}.`,
						};
					}

					const versionData = {
						name: data.name,
						version: data.version,
						description: data.description || null,
						author: extractAuthorString(data.author),
						license: extractLicenseString(data.license),
						homepage: data.homepage || null,
						repositoryUrl: extractRepositoryUrl(data.repository),
						bugsUrl: extractBugsUrl(data.bugs),
						dependenciesCount: Object.keys(data.dependencies || {}).length,
						devDependenciesCount: Object.keys(data.devDependencies || {}).length,
						peerDependenciesCount: Object.keys(data.peerDependencies || {}).length,
						dist: data.dist || null,
						types: extractTypesPath(data),
					};

					await ctx.cache.set(cacheKey, versionData, CACHE_TTL_MEDIUM);

					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						status: 'success',
						error: null,
						data: versionData,
						message: `Successfully fetched details for ${data.name}@${data.version}.`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						status: 'error',
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while processing ${pkgInput}.`,
					};
				}
			},
			ctx,
			'npmLatest',
		);

		const responseJson = JSON.stringify({ results: processedResults }, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				results: [],
				error: `General error fetching latest package information: ${error instanceof Error ? error.message : 'Unknown error'}`,
			},
			null,
			2,
		);
		return {
			content: [{ type: 'text', text: errorResponse }],
			isError: true,
		};
	}
}

export async function fetchReadmeFromCDN(
	packageName: string,
	version: string,
	options?: HandlerExecutionOptions | ResolvedHandlerContext,
): Promise<string | null> {
	const signal = options && 'signal' in options ? options.signal : undefined;
	const cdnUrls = [
		`https://cdn.jsdelivr.net/npm/${encodeURIComponent(packageName)}@${encodeURIComponent(version)}/README.md`,
		`https://unpkg.com/${encodeURIComponent(packageName)}@${encodeURIComponent(version)}/README.md`,
	];

	for (const cdnUrl of cdnUrls) {
		throwIfAborted(signal);
		try {
			const response = await fetchWithRetry(
				cdnUrl,
				{ headers: { Accept: 'text/plain' }, signal },
				{ maxRetries: 1, skipThrottle: true },
			);

			if (response.ok) {
				const text = await response.text();
				if (text && text.length > 10) {
					return text;
				}
			}
		} catch (error) {
			if (isAbortError(error, signal)) throw error;
		}
	}
	return null;
}

export async function handleNpmPackageReadme(
	args: {
		packages: string[];
		ignoreCache?: boolean;
		includeFullContent?: boolean;
	},
	options?: HandlerExecutionOptions,
): Promise<CallToolResult> {
	const ctx = resolveHandlerContext(options);
	const includeFullContent = args.includeFullContent ?? true;
	try {
		throwIfAborted(ctx.signal);
		const packagesToProcess = args.packages || [];
		if (packagesToProcess.length === 0) {
			throw new Error('No package names provided to fetch READMEs.');
		}

		const processedResults = await runBatchWithProgress(
			packagesToProcess,
			async (pkgInput) => {
				let name = '';
				let versionTag: string | undefined;

				if (typeof pkgInput === 'string') {
					const parsed = parsePackageInput(pkgInput);
					name = parsed.name;
					versionTag = parsed.version;
				} else {
					return {
						packageInput: JSON.stringify(pkgInput),
						packageName: 'unknown_package_input',
						versionQueried: versionTag,
						versionFetched: null,
						status: 'error' as const,
						error: 'Invalid package input type',
						data: null,
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						versionFetched: null,
						status: 'error' as const,
						error: 'Invalid package name format',
						data: null,
						message: `The package name "${name}" is invalid/malformed.`,
					};
				}

				if (!name) {
					return {
						packageInput: pkgInput,
						packageName: 'empty_package_name',
						versionQueried: versionTag,
						versionFetched: null,
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
					};
				}

				const resourceUri = `npm://package/${encodeURIComponent(name)}/readme`;
				const cacheKey = buildRegistryCacheKey(
					ctx.registryUrl,
					'handleNpmPackageReadme',
					name,
					versionTag,
				);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						versionFetched: cachedData.versionFetched,
						status: 'success_cache' as const,
						error: null,
						data: includeFullContent
							? {
									readme: cachedData.readme,
									hasReadme: cachedData.hasReadme,
									readmeSource: cachedData.readmeSource,
								}
							: {
									readme: null,
									hasReadme: cachedData.hasReadme,
									readmeSource: cachedData.readmeSource,
									contentOmitted: true,
									resourceUri,
								},
						message: `README for ${name}@${cachedData.versionFetched} from cache.`,
					};
				}

				try {
					const response = await fetchWithRetry(`${ctx.registryUrl}/${encodeURIComponent(name)}`, {
						signal: ctx.signal,
					});
					if (!response.ok) {
						let errorMsg = `Failed to fetch package info: ${response.status} ${response.statusText}`;
						if (response.status === 404) {
							errorMsg = `Package ${name} not found.`;
						}
						return {
							packageInput: pkgInput,
							packageName: name,
							versionQueried: versionTag,
							versionFetched: null,
							status: 'error' as const,
							error: errorMsg,
							data: null,
						};
					}

					const packageInfo = await response.json();
					if (!isNpmPackageInfo(packageInfo)) {
						return {
							packageInput: pkgInput,
							packageName: name,
							versionQueried: versionTag,
							versionFetched: null,
							status: 'error' as const,
							error: 'Invalid package info data received',
							data: null,
						};
					}

					const versionToUse =
						(versionTag ? resolvePackageVersion(packageInfo, versionTag) : null) || versionTag;

					if (!versionToUse || !packageInfo.versions?.[versionToUse]) {
						return {
							packageInput: pkgInput,
							packageName: name,
							versionQueried: versionTag,
							versionFetched: versionToUse || null,
							status: 'error' as const,
							error: `Version ${versionToUse || 'requested'} not found or no version data available.`,
							data: null,
						};
					}

					const versionData = packageInfo.versions[versionToUse] as Record<string, any>;
					let readmeContent =
						(versionData.readme as string | null) ||
						((packageInfo as Record<string, any>).readme as string | null) ||
						null;
					let readmeSource: 'registry' | 'cdn' | null = readmeContent ? 'registry' : null;

					if (!readmeContent && versionToUse) {
						readmeContent = await fetchReadmeFromCDN(name, versionToUse, ctx);
						if (readmeContent) {
							readmeSource = 'cdn';
						}
					}

					const hasReadme = !!readmeContent;
					const demarcatedReadme = readmeContent
						? wrapUntrustedContent(
								readmeSource || 'registry',
								name,
								'readme',
								String(readmeContent),
							)
						: null;

					const readmeResultData = {
						readme: demarcatedReadme,
						hasReadme,
						readmeSource,
						versionFetched: versionToUse,
					};

					await ctx.cache.set(cacheKey, readmeResultData, CACHE_TTL_LONG);

					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						versionFetched: versionToUse,
						status: 'success' as const,
						error: null,
						data: includeFullContent
							? { readme: demarcatedReadme, hasReadme, readmeSource }
							: {
									readme: null,
									hasReadme,
									readmeSource,
									contentOmitted: true,
									resourceUri,
								},
						message: `Successfully fetched README for ${name}@${versionToUse}.`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						versionFetched: null,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
					};
				}
			},
			ctx,
			'npmPackageReadme',
		);

		const finalResponse = {
			queryPackages: args.packages,
			results: processedResults,
			message: `README fetching status for ${args.packages.length} package(s).`,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return {
			content: [
				{
					type: 'text',
					text: responseJson,
					_meta: {
						untrustedExternalContent: true,
						sources: ['npm-registry', 'cdn'],
					},
				},
			],
			isError: false,
		};
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				queryPackages: args.packages,
				results: [],
				error: `General error fetching READMEs: ${error instanceof Error ? error.message : 'Unknown error'}`,
			},
			null,
			2,
		);
		return {
			content: [{ type: 'text', text: errorResponse }],
			isError: true,
		};
	}
}

export async function handleNpmSearch(
	args: {
		query: string;
		limit?: number;
		ignoreCache?: boolean;
	},
	options?: HandlerExecutionOptions,
): Promise<CallToolResult> {
	const ctx = resolveHandlerContext(options);
	try {
		throwIfAborted(ctx.signal);
		const query = args.query;
		const limit = args.limit || 10;
		if (limit < 1 || limit > 250) {
			throw new Error('Limit must be between 1 and 250.');
		}

		const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmSearch', query, limit);
		const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

		if (cachedData) {
			if (ctx.onProgress && !ctx.signal?.aborted) {
				try {
					await ctx.onProgress(
						1,
						1,
						`npmSearch: completed (${cachedData.resultsCount ?? 0} results, cached)`,
					);
				} catch {
					// Ignorar fallo de notificación de progreso
				}
			}
			const cachedResponseJson = JSON.stringify(cachedData, null, 2);
			return {
				content: [{ type: 'text', text: cachedResponseJson }],
				isError: false,
				message: `Search results for query '${query}' with limit ${limit} from cache.`,
			} as CallToolResult;
		}

		const response = await fetchWithRetry(
			`${ctx.registryUrl}/-/v1/search?text=${encodeURIComponent(query)}&size=${limit}`,
			{ signal: ctx.signal },
		);
		if (!response.ok) {
			throw new Error(`Failed to search packages: ${response.status} ${response.statusText}`);
		}

		const rawData = await response.json();
		const parseResult = NpmSearchResultSchema.safeParse(rawData);
		if (!parseResult.success) {
			ctx.logger.error('Invalid search results data received', {
				issues: parseResult.error.issues,
			});
			throw new Error('Invalid search results data received from NPM registry.');
		}

		const { objects, total } = parseResult.data;

		const resultsData = objects.map((result) => {
			const pkg = result.package;
			const scoreDetail = result.score.detail;
			return {
				name: pkg.name,
				version: pkg.version,
				description: pkg.description || null,
				keywords: pkg.keywords || [],
				publisher: pkg.publisher
					? { username: pkg.publisher.username, email: (pkg.publisher as any).email || null }
					: null,
				date: pkg.date || null,
				links: {
					npm: pkg.links?.npm || null,
					homepage: pkg.links?.homepage || null,
					repository: pkg.links?.repository || null,
					bugs: pkg.links?.bugs || null,
				},
				score: {
					final: result.score.final,
					detail: {
						quality: scoreDetail.quality,
						popularity: scoreDetail.popularity,
						maintenance: scoreDetail.maintenance,
					},
				},
				searchScore: result.searchScore,
			};
		});

		const finalResponse = {
			query,
			limitUsed: limit,
			totalResults: total,
			resultsCount: resultsData.length,
			results: resultsData,
			message: `Search completed. Found ${total} total packages, returning ${resultsData.length}.`,
		};

		await ctx.cache.set(cacheKey, finalResponse, CACHE_TTL_MEDIUM);

		if (ctx.onProgress && !ctx.signal?.aborted) {
			try {
				await ctx.onProgress(1, 1, `npmSearch: completed (${resultsData.length} results)`);
			} catch {
				// Ignorar fallo de notificación de progreso
			}
		}

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				query: args.query,
				limitUsed: args.limit || 10,
				totalResults: 0,
				resultsCount: 0,
				results: [],
				error: `Error searching packages: ${error instanceof Error ? error.message : 'Unknown error'}`,
			},
			null,
			2,
		);
		return {
			content: [{ type: 'text', text: errorResponse }],
			isError: true,
		};
	}
}
