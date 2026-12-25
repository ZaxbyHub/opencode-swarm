/**
 * Temp paths for tests that used fixed absolute paths such as `/project`,
 * which the code under test turned into real folders on the drive root.
 */

import { afterAll } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { canonicalMkdtemp } from './tmpdir';

/** One throwaway root for the calling test file, with forward slashes. */
export function fileTempRoot(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	afterAll(() => {
		try {
			rmSync(dir, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 100,
			});
		} catch {
			// An open sqlite handle can keep it on Windows; it is under temp.
		}
	});
	return dir.replaceAll('\\', '/');
}

/** A path that no process can create: its parent is a regular file. */
export function unwritablePath(prefix: string): string {
	const file = `${fileTempRoot(prefix)}/blocker`;
	writeFileSync(file, '');
	return `${file}/child`;
}
