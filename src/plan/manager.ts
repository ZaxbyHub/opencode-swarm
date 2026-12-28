import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';

/**
 * Typed error for concurrent plan modification (#444 item 3).
 * Thrown when savePlan exhausts CAS retries due to concurrent writers.
 * Callers can catch this specifically to refresh and retry at the outer level.
 */
export class PlanConcurrentModificationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'PlanConcurrentModificationError';
	}
}

/**
 * Internal control-flow error used to stop every recovery rung when the
 * coordinator's captured hydration generation is no longer authoritative.
 * Broad availability catches must rethrow this instead of trying a fallback
 * that could publish stale durable state.
 */
export class PlanRecoverySupersededError extends Error {
	constructor(message = 'plan recovery superseded by a newer generation') {
		super(message);
		this.name = 'PlanRecoverySupersededError';
	}
}

/**
 * Thrown when savePlan detects that the incoming plan would silently drop one
 * or more tasks from the prior plan without the caller acknowledging the
 * removal (issue #853).
 *
 * Callers must pass `options.acknowledged_removals.ids` covering every missing
 * task id together with a non-empty reason to proceed.
 */
export class PlanTaskRemovalNotAcknowledgedError extends Error {
	readonly missingTasks: Array<{
		id: string;
		phase: number;
		status: TaskStatus;
	}>;
	constructor(
		missingTasks: Array<{ id: string; phase: number; status: TaskStatus }>,
	) {
		const idList = missingTasks.map((t) => `${t.id}(${t.status})`).join(', ');
		super(
			`PLAN_TASK_REMOVAL_NOT_ACKNOWLEDGED: the following tasks were present in the prior plan but missing from the new save: ${idList}. Pass acknowledged_removals.ids covering all missing task IDs with a non-empty reason to proceed.`,
		);
		this.name = 'PlanTaskRemovalNotAcknowledgedError';
		this.missingTasks = missingTasks;
	}
}

/**
 * Caller-supplied acknowledgement that a save_plan operation is intentionally
 * removing tasks from the prior plan (issue #853). Passed to savePlan via the
 * `acknowledged_removals` option; `ids` must list every task id missing from
 * the incoming plan; `reason` must be non-empty; `source` identifies the
 * caller (e.g. 'save_plan_tool', 'phase_complete_rebuild_from_ledger').
 */
export interface AcknowledgedRemovals {
	ids: string[];
	reason: string;
	source: string;
}

import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import {
	normalizeCurrentPhaseInPlace,
	type Phase,
	type Plan,
	PlanSchema,
	type RuntimePlan,
	resolveActivePhaseId,
	type Task,
	type TaskStatus,
} from '../config/plan-schema';
import {
	advanceTaskCheckpointReceiptGeneration,
	repairTaskCheckpointReceiptForCompletion,
} from '../db/task-checkpoint-receipt.js';
import { epicMergeFailureSkipsCheckpoint } from '../epic/merge-epoch.js';
import { appendCoreEventSync } from '../events/core-events.js';
import { readSwarmFileAsync } from '../hooks/utils';
import {
	acquireOwnerLockOnce,
	getOwnerLockPath,
	isLocked,
	LOCK_TIMEOUT_MS,
	tryAcquireLock,
} from '../parallel/file-locks.js';
import { recordTaskAttempt } from '../services/run-memory.js';
import { emit } from '../telemetry.js';
import type { SpecStaleDetectedEvent } from '../types/events';
import { criticalWarn, warn } from '../utils';
import { bunHash, bunWrite } from '../utils/bun-compat';
import { canonicalRootKeyFresh } from '../utils/canonical-root.js';
import { assertProjectRoot } from '../utils/project-boundary';
import {
	computeSpecDiff,
	isObligationPreserving,
	isSpecStale,
} from '../utils/spec-hash';
import {
	invalidateCachedArtifact,
	readCachedParsedFile,
} from '../utils/swarm-artifact-cache';
import type { AutoCheckpointOutcome } from './auto-checkpoint.js';
import {
	appendLedgerEvent,
	computeCurrentPlanHash,
	computePlanLedgerHash,
	getLatestLedgerSeq,
	initLedger,
	type LedgerEvent,
	type LedgerEventInput,
	LedgerStaleWriterError,
	ledgerExists,
	loadLastApprovedPlan,
	readLedgerEvents,
	readLedgerEventsWithIntegrity,
	replacePlanLedgerWithRoot,
	replaceTruncatedLedgerWithRecoveryRoot,
	replayFromLedger,
	replayFromLedgerWithStatus,
	takeSnapshotEvent,
	takeSnapshotWithRetry,
} from './ledger';
import { normalizeExecutionProfileForHash } from './planning-profile';
import { removeStaleResetMarker } from './reset-marker';
import { derivePlanId, derivePlanIdentityHash } from './utils';

// Track which workspaces have already had their startup ledger integrity check.
// Keyed by resolved workspace directory so each workspace gets exactly one check
// per process lifetime, even when a long-lived process touches multiple repos.
const startupLedgerCheckedWorkspaces = new Set<string>();

// #1269 finding-2 (hardened): persist the unrecoverable ledger-stale condition
// per-workspace so it can be surfaced on EVERY loadPlan return, not just the
// first one per process. The expensive replay that DETECTS staleness is gated to
// startup-only (startupLedgerCheckedWorkspaces) because active-session hash
// mismatches are expected from concurrent writes — but the flag set there landed
// only on a throwaway clone and never reached later update_task_status /
// phase_complete loads. This Set records "this workspace genuinely failed ledger
// replay at startup with no approved snapshot," and the chokepoint near
// `return validated` re-attaches `_ledgerReplayStale` after a CHEAP self-heal
// recheck (plan↔ledger hash) that auto-clears once the workspace reconverges.
//
// Invariant 8: keyed by `path.resolve(directory)` and bounded by the number of
// distinct workspaces a single process touches — identical lifetime, keying, and
// eviction profile to `startupLedgerCheckedWorkspaces` above. It is NOT
// session-keyed, so MAX_TRACKED_SESSIONS / FIFO session eviction does not apply;
// it mirrors the pre-existing per-workspace precedent.
const ledgerStaleWorkspaces = new Set<string>();

// In-process mutex for the loadPlan recovery path (Step 4b).
// Prevents two concurrent loadPlan calls from racing through the
// approved-snapshot recovery and both calling savePlan (#444 item 6).
const recoveryMutexes = new Map<string, Promise<void>>();

const PLAN_JSON_CACHE_NAMESPACE = 'plan-json:validated:v1';

/** Reset the startup ledger check flag. For testing only. */
export function resetStartupLedgerCheck(): void {
	startupLedgerCheckedWorkspaces.clear();
	// Clear the persisted ledger-stale set alongside the startup-check set: a
	// reset re-opens the expensive startup replay, so any prior staleness verdict
	// must be re-derived from scratch rather than lingering as a stuck refusal.
	ledgerStaleWorkspaces.clear();
	recoveryMutexes.clear();
}

/**
 * Test-only dependency-injection seam. Production code calls
 * `_internals.loadPlan(...)`, `_internals.loadPlanJsonOnly(...)`, etc. so tests
 * can replace the functions on this object without touching the real module —
 * `mock.module` from `bun:test` leaks across files in Bun's shared test-runner
 * process, which would corrupt unrelated suites. Mutating this local object is
 * file-scoped and trivially restorable via `afterEach`.
 */
export const _internals: {
	loadPlan: typeof loadPlan;
	/** Spec hash of plan.json as read under the spec.md owner lock (marker decision). */
	readPlanSpecHashUnderLock: (directory: string) => Promise<string | undefined>;
	loadPlanJsonOnly: typeof loadPlanJsonOnly;
	readPlanJsonUtf8: typeof readPlanJsonUtf8;
	readPlanFileUtf8: typeof readPlanFileUtf8;
	verifyWrittenPlanJson: typeof verifyWrittenPlanJson;
	writeRebuildPlanMarkdown: typeof writeRebuildPlanMarkdown;
	ledgerExists: typeof ledgerExists;
	replayFromLedger: typeof replayFromLedger;
	loadLastApprovedPlan: typeof loadLastApprovedPlan;
	readLedgerEventsWithIntegrity: typeof readLedgerEventsWithIntegrity;
	regeneratePlanMarkdown: typeof regeneratePlanMarkdown;
	/**
	 * Epic v2 C3: skip the #2582 auto-checkpoint for an open epic's task
	 * whose worktree merge-back failed (one existsSync when no epic).
	 */
	epicMergeFailureSkipsCheckpoint: typeof epicMergeFailureSkipsCheckpoint;
	recordTaskAttempt: typeof recordTaskAttempt;
	/**
	 * Issue #2582 — the checkpoint.auto_checkpoint_threshold runtime trigger,
	 * invoked once per completed-task transition in `updateTaskStatus`. Exposed
	 * through `_internals` (AGENTS.md invariant 7) so tests fault-inject the
	 * non-fatal contract without mocking the module graph.
	 */
	maybeSaveAutoCheckpoint: (
		directory: string,
		plan: Plan,
	) => Promise<AutoCheckpointOutcome>;
} = {
	loadPlan,
	readPlanSpecHashUnderLock,
	loadPlanJsonOnly,
	readPlanJsonUtf8,
	readPlanFileUtf8,
	verifyWrittenPlanJson,
	writeRebuildPlanMarkdown,
	ledgerExists,
	replayFromLedger,
	loadLastApprovedPlan,
	readLedgerEventsWithIntegrity,
	regeneratePlanMarkdown,
	epicMergeFailureSkipsCheckpoint,
	recordTaskAttempt,
	maybeSaveAutoCheckpoint: defaultMaybeSaveAutoCheckpoint,
};

/** @internal Test seam for snapshot retry helper */
export const _snapshot_test_exports = { takeSnapshotWithRetry };

// ── CAS backoff constants ─────────────────────────────────────────────────────
const CAS_BACKOFF_START_MS = 5;
const CAS_BACKOFF_CAP_MS = 250;
const CAS_BACKOFF_JITTER = 0.25;
const CAS_MAX_RETRIES = 3; // matches pre-existing maxRetries: 3 call sites

function derivePhaseStatusesInPlace(plan: Plan): void {
	for (const phase of plan.phases) {
		const tasks = phase.tasks;
		if (tasks.length > 0 && tasks.every((t) => t.status === 'completed')) {
			phase.status = 'complete';
		} else if (tasks.some((t) => t.status === 'in_progress')) {
			phase.status = 'in_progress';
		} else if (tasks.some((t) => t.status === 'blocked')) {
			phase.status = 'blocked';
		} else {
			phase.status = 'pending';
		}
	}
}

// Status precedence for the projection merge (issue #1729 production bug #1).
// Higher = more terminal. Used to decide whether a ledger-derived status
// recovered by `replayFromLedger` should override the disk-truth status that
// `validated` already carries (preserved via `preserveCompletedStatuses` in
// savePlan, or `existingStatusMap` in the save_plan tool wrapper).
//
// Why a directional rank rather than "replay always wins": the previous code
// unconditionally trusted the replayed ledger state and wrote IT to plan.json
// (manager.ts ~L1513), which dropped a `completed` status that had been
// written to plan.json WITHOUT a corresponding `task_status_changed` ledger
// event — reverting completed work to a stale `in_progress`/`pending`. The
// directional merge preserves BOTH directions:
//   - Scenario A (concurrent writer's newer completion, recorded only in the
//     ledger because plan.json update is the LAST step of savePlan): replayed
//     `completed` outranks validated `pending` → take `completed`.
//   - Scenario B (disk-truth completion the ledger doesn't know about):
//     validated `completed` already outranks replayed `in_progress` → keep
//     `completed` (do NOT override).
// Verified by `manager-ledger-projection-regression.test.ts` (Scenario A)
// and `save-plan-round-trip.test.ts` / `plan-status-preservation.test.ts`
// (Scenario B).
function statusRank(s: TaskStatus): number {
	switch (s) {
		case 'closed':
			return 5;
		case 'completed':
			return 4;
		case 'blocked':
			return 3;
		case 'in_progress':
			return 2;
		case 'pending':
			return 1;
		default:
			return 0;
	}
}

function mergeStatusesTakingPrecedence(
	validated: Plan,
	replayed: Plan,
	ledgerStatusTaskIds: ReadonlySet<string>,
): Plan {
	const projected = structuredClone(validated);
	const replayedByTaskId = new Map<string, TaskStatus>();
	for (const phase of replayed.phases) {
		for (const task of phase.tasks) {
			if (ledgerStatusTaskIds.has(task.id)) {
				replayedByTaskId.set(task.id, task.status);
			}
		}
	}
	for (const phase of projected.phases) {
		for (const task of phase.tasks) {
			const replayedStatus = replayedByTaskId.get(task.id);
			// ONLY override when the replayed status is strictly more terminal
			// than the validated/disk-truth status. This is the key correctness
			// fix: it preserves a disk-truth completion (Scenario B) while still
			// recovering a concurrent writer's newer completion (Scenario A).
			if (
				replayedStatus &&
				statusRank(replayedStatus) > statusRank(task.status)
			) {
				task.status = replayedStatus;
			}
		}
	}
	derivePhaseStatusesInPlace(projected);
	return projected;
}

function collectLedgerStatusTaskIds(events: LedgerEvent[]): Set<string> {
	const statusTaskIds = new Set<string>();
	for (const event of events) {
		if (
			event.event_type === 'task_status_changed' &&
			typeof event.task_id === 'string'
		) {
			statusTaskIds.add(event.task_id);
		}
	}
	return statusTaskIds;
}

/**
 * Append a ledger event with exponential-backoff retry on stale-writer conflicts.
 *
 * Replaces the raw `appendLedgerEventWithRetry` call in savePlan with a helper
 * that uses the project-standard backoff schedule and emits observable telemetry
 * on each retry. Hash values in telemetry are truncated to 8-char prefixes to
 * avoid leaking full content hashes into event streams.
 *
 * Backoff schedule: start=5ms, doubles each attempt, cap=250ms, ±25% jitter.
 */
export async function retryCasWithBackoff(
	directory: string,
	eventInput: LedgerEventInput,
	options: {
		expectedHash: string;
		planHashAfter?: string;
		verifyValid?: () => Promise<boolean> | boolean;
		maxRetries?: number;
		preCommitCheck?: () => void;
	},
): Promise<LedgerEvent | null> {
	const maxRetries = options.maxRetries ?? CAS_MAX_RETRIES;
	let currentExpected = options.expectedHash;
	let attempt = 0;

	while (true) {
		try {
			return await appendLedgerEvent(directory, eventInput, {
				expectedHash: currentExpected,
				planHashAfter: options.planHashAfter,
				preCommitCheck: options.preCommitCheck,
			});
		} catch (error) {
			if (!(error instanceof LedgerStaleWriterError) || attempt >= maxRetries) {
				throw error;
			}
			attempt++;

			const base = Math.min(
				CAS_BACKOFF_START_MS * 2 ** (attempt - 1),
				CAS_BACKOFF_CAP_MS,
			);
			const jitter = base * CAS_BACKOFF_JITTER * (Math.random() * 2 - 1);
			const delayMs = Math.max(1, Math.round(base + jitter));

			emit('plan_ledger_cas_retry', {
				attempt,
				expectedHashPrefix: currentExpected.slice(0, 8),
				delayMs,
			});

			await new Promise((resolve) => setTimeout(resolve, delayMs));

			if (options.verifyValid) {
				const stillValid = await options.verifyValid();
				if (!stillValid) return null;
			}
			currentExpected = computeCurrentPlanHash(directory);
		}
	}
}

/**
 * Load plan.json ONLY without auto-migration from plan.md.
 * Returns null if plan.json doesn't exist or is invalid.
 * Use this when you want to check for structured plans without triggering migration.
 */
