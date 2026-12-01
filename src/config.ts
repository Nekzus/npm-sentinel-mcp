import { z } from 'zod';
import { normalizeRegistryUrl } from './core/context.js';
import { SERVER_VERSION } from './core/version.js';

export { SERVER_VERSION };

export const configSchema = z.object({
	NPM_REGISTRY_URL: z.string().optional().describe('URL of the NPM registry to use'),
});

const envRegistryUrl = (globalThis as { process?: { env?: Record<string, string | undefined> } })
	.process?.env?.NPM_REGISTRY_URL;

export let NPM_REGISTRY_URL = normalizeRegistryUrl(envRegistryUrl || 'https://registry.npmjs.org');

export function getNpmRegistryUrl(): string {
	return NPM_REGISTRY_URL;
}

export function setNpmRegistryUrl(url: string): void {
	NPM_REGISTRY_URL = normalizeRegistryUrl(url);
}
