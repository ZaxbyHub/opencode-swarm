/** The Windows system root, from the environment only when it is well formed. */

import * as path from 'node:path';

const DEFAULT_SYSTEM_ROOT = 'C:\\Windows';
const UNSAFE_PATH_CHARACTERS = new Set([
	':',
	'"',
	"'",
	';',
	'&',
	'|',
	'<',
	'>',
	'^',
	'%',
	'!',
	'?',
	'*',
	'`',
	'$',
]);

export function containsUnsafePathSyntax(value: string): boolean {
	return [...value].some(
		(character) =>
			character.charCodeAt(0) < 32 || UNSAFE_PATH_CHARACTERS.has(character),
	);
}

/**
 * Return a syntactically valid local SystemRoot without probing the filesystem.
 * The fallback preserves the historical behavior for missing or tampered values.
 */
export function getSafeSystemRoot(): string {
	const raw = process.env.SystemRoot;
	if (
		typeof raw !== 'string' ||
		!/^[A-Za-z]:[\\/]/.test(raw) ||
		containsUnsafePathSyntax(raw.slice(2)) ||
		raw
			.slice(3)
			.split(/[\\/]+/)
			.some((segment) => segment === '.' || segment === '..')
	) {
		return DEFAULT_SYSTEM_ROOT;
	}

	const normalized = path.win32.normalize(raw);
	return normalized.length > 3 ? normalized.replace(/\\+$/, '') : normalized;
}
