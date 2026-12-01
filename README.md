# NPM Sentinel MCP

<div align="center">

[![Github Workflow](https://github.com/nekzus/NPM-Sentinel-MCP/actions/workflows/publish.yml/badge.svg?event=push)](https://github.com/Nekzus/npm-sentinel-mcp/actions/workflows/publish.yml)
[![npm version](https://img.shields.io/npm/v/@nekzus/mcp-server.svg)](https://www.npmjs.com/package/@nekzus/mcp-server)
[![npm-month](https://img.shields.io/npm/dm/@nekzus/mcp-server.svg)](https://www.npmjs.com/package/@nekzus/mcp-server)
[![npm-total](https://img.shields.io/npm/dt/@nekzus/mcp-server.svg?style=flat)](https://www.npmjs.com/package/@nekzus/mcp-server)
[![Docker Hub](https://img.shields.io/docker/pulls/mcp/npm-sentinel.svg?label=Docker%20Hub)](https://hub.docker.com/r/mcp/npm-sentinel)
[![Ask DeepWiki](https://img.shields.io/badge/Ask_DeepWiki-0A7EA4?style=flat)](https://deepwiki.com/Nekzus/npm-sentinel-mcp)
[![Donate](https://img.shields.io/badge/donate-paypal-blue.svg?style=flat-square)](https://paypal.me/maseortega)

</div>

A **Model Context Protocol (MCP)** server built on `@modelcontextprotocol/server` and `@modelcontextprotocol/core` (`2.4.0`) for real-time npm package intelligence. It supports Dual-Era MCP clients (`2025-11-25` and `2026-07-28`) across **STDIO** and **Web Standard Streamable HTTP** (`@nekzus/mcp-server/http`) with a runtime-agnostic shared core free of `node:*` built-ins and `node-fetch`.

## Key Features

- **Dual-Era MCP v2 & v1 Protocol**: Full `outputSchema` Zod validation, dual `content` + `structuredContent` responses, `CacheHint` headers (`3_600_000` ms on discovery and static docs, `300_000` ms on package resources), structured `stderr` logging (`traceId` via `traceparent`), cooperative cancellation (`ctx.mcpReq.signal`), and `notifications/progress` reporting via `_meta.progressToken`.
- **Full MCP v2 Primitive Surface**: Exposes **19 Tools**, **4 Interactive Prompts** with `completable` arguments (`completion/complete`), **3 Static Resources** (including embedded `doc://server/methodology`), **4 Dynamic Package `ResourceTemplate`s** (`npm://package/{name}/manifest`, `/security`, `/readme`, `/deps` with optional `@version`), and **4 MCP Skills (`SEP-2640`)** with `directoryRead: true`.
- **Context-Budget Controls (`ResourceLink` + `includeFullContent`)**: `npmLatest`, `npmDeps`, `npmPackageReadme`, `npmVulnerabilities`, and `npmRepoStats` emit additive `resource_link` blocks. `npmDeps` and `npmPackageReadme` accept `includeFullContent: false` to omit large inline payloads and defer full reads to on-demand `npm://package/{name}/...` resources.
- **Resilient Bundle Size Lookup (`npmSize`)**: Queries Bundlephobia with an `8s` timeout (`maxRetries: 1`) and automatically falls back to the npm registry manifest `dist.unpackedSize` (`sizeSource: "npm-registry-fallback"`, `gzipInKb: null`, `unpackedSizeBytes`, `fileCount`) when Bundlephobia fails or times out.
- **Supply-Chain Security Scanning**: Transitive dependency resolution via `api.deps.dev`, batch advisory lookup via `api.osv.dev/v1/querybatch`, ecosystem sibling checks (`ECOSYSTEM_MAP`), deprecation tree inspection, and OpenSSF Scorecard checks.
- **Deterministic Local Scoring (`npmScore`, `npmQuality`, `npmMaintenance`)**: Computes deterministic `0` to `1` scores directly from npm registry metadata, npm downloads API, and `deps.dev` without depending on external `npms.io` availability.
- **Smart SemVer Shorthand & Range Resolution**: Resolves dist-tags, major shorthands, prefixes, and ranges (`express@2`, `express@v4`, `zod@3.x`, `react@^18`, `lodash@~4.17`) against abbreviated packuments (`Accept: application/vnd.npm.install-v1+json`).
- **Smart Alternatives Filtering (`npmAlternatives`)**: Extracts functional domain keywords and curated mappings while excluding `@types/*` stubs and ecosystem plugins prefixed with the target package name.
- **OWASP LLM01 Indirect Prompt Injection Defense**: `npmPackageReadme` and `npmChangelogAnalysis` wrap third-party text inside `<untrusted_external_content>` tags with escaped closing tags, attach `_meta.untrustedExternalContent = true`, and reinforce passive-data handling in server instructions, prompts, and skills.
- **Runtime-Agnostic Core & Caching**: Node-specific APIs (`node:fs`, `node:crypto`, lockfile invalidation, `@modelcontextprotocol/server/stdio`) are isolated in `index.ts` and `src/core/node-*.ts`, allowing `@nekzus/mcp-server/http` to run natively in Cloudflare Workers (`workerd`), Deno, Bun, and Node.js. All tools accept `ignoreCache: true` to bypass cache.

## Security & OWASP LLM01 Compliance

This server implements defense-in-depth controls aligned with OWASP LLM01:2025:

1. **XML Data Demarcation**: Maintainer-authored READMEs and changelogs are wrapped inside `<untrusted_external_content source="..." package="..." type="...">` with case-insensitive escaping of closing tags (`&lt;/untrusted_external_content`).
2. **Metadata Signaling (`_meta`)**: Tool responses containing external text attach `_meta.untrustedExternalContent = true` and `_meta.sources` arrays.
3. **Batch Size Capping & Query Sanitization**: Multi-package tools enforce a limit of `25` packages per call (`PackageListSchema`). `npmSearch` caps queries at `100` characters and rejects control characters (`\0`, `\r`, `\n`, `\t`).
4. **Prototype Pollution & Slug Guards**: Dictionary lookups use `Object.hasOwn()`, and GitHub/npm identifiers are validated by `isValidNpmPackageName`, `isValidGitHubSlug`, and `decodePackageVariable`.
5. **Transport & Skill Integrity**: `createMcpHttpHandler` supports `allowedHosts`, `allowedOrigins`, and `bearerAuth` scope enforcement. Embedded skills run in `strict: true` mode with SHA-256 digests (`sha256:...`).

### Example Tool Call (JSON-RPC)

```json
{
  "name": "npmVersions",
  "arguments": {
    "packages": ["react"],
    "ignoreCache": true
  }
}
```

## Installation & Transports

### Dual-Era MCP Architecture (`2025-11-25` & `2026-07-28`)

- **STDIO Mode (`npx @nekzus/mcp-server`)**: Powered by `serveStdio({ legacy: "serve" })`. Handles sessionless `server/discover` probes and legacy `initialize` handshakes for local clients (Claude Desktop, Cursor, VS Code, Docker). Logs go strictly to `stderr` so `stdout` carries only JSON-RPC frames.
- **Streamable HTTP Mode (`@nekzus/mcp-server/http`)**: Powered by `createMcpHttpHandler` wrapping `createMcpHandler({ legacy: "stateless" })` and `WebStandardStreamableHTTPServerTransport` for Cloudflare Workers, Hono, Express, Fastify, Next.js API routes, Deno, and Bun.

**Development Commands:**

```bash
# Install dependencies
pnpm install

# Lint and format check
npx biome check src/ index.ts __tests__/ package.json tsconfig.json server.json

# TypeScript type-check (no emit)
npx tsc --noEmit

# Compile TypeScript to dist/
pnpm run build

# Start STDIO server (Dual-Era)
pnpm run start

# Development watch mode
pnpm run dev

# Run full unit, integration, and E2E test suite (309 tests across 16 files)
npx vitest run

# Run standalone E2E tarball pack verification
node __tests__/full-e2e-pack-validation.js

# Inspect tools over STDIO via MCP Inspector CLI
npx @modelcontextprotocol/inspector --cli node dist/index.js --method tools/list
```

### MCP Inspector (UI & CLI Verification)

Verify tools, resources, templates, prompts, and skills locally with the official MCP Inspector:

```bash
# Launch interactive Inspector Web UI against the compiled STDIO server
npx @modelcontextprotocol/inspector node dist/index.js

# Scriptable CLI checks
npx @modelcontextprotocol/inspector --cli node dist/index.js --method tools/list
npx @modelcontextprotocol/inspector --cli node dist/index.js --method resources/list
npx @modelcontextprotocol/inspector --cli node dist/index.js --method prompts/list
npx @modelcontextprotocol/inspector --cli node dist/index.js --method skills/list

# Load a saved Inspector server configuration file
npx @modelcontextprotocol/inspector --config mcp.config.json --server npm-sentinel
```

Example `mcp.config.json` for Inspector or desktop clients:

```json
{
  "mcpServers": {
    "npm-sentinel": {
      "command": "node",
      "args": ["dist/index.js"],
      "env": {
        "NPM_REGISTRY_URL": "https://registry.npmjs.org"
      }
    }
  }
}
```

> **Windows (`fnm` / `nvm`) Note**: GUI apps and spawned Inspector subprocesses on Windows may not load shell profile `PATH` shims for `node` or `npx`. If `command: "npx"` fails with `ENOENT`, set `"command"` to the absolute path to `node.exe` (for example `C:\\Users\\<user>\\AppData\\Roaming\\fnm\\node-versions\\v22.x.x\\installation\\node.exe`) and pass the absolute path to `dist/index.js` in `"args"`.

### Install in VS Code / Cursor

Add this to your VS Code / Cursor MCP configuration:

```json
{
  "inputs": [],
  "servers": {
    "npm-sentinel": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@nekzus/mcp-server@latest"]
    }
  }
}
```

### Install in Claude Desktop

Add this to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "npm-sentinel": {
      "command": "npx",
      "args": ["-y", "@nekzus/mcp-server@latest"]
    }
  }
}
```

**Configuration File Locations:**

- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

### Docker Usage

```bash
# Build Docker image
docker build -t nekzus/npm-sentinel-mcp .

# Run with local volume mount
docker run -i --rm -w /projects -v ${PWD}:/projects nekzus/npm-sentinel-mcp node dist/index.js
```

### Web Standard Streamable HTTP & Cloudflare Workers Integration

The `@nekzus/mcp-server/http` entrypoint exports `createMcpHttpHandler`, `createMcpHandler`, `WebStandardStreamableHTTPServerTransport`, `requireBearerAuth`, `hostHeaderValidationResponse`, `originValidationResponse`, `localhostAllowedHostnames`, and `localhostAllowedOrigins`.

Each `createMcpHttpHandler` instance isolates its own `npmRegistryUrl` and in-memory cache (`createMemoryCache()` by default). Because Cloudflare Workers (`workerd`) cannot read `README.md` or `llms-full.txt` from disk and restricts dynamic code evaluation (`eval`/`new Function`), pass `docs` and `CfWorkerJsonSchemaValidator`:

```typescript
import { createMcpHttpHandler } from '@nekzus/mcp-server/http';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import readmeText from './README.md';
import mcpSpecText from './llms-full.txt';

const handleMcpRequest = createMcpHttpHandler({
	npmRegistryUrl: 'https://registry.npmjs.org',
	legacy: 'stateless',
	jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
	allowedHosts: ['mcp.example.com'],
	allowedOrigins: ['app.example.com'],
	docs: {
		readmeText,
		mcpSpecText,
	},
	enableSkills: true,
});

export default {
	async fetch(request: Request): Promise<Response> {
		return handleMcpRequest(request);
	},
};
```

#### `StreamableHttpHandlerOptions` Reference

| Option                | Type                                                           | Default                      | Description                                                                              |
| --------------------- | -------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------- |
| `npmRegistryUrl`      | `string`                                                       | `https://registry.npmjs.org` | Registry base URL isolated to this handler instance                                      |
| `legacy`              | `'stateless' \| 'reject'`                                      | `'stateless'`                | Legacy MCP v1 (`2025-11-25`) handling mode                                               |
| `responseMode`        | `PerRequestResponseMode`                                       | SDK default                  | Controls JSON vs SSE streaming response mode                                             |
| `keepAliveMs`         | `number`                                                       | SDK default                  | SSE keep-alive interval in milliseconds                                                  |
| `maxRequestBodySize`  | `number`                                                       | SDK default                  | Maximum allowed HTTP request body size in bytes                                          |
| `onerror`             | `(error: Error) => void`                                       | `undefined`                  | Callback for transport-level errors                                                      |
| `cache`               | `CachePort`                                                    | `createMemoryCache()`        | Custom async/sync cache adapter isolated to this handler instance                        |
| `logger`              | `Logger`                                                       | `defaultStderrLogger`        | Structured logger (`debug`, `info`, `warn`, `error`)                                     |
| `jsonSchemaValidator` | `jsonSchemaValidator`                                          | SDK default                  | Custom validator (pass `new CfWorkerJsonSchemaValidator()` on Cloudflare Workers)        |
| `allowedHosts`        | `string[]`                                                     | `undefined`                  | Allowed `Host` header hostnames (`403` on mismatch, DNS-rebinding guard)                 |
| `allowedOrigins`      | `string[]`                                                     | `undefined`                  | Allowed `Origin` header origins (`403` on mismatch)                                      |
| `bearerAuth`          | `VerifyBearerTokenOptions`                                     | `undefined`                  | Bearer token verifier and `requiredScopes` (`401`/`403` enforcement)                     |
| `docs`                | `{ readmeText?: string; mcpSpecText?: string; loadDoc?: ... }` | `undefined`                  | Static content providers for `doc://server/readme` and `doc://mcp/specification`         |
| `version`             | `string`                                                       | `SERVER_VERSION`             | Server version reported during MCP handshake                                             |
| `enableSkills`        | `boolean`                                                      | `true`                       | Enables the SEP-2640 MCP Skills extension (`skills/list`, `skills/get`, `directoryRead`) |

## Configuration

| Environment Variable | Config Object Property    | Default                      | Description                                     |
| -------------------- | ------------------------- | ---------------------------- | ----------------------------------------------- |
| `NPM_REGISTRY_URL`   | `config.NPM_REGISTRY_URL` | `https://registry.npmjs.org` | URL of the NPM registry to use for all requests |

---

## MCP Server Capabilities (v2 API)

All tool responses conform to the MCP v2 dual output format, returning serialized JSON in `content[0].text` and the parsed object in `structuredContent`. Tools backed by package resources also append additive `resource_link` items to `content` for each successfully processed package:

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\n  \"results\": [...]\n}"
    },
    {
      "type": "resource_link",
      "uri": "npm://package/express/manifest",
      "name": "express-manifest",
      "mimeType": "application/json",
      "description": "Consolidated manifest and TypeScript types resource for npm package express"
    }
  ],
  "structuredContent": {
    "results": [...]
  }
}
```

### Server Resources

#### Static Resources (3)

| Name                | URI                        | MIME Type       | CacheHint      | Audience / Priority | Description                                                                                                  |
| ------------------- | -------------------------- | --------------- | -------------- | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `serverReadme`      | `doc://server/readme`      | `text/markdown` | `3_600_000` ms | `assistant` (`0.8`) | Main documentation and usage guide (`README.md`)                                                             |
| `serverMethodology` | `doc://server/methodology` | `text/markdown` | `3_600_000` ms | `assistant` (`0.9`) | Embedded reference for `npmScore` weights, `npmSize` fallback, OSV siblings, Scorecard `-1`, and OWASP LLM01 |
| `mcpSpecification`  | `doc://mcp/specification`  | `text/plain`    | `3_600_000` ms | `assistant` (`0.3`) | Full protocol and technical specification (`llms-full.txt`)                                                  |

#### Dynamic ResourceTemplates (5)

All 4 package templates support `completion/complete` for `{name}` via npm registry search, cache for `300_000` ms (`public`), and accept URL-encoded `@version` suffixes or scoped packages inside `{name}` (for example `npm://package/zod%403.24.0/manifest` or `npm://package/%40scope%2Fpkg%401.2.0/security`):

| Name              | URI Template                    | MIME Type          | Description                                                                                                              |
| ----------------- | ------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `packageManifest` | `npm://package/{name}/manifest` | `application/json` | Resolved manifest combining metadata, `dist`, `distTags`, license, dependency counts, and TypeScript coverage            |
| `packageSecurity` | `npm://package/{name}/security` | `application/json` | Consolidated security snapshot combining OSV vulnerabilities, deprecation checks, and GitHub / OpenSSF Scorecard posture |
| `packageReadme`   | `npm://package/{name}/readme`   | `text/markdown`    | On-demand README Markdown for an npm package (demarcated with `<untrusted_external_content>`)                            |
| `packageDeps`     | `npm://package/{name}/deps`     | `application/json` | On-demand direct and transitive dependency graph JSON for an npm package                                                 |
| Skills Extension  | `skill://{+path}`               | varies (`.md`)     | Exposed by `SkillsExtension` (`SEP-2640`) for reading `SKILL.md` and `references/*.md` files                             |

### Server Prompts (4 Prompts)

All prompts support `completion/complete` via `completable(...)` schemas for package search (including comma-separated deduplication) and option enums:

1. **`analyze-package`**
   - **Description**: Analyze an NPM package for security and quality.
   - **Arguments**: `package` (`string`, required), `focus` (`"all" | "security" | "dependencies" | "performance" | "types"`, optional, default `"all"`).
2. **`audit-supply-chain`**
   - **Description**: Run a deep supply-chain security audit on an npm package and its transitive tree.
   - **Arguments**: `package` (`string`, required, supports `name@version`), `environment` (`"production-backend" | "frontend-browser" | "cli-tooling" | "library"`, optional, default `"production-backend"`).
3. **`evaluate-migration`**
   - **Description**: Evaluate replacing a current npm package against candidate alternatives.
   - **Arguments**: `currentPackage` (`string`, required), `candidates` (`string`, optional comma-separated list), `priority` (`"balanced" | "bundle-size" | "typescript" | "maintenance" | "popularity"`, optional, default `"balanced"`).
4. **`triage-new-dependency`**
   - **Description**: Pre-install vetting gate (`GO`, `CAUTION`, `REJECT`) for candidate npm packages before running `npm install`.
   - **Arguments**: `packages` (`string`, required comma-separated list up to 25), `projectLicense` (`"MIT" | "Apache-2.0" | "ISC" | "BSD-3-Clause" | "GPL-3.0" | "UNLICENSED"`, optional, default `"MIT"`).

### Server Skills (`SEP-2640`)

When `enableSkills` is enabled (default `true`), the server attaches `SkillsExtension` (`io.modelcontextprotocol/skills` with `directoryRead: true`) in `strict: true` mode backed by `memorySkillFiles`. Clients can discover workflows via `skills/list`, inspect metadata and SHA-256 digests via `skills/get`, browse files via `resources/directory/read`, and fetch markdown guides via `resources/read`:

| Skill Name                 | Entry URI                                   | Reference File                                                     | Focus                                                      |
| -------------------------- | ------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------- |
| `npm-security-audit`       | `skill://npm-security-audit/SKILL.md`       | `skill://npm-security-audit/references/security-signals.md`        | OSV CVEs, Scorecard thresholds, `score: -1`, OWASP LLM01   |
| `npm-migration-evaluation` | `skill://npm-migration-evaluation/SKILL.md` | `skill://npm-migration-evaluation/references/migration-matrix.md`  | Priority profiles, `npmSize` fallback semantics, GPL rules |
| `npm-dependency-health`    | `skill://npm-dependency-health/SKILL.md`    | `skill://npm-dependency-health/references/scoring-and-licenses.md` | `getLocalPackageMetrics` formula weights and health bands  |
| `npm-package-triage`       | `skill://npm-package-triage/SKILL.md`       | `skill://npm-package-triage/references/triage-checklist.md`        | Pre-install `GO` / `CAUTION` / `REJECT` vetting criteria   |

---

### Tools Catalog (19 Tools)

All 19 tools define `inputSchema`, `outputSchema`, `annotations` (`title`, `readOnlyHint`, `openWorldHint`, `idempotentHint`), and SVG Data URI `icons`.

#### 1. `npmLatest`

- Get latest (or SemVer-resolved) version metadata, license, repository/bugs URLs, dependency counts, `dist` tarball/integrity info, and `types` path. Appends additive `npm://package/{name}/manifest` `resource_link` blocks.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 2. `npmVersions`

- Get all published version strings, `dist-tags`, and `latestVersionTag`.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 3. `npmDeps`

- Analyze direct, dev, and peer dependencies plus transitive dependency graph via `deps.dev`. Appends additive `npm://package/{name}/deps` `resource_link` blocks.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional), `includeFullContent` (`boolean`, optional, default `true`; set `false` to omit `transitiveGraph` and set `contentOmitted: true`)

#### 4. `npmTypes`

- Check built-in TypeScript declarations (`types`, `typings`, subpath `exports`) and `@types/*` DefinitelyTyped availability.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 5. `npmSize`

- Measure minified and gzipped bundle size via Bundlephobia (`8s` timeout, `1` retry) with automatic fallback to npm registry `dist.unpackedSize`. Reports `sizeSource` (`"bundlephobia"` or `"npm-registry-fallback"`), `gzipInKb` (`number | null`), and fallback `unpackedSizeBytes` / `fileCount`.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 6. `npmVulnerabilities`

- Scan root packages, transitive trees (`deps.dev`), and `ECOSYSTEM_MAP` siblings against `api.osv.dev/v1/querybatch`. Appends additive `npm://package/{name}/security` `resource_link` blocks.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 7. `npmTrends`

- Fetch download counts and daily averages over `last-week`, `last-month`, or `last-year`, plus batch summary statistics.
- **Input**: `packages` (`string[]`), `period` (`"last-week" | "last-month" | "last-year"`, optional, default `"last-month"`), `ignoreCache` (`boolean`, optional)

#### 8. `npmCompare`

- Side-by-side comparison of version, license, dependency counts, monthly downloads, publish date, and repository URL.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 9. `npmMaintainers`

- List package maintainers (`name`, `email`, `url`) and `maintainersCount`.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 10. `npmScore`

- Deterministic local `0` to `1` composite score (`popularity * 0.4 + quality * 0.3 + maintenance * 0.3`) via `getLocalPackageMetrics`, enriched with `deps.dev` GitHub metrics and OpenSSF Scorecard.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 11. `npmPackageReadme`

- Fetch package README Markdown from the npm registry or CDN fallback (`jsdelivr`, `unpkg`), wrapped in `<untrusted_external_content>` with `_meta.untrustedExternalContent = true`. Appends additive `npm://package/{name}/readme` `resource_link` blocks.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional), `includeFullContent` (`boolean`, optional, default `true`; set `false` to omit `readme` body and set `contentOmitted: true`)

#### 12. `npmSearch`

- Search npm registry packages (`/-/v1/search`) returning `limitUsed`, `totalResults`, `resultsCount`, and scored package entries. Emits `notifications/progress` when `progressToken` is provided.
- **Input**: `query` (`string`, 1 to 100 chars, no control chars), `limit` (`number`, optional, 1 to 50, default `10`), `ignoreCache` (`boolean`, optional)

#### 13. `npmLicenseCompatibility`

- Inspect package SPDX licenses and flag `UNKNOWN` or mixed `GPL` compatibility warnings across the package set.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 14. `npmRepoStats`

- Fetch GitHub repository stats (`stars`, `forks`, `openIssues`, `watchers`, `topics`, `defaultBranch`) and OpenSSF Scorecard checks (`deps.dev` + GitHub API), handling `no_repo_found` and `not_github_repo` states. Appends additive `npm://package/{name}/security` `resource_link` blocks.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 15. `npmDeprecated`

- Check deprecation messages for target packages and their `direct`, `development`, and `peer` dependencies (`dependencySummary`).
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 16. `npmChangelogAnalysis`

- Fetch GitHub `CHANGELOG.md` variants (wrapped in `<untrusted_external_content>` with `_meta.untrustedExternalContent = true`) and recent GitHub/npm release history (`no_changelog_found`, `no_repo_found`, `not_github_repo`).
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 17. `npmAlternatives`

- Suggest up to 5 functional alternatives using curated mappings and keyword search while filtering out `@types/*` and ecosystem plugins.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 18. `npmQuality`

- Local code quality score (`0` to `1`) based on TypeScript declarations, README presence, and dependency footprint.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

#### 19. `npmMaintenance`

- Local maintenance score (`0` to `1`) based on publish freshness and open issue count.
- **Input**: `packages` (`string[]`), `ignoreCache` (`boolean`, optional)

---

## License

This MCP server is licensed under the MIT License. See [LICENSE](LICENSE) for details.

MIT © [nekzus](https://github.com/nekzus)
