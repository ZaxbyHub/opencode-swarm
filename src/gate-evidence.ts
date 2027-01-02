/**
 * Gate Evidence Store
 *
 * Durable, task-scoped evidence for QA gate completion.
 * Evidence is recorded on disk (.swarm/evidence/{taskId}.json) by the
 * delegation-gate toolAfter hook and read by checkReviewerGate at
 * update_task_status(completed) time.
 *
 * Evidence files survive session restarts (unlike in-memory state).
 * The plugin hooks and tools are the intended writers. This is not enforced
 * against agents: file-authority does not reserve .swarm/evidence/ for them,
 * so any agent role not blocked from .swarm/ can also write there.
 *
 * Workflow events (TaskWorkflowTransitionEvent) include
 * `stage_b_route_reconciled` (issue #4229): the completion path's lock-scoped
 * reconciliation of a durable `reviewer_run` that already holds every
 * required gate once the review route is complete. It admits only
 * reviewer_run -> tests_run and persists as outcome `stage_b_completed`.
 * Real gates are append-only. The accepted-mutation boundary may retire only
 * the legacy receipt-less repair marker from issue #2525.
 *
 * Threat boundary: this store provides atomic, path-contained durability and
 * auditability for cooperative same-user agents. It is not tamper-proof
 * authorization against a process with arbitrary same-user workspace access;
 * that requires a protected trust root outside the project workspace.
 */

import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from 'node:fs';
import { appendFile, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import {
	readAuthenticatedFiles,
	removeAuthenticatedHead,
	taskEvidenceBinding,
	taskEvidencePairPaths,
	writeAuthenticatedFiles,
} from './evidence/authenticated-file.js';
import {
	atomicWriteFile,
	taskEvidencePath,
	withTaskEvidenceLock,
} from './evidence/task-file.js';
import { appendTaskGateRequirementsReceiptIfNeeded } from './evidence/task-gate-requirements.js';
import { validateSwarmPath } from './hooks/utils.js';
import { derivePlanId, derivePlanIdentityHash } from './plan/utils.js';
import type { ReviewRouteEvidence } from './review/routing-enforcement.js';
import { redactEvidenceDeep } from './security/evidence-redaction.js';
import type { TaskWorkflowState } from './state';
import { telemetry } from './telemetry.js';
import { log } from './utils/logger.js';
import { assertStrictTaskId, isStrictTaskId } from './validation/task-id';
import { readWorkflowWalFileSync } from './workflow/workflow-wal-file.js';

/**
 * Durable repair fence for an unrepaired route-receipt split (PR 3919 B-002).
 * The marker is a sibling of the evidence file with a non-`.json` suffix, so
 * evidence-directory scanners never parse it as evidence. While it exists,
 * every evidence transaction for the task is refused, in this process or after
 * a restart, until an operator clears it with an audit note.
 */
export class TaskEvidenceRepairPendingError extends Error {
	readonly taskId: string;

	constructor(taskId: string) {
		super(
			`TASK_EVIDENCE_REPAIR_PENDING: task ${taskId} has an unrepaired route-receipt split; clear it with clearTaskEvidenceRepairMarker after audit`,
		);
		this.name = 'TaskEvidenceRepairPendingError';
		this.taskId = taskId;
	}
}

function repairMarkerPathFor(
	resolvedEvidenceDir: string,
	taskId: string,
): string {
	return path.join(resolvedEvidenceDir, `${taskId}.receipt-repair-pending`);
}

/**
 * Raw evidence bytes for the unchanged-file proof. Only a confirmed ENOENT is
 * "absent" (null); every other read failure is unverifiable (undefined), so it
 * can never prove the file unchanged (PR 3919 F-002).
 */
function readEvidenceBytesSync(
	evidencePath: string,
): string | null | undefined {
	try {
		return readFileSync(evidencePath, 'utf8');
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT'
			? null
			: undefined;
	}
}

/**
 * Operator repair: clears the fence after the split has been audited. The note
 * is required and appended to a sibling audit log, so a clear is never silent.
 * Returns false when no marker existed.
 */
export async function clearTaskEvidenceRepairMarker(
	directory: string,
	taskId: string,
	auditNote: string,
): Promise<boolean> {
	assertValidTaskId(taskId);
	if (auditNote.trim() === '') {
		throw new Error(
			'clearTaskEvidenceRepairMarker requires a non-empty audit note',
		);
	}
	// Serialized with evidence transactions: no writer can slip in between the
	// audit record and the fence removal (PR 3919 B-005).
	return withTaskEvidenceLock(directory, taskId, 'repair-clear', async () => {
		const resolvedEvidenceDir = getEvidenceDir(directory);
		const markerPath = repairMarkerPathFor(resolvedEvidenceDir, taskId);
		if (!existsSync(markerPath)) return false;
		// Audit first: if the append fails, the fence stays in place.
		await appendFile(
			path.join(resolvedEvidenceDir, `${taskId}.receipt-repair-audit.log`),
			`${JSON.stringify({ at: new Date().toISOString(), auditNote })}\n`,
		);
		await unlink(markerPath);
		return true;
	});
}

/**
 * Drops the write-ahead fence once the publication is settled either way.
 * Never throws: the caller already has a settled outcome, and a marker that
 * cannot be removed keeps refusing transactions, which is the fail-closed result.
 */
async function removeRepairMarkerBestEffort(markerPath: string): Promise<void> {
	await unlink(markerPath).catch(() => undefined);
}

/**
 * Compensating a failed route-receipt append could not restore the prior
 * workflow evidence. The durable evidence may now be advanced without its
 * receipt, so both causes are kept and callers must NOT roll back the live
 * route reservation: the split stays fail-closed until it is repaired.
 */
export class TaskEvidenceReceiptRollbackError extends Error {
	readonly appendError: unknown;
	readonly rollbackError: unknown;

	constructor(appendError: unknown, rollbackError: unknown) {
		super(
			'TASK_EVIDENCE_RECEIPT_ROLLBACK_FAILED: workflow evidence may be advanced without its route receipt',
			{ cause: appendError },
		);
		this.name = 'TaskEvidenceReceiptRollbackError';
		this.appendError = appendError;
		this.rollbackError = rollbackError;
	}
}

export function isTaskEvidenceReceiptRollbackFailure(
	error: unknown,
): error is TaskEvidenceReceiptRollbackError {
	return error instanceof TaskEvidenceReceiptRollbackError;
}

/**
 * #4240: the task evidence file is an authenticated pair (flat + chain) with a
 * hive-resident head. Compensating a failed route-receipt append must restore
 * or remove the WHOLE pair through the authenticated boundary — otherwise the
 * fail-closed reader quarantines the leftover member (a head that no longer
 * matches the surviving bytes). These defaults re-publish / delete the pair;
 * the seams stay injectable for the PR 3919 fence tests.
 */
interface EvidenceRestoreContext {
	directory: string;
	taskId: string;
	flat: Buffer;
	chain: Buffer | null;
}
interface EvidenceRemoveContext {
	directory: string;
	taskId: string;
}

async function restoreEvidencePair(ctx: EvidenceRestoreContext): Promise<void> {
	const pairPaths = taskEvidencePairPaths(ctx.taskId);
	await writeAuthenticatedFiles(
		taskEvidenceBinding(ctx.directory, ctx.taskId),
		[
			{ path: pairPaths[0]!, bytes: ctx.flat },
			{ path: pairPaths[1]!, bytes: ctx.chain },
		],
	);
}

async function removeEvidencePair(ctx: EvidenceRemoveContext): Promise<void> {
	const pairPaths = taskEvidencePairPaths(ctx.taskId);
	removeAuthenticatedHead(taskEvidenceBinding(ctx.directory, ctx.taskId));
	// taskEvidencePairPaths yields workspace-RELATIVE paths; resolve against the
	// project root or the unlink would miss the real members.
	await unlink(path.join(ctx.directory, pairPaths[0]!)).catch(() => undefined);
	await unlink(path.join(ctx.directory, pairPaths[1]!)).catch(() => undefined);
}

export const _internals = {
	appendTaskGateRequirementsReceiptIfNeeded,
	/** Test seam: the compensating restore after a failed receipt append. */
	restoreEvidenceFile: restoreEvidencePair,
	/** Test seam: the write-ahead PREPARED fence, written before evidence changes. */
	writePreparedMarker: atomicWriteFile,
	/** Test seam: the compensating unlink of a newly created evidence file. */
	removeEvidenceFile: removeEvidencePair,
};

export interface GateEvidence {
	sessionId: string;
	timestamp: string;
	agent: string;
}

export const TASK_WORKFLOW_SCHEMA_MARKER = 'exact-task-v1' as const;

const TASK_WORKFLOW_STATES = [
	'idle',
	'coder_delegated',
	'pre_check_passed',
	'reviewer_run',
	'tests_run',
	'rework_required',
	'complete',
	'blocked',
	'closed',
] as const satisfies ReadonlyArray<TaskWorkflowState>;

const TASK_WORKFLOW_OUTCOMES = [
	'none',
	'dispatch_attempted',
	'dispatch_no_mutation',
	'accepted_mutation',
	'accepted_mutation_failed',
	'stage_a_passed',
	'stage_a_failed',
	'stage_b_completed',
	'stage_b_failed',
	'gate_recorded',
	'task_completed',
	'task_blocked',
	'task_closed',
	'repair_idle',
	'external_evidence_attested',
	'external_evidence_revoked',
] as const;

export type TaskWorkflowTransitionOutcome =
	(typeof TASK_WORKFLOW_OUTCOMES)[number];

/** One charge of the content retry budget (issue #4233 AC5). */
export interface TaskRetryProvenanceEntry {
	/** The charging transition's outcome (getEventOutcome). */
	outcome: TaskWorkflowTransitionOutcome;
	/** The charging event's transitionId; null when the event carried none. */
	transitionId: string | null;
	/** retryCount after this charge (1-based, capped at 3). */
	count: number;
}

/** Newest retry provenance entries kept per task (issue #4233 AC5). */
export const RETRY_PROVENANCE_LIMIT = 64;
/** Newest settled transition keys kept per task (issue #4233 AC3). */
export const SETTLED_TRANSITION_KEYS_LIMIT = 64;
export const SETTLED_CODER_DISPATCH_LIMIT = 64;
/** Newest superseded coder dispatch ids kept per task (issue #4202 AC1). */
export const SUPERSEDED_CODER_DISPATCH_LIMIT = 32;
/** Error code of the reducer's superseded-round refusal (issue #4202). */
export const TASK_WORKFLOW_ROUND_SUPERSEDED = 'TASK_WORKFLOW_ROUND_SUPERSEDED';

/** True when `error` is the reducer's superseded-round refusal. */
export function isTaskWorkflowRoundSupersededError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message.startsWith(`${TASK_WORKFLOW_ROUND_SUPERSEDED}:`);
}

export interface TaskWorkflowMetadata {
	schema: typeof TASK_WORKFLOW_SCHEMA_MARKER;
	generation: number;
	state: TaskWorkflowState;
	retryCount: number;
	retryHistory: TaskWorkflowTransitionOutcome[];
	/** Stable circuit-breaker cycle across accepted repair mutations. */
	retryEpoch: number;
	/**
	 * Consecutive infra-exempt no-mutation rounds (provider/network transient
	 * dispatch failures that did not consume `retryCount`). Optional and
	 * absent when 0: older readers strip the unknown key (zod default object
	 * strip) and older evidence parses with it absent. Bounded by
	 * {@link INFRA_EXEMPT_ROUND_LIMIT}; reset by any other transition except
	 * `dispatch_attempted`.
	 */
	infraExemptStreak?: number;
	lastOutcome: TaskWorkflowTransitionOutcome;
	lastTransitionId: string | null;
	/**
	 * The coder round that is dispatched and not yet settled (issue #4170):
	 * the transition id of the last coder `dispatch_attempted` that carried
	 * one. Cleared by a settlement of THIS round (`dispatch_no_mutation`,
	 * `accepted_mutation` whose resolved call equals it, issue #4202 AC4; a
	 * settlement whose call cannot be resolved keeps the pre-#4202 clear), by
	 * `repair_idle` and by the terminal transitions; an id-less coder dispatch
	 * also clears it (a new round supersedes the old one even when its id is
	 * unknown). Every other event, including a non-coder `dispatch_attempted`
	 * and a settlement of a different call, carries it unchanged.
	 *
	 * Tracked explicitly because the tail cannot answer "which coder dispatch
	 * is open": `lastTransitionId` is carried forward by id-less events, so a
	 * verifier dispatch after a settled coder call rebuilds a
	 * `dispatch_attempted` tail that still names the settled call. Absent on
	 * evidence written before this field existed, which reads as "no open
	 * dispatch" (the pre-#4170 refusal); an older reader strips the key.
	 */
	openCoderDispatchId?: string;
	/**
	 * Durable per-charge audit of the content retry budget (issue #4233 AC5):
	 * one entry per application of a charging arm (stage_a_failed,
	 * stage_b_failed, a counted dispatch_no_mutation, accepted_mutation with
	 * settlementFailed), in charge order. `count` is retryCount after the
	 * charge (an attempt at the cap still records 3); an id-less charge records
	 * `transitionId: null`. Unlike retryHistory it is not capped at 3 and is
	 * retained by `repair_idle` and the terminal arms; bounded to the newest
	 * {@link RETRY_PROVENANCE_LIMIT} entries. Absent until the first charge.
	 */
	retryProvenance?: TaskRetryProvenanceEntry[];
	/**
	 * `<transitionId>#<outcome>` for every transition with a non-empty id that
	 * reached a settlement or charge arm (issue #4233 AC3), including uncharged
	 * infra-exempt rounds. A replay whose exact key is present is a duplicate
	 * no-op even after a later event rewrote the tail. Retained like
	 * retryProvenance; bounded to the newest {@link SETTLED_TRANSITION_KEYS_LIMIT}.
	 */
	settledTransitionKeys?: string[];
	/**
	 * Coder dispatch ids that a newer coder dispatch replaced as the open
	 * round (issue #4202 AC1); read by the reducer's settlement admission
	 * check. Retained like retryProvenance; bounded to the newest
	 * {@link SUPERSEDED_CODER_DISPATCH_LIMIT} ids.
	 */
	supersededCoderDispatchIds?: string[];
	/** Coder calls settled without a mutation in this workflow generation. */
	settledCoderDispatchIds?: string[];
	/** Older same-generation settlements are outside the bounded identity list. */
	settledCoderDispatchIdsEvicted?: true;
	updatedAt: string;
	/**
	 * True when this task reached `complete` via a QA-exempt forced completion
	 * (`/swarm close` reconciling a task that plan.json already marked completed but
	 * for which no authoritative workflow evidence existed) rather than by passing
	 * the normal Stage B gates.
	 *
	 * Without this the durable evidence file is byte-identical for a genuinely
	 * QA'd completion and a forced one, so no consumer can tell them apart. Absent
	 * on evidence written before this field existed, which reads as "not forced" —
	 * the same answer those files would have given anyway.
	 */
	forcedCompletion?: boolean;
	/**
	 * True when this task's current generation entered `pre_check_passed` via the
	 * architect-supervised `recover_rework_task` escape hatch (issue #2755) rather
	 * than the mechanical pre_check_batch recorder.
	 *
	 * Same rationale as `forcedCompletion`: the reducer consumes the event-scoped
	 * `supervisedRecovery` flag transiently, so without a persisted marker the
	 * evidence file becomes byte-identical to a mechanically-earned Stage A pass
	 * as soon as the next transition overwrites `lastTransitionId`. Preserved
	 * across subsequent transitions in the same generation, cleared by
	 * `repair_idle` (which opens a new generation for genuinely new work).
	 */
	supervisedRecovery?: boolean;
	/**
	 * True when this task's current generation entered `pre_check_passed`
	 * through a settlement-backed Stage A recovery (issue #2828) — the
	 * deterministic `/swarm recover` settlement-wedge repair or the audited
	 * `recover_stage_a_task` architect tool — rather than the mechanical
	 * pre_check_batch recorder.
	 *
	 * Same durability contract as `supervisedRecovery`: the reducer consumes
	 * the event-scoped flag transiently, so without a persisted marker the
	 * evidence file becomes byte-identical to a mechanically-earned Stage A
	 * pass as soon as the next transition overwrites `lastTransitionId`.
	 * Preserved across subsequent transitions in the same generation, cleared
	 * by `repair_idle` and by `accepted_mutation`'s generation rotation (a new
	 * generation invalidates the recovery mode). One flag serves both entry
	 * modes because the durable predicate (COMMITTED accepted settlement +
	 * green post-settlement pre-check) is identical; provenance between them
	 * rides the `stage_a_repair` audit event's `via` field.
	 */
	settlementRecovery?: boolean;
	/**
	 * Exact proof that the generation-0 coder settlement declared no files and
	 * observed no mutation. This is deliberately separate from retry history and
	 * lastOutcome so it cannot be overwritten by a later advisory transition.
	 */
	noMutationSettlement?: {
		generation: 0;
		transitionId: string;
		declaredFiles: string[];
	};
	/**
	 * Pinned external evidence bundle (issue #3422): the read-only git proof
	 * for a task declared `evidence_class: 'external_git'`, attested while the
	 * workflow is idle and preserved through the terminal task_completed write
	 * so a duplicate completion can re-validate the same current proof. Cleared
	 * by a new coder attribution window (dispatch_attempted /
	 * dispatch_no_mutation / accepted_mutation), by repair_idle's fresh
	 * generation, and by the declaration-change revoke; terminal states are
	 * never revoked (06-critic-review.md R4F1).
	 */
	externalEvidence?: ExternalEvidenceBundle;
}

