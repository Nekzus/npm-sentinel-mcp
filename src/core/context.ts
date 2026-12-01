import { TRACEPARENT_META_KEY } from '@modelcontextprotocol/server';

export type ProgressReporter = (
	progress: number,
	total: number,
	message?: string,
) => void | Promise<void>;

export interface CachePort {
	get<T>(key: string): T | undefined | Promise<T | undefined>;
	set<T>(key: string, value: T, ttlMs: number): void | Promise<void>;
	clear?(): void | Promise<void>;
}

export interface LogContext {
	traceId?: string;
	[key: string]: unknown;
}

export interface Logger {
	debug(message: string, meta?: LogContext): void;
	info(message: string, meta?: LogContext): void;
	warn(message: string, meta?: LogContext): void;
	error(message: string, meta?: LogContext): void;
}

export interface ExecutionContext {
	npmRegistryUrl: string;
	cache: CachePort;
	signal?: AbortSignal;
	onProgress?: ProgressReporter;
	logger: Logger;
}

export interface HandlerExecutionOptions {
	signal?: AbortSignal;
	onProgress?: ProgressReporter;
	npmRegistryUrl?: string;
	cache?: CachePort;
	logger?: Logger;
}

function formatLogLine(level: string, message: string, meta?: LogContext): string {
	if (!meta || Object.keys(meta).length === 0) {
		return `[${level}] ${message}`;
	}
	return `[${level}] ${message} ${JSON.stringify(meta)}`;
}

/**
 * Logger que escribe exclusivamente en stderr para evitar corromper el canal JSON-RPC en stdout.
 */
export function createStderrLogger(defaultMeta?: LogContext): Logger {
	const mergeMeta = (meta?: LogContext): LogContext | undefined => {
		if (!defaultMeta && !meta) return undefined;
		return { ...defaultMeta, ...meta };
	};

	return {
		debug(message: string, meta?: LogContext): void {
			console.error(formatLogLine('DEBUG', message, mergeMeta(meta)));
		},
		info(message: string, meta?: LogContext): void {
			console.error(formatLogLine('INFO', message, mergeMeta(meta)));
		},
		warn(message: string, meta?: LogContext): void {
			console.error(formatLogLine('WARN', message, mergeMeta(meta)));
		},
		error(message: string, meta?: LogContext): void {
			console.error(formatLogLine('ERROR', message, mergeMeta(meta)));
		},
	};
}

export const defaultStderrLogger: Logger = createStderrLogger();

export function extractTraceId(ctx?: {
	mcpReq?: {
		_meta?: Record<string, unknown>;
		envelope?: Record<string, unknown>;
	};
}): string | undefined {
	const envelopeTrace = ctx?.mcpReq?.envelope?.[TRACEPARENT_META_KEY];
	if (typeof envelopeTrace === 'string' && envelopeTrace.length > 0) {
		return envelopeTrace;
	}
	const metaTrace = ctx?.mcpReq?._meta?.traceparent;
	if (typeof metaTrace === 'string' && metaTrace.length > 0) {
		return metaTrace;
	}
	return undefined;
}

export function normalizeRegistryUrl(url: string): string {
	return url.replace(/\/+$/, '');
}

export function buildRegistryCacheKey(
	registryUrl: string,
	toolName: string,
	...args: (string | number | boolean | undefined | null)[]
): string {
	const normalized = normalizeRegistryUrl(registryUrl);
	return `${normalized}::${toolName}:${args.map((arg) => String(arg)).join(':')}`;
}
