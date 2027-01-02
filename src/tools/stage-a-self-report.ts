/**
 * Tool-side Stage A self-report for `pre_check_batch`.
 *
 * OpenCode 2.3.1/2.3.2 regression (anomalyco/opencode#65742): tool calls
 * invoked NESTED inside a Code Mode `execute` program no longer dispatch
 * plugin `tool.execute.before`/`tool.execute.after` hooks (they did in
 * 2.3.0). The guardrails hook chain is the plugin's only Stage A receipt
 * producer, so on affected hosts every gate run an agent makes through
 * `execute` — the common architect pattern — completed green while the
 * Stage A workflow attribution silently never fired: no pending-gate-task
 * correlation, no `stage_a_passed` transition, no route event, and no
 * advisory, wedging the task later at the Stage B dispatch
 * (TASK_WORKFLOW_STAGE_A_REQUIRED) with nothing pointing back to the cause.
 *
 * This module re-issues the same receipt from INSIDE the tool, where the
 * code always runs regardless of hook dispatch. It mirrors the guardrails
 * `toolBefore`/`toolAfter` attribution chain (session currentTaskId, then
 * the durable COMMITTED-settlement fallback) and is deliberately idempotent
 * with the hook path for hosts where hooks still fire:
 *
 * - a duplicate guard skips the transition when the snapshot already shows
 *   a `pre-check*` Stage A pass for the same generation (route event
 *   `duplicate_result`);
 * - the reducer's `stage_a_passed` from `pre_check_passed` arm is an
 *   idempotent no-op, so a hook-side write racing a tool-side write is
 *   harmless;
 * - route events may legitimately double (one per producer) — they are
 *   bounded diagnostic lines, never control flow.
 *
 * Fail-open by contract: this module must never break or delay a gate run
 * beyond its own bounded I/O — every error path is warn-only.
 */

import {
	type BackgroundDelegationRecord,
	isTerminalDelegationStatus,
	readDelegations,
} from '../background/pending-delegations';
import { scopeSetContainsFile } from '../background/stage-b-gates';
import { changedFilesSinceSnapshot } from '../background/workspace-snapshot';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../gate-evidence';
import {
	emitDurableAttributionAdvisory,
	_internals as guardrailsInternals,
} from '../hooks/guardrails';
import { decodePreCheckResult } from '../hooks/guardrails/pre-check-result';
import {
	recordStageAGateRoute,
	type StageAGateRoute,
} from '../hooks/guardrails/stage-a-route';
import { swarmState } from '../state';
import { warn } from '../utils';
import { isStrictTaskId } from '../validation/task-id';

export interface ToolSideStageAInput {
	/** Calling session — always present in host invocations (the call site
	 * gates on it); used for currentTaskId resolution and advisory push. */
	sessionID: string;
	/** Resolved project root the gate run targeted. */
	directory: string;
	/** The tool's own serialized result — decoded with the same decoder the
	 * hook uses, so verdict semantics (sast_degraded, preexisting proofs,
	 * truncation) are identical. */
	serializedResult: string;
	/** The gate run's file scope, for the durable fallback attribution. */
	files: string[] | undefined;
	/** Bounded identifier for the route-event lines (the host call id is not
	 * visible inside the tool). */
	toolCallId: string;
}

function emitRoute(
	input: ToolSideStageAInput,
	route: StageAGateRoute,
	taskId: string | null,
): void {
	recordStageAGateRoute(input.directory, {
		route,
		sessionID: input.sessionID,
		callID: input.toolCallId,
		taskId,
		guardrailsEnabled: true,
	});
}

/**
 * Report a completed `pre_check_batch` run to the Stage A workflow.
 * Never throws; never mutates the gate result.
 */