export interface TaskWorkflowSnapshot extends TaskWorkflowMetadata {
	authoritative: boolean;
}

export interface TaskEvidence {
	taskId: string;
	required_gates: string[];
	gates: Record<string, GateEvidence>;
	turbo?: boolean;
	requirements_state?: 'known' | 'unknown';
	/** Durable proof that the coder dispatch was classified as exact Markdown-only. */
	test_engineer_exempt?: boolean;
	planId?: string;
	planIdentityHash?: string;
	/** Exact-task workflow metadata. Missing on legacy evidence written before #2098. */
	workflow?: TaskWorkflowMetadata;
	/** Immutable source identity for an idempotent fail-closed evidence repair. */
	repair_provenance?: {
		source_sha256: string | null;
		source_generation: number | null;
		requirements_receipt_hash: string | null;
	};
	/**
	 * Recorded TODO-gate scan for this task (issue #2581): the high-priority
	 * (FIXME/HACK/XXX) count from the most recent `todo_extract` run that named
	 * this task. Consumed by `check_gate_status` and the phase-complete
	 * `todo_gate` gate against the `todo_gate` config. Absent when no producer
	 * ran — consumers must treat absence as "no evidence", never as a failure.
	 */
	todo_scan?: TodoScanEvidence;
}

/** Shape of the `todo_scan` evidence field read by `check_gate_status`. */
export interface TodoScanEvidence {
	priority: string;
	count: number;
	details?: string[];
	recorded_at?: string;
}

export interface ApplicableGateSet {
	requiredGates: string[];
	satisfiedGates: string[];
	missingGates: string[];
	readOnlyNoMutation: boolean;
}

const MAX_PLAN_SCOPE_INSPECTION_BYTES = 4 * 1024 * 1024;

/**
 * Read the current task scope for a completion-time guard. A generation-0
 * no-mutation settlement is meaningful only while the current task still has
 * an empty scope. If the plan cannot be read, parsed, or identifies the task
 * ambiguously, return null so callers fail closed rather than trusting stale
 * proof.
 */
export function readCurrentTaskDeclaredFiles(
	directory: string,
	taskId: string,
): string[] | null {
	try {
		const planPath = validateSwarmPath(directory, 'plan.json');
		const stat = statSync(planPath);
		if (!stat.isFile() || stat.size > MAX_PLAN_SCOPE_INSPECTION_BYTES) {
			return null;
		}
		const parsed = JSON.parse(readFileSync(planPath, 'utf8')) as {
			phases?: unknown;
		};
		if (!Array.isArray(parsed.phases)) return null;
		let declaredFiles: string[] | null = null;
		for (const phase of parsed.phases) {
			if (!phase || typeof phase !== 'object') return null;
			const tasks = (phase as { tasks?: unknown }).tasks;
			if (!Array.isArray(tasks)) return null;
			for (const task of tasks) {
				if (!task || typeof task !== 'object') return null;
				const record = task as {
					id?: unknown;
					files_touched?: unknown;
				};
				if (record.id !== taskId) continue;
				if (
					!Array.isArray(record.files_touched) ||
					!record.files_touched.every(
						(file): file is string => typeof file === 'string',
					)
				) {
					return null;
				}
				if (declaredFiles !== null) return null;
				declaredFiles = [...record.files_touched];
			}
		}
		return declaredFiles;
	} catch {
		return null;
	}
}

/**
 * Legacy internal marker written by receipt-less gate-evidence repair before
 * issue #2525. It is read only for recovery and must never be emitted as a
 * real required gate.
 */
export const TASK_GATE_REQUIREMENTS_RECONSTRUCTION_SENTINEL =
	'requirements_reconstruction';

/**
 * Fence ordinary evidence writers while a terminal or repair plan/evidence
 * transaction is PREPARED. Only the owning WAL transition may proceed.
 */
export function assertTaskEvidenceWriteAllowed(
	directory: string,
	taskId: string,
	event?: TaskWorkflowTransitionEvent,
): void {
	assertValidTaskId(taskId);
	// Every flat-evidence writer (transaction, council writer, repair) passes
	// through here under the evidence lock, so the split-receipt fence is
	// enforced once for all of them (PR 3919 council bypass).
	if (existsSync(repairMarkerPathFor(getEvidenceDir(directory), taskId))) {
		throw new TaskEvidenceRepairPendingError(taskId);
	}
	const coderWalPath = validateSwarmPath(
		directory,
		`coder-settlements/${taskId}.json`,
	);
	const coderWal = readWorkflowWalFileSync(
		'coder-settlement',
		coderWalPath,
		taskId,
	);
	if (
		(coderWal?.state === 'DISPATCHED' || coderWal?.state === 'PREPARED') &&
		!(
			event != null &&
			event.transitionId === coderWal.transitionId &&
			(event.type === 'dispatch_attempted' ||
				event.type === 'dispatch_no_mutation' ||
				event.type === 'accepted_mutation')
		)
	) {
		throw new Error(
			`CODER_SETTLEMENT_IN_PROGRESS: transition ${String(coderWal.transitionId)} owns evidence for task ${taskId}. Wait for the owning transition to settle or run /swarm recover ${taskId} (or /swarm reset-session), then retry; do not remove the WAL by hand.`,
		);
	}

	const terminalWalPath = validateSwarmPath(
		directory,
		`task-terminals/${taskId}.json`,
	);
	const terminalWal = readWorkflowWalFileSync(
		'task-terminal',
		terminalWalPath,
		taskId,
	);
	if (terminalWal?.state === 'PREPARED') {
		const matchingTerminalEvent =
			event != null &&
			event.transitionId === terminalWal.transitionId &&
			((event.type === 'task_completed' &&
				terminalWal.newPlanStatus === 'completed') ||
				(event.type === 'task_blocked' &&
					terminalWal.newPlanStatus === 'blocked') ||
				(event.type === 'task_closed' &&
					terminalWal.newPlanStatus === 'closed'));
		if (!matchingTerminalEvent) {
			throw new Error(
				`TASK_TERMINAL_PREPARED: transition ${String(terminalWal.transitionId)} owns evidence for task ${taskId}`,
			);
		}
	}

	const repairWalPath = validateSwarmPath(
		directory,
		`task-repairs/${taskId}.json`,
	);
	const repairWal = readWorkflowWalFileSync(
		'task-repair',
		repairWalPath,
		taskId,
	);
	if (
		repairWal?.state === 'PREPARED' &&
		!(
			event?.type === 'repair_idle' &&
			event.transitionId === repairWal.transitionId
		)
	) {
		throw new Error(
			`TASK_REPAIR_PREPARED: transition ${String(repairWal.transitionId)} owns evidence for task ${taskId}`,
		);
	}
}

export type TaskWorkflowTransitionEvent =
	| {
			type: 'dispatch_attempted';
			agentType?: string;
			context?: GateDerivationContext;
			turbo?: boolean;
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			type: 'dispatch_no_mutation';
			agentType?: string;
			context?: GateDerivationContext;
			turbo?: boolean;
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			type: 'accepted_mutation';
			agentType?: string;
			context?: GateDerivationContext;
			turbo?: boolean;
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			type: 'stage_a_passed';
			/**
			 * Architect-supervised recovery only (issue #2755): the recover_rework_task
			 * tool sets this to admit stage_a_passed from rework_required when the
			 * Stage B verdict did not require a code change. Mechanical emitters
			 * (the guardrails recorder, stage-a-repair) never set it, so they still
			 * fail closed with TASK_WORKFLOW_CODER_MUTATION_REQUIRED from that state.
			 */
			supervisedRecovery?: boolean;
			/**
			 * Settlement-backed recovery only (issue #2828): the settlement-wedge
			 * repair paths (`/swarm recover`'s settlement scan and the
			 * recover_stage_a_task tool) set this to admit stage_a_passed from
			 * `idle`/`blocked` when a COMMITTED accepted coder settlement plus
			 * green post-settlement pre-check proof justify re-recording Stage A.
			 * Every other emitter leaves it unset and still fails closed.
			 */
			settlementRecovery?: boolean;
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			type: 'stage_a_failed';
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			type: 'stage_b_completed';
			gate: 'reviewer' | 'test_engineer';
			sessionId: string;
			/** Exact v1 route tuple persisted with durable gate requirements evidence. */
			routeBinding?: ReviewRouteEvidence;
			/**
			 * The v1 route predicate evaluated over this completion's prospective
			 * tuple set. When false, retain the sequential intermediate state even
			 * though the role-level gate summary is now present; only true permits
			 * the durable Stage-B transition to tests_run.
			 */
			routeComplete?: boolean;
			turbo?: boolean;
			ensureDefaultStageB?: boolean;
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			type: 'stage_b_failed';
			gate: 'reviewer' | 'test_engineer';
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			/**
			 * Issue #4229: the deferred completion of Stage B. A Stage-B verdict
			 * reduced while the route was incomplete leaves durable `reviewer_run`
			 * holding every required gate, and no later event re-reduces it once
			 * the route completes. The completion path (update-task-status.ts
			 * reconcileStageBRouteResidue) emits this event only after re-
			 * evaluating the route under the evidence lock; the reducer admits
			 * only reviewer_run -> tests_run with every required gate present and
			 * a Stage-B gate in the required set. It never changes gates. The
			 * event type is never persisted: getEventOutcome maps it to the
			 * EXISTING outcome 'stage_b_completed', so TASK_WORKFLOW_OUTCOMES is
			 * unchanged and pre-fix readers parse the result (rollback-safe).
			 * Producers pass a unique transitionId
			 * `stage-b-route-reconcile:<taskId>:<generation>:<ms>`.
			 */
			type: 'stage_b_route_reconciled';
			expectedGeneration: number;
			transitionId: string;
	  }
	| {
			type: 'gate_recorded';
			gate: string;
			sessionId: string;
			turbo?: boolean;
			expectedGeneration?: number;
			transitionId?: string;
	  }
	| {
			type: 'task_completed';
			/** Locked plan phase explicitly declares that reviewer QA is not required. */
			qaExempt?: boolean;
			/** Durable, non-forced completion of a trusted empty-scope settlement. */
			readOnlyNoMutation?: boolean;
			/**
			 * Issue #3422: the caller proved the external bundle current via
			 * externalProofCurrent / isExternalEvidenceInitialCompletionEligible
			 * before forwarding the terminal event; the reducer still requires the
			 * durable bundle to exist and fully match before admitting it.
			 */
			externalEvidence?: boolean;
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			type: 'task_blocked';
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			type: 'task_closed';
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			type: 'repair_idle';
			expectedGeneration: number;
			transitionId?: string;
			/**
			 * #4164: operator opt-in (update_task_status force repair
			 * `retain_stage_b_verdicts: true`) to keep the reviewer/
			 * test_engineer/critic receipts across the reopen. Absent/false is
			 * the full workflow-gate clear (clearWorkflowGateProof).
			 */
			retainStageBVerdicts?: boolean;
	  }
	| {
			/**
			 * Issue #3422: pin the attest producer's validated read-only git bundle
			 * as durable workflow metadata. State-preserving (the gate_recorded
			 * precedent) and admitted from idle only — an external task never
			 * enters the coder QA lifecycle.
			 */
			type: 'external_evidence_attested';
			bundle: ExternalEvidenceBundle;
			expectedGeneration: number;
			transitionId?: string;
	  }
	| {
			/**
			 * Issue #3422: the plan declaration changed under a nonterminal task, so
			 * the pinned bundle no longer describes the declared work. Terminal
			 * states are never revoked (06-critic-review.md R4F1).
			 */
			type: 'external_evidence_revoked';
			reason: 'declaration_changed';
			expectedGeneration: number;
			transitionId?: string;
	  };

export interface TaskEvidenceTransaction {
	taskId: string;
	read(): TaskEvidence | null;
	transition(event: TaskWorkflowTransitionEvent): Promise<TaskEvidence>;
	/**
	 * Same as `transition`, plus whether the reducer treated the event as a
	 * duplicate no-op (the durable evidence already recorded this exact
	 * transitionId + outcome, so nothing changed). Optional for backward
	 * compatibility with older transaction implementations; callers of the
	 * plain `transition` cannot distinguish a fresh write from a duplicate.
	 */
	transitionWithStatus?(
		event: TaskWorkflowTransitionEvent,
	): Promise<{ evidence: TaskEvidence; duplicated: boolean }>;
	/**
	 * Supplementary no-event write: persists `nextEvidence` (zod-validated,
	 * atomic) without a workflow transition. Fails closed through the same
	 * WAL fence as transitions (`assertTaskEvidenceWriteAllowed` with no
	 * event) so a producer cannot clobber an in-flight coder settlement or
	 * terminal commit. Optional for backward compatibility with older
	 * transaction implementations.
	 */
	save?(nextEvidence: TaskEvidence): Promise<TaskEvidence>;
}

const GateEvidenceSchema = z
	.object({
		sessionId: z.string(),
		timestamp: z.string(),
		agent: z.string(),
	})
	.passthrough(); // preserve council-specific extras (verdict, vetoedBy, etc.)

/**
 * Durable external-evidence bundle (issue #3422): the pinned read-only git
 * proof for a task whose deliverable is verified outside the coder QA
 * lifecycle. The attest producer validates the bundle (digest recompute, all
 * anchors matched, bounds) before publishing it through the
 * `external_evidence_attested` transition; this schema is the persistence
 * boundary that refuses anything malformed after the fact.
 */