export async function loadPlanJsonOnly(
	directory: string,
): Promise<Plan | null> {
	try {
		return await parsePlanJsonCached(directory);
	} catch (error) {
		warn(
			`Plan validation failed for .swarm/plan.json: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return null;
}

/**
 * Natural numeric comparison for task IDs (e.g., "1.2" < "1.10").
 * This ensures deterministic ordering: 1.1, 1.2, 1.10, 1.11, 2.1
 */
function compareTaskIds(a: string, b: string): number {
	const partsA = a.split('.').map((n) => parseInt(n, 10));
	const partsB = b.split('.').map((n) => parseInt(n, 10));
	const maxLen = Math.max(partsA.length, partsB.length);

	for (let i = 0; i < maxLen; i++) {
		const numA = partsA[i] ?? 0;
		const numB = partsB[i] ?? 0;
		if (numA !== numB) {
			return numA - numB;
		}
	}
	return 0;
}

/**
 * Get the plan_hash_after from the last ledger event.
 * Returns empty string if ledger is empty/missing or read fails.
 */
async function getLatestLedgerHash(directory: string): Promise<string> {
	try {
		const events = await readLedgerEvents(directory);
		if (events.length === 0) return '';
		const lastEvent = events[events.length - 1];
		return lastEvent.plan_hash_after;
	} catch {
		return '';
	}
}

/**
 * #1269 finding-2 (hardened): surface the persisted ledger-stale verdict on the
 * live-plan return chokepoint, with a CHEAP self-heal recheck.
 *
 * The expensive startup-only replay (gated by `startupLedgerCheckedWorkspaces`)
 * records a workspace in `ledgerStaleWorkspaces` when it genuinely failed to
 * reconverge plan.json with the ledger AND no critic-approved snapshot existed.
 * That detection attaches `_ledgerReplayStale` to the plan it returns, but every
 * later loadPlan gets a fresh `structuredClone` of plan.json (see
 * `parsePlanJsonCached` → `readCachedParsedFile`) and skips the startup block, so
 * the flag never reached `update_task_status` / `phase_complete` in long-lived
 * hosts. This re-attaches it on every return for a persisted-stale workspace.
 *
 * Self-heal: before flagging, recompute `computePlanLedgerHash(plan)` vs the latest
 * ledger hash. If they now MATCH the projection reconverged (e.g. an architect
 * `save_plan` rewrote plan.json + appended a ledger event) — clear the verdict
 * and return clean. This is the mechanism (together with `resetStartupLedgerCheck`
 * and a `/swarm reset-session` follow-up) that prevents a permanent stuck refusal:
 * the refusal lasts only until the workspace's state actually recovers.
 *
 * Invariant 5: `_ledgerReplayStale` / `_ledgerReplayStaleReason` are RuntimePlan
 * overlays only. They are never written by `savePlan` (PlanSchema strips unknown
 * keys) and never hashed (`computePlanLedgerHash` uses an explicit allow-list), so the
 * mutation below cannot leak into durable plan.json or any hash.
 */
async function surfaceLedgerStaleIfPersisted(
	directory: string,
	plan: RuntimePlan,
	options?: { preCommitCheck?: () => void },
): Promise<RuntimePlan> {
	const resolvedWorkspace = canonicalRootKeyFresh(directory);
	if (!ledgerStaleWorkspaces.has(resolvedWorkspace)) {
		return plan;
	}
	// Cheap recheck only — never the expensive replay (that stays startup-gated).
	try {
		const planHash = computePlanLedgerHash(plan);
		const ledgerHash = await getLatestLedgerHash(directory);
		if (ledgerHash !== '' && planHash === ledgerHash) {
			// Reconverged → the workspace recovered. Auto-clear and return clean.
			options?.preCommitCheck?.();
			ledgerStaleWorkspaces.delete(resolvedWorkspace);
			return plan;
		}
	} catch (error) {
		if (error instanceof PlanRecoverySupersededError) throw error;
		// If the recheck itself fails (e.g. transient ledger read error), fall
		// through and surface staleness conservatively. Better a visible refusal
		// the architect can clear than a silent stale-read of plan.json.
	}
	plan._ledgerReplayStale = true;
	if (
		typeof plan._ledgerReplayStaleReason !== 'string' ||
		plan._ledgerReplayStaleReason.length === 0
	) {
		// Preserve the detailed startup-detection reason when it is already set
		// (the first load, where the replay error string is available); only
		// supply a generic reason for the later persisted-surface loads.
		plan._ledgerReplayStaleReason =
			'plan.json still hash-mismatches the ledger after a startup ledger-replay failure (replay could not be applied and no critic-approved snapshot was available). Run /swarm reset-session if this persists.';
	}
	return plan;
}

async function parsePlanJsonCached(
	directory: string,
	currentText?: string,
): Promise<Plan | null> {
	const planJsonPath = path.resolve(directory, '.swarm', 'plan.json');
	return readCachedParsedFile<Plan>(
		planJsonPath,
		PLAN_JSON_CACHE_NAMESPACE,
		// NOTE: deliberately bypasses the per-invocation cache. This helper runs
		// inside readCachedParsedFile's factory, which already memoizes parsed
		// results process-wide (PLAN_JSON_CACHE_NAMESPACE), so re-reading here is
		// only the first-invocation cost.
		() => _internals.readPlanJsonUtf8(directory),
		(planJsonContent) => {
			if (planJsonContent.includes('\0')) {
				throw new Error('Plan rejected: .swarm/plan.json contains null bytes');
			}
			const parsed = JSON.parse(planJsonContent);
			return PlanSchema.parse(parsed);
		},
		currentText,
	);
}

/**
 * Read the canonical plan projection with fatal UTF-8 decoding. A literal U+FFFD
 * in valid UTF-8 is data and must survive; only malformed byte sequences are
 * rejected by the decoder. ENOENT is the normal projection-missing signal.
 */
async function readPlanJsonUtf8(directory: string): Promise<string | null> {
	// Route projection reads through the shared retry-aware reader so transient
	// Windows AV/indexer locks and macOS rename visibility races are handled
	// consistently with the other `.swarm/` file consumers.
	return readSwarmFileAsync(
		directory,
		'plan.json',
		undefined,
		(filePath) => _internals.readPlanFileUtf8(filePath),
		false,
	);
}

async function readPlanFileUtf8(filePath: string): Promise<string> {
	return new TextDecoder('utf-8', { fatal: true }).decode(
		await fsPromises.readFile(filePath),
	);
}

/**
 * Compute deterministic content hash for plan (excludes timestamp/derived fields).
 * Used to detect drift between plan.json and plan.md.
 * Uses natural numeric sorting for task IDs (1.2 < 1.10).
 * Returns a short hash string for compact storage in plan.md.
 *
 * F-06: Hash function difference from ledger.ts:
 * - This function uses Bun.hash (compact) vs SHA-256 (ledger.ts::computePlanLedgerHash)
 * - Purpose: plan.md drift detection (short, readable) vs plan state integrity (cryptographic)
 * Both are intentional design choices for their respective use cases.
 */
function computePlanContentHash(plan: Plan): string {
	// Create deterministic representation (no timestamps, sorted IDs)
	const content = {
		schema_version: plan.schema_version,
		title: plan.title,
		swarm: plan.swarm,
		current_phase: plan.current_phase,
		migration_status: plan.migration_status,
		execution_profile: normalizeExecutionProfileForHash(plan.execution_profile),
		phases: plan.phases
			.map((phase) => ({
				id: phase.id,
				name: phase.name,
				status: phase.status,
				tasks: phase.tasks
					.map((task) => ({
						id: task.id,
						phase: task.phase,
						status: task.status,
						size: task.size,
						description: task.description,
						depends: [...task.depends].sort(compareTaskIds),
						acceptance: task.acceptance,
						files_touched: [...task.files_touched].sort(),
						evidence_path: task.evidence_path,
						blocked_reason: task.blocked_reason,
						// `task.evidence_class`/`task.evidence_anchors` (#3422) ARE
						// included here (unlike fr_refs below): optional and
						// omitted-when-unset keeps legacy output byte-identical while
						// declaration edits stay hash-visible.
						evidence_class: task.evidence_class,
						evidence_anchors: task.evidence_anchors,
						// `task.fr_refs` (optional spec FR/SC mapping, #1687) is
						// deliberately EXCLUDED from this field list to preserve
						// byte-identical output for every plan persisted before this
						// field existed. Do not add it here.
					}))
					.sort((a, b) => compareTaskIds(a.id, b.id)),
			}))
			.sort((a, b) => a.id - b.id),
	};
	const jsonString = JSON.stringify(content);
	// Use Bun's hash for a compact hash string
	return bunHash(jsonString).toString(36);
}

/**
 * Extract content hash from plan.md header if present.
 * Format: <!-- PLAN_HASH: <hash> -->
 */
function extractPlanHashFromMarkdown(markdown: string): string | null {
	const match = markdown.match(/<!--\s*PLAN_HASH:\s*(\S+)\s*-->/);
	return match ? match[1] : null;
}

/**
 * Check if plan.md is derived from the given plan by comparing content hashes.
 * Returns true if plan.md exists and matches the plan's content hash.
 * This avoids timestamp comparison issues by using a deterministic hash.
 */
export async function isPlanMdInSync(
	directory: string,
	plan: Plan,
	cache?: Map<string, Promise<string | null>>,
): Promise<boolean> {
	const planMdContent = await readSwarmFileAsync(directory, 'plan.md', cache);
	if (planMdContent === null) {
		return false;
	}

	// Compute deterministic hash from plan
	const expectedHash = computePlanContentHash(plan);

	// Try to extract hash from existing plan.md
	const existingHash = extractPlanHashFromMarkdown(planMdContent);

	// If both hashes match, plan.md is in sync
	if (existingHash === expectedHash) {
		return true;
	}

	// Fallback: If no hash in plan.md but content structure matches, still in sync
	// This provides backward compatibility with plan.md files generated before hashing
	const expectedMarkdown = derivePlanMarkdown(plan);
	const normalizedExpected = expectedMarkdown.trim();
	const normalizedActual = planMdContent.trim();

	// Check if actual matches expected (allowing for trailing whitespace differences)
	if (normalizedActual === normalizedExpected) {
		return true;
	}

	// F-11 (FR-001): the former permissive substring fallback
	// (`normalizedActual.includes(normalizedExpected) || ...`) is intentionally
	// REMOVED. It produced false positives: a plan.md that merely CONTAINS the
	// expected rendering as a strict superset (extra phases/tasks appended) was
	// reported "in sync" even though it is not equivalent to plan.json. The two
	// legitimate paths above cover every real case:
	//   1. PLAN_HASH header match — robust, timestamp-independent (every plan.md
	//      written by savePlan/regeneratePlanMarkdown carries this header).
	//   2. Normalized exact equality — the backward-compat path for legacy
	//      plan.md files generated before hashing was added.
	// Anything else is treated as OUT of sync so loadPlan regenerates plan.md
	// from the authoritative plan.json (plan.md is a derived projection —
	// AGENTS.md invariant 5).
	return false;
}

/**
 * Regenerate plan.md from valid plan.json (auto-heal case 1).
 */
export async function regeneratePlanMarkdown(
	directory: string,
	plan: Plan,
	options?: { preCommitCheck?: () => void },
): Promise<void> {
	assertProjectRoot(directory);
	const swarmDir = path.resolve(directory, '.swarm');
	const contentHash = computePlanContentHash(plan);
	const markdown = derivePlanMarkdown(plan);
	// Prepend hash as comment for sync detection
	const markdownWithHash = `<!-- PLAN_HASH: ${contentHash} -->\n${markdown}`;
	const mdPath = path.join(swarmDir, 'plan.md');
	const mdTempPath = path.join(
		swarmDir,
		`plan.md.tmp.${Date.now()}.${Math.floor(Math.random() * 1e9)}`,
	);
	try {
		await bunWrite(mdTempPath, markdownWithHash);
		// The rename is the publication boundary.  Keep the guard immediately
		// adjacent to the atomic operation so a caller that lost authority while
		// the temp file was being written cannot publish stale derived state.
		options?.preCommitCheck?.();
		renameSync(mdTempPath, mdPath);
	} finally {
		try {
			unlinkSync(mdTempPath);
		} catch {
			/* already renamed or never created */
		}
	}
	invalidateCachedArtifact(mdPath);
}

/**
 * Load and validate plan from .swarm/plan.json with auto-heal sync.
 *
 * 4-step precedence with auto-heal:
 * 1. .swarm/plan.json exists AND validates ->
 *    a) If plan.md missing or stale -> regenerate plan.md from plan.json
 *    b) Return parsed Plan
 * 2. .swarm/plan.json exists but FAILS validation ->
 *    a) If plan.md exists -> migrate from plan.md, save valid plan.json, then derive plan.md
 *    b) Return migrated Plan
 * 3. .swarm/plan.md exists only -> migrate from plan.md, save both files, return Plan
 * 4. Neither exists -> return null
 */
/**
 * Spec hash of plan.json as read under the spec.md owner lock. undefined means no
 * readable specHash, so the caller keeps the snapshot pair. Exposed through
 * _internals so tests can model a writer that completed inside the window.
 */
async function readPlanSpecHashUnderLock(
	directory: string,
): Promise<string | undefined> {
	try {
		const raw = await fsPromises.readFile(
			path.join(directory, '.swarm', 'plan.json'),
			'utf-8',
		);
		const parsed = JSON.parse(raw) as { specHash?: unknown };
		return typeof parsed.specHash === 'string' ? parsed.specHash : undefined;
	} catch {
		return undefined;
	}
}

/**
 * PR 3920 closeout (F-001 follow-up): the markerless staleness check in loadPlan
 * ran unlocked, so a spec_write inside its publish or rollback window could leave
 * a stranded drift marker that blocks save_plan until acknowledged. The decision
 * is taken under the spec.md owner lock:
 * - a lock younger than LOCK_TIMEOUT_MS is in flight. That covers a live holder
 *   and an owner that has created the file but not yet published its payload.
 *   The writer reconciles or restores prior bytes, so no marker is written from
 *   its window;
 * - an older lock is not in flight, so suppression is bounded by the lock TTL and
 *   a leaked lock cannot hide drift indefinitely;
 * - otherwise the lock is acquired and the staleness pair is re-read under it.
 */
async function decideSpecMarker<P extends { specHash?: string | null }>(
	directory: string,
	plan: P,
): Promise<
	| { decision: 'skip' }
	| {
			decision: 'write';
			plan: P;
			stale: Awaited<ReturnType<typeof isSpecStale>>;
			release: () => void;
	  }
> {
	const lockPath = getOwnerLockPath(directory, 'spec.md');
	const inFlight = async (): Promise<boolean> => {
		if (isLocked(directory, 'spec.md') === null) return false;
		try {
			const stat = await fsPromises.stat(lockPath);
			return Date.now() - stat.mtimeMs < LOCK_TIMEOUT_MS;
		} catch {
			return false;
		}
	};
	if (await inFlight()) return { decision: 'skip' };
	await fsPromises.mkdir(path.dirname(lockPath), { recursive: true });
	// A contender can release between a failed acquire and the in-flight probe, so
	// retry while it is gone. The read path never sweeps or mutates other locks.
	let attempt = acquireOwnerLockOnce(lockPath, 'loadPlan', 'spec-marker');
	for (let retry = 0; !attempt.acquired && retry < 3; retry += 1) {
		if (await inFlight()) return { decision: 'skip' };
		attempt = acquireOwnerLockOnce(lockPath, 'loadPlan', 'spec-marker');
	}
	// Still unacquirable: skip, never write unlocked. Drift during this window is
	// caught by the gate's markerless pair check (detectUnmarkedSpecDriftSync in
	// spec-hash.ts, enforced by enforceSpecDriftGate), which blocks protected
	// mutations until the writer's rebind or rollback lands. Only a lock owner
	// publishes a marker (SolCritic contract, PR 3920 F-005/F-007).
	if (!attempt.acquired) return { decision: 'skip' };
	try {
		const lockedSpecHash =
			await _internals.readPlanSpecHashUnderLock(directory);
		const lockedPlan =
			lockedSpecHash === undefined
				? plan
				: ({ ...plan, specHash: lockedSpecHash } as unknown as P);
		const stale = await isSpecStale(
			directory,
			lockedPlan as unknown as Parameters<typeof isSpecStale>[1],
		);
		if (!stale.stale) {
			attempt.release();
			return { decision: 'skip' };
		}
		return {
			decision: 'write',
			plan: lockedPlan,
			stale,
			release: attempt.release,
		};
	} catch (error) {
		attempt.release();
		throw error;
	}
}

export async function loadPlan(
	directory: string,
	cache?: Map<string, Promise<string | null>>,
	options?: { preCommitCheck?: () => void },
): Promise<RuntimePlan | null> {
	// A startup coordinator may be superseded while one of the recovery reads
	// below is pending.  Fail before any plan recovery/persistence boundary.
	options?.preCommitCheck?.();
	try {
		await removeStaleResetMarker(directory, 0);
	} catch (error) {
		warn(
			`[loadPlan] The marker of a plan reset is still there, so the plan ledger reads as empty: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	// Step 1: Try to load and validate plan.json. Decode bytes strictly so a
	// malformed UTF-8 sequence cannot be silently converted to U+FFFD. A literal
	// U+FFFD encoded in valid UTF-8 remains ordinary plan data.
	let planJsonContent: string | null = null;
	// When this invocation wins the one-shot startup ledger check, release that
	// claim if its authority predicate later rejects a commit. Otherwise a stale
	// coordinator could suppress the current generation's required recovery.
	let claimedStartupWorkspace: string | null = null;
	try {
		planJsonContent = await _internals.readPlanJsonUtf8(directory);
	} catch (error) {
		warn(
			`Plan rejected: .swarm/plan.json could not be decoded as valid UTF-8: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (planJsonContent !== null) {
		if (planJsonContent.includes('\0')) {
			warn('Plan rejected: .swarm/plan.json contains null bytes');
		} else {
			try {
				const validated = await parsePlanJsonCached(directory, planJsonContent);
				if (validated === null) {
					warn(
						'[loadPlan] plan.json disappeared during cached parse. Falling back to plan.md migration or ledger recovery.',
					);
				} else {
					// Auto-heal case 1: Valid plan.json exists, check if plan.md needs regeneration
					const inSync = await isPlanMdInSync(directory, validated, cache);
					if (!inSync) {
						try {
							await _internals.regeneratePlanMarkdown(directory, validated, {
								preCommitCheck: options?.preCommitCheck,
							});
						} catch (regenError) {
							if (regenError instanceof PlanRecoverySupersededError)
								throw regenError;
							// Log warning but don't fail - plan.json is valid
							warn(
								`Failed to regenerate plan.md: ${regenError instanceof Error ? regenError.message : String(regenError)}. Proceeding with plan.json only.`,
							);
						}
					}

					// Task 3.1: Ledger-aware rehydration guard
					// If ledger exists and plan.json hash doesn't match latest ledger hash,
					// the projection is stale — rebuild from ledger before returning.
					// SCOPED TO STARTUP ONLY: Hash mismatches during active sessions are expected
					// due to concurrent writes (save_plan + update_task_status). Only rebuild on
					// first loadPlan() call per workspace per process lifetime.
					if (await ledgerExists(directory)) {
						const planHash = computePlanLedgerHash(validated);
						const ledgerHash = await getLatestLedgerHash(directory);
						const resolvedWorkspace = canonicalRootKeyFresh(directory);
						if (!startupLedgerCheckedWorkspaces.has(resolvedWorkspace)) {
							options?.preCommitCheck?.();
							startupLedgerCheckedWorkspaces.add(resolvedWorkspace);
							claimedStartupWorkspace = resolvedWorkspace;
							if (ledgerHash !== '' && planHash !== ledgerHash) {
								const currentPlanId = derivePlanId(validated);
								const ledgerEvents = await readLedgerEvents(directory);
								const firstEvent =
									ledgerEvents.length > 0 ? ledgerEvents[0] : null;
								if (firstEvent && firstEvent.plan_id !== currentPlanId) {
									// Ledger is from a different plan identity — migration detected.
									// Use the first event (plan_created anchor) as the authoritative identity,
									// consistent with savePlan's archive guard which also uses events[0].
									// Do not rebuild; plan.json is the authoritative post-migration state.
									warn(
										`[loadPlan] Ledger identity mismatch (ledger: ${firstEvent.plan_id}, plan: ${currentPlanId}) — skipping ledger rebuild (migration detected). Use /swarm reset-session to reinitialize the ledger.`,
									);
								} else {
									warn(
										'[loadPlan] plan.json is stale (hash mismatch with ledger) — rebuilding from ledger. If this recurs, run /swarm reset-session to clear stale session state.',
									);
									try {
										const { plan: rebuilt, truncated } =
											await replayFromLedgerWithStatus(directory, {
												preCommitCheck: options?.preCommitCheck,
											});
										if (truncated) {
											// M1 silent-rollback fix: the ledger contained a poison
											// line, so integrity-checked replay could only reconstruct
											// the PREFIX before the corruption. Overwriting canonical
											// plan.json with that prefix-only projection would silently
											// DROP every durable task_status_changed / task_removed
											// event recorded AFTER the poison line — a silent rollback
											// and permanent data loss.
											//
											// Instead: preserve the on-disk plan.json exactly as-is (do
											// NOT call rebuildPlan), attach the structured staleness
											// marker so downstream consumers (phase-complete.ts,
											// update-task-status.ts) refuse to silently trust it, and
											// surface a loud warning. The corrupted suffix has already
											// been quarantined non-destructively to a UNIQUE side file
											// by replayFromLedgerWithStatus — the canonical ledger is
											// left untouched, so no durable history is destroyed.
											const runtimeStale = validated as RuntimePlan;
											runtimeStale._ledgerReplayStale = true;
											runtimeStale._ledgerReplayStaleReason =
												'Ledger truncated: a malformed line stopped replay before the tail, so the ledger could only be reconstructed up to the corruption. plan.json was PRESERVED (not rolled back to the prefix-only projection) and the corrupted suffix was quarantined to .swarm/plan-ledger.quarantine.*. Verify state, then run /swarm reset-session if this persists.';
											// Persist the verdict so it re-surfaces on every later
											// loadPlan (the startup replay runs at most once per
											// workspace per process) via the return chokepoint below.
											options?.preCommitCheck?.();
											ledgerStaleWorkspaces.add(resolvedWorkspace);
											criticalWarn(
												'[loadPlan] Ledger truncated (poison line detected) — preserving plan.json instead of rolling back to the prefix-only ledger projection. Durable post-poison events remain in plan.json. Corrupted suffix quarantined to .swarm/plan-ledger.quarantine.*. Run /swarm reset-session after verifying state if this persists.',
											);
											return runtimeStale;
										}
										if (rebuilt) {
											await rebuildPlan(directory, rebuilt, {
												reason: 'ledger_hash_mismatch_recovery',
												preCommitCheck: options?.preCommitCheck,
											});
											warn(
												'[loadPlan] Rebuilt plan from ledger. Checkpoint available at .swarm/plan-export/SWARM_PLAN.md if it exists.',
											);
											return rebuilt;
										}
									} catch (replayError) {
										if (replayError instanceof PlanRecoverySupersededError)
											throw replayError;
										// Ledger replay failed — try the critic-approved immutable
										// snapshot as a last-resort fallback before returning stale state.
										//
										// Identity guard: pass the current workspace's plan identity
										// (derived from the still-loaded plan.json above) to prevent
										// resurrecting a foreign approved snapshot from a reused directory.
										try {
											const approved = await loadLastApprovedPlan(
												directory,
												currentPlanId,
											);
											if (approved) {
												await rebuildPlan(directory, approved.plan, {
													reason: 'approved_snapshot_fallback',
													preCommitCheck: options?.preCommitCheck,
												});
												// Heal the ledger tail so subsequent loadPlan calls don't
												// loop back into this recovery path. The recovered plan is
												// now the authoritative state; tag it as a fresh snapshot
												// so replayFromLedger's walk-backward picks it up before
												// hitting whatever event (plan_reset, corruption, ...)
												// caused the original replay to fail.
												try {
													await takeSnapshotEvent(directory, approved.plan, {
														source: 'recovery_from_approved_snapshot',
														approvalMetadata: approved.approval,
														preCommitCheck: options?.preCommitCheck,
													});
												} catch (healError) {
													if (healError instanceof PlanRecoverySupersededError)
														throw healError;
													warn(
														`[loadPlan] Recovery-heal snapshot append failed: ${healError instanceof Error ? healError.message : String(healError)}. Next loadPlan may re-enter recovery path.`,
													);
												}
												const approvedPhase =
													approved.approval &&
													typeof approved.approval === 'object' &&
													'phase' in approved.approval
														? (approved.approval as { phase?: unknown }).phase
														: undefined;
												warn(
													`[loadPlan] Ledger replay failed (${replayError instanceof Error ? replayError.message : String(replayError)}) — recovered from critic-approved snapshot seq=${approved.seq} (approval phase=${approvedPhase ?? 'unknown'}, timestamp=${approved.timestamp}). This may roll the plan back to an earlier phase — verify before continuing.`,
												);
												return approved.plan;
											}
										} catch (recoveryError) {
											if (recoveryError instanceof PlanRecoverySupersededError)
												throw recoveryError;
											// Fall through to the stale-plan warning below
										}
										// #1269 finding 2: we are about to return the STALE
										// plan.json (hash mismatched the ledger, ledger replay
										// threw, and no critic-approved snapshot was available).
										// Attach a structured runtime-only staleness signal so
										// consumers (phase-complete.ts, update-task-status.ts) can
										// detect this instead of silently trusting plan.json.
										// Mirrors the `_specStale` attach pattern above. These
										// fields live on RuntimePlan (a TS overlay) and are never
										// persisted (PlanSchema strips unknown keys) nor hashed
										// (computePlanLedgerHash/computePlanContentHash use explicit
										// field allow-lists).
										{
											const runtimeStale = validated as RuntimePlan;
											runtimeStale._ledgerReplayStale = true;
											runtimeStale._ledgerReplayStaleReason = `Ledger replay failed during hash-mismatch rebuild and no approved snapshot was available: ${replayError instanceof Error ? replayError.message : String(replayError)}`;
											// #1269 finding-2 (hardened): persist the verdict so it is
											// re-surfaced on EVERY subsequent loadPlan (the startup
											// replay above runs at most once per workspace per process).
											// The chokepoint near `return validated` re-attaches the
											// flag and self-heals when plan↔ledger reconverge.
											options?.preCommitCheck?.();
											ledgerStaleWorkspaces.add(resolvedWorkspace);
										}
										warn(
											`[loadPlan] Ledger replay failed during hash-mismatch rebuild: ${replayError instanceof Error ? replayError.message : String(replayError)}. Returning stale plan.json. To recover: check .swarm/plan-export/SWARM_PLAN.md for a checkpoint, or run /swarm reset-session.`,
										);
									}
									// Fall through and return the validated plan.json
								}
							}
						} else if (ledgerHash !== '' && planHash !== ledgerHash) {
							// During active session: hash mismatch is expected due to concurrent writes.
							if (process.env.DEBUG_SWARM) {
								// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated legacy site preserved per epic #1752 task 1.2 — non-user-facing diagnostic
								console.warn(
									`[loadPlan] Ledger hash mismatch during active session for ${resolvedWorkspace} — skipping rebuild (startup check already performed).`,
								);
							}
						}
					}
					// Step 3: SPEC STALENESS CHECK
					// Only check staleness if plan has a specHash (pre-feature plans are exempt)
					if (validated.specHash) {
						const staleResult = await isSpecStale(directory, validated);
						if (staleResult.stale) {
							// Cast to RuntimePlan to attach runtime staleness flags
							const runtimePlan = validated as RuntimePlan;
							runtimePlan._specStale = true;
							runtimePlan._specStaleReason = staleResult.reason;

							// Allowlist check: skip marker for obligation-preserving edits
							const preserving = await isObligationPreserving(directory);
							const markerDecision = preserving
								? null
								: await decideSpecMarker(directory, validated);
							if (markerDecision?.decision === 'write') {
								// Write spec-staleness.json (includes precomputed diff so
								// system-enhancer can render the advisory without importing
								// spec-hash at module-load time — avoids repro-704 T1 regression).
								//
								// #1619 F1 — why the write below is followed by
								// invalidateCachedArtifact: system-enhancer reads this marker back
								// through `readCachedParsedFileSync`
								// (SPEC_STALENESS_CACHE_NAMESPACE, src/hooks/system-enhancer.ts:152)
								// in the SAME turn that loadPlan writes it (:1002 -> :1009 -> :187,
								// mirrored on Path B at :1854/:1861). That cache decides freshness
								// from the stat stamp alone, and a rewrite whose only changed field
								// is the fixed-width ISO `timestamp` is byte-identical in length —
								// so inside one filesystem timestamp tick `sameStamp()` matches and
								// the PREVIOUS turn's snapshot is served to the spec-drift advisory
								// that gates save_plan / update_task_status / phase_complete. This
								// path does NOT route through `atomicWriteFile`, so the invalidation
								// is manual. Keep it INSIDE the try and directly after the await:
								// only a successful write may drop the cache entry, and the G2 scan
								// (tests/helpers/swarm-write-cache-scan.ts) only looks 25 lines
								// forward from the write call.
								try {
									assertProjectRoot(directory);
									const diffInfo = computeSpecDiff(directory);
									const specStalenessPath = path.join(
										directory,
										'.swarm',
										'spec-staleness.json',
									);
									await commitAsyncPreparedFile(
										specStalenessPath,
										JSON.stringify(
											{
												type: 'spec_stale_detected',
												timestamp: new Date().toISOString(),
												phase: validated.current_phase ?? 1,
												specHash_plan: markerDecision.plan.specHash as string,
												specHash_current:
													markerDecision.stale.currentHash ?? null,
												reason: markerDecision.stale.reason,
												planTitle: validated.title,
												diff: diffInfo?.diff ?? null,
												changedSections: diffInfo?.changedSections ?? [],
											},
											null,
											2,
										),
										options?.preCommitCheck,
										'spec-staleness',
									);
									// #1619 F1 — see the rationale above the enclosing try.
									invalidateCachedArtifact(specStalenessPath);
									markerDecision.release();
								} catch (error) {
									markerDecision.release();
									if (error instanceof PlanRecoverySupersededError) throw error;
									// Non-fatal: spec-staleness.json write failure does not block plan loading
								}

								// Emit spec_stale_detected to events.jsonl
								try {
									assertProjectRoot(directory);
									const event: SpecStaleDetectedEvent = {
										type: 'spec_stale_detected',
										timestamp: new Date().toISOString(),
										phase: validated.current_phase ?? 1,
										specHash_plan: markerDecision.plan.specHash as string,
										specHash_current: markerDecision.stale.currentHash ?? null,
										reason: markerDecision.stale.reason ?? 'unknown',
										planTitle: validated.title,
									};
									options?.preCommitCheck?.();
									appendCoreEventSync(directory, { ...event });
								} catch (error) {
									if (error instanceof PlanRecoverySupersededError) throw error;
									// Non-fatal: event write failure does not block plan loading
								}
							}
						}
					}
					// #1269 finding-2 (hardened) chokepoint: this is the only return
					// that yields the live (potentially stale) plan.json. Re-surface a
					// persisted ledger-stale verdict here — and self-heal it if plan and
					// ledger have reconverged — so the signal reaches consumers on EVERY
					// load, not just the first per process.
					return await surfaceLedgerStaleIfPersisted(
						directory,
						validated as RuntimePlan,
						options,
					);
				}
			} catch (error) {
				if (error instanceof PlanRecoverySupersededError) {
					if (claimedStartupWorkspace !== null) {
						startupLedgerCheckedWorkspaces.delete(claimedStartupWorkspace);
					}
					throw error;
				}
				// Step 2: Validation failed, log warning and fall through to legacy
				warn(
					`[loadPlan] plan.json validation failed: ${error instanceof Error ? error.message : String(error)}. Attempting rebuild from ledger. If rebuild fails, check .swarm/plan-export/SWARM_PLAN.md for a checkpoint.`,
				);
				// MIGRATION GUARD (catch path): Extract swarm+title from the raw JSON
				// before schema validation even though validation failed. If we can determine
				// the plan's identity and it doesn't match the ledger's first-event identity,
				// skip the replay to prevent a post-migration ledger from overwriting the
				// (schema-invalid) migrated plan.json.
				let rawPlanId: string | null = null;
				let rawPlanJsonParseFailed = false;
				try {
					const rawParsed = JSON.parse(planJsonContent);
					if (
						typeof rawParsed?.swarm === 'string' &&
						typeof rawParsed?.title === 'string'
					) {
						rawPlanId = derivePlanId(
							rawParsed as { swarm: string; title: string },
						);
					}
				} catch {
					// A syntactically malformed projection has no identity to compare.
					// A verified, complete ledger still supplies the authority; remember
					// this distinct case so parseable foreign projections remain fenced.
					rawPlanJsonParseFailed = true;
				}
				// Try replay from ledger before legacy migration. The
				// recovery rungs route through _internals (#2531) so a
				// process-wide module mock installed by an unrelated test
				// file cannot distort recovery decisions (invariant 7).
				if (await _internals.ledgerExists(directory)) {
					// #2531: the identity anchor must come from the
					// integrity-checked verified prefix — a truncated ledger has
					// no verified anchor identity, and the conservative skip
					// below keeps untrusted lenient (post-poison) events out of
					// recovery decisions.
					// Fail-open residual (#2531 feedback PRR-011): without
					// failClosedOnReadError, a transiently-unreadable ledger
					// reads as empty and the replay below is skipped (the
					// catch path then degrades to the markdown-migration
					// rung). Opting in here would turn a transient EIO into a
					// thrown error escaping loadPlan's recovery catch, so the
					// availability-only fallback is the accepted residual —
					// see readLedgerEventsWithIntegrity's docblock.
					const catchIntegrity =
						await _internals.readLedgerEventsWithIntegrity(directory);
					const ledgerEventsForCatch = catchIntegrity.events;
					const catchFirstEvent =
						ledgerEventsForCatch.length > 0 ? ledgerEventsForCatch[0] : null;
					const identityMatch =
						rawPlanId === null || // No comparable identity; replay eligibility is gated below
						catchFirstEvent === null || // Empty verified prefix — no identity to compare
						catchFirstEvent.plan_id === rawPlanId; // Same identity — safe to rebuild
					if (!identityMatch) {
						warn(
							`[loadPlan] Ledger identity mismatch in validation-failure path (ledger: ${catchFirstEvent?.plan_id}, plan: ${rawPlanId}) — skipping ledger rebuild (migration detected).`,
						);
					} else if (
						catchFirstEvent !== null &&
						(rawPlanId !== null ||
							(rawPlanJsonParseFailed && !catchIntegrity.truncated))
					) {
						// Identities match — attempt ledger rebuild. A replay error
						// must not escape loadPlan (#2531): it falls through to the
						// approved-snapshot rung below, mirroring the
						// missing-projection path's ladder.
						let rebuilt: Plan | null = null;
						try {
							rebuilt = await _internals.replayFromLedger(directory, {
								preCommitCheck: options?.preCommitCheck,
							});
						} catch (replayError) {
							if (replayError instanceof PlanRecoverySupersededError)
								throw replayError;
							warn(
								`[loadPlan] Ledger replay threw in validation-failure path: ${replayError instanceof Error ? replayError.message : String(replayError)}. Falling back to critic-approved snapshot before legacy migration.`,
							);
						}
						if (rebuilt) {
							await rebuildPlan(directory, rebuilt, {
								reason: 'validation_failure_recovery',
								preCommitCheck: options?.preCommitCheck,
							});
							warn(
								'[loadPlan] Rebuilt plan from ledger after validation failure. Projection was stale.',
							);
							return rebuilt;
						}
						// #2531 (AC1): replay exhausted (e.g. a trailing plan_reset).
						// Consult the critic-approved snapshot BEFORE the lossy
						// markdown migration — richer authoritative state must
						// never be silently replaced by a derived projection. Same
						// ladder as the missing-projection path (Step 3 below).
						try {
							const approved = await _internals.loadLastApprovedPlan(
								directory,
								catchFirstEvent.plan_id,
							);
							if (approved) {
								const { removedCount } =
									await savePlanWithAutoAcknowledgedRemovals(
										directory,
										approved.plan,
										'load_plan_recovery_from_approved_snapshot',
										'restore from critic-approved snapshot',
										{ preCommitCheck: options?.preCommitCheck },
									);
								if (removedCount > 0) {
									(approved.plan as RuntimePlan)._midLoadRemovals = {
										count: removedCount,
										source: 'load_plan_recovery_from_approved_snapshot',
									};
								}
								// Heal the ledger tail so a later loadPlan (fresh
								// process, empty startup cache) does not re-enter
								// recovery against the same exhausted replay.
								try {
									await takeSnapshotEvent(directory, approved.plan, {
										source: 'recovery_from_approved_snapshot',
										approvalMetadata: approved.approval,
										preCommitCheck: options?.preCommitCheck,
									});
								} catch (healError) {
									if (healError instanceof PlanRecoverySupersededError)
										throw healError;
									warn(
										`[loadPlan] Recovery-heal snapshot append failed: ${healError instanceof Error ? healError.message : String(healError)}. Next loadPlan may re-enter recovery path.`,
									);
								}
								warn(
									`[loadPlan] Recovered from critic-approved snapshot seq=${approved.seq} after validation failure with exhausted ledger replay (approved snapshot beats lossy Markdown migration).`,
								);
								return approved.plan;
							}
						} catch (approvedError) {
							if (approvedError instanceof PlanRecoverySupersededError)
								throw approvedError;
							warn(
								`[loadPlan] Approved-snapshot recovery failed in validation-failure path: ${approvedError instanceof Error ? approvedError.message : String(approvedError)}`,
							);
						}
					}
				}
				// Auto-heal case 2: plan.json invalid but plan.md exists -> migrate from plan.md
				const planMdContent = await readSwarmFileAsync(
					directory,
					'plan.md',
					cache,
				);
				if (planMdContent !== null) {
					const migrated = migrateLegacyPlan(planMdContent);
					// savePlan writes both plan.json and plan.md. Recovery path:
					// auto-acknowledge any tasks dropped by the legacy-md migration
					// so Layer A can disclose the audit count to the model.
					const { removedCount } = await savePlanWithAutoAcknowledgedRemovals(
						directory,
						migrated,
						'load_plan_migration_from_md',
						'migrate legacy plan.md to plan.json',
						{ preCommitCheck: options?.preCommitCheck },
					);
					if (removedCount > 0) {
						(migrated as RuntimePlan)._midLoadRemovals = {
							count: removedCount,
							source: 'load_plan_migration_from_md',
						};
					}
					// #2531 (AC4): durable provenance — the ledger must record
					// that this plan came from a lossy markdown migration.
					await appendMigrationProvenanceEvent(
						directory,
						migrated,
						options?.preCommitCheck,
					);
					return migrated;
				}
				// If plan.md doesn't exist either, fall through to step 3
			}
		}
	}

	// Step 3: Neither projection exists — recover from the authoritative ledger
	// before consulting lossy legacy Markdown.
	// Guarded by an in-process mutex to prevent concurrent loadPlan calls from
	// racing through recovery and both calling savePlan (#444 item 6).
	if (await _internals.ledgerExists(directory)) {
		const resolvedDir = canonicalRootKeyFresh(directory);
		const existingMutex = recoveryMutexes.get(resolvedDir);
		if (existingMutex) {
			// Another call is already recovering — wait for it, then re-check plan.json
			await existingMutex;
			const postRecoveryPlan = await _internals.loadPlanJsonOnly(directory);
			if (postRecoveryPlan) return postRecoveryPlan;
		}

		let resolveRecovery: () => void;
		const mutex = new Promise<void>((r) => {
			resolveRecovery = r;
		});
		recoveryMutexes.set(resolvedDir, mutex);

		try {
			// #2531: a replay error must not escape loadPlan on this path any
			// more than on the validation-failure path — it falls through to
			// the critic-approved-snapshot rung below, then markdown.
			let rebuilt: Plan | null = null;
			try {
				rebuilt = await _internals.replayFromLedger(directory, {
					preCommitCheck: options?.preCommitCheck,
				});
			} catch (replayError) {
				if (replayError instanceof PlanRecoverySupersededError)
					throw replayError;
				warn(
					`[loadPlan] Ledger replay threw in missing-projection path: ${replayError instanceof Error ? replayError.message : String(replayError)}. Falling back to critic-approved snapshot before legacy migration.`,
				);
			}
			if (rebuilt) {
				const { removedCount } = await savePlanWithAutoAcknowledgedRemovals(
					directory,
					rebuilt,
					'load_plan_rebuild_from_ledger',
					'rebuild plan from ledger replay',
					{ preCommitCheck: options?.preCommitCheck },
				);
				if (removedCount > 0) {
					(rebuilt as RuntimePlan)._midLoadRemovals = {
						count: removedCount,
						source: 'load_plan_rebuild_from_ledger',
					};
				}
				return rebuilt;
			}

			// Step 4b: ledger replay failed but a critic-approved immutable snapshot
			// may still exist. This is the last-resort fallback requested by the user:
			// "allow the architect to fall back to a plan file that cannot be changed".
			// write_drift_evidence captures these snapshots on every APPROVED verdict,
			// tagged source='critic_approved'.
			//
			// Identity guard: derive the expected plan_id from the ledger's first
			// event (the `plan_created` anchor written by initLedger) and require
			// recovered snapshots to match. Without this, a reused workspace whose
			// ledger contained a stale critic_approved snapshot from a PRIOR swarm
			// would silently resurrect the wrong plan.
			try {
				// #2531: anchor identity from the integrity-checked verified
				// prefix (readLedgerEventsWithIntegrity), so approved-snapshot
				// recovery can never be anchored (or satisfied) by untrusted
				// post-poison events.
				// Fail-open residual (#2531 feedback PRR-011): an unreadable
				// ledger reads as empty and the empty-events guard below
				// refuses the rung (returns null), so the net effect is
				// availability-only; see readLedgerEventsWithIntegrity's
				// docblock before changing.
				const anchorIntegrity =
					await _internals.readLedgerEventsWithIntegrity(directory);
				const anchorEvents = anchorIntegrity.events;
				// Empty-events guard: ledgerExists() returned true above, but
				// readLedgerEvents() can also return [] for an unreadable/corrupt
				// ledger (silent failure mode in src/plan/ledger.ts). In that
				// case we have NO authoritative identity to filter by, so refuse
				// to run the recovery path rather than passing expectedPlanId=
				// undefined and bypassing the cross-identity guard entirely.
				if (anchorEvents.length === 0) {
					warn(
						'[loadPlan] Ledger present but no events readable — refusing approved-snapshot recovery (cannot verify plan identity).',
					);
					return null;
				}
				const expectedPlanId = anchorEvents[0].plan_id;
				const approved = await _internals.loadLastApprovedPlan(
					directory,
					expectedPlanId,
				);
				if (approved) {
					const approvedPhase =
						approved.approval &&
						typeof approved.approval === 'object' &&
						'phase' in approved.approval
							? (approved.approval as { phase?: unknown }).phase
							: undefined;
					warn(
						`[loadPlan] Ledger replay returned no plan — recovered from critic-approved snapshot seq=${approved.seq} timestamp=${approved.timestamp} (approval phase=${approvedPhase ?? 'unknown'}). This may roll the plan back to an earlier phase — verify before continuing.`,
					);
					const { removedCount: snapshotRemovedCount } =
						await savePlanWithAutoAcknowledgedRemovals(
							directory,
							approved.plan,
							'load_plan_recovery_from_approved_snapshot',
							'restore from critic-approved snapshot',
							{ preCommitCheck: options?.preCommitCheck },
						);
					if (snapshotRemovedCount > 0) {
						(approved.plan as RuntimePlan)._midLoadRemovals = {
							count: snapshotRemovedCount,
							source: 'load_plan_recovery_from_approved_snapshot',
						};
					}
					// Heal the ledger tail: append a fresh snapshot so the next
					// loadPlan call doesn't re-enter this recovery path in a new
					// process (where the startup-check cache is empty). Without this
					// the ledger still ends with the event that made replay fail
					// (e.g. plan_reset), and cross-process loadPlan would loop.
					try {
						await takeSnapshotEvent(directory, approved.plan, {
							source: 'recovery_from_approved_snapshot',
							approvalMetadata: approved.approval,
							preCommitCheck: options?.preCommitCheck,
						});
					} catch (healError) {
						if (healError instanceof PlanRecoverySupersededError)
							throw healError;
						warn(
							`[loadPlan] Recovery-heal snapshot append failed: ${healError instanceof Error ? healError.message : String(healError)}. Next loadPlan may re-enter recovery path.`,
						);
					}
					return approved.plan;
				}
			} catch (recoveryError) {
				if (recoveryError instanceof PlanRecoverySupersededError)
					throw recoveryError;
				warn(
					`[loadPlan] Approved-snapshot recovery failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
				);
			}
		} finally {
			// Release recovery mutex
			resolveRecovery!();
			recoveryMutexes.delete(resolvedDir);
		}
	}
	// Step 4: Ledger recovery was unavailable. Try to migrate from legacy plan.md
	// as a final compatibility fallback (no ledger means there is no authority to
	// prefer over this lossy projection).
	const planMdContent = await readSwarmFileAsync(directory, 'plan.md', cache);
	if (planMdContent !== null) {
		const migrated = migrateLegacyPlan(planMdContent);
		// Save the migrated plan (writes both files) with removal disclosure,
		// then record durable migration provenance (#2531 AC4).
		const { removedCount } = await savePlanWithAutoAcknowledgedRemovals(
			directory,
			migrated,
			'load_plan_migration_from_md',
			'migrate legacy plan.md to plan.json',
			{ preCommitCheck: options?.preCommitCheck },
		);
		if (removedCount > 0) {
			(migrated as RuntimePlan)._midLoadRemovals = {
				count: removedCount,
				source: 'load_plan_migration_from_md',
			};
		}
		await appendMigrationProvenanceEvent(
			directory,
			migrated,
			options?.preCommitCheck,
		);
		return migrated;
	}

	return null;
}

