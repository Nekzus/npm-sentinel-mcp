import type { CallToolResult } from '@modelcontextprotocol/server';
import { CACHE_TTL_LONG, CACHE_TTL_MEDIUM, CACHE_TTL_VERY_LONG } from '../cache.js';
import { buildRegistryCacheKey } from '../core/context.js';
import { isNpmPackageInfo, isNpmPackageVersionData, isValidNpmPackageName } from '../schemas.js';
import { fetchWithRetry } from '../utils/fetch-retry.js';
import { extractLicenseString, extractRepositoryUrl } from '../utils/normalize-package.js';
import { resolvePackageVersion } from '../utils/version-resolver.js';
import {
	createEmptyArrayErrorResponse,
	type HandlerExecutionOptions,
	isAbortError,
	isValidGitHubSlug,
	parsePackageInput,
	type ResolvedHandlerContext,
	resolveHandlerContext,
	resolveVersionIfShorthand,
	runBatchWithProgress,
	throwIfAborted,
	wrapUntrustedContent,
} from './common.js';
import { fetchTransitiveDependenciesFromDepsDev } from './dependencies.js';

const ECOSYSTEM_MAP: Record<string, string[]> = {
	react: ['react-dom', 'react-server-dom-webpack', 'react-server-dom-parcel'],
};

async function resolveLatestVersion(
	packageName: string,
	ctx: ResolvedHandlerContext,
): Promise<string | null> {
	throwIfAborted(ctx.signal);
	try {
		const response = await fetchWithRetry(
			`${ctx.registryUrl}/${encodeURIComponent(packageName)}/latest`,
			{ signal: ctx.signal },
		);
		if (!response.ok) return null;
		const data = (await response.json()) as { version?: string };
		return data.version || null;
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		return null;
	}
}

