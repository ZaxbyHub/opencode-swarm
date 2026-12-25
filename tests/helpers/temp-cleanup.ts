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

export async function removePendingTempDirs(
	beforeRemoval: () => void,
): Promise<void> {
	if (pending.size === 0) {
		beforeRemoval();
		return;
	}
	// Un-awaited writes (learning-health.json) can land after the last test and
	// recreate a folder that was just removed. Let them finish first.
	await new Promise((resolve) => setTimeout(resolve, 250));
	beforeRemoval();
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
