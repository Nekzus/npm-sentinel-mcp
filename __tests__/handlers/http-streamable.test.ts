import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getNpmRegistryUrl } from '../../src/config.js';
import { createMcpHttpHandler } from '../../src/http.js';

describe('createMcpHttpHandler (Dual-Era MCP v1 & v2)', () => {
	const handleRequest = createMcpHttpHandler();
	const defaultHeaders = {
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream',
	};

	function parseResponse(text: string) {
		if (text.includes('data: ')) {
			const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
			if (dataLine) {
				return JSON.parse(dataLine.slice(6).trim());
			}
		}
		return JSON.parse(text);
	}

	function createModernRequest(
		id: string | number,
		method: string,
		params: Record<string, unknown> = {},
	) {
		const mcpNameHeader =
			typeof params.uri === 'string'
				? { 'Mcp-Name': params.uri }
				: typeof params.name === 'string'
					? { 'Mcp-Name': params.name }
					: {};
		return new Request('http://localhost/mcp', {
			method: 'POST',
			headers: {
				...defaultHeaders,
				'Mcp-Method': method,
				'Mcp-Protocol-Version': '2026-07-28',
				...mcpNameHeader,
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id,
				method,
				params: {
					...params,
					_meta: {
						'io.modelcontextprotocol/protocolVersion': '2026-07-28',
						'io.modelcontextprotocol/clientInfo': {
							name: 'test-client',
							version: '1.0.0',
						},
						'io.modelcontextprotocol/clientCapabilities': {},
						...(params._meta as Record<string, unknown> | undefined),
					},
				},
			}),
		});
	}

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('should handle server/discover probe for modern protocol era (2026-07-28)', async () => {
		const request = new Request('http://localhost/mcp', {
			method: 'POST',
			headers: {
				...defaultHeaders,
				'Mcp-Method': 'server/discover',
				'Mcp-Protocol-Version': '2026-07-28',
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 'probe-1',
				method: 'server/discover',
				params: {
					_meta: {
						'io.modelcontextprotocol/protocolVersion': '2026-07-28',
						'io.modelcontextprotocol/clientInfo': {
							name: 'test-client',
							version: '1.0.0',
						},
						'io.modelcontextprotocol/clientCapabilities': {},
					},
				},
			}),
		});

		const response = await handleRequest(request);
		expect(response.status).toBe(200);

		const text = await response.text();
		const parsed = parseResponse(text);
		expect(parsed.id).toBe('probe-1');
		expect(parsed.result?.supportedVersions).toContain('2026-07-28');
		expect(parsed.result?.capabilities).toBeDefined();
	});

	it('should process a tools/list request and return valid JSON-RPC tools list', async () => {
		const request = new Request('http://localhost/mcp', {
			method: 'POST',
			headers: defaultHeaders,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/list',
				params: {},
			}),
		});

		const response = await handleRequest(request);
		expect(response.status).toBe(200);

		const text = await response.text();
		const parsed = parseResponse(text);
		expect(parsed.id).toBe(1);
		expect(parsed.result?.tools).toBeDefined();
		expect(parsed.result.tools.length).toBeGreaterThanOrEqual(19);
	});

	it('should process a resources/list request (Primitive 2: Resources)', async () => {
		const request = new Request('http://localhost/mcp', {
			method: 'POST',
			headers: defaultHeaders,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 2,
				method: 'resources/list',
				params: {},
			}),
		});

		const response = await handleRequest(request);
		expect(response.status).toBe(200);

		const text = await response.text();
		const parsed = parseResponse(text);
		expect(parsed.id).toBe(2);
		expect(parsed.result?.resources).toBeDefined();
	});

	it('should process a prompts/list request (Primitive 3: Prompts)', async () => {
		const request = new Request('http://localhost/mcp', {
			method: 'POST',
			headers: defaultHeaders,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 3,
				method: 'prompts/list',
				params: {},
			}),
		});

		const response = await handleRequest(request);
		expect(response.status).toBe(200);

		const text = await response.text();
		const parsed = parseResponse(text);
		expect(parsed.id).toBe(3);
		expect(parsed.result?.prompts).toBeDefined();
	});

	it('should process a tool execution request (npmLatest) with structured output', async () => {
		const request = new Request('http://localhost/mcp', {
			method: 'POST',
			headers: defaultHeaders,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 4,
				method: 'tools/call',
				params: {
					name: 'npmLatest',
					arguments: { packages: ['express'] },
				},
			}),
		});

		const response = await handleRequest(request);
		expect(response.status).toBe(200);

		const text = await response.text();
		const parsed = parseResponse(text);
		expect(parsed.id).toBe(4);
		expect(parsed.result?.content).toBeDefined();
		expect(parsed.result?.structuredContent).toBeDefined();
	});

	it('should return 400 for malformed JSON request body', async () => {
		const request = new Request('http://localhost/mcp', {
			method: 'POST',
			headers: defaultHeaders,
			body: 'invalid-json-payload',
		});

		const response = await handleRequest(request);
		expect(response.status).toBe(400);
	});

	it('should isolate NPM_REGISTRY_URL and cache between concurrent handler instances', async () => {
		const originalGlobalUrl = getNpmRegistryUrl();
		const fetchMock = vi.fn().mockImplementation((url: string) => {
			if (url.startsWith('https://registry-a.example.com/')) {
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () => Promise.resolve({ name: 'iso-pkg', version: '1.0.0' }),
				});
			}
			if (url.startsWith('https://registry-b.example.com/')) {
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () => Promise.resolve({ name: 'iso-pkg', version: '2.0.0' }),
				});
			}
			return Promise.resolve({ ok: false, status: 404, statusText: 'Not Found' });
		});
		vi.stubGlobal('fetch', fetchMock);

		const handlerA = createMcpHttpHandler({ npmRegistryUrl: 'https://registry-a.example.com/' });
		const handlerB = createMcpHttpHandler({ npmRegistryUrl: 'https://registry-b.example.com/' });

		expect(getNpmRegistryUrl()).toBe(originalGlobalUrl);

		const makeCall = (id: number) =>
			new Request('http://localhost/mcp', {
				method: 'POST',
				headers: defaultHeaders,
				body: JSON.stringify({
					jsonrpc: '2.0',
					id,
					method: 'tools/call',
					params: {
						name: 'npmLatest',
						arguments: { packages: ['iso-pkg'] },
					},
				}),
			});

		const [resA, resB] = await Promise.all([
			handlerA.fetch(makeCall(1)),
			handlerB.fetch(makeCall(2)),
		]);
		const parsedA = parseResponse(await resA.text());
		const parsedB = parseResponse(await resB.text());

		expect(parsedA.result?.structuredContent?.results?.[0]?.data?.version).toBe('1.0.0');
		expect(parsedB.result?.structuredContent?.results?.[0]?.data?.version).toBe('2.0.0');

		// Segunda llamada a handlerA debe usar su caché aislada (version 1.0.0) sin golpear fetch
		const resA2 = await handlerA.fetch(makeCall(3));
		const parsedA2 = parseResponse(await resA2.text());
		expect(parsedA2.result?.structuredContent?.results?.[0]?.status).toBe('success_cache');
		expect(parsedA2.result?.structuredContent?.results?.[0]?.data?.version).toBe('1.0.0');
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('should return CacheHint on 2026-07-28 tools/list and serve embedded docs without node:fs', async () => {
		const embeddedHandler = createMcpHttpHandler({
			docs: {
				readmeText: '# Embedded Worker README',
				mcpSpecText: 'Embedded MCP Spec',
			},
		});

		const toolsRes = await embeddedHandler.fetch(createModernRequest('tools-1', 'tools/list'));
		const toolsJson = parseResponse(await toolsRes.text());
		expect(toolsJson.result?.ttlMs).toBe(3_600_000);
		expect(toolsJson.result?.cacheScope).toBe('public');

		const readRes = await embeddedHandler.fetch(
			createModernRequest('read-1', 'resources/read', { uri: 'doc://server/readme' }),
		);
		const readJson = parseResponse(await readRes.text());
		expect(readJson.result?.contents?.[0]?.text).toBe('# Embedded Worker README');
		expect(readJson.result?.ttlMs).toBe(3_600_000);
		expect(readJson.result?.cacheScope).toBe('public');

		const methodologyRes = await embeddedHandler.fetch(
			createModernRequest('read-methodology', 'resources/read', {
				uri: 'doc://server/methodology',
			}),
		);
		const methodologyJson = parseResponse(await methodologyRes.text());
		expect(methodologyJson.result?.contents?.[0]?.text).toContain('getLocalPackageMetrics');
		expect(methodologyJson.result?.ttlMs).toBe(3_600_000);

		const promptsRes = await embeddedHandler.fetch(
			createModernRequest('prompts-1', 'prompts/list'),
		);
		const promptsJson = parseResponse(await promptsRes.text());
		expect(promptsJson.result?.prompts).toHaveLength(4);
	});

	it('should return ResourceNotFoundError (-32602 with uri) when resource is missing or docs are not configured', async () => {
		const isolatedHandler = createMcpHttpHandler({ docs: {} });
		const missingRes = await isolatedHandler.fetch(
			createModernRequest('missing-1', 'resources/read', { uri: 'doc://nonexistent/missing' }),
		);
		const missingParsed = parseResponse(await missingRes.text());
		expect(missingParsed.error?.code).toBe(-32602);
		expect(missingParsed.error?.data?.uri).toBe('doc://nonexistent/missing');

		const unconfiguredReadmeRes = await isolatedHandler.fetch(
			createModernRequest('missing-readme', 'resources/read', { uri: 'doc://server/readme' }),
		);
		const unconfiguredReadmeParsed = parseResponse(await unconfiguredReadmeRes.text());
		expect(unconfiguredReadmeParsed.error?.code).toBe(-32602);
		expect(unconfiguredReadmeParsed.error?.data?.uri).toBe('doc://server/readme');

		const unconfiguredSpecRes = await isolatedHandler.fetch(
			createModernRequest('missing-spec', 'resources/read', { uri: 'doc://mcp/specification' }),
		);
		const unconfiguredSpecParsed = parseResponse(await unconfiguredSpecRes.text());
		expect(unconfiguredSpecParsed.error?.code).toBe(-32602);
		expect(unconfiguredSpecParsed.error?.data?.uri).toBe('doc://mcp/specification');
	});

	it('should expose SEP-2640 skills/list, skills/get, and resources/directory/read on 2026-07-28', async () => {
		const listRes = await handleRequest.fetch(createModernRequest('skills-1', 'skills/list'));
		const listJson = parseResponse(await listRes.text());
		const skills = listJson.result?.skills as Array<{ uri: string; frontmatter: { name: string } }>;
		expect(Array.isArray(skills)).toBe(true);
		expect(skills.map((s) => s.frontmatter.name)).toEqual([
			'npm-dependency-health',
			'npm-migration-evaluation',
			'npm-package-triage',
			'npm-security-audit',
		]);
		expect(listJson.result?.ttlMs).toBe(3_600_000);

		const getRes = await handleRequest.fetch(
			createModernRequest('skills-2', 'skills/get', {
				uri: 'skill://npm-security-audit/SKILL.md',
			}),
		);
		const getJson = parseResponse(await getRes.text());
		expect(getJson.result?.skill?.frontmatter?.name).toBe('npm-security-audit');
		expect(getJson.result?.skill?.resources).toHaveLength(2);
		expect(getJson.result?.skill?.resources?.[0]?.digest).toMatch(/^sha256:/);
		expect(getJson.result?.skill?.resources?.[1]?.digest).toMatch(/^sha256:/);

		const dirReadRes = await handleRequest.fetch(
			createModernRequest('skills-dir-read', 'resources/directory/read', {
				uri: 'skill://npm-security-audit',
			}),
		);
		const dirReadJson = parseResponse(await dirReadRes.text());
		expect(dirReadJson.result?.resources?.map((r: { uri: string }) => r.uri)).toEqual([
			'skill://npm-security-audit/SKILL.md',
			'skill://npm-security-audit/references',
		]);

		const refReadRes = await handleRequest.fetch(
			createModernRequest('skills-ref-read', 'resources/read', {
				uri: 'skill://npm-security-audit/references/security-signals.md',
			}),
		);
		const refReadJson = parseResponse(await refReadRes.text());
		expect(refReadJson.result?.contents?.[0]?.text).toContain(
			'Security Signal Interpretation Reference',
		);

		const dirAsFileRes = await handleRequest.fetch(
			createModernRequest('skills-dir-as-file', 'resources/read', {
				uri: 'skill://npm-security-audit',
			}),
		);
		const dirAsFileJson = parseResponse(await dirAsFileRes.text());
		expect(dirAsFileJson.error?.code).toBe(-32602);

		const invalidGetRes = await handleRequest.fetch(
			createModernRequest('skills-invalid', 'skills/get', {
				uri: 'not-a-valid-uri',
			}),
		);
		const invalidGetJson = parseResponse(await invalidGetRes.text());
		expect(invalidGetJson.error?.code).toBe(-32602);

		const badSkillReadRes = await handleRequest.fetch(
			createModernRequest('skills-bad-read', 'resources/read', {
				uri: 'skill://npm-security-audit/%E0%A4%A',
			}),
		);
		const badSkillReadJson = parseResponse(await badSkillReadRes.text());
		expect(badSkillReadJson.error?.code).toBe(-32602);
	});

	it('should enforce bearerAuth verifier and scopes on modern HTTP requests', async () => {
		const authedHandler = createMcpHttpHandler({
			bearerAuth: {
				requiredScopes: ['mcp:read'],
				verifier: {
					verifyAccessToken: async (token) => {
						if (token === 'valid-token') {
							return {
								token,
								clientId: 'client-1',
								scopes: ['mcp:read'],
								expiresAt: Math.floor(Date.now() / 1000) + 300,
							};
						}
						return {
							token,
							clientId: 'client-limited',
							scopes: ['other:scope'],
							expiresAt: Math.floor(Date.now() / 1000) + 300,
						};
					},
				},
			},
		});

		const missingAuthRes = await authedHandler.fetch(createModernRequest('auth-1', 'tools/list'));
		expect(missingAuthRes.status).toBe(401);

		const insufficientScopeReq = createModernRequest('auth-2', 'tools/list');
		insufficientScopeReq.headers.set('Authorization', 'Bearer limited-token');
		const insufficientScopeRes = await authedHandler.fetch(insufficientScopeReq);
		expect(insufficientScopeRes.status).toBe(403);

		const validReq = createModernRequest('auth-3', 'tools/list');
		validReq.headers.set('Authorization', 'Bearer valid-token');
		const validRes = await authedHandler.fetch(validReq);
		expect(validRes.status).toBe(200);
		const validJson = parseResponse(await validRes.text());
		expect(validJson.result?.tools).toHaveLength(19);
	});

	it('should validate allowedHosts and allowedOrigins when configured', async () => {
		const guardedHandler = createMcpHttpHandler({
			allowedHosts: ['mcp.example.com'],
			allowedOrigins: ['app.example.com'],
		});

		const badHostReq = new Request('http://evil.com/mcp', {
			method: 'POST',
			headers: { ...defaultHeaders, Host: 'evil.com' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
		});
		const badHostRes = await guardedHandler.fetch(badHostReq);
		expect(badHostRes.status).toBe(403);

		const badOriginReq = new Request('http://mcp.example.com/mcp', {
			method: 'POST',
			headers: { ...defaultHeaders, Host: 'mcp.example.com', Origin: 'https://evil.com' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
		});
		const badOriginRes = await guardedHandler.fetch(badOriginReq);
		expect(badOriginRes.status).toBe(403);

		const okReq = new Request('http://mcp.example.com/mcp', {
			method: 'POST',
			headers: { ...defaultHeaders, Host: 'mcp.example.com', Origin: 'https://app.example.com' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
		});
		const okRes = await guardedHandler.fetch(okReq);
		expect(okRes.status).toBe(200);
	});

	it('should ensure src/http.ts dependency tree has no Node-only imports or dynamic node: specifiers', () => {
		const visited = new Set<string>();
		const forbiddenMatches: string[] = [];

		const walk = (filePath: string) => {
			const resolved = path.resolve(filePath);
			if (visited.has(resolved) || !fs.existsSync(resolved)) return;
			visited.add(resolved);

			const content = fs.readFileSync(resolved, 'utf8');
			const forbiddenImportRegex =
				/(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](node-fetch|node:[^'"]+|@modelcontextprotocol\/server\/stdio)['"]/g;
			for (const match of content.matchAll(forbiddenImportRegex)) {
				forbiddenMatches.push(`${resolved}: import ${match[1]}`);
			}

			// Detecta cualquier literal o plantilla dinámica con prefijo node: (p. ej. `node:${'fs'}` o 'node:' + 'fs')
			const dynamicNodeSpecifierRegex = /['"`]node:/g;
			for (const match of content.matchAll(dynamicNodeSpecifierRegex)) {
				forbiddenMatches.push(`${resolved}: dynamic/string specifier "${match[0]}"`);
			}

			// Detecta node:<modulo> fuera de anotaciones de tipo TS (donde va seguido de espacio, p. ej. node: any)
			const bareNodeSchemeRegex = /\bnode:(?!\s)/g;
			for (const match of content.matchAll(bareNodeSchemeRegex)) {
				forbiddenMatches.push(`${resolved}: node: reference "${match[0]}"`);
			}

			const relativeImportRegex = /(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g;
			for (const match of content.matchAll(relativeImportRegex)) {
				const rel = match[1].replace(/\.js$/, '.ts');
				const candidate = path.resolve(path.dirname(resolved), rel);
				if (fs.existsSync(candidate)) {
					walk(candidate);
				} else {
					const indexCandidate = candidate.replace(/\.ts$/, `${path.sep}index.ts`);
					walk(indexCandidate);
				}
			}
		};

		walk(path.join(process.cwd(), 'src', 'http.ts'));
		expect(visited.size).toBeGreaterThan(5);
		expect(visited.has(path.resolve('src/core/node-runtime.ts'))).toBe(false);
		expect(visited.has(path.resolve('src/core/node-lockfile-cache.ts'))).toBe(false);
		expect(forbiddenMatches).toEqual([]);
	});
});