export async function reportToolSideStageA(
	input: ToolSideStageAInput,
): Promise<void> {
	try {
		const verdict = decodePreCheckResult(input.serializedResult);
		// Only verdicts carry a Stage A receipt: a pass or a fail. Invalid or
		// skipped batches hold no verdict (hook parity).
		if (verdict.kind !== 'pass' && verdict.kind !== 'fail') return;

		// Task resolution, mirroring the guardrails toolBefore chain minus the
		// hook-only epic/parallel wave attribution (single-task sessions — the
		// shape the Code Mode regression wedges — resolve through the session
		// task or the durable COMMITTED-settlement fallback).
		let taskId: string | undefined;
		const currentTaskId = swarmState.agentSessions.get(
			input.sessionID,
		)?.currentTaskId;
		// 2026-11-27 (task 2.17): the session task binding outlives its task —
		// nothing clears currentTaskId when the task completes, so a green gate
		// run for a LATER task resolved the STALE id and the transition threw
		// TASK_WORKFLOW_CODER_MUTATION_REQUIRED from the terminal state: an
		// advisory nobody reads, no route event, no durable trace — the pass
		// was silently dropped while the real task stayed wedged. A terminal
		// session task (or one whose Stage A pass is already recorded) can
		// never take this receipt, so the durable fallback gets the chance it
		// would have had without the stale binding.
		let staleCurrentTask = false;
		if (currentTaskId && isStrictTaskId(currentTaskId)) {
			taskId = currentTaskId;
			const sessionTaskSnapshot = getTaskWorkflowSnapshot(
				await readTaskEvidence(input.directory, currentTaskId),
			);
			if (
				sessionTaskSnapshot.state === 'complete' ||
				sessionTaskSnapshot.state === 'closed' ||
				(sessionTaskSnapshot.state === 'pre_check_passed' &&
					sessionTaskSnapshot.lastOutcome === 'stage_a_passed')
			) {
				staleCurrentTask = true;
			}
		}
		if (!taskId || staleCurrentTask) {
			const fallback = await guardrailsInternals.resolveDurableGateTaskId(
				input.directory,
				input.files ?? null,
			);
			if (
				fallback &&
				'taskId' in fallback &&
				fallback.taskId !== currentTaskId
			) {
				taskId = fallback.taskId;
			}
			// Terminal-settlement wedge (the 2026-11-23 swarm_communication_debug
			// pattern): the durable fallback matched a task whose COMMITTED
			// settlement settled terminal while its workflow sits at
			// idle/blocked. The mechanical stage_a_passed write is fail-closed
			// from those states, so mirror the guardrails toolBefore handling —
			// no mechanical write, the wedge advisory with the sanctioned
			// recover_stage_a_task remediation, and the wedge route event. On
			// regressed hosts (nested Code Mode calls) this module is the ONLY
			// producer, so without this arm the wedge is indistinguishable from
			// an ad-hoc gate run.
			if (fallback && 'awaitingStageA' in fallback) {
				const wedge = fallback.awaitingStageA;
				emitDurableAttributionAdvisory(
					input.sessionID,
					`${input.directory}\u0000stage-a-terminal-settlement\u0000${wedge}`,
					`STAGE A WEDGE (TERMINAL SETTLEMENT): this gate run matches task ${wedge}'s declared settlement scope, but the task's workflow sits at idle/blocked behind its terminal COMMITTED coder settlement${fallback.acceptedSettlement ? '' : ' (no mutation attributed)'} — the mechanical Stage A write cannot fire from that state, so a passing pre_check_batch result will NOT be recorded as Stage A evidence. Remediation: run recover_stage_a_task({task_id:"${wedge}", reason:"…"}) when the settlement (or a chain-verified requirements receipt) still justifies Stage A — architect-only, audited; otherwise dispatch a coder round that performs a real in-scope mutation, then re-run pre_check_batch.`,
				);
				emitRoute(input, 'terminal_settlement_wedge', wedge);
				return;
			}
			// ambiguous / unbound durable states stay unattributed here: the
			// hook-side toolBefore advisories cover them on hosts where hooks
			// fire; on regressed hosts the no-correlation advisory below still
			// communicates that the receipt was dropped.
		}

		if (!taskId) {
			// The silent-wedge communication fix, now reachable for nested
			// Code Mode calls: a PASS that cannot be attributed must not look
			// like success. Same contract as the guardrails toolAfter advisory.
			if (verdict.kind === 'pass') {
				emitDurableAttributionAdvisory(
					input.sessionID,
					`${input.directory}\u0000stage-a-unattributed-pass`,
					'STAGE A RECEIPT NOT ATTRIBUTED: pre_check_batch passed but the result could not be attributed to any task — no session task correlation (in-memory state wiped by a restart or reset, or the tool call bypassed the plugin tool hooks) and no durable settlement candidate (background-dispatched coder rounds write no settlement WAL). The green result was NOT recorded as Stage A evidence; reviewer/test_engineer dispatches will be denied with TASK_WORKFLOW_STAGE_A_REQUIRED. Remediation: if a background coder round for this task just completed, run /swarm recover <task> to settle its stale settlement, then re-run pre_check_batch; otherwise dispatch a coder round that performs a real in-scope mutation, then re-run pre_check_batch. If this was an ad-hoc gate run with no task in flight, no action is needed.',
				);
			}
			emitRoute(input, 'no_task_correlation', null);
			return;
		}

		const snapshot = getTaskWorkflowSnapshot(
			await readTaskEvidence(input.directory, taskId),
		);

		// Mis-settled background completion reconciliation: the pre-fix
		// directory-scope attribution bug recorded real mutations as
		// dispatch_no_mutation (the durable evidence still shows it), leaving
		// the task wedged at idle with the coder's changes in the working
		// tree and no path to Stage A. When the last workflow transition is a
		// background-coder no-mutation settlement, re-derive that record's
		// attribution with the fixed predicate and record the accepted
		// mutation it should have carried — the wedge then heals on this very
		// gate run instead of demanding a fresh coder round or a human
		// /swarm recover.
		//
		// #4166: the same heal now covers the terminal-booking shape
		// (`background-coder-terminal:<eventId>`): a background coder round
		// whose terminal landed as stale/error AFTER real committed work.
		// The completion observer's failed-terminal arm books the retry
		// accounting (dispatch_no_mutation) but the ingestion-side
		// settlement never ran, so until this extension the task wedged
		// exactly like the mis-settled shape — human-only /swarm recover
		// (field: 2026-12-12 task 3.6.1: commit landed, record flipped
		// stale, no coderSettlement, no requirements receipt).
		let effectiveSnapshot = snapshot;
		if (
			verdict.kind === 'pass' &&
			snapshot.state === 'idle' &&
			snapshot.lastOutcome === 'dispatch_no_mutation' &&
			typeof snapshot.lastTransitionId === 'string' &&
			(snapshot.lastTransitionId.startsWith('background-coder:') ||
				snapshot.lastTransitionId.startsWith('background-coder-terminal:'))
		) {
			const reconciled = await reconcileMisSettledBackgroundMutation(
				input.directory,
				taskId,
				snapshot,
				input,
			);
			if (reconciled) effectiveSnapshot = reconciled;
		}

		// Duplicate guard (hook-path idempotency): a Stage A pass already
		// recorded for this generation by either producer needs no second
		// transition.
		if (
			verdict.kind === 'pass' &&
			effectiveSnapshot.state === 'pre_check_passed' &&
			effectiveSnapshot.lastOutcome === 'stage_a_passed' &&
			typeof effectiveSnapshot.lastTransitionId === 'string' &&
			effectiveSnapshot.lastTransitionId.startsWith('pre-check')
		) {
			emitRoute(input, 'duplicate_result', taskId);
			return;
		}

		// 2026-11-27 (task 2.18 retry-circuit wedge): an infrastructure-only
		// pre_check failure (gate execution/persistence error — nothing about
		// the coder's content was rejected) must not consume the task's retry
		// budget or wedge its workflow state. The tool-side writer applies
		// the same rule as the guardrails hook writer: no stage_a_failed
		// transition at all; retryCount, retryHistory, lastOutcome, and the
		// state stay untouched; the architect sees a bounded route event plus
		// an always-visible advisory and re-runs the gate once the
		// environment is repaired.
		if (verdict.kind === 'fail' && verdict.cause === 'infrastructure') {
			emitRoute(input, 'pre_check_infra_failed', taskId);
			emitDurableAttributionAdvisory(
				input.sessionID,
				`${input.directory}\u0000stage-a-infra-failed`,
				`STAGE A FAILED ON INFRASTRUCTURE for task ${taskId}: pre_check_batch failed on a gate execution/persistence error (e.g. a missing tool, a scan-process failure, or an evidence-bundle write error), not on the code under gate. The task's retry budget and workflow state are UNTOUCHED — do not re-dispatch a coder for this. Remediation: repair the environment or the reported storage condition, then re-run pre_check_batch.`,
			);
			return;
		}

		try {
			await transitionTaskWorkflowEvidence(input.directory, taskId, {
				type: verdict.kind === 'pass' ? 'stage_a_passed' : 'stage_a_failed',
				expectedGeneration: effectiveSnapshot.generation,
				transitionId: `pre-check-tool:${input.toolCallId}`,
			});
			emitRoute(
				input,
				verdict.kind === 'pass' ? 'valid_pass' : 'pre_check_failed',
				taskId,
			);
		} catch (transitionError) {
			const message =
				transitionError instanceof Error
					? transitionError.message
					: String(transitionError);
			if (message.includes('TASK_WORKFLOW_CODER_MUTATION_REQUIRED')) {
				// The observed 2.3.2 wedge tail: the gate is green and the task
				// resolves, but the workflow holds no accepted coder mutation
				// for this generation — typically a background coder round that
				// completed without settling (its settlement WAL is stale).
				// Without this advisory the architect sees only a much later
				// TASK_WORKFLOW_STAGE_A_REQUIRED denial with a remediation that
				// does not terminate.
				emitDurableAttributionAdvisory(
					input.sessionID,
					`${input.directory}\u0000stage-a-mutation-required`,
					`STAGE A WRITE FAILED (TASK_WORKFLOW_CODER_MUTATION_REQUIRED) for task ${taskId}: pre_check_batch ${
						verdict.kind === 'pass' ? 'passed' : 'failed'
					} but no accepted coder mutation is recorded for the current generation. If a background coder round was cancelled or rejected, or its settlement never landed and the tree is unchanged, run /swarm recover ${taskId}, then re-run pre_check_batch. Otherwise dispatch a coder round that performs a real in-scope change, then re-run pre_check_batch.`,
				);
			} else {
				warn(
					'pre_check_batch: tool-side Stage A transition rejected (fail-open)',
					{
						taskId,
						error: message.slice(0, 120),
					},
				);
			}
		}
	} catch (error) {
		warn('pre_check_batch: tool-side Stage A self-report failed (fail-open)', {
			error:
				error instanceof Error
					? error.message.slice(0, 120)
					: String(error).slice(0, 120),
		});
	}
}

