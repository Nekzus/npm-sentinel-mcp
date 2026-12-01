import type { CallToolResult } from '@modelcontextprotocol/server';
import { CACHE_TTL_SHORT, cacheManager } from '../cache.js';
import { getNpmRegistryUrl } from '../config.js';
import {
	buildRegistryCacheKey,
	type CachePort,
	defaultStderrLogger,
	type HandlerExecutionOptions,
	type Logger,
	normalizeRegistryUrl,
	type ProgressReporter,
} from '../core/context.js';
import { fetchWithRetry } from '../utils/fetch-retry.js';
import { needsVersionResolution, resolvePackageVersion } from '../utils/version-resolver.js';

export type { HandlerExecutionOptions };

const GITHUB_SLUG_REGEX = /^[a-zA-Z0-9._-]+$/;

export interface ResolvedHandlerContext {
	registryUrl: string;
	cache: CachePort;
	signal?: AbortSignal;
	onProgress?: ProgressReporter;
	logger: Logger;
}

export function resolveHandlerContext(options?: HandlerExecutionOptions): ResolvedHandlerContext {
	return {
		registryUrl: normalizeRegistryUrl(options?.npmRegistryUrl || getNpmRegistryUrl()),
		cache: options?.cache ?? cacheManager,
		signal: options?.signal,
		onProgress: options?.onProgress,
		logger: options?.logger ?? defaultStderrLogger,
	};
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (error instanceof DOMException && error.name === 'AbortError') return true;
	if (error instanceof Error && error.name === 'AbortError') return true;
	return false;
}

export function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
	}
}

export async function runBatchWithProgress<TInput, TResult>(
	items: TInput[],
	worker: (item: TInput, index: number) => Promise<TResult>,
	ctx: ResolvedHandlerContext,
	label: string,
): Promise<TResult[]> {
	const total = items.length;
	let completed = 0;

	return Promise.all(
		items.map(async (item, index) => {
			throwIfAborted(ctx.signal);
			try {
				return await worker(item, index);
			} finally {
				completed++;
				if (ctx.onProgress && !ctx.signal?.aborted) {
					try {
						await ctx.onProgress(completed, total, `${label}: ${completed}/${total}`);
					} catch {
						// No interrumpir el lote si falla el reporte de progreso
					}
				}
			}
		}),
	);
}

export function isValidGitHubSlug(value: string): boolean {
	return GITHUB_SLUG_REGEX.test(value) && value !== '.' && value !== '..';
}

export function wrapUntrustedContent(
	source: string,
	pkg: string,
	type: 'readme' | 'changelog',
	content: string,
): string {
	const sanitizedContent = content.replace(
		/<\/untrusted_external_content/gi,
		'&lt;/untrusted_external_content',
	);
	return `<untrusted_external_content source="${source}" package="${pkg}" type="${type}">\n${sanitizedContent}\n</untrusted_external_content>`;
}

export function createEmptyArrayErrorResponse(toolName: string): CallToolResult {
	const errorResponse = JSON.stringify(
		{
			queryPackages: [],
			results: [],
			status: 'error',
			error: 'No package names provided in request',
			message: `The packages parameter for ${toolName} must contain at least one package name.`,
		},
		null,
		2,
	);
	return {
		content: [{ type: 'text', text: errorResponse }],
		isError: true,
	};
}

export function parsePackageInput(pkgInput: string): { name: string; version: string } {
	const atIdx = pkgInput.lastIndexOf('@');
	if (atIdx > 0) {
		return {
			name: pkgInput.slice(0, atIdx),
			version: pkgInput.slice(atIdx + 1) || 'latest',
		};
	}
	return { name: pkgInput, version: 'latest' };
}

export async function resolveVersionIfShorthand(
	name: string,
	version: string,
	ctx: ResolvedHandlerContext,
): Promise<string> {
	if (!needsVersionResolution(version)) {
		return version;
	}
	throwIfAborted(ctx.signal);
	const cacheKey = buildRegistryCacheKey(ctx.registryUrl, 'abbreviatedPackument', name);
	let packument = await ctx.cache.get<any>(cacheKey);
	if (!packument) {
		try {
			const res = await fetchWithRetry(`${ctx.registryUrl}/${encodeURIComponent(name)}`, {
				headers: { Accept: 'application/vnd.npm.install-v1+json' },
				signal: ctx.signal,
			});
			if (res.ok) {
				packument = await res.json();
				await ctx.cache.set(cacheKey, packument, CACHE_TTL_SHORT);
			}
		} catch (error) {
			if (isAbortError(error, ctx.signal)) {
				throw error;
			}
		}
	}
	if (packument) {
		const resolved = resolvePackageVersion(packument, version);
		if (resolved) return resolved;
	}
	return version;
}
