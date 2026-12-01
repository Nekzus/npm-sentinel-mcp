#!/usr/bin/env node

import * as fs from 'node:fs';
import * as path from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { z } from 'zod';
import {
	type configSchema,
	getNpmRegistryUrl,
	NPM_REGISTRY_URL,
	setNpmRegistryUrl,
} from './src/config.js';
import {
	createNodeLockfileCache,
	installDefaultNodeLockfileInvalidator,
} from './src/core/node-lockfile-cache.js';
import { createNodeDocsLoader, getPackageRootAndVersion } from './src/core/node-runtime.js';
import { isNpmPackageInfo, isNpmPackageVersionData } from './src/schemas.js';
import { createMcpServer } from './src/server.js';

// Habilitar invalidación por lockfile sobre la caché por defecto al usar el entrypoint Node
installDefaultNodeLockfileInvalidator({ eagerInit: false });

export {
	createEmptyArrayErrorResponse,
	type DepsDevProjectData,
	fetchReadmeFromCDN,
	fetchRepoStatsFromDepsDev,
	fetchTransitiveDependenciesFromDepsDev,
	getLocalPackageMetrics,
	type HandlerExecutionOptions,
	handleNpmAlternatives,
	handleNpmChangelogAnalysis,
	handleNpmCompare,
	handleNpmDeprecated,
	handleNpmDeps,
	handleNpmLatest,
	handleNpmLicenseCompatibility,
	handleNpmMaintainers,
	handleNpmMaintenance,
	handleNpmPackageReadme,
	handleNpmQuality,
	handleNpmRepoStats,
	handleNpmScore,
	handleNpmSearch,
	handleNpmSize,
	handleNpmTrends,
	handleNpmTypes,
	handleNpmVersions,
	handleNpmVulnerabilities,
	type LocalScoreResult,
	wrapUntrustedContent,
} from './src/handlers/index.js';
export { fetchWithRetry } from './src/utils/fetch-retry.js';
export {
	createMcpServer,
	getNpmRegistryUrl,
	isNpmPackageInfo,
	isNpmPackageVersionData,
	NPM_REGISTRY_URL,
	setNpmRegistryUrl,
};

export function createServer({ config }: { config: z.infer<typeof configSchema> }) {
	const { packageRoot, serverVersion } = getPackageRootAndVersion();
	const loadDoc = createNodeDocsLoader(packageRoot);
	return createMcpServer({
		config,
		version: serverVersion,
		docs: { loadDoc },
	}).server;
}

export default createServer;

async function main() {
	const { packageRoot, serverVersion } = getPackageRootAndVersion();
	const stdioCache = createNodeLockfileCache();
	const loadDoc = createNodeDocsLoader(packageRoot);

	serveStdio(
		() =>
			createMcpServer({
				config: {},
				version: serverVersion,
				cache: stdioCache,
				docs: { loadDoc },
			}),
		{
			legacy: 'serve',
			onerror: (error) => {
				console.error('[STDIO Error]', error);
			},
		},
	);
}

const isMainModule = (): boolean => {
	try {
		if (process.argv[1]) {
			return (
				fs.realpathSync(path.resolve(process.argv[1])) ===
				fs.realpathSync(path.resolve(import.meta.filename || ''))
			);
		}
	} catch {
		// Ignorar si falla la resolución de ruta del módulo principal
	}
	return false;
};

if (isMainModule() && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
	main().catch((error) => {
		console.error('Server error:', error);
		process.exit(1);
	});
}
