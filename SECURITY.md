# Security Policy

## Supported Versions

Use the latest release of `@nekzus/mcp-server` to receive current security fixes.

| Version | Supported |
| ------- | --------- |
| 1.x     | Yes       |
| < 1.0   | No        |

## Reporting a Vulnerability

If you discover a security vulnerability, do not open a public issue. Instead:

1. Email the maintainers at [nekzus.dev@gmail.com](mailto:nekzus.dev@gmail.com) or submit a GitHub Private Vulnerability Report.
2. Include a clear description of the issue and steps to reproduce it.
3. Maintainers will acknowledge your report within 24 hours and coordinate a patch.

## Security Architecture & Defenses

This MCP server applies layered controls to protect host environments, serverless runtimes, AI clients, and downstream users:

- **Input Validation & Sanitization**:
  - Batch analysis tools enforce `PackageListSchema` (minimum 1, maximum 25 packages per call) to limit registry enumeration and amplification.
  - `npmSearch` enforces `SearchQuerySchema` (trimmed, 1 to 100 characters, rejecting `\0`, `\r`, `\n`, and `\t`).
  - `isValidNpmPackageName`, `isValidGitHubSlug`, and `decodePackageVariable` validate package identifiers, GitHub owner/repository slugs, and URI-encoded version specifiers (rejecting whitespace, NUL bytes, `/`, `?`, and `#`).
- **Prototype Pollution Safeguards**: Internal dictionary lookups (`ECOSYSTEM_MAP`, `KNOWN_ALTERNATIVES_MAP`, `resolvePackageVersion`) use `Object.hasOwn()` so reserved property names (`constructor`, `__proto__`) cannot resolve inherited properties.
- **Stateless & Read-Only Execution**: All 19 tools issue read-only queries against public endpoints (npm registry, `api.deps.dev`, `api.osv.dev`, `api.npmjs.org`, `bundlephobia.com`, `api.github.com`, `cdn.jsdelivr.net`, `unpkg.com`). The server does not write workspace files, execute package scripts, or publish artifacts.
- **Transport & Proxy Guards (`@nekzus/mcp-server/http`)**:
  - `allowedHosts` enforces `Host` header validation (`hostHeaderValidationResponse`) to mitigate DNS-rebinding attacks.
  - `allowedOrigins` enforces `Origin` header validation (`originValidationResponse`) to restrict cross-origin browser access.
  - `bearerAuth` (`requireBearerAuth`) supports bearer token verification and required scope enforcement (`401` on missing/invalid tokens, `403` on insufficient scopes).
  - **Runtime Isolation**: `src/http.ts` and the shared core contain zero `node:*` built-in imports and zero `node-fetch` dependencies, preventing unintended filesystem or process access in edge/worker runtimes (`workerd`, Deno, Bun).
  - **Per-Instance State Isolation**: Each `createMcpHttpHandler` instance creates an isolated in-memory cache and binds its configured `npmRegistryUrl` without mutating global state.
- **STDIO Channel & Container Integrity**:
  - Structured logs (`defaultStderrLogger` / `createStderrLogger`) write exclusively to `stderr` with optional W3C `traceId` (`traceparent`), preventing JSON-RPC framing corruption or injection on `stdout`.
  - STDIO mode opens zero local listening network sockets.
  - The multi-stage Docker image builds and runs under the non-root `USER node` account.
- **Skill Catalog Integrity (`SEP-2640`)**:
  - Embedded skills are served solely from immutable in-memory files (`memorySkillFiles`) in `strict: true` mode with SHA-256 digests (`sha256:...`).
  - `parseSkillUrl` accepts only `skill:` URIs without query strings or fragments, and `resources/read` rejects malformed URI encodings, unregistered paths, or directory URIs (`ResourceNotFoundError` `-32602`) to prevent path traversal.
- **Resource Exhaustion & Abort Propagation**:
  - Cooperative cancellation propagates `ctx.mcpReq.signal` (`AbortSignal`) across batch tool execution, `fetchWithRetry`, concurrency wait queues, and backoff timers.
  - Outbound HTTP calls share a bounded concurrency limiter (`5` concurrent slots via `createConcurrencyLimiter`).
  - Upstream `Retry-After` delays are capped at `30s` (`HTTP_MAX_RETRY_AFTER_MS = 30_000`) to prevent indefinite request stalling.
  - `npmSize` limits Bundlephobia requests to an `8s` timeout and `1` retry before falling back deterministically to the npm registry manifest (`dist.unpackedSize`).
- **Indirect Prompt Injection Mitigations (OWASP LLM01)**:
  - `npmPackageReadme` and `npmChangelogAnalysis` wrap maintainer-authored Markdown and release notes inside `<untrusted_external_content source="..." package="..." type="...">` tags and escape closing `</untrusted_external_content` tags case-insensitively (`&lt;/untrusted_external_content`).
  - Responses attach `_meta.untrustedExternalContent = true` and `_meta.sources` arrays for programmatic client inspection.
  - Server `instructions`, tool descriptions, prompt templates, and skill playbooks explicitly instruct consuming agents to treat demarcated text as passive data.
- **Privacy Policy**: No user credentials, tokens, or personal identifying information (PII) are stored or logged by default.
