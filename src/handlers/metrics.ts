import type { CallToolResult } from '@modelcontextprotocol/server';
import { CACHE_TTL_LONG, CACHE_TTL_MEDIUM, CACHE_TTL_VERY_LONG } from '../cache.js';
import { buildRegistryCacheKey } from '../core/context.js';
import {
	type BundlephobiaData,
	isBundlephobiaData,
	isNpmDownloadsData,
	isNpmPackageInfo,
	isNpmPackageVersionData,
	isValidNpmPackageName,
} from '../schemas.js';
import { fetchWithRetry } from '../utils/fetch-retry.js';
import {
	extractLicenseString,
	extractRepositoryUrl,
	extractTypesPath,
} from '../utils/normalize-package.js';
import {
	type HandlerExecutionOptions,
	isAbortError,
	isValidGitHubSlug,
	parsePackageInput,
	type ResolvedHandlerContext,
	resolveHandlerContext,
	resolveVersionIfShorthand,
	runBatchWithProgress,
	throwIfAborted,
} from './common.js';

const BUNDLEPHOBIA_TIMEOUT_MS = 8_000;
const BUNDLEPHOBIA_MAX_RETRIES = 1;

export interface DepsDevProjectData {
	starsCount: number;
	forksCount: number;
	openIssuesCount: number;
	license: string;
	description: string;
	homepage: string;
	scorecard?: {
		overallScore: number;
		checks: Array<{ name: string; score: number; reason: string }>;
	};
}

export async function fetchRepoStatsFromDepsDev(
	owner: string,
	repo: string,
	ignoreCache = false,
	options?: HandlerExecutionOptions | ResolvedHandlerContext,
): Promise<DepsDevProjectData | null> {
	const ctx = options && 'registryUrl' in options ? options : resolveHandlerContext(options);
	throwIfAborted(ctx.signal);

	const projectKey = encodeURIComponent(`github.com/${owner}/${repo}`);
	const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'depsDevProject', owner, repo);
	const cached = ignoreCache ? undefined : await ctx.cache.get<DepsDevProjectData>(cacheKey);
	if (cached) return cached;

	try {
		const response = await fetchWithRetry(
			`https://api.deps.dev/v3alpha/projects/${projectKey}`,
			{ signal: ctx.signal },
			{ maxRetries: 1 },
		);
		if (!response.ok) return null;

		const data = (await response.json()) as any;
		const result: DepsDevProjectData = {
			starsCount: data.starsCount ?? 0,
			forksCount: data.forksCount ?? 0,
			openIssuesCount: data.openIssuesCount ?? 0,
			license: data.license ?? 'unknown',
			description: data.description ?? '',
			homepage: data.homepage ?? '',
			scorecard: data.scorecard
				? {
						overallScore: data.scorecard.overallScore,
						checks: (data.scorecard.checks || []).map((c: any) => ({
							name: c.name,
							score: c.score,
							reason:
								c.reason &&
								(c.score === -1 || c.reason.toLowerCase().includes('internal error')) &&
								(c.reason.toLowerCase().includes('internal error') ||
									c.reason.toLowerCase().includes('classic branch protection rules'))
									? 'Check not evaluated due to upstream OpenSSF Scorecard API permission limits'
									: c.reason || 'No details provided',
						})),
					}
				: undefined,
		};

		await ctx.cache.set(cacheKey, result, CACHE_TTL_VERY_LONG);
		return result;
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		return null;
	}
}

export interface LocalScoreResult {
	packageName: string;
	version: string;
	description: string | null;
	analyzedAt: string;
	downloadsLastMonth: number;
	github: {
		starsCount: number;
		forksCount: number;
		subscribersCount: number;
		openIssuesCount: number;
		hasGitHubData: boolean;
	};
	score: {
		final: number;
		detail: {
			quality: number;
			popularity: number;
			maintenance: number;
		};
	};
	scorecard?: {
		overallScore: number;
		checks: Array<{ name: string; score: number; reason: string }>;
	};
}