/**
 * True when `other` may have written to the working tree after `round`, so the
 * edits cannot be credited to `round`: it was dispatched at the same time or
 * later, its run is still open, or its run ended later. `updatedAt` cannot decide
 * this, because a notice lease raises it (#4379). Every role counts:
 * test_engineer, docs and designer write files too. A missing end time is read
 * in the direction that refuses the repair.
 */
function mayOwnLaterEdits(
	other: BackgroundDelegationRecord,
	round: BackgroundDelegationRecord,
): boolean {
	if (other.correlationId === round.correlationId) return false;
	if (other.createdAt >= round.createdAt) return true;
	if (!other.terminalResult && !isTerminalDelegationStatus(other.status)) {
		return true;
	}
	const otherEnd = other.terminalResult?.recordedAt ?? other.updatedAt;
	return otherEnd > (round.terminalResult?.recordedAt ?? round.createdAt);
}

/**
 * Reconcile a mis-settled background coder completion: the last workflow
 * transition is a `background-coder:*` `dispatch_no_mutation` — or, since
 * #4166, the terminal-booking shape `background-coder-terminal:<eventId>`
 * the completion observer's failed/stale-terminal arm writes — but the
 * delegation record's baseline re-derived with the fixed directory-aware
 * attribution shows real in-scope changes. Records the accepted mutation the
 * completion should have carried and returns the updated snapshot — or null
 * when nothing reconciles (record missing, another run may own later edits,
 * baseline unreadable, or genuinely no in-scope change). Fail-open, never throws.
 *
 * Record resolution by shape: the settlement shape keys on the correlationId
 * embedded in the transition id; the terminal-booking shape keys on the
 * terminal event id the observer processed, matched against the record's
 * own `terminalResult.eventId` (the durable identity of the terminal that
 * produced the booking). The terminal shape reconciles ONLY for `stale` and
 * `error` terminals: cancelled (host/user abort) and rejected rounds were
 * deliberately stopped, so they return null and keep the recover remediation.
 */
