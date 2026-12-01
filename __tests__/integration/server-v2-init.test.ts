import { Client } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import {
	DIRECTORY_MIME_TYPE,
	ListSkillsResultSchema,
	RESOURCES_DIRECTORY_READ_METHOD,
	ReadResourceDirectoryResultSchema,
	SKILLS_LIST_METHOD,
	skillsCapabilityOf,
} from '@modelcontextprotocol/core/ext/skills';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import createServer, { createMcpServer } from '../../index';
import { attachSkillsExtension } from '../../src/skills/index.js';

/**
 * MCP v2 Migration Integration Tests
 *
 * Validates that the npm-sentinel-mcp server fully leverages the MCP SDK v2
 * capabilities through in-process client–server communication using
 * InMemoryTransport. No network calls or STDIO pipes are needed.
 *
 * Coverage areas:
 *  - Server initialization and protocol handshake
 *  - Capabilities negotiation (tools, resources, prompts)
 *  - Tool listing, schema validation (Standard Schema / z.object), annotations
 *  - Resource listing and metadata
 *  - Prompt listing and argsSchema
 *  - Tool invocation via JSON-RPC
 *  - Low-level Server access (server.server)
 *  - RegisteredTool return value API (enable/disable/update)
 */

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const EXPECTED_TOOLS = [
	'npmVersions',
	'npmLatest',
	'npmDeps',
	'npmTypes',
	'npmSize',
	'npmVulnerabilities',
	'npmTrends',
	'npmCompare',
	'npmMaintainers',
	'npmScore',
	'npmPackageReadme',
	'npmSearch',
	'npmLicenseCompatibility',
	'npmRepoStats',
	'npmDeprecated',
	'npmChangelogAnalysis',
	'npmAlternatives',
	'npmQuality',
	'npmMaintenance',
] as const;

const EXPECTED_RESOURCES = [
	{ name: 'serverReadme', uri: 'doc://server/readme' },
	{ name: 'serverMethodology', uri: 'doc://server/methodology' },
	{ name: 'mcpSpecification', uri: 'doc://mcp/specification' },
] as const;

const EXPECTED_PROMPTS = [
	'analyze-package',
	'audit-supply-chain',
	'evaluate-migration',
	'triage-new-dependency',
] as const;

// ---------------------------------------------------------------------------
// Test-scoped client–server pair via InMemoryTransport
// ---------------------------------------------------------------------------

let client: Client;

beforeAll(async () => {
	// Instantiate the MCP server through the public factory
	const lowLevelServer = createServer({ config: {} });

	// Create an in-memory transport pair for zero-IO testing
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

	// Connect the low-level Server returned by createServer
	await lowLevelServer.connect(serverTransport);

	// Create and connect a v2 Client
	client = new Client({ name: 'test-client', version: '1.0.0' });
	await client.connect(clientTransport);
});

afterAll(async () => {
	await client.close();
});

// ===========================================================================
// 1. PROTOCOL HANDSHAKE & SERVER INFO
// ===========================================================================

describe('Protocol Handshake', () => {
	test('server should respond with valid serverInfo on initialization', () => {
		const info = client.getServerVersion();
		expect(info).toBeDefined();
		expect(info?.name).toBe('npm-sentinel-mcp');
		expect(info?.version).toBeDefined();
		expect(typeof info?.version).toBe('string');
	});
});

// ===========================================================================
// 2. CAPABILITIES NEGOTIATION
// ===========================================================================

describe('Capabilities Negotiation', () => {
	test('server should declare tools capability', () => {
		const caps = client.getServerCapabilities();
		expect(caps).toBeDefined();
		expect(caps?.tools).toBeDefined();
	});

	test('server should declare resources capability', () => {
		const caps = client.getServerCapabilities();
		expect(caps?.resources).toBeDefined();
	});

	test('server should declare prompts capability', () => {
		const caps = client.getServerCapabilities();
		expect(caps?.prompts).toBeDefined();
	});
});

// ===========================================================================
// 3. TOOL LISTING & SCHEMA VALIDATION
// ===========================================================================

describe('Tool Listing (tools/list)', () => {
	test('server should expose exactly 19 tools', async () => {
		const { tools } = await client.listTools();
		expect(tools).toHaveLength(EXPECTED_TOOLS.length);
	});

	test('every expected tool should be registered', async () => {
		const { tools } = await client.listTools();
		const names = tools.map((t) => t.name);
		for (const expected of EXPECTED_TOOLS) {
			expect(names).toContain(expected);
		}
	});

	test('every tool should have a non-empty description', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(tool.description).toBeDefined();
			expect(tool.description!.length).toBeGreaterThan(0);
		}
	});
});

describe('Tool inputSchema (Standard Schema via z.object)', () => {
	test('every tool should expose a valid JSON Schema as inputSchema', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(tool.inputSchema).toBeDefined();
			expect(tool.inputSchema.type).toBe('object');
			expect(tool.inputSchema.properties).toBeDefined();
		}
	});

	test('all tools with packages param should define it as array of strings', async () => {
		const { tools } = await client.listTools();
		const toolsWithPackages = tools.filter((t) => t.inputSchema.properties?.packages);

		expect(toolsWithPackages.length).toBeGreaterThan(0);

		for (const tool of toolsWithPackages) {
			const packagesSchema = tool.inputSchema.properties!.packages as Record<string, unknown>;
			expect(packagesSchema.type).toBe('array');

			const itemsSchema = packagesSchema.items as Record<string, unknown>;
			expect(itemsSchema.type).toBe('string');
		}
	});

	test('npmSearch should have query (string) and limit (number) in schema', async () => {
		const { tools } = await client.listTools();
		const searchTool = tools.find((t) => t.name === 'npmSearch');
		expect(searchTool).toBeDefined();

		const props = searchTool!.inputSchema.properties!;
		expect(props.query).toBeDefined();
		expect((props.query as Record<string, unknown>).type).toBe('string');
		expect(props.limit).toBeDefined();
		expect((props.limit as Record<string, unknown>).type).toBe('number');
	});

	test('npmTrends should have period as enum in schema', async () => {
		const { tools } = await client.listTools();
		const trendsTool = tools.find((t) => t.name === 'npmTrends');
		expect(trendsTool).toBeDefined();

		const props = trendsTool!.inputSchema.properties!;
		const periodSchema = props.period as Record<string, unknown>;
		expect(periodSchema).toBeDefined();
	});

	test('ignoreCache field should be optional boolean across all tools', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			const props = tool.inputSchema.properties!;
			if (props.ignoreCache) {
				const ignoreCacheSchema = props.ignoreCache as Record<string, unknown>;
				expect(ignoreCacheSchema.type).toBe('boolean');
			}
		}
	});
});