export async function getLocalPackageMetrics(
	name: string,
	ignoreCache = false,
	options?: HandlerExecutionOptions | ResolvedHandlerContext,
): Promise<LocalScoreResult> {
	const ctx = options && 'registryUrl' in options ? options : resolveHandlerContext(options);
	throwIfAborted(ctx.signal);

	const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'localMetrics', name);
	const cached = ignoreCache ? undefined : await ctx.cache.get<LocalScoreResult>(cacheKey);
	if (cached) return cached;

	const registryResponse = await fetchWithRetry(`${ctx.registryUrl}/${encodeURIComponent(name)}`, {
		signal: ctx.signal,
	});
	if (!registryResponse.ok) {
		throw new Error(`Package ${name} not found on registry.`);
	}
	const packageInfo = await registryResponse.json();
	if (!isNpmPackageInfo(packageInfo)) {
		throw new Error(`Invalid registry data received for ${name}.`);
	}

	const latestVersion = packageInfo['dist-tags']?.latest;
	if (!latestVersion || !packageInfo.versions?.[latestVersion]) {
		throw new Error(`No latest version found for ${name}.`);
	}

	const versionData = packageInfo.versions[latestVersion] as Record<string, any>;
	const hasTypes = Boolean(
		versionData.types ||
			versionData.typings ||
			versionData.dependencies?.[`@types/${name}`] ||
			extractTypesPath(versionData),
	);
	const hasReadme = Boolean(versionData.readme || (packageInfo as Record<string, any>).readme);
	const dependencyCount = Object.keys(versionData.dependencies || {}).length;

	let downloadsLastMonth = 0;
	try {
		const downloadsResponse = await fetchWithRetry(
			`https://api.npmjs.org/downloads/point/last-month/${encodeURIComponent(name)}`,
			{ signal: ctx.signal },
		);
		if (downloadsResponse.ok) {
			const dlData = (await downloadsResponse.json()) as { downloads?: number };
			downloadsLastMonth = dlData.downloads || 0;
		}
	} catch (dlError) {
		if (isAbortError(dlError, ctx.signal)) throw dlError;
		ctx.logger.debug(`Could not fetch downloads for ${name}`, { error: String(dlError) });
	}

	let github = {
		starsCount: 0,
		forksCount: 0,
		subscribersCount: 0,
		openIssuesCount: 0,
		hasGitHubData: false,
	};
	let scorecard: LocalScoreResult['scorecard'];

	const repoUrl =
		extractRepositoryUrl(versionData.repository) || extractRepositoryUrl(packageInfo.repository);
	if (repoUrl?.includes('github.com')) {
		const githubMatch = repoUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
		if (githubMatch) {
			const [, owner, repo] = githubMatch;
			const cleanRepo = repo.replace(/\.git$/, '');
			if (isValidGitHubSlug(owner) && isValidGitHubSlug(cleanRepo)) {
				try {
					const depsDevData = await fetchRepoStatsFromDepsDev(owner, cleanRepo, ignoreCache, ctx);
					if (depsDevData) {
						github = {
							starsCount: depsDevData.starsCount,
							forksCount: depsDevData.forksCount,
							subscribersCount: 0,
							openIssuesCount: depsDevData.openIssuesCount,
							hasGitHubData: true,
						};
						scorecard = depsDevData.scorecard;
					}
				} catch (ghError) {
					if (isAbortError(ghError, ctx.signal)) throw ghError;
					ctx.logger.debug(`Could not fetch deps.dev project data for ${owner}/${cleanRepo}`, {
						error: String(ghError),
					});
				}
			}
		}
	}

	let lastPublishDaysAgo = 365;
	const timeObj = packageInfo.time;
	if (timeObj?.[latestVersion]) {
		const publishDate = new Date(timeObj[latestVersion]);
		const diffTime = Math.abs(Date.now() - publishDate.getTime());
		lastPublishDaysAgo = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
	}

	const popularityNPM = Math.min(1, Math.log10(Math.max(1, downloadsLastMonth)) / 8);
	let popularity = popularityNPM;
	if (github.hasGitHubData) {
		const popularityGH = Math.min(1, github.starsCount / 50000);
		popularity = popularityNPM * 0.7 + popularityGH * 0.3;
	}

	const quality =
		(hasTypes ? 0.3 : 0) + (hasReadme ? 0.2 : 0) + Math.max(0, 0.5 - dependencyCount * 0.005);

	const maintenancePublish =
		lastPublishDaysAgo < 30
			? 1.0
			: lastPublishDaysAgo < 90
				? 0.8
				: lastPublishDaysAgo < 365
					? 0.5
					: 0.2;
	let maintenance = maintenancePublish;
	if (github.hasGitHubData) {
		const issuesScore =
			github.openIssuesCount < 50 ? 0.3 : github.openIssuesCount < 200 ? 0.2 : 0.1;
		maintenance = maintenancePublish * 0.7 + issuesScore;
	}

	const finalScore = popularity * 0.4 + quality * 0.3 + maintenance * 0.3;

	const result: LocalScoreResult = {
		packageName: name,
		version: latestVersion,
		description: versionData.description || null,
		analyzedAt: new Date().toISOString(),
		downloadsLastMonth,
		github,
		score: {
			final: finalScore,
			detail: {
				quality,
				popularity,
				maintenance,
			},
		},
		scorecard,
	};

	await ctx.cache.set(cacheKey, result, CACHE_TTL_LONG);
	return result;
}