export const ExternalEvidenceBundleSchema = z.object({
	class: z.literal('external_git'),
	transitionId: z.string().min(1).max(512),
	declarationDigest: z.string().regex(/^[a-f0-9]{64}$/),
	anchors: z
		.array(
			z.object({
				command: z.string().min(1).max(400),
				expect: z.string().max(4096).optional(),
				expect_prefix: z.string().min(1).max(4096).optional(),
				matched: z.boolean(),
				exit_code: z.number().int(),
				stdout: z.string().max(4096),
			}),
		)
		.min(1)
		.max(16)
		// Issue #3432 review PRR-008: persisted bundles are non-vacuous —
		// every recorded anchor carried an expectation (an anchor with none
		// would attest anything), mirroring the plan-declaration schema.
		.superRefine((anchors, ctx) => {
			anchors.forEach((anchor, index) => {
				if (anchor.expect === undefined && anchor.expect_prefix === undefined) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: `anchor ${index} must carry expect and/or a non-empty expect_prefix`,
						path: [index],
					});
				}
			});
		}),
	attestedAt: z.string().min(1),
});
export type ExternalEvidenceBundle = z.infer<
	typeof ExternalEvidenceBundleSchema
>;

const TaskWorkflowMetadataSchema = z.object({
	schema: z.literal(TASK_WORKFLOW_SCHEMA_MARKER),
	generation: z.number().int().min(0),
	state: z.enum(TASK_WORKFLOW_STATES),
	retryCount: z.number().int().min(0).default(0),
	retryHistory: z.array(z.enum(TASK_WORKFLOW_OUTCOMES)).max(3).default([]),
	retryEpoch: z.number().int().min(0).default(0),
	infraExemptStreak: z.number().int().min(0).optional(),
	lastOutcome: z.enum(TASK_WORKFLOW_OUTCOMES).default('none'),
	lastTransitionId: z.string().min(1).nullable().optional().default(null),
	openCoderDispatchId: z.string().min(1).optional(),
	retryProvenance: z
		.array(
			z.object({
				outcome: z.enum(TASK_WORKFLOW_OUTCOMES),
				transitionId: z.string().min(1).nullable(),
				count: z.number().int().min(0),
			}),
		)
		.max(RETRY_PROVENANCE_LIMIT)
		.optional(),
	settledTransitionKeys: z
		.array(z.string().min(1))
		.max(SETTLED_TRANSITION_KEYS_LIMIT)
		.optional(),
	supersededCoderDispatchIds: z
		.array(z.string().min(1))
		.max(SUPERSEDED_CODER_DISPATCH_LIMIT)
		.optional(),
	settledCoderDispatchIds: z
		.array(z.string().min(1).max(512))
		.max(SETTLED_CODER_DISPATCH_LIMIT)
		.optional(),
	settledCoderDispatchIdsEvicted: z.literal(true).optional(),
	updatedAt: z.string(),
	forcedCompletion: z.boolean().optional(),
	supervisedRecovery: z.boolean().optional(),
	settlementRecovery: z.boolean().optional(),
	noMutationSettlement: z
		.object({
			generation: z.literal(0),
			transitionId: z.string().min(1).max(512),
			declaredFiles: z.array(z.string()).length(0),
		})
		.optional(),
	externalEvidence: ExternalEvidenceBundleSchema.optional(),
});

const TaskEvidenceSchema = z.object({
	taskId: z.string(),
	required_gates: z.array(z.string()).default([]),
	gates: z.record(z.string(), GateEvidenceSchema),
	turbo: z.boolean().optional(),
	requirements_state: z.enum(['known', 'unknown']).optional(),
	test_engineer_exempt: z.boolean().optional(),
	planId: z.string().optional(),
	planIdentityHash: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	workflow: TaskWorkflowMetadataSchema.optional(),
	repair_provenance: z
		.object({
			source_sha256: z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.nullable(),
			source_generation: z.number().int().min(0).nullable(),
			requirements_receipt_hash: z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.nullable(),
		})
		.optional(),
	todo_scan: z
		.object({
			priority: z.string(),
			count: z.number().int().min(0),
			details: z.array(z.string()).max(200).optional(),
			recorded_at: z.string().optional(),
		})
		.optional(),
});

export function parseTaskEvidence(
	raw: string,
	expectedTaskId: string,
): TaskEvidence {
	const parsed = TaskEvidenceSchema.parse(JSON.parse(raw));
	if (parsed.taskId !== expectedTaskId) {
		throw new Error(
			`TASK_EVIDENCE_IDENTITY_MISMATCH: expected ${expectedTaskId}, found ${parsed.taskId}`,
		);
	}
	return parsed;
}

/**
 * Stage B wedge fix (Class E): resolve the current plan identity from
 * {directory}/.swarm/plan.json. Returns null when the plan is missing or
 * unreadable; callers must treat null as "identity unknown" and never
 * block evidence writes on it.
 */
export function resolveCurrentPlanIdentitySync(
	directory: string | undefined,
): { planId: string; planIdentityHash: string } | null {
	if (!directory) return null;
	try {
		const planPath = path.join(directory, '.swarm', 'plan.json');
		const raw = readFileSync(planPath, 'utf8');
		const plan = JSON.parse(raw) as { swarm?: unknown; title?: unknown };
		if (typeof plan.swarm !== 'string' || typeof plan.title !== 'string')
			return null;
		return {
			planId: derivePlanId(plan as { swarm: string; title: string }),
			planIdentityHash: derivePlanIdentityHash(
				plan as { swarm: string; title: string },
			),
		};
	} catch {
		return null;
	}
}

/**
 * Stage B wedge fix (Class E): true iff the evidence carries a plan-identity
 * stamp that names a DIFFERENT plan than the current one. An absent stamp
 * (legacy evidence written before stamping, or a plan.json that could not be
 * read at write time) means "unknown", never "prior campaign": only a positive
 * mismatch classifies evidence as predating the current campaign.
 */
export function evidenceStampedForDifferentPlan(
	evidence: TaskEvidence | null | undefined,
	currentPlanIdentityHash: string | null | undefined,
): boolean {
	if (evidence == null || currentPlanIdentityHash == null) return false;
	return (
		typeof evidence.planIdentityHash === 'string' &&
		evidence.planIdentityHash !== currentPlanIdentityHash
	);
}

/**
 * Plan-identity stamp to attach when persisting evidence that carries no stamp
 * of its own. A stamp asserts "this evidence belongs to the current campaign",
 * so it is only minted when that is true by construction (an explicit stamp on
 * the incoming record is always preserved as-is):
 *  - evidence that carries no recorded gates, or
 *  - evidence created now (no previous on-disk record), or
 *  - a campaign restart: a coder accepted_mutation that is not a duplicate
 *    replay. The reducer clears the workflow gate proofs there; the gates it
 *    keeps (designer, docs, explorer, sme, critic_*) were earned earlier and
 *    still count, so the restamp is a heuristic, not proof (see the fragment).
 * Evidence that otherwise carries forward previously recorded gates keeps the
 * identity those gates were earned under: a previous stamp is propagated, and
 * an unstamped legacy record stays unstamped (unknown) rather than being
 * laundered into the current campaign.
 */
function planStampForPersist(
	nextEvidence: TaskEvidence,
	previous: TaskEvidence | null,
	planIdentity: { planId: string; planIdentityHash: string } | null,
	campaignRestart: boolean,
): { planId?: string; planIdentityHash?: string } {
	if (nextEvidence.planIdentityHash !== undefined) return {};
	const carriesGates = Object.keys(nextEvidence.gates ?? {}).length > 0;
	if (carriesGates && previous != null && !campaignRestart) {
		return previous.planIdentityHash !== undefined
			? {
					...(previous.planId !== undefined ? { planId: previous.planId } : {}),
					planIdentityHash: previous.planIdentityHash,
				}
			: {};
	}
	return planIdentity
		? {
				planId: planIdentity.planId,
				planIdentityHash: planIdentity.planIdentityHash,
			}
		: {};
}
/** Max consecutive infra-exempt rounds before they count toward retryCount. */
export const INFRA_EXEMPT_ROUND_LIMIT = 3;

export const DEFAULT_REQUIRED_GATES = ['reviewer', 'test_engineer'];

export interface GateDerivationContext {
	/** Trusted pre/post workspace classification; false/absent fails closed. */
	testEngineerExempt?: boolean;
	/** The shared-root coder changed files but returned a failed/cancelled result. */
	settlementFailed?: boolean;
	/** Trusted coder-settlement declared scope. Null/missing is not proof. */
	declaredFiles?: readonly string[] | null;
	/** Internal binding set only by the coder-settlement WAL transition adapter. */
	settlementTransitionId?: string;
	/**
	 * The dispatch ended in a CLASSIFIED provider/network transient (see
	 * `isInfraTransientProviderError`), not a content verdict. SCOPE: set by
	 * the background completion observer's failed-coder booking and, on v1
	 * hosts, by the foreground delegation gate's no-mutation settle (issue
	 * #4233, through the coder-settlement WAL) — in both cases only from the
	 * HOST-authored `<task_error>` text of an `error` terminal, never from
	 * `<task_result>`/model content. Settlement-failure, stage, and
	 * cancelled/stale paths count exactly as before. The reducer honors it
	 * only on `dispatch_no_mutation` and only for the first
	 * {@link INFRA_EXEMPT_ROUND_LIMIT} consecutive rounds; the attempt is still
	 * recorded in the retry history.
	 */
	infraFailure?: boolean;
	/**
	 * The coder dispatch (`coder:<callID>`) a settlement belongs to, set by
	 * producers whose own transitionId does not name it (background
	 * `background-coder:*`, `background-coder-terminal:*`,
	 * `background-coder-reconcile:*`; issue #4202). The reducer clears
	 * `openCoderDispatchId` only when it equals this call.
	 */
	settlesCoderDispatchId?: string;
	/**
	 * Admission relied on this call being the open coder round (issue #4202
	 * AC4): the reducer re-checks it against the locked snapshot and refuses
	 * with TASK_WORKFLOW_ROUND_SUPERSEDED when the open round changed.
	 */
	requireOpenCoderDispatchId?: string;
	/**
	 * A dispatch_attempted is a no-op when this transitionId is already in
	 * settledTransitionKeys, checked under the evidence lock (issue #4202
	 * PC-11): a legacy background coder's completion that settled first opens
	 * no dead round.
	 */
	skipIfTransitionSettled?: string;
}

const DEFAULT_WORKFLOW_STATE: TaskWorkflowState = 'idle';
const WORKFLOW_STATE_RANK: Record<TaskWorkflowState, number> = {
	idle: 0,
	coder_delegated: 1,
	pre_check_passed: 2,
	reviewer_run: 3,
	tests_run: 4,
	rework_required: 5,
	blocked: 6,
	closed: 7,
	complete: 8,
};

/**
 * Canonical task-id validation helper.
 * Delegates to the shared strict validator (#452 item 2).
 * Re-exported for backward compatibility with existing callers.
 */
export function isValidTaskId(taskId: string): boolean {
	return isStrictTaskId(taskId);
}

function assertValidTaskId(taskId: string): void {
	assertStrictTaskId(taskId);
}

function createDefaultWorkflowMetadata(nowIso: string): TaskWorkflowMetadata {
	return {
		schema: TASK_WORKFLOW_SCHEMA_MARKER,
		generation: 0,
		state: DEFAULT_WORKFLOW_STATE,
		retryCount: 0,
		retryHistory: [],
		retryEpoch: 0,
		lastOutcome: 'none',
		lastTransitionId: null,
		updatedAt: nowIso,
	};
}

function getEventOutcome(
	event: TaskWorkflowTransitionEvent,
): TaskWorkflowTransitionOutcome {
	switch (event.type) {
		case 'dispatch_attempted':
			return 'dispatch_attempted';
		case 'dispatch_no_mutation':
			return 'dispatch_no_mutation';
		case 'accepted_mutation':
			return event.context?.settlementFailed === true
				? 'accepted_mutation_failed'
				: 'accepted_mutation';
		case 'stage_a_passed':
			return 'stage_a_passed';
		case 'stage_a_failed':
			return 'stage_a_failed';
		case 'stage_b_completed':
			return 'stage_b_completed';
		case 'stage_b_failed':
			return 'stage_b_failed';
		case 'stage_b_route_reconciled':
			// Issue #4229 (PC-1): the deferred completion of Stage B maps to the
			// existing outcome so the closed persisted enum stays unchanged.
			return 'stage_b_completed';
		case 'gate_recorded':
			return 'gate_recorded';
		case 'task_completed':
			return 'task_completed';
		case 'task_blocked':
			return 'task_blocked';
		case 'task_closed':
			return 'task_closed';
		case 'repair_idle':
			return 'repair_idle';
		case 'external_evidence_attested':
			return 'external_evidence_attested';
		case 'external_evidence_revoked':
			return 'external_evidence_revoked';
	}
}

function isAuthoritativeWorkflowMetadata(
	workflow: TaskEvidence['workflow'],
): workflow is TaskWorkflowMetadata {
	return workflow?.schema === TASK_WORKFLOW_SCHEMA_MARKER;
}

export function getTaskWorkflowSnapshot(
	evidence: TaskEvidence | null | undefined,
): TaskWorkflowSnapshot {
	if (isAuthoritativeWorkflowMetadata(evidence?.workflow)) {
		return { ...evidence.workflow, authoritative: true };
	}
	return {
		...createDefaultWorkflowMetadata(''),
		authoritative: false,
	};
}

function maybeExpandRequiredGates(
	existing: TaskEvidence | null,
	event: TaskWorkflowTransitionEvent,
): string[] {
	if (event.type === 'accepted_mutation') {
		const agentType = event.agentType;
		if (typeof agentType === 'string' && agentType.trim() !== '') {
			return existing
				? expandRequiredGates(
						existing.required_gates.filter(
							(gate) => gate !== TASK_GATE_REQUIREMENTS_RECONSTRUCTION_SENTINEL,
						),
						agentType,
						event.context ?? {},
					)
				: deriveRequiredGates(agentType, event.context ?? {});
		}
	}
	if (
		event.type === 'stage_b_completed' &&
		event.ensureDefaultStageB === true
	) {
		return expandRequiredGates(existing?.required_gates ?? [], 'coder', {
			testEngineerExempt: false,
		});
	}
	if (event.type === 'stage_b_completed' || event.type === 'gate_recorded') {
		return existing
			? expandRequiredGates(existing.required_gates, event.gate)
			: deriveRequiredGates(event.gate);
	}
	return existing?.required_gates ?? [];
}

function hasAllRequiredGatesPassed(
	requiredGates: string[],
	gates: Record<string, GateEvidence>,
): boolean {
	return (
		requiredGates.length > 0 &&
		requiredGates.every((gate) => gates[gate] != null)
	);
}

function shouldTreatGateAsStageB(
	gate: string,
): gate is 'reviewer' | 'test_engineer' {
	return gate === 'reviewer' || gate === 'test_engineer';
}

function clearWorkflowGateProof(
	gates: Record<string, GateEvidence>,
): Record<string, GateEvidence> {
	const retained = { ...gates };
	delete retained.pre_check;
	delete retained.reviewer;
	delete retained.test_engineer;
	delete retained.council;
	delete retained.critic;
	delete retained.critic_sounding_board;
	return retained;
}

