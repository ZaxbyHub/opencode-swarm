/**
 * Temp paths for tests that used fixed absolute paths such as `/project`,
 * which the code under test turned into real folders on the drive root.
 */

import { writeFileSync } from 'node:fs';
import { removeAfterTests } from './temp-cleanup';
import { canonicalMkdtemp } from './tmpdir';

/** One throwaway root for the calling test file, with forward slashes. */
export function fileTempRoot(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	removeAfterTests(dir);
	return dir.replaceAll('\\', '/');
}

/** A path that no process can create: its parent is a regular file. */
export function unwritablePath(prefix: string): string {
	const file = `${fileTempRoot(prefix)}/blocker`;
	writeFileSync(file, '');
	return `${file}/child`;
}