export async function handleNpmSize(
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
			throw new Error('No package names provided');
		}

		const processedResults = await runBatchWithProgress(
			packagesToProcess,
			async (pkgInput) => {
				let name = '';
				let version = 'latest';

				if (typeof pkgInput === 'string') {
					const parsed = parsePackageInput(pkgInput);
					name = parsed.name;
					version = parsed.version;
				} else {
					return {
						package: 'unknown_package_input',
						status: 'error',
						error: 'Invalid package input type',
						data: null,
						message: 'Package input was not a string.',
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						package: pkgInput,
						status: 'error',
						error: 'Invalid package name format',
						data: null,
						message: `The package name "${name}" is invalid/malformed.`,
					};
				}

				const bundlephobiaQuery = version === 'latest' ? name : `${name}@${version}`;
				const packageNameForOutput = bundlephobiaQuery;

				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmSize', bundlephobiaQuery);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						package: packageNameForOutput,
						status: 'success_cache',
						error: null,
						data: cachedData,
						message: `Size information for ${packageNameForOutput} from cache.`,
					};
				}

				let bundlephobiaFailureReason = '';

				try {
					const response = await fetchWithRetry(
						`https://bundlephobia.com/api/size?package=${encodeURIComponent(bundlephobiaQuery)}`,
						{ signal: ctx.signal },
						{ maxRetries: BUNDLEPHOBIA_MAX_RETRIES, timeoutMs: BUNDLEPHOBIA_TIMEOUT_MS },
					);

					if (response.ok) {
						const rawData: any = await response.json();
						if (rawData?.error) {
							bundlephobiaFailureReason = `Bundlephobia error: ${rawData.error.message || 'Unknown error'}`;
						} else if (isBundlephobiaData(rawData)) {
							const typedRawData = rawData as BundlephobiaData;
							const sizeData = {
								name: (typedRawData as any).name || name,
								version:
									(typedRawData as any).version ||
									(version === 'latest' ? 'latest_resolved' : version),
								sizeInKb: Number((typedRawData.size / 1024).toFixed(2)),
								gzipInKb: Number((typedRawData.gzip / 1024).toFixed(2)),
								dependencyCount: typedRawData.dependencyCount,
								sizeSource: 'bundlephobia' as const,
							};

							await ctx.cache.set(cacheKey, sizeData, CACHE_TTL_MEDIUM);

							return {
								package: packageNameForOutput,
								status: 'success',
								error: null,
								data: sizeData,
								message: `Size information for ${packageNameForOutput}`,
							};
						} else {
							bundlephobiaFailureReason = 'Invalid package data received from Bundlephobia';
						}
					} else {
						bundlephobiaFailureReason = `${response.status} ${response.statusText}`;
					}
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					bundlephobiaFailureReason =
						error instanceof Error ? error.message : 'Bundlephobia request failed';
				}

				// Fallback automático al registro npm (dist.unpackedSize) cuando Bundlephobia falla o hace timeout
				ctx.logger.warn(
					`Bundlephobia unavailable for ${packageNameForOutput}, falling back to npm registry`,
					{ reason: bundlephobiaFailureReason },
				);

				try {
					const resolvedVersion = await resolveVersionIfShorthand(name, version, ctx);
					const regResponse = await fetchWithRetry(
						`${ctx.registryUrl}/${encodeURIComponent(name)}/${encodeURIComponent(resolvedVersion)}`,
						{ signal: ctx.signal },
					);

					if (!regResponse.ok) {
						const errorMsg =
							regResponse.status === 404
								? `Package ${packageNameForOutput} not found or version not available on Bundlephobia or npm registry.`
								: `Failed to fetch package size (Bundlephobia: ${bundlephobiaFailureReason}; Registry: ${regResponse.status} ${regResponse.statusText})`;
						return {
							package: packageNameForOutput,
							status: 'error',
							error: errorMsg,
							data: null,
							message: `Could not retrieve size information for ${packageNameForOutput}.`,
						};
					}

					const regData = (await regResponse.json()) as Record<string, any>;
					const unpackedSize = regData?.dist?.unpackedSize;
					const fileCount = regData?.dist?.fileCount;

					if (typeof unpackedSize !== 'number') {
						return {
							package: packageNameForOutput,
							status: 'error',
							error: `Bundlephobia unavailable (${bundlephobiaFailureReason}) and npm registry manifest does not include dist.unpackedSize.`,
							data: null,
							message: `Could not retrieve size information for ${packageNameForOutput}.`,
						};
					}

					const fallbackData = {
						name: regData.name || name,
						version: regData.version || resolvedVersion,
						sizeInKb: Number((unpackedSize / 1024).toFixed(2)),
						gzipInKb: null,
						unpackedSizeBytes: unpackedSize,
						fileCount: typeof fileCount === 'number' ? fileCount : null,
						dependencyCount: Object.keys(regData.dependencies || {}).length,
						sizeSource: 'npm-registry-fallback' as const,
					};

					await ctx.cache.set(cacheKey, fallbackData, CACHE_TTL_MEDIUM);

					return {
						package: packageNameForOutput,
						status: 'success',
						error: null,
						data: fallbackData,
						message: `Size information for ${packageNameForOutput} retrieved via npm registry fallback (Bundlephobia unavailable: ${bundlephobiaFailureReason}).`,
					};
				} catch (fallbackError) {
					if (isAbortError(fallbackError, ctx.signal)) throw fallbackError;
					return {
						package: packageNameForOutput,
						status: 'error',
						error:
							fallbackError instanceof Error
								? fallbackError.message
								: 'Unknown processing error during fallback',
						data: null,
						message: `An unexpected error occurred while processing ${packageNameForOutput}.`,
					};
				}
			},
			ctx,
			'npmSize',
		);

		const responseJson = JSON.stringify({ results: processedResults }, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				results: [],
				error: `General error fetching package sizes: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmTrends(
	args: {
		packages: string[];
		period?: 'last-week' | 'last-month' | 'last-year';
		ignoreCache?: boolean;
	},
	options?: HandlerExecutionOptions,
): Promise<CallToolResult> {
	const ctx = resolveHandlerContext(options);
	try {
		throwIfAborted(ctx.signal);
		const packagesToProcess = args.packages || [];
		if (packagesToProcess.length === 0) {
			throw new Error('No package names provided for trends analysis.');
		}

		const period =
			args.period && ['last-week', 'last-month', 'last-year'].includes(args.period)
				? args.period
				: 'last-month';

		const periodDaysMap = {
			'last-week': 7,
			'last-month': 30,
			'last-year': 365,
		};
		const daysInPeriod = periodDaysMap[period];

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
						status: 'error' as const,
						error: 'Invalid package input type',
						data: null,
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						packageInput: pkgInput,
						packageName: name,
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
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
					};
				}

				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmTrends', name, period);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success_cache' as const,
						error: null,
						data: cachedData,
						message: `Download trends for ${name} (${period}) from cache.`,
					};
				}

				try {
					const response = await fetchWithRetry(
						`https://api.npmjs.org/downloads/point/${period}/${name}`,
						{ signal: ctx.signal },
					);

					if (!response.ok) {
						let errorMsg = `Failed to fetch download trends: ${response.status} ${response.statusText}`;
						if (response.status === 404) {
							errorMsg = `Package ${name} not found or no download data for the period.`;
						}
						return {
							packageInput: pkgInput,
							packageName: name,
							status: 'error' as const,
							error: errorMsg,
							data: null,
						};
					}

					const data = await response.json();
					if (!isNpmDownloadsData(data)) {
						return {
							packageInput: pkgInput,
							packageName: name,
							status: 'error' as const,
							error: 'Invalid response format from npm downloads API',
							data: null,
						};
					}

					const trendData = {
						downloads: data.downloads,
						period,
						startDate: data.start,
						endDate: data.end,
						averageDailyDownloads: Math.round(data.downloads / daysInPeriod),
					};

					await ctx.cache.set(cacheKey, trendData, CACHE_TTL_MEDIUM);

					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success' as const,
						error: null,
						data: trendData,
						message: `Successfully fetched download trends for ${name} (${period}).`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
					};
				}
			},
			ctx,
			'npmTrends',
		);

		let totalSuccessful = 0;
		let overallTotalDownloads = 0;

		for (const result of processedResults) {
			if (result.status === 'success' && result.data) {
				totalSuccessful++;
				overallTotalDownloads += result.data.downloads;
			}
		}

		const summary = {
			totalPackagesProcessed: packagesToProcess.length,
			totalSuccessful,
			totalFailed: packagesToProcess.length - totalSuccessful,
			overallTotalDownloads,
			overallAverageDailyDownloads:
				totalSuccessful > 0
					? Math.round(overallTotalDownloads / daysInPeriod / totalSuccessful)
					: 0,
		};

		const finalResponse = {
			query: {
				packagesInput: args.packages,
				periodUsed: period,
			},
			results: processedResults,
			summary,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				query: { packagesInput: args.packages, periodUsed: args.period || 'last-month' },
				results: [],
				summary: null,
				error: `General error fetching download trends: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmCompare(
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
			throw new Error('No package names provided for comparison.');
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
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
					};
				}

				const cacheKey = buildRegistryCacheKey(
					ctx.registryUrl,
					'handleNpmCompare',
					name,
					versionTag,
				);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						status: 'success_cache' as const,
						error: null,
						data: cachedData,
						message: `Comparison data for ${name}@${versionTag} from cache.`,
					};
				}

				try {
					const resolvedVersion = await resolveVersionIfShorthand(name, versionTag, ctx);
					const pkgResponse = await fetchWithRetry(
						`${ctx.registryUrl}/${encodeURIComponent(name)}/${encodeURIComponent(resolvedVersion)}`,
						{ signal: ctx.signal },
					);
					if (!pkgResponse.ok) {
						throw new Error(
							`Failed to fetch package info for ${name}@${versionTag}: ${pkgResponse.status} ${pkgResponse.statusText}`,
						);
					}
					const pkgData = await pkgResponse.json();
					if (!isNpmPackageVersionData(pkgData)) {
						throw new Error(`Invalid package data format for ${name}@${versionTag}`);
					}

					let monthlyDownloads: number | null = null;
					try {
						const downloadsResponse = await fetchWithRetry(
							`https://api.npmjs.org/downloads/point/last-month/${encodeURIComponent(name)}`,
							{ signal: ctx.signal },
						);
						if (downloadsResponse.ok) {
							const downloadsData = await downloadsResponse.json();
							if (isNpmDownloadsData(downloadsData)) {
								monthlyDownloads = downloadsData.downloads;
							}
						}
					} catch (dlError) {
						if (isAbortError(dlError, ctx.signal)) throw dlError;
						ctx.logger.debug(`Could not fetch downloads for ${name}`, {
							error: String(dlError),
						});
					}

					let publishDate: string | null = null;
					try {
						const fullPkgInfoResponse = await fetchWithRetry(
							`${ctx.registryUrl}/${encodeURIComponent(name)}`,
							{ signal: ctx.signal },
						);
						if (fullPkgInfoResponse.ok) {
							const fullPkgInfo = await fullPkgInfoResponse.json();
							if (isNpmPackageInfo(fullPkgInfo) && fullPkgInfo.time) {
								publishDate = fullPkgInfo.time[pkgData.version] || null;
							}
						}
					} catch (timeError) {
						if (isAbortError(timeError, ctx.signal)) throw timeError;
						ctx.logger.debug(`Could not fetch time info for ${name}`, {
							error: String(timeError),
						});
					}

					const comparisonData = {
						name: pkgData.name,
						version: pkgData.version,
						description: pkgData.description || null,
						license: extractLicenseString(pkgData.license),
						dependenciesCount: Object.keys(pkgData.dependencies || {}).length,
						devDependenciesCount: Object.keys(pkgData.devDependencies || {}).length,
						peerDependenciesCount: Object.keys(pkgData.peerDependencies || {}).length,
						monthlyDownloads,
						publishDate,
						repositoryUrl: extractRepositoryUrl(pkgData.repository),
					};

					await ctx.cache.set(cacheKey, comparisonData, CACHE_TTL_MEDIUM);

					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						status: 'success' as const,
						error: null,
						data: comparisonData,
						message: `Successfully fetched comparison data for ${name}@${pkgData.version}.`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
					};
				}
			},
			ctx,
			'npmCompare',
		);

		const finalResponse = {
			queryPackages: args.packages,
			results: processedResults,
			message: `Comparison data for ${args.packages.length} package(s).`,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				queryPackages: args.packages,
				results: [],
				error: `General error comparing packages: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmQuality(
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
			throw new Error('No package names provided to fetch quality metrics.');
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
						status: 'error' as const,
						error: 'Invalid package input type',
						data: null,
						message: 'Package input was not a string.',
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						packageInput: pkgInput,
						packageName: name,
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
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
						message: 'Package name could not be determined from input.',
					};
				}

				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmQuality', name);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success_cache' as const,
						error: null,
						data: cachedData,
						message: `Quality score for ${name} (version analyzed: ${cachedData.versionInScore}) from cache.`,
					};
				}

				try {
					const metrics = await getLocalPackageMetrics(name, args.ignoreCache, ctx);
					const qualityData = {
						analyzedAt: metrics.analyzedAt,
						versionInScore: metrics.version,
						qualityScore: metrics.score.detail.quality,
					};

					await ctx.cache.set(cacheKey, qualityData, CACHE_TTL_LONG);

					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success' as const,
						error: null,
						data: qualityData,
						message: `Successfully fetched quality score for ${name} (version analyzed: ${metrics.version}).`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while processing quality for ${name}.`,
					};
				}
			},
			ctx,
			'npmQuality',
		);

		const finalResponse = {
			queryPackages: args.packages,
			results: processedResults,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				queryPackages: args.packages,
				results: [],
				error: `General error fetching quality metrics: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmMaintenance(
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
			throw new Error('No package names provided to fetch maintenance metrics.');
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
						status: 'error' as const,
						error: 'Invalid package input type',
						data: null,
						message: 'Package input was not a string.',
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						packageInput: pkgInput,
						packageName: name,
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
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
						message: 'Package name could not be determined from input.',
					};
				}

				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmMaintenance', name);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success_cache' as const,
						error: null,
						data: cachedData,
						message: `Maintenance score for ${name} (version analyzed: ${cachedData.versionInScore}) from cache.`,
					};
				}

				try {
					const metrics = await getLocalPackageMetrics(name, args.ignoreCache, ctx);
					const maintenanceData = {
						analyzedAt: metrics.analyzedAt,
						versionInScore: metrics.version,
						maintenanceScore: metrics.score.detail.maintenance,
					};

					await ctx.cache.set(cacheKey, maintenanceData, CACHE_TTL_LONG);

					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success' as const,
						error: null,
						data: maintenanceData,
						message: `Successfully fetched maintenance score for ${name} (version analyzed: ${metrics.version}).`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while processing maintenance for ${name}.`,
					};
				}
			},
			ctx,
			'npmMaintenance',
		);

		const finalResponse = {
			queryPackages: args.packages,
			results: processedResults,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				queryPackages: args.packages,
				results: [],
				error: `General error fetching maintenance metrics: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmMaintainers(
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
			throw new Error('No package names provided to fetch maintainers.');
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
						status: 'error' as const,
						error: 'Invalid package input type',
						data: null,
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						packageInput: pkgInput,
						packageName: name,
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
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
					};
				}

				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmMaintainers', name);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success_cache' as const,
						error: null,
						data: cachedData,
						message: `Maintainer information for ${name} from cache.`,
					};
				}

				try {
					const response = await fetchWithRetry(`${ctx.registryUrl}/${encodeURIComponent(name)}`, {
						signal: ctx.signal,
					});

					if (!response.ok) {
						let errorMsg = `Failed to fetch package info: ${response.status} ${response.statusText}`;
						if (response.status === 404) {
							errorMsg = `Package ${name} not found in the npm registry.`;
						}
						return {
							packageInput: pkgInput,
							packageName: name,
							status: 'error' as const,
							error: errorMsg,
							data: null,
						};
					}

					const data = await response.json();
					if (!isNpmPackageInfo(data)) {
						return {
							packageInput: pkgInput,
							packageName: name,
							status: 'error' as const,
							error: 'Invalid package info data received from registry',
							data: null,
						};
					}

					const maintainers = (data.maintainers || []).map((m) => ({
						name: m.name,
						email: m.email || null,
						url: m.url || null,
					}));

					const maintainersData = {
						maintainers,
						maintainersCount: maintainers.length,
					};

					await ctx.cache.set(cacheKey, maintainersData, CACHE_TTL_VERY_LONG);

					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success' as const,
						error: null,
						data: maintainersData,
						message: `Successfully fetched maintainer information for ${name}.`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
					};
				}
			},
			ctx,
			'npmMaintainers',
		);

		const finalResponse = {
			queryPackages: args.packages,
			results: processedResults,
			message: `Maintainer information for ${args.packages.length} package(s).`,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				queryPackages: args.packages,
				results: [],
				error: `General error fetching maintainer information: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmScore(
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
			throw new Error('No package names provided to fetch scores.');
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
						status: 'error' as const,
						error: 'Invalid package input type',
						data: null,
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						packageInput: pkgInput,
						packageName: name,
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
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
					};
				}

				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmScore', name);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success_cache' as const,
						error: null,
						data: cachedData,
						message: `Score data for ${name} (version analyzed: ${cachedData.versionInScore}) from cache.`,
					};
				}

				try {
					const metrics = await getLocalPackageMetrics(name, args.ignoreCache, ctx);
					const scoreData = {
						analyzedAt: metrics.analyzedAt,
						versionInScore: metrics.version,
						score: metrics.score,
						packageInfoFromScore: {
							name: metrics.packageName,
							version: metrics.version,
							description: metrics.description,
						},
						npmStats: {
							downloadsLastMonth: metrics.downloadsLastMonth,
							starsCount: metrics.github.hasGitHubData ? metrics.github.starsCount : 0,
						},
						githubStats: metrics.github.hasGitHubData
							? {
									starsCount: metrics.github.starsCount,
									forksCount: metrics.github.forksCount,
									subscribersCount: metrics.github.subscribersCount,
									issues: {
										count: metrics.github.openIssuesCount,
										openCount: metrics.github.openIssuesCount,
									},
								}
							: null,
						scorecard: metrics.scorecard,
					};

					await ctx.cache.set(cacheKey, scoreData, CACHE_TTL_LONG);

					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'success' as const,
						error: null,
						data: scoreData,
						message: `Successfully fetched score data for ${name} (version analyzed: ${metrics.version}).`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
					};
				}
			},
			ctx,
			'npmScore',
		);

		const finalResponse = {
			queryPackages: args.packages,
			results: processedResults,
			message: `Score information for ${args.packages.length} package(s).`,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				queryPackages: args.packages,
				results: [],
				error: `General error fetching package scores: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmRepoStats(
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
			throw new Error('No package names provided for repository statistics analysis.');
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
						status: 'error' as const,
						error: 'Invalid package input type',
						data: null,
						message: 'Package input was not a string.',
					};
				}

				if (!isValidNpmPackageName(name)) {
					return {
						packageInput: pkgInput,
						packageName: name,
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
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
						message: 'Package name could not be determined from input.',
					};
				}

				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmRepoStats', name);
				const cachedResult = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedResult) {
					return {
						...cachedResult,
						packageInput: pkgInput,
						packageName: name,
						status: `${cachedResult.status}_cache` as const,
						message: `${cachedResult.message} (from cache)`,
					};
				}

				try {
					const npmResponse = await fetchWithRetry(
						`${ctx.registryUrl}/${encodeURIComponent(name)}/latest`,
						{ signal: ctx.signal },
					);
					if (!npmResponse.ok) {
						return {
							packageInput: pkgInput,
							packageName: name,
							status: 'error' as const,
							error: `Failed to fetch npm info for ${name}: ${npmResponse.status} ${npmResponse.statusText}`,
							data: null,
							message: `Could not retrieve NPM package data for ${name}.`,
						};
					}
					const npmData = await npmResponse.json();
					if (!isNpmPackageVersionData(npmData)) {
						return {
							packageInput: pkgInput,
							packageName: name,
							status: 'error' as const,
							error: 'Invalid NPM package data format received.',
							data: null,
							message: `Malformed NPM package data for ${name}.`,
						};
					}

					const repoUrl = extractRepositoryUrl(npmData.repository);
					if (!repoUrl) {
						const resultNoRepo = {
							packageInput: pkgInput,
							packageName: name,
							status: 'no_repo_found' as const,
							error: null,
							data: null,
							message: `No repository URL found in package data for ${name}.`,
						};
						await ctx.cache.set(cacheKey, resultNoRepo, CACHE_TTL_LONG);
						return resultNoRepo;
					}

					const githubMatch = repoUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
					if (!githubMatch) {
						const resultNotGitHub = {
							packageInput: pkgInput,
							packageName: name,
							status: 'not_github_repo' as const,
							error: null,
							data: { repositoryUrl: repoUrl },
							message: `Repository URL found (${repoUrl}) is not a standard GitHub URL.`,
						};
						await ctx.cache.set(cacheKey, resultNotGitHub, CACHE_TTL_LONG);
						return resultNotGitHub;
					}
					const [, owner, repo] = githubMatch;
					const cleanRepo = repo.replace(/\.git$/, '');
					if (!isValidGitHubSlug(owner) || !isValidGitHubSlug(cleanRepo)) {
						const resultInvalidGitHub = {
							packageInput: pkgInput,
							packageName: name,
							status: 'not_github_repo' as const,
							error: null,
							data: { repositoryUrl: repoUrl },
							message: `Repository URL found (${repoUrl}) contains invalid GitHub owner or repository characters.`,
						};
						await ctx.cache.set(cacheKey, resultInvalidGitHub, CACHE_TTL_LONG);
						return resultInvalidGitHub;
					}

					const depsDevData = await fetchRepoStatsFromDepsDev(
						owner,
						cleanRepo,
						args.ignoreCache,
						ctx,
					);

					if (!depsDevData) {
						return {
							packageInput: pkgInput,
							packageName: name,
							status: 'error' as const,
							error: `Failed to fetch project stats for github.com/${owner}/${cleanRepo} from deps.dev`,
							data: { repositoryUrl: repoUrl },
							message: `Could not retrieve repository statistics from deps.dev.`,
						};
					}

					let ghRepoMeta: any = {};
					try {
						const ghResponse = await fetchWithRetry(
							`https://api.github.com/repos/${owner}/${cleanRepo}`,
							{ headers: { Accept: 'application/vnd.github.v3+json' }, signal: ctx.signal },
							{ maxRetries: 0 },
						);
						if (ghResponse.ok) {
							ghRepoMeta = await ghResponse.json();
						}
					} catch (ghError) {
						if (isAbortError(ghError, ctx.signal)) throw ghError;
					}

					const successResult = {
						packageInput: pkgInput,
						packageName: name,
						status: 'success' as const,
						error: null,
						data: {
							githubRepoUrl: `https://github.com/${owner}/${cleanRepo}`,
							stars: depsDevData.starsCount || ghRepoMeta.stargazers_count || 0,
							forks: depsDevData.forksCount || ghRepoMeta.forks_count || 0,
							openIssues: depsDevData.openIssuesCount || ghRepoMeta.open_issues_count || 0,
							watchers: ghRepoMeta.subscribers_count || ghRepoMeta.watchers_count || 0,
							createdAt: ghRepoMeta.created_at || null,
							updatedAt: ghRepoMeta.pushed_at || ghRepoMeta.updated_at || null,
							defaultBranch: ghRepoMeta.default_branch || null,
							hasWiki: typeof ghRepoMeta.has_wiki === 'boolean' ? ghRepoMeta.has_wiki : null,
							topics: Array.isArray(ghRepoMeta.topics) ? ghRepoMeta.topics : [],
							scorecard: depsDevData.scorecard,
						},
						message: 'Repository statistics fetched successfully from deps.dev and GitHub API.',
					};
					await ctx.cache.set(cacheKey, successResult, CACHE_TTL_LONG);
					return successResult;
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while processing ${name}.`,
					};
				}
			},
			ctx,
			'npmRepoStats',
		);

		const finalResponse = {
			queryPackages: args.packages,
			results: processedResults,
			message: `Repository statistics analysis for ${args.packages.length} package(s).`,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				queryPackages: args.packages,
				results: [],
				error: `General error analyzing repository stats: ${error instanceof Error ? error.message : 'Unknown error'}`,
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
