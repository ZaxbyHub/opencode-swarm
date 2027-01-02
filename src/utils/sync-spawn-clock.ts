/**
 * Bun 1.3.13 and 1.3.14 on Windows subtract the whole time since the last
 * synchronous spawn from the time limit of the next one. A call after a pause
 * gets less than its limit, and after a pause longer than the limit it is ended
 * within milliseconds (#4396). Call `refreshSyncSpawnClock()` directly before
 * every synchronous child process with a limit. A call that directly follows
 * another synchronous spawn has its full limit without it.
 *
 * The refresh must start a process. A spawn with a `cwd` that is not a
 * directory starts none and repairs only a pause shorter than the limit of the
 * next call. A spawn of a missing executable repairs nothing. The 1 ms limit
 * ends the process at once, so the refresh does not wait for it (about 4 ms
 * instead of the full run).
 *
 * Remove this helper when no supported Bun version shortens the limit on Windows
 * any more: `workspace-snapshot-false-timeout.test.ts` then passes without the
 * refresh on each of them.
 */

import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { getSafeSystemRoot } from './windows-system-root.js';

export const _internals = {
	// Captured at load, so a test that replaces a spawn seam sees no extra call.
	spawnSync,
	platform: process.platform as NodeJS.Platform,
	bunVersion: process.versions.bun as string | undefined,
};

/** Does nothing except on Bun for Windows. Never throws. */
export function refreshSyncSpawnClock(): void {
	if (_internals.platform !== 'win32' || !_internals.bunVersion) return;
	try {
		const system32 = path.win32.join(getSafeSystemRoot(), 'System32');
		_internals.spawnSync(
			path.win32.join(system32, 'cmd.exe'),
			['/d', '/c', 'exit 0'],
			{ cwd: system32, windowsHide: true, stdio: 'ignore', timeout: 1 },
		);
	} catch {
		// The real call then runs as it would without the refresh.
	}
}
