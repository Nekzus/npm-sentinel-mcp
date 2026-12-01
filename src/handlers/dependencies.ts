import type { CallToolResult } from '@modelcontextprotocol/server';
import { CACHE_TTL_LONG, CACHE_TTL_MEDIUM } from '../cache.js';
import { buildRegistryCacheKey } from '../core/context.js';
import { isNpmPackageData, isValidNpmPackageName, type NpmPackageData } from '../schemas.js';
import { fetchWithRetry } from '../utils/fetch-retry.js';
import { extractTypesPath } from '../utils/normalize-package.js';
import {
	type HandlerExecutionOptions,
	isAbortError,
	parsePackageInput,
	type ResolvedHandlerContext,
	resolveHandlerContext,
	resolveVersionIfShorthand,
	runBatchWithProgress,
	throwIfAborted,
} from './common.js';

export async function fetchTransitiveDependenciesFromDepsDev(
	pkgName: string,
	version: string,
	ctx: ResolvedHandlerContext,
): Promise<{ name: string; version: string }[]> {
	throwIfAborted(ctx.signal);
	try {
		const encodedName = encodeURIComponent(pkgName);
		const encodedVersion = encodeURIComponent(version);
		const url = `https://api.deps.dev/v3/systems/npm/packages/${encodedName}/versions/${encodedVersion}:dependencies`;

		const response = await fetchWithRetry(url, { signal: ctx.signal });

		if (!response.ok) {
			ctx.logger.warn(`deps.dev API returned ${response.status} for ${pkgName}@${version}`);
			return [];
		}

		const data = (await response.json()) as any;
		if (!data.nodes || !Array.isArray(data.nodes)) return [];

		return data.nodes
			.filter((node: any) => node.versionKey?.name)
			.map((node: any) => ({
				name: node.versionKey.name,
				version: node.versionKey.version,
			}));
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		ctx.logger.error(`Error fetching transitive dependencies from deps.dev for ${pkgName}`, {
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

export async function handleNpmDeps(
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

				const packageNameForOutput = version === 'latest' ? name : `${name}@${version}`;
				const resourceUri = `npm://package/${encodeURIComponent(name)}/deps`;
				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmDeps', name, version);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					const fullDepData = cachedData.depData;
					const data = includeFullContent
						? fullDepData
						: {
								dependencies: fullDepData.dependencies,
								devDependencies: fullDepData.devDependencies,
								peerDependencies: fullDepData.peerDependencies,
								transitiveCount: fullDepData.transitiveCount,
								contentOmitted: true,
								resourceUri,
							};
					return {
						package: cachedData.packageNameForCache || packageNameForOutput,
						status: 'success_cache',
						error: null,
						data,
						message: `Dependencies for ${cachedData.packageNameForCache || packageNameForOutput} from cache.`,
					};
				}

				try {
					const resolvedVersion = await resolveVersionIfShorthand(name, version, ctx);
					const response = await fetchWithRetry(
						`${ctx.registryUrl}/${encodeURIComponent(name)}/${encodeURIComponent(resolvedVersion)}`,
						{ signal: ctx.signal },
					);

					if (!response.ok) {
						return {
							package: packageNameForOutput,
							status: 'error',
							error: `Failed to fetch package info: ${response.status} ${response.statusText}`,
							data: null,
							message: `Could not retrieve information for ${packageNameForOutput}.`,
						};
					}

					const rawData = await response.json();
					if (!isNpmPackageData(rawData)) {
						return {
							package: packageNameForOutput,
							status: 'error',
							error: 'Invalid package data received from registry',
							data: null,
							message: `Received malformed data for ${packageNameForOutput}.`,
						};
					}

					const mapDeps = (deps: Record<string, string> | undefined) => {
						if (!deps) return [];
						return Object.entries(deps).map(([depName, depVersion]) => ({
							name: depName,
							version: depVersion,
						}));
					};

					const actualVersion = rawData.version || version;
					const finalPackageName = `${name}@${actualVersion}`;

					const transitiveGraphRaw = await fetchTransitiveDependenciesFromDepsDev(
						name,
						actualVersion,
						ctx,
					);
					const transitiveGraph = transitiveGraphRaw.filter((dep) => dep.name !== name);

					const depData = {
						dependencies: mapDeps(rawData.dependencies),
						devDependencies: mapDeps(rawData.devDependencies),
						peerDependencies: mapDeps(rawData.peerDependencies),
						transitiveCount: transitiveGraph.length,
						transitiveGraph,
					};

					await ctx.cache.set(
						cacheKey,
						{ depData, packageNameForCache: finalPackageName },
						CACHE_TTL_MEDIUM,
					);

					const outputData = includeFullContent
						? depData
						: {
								dependencies: depData.dependencies,
								devDependencies: depData.devDependencies,
								peerDependencies: depData.peerDependencies,
								transitiveCount: depData.transitiveCount,
								contentOmitted: true,
								resourceUri,
							};

					return {
						package: finalPackageName,
						status: 'success',
						error: null,
						data: outputData,
						message: `Dependencies for ${finalPackageName} (Direct: ${depData.dependencies.length}, Transitive: ${depData.transitiveCount})`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						package: packageNameForOutput,
						status: 'error',
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while processing ${packageNameForOutput}.`,
					};
				}
			},
			ctx,
			'npmDeps',
		);

		const responseJson = JSON.stringify({ results: processedResults }, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				results: [],
				error: `General error fetching dependencies: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmTypes(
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

				const packageNameForOutput = version === 'latest' ? name : `${name}@${version}`;
				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmTypes', name, version);
				const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedData) {
					return {
						package: cachedData.finalPackageName || packageNameForOutput,
						status: 'success_cache',
						error: null,
						data: cachedData.typesData,
						message: `TypeScript information for ${cachedData.finalPackageName || packageNameForOutput} from cache.`,
					};
				}

				try {
					const resolvedVersion = await resolveVersionIfShorthand(name, version, ctx);
					const response = await fetchWithRetry(
						`${ctx.registryUrl}/${encodeURIComponent(name)}/${encodeURIComponent(resolvedVersion)}`,
						{ signal: ctx.signal },
					);

					if (!response.ok) {
						return {
							package: packageNameForOutput,
							status: 'error',
							error: `Failed to fetch package info: ${response.status} ${response.statusText}`,
							data: null,
							message: `Could not retrieve information for ${packageNameForOutput}.`,
						};
					}

					const mainPackageData = (await response.json()) as NpmPackageData;
					const actualVersion = mainPackageData.version || version;
					const finalPackageName = `${name}@${actualVersion}`;

					const typesPath = extractTypesPath(mainPackageData);
					const hasBuiltInTypes = Boolean(typesPath);

					const typesPackageName = `@types/${name.replace('@', '').replace('/', '__')}`;
					let typesPackageInfo: any = {
						name: typesPackageName,
						version: null,
						isAvailable: false,
					};

					try {
						const typesResponse = await fetchWithRetry(
							`${ctx.registryUrl}/${encodeURIComponent(typesPackageName)}/latest`,
							{ signal: ctx.signal },
						);
						if (typesResponse.ok) {
							const typesData = (await typesResponse.json()) as NpmPackageData;
							typesPackageInfo = {
								name: typesPackageName,
								version: typesData.version || 'unknown',
								isAvailable: true,
							};
						}
					} catch (typesError) {
						if (isAbortError(typesError, ctx.signal)) throw typesError;
						ctx.logger.debug(`Could not fetch @types package ${typesPackageName}`, {
							error: String(typesError),
						});
					}

					const resultData = {
						mainPackage: {
							name,
							version: actualVersion,
							hasBuiltInTypes,
							typesPath,
						},
						typesPackage: typesPackageInfo,
					};

					await ctx.cache.set(
						cacheKey,
						{ typesData: resultData, finalPackageName },
						CACHE_TTL_LONG,
					);

					return {
						package: finalPackageName,
						status: 'success',
						error: null,
						data: resultData,
						message: `TypeScript information for ${finalPackageName}`,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						package: packageNameForOutput,
						status: 'error',
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while processing ${packageNameForOutput}.`,
					};
				}
			},
			ctx,
			'npmTypes',
		);

		const responseJson = JSON.stringify({ results: processedResults }, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				results: [],
				error: `General error checking TypeScript types: ${error instanceof Error ? error.message : 'Unknown error'}`,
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