describe('Tool outputSchema & structuredContent (MCP v2 Feature)', () => {
	test('every tool should expose a valid outputSchema with type object', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(tool.outputSchema).toBeDefined();
			expect(tool.outputSchema?.type).toBe('object');
		}
	});

	test('calling a tool should populate structuredContent alongside content', async () => {
		const res = await client.callTool({
			name: 'npmLatest',
			arguments: { packages: ['express'] },
		});
		expect(res.content).toBeDefined();
		expect(res.content.length).toBeGreaterThan(0);
		expect(res.structuredContent).toBeDefined();
		expect(typeof res.structuredContent).toBe('object');

		const structured = res.structuredContent as Record<string, unknown>;
		expect(structured.results).toBeDefined();
		expect(Array.isArray(structured.results)).toBe(true);
	});
});

describe('MCP v2 Icons Metadata (Data URIs)', () => {
	test('every tool should expose icons metadata with Data URIs', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(tool.icons).toBeDefined();
			expect(Array.isArray(tool.icons)).toBe(true);
			expect(tool.icons!.length).toBeGreaterThan(0);
			expect(tool.icons![0].src).toContain('data:image/svg+xml');
			expect(tool.icons![0].mimeType).toBe('image/svg+xml');
		}
	});

	test('every resource should expose icons metadata', async () => {
		const { resources } = await client.listResources();
		for (const resource of resources) {
			expect(resource.icons).toBeDefined();
			expect(Array.isArray(resource.icons)).toBe(true);
			expect(resource.icons!.length).toBeGreaterThan(0);
			expect(resource.icons![0].mimeType).toBe('image/svg+xml');
		}
	});

	test('all 4 prompts should expose icons metadata', async () => {
		const { prompts } = await client.listPrompts();
		expect(prompts).toHaveLength(EXPECTED_PROMPTS.length);
		for (const prompt of prompts) {
			expect(prompt.icons).toBeDefined();
			expect(Array.isArray(prompt.icons)).toBe(true);
			expect(prompt.icons!.length).toBeGreaterThan(0);
			expect(prompt.icons![0].mimeType).toBe('image/svg+xml');
		}
	});
});

describe('Tool Annotations (v2 metadata hints)', () => {
	test('every tool should expose annotations', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(tool.annotations).toBeDefined();
		}
	});

	test('every tool should have a title in annotations', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(tool.annotations?.title).toBeDefined();
			expect(typeof tool.annotations?.title).toBe('string');
			expect(tool.annotations!.title!.length).toBeGreaterThan(0);
		}
	});

	test('all tools should be marked as readOnlyHint=true', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(tool.annotations?.readOnlyHint).toBe(true);
		}
	});

	test('all tools should be marked as openWorldHint=true', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(tool.annotations?.openWorldHint).toBe(true);
		}
	});

	test('idempotentHint should be a boolean for every tool', async () => {
		const { tools } = await client.listTools();
		for (const tool of tools) {
			expect(typeof tool.annotations?.idempotentHint).toBe('boolean');
		}
	});
});

// ===========================================================================
// 4. RESOURCE LISTING & METADATA
// ===========================================================================

describe('Resource Listing (resources/list)', () => {
	test('server should expose exactly 3 resources', async () => {
		const { resources } = await client.listResources();
		expect(resources).toHaveLength(EXPECTED_RESOURCES.length);
	});

	test('resources should have correct names and URIs', async () => {
		const { resources } = await client.listResources();
		for (const expected of EXPECTED_RESOURCES) {
			const resource = resources.find((r) => r.name === expected.name);
			expect(resource).toBeDefined();
			expect(resource!.uri).toBe(expected.uri);
		}
	});

	test('every resource should have a description', async () => {
		const { resources } = await client.listResources();
		for (const resource of resources) {
			expect(resource.description).toBeDefined();
			expect(resource.description!.length).toBeGreaterThan(0);
		}
	});

	test('every resource should have a mimeType', async () => {
		const { resources } = await client.listResources();
		for (const resource of resources) {
			expect(resource.mimeType).toBeDefined();
		}
	});

	test('serverReadme should have text/markdown mimeType', async () => {
		const { resources } = await client.listResources();
		const readme = resources.find((r) => r.name === 'serverReadme');
		expect(readme?.mimeType).toBe('text/markdown');
	});

	test('serverMethodology should have text/markdown mimeType', async () => {
		const { resources } = await client.listResources();
		const methodology = resources.find((r) => r.name === 'serverMethodology');
		expect(methodology?.mimeType).toBe('text/markdown');
		expect(methodology?.annotations?.priority).toBe(0.9);
	});

	test('mcpSpecification should have text/plain mimeType', async () => {
		const { resources } = await client.listResources();
		const spec = resources.find((r) => r.name === 'mcpSpecification');
		expect(spec?.mimeType).toBe('text/plain');
	});
});

// ===========================================================================
// 5. PROMPT LISTING & ARGS SCHEMA
// ===========================================================================

