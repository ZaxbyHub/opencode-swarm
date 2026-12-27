import * as fs from 'node:fs';
import * as path from 'node:path';
import { withEvidenceLock } from '../evidence/lock.js';

/** Lock key of every plan-ledger append, re-root and reset. */
export const LEDGER_LOCK_PATH = path.join('.swarm', 'plan-ledger.jsonl');

/** While this file exists, ledger readers report an empty ledger. */
export const resetMarkerPath = (directory: string): string =>
	path.join(directory, '.swarm', 'plan-ledger.resetting');

/** Only for a caller that holds the plan-ledger lock: then no reset is running. */
export function removeResetMarkerUnderLock(directory: string): void {
	try {
		fs.unlinkSync(resetMarkerPath(directory));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
	}
}

/**
 * Remove the marker of a reset whose process died. A reset writes the marker,
 * and removes it, while it holds the plan-ledger lock, and nothing breaks the
 * lock of a live process. So the marker is stale if this call gets the lock.
 * If the lock stays busy for `timeoutMs`, a reset can still be running: the
 * marker stays, and the call throws.
 */
export async function removeStaleResetMarker(
	directory: string,
	timeoutMs?: number,
): Promise<void> {
	if (!fs.existsSync(resetMarkerPath(directory))) return;
	await withEvidenceLock(
		directory,
		LEDGER_LOCK_PATH,
		'plan-ledger',
		'stale-reset-marker',
		async () => removeResetMarkerUnderLock(directory),
		timeoutMs,
	);
}
