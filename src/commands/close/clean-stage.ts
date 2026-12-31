import * as fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { closeGroupCommitWriter } from '../../db/group-commit-writer';
import { closeProjectDb, projectDbExists } from '../../db/project-db';
import { removeStrandedAuthenticatedHeads } from '../../evidence/authenticated-file';
import { isLinked } from '../../hooks/knowledge-link';
import { clearAllScopes } from '../../scope/scope-persistence';
import {
	neutralizeResidueName,
	quarantineSwarmResidue,
} from '../../services/swarm-residue';
import { REPO_MEMORY_FILENAME } from '../../tools/repo-graph/indexed-storage';
import { atomicWriteSwarmFile } from '../../utils/atomic-write';
import { log } from '../../utils/logger';
import {
	removeDirWithWindowsLockRetry,
	WINDOWS_LOCK_RM_RETRY_DELAYS_MS,
} from '../../utils/windows-lock-retry';
import {
	ACTIVE_STATE_DIRS_TO_CLEAN,
	ACTIVE_STATE_TO_CLEAN,
	CLEAN_STAGE_DEADLINE_MS,
	KNOWLEDGE_FAMILY_ARTIFACTS,
	TERMINAL_STATE_FILES,
} from './constants.js';
import type { CleanStageResult, CloseStageContext } from './context.js';
import {
	clearKeptDatabase,
	removeSqliteSidecarsAfterClose,
} from './db-helpers.js';
import { _internals } from './internals.js';

/**
 * #3260-B: resolve the clean-stage admission deadline. This is an ADMISSION
 * budget, not a wall-clock cap on the whole stage — worst case is this
 * deadline plus one in-flight artifact schedule plus pre-unlink database
 * closure work. Env override SWARM_CLEAN_STAGE_DEADLINE_MS is for operators
 * and tests; invalid or non-positive values fall back to the default.
 */
export function resolveCleanStageDeadlineMs(): number {
	const raw = process.env.SWARM_CLEAN_STAGE_DEADLINE_MS;
	if (raw === undefined || raw === '') {
		return CLEAN_STAGE_DEADLINE_MS;
	}
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0
		? parsed
		: CLEAN_STAGE_DEADLINE_MS;
}

/**
 * FB-003 (#2968 swarm-pr-review): reap exported verification-receipt
 * bundles from `.swarm/plan-export/` — published
 * `receipt-<kind>-<unitId>-<12hex>/` directories (each holding receipt.json,
 * receipt.md and BYTE-COPIES of every cited artifact) and crashed-export
 * staging trees `.(receipt-...).tmp-<pid>-<ts>`. The retention registry's
 * `verification-receipts` row cites this sweep as its keyspaceBound reaper;
 * without it every distinct export would accumulate byte-copies forever.
 * Deletion is grammar-gated (never a prefix sweep); the traversed chain
 * (`.swarm` → `plan-export`) is containment-validated FIRST and a link on
 * it aborts the sweep (preserving everything, warning instead); a
 * bundle-shaped name that is itself a symlink is preserved with a warning,
 * never deleted through; and removal retries Windows lock errors
 * (EBUSY/EPERM/ENOTEMPTY/EFAULT; `maxRetries` on `fs.rm` does nothing under
 * Bun). Each delete is synchronous; only the waits between attempts leave the
 * event loop free. The waits share one budget of 550 ms for the whole sweep;
 * after that each bundle gets one attempt. Both link checks run again before
 * every attempt, because each wait lets other work run.
 */
