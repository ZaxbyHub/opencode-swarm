/**
 * Temp folders to remove when the test run ends. The preload
 * `tests/preload/project-db-cleanup.ts` drains this in a global `afterAll`,
 * after it closes the project databases. `process.on('exit')` does not run
 * under `bun test`.
 */
import { existsSync, rmSync } from 'node:fs';
import { removeTreeWithRetry } from './tmpdir';

// Some test files leave `existsSync` mocked until the process ends.
const nativeExistsSync = existsSync;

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
	removeTempDirs(pending);
	pending.clear();
}

// A held folder costs about 100 ms of retries, so only the first few get them.
const MAX_RETRIED_FAILURES = 5;

function removeTreeOnce(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
	if (nativeExistsSync(dir))
		throw new Error(`still present after removal: ${dir}`);
}

/** A folder that cannot be removed is reported, not thrown. */
export function removeTempDirs(
	dirs: Iterable<string>,
	remove: (dir: string) => void = removeTreeWithRetry,
	removeOnce: (dir: string) => void = removeTreeOnce,
): void {
	let failures = 0;
	const all = [...dirs];
	const reported = new Set<string>();
	for (const dir of all) {
		try {
			(failures < MAX_RETRIED_FAILURES ? remove : removeOnce)(dir);
		} catch (err) {
			failures++;
			reported.add(dir);
			console.warn(`temp-cleanup: could not remove ${dir}: ${err}`);
		}
	}
	// A late write can recreate a folder while the later ones are removed.
	for (const dir of all) {
		if (!reported.has(dir) && nativeExistsSync(dir)) {
			console.warn(`temp-cleanup: folder is back after removal: ${dir}`);
		}
	}
}
