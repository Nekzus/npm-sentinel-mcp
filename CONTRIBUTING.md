# Contributing to npm-sentinel-mcp

Thank you for contributing to `@nekzus/npm-sentinel-mcp`.

---

## 1. Governance & Standards

To maintain supply-chain integrity and code consistency, all contributions must follow these rules:

1. **Mandatory GPG Signing:** All local commits must be cryptographically signed using your GPG key (`git commit -S -m "..."`). Unsigned commits are rejected by branch protection rules.
2. **Conventional Commits:** Commit messages must follow the [Conventional Commits](https://conventionalcommits.org) specification:
   - `fix(scope): description` triggers a PATCH release.
   - `feat(scope): description` triggers a MINOR release.
   - `feat(scope)!: description` or `BREAKING CHANGE:` triggers a MAJOR release.
   - `docs:`, `chore:`, `refactor:`, `test:` perform maintenance without a release bump.
3. **Language Standard:** All source code, documentation, commit messages, and Pull Request descriptions must be written in **English**.

---

## 2. Architecture Constraints

The codebase supports both Node.js STDIO (`index.ts`) and Web Standard Streamable HTTP / Cloudflare Workers (`src/http.ts`).

- **No `node:*` imports in the shared core:** Keep `src/http.ts`, `src/server.ts`, `src/tools/`, `src/resources/`, `src/prompts/`, `src/skills/`, `src/handlers/`, `src/utils/`, `src/cache.ts`, `src/config.ts`, and `src/core/context.ts` free of `node:*` built-in imports and `node-fetch`.
- **Node-only code isolation:** Place Node-specific APIs (`node:fs`, `node:path`, `node:crypto`, `@modelcontextprotocol/server/stdio`) strictly inside `index.ts`, `src/core/node-runtime.ts`, and `src/core/node-lockfile-cache.ts`.
- **Static verification:** The test suite in `__tests__/handlers/http-streamable.test.ts` walks the `src/http.ts` dependency graph and fails if any `node:*` specifier or `node-fetch` import enters the HTTP bundle.

---

## 3. Development Workflow

### Step 1: Clone and Install

```bash
git clone https://github.com/Nekzus/npm-sentinel-mcp.git
cd npm-sentinel-mcp
pnpm install
```

### Step 2: Create a Feature Branch

Always branch off the `alpha` integration branch:

```bash
git checkout alpha
git pull origin alpha
git checkout -b feat/my-new-mcp-tool
```

### Step 3: Local Verification

Before opening a Pull Request, run linting/formatting, type checking, build, tests, and a live CLI check against `dist/index.js`:

```bash
npx biome check src/ index.ts __tests__/ package.json tsconfig.json server.json
npx tsc --noEmit
pnpm run build
npx vitest run
npx @modelcontextprotocol/inspector --cli node dist/index.js --method tools/list
```

#### Windows Development Notes

- **Avoid noisy root CRLF rewrites:** `biome.json` enforces `lf` line endings. On Windows, run `npx biome check` against targeted paths rather than `biome check --write .` so untouched root files with existing `CRLF` endings are not rewritten unnecessarily.
- **Incremental TypeScript cache (`.tsbuildinfo`):** `tsconfig.json` enables `incremental: true` with `tsBuildInfoFile: "./.tsbuildinfo"`. If you delete `dist/` manually, remove `.tsbuildinfo` before running `pnpm run build` so `tsc` regenerates all build outputs.

### Step 4: Submit a Pull Request

Push your branch to GitHub and open a Pull Request targeting `alpha`. Complete all items in the Pull Request template checklist.
