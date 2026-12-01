import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

describe('fetchWithRetry', () => {
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.useRealTimers();
		fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	test('should successfully make a request on first try', async () => {
		const { fetchWithRetry } = await import('../../index');

		fetchMock.mockImplementation(() =>
			Promise.resolve({
				ok: true,
				status: 200,
				json: () => Promise.resolve({ success: true }),
				headers: new Map(),
			}),
		);

		const response = await fetchWithRetry('https://example.com/api', {}, { skipThrottle: true });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const data = await response.json();
		expect(data.success).toBe(true);
	});

	test('should retry on 429 status code', async () => {
		vi.useFakeTimers();
		const { fetchWithRetry } = await import('../../index');

		fetchMock
			.mockImplementationOnce(() =>
				Promise.resolve({
					status: 429,
					headers: new Map(),
				}),
			)
			.mockImplementationOnce(() =>
				Promise.resolve({
					status: 200,
					json: () => Promise.resolve({ success: true }),
					headers: new Map(),
				}),
			);

		const fetchPromise = fetchWithRetry(
			'https://example.com/api',
			{},
			{ maxRetries: 1, skipThrottle: true },
		);

		await vi.runAllTimersAsync();

		const response = await fetchPromise;
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(response.status).toBe(200);
	});

	test('should retry on 500 status code', async () => {
		vi.useFakeTimers();
		const { fetchWithRetry } = await import('../../index');

		fetchMock
			.mockImplementationOnce(() =>
				Promise.resolve({
					status: 500,
					headers: new Map(),
				}),
			)
			.mockImplementationOnce(() =>
				Promise.resolve({
					status: 200,
					json: () => Promise.resolve({ success: true }),
					headers: new Map(),
				}),
			);

		const fetchPromise = fetchWithRetry(
			'https://example.com/api',
			{},
			{ maxRetries: 1, skipThrottle: true },
		);
		await vi.runAllTimersAsync();
		const response = await fetchPromise;
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(response.status).toBe(200);
	});

	test('should not retry on 404 status code', async () => {
		const { fetchWithRetry } = await import('../../index');

		fetchMock.mockImplementation(() =>
			Promise.resolve({
				status: 404,
				headers: new Map(),
			}),
		);

		const response = await fetchWithRetry(
			'https://example.com/api',
			{},
			{ maxRetries: 3, skipThrottle: true },
		);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(response.status).toBe(404);
	});

	test('should retry on network error/rejection', async () => {
		vi.useFakeTimers();
		const { fetchWithRetry } = await import('../../index');

		fetchMock
			.mockImplementationOnce(() => Promise.reject(new Error('Network Error')))
			.mockImplementationOnce(() =>
				Promise.resolve({
					status: 200,
					json: () => Promise.resolve({ success: true }),
					headers: new Map(),
				}),
			);

		const fetchPromise = fetchWithRetry(
			'https://example.com/api',
			{},
			{ maxRetries: 1, skipThrottle: true },
		);
		await vi.runAllTimersAsync();
		const response = await fetchPromise;
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(response.status).toBe(200);
	});

	test('should abort hanging request when timeoutMs is exceeded', async () => {
		const { fetchWithRetry } = await import('../../index');

		fetchMock.mockImplementation((_url: string, opts: { signal?: AbortSignal }) => {
			return new Promise((_resolve, reject) => {
				if (opts?.signal) {
					opts.signal.addEventListener('abort', () => {
						reject(new DOMException('The operation was aborted', 'AbortError'));
					});
				}
			});
		});

		await expect(
			fetchWithRetry(
				'https://example.com/slow',
				{},
				{ maxRetries: 0, skipThrottle: true, timeoutMs: 30 },
			),
		).rejects.toThrow(/aborted|timed out/i);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test('should abort immediately during retry backoff when options.signal aborts', async () => {
		vi.useFakeTimers();
		const { fetchWithRetry } = await import('../../index');
		const controller = new AbortController();

		fetchMock.mockImplementation(() =>
			Promise.resolve({
				status: 503,
				headers: new Headers(),
			}),
		);

		const fetchPromise = fetchWithRetry(
			'https://example.com/backoff-abort',
			{ signal: controller.signal },
			{ maxRetries: 3, skipThrottle: true },
		);

		// Permitir que se ejecute el primer intento y entre en el backoff de 1000ms
		await vi.advanceTimersByTimeAsync(50);
		controller.abort();

		await expect(fetchPromise).rejects.toThrow(/aborted/i);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test('should cap Retry-After delay to 30_000 ms', async () => {
		vi.useFakeTimers();
		const { fetchWithRetry } = await import('../../index');

		fetchMock
			.mockImplementationOnce(() =>
				Promise.resolve({
					status: 429,
					headers: new Headers({ 'Retry-After': '3600' }),
				}),
			)
			.mockImplementationOnce(() =>
				Promise.resolve({
					status: 200,
					ok: true,
					json: () => Promise.resolve({ ok: true }),
					headers: new Headers(),
				}),
			);

		const fetchPromise = fetchWithRetry(
			'https://example.com/rate-limited',
			{},
			{ maxRetries: 1, skipThrottle: true },
		);

		// A los 29_999 ms aún no debe haber reintentado
		await vi.advanceTimersByTimeAsync(29_999);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Al cruzar los 30_000 ms se dispara el reintento (sin esperar 3600s)
		await vi.advanceTimersByTimeAsync(2);
		const res = await fetchPromise;
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(res.status).toBe(200);
	});

	test('should reject immediately if options.signal is already aborted', async () => {
		const { fetchWithRetry } = await import('../../index');
		const controller = new AbortController();
		controller.abort();

		await expect(
			fetchWithRetry('https://example.com/aborted', { signal: controller.signal }),
		).rejects.toThrow(/aborted/i);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