describe('Prompt Listing (prompts/list)', () => {
	test('server should expose exactly 4 prompts', async () => {
		const { prompts } = await client.listPrompts();
		expect(prompts).toHaveLength(EXPECTED_PROMPTS.length);
		const names = prompts.map((p) => p.name);
		for (const expected of EXPECTED_PROMPTS) {
			expect(names).toContain(expected);
		}
	});

	test('analyze-package prompt should be registered with correct metadata', async () => {
		const { prompts } = await client.listPrompts();
		const analyzePrompt = prompts.find((p) => p.name === 'analyze-package');
		expect(analyzePrompt).toBeDefined();
		expect(analyzePrompt!.description).toBe('Analyze an NPM package for security and quality');
	});

	test('analyze-package prompt should declare package and optional focus arguments', async () => {
		const { prompts } = await client.listPrompts();
		const analyzePrompt = prompts.find((p) => p.name === 'analyze-package');

		expect(analyzePrompt!.arguments).toBeDefined();
		expect(analyzePrompt!.arguments!.length).toBeGreaterThanOrEqual(2);

		const pkgArg = analyzePrompt!.arguments!.find((a) => a.name === 'package');
		expect(pkgArg).toBeDefined();
		expect(pkgArg!.required).toBe(true);

		const focusArg = analyzePrompt!.arguments!.find((a) => a.name === 'focus');
		expect(focusArg).toBeDefined();
		expect(focusArg!.required).toBe(false);
	});
});

describe('Prompt Invocation (prompts/get)', () => {
	test('analyze-package should return a message with the package name and focus', async () => {
		const result = await client.getPrompt({
			name: 'analyze-package',
			arguments: { package: 'express', focus: 'security' },
		});
		expect(result.messages).toBeDefined();
		expect(result.messages.length).toBe(1);
		expect(result.messages[0].role).toBe('user');

		const content = result.messages[0].content as { type: string; text: string };
		expect(content.type).toBe('text');
		expect(content.text).toContain('express');
		expect(content.text).toContain('focus="security"');
		expect(content.text).toContain('doc://server/methodology');
	});

	test('audit-supply-chain should reference security tools and security resource URI', async () => {
		const result = await client.getPrompt({
			name: 'audit-supply-chain',
			arguments: { package: '@scope/pkg', environment: 'frontend-browser' },
		});
		const content = result.messages[0].content as { type: string; text: string };
		expect(content.text).toContain('@scope/pkg');
		expect(content.text).toContain('frontend-browser');
		expect(content.text).toContain('npmVulnerabilities');
		expect(content.text).toContain('npm://package/%40scope%2Fpkg/security');
		expect(content.text).toContain('OWASP LLM01');
	});

	test('evaluate-migration should guide npmAlternatives when candidates are omitted', async () => {
		const result = await client.getPrompt({
			name: 'evaluate-migration',
			arguments: { currentPackage: 'axios', priority: 'bundle-size' },
		});
		const content = result.messages[0].content as { type: string; text: string };
		expect(content.text).toContain('axios');
		expect(content.text).toContain('npmAlternatives');
		expect(content.text).toContain('bundle-size');
	});

	test('triage-new-dependency should produce GO/CAUTION/REJECT checklist', async () => {
		const result = await client.getPrompt({
			name: 'triage-new-dependency',
			arguments: { packages: 'zod, valibot', projectLicense: 'Apache-2.0' },
		});
		const content = result.messages[0].content as { type: string; text: string };
		expect(content.text).toContain('zod');
		expect(content.text).toContain('valibot');
		expect(content.text).toContain('Apache-2.0');
		expect(content.text).toContain('GO');
		expect(content.text).toContain('CAUTION');
		expect(content.text).toContain('REJECT');
	});
});

// ===========================================================================
// 6. RESOURCE READING
// ===========================================================================

describe('Resource Reading (resources/read)', () => {
	test('serverReadme should return markdown content', async () => {
		const result = await client.readResource({ uri: 'doc://server/readme' });
		expect(result.contents).toBeDefined();
		expect(result.contents.length).toBe(1);
		const content = result.contents[0];
		expect(content.mimeType).toBe('text/markdown');
		expect('text' in content).toBe(true);
		if ('text' in content) {
			expect(content.text).toBeDefined();
			expect(content.text.length).toBeGreaterThan(0);
		}
	});

	test('serverMethodology should return embedded markdown documenting weights and fallbacks', async () => {
		const result = await client.readResource({ uri: 'doc://server/methodology' });
		expect(result.contents).toHaveLength(1);
		const content = result.contents[0];
		expect(content.mimeType).toBe('text/markdown');
		if ('text' in content) {
			expect(content.text).toContain('getLocalPackageMetrics');
			expect(content.text).toContain('npm-registry-fallback');
			expect(content.text).toContain('score: -1');
			expect(content.text).toContain('<untrusted_external_content');
		}
	});

	test('mcpSpecification should return plain text content via Node docs loader', async () => {
		const result = await client.readResource({ uri: 'doc://mcp/specification' });
		expect(result.contents).toBeDefined();
		expect(result.contents.length).toBe(1);
		const content = result.contents[0];
		expect(content.mimeType).toBe('text/plain');
		expect('text' in content).toBe(true);
		if ('text' in content) {
			expect(content.text).toBeDefined();
			expect(content.text.length).toBeGreaterThan(0);
		}
	});
});

// ===========================================================================
// 7. IN-MEMORY TRANSPORT (v2 feature)
// ===========================================================================

describe('InMemoryTransport (v2 zero-IO testing)', () => {
	test('client and server should communicate without STDIO or HTTP', async () => {
		// This entire test suite runs over InMemoryTransport, proving it works.
		// This test explicitly verifies the round-trip by calling a known endpoint.
		const { tools } = await client.listTools();
		expect(tools.length).toBeGreaterThan(0);

		const { resources } = await client.listResources();
		expect(resources.length).toBeGreaterThan(0);

		const { prompts } = await client.listPrompts();
		expect(prompts.length).toBeGreaterThan(0);
	});

	test('InMemoryTransport.createLinkedPair should produce two connected transports', () => {
		const [a, b] = InMemoryTransport.createLinkedPair();
		expect(a).toBeDefined();
		expect(b).toBeDefined();
		expect(typeof a.start).toBe('function');
		expect(typeof b.start).toBe('function');
	});
});

// ===========================================================================
// 8. LOW-LEVEL SERVER ACCESS (server.server)
// ===========================================================================