/**
 * #4164: the narrower, OPT-IN repair_idle clear. It applies only when the
 * operator's force repair set `retain_stage_b_verdicts: true` (carried on the
 * repair_idle event as `retainStageBVerdicts`); every other repair_idle uses
 * clearWorkflowGateProof, exactly like accepted_mutation. Retention exists for
 * administrative reopens of UNCHANGED code — e.g. the documented tests_run
 * completion-gate catch-22 escape (field: 2026-12-12 task 3.6 — reviewer
 * APPROVED + TE PASS 81/81 on an untouched commit had to be re-earned after
 * the administrative reopen). It is not the default because a repair is also
 * how a task is reopened after a post-completion defect, where the old
 * approvals must not survive.
 *
 * Still cleared alongside the verdict gates:
 * - `pre_check` — the Stage-A proof is generation-scoped by its consumers:
 *   the #2828 settlement-wedge scan treats an absent pre_check as the normal
 *   post-repair_idle shape and refuses to repair an idle task whose
 *   pre_check is still present, so retaining it would mask the wedge the
 *   recovery exists for. The settlement-backed recovery re-stamps it fresh.
 * - `critic_sounding_board` — the retry escalation ladder's criticSatisfied
 *   is a bare presence check, so a retained receipt would violate its
 *   exact-generation intent.
 * - `council` — its completion barrier checks workflowGeneration anyway;
 *   keeping presence and generation in sync avoids a half-stale read.
 *
 * The mutation invariant is untouched: `accepted_mutation` still clears the
 * full set (via clearWorkflowGateProof), so genuinely new work after a reopen
 * always starts gateless. The retained Stage-B receipts cannot outlive an
 * ACCEPTED MUTATION; they carry no code digest, so out-of-band edits are not
 * detected. Nothing downstream re-validates them either: the settlement-backed
 * Stage A recovery (#2828) that leads from the reopened `idle` back into
 * Stage B is justified task-wide (a COMMITTED accepted settlement plus green
 * post-settlement scans), not bound to the reopened generation or to the code
 * the receipts verified. Choosing retention is therefore the operator's
 * assertion that the code is unchanged, and the operator is responsible for it.
 */
function clearVerdictGateProof(
	gates: Record<string, GateEvidence>,
): Record<string, GateEvidence> {
	const retained = { ...gates };
	delete retained.pre_check;
	delete retained.critic_sounding_board;
	delete retained.council;
	return retained;
}

function assertExpectedGeneration(
	snapshot: TaskWorkflowSnapshot,
	event: TaskWorkflowTransitionEvent,
): void {
	if (
		typeof event.expectedGeneration === 'number' &&
		event.expectedGeneration !== snapshot.generation
	) {
		throw new Error(
			`TASK_WORKFLOW_GENERATION_MISMATCH: expected ${event.expectedGeneration}, current ${snapshot.generation}`,
		);
	}
}

/** Events whose id-bearing application is keyed in settledTransitionKeys. */
function isKeyedSettlementEvent(event: TaskWorkflowTransitionEvent): boolean {
	return (
		event.type === 'dispatch_no_mutation' ||
		event.type === 'accepted_mutation' ||
		event.type === 'stage_a_failed' ||
		event.type === 'stage_b_failed'
	);
}

function settledTransitionKey(
	transitionId: string,
	outcome: TaskWorkflowTransitionOutcome,
): string {
	return `${transitionId}#${outcome}`;
}

/**
 * True when `transitionId` already reached a settlement or charge arm of
 * this workflow (issue #4233 AC3), whatever outcome it recorded: a replay of
 * the same completion is the same settlement, so the first recorded outcome
 * wins. Callers (stage-b ingestion, coder-settlement commit, the locked
 * skipIfTransitionSettled check) use it to ack a replay without re-applying it.
 */
export function transitionAlreadySettled(
	workflow:
		| Pick<TaskWorkflowMetadata, 'settledTransitionKeys'>
		| null
		| undefined,
	transitionId: string,
): boolean {
	if (transitionId.length === 0) return false;
	return (
		workflow?.settledTransitionKeys?.some((key) => {
			// A key without `#<outcome>` is malformed (the reducer never
			// writes one) and matches nothing.
			const separator = key.lastIndexOf('#');
			return separator >= 0 && key.slice(0, separator) === transitionId;
		}) ?? false
	);
}

/** A dispatch_attempted whose skipIfTransitionSettled id already settled. */
function isSettledDispatchSkip(
	existing: TaskEvidence,
	event: TaskWorkflowTransitionEvent,
): boolean {
	if (event.type !== 'dispatch_attempted') return false;
	const key = event.context?.skipIfTransitionSettled;
	return (
		typeof key === 'string' &&
		transitionAlreadySettled(getTaskWorkflowSnapshot(existing), key)
	);
}

function appendBounded<T>(
	existing: readonly T[] | undefined,
	value: T,
	limit: number,
): T[] {
	return [...(existing ?? []), value].slice(-limit);
}

/** Durable audit fields carried by every transition (issue #4233/#4202). */
function auditCarry(
	current: TaskWorkflowMetadata,
): Pick<
	TaskWorkflowMetadata,
	| 'retryProvenance'
	| 'settledTransitionKeys'
	| 'supersededCoderDispatchIds'
	| 'settledCoderDispatchIds'
	| 'settledCoderDispatchIdsEvicted'
> {
	return {
		...(current.retryProvenance?.length
			? { retryProvenance: current.retryProvenance }
			: {}),
		...(current.settledTransitionKeys?.length
			? { settledTransitionKeys: current.settledTransitionKeys }
			: {}),
		...(current.supersededCoderDispatchIds?.length
			? { supersededCoderDispatchIds: current.supersededCoderDispatchIds }
			: {}),
		...(current.settledCoderDispatchIds?.length
			? { settledCoderDispatchIds: current.settledCoderDispatchIds }
			: {}),
		...(current.settledCoderDispatchIdsEvicted
			? { settledCoderDispatchIdsEvicted: true as const }
			: {}),
	};
}

/** settledTransitionKeys after a settlement/charge arm applied `event`. */
function keysAfterSettlement(
	current: TaskWorkflowMetadata,
	event: TaskWorkflowTransitionEvent,
	outcome: TaskWorkflowTransitionOutcome,
): Pick<TaskWorkflowMetadata, 'settledTransitionKeys'> {
	if (typeof event.transitionId !== 'string' || event.transitionId === '') {
		return current.settledTransitionKeys?.length
			? { settledTransitionKeys: current.settledTransitionKeys }
			: {};
	}
	const key = settledTransitionKey(event.transitionId, outcome);
	if (current.settledTransitionKeys?.includes(key)) {
		return { settledTransitionKeys: current.settledTransitionKeys };
	}
	return {
		settledTransitionKeys: appendBounded(
			current.settledTransitionKeys,
			key,
			SETTLED_TRANSITION_KEYS_LIMIT,
		),
	};
}

/** retryProvenance after a charging arm set retryCount to `count`. */
function provenanceAfterCharge(
	current: TaskWorkflowMetadata,
	event: TaskWorkflowTransitionEvent,
	outcome: TaskWorkflowTransitionOutcome,
	count: number,
): Pick<TaskWorkflowMetadata, 'retryProvenance'> {
	return {
		retryProvenance: appendBounded(
			current.retryProvenance,
			{
				outcome,
				transitionId:
					typeof event.transitionId === 'string' && event.transitionId !== ''
						? event.transitionId
						: null,
				count,
			},
			RETRY_PROVENANCE_LIMIT,
		),
	};
}

/**
 * The coder dispatch a settlement belongs to (issue #4202 AC4): the
 * producer's explicit `settlesCoderDispatchId`, else a `coder:`-prefixed
 * transitionId (the foreground settlement carries its dispatch's own id),
 * else null (an unmappable id such as `coder-preflight:<callID>`).
 */
function resolveSettledCoderDispatch(
	event: Extract<
		TaskWorkflowTransitionEvent,
		{ type: 'dispatch_no_mutation' | 'accepted_mutation' }
	>,
): string | null {
	const explicit = event.context?.settlesCoderDispatchId;
	if (typeof explicit === 'string' && explicit.length > 0) return explicit;
	if (
		typeof event.transitionId === 'string' &&
		event.transitionId.startsWith('coder:')
	) {
		return event.transitionId;
	}
	return null;
}

/**
 * A completion from a superseded coder round is refused: its result is
 * never applied to the task's workflow or evidence and never charged to the
 * retry budget.
 */
function assertSettlementAdmitted(
	current: TaskWorkflowSnapshot,
	event: Extract<
		TaskWorkflowTransitionEvent,
		{ type: 'dispatch_no_mutation' | 'accepted_mutation' }
	>,
	resolvedCall: string | null,
): void {
	if (
		resolvedCall !== null &&
		current.supersededCoderDispatchIds?.includes(resolvedCall)
	) {
		throw new Error(
			`${TASK_WORKFLOW_ROUND_SUPERSEDED}: coder dispatch ${resolvedCall} was replaced by a newer coder dispatch`,
		);
	}
	const required = event.context?.requireOpenCoderDispatchId;
	if (
		typeof required === 'string' &&
		current.openCoderDispatchId !== required
	) {
		throw new Error(
			`${TASK_WORKFLOW_ROUND_SUPERSEDED}: coder dispatch ${required} is no longer the open coder round (open: ${current.openCoderDispatchId ?? 'none'})`,
		);
	}
}

/**
 * Named coder settlements with a stale launch generation still use the
 * existing generation fence. Within this generation, a settled call or
 * an unproved late call outside the bounded history cannot settle again.
 */
function isDuplicateCoderSettlement(
	current: TaskWorkflowSnapshot,
	event: TaskWorkflowTransitionEvent,
): boolean {
	if (
		event.expectedGeneration !== current.generation ||
		(event.type !== 'dispatch_no_mutation' &&
			event.type !== 'accepted_mutation')
	) {
		return false;
	}
	const dispatchId = resolveSettledCoderDispatch(event);
	if (
		dispatchId === null ||
		current.supersededCoderDispatchIds?.includes(dispatchId)
	) {
		return false;
	}
	const duplicate =
		current.settledCoderDispatchIds?.includes(dispatchId) === true ||
		(current.settledCoderDispatchIdsEvicted === true &&
			current.openCoderDispatchId !== dispatchId);
	if (duplicate) assertSettlementAdmitted(current, event, dispatchId);
	return duplicate;
}

function coderDispatchesAfterNoMutation(
	current: TaskWorkflowMetadata,
	dispatchId: string | null,
): Pick<
	TaskWorkflowMetadata,
	'settledCoderDispatchIds' | 'settledCoderDispatchIdsEvicted'
> {
	if (dispatchId === null) return {};
	if (dispatchId.length > 512) return { settledCoderDispatchIdsEvicted: true };
	return {
		settledCoderDispatchIds: appendBounded(
			current.settledCoderDispatchIds,
			dispatchId,
			SETTLED_CODER_DISPATCH_LIMIT,
		),
		...(current.settledCoderDispatchIds?.length === SETTLED_CODER_DISPATCH_LIMIT
			? { settledCoderDispatchIdsEvicted: true as const }
			: {}),
	};
}

/** The open coder round after a settlement of `resolvedCall` (issue #4202 AC4). */
function openRoundAfterSettlement(
	current: TaskWorkflowMetadata,
	resolvedCall: string | null,
): Pick<TaskWorkflowMetadata, 'openCoderDispatchId'> {
	if (!current.openCoderDispatchId) return {};
	// An unmappable settlement keeps the pre-#4202 clear.
	if (resolvedCall === null) return {};
	return current.openCoderDispatchId === resolvedCall
		? {}
		: { openCoderDispatchId: current.openCoderDispatchId };
}

function isDuplicateTransition(
	snapshot: TaskWorkflowSnapshot,
	event: TaskWorkflowTransitionEvent,
): boolean {
	if (
		snapshot.authoritative &&
		isKeyedSettlementEvent(event) &&
		typeof event.transitionId === 'string' &&
		event.transitionId.length > 0 &&
		snapshot.settledTransitionKeys?.includes(
			settledTransitionKey(event.transitionId, getEventOutcome(event)),
		)
	) {
		// Issue #4233 AC3: the durable key survives a later event rewriting the
		// tail (an id-less verifier dispatch), so the replay is a no-op.
		return true;
	}
	if (
		event.type === 'dispatch_no_mutation' &&
		event.context?.declaredFiles?.length === 0 &&
		event.context.settlementTransitionId === event.transitionId &&
		!snapshot.noMutationSettlement
	) {
		// A pre-fix duplicate no-mutation transition did not persist the trusted
		// settlement proof. Replay it once so the new durable marker is materialized.
		return false;
	}
	return (
		snapshot.authoritative &&
		typeof event.transitionId === 'string' &&
		event.transitionId.length > 0 &&
		snapshot.lastTransitionId === event.transitionId &&
		snapshot.lastOutcome === getEventOutcome(event)
	);
}

function isNoMutationSettlementMetadata(
	workflow: TaskWorkflowSnapshot,
): boolean {
	const settlement = workflow.noMutationSettlement;
	if (
		!workflow.authoritative ||
		workflow.generation !== 0 ||
		settlement?.generation !== 0 ||
		typeof settlement.transitionId !== 'string' ||
		settlement.transitionId.length === 0 ||
		!Array.isArray(settlement.declaredFiles) ||
		settlement.declaredFiles.length !== 0
	)
		return false;
	// The marker itself is the durable transition-bound proof. Do not consult
	// lastOutcome/lastTransitionId here: advisory gate_recorded transitions are
	// intentionally state-preserving but may overwrite both fields.
	return workflow.state === 'idle' || workflow.state === 'complete';
}

/**
 * Public accessor for the canonical read-only-settlement proof predicate
 * (#3560): a task's empty gate set is a legitimate settled read-only state
 * ONLY when the durable workflow is authoritative generation-0 idle/complete
 * with a bound `noMutationSettlement` proof. Receipt/summary surfaces MUST
 * use this single definition rather than re-checking the field's presence —
 * a `blocked`/`closed` workflow can preserve the marker through later
 * transitions, and bare truthiness would then fabricate a pass the platform
 * itself refuses to grant.
 */
export function isDurableNoMutationSettlement(
	evidence: TaskEvidence | null | undefined,
): boolean {
	return isNoMutationSettlementMetadata(getTaskWorkflowSnapshot(evidence));
}

/**
 * Derive the single evidence-backed gate set used by both completion and the
 * read-only status tool. Empty required gates are meaningful only when the
 * exact generation-0 no-mutation settlement proof is present; otherwise
 * Stage A remains applicable and is reported as missing.
 */
