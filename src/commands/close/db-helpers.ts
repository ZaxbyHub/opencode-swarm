import { promises as fs } from 'node:fs';
import path from 'node:path';
import { clearArchivedSessionState } from '../../db/closed-session-state';
import { hasSqliteLedger } from '../../plan/ledger-sqlite';
import { withPlanLifecycleLock } from '../../plan/manager';
import { neutralizeResidueName } from '../../services/swarm-residue';
import { log } from '../../utils/logger';
import { _internals } from './internals.js';

/**
 * Remove the SQLite WAL sidecars (swarm.db-wal / swarm.db-shm) immediately
 * after the clean stage unlinks swarm.db (#2483, deliberately reversing the
 * #1692 preserve decision): once the main db is unlinked the sidecar paths
 * are meaningless for future opens — no new opener can attach — and live
 * processes keep their already-open fds, so deleting the PATH cannot corrupt
 * them. Best-effort and per-file fail-open: ENOENT (already gone) and EBUSY
 * (Windows open-handle collision) are skipped silently.
 */
export function removeSqliteSidecarsAfterClose(swarmDir: string): void {
	for (const sidecar of ['swarm.db-wal', 'swarm.db-shm']) {
		try {
			// _internals seam (review FB-7): the EBUSY skip branch is part of the
			// Windows contract and is exercised by injecting a throwing unlink
			// rather than relying on platform-specific open-handle races.
			_internals.unlinkSidecarSync(path.join(swarmDir, sidecar));
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code !== 'ENOENT' && code !== 'EBUSY') {
				log('[close-command] failed to remove sqlite sidecar:', error);
			}
		}
	}
}

/**
 * Remove the closed plan and the state of its sessions from a database that
 * close keeps for the background delegations (issue #4204). A normal close
 * removes them with `swarm.db`; here the next start would restore the plan, the
 * old agent sessions, Lean Turbo runs, scope bindings and PR workflow gates,
 * and a new plan would see the old QA gates and phase reports. Coordination
 * rows of background work (`background.*`) stay, and so do the learning and
 * observability tables, which bring no session or plan back. The import markers
 * stay too: they stop an old file from being imported again.
 *
 * Nothing goes that the archived copy does not have. The locks are those of
 * `/swarm reset`, in the same order: plan.json, then the plan ledger. If another
 * session has changed the plan since the archive, that session works with this
 * database, and all of it stays. Returns a warning when something stays.
 */
export async function clearKeptDatabase(
	directory: string,
	archiveFile: string,
	planMarkdownArchived: boolean,
): Promise<string | null> {
	let left = 'closed plan or session state';
	try {
		left = hasSqliteLedger(directory)
			? 'closed plan and session state'
			: 'closed session state';
		return await withPlanLifecycleLock(
			directory,
			'close-kept-database',
			async () => {
				if (hasSqliteLedger(directory)) {
					if (
						!(await _internals.clearPlanLedgerForReset(directory, archiveFile))
					) {
						return 'The kept swarm.db has plan changes that are newer than the archive, so close left the plan and the session state in it, and the next session continues with them. Run /swarm close again to close that plan.';
					}
					left = 'closed session state';
					// A reader can have written it back since close removed it.
					if (planMarkdownArchived) {
						await fs.rm(path.join(directory, '.swarm', 'plan.md'), {
							force: true,
						});
					}
				}
				const changed = clearArchivedSessionState(directory, archiveFile);
				return changed > 0
					? `The kept swarm.db still has ${changed} session-state record(s) that changed after the archive was made.`
					: null;
			},
		);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return `The kept swarm.db still has the ${left}, and the next session can bring it back: ${neutralizeResidueName(reason)}. Run /swarm close again.`;
	}
}