describe('Low-level Server instance (server.server)', () => {
	test('createServer should return a low-level Server with connect method', () => {
		const server = createServer({ config: {} });
		expect(server).toBeDefined();
		expect(typeof server.connect).toBe('function');
		expect(typeof server.close).toBe('function');
	});
});

// ===========================================================================
// 9. McpServer CONSTRUCTOR & REGISTERED TOOL API
// ===========================================================================

describe('McpServer Constructor and RegisteredTool API', () => {
	test('McpServer constructor should accept name and version', () => {
		const server = new McpServer({ name: 'test-server', version: '0.1.0' });
		expect(server).toBeDefined();
		expect(server.server).toBeDefined();
	});

	test('registerTool should return a RegisteredTool with enable/disable/update', () => {
		const server = new McpServer({ name: 'reg-test', version: '0.1.0' });
		const { z } = require('zod');

		const registered = server.registerTool(
			'testTool',
			{
				description: 'A test tool',
				inputSchema: z.object({ value: z.string() }),
			},
			async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
		);

		expect(registered).toBeDefined();
		expect(typeof registered.update).toBe('function');
		expect(typeof registered.enable).toBe('function');
		expect(typeof registered.disable).toBe('function');
		expect(typeof registered.remove).toBe('function');
	});

	test('disabling a tool should remove it from the listed tools', async () => {
		const server = new McpServer({ name: 'disable-test', version: '0.1.0' });
		const { z } = require('zod');

		const registered = server.registerTool(
			'ephemeralTool',
			{
				description: 'Will be disabled',
				inputSchema: z.object({ x: z.number() }),
			},
			async () => ({ content: [{ type: 'text' as const, text: 'result' }] }),
		);

		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const testClient = new Client({ name: 'disable-client', version: '1.0.0' });
		await testClient.connect(ct);

		// Tool should be listed initially
		let result = await testClient.listTools();
		expect(result.tools.find((t) => t.name === 'ephemeralTool')).toBeDefined();

		// Disable and verify
		registered.disable();
		result = await testClient.listTools();
		expect(result.tools.find((t) => t.name === 'ephemeralTool')).toBeUndefined();

		// Re-enable and verify
		registered.enable();
		result = await testClient.listTools();
		expect(result.tools.find((t) => t.name === 'ephemeralTool')).toBeDefined();

		await testClient.close();
	});

	test('removing a tool should permanently unregister it', async () => {
		const server = new McpServer({ name: 'remove-test', version: '0.1.0' });
		const { z } = require('zod');

		const registered = server.registerTool(
			'tempTool',
			{
				description: 'Will be removed',
				inputSchema: z.object({ v: z.string() }),
			},
			async () => ({ content: [{ type: 'text' as const, text: 'temp' }] }),
		);

		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const testClient = new Client({ name: 'remove-client', version: '1.0.0' });
		await testClient.connect(ct);

		let result = await testClient.listTools();
		expect(result.tools.find((t) => t.name === 'tempTool')).toBeDefined();

		registered.remove();
		result = await testClient.listTools();
		expect(result.tools.find((t) => t.name === 'tempTool')).toBeUndefined();

		await testClient.close();
	});
});

// ===========================================================================
// 10. v2 SCHEMA COMPLIANCE: Standard Schema protocol
// ===========================================================================

describe('Standard Schema Compliance', () => {
	test('z.object() schemas should implement the ~standard protocol', () => {
		const { z } = require('zod');
		const schema = z.object({ test: z.string() });

		expect('~standard' in schema).toBe(true);
		expect(schema['~standard']).toBeDefined();
		expect(schema['~standard'].version).toBe(1);
	});

	test('plain object shapes should NOT implement ~standard (confirming migration necessity)', () => {
		const { z } = require('zod');
		const plainShape = { test: z.string() };

		expect('~standard' in plainShape).toBe(false);
	});
});

// ===========================================================================
// 11. SDK v2.4.0 PRIMITIVES: SIGNAL, PROGRESS, TEMPLATES, COMPLETION, SKILLS
// ===========================================================================

