import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeRmRecursive } from './safe-test-dir';
import { canonicalMkdtemp } from './tmpdir.js';

/** Detect whether the test process can create file symlinks in its temp volume. */
export function canCreateFileSymlink(): boolean {
	const dir = canonicalMkdtemp('opencode-swarm-file-link-probe-');
	try {
		const target = join(dir, 'target');
		writeFileSync(target, '');
		try {
			symlinkSync(target, join(dir, 'link'), 'file');
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (
				code === 'EPERM' ||
				(process.platform === 'win32' && code === 'EACCES')
			) {
				return false;
			}
			throw error;
		}
	} finally {
		safeRmRecursive(dir);
	}
}
