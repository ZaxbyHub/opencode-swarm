/**
 * Temp folders to remove when the test run ends. The preload
 * `tests/preload/project-db-cleanup.ts` drains this in a global `afterAll`,
 * after it closes the project databases. `process.on('exit')` does not run
 * under `bun test`.
 */
import { rmSync } from 'node:fs';

const pending = new Set<string>();

export function removeAfterTests(dir: string): void {
	pending.add(dir);
}

export function removePendingTempDirs(): void {
	for (const dir of pending) {
		try {
			rmSync(dir, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 100,
			});
		} catch {
			// Still held open; it is under the temp directory.
		}
	}
	pending.clear();
}