export function deriveApplicableGateSet(
	evidence: TaskEvidence | null | undefined,
	options?: { currentDeclaredFiles?: readonly string[] | null },
): ApplicableGateSet {
	if (!evidence) {
		return {
			requiredGates: ['pre_check'],
			satisfiedGates: [],
			missingGates: ['pre_check'],
			readOnlyNoMutation: false,
		};
	}
	const workflow = getTaskWorkflowSnapshot(evidence);
	const readOnlyNoMutation =
		isNoMutationSettlementMetadata(workflow) &&
		(options?.currentDeclaredFiles === undefined
			? true
			: options.currentDeclaredFiles !== null &&
				options.currentDeclaredFiles.length === 0);
	// Issue #3422 (and #3432 review PRR-002): a task whose LAST transition
	// was the attest (lastOutcome external_evidence_attested) with a
	// fully-matched bundle replaces the coder-mutation QA gate set — do not
	// demand pre_check from a task whose deliverable can never produce one.
	// The attest/revoke transitions are STATE-PRESERVING (the lifecycle state
	// stays idle), so the key is the recorded OUTCOME, never bare bundle
	// presence: a forged externalEvidence blob spliced into an idle workflow
	// must not change the derived gate set. Revocation records its own
	// outcome and any later coder-lifecycle transition overwrites it, so the
	// demand returns in both cases. The declaration/digest match itself is
	// enforced at completion admission
	// (isExternalEvidenceInitialCompletionEligible); this derivation only
	// keeps gate-status consumers honest between attests.
	const externalEvidenceMatched =
		workflow.lastOutcome === 'external_evidence_attested' &&
		(workflow.externalEvidence?.anchors.length ?? 0) > 0 &&
		workflow.externalEvidence!.anchors.every((anchor) => anchor.matched);
	const requiredGates = [...new Set(evidence.required_gates ?? [])];
	if (
		!readOnlyNoMutation &&
		!externalEvidenceMatched &&
		!requiredGates.includes('pre_check')
	) {
		requiredGates.unshift('pre_check');
	}
	const satisfiedGates = requiredGates.filter(
		(gate) => evidence.gates?.[gate] != null,
	);
	return {
		requiredGates,
		satisfiedGates,
		missingGates: requiredGates.filter(
			(gate) => evidence.gates?.[gate] == null,
		),
		readOnlyNoMutation,
	};
}

export function isReadOnlyNoMutationEligible(
	evidence: TaskEvidence | null | undefined,
	options?: { currentDeclaredFiles?: readonly string[] | null },
): boolean {
	return deriveApplicableGateSet(evidence, options).readOnlyNoMutation;
}

/**
 * Inputs to the external-evidence declaration digest (issue #3422,
 * 05-fix-plan.md §3): the exact task declaration plus the plan identity and
 * evidence generation the digest binds.
 */
export interface ExternalDeclarationInput {
	taskId: string;
	evidence_class: 'external_git';
	evidence_anchors: ReadonlyArray<{
		command: string;
		expect?: string;
		expect_prefix?: string;
	}>;
	plan_title: string;
	plan_swarm: string;
	generation: number;
}

/**
 * Compute the declaration digest bound into an external evidence bundle:
 * sha256 hex over the canonical JSON of `{taskId, evidence_class,
 * evidence_anchors (ordered definitions only), plan_title, plan_swarm,
 * generation}`.
 *
 * Deliberately CURSOR-FREE (issue #3422, 05-fix-plan.md §3): the whole-plan
 * structure hash includes `current_phase`, which advances during the terminal
 * plan write. Binding the digest to it would self-invalidate the proof in
 * the crash window after plan.json advances and before the evidence
 * transaction applies. Every revalidation recomputes this digest from the
 * CURRENT plan task and CURRENT generation instead — no whole-plan hash is
 * ever consulted.
 */
