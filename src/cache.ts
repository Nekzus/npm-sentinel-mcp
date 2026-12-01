import type { CachePort } from './core/context.js';

export const CACHE_TTL_SHORT = 5 * 60 * 1000; // 5 minutes
export const CACHE_TTL_MEDIUM = 60 * 60 * 1000; // 1 hour
export const CACHE_TTL_LONG = 6 * 60 * 60 * 1000; // 6 hours
export const CACHE_TTL_VERY_LONG = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_CACHE_SIZE = 500;

export interface CacheEntry<T> {
	data: T;
	expiresAt: number;
}

export interface MemoryCacheOptions {
	maxSize?: number;
	onBeforeGet?: () => void;
}

export interface MemoryCache extends CachePort {
	get<T>(key: string): T | undefined;
	set<T>(key: string, value: T, ttlMilliseconds: number): void;
	clear(): void;
	size(): number;
	store: Map<string, CacheEntry<any>>;
}

export function createMemoryCache(options: MemoryCacheOptions = {}): MemoryCache {
	const maxSize = options.maxSize ?? MAX_CACHE_SIZE;
	const store = new Map<string, CacheEntry<any>>();

	return {
		store,
		get<T>(key: string): T | undefined {
			options.onBeforeGet?.();
			const entry = store.get(key);
			if (entry && entry.expiresAt > Date.now()) {
				return entry.data as T;
			}
			if (entry && entry.expiresAt <= Date.now()) {
				store.delete(key);
			}
			return undefined;
		},
		set<T>(key: string, value: T, ttlMilliseconds: number): void {
			if (ttlMilliseconds <= 0) return;

			const expiresAt = Date.now() + ttlMilliseconds;
			store.set(key, { data: value, expiresAt });

			if (store.size > maxSize) {
				const oldestKey = store.keys().next().value;
				if (oldestKey) {
					store.delete(oldestKey);
				}
			}
		},
		clear(): void {
			store.clear();
		},
		size(): number {
			return store.size;
		},
	};
}

let defaultInvalidatorHook: (() => void) | undefined;

export function setDefaultCacheInvalidator(fn: (() => void) | undefined): void {
	defaultInvalidatorHook = fn;
}

export function checkCacheInvalidation(): void {
	defaultInvalidatorHook?.();
}

export const defaultMemoryCache = createMemoryCache({
	maxSize: MAX_CACHE_SIZE,
	onBeforeGet: () => defaultInvalidatorHook?.(),
});

export const apiCache = defaultMemoryCache.store;

export function generateCacheKey(
	toolName: string,
	...args: (string | number | boolean | undefined | null)[]
): string {
	return `${toolName}:${args.map((arg) => String(arg)).join(':')}`;
}

export function cacheGet<T>(key: string): T | undefined {
	return defaultMemoryCache.get<T>(key);
}

export function cacheSet<T>(key: string, value: T, ttlMilliseconds: number): void {
	defaultMemoryCache.set<T>(key, value, ttlMilliseconds);
}

export const cacheManager = {
	get: cacheGet,
	set: cacheSet,
	clear: () => defaultMemoryCache.clear(),
	generateKey: generateCacheKey,
	size: () => defaultMemoryCache.size(),
};
