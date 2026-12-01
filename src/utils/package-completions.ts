import { getNpmRegistryUrl } from '../config.js';
import { normalizeRegistryUrl } from '../core/context.js';
import { parsePackageInput } from '../handlers/common.js';
import { fetchWithRetry } from './fetch-retry.js';

const POPULAR_FALLBACK_PACKAGES = ['express', 'zod', 'react', 'typescript', 'vitest'];

export async function searchNpmPackageCompletions(
	value: string,
	registryUrl?: string,
): Promise<string[]> {
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		return POPULAR_FALLBACK_PACKAGES;
	}

	const baseUrl = normalizeRegistryUrl(registryUrl || getNpmRegistryUrl());
	try {
		const response = await fetchWithRetry(
			`${baseUrl}/-/v1/search?text=${encodeURIComponent(trimmed)}&size=10`,
			{},
			{ maxRetries: 0, timeoutMs: 3_000, skipThrottle: true },
		);
		if (!response.ok) {
			return [];
		}
		const data = (await response.json()) as {
			objects?: Array<{ package?: { name?: string } }>;
		};
		return (data.objects || [])
			.map((item) => item.package?.name)
			.filter((name): name is string => typeof name === 'string' && name.length > 0);
	} catch {
		return [];
	}
}

export async function completeCommaSeparatedPackages(
	value: string,
	registryUrl?: string,
): Promise<string[]> {
	const lastCommaIdx = value.lastIndexOf(',');
	if (lastCommaIdx === -1) {
		return searchNpmPackageCompletions(value, registryUrl);
	}

	const rawPrefix = value.slice(0, lastCommaIdx + 1);
	const afterComma = value.slice(lastCommaIdx + 1);
	const leadingWsMatch = afterComma.match(/^\s*/);
	const trailingWs = leadingWsMatch ? leadingWsMatch[0] : '';
	const currentQuery = afterComma.slice(trailingWs.length).trim();

	const existingPackages = new Set(
		value
			.slice(0, lastCommaIdx)
			.split(',')
			.map((segment) => parsePackageInput(segment.trim()).name.toLowerCase())
			.filter((segment) => segment.length > 0),
	);

	// Insertar espacio tras la coma cuando aún no se escribió el siguiente término
	const separator = currentQuery.length === 0 && trailingWs.length === 0 ? ' ' : trailingWs;
	const candidates = await searchNpmPackageCompletions(currentQuery, registryUrl);

	return candidates
		.filter((pkg) => !existingPackages.has(pkg.toLowerCase()))
		.map((pkg) => `${rawPrefix}${separator}${pkg}`);
}

export function completeEnumOptions(options: readonly string[]): (value: string) => string[] {
	return (value: string) => {
		const normalized = value.trim().toLowerCase();
		if (normalized.length === 0) {
			return [...options];
		}

		const startsWith = options.filter((opt) => opt.toLowerCase().startsWith(normalized));
		const contains = options.filter(
			(opt) => !opt.toLowerCase().startsWith(normalized) && opt.toLowerCase().includes(normalized),
		);
		return [...startsWith, ...contains];
	};
}