async function enrichVulnerabilityData(
	vulnId: string,
	ignoreCache: boolean,
	ctx: ResolvedHandlerContext,
): Promise<any> {
	throwIfAborted(ctx.signal);
	const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'enrichVuln', vulnId);
	const cached = ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);
	if (cached) return cached;

	try {
		const response = await fetchWithRetry(`https://api.osv.dev/v1/vulns/${vulnId}`, {
			signal: ctx.signal,
		});
		if (!response.ok) return null;
		const data = await response.json();
		await ctx.cache.set(cacheKey, data, CACHE_TTL_LONG);
		return data;
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		ctx.logger.error(`Failed to enrich vulnerability ${vulnId}`, {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

export async function handleNpmVulnerabilities(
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

		const finalBatchQueries: any[] = [];
		const packageMap = new Map<
			string,
			{ name: string; version?: string; isDependency?: boolean }
		>();
		const cachedResultsMap = new Map<string, any>();

		const addToQuery = async (name: string, releaseVersion: string, isDep: boolean) => {
			const version = releaseVersion === 'latest' ? undefined : releaseVersion;
			const key = `${name}@${version || 'latest'}`;

			if (packageMap.has(key)) return;

			const cacheKey = buildRegistryCacheKey(
				ctx.registryUrl,
				'handleNpmVulnerabilities',
				name,
				version || 'all',
			);
			const cachedData = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

			if (cachedData) {
				cachedResultsMap.set(key, {
					package: `${name}${version ? `@${version}` : ''}`,
					isDependency: isDep,
					vulnerabilities: cachedData.vulnerabilities,
					count: cachedData.vulnerabilities.length,
					status: cachedData.vulnerabilities.length > 0 ? 'vulnerable' : 'secure',
					source: 'cache',
				});
				packageMap.set(key, { name, version, isDependency: isDep });
			} else {
				packageMap.set(key, { name, version, isDependency: isDep });
				finalBatchQueries.push({
					package: { name, ecosystem: 'npm' },
					version: version === 'latest' ? undefined : version,
				});
			}
		};

		const processPackage = async (name: string, version: string | undefined) => {
			const safeVersion = version || 'latest';
			await addToQuery(name, safeVersion, false);

			const allDeps = await fetchTransitiveDependenciesFromDepsDev(name, safeVersion, ctx);
			for (const dep of allDeps) {
				if (dep.name === name) continue;
				await addToQuery(dep.name, dep.version, true);
			}
		};

		const validationErrors: any[] = [];
		const validPackagesToProcess = packagesToProcess.filter((pkgInput) => {
			let name = '';
			if (typeof pkgInput === 'string') {
				const atIdx = pkgInput.lastIndexOf('@');
				if (pkgInput.startsWith('@')) {
					const secondAt = pkgInput.indexOf('@', 1);
					name = secondAt > 0 ? pkgInput.slice(0, secondAt) : pkgInput;
				} else {
					name = atIdx > 0 ? pkgInput.slice(0, atIdx) : pkgInput;
				}
			} else {
				return false;
			}

			if (!isValidNpmPackageName(name)) {
				validationErrors.push({
					package: pkgInput,
					status: 'error',
					error: 'Invalid package name format',
					data: null,
					message: `The package name "${name}" is invalid/malformed.`,
				});
				return false;
			}
			return true;
		});

		await runBatchWithProgress(
			validPackagesToProcess,
			async (pkgInput) => {
				let name = '';
				let version = 'latest';

				if (typeof pkgInput === 'string') {
					const atIdx = pkgInput.lastIndexOf('@');
					if (pkgInput.startsWith('@')) {
						const secondAt = pkgInput.indexOf('@', 1);
						if (secondAt > 0) {
							name = pkgInput.slice(0, secondAt);
							version = pkgInput.slice(secondAt + 1);
						} else {
							name = pkgInput;
						}
					} else {
						if (atIdx > 0) {
							name = pkgInput.slice(0, atIdx);
							version = pkgInput.slice(atIdx + 1);
						} else {
							name = pkgInput;
						}
					}
				}

				if (version === 'latest') {
					const resolved = await resolveLatestVersion(name, ctx);
					if (resolved) {
						version = resolved;
					}
				}

				await processPackage(name, version);

				if (Object.hasOwn(ECOSYSTEM_MAP, name) && Array.isArray(ECOSYSTEM_MAP[name])) {
					for (const associatedPkg of ECOSYSTEM_MAP[name]) {
						await processPackage(associatedPkg, version);
					}
				}
			},
			ctx,
			'npmVulnerabilities',
		);

		let apiResults: any[] = [];

		if (finalBatchQueries.length > 0) {
			throwIfAborted(ctx.signal);
			const response = await fetchWithRetry('https://api.osv.dev/v1/querybatch', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ queries: finalBatchQueries }),
				signal: ctx.signal,
			});

			if (!response.ok) {
				throw new Error(`OSV Batch API Error: ${response.status} ${response.statusText}`);
			}

			const batchData = (await response.json()) as { results: { vulns?: any[] }[] };
			apiResults = batchData.results || [];
		}

		const apiResultsMap = new Map<string, any>();
		finalBatchQueries.forEach((query, index) => {
			const vulns = apiResults[index]?.vulns || [];
			const pkgName = query.package.name;
			const pkgVersion = query.version;
			const key = `${pkgName}@${pkgVersion || 'latest'}`;
			apiResultsMap.set(key, vulns);
		});

		const processedResults: any[] = [];

		for (const [key, info] of packageMap.entries()) {
			throwIfAborted(ctx.signal);
			if (cachedResultsMap.has(key)) {
				processedResults.push(cachedResultsMap.get(key));
				continue;
			}

			const vulns = apiResultsMap.get(key) || [];

			const processedVulns = await Promise.all(
				vulns.map(async (vuln: any) => {
					const richData = await enrichVulnerabilityData(vuln.id, Boolean(args.ignoreCache), ctx);
					const finalVuln = richData || vuln;

					let sev = 'Unknown';
					if (typeof finalVuln.database_specific?.severity === 'string') {
						sev = finalVuln.database_specific.severity;
					} else if (Array.isArray(finalVuln.severity) && finalVuln.severity.length > 0) {
						const first = finalVuln.severity[0];
						if (typeof first === 'string') {
							sev = first;
						} else if (first && typeof first === 'object') {
							sev = first.score || first.type || 'Unknown';
						}
					} else if (typeof finalVuln.severity === 'string') {
						sev = finalVuln.severity;
					} else if (typeof finalVuln.ecosystem_specific?.severity === 'string') {
						sev = finalVuln.ecosystem_specific.severity;
					}
					const refs = finalVuln.references ? finalVuln.references.map((r: any) => r.url) : [];

					const vulnerabilityDetails: any = {
						id: finalVuln.id,
						summary: finalVuln.summary || 'No summary available',
						severity: sev,
						references: refs,
						aliases: finalVuln.aliases || [],
						modified: finalVuln.modified,
						published: finalVuln.published,
					};
					if (finalVuln.affected) vulnerabilityDetails.affected = finalVuln.affected;
					return vulnerabilityDetails;
				}),
			);

			const resultEntry = {
				package: `${info.name}${info.version && info.version !== 'latest' && info.version !== undefined ? `@${info.version}` : ''}`,
				isDependency: info.isDependency,
				vulnerabilities: processedVulns,
				count: processedVulns.length,
				status: processedVulns.length > 0 ? 'vulnerable' : 'secure',
				message:
					processedVulns.length > 0
						? `${processedVulns.length} vulnerability(ies) found`
						: 'No known vulnerabilities found',
			};

			processedResults.push(resultEntry);

			const cacheKey = buildRegistryCacheKey(
				ctx.registryUrl,
				'handleNpmVulnerabilities',
				info.name,
				info.version || 'all',
			);
			await ctx.cache.set(
				cacheKey,
				{
					vulnerabilities: processedVulns,
					message: `${processedVulns.length} vulnerabilities found`,
				},
				CACHE_TTL_MEDIUM,
			);
		}

		const finalOutput = processedResults.filter((r) => r.count > 0 || !r.isDependency);

		const responseJson = JSON.stringify(
			{
				summary: `Scanned ${packageMap.size} packages (including dependencies). Found vulnerabilities in ${finalOutput.filter((r) => r.count > 0).length} packages. (${cachedResultsMap.size} from cache, ${finalBatchQueries.length} from API). ${validationErrors.length} invalid inputs skipped.`,
				results: [...finalOutput, ...validationErrors],
			},
			null,
			2,
		);

		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				results: [],
				error: `General error checking vulnerabilities: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmLicenseCompatibility(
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
			throw new Error('No package names provided for license compatibility analysis.');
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

				const cacheKey = buildRegistryCacheKey(
					ctx.registryUrl,
					'npmLicenseInfoForCompatibility',
					name,
					versionTag,
				);
				const cachedLicenseData = args.ignoreCache
					? undefined
					: await ctx.cache.get<{ license: string; versionFetched: string }>(cacheKey);

				if (cachedLicenseData) {
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						versionFetched: cachedLicenseData.versionFetched,
						status: 'success_cache' as const,
						error: null,
						data: { license: cachedLicenseData.license },
						message: `License info for ${name}@${cachedLicenseData.versionFetched} from cache.`,
					};
				}

				try {
					const resolvedVersion = await resolveVersionIfShorthand(name, versionTag, ctx);
					const response = await fetchWithRetry(
						`${ctx.registryUrl}/${encodeURIComponent(name)}/${encodeURIComponent(resolvedVersion)}`,
						{ signal: ctx.signal },
					);
					if (!response.ok) {
						let errorMsg = `Failed to fetch package info: ${response.status} ${response.statusText}`;
						if (response.status === 404) {
							errorMsg = `Package ${name}@${versionTag} not found.`;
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

					const versionData = await response.json();
					if (!isNpmPackageVersionData(versionData)) {
						return {
							packageInput: pkgInput,
							packageName: name,
							versionQueried: versionTag,
							versionFetched: null,
							status: 'error' as const,
							error: 'Invalid package version data format received',
							data: null,
						};
					}

					const normalizedLicense = extractLicenseString(versionData.license) || 'UNKNOWN';

					const licenseInfoToCache = {
						license: normalizedLicense,
						versionFetched: versionData.version,
					};
					await ctx.cache.set(cacheKey, licenseInfoToCache, CACHE_TTL_VERY_LONG);

					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried: versionTag,
						versionFetched: versionData.version,
						status: 'success' as const,
						error: null,
						data: {
							license: normalizedLicense,
						},
						message: `Successfully fetched license info for ${name}@${versionData.version}.`,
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
			'npmLicenseCompatibility',
		);

		const warnings: string[] = [];
		const licensesFound = processedResults
			.filter((r) => r.status === 'success' && r.data)
			.map((r) => r.data!.license.toUpperCase());

		const uniqueLicenses = [...new Set(licensesFound)];

		const hasGPL = uniqueLicenses.some((lic) => lic.includes('GPL'));
		const hasMIT = uniqueLicenses.some((lic) => lic === 'MIT');
		const hasApache = uniqueLicenses.some((lic) => lic.includes('APACHE'));
		const hasUnknown = uniqueLicenses.some((lic) => lic === 'UNKNOWN');
		const allSuccess = processedResults.every((r) => r.status === 'success');

		if (!allSuccess) {
			warnings.push('Could not fetch license information for all packages.');
		}
		if (hasUnknown && licensesFound.length > 0) {
			warnings.push(
				'Some packages have unknown or unspecified licenses. Manual review recommended.',
			);
		}
		if (hasGPL) {
			warnings.push('Contains GPL licensed code. Resulting work may need to be GPL licensed.');
			if (hasMIT || hasApache) {
				warnings.push(
					'Mixed GPL with potentially incompatible licenses (e.g., MIT, Apache). Review carefully for compliance.',
				);
			}
		}

		let summary = 'License compatibility analysis completed.';
		if (warnings.length > 0) {
			summary = 'License compatibility analysis completed with warnings.';
		} else if (licensesFound.length === 0 && allSuccess) {
			summary = 'No license information found for the queried packages.';
		} else if (licensesFound.length > 0 && !hasGPL && !hasUnknown) {
			summary = 'Licenses found appear to be generally compatible (non-GPL, known licenses).';
		}

		const analysis = {
			summary,
			warnings,
			uniqueLicensesFound: uniqueLicenses,
		};

		const finalResponse = {
			queryPackages: args.packages,
			results: processedResults,
			analysis,
			message: `License compatibility check for ${args.packages.length} package(s). Note: This is a basic analysis. For legal compliance, consult a legal expert.`,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				queryPackages: args.packages,
				results: [],
				analysis: null,
				error: `General error analyzing license compatibility: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

interface NpmPackageVersion {
	deprecated?: string;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
}

interface NpmRegistryResponse {
	versions?: Record<string, NpmPackageVersion>;
	'dist-tags'?: { latest?: string };
	readme?: string;
}

export async function handleNpmDeprecated(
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

				const initialPackageNameForOutput = version === 'latest' ? name : `${name}@${version}`;
				const cacheKey = buildRegistryCacheKey(
					ctx.registryUrl,
					'handleNpmDeprecated',
					name,
					version,
				);
				const cachedResult = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedResult) {
					return {
						package: cachedResult.package,
						status: 'success_cache',
						error: null,
						data: cachedResult.data,
						message: `${cachedResult.message} (from cache)`,
					};
				}

				try {
					const mainPkgResponse = await fetchWithRetry(
						`${ctx.registryUrl}/${encodeURIComponent(name)}`,
						{ signal: ctx.signal },
					);
					if (!mainPkgResponse.ok) {
						return {
							package: initialPackageNameForOutput,
							status: 'error',
							error: `Failed to fetch package info for ${name}: ${mainPkgResponse.status} ${mainPkgResponse.statusText}`,
							data: null,
							message: `Could not retrieve main package data for ${name}.`,
						};
					}

					const mainPkgData = (await mainPkgResponse.json()) as NpmRegistryResponse;

					const versionToFetch = resolvePackageVersion(mainPkgData, version) || version;

					const finalPackageNameForOutput = `${name}@${versionToFetch}`;
					const versionInfo = mainPkgData.versions?.[versionToFetch];

					if (!versionInfo) {
						return {
							package: finalPackageNameForOutput,
							status: 'error',
							error: `Version ${versionToFetch} not found for package ${name}.`,
							data: null,
							message: `Specified version for ${name} does not exist.`,
						};
					}

					const isPackageDeprecated = !!versionInfo.deprecated;
					const packageDeprecationMessage = versionInfo.deprecated || null;

					const processDependencies = async (
						deps: Record<string, string> | undefined,
					): Promise<
						Array<{
							name: string;
							version: string;
							lookedUpAs: string;
							isDeprecated: boolean;
							deprecationMessage: string | null;
							statusMessage: string;
						}>
					> => {
						if (!deps) return [];
						const depChecks = Object.entries(deps).map(async ([depName, depSemVer]) => {
							const lookedUpAs = depName;
							let statusMessage = '';

							try {
								const depInfoResponse = await fetchWithRetry(
									`${ctx.registryUrl}/${encodeURIComponent(depName)}`,
									{ signal: ctx.signal },
								);

								if (!depInfoResponse.ok) {
									statusMessage = `Could not fetch dependency info for '${depName}' (status: ${depInfoResponse.status}). Deprecation status unknown.`;
									return {
										name: depName,
										version: depSemVer,
										lookedUpAs,
										isDeprecated: false,
										deprecationMessage: null,
										statusMessage,
									};
								}

								const depData = (await depInfoResponse.json()) as NpmRegistryResponse;
								const latestDepVersionTag = depData['dist-tags']?.latest;
								const latestDepVersionInfo = latestDepVersionTag
									? depData.versions?.[latestDepVersionTag]
									: undefined;

								statusMessage = `Successfully checked '${depName}'.`;
								return {
									name: depName,
									version: depSemVer,
									lookedUpAs,
									isDeprecated: !!latestDepVersionInfo?.deprecated,
									deprecationMessage: latestDepVersionInfo?.deprecated || null,
									statusMessage,
								};
							} catch (error) {
								if (isAbortError(error, ctx.signal)) throw error;
								const errorMessage =
									error instanceof Error ? error.message : 'Unknown processing error';
								statusMessage = `Error processing dependency '${depName}': ${errorMessage}. Deprecation status unknown.`;
								return {
									name: depName,
									version: depSemVer,
									lookedUpAs,
									isDeprecated: false,
									deprecationMessage: null,
									statusMessage,
								};
							}
						});
						return Promise.all(depChecks);
					};

					const directDeps = await processDependencies(versionInfo.dependencies);
					const devDeps = await processDependencies(versionInfo.devDependencies);
					const peerDeps = await processDependencies(versionInfo.peerDependencies);

					const allDeps = [...directDeps, ...devDeps, ...peerDeps];
					const unverifiableDepsCount = allDeps.filter((dep) => {
						const msg = dep.statusMessage.toLowerCase();
						return msg.includes('could not fetch') || msg.includes('error processing');
					}).length;

					let dependencySummaryMessage = `Processed ${allDeps.length} total dependencies.`;
					if (unverifiableDepsCount > 0) {
						dependencySummaryMessage += ` Could not verify the status for ${unverifiableDepsCount} dependencies (e.g., package name not found in registry or network issues). Their deprecation status is unknown.`;
					}

					const resultData = {
						isPackageDeprecated,
						packageDeprecationMessage,
						dependencies: {
							direct: directDeps,
							development: devDeps,
							peer: peerDeps,
						},
						dependencySummary: {
							totalDependencies: allDeps.length,
							unverifiableDependencies: unverifiableDepsCount,
							message: dependencySummaryMessage,
						},
					};

					const fullMessage = `Deprecation status for ${finalPackageNameForOutput}. ${dependencySummaryMessage}`;

					const resultToCache = {
						package: finalPackageNameForOutput,
						data: resultData,
						message: fullMessage,
					};
					await ctx.cache.set(cacheKey, resultToCache, CACHE_TTL_MEDIUM);

					return {
						package: finalPackageNameForOutput,
						status: 'success',
						error: null,
						data: resultData,
						message: fullMessage,
					};
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						package: initialPackageNameForOutput,
						status: 'error',
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while processing ${initialPackageNameForOutput}.`,
					};
				}
			},
			ctx,
			'npmDeprecated',
		);

		const responseJson = JSON.stringify({ results: processedResults }, null, 2);
		return { content: [{ type: 'text', text: responseJson }], isError: false };
	} catch (error) {
		if (isAbortError(error, ctx.signal)) throw error;
		const errorResponse = JSON.stringify(
			{
				results: [],
				error: `General error checking deprecated packages: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

export async function handleNpmChangelogAnalysis(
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
			throw new Error('No package names provided for changelog analysis.');
		}

		const processedResults = await runBatchWithProgress(
			packagesToProcess,
			async (pkgInput) => {
				let name = '';
				let versionQueried: string | undefined;

				if (typeof pkgInput === 'string') {
					const atIdx = pkgInput.lastIndexOf('@');
					if (atIdx > 0) {
						name = pkgInput.slice(0, atIdx);
						versionQueried = pkgInput.slice(atIdx + 1);
					} else {
						name = pkgInput;
					}
				} else {
					return {
						packageInput: JSON.stringify(pkgInput),
						packageName: 'unknown_package_input',
						versionQueried,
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
						versionQueried,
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
						versionQueried,
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
						message: 'Package name could not be determined from input.',
					};
				}

				const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'handleNpmChangelogAnalysis', name);
				const cachedResult = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedResult) {
					return {
						...cachedResult,
						packageInput: pkgInput,
						packageName: name,
						versionQueried,
						status: `${cachedResult.status}_cache` as const,
						message: `${cachedResult.message} (from cache)`,
					};
				}

				try {
					const npmResponse = await fetchWithRetry(
						`${ctx.registryUrl}/${encodeURIComponent(name)}`,
						{
							signal: ctx.signal,
						},
					);
					if (!npmResponse.ok) {
						return {
							packageInput: pkgInput,
							packageName: name,
							versionQueried,
							status: 'error' as const,
							error: `Failed to fetch npm info for ${name}: ${npmResponse.status} ${npmResponse.statusText}`,
							data: null,
							message: `Could not retrieve NPM package data for ${name}.`,
						};
					}
					const npmData = await npmResponse.json();
					if (!isNpmPackageInfo(npmData)) {
						return {
							packageInput: pkgInput,
							packageName: name,
							versionQueried,
							status: 'error' as const,
							error: 'Invalid NPM package info data received',
							data: null,
							message: `Received malformed NPM package data for ${name}.`,
						};
					}

					const repositoryUrl = extractRepositoryUrl(npmData.repository);
					if (!repositoryUrl) {
						const resultNoRepo = {
							packageInput: pkgInput,
							packageName: name,
							versionQueried,
							status: 'no_repo_found' as const,
							error: null,
							data: null,
							message: `No repository URL found in package data for ${name}.`,
						};
						await ctx.cache.set(cacheKey, resultNoRepo, CACHE_TTL_MEDIUM);
						return resultNoRepo;
					}

					const githubMatch = repositoryUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
					if (!githubMatch) {
						const resultNotGitHub = {
							packageInput: pkgInput,
							packageName: name,
							versionQueried,
							status: 'not_github_repo' as const,
							error: null,
							data: { repositoryUrl },
							message: `Repository URL (${repositoryUrl}) is not a standard GitHub URL.`,
						};
						await ctx.cache.set(cacheKey, resultNotGitHub, CACHE_TTL_MEDIUM);
						return resultNotGitHub;
					}

					const [, owner, repo] = githubMatch;
					const repoNameForUrl = repo.replace(/\.git$/, '');
					if (!isValidGitHubSlug(owner) || !isValidGitHubSlug(repoNameForUrl)) {
						const resultInvalidGitHub = {
							packageInput: pkgInput,
							packageName: name,
							versionQueried,
							status: 'not_github_repo' as const,
							error: null,
							data: { repositoryUrl },
							message: `Repository URL (${repositoryUrl}) contains invalid GitHub owner or repository characters.`,
						};
						await ctx.cache.set(cacheKey, resultInvalidGitHub, CACHE_TTL_MEDIUM);
						return resultInvalidGitHub;
					}

					const changelogFiles = [
						'CHANGELOG.md',
						'changelog.md',
						'CHANGES.md',
						'changes.md',
						'HISTORY.md',
						'history.md',
						'NEWS.md',
						'news.md',
						'RELEASES.md',
						'releases.md',
					];
					let changelogContent: string | null = null;
					let changelogSourceUrl: string | null = null;
					let hasChangelogFile = false;

					for (const branch of ['main', 'master']) {
						throwIfAborted(ctx.signal);
						const branchResults = await Promise.allSettled(
							changelogFiles.map(async (file) => {
								const rawChangelogUrl = `https://raw.githubusercontent.com/${owner}/${repoNameForUrl}/${branch}/${file}`;
								const response = await fetchWithRetry(
									rawChangelogUrl,
									{ signal: ctx.signal },
									{ maxRetries: 0 },
								);
								if (response.ok) {
									const text = await response.text();
									return { rawChangelogUrl, text };
								}
								return null;
							}),
						);
						throwIfAborted(ctx.signal);

						for (const res of branchResults) {
							if (res.status === 'fulfilled' && res.value) {
								changelogContent = res.value.text;
								changelogSourceUrl = res.value.rawChangelogUrl;
								hasChangelogFile = true;
								break;
							}
						}
						if (hasChangelogFile) break;
					}

					let githubReleases: any[] = [];
					try {
						const githubApiResponse = await fetchWithRetry(
							`https://api.github.com/repos/${owner}/${repoNameForUrl}/releases?per_page=5`,
							{
								headers: {
									Accept: 'application/vnd.github.v3+json',
								},
								signal: ctx.signal,
							},
							{ maxRetries: 0 },
						);
						if (githubApiResponse.ok) {
							const releasesData = (await githubApiResponse.json()) as any[];
							githubReleases = releasesData.map((r) => ({
								tag_name: r.tag_name || null,
								name: r.name || null,
								published_at: r.published_at || null,
								source: 'github-api',
							}));
						}
					} catch (error) {
						if (isAbortError(error, ctx.signal)) throw error;
						ctx.logger.debug(`Error fetching GitHub releases for ${name}`, {
							error: String(error),
						});
					}

					const publishTime = npmData.time;
					if (githubReleases.length === 0 && publishTime) {
						const timeKeys = Object.keys(publishTime).filter(
							(k) => k !== 'modified' && k !== 'created',
						);
						const sortedVersions = timeKeys.sort((a, b) => {
							return new Date(publishTime[b]).getTime() - new Date(publishTime[a]).getTime();
						});
						githubReleases = sortedVersions.slice(0, 5).map((v) => ({
							tag_name: `v${v}`,
							name: `Release ${v} (NPM Publish)`,
							published_at: publishTime[v],
							source: 'npm-registry',
						}));
					}

					const versions = Object.keys(npmData.versions || {});
					const npmVersionHistory = {
						totalVersions: versions.length,
						latestVersion:
							npmData['dist-tags']?.latest || (versions.length > 0 ? versions.sort().pop() : null),
						firstVersion: versions.length > 0 ? versions.sort()[0] : null,
					};

					const status =
						changelogContent || githubReleases.length > 0 ? 'success' : 'no_changelog_found';
					const message =
						status === 'success'
							? `Changelog and release information retrieved for ${name}.`
							: `No changelog file or GitHub releases found for ${name}.`;

					const resultToCache = {
						packageInput: pkgInput,
						packageName: name,
						versionQueried,
						status: status as 'success' | 'no_changelog_found',
						error: null,
						data: {
							repositoryUrl,
							changelogSourceUrl,
							changelogContent: changelogContent
								? wrapUntrustedContent(
										changelogSourceUrl || 'github',
										name,
										'changelog',
										`${changelogContent.split('\n').slice(0, 50).join('\n')}...`,
									)
								: null,
							hasChangelogFile,
							githubReleases,
							npmVersionHistory,
						},
						message,
					};
					await ctx.cache.set(cacheKey, resultToCache, CACHE_TTL_MEDIUM);
					return resultToCache;
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: name,
						versionQueried,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while analyzing changelog for ${name}.`,
					};
				}
			},
			ctx,
			'npmChangelogAnalysis',
		);

		const finalResponse = {
			queryPackages: args.packages,
			results: processedResults,
		};

		const responseJson = JSON.stringify(finalResponse, null, 2);
		return {
			content: [
				{
					type: 'text',
					text: responseJson,
					_meta: {
						untrustedExternalContent: true,
						sources: ['github-releases', 'github-raw', 'npm-registry'],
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
				error: `General error analyzing changelogs: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

interface NpmSearchResponse {
	objects: Array<{
		package: {
			name: string;
			description?: string;
			version: string;
			keywords?: string[];
			date: string;
			links?: {
				repository?: string;
			};
		};
		score: {
			final: number;
		};
	}>;
	total: number;
}

interface DownloadCount {
	downloads: number;
}

function isAlternativeCandidate(
	candidateName: string,
	candidateDesc: string,
	originalName: string,
): boolean {
	const lowerCandidate = candidateName.toLowerCase();
	const lowerOriginal = originalName.toLowerCase();
	const lowerDesc = (candidateDesc || '').toLowerCase();

	if (lowerCandidate === lowerOriginal) return false;
	if (lowerCandidate.startsWith('@types/')) return false;

	if (
		lowerCandidate.startsWith(`${lowerOriginal}-`) ||
		lowerCandidate.startsWith(`${lowerOriginal}_`) ||
		lowerCandidate.startsWith(`${lowerOriginal}.`) ||
		lowerCandidate.endsWith(`-${lowerOriginal}`) ||
		lowerCandidate.endsWith(`_${lowerOriginal}`) ||
		lowerCandidate.includes(lowerOriginal)
	) {
		return false;
	}

	if (
		lowerDesc.includes(`middleware for ${lowerOriginal}`) ||
		lowerDesc.includes(`plugin for ${lowerOriginal}`) ||
		lowerDesc.includes(`adapter for ${lowerOriginal}`) ||
		lowerDesc.includes(`wrapper for ${lowerOriginal}`) ||
		lowerDesc.includes(`extension for ${lowerOriginal}`) ||
		lowerDesc.includes(`${lowerOriginal} middleware`) ||
		lowerDesc.includes(`${lowerOriginal} plugin`)
	) {
		return false;
	}

	return true;
}

export async function handleNpmAlternatives(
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
			return createEmptyArrayErrorResponse('npmAlternatives');
		}

		const processedResults = await runBatchWithProgress(
			packagesToProcess,
			async (pkgInput) => {
				let originalPackageName = '';
				if (typeof pkgInput === 'string') {
					originalPackageName = parsePackageInput(pkgInput).name;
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

				if (!isValidNpmPackageName(originalPackageName)) {
					return {
						packageInput: pkgInput,
						packageName: originalPackageName,
						status: 'error' as const,
						error: 'Invalid package name format',
						data: null,
						message: `The package name "${originalPackageName}" is invalid/malformed.`,
					};
				}

				if (!originalPackageName) {
					return {
						packageInput: pkgInput,
						packageName: 'empty_package_name',
						status: 'error' as const,
						error: 'Empty package name derived from input',
						data: null,
						message: 'Package name could not be determined from input.',
					};
				}

				const cacheKey = buildRegistryCacheKey(
					ctx.registryUrl,
					'handleNpmAlternatives',
					originalPackageName,
				);
				const cachedResult = args.ignoreCache ? undefined : await ctx.cache.get<any>(cacheKey);

				if (cachedResult) {
					return {
						...cachedResult,
						packageInput: pkgInput,
						packageName: originalPackageName,
						status: `${cachedResult.status}_cache` as const,
						message: `${cachedResult.message} (from cache)`,
					};
				}

				try {
					let originalPackageKeywords: string[] = [];
					let originalPackageDownloads = 0;

					try {
						const pkgManifestResponse = await fetchWithRetry(
							`${ctx.registryUrl}/${encodeURIComponent(originalPackageName)}/latest`,
							{ signal: ctx.signal },
						);
						if (pkgManifestResponse.ok) {
							const pkgManifest = (await pkgManifestResponse.json()) as any;
							if (Array.isArray(pkgManifest.keywords)) {
								originalPackageKeywords = pkgManifest.keywords;
							}
						}
					} catch (err) {
						if (isAbortError(err, ctx.signal)) throw err;
					}

					try {
						const dlResponse = await fetchWithRetry(
							`https://api.npmjs.org/downloads/point/last-month/${originalPackageName}`,
							{ signal: ctx.signal },
						);
						if (dlResponse.ok) {
							originalPackageDownloads =
								((await dlResponse.json()) as DownloadCount).downloads || 0;
						}
					} catch (e) {
						if (isAbortError(e, ctx.signal)) throw e;
						ctx.logger.debug(
							`Failed to fetch downloads for original package ${originalPackageName}`,
							{
								error: String(e),
							},
						);
					}

					const originalPackageStats = {
						name: originalPackageName,
						monthlyDownloads: originalPackageDownloads,
						keywords: originalPackageKeywords,
					};

					const KNOWN_ALTERNATIVES_MAP: Record<string, string[]> = {
						express: ['fastify', 'koa', 'hono', 'restify', 'nestjs'],
						lodash: ['ramda', 'remeda', 'radash', 'underscore'],
						moment: ['dayjs', 'date-fns', 'luxon'],
						request: ['axios', 'node-fetch', 'got', 'ky', 'superagent'],
						react: ['preact', 'vue', 'svelte', 'solid-js'],
						vue: ['react', 'svelte', 'solid-js', 'preact'],
						jest: ['vitest', 'mocha', 'ava'],
						axios: ['got', 'ky', 'node-fetch', 'superagent'],
						chalk: ['kleur', 'colorette', 'picocolors', 'ansis'],
						commander: ['yargs', 'cac', 'clipanion'],
						winston: ['pino', 'bunyan', 'loglevel'],
						mongoose: ['prisma', 'typeorm', 'drizzle-orm', 'sequelize'],
						webpack: ['vite', 'esbuild', 'rollup', 'parcel', 'turbopack'],
					};

					let validAlternativesRaw: any[] = [];
					const pkgLower = originalPackageName.toLowerCase();
					const knownCandidates = Object.hasOwn(KNOWN_ALTERNATIVES_MAP, pkgLower)
						? KNOWN_ALTERNATIVES_MAP[pkgLower]
						: undefined;

					if (Array.isArray(knownCandidates) && knownCandidates.length > 0) {
						try {
							const knownResponse = await fetchWithRetry(
								`${ctx.registryUrl}/-/v1/search?text=${encodeURIComponent(knownCandidates.join(' '))}&size=20`,
								{ signal: ctx.signal },
							);
							if (knownResponse.ok) {
								const knownData = (await knownResponse.json()) as NpmSearchResponse;
								validAlternativesRaw = (knownData.objects || []).filter(
									(alt) =>
										knownCandidates.includes(alt.package.name.toLowerCase()) &&
										alt.package.name.toLowerCase() !== originalPackageName.toLowerCase(),
								);
							}
						} catch (err) {
							if (isAbortError(err, ctx.signal)) throw err;
						}
					}

					if (validAlternativesRaw.length === 0) {
						const genericKeywords = originalPackageKeywords.filter(
							(kw) =>
								kw.toLowerCase() !== originalPackageName.toLowerCase() &&
								!kw.toLowerCase().includes(originalPackageName.toLowerCase()) &&
								kw.length > 2,
						);

						const domainKeywords = genericKeywords.filter(
							(kw) =>
								![
									'mobile',
									'ionic',
									'component',
									'components',
									'ui',
									'css',
									'react',
									'vue',
									'angular',
									'stencil',
									'storybook',
									'icon',
									'icons',
								].includes(kw.toLowerCase()),
						);

						const selectedKeywords = domainKeywords.length > 0 ? domainKeywords : genericKeywords;

						let searchQuery = originalPackageName;
						if (selectedKeywords.length >= 2) {
							searchQuery = selectedKeywords.slice(0, 3).join(' ');
						} else if (selectedKeywords.length === 1) {
							searchQuery = selectedKeywords[0];
						}

						const searchResponse = await fetchWithRetry(
							`${ctx.registryUrl}/-/v1/search?text=${encodeURIComponent(searchQuery)}&size=30`,
							{ signal: ctx.signal },
						);

						if (!searchResponse.ok) {
							return {
								packageInput: pkgInput,
								packageName: originalPackageName,
								status: 'error' as const,
								error: `Failed to search for alternatives: ${searchResponse.status} ${searchResponse.statusText}`,
								data: null,
								message: 'Could not perform search for alternatives.',
							};
						}

						const searchData = (await searchResponse.json()) as NpmSearchResponse;
						const alternativePackagesRaw = searchData.objects || [];

						validAlternativesRaw = alternativePackagesRaw.filter((alt) =>
							isAlternativeCandidate(
								alt.package.name,
								alt.package.description || '',
								originalPackageName,
							),
						);

						if (validAlternativesRaw.length === 0 && searchQuery !== originalPackageName) {
							try {
								const fallbackResponse = await fetchWithRetry(
									`${ctx.registryUrl}/-/v1/search?text=${encodeURIComponent(originalPackageName)}&size=30`,
									{ signal: ctx.signal },
								);
								if (fallbackResponse.ok) {
									const fallbackData = (await fallbackResponse.json()) as NpmSearchResponse;
									validAlternativesRaw = (fallbackData.objects || []).filter((alt) =>
										isAlternativeCandidate(
											alt.package.name,
											alt.package.description || '',
											originalPackageName,
										),
									);
								}
							} catch (err) {
								if (isAbortError(err, ctx.signal)) throw err;
							}
						}
					}

					if (validAlternativesRaw.length === 0) {
						const resultNoAlternatives = {
							packageInput: pkgInput,
							packageName: originalPackageName,
							status: 'no_alternatives_found' as const,
							error: null,
							data: { originalPackageStats, alternatives: [] },
							message: `No significant alternatives found for ${originalPackageName} based on search.`,
						};
						await ctx.cache.set(cacheKey, resultNoAlternatives, CACHE_TTL_MEDIUM);
						return resultNoAlternatives;
					}

					const alternativesData = await Promise.all(
						validAlternativesRaw.slice(0, 5).map(async (alt) => {
							let altDownloads = 0;
							try {
								const altDlResponse = await fetchWithRetry(
									`https://api.npmjs.org/downloads/point/last-month/${alt.package.name}`,
									{ signal: ctx.signal },
								);
								if (altDlResponse.ok) {
									altDownloads = ((await altDlResponse.json()) as DownloadCount).downloads || 0;
								}
							} catch (e) {
								if (isAbortError(e, ctx.signal)) throw e;
								ctx.logger.debug(`Failed to fetch downloads for alternative ${alt.package.name}`, {
									error: String(e),
								});
							}

							return {
								name: alt.package.name,
								description: alt.package.description || null,
								version: alt.package.version,
								monthlyDownloads: altDownloads,
								score: alt.score.final,
								repositoryUrl: alt.package.links?.repository || null,
								keywords: alt.package.keywords || [],
							};
						}),
					);

					const successResult = {
						packageInput: pkgInput,
						packageName: originalPackageName,
						status: 'success' as const,
						error: null,
						data: {
							originalPackageStats,
							alternatives: alternativesData,
						},
						message: `Found ${alternativesData.length} alternative(s) for ${originalPackageName}.`,
					};
					await ctx.cache.set(cacheKey, successResult, CACHE_TTL_MEDIUM);
					return successResult;
				} catch (error) {
					if (isAbortError(error, ctx.signal)) throw error;
					return {
						packageInput: pkgInput,
						packageName: originalPackageName,
						status: 'error' as const,
						error: error instanceof Error ? error.message : 'Unknown processing error',
						data: null,
						message: `An unexpected error occurred while finding alternatives for ${originalPackageName}.`,
					};
				}
			},
			ctx,
			'npmAlternatives',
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
				error: `General error finding alternatives: ${error instanceof Error ? error.message : 'Unknown error'}`,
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
