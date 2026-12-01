import {
	type AuthInfo,
	createMcpHandler,
	hostHeaderValidationResponse,
	type jsonSchemaValidator,
	localhostAllowedHostnames,
	localhostAllowedOrigins,
	type McpHandlerRequestOptions,
	type McpHttpHandler,
	originValidationResponse,
	type PerRequestResponseMode,
	requireBearerAuth,
	type VerifyBearerTokenOptions,
	WebStandardStreamableHTTPServerTransport,
	type WebStandardStreamableHTTPServerTransportOptions,
} from '@modelcontextprotocol/server';
import { createMemoryCache } from './cache.js';
import type { CachePort, Logger } from './core/context.js';
import { createMcpServer } from './server.js';

export {
	type AuthInfo,
	type CachePort,
	createMcpHandler,
	hostHeaderValidationResponse,
	type Logger,
	localhostAllowedHostnames,
	localhostAllowedOrigins,
	type McpHandlerRequestOptions,
	type McpHttpHandler,
	originValidationResponse,
	type PerRequestResponseMode,
	requireBearerAuth,
	type VerifyBearerTokenOptions,
	WebStandardStreamableHTTPServerTransport,
	type WebStandardStreamableHTTPServerTransportOptions,
};

export interface StreamableHttpHandlerOptions {
	npmRegistryUrl?: string;
	legacy?: 'stateless' | 'reject';
	responseMode?: PerRequestResponseMode;
	keepAliveMs?: number;
	maxRequestBodySize?: number;
	onerror?: (error: Error) => void;
	cache?: CachePort;
	logger?: Logger;
	jsonSchemaValidator?: jsonSchemaValidator;
	allowedHosts?: string[];
	allowedOrigins?: string[];
	bearerAuth?: VerifyBearerTokenOptions;
	docs?: {
		readmeText?: string;
		mcpSpecText?: string;
		loadDoc?: (filename: string) => string | undefined | Promise<string | undefined>;
	};
	version?: string;
	enableSkills?: boolean;
}

export type StreamableHttpRequestHandler = ((
	request: Request,
	options?: McpHandlerRequestOptions,
) => Promise<Response>) &
	McpHttpHandler;

/**
 * Creates an HTTP request handler utilizing createMcpHandler with Dual-Era support (MCP v1 2025-11-25 + MCP v2 2026-07-28).
 *
 * Runtime-agnostic and free of Node-only built-ins so Cloudflare Workers (`workerd`), Deno, Bun, and Node HTTP servers
 * can consume `@nekzus/mcp-server/http` directly with isolated per-instance registry URL and cache state.
 */
export function createMcpHttpHandler(
	options: StreamableHttpHandlerOptions = {},
): StreamableHttpRequestHandler {
	const instanceCache = options.cache ?? createMemoryCache();
	const bearerGate = options.bearerAuth ? requireBearerAuth(options.bearerAuth) : undefined;

	const handler = createMcpHandler(
		() =>
			createMcpServer({
				config: {
					NPM_REGISTRY_URL: options.npmRegistryUrl,
				},
				version: options.version,
				cache: instanceCache,
				logger: options.logger,
				jsonSchemaValidator: options.jsonSchemaValidator,
				docs: options.docs,
				enableSkills: options.enableSkills,
			}),
		{
			legacy: options.legacy ?? 'stateless',
			responseMode: options.responseMode,
			keepAliveMs: options.keepAliveMs,
			maxRequestBodySize: options.maxRequestBodySize,
			onerror: options.onerror,
		},
	);

	const handleRequest = async (
		request: Request,
		reqOptions?: McpHandlerRequestOptions,
	): Promise<Response> => {
		if (options.allowedHosts && options.allowedHosts.length > 0) {
			const rejectedHost = hostHeaderValidationResponse(request, options.allowedHosts);
			if (rejectedHost) return rejectedHost;
		}
		if (options.allowedOrigins && options.allowedOrigins.length > 0) {
			const rejectedOrigin = originValidationResponse(request, options.allowedOrigins);
			if (rejectedOrigin) return rejectedOrigin;
		}

		let mergedOptions = reqOptions;
		if (bearerGate) {
			const auth = await bearerGate(request);
			if (auth instanceof Response) return auth;
			mergedOptions = { ...reqOptions, authInfo: reqOptions?.authInfo ?? auth };
		}

		return handler.fetch(request, mergedOptions);
	};

	return Object.assign(handleRequest, {
		fetch: handleRequest,
		close: handler.close,
		notify: handler.notify,
		bus: handler.bus,
	});
}