async function reconcileMisSettledBackgroundMutation(
	directory: string,
	taskId: string,
	snapshot: ReturnType<typeof getTaskWorkflowSnapshot>,
	input: ToolSideStageAInput,
): Promise<ReturnType<typeof getTaskWorkflowSnapshot> | null> {
	try {
		const lastTransitionId = snapshot.lastTransitionId!;
		const taskRecords = readDelegations(directory).filter(
			(record) =>
				record.evidenceTaskId === taskId || record.planTaskId === taskId,
		);
		const record = lastTransitionId.startsWith('background-coder-terminal:')
			? taskRecords.find(
					(candidate) =>
						candidate.terminalResult?.eventId ===
							lastTransitionId.slice('background-coder-terminal:'.length) &&
						// The observer books this shape for EVERY non-completed
						// terminal. Only stale/error are unintended losses of a
						// round's settlement; cancelled (host/user abort) and
						// rejected rounds were deliberately stopped, so partial
						// edits must not be credited as an accepted mutation.
						(candidate.terminalResult?.status === 'stale' ||
							candidate.terminalResult?.status === 'error'),
				)
			: taskRecords.find(
					(candidate) =>
						candidate.correlationId ===
						lastTransitionId.slice('background-coder:'.length),
				);
		if (!record?.taskChangeContext) return null;
		if (taskRecords.some((other) => mayOwnLaterEdits(other, record))) {
			return null;
		}
		const observed = changedFilesSinceSnapshot(
			directory,
			record.taskChangeContext.baseline,
		);
		if (observed === null) return null;
		const declared = new Set(record.taskChangeContext.declaredFiles ?? []);
		const attributed = observed.filter((file) =>
			scopeSetContainsFile(declared, file),
		);
		if (attributed.length === 0) return null;
		const updated = await transitionTaskWorkflowEvidence(directory, taskId, {
			type: 'accepted_mutation',
			agentType: 'coder',
			// Issue #4202 AC4: name the coder dispatch this reconcile settles.
			context: { settlesCoderDispatchId: `coder:${record.callID}` },
			expectedGeneration: snapshot.generation,
			transitionId: `background-coder-reconcile:${record.correlationId}`,
		});
		emitDurableAttributionAdvisory(
			input.sessionID,
			`${directory}\u0000stage-a-reconciled`,
			`STAGE A RECONCILED for task ${taskId}: its last background coder completion had been mis-settled as dispatch_no_mutation (settlement shape: the pre-fix directory-scope attribution bug; terminal shape #4166: a stale/errored terminal after real committed work whose settlement never ran); ${attributed.length} changed file(s) under the declared scope are now recorded as the accepted mutation, and this green pre_check_batch records stage_a_passed. No /swarm recover or fresh coder round needed.`,
		);
		return getTaskWorkflowSnapshot(updated);
	} catch (error) {
		warn(
			'pre_check_batch: mis-settled background completion reconciliation skipped (fail-open)',
			{
				taskId,
				error:
					error instanceof Error
						? error.message.slice(0, 120)
						: String(error).slice(0, 120),
			},
		);
		return null;
	}
}