export async function reapPlanExportReceiptBundles(
	directory: string,
	warn: (message: string) => void,
): Promise<number> {
	let removed = 0;
	const planExportDir = path.join(directory, '.swarm', 'plan-export');
	// FB-001/FB-003 (review round 2): before enumerating/removing, prove the
	// `.swarm` → `plan-export` chain we are about to traverse is REAL and
	// contained under the resolved project root. A model-planted junction at
	// `.swarm` or `.swarm/plan-export` would otherwise make `readdir`/`rm`
	// delete byte-copies OUTSIDE the project while the entries look like
	// receipt bundles. Each existing component must be a non-symlink
	// directory; the final component additionally must not itself be a link.
	let contained = false;
	let walkedChain = '';
	try {
		const root = await fs.realpath(directory);
		let cursor = root;
		contained = true;
		for (const segment of ['.swarm', 'plan-export']) {
			cursor = path.join(cursor, segment);
			let stat: Awaited<ReturnType<typeof fs.lstat>>;
			try {
				stat = await fs.lstat(cursor);
			} catch (err: unknown) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code === 'ENOENT' || code === 'ENOTDIR') {
					contained = false; // nothing to reap on a missing/blocked chain
					break;
				}
				throw err;
			}
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				warn(
					`Refusing to traverse link/non-directory plan-export ancestor: ${cursor}`,
				);
				contained = false;
				break;
			}
		}
		if (contained && (await fs.realpath(planExportDir)) !== cursor) {
			// Defensive: the fully-resolved target must be the chain we walked.
			warn(`plan-export resolves outside the walked chain: ${planExportDir}`);
			contained = false;
		}
		walkedChain = cursor;
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code !== 'ENOENT') {
			warn(
				`Receipt-bundle reaper containment check failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		contained = false;
	}
	if (!contained) return 0;
	let waitBudgetMs = WINDOWS_LOCK_RM_RETRY_DELAYS_MS.reduce(
		(sum, ms) => sum + ms,
		0,
	);
	const removalDeps = {
		..._internals,
		sleep: (ms: number) => {
			waitBudgetMs -= ms;
			return _internals.sleep(ms);
		},
	};
	try {
		for (const entry of await fs.readdir(planExportDir)) {
			if (
				!/^receipt-(task|phase)-[A-Za-z0-9._-]+-[0-9a-f]{12}$/.test(entry) &&
				!/^\.(receipt-(task|phase)-[A-Za-z0-9._-]+-[0-9a-f]{12})\.tmp-\d+-\d+$/.test(
					entry,
				)
			) {
				continue;
			}
			const target = path.join(planExportDir, entry);
			try {
				const stat = await fs.lstat(target);
				if (stat.isSymbolicLink()) {
					warn(
						`Preserved bundle-shaped symlink at plan-export entry (never deleted through): ${entry}`,
					);
					continue;
				}
				if (!stat.isDirectory()) continue;
				let planned = 0;
				const delays = WINDOWS_LOCK_RM_RETRY_DELAYS_MS.filter((ms) => {
					planned += ms;
					return planned <= waitBudgetMs;
				});
				await removeDirWithWindowsLockRetry(
					target,
					() =>
						fsSync.realpathSync.native(planExportDir) === walkedChain &&
						fsSync.lstatSync(target).isDirectory(),
					'plan-export or the bundle became a link during removal',
					removalDeps,
					delays,
				);
				removed += 1;
			} catch (err: unknown) {
				if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
					warn(
						`Failed to remove receipt bundle ${target}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		}
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
			warn(
				`Failed to read ${planExportDir} for receipt-bundle cleanup: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	return removed;
}

export async function runCleanStage(
	ctx: CloseStageContext,
): Promise<CleanStageResult> {
	let configBackupsRemoved = 0;
	const cleanedFiles: string[] = [];

	// Only delete active-state files that were successfully copied to the archive.
	// This prevents data loss when a partial archive succeeds for some files but
	// fails for others — only the backed-up files are safe to remove.
	const linkedKnowledgeShared = isLinked(ctx.directory);
	if (linkedKnowledgeShared) {
		// Defensive check: if the archive stage unexpectedly backed up a shared
		// knowledge-family artifact (indicates a bug in runArchiveStage), warn so
		// operators can diagnose. The artifact is still NOT deleted (guard below).
		for (const artifact of KNOWLEDGE_FAMILY_ARTIFACTS) {
			if (ctx.archivedActiveStateFiles.has(artifact)) {
				ctx.warnings.push(
					`[link-guard] Shared knowledge artifact "${artifact}" appears in ` +
						'the archive set while this worktree is linked — archive stage ' +
						'should have skipped it. Artifact will NOT be deleted.',
				);
			}
		}
	}
	let keptForDelegations = false;
	if (ctx.archivedActiveStateFiles.size > 0) {
		// #3260-B: admission deadline for the per-artifact unlink retry loop.
		// Once elapsed, no FURTHER artifact is admitted (each admission can add
		// up to one full per-artifact schedule); skipped artifacts stay in place
		// — their archive copies exist — and ONE bounded warning is emitted
		// after the loop. This deliberately does NOT skip the post-loop
		// terminal-state removal, residue quarantine, or the context.md reset:
		// those are unconditional close invariants.
		const stageDeadlineMs = resolveCleanStageDeadlineMs();
		const stageStartMs = _internals.now();
		let deadlineSkippedArtifacts = 0;
		for (const artifact of ACTIVE_STATE_TO_CLEAN) {
			if (_internals.now() - stageStartMs > stageDeadlineMs) {
				// Count only artifacts actually DENIED admission (archived
				// ones the loop would otherwise process); never-archived
				// entries skip below regardless.
				if (ctx.archivedActiveStateFiles.has(artifact)) {
					deadlineSkippedArtifacts += 1;
				}
				continue;
			}
			// Never delete cohort-shared knowledge state from a single worktree's
			// close (it was deliberately not archived above; peers may be active).
			if (linkedKnowledgeShared && KNOWLEDGE_FAMILY_ARTIFACTS.has(artifact)) {
				continue;
			}
			if (!ctx.archivedActiveStateFiles.has(artifact)) {
				const reason = ctx.archiveFailureReasons?.get(artifact);
				if ((TERMINAL_STATE_FILES as readonly string[]).includes(artifact)) {
					// Terminal plan-state is removed unconditionally below (resurrection
					// prevention), so it is NOT preserved here even though archiving failed.
					// Warn accurately that the forensic copy is missing but the file is still
					// removed — do not claim it was "preserved" (the removal contradicts that).
					ctx.warnings.push(
						reason
							? `${artifact} was not archived (${reason}); removing it anyway to prevent CLOSED-plan resurrection next session — no archive copy retained.`
							: `${artifact} was not archived; removing it anyway to prevent CLOSED-plan resurrection next session — no archive copy retained.`,
					);
					continue;
				}
				// This file was NOT successfully archived — do not delete it.
				// Only warn when a genuine archive failure was recorded (e.g. EBUSY,
				// EPERM, ENOSPC) so operators can diagnose without digging into logs.
				// Absent optional files (ENOENT during the archive stage) have no
				// recorded reason — they were simply never present, so we skip
				// silently rather than spuriously warning about a "preserved" file
				// that never existed.
				if (reason) {
					ctx.warnings.push(
						`Preserved ${artifact} because it was not successfully archived: ${reason}.`,
					);
				}
				continue;
			}
			const filePath = path.join(ctx.swarmDir, artifact);
			const unlinkArtifact = async (): Promise<void> => {
				try {
					await _internals.unlinkActiveStateFileWithRetry(filePath);
					cleanedFiles.push(artifact);
				} catch (err) {
					const errno = (err as NodeJS.ErrnoException)?.code;
					if (errno === 'ENOENT') {
						// File already absent — expected after archive-first cleanup; silent skip.
					} else {
						const reason = err instanceof Error ? err.message : String(err);
						// Same #3943 class as the post-mortem gate below — archive-sourced
						// names and OS error text route through the shared neutralizer
						// (found by the Phase 4.2 recurrence sweep; sibling of the two
						// issue-named sites).
						ctx.warnings.push(
							`Failed to clean active-state file ${neutralizeResidueName(artifact)} [${errno ?? 'unknown'}]: ${neutralizeResidueName(reason)}`,
						);
					}
				}
			};
			// For swarm.db, close the cached project-db connection for this
			// directory BEFORE unlinking. On Windows a long-lived WAL-mode
			// connection holds a file lock that makes fs.unlink fail with EBUSY
			// (swarm-pr-review F-005). closeProjectDb also checkpoints the
			// cached connection on close, but the archive stage already took a
			// transactionally consistent VACUUM INTO snapshot, so any checkpoint
			// here is redundant for the archive. The close is best-effort and
			// never throws into the clean stage.
			if (artifact === 'swarm.db') {
				try {
					await _internals.closeSnapshotCoordinationInitialization(
						ctx.directory,
					);
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					ctx.warnings.push(
						`Preserved swarm.db because snapshot coordination did not settle: ${reason}.`,
					);
					// Never unlink a database while an initializer may still be using it.
					continue;
				}
				// Issue #4204: background delegations outlive the close, and the
				// database has writes that their ledger does not have yet. Write the
				// ledger from the rows first, and unlink under the same store lock.
				// Without a complete ledger the database is the only copy: keep it.
				try {
					await _internals.removeDatabaseAfterDelegationRefresh(
						ctx.directory,
						async () => {
							// #2480: flush+close the group-commit writer FIRST (mirrors the
							// dispose/exit paths), then the DB handle. Closing only the
							// handle would leave the cached writer bound to a dead handle —
							// every post-close insight/phase-report write in this process
							// would then fail (fail-open, i.e. silently lost learning).
							try {
								closeGroupCommitWriter(ctx.directory);
							} catch {
								// best-effort — the unlink below will surface any real failure
							}
							try {
								closeProjectDb(ctx.directory);
							} catch {
								// best-effort — the unlink below will surface any real failure
							}
							await unlinkArtifact();
							// #2483 (reversing #1692): -wal/-shm go only with swarm.db. A kept db's WAL can hold a peer's committed rows.
							if (!projectDbExists(ctx.directory)) {
								removeSqliteSidecarsAfterClose(ctx.swarmDir);
							}
						},
					);
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					keptForDelegations = true;
					ctx.warnings.push(
						`Preserved swarm.db because the background delegations could not be written to their ledger: ${neutralizeResidueName(reason)}. It still holds them; the next /swarm close tries again to remove it.`,
					);
				}
				continue;
			}
			// For repo-memory.sqlite (issue #1534), close the cached repo-memory
			// connection for this directory BEFORE unlinking, mirroring the
			// swarm.db Windows EBUSY guard above. Best-effort and never throws
			// into the clean stage.
			if (artifact === REPO_MEMORY_FILENAME) {
				try {
					_internals.closeRepoMemory(ctx.directory);
				} catch {
					// best-effort — the unlink below will surface any real failure
				}
			}
			await unlinkArtifact();
		}
		if (deadlineSkippedArtifacts > 0) {
			// #3260-B: ONE bounded warning for the whole stage. Terminal-state
			// files are NOT covered by this skip — their unconditional removal
			// below still runs (resurrection prevention).
			ctx.warnings.push(
				`clean-stage admission deadline (${stageDeadlineMs} ms) exceeded; ${deadlineSkippedArtifacts} active-state artifact(s) left in place for preservation (archive copies exist; terminal-state removal still ran).`,
			);
		}
	} else {
		ctx.warnings.push(
			'Skipped active-state cleanup because no active-state files were archived. Files preserved to prevent data loss.',
		);
	}

	for (const artifact of ctx.archivedActiveStateFiles) {
		if (
			!/^post-mortem-[^/\\]+\.md$/.test(artifact) &&
			!/^drift-report-phase-\d+\.json$/.test(artifact)
		) {
			continue;
		}
		try {
			await fs.unlink(path.join(ctx.swarmDir, artifact));
			cleanedFiles.push(artifact);
		} catch (err) {
			const errno = (err as NodeJS.ErrnoException)?.code;
			if (errno !== 'ENOENT') {
				const reason = err instanceof Error ? err.message : String(err);
				// Archive-sourced names and OS error text can both embed control
				// bytes (the post-mortem gate's `[^/\\]+` admits them) — route
				// both through the shared neutralizer before any render sink
				// (#3943, same class as the config-backup/ledger siblings above).
				ctx.warnings.push(
					`Failed to clean active-state file ${neutralizeResidueName(artifact)} [${errno ?? 'unknown'}]: ${neutralizeResidueName(reason)}`,
				);
			}
		}
	}

	// Delete directories that were successfully archived
	// Uses archive-first-guard: only delete directories we confirmed are in the archive
	for (const dirName of ACTIVE_STATE_DIRS_TO_CLEAN) {
		if (!ctx.archivedActiveStateDirs.has(dirName)) {
			// Directory was NOT archived — do not delete
			continue;
		}
		const dirPath = path.join(ctx.swarmDir, dirName);
		try {
			await fs.rm(dirPath, { recursive: true, force: true });
			cleanedFiles.push(`${dirName}/`);
		} catch {
			// Per-directory failure is non-blocking
		}
	}

	// #4240: the authenticated heads for the evidence / WAL members live in the
	// user-scoped hive app-data dir outside `.swarm/`, so the directory sweep
	// above does not remove them. A stranded head makes the fail-closed reader
	// quarantine the next read. Drop heads whose member is gone; members that
	// survived (archive failure preserved them) keep their head.
	try {
		removeStrandedAuthenticatedHeads(ctx.directory);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		ctx.warnings.push(
			`Failed to clean stranded authenticated evidence heads: ${neutralizeResidueName(reason)}`,
		);
	}

	// Remove stale config-backup-*.json files AND ledger sibling files
	// (plan-ledger.archived-*.jsonl and plan-ledger.backup-*.jsonl) that
	// savePlan creates during identity-mismatch reinitialization. Without
	// this sweep, those siblings accumulate forever in .swarm/, undermining
	// the same "clean slate for next session" invariant that motivates the
	// plan-ledger.jsonl removal in ACTIVE_STATE_TO_CLEAN above. The primary
	// plan-ledger.jsonl is already archived into the bundle by stage 2, so
	// these stale siblings are pure noise and safe to delete here.
	try {
		const swarmFiles = await fs.readdir(ctx.swarmDir);
		const configBackups = swarmFiles.filter(
			(f) => f.startsWith('config-backup-') && f.endsWith('.json'),
		);
		for (const backup of configBackups) {
			try {
				await fs.unlink(path.join(ctx.swarmDir, backup));
				configBackupsRemoved++;
			} catch (err) {
				const errno = (err as NodeJS.ErrnoException)?.code;
				if (errno === 'ENOENT') {
					// Stale backup already absent — silent skip.
				} else {
					const reason = err instanceof Error ? err.message : String(err);
					ctx.warnings.push(
						`Failed to clean config-backup ${neutralizeResidueName(backup)} [${errno ?? 'unknown'}]: ${neutralizeResidueName(reason)}`,
					);
				}
			}
		}
		const ledgerSiblings = swarmFiles.filter(
			(f) =>
				(f.startsWith('plan-ledger.archived-') ||
					f.startsWith('plan-ledger.backup-')) &&
				f.endsWith('.jsonl'),
		);
		for (const sibling of ledgerSiblings) {
			try {
				await fs.unlink(path.join(ctx.swarmDir, sibling));
			} catch (err) {
				const errno = (err as NodeJS.ErrnoException)?.code;
				if (errno === 'ENOENT') {
					// Stale ledger sibling already absent — silent skip.
				} else {
					const reason = err instanceof Error ? err.message : String(err);
					ctx.warnings.push(
						`Failed to clean ledger sibling ${neutralizeResidueName(sibling)} [${errno ?? 'unknown'}]: ${neutralizeResidueName(reason)}`,
					);
				}
			}
		}
	} catch (err) {
		const errno = (err as NodeJS.ErrnoException)?.code;
		if (errno === 'ENOENT') {
			// swarmDir absent — nothing to clean; silent skip.
		} else {
			const reason = err instanceof Error ? err.message : String(err);
			ctx.warnings.push(
				`Failed to read ${ctx.swarmDir} for stale-file cleanup [${errno ?? 'unknown'}]: ${reason}`,
			);
		}
	}

	// Remove SWARM_PLAN checkpoint artifacts written by writeCheckpoint().
	// Cleans the new .swarm/plan-export/ location, the canonical .swarm/
	// location, and any legacy root-level artifacts from pre-7.0 sessions.
	// These are redundant copies of plan.json/plan.md (already archived)
	// and should not be left behind.
	let swarmPlanFilesRemoved = 0;
	const candidates = [
		path.join(ctx.directory, '.swarm', 'plan-export', 'SWARM_PLAN.json'),
		path.join(ctx.directory, '.swarm', 'plan-export', 'SWARM_PLAN.md'),
		path.join(ctx.directory, '.swarm', 'SWARM_PLAN.json'),
		path.join(ctx.directory, '.swarm', 'SWARM_PLAN.md'),
		path.join(ctx.directory, 'SWARM_PLAN.json'),
		path.join(ctx.directory, 'SWARM_PLAN.md'),
	];
	for (const candidate of candidates) {
		try {
			await fs.unlink(candidate);
			swarmPlanFilesRemoved++;
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
				ctx.warnings.push(
					`Failed to remove ${candidate}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	// FB-003 (#2968 swarm-pr-review): exported receipt bundles (see
	// reapPlanExportReceiptBundles below) — close is the lifecycle point the
	// retention registry's keyspaceBound premise for the verification-receipts
	// stream cites as its reaper.
	const receiptBundlesRemoved = await reapPlanExportReceiptBundles(
		ctx.directory,
		(message) => ctx.warnings.push(message),
	);

	// Atomic-write residue (issue #2035): discover candidates by REGISTERED
	// temp grammars (never substring heuristics), QUARANTINE verified stale
	// residue — a recoverable, manifest-backed move; automatic destructive
	// deletion is out of scope — and preserve + report everything else
	// (recent, active, tracked, symlink, constant-name, ambiguous). This
	// replaces the pre-#2035 blind `.tmp.`-prefix unlink sweep, which missed
	// every grammar current writers produce and removed files without gates.
	let residueQuarantined = 0;
	let residuePreserved = 0;
	try {
		const residue = await quarantineSwarmResidue(ctx.directory, {
			trigger: 'close',
		});
		residueQuarantined = residue.quarantined;
		residuePreserved = residue.preserved.length;
		if (residue.quarantined > 0 && residue.batchRelDir) {
			cleanedFiles.push(
				`${residue.quarantined} stale temp file(s) → ${residue.batchRelDir}/`,
			);
			ctx.warnings.push(
				`Quarantined ${residue.quarantined} stale atomic-write temp file(s) to .swarm/${residue.batchRelDir}/ (recoverable; rollback: /swarm config doctor --rollback-residue-quarantine).`,
			);
		}
		if (residue.preserved.length > 0) {
			const sample = residue.preserved
				.slice(0, 5)
				.map((p) => `\`${neutralizeResidueName(p.relPath)}\``)
				.join(', ');
			ctx.warnings.push(
				`Preserved ${residue.preserved.length} residue candidate(s) in place (recent/active/tracked/ambiguous): ${sample}${residue.preserved.length > 5 ? ' …' : ''}.`,
			);
		}
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		// Honest about partial outcomes (PR review PRR-005): an abort here can
		// occur after some entries already moved, so do not claim all were
		// preserved. Quarantine itself now guards each entry's move, so this
		// path only triggers on inventory/telemetry-level failures.
		ctx.warnings.push(
			// Error text can embed residue-derived and manifest-derived paths
			// — neutralize before rendering (#3943, mirroring doctor.ts's
			// quarantine catches fixed by #3942).
			`Atomic-write residue quarantine failed (status of individual candidates unknown — inspect .swarm/quarantine/): ${neutralizeResidueName(reason)}`,
		);
	}

	// The swarm.db that is kept for the delegations also has the closed plan and
	// its sessions. The archive has them too, so remove them here.
	if (keptForDelegations && projectDbExists(ctx.directory)) {
		const warning = await clearKeptDatabase(
			ctx.directory,
			path.join(ctx.archiveDir, 'swarm.db'),
			ctx.archivedActiveStateFiles.has('plan.md'),
		);
		if (warning) ctx.warnings.push(warning);
	}

	// Terminal-state removal (finalize knowledge-preservation fix): unconditionally
	// remove plan.json + plan-ledger.jsonl so the next session cannot resurrect the
	// CLOSED plan. loadPlan Step 1 and replayFromLedger have NO terminal-status filter
	// (see the CRITICAL note on ACTIVE_STATE_TO_CLEAN above), so a surviving terminal
	// plan.json OR ledger is materialized back into an active plan next session.
	//
	// Why here, unconditionally: the align stage's `git clean` previously deleted these
	// as a backstop even when the archive-first guard preserved them (archive failure).
	// Now that align only cleans an explicit build-artifact allowlist
	// (GITIGNORED_BUILD_ARTIFACTS) and no longer touches `.swarm/`, the clean stage must
	// own terminal-state removal itself. This is behavior-preserving for these two files
	// (the old blanket clean removed them regardless of archive success). They are copied
	// into the archive bundle first in stage 2 (ARCHIVE_ARTIFACTS), so the forensic trail
	// is retained whenever archiving succeeds; the ENOENT branch below covers the case
	// where the archive-gated cleanup already removed them.
	for (const terminalFile of TERMINAL_STATE_FILES) {
		try {
			await fs.unlink(path.join(ctx.swarmDir, terminalFile));
			if (!cleanedFiles.includes(terminalFile)) {
				cleanedFiles.push(terminalFile);
			}
		} catch (err) {
			const errno = (err as NodeJS.ErrnoException)?.code;
			if (errno === 'ENOENT') {
				// Already removed by the archive-gated cleanup above — expected; silent skip.
			} else {
				const reason = err instanceof Error ? err.message : String(err);
				ctx.warnings.push(
					`Failed to remove terminal-state file ${terminalFile} [${errno ?? 'unknown'}]: ${reason}`,
				);
			}
		}
	}

	// #519 (v6.71.1): clear persisted declare_scope files so the next session
	// starts without inherited scope. Scope files are ephemeral state; they are
	// not archived because they contain no forensic signal not already captured
	// by plan.json:files_touched.
	clearAllScopes(ctx.directory);

	// Reset context.md so new sessions start fresh
	const contextPath = path.join(ctx.swarmDir, 'context.md');
	const contextContent = [
		'# Context',
		'',
		'## Status',
		`Session closed after: ${ctx.projectName}`,
		`Closed: ${new Date().toISOString()}`,
		`Finalization: ${ctx.isForced ? 'forced' : ctx.planAlreadyDone ? 'plan-already-done' : 'normal'}`,
		'No active plan. Next session starts fresh.',
		'',
	].join('\n');
	// Reset context.md so new sessions start fresh. Written through the
	// canonical atomic helper (issue #2035): contained target, registered
	// temp grammar, exact own-temp cleanup, cache invalidation.
	try {
		await atomicWriteSwarmFile(contextPath, contextContent);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		ctx.warnings.push(`Failed to reset context.md: ${msg}`);
		log('[close-command] Failed to write context.md:', error);
	}

	return {
		cleanedFiles,
		configBackupsRemoved,
		swarmPlanFilesRemoved,
		receiptBundlesRemoved,
		residueQuarantined,
		residuePreserved,
	};
}