export function computeExternalDeclarationDigest(
	input: ExternalDeclarationInput,
): string {
	const canonical = {
		taskId: input.taskId,
		evidence_class: input.evidence_class,
		evidence_anchors: input.evidence_anchors.map((anchor) => ({
			command: anchor.command,
			expect: anchor.expect,
			expect_prefix: anchor.expect_prefix,
		})),
		plan_title: input.plan_title,
		plan_swarm: input.plan_swarm,
		generation: input.generation,
	};
	return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Plan identity inputs to the external declaration digest (issue #3422). */
export interface ExternalPlanIdentity {
	title: string;
	swarm: string;
}

/**
 * The subset of a plan task the external-evidence predicates consult: the
 * declaration fields save_plan validated (issue #3422).
 */
export interface ExternalPlanTaskRef {
	id: string;
	evidence_class?: string;
	evidence_anchors?:
		| ReadonlyArray<{
				command: string;
				expect?: string;
				expect_prefix?: string;
		  }>
		| undefined;
}

/**
 * Proof-currency predicate (issue #3422, 05-fix-plan.md §4c / R3F1): true iff
 * the task declares `external_git`, a bundle exists with at least one anchor,
 * every anchor matched, and the bundle's declarationDigest equals the digest
 * recomputed from the CURRENT plan declaration + CURRENT generation. There is
 * NO workflow-state condition — this is the "proof is current" predicate
 * usable in ANY state (mirroring isNoMutationSettlementMetadata's
 * idle || complete acceptance), so duplicate completion, committed-WAL
 * idempotent replay, terminal recovery, and check_gate_status on a completed
 * task all re-validate the same way.
 */
export function externalProofCurrent(
	plan: ExternalPlanIdentity,
	planTask: ExternalPlanTaskRef,
	evidence: TaskEvidence | null | undefined,
): boolean {
	if (planTask.evidence_class !== 'external_git') return false;
	const workflow = evidence?.workflow;
	if (!workflow) return false;
	const bundle = workflow.externalEvidence;
	if (!bundle || bundle.anchors.length === 0) return false;
	if (!bundle.anchors.every((anchor) => anchor.matched)) return false;
	return (
		bundle.declarationDigest ===
		computeExternalDeclarationDigest({
			taskId: planTask.id,
			evidence_class: 'external_git',
			evidence_anchors: planTask.evidence_anchors ?? [],
			plan_title: plan.title,
			plan_swarm: plan.swarm,
			generation: workflow.generation,
		})
	);
}

/**
 * Initial-completion eligibility (issue #3422, 05-fix-plan.md §4c / R3F1):
 * `externalProofCurrent` AND the authoritative workflow state is exactly
 * `idle` (blocked removed — a blocked task reopens via the audited
 * blocked → in_progress plan transition first). This is the R3F1 split's
 * other half: the FIRST completion requires idle, while DUPLICATE
 * completions and terminal recovery use `externalProofCurrent` and accept
 * `complete`. Consults the authoritative snapshot (the
 * isNoMutationSettlementMetadata pattern) so non-authoritative legacy
 * metadata never admits an external completion.
 */
export function isExternalEvidenceInitialCompletionEligible(
	plan: ExternalPlanIdentity,
	planTask: ExternalPlanTaskRef,
	evidence: TaskEvidence | null | undefined,
): boolean {
	if (!externalProofCurrent(plan, planTask, evidence)) return false;
	const snapshot = getTaskWorkflowSnapshot(evidence);
	return snapshot.authoritative && snapshot.state === 'idle';
}

/**
 * Issue #4170: a terminal transition ends the task's coder lifecycle, so no
 * coder round stays open — a completion that arrives afterwards is refused
 * as late instead of being admitted into a reducer that rejects it.
 */
function withoutOpenCoderDispatch(
	workflow: TaskWorkflowMetadata,
): TaskWorkflowMetadata {
	const { openCoderDispatchId: _closed, ...rest } = workflow;
	return rest;
}

/**
 * PR #4247 review F-3: a coder `dispatch_attempted` whose id is already in
 * the superseded ring is a replay of a replaced round (A, then B, then A
 * again). It must not reopen A or ring the live round B, which would refuse
 * B's genuine completion; call ids are unique per host call, so a real new
 * dispatch never matches. A terminal task is excluded so the reducer still
 * refuses it with TASK_WORKFLOW_TERMINAL, as before.
 */
function isSupersededCoderDispatchReplay(
	current: Pick<TaskWorkflowSnapshot, 'state' | 'supersededCoderDispatchIds'>,
	event: TaskWorkflowTransitionEvent,
): boolean {
	return (
		current.state !== 'complete' &&
		current.state !== 'blocked' &&
		current.state !== 'closed' &&
		event.type === 'dispatch_attempted' &&
		event.agentType === 'coder' &&
		event.transitionId !== undefined &&
		current.supersededCoderDispatchIds?.includes(event.transitionId) === true
	);
}

export function reduceTaskWorkflowSnapshot(
	current: TaskWorkflowSnapshot,
	event: TaskWorkflowTransitionEvent,
	context: {
		requiredGates: string[];
		gates: Record<string, GateEvidence>;
		nowIso: string;
	},
): TaskWorkflowMetadata {
	if (isDuplicateCoderSettlement(current, event)) {
		const { authoritative: _authoritative, ...unchanged } = current;
		return unchanged;
	}
	if (
		(current.state === 'complete' ||
			current.state === 'blocked' ||
			current.state === 'closed') &&
		event.type !== 'repair_idle' &&
		!(
			(current.state === 'complete' && event.type === 'task_completed') ||
			(current.state === 'blocked' && event.type === 'task_blocked') ||
			(current.state === 'blocked' && event.type === 'task_closed') ||
			// Issue #2828: a settlement-backed Stage A recovery is the one
			// audited transition admitted out of `blocked` — only when the
			// caller proved the durable receipts (COMMITTED accepted
			// settlement + green post-settlement pre-check) upstream. Every
			// other stage_a_passed from a terminal state still fails closed.
			(current.state === 'blocked' &&
				event.type === 'stage_a_passed' &&
				event.settlementRecovery === true)
		)
	) {
		throw new Error(
			`TASK_WORKFLOW_TERMINAL: cannot apply ${event.type} from ${current.state}`,
		);
	}
	const outcome = getEventOutcome(event);
	const base: TaskWorkflowMetadata = {
		schema: TASK_WORKFLOW_SCHEMA_MARKER,
		generation: current.generation,
		state: current.state,
		retryCount: current.retryCount,
		retryHistory: current.retryHistory,
		retryEpoch: current.retryEpoch,
		lastOutcome: outcome,
		lastTransitionId: event.transitionId ?? current.lastTransitionId,
		// Issue #4170: the open coder round is carried by default; only a coder
		// dispatch, a settlement, repair_idle and the terminal arms below
		// replace or clear it.
		...(current.openCoderDispatchId
			? { openCoderDispatchId: current.openCoderDispatchId }
			: {}),
		// Issues #4233/#4202: the durable audit fields ride every transition,
		// including repair_idle and the terminal arms; only the settlement,
		// charge and coder-dispatch arms below extend them.
		...auditCarry(current),
		updatedAt: context.nowIso,
		// Preserved across transitions that re-enter the terminal record so a forced
		// completion stays visible downstream. Cleared by repair_idle, which opens a new
		// generation for genuinely new work.
		...(current.forcedCompletion === true ? { forcedCompletion: true } : {}),
		// Same durability contract for the supervised Stage A entry mode (issue
		// #2755): preserved across same-generation transitions, set by the
		// supervised stage_a_passed below, stripped when a new generation opens.
		...(current.supervisedRecovery === true
			? { supervisedRecovery: true }
			: {}),
		// Same durability contract for the settlement-backed Stage A entry mode
		// (issue #2828): preserved across same-generation transitions, set by the
		// settlement-recovery stage_a_passed below, stripped when a new generation
		// opens.
		...(current.settlementRecovery === true
			? { settlementRecovery: true }
			: {}),
		...(current.noMutationSettlement
			? { noMutationSettlement: current.noMutationSettlement }
			: {}),
		// Issue #3422: same durability contract for the external bundle —
		// preserved across same-generation transitions and through
		// task_completed's terminal arm (so a duplicate completion re-validates
		// the same current proof, R3F1), cleared by a new coder attribution
		// window, repair_idle, and the declaration-change revoke below.
		...(current.externalEvidence
			? { externalEvidence: current.externalEvidence }
			: {}),
	};

	switch (event.type) {
		case 'dispatch_attempted': {
			if (isSupersededCoderDispatchReplay(current, event)) {
				// PR #4247 review F-3: the workflow is left exactly as it was.
				const { authoritative: _authoritative, ...unchanged } = current;
				return unchanged;
			}
			// A new coder dispatch opens a fresh attribution window. A prior
			// generation-0 no-mutation proof must not survive it, even when the
			// later dispatch is aborted before it can publish its own settlement;
			// the same window invalidates an external bundle, whose anchors
			// attested a workspace this dispatch may mutate (issue #3422).
			const {
				noMutationSettlement: _clearedSettlement,
				externalEvidence: _clearedExternalEvidence,
				openCoderDispatchId: _priorOpenCoderDispatch,
				...withoutSettlement
			} = base;
			// Issue #4170: a CODER dispatch opens a new round and supersedes any
			// prior open one — recorded by its id, or cleared when it has none
			// (an unknown round can never admit a completion, the safe side). A
			// non-coder dispatch (recordAgentDispatch's id-less verifiers) is not
			// a coder round: it neither opens nor closes one.
			const openCoderDispatch =
				event.agentType === 'coder'
					? event.transitionId
						? { openCoderDispatchId: event.transitionId }
						: {}
					: current.openCoderDispatchId
						? { openCoderDispatchId: current.openCoderDispatchId }
						: {};
			// Issue #4202 AC1: a coder dispatch that replaces a different open
			// round records the replaced id durably.
			const replacedOpenRound =
				event.agentType === 'coder' &&
				current.openCoderDispatchId !== undefined &&
				current.openCoderDispatchId !== event.transitionId &&
				!current.supersededCoderDispatchIds?.includes(
					current.openCoderDispatchId,
				)
					? {
							supersededCoderDispatchIds: appendBounded(
								current.supersededCoderDispatchIds,
								current.openCoderDispatchId,
								SUPERSEDED_CODER_DISPATCH_LIMIT,
							),
						}
					: {};
			// A new dispatch does not resolve prior infra-exempt rounds: carry the
			// bounded streak so only a counted outcome or success resets it.
			return {
				...withoutSettlement,
				...openCoderDispatch,
				...replacedOpenRound,
				...(current.infraExemptStreak
					? { infraExemptStreak: current.infraExemptStreak }
					: {}),
			};
		}
		case 'dispatch_no_mutation': {
			// Same attribution-window rule as dispatch_attempted (issue #3422): a
			// dispatch that settled no-mutation still supersedes external proof
			// pinned before it. It also settles the open coder round (issue
			// #4170) when the round is this settlement's call (issue #4202 AC4:
			// the explicit settlesCoderDispatchId of a background settlement, or
			// the foreground `coder:<callID>` id; an unmappable id keeps the
			// pre-#4202 clear).
			const resolvedCall = resolveSettledCoderDispatch(event);
			assertSettlementAdmitted(current, event, resolvedCall);
			const {
				noMutationSettlement: _clearedSettlement,
				externalEvidence: _clearedExternalEvidence,
				openCoderDispatchId: _settledCoderDispatch,
				...withoutSettlement
			} = base;
			// An infra-classified dispatch (context.infraFailure — provider/network
			// transient, set by the completion observer and the v1 foreground
			// settle, only from the host-authored terminal error text; issue
			// #4233) is not a content verdict: the retry circuit
			// guards content quality, so it is recorded in the history for
			// visibility but does not consume the bounded content budget — for at
			// most INFRA_EXEMPT_ROUND_LIMIT consecutive rounds. Beyond the bound
			// (persistent outage) it counts like any other no-mutation dispatch so
			// the escalation ladder is still reachable. A content-classified
			// no-mutation dispatch counts exactly as before and resets the streak.
			const priorStreak = current.infraExemptStreak ?? 0;
			const exempt =
				event.context?.infraFailure === true &&
				priorStreak < INFRA_EXEMPT_ROUND_LIMIT;
			const streak =
				event.context?.infraFailure === true
					? Math.min(priorStreak + 1, INFRA_EXEMPT_ROUND_LIMIT)
					: 0;
			const retryCount = exempt
				? current.retryCount
				: Math.min(current.retryCount + 1, 3);
			return {
				...withoutSettlement,
				...openRoundAfterSettlement(current, resolvedCall),
				...keysAfterSettlement(current, event, outcome),
				...coderDispatchesAfterNoMutation(current, resolvedCall),
				...(exempt
					? {}
					: provenanceAfterCharge(current, event, outcome, retryCount)),
				retryCount,
				...(streak > 0 ? { infraExemptStreak: streak } : {}),
				retryHistory: [...current.retryHistory, outcome].slice(-3),
				retryEpoch: current.retryEpoch || current.generation + 1,
				...(current.generation === 0 &&
				event.transitionId &&
				Array.isArray(event.context?.declaredFiles) &&
				event.context.declaredFiles.length === 0 &&
				event.context.settlementTransitionId === event.transitionId
					? {
							noMutationSettlement: {
								generation: 0 as const,
								transitionId: event.transitionId,
								declaredFiles: [] as [],
							},
						}
					: {}),
			};
		}
		case 'stage_b_failed':
			if (
				current.state !== 'pre_check_passed' &&
				current.state !== 'reviewer_run' &&
				current.state !== 'tests_run' &&
				current.state !== 'rework_required'
			) {
				throw new Error(
					`TASK_WORKFLOW_STAGE_A_REQUIRED: cannot reject ${event.gate} from ${current.state}`,
				);
			}
			{
				const retryCount = Math.min(current.retryCount + 1, 3);
				return {
					...base,
					...keysAfterSettlement(current, event, outcome),
					...provenanceAfterCharge(current, event, outcome, retryCount),
					state: 'rework_required',
					retryCount,
					retryHistory: [...current.retryHistory, outcome].slice(-3),
					retryEpoch: current.retryEpoch || current.generation + 1,
				};
			}
		case 'accepted_mutation': {
			// An accepted mutation rotates the generation (issue #3422): external
			// proof pinned for the old generation no longer describes this task.
			// Like dispatch_no_mutation it settles the open coder round (issue
			// #4170) when the round is this settlement's call (issue #4202 AC4),
			// including the settlementFailed arm.
			const resolvedCall = resolveSettledCoderDispatch(event);
			assertSettlementAdmitted(current, event, resolvedCall);
			const {
				noMutationSettlement: _clearedSettlement,
				externalEvidence: _clearedExternalEvidence,
				openCoderDispatchId: _settledCoderDispatch,
				...settled
			} = base;
			const withoutSettlement = {
				...settled,
				...openRoundAfterSettlement(current, resolvedCall),
				...keysAfterSettlement(current, event, outcome),
				settledCoderDispatchIds: undefined,
				settledCoderDispatchIdsEvicted: undefined,
			};
			if (event.context?.settlementFailed === true) {
				const retryCount = Math.min(current.retryCount + 1, 3);
				return {
					...withoutSettlement,
					...provenanceAfterCharge(current, event, outcome, retryCount),
					generation: current.generation + 1,
					state: 'rework_required',
					retryCount,
					retryHistory: [...current.retryHistory, outcome].slice(-3),
					retryEpoch: current.retryEpoch || current.generation + 1,
					// New generation: any prior Stage A entry mode no longer applies.
					supervisedRecovery: undefined,
					settlementRecovery: undefined,
				};
			}
			return {
				...withoutSettlement,
				generation: current.generation + 1,
				state: 'coder_delegated',
				// A mutation is a repair attempt, not proof that prior rejections were
				// resolved. Preserve the task-level circuit history across generations.
				supervisedRecovery: undefined,
				settlementRecovery: undefined,
			};
		}
		case 'stage_a_passed':
			if (
				current.state !== 'coder_delegated' &&
				current.state !== 'pre_check_passed' &&
				!(
					current.state === 'rework_required' &&
					event.supervisedRecovery === true
				) &&
				!(
					event.settlementRecovery === true &&
					(current.state === 'idle' || current.state === 'blocked')
				)
			) {
				throw new Error(
					`TASK_WORKFLOW_CODER_MUTATION_REQUIRED: cannot pass Stage A from ${current.state}`,
				);
			}
			return {
				...base,
				// Persist the supervised entry mode so the evidence file stays
				// distinguishable from a mechanically-earned Stage A pass after
				// later transitions overwrite lastTransitionId (issue #2755 review).
				...(event.supervisedRecovery === true
					? { supervisedRecovery: true as const }
					: {}),
				// Persist the settlement-backed entry mode the same way (issue
				// #2828): durable receipt of WHICH kind of recovery recorded
				// Stage A, distinct from a mechanical pre_check_batch pass.
				...(event.settlementRecovery === true
					? { settlementRecovery: true as const }
					: {}),
				state: 'pre_check_passed',
			};
		case 'stage_a_failed':
			if (
				current.state !== 'coder_delegated' &&
				current.state !== 'pre_check_passed' &&
				current.state !== 'rework_required'
			) {
				throw new Error(
					`TASK_WORKFLOW_CODER_MUTATION_REQUIRED: cannot fail Stage A from ${current.state}`,
				);
			}
			{
				const retryCount = Math.min(current.retryCount + 1, 3);
				return {
					...base,
					...keysAfterSettlement(current, event, outcome),
					...provenanceAfterCharge(current, event, outcome, retryCount),
					state: 'rework_required',
					retryCount,
					retryHistory: [...current.retryHistory, outcome].slice(-3),
					retryEpoch: current.retryEpoch || current.generation + 1,
				};
			}
		case 'stage_b_completed':
			if (
				current.state !== 'pre_check_passed' &&
				current.state !== 'reviewer_run' &&
				current.state !== 'tests_run'
			) {
				throw new Error(
					`TASK_WORKFLOW_STAGE_A_REQUIRED: cannot record ${event.gate} from ${current.state}`,
				);
			}
			if (event.routeComplete === false) {
				return {
					...base,
					state:
						event.gate === 'reviewer' || current.state === 'reviewer_run'
							? 'reviewer_run'
							: current.state,
				};
			}
			if (event.routeComplete === true) {
				// 2026-11-25 (tests_run catch-22): a complete route receipt
				// only proves the ROUTE allocation is covered — it says
				// nothing about the required-gate set. Advancing to tests_run
				// here while a required gate is still unbound stranded the
				// LAST gate behind the completion guard (live: task 2.20,
				// three required gates sounding-board+reviewer+TE —
				// whichever Stage-B gate bound second jumped the workflow to
				// tests_run and the guard then blocked the still-missing
				// gate's dispatch in every order). Count instead: tests_run
				// only when every required gate has bound evidence, otherwise
				// the task is honestly at reviewer_run. A task already at
				// tests_run never moves backwards.
				return {
					...base,
					state: hasAllRequiredGatesPassed(context.requiredGates, context.gates)
						? 'tests_run'
						: current.state === 'tests_run'
							? 'tests_run'
							: 'reviewer_run',
				};
			}
			return {
				...base,
				state: hasAllRequiredGatesPassed(context.requiredGates, context.gates)
					? 'tests_run'
					: current.state === 'tests_run'
						? 'tests_run'
						: 'reviewer_run',
			};
		case 'stage_b_route_reconciled': {
			// Issue #4229: admit only the reviewer_run residue whose required gate
			// set is complete and in the Stage-B regime. The caller re-evaluated
			// the route under the evidence lock; this arm is the final fence (a
			// concurrent settlement that already reached tests_run refuses here).
			if (current.state !== 'reviewer_run') {
				throw new Error(
					`TASK_WORKFLOW_STAGE_B_RECONCILE_REFUSED: workflow state is ${current.state}, not reviewer_run`,
				);
			}
			if (!hasAllRequiredGatesPassed(context.requiredGates, context.gates)) {
				throw new Error(
					'TASK_WORKFLOW_STAGE_B_RECONCILE_REFUSED: a required gate has no recorded evidence',
				);
			}
			if (
				!context.requiredGates.some((gate) => shouldTreatGateAsStageB(gate))
			) {
				throw new Error(
					'TASK_WORKFLOW_STAGE_B_RECONCILE_REFUSED: the required gate set contains no Stage-B gate',
				);
			}
			return { ...base, state: 'tests_run' };
		}
		case 'gate_recorded': {
			// Advisory/non-Stage-B gates never advance the code QA lifecycle
			// on their own — with one exception. When this event is the LAST
			// required gate (recording it completes the required set) the
			// task would otherwise wedge forever: the Stage-B events already
			// fired, nothing else will push the workflow past reviewer_run,
			// and completion refuses with TASK_WORKFLOW_QA_REQUIRED (the
			// tests_run catch-22's other order — live: a three-required-gate
			// task whose sounding-board receipt binds after reviewer and
			// test_engineer). Completing the required set from a QA-eligible
			// state IS the tests_run transition. Guarded by the presence of
			// a Stage-B gate in the required set: a task whose required set
			// is advisory-only (e.g. a lone sounding-board receipt on a
			// settlement-recovered task that never expanded to the coder
			// Stage-B pair) is not in the Stage-B completion regime and
			// keeps the state-preserving contract.
			const completesRequiredSet = hasAllRequiredGatesPassed(
				context.requiredGates,
				context.gates,
			);
			const qaEligible =
				current.state === 'pre_check_passed' ||
				current.state === 'reviewer_run';
			const requiresStageB = context.requiredGates.some((gate) =>
				shouldTreatGateAsStageB(gate),
			);
			return {
				...base,
				state:
					completesRequiredSet && qaEligible && requiresStageB
						? 'tests_run'
						: current.state,
			};
		}
		case 'external_evidence_attested': {
			// Issue #3422: an external_git task never enters the coder QA
			// lifecycle, so idle is the only state from which a bundle may be
			// pinned — anything else means the task already dispatched or settled
			// in-lane and must complete through (or reopen via) that path.
			if (current.state !== 'idle') {
				throw new Error(
					`TASK_WORKFLOW_EXTERNAL_ATTEST_STATE: external evidence can only be attested from idle (task never entered the coder QA lifecycle), not ${current.state}`,
				);
			}
			// Idempotent on the bundle's transitionId: a WAL recovery or producer
			// retry replaying the same attest must not re-stamp attestedAt, even
			// after a later advisory transition overwrote lastTransitionId.
			if (
				current.externalEvidence?.transitionId === event.bundle.transitionId
			) {
				return { ...base };
			}
			// State-preserving metadata write (the gate_recorded precedent): the
			// bundle rides the metadata, not the lifecycle.
			return { ...base, externalEvidence: event.bundle };
		}
		case 'external_evidence_revoked': {
			// Issue #3422: the plan declaration changed under a nonterminal task,
			// so the pinned bundle attests a declaration that no longer exists.
			// State-preserving clear; the top terminal-state guard already rejects
			// this event from complete/blocked/closed, so terminal evidence is
			// deliberately never revoked (06-critic-review.md R4F1 — completed
			// bundles are preserved as audit history, and a repair_idle reopen
			// already forces a fresh attest on any reopened task).
			const {
				externalEvidence: _revokedExternalEvidence,
				...withoutExternalEvidence
			} = base;
			return withoutExternalEvidence;
		}
		case 'task_completed': {
			const readOnlyNoMutation =
				event.readOnlyNoMutation === true &&
				current.state === 'idle' &&
				current.generation === 0 &&
				isNoMutationSettlementMetadata(current) &&
				context.requiredGates.every((gate) => context.gates[gate] != null);
			// Issue #3422 proof-currency split (05-fix-plan.md §4c / R3F1): the
			// event flag means the CALLER proved the declaration digest current;
			// the reducer independently requires the durable bundle to exist and
			// fully match. Initial completion is admitted from idle, and a
			// duplicate completion from complete re-validates the same current
			// proof. The external path never sets forcedCompletion — it is a
			// verified completion, not a forced one.
			const externalAdmitted =
				event.externalEvidence === true &&
				current.externalEvidence !== undefined &&
				current.externalEvidence.anchors.length > 0 &&
				current.externalEvidence.anchors.every((anchor) => anchor.matched) &&
				(current.state === 'idle' || current.state === 'complete');
			if (
				event.qaExempt !== true &&
				current.state !== 'tests_run' &&
				current.state !== 'complete' &&
				!(
					current.state === 'pre_check_passed' && context.gates.council != null
				) &&
				!readOnlyNoMutation &&
				!externalAdmitted
			) {
				throw new Error(
					`TASK_WORKFLOW_QA_REQUIRED: cannot complete from ${current.state}`,
				);
			}
			return {
				...withoutOpenCoderDispatch(base),
				state: 'complete',
				// Record the QA-exempt path in durable evidence so downstream readers can
				// distinguish a forced completion from one that passed the gates. Only set
				// on the exempt path; a genuine completion leaves the field absent.
				...(event.qaExempt === true ? { forcedCompletion: true } : {}),
			};
		}
		case 'task_blocked':
			return {
				...withoutOpenCoderDispatch(base),
				state: 'blocked',
			};
		case 'task_closed':
			return {
				...withoutOpenCoderDispatch(base),
				state: 'closed',
			};
		case 'repair_idle': {
			// A repair reopens the task for new work, so prior forced-completion and
			// supervised-recovery markers no longer describe this generation. Drop
			// them rather than carrying them forward — including external proof,
			// which the rotated generation invalidates: a reopened task must attest
			// fresh (issue #3422).
			const {
				forcedCompletion: _cleared,
				supervisedRecovery: _clearedMarker,
				settlementRecovery: _clearedSettlementMarker,
				noMutationSettlement: _clearedSettlement,
				externalEvidence: _clearedExternalEvidence,
				// Issue #4170: the new generation has no coder round open.
				openCoderDispatchId: _clearedOpenCoderDispatch,
				...withoutForced
			} = base;
			return {
				...withoutForced,
				generation: current.generation + 1,
				settledCoderDispatchIds: undefined,
				settledCoderDispatchIdsEvicted: undefined,
				state: 'idle',
				retryCount: 0,
				retryHistory: [],
				retryEpoch: 0,
			};
		}
	}
}

function getEvidenceDir(directory: string): string {
	const swarmDir = path.resolve(directory, '.swarm');
	const evidenceDir = path.join(swarmDir, 'evidence');
	mkdirSync(evidenceDir, { recursive: true });

	let resolvedSwarmDir: string;
	let resolvedEvidenceDir: string;
	try {
		resolvedSwarmDir = path.normalize(realpathSync(swarmDir));
		resolvedEvidenceDir = path.normalize(realpathSync(evidenceDir));
	} catch (error) {
		throw new Error(
			`Unable to resolve evidence directory: ${(error as Error).message}`,
		);
	}
	const swarmPrefix = `${resolvedSwarmDir}${path.sep}`;
	const withinSwarmBoundary =
		process.platform === 'win32'
			? resolvedEvidenceDir.toLowerCase().startsWith(swarmPrefix.toLowerCase())
			: resolvedEvidenceDir.startsWith(swarmPrefix);

	if (!withinSwarmBoundary) {
		throw new Error(
			`Evidence path escapes .swarm boundary: ${resolvedEvidenceDir}`,
		);
	}

	return resolvedEvidenceDir;
}

function getEvidencePath(directory: string, taskId: string): string {
	assertValidTaskId(taskId);
	return taskEvidencePath(directory, taskId);
}

/**
 * Bind the no-mutation proof to the coder-settlement WAL at the evidence write
 * boundary. The context field is an internal adapter hint, not authorization:
 * direct transition callers can supply it, but it is stripped unless the
 * durable WAL is the matching committed/prepared accepted=false transition
 * with an exact empty declared scope.
 */
function bindTrustedNoMutationSettlement(
	directory: string,
	taskId: string,
	event: TaskWorkflowTransitionEvent,
): TaskWorkflowTransitionEvent {
	if (event.type !== 'dispatch_no_mutation') return event;
	const context = event.context;
	if (!context || event.transitionId === undefined) {
		return { ...event, context: undefined };
	}
	try {
		const wal = readWorkflowWalFileSync(
			'coder-settlement',
			validateSwarmPath(directory, `coder-settlements/${taskId}.json`),
			taskId,
		);
		const declaredFiles = wal?.context?.declaredFiles;
		const trusted =
			wal !== null &&
			(wal.state === 'PREPARED' || wal.state === 'COMMITTED') &&
			wal.accepted === false &&
			wal.transitionId === event.transitionId &&
			Array.isArray(declaredFiles) &&
			declaredFiles.length === 0 &&
			Array.isArray(context.declaredFiles) &&
			context.declaredFiles.length === 0;
		return {
			...event,
			context: trusted
				? {
						...context,
						declaredFiles,
						settlementTransitionId: wal.transitionId,
					}
				: { ...context, settlementTransitionId: undefined },
		};
	} catch {
		return {
			...event,
			context: { ...context, settlementTransitionId: undefined },
		};
	}
}

function readExisting(
	evidencePath: string,
	taskId: string,
): TaskEvidence | null {
	try {
		const projectRoot = path.resolve(evidencePath, '..', '..', '..');
		const pair = readAuthenticatedFiles(
			taskEvidenceBinding(projectRoot, taskId),
			taskEvidencePairPaths(taskId),
		);
		const bytes = pair[0]?.bytes;
		if (bytes === null || bytes === undefined) return null;
		return parseTaskEvidence(bytes.toString('utf8'), taskId);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		telemetry.gateParseError(taskId, error as Error);
		throw error;
	}
}

/**
 * Maps the first-dispatched agent type to the initial required_gates array.
 * Unknown agent types fall back to the safe default ["reviewer", "test_engineer"].
 */
export function deriveRequiredGates(
	agentType: string,
	context: GateDerivationContext = {},
): string[] {
	switch (agentType) {
		case 'coder':
			return context.testEngineerExempt === true
				? ['reviewer']
				: ['reviewer', 'test_engineer'];
		case 'docs':
			return ['docs'];
		case 'designer':
			return ['designer', 'reviewer', 'test_engineer'];
		case 'explorer':
			return ['explorer'];
		case 'sme':
			return ['sme'];
		case 'reviewer':
			return ['reviewer'];
		case 'test_engineer':
			return ['test_engineer'];
		case 'critic':
			return ['critic'];
		case 'critic_sounding_board':
			return ['critic_sounding_board'];
		case 'critic_drift_verifier':
			return ['critic_drift_verifier'];
		case 'critic_hallucination_verifier':
			return ['critic_hallucination_verifier'];
		case 'critic_architecture_supervisor':
			return ['critic_architecture_supervisor'];
		default:
			return ['reviewer', 'test_engineer'];
	}
}

/**
 * Returns the union of existingGates and deriveRequiredGates(newAgentType).
 * Sorted, deduplicated. Gates can only grow, never shrink.
 */
export function expandRequiredGates(
	existingGates: string[],
	newAgentType: string,
	context: GateDerivationContext = {},
): string[] {
	const newGates = deriveRequiredGates(newAgentType, context);
	const combined = [...new Set([...(existingGates ?? []), ...newGates])];
	return combined.sort();
}

function updateEvidenceForTransition(
	existing: TaskEvidence | null,
	event: TaskWorkflowTransitionEvent,
): TaskEvidence {
	const nowIso = new Date().toISOString();
	const requiredGates = maybeExpandRequiredGates(existing, event);
	let gates: Record<string, GateEvidence> = {
		...(existing?.gates ?? {}),
	};

	if (event.type === 'accepted_mutation') {
		gates = clearWorkflowGateProof(gates);
	} else if (event.type === 'repair_idle') {
		// #4164: by default a repair reopen clears the full gate set, like
		// accepted_mutation. Only an explicit operator opt-in
		// (retain_stage_b_verdicts) keeps the reviewer/test_engineer/critic
		// receipts for unchanged code (see clearVerdictGateProof).
		gates =
			event.retainStageBVerdicts === true
				? clearVerdictGateProof(gates)
				: clearWorkflowGateProof(gates);
	}

	if (event.type === 'stage_a_passed') {
		gates = {
			...gates,
			pre_check: {
				sessionId: 'system',
				timestamp: nowIso,
				agent: 'pre_check',
			},
		};
	}

	if (event.type === 'stage_a_failed') {
		delete gates.pre_check;
	}

	if (event.type === 'stage_b_failed') {
		delete gates.reviewer;
		delete gates.test_engineer;
	}

	if (event.type === 'stage_b_completed' || event.type === 'gate_recorded') {
		gates = {
			...gates,
			[event.gate]: {
				sessionId: event.sessionId,
				timestamp: nowIso,
				agent: event.gate,
			},
		};
	}

	const snapshot = getTaskWorkflowSnapshot(existing);
	assertExpectedGeneration(snapshot, event);
	if (isDuplicateTransition(snapshot, event) && existing) {
		return existing;
	}
	if (existing && isDuplicateCoderSettlement(snapshot, event)) {
		log('[gate-evidence] Ignored a late coder settlement.', {
			transition: event.type,
			generation: snapshot.generation,
			reason: snapshot.settledCoderDispatchIdsEvicted
				? 'bounded_settlement_history'
				: 'already_settled',
		});
		return existing;
	}
	// PR #4247 review F-3: a superseded-round dispatch replay leaves the whole
	// evidence file untouched, including required_gates and
	// test_engineer_exempt, which belong to the live round.
	if (isSupersededCoderDispatchReplay(snapshot, event) && existing) {
		return existing;
	}

	const workflow = reduceTaskWorkflowSnapshot(snapshot, event, {
		requiredGates,
		gates,
		nowIso,
	});

	return {
		taskId: existing?.taskId ?? '',
		required_gates: requiredGates,
		gates,
		turbo:
			'turbo' in event && event.turbo === true
				? true
				: 'turbo' in event && event.turbo === false
					? existing?.turbo
					: existing?.turbo,
		test_engineer_exempt:
			(event.type === 'dispatch_attempted' ||
				event.type === 'dispatch_no_mutation' ||
				event.type === 'accepted_mutation') &&
			event.agentType === 'coder'
				? event.context?.testEngineerExempt === true &&
					!requiredGates.includes('test_engineer')
				: existing?.test_engineer_exempt,
		workflow,
		// Supplementary fields are carried forward, not rebuilt: the reducer
		// has no event-scoped semantics for them, and dropping them here would
		// silently erase durable markers on every transition (issue #2581 —
		// todo_scan; the same carry fixes the pre-existing repair_provenance /
		// requirements_state loss).
		requirements_state: existing?.requirements_state,
		...(existing?.repair_provenance
			? { repair_provenance: existing.repair_provenance }
			: {}),
		...(existing?.todo_scan ? { todo_scan: existing.todo_scan } : {}),
	};
}

export async function transitionTaskWorkflowEvidence(
	directory: string,
	taskId: string,
	event: TaskWorkflowTransitionEvent,
	options: {
		beforeCommit?: (event: TaskWorkflowTransitionEvent) => void | Promise<void>;
	} = {},
): Promise<TaskEvidence> {
	const { evidence } = await transitionTaskWorkflowEvidenceWithStatus(
		directory,
		taskId,
		event,
		options,
	);
	return evidence;
}

/**
 * Same as `transitionTaskWorkflowEvidence`, plus whether the reducer treated
 * the event as a duplicate no-op (the durable evidence already recorded this
 * exact transitionId + outcome, or a skipIfTransitionSettled id). Duplicate
 * detection needs the locked pre-transition state, so it is only available
 * from inside the transaction; a
 * transaction implementation without `transitionWithStatus` reports
 * `duplicated: false` (unknown, not proven-fresh).
 */
export async function transitionTaskWorkflowEvidenceWithStatus(
	directory: string,
	taskId: string,
	event: TaskWorkflowTransitionEvent,
	options: {
		beforeCommit?: (event: TaskWorkflowTransitionEvent) => void | Promise<void>;
	} = {},
): Promise<{ evidence: TaskEvidence; duplicated: boolean }> {
	assertValidTaskId(taskId);

	let updatedEvidence: TaskEvidence | null = null;
	let duplicated = false;
	await withTaskEvidenceTransaction(
		directory,
		taskId,
		event.type,
		async (transaction) => {
			await options.beforeCommit?.(event);
			if (transaction.transitionWithStatus) {
				const result = await transaction.transitionWithStatus(event);
				updatedEvidence = result.evidence;
				duplicated = result.duplicated;
				return;
			}
			updatedEvidence = await transaction.transition(event);
		},
	);

	return {
		evidence: updatedEvidence ?? {
			taskId,
			required_gates: [],
			gates: {},
			workflow: createDefaultWorkflowMetadata(new Date().toISOString()),
		},
		duplicated,
	};
}

/**
 * #3844 fold-in (closes #3899 AC6): redact the free-text passthrough extras
 * of every gate entry before the durable write. GateEvidenceSchema declares
 * three structural fields (sessionId/timestamp/agent — ids and machine
 * timestamps, not free text); every OTHER string value inside a gates entry
 * is producer prose and is passed through redactEvidenceDeep. Structural
 * identity (keys, arrays, numbers, booleans, null) is preserved so schema
 * re-parse and consumers keep working.
 */
function redactGateEvidenceExtrasForPersist<T extends TaskEvidence>(
	evidence: T,
): T {
	if (
		typeof evidence.gates !== 'object' ||
		evidence.gates === null ||
		Array.isArray(evidence.gates)
	) {
		return evidence;
	}
	const gates: Record<string, unknown> = {};
	for (const [gateName, entry] of Object.entries(evidence.gates)) {
		if (entry === null || typeof entry !== 'object') {
			gates[gateName] = entry;
			continue;
		}
		const redacted: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(
			entry as unknown as Record<string, unknown>,
		)) {
			redacted[key] =
				key === 'sessionId' || key === 'timestamp' || key === 'agent'
					? value
					: redactEvidenceDeep(value);
		}
		gates[gateName] = redacted;
	}
	return { ...evidence, gates };
}

export async function withTaskEvidenceTransaction<T>(
	directory: string,
	taskId: string,
	agent: string,
	callback: (transaction: TaskEvidenceTransaction) => Promise<T>,
	options?: {
		/**
		 * Coder-settlement WAL commits (issue #2525) keep the committed
		 * evidence when the receipt append fails: the settlement replay
		 * re-publishes the missing receipt from the durable chain tip, so
		 * compensating here would destroy the committed transition the
		 * replay needs. Route-publication callers keep the default
		 * compensating behavior (all-or-nothing with their live
		 * reservations).
		 */
		preserveEvidenceOnReceiptAppendFailure?: boolean;
	},
): Promise<T> {
	assertValidTaskId(taskId);

	return withTaskEvidenceLock(directory, taskId, agent, async () => {
		const resolvedEvidenceDir = getEvidenceDir(directory);
		const evidencePath = path.join(resolvedEvidenceDir, `${taskId}.json`);
		if (existsSync(repairMarkerPathFor(resolvedEvidenceDir, taskId))) {
			throw new TaskEvidenceRepairPendingError(taskId);
		}
		let current: TaskEvidence | null = null;
		try {
			current = readExisting(evidencePath, taskId);
		} catch (error) {
			telemetry.gateParseError(taskId, error as Error);
			throw error;
		}

		const persist = async (
			nextEvidence: TaskEvidence,
			event?: TaskWorkflowTransitionEvent,
		): Promise<TaskEvidence> => {
			const planIdentity = resolveCurrentPlanIdentitySync(directory);
			const validated = TaskEvidenceSchema.parse({
				...nextEvidence,
				taskId,
				...planStampForPersist(
					nextEvidence,
					current,
					planIdentity,
					event?.type === 'accepted_mutation' &&
						event.agentType === 'coder' &&
						nextEvidence !== current,
				),
			});
			const markerPath = repairMarkerPathFor(resolvedEvidenceDir, taskId);
			if (event) {
				// Write-ahead fence (PR 3919 B-004): durable BEFORE the workflow
				// evidence changes. If the evidence write or the receipt append is
				// lost, the marker still refuses later transactions. A failure here
				// aborts before any evidence changes.
				await _internals.writePreparedMarker(
					markerPath,
					JSON.stringify(
						{
							taskId,
							eventType: event.type,
							state: 'PREPARED',
							at: new Date().toISOString(),
						},
						null,
						2,
					),
				);
			}
			// #3844 fold-in (closes #3899 AC6): GateEvidenceSchema is
			// deliberately .passthrough() so council-specific extras survive,
			// but those extras are producer free text — every passthrough
			// string (verdict notes, summaries, veto prose) crosses the
			// durable boundary redacted. The declared structural fields
			// (sessionId/timestamp/agent) are not free text and pass as-is
			// inside each entry's redaction pass only when they are the
			// VALUE of an extra key; the in-memory evidence object is
			// untouched.
			const persisted = redactGateEvidenceExtrasForPersist(validated);
			const priorBytes = readEvidenceBytesSync(evidencePath);
			const pairPaths = taskEvidencePairPaths(taskId);
			// #4240: capture the pre-transition chain bytes so the compensating
			// restore can re-publish the authenticated pair with the same chain.
			let chainBytes: Buffer | null = null;
			try {
				try {
					chainBytes =
						readAuthenticatedFiles(
							taskEvidenceBinding(directory, taskId),
							pairPaths,
						)[1]?.bytes ?? null;
				} catch (error) {
					if (
						priorBytes !== null ||
						!String(error).includes('missing authenticated head')
					)
						throw error;
				}
				await writeAuthenticatedFiles(taskEvidenceBinding(directory, taskId), [
					{
						path: pairPaths[0]!,
						bytes: Buffer.from(JSON.stringify(persisted, null, 2)),
					},
					{ path: pairPaths[1]!, bytes: chainBytes },
				]);
			} catch (error) {
				// A write that left the evidence file byte-identical published
				// nothing and appended no receipt, so the PREPARED fence has nothing
				// to protect. Drop it only on that proof; anything unverifiable
				// keeps the fence (PR 3919 F-001).
				if (
					event &&
					priorBytes !== undefined &&
					readEvidenceBytesSync(evidencePath) === priorBytes
				) {
					await removeRepairMarkerBestEffort(markerPath);
				}
				throw error;
			}
			if (event) {
				try {
					await _internals.appendTaskGateRequirementsReceiptIfNeeded(
						directory,
						taskId,
						current,
						validated,
						event,
					);
				} catch (error) {
					if (options?.preserveEvidenceOnReceiptAppendFailure) {
						// Issue #2525 coder-settlement replay: the WAL transition
						// above already committed, and the settlement replay
						// re-publishes the missing receipt from the durable chain
						// tip (ensureTaskGateRequirementsReceiptForSettledTransition).
						// Compensating here would destroy the committed transition
						// the replay needs, so only the write-ahead marker drops —
						// the replay must not be fenced. Route-publication callers
						// keep the compensating behavior below.
						await removeRepairMarkerBestEffort(markerPath);
						throw error;
					}
					// Workflow evidence and its route receipt are one logical
					// publication. Compensate a failed append so callers can roll
					// back live reservations without leaving durable advancement.
					try {
						if (current) {
							// #4240: re-publish the prior pair through the authenticated
							// boundary so the head re-commits over the restored bytes.
							await _internals.restoreEvidenceFile({
								directory,
								taskId,
								flat: Buffer.from(JSON.stringify(current, null, 2)),
								chain: chainBytes,
							});
						} else {
							// #4240: remove the whole pair + head; a leftover member
							// would be quarantined by the fail-closed reader.
							await _internals.removeEvidenceFile({ directory, taskId });
						}
					} catch (rollbackError) {
						// Durable fence first: the split must survive a restart.
						let fenceError: unknown = null;
						try {
							await atomicWriteFile(
								repairMarkerPathFor(resolvedEvidenceDir, taskId),
								JSON.stringify(
									{
										taskId,
										eventType: event.type,
										appendError: String(error),
										rollbackError: String(rollbackError),
										at: new Date().toISOString(),
									},
									null,
									2,
								),
							);
						} catch (markerError) {
							fenceError = markerError;
						}
						throw new TaskEvidenceReceiptRollbackError(
							error,
							fenceError
								? new AggregateError(
										[rollbackError, fenceError],
										'rollback failed and the repair fence could not be written',
									)
								: rollbackError,
						);
					}
					// Compensated: the durable state is the prior state again.
					await removeRepairMarkerBestEffort(markerPath);
					throw error;
				}
				// Receipt durable: the publication is complete, so the fence drops.
				await removeRepairMarkerBestEffort(markerPath);
			}
			current = validated;
			return validated;
		};

		const transitionWithStatusImpl = async (
			event: TaskWorkflowTransitionEvent,
		): Promise<{ evidence: TaskEvidence; duplicated: boolean }> => {
			// Issue #4202 PC-11: decided on the locked state, before the write
			// fence and the generation check, and writes nothing — as when the
			// caller skipped the transition call.
			if (current && isSettledDispatchSkip(current, event)) {
				return { evidence: current, duplicated: true };
			}
			const boundEvent = bindTrustedNoMutationSettlement(
				directory,
				taskId,
				event,
			);
			assertTaskEvidenceWriteAllowed(directory, taskId, boundEvent);
			const nextEvidence = updateEvidenceForTransition(current, boundEvent);
			// updateEvidenceForTransition returns its `existing` argument
			// unchanged on a duplicate transition — the same object as the
			// locked current state — so identity is the duplicate signal.
			const duplicated = nextEvidence === current;
			nextEvidence.taskId = taskId;
			const evidence = await persist(nextEvidence, boundEvent);
			return { evidence, duplicated };
		};

		const saveImpl = async (nextEvidence: TaskEvidence) => {
			// Supplementary no-event write (issue #2581 producer path). The
			// fence fails closed with no event: while a coder settlement,
			// terminal commit, or task repair WAL owns this task's evidence,
			// no producer may land a write the owning transition would
			// clobber.
			assertTaskEvidenceWriteAllowed(directory, taskId, undefined);
			nextEvidence.taskId = taskId;
			return persist(nextEvidence);
		};

		return callback({
			taskId,
			read: () => current,
			transition: async (event) => {
				const { evidence } = await transitionWithStatusImpl(event);
				return evidence;
			},
			transitionWithStatus: transitionWithStatusImpl,
			save: saveImpl,
		});
	});
}

/**
 * Re-publish a transition receipt after a caller has proven that its evidence
 * transition already committed. Passing a null predecessor forces the
 * idempotent receipt writer to compare against the durable chain tip instead
 * of skipping because the current evidence already equals the settled state.
 */
export async function ensureTaskGateRequirementsReceiptForSettledTransition(
	directory: string,
	taskId: string,
	evidence: TaskEvidence,
	event: TaskWorkflowTransitionEvent,
): Promise<void> {
	assertValidTaskId(taskId);
	const validated = TaskEvidenceSchema.parse({ ...evidence, taskId });
	await _internals.appendTaskGateRequirementsReceiptIfNeeded(
		directory,
		taskId,
		null,
		validated,
		event,
	);
}

/**
 * Creates or updates .swarm/evidence/{taskId}.json with a gate pass entry.
 * If file doesn't exist: creates with required_gates from deriveRequiredGates(gate).
 * If file exists: merges gate entry, expands required_gates via expandRequiredGates.
 * Atomic write: temp file + rename.
 */
export async function recordGateEvidence(
	directory: string,
	taskId: string,
	gate: string,
	sessionId: string,
	turbo?: boolean,
	options: {
		expectedGeneration?: number;
		transitionId?: string;
		ensureDefaultStageB?: boolean;
		routeBinding?: ReviewRouteEvidence;
		routeComplete?: boolean;
		beforeCommit?: (event: TaskWorkflowTransitionEvent) => void | Promise<void>;
		/**
		 * Recompute route completeness against durable siblings while the task
		 * evidence lock is held. The pre-lock boolean remains a fallback for
		 * callers that do not opt into the lock-scoped refresh.
		 */
		resolveRouteComplete?: () => boolean | Promise<boolean>;
	} = {},
): Promise<void> {
	assertValidTaskId(taskId);
	if (
		shouldTreatGateAsStageB(gate) &&
		typeof options.expectedGeneration !== 'number'
	) {
		throw new Error(
			`TASK_WORKFLOW_GENERATION_REQUIRED: ${gate} for task ${taskId} must be bound at dispatch`,
		);
	}

	await transitionTaskWorkflowEvidence(
		directory,
		taskId,
		shouldTreatGateAsStageB(gate)
			? {
					type: 'stage_b_completed',
					gate,
					sessionId,
					routeBinding: options.routeBinding,
					routeComplete: options.routeComplete,
					turbo,
					ensureDefaultStageB: options.ensureDefaultStageB,
					expectedGeneration: options.expectedGeneration as number,
					transitionId: options.transitionId,
				}
			: {
					type: 'gate_recorded',
					gate,
					sessionId,
					turbo,
					expectedGeneration: options.expectedGeneration,
					transitionId: options.transitionId,
				},
		{
			beforeCommit: async (event) => {
				await options.beforeCommit?.(event);
				if (
					event.type === 'stage_b_completed' &&
					options.resolveRouteComplete
				) {
					event.routeComplete = await options.resolveRouteComplete();
				}
			},
		},
	);

	telemetry.gatePassed(sessionId, gate, taskId);
}

/**
 * Records a TODO-gate scan for a task (issue #2581 producer API). Merges
 * `scan` into `.swarm/evidence/{taskId}.json` as a supplementary no-event
 * write: existing gates, workflow state, and all other fields are preserved
 * byte-for-byte; a missing file is created with a default workflow. Uses the
 * same lock + atomic write discipline as every other flat-file writer and
 * fails closed through `assertTaskEvidenceWriteAllowed` while a coder
 * settlement, terminal commit, or task repair WAL owns the task's evidence.
 */
export async function recordTodoScanEvidence(
	directory: string,
	taskId: string,
	scan: TodoScanEvidence,
): Promise<void> {
	assertValidTaskId(taskId);
	await withTaskEvidenceTransaction(
		directory,
		taskId,
		'todo_scan_recorded',
		async (transaction) => {
			const existing = transaction.read();
			const base: TaskEvidence = existing ?? {
				taskId,
				required_gates: [],
				gates: {},
				workflow: createDefaultWorkflowMetadata(new Date().toISOString()),
			};
			if (!transaction.save) {
				throw new Error(
					`TASK_EVIDENCE_SAVE_UNAVAILABLE: transaction for task ${taskId} does not support supplementary writes`,
				);
			}
			await transaction.save({ ...base, todo_scan: scan });
		},
	);
}

/**
 * Compatibility API for a settled non-gate dispatch. Coder callers represent
 * an accepted mutation and therefore rotate the workflow generation; mere
 * attempts must call `transitionTaskWorkflowEvidence(dispatch_attempted)` and
 * failed/no-op settlements must use `dispatch_no_mutation` instead.
 */
export async function recordAgentDispatch(
	directory: string,
	taskId: string,
	agentType: string,
	turbo?: boolean,
	context: GateDerivationContext = {},
): Promise<void> {
	assertValidTaskId(taskId);
	const expectedGeneration = getTaskWorkflowSnapshot(
		await readTaskEvidence(directory, taskId),
	).generation;

	await transitionTaskWorkflowEvidence(
		directory,
		taskId,
		agentType === 'coder'
			? {
					type: 'accepted_mutation',
					agentType,
					turbo,
					context,
					expectedGeneration,
				}
			: {
					type: 'dispatch_attempted',
					agentType,
					turbo,
					context,
					expectedGeneration,
				},
	);
}

/**
 * Returns the TaskEvidence for a task, or null if file missing or parse error.
 * Never throws.
 *
 * Note this collapses "no evidence file" and "evidence file is unreadable" into the
 * same `null`, which degrades two delegation-gate checks when an older build reads
 * evidence carrying a `workflow.state` it does not recognise. Tracked in #2199 — do
 * not "fix" this by rethrowing here: two call sites iterate every task in the plan,
 * so one corrupt file would block dispatch for all of them. The fix is a separate
 * discriminated reader (`readTaskEvidenceState`) used at the two affected sites.
 */
export async function readTaskEvidence(
	directory: string,
	taskId: string,
): Promise<TaskEvidence | null> {
	const state = await readTaskEvidenceState(directory, taskId);
	return state.kind === 'ok' ? state.evidence : null;
}

/**
 * Discriminated task-evidence read (issue #2470 / #2199): distinguishes
 * "no evidence file exists" (`missing`) from "evidence exists but is corrupt,
 * unreadable, or from an incompatible build" (`unparseable`) so the
 * delegation-gate guard sites can fail closed on the latter without changing
 * the fail-open behavior callers rely on for the former.
 *
 * Classification mirrors readTaskEvidenceRaw: ENOENT and ENAMETOOLONG are
 * "no file can exist" → missing (no telemetry — like readTaskEvidenceRaw,
 * ENAMETOOLONG is intentionally silent on the gateParseError channel);
 * a taskId that fails the grammar also classifies as missing (it cannot
 * produce a valid evidence filename, so no file can exist — repair_gate_evidence
 * could never fix a format problem, so "corrupt" would misdirect operators);
 * everything else — malformed
 * JSON, Zod rejection of a newer `workflow.state` (version skew), permission
 * errors — is `unparseable` and emits telemetry.gateParseError
 * exactly once before being returned (not thrown).
 */
export type TaskEvidenceReadState =
	| { kind: 'ok'; evidence: TaskEvidence }
	| { kind: 'missing' }
	| { kind: 'unparseable'; evidencePath: string; error: unknown };

export async function readTaskEvidenceState(
	directory: string,
	taskId: string,
): Promise<TaskEvidenceReadState> {
	try {
		assertValidTaskId(taskId);
	} catch {
		// No valid filename can exist for a grammar-invalid taskId (see the
		// #1729 "file cannot exist" rationale), so this is missing, not
		// corrupt evidence.
		return { kind: 'missing' };
	}
	try {
		const pair = readAuthenticatedFiles(
			taskEvidenceBinding(directory, taskId),
			taskEvidencePairPaths(taskId),
		);
		const bytes = pair[0]?.bytes;
		if (bytes === null || bytes === undefined) return { kind: 'missing' };
		const evidence = parseTaskEvidence(bytes.toString('utf8'), taskId);
		return { kind: 'ok', evidence };
	} catch (error) {
		const evidencePath = getEvidencePathSafe(directory, taskId);
		const code = (error as NodeJS.ErrnoException).code;
		// ENOENT: no evidence file. ENAMETOOLONG: the taskId cannot produce a
		// valid filename on this platform (readTaskEvidenceRaw precedent,
		// issue #1729) — the file cannot exist, so treat it as missing.
		if (code === 'ENOENT' || code === 'ENAMETOOLONG') {
			return { kind: 'missing' };
		}
		telemetry.gateParseError(taskId, error as Error);
		return { kind: 'unparseable', evidencePath, error };
	}
}

/** Best-effort evidence path for diagnostics; never throws. */
function getEvidencePathSafe(directory: string, taskId: string): string {
	try {
		return getEvidencePath(directory, taskId);
	} catch {
		return `${directory}/.swarm/evidence/${taskId}.json`;
	}
}

/**
 * Returns the TaskEvidence for a task, or null if the file does not exist (ENOENT).
 * Throws on malformed JSON, permission errors, or other non-ENOENT issues.
 * Used by checkReviewerGate for evidence-first gate checking with proper error handling.
 */
export function readTaskEvidenceRaw(
	directory: string,
	taskId: string,
): TaskEvidence | null {
	assertValidTaskId(taskId);
	try {
		const pair = readAuthenticatedFiles(
			taskEvidenceBinding(directory, taskId),
			taskEvidencePairPaths(taskId),
		);
		const bytes = pair[0]?.bytes;
		return bytes === null || bytes === undefined
			? null
			: parseTaskEvidence(bytes.toString('utf8'), taskId);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// ENOENT: no evidence file → fall through to session state.
		// ENAMETOOLONG: the taskId produces a filename exceeding the platform's
		// NAME_MAX (255 bytes on HFS+/APFS/ext4/NTFS). The file cannot exist,
		// so treat it as missing rather than corrupt (issue #1729: a 999-char
		// taskId was reported as "corrupt or unreadable" on macOS instead of
		// falling through to the session-state gate check).
		if (code === 'ENOENT' || code === 'ENAMETOOLONG') return null;
		throw error;
	}
}

/**
 * Returns true only when every required_gate has a matching gates entry.
 * Returns false if no evidence file exists.
 */
export async function hasPassedAllGates(
	directory: string,
	taskId: string,
	currentDeclaredFiles?: readonly string[] | null,
): Promise<boolean> {
	const evidence = await readTaskEvidence(directory, taskId);
	if (!evidence) return false;
	if (!Array.isArray(evidence.required_gates)) return false;
	if (currentDeclaredFiles === undefined) {
		// Scope-free callers retain the legacy advisory-gate behavior, but a
		// no-mutation marker is never proof without an explicit empty scope.
		if (deriveApplicableGateSet(evidence).readOnlyNoMutation) return false;
		return hasAllRequiredGatesPassed(evidence.required_gates, evidence.gates);
	}
	return (
		deriveApplicableGateSet(evidence, { currentDeclaredFiles }).missingGates
			.length === 0
	);
}

export function compareTaskWorkflowStateRank(
	left: TaskWorkflowState,
	right: TaskWorkflowState,
): number {
	return WORKFLOW_STATE_RANK[left] - WORKFLOW_STATE_RANK[right];
}

/**
 * Single shared predicate: is this task durably exempt from the test-engineer
 * gate? Every consumption site (route allocation, completion gate, recovery,
 * foreground settlement, Stage-B ingest) MUST use this so they agree.
 *
 * Both conditions are required. `test_engineer_exempt` is recomputed only on
 * coder events, while `required_gates` only ever grows. A task that was exempt
 * at coder settlement can therefore later gain a required `test_engineer`
 * gate while the flag is still true; the flag alone would then let reviewer-only
 * evidence advance it with the test-engineer gate missing.
 *
 * The flag is read from the unauthenticated `.swarm/evidence/<task>.json`
 * (no MAC); nullish evidence is never exempt.
 */
export function isTestEngineerDurablyExempt(
	evidence:
		| {
				test_engineer_exempt?: boolean;
				required_gates?: readonly string[];
		  }
		| null
		| undefined,
): boolean {
	return (
		evidence?.test_engineer_exempt === true &&
		!(evidence.required_gates ?? []).includes('test_engineer')
	);
}
