const HTTP_MAX_RETRIES = 3;
const HTTP_INITIAL_BACKOFF_MS = 1000;
const HTTP_MAX_CONCURRENT_REQUESTS = 5;
const HTTP_REQUEST_TIMEOUT_MS = 15_000;
const HTTP_MAX_RETRY_AFTER_MS = 30_000;

const DEFAULT_HEADERS: Record<string, string> = {
	Accept: 'application/json',
	'User-Agent': 'NPM-Sentinel-MCP/2.x',
};

export interface ConcurrencyLimiter {
	acquire(signal?: AbortSignal): Promise<void>;
	release(): void;
}

export function createConcurrencyLimiter(
	maxConcurrent = HTTP_MAX_CONCURRENT_REQUESTS,
): ConcurrencyLimiter {
	let activeRequests = 0;
	const requestQueue: Array<() => void> = [];

	return {
		acquire(signal?: AbortSignal): Promise<void> {
			if (signal?.aborted) {
				return Promise.reject(
					signal.reason ?? new DOMException('The operation was aborted', 'AbortError'),
				);
			}
			if (activeRequests < maxConcurrent) {
				activeRequests++;
				return Promise.resolve();
			}
			return new Promise((resolve, reject) => {
				const grant = () => {
					if (signal) {
						signal.removeEventListener('abort', onAbort);
					}
					activeRequests++;
					resolve();
				};
				const onAbort = () => {
					const idx = requestQueue.indexOf(grant);
					if (idx !== -1) {
						requestQueue.splice(idx, 1);
					}
					reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'));
				};
				if (signal) {
					signal.addEventListener('abort', onAbort, { once: true });
				}
				requestQueue.push(grant);
			});
		},
		release(): void {
			activeRequests = Math.max(0, activeRequests - 1);
			const next = requestQueue.shift();
			if (next) next();
		},
	};
}

const defaultLimiter = createConcurrencyLimiter(HTTP_MAX_CONCURRENT_REQUESTS);

function combineSignals(
	externalSignal: AbortSignal | undefined,
	timeoutSignal: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
	if (!externalSignal) {
		return { signal: timeoutSignal, cleanup: () => {} };
	}
	if (typeof AbortSignal.any === 'function') {
		return { signal: AbortSignal.any([externalSignal, timeoutSignal]), cleanup: () => {} };
	}

	const combined = new AbortController();
	const onExternalAbort = () => combined.abort(externalSignal.reason);
	const onTimeoutAbort = () => combined.abort(timeoutSignal.reason);

	if (externalSignal.aborted) {
		combined.abort(externalSignal.reason);
	} else if (timeoutSignal.aborted) {
		combined.abort(timeoutSignal.reason);
	} else {
		externalSignal.addEventListener('abort', onExternalAbort, { once: true });
		timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });
	}

	return {
		signal: combined.signal,
		cleanup: () => {
			externalSignal.removeEventListener('abort', onExternalAbort);
			timeoutSignal.removeEventListener('abort', onTimeoutAbort);
		},
	};
}

function parseRetryAfterMs(
	retryAfterHeader: string | null | undefined,
	fallbackMs: number,
): number {
	if (!retryAfterHeader) return fallbackMs;
	const seconds = Number.parseInt(retryAfterHeader.trim(), 10);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(seconds * 1000, HTTP_MAX_RETRY_AFTER_MS);
	}
	const dateMs = Date.parse(retryAfterHeader);
	if (Number.isFinite(dateMs)) {
		return Math.min(Math.max(0, dateMs - Date.now()), HTTP_MAX_RETRY_AFTER_MS);
	}
	return fallbackMs;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) {
		if (signal?.aborted) {
			return Promise.reject(
				signal.reason ?? new DOMException('The operation was aborted', 'AbortError'),
			);
		}
		return Promise.resolve();
	}
	if (signal?.aborted) {
		return Promise.reject(
			signal.reason ?? new DOMException('The operation was aborted', 'AbortError'),
		);
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

export interface FetchRetryConfig {
	maxRetries?: number;
	skipThrottle?: boolean;
	timeoutMs?: number;
	limiter?: ConcurrencyLimiter;
}

export async function fetchWithRetry(
	url: string,
	options: RequestInit = {},
	config: FetchRetryConfig = {},
): Promise<Response> {
	const externalSignal = options.signal ?? undefined;
	if (externalSignal?.aborted) {
		throw externalSignal.reason ?? new DOMException('The operation was aborted', 'AbortError');
	}

	const maxRetries = config.maxRetries ?? HTTP_MAX_RETRIES;
	const timeoutMs = config.timeoutMs ?? HTTP_REQUEST_TIMEOUT_MS;
	const limiter = config.limiter ?? defaultLimiter;

	const headerRecord: Record<string, string> = { ...DEFAULT_HEADERS };
	if (options.headers) {
		if (options.headers instanceof Headers) {
			options.headers.forEach((value, key) => {
				headerRecord[key] = value;
			});
		} else if (Array.isArray(options.headers)) {
			for (const [key, value] of options.headers) {
				headerRecord[key] = value;
			}
		} else {
			Object.assign(headerRecord, options.headers);
		}
	}

	const mergedOptions: RequestInit = { ...options, headers: headerRecord };

	if (!config.skipThrottle) {
		await limiter.acquire(externalSignal);
	}

	try {
		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			if (externalSignal?.aborted) {
				throw externalSignal.reason ?? new DOMException('The operation was aborted', 'AbortError');
			}

			const controller = new AbortController();
			const timeoutId = setTimeout(
				() => controller.abort(new DOMException('The operation timed out', 'TimeoutError')),
				timeoutMs,
			);
			const { signal, cleanup } = combineSignals(externalSignal, controller.signal);

			try {
				const response = await globalThis.fetch(url, { ...mergedOptions, signal });

				if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
					if (attempt < maxRetries) {
						const fallbackWaitMs = HTTP_INITIAL_BACKOFF_MS * 2 ** attempt;
						const retryAfter = response.headers?.get?.('retry-after');
						const waitMs = parseRetryAfterMs(retryAfter, fallbackWaitMs);
						await response.body?.cancel?.().catch(() => {});
						await sleepWithSignal(waitMs, externalSignal);
						continue;
					}
				}
				return response;
			} catch (err) {
				if (externalSignal?.aborted) {
					throw err;
				}
				if (attempt < maxRetries) {
					const waitMs = HTTP_INITIAL_BACKOFF_MS * 2 ** attempt;
					await sleepWithSignal(waitMs, externalSignal);
					continue;
				}
				throw err;
			} finally {
				clearTimeout(timeoutId);
				cleanup();
			}
		}
		throw new Error('Max retries reached');
	} finally {
		if (!config.skipThrottle) {
			limiter.release();
		}
	}
}