/**
 * Recovery-path helper for callers that legitimately need to replace the
 * plan task set without explicit per-id acknowledgement (e.g. rebuilding
 * from the ledger after replay, importing an external checkpoint, or
 * recovering from a critic-approved snapshot).
 *
 * Diffs the on-disk plan against the incoming plan, auto-populates
 * `acknowledged_removals` with every missing id, and delegates to savePlan.
 * The architect-facing save_plan tool MUST NOT use this — it should fail
 * closed and require the caller to enumerate removals explicitly.
 *
 * Returns the count of auto-acknowledged removals so the caller can attach
 * `_midLoadRemovals` to the RuntimePlan for Layer A disclosure.
 */
export async function savePlanWithAutoAcknowledgedRemovals(
	directory: string,
	plan: Plan,
	source: string,
	reason: string,
	options?: {
		preserveCompletedStatuses?: boolean;
		planLockAlreadyHeld?: boolean;
		preCommitCheck?: () => void;
	},
): Promise<{ removedCount: number }> {
	const existing = await _internals.loadPlanJsonOnly(directory);
	const newIds = new Set<string>();
	for (const phase of plan.phases) {
		for (const task of phase.tasks) newIds.add(task.id);
	}
	const removedIds: string[] = [];
	if (existing) {
		for (const phase of existing.phases) {
			for (const task of phase.tasks) {
				if (!newIds.has(task.id)) removedIds.push(task.id);
			}
		}
	}
	await savePlan(directory, plan, {
		...(options ?? {}),
		acknowledged_removals: { ids: removedIds, reason, source },
	});
	return { removedCount: removedIds.length };
}