describe('SDK v2.4.0 Primitives (Signal, Progress, ResourceLink, Templates, Completions, Skills)', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	async function createLinkedTestClient(registryUrl = 'https://mock-registry.test') {
		const server = createMcpServer({
			config: { NPM_REGISTRY_URL: registryUrl },
		});
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const testClient = new Client({ name: 'v2-primitives-client', version: '2.0.0' });
		await testClient.connect(ct);
		return { server, client: testClient };
	}

	test('should propagate ctx.mcpReq.signal to abort in-flight tools/call', async () => {
		let fetchSignalAborted = false;
		vi.stubGlobal(
			'fetch',
			vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
				return new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => {
						fetchSignalAborted = true;
						reject(new DOMException('The operation was aborted', 'AbortError'));
					});
				});
			}),
		);

		const { client: testClient } = await createLinkedTestClient('https://abort-test.example');
		const controller = new AbortController();

		const callPromise = testClient.callTool(
			{ name: 'npmLatest', arguments: { packages: ['hang-pkg'], ignoreCache: true } },
			{ signal: controller.signal },
		);

		setTimeout(() => controller.abort(), 30);

		await expect(callPromise).rejects.toThrow();
		await new Promise((r) => setTimeout(r, 20));
		expect(fetchSignalAborted).toBe(true);

		await testClient.close();
	});

	test('should emit notifications/progress when progressToken is provided', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockImplementation((url: string) =>
				Promise.resolve({
					ok: true,
					status: 200,
					json: () =>
						Promise.resolve({
							name: url.split('/').pop(),
							'dist-tags': { latest: '1.0.0' },
							versions: { '1.0.0': { name: 'pkg', version: '1.0.0' } },
						}),
				}),
			),
		);

		const { client: testClient } = await createLinkedTestClient('https://progress-test.example');
		const progressUpdates: Array<{ progress: number; total?: number; message?: string }> = [];

		const res = await testClient.callTool(
			{ name: 'npmVersions', arguments: { packages: ['pkg-one', 'pkg-two'], ignoreCache: true } },
			{
				onprogress: (p) => progressUpdates.push(p),
			},
		);

		expect(res.isError).toBe(false);
		expect(progressUpdates.length).toBe(2);
		expect(progressUpdates.map((p) => p.progress).sort()).toEqual([1, 2]);
		expect(progressUpdates.every((p) => p.total === 2)).toBe(true);

		await testClient.close();
	});

	test('should include additive resource_link in npmPackageReadme and npmDeps and support includeFullContent=false', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockImplementation((url: string) => {
				if (url.includes('api.deps.dev')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								nodes: [
									{ versionKey: { name: 'zod', version: '3.24.0' } },
									{ versionKey: { name: 'dep-a', version: '1.0.0' } },
								],
							}),
					});
				}
				if (url.endsWith('/zod/latest')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								name: 'zod',
								version: '3.24.0',
								dependencies: { 'dep-a': '^1.0.0' },
							}),
					});
				}
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () =>
						Promise.resolve({
							name: 'zod',
							'dist-tags': { latest: '3.24.0' },
							versions: {
								'3.24.0': {
									name: 'zod',
									version: '3.24.0',
									readme: '# Zod Full Markdown',
								},
							},
						}),
				});
			}),
		);

		const { client: testClient } = await createLinkedTestClient('https://reslink-test.example');

		const readmeRes = await testClient.callTool({
			name: 'npmPackageReadme',
			arguments: { packages: ['zod'], includeFullContent: false, ignoreCache: true },
		});
		expect(readmeRes.content.length).toBe(2);
		expect(readmeRes.content[0].type).toBe('text');
		expect(readmeRes.content[1]).toMatchObject({
			type: 'resource_link',
			uri: 'npm://package/zod/readme',
			mimeType: 'text/markdown',
		});
		const readmeStructured = readmeRes.structuredContent as {
			results: Array<{ data: { readme: string | null; contentOmitted?: boolean } }>;
		};
		expect(readmeStructured.results[0].data.readme).toBeNull();
		expect(readmeStructured.results[0].data.contentOmitted).toBe(true);

		const depsRes = await testClient.callTool({
			name: 'npmDeps',
			arguments: { packages: ['zod'], includeFullContent: false, ignoreCache: true },
		});
		expect(depsRes.content.length).toBe(2);
		expect(depsRes.content[1]).toMatchObject({
			type: 'resource_link',
			uri: 'npm://package/zod/deps',
			mimeType: 'application/json',
		});
		const depsStructured = depsRes.structuredContent as {
			results: Array<{ data: { transitiveCount: number; transitiveGraph?: unknown } }>;
		};
		expect(depsStructured.results[0].data.transitiveCount).toBe(1);
		expect(depsStructured.results[0].data.transitiveGraph).toBeUndefined();

		await testClient.close();
	});

	test('should resolve ResourceTemplate reads and completion/complete for prompts and templates', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockImplementation((url: string) => {
				if (url.includes('/-/v1/search')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								total: 1,
								objects: [{ package: { name: 'zod', version: '3.24.0' } }],
							}),
					});
				}
				if (url.includes('api.deps.dev')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve({ nodes: [] }),
					});
				}
				if (url.endsWith('/zod/latest')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								name: 'zod',
								version: '3.24.0',
								dependencies: {},
							}),
					});
				}
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () =>
						Promise.resolve({
							name: 'zod',
							'dist-tags': { latest: '3.24.0' },
							versions: {
								'3.24.0': {
									name: 'zod',
									version: '3.24.0',
									readme: '# Zod Template README',
								},
							},
						}),
				});
			}),
		);

		const { client: testClient } = await createLinkedTestClient('https://template-test.example');

		const templates = await testClient.listResourceTemplates();
		const templateUris = templates.resourceTemplates.map((t) => t.uriTemplate);
		expect(templateUris).toContain('npm://package/{name}/manifest');
		expect(templateUris).toContain('npm://package/{name}/security');
		expect(templateUris).toContain('npm://package/{name}/readme');
		expect(templateUris).toContain('npm://package/{name}/deps');

		const readmeResource = await testClient.readResource({ uri: 'npm://package/zod/readme' });
		expect(readmeResource.contents[0]).toMatchObject({
			uri: 'npm://package/zod/readme',
			mimeType: 'text/markdown',
		});
		if ('text' in readmeResource.contents[0]) {
			expect(readmeResource.contents[0].text).toContain('# Zod Template README');
		}

		const depsResource = await testClient.readResource({ uri: 'npm://package/zod/deps' });
		expect(depsResource.contents[0]).toMatchObject({
			uri: 'npm://package/zod/deps',
			mimeType: 'application/json',
		});

		const promptCompletions = await testClient.complete({
			ref: { type: 'ref/prompt', name: 'analyze-package' },
			argument: { name: 'package', value: 'zo' },
		});
		expect(promptCompletions.completion.values).toContain('zod');

		const focusCompletions = await testClient.complete({
			ref: { type: 'ref/prompt', name: 'analyze-package' },
			argument: { name: 'focus', value: 'sec' },
		});
		expect(focusCompletions.completion.values).toContain('security');

		const envCompletions = await testClient.complete({
			ref: { type: 'ref/prompt', name: 'audit-supply-chain' },
			argument: { name: 'environment', value: 'browser' },
		});
		expect(envCompletions.completion.values).toContain('frontend-browser');

		const commaCompletions = await testClient.complete({
			ref: { type: 'ref/prompt', name: 'triage-new-dependency' },
			argument: { name: 'packages', value: 'express, zo' },
		});
		expect(commaCompletions.completion.values).toContain('express, zod');

		const versionedDedupeCompletions = await testClient.complete({
			ref: { type: 'ref/prompt', name: 'triage-new-dependency' },
			argument: { name: 'packages', value: 'zod@3.24.0, zo' },
		});
		expect(versionedDedupeCompletions.completion.values).not.toContain('zod@3.24.0, zod');

		const licenseCompletions = await testClient.complete({
			ref: { type: 'ref/prompt', name: 'triage-new-dependency' },
			argument: { name: 'projectLicense', value: 'ap' },
		});
		expect(licenseCompletions.completion.values).toContain('Apache-2.0');

		const priorityCompletions = await testClient.complete({
			ref: { type: 'ref/prompt', name: 'evaluate-migration' },
			argument: { name: 'priority', value: 'size' },
		});
		expect(priorityCompletions.completion.values).toContain('bundle-size');

		const templateCompletions = await testClient.complete({
			ref: { type: 'ref/resource', uri: 'npm://package/{name}/manifest' },
			argument: { name: 'name', value: 'zo' },
		});
		expect(templateCompletions.completion.values).toContain('zod');

		await testClient.close();
	});

	test('should support manifest, security, versioned URIs, and additive resource_link in npmLatest/npmVulnerabilities/npmRepoStats', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockImplementation((url: string) => {
				if (url.includes('api.osv.dev/v1/querybatch')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve({ results: [{ vulns: [] }] }),
					});
				}
				if (url.includes('api.deps.dev/v3/systems/npm')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve({ nodes: [] }),
					});
				}
				if (url.includes('api.deps.dev/v3alpha/projects/')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								starsCount: 35000,
								forksCount: 1200,
								openIssuesCount: 40,
								scorecard: {
									overallScore: 7.4,
									checks: [{ name: 'Branch-Protection', score: -1, reason: 'internal error' }],
								},
							}),
					});
				}
				if (url.includes('api.github.com/repos/')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve({ default_branch: 'main', topics: ['validation'] }),
					});
				}
				if (url.endsWith('/%40types%2Fzod/latest')) {
					return Promise.resolve({ ok: false, status: 404, statusText: 'Not Found' });
				}
				if (url.endsWith('/missing-pkg/latest') || url.endsWith('/missing-pkg')) {
					return Promise.resolve({ ok: false, status: 404, statusText: 'Not Found' });
				}
				if (url.endsWith('/zod/3.24.0') || url.endsWith('/zod/latest')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								name: 'zod',
								version: '3.24.0',
								description: 'TypeScript-first schema validation',
								license: 'MIT',
								repository: 'https://github.com/colinhacks/zod',
								bugs: 'https://github.com/colinhacks/zod/issues',
								types: './index.d.ts',
								dist: {
									shasum: 'abc123',
									tarball: 'https://registry.npmjs.org/zod/-/zod-3.24.0.tgz',
								},
							}),
					});
				}
				if (url.endsWith('/%40scope%2Fpkg/1.2.0') || url.endsWith('/%40scope%2Fpkg/latest')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								name: '@scope/pkg',
								version: '1.2.0',
								license: 'MIT',
								repository: 'https://github.com/colinhacks/zod',
							}),
					});
				}
				if (url.endsWith('/%40scope%2Fpkg')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								name: '@scope/pkg',
								'dist-tags': { latest: '1.2.0' },
								versions: {
									'1.2.0': { name: '@scope/pkg', version: '1.2.0', dependencies: {} },
								},
							}),
					});
				}
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () =>
						Promise.resolve({
							name: 'zod',
							'dist-tags': { latest: '3.24.0' },
							versions: {
								'3.24.0': {
									name: 'zod',
									version: '3.24.0',
									readme: '# Zod 3.24.0 README',
								},
							},
						}),
				});
			}),
		);

		const { client: testClient } = await createLinkedTestClient(
			'https://manifest-sec-test.example',
		);

		const latestRes = await testClient.callTool({
			name: 'npmLatest',
			arguments: { packages: ['zod@3.24.0'], ignoreCache: true },
		});
		expect(latestRes.content).toHaveLength(2);
		expect(latestRes.content[1]).toMatchObject({
			type: 'resource_link',
			uri: 'npm://package/zod%403.24.0/manifest',
			mimeType: 'application/json',
		});

		const vulnRes = await testClient.callTool({
			name: 'npmVulnerabilities',
			arguments: { packages: ['zod'], ignoreCache: true },
		});
		expect(vulnRes.content).toHaveLength(2);
		expect(vulnRes.content[1]).toMatchObject({
			type: 'resource_link',
			uri: 'npm://package/zod/security',
			mimeType: 'application/json',
		});

		const repoRes = await testClient.callTool({
			name: 'npmRepoStats',
			arguments: { packages: ['zod'], ignoreCache: true },
		});
		expect(repoRes.content).toHaveLength(2);
		expect(repoRes.content[1]).toMatchObject({
			type: 'resource_link',
			uri: 'npm://package/zod/security',
			mimeType: 'application/json',
		});

		const manifestResource = await testClient.readResource({
			uri: 'npm://package/zod%403.24.0/manifest',
		});
		expect(manifestResource.contents[0].mimeType).toBe('application/json');
		if ('text' in manifestResource.contents[0]) {
			const parsed = JSON.parse(manifestResource.contents[0].text);
			expect(parsed.package).toBe('zod');
			expect(parsed.version).toBe('3.24.0');
			expect(parsed.distTags).toEqual({ latest: '3.24.0' });
			expect(parsed.types.hasTypes).toBe(true);
			expect(parsed.types.typesSource).toBe('built-in');
		}

		// Batch con un paquete válido y otro 404: solo debe emitir resource_link para el válido
		const mixedLatestRes = await testClient.callTool({
			name: 'npmLatest',
			arguments: { packages: ['zod@3.24.0', 'missing-pkg'], ignoreCache: true },
		});
		expect(mixedLatestRes.content).toHaveLength(2);
		expect(mixedLatestRes.content[1]).toMatchObject({
			type: 'resource_link',
			uri: 'npm://package/zod%403.24.0/manifest',
		});

		const onlyMissingLatestRes = await testClient.callTool({
			name: 'npmLatest',
			arguments: { packages: ['missing-pkg'], ignoreCache: true },
		});
		expect(onlyMissingLatestRes.content).toHaveLength(1);

		const securityResource = await testClient.readResource({
			uri: 'npm://package/%40scope%2Fpkg%401.2.0/security',
		});
		expect(securityResource.contents[0].mimeType).toBe('application/json');
		if ('text' in securityResource.contents[0]) {
			const parsed = JSON.parse(securityResource.contents[0].text);
			expect(parsed.package).toBe('@scope/pkg');
			expect(parsed.versionQueried).toBe('1.2.0');
			expect(parsed.repository.scorecard.overallScore).toBe(7.4);
		}

		const versionedReadme = await testClient.readResource({
			uri: 'npm://package/zod%403.24.0/readme',
		});
		if ('text' in versionedReadme.contents[0]) {
			expect(versionedReadme.contents[0].text).toContain('# Zod 3.24.0 README');
		}

		await expect(
			testClient.readResource({ uri: 'npm://package/missing-pkg/manifest' }),
		).rejects.toThrow();
		await expect(
			testClient.readResource({ uri: 'npm://package/missing-pkg/security' }),
		).rejects.toThrow();

		await testClient.close();
	});

	test('should expose 4 skills, directoryRead capability, references/*.md, and paginated resources/directory/read', async () => {
		const skillsCap = skillsCapabilityOf(client.getServerCapabilities());
		expect(skillsCap).toEqual({ directoryRead: true });

		const skillsClient = new SkillsClient(client);
		expect(skillsClient.supported).toBe(true);
		expect(skillsClient.directoryRead).toBe(true);

		const listResult = await skillsClient.list();
		expect(listResult.skills.map((s) => s.frontmatter.name)).toEqual([
			'npm-dependency-health',
			'npm-migration-evaluation',
			'npm-package-triage',
			'npm-security-audit',
		]);

		const secSkillGet = await skillsClient.get('skill://npm-security-audit/SKILL.md');
		expect(Array.isArray(secSkillGet.skill.resources)).toBe(true);
		const secResources = Array.isArray(secSkillGet.skill.resources)
			? secSkillGet.skill.resources
			: [];
		const resourceUris = secResources.map((r) => r.uri);
		expect(resourceUris).toContain('skill://npm-security-audit/SKILL.md');
		expect(resourceUris).toContain('skill://npm-security-audit/references/security-signals.md');
		for (const res of secResources) {
			expect(res.digest).toMatch(/^sha256:/);
		}

		const verifiedManifest = await skillsClient.read(secSkillGet.skill);
		expect(verifiedManifest.verified).toBe(true);
		expect(verifiedManifest.frontmatter?.name).toBe('npm-security-audit');

		const verifiedRef = await skillsClient.read(
			secSkillGet.skill,
			'references/security-signals.md',
		);
		expect(verifiedRef.verified).toBe(true);
		expect(verifiedRef.text).toContain('Security Signal Interpretation Reference');

		const refContent = await client.readResource({
			uri: 'skill://npm-security-audit/references/security-signals.md',
		});
		expect(refContent.contents[0].mimeType).toBe('text/markdown');

		await expect(client.readResource({ uri: 'skill://npm-security-audit' })).rejects.toThrow();

		const dirRead = await skillsClient.readDirectory('skill://npm-security-audit');
		expect(dirRead.resources.map((r) => r.uri)).toEqual([
			'skill://npm-security-audit/SKILL.md',
			'skill://npm-security-audit/references',
		]);
		expect(dirRead.resources[1].mimeType).toBe(DIRECTORY_MIME_TYPE);

		const refDirRead = await skillsClient.readDirectory('skill://npm-security-audit/references');
		expect(refDirRead.resources.map((r) => r.uri)).toEqual([
			'skill://npm-security-audit/references/security-signals.md',
		]);

		// Paginación determinista con cursor sobre resources/directory/read
		const pagedServer = new McpServer({ name: 'paged-skills-test', version: '1.0.0' });
		attachSkillsExtension(pagedServer, { pageSize: 1 });
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await pagedServer.connect(st);
		const pagedClient = new Client({ name: 'paged-client', version: '1.0.0' });
		await pagedClient.connect(ct);

		const LegacyDirSchema = ReadResourceDirectoryResultSchema.partial({
			ttlMs: true,
			cacheScope: true,
		});
		const page1 = await pagedClient.request(
			{
				method: RESOURCES_DIRECTORY_READ_METHOD,
				params: { uri: 'skill://npm-security-audit' },
			},
			LegacyDirSchema,
		);
		expect(page1.resources).toHaveLength(1);
		expect(page1.resources[0].uri).toBe('skill://npm-security-audit/SKILL.md');
		expect(page1.nextCursor).toBeDefined();

		const page2 = await pagedClient.request(
			{
				method: RESOURCES_DIRECTORY_READ_METHOD,
				params: { uri: 'skill://npm-security-audit', cursor: page1.nextCursor },
			},
			LegacyDirSchema,
		);
		expect(page2.resources).toHaveLength(1);
		expect(page2.resources[0].uri).toBe('skill://npm-security-audit/references');
		expect(page2.nextCursor).toBeUndefined();

		const LegacySkillsListSchema = ListSkillsResultSchema.partial({
			ttlMs: true,
			cacheScope: true,
		});
		const skillPage1 = await pagedClient.request(
			{ method: SKILLS_LIST_METHOD, params: {} },
			LegacySkillsListSchema,
		);
		expect(skillPage1.skills).toHaveLength(1);
		expect(skillPage1.nextCursor).toBeDefined();

		const pagedSkillsClient = new SkillsClient(pagedClient);
		const skillPage2 = await pagedSkillsClient.list({ cursor: skillPage1.nextCursor });
		expect(skillPage2.skills).toHaveLength(1);
		expect(skillPage2.skills[0].frontmatter.name).not.toBe(skillPage1.skills[0].frontmatter.name);
		expect(skillPage2.nextCursor).toBeDefined();

		await pagedClient.close();
	});

	test('should maintain allowed-tools parity and dual reference URIs across all embedded skills', async () => {
		const skillsClient = new SkillsClient(client);
		const [{ tools }, listResult] = await Promise.all([client.listTools(), skillsClient.list()]);
		const registeredToolNames = new Set(tools.map((t) => t.name));

		expect(listResult.skills.length).toBe(4);

		for (const skill of listResult.skills) {
			const skillName = skill.frontmatter.name;
			const rawAllowedTools = skill.frontmatter['allowed-tools'];
			const allowedTools =
				typeof rawAllowedTools === 'string'
					? rawAllowedTools.trim().split(/\s+/).filter(Boolean)
					: Array.isArray(rawAllowedTools)
						? rawAllowedTools.filter((item): item is string => typeof item === 'string')
						: [];

			expect(allowedTools.length).toBeGreaterThan(0);

			// 1. Cada identificador en allowed-tools debe existir en tools/list
			for (const toolName of allowedTools) {
				expect(
					registeredToolNames.has(toolName),
					`Skill ${skillName} declares unknown tool "${toolName}" in allowed-tools`,
				).toBe(true);
			}

			const allowedToolSet = new Set(allowedTools);
			const mainSkillFile = await skillsClient.read(skill);
			expect(mainSkillFile.verified).toBe(true);

			const skillBody = mainSkillFile.body ?? mainSkillFile.text ?? '';
			expect(skillBody.length).toBeGreaterThan(0);

			const referenceResources = (skill.resources ?? []).filter((res) => res.uri !== skill.uri);
			expect(referenceResources.length).toBeGreaterThan(0);

			const documentsToInspect: Array<{ label: string; text: string }> = [
				{ label: `${skillName}/SKILL.md`, text: skillBody },
			];

			for (const refResource of referenceResources) {
				const relPath = refResource.uri.replace(`skill://${skillName}/`, '');
				expect(relPath.startsWith('references/')).toBe(true);

				// 3. Exigir URI skill:// completa y ruta relativa independiente para soportar ambos modos de lectura
				expect(skillBody).toContain(refResource.uri);
				expect(skillBody.replaceAll(refResource.uri, '')).toContain(relPath);

				const refFile = await skillsClient.read(skill, relPath);
				expect(refFile.verified).toBe(true);
				expect(refFile.text).toBeDefined();
				documentsToInspect.push({
					label: `${skillName}/${relPath}`,
					text: refFile.text ?? '',
				});
			}

			// 2. Toda herramienta del servidor citada en SKILL.md o references/*.md debe estar autorizada en allowed-tools
			for (const doc of documentsToInspect) {
				for (const toolName of registeredToolNames) {
					const escapedTool = toolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
					const toolPattern = new RegExp(`(?<![A-Za-z0-9_-])${escapedTool}(?![A-Za-z0-9_-])`);
					if (toolPattern.test(doc.text)) {
						expect(
							allowedToolSet.has(toolName),
							`${doc.label} cites "${toolName}" which is missing from ${skillName} allowed-tools`,
						).toBe(true);
					}
				}
			}
		}
	});

	test('packageSecurity should expose OSV errors, preserve non-GitHub repositoryUrl, and degrade on transient deprecation errors', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockImplementation((url: string) => {
				if (url.includes('api.osv.dev/v1/querybatch')) {
					return Promise.resolve({
						ok: false,
						status: 503,
						statusText: 'Service Unavailable',
						headers: new Headers({ 'retry-after': '0' }),
					});
				}
				if (url.includes('api.deps.dev/v3/systems/npm')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve({ nodes: [] }),
					});
				}
				if (url.endsWith('/gitlab-pkg/latest')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								name: 'gitlab-pkg',
								version: '1.0.0',
								repository: 'https://gitlab.com/org/gitlab-pkg',
							}),
					});
				}
				if (url.endsWith('/gitlab-pkg')) {
					return Promise.resolve({
						ok: false,
						status: 503,
						statusText: 'Service Unavailable',
						headers: new Headers({ 'retry-after': '0' }),
					});
				}
				return Promise.resolve({ ok: false, status: 404, statusText: 'Not Found' });
			}),
		);

		const { client: testClient } = await createLinkedTestClient('https://sec-degrade.example');
		const res = await testClient.readResource({ uri: 'npm://package/gitlab-pkg/security' });
		expect(res.contents[0].mimeType).toBe('application/json');
		if ('text' in res.contents[0]) {
			const parsed = JSON.parse(res.contents[0].text);
			expect(parsed.vulnerabilities.status).toBe('error');
			expect(parsed.vulnerabilities.error).toContain('OSV Batch API Error');
			expect(parsed.deprecation.status).toBe('unavailable');
			expect(parsed.deprecation.error).toContain('503');
			expect(parsed.repository.status).toBe('not_github_repo');
			expect(parsed.repository.repositoryUrl).toBe('https://gitlab.com/org/gitlab-pkg');
		}

		await testClient.close();
	});

	test('should support scoped packages in ResourceTemplate and trailing @ in npmLatest', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockImplementation((url: string) => {
				if (url.endsWith('/zod/latest')) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve({ name: 'zod', version: '3.24.0' }),
					});
				}
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () =>
						Promise.resolve({
							name: '@scope/pkg',
							'dist-tags': { latest: '1.0.0' },
							versions: {
								'1.0.0': {
									name: '@scope/pkg',
									version: '1.0.0',
									readme: '# Scoped README',
								},
							},
						}),
				});
			}),
		);

		const { client: testClient } = await createLinkedTestClient('https://scoped-test.example');

		const scopedReadme = await testClient.readResource({
			uri: 'npm://package/%40scope%2Fpkg/readme',
		});
		expect(scopedReadme.contents[0]).toMatchObject({
			uri: 'npm://package/%40scope%2Fpkg/readme',
			mimeType: 'text/markdown',
		});
		if ('text' in scopedReadme.contents[0]) {
			expect(scopedReadme.contents[0].text).toContain('# Scoped README');
		}

		const latestRes = await testClient.callTool({
			name: 'npmLatest',
			arguments: { packages: ['zod@'], ignoreCache: true },
		});
		const structured = latestRes.structuredContent as {
			results: Array<{ status: string; data: { version: string } }>;
		};
		expect(structured.results[0].status).toBe('success');
		expect(structured.results[0].data.version).toBe('3.24.0');

		await testClient.close();
	});
});
