import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVER_VERSION } from './version.js';

export function getPackageRootAndVersion(): { packageRoot: string; serverVersion: string } {
	let __filename: string;
	let __dirname = '';

	try {
		__filename = fileURLToPath(import.meta.url);
		__dirname = path.dirname(__filename);
	} catch {
		__dirname = process.cwd();
	}

	let packageRoot = process.cwd();
	if (__dirname && fs.existsSync(path.join(__dirname, 'package.json'))) {
		packageRoot = __dirname;
	} else if (__dirname && fs.existsSync(path.join(__dirname, '..', 'package.json'))) {
		packageRoot = path.join(__dirname, '..');
	} else if (__dirname && fs.existsSync(path.join(__dirname, '..', '..', 'package.json'))) {
		packageRoot = path.join(__dirname, '..', '..');
	} else if (__dirname && fs.existsSync(path.join(__dirname, '..', '..', '..', 'package.json'))) {
		packageRoot = path.join(__dirname, '..', '..', '..');
	}

	let serverVersion = SERVER_VERSION;
	try {
		const packageJsonPath = path.join(packageRoot, 'package.json');
		if (fs.existsSync(packageJsonPath)) {
			const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
			if (typeof packageJson.version === 'string' && packageJson.version.length > 0) {
				serverVersion = packageJson.version;
			}
		}
	} catch (error) {
		console.error('Error reading package.json version:', error);
	}

	return { packageRoot, serverVersion };
}

export function createNodeDocsLoader(
	packageRoot: string,
): (filename: string) => string | undefined {
	return (filename: string): string | undefined => {
		const targetPath = path.join(packageRoot, filename);
		if (!fs.existsSync(targetPath)) {
			return undefined;
		}
		return fs.readFileSync(targetPath, 'utf-8');
	};
}