/**
 * Serialize a lifecycle transition with all regular plan writers.
 *
 * Lock ordering is intentionally `plan.json` then `plan-ledger`: `savePlan`
 * already acquires the plan lock before it reaches any ledger operation. Reset
 * and rollback must use the same order or a writer can resurrect a projection
 * after authority has changed (or deadlock by taking the locks in reverse).
 */
export async function withPlanLifecycleLock<T>(
	directory: string,
	taskId: string,
	fn: () => Promise<T>,
): Promise<T> {
	assertProjectRoot(directory);
	const lockResult = await tryAcquireLock(
		directory,
		'plan.json',
		'plan-lifecycle',
		taskId,
	);
	if (!lockResult.acquired) {
		throw new PlanConcurrentModificationError(
			`Plan lifecycle blocked: plan.json is locked by ${lockResult.existing?.agent ?? 'another agent'} (task: ${lockResult.existing?.taskId ?? 'unknown'})`,
		);
	}
	try {
		return await fn();
	} finally {
		if (lockResult.lock._release) {
			await lockResult.lock._release().catch(() => {});
		}
	}
}

/**
 * Validate against PlanSchema (throw on invalid), write to .swarm/plan.json via atomic temp+rename pattern,
 * then derive and write .swarm/plan.md
 */
/**
 * #2531 (AC5): explicit durability outcome of a savePlan call. `complete` means
 * every projection write was performed and the canonical plan.json projection
 * was read-back verified; `incomplete` means an advisory surface (plan.md)
 * failed to write — the save still succeeded for the authoritative pair
 * (ledger + plan.json), and the failure is disclosed here and via the
 * `plan_md_write_failed` telemetry event instead of being silently swallowed.
 */
export interface PlanSaveDurability {
	durability: 'complete' | 'incomplete';
	degraded_surfaces: string[];
	md_write_error?: string;
}

/**
 * #2531 (AC5): thrown when the freshly persisted plan.json cannot be read back
 * or does not match the projected plan — a save that cannot verify its written
 * state reports failure instead of claiming successful readable state.
 */
export class PlanWriteVerificationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'PlanWriteVerificationError';
	}
}

/**
 * Extra bounded read-back window beyond readSwarmFileAsync's own AV retry
 * budget (#2531 feedback): a Windows AV/indexer hold that starts right after
 * the atomic rename can outlast that budget, and declaring a save unverified
 * because of an environmental lock is a false failure. Retries cover the
 * typical hold; a content mismatch or decode error below is never retried.
 */
const PLAN_WRITE_VERIFY_READ_RETRIES = 4;
const PLAN_WRITE_VERIFY_READ_BACKOFF_MS = 200;

/**
 * #2531 (AC5): read the freshly persisted canonical plan.json projection back
 * and verify it parses as UTF-8 that round-trips to exactly the projected
 * plan. Routed through the shared retry-aware reader
 * (`readSwarmFileAsync`) so transient Windows AV/indexer locks and macOS
 * rename-visibility races are retried before the save is declared failed.
 * Exposed via `_internals` for fault-injecting tests (AGENTS.md invariant 7 DI
 * convention — no mock.module).
 */
