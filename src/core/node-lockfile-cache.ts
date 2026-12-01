import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	createMemoryCache,
	defaultMemoryCache,
	MAX_CACHE_SIZE,
	setDefaultCacheInvalidator,
} from '../cache.js';
import type { CachePort } from './context.js';

const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'] as const;

export interface LockfileInvalidatorOptions {
	cwdProvider?: () => string;
	eagerInit?: boolean;
}

export function createNodeLockfileInvalidator(
	onInvalidate: () => void,
	options: LockfileInvalidatorOptions = {},
): () => void {
	const cwdProvider = options.cwdProvider ?? (() => process.cwd());
	let currentLockfilePath: string | null = null;
	let currentLockfileMtimeMs: number | null = null;
	let currentLockfileSize: number | null = null;
	let currentLockfileHash: string | null = null;

	const getLockfileHash = (): string | null => {
		const cwd = cwdProvider();
		for (const lockfile of LOCKFILES) {
			const fullPath = path.join(cwd, lockfile);
			if (fs.existsSync(fullPath)) {
				try {
					const stat = fs.statSync(fullPath);
					if (
						stat &&
						typeof stat.mtimeMs === 'number' &&
						typeof stat.size === 'number' &&
						fullPath === currentLockfilePath &&
						stat.mtimeMs === currentLockfileMtimeMs &&
						stat.size === currentLockfileSize &&
						currentLockfileHash !== null
					) {
						return currentLockfileHash;
					}
					const content = fs.readFileSync(fullPath);
					const hash = crypto.createHash('md5').update(content).digest('hex');
					if (stat && typeof stat.mtimeMs === 'number' && typeof stat.size === 'number') {
						currentLockfilePath = fullPath;
						currentLockfileMtimeMs = stat.mtimeMs;
						currentLockfileSize = stat.size;
					}
					return hash;
				} catch (error) {
					console.error(`Error reading lockfile ${lockfile}:`, error);
				}
			}
		}
		currentLockfilePath = null;
		currentLockfileMtimeMs = null;
		currentLockfileSize = null;
		return null;
	};

	if (options.eagerInit) {
		currentLockfileHash = getLockfileHash();
	}

	return () => {
		const newHash = getLockfileHash();
		if (newHash !== currentLockfileHash) {
			console.error('[Cache] Lockfile changed, invalidating all cache entries.');
			onInvalidate();
			currentLockfileHash = newHash;
		}
	};
}

export function createNodeLockfileCache(options?: {
	maxSize?: number;
	eagerInit?: boolean;
}): CachePort & { clear(): void; size(): number; checkInvalidation(): void } {
	let checkFn: () => void = () => {};
	const memCache = createMemoryCache({
		maxSize: options?.maxSize ?? MAX_CACHE_SIZE,
		onBeforeGet: () => checkFn(),
	});
	checkFn = createNodeLockfileInvalidator(() => memCache.clear(), {
		eagerInit: options?.eagerInit ?? true,
	});
	return {
		get: memCache.get,
		set: memCache.set,
		clear: memCache.clear,
		size: memCache.size,
		checkInvalidation: () => checkFn(),
	};
}

export function installDefaultNodeLockfileInvalidator(
	options: LockfileInvalidatorOptions = {},
): () => void {
	const checkFn = createNodeLockfileInvalidator(() => defaultMemoryCache.clear(), options);
	setDefaultCacheInvalidator(checkFn);
	return checkFn;
}