async function verifyWrittenPlanJson(
	directory: string,
	expected: Plan,
): Promise<void> {
	let content: string | null;
	try {
		content = await readSwarmFileAsync(
			directory,
			'plan.json',
			undefined,
			(filePath) => _internals.readPlanFileUtf8(filePath),
			false,
		);
	} catch (error) {
		throw new PlanWriteVerificationError(
			`PLAN_WRITE_VERIFICATION_FAILED: plan.json read-back could not be read (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	for (
		let attempt = 0;
		content === null && attempt < PLAN_WRITE_VERIFY_READ_RETRIES;
		attempt++
	) {
		await new Promise((resolve) =>
			setTimeout(resolve, PLAN_WRITE_VERIFY_READ_BACKOFF_MS * (attempt + 1)),
		);
		try {
			content = await readSwarmFileAsync(
				directory,
				'plan.json',
				undefined,
				(filePath) => _internals.readPlanFileUtf8(filePath),
				false,
			);
		} catch {
			// Mid-retry transient read error: keep retrying until the window
			// is exhausted, then report the verification failure below.
		}
	}
	if (content === null) {
		throw new PlanWriteVerificationError(
			'PLAN_WRITE_VERIFICATION_FAILED: plan.json read-back returned no content after write',
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch (error) {
		throw new PlanWriteVerificationError(
			`PLAN_WRITE_VERIFICATION_FAILED: plan.json read-back did not parse (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	// Strict content equality against what this save just serialized. The
	// ledger-hash normalizer deliberately excludes fields (fr_refs,
	// specMtime, specHash); the read-back check must NOT — corruption in any
	// persisted field is a verification failure.
	if (JSON.stringify(parsed) !== JSON.stringify(expected)) {
		throw new PlanWriteVerificationError(
			'PLAN_WRITE_VERIFICATION_FAILED: plan.json read-back content differs from the projected plan',
		);
	}
}

/**
 * #2531 (AC4): append the durable provenance event recording that the current
 * plan came from a lossy legacy plan.md migration. Mirrors the rebuildPlan /
 * importCheckpoint `plan_rebuilt` precedents; the ledger stays append-only and
 * historical records needed to recover a degraded plan are retained.
 */
async function appendMigrationProvenanceEvent(
	directory: string,
	plan: Plan,
	preCommitCheck?: () => void,
): Promise<void> {
	try {
		preCommitCheck?.();
		await appendLedgerEvent(
			directory,
			{
				event_type: 'plan_rebuilt',
				source: 'load_plan_migration_from_md',
				plan_id: derivePlanId(plan),
				payload: {
					reason: 'load_plan_migration_from_md',
					phases_count: plan.phases.length,
					tasks_count: plan.phases.reduce(
						(sum, phase) => sum + phase.tasks.length,
						0,
					),
				},
			},
			{ preCommitCheck },
		);
	} catch (error) {
		if (error instanceof PlanRecoverySupersededError) throw error;
		warn(
			`[loadPlan] Markdown-migration provenance event append failed (plan remains migrated): ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export async function savePlan(
	directory: string,
	plan: Plan,
	options?: {
		preserveCompletedStatuses?: boolean;
		acknowledged_removals?: AcknowledgedRemovals;
		/** True only when the caller already owns the canonical plan.json lock. */
		planLockAlreadyHeld?: boolean;
		/**
		 * Narrow recovery mode for a semantically unreadable ledger tail. The
		 * caller must bind the exact tail observed while validating an unchanged
		 * `_ledgerReplayStale` projection.
		 */
		staleProjectionReconcile?: {
			expectedSeq: number;
			expectedLedgerHash: string;
		};
		/**
		 * Optional synchronous CAS guard for a caller whose authoritative write is
		 * conditioned on external evidence. It is invoked immediately before every
		 * ledger/projection mutation and must throw when the captured identity is
		 * stale. Keep it synchronous so no writer can interleave in this process
		 * between the final check and the atomic filesystem operation.
		 */
		preCommitCheck?: () => void;
		/**
		 * Phase IDs to record as durably completed in THIS save (issue
		 * #3770; feedback round: caller decides when — one `phase_completed`
		 * event per id appends unconditionally, transition or backfill) —
		 * parity with the close-terminal path (closePlanTerminalState) — so
		 * the completion is a durable, transition-scoped record the
		 * completion event can key its exactly-once identity on.
		 */
		completedPhaseIds?: number[];
	},
): Promise<PlanSaveDurability> {
	// Fail-fast: reject blank or whitespace-only directory inputs before any I/O
	if (
		directory === null ||
		directory === undefined ||
		typeof directory !== 'string' ||
		directory.trim().length === 0
	) {
		throw new Error(`Invalid directory: directory must be a non-empty string`);
	}

	// Authoritative sink guard: every plan/ledger/checkpoint write must re-assert
	// the canonical project root before the plan lock itself writes under .swarm/.
	assertProjectRoot(directory);

	if (!options?.planLockAlreadyHeld) {
		const lockResult = await tryAcquireLock(
			directory,
			'plan.json',
			'plan-manager',
			`save-plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
		);
		if (!lockResult.acquired) {
			throw new PlanConcurrentModificationError(
				`Plan write blocked: plan.json is locked by ${lockResult.existing?.agent ?? 'another agent'} (task: ${lockResult.existing?.taskId ?? 'unknown'})`,
			);
		}
		try {
			return await savePlan(directory, plan, {
				...options,
				planLockAlreadyHeld: true,
			});
		} finally {
			if (lockResult.lock._release) {
				await lockResult.lock._release().catch(() => {});
			}
		}
	}

	// While this marker exists the ledger reads as empty, and the save would miss it.
	await removeStaleResetMarker(directory);

	// Validate against schema
	const validated = PlanSchema.parse(plan);
	const requestedForStaleProjectionReconcile =
		options?.staleProjectionReconcile !== undefined
			? PlanSchema.parse(plan)
			: null;
	if (requestedForStaleProjectionReconcile) {
		derivePhaseStatusesInPlace(requestedForStaleProjectionReconcile);
	}

	// Protect completed tasks from regression (root cause #4):
	// If any task was 'completed' in the current plan.json, preserve that status
	// even if the incoming plan has it as 'pending'/'in_progress'/'blocked'.
	if (options?.preserveCompletedStatuses !== false) {
		try {
			const currentPlan = await _internals.loadPlanJsonOnly(directory);
			if (currentPlan) {
				const completedTaskIds = new Set<string>();
				for (const phase of currentPlan.phases) {
					for (const task of phase.tasks) {
						if (task.status === 'completed') completedTaskIds.add(task.id);
					}
				}
				if (completedTaskIds.size > 0) {
					for (const phase of validated.phases) {
						for (const task of phase.tasks) {
							if (
								completedTaskIds.has(task.id) &&
								task.status !== 'completed'
							) {
								task.status = 'completed';
							}
						}
					}
				}
			}
		} catch {
			/* first write or corrupted plan — proceed without regression protection */
		}
	} // end preserveCompletedStatuses guard

	// Derive phase status from task statuses on every save (fixes remaining Issue #145):
	// Ensures phase status is always consistent even when architect calls save_plan directly.
	derivePhaseStatusesInPlace(validated);

	// #2532 (PLAN-4): normalize the phase cursor at the single durable writer,
	// BEFORE any hash/event/snapshot is derived from `validated`, so every
	// surface (ledger events, plan_hash_after, plan.json, plan.md, snapshots)
	// records the same advanced state. Preserves a cursor that already points
	// at a non-terminal phase (mid-phase revisions); advances it off a
	// completed/removed phase; keeps the last phase id for terminal plans.
	normalizeCurrentPhaseInPlace(validated);

	// LEDGER-FIRST: Append task_updated events before writing projections.
	// The ledger is the source of truth; plan.json is a projection.
	// If the process crashes between ledger append and plan.json write, the
	// ledger has events ahead of plan.json. On next startup, the hash-mismatch
	// detector rebuilds plan.json from ledger. The plan_created event embeds
	// the full plan so replayFromLedger can bootstrap without plan.json (#444).
	// Load current plan for comparison and ledger initialization
	const currentPlan = await _internals.loadPlanJsonOnly(directory);

	// Initialize or re-initialize the ledger as needed.
	// Re-initialization is required when the swarm identity changes (e.g., after session
	// migration), because the existing ledger's events and hashes are keyed to the old
	// plan identity. Continuing to append to a mismatched ledger causes the hash-mismatch
	// guard in loadPlan() to fire and destructively rebuild plan.json from stale state.
	const planId = derivePlanId(validated);
	// Compute hash of the incoming plan NOW so initLedger records the correct
	// plan_hash_after. initLedger reads from disk otherwise, but plan.json is
	// only written later in this function — so without passing the hash here,
	// the init event would capture the OLD plan's hash.
	const planHashForInit = computePlanLedgerHash(validated);
	if (!(await ledgerExists(directory))) {
		try {
			options?.preCommitCheck?.();
			await initLedger(directory, planId, planHashForInit, validated, {
				preCommitCheck: options?.preCommitCheck,
			});
		} catch (initErr) {
			// Concurrent savePlan race: three parallel callers can pass the
			// ledgerExists() check before any of them writes. On Linux/macOS
			// the Bun promise scheduler usually serializes the writes; on
			// Windows the different filesystem semantics let them collide
			// and all but one get "Ledger already initialized". The sibling
			// reinitialization path at the else-branch below already handles
			// this error class — mirror that tolerance here so the primary
			// path behaves identically cross-platform.
			const msg = initErr instanceof Error ? initErr.message : String(initErr);
			if (!/already initialized/i.test(msg)) {
				throw initErr;
			}
			// Another concurrent savePlan beat us to initLedger — proceed as
			// if the ledger already existed on entry.
		}
	} else {
		const existingEvents = await readLedgerEvents(directory);
		if (existingEvents.length > 0 && existingEvents[0].plan_id !== planId) {
			options?.preCommitCheck?.();
			await replacePlanLedgerWithRoot(
				directory,
				validated,
				'savePlan_identity_migration',
				{ preCommitCheck: options?.preCommitCheck },
			);
			warn(
				`[savePlan] Ledger identity mismatch (was "${existingEvents[0].plan_id}", now "${planId}") — archived the prior exact history and committed a new root.`,
			);
		}
	}

	if (options?.staleProjectionReconcile) {
		if (!currentPlan) {
			throw new Error(
				'RECONCILE_LEDGER_PROJECTION_MISMATCH: no current plan.json projection exists.',
			);
		}
		const comparableCurrent = PlanSchema.parse(currentPlan);
		derivePhaseStatusesInPlace(comparableCurrent);
		if (
			JSON.stringify(comparableCurrent) !==
			JSON.stringify(requestedForStaleProjectionReconcile)
		) {
			throw new Error(
				'RECONCILE_LEDGER_PROJECTION_MISMATCH: manager rejected content that is not the exact unchanged plan.json projection.',
			);
		}

		const events = await readLedgerEvents(directory);
		const tail = events[events.length - 1];
		const expected = options.staleProjectionReconcile;
		if (
			!tail ||
			tail.seq !== expected.expectedSeq ||
			tail.plan_hash_after !== expected.expectedLedgerHash ||
			events[0]?.plan_id !== planId
		) {
			throw new PlanConcurrentModificationError(
				'RECONCILE_LEDGER_PROJECTION_STALE: the ledger identity or tail changed before the recovery snapshot could be appended.',
			);
		}

		try {
			const integrity =
				await _internals.readLedgerEventsWithIntegrity(directory);
			if (integrity.truncated) {
				await replaceTruncatedLedgerWithRecoveryRoot(directory, validated, {
					seq: expected.expectedSeq,
					ledgerHash: expected.expectedLedgerHash,
				});
			} else {
				await takeSnapshotEvent(directory, validated, {
					planHashAfter: computePlanLedgerHash(validated),
					source: 'save_plan_stale_projection_reconcile',
					expectedSeq: expected.expectedSeq,
					expectedLedgerHash: expected.expectedLedgerHash,
				});
			}
		} catch (error) {
			if (error instanceof LedgerStaleWriterError) {
				throw new PlanConcurrentModificationError(
					`RECONCILE_LEDGER_PROJECTION_STALE: ${error.message}`,
				);
			}
			throw error;
		}
	}

	// Get current plan hash for optimistic concurrency
	const currentHash = computeCurrentPlanHash(directory);

	// Compute post-mutation hash from the fully-mutated validated plan
	// This must happen BEFORE ledger events are appended so each event
	// receives the correct planHashAfter (the hash after all mutations)
	const hashAfter = computePlanLedgerHash(validated);

	// Compute task changes by comparing old vs new plan
	if (currentPlan) {
		const oldTaskMap = new Map<string, { phase: number; status: TaskStatus }>();
		for (const phase of currentPlan.phases) {
			for (const task of phase.tasks) {
				oldTaskMap.set(task.id, { phase: task.phase, status: task.status });
			}
		}

		// Task-removal guard (issue #853).
		// Detect tasks present in the prior plan but missing from the incoming
		// plan. Reject the save unless the caller acknowledged every missing id
		// via options.acknowledged_removals. The guard lives at the manager
		// layer so every save-path (tool, checkpoint import, phase-complete
		// rebuild, ledger-replay rebuild) benefits.
		const newTaskIds = new Set<string>();
		for (const phase of validated.phases) {
			for (const task of phase.tasks) newTaskIds.add(task.id);
		}
		const missingTasks: Array<{
			id: string;
			phase: number;
			status: TaskStatus;
		}> = [];
		for (const [id, info] of oldTaskMap.entries()) {
			if (!newTaskIds.has(id)) {
				missingTasks.push({ id, phase: info.phase, status: info.status });
			}
		}

		const ack = options?.acknowledged_removals;
		if (missingTasks.length > 0) {
			if (!ack) {
				throw new PlanTaskRemovalNotAcknowledgedError(missingTasks);
			}
			if (typeof ack.reason !== 'string' || ack.reason.trim().length === 0) {
				throw new Error(
					'PLAN_ACKNOWLEDGED_REMOVAL_INVALID: acknowledged_removals.reason must be a non-empty string.',
				);
			}
			if (typeof ack.source !== 'string' || ack.source.trim().length === 0) {
				throw new Error(
					'PLAN_ACKNOWLEDGED_REMOVAL_INVALID: acknowledged_removals.source must be a non-empty string.',
				);
			}
			const ackSet = new Set(ack.ids);
			const missingIdsSet = new Set(missingTasks.map((t) => t.id));
			const unacked = missingTasks.filter((t) => !ackSet.has(t.id));
			if (unacked.length > 0) {
				throw new PlanTaskRemovalNotAcknowledgedError(unacked);
			}
			for (const id of ack.ids) {
				if (!missingIdsSet.has(id)) {
					throw new Error(
						`PLAN_ACKNOWLEDGED_REMOVAL_INVALID: acknowledged_removals contains "${id}" but that task is not missing from the plan.`,
					);
				}
			}

			// Emit task_removed events. Each event runs under
			// retryCasWithBackoff so concurrent savePlan writers do not
			// lose audit events to a single CAS collision; verifyValid
			// makes the append idempotent when another writer has
			// already removed the same task. The event is functional on
			// replay (see applyEventToPlan in src/plan/ledger.ts): if a
			// crash lands the ledger append but loses the plan.json
			// rename, replayFromLedger must drop the task to preserve
			// crash consistency. (#853 post-merge review.)
			try {
				for (const missing of missingTasks) {
					options?.preCommitCheck?.();
					const eventInput: LedgerEventInput = {
						plan_id: derivePlanId(validated),
						event_type: 'task_removed',
						task_id: missing.id,
						phase_id: missing.phase,
						from_status: missing.status,
						source: ack.source,
						payload: { reason: ack.reason, source: ack.source },
					};
					const capturedTaskId = missing.id;
					await retryCasWithBackoff(directory, eventInput, {
						expectedHash: currentHash,
						planHashAfter: hashAfter,
						preCommitCheck: options?.preCommitCheck,
						verifyValid: async () => {
							const onDisk = await _internals.loadPlanJsonOnly(directory);
							if (!onDisk) return true;
							for (const p of onDisk.phases) {
								if (p.tasks.some((x) => x.id === capturedTaskId)) return true;
							}
							// Already removed by a concurrent writer — skip idempotently.
							return false;
						},
					});
				}
			} catch (error) {
				if (error instanceof LedgerStaleWriterError) {
					throw new PlanConcurrentModificationError(
						`Concurrent plan modification detected after retries: ${error.message}. Please retry the operation.`,
					);
				}
				throw error;
			}
		}

		// Find tasks that changed status.
		//
		// Each change is written via retryCasWithBackoff so that concurrent
		// savePlan writers do not lose audit events to a single CAS collision. The
		// verifyValid callback re-reads plan.json between retries and skips the
		// event if the task has already moved past the from_status (another writer
		// already recorded the transition). Retries refresh the concurrency token
		// against the latest on-disk plan hash.
		try {
			for (const phase of validated.phases) {
				for (const task of phase.tasks) {
					const oldTask = oldTaskMap.get(task.id);
					if (oldTask && oldTask.status !== task.status) {
						options?.preCommitCheck?.();
						const eventInput: LedgerEventInput = {
							plan_id: derivePlanId(validated),
							event_type: 'task_status_changed',
							task_id: task.id,
							phase_id: phase.id,
							from_status: oldTask.status,
							to_status: task.status,
							source: 'savePlan',
						};
						const capturedFromStatus = oldTask.status;
						const capturedTaskId = task.id;
						await retryCasWithBackoff(directory, eventInput, {
							expectedHash: currentHash,
							planHashAfter: hashAfter,
							preCommitCheck: options?.preCommitCheck,
							verifyValid: async () => {
								// If another writer already persisted the transition, skip.
								const onDisk = await _internals.loadPlanJsonOnly(directory);
								if (!onDisk) return true; // no on-disk plan — just retry
								for (const p of onDisk.phases) {
									const t = p.tasks.find((x) => x.id === capturedTaskId);
									if (t) {
										// Still valid only if current on-disk status equals
										// the from_status we originally observed.
										return t.status === capturedFromStatus;
									}
								}
								// Task no longer exists in plan.json — skip.
								return false;
							},
						});
					}
				}
			}
		} catch (error) {
			if (error instanceof LedgerStaleWriterError) {
				throw new PlanConcurrentModificationError(
					`Concurrent plan modification detected after retries: ${error.message}. Please retry the operation.`,
				);
			}
			throw error;
		}
	}

	// Phase-completion transition events (issue #3770): mirror the
	// close-terminal path so a normal phase_complete save records a durable,
	// transition-scoped `phase_completed` event inside the same managed write.
	// Placed after the task diff loops and before the replay/projection step;
	// reuses the already-computed hashAfter so the event chain stays correct.
	for (const completedPhaseId of options?.completedPhaseIds ?? []) {
		options?.preCommitCheck?.();
		await appendLedgerEvent(
			directory,
			{
				plan_id: planId,
				event_type: 'phase_completed',
				phase_id: completedPhaseId,
				source: 'phase_complete',
			},
			{ planHashAfter: hashAfter, preCommitCheck: options?.preCommitCheck },
		);
	}

	const ledgerStatusTaskIds = collectLedgerStatusTaskIds(
		await readLedgerEvents(directory),
	);
	const replayedBeforeProjection = await _internals.replayFromLedger(
		directory,
		{
			preCommitCheck: options?.preCommitCheck,
		},
	);
	const projectionCandidate = replayedBeforeProjection
		? mergeStatusesTakingPrecedence(
				validated,
				replayedBeforeProjection,
				ledgerStatusTaskIds,
			)
		: validated;
	if (
		replayedBeforeProjection &&
		computePlanLedgerHash(replayedBeforeProjection) !==
			computePlanLedgerHash(projectionCandidate)
	) {
		options?.preCommitCheck?.();
		await takeSnapshotEvent(directory, projectionCandidate, {
			planHashAfter: computePlanLedgerHash(projectionCandidate),
			source: 'savePlan_structural_projection',
			preCommitCheck: options?.preCommitCheck,
		});
	}

	// Write the merged projection. The previous code re-replayed the ledger
	// here and wrote the replayed state to plan.json, which discarded the
	// disk-truth completions preserved in `validated` (issue #1729 production
	// bug #1): when a task's `completed` status had been written to plan.json
	// WITHOUT a corresponding `task_status_changed` ledger event, the replay
	// "didn't know" about the completion and reverted it to a stale
	// `in_progress`/`pending`. The merged `projectionCandidate` already
	// incorporates the authoritative ledger state via
	// mergeStatusesTakingPrecedence (which only upgrades validated toward a
	// more-terminal replayed status), so a second replay would only re-introduce
	// the bug.
	//
	// Ordering dependency: this block runs AFTER the diff-append loop above
	// (~L1438-1475), which appends `task_status_changed` events for the
	// caller's own status changes BEFORE the replay. That is why a
	// `reset_statuses: true` save correctly yields all-pending here: the diff
	// loop records the reset transitions first, replay returns pending, the
	// merge keeps pending. Do NOT move this block above the diff loop.
	const projectedPlan = projectionCandidate;

	// After the ledger event loop, check if we should take a snapshot
	const SNAPSHOT_INTERVAL = 50;
	const latestSeq = await getLatestLedgerSeq(directory);
	if (
		!options?.preCommitCheck &&
		latestSeq > 0 &&
		latestSeq % SNAPSHOT_INTERVAL === 0
	) {
		await takeSnapshotWithRetry(directory, projectedPlan, {
			planHashAfter: computePlanLedgerHash(projectedPlan),
			source: 'savePlan_manager',
		});
	}

	const swarmDir = path.resolve(directory, '.swarm');
	const planPath = path.join(swarmDir, 'plan.json');
	const tempPath = path.join(
		swarmDir,
		`plan.json.tmp.${Date.now()}.${Math.floor(Math.random() * 1e9)}`,
	);

	// Write to temp and atomically rename
	try {
		await bunWrite(tempPath, JSON.stringify(projectedPlan, null, 2));
		options?.preCommitCheck?.();
		renameSync(tempPath, planPath);
	} finally {
		try {
			unlinkSync(tempPath);
		} catch {
			/* already renamed or never created */
		}
	}
	invalidateCachedArtifact(planPath);
	// #2531 (AC5): read the canonical projection back and verify it matches
	// what this save just wrote. Routed through the retry-aware reader inside
	// the helper; a genuinely unreadable or mismatched write throws
	// PlanWriteVerificationError instead of a false success.
	await _internals.verifyWrittenPlanJson(directory, projectedPlan);

	// Write in-progress marker right after plan.json rename so that
	// PlanSyncWorker's checkForUnauthorizedWrite() can skip its mtime
	// comparison instead of false-positive-ing during an active savePlan().
	try {
		const markerPath = path.join(swarmDir, '.plan-write-marker');
		const inProgressMarker = JSON.stringify({
			source: 'plan_manager',
			timestamp: new Date().toISOString(),
			phases_count: projectedPlan.phases.length,
			tasks_count: projectedPlan.phases.reduce(
				(sum, p) => sum + p.tasks.length,
				0,
			),
			in_progress: true,
		});
		await commitAsyncPreparedFile(
			markerPath,
			inProgressMarker,
			options?.preCommitCheck,
			'plan-write-marker',
		);
	} catch (error) {
		if (error instanceof PlanRecoverySupersededError) throw error;
		/* Advisory only */
	}

	// Derive and write markdown atomically (with content hash for sync detection).
	// plan.md is a derived/advisory projection — failure here should not fail savePlan (#444 item 2).
	// #2531 (AC5): the failure is still disclosed as an explicit incomplete-durability
	// result (below) plus the plan_md_write_failed telemetry event — never a silent success.
	let mdWriteError: string | undefined;
	try {
		const contentHash = computePlanContentHash(projectedPlan);
		const markdown = derivePlanMarkdown(projectedPlan);
		const markdownWithHash = `<!-- PLAN_HASH: ${contentHash} -->\n${markdown}`;
		const mdPath = path.join(swarmDir, 'plan.md');
		const mdTempPath = path.join(
			swarmDir,
			`plan.md.tmp.${Date.now()}.${Math.floor(Math.random() * 1e9)}`,
		);
		try {
			await bunWrite(mdTempPath, markdownWithHash);
			options?.preCommitCheck?.();
			renameSync(mdTempPath, mdPath);
		} finally {
			try {
				unlinkSync(mdTempPath);
			} catch {
				/* already renamed or never created */
			}
		}
		invalidateCachedArtifact(mdPath);
	} catch (mdError) {
		if (mdError instanceof PlanRecoverySupersededError) throw mdError;
		const message =
			mdError instanceof Error ? mdError.message : String(mdError);
		mdWriteError = message;
		warn(
			`[savePlan] plan.md write failed (non-fatal, plan.json is authoritative): ${message}`,
		);
		// Surface as telemetry so silent staleness is observable downstream
		// (e.g., /swarm status, telemetry consumers, post-run audits).
		try {
			emit('plan_md_write_failed', {
				directory,
				error: message,
				timestamp: new Date().toISOString(),
			});
		} catch {
			/* telemetry must never fail savePlan */
		}
	}

	// Advisory: write marker file for plan-manager write detection
	try {
		const markerPath = path.join(swarmDir, '.plan-write-marker');
		const tasksCount = projectedPlan.phases.reduce(
			(sum, phase) => sum + phase.tasks.length,
			0,
		);
		const marker = JSON.stringify({
			source: 'plan_manager',
			timestamp: new Date().toISOString(),
			phases_count: projectedPlan.phases.length,
			tasks_count: tasksCount,
			in_progress: false,
		});
		await commitAsyncPreparedFile(
			markerPath,
			marker,
			options?.preCommitCheck,
			'plan-write-marker',
		);
	} catch (error) {
		if (error instanceof PlanRecoverySupersededError) throw error;
		/* Advisory only - marker write failure does not affect plan save */
	}

	// Keep task-completion checkpoint receipts aligned with the durable plan
	// lifecycle. A receipt represents one completion epoch, not the repository's
	// current HEAD: unrelated commits must not make a logged receipt replayable.
	// Advance its generation whenever a completed task is reopened/reset/removed,
	// and activate the resulting epoch when that task becomes completed again.
	// This runs after the authoritative plan.json rename. If SQLite bookkeeping is
	// interrupted, the completion-side repair closes the crash window on the next
	// non-completed -> completed transition.
	if (currentPlan) {
		try {
			const oldIdentityHash = derivePlanIdentityHash(currentPlan);
			const newIdentityHash = derivePlanIdentityHash(projectedPlan);
			if (oldIdentityHash === newIdentityHash) {
				const oldStatuses = new Map<string, TaskStatus>();
				for (const phase of currentPlan.phases) {
					for (const task of phase.tasks) oldStatuses.set(task.id, task.status);
				}
				const newStatuses = new Map<string, TaskStatus>();
				for (const phase of projectedPlan.phases) {
					for (const task of phase.tasks) newStatuses.set(task.id, task.status);
				}
				for (const [taskId, oldStatus] of oldStatuses) {
					const newStatus = newStatuses.get(taskId);
					if (oldStatus === 'completed' && newStatus !== 'completed') {
						options?.preCommitCheck?.();
						advanceTaskCheckpointReceiptGeneration(
							directory,
							oldIdentityHash,
							taskId,
						);
					}
				}
				for (const [taskId, newStatus] of newStatuses) {
					if (
						newStatus === 'completed' &&
						oldStatuses.get(taskId) !== 'completed'
					) {
						options?.preCommitCheck?.();
						repairTaskCheckpointReceiptForCompletion(
							directory,
							newIdentityHash,
							taskId,
						);
					}
				}
			}
		} catch (receiptError) {
			if (receiptError instanceof PlanRecoverySupersededError)
				throw receiptError;
			warn(
				`[savePlan] task checkpoint receipt lifecycle sync failed (plan remains authoritative): ${receiptError instanceof Error ? receiptError.message : String(receiptError)}`,
			);
		}
	}

	// #2531 (AC5): explicit durability outcome — a failed advisory-surface
	// (plan.md) write is disclosed here instead of a silent plain success.
	if (mdWriteError !== undefined) {
		return {
			durability: 'incomplete',
			degraded_surfaces: ['plan.md'],
			md_write_error: mdWriteError,
		};
	}
	return { durability: 'complete', degraded_surfaces: [] };
}

async function commitAsyncPreparedFile(
	targetPath: string,
	content: string,
	preCommitCheck?: () => void,
	tempLabel = 'atomic',
): Promise<void> {
	const tempPath = `${targetPath}.${tempLabel}.${Date.now()}.${Math.floor(Math.random() * 1e9)}`;
	try {
		await bunWrite(tempPath, content);
		// Preparation writes only an unreferenced temp file. Check authority after
		// that await, immediately before the synchronous canonical rename.
		preCommitCheck?.();
		renameSync(tempPath, targetPath);
	} catch (error) {
		try {
			unlinkSync(tempPath);
		} catch {
			/* Best-effort temp cleanup; preserve the original error. */
		}
		throw error;
	}
}

async function writeRebuildPlanMarkdown(
	tempPath: string,
	content: string,
): Promise<void> {
	await bunWrite(tempPath, content);
}

/**
 * Rebuild plan from ledger events.
 * Replays the ledger to reconstruct plan state, then writes the result.
 * Uses direct atomic writes to avoid circular ledger append (savePlan appends ledger events).
 *
 * @param directory - The working directory
 * @returns Reconstructed Plan from ledger, or null if ledger is empty/missing
 */
export async function rebuildPlan(
	directory: string,
	plan?: Plan,
	options?: { reason?: string; preCommitCheck?: () => void },
): Promise<Plan | null> {
	assertProjectRoot(directory);
	const targetPlan =
		plan ??
		(await replayFromLedger(directory, {
			preCommitCheck: options?.preCommitCheck,
		}));
	if (!targetPlan) return null;
	options?.preCommitCheck?.();

	// Write directly without going through savePlan (avoid circular ledger append)
	const swarmDir = path.join(directory, '.swarm');
	const planPath = path.join(swarmDir, 'plan.json');
	const mdPath = path.join(swarmDir, 'plan.md');

	// rebuildPlan is a recovery path and may run before anything else has
	// created .swarm/ in this directory (e.g. a fresh workspace whose only
	// prior write was the ledger itself). The previous bunWrite-based
	// implementation auto-created parent directories; the raw fd write below
	// does not, so create it explicitly to preserve that contract.
	mkdirSync(swarmDir, { recursive: true });

	// Atomic write for plan.json. rebuildPlan is a recovery-path writer of the
	// canonical projection, so it must be crash-durable: use a Node fd write with
	// an explicit fsync before the rename (bunWrite gives no fd to fsync). Without
	// the fsync, a crash between the write and rename could publish a truncated
	// plan.json — the same silent-truncation failure class the ledger fsync
	// closes. (Containing-dir fsync intentionally omitted; the rename is atomic.)
	const tempPlanPath = path.join(
		swarmDir,
		`plan.json.rebuild.${Date.now()}.${Math.floor(Math.random() * 1e9)}`,
	);
	try {
		{
			const fd = openSync(tempPlanPath, 'w');
			try {
				writeFileSync(fd, JSON.stringify(targetPlan, null, 2), 'utf8');
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
		}
		// Keep this synchronous guard adjacent to the atomic rename. Unlike an
		// async post-check, it prevents a superseded coordinator from swapping the
		// canonical projection after recovery work has completed.
		options?.preCommitCheck?.();
		renameSync(tempPlanPath, planPath);
		invalidateCachedArtifact(planPath);
	} finally {
		try {
			unlinkSync(tempPlanPath);
		} catch {
			/* already renamed or never created */
		}
	}

	// Write in-progress marker right after plan.json rename.
	try {
		const markerPath = path.join(swarmDir, '.plan-write-marker');
		const inProgressMarker = JSON.stringify({
			source: 'plan_manager',
			timestamp: new Date().toISOString(),
			phases_count: targetPlan.phases.length,
			tasks_count: targetPlan.phases.reduce(
				(sum, phase) => sum + phase.tasks.length,
				0,
			),
			in_progress: true,
		});
		await commitAsyncPreparedFile(
			markerPath,
			inProgressMarker,
			options?.preCommitCheck,
			'rebuild',
		);
	} catch (error) {
		if (error instanceof PlanRecoverySupersededError) throw error;
		/* Advisory only */
	}

	// Also regenerate plan.md with content hash (matches the format written by savePlan/
	// regeneratePlanMarkdown so that isPlanMdInSync() can detect the hash and avoid
	// unnecessary re-generation on the next loadPlan() call).
	let markdownWriteFailed = false;
	let markdownWriteError: unknown;
	let markerSupersededError: PlanRecoverySupersededError | undefined;
	try {
		const contentHash = computePlanContentHash(targetPlan);
		const markdown = derivePlanMarkdown(targetPlan);
		const markdownWithHash = `<!-- PLAN_HASH: ${contentHash} -->\n${markdown}`;
		const tempMdPath = path.join(
			swarmDir,
			`plan.md.rebuild.${Date.now()}.${Math.floor(Math.random() * 1e9)}`,
		);
		try {
			await _internals.writeRebuildPlanMarkdown(tempMdPath, markdownWithHash);
			options?.preCommitCheck?.();
			renameSync(tempMdPath, mdPath);
			invalidateCachedArtifact(mdPath);
		} finally {
			try {
				unlinkSync(tempMdPath);
			} catch {
				/* already renamed or never created */
			}
		}
	} catch (error) {
		markdownWriteFailed = true;
		markdownWriteError = error;
	} finally {
		// Reset the marker to in_progress: false after the markdown attempt so
		// PlanSyncWorker's unauthorized-write checks are not permanently disabled.
		// A superseded recovery skips this advisory cleanup to preserve a newer
		// writer's marker.
		try {
			const markerPath = path.join(swarmDir, '.plan-write-marker');
			const tasksCount = targetPlan.phases.reduce(
				(sum, phase) => sum + phase.tasks.length,
				0,
			);
			const marker = JSON.stringify({
				source: 'plan_manager',
				timestamp: new Date().toISOString(),
				phases_count: targetPlan.phases.length,
				tasks_count: tasksCount,
				in_progress: false,
			});
			// Do not let a superseded recovery clear a marker published by a
			// newer writer. This check is deliberately adjacent to the marker
			// commit and preserves typed supersession through the cleanup path.
			await commitAsyncPreparedFile(
				markerPath,
				marker,
				options?.preCommitCheck,
				'rebuild',
			);
		} catch (error) {
			if (error instanceof PlanRecoverySupersededError) {
				markerSupersededError = error;
			}
			/* Advisory only */
		}
	}
	if (markerSupersededError) throw markerSupersededError;
	if (markdownWriteFailed) {
		if (markdownWriteError instanceof PlanRecoverySupersededError)
			throw markdownWriteError;
		const message =
			markdownWriteError instanceof Error
				? markdownWriteError.message
				: String(markdownWriteError);
		warn(
			`[rebuildPlan] plan.md projection write failed (non-fatal; plan.json is authoritative): ${message}`.slice(
				0,
				512,
			),
		);
	}

	// Append plan_rebuilt ledger event for audit trail (FR-003).
	// This is NOT circular — rebuildPlan replays existing events to reconstruct state;
	// appending a metadata event that records "rebuild occurred" does not create a loop
	// because applyEventToPlan treats plan_rebuilt as an idempotent no-op.
	try {
		options?.preCommitCheck?.();
		const planId = derivePlanId(targetPlan);
		const planHashAfter = computePlanLedgerHash(targetPlan);
		await appendLedgerEvent(
			directory,
			{
				event_type: 'plan_rebuilt',
				source: 'rebuildPlan',
				plan_id: planId,
				payload: {
					reason: options?.reason ?? 'ledger_replay_recovery',
					phases_count: targetPlan.phases.length,
					tasks_count: targetPlan.phases.reduce(
						(sum, p) => sum + p.tasks.length,
						0,
					),
				},
			},
			{ planHashAfter, preCommitCheck: options?.preCommitCheck },
		);
	} catch (error) {
		if (error instanceof PlanRecoverySupersededError) throw error;
		// Non-fatal — audit trail gap is acceptable if ledger is unavailable
	}

	return targetPlan;
}

/**
 * Write terminal plan state through the managed write path (FR-002, FR-005, FR-006).
 *
 * Used by the `/swarm close` command to record the final plan state when a session
 * is unconditionally terminated. Unlike `savePlan()`, this function:
 * - Does NOT re-derive task statuses or enforce locked profiles
 * - Does NOT use CAS protection (no concurrent writer should be active during close)
 * - Appends terminal ledger events for audit trail before writing plan files
 *
 * @param directory - Project root directory
 * @param plan - The plan with terminal state already applied by the caller
 * @param options.closedPhaseIds - Phase IDs that were closed
 * @param options.closedTaskIds - Task IDs that were closed
 * @param options.originalStatuses - Optional map of taskId → from_status for ledger events
 */
export async function closePlanTerminalState(
	directory: string,
	plan: Plan,
	options: {
		closedPhaseIds: number[];
		closedTaskIds: string[];
		originalStatuses?: Map<string, string>;
	},
): Promise<void> {
	assertProjectRoot(directory);
	const planId = derivePlanId(plan);

	// Step 1: Validate plan against PlanSchema BEFORE appending ledger events.
	// This ensures invalid plans are rejected early and no ledger entries are
	// written for plans that will never be persisted to disk.
	const validated = PlanSchema.parse(plan);

	// Step 1b (#2532 / PLAN-4): this funnel persists plan.json DIRECTLY (not
	// via savePlan), so the same single-writer cursor normalization must run
	// here too — BEFORE the hash, the ledger events, and the terminal snapshot
	// all derive from `validated` — or a closed plan's persisted cursor would
	// diverge from what replay-side normalization derives.
	normalizeCurrentPhaseInPlace(validated);

	// Step 2: Compute hash from the validated plan — all subsequent ledger
	// events carry this hash so that replay can verify state integrity.
	const hashAfter = computePlanLedgerHash(validated);

	// Step 3: Append terminal ledger events for each closed task.
	for (const taskId of options.closedTaskIds) {
		// Find the phase containing this task for the phase_id field.
		let taskPhaseId: number | undefined;
		for (const phase of validated.phases) {
			if (phase.tasks.some((t) => t.id === taskId)) {
				taskPhaseId = phase.id;
				break;
			}
		}

		const fromStatus = options.originalStatuses?.get(taskId) ?? 'in_progress';

		await appendLedgerEvent(
			directory,
			{
				plan_id: planId,
				event_type: 'task_status_changed',
				task_id: taskId,
				phase_id: taskPhaseId,
				from_status: fromStatus,
				to_status: 'closed',
				source: 'close_terminal',
			},
			{ planHashAfter: hashAfter },
		);
	}

	// Step 3b: Append terminal ledger events for each closed phase.
	for (const phaseId of options.closedPhaseIds) {
		await appendLedgerEvent(
			directory,
			{
				plan_id: planId,
				event_type: 'phase_completed',
				phase_id: phaseId,
				source: 'close_terminal',
			},
			{ planHashAfter: hashAfter },
		);
	}

	// Step 3c: Append a terminal snapshot so that ledger replay preserves
	// the final "closed" statuses without relying on plan.json alone.
	await takeSnapshotEvent(directory, validated, {
		planHashAfter: hashAfter,
		source: 'close_terminal',
	});

	// Step 4: Write plan.json using atomic temp+rename.
	const swarmDir = path.join(directory, '.swarm');
	const planPath = path.join(swarmDir, 'plan.json');
	const tempPlanPath = path.join(
		swarmDir,
		`plan.json.close.${Date.now()}.${Math.floor(Math.random() * 1e9)}`,
	);
	await bunWrite(tempPlanPath, JSON.stringify(validated, null, 2));
	renameSync(tempPlanPath, planPath);
	invalidateCachedArtifact(planPath);

	// Write in-progress marker right after plan.json rename so that
	// PlanSyncWorker's checkForUnauthorizedWrite() can skip its mtime
	// comparison instead of false-positive-ing during an active close.
	try {
		const markerPath = path.join(swarmDir, '.plan-write-marker');
		const inProgressMarker = JSON.stringify({
			source: 'plan_manager_close',
			timestamp: new Date().toISOString(),
			phases_count: validated.phases.length,
			tasks_count: validated.phases.reduce(
				(sum, phase) => sum + phase.tasks.length,
				0,
			),
			in_progress: true,
		});
		await bunWrite(markerPath, inProgressMarker);
	} catch {
		/* Advisory only */
	}

	// Step 5: Write plan.md with content hash.
	try {
		const mdPath = path.join(swarmDir, 'plan.md');
		const contentHash = computePlanContentHash(validated);
		const markdown = derivePlanMarkdown(validated);
		const markdownWithHash = `<!-- PLAN_HASH: ${contentHash} -->\n${markdown}`;
		const mdTempPath = path.join(
			swarmDir,
			`plan.md.close.${Date.now()}.${Math.floor(Math.random() * 1e9)}`,
		);
		await bunWrite(mdTempPath, markdownWithHash);
		renameSync(mdTempPath, mdPath);
		invalidateCachedArtifact(mdPath);
	} finally {
		// Always reset the marker to in_progress: false, even if plan.md write failed,
		// so PlanSyncWorker's unauthorized-write checks are not permanently disabled.
		try {
			const markerPath = path.join(swarmDir, '.plan-write-marker');
			const tasksCount = validated.phases.reduce(
				(sum, phase) => sum + phase.tasks.length,
				0,
			);
			const marker = JSON.stringify({
				source: 'plan_manager_close',
				timestamp: new Date().toISOString(),
				phases_count: validated.phases.length,
				tasks_count: tasksCount,
				in_progress: false,
			});
			await bunWrite(markerPath, marker);
		} catch {
			/* Advisory only */
		}
	}
}

/**
 * Check whether a task is in a settled state (not pending/in_progress).
 *
 * Settled = status is neither 'pending' nor 'in_progress' (i.e. 'completed',
 * 'closed', or 'blocked'). Returns FALSE when the task is not found or the
 * plan cannot be loaded, so callers only block on known-settled tasks and
 * allow unknown/missing tasks through.
 *
 * Used by the advanceTaskStateAndPersist preflight to prevent re-dispatching
 * a task that has already reached a terminal plan state.
 */
export async function isTaskSettled(
	directory: string,
	taskId: string,
): Promise<boolean> {
	const plan = await _internals.loadPlanJsonOnly(directory);
	if (!plan) {
		return false;
	}

	const task = plan.phases.flatMap((p) => p.tasks).find((t) => t.id === taskId);

	if (!task) {
		return false;
	}

	return task.status !== 'pending' && task.status !== 'in_progress';
}

/**
 * Load plan → find task by ID → update status → save → return updated plan.
 * Throw if plan not found or task not found.
 *
 * Uses loadPlan() (not loadPlanJsonOnly) so that legitimate same-identity ledger
 * drift is detected and healed before the status update is applied. Without this,
 * a stale plan.json would silently overwrite ledger-ahead task state with only the
 * one targeted status change applied on top.
 *
 * The migration guard in loadPlan() (plan_id identity check) prevents destructive
 * revert after a swarm rename — so this is safe even in post-migration scenarios.
 */
/**
 * Issue #2582 — default trigger behind `_internals.maybeSaveAutoCheckpoint`.
 * Lazy dynamic import of the real module (the speckit-checkoff precedent): a
 * static edge would pull the config loader + lock machinery into every
 * plan/manager test graph.
 */
async function defaultMaybeSaveAutoCheckpoint(
	directory: string,
	plan: Plan,
): Promise<AutoCheckpointOutcome> {
	const { maybeSaveAutoCheckpoint } = await import('./auto-checkpoint.js');
	return maybeSaveAutoCheckpoint(directory, plan);
}

export async function updateTaskStatus(
	directory: string,
	taskId: string,
	status: TaskStatus,
	options?: {
		force?: boolean;
		planLockAlreadyHeld?: boolean;
		terminalReconciliation?: boolean;
	},
): Promise<Plan> {
	assertProjectRoot(directory);
	const derivePhaseStatusFromTasks = (tasks: Task[]): Phase['status'] => {
		if (
			tasks.length > 0 &&
			tasks.every((task) => task.status === 'completed')
		) {
			return 'complete';
		}

		if (tasks.some((task) => task.status === 'in_progress')) {
			return 'in_progress';
		}

		if (tasks.some((task) => task.status === 'blocked')) {
			return 'blocked';
		}

		return 'pending';
	};

	// FR-005 settled-task guard (centralized): refuse to re-open a settled task
	// (completed / closed / blocked) to in_progress unless the caller explicitly
	// opts in via options.force. This protects BOTH the user-facing tool path
	// and the automated delegation-gate path (advanceTaskStateAndPersist), which
	// previously bypassed the tool-only guard on session restart.
	//
	// "Settled" = status is neither 'pending' nor 'in_progress'.
	// Legitimate retry-after-failure flows keep the task in 'in_progress' across
	// retries, so re-persisting in_progress→in_progress is NOT blocked.
	{
		const currentPlan = await _internals.loadPlanJsonOnly(directory);
		if (currentPlan) {
			const currentTask = currentPlan.phases
				.flatMap((p) => p.tasks)
				.find((t) => t.id === taskId);
			const settled =
				currentTask &&
				currentTask.status !== 'pending' &&
				currentTask.status !== 'in_progress';
			const auditedRepair = status === 'in_progress' && options?.force === true;
			if (
				settled &&
				status !== currentTask.status &&
				!auditedRepair &&
				options?.terminalReconciliation !== true
			) {
				warn(
					`[updateTaskStatus] refusing backward transition of settled task ${taskId} (${currentTask.status}) to ${status} without audited repair`,
				);
				return currentPlan;
			}
		}
	}

	// Retry once on concurrent modification (#444 item 3).
	// If another writer changed the plan between our load and save,
	// refresh the plan and retry with the latest state.
	const MAX_OUTER_RETRIES = 1;
	for (let attempt = 0; attempt <= MAX_OUTER_RETRIES; attempt++) {
		const plan = await _internals.loadPlan(directory);
		if (plan === null) {
			throw new Error(`Plan not found in directory: ${directory}`);
		}

		let taskFound = false;
		const updatedPhases: Phase[] = plan.phases.map((phase) => {
			const updatedTasks: Task[] = phase.tasks.map((task) => {
				if (task.id === taskId) {
					taskFound = true;
					return { ...task, status };
				}
				return task;
			});
			return {
				...phase,
				status: derivePhaseStatusFromTasks(updatedTasks),
				tasks: updatedTasks,
			};
		});

		if (!taskFound) {
			throw new Error(`Task not found: ${taskId}`);
		}

		const updatedPlan: Plan = { ...plan, phases: updatedPhases };
		try {
			// preserveCompletedStatuses must be false here so that the caller's explicit
			// status request is honoured even when downgrading from 'completed'.
			// The guard is not needed in updateTaskStatus because:
			//   1. We load the CURRENT plan from disk first (all other tasks already carry
			//      their real status values, including any 'completed' ones).
			//   2. We only mutate the single targeted task — no other task status can
			//      accidentally regress.
			// Passing true would cause savePlan to re-read disk, see the task as
			// 'completed', and silently override the explicit caller request back to
			// 'completed', producing a false-positive success return.
			await savePlan(directory, updatedPlan, {
				preserveCompletedStatuses: false,
				planLockAlreadyHeld: options?.planLockAlreadyHeld,
			});

			// Run memory: record the terminal outcome for this task. Centralized
			// here for the same reason as the auto-checkpoint below — BOTH
			// writers of task status route through this function, and the
			// `update_task_status` tool is NOT the only one. The council APPROVE
			// fast-path surfaces an advisory (src/hooks/delegation-gate.ts) that
			// directs the agent to call `update_task_status` — so its completions
			// still arrive through the tool entry below. (`advanceTaskStateAndPersist`
			// itself throws for 'complete'; do not re-dispatch through it.)
			// Recording in the tool alone logged the council gate's FAILURE but
			// never its PASS, so `getRunMemorySummary` reported completed tasks as
			// "Still failing" forever — worse than recording nothing.
			if (status === 'completed' || status === 'blocked') {
				const recordedTask = updatedPlan.phases
					.flatMap((phase) => phase.tasks)
					.find((candidate) => candidate.id === taskId);
				try {
					await _internals.recordTaskAttempt(directory, {
						taskId,
						// Deliberately a sentinel, not the live agent name: resolving
						// that needs `swarmState`, and `src/state.ts` already imports
						// this module, so importing it back would be circular.
						// `summarizeTask` never renders `agent`, so nothing is lost.
						agent: 'plan-status',
						outcome: status === 'completed' ? 'pass' : 'fail',
						failureReason:
							status === 'blocked'
								? (recordedTask?.blocked_reason ??
									'task marked blocked (no blocked_reason recorded)')
								: undefined,
						fileTargets: recordedTask?.files_touched ?? [],
					});
				} catch (err) {
					// The plan write already succeeded and is authoritative. Run memory
					// is advisory, so a bookkeeping failure must not propagate out of
					// the durable status update (AGENTS.md #5) — the same non-fatal
					// contract the auto-checkpoint relies on. Reached through the `_internals` seam,
					// so do not depend on the callee's own fail-open behaviour.
					warn(
						`[plan/manager] run-memory record for ${taskId} failed: ${
							err instanceof Error ? err.message : String(err)
						}`,
					);
				}
			}

			// Spec-Kit tasks.md check-off round trip (issue #2501 Part B). Same
			// centralization argument as run-memory above: BOTH completion writers
			// route through here. Deliberately AFTER the run-memory block so the
			// funnel order stays stable, and completion-only (blocked tasks never
			// check anything off). Non-fatal contract mirrors run-memory — the
			// callee is fail-open too, but do not depend on it. The import is
			// deliberately LAZY: plan/manager is a hub module and speckit-checkoff
			// pulls the config loader + lock machinery; keeping it off the static
			// graph avoids widening every suite that mocks that chain.
			if (status === 'completed') {
				try {
					const completedTask = updatedPlan.phases
						.flatMap((phase) => phase.tasks)
						.find((candidate) => candidate.id === taskId);
					const { maybePropagateSpeckitCheckoff } = await import(
						'../sdd/speckit-checkoff.js'
					);
					await maybePropagateSpeckitCheckoff(directory, {
						taskId,
						frRefs: completedTask?.fr_refs ?? [],
						text: completedTask?.description ?? '',
					});
				} catch (err) {
					warn(
						`[plan/manager] speckit check-off for ${taskId} failed (non-fatal): ${
							err instanceof Error ? err.message : String(err)
						}`,
					);
				}
			}
			// Issue #2582 — automatic checkpoint cadence. Skipped (with a
			// critical warning) for a task of the open epic whose worktree
			// merge-back failed: a checkpoint whose HEAD excludes the completed
			// work would mislead restore. An epic task's work is otherwise
			// already committed (its worktree landing is a commit), so the
			// recorded SHA includes it. Non-fatal, same contract as the blocks
			// above: the durable plan write already succeeded.
			// Advisory: a crash between savePlan and this call loses that
			// transition's checkpoint; a settled-task replay (completed ->
			// completed) is instead absorbed quietly by the trigger's
			// same-family SHA idempotency check, not by the status guard.
			if (
				status === 'completed' &&
				!_internals.epicMergeFailureSkipsCheckpoint(directory, taskId)
			) {
				try {
					const outcome = await _internals.maybeSaveAutoCheckpoint(
						directory,
						updatedPlan,
					);
					// Skips (disabled / below cadence / no restorable HEAD) stay
					// quiet; a failed save must reach the operator even though it
					// never blocks the durable write.
					if (outcome && outcome.saved === false && outcome.warning) {
						criticalWarn(
							`[plan/manager] auto-checkpoint for ${taskId} was not saved (non-fatal): ${outcome.warning}`,
						);
					}
				} catch (checkpointErr) {
					criticalWarn(
						`[plan/manager] auto-checkpoint cadence trigger for ${taskId} failed (non-fatal): ${checkpointErr instanceof Error ? checkpointErr.message : String(checkpointErr)}`,
					);
				}
			}
			return updatedPlan;
		} catch (error) {
			if (
				error instanceof PlanConcurrentModificationError &&
				attempt < MAX_OUTER_RETRIES
			) {
				// Retry with fresh plan state
				continue;
			}
			throw error;
		}
	}

	// Unreachable — loop always returns or throws
	throw new Error('updateTaskStatus: unexpected loop exit');
}

/**
 * Generate deterministic markdown view from plan object.
 * Ensures stable ordering: phases by ID (ascending), tasks by ID (natural numeric).
 */
export function derivePlanMarkdown(plan: Plan): string {
	const statusMap: Record<string, string> = {
		pending: 'PENDING',
		in_progress: 'IN PROGRESS',
		complete: 'COMPLETE',
		completed: 'COMPLETE',
		blocked: 'BLOCKED',
		closed: 'CLOSED',
	};

	const now = new Date().toISOString();
	// #2532: canonical active-phase resolution (stored cursor when valid, else
	// first non-terminal phase) — and a phase-ID lookup, not the legacy
	// array-index assumption (phase ids are not guaranteed to be 1..N).
	const currentPhase = resolveActivePhaseId(plan);
	const currentPhaseObject = plan.phases.find(
		(phase) => phase.id === currentPhase,
	);
	const phaseStatus =
		statusMap[currentPhaseObject?.status ?? 'pending'] || 'PENDING';

	let markdown = `# ${plan.title}\nSwarm: ${plan.swarm}\nPhase: ${currentPhase} [${phaseStatus}] | Updated: ${now}\n`;

	if (plan.execution_profile) {
		const profile = plan.execution_profile;
		markdown += '\n## Execution Profile\n';
		markdown += `- Parallelization: ${profile.parallelization_enabled ? 'enabled' : 'disabled'}\n`;
		markdown += `- Max Concurrent Tasks: ${profile.max_concurrent_tasks}\n`;
		markdown += `- Council Parallel: ${profile.council_parallel ? 'yes' : 'no'}\n`;
		markdown += `- Locked: ${profile.locked ? 'yes' : 'no'}\n`;
		markdown += `- Auto Proceed: ${profile.auto_proceed ? 'yes' : 'no'}\n`;
		markdown += `- Commit After Each Completed Task: ${profile.commit_after_each_completed_task ? 'yes' : 'no'}\n`;
		if (profile.planning_profile) {
			markdown += `- Planning Profile: ${profile.planning_profile}\n`;
		}
	}

	// Sort phases deterministically by ID (ascending)
	const sortedPhases = [...plan.phases].sort((a, b) => a.id - b.id);

	for (const phase of sortedPhases) {
		const phaseStatusText = statusMap[phase.status] || 'PENDING';
		markdown += `\n## Phase ${phase.id}: ${phase.name} [${phaseStatusText}]\n`;

		// Sort tasks deterministically by ID (natural numeric, e.g., "1.1", "1.2", "1.10")
		const sortedTasks = [...phase.tasks].sort((a, b) =>
			compareTaskIds(a.id, b.id),
		);

		// Find the first in_progress task in the current phase to mark as CURRENT
		let currentTaskMarked = false;

		for (const task of sortedTasks) {
			let taskLine = '';
			let suffix = '';

			// Determine checkbox state and prefix
			if (task.status === 'completed') {
				taskLine = `- [x] ${task.id}: ${task.description}`;
			} else if (task.status === 'blocked') {
				taskLine = `- [BLOCKED] ${task.id}: ${task.description}`;
				if (task.blocked_reason) {
					taskLine += ` - ${task.blocked_reason}`;
				}
			} else {
				taskLine = `- [ ] ${task.id}: ${task.description}`;
			}

			// Add size
			taskLine += ` [${task.size.toUpperCase()}]`;

			// Add dependencies if present (sorted for determinism)
			if (task.depends.length > 0) {
				const sortedDepends = [...task.depends].sort();
				suffix += ` (depends: ${sortedDepends.join(', ')})`;
			}

			// JSON quoting keeps paths unambiguous and safely escapes any legacy
			// control characters while preserving a deterministic, human-readable
			// projection. The ledger/plan.json remain authoritative.
			if (task.files_touched.length > 0) {
				const sortedFiles = [...task.files_touched].sort();
				suffix += ` (files_touched: ${JSON.stringify(sortedFiles)})`;
			}

			// External-evidence declarations (#3422): declared tasks append a
			// compact anchor-command summary; undeclared task lines render
			// byte-identically to the pre-declaration projection.
			if (task.evidence_class === 'external_git') {
				const anchorCommands = (task.evidence_anchors ?? [])
					.map((anchor) => anchor.command)
					.join('; ');
				const anchorsSummary =
					anchorCommands.length > 120
						? `${anchorCommands.slice(0, 117)}...`
						: anchorCommands;
				suffix += ` — external evidence: external_git (anchors: ${anchorsSummary})`;
			}

			// Mark as CURRENT if it's the first in_progress task in current phase
			if (
				phase.id === currentPhase &&
				task.status === 'in_progress' &&
				!currentTaskMarked
			) {
				suffix += ' ← CURRENT';
				currentTaskMarked = true;
			}

			markdown += `${taskLine}${suffix}\n`;
		}
	}

	// Separate phases with ---
	const phaseSections = markdown.split('\n## ');
	if (phaseSections.length > 1) {
		// Reconstruct with --- separators between phases
		const header = phaseSections[0];
		const phases = phaseSections.slice(1).map((p) => `## ${p}`);
		markdown = `${header}\n---\n${phases.join('\n---\n')}`;
	}

	return `${markdown.trim()}\n`;
}

/**
 * Return the id of the current task within the plan's current phase, or
 * undefined if no incomplete task can be identified. PURE function — no I/O.
 *
 * Resolution: among tasks of the current phase, pick the first
 * in_progress task; otherwise the first non-completed task; otherwise
 * undefined (between phases / phase exhausted).
 *
 * Used by the v2 knowledge-injector to populate `taskId` in the retrieval
 * context so action-aware ranking and shown-set keying can scope to a
 * specific task.
 */
export function getCurrentTaskId(
	plan: Plan | null | undefined,
): string | undefined {
	if (!plan) return undefined;
	const currentPhase = resolveActivePhaseId(plan);
	const phase = plan.phases.find((p) => p.id === currentPhase);
	if (!phase) return undefined;
	const sortedTasks = [...phase.tasks].sort((a, b) =>
		compareTaskIds(a.id, b.id),
	);
	const inProgress = sortedTasks.find((t) => t.status === 'in_progress');
	if (inProgress) return inProgress.id;
	const incomplete = sortedTasks.find(
		(t) => t.status !== 'completed' && t.status !== 'closed',
	);
	return incomplete?.id;
}

/**
 * Convert existing plan.md to plan.json. PURE function — no I/O.
 */
export function migrateLegacyPlan(planContent: string, swarmId?: string): Plan {
	const lines = planContent.split('\n');
	let title = 'Untitled Plan';
	let swarm = swarmId || 'default-swarm';
	let currentPhaseNum = 1;
	const phases: Phase[] = [];

	let currentPhase: Phase | null = null;

	for (const line of lines) {
		const trimmed = line.trim();

		// Extract title from first # line
		if (trimmed.startsWith('# ') && title === 'Untitled Plan') {
			title = trimmed.substring(2).trim();
			continue;
		}

		// Extract swarm from "Swarm:" line
		if (trimmed.startsWith('Swarm:')) {
			swarm = trimmed.substring(6).trim();
			continue;
		}

		// Extract current phase from "Phase:" line
		if (trimmed.startsWith('Phase:')) {
			const match = trimmed.match(/Phase:\s*(\d+)/i);
			if (match) {
				currentPhaseNum = parseInt(match[1], 10);
			}
			continue;
		}

		// Parse phase headers: ## Phase N: Name [STATUS] or ### Phase N [STATUS]
		const phaseMatch = trimmed.match(
			/^#{2,3}\s*Phase\s+(\d+)(?::\s*([^[]+))?\s*(?:\[([^\]]+)\])?/i,
		);
		if (phaseMatch) {
			// Save previous phase if exists
			if (currentPhase !== null) {
				phases.push(currentPhase);
			}

			const phaseId = parseInt(phaseMatch[1], 10);
			const phaseName = phaseMatch[2]?.trim() || `Phase ${phaseId}`;
			const statusText = phaseMatch[3]?.toLowerCase() || 'pending';

			const statusMap: Record<string, Phase['status']> = {
				complete: 'complete',
				completed: 'complete',
				'in progress': 'in_progress',
				in_progress: 'in_progress',
				inprogress: 'in_progress',
				pending: 'pending',
				blocked: 'blocked',
			};

			currentPhase = {
				id: phaseId,
				name: phaseName,
				status: statusMap[statusText] || 'pending',
				tasks: [],
			};
			continue;
		}

		// Parse task lines
		// Completed: - [x] N.M: Description [SIZE]
		// Pending: - [ ] N.M: Description [SIZE]
		// Blocked: - [BLOCKED] N.M: Description - reason
		const taskMatch = trimmed.match(
			/^-\s*\[([^\]]+)\]\s+(\d+\.\d+):\s*(.+?)(?:\s*\[(\w+)\])?(?:\s*-\s*(.+))?$/i,
		);
		if (taskMatch && currentPhase !== null) {
			const checkbox = taskMatch[1].toLowerCase();
			const taskId = taskMatch[2];
			let description = taskMatch[3].trim();
			const sizeText = taskMatch[4]?.toLowerCase() || 'small';
			let blockedReason: string | undefined;

			// Check for dependencies in description: (depends: X.Y, X.Z)
			const dependsMatch = description.match(/\s*\(depends:\s*([^)]+)\)$/i);
			const depends: string[] = [];
			if (dependsMatch) {
				const depsText = dependsMatch[1];
				depends.push(...depsText.split(',').map((d) => d.trim()));
				description = description.substring(0, dependsMatch.index).trim();
			}

			// Parse status from checkbox
			let status: Task['status'] = 'pending';
			if (checkbox === 'x') {
				status = 'completed';
			} else if (checkbox === 'blocked') {
				status = 'blocked';
				// Check if blocked reason is in the description suffix
				const blockedReasonMatch = taskMatch[5];
				if (blockedReasonMatch) {
					blockedReason = blockedReasonMatch.trim();
				}
			}

			// Parse size
			const sizeMap: Record<string, Task['size']> = {
				small: 'small',
				medium: 'medium',
				large: 'large',
			};

			const task: Task = {
				id: taskId,
				phase: currentPhase.id,
				status,
				size: sizeMap[sizeText] || 'small',
				description,
				depends,
				acceptance: undefined,
				files_touched: [],
				evidence_path: undefined,
				blocked_reason: blockedReason,
			};

			currentPhase.tasks.push(task);
		}

		// Fallback: Parse numbered list tasks (1. Description [SIZE])
		const numberedTaskMatch = trimmed.match(
			/^(\d+)\.\s+(.+?)(?:\s*\[(\w+)\])?$/,
		);
		if (numberedTaskMatch && currentPhase !== null) {
			const taskId = `${currentPhase.id}.${currentPhase.tasks.length + 1}`;
			let description = numberedTaskMatch[2].trim();
			const sizeText = numberedTaskMatch[3]?.toLowerCase() || 'small';

			// Check for dependencies in description: (depends: X.Y, X.Z)
			const dependsMatch = description.match(/\s*\(depends:\s*([^)]+)\)$/i);
			const depends: string[] = [];
			if (dependsMatch) {
				const depsText = dependsMatch[1];
				depends.push(...depsText.split(',').map((d) => d.trim()));
				description = description.substring(0, dependsMatch.index).trim();
			}

			// Parse size
			const sizeMap: Record<string, Task['size']> = {
				small: 'small',
				medium: 'medium',
				large: 'large',
			};

			const task: Task = {
				id: taskId,
				phase: currentPhase.id,
				status: 'pending',
				size: sizeMap[sizeText] || 'small',
				description,
				depends,
				acceptance: undefined,
				files_touched: [],
				evidence_path: undefined,
				blocked_reason: undefined,
			};

			currentPhase.tasks.push(task);
		}

		// Fallback: Parse checkbox tasks without N.M: prefix
		const noPrefixTaskMatch = trimmed.match(
			/^-\s*\[([^\]]+)\]\s+(?!\d+\.\d+:)(.+?)(?:\s*\[(\w+)\])?(?:\s*-\s*(.+))?$/i,
		);
		if (noPrefixTaskMatch && currentPhase !== null) {
			const checkbox = noPrefixTaskMatch[1].toLowerCase();
			const taskId = `${currentPhase.id}.${currentPhase.tasks.length + 1}`;
			let description = noPrefixTaskMatch[2].trim();
			const sizeText = noPrefixTaskMatch[3]?.toLowerCase() || 'small';
			let blockedReason: string | undefined;

			// Check for dependencies in description: (depends: X.Y, X.Z)
			const dependsMatch = description.match(/\s*\(depends:\s*([^)]+)\)$/i);
			const depends: string[] = [];
			if (dependsMatch) {
				const depsText = dependsMatch[1];
				depends.push(...depsText.split(',').map((d) => d.trim()));
				description = description.substring(0, dependsMatch.index).trim();
			}

			// Parse status from checkbox
			let status: Task['status'] = 'pending';
			if (checkbox === 'x') {
				status = 'completed';
			} else if (checkbox === 'blocked') {
				status = 'blocked';
				const blockedReasonMatch = noPrefixTaskMatch[4];
				if (blockedReasonMatch) {
					blockedReason = blockedReasonMatch.trim();
				}
			}

			// Parse size
			const sizeMap: Record<string, Task['size']> = {
				small: 'small',
				medium: 'medium',
				large: 'large',
			};

			const task: Task = {
				id: taskId,
				phase: currentPhase.id,
				status,
				size: sizeMap[sizeText] || 'small',
				description,
				depends,
				acceptance: undefined,
				files_touched: [],
				evidence_path: undefined,
				blocked_reason: blockedReason,
			};

			currentPhase.tasks.push(task);
		}
	}

	// Add final phase
	if (currentPhase !== null) {
		phases.push(currentPhase);
	}

	// Determine migration status
	let migrationStatus: Plan['migration_status'] = 'migrated';
	if (phases.length === 0) {
		// Zero phases parsed - migration failed
		criticalWarn(
			`migrateLegacyPlan: 0 phases parsed from ${lines.length} lines. First 3 lines: ${lines.slice(0, 3).join(' | ')}`,
		);
		migrationStatus = 'migration_failed';
		phases.push({
			id: 1,
			name: 'Migration Failed',
			status: 'blocked',
			tasks: [
				{
					id: '1.1',
					phase: 1,
					status: 'blocked',
					size: 'large',
					description: 'Review and restructure plan manually',
					depends: [],
					files_touched: [],
					blocked_reason: 'Legacy plan could not be parsed automatically',
				},
			],
		});
	}

	// Sort phases by ID
	phases.sort((a, b) => a.id - b.id);

	const plan: Plan = {
		schema_version: '1.0.0',
		title,
		swarm,
		current_phase: currentPhaseNum,
		phases,
		migration_status: migrationStatus,
	};

	return plan;
}
