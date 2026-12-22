/**
 * Update task status tool for changing the status of individual tasks in a plan.
 * Allows agents to mark tasks as pending, in_progress, completed, or blocked.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolContext, ToolDefinition } from '@opencode-ai/plugin/tool';
import { z } from 'zod';
import {
	isReviewRouteEnforcementEnabled,
	resolveStageBBarrierRouteEvidence,
} from '../background/stage-b-barrier-evidence.js';
import { loadPluginConfig } from '../config/loader';
import type { RuntimePlan, TaskStatus } from '../config/plan-schema';
import { stripKnownSwarmPrefix } from '../config/schema';
import { promoteContextMapTaskReleaseLocked } from '../context-map/post-agent-update.js';
import { getProfileLookupForIdentity } from '../db/qa-gate-profile.js';
import {
	isLegacyTaskGateRequirementsChain,
	readTaskGateRequirementsReceiptsSync,
	routeEvidenceFromTaskGateRequirements,
	sessionRouteEvidenceFromTaskGateRequirements,
	type TaskGateRequirementsReceipt,
} from '../evidence/task-gate-requirements.js';
import {
	deriveApplicableGateSet,
	evidenceStampedForDifferentPlan,
	externalProofCurrent,
	getTaskWorkflowSnapshot,
	isExternalEvidenceInitialCompletionEligible,
	isReadOnlyNoMutationEligible,
	isTestEngineerDurablyExempt,
	readCurrentTaskDeclaredFiles,
	readTaskEvidenceRaw,
	resolveCurrentPlanIdentitySync,
	TASK_GATE_REQUIREMENTS_RECONSTRUCTION_SENTINEL,
	transitionTaskWorkflowEvidence,
} from '../gate-evidence.js';
import { hasDeclaredDiffScope, validateDiffScope } from '../hooks/diff-scope';
import { validateSwarmPath } from '../hooks/utils.js';
import { tryAcquireLock } from '../parallel/file-locks.js';
import { loadPlan, updateTaskStatus } from '../plan/manager';
import { formatLegacyQaBindingRecovery } from '../qa-gate/recovery.js';
import {
	enforcePersistedReviewRouteReceipt,
	enforceReviewRouteReceipt,
	readReviewRouteReceiptSync,
} from '../review/routing-enforcement.js';
import { stageBRouteSupersessionReason } from '../review/stage-b-route-settlement.js';
import {
	recordTaskAttempt,
	type TaskAttemptInput,
} from '../services/run-memory.js';
import {
	type AgentSessionState,
	advanceTaskState,
	ensureAgentSession,
	getAgentSession,
	getModifiedFilesForTask,
	getSettledStageBRouteEvidence,
	getTaskState,
	hasBothStageBCompletions,
	hasModifiedFilesForTask,
	isStageBRouteRequired,
	mergeStageBRouteEvidence,
	recordStageBCompletion,
	startAgentSession,
	swarmState,
	updateTaskWorkflowCache,
} from '../state';
import {
	type ReviewerGateEvidenceKind,
	type ReviewerGateReasonCode,
	telemetry,
} from '../telemetry.js';
import * as logger from '../utils/logger.js';
import {
	assertProjectRoot,
	hasExplicitProjectBoundary,
	isStrictPathDescendant,
} from '../utils/project-boundary';
import { validateTaskIdFormat as _validateTaskIdFormat } from '../validation/task-id';
import { recoverCoderSettlement } from '../workflow/coder-settlement.js';
import { applySessionWorkflowView } from '../workflow/session-view.js';
import {
	recoverPreparedTaskRepair,
	recoverPreparedTaskRepairUnderPlanLock,
	repairTaskWorkflowUnderPlanLock,
} from '../workflow/task-repair.js';
import {
	commitTaskTerminalUnderPlanLock,
	recoverPreparedTaskTerminal,
	recoverPreparedTaskTerminalUnderPlanLock,
} from '../workflow/task-terminal.js';
import { readWorkflowWalFile } from '../workflow/workflow-wal-file.js';
import { createSwarmTool } from './create-tool';
import { resolveWorkingDirectory } from './resolve-working-directory';

/**
 * Internal seams for test injection.
 * Tests should save/restore these in beforeEach/afterEach rather than using
 * module-scope vi.mock, which leaks across files in Bun's shared test runner.
 */
export const _internals = {
	tryAcquireLock,
	updateTaskStatus,
	resolveWorkingDirectory,
	loadPlan,
	readTaskEvidenceRaw,
	hasPassedDurableGateEvidence,
	emitReviewerGateDecision: telemetry.reviewerGateDecision,
	recordTaskAttempt,
};

/**
 * Record a task outcome to run memory without ever changing the tool's result.
 *
 * `recordTaskAttempt` is fail-open by contract, but this wrapper must not
 * depend on that: it is reached through the `_internals` DI seam, which a test
 * (or future caller) can replace with something that throws. Both remaining
 * call sites are the gate-block paths below, and both sit outside any try
 * block, so without this catch a throw would turn a clean "gate blocked"
 * result into a rejected tool call. Terminal outcomes are not recorded here —
 * see `plan/manager.updateTaskStatus`.
 */
async function recordRunMemoryOutcome(
	directory: string,
	input: TaskAttemptInput,
): Promise<void> {
	try {
		await _internals.recordTaskAttempt(directory, input);
	} catch (_error) {
		// Advisory-only — run-memory bookkeeping never alters the tool result.
	}
}

function syncCallerWorkflowFromEvidence(
	sessionId: string | undefined,
	taskId: string,
	evidence: ReturnType<typeof readTaskEvidenceRaw>,
): void {
	if (!sessionId) return;
	const callerSession = ensureAgentSession(sessionId);
	const workflow = getTaskWorkflowSnapshot(evidence);
	// Unconditional by design: these legs run right after the same call
	// recovered the durable evidence, so the snapshot IS the just-written
	// authority (the Stage A recovery writers' predicate lives in
	// workflow/session-view.ts — issue #3043).
	applySessionWorkflowView(callerSession, taskId, workflow);
}

async function hasPreparedWorkflowWal(
	directory: string,
	taskId: string,
	kind: 'task-repair' | 'task-terminal',
): Promise<boolean> {
	return (await readPreparedWorkflowWal(directory, taskId, kind)) !== null;
}

async function readPreparedWorkflowWal(
	directory: string,
	taskId: string,
	kind: 'task-repair' | 'task-terminal',
) {
	const walPath = validateSwarmPath(
		directory,
		kind === 'task-repair'
			? `task-repairs/${taskId}.json`
			: `task-terminals/${taskId}.json`,
	);
	const wal = await readWorkflowWalFile(kind, walPath, taskId);
	return wal?.state === 'PREPARED' ? wal : null;
}

/**
 * Resolve the task's `files_touched` from a loaded plan, for the run-memory
 * fingerprint (so the same task ID against a different file set is
 * distinguishable across plans). Used only by the gate-block paths below;
 * terminal outcomes are recorded in `plan/manager.updateTaskStatus`.
 */
function resolveRunMemoryFileTargets(
	plan: RuntimePlan | null,
	taskId: string,
): string[] {
	return (
		plan?.phases
			.flatMap((phase) => phase.tasks)
			.find((candidate) => candidate.id === taskId)?.files_touched ?? []
	);
}

/**
 * Arguments for the update_task_status tool
 */
export interface UpdateTaskStatusArgs {
	task_id: string;
	status: string;
	working_directory?: string;
	force?: boolean;
	expected_state?: string;
	expected_generation?: number;
	target_state?: 'idle';
	reason?: string;
	transition_id?: string;
	/**
	 * #4164: force-repair-only opt-in. When true, the repair keeps the
	 * reviewer/test_engineer/critic receipts (the operator asserts the code is
	 * unchanged); default false clears every workflow gate proof. Ignored
	 * without force:true, like the other repair-only fields.
	 */
	retain_stage_b_verdicts?: boolean;
}

/**
 * Result from executing update_task_status
 */
export interface UpdateTaskStatusResult {
	success: boolean;
	message: string;
	task_id?: string;
	new_status?: string;
	current_phase?: number;
	errors?: string[];
	/**
	 * Non-blocking advisory lines (issue #2926) — e.g. the SCOPE ADVISORY
	 * disclosing that the completion's scope check ran without the session's
	 * per-task attribution record. Present on successful completions so the
	 * degraded-fallback disclosure reaches the operator on the common path.
	 */
	warnings?: string[];
	/** Present when the call failed due to lock contention. Instructs the caller to retry. */
	recovery_guidance?: string;
}

/**
 * Valid task status values
 */
const VALID_STATUSES: TaskStatus[] = [
	'pending',
	'in_progress',
	'completed',
	'blocked',
];

/**
 * Validate that the status is one of the allowed values.
 * @param status - The status to validate
 * @returns Error message if invalid, undefined if valid
 */
export function validateStatus(status: string): string | undefined {
	if (!VALID_STATUSES.includes(status as TaskStatus)) {
		return `Invalid status "${status}". Must be one of: ${VALID_STATUSES.join(', ')}`;
	}
	return undefined;
}

/**
 * Validate that task_id matches the required format (N.M or N.M.P).
 * @param taskId - The task ID to validate
 * @returns Error message if invalid, undefined if valid
 */
export function validateTaskId(taskId: string): string | undefined {
	const result = _validateTaskIdFormat(taskId);
	if (result) {
		// Preserve original error message format expected by callers
		return `Invalid task_id "${taskId}". Must match pattern N.M or N.M.P (e.g., "1.1", "1.2.3")`;
	}
	return undefined;
}

function getSettledTransitionRejection(
	taskId: string,
	currentStatus: TaskStatus,
	nextStatus: string,
	force: boolean | undefined,
): UpdateTaskStatusResult | null {
	if (
		currentStatus !== 'pending' &&
		currentStatus !== 'in_progress' &&
		nextStatus !== currentStatus
	) {
		if (nextStatus !== 'in_progress' || force !== true) {
			return {
				success: false,
				message: `Task ${taskId} is settled (${currentStatus}); backward transitions require the audited in_progress repair path.`,
				errors: [
					`Task ${taskId} is settled (${currentStatus}); to repair it to in_progress use force:true with the exact CAS and audit fields: expected_state (the workflow's current state, e.g. "pre_check_passed"), expected_generation (its current generation), target_state="idle", a non-empty reason (max 2000 chars), and a non-empty transition_id (max 200 chars) — read both from the task's evidence workflow (${taskId}).`,
				],
			};
		}
	}
	return null;
}

function isRepairRetryShape(args: UpdateTaskStatusArgs): boolean {
	return (
		args.status === 'in_progress' &&
		args.force === true &&
		typeof args.transition_id === 'string'
	);
}

/**
 * Result from checking reviewer gate presence
 */
export interface ReviewerGateResult {
	blocked: boolean;
	reason: string;
	requiredGates?: string[];
	satisfiedGates?: string[];
	missingGates?: string[];
	source?:
		| 'durable_exact_task'
		| 'legacy_compat'
		| 'turbo_policy'
		| 'external_attest';
	corrupt?: boolean;
	contradictorySignals?: string[];
	generation?: number;
	nextAction?: string;
}

/**
 * Emit one reason-coded terminal reviewer-gate decision without allowing
 * telemetry failures to change the pre-existing gate result.
 */
function reviewerGateDecision(
	taskId: string,
	sessionID: string | undefined,
	result: ReviewerGateResult,
	reasonCode: ReviewerGateReasonCode,
	evidenceKind: ReviewerGateEvidenceKind,
): ReviewerGateResult {
	try {
		_internals.emitReviewerGateDecision(
			sessionID ?? '',
			taskId,
			result.blocked,
			reasonCode,
			evidenceKind,
		);
	} catch (_error) {
		// Reviewer-gate telemetry is observational and must remain fail-open.
	}
	return result;
}

function hasPassedDurableGateEvidence(
	workingDirectory: string,
	taskId: string,
): boolean {
	const evidence = readTaskEvidenceRaw(workingDirectory, taskId);
	if (
		!evidence ||
		!Array.isArray(evidence.required_gates) ||
		evidence.required_gates.length === 0
	) {
		return false;
	}
	return evidence.required_gates.every(
		(gate) => evidence.gates?.[gate] != null,
	);
}

/**
 * Check if a task has passed required QA gates using the state machine.
 * Requires the task to be in 'tests_run' or 'complete' state, which means
 * both reviewer delegation and test_engineer runs have been recorded.
 * @param taskId - The task ID to check gate state for
 * @param workingDirectory - Optional working directory for plan.json fallback
 * @param stageBParallelEnabled - When true, also accept both-markers-present as passing (PR 2 barrier)
 * @param sessionID - Optional session ID of the current tool-execution context
 * @returns ReviewerGateResult indicating whether the gate is blocked
 */
function routeGateAllowsTask(
	directory: string | undefined,
	taskId: string,
	sessionID?: string,
): boolean {
	if (!directory) return true;
	const enforcementEnabled = (() => {
		try {
			return (
				loadPluginConfig(directory).review_routing?.enforce_receipts ?? true
			);
		} catch {
			return true;
		}
	})();
	if (!enforcementEnabled) return true;
	const requirementReceipts = (() => {
		try {
			return readTaskGateRequirementsReceiptsSync(directory, taskId);
		} catch {
			return null;
		}
	})();
	if (!requirementReceipts) return false;
	const session = sessionID
		? swarmState.agentSessions.get(sessionID)
		: undefined;
	const routeRequired = sessionID
		? session
			? isStageBRouteRequired(session, taskId)
			: false
		: [...swarmState.agentSessions.values()].some((candidate) =>
				isStageBRouteRequired(candidate, taskId),
			);
	const legacyUnrouted =
		isLegacyTaskGateRequirementsChain(requirementReceipts) && !routeRequired;
	// A session/state-only completion with no route marker or durable receipt is
	// pre-v1 compatibility state. This branch is deliberately narrower than
	// `route === null`: any positively marked task still fails closed below.
	if (!routeRequired && requirementReceipts.length === 0) return true;
	// Durable test-engineer exemption for the routed task (durable evidence
	// flag read from the unauthenticated evidence file, no MAC). An exempt task
	// never dispatches a test engineer, so route completeness must not demand
	// one — otherwise a test-engineer-listing receipt wedges completion forever.
	const durableTestEngineerExempt = (() => {
		try {
			return isTestEngineerDurablyExempt(
				readTaskEvidenceRaw(directory, taskId),
			);
		} catch {
			// Unreadable/corrupt evidence or an invalid task id fails closed.
			return false;
		}
	})();
	// Task-scoped (all sessions) view: used ONLY to discover which parent
	// sessions bound route evidence for this task. Each candidate's route check
	// below reads its own session-scoped view.
	const durableEvidence =
		routeEvidenceFromTaskGateRequirements(requirementReceipts);
	const routeAllowsSession = (
		candidateSessionID: string,
		candidateSession: AgentSessionState | undefined,
	): boolean => {
		let candidateRoute: ReturnType<typeof readReviewRouteReceiptSync>;
		try {
			candidateRoute = readReviewRouteReceiptSync({
				projectRoot: directory,
				sessionId: candidateSessionID,
				taskId,
			});
		} catch {
			return false;
		}
		// A session whose route a later parent session claimed and settled
		// may not complete the task on its own (now session-scoped) evidence.
		if (
			stageBRouteSupersessionReason({
				directory,
				sessionId: candidateSessionID,
				taskId,
				receipts: requirementReceipts,
				route: candidateRoute,
			})
		) {
			return false;
		}
		const liveEvidence = candidateSession
			? getSettledStageBRouteEvidence(candidateSession, taskId)
			: [];
		// Session-scoped: rows other parent sessions appended to the
		// task-scoped chain would fail this session-bound check with
		// ROUTE_RECEIPT_SESSION_MISMATCH.
		const sessionDurableEvidence = sessionRouteEvidenceFromTaskGateRequirements(
			requirementReceipts,
			candidateSessionID,
		);
		return enforcePersistedReviewRouteReceipt({
			projectRoot: directory,
			sessionId: candidateSessionID,
			taskId,
			receipts: mergeStageBRouteEvidence(liveEvidence, sessionDurableEvidence),
			enforcementEnabled: true,
			legacyUnrouted: false,
			requireEvidenceBindings: true,
			testEngineerExempt: durableTestEngineerExempt,
		}).canAdvance;
	};
	if (sessionID) return routeAllowsSession(sessionID, session);
	if (!routeRequired) return legacyUnrouted;
	// Older synchronous callers do not pass sessionID. Keep the route marker's
	// identity boundary intact by evaluating each marked session with its own
	// persisted receipt instead of treating the missing argument as a bypass.
	const evidenceSessionIDs = new Set(
		durableEvidence
			.map((evidence) => evidence.sessionId)
			.filter((value): value is string => Boolean(value)),
	);
	for (const [
		candidateSessionID,
		candidateSession,
	] of swarmState.agentSessions) {
		if (
			!isStageBRouteRequired(candidateSession, taskId) &&
			!evidenceSessionIDs.has(candidateSessionID)
		)
			continue;
		if (routeAllowsSession(candidateSessionID, candidateSession)) return true;
	}
	return false;
}

/**
 * The reviewer_run "all required proof exists" wedge (2.17 / 3.15 field
 * class): the gate-CLASS view is satisfied (one reviewer + one test
 * engineer bound, `Missing gates: []`), but the dispatch-time review route
 * receipt allocated MORE Stage-B slots than were dispatched — e.g.
 * SIGNATURE_CHANGE → complexity double → 2 reviewers + 2 test engineers —
 * and the Stage-B completeness barrier (`ROUTE_RECEIPT_INCOMPLETE`) refuses
 * to advance the workflow past reviewer_run. The state is then HONEST, but
 * the completion guard's contradiction message claims all proof exists and
 * sends the architect chasing a phantom ingestion delay (field: two
 * identical denials, then a blocked task).
 *
 * The diagnosis reads the same evidence the Stage-B advancement barrier
 * reads (`resolveStageBBarrierRouteEvidence`: settled live bindings merged
 * with durable task-gate bindings; pending reservations never count), with
 * evidence bindings and completeness required and the durable
 * test-engineer exemption applied. It cannot see the barrier's per-dispatch
 * route-invalidation marker (that is keyed by a callId the completion guard
 * does not have), so a route fault reads as uncovered slots here, or as the
 * classic contradiction when every slot is already bound.
 *
 * Returns null when the route is not the holder (no receipt, enforcement
 * disabled, or the route would advance). Returns a receipt diagnosis when
 * the receipt exists but cannot be read or authenticated, because no other
 * refusal arm reports that at this state and the classic contradiction
 * would otherwise claim all proof exists.
 */
interface RouteAllocationDiagnosis {
	contradiction: string;
	nextAction: string;
}

function describeRouteAllocationGap(
	directory: string | undefined,
	sessionId: string | undefined,
	taskId: string,
): RouteAllocationDiagnosis | null {
	if (!directory || !sessionId) return null;
	if (!isReviewRouteEnforcementEnabled(directory)) return null;
	let route: ReturnType<typeof readReviewRouteReceiptSync> = null;
	try {
		route = readReviewRouteReceiptSync({
			projectRoot: directory,
			sessionId,
			taskId,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const code =
			/^ROUTE_RECEIPT_[A-Z_]+/.exec(message)?.[0] ?? 'ROUTE_RECEIPT_UNREADABLE';
		return {
			contradiction: `the review route receipt for this task cannot be read or authenticated (${code})`,
			nextAction:
				'Repair or re-create the review route receipt (re-dispatch Stage B for this task), then retry completion.',
		};
	}
	if (!route || route.kind !== 'review_route_receipt') return null;
	const evidence = resolveStageBBarrierRouteEvidence(
		directory,
		swarmState.agentSessions.get(sessionId),
		taskId,
		sessionId,
	);
	const testEngineerExempt = (() => {
		try {
			return isTestEngineerDurablyExempt(
				readTaskEvidenceRaw(directory, taskId),
			);
		} catch {
			return false;
		}
	})();
	// Evaluate the receipt read (and authenticated) above rather than
	// re-reading it: a second read could fail between the two and surface as
	// a corrupt-evidence refusal from the caller's outer catch.
	const decision = enforceReviewRouteReceipt({
		enforcementEnabled: true,
		routeReceipt: route,
		receipts: evidence,
		sessionId,
		taskId,
		requireEvidenceBindings: true,
		requireCompleteEvidence: true,
		testEngineerExempt,
	});
	if (decision.canAdvance) return null;
	const routeCheck = decision.reason ?? decision.mode;
	const boundIdentities = new Set(
		evidence.map((binding) => binding.identity.trim()),
	);
	const slots = [
		...route.identities.reviewers.map((identity) => ({
			identity,
			role: 'reviewer',
		})),
		...(testEngineerExempt
			? []
			: route.identities.testEngineers.map((identity) => ({
					identity,
					role: 'test_engineer',
				}))),
	];
	const unboundSlots = slots.filter(
		(slot) => !boundIdentities.has(slot.identity.trim()),
	);
	if (unboundSlots.length === 0) {
		return {
			contradiction: `every allocated review route slot has bound evidence, but the route check still refuses advancement (route check: ${routeCheck})`,
			nextAction:
				'Fix the route mismatch named in the contradiction (role, binding or receipt); dispatching more Stage-B slots will not clear it.',
		};
	}
	const testEngineerRequirement = testEngineerExempt
		? 'no test engineer (durably exempt)'
		: `${route.required.testEngineers} test engineer(s)`;
	return {
		contradiction:
			`the review route allocation is not yet covered: the route receipt requires ` +
			`${route.required.reviewers} reviewer(s) + ${testEngineerRequirement}` +
			`${route.semanticRisk ? ` (${route.semanticRisk})` : ''}` +
			`; unbound route slots: ${unboundSlots
				.map((slot) => `${slot.identity} (${slot.role})`)
				.join(', ')}` +
			` (route check: ${routeCheck})`,
		nextAction:
			'Dispatch the remaining Stage-B route slots named in the contradiction, then retry completion.',
	};
}

export function checkReviewerGate(
	taskId: string,
	workingDirectory?: string,
	stageBParallelEnabled = false,
	sessionID?: string,
	fallbackDir?: string,
	currentDeclaredFiles?: readonly string[] | null,
): ReviewerGateResult {
	try {
		// Runtime decisions are exact-task and durable. Session maps and delegation
		// chains remain diagnostics only and may not satisfy or poison this gate.
		// The compatibility fallbacks below are reachable only for legacy direct
		// callers that provide no resolvable workspace at all.
		let authoritativeDir: string | undefined;
		if (fallbackDir) {
			const resolved = _internals.resolveWorkingDirectory(
				workingDirectory,
				fallbackDir,
			);
			authoritativeDir = resolved.success ? resolved.directory : fallbackDir;
		} else if (workingDirectory) {
			authoritativeDir = workingDirectory;
		}
		if (authoritativeDir) {
			const legacyDirectCaller = Symbol('legacy-direct-reviewer-gate');
			try {
				const evidence = _internals.readTaskEvidenceRaw(
					authoritativeDir,
					taskId,
				);
				// Runtime completion always supplies fallbackDir and therefore always
				// uses exact-task evidence. Preserve the historical direct helper API
				// only for legacy tests/extensions until they write the workflow marker.
				if (!fallbackDir && !sessionID && !evidence?.workflow)
					throw legacyDirectCaller;
				// External-evidence declarations (issue #3422): a task that declares
				// external_git completes through its pinned anchor attestation, not
				// Stage B. Consult the plan declaration before any coder-mutation
				// refusal below; undeclared tasks fall through byte-stable.
				try {
					const planPath = path.join(authoritativeDir, '.swarm', 'plan.json');
					const planRaw = fs.readFileSync(planPath, 'utf-8');
					const plan = JSON.parse(planRaw) as {
						title?: unknown;
						swarm?: unknown;
						phases?: Array<{
							tasks?: Array<{
								id: string;
								evidence_class?: string;
								evidence_anchors?: Array<{
									command: string;
									expect?: string;
									expect_prefix?: string;
								}>;
							}>;
						}>;
					};
					const declaredTask = (plan.phases ?? [])
						.flatMap((phase) => phase.tasks ?? [])
						.find((task) => task.id === taskId);
					if (
						declaredTask &&
						declaredTask.evidence_class === 'external_git' &&
						typeof plan.title === 'string' &&
						typeof plan.swarm === 'string'
					) {
						const planIdentity = {
							title: plan.title,
							swarm: plan.swarm,
						};
						const workflow = getTaskWorkflowSnapshot(evidence);
						if (
							isExternalEvidenceInitialCompletionEligible(
								planIdentity,
								declaredTask,
								evidence,
							) ||
							(workflow.state === 'complete' &&
								externalProofCurrent(planIdentity, declaredTask, evidence))
						) {
							return reviewerGateDecision(
								taskId,
								sessionID,
								{
									blocked: false,
									reason: `External evidence attested: task ${taskId} completed via the pinned external_git anchors (issue #3422)`,
									requiredGates: [],
									satisfiedGates: [],
									missingGates: [],
									source: 'external_attest',
									generation: workflow.generation,
								},
								'durable_evidence_complete',
								'fallback',
							);
						}
						return reviewerGateDecision(
							taskId,
							sessionID,
							{
								blocked: true,
								reason: `Task ${taskId} declares external_git evidence but no matched attestation exists yet. Run /swarm attest ${taskId} (or re-plan it as a thin coder dispatch).`,
								requiredGates: [],
								satisfiedGates: [],
								missingGates: ['external_attest'],
								source: 'durable_exact_task',
								generation: workflow.generation,
								nextAction: `Run /swarm attest ${taskId} (or re-plan it as a thin coder dispatch).`,
							},
							'required_gates_missing',
							'block',
						);
					}
				} catch {
					// plan.json missing or unreadable — fall through to the
					// coder-mutation gate branches below.
				}
				if (!evidence) {
					return reviewerGateDecision(
						taskId,
						sessionID,
						{
							blocked: true,
							reason: `Task ${taskId} has no exact-task QA evidence. Delegate the required Stage B agents, then retry completion.`,
							requiredGates: [],
							satisfiedGates: [],
							missingGates: ['reviewer', 'test_engineer'],
							source: 'durable_exact_task',
							generation: 0,
							nextAction:
								'Delegate reviewer and test_engineer for this exact task generation.',
						},
						'required_gates_missing',
						'block',
					);
				}
				if (!evidence.workflow) {
					const derivedGates = deriveApplicableGateSet(evidence);
					return reviewerGateDecision(
						taskId,
						sessionID,
						{
							blocked: true,
							reason: `Task ${taskId} has legacy QA evidence without an authoritative workflow generation. Run a fresh exact-task workflow transition before completion.`,
							requiredGates: derivedGates.requiredGates,
							satisfiedGates: derivedGates.satisfiedGates,
							missingGates: derivedGates.missingGates,
							source: 'durable_exact_task',
							generation: 0,
							nextAction:
								'Re-run the exact-task coder/Stage A/Stage B workflow to migrate evidence.',
						},
						'required_gates_missing',
						'block',
					);
				}
				const workflow = getTaskWorkflowSnapshot(evidence);
				const derivedGates = deriveApplicableGateSet(evidence, {
					currentDeclaredFiles:
						currentDeclaredFiles === undefined
							? readCurrentTaskDeclaredFiles(authoritativeDir, taskId)
							: currentDeclaredFiles,
				});
				const requiredGates = derivedGates.requiredGates;
				const satisfiedGates = derivedGates.satisfiedGates;
				const missingGates = derivedGates.missingGates;
				if (
					requiredGates.includes(TASK_GATE_REQUIREMENTS_RECONSTRUCTION_SENTINEL)
				) {
					const recovery =
						`Task ${taskId} contains a legacy receipt-less gate-repair marker that no agent can satisfy. ` +
						`Call repair_gate_evidence for task ${taskId}, then delegate coder for a fresh accepted mutation before rerunning Stage A and Stage B.`;
					return reviewerGateDecision(
						taskId,
						sessionID,
						{
							blocked: true,
							reason: recovery,
							requiredGates,
							satisfiedGates,
							missingGates,
							source: 'durable_exact_task',
							generation: workflow.generation,
							nextAction: recovery,
						},
						'required_gates_missing',
						'data_quality',
					);
				}
				const contradictorySignals: string[] = [];
				if (
					(workflow.state === 'tests_run' || workflow.state === 'complete') &&
					missingGates.length > 0
				) {
					contradictorySignals.push(
						`workflow state ${workflow.state} claims completion readiness while required proof is missing`,
					);
				}
				const routeAllocationGap = (() => {
					if (
						workflow.state === 'tests_run' ||
						workflow.state === 'complete' ||
						evidence.gates.pre_check == null ||
						requiredGates.length === 0 ||
						missingGates.length !== 0
					) {
						return null;
					}
					return describeRouteAllocationGap(
						authoritativeDir,
						sessionID,
						taskId,
					);
				})();
				if (
					workflow.state !== 'tests_run' &&
					workflow.state !== 'complete' &&
					evidence.gates.pre_check != null &&
					requiredGates.length > 0 &&
					missingGates.length === 0
				) {
					// 2.17 / 3.15 wedge class: the gate-CLASS view is satisfied but
					// the workflow stays honestly at a QA-eligible state — most
					// commonly because the dispatch-time route receipt allocated
					// more Stage-B slots than were dispatched and the completeness
					// barrier refuses to advance. Name that gap when it is the
					// cause; only claim "all required proof exists" when the route
					// is not the holder.
					contradictorySignals.push(
						routeAllocationGap
							? `required gate classes are satisfied but ${routeAllocationGap.contradiction}`
							: `all required proof exists but workflow state is ${workflow.state}`,
					);
				}
				// Stage B wedge fix (Class E/D): evidence stamped with a different
				// plan identity predates the current campaign and cannot satisfy its
				// receipts. Distinguish "evidence predates this campaign" from
				// "evidence missing". Unstamped legacy evidence is "unknown", not
				// prior-campaign, and keeps the pre-existing refusal.
				const currentPlanIdentity =
					resolveCurrentPlanIdentitySync(authoritativeDir);
				const priorCampaignEvidence = evidenceStampedForDifferentPlan(
					evidence,
					currentPlanIdentity?.planIdentityHash,
				);
				const workflowComplete =
					workflow.state === 'tests_run' || workflow.state === 'complete';
				if (
					missingGates.length === 0 &&
					contradictorySignals.length === 0 &&
					(workflowComplete || derivedGates.readOnlyNoMutation)
				) {
					if (
						!derivedGates.readOnlyNoMutation &&
						!routeGateAllowsTask(authoritativeDir, taskId, sessionID)
					) {
						return reviewerGateDecision(
							taskId,
							sessionID,
							{
								blocked: true,
								reason: priorCampaignEvidence
									? `Task ${taskId}'s exact-task evidence predates the current plan campaign (plan-identity stamp names a different plan). Run repair_gate_evidence for task ${taskId} to rebuild current-campaign evidence, then re-run the QA chain.`
									: `Task ${taskId} has not satisfied its exact v1 review route receipt. Missing or mismatched route evidence fails closed.`,
								requiredGates,
								satisfiedGates,
								missingGates: ['review_route_receipt'],
								source: 'durable_exact_task',
								generation: workflow.generation,
								nextAction: priorCampaignEvidence
									? 'Run repair_gate_evidence for this task to rebuild current-campaign evidence, then re-run Stage A and Stage B.'
									: 'Recover the exact route receipt and independent Stage-B bindings before completing this task.',
							},
							'required_gates_missing',
							'block',
						);
					}
					return reviewerGateDecision(
						taskId,
						sessionID,
						{
							blocked: false,
							reason: '',
							requiredGates,
							satisfiedGates,
							missingGates,
							contradictorySignals,
							source: 'durable_exact_task',
							generation: workflow.generation,
						},
						'durable_evidence_complete',
						'genuine',
					);
				}
				return reviewerGateDecision(
					taskId,
					sessionID,
					{
						blocked: true,
						reason: `Task ${taskId} generation ${workflow.generation} has not passed exact-task QA. State: ${workflow.state}. Missing gates: [${missingGates.join(', ')}]. Contradictions: [${contradictorySignals.join('; ')}].`,
						requiredGates,
						satisfiedGates,
						missingGates,
						contradictorySignals,
						source: 'durable_exact_task',
						generation: workflow.generation,
						nextAction:
							workflow.state === 'rework_required'
								? 'Delegate the same task to coder for repair, then rerun Stage A and Stage B.'
								: routeAllocationGap
									? routeAllocationGap.nextAction
									: 'Complete the missing exact-task Stage A/Stage B transitions.',
					},
					'required_gates_missing',
					'block',
				);
			} catch (error) {
				if (error === legacyDirectCaller) {
					// Continue into the bounded legacy compatibility path below.
				} else {
					return reviewerGateDecision(
						taskId,
						sessionID,
						{
							blocked: true,
							reason:
								`Evidence file for task ${taskId} is corrupt or unreadable: ${error instanceof Error ? error.message : String(error)}. ` +
								`Call repair_gate_evidence for task ${taskId}; corrupt evidence fails closed until the repair completes.`,
							requiredGates: [],
							satisfiedGates: [],
							missingGates: ['reviewer', 'test_engineer'],
							source: 'durable_exact_task',
							corrupt: true,
							nextAction: `Call repair_gate_evidence for task ${taskId}; corrupt evidence fails closed until the repair completes.`,
						},
						'corrupt_evidence',
						'data_quality',
					);
				}
			}
		}

		// === evidence-first check (durable, survives restarts) ===
		let resolvedDir: string | undefined;
		if (fallbackDir) {
			const resolveResult = _internals.resolveWorkingDirectory(
				workingDirectory,
				fallbackDir,
			);
			if (resolveResult.success) {
				resolvedDir = resolveResult.directory;
			} else {
				// resolveWorkingDirectory failed — use only the trusted fallbackDir
				resolvedDir = fallbackDir;
			}
		} else if (workingDirectory) {
			// No injected fallbackDir — use workingDirectory directly for backward compat
			// (test callers that pass tmpDir as workingDirectory)
			resolvedDir = workingDirectory;
		}
		const routeAllowsStageB = (
			sessionId: string | undefined,
			_session: AgentSessionState | undefined,
		): boolean => routeGateAllowsTask(resolvedDir, taskId, sessionId);
		// When the evidence file exists but gates are incomplete, save the reason and fall
		// through to session state instead of blocking immediately. Evidence recording can
		// fail silently (lock timeout, permission error, etc.) while the in-memory session
		// state is correctly advanced by the delegation hook. The session state and
		// delegation chain checks below then serve as the authoritative source.
		// Only when BOTH the evidence and the session state agree that gates are missing do
		// we return blocked — using the evidence reason for its more-specific message.
		let evidenceIncompleteReason: string | null = null;
		try {
			if (!resolvedDir) {
				// No safe directory for evidence lookup — skip to session state
			} else {
				const evidence = _internals.readTaskEvidenceRaw(resolvedDir, taskId);

				if (evidence === null) {
					// No evidence file (ENOENT) — fall through to session state
				} else if (
					evidence.required_gates &&
					Array.isArray(evidence.required_gates) &&
					evidence.gates
				) {
					if (
						evidence.required_gates.length > 0 &&
						evidence.required_gates.every(
							(gate: string) => evidence.gates![gate] != null,
						)
					) {
						const routeSession = sessionID
							? swarmState.agentSessions.get(sessionID)
							: undefined;
						if (!resolvedDir || routeAllowsStageB(sessionID, routeSession)) {
							return reviewerGateDecision(
								taskId,
								sessionID,
								{ blocked: false, reason: '' },
								'durable_evidence_complete',
								'genuine',
							);
						}
					}
					// Evidence file shows incomplete gates — save the reason and fall through to
					// session state. The session state check below may still allow completion if
					// the delegation hook advanced state correctly (even if evidence recording
					// failed silently). Only block after all fallbacks are exhausted.
					const missingGates = evidence.required_gates.filter(
						(gate: string) => evidence.gates![gate] == null,
					);
					evidenceIncompleteReason =
						evidence.required_gates.length === 0
							? `Task ${taskId} has an evidence file with no required gates. Delegate reviewer and test_engineer before marking task as completed.`
							: `Task ${taskId} is missing required gates: [${missingGates.join(', ')}]. ` +
								`Required: [${evidence.required_gates.join(', ')}]. ` +
								`Completed: [${Object.keys(evidence.gates).join(', ')}]. ` +
								`Delegate the missing gate agents before marking task as completed.`;
				}
			}
		} catch (error) {
			// Malformed JSON, permission error, or other non-ENOENT issue — BLOCK
			logger.log(
				`[gate-evidence] Evidence file for task ${taskId} is corrupt or unreadable:`,
				error instanceof Error ? error.message : String(error),
			);
			telemetry.gateFailed(
				'',
				'qa_gate',
				taskId,
				`Evidence file corrupt or unreadable`,
			);
			return reviewerGateDecision(
				taskId,
				sessionID,
				{
					blocked: true,
					reason:
						`Evidence file for task ${taskId} is corrupt or unreadable. ` +
						`Call repair_gate_evidence for task ${taskId}; corrupt evidence fails closed until the repair completes.`,
				},
				'corrupt_evidence',
				'data_quality',
			);
		}

		// === session state check (fallback for pre-evidence tasks) ===

		// If no active sessions, allow through only when no evidence file asserted
		// incomplete/invalid gate state. This preserves test-context behavior for
		// missing evidence while preventing empty evidence from vacuously passing.
		if (swarmState.agentSessions.size === 0 && !evidenceIncompleteReason) {
			return reviewerGateDecision(
				taskId,
				sessionID,
				{ blocked: false, reason: '' },
				'no_active_sessions',
				'fallback',
			);
		}

		// Check each session for state machine state.
		// Skip sessions with corrupt/missing taskWorkflowStates — they cannot
		// make authoritative assertions about whether a task passed QA gates.
		let validSessionCount = 0;
		for (const [_sessionId, session] of swarmState.agentSessions) {
			if (!(session.taskWorkflowStates instanceof Map)) {
				continue; // Skip corrupt sessions
			}
			validSessionCount++;
			const state = getTaskState(session, taskId);

			// If task has reached tests_run or complete state, allow through
			if (state === 'tests_run' || state === 'complete') {
				if (resolvedDir && !routeAllowsStageB(_sessionId, session)) {
					continue;
				}
				return reviewerGateDecision(
					taskId,
					sessionID,
					{ blocked: false, reason: '' },
					'workflow_state_complete',
					'genuine',
				);
			}

			// PR 2 Stage B parallel barrier: both completion markers present is sufficient
			// even if state machine advancement was delayed (e.g., non-fatal exception
			// in toolAfter). Only active when flag is on.
			if (
				stageBParallelEnabled &&
				hasBothStageBCompletions(session, taskId) &&
				(!resolvedDir || routeAllowsStageB(_sessionId, session))
			) {
				return reviewerGateDecision(
					taskId,
					sessionID,
					{ blocked: false, reason: '' },
					'stage_b_parallel_complete',
					'genuine',
				);
			}
		}

		// If all sessions had corrupt workflow state, allow through —
		// we cannot make a reliable gate assertion without valid state.
		if (validSessionCount === 0 && !evidenceIncompleteReason) {
			return reviewerGateDecision(
				taskId,
				sessionID,
				{ blocked: false, reason: '' },
				'zero_valid_sessions',
				'data_quality',
			);
		}

		// No session has this task in tests_run or complete state
		// Build a debug summary of current task state across all sessions
		const stateEntries: string[] = [];
		for (const [sessionId, session] of swarmState.agentSessions) {
			if (!(session.taskWorkflowStates instanceof Map)) continue;
			const state = getTaskState(session, taskId);
			stateEntries.push(`${sessionId}: ${state}`);
		}

		// Bug 3 fix: no session has this task in tests_run or complete state.
		// Trust plan.json restart recovery only when durable gate evidence proves
		// the required reviewer/test_engineer gates passed before completion.
		// Use the safe resolved directory from resolveWorkingDirectory above
		// — never raw workingDirectory which may be a subdirectory
		if (resolvedDir) {
			try {
				const planPath = path.join(resolvedDir, '.swarm', 'plan.json');
				const planRaw = fs.readFileSync(planPath, 'utf-8');
				const plan = JSON.parse(planRaw) as {
					phases: Array<{ tasks: Array<{ id: string; status: string }> }>;
				};
				for (const planPhase of plan.phases ?? []) {
					for (const task of planPhase.tasks ?? []) {
						if (
							task.id === taskId &&
							task.status === 'completed' &&
							_internals.hasPassedDurableGateEvidence(resolvedDir, taskId)
						) {
							return reviewerGateDecision(
								taskId,
								sessionID,
								{ blocked: false, reason: '' },
								'restart_recovery_complete',
								'genuine',
							);
						}
					}
				}
			} catch {
				// plan.json missing or unreadable — fall through to blocked:true
			}
		} // end if (resolvedDir)

		// Final fallback: scan delegation chains directly for reviewer+test_engineer.
		// This covers cases where:
		// - Session was restarted (in-memory state lost)
		// - toolAfter hook didn't fire (subagent_type not captured)
		{
			let hasReviewer = false;
			let hasTestEngineer = false;

			// Pass 1: task-scoped scan — authoritative for code tasks.
			for (const [sessionId, chain] of swarmState.delegationChains) {
				const session = swarmState.agentSessions.get(sessionId);
				if (
					session &&
					(session.currentTaskId === taskId ||
						session.lastCoderDelegationTaskId === taskId)
				) {
					for (const delegation of chain) {
						const target = stripKnownSwarmPrefix(delegation.to);
						if (target === 'reviewer') hasReviewer = true;
						if (target === 'test_engineer') hasTestEngineer = true;
					}
				}
			}

			// If both reviewer and test_engineer are confirmed in delegation chains, allow through
			if (hasReviewer && hasTestEngineer) {
				return reviewerGateDecision(
					taskId,
					sessionID,
					{ blocked: false, reason: '' },
					'scoped_delegation_complete',
					'genuine',
				);
			}

			// Pass 2: unscoped scan — covers pure-verification / docs tasks where the
			// architect dispatched reviewer+test_engineer without a prior coder delegation
			// so currentTaskId / lastCoderDelegationTaskId was never set for this task.
			// Only counts entries from chains that contain NO coder delegation to avoid
			// false positives where coder→reviewer→test_engineer from a previous task
			// cycle would incorrectly satisfy the gate for an unrelated new task.
			//
			// Guard: skip if durable evidence names explicit missing gates for this task.
			// When evidenceIncompleteReason is set the evidence file has already told us
			// which gates are required and which are absent — a coder-free chain from a
			// concurrent task must not override that durable assertion.
			if (!evidenceIncompleteReason && (!hasReviewer || !hasTestEngineer)) {
				for (const [sessionId, chain] of swarmState.delegationChains) {
					const hasCoder = chain.some(
						(d) => stripKnownSwarmPrefix(d.to) === 'coder',
					);
					if (hasCoder) continue; // task-scoped pass only for chains with coders

					// Cross-task isolation: only count coder-free chains from sessions
					// that are associated with this specific task. Without this guard,
					// a concurrent pure-verification task's chain could satisfy this
					// task's gate when no evidence file exists.
					const chainSession = swarmState.agentSessions.get(sessionId);
					if (chainSession) {
						const chainTaskId =
							chainSession.currentTaskId ||
							chainSession.lastCoderDelegationTaskId;
						if (chainTaskId && chainTaskId !== taskId) continue;
					}
					for (const delegation of chain) {
						const target = stripKnownSwarmPrefix(delegation.to);
						if (target === 'reviewer') hasReviewer = true;
						if (target === 'test_engineer') hasTestEngineer = true;
					}
				}
				if (hasReviewer && hasTestEngineer) {
					return reviewerGateDecision(
						taskId,
						sessionID,
						{ blocked: false, reason: '' },
						'unscoped_delegation_complete',
						'genuine',
					);
				}
			}
		}

		const currentStateStr =
			stateEntries.length > 0 ? stateEntries.join(', ') : 'no active sessions';

		// Build delegation chain summary for this task
		const chainEntries: string[] = [];
		for (const [sessionId, chain] of swarmState.delegationChains) {
			const session = swarmState.agentSessions.get(sessionId);
			if (
				session &&
				(session.currentTaskId === taskId ||
					session.lastCoderDelegationTaskId === taskId)
			) {
				const targets = chain.map((d) => stripKnownSwarmPrefix(d.to));
				chainEntries.push(`${sessionId}: [${targets.join(', ')}]`);
			}
		}
		const chainSummary =
			chainEntries.length > 0
				? chainEntries.join('; ')
				: 'no chains for this task';

		// Count sessions that were rehydrated from snapshot
		const rehydratedSessionCount = [
			...swarmState.agentSessions.values(),
		].filter((s) => s.sessionRehydratedAt > 0).length;

		// Always include structured diagnostics with evidence detail embedded.
		const finalReason = [
			`Task ${taskId} has not passed QA gates.`,
			`  Session states: [${currentStateStr}].`,
			`  Delegation chains: [${chainSummary}].`,
			`  Evidence: [${evidenceIncompleteReason ?? 'no evidence file found'}].`,
			`  Rehydrated sessions: ${rehydratedSessionCount}.`,
			`  Missing required state: tests_run or complete.`,
		].join('\n');
		telemetry.gateFailed(
			'',
			'qa_gate',
			taskId,
			evidenceIncompleteReason
				? `Missing gates: evidence incomplete`
				: `Missing state: tests_run or complete`,
		);
		return reviewerGateDecision(
			taskId,
			sessionID,
			{
				blocked: true,
				reason: finalReason,
			},
			'required_gates_missing',
			'block',
		);
	} catch {
		// If state inspection throws, allow through
		return reviewerGateDecision(
			taskId,
			sessionID,
			{ blocked: false, reason: '' },
			'inspection_error',
			'fallback',
		);
	}
}

/**
 * Whether any other live session holds a non-empty attribution record for the
 * task (exact taskId match; checking session excluded; sessions are only
 * compared within the same project-identity class — both keyed-and-equal, or
 * both key-less — so a key-less checker cannot claim a cross-project record).
 * Bounded fail-open probe: read-only, one pass with early exit, per-entry Map
 * guard so one malformed legacy entry skips only itself instead of aborting
 * the pass.
 */
function hasForeignAttributionRecord(
	taskId: string,
	checkingSessionId: string,
): boolean {
	try {
		const checker = swarmState.agentSessions.get(checkingSessionId);
		const checkerProject = checker?.owningProjectKey ?? null;
		for (const [sessionId, session] of swarmState.agentSessions) {
			if (sessionId === checkingSessionId) continue;
			if (!(session.modifiedFilesByTask instanceof Map)) continue;
			if ((session.owningProjectKey ?? null) !== checkerProject) continue;
			const entry = session.modifiedFilesByTask.get(taskId);
			if (Array.isArray(entry) && entry.length > 0) return true;
		}
		return false;
	} catch {
		return false;
	}
}

/**
 * Wrapper around checkReviewerGate that appends a diff-scope advisory warning.
 * Keeps checkReviewerGate synchronous for backward compatibility.
 * Stage B parallel is hardcoded (not config-driven).
 * @param taskId - The task ID to check gate state for
 * @param workingDirectory - Optional working directory for plan.json fallback
 * @param sessionID - Optional session ID of the current tool-execution context
 * @param fallbackDir - Optional fallback directory for resolveWorkingDirectory when workingDirectory is absent
 * @returns ReviewerGateResult with optional scope warning appended to reason
 */
export async function checkReviewerGateWithScope(
	taskId: string,
	workingDirectory?: string,
	sessionID?: string,
	fallbackDir?: string,
): Promise<ReviewerGateResult> {
	// Stage B is always parallel — hardcoded, not config-driven.
	const stageBParallelEnabled = true;
	const result = checkReviewerGate(
		taskId,
		workingDirectory,
		stageBParallelEnabled,
		sessionID,
		fallbackDir,
	);
	// Issue #2818: the repository's latest commit belongs to whichever task
	// committed last, not to the task being checked. Source the changed-file
	// set from this session's per-task attribution record when it has one;
	// the repo-wide comparison (with the evidence named) is kept when not.
	const session = sessionID ? getAgentSession(sessionID) : undefined;
	const attributedFiles = session
		? getModifiedFilesForTask(session, taskId)
		: [];
	// Issue #2926: the session-keyed read losing the writer session's record
	// (multi-session swarms, restart, snapshot miss, cap eviction, release)
	// must not degrade silently. Disclose — advisory-only, never blocking —
	// on every in-session scoped completion whose checking session has NO
	// attribution record at all, including when the comparison produced no
	// warning (clean set). A present-but-empty record is the task's own
	// legitimately empty slot, not a degraded fallback, so it does not
	// disclose. Both the condition and the foreign-record probe are evaluated
	// BEFORE the diff await so the plan reads and the live-session scan
	// precede any git spawn (the live-state read remains racy against
	// concurrent session mutations — advisory-text-only consequence).
	const scopeAdvisoryLine =
		!!sessionID &&
		!hasModifiedFilesForTask(session, taskId) &&
		!!workingDirectory &&
		hasDeclaredDiffScope(taskId, workingDirectory)
			? hasForeignAttributionRecord(taskId, sessionID)
				? `SCOPE ADVISORY: attribution record for task ${taskId} exists under another session — not used for scope verification`
				: 'SCOPE ADVISORY: no attribution record in this session — not used for scope verification'
			: null;
	const scopeWarning = await validateDiffScope(
		taskId,
		workingDirectory!,
		sessionID && attributedFiles.length > 0 ? { attributedFiles } : undefined,
	).catch(() => null);
	if (!scopeWarning && !scopeAdvisoryLine) return result;
	return {
		...result,
		reason: [result.reason, scopeWarning, scopeAdvisoryLine]
			.filter(
				(part): part is string => typeof part === 'string' && part.length > 0,
			)
			.join('\n'),
	};
}

/**
 * Recovery mechanism: reconcile task state with delegation history.
 * When task-scoped reviewer/test_engineer delegations occurred but the state
 * machine was not advanced (e.g., toolAfter didn't fire or subagent_type was
 * missing), this function advances the task state so that checkReviewerGate can
 * make an accurate decision without attributing unrelated delegation activity.
 *
 * Falls back to reading durable evidence files when delegation chains are empty
 * (e.g., after a crash or session restart without snapshot). This ensures
 * recovery works even when no in-memory delegation history exists.
 *
 * @param taskId - The task ID to recover state for
 * @param directory - Optional project directory for evidence file fallback
 */
export function recoverTaskStateFromDelegations(
	taskId: string,
	directory?: string,
): void {
	let hasReviewer = false;
	let hasTestEngineer = false;

	// Pass 1 (task-scoped): scan only sessions explicitly associated with this task.
	// This is the authoritative path — covers normal coder→reviewer→test_engineer flows.
	for (const [sessionId, chain] of swarmState.delegationChains) {
		const session = swarmState.agentSessions.get(sessionId);
		if (
			session &&
			(session.currentTaskId === taskId ||
				session.lastCoderDelegationTaskId === taskId)
		) {
			for (const delegation of chain) {
				const target = stripKnownSwarmPrefix(delegation.to);
				if (target === 'reviewer') hasReviewer = true;
				if (target === 'test_engineer') hasTestEngineer = true;
			}
		}
	}

	// Pass 2 (unscoped): covers pure-verification / docs tasks where the architect
	// dispatched reviewer+test_engineer without a prior coder delegation so
	// currentTaskId / lastCoderDelegationTaskId was never associated with this task.
	// Only applies to chains with NO coder delegation to prevent false positives
	// (a prior coder→reviewer→test_engineer cycle satisfying the gate for a new task).
	//
	// Guard: skip when durable evidence names explicit unmet gates for this task.
	// If the evidence file already records required_gates for taskId and some are
	// missing, a coder-free chain from a concurrent task must not advance this
	// task's state — the evidence proves those gates have not been satisfied.
	let hasDurableIncompleteGates = false;
	if (directory) {
		try {
			const taskEvidence = readTaskEvidenceRaw(directory, taskId);
			if (
				taskEvidence?.gates &&
				Array.isArray(taskEvidence.required_gates) &&
				taskEvidence.required_gates.length > 0
			) {
				const gates = taskEvidence.gates;
				hasDurableIncompleteGates = taskEvidence.required_gates.some(
					(g) => gates[g] == null,
				);
			}
		} catch {
			// Evidence unreadable — be conservative and skip Pass 2
			hasDurableIncompleteGates = true;
		}
	}

	if (!hasDurableIncompleteGates && (!hasReviewer || !hasTestEngineer)) {
		for (const [sessionId, chain] of swarmState.delegationChains) {
			const hasCoder = chain.some(
				(d) => stripKnownSwarmPrefix(d.to) === 'coder',
			);
			if (hasCoder) continue;

			// Cross-task isolation: only count coder-free chains from sessions
			// that are associated with this specific task. Without this guard,
			// a concurrent pure-verification task's chain could advance this
			// task's state when no evidence file exists.
			const chainSession = swarmState.agentSessions.get(sessionId);
			if (chainSession) {
				const chainTaskId =
					chainSession.currentTaskId || chainSession.lastCoderDelegationTaskId;
				if (chainTaskId && chainTaskId !== taskId) continue;
			}

			for (const delegation of chain) {
				const target = stripKnownSwarmPrefix(delegation.to);
				if (target === 'reviewer') hasReviewer = true;
				if (target === 'test_engineer') hasTestEngineer = true;
			}
		}
	}

	// Fallback 2: Check durable evidence files when delegation chains yield nothing.
	// This covers crash recovery where in-memory delegation history is lost but
	// evidence files on disk prove the QA cycle completed.
	if ((!hasReviewer || !hasTestEngineer) && directory) {
		try {
			const evidence = readTaskEvidenceRaw(directory, taskId);
			if (evidence?.gates && Array.isArray(evidence.required_gates)) {
				if (evidence.gates.reviewer != null) hasReviewer = true;
				if (evidence.gates.test_engineer != null) hasTestEngineer = true;
			}
		} catch {
			// Evidence file corrupt or unreadable — non-fatal, delegation chain
			// result (or lack thereof) stands
		}
	}

	if (!hasReviewer && !hasTestEngineer) return;

	// Session seeding: ensure at least one session exists before advancing state.
	// After a crash or fresh start, agentSessions may be empty, making the
	// advancement loop below a no-op. Create a minimal recovery session so that
	// evidence-backed recovery actually takes effect.
	if (swarmState.agentSessions.size === 0) {
		try {
			startAgentSession('recovery-session', 'architect');
		} catch {
			// Non-fatal: session seeding failed, state advancement will be a no-op
		}
	}

	const recoveryRouteEnforcementEnabled = directory
		? (() => {
				try {
					return (
						loadPluginConfig(directory).review_routing?.enforce_receipts ?? true
					);
				} catch {
					return true;
				}
			})()
		: false;
	// Durable test-engineer exemption (durable evidence flag, no MAC): an
	// exempt task never dispatches a test engineer, so the recovery route check
	// must not demand one and the reviewer alone may advance reviewer_run →
	// tests_run (mirroring the (testEngineerExempt && agent === 'reviewer')
	// clause in applyStageBStateCompletion).
	const recoveryTestEngineerExempt = (() => {
		if (!directory) return false;
		try {
			return isTestEngineerDurablyExempt(
				readTaskEvidenceRaw(directory, taskId),
			);
		} catch {
			return false;
		}
	})();
	// Advance the specific task state in all sessions
	for (const [sessionId, session] of swarmState.agentSessions) {
		if (!(session.taskWorkflowStates instanceof Map)) continue;
		// Session-scoped durable view (rows other parent sessions appended
		// would fail this session-bound check with
		// ROUTE_RECEIPT_SESSION_MISMATCH). Route-required still counts ANY
		// durable route binding on the task, so a session without its own rows
		// cannot slip past enforcement.
		const liveRouteEvidence = getSettledStageBRouteEvidence(session, taskId);
		let recoveryChain: TaskGateRequirementsReceipt[] | null = null;
		let routeEvidence = liveRouteEvidence;
		try {
			recoveryChain = readTaskGateRequirementsReceiptsSync(directory!, taskId);
			routeEvidence = mergeStageBRouteEvidence(
				liveRouteEvidence,
				sessionRouteEvidenceFromTaskGateRequirements(recoveryChain, sessionId),
			);
		} catch {
			routeEvidence = liveRouteEvidence;
		}
		const routeRequired =
			isStageBRouteRequired(session, taskId) ||
			routeEvidence.length > 0 ||
			(recoveryChain?.some((receipt) => receipt.routeBinding !== undefined) ??
				false);
		if (
			directory &&
			recoveryRouteEnforcementEnabled &&
			routeRequired &&
			recoveryChain &&
			stageBRouteSupersessionReason({
				directory,
				sessionId,
				taskId,
				receipts: recoveryChain,
			})
		) {
			// A session whose route a later parent session claimed and settled
			// is not recovered on its own (session-scoped) evidence.
			continue;
		}
		if (
			directory &&
			recoveryRouteEnforcementEnabled &&
			routeRequired &&
			!enforcePersistedReviewRouteReceipt({
				projectRoot: directory,
				sessionId,
				taskId,
				receipts: routeEvidence,
				enforcementEnabled: true,
				testEngineerExempt: recoveryTestEngineerExempt,
				legacyUnrouted: (() => {
					try {
						return (
							!isStageBRouteRequired(session, taskId) &&
							isLegacyTaskGateRequirementsChain(
								readTaskGateRequirementsReceiptsSync(directory, taskId),
							)
						);
					} catch {
						return false;
					}
				})(),
				requireEvidenceBindings: true,
			}).canAdvance
		) {
			// Delegation-chain recovery is a diagnostic repair path; it may not
			// authorize a newly routed task without the exact route receipt.
			continue;
		}

		const currentState = getTaskState(session, taskId);

		// Already at or past tests_run — nothing to recover
		if (currentState === 'tests_run' || currentState === 'complete') continue;

		// Seed from idle if the task was never explicitly set to in_progress
		if (hasReviewer && currentState === 'idle') {
			try {
				advanceTaskState(session, taskId, 'coder_delegated');
			} catch {
				/* non-fatal */
			}
		}

		// Record Stage B completions in the parallel barrier so delegation-gate
		// and recovery share consistent barrier state. This mirrors the recording
		// done in delegation-gate.ts and prevents duplicate advancement attempts.
		if (hasReviewer) {
			recordStageBCompletion(session, taskId, 'reviewer');
		}
		if (hasTestEngineer) {
			recordStageBCompletion(session, taskId, 'test_engineer');
		}

		// Advance coder_delegated/pre_check_passed → reviewer_run
		if (hasReviewer) {
			const stateNow = getTaskState(session, taskId);
			if (stateNow === 'coder_delegated' || stateNow === 'pre_check_passed') {
				try {
					advanceTaskState(session, taskId, 'reviewer_run');
				} catch {
					/* non-fatal */
				}
			}
		}

		// Advance reviewer_run → tests_run. A durably exempt task (Markdown-only,
		// durable evidence flag) has no test-engineer gate to satisfy: the
		// reviewer's own recorded completion is the full Stage B barrier, so
		// hasReviewer alone advances — otherwise exempt tasks wedge at
		// reviewer_run with "all required proof exists".
		if (hasTestEngineer || (recoveryTestEngineerExempt && hasReviewer)) {
			const stateNow = getTaskState(session, taskId);
			if (stateNow === 'reviewer_run') {
				try {
					advanceTaskState(session, taskId, 'tests_run');
				} catch {
					/* non-fatal */
				}
			}
		}
	}
}

/**
 * Result of the council-gate check used when transitioning to 'completed'.
 *
 * - When council.enabled is false, {blocked:false} is always returned (no regression).
 * - When council.enabled is true, requires evidence.gates.council to exist and
 *   its verdict to be APPROVE or CONCERNS. A missing gate or REJECT verdict blocks.
 */
export interface CouncilGateResult {
	blocked: boolean;
	reason: string;
	/** True when council is active for this plan (i.e. council.enabled and council_mode on). */
	active: boolean;
}

/**
 * Check the council gate for a completion transition. Pure — reads config and
 * evidence only, no state mutation. Exported for focused unit testing.
 *
 * AND semantics: the gate only activates when BOTH pluginConfig.council.enabled
 * === true AND the QA gate profile has council_mode === true. When active, the
 * per-task full 5-member council verdict (via submit_council_verdicts) is
 * required before task advancement. When council.enabled is true but
 * council_mode is false (or the profile is absent), the gate is treated as
 * inactive — the operator has disabled it at the profile level.
 *
 * @param workingDirectory - Validated project root (contains .swarm/evidence/)
 * @param taskId - Task ID in N.M or N.M.P format
 */
export function checkCouncilGate(
	workingDirectory: string,
	taskId: string,
): CouncilGateResult {
	let councilEnabled = false;
	let effectiveMinimum = 3;
	try {
		const config = loadPluginConfig(workingDirectory);
		councilEnabled = config.council?.enabled === true;
		// Mirror the runtime fast-path quorum policy. Pre-fix evidence files
		// without quorumSize default to 1 (rehydrated as 1 elsewhere) and must
		// fail the same quorum gate when read from disk here.
		effectiveMinimum = config.council?.requireAllMembers
			? 5
			: (config.council?.minimumMembers ?? 3);
	} catch {
		// Config load failure — treat council as disabled (no regression)
		return { blocked: false, reason: '', active: false };
	}

	if (!councilEnabled) {
		return { blocked: false, reason: '', active: false };
	}

	// AND gate: also require council_mode === true in the QA gate profile.
	// This matches the isCouncilGateActive semantics in state.ts.  When
	// council.enabled is true but council_mode is false (the default), the
	// feature is intentionally off at the plan level — do not block.
	try {
		const planPath = path.join(workingDirectory, '.swarm', 'plan.json');
		const planRaw = fs.readFileSync(planPath, 'utf-8');
		const planObj = JSON.parse(planRaw) as { swarm?: string; title?: string };
		if (planObj.swarm && planObj.title) {
			const lookup = getProfileLookupForIdentity(
				workingDirectory,
				planObj as { swarm: string; title: string },
			);
			if (lookup.kind === 'bound') {
				if (!lookup.profile.gates.council_mode) {
					return { blocked: false, reason: '', active: false };
				}
			} else if (lookup.kind === 'unbound_legacy') {
				if (lookup.profile.gates.council_mode) {
					return {
						blocked: true,
						reason: `council gate required but the QA gate profile is not exact-bound to the current raw swarm_id/plan_title. ${formatLegacyQaBindingRecovery(
							{ swarm: planObj.swarm, title: planObj.title },
							'retry advancing this task',
						)}`,
						active: true,
					};
				}
				return { blocked: false, reason: '', active: false };
			} else {
				return { blocked: false, reason: '', active: false };
			}
		}
	} catch {
		// plan.json missing, unreadable, or profile DB absent — fall back to
		// treating the gate as inactive (no regression; same as isCouncilGateActive).
		return { blocked: false, reason: '', active: false };
	}

	// Both conditions confirmed — council gate is active for this plan.
	let evidence: ReturnType<typeof readTaskEvidenceRaw>;
	try {
		evidence = readTaskEvidenceRaw(workingDirectory, taskId);
	} catch {
		// Corrupt evidence — let the existing gate loop / downstream checks handle
		return {
			blocked: true,
			reason:
				'council gate required but not yet run — architect must call submit_council_verdicts before advancing this task',
			active: true,
		};
	}

	const councilGate = evidence?.gates?.council as
		| { verdict?: string; quorumSize?: number; workflowGeneration?: number }
		| undefined;
	if (!councilGate) {
		return {
			blocked: true,
			reason:
				'council gate required but not yet run — architect must call submit_council_verdicts before advancing this task',
			active: true,
		};
	}
	const councilWorkflow = getTaskWorkflowSnapshot(evidence);
	if (
		!councilWorkflow.authoritative ||
		councilWorkflow.state !== 'pre_check_passed' ||
		councilGate.workflowGeneration !== councilWorkflow.generation
	) {
		return {
			blocked: true,
			reason: `council gate evidence is stale or unbound: expected pre_check_passed@${councilWorkflow.generation}, recorded generation ${String(councilGate.workflowGeneration)}`,
			active: true,
		};
	}

	if (councilGate.verdict === 'REJECT') {
		return {
			blocked: true,
			reason:
				'council gate blocked advancement — resolve requiredFixes and re-run submit_council_verdicts',
			active: true,
		};
	}

	// Quorum guard for the disk-evidence path. Mirrors the in-memory
	// fast-path check at state.ts (advanceTaskState). Legacy evidence without
	// quorumSize is treated as 1 — conservative default that forces a fresh
	// council run rather than trusting an unverified single-member APPROVE.
	const rawQuorumSize = councilGate.quorumSize;
	const quorumSize =
		typeof rawQuorumSize === 'number' &&
		Number.isFinite(rawQuorumSize) &&
		rawQuorumSize >= 1
			? rawQuorumSize
			: 1;
	if (quorumSize < effectiveMinimum) {
		return {
			blocked: true,
			reason: `council gate blocked advancement — recorded verdict has insufficient quorum (${quorumSize} of ${effectiveMinimum} required members). Re-run submit_council_verdicts with the missing council members.`,
			active: true,
		};
	}

	// APPROVE or CONCERNS with sufficient quorum → allow
	return { blocked: false, reason: '', active: true };
}

/**
 * Monotonic (per process) millisecond stamp for reconcile transition ids, so
 * two reconciliations in the same millisecond still get distinct ids and never
 * collide in isDuplicateTransition.
 */
let lastStageBReconcileMs = 0;

function nextStageBReconcileMs(): number {
	const now = Date.now();
	lastStageBReconcileMs =
		now > lastStageBReconcileMs ? now : lastStageBReconcileMs + 1;
	return lastStageBReconcileMs;
}

/**
 * Issue #4229 (plan B.4): reconcile a durable Stage-B `reviewer_run` residue.
 *
 * A Stage-B verdict reduced while the route was incomplete
 * (`stage_b_completed` with `routeComplete: false`) caps the durable workflow
 * at reviewer_run even when it carries every required gate, and no later
 * event re-reduces it once the route completes. The completion guard then
 * refuses with "all required proof exists but workflow state is
 * reviewer_run", and the task_completed reducer independently requires
 * tests_run.
 *
 * Acts only when ALL hold: durable `workflow.state === 'reviewer_run'`;
 * `gates.pre_check` is present; the required gate set is non-empty, fully
 * present and contains a Stage-B gate; route-receipt enforcement is enabled;
 * and the calling session's route receipt is an authenticated
 * `review_route_receipt`. It then emits `stage_b_route_reconciled` and, under
 * the evidence lock (beforeCommit), re-reads the receipt and re-evaluates the
 * route over the barrier's own route evidence with bindings and completeness
 * required, aborting the commit unless the evaluated decision can advance.
 * Enforcement disabled, no receipt, a router-error receipt and legacy
 * unrouted tasks never reconcile. The reducer is the final fence (the state
 * must still be reviewer_run with every required gate).
 *
 * Fail-closed: every throw, abort or refusal is swallowed and reported as
 * `false`, so the caller's existing completion guard produces the existing
 * refusal text unchanged. On success the caller session's live view is also
 * advanced reviewer_run -> tests_run.
 *
 * Disclosed limits (PC-7): a completion refused later in the same call (for
 * example by scope or the plan CAS) leaves an honest, idempotent durable
 * tests_run behind; a rotated parent session (#4086 continuation head) reads
 * no receipt under its own session id and is never reconciled (the same limit
 * as describeRouteAllocationGap).
 */
export async function reconcileStageBRouteResidue(
	directory: string,
	taskId: string,
	sessionId: string | undefined,
): Promise<boolean> {
	if (!sessionId) return false;
	let evidence: ReturnType<typeof readTaskEvidenceRaw>;
	try {
		evidence = readTaskEvidenceRaw(directory, taskId);
	} catch {
		return false;
	}
	if (!evidence) return false;
	const workflow = getTaskWorkflowSnapshot(evidence);
	if (!workflow.authoritative || workflow.state !== 'reviewer_run') {
		return false;
	}
	const gates = evidence.gates ?? {};
	if (gates.pre_check == null) return false;
	const requiredGates = Array.isArray(evidence.required_gates)
		? evidence.required_gates
		: [];
	if (
		requiredGates.length === 0 ||
		requiredGates.some((gate) => gates[gate] == null) ||
		!requiredGates.some(
			(gate) => gate === 'reviewer' || gate === 'test_engineer',
		)
	) {
		return false;
	}
	if (!isReviewRouteEnforcementEnabled(directory)) return false;
	let route: ReturnType<typeof readReviewRouteReceiptSync> = null;
	try {
		route = readReviewRouteReceiptSync({
			projectRoot: directory,
			sessionId,
			taskId,
		});
	} catch {
		return false;
	}
	if (route?.kind !== 'review_route_receipt') return false;
	const generation = workflow.generation;
	try {
		await transitionTaskWorkflowEvidence(
			directory,
			taskId,
			{
				type: 'stage_b_route_reconciled',
				expectedGeneration: generation,
				transitionId: `stage-b-route-reconcile:${taskId}:${generation}:${nextStageBReconcileMs()}`,
			},
			{
				beforeCommit: () => {
					const lockedRoute = readReviewRouteReceiptSync({
						projectRoot: directory,
						sessionId,
						taskId,
					});
					if (lockedRoute?.kind !== 'review_route_receipt') {
						throw new Error(
							'STAGE_B_RECONCILE_ABORTED: no authenticated review route receipt under the evidence lock',
						);
					}
					const decision = enforceReviewRouteReceipt({
						enforcementEnabled: true,
						routeReceipt: lockedRoute,
						receipts: resolveStageBBarrierRouteEvidence(
							directory,
							swarmState.agentSessions.get(sessionId),
							taskId,
							sessionId,
						),
						sessionId,
						taskId,
						requireEvidenceBindings: true,
						requireCompleteEvidence: true,
						testEngineerExempt: isTestEngineerDurablyExempt(
							readTaskEvidenceRaw(directory, taskId),
						),
					});
					if (!decision.canAdvance) {
						throw new Error(
							`STAGE_B_RECONCILE_ABORTED: route is not complete under the evidence lock (${decision.reason ?? decision.mode})`,
						);
					}
				},
			},
		);
	} catch (error) {
		logger.warn(
			`[update-task-status] Stage-B route reconciliation skipped for ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
	const session = swarmState.agentSessions.get(sessionId);
	if (session && getTaskState(session, taskId) === 'reviewer_run') {
		try {
			advanceTaskState(session, taskId, 'tests_run');
		} catch {
			// Non-fatal: the durable evidence is authoritative for completion.
		}
	}
	return true;
}

/**
 * Execute the update_task_status tool.
 * Validates the task_id and status, then updates the task status in the plan.
 * Uses file locking on plan.json to prevent concurrent writes from corrupting the plan.
 * Only one concurrent call wins the lock; others return success: false with recovery_guidance: "retry".
 * @param args - The update task status arguments
 * @param fallbackDir - Fallback working directory if args.working_directory is not provided
 * @param ctx - Optional ToolContext; its sessionID scopes the gate checks to the calling session
 * @returns UpdateTaskStatusResult with success status and details
 */
export async function executeUpdateTaskStatus(
	args: UpdateTaskStatusArgs,
	fallbackDir?: string,
	ctx?: ToolContext,
): Promise<UpdateTaskStatusResult> {
	// Step 1: Validate status
	const statusError = validateStatus(args.status);
	if (statusError) {
		return {
			success: false,
			message: 'Validation failed',
			errors: [statusError],
		};
	}

	// Step 2: Validate task_id format
	const taskIdError = validateTaskId(args.task_id);
	if (taskIdError) {
		return {
			success: false,
			message: 'Validation failed',
			errors: [taskIdError],
		};
	}

	// Step 3: Validate working_directory if provided (must be before reviewer gate check)
	// Uses resolveWorkingDirectory to consolidate: null-byte, device-path, traversal,
	// existence, and subdirectory checks. (FR-006, DD-012)
	let directory: string;

	const resolveResult = _internals.resolveWorkingDirectory(
		args.working_directory,
		fallbackDir,
	);
	if (!resolveResult.success) {
		return {
			success: false,
			message: resolveResult.message,
			errors: [resolveResult.message],
		};
	}
	directory = resolveResult.directory;

	// Enforce the authoritative boundary before reading plan state, mutating
	// sessions, or creating gate evidence. A fallback comparison cannot identify
	// descendants of an unrelated root.
	try {
		assertProjectRoot(directory);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			success: false,
			message,
			errors: [message],
		};
	}

	// Verify .swarm/plan.json exists (resolveWorkingDirectory checks directory
	// existence but not plan file presence)
	const planPath = path.join(directory, '.swarm', 'plan.json');
	if (!fs.existsSync(planPath)) {
		return {
			success: false,
			message: `Invalid working_directory: plan not found in "${directory}"`,
			errors: [`Invalid working_directory: plan not found in "${directory}"`],
		};
	}

	// Defense-in-depth: reject if resolved directory is a subdirectory of the
	// injected project root. This prevents .swarm artifacts from being created
	// or read from subdirectories. (FR-005)
	// Canonicalize both paths via realpathSync to handle symlinks and case differences.
	if (fallbackDir && directory !== fallbackDir) {
		const canonicalDir = fs.realpathSync(path.resolve(directory));
		const canonicalRoot = fs.realpathSync(path.resolve(fallbackDir));
		if (
			isStrictPathDescendant(canonicalDir, canonicalRoot) &&
			!hasExplicitProjectBoundary(canonicalDir)
		) {
			return {
				success: false,
				message:
					`Invalid working_directory: "${directory}" is a subdirectory of ` +
					`the project root "${fallbackDir}". Pass the project root path or ` +
					`omit working_directory entirely.`,
				errors: [
					`Subdirectory rejected: use project root "${fallbackDir}" instead`,
				],
			};
		}
	}

	let exactRepairRetry = false;
	if (isRepairRetryShape(args)) {
		try {
			const repairWal = await readWorkflowWalFile(
				'task-repair',
				validateSwarmPath(directory, `task-repairs/${args.task_id}.json`),
				args.task_id,
			);
			exactRepairRetry =
				repairWal?.state === 'PREPARED' &&
				repairWal.transitionId === args.transition_id;
		} catch (error) {
			return {
				success: false,
				message:
					'Task operation paused while recovering an interrupted task repair',
				errors: [error instanceof Error ? error.message : String(error)],
			};
		}
	}
	try {
		const recoveredCoder = await recoverCoderSettlement(
			directory,
			args.task_id,
		);
		if (recoveredCoder && ctx?.sessionID) {
			const callerSession = ensureAgentSession(ctx.sessionID);
			const workflow = getTaskWorkflowSnapshot(recoveredCoder.evidence);
			callerSession.taskWorkflowStates.set(args.task_id, workflow.state);
			callerSession.stageBCompletion?.delete(args.task_id);
			updateTaskWorkflowCache(callerSession, args.task_id, workflow);
		}
	} catch (error) {
		return {
			success: false,
			message:
				'Task operation paused while recovering an interrupted coder settlement',
			errors: [error instanceof Error ? error.message : String(error)],
		};
	}
	try {
		const recoveredTerminal = await recoverPreparedTaskTerminal(
			directory,
			args.task_id,
			ctx?.sessionID ?? 'update-task-status',
		);
		if (recoveredTerminal) {
			syncCallerWorkflowFromEvidence(
				ctx?.sessionID,
				args.task_id,
				recoveredTerminal.evidence,
			);
		}
	} catch (error) {
		return {
			success: false,
			message:
				'Task operation paused while recovering an interrupted terminal status transition',
			errors: [error instanceof Error ? error.message : String(error)],
		};
	}
	if (!exactRepairRetry) {
		try {
			const recoveredRepair = await recoverPreparedTaskRepair(
				directory,
				args.task_id,
				ctx?.sessionID ?? 'update-task-status',
			);
			if (recoveredRepair) {
				syncCallerWorkflowFromEvidence(
					ctx?.sessionID,
					args.task_id,
					readTaskEvidenceRaw(directory, args.task_id),
				);
			}
		} catch (error) {
			// A COMMITTED-but-unaudited repair WAL (the WAL is never deleted) makes
			// this lazy recovery retry its audit-event write on every call for the
			// task. Transient events.jsonl lock contention must not hard-block an
			// unrelated update_task_status call — the audit write itself has
			// already durably committed the workflow/plan transition and will be
			// retried opportunistically on a later call.
			if (
				error instanceof Error &&
				error.message.startsWith('TASK_REPAIR_AUDIT_LOCKED')
			) {
				logger.criticalWarn(
					`[update-task-status] task-repair audit recovery deferred for ${args.task_id}: ${error.message}`,
				);
			} else {
				return {
					success: false,
					message:
						'Task operation paused while recovering an interrupted task repair',
					errors: [error instanceof Error ? error.message : String(error)],
				};
			}
		}
	}

	// #1269 finding 2: consult the ledger-replay staleness signal BEFORE any mutation.
	// loadPlan attaches `_ledgerReplayStale` when it fell back to a stale plan.json
	// (plan.json hash mismatched the ledger, ledger replay threw, AND no critic-approved
	// snapshot was available). Mutating on top of that stale projection would silently
	// overwrite the authoritative ledger view, so refuse with structured recovery guidance
	// (mirroring the lock-blocked return shape) instead of relying on a logged warning.
	// Placed before the evidence write and lock acquisition so no mutation occurs on stale state.
	let loadedPlan: RuntimePlan | null = null;
	try {
		loadedPlan = await _internals.loadPlan(directory);
	} catch (error) {
		// loadPlan failure is non-fatal here — the mutation path (updateTaskStatus) performs
		// its own load and will surface a hard error; we only gate on a positive stale signal.
		return {
			success: false,
			message: 'Failed to load plan for task validation',
			errors: [error instanceof Error ? error.message : String(error)],
		};
	}
	if (!loadedPlan) {
		return {
			success: false,
			message: 'Failed to load plan for task validation',
			errors: ['Plan could not be loaded'],
		};
	}
	if (loadedPlan._ledgerReplayStale === true) {
		const staleReason =
			loadedPlan._ledgerReplayStaleReason ??
			'plan.json is stale relative to the active plan-ledger authority';
		return {
			success: false,
			message: `Task status update refused: plan.json is stale relative to the ledger (ledger replay failed). ${staleReason}`,
			errors: [staleReason],
			recovery_guidance:
				'Plan state could not be reconciled with the active plan-ledger authority. ' +
				'Retry save_plan with the unchanged loaded plan so it can reconverge the projections and authority metadata, then retry update_task_status.',
		};
	}

	const currentTask = loadedPlan.phases
		.flatMap((phase) => phase.tasks)
		.find((task) => task.id === args.task_id);
	if (!currentTask) {
		return {
			success: false,
			message: 'Failed to update task status',
			errors: [`Task not found: ${args.task_id}`],
		};
	}

	// Settled tasks may only move backward through the audited exact-CAS repair.
	// A task is "settled" iff its status is neither 'pending' nor 'in_progress'.
	// Reuse the already-loaded plan; do not add a second plan load.
	{
		const settledRejection = getSettledTransitionRejection(
			args.task_id,
			currentTask.status,
			args.status,
			args.force,
		);
		if (settledRejection) {
			return settledRejection;
		}
	}

	if (args.status === 'in_progress' && args.force === true) {
		const repairFieldsValid =
			typeof args.expected_state === 'string' &&
			args.expected_state.length > 0 &&
			Number.isInteger(args.expected_generation) &&
			(args.expected_generation ?? -1) >= 0 &&
			args.target_state === 'idle' &&
			typeof args.reason === 'string' &&
			args.reason.trim().length > 0 &&
			args.reason.length <= 2000 &&
			typeof args.transition_id === 'string' &&
			args.transition_id.trim().length > 0 &&
			args.transition_id.length <= 200 &&
			(args.retain_stage_b_verdicts === undefined ||
				typeof args.retain_stage_b_verdicts === 'boolean');
		if (!repairFieldsValid) {
			return {
				success: false,
				message:
					'TASK_REPAIR_INVALID: force repair requires an exact CAS and audit identity',
				errors: [
					'Provide expected_state, expected_generation, target_state="idle", a non-empty reason (max 2000 chars), and a non-empty transition_id (max 200 chars); retain_stage_b_verdicts, when given, must be a boolean.',
				],
			};
		}
		logger.log(
			`[update-task-status] Force-override: attempting audited repair for task ${args.task_id} (settled task, or in_progress at the retry-escalation rung per issue #3389; admission is verified under the plan lock) to in_progress`,
		);
	}

	// Status alone is not coder mutation proof. Exact caller correlation is
	// applied only after the authoritative plan write succeeds below.

	// Derive agent from swarmState session context, fallback to 'update-task-status'
	// sentinel. Derived here (rather than at the lock step below) because the
	// gate-block paths that record run-memory outcomes return before the lock.
	const agentName =
		(ctx?.sessionID ? swarmState.activeAgent.get(ctx.sessionID) : undefined) ??
		'update-task-status';

	// State machine check: task must have reached tests_run or complete state
	// Uses the validated directory for plan.json fallback resolution
	// Issue #2926: advisory lines captured here must stay visible to the
	// success return below, so the variable is declared at this (outer)
	// scope rather than inside the 'completed' block.
	let scopeAdvisories: string[] | undefined;
	if (args.status === 'completed') {
		// Legacy direct-helper callers retain diagnostic recovery. Real tool
		// execution is exact-evidence authoritative and must stay side-effect-free
		// until the durable completion transaction succeeds.
		if (!fallbackDir && !ctx?.sessionID) {
			recoverTaskStateFromDelegations(args.task_id, directory);
		}

		// Check if the phase requires reviewer — non-code phases (acceptance, docs) may not.
		// Declared external-evidence tasks (#3422) also exempt: council gates and
		// the reviewer precheck are code-QA machinery, inapplicable to a task whose
		// completion authority is the pinned external anchors (the under-lock
		// external arm owns the real admission check).
		let phaseRequiresReviewer = true;
		let taskDeclaresExternalEvidence = false;
		try {
			const planPath = path.join(directory, '.swarm', 'plan.json');
			const planRaw = fs.readFileSync(planPath, 'utf-8');
			const plan: {
				phases: Array<{
					id: number;
					tasks: Array<{ id: string; evidence_class?: string }>;
					required_agents?: string[];
				}>;
			} = JSON.parse(planRaw);
			const taskPhase = plan.phases.find((p) =>
				p.tasks.some((t) => t.id === args.task_id),
			);
			if (
				taskPhase?.required_agents &&
				!taskPhase.required_agents.includes('reviewer')
			) {
				phaseRequiresReviewer = false;
			}
			taskDeclaresExternalEvidence =
				taskPhase?.tasks.find((t) => t.id === args.task_id)?.evidence_class ===
				'external_git';
		} catch {
			// plan.json missing or unreadable — default to requiring reviewer
		}

		// Council gate: when council_mode is active, council evidence replaces
		// Stage B (reviewer/test_engineer). Check council first so the right error
		// is surfaced; when council is active, skip the reviewer gate entirely.
		// Declared external-evidence tasks (#3422) bypass council — the external
		// anchors replace every code-QA admission, and an external task can never
		// reach the pre_check_passed + verdict state the council gate demands.
		const councilCheck = taskDeclaresExternalEvidence
			? { blocked: false as const, active: false as const }
			: checkCouncilGate(directory, args.task_id);
		if (councilCheck.blocked) {
			// A blocked completion attempt is a real task failure with an in-band
			// reason — the exact signal run memory exists to replay next session.
			await recordRunMemoryOutcome(directory, {
				taskId: args.task_id,
				agent: agentName,
				outcome: 'fail',
				failureReason: `council gate: ${councilCheck.reason}`,
				fileTargets: resolveRunMemoryFileTargets(loadedPlan, args.task_id),
			});
			return {
				success: false,
				message:
					'Gate check failed: council gate not yet satisfied for task ' +
					args.task_id,
				errors: [councilCheck.reason],
			};
		}

		// Issue #2926: advisory lines from the scope gate must reach the
		// operator on SUCCESSFUL completions too, not only when the gate
		// blocks — otherwise the degraded-fallback disclosure is discarded
		// on exactly the common path it exists to describe.
		// Declared external-evidence tasks (#3422) skip this precheck: the
		// under-lock external arm runs the authoritative admission instead.
		// Same fallback directory as the locked check (`fallbackDir ?? directory`),
		// so both read one evidence source. Passing none without a session took the
		// legacy direct-caller path, which could admit what the locked check then
		// refused as TASK_COMPLETION_CAS_MISMATCH rather than this normal gate
		// message (#3165 E).
		if (
			phaseRequiresReviewer &&
			!councilCheck.active &&
			!taskDeclaresExternalEvidence
		) {
			// Issue #4229 (plan B.4, PC-7): reconcile a durable reviewer_run
			// residue that already holds every required gate once the route is
			// complete. Inside this guard on purpose: council-mode tasks,
			// external-evidence tasks and phases that do not require a reviewer
			// are never reconciled. Fail-closed: any refusal leaves the existing
			// guard below to produce the existing refusal text.
			await reconcileStageBRouteResidue(
				directory,
				args.task_id,
				ctx?.sessionID,
			);
			const reviewerCheck = await checkReviewerGateWithScope(
				args.task_id,
				directory,
				ctx?.sessionID,
				fallbackDir ?? directory,
			);
			if (reviewerCheck.reason) {
				const advisoryLines = reviewerCheck.reason
					.split('\n')
					.filter((line) => line.length > 0);
				if (advisoryLines.length > 0) scopeAdvisories = advisoryLines;
			}
			if (reviewerCheck.blocked) {
				await recordRunMemoryOutcome(directory, {
					taskId: args.task_id,
					agent: agentName,
					outcome: 'fail',
					failureReason: `QA gate: ${reviewerCheck.reason}`,
					fileTargets: resolveRunMemoryFileTargets(loadedPlan, args.task_id),
				});
				return {
					success: false,
					message:
						'Gate check failed: required QA gates not yet satisfied for task ' +
						args.task_id,
					errors: [reviewerCheck.reason],
				};
			}
		}
	}

	// Step 4: Update the task status with file lock to prevent concurrent writes
	const lockTaskId = `update-task-status-${args.task_id}-${Date.now()}`;
	const planFilePath = 'plan.json';
	let lockResult: Awaited<ReturnType<typeof tryAcquireLock>> | undefined;
	try {
		lockResult = await _internals.tryAcquireLock(
			directory,
			planFilePath,
			agentName,
			lockTaskId,
		);
	} catch (error) {
		return {
			success: false,
			message: 'Failed to acquire lock for task status update',
			errors: [error instanceof Error ? error.message : String(error)],
		};
	}
	if (!lockResult.acquired) {
		return {
			success: false,
			message: `Task status write blocked: plan.json is locked by ${lockResult.existing?.agent ?? 'another agent'} (task: ${lockResult.existing?.taskId ?? 'unknown'})`,
			errors: [
				'Concurrent plan write detected — retry after the current write completes',
			],
			recovery_guidance:
				'Wait a moment and retry update_task_status. A lock held by a running process never expires; a lock whose owner process has exited is normally broken automatically (up to 5 minutes after a recent break attempt), and an empty, unreadable or malformed lock file is broken automatically once it is more than 5 minutes old.',
		};
	}
	try {
		const lockedPlan = await _internals.loadPlan(directory);
		if (lockedPlan?._ledgerReplayStale === true) {
			return {
				success: false,
				message:
					'Task status update refused: plan became ledger-stale while waiting for the lock',
				errors: [
					lockedPlan._ledgerReplayStaleReason ??
						'plan.json is stale relative to the authoritative ledger',
				],
				recovery_guidance:
					'Retry save_plan with the unchanged loaded plan to reconverge the projection/hash, then retry update_task_status.',
			};
		}
		if (!lockedPlan) {
			return {
				success: false,
				message: 'Failed to update task status',
				errors: ['No approved plan is available under the plan lock'],
			};
		}
		let authoritativePlan = lockedPlan;
		const lockedPreparedRepairWal = await readPreparedWorkflowWal(
			directory,
			args.task_id,
			'task-repair',
		);
		const lockedExactRepairRetry =
			isRepairRetryShape(args) &&
			lockedPreparedRepairWal?.transitionId === args.transition_id;
		if (lockedPreparedRepairWal && !lockedExactRepairRetry) {
			try {
				const recoveredRepair = await recoverPreparedTaskRepairUnderPlanLock(
					directory,
					args.task_id,
					ctx?.sessionID ?? 'update-task-status',
					authoritativePlan,
				);
				if (recoveredRepair) {
					authoritativePlan = recoveredRepair.plan;
					syncCallerWorkflowFromEvidence(
						ctx?.sessionID,
						args.task_id,
						readTaskEvidenceRaw(directory, args.task_id),
					);
				}
			} catch (error) {
				if (
					error instanceof Error &&
					error.message.startsWith('TASK_REPAIR_AUDIT_LOCKED')
				) {
					logger.criticalWarn(
						`[update-task-status] task-repair audit recovery deferred for ${args.task_id}: ${error.message}`,
					);
				} else {
					return {
						success: false,
						message:
							'Task operation paused while recovering an interrupted task repair',
						errors: [error instanceof Error ? error.message : String(error)],
					};
				}
			}
		}
		if (
			await hasPreparedWorkflowWal(directory, args.task_id, 'task-terminal')
		) {
			try {
				const recoveredTerminal =
					await recoverPreparedTaskTerminalUnderPlanLock(
						directory,
						args.task_id,
						ctx?.sessionID ?? 'update-task-status',
						authoritativePlan,
					);
				if (recoveredTerminal) {
					authoritativePlan = recoveredTerminal.plan;
					syncCallerWorkflowFromEvidence(
						ctx?.sessionID,
						args.task_id,
						recoveredTerminal.evidence,
					);
				}
			} catch (error) {
				return {
					success: false,
					message:
						'Task operation paused while recovering an interrupted terminal status transition',
					errors: [error instanceof Error ? error.message : String(error)],
				};
			}
		}
		const lockedTask = authoritativePlan.phases
			.flatMap((phase) => phase.tasks)
			.find((task) => task.id === args.task_id);
		if (!lockedTask) {
			return {
				success: false,
				message: 'Failed to update task status',
				errors: [`Task not found: ${args.task_id}`],
			};
		}
		const lockedSettledRejection = getSettledTransitionRejection(
			args.task_id,
			lockedTask.status,
			args.status,
			args.force,
		);
		if (lockedSettledRejection) {
			return lockedSettledRejection;
		}
		const forceRepair = args.status === 'in_progress' && args.force === true;
		const repairResult = forceRepair
			? await repairTaskWorkflowUnderPlanLock({
					directory,
					taskId: args.task_id,
					actor: agentName,
					reason: args.reason as string,
					transitionId: args.transition_id as string,
					retainStageBVerdicts: args.retain_stage_b_verdicts === true,
					expectedState: args.expected_state as string,
					expectedGeneration: args.expected_generation as number,
					currentPlanStatus: lockedTask.status,
					currentPlan: authoritativePlan,
					updatePlan: () =>
						_internals.updateTaskStatus(
							directory,
							args.task_id,
							'in_progress',
							{ force: true, planLockAlreadyHeld: true },
						),
				})
			: null;
		let updatedPlan: RuntimePlan;
		let terminalEvidence: Awaited<
			ReturnType<typeof transitionTaskWorkflowEvidence>
		> | null = null;
		if (args.status === 'completed') {
			const lockedTaskPhase = authoritativePlan.phases.find((phase) =>
				phase.tasks.some((task) => task.id === args.task_id),
			);
			const lockedPhaseRequiresReviewer =
				!lockedTaskPhase?.required_agents ||
				lockedTaskPhase.required_agents.includes('reviewer');
			// #3422: an external_git declaration reroutes completion through the
			// attested anchor bundle; the reviewer gate and council are code-QA
			// machinery an externally verified deliverable replaces.
			const lockedTaskDeclaresExternal =
				lockedTask.evidence_class === 'external_git';
			const terminalResult = await commitTaskTerminalUnderPlanLock({
				directory,
				taskId: args.task_id,
				actor: agentName,
				transitionId: `plan-status:${args.task_id}:completed:${Date.now()}`,
				currentPlanStatus: lockedTask.status,
				targetStatus: 'completed',
				qaExempt: !lockedPhaseRequiresReviewer && !lockedTaskDeclaresExternal,
				resolveTerminal: (evidence) => ({
					targetStatus: 'completed',
					qaExempt: !lockedPhaseRequiresReviewer && !lockedTaskDeclaresExternal,
					readOnlyNoMutation: !lockedPhaseRequiresReviewer
						? false
						: isReadOnlyNoMutationEligible(evidence, {
								currentDeclaredFiles: lockedTask.files_touched,
							}),
					externalEvidence: lockedTaskDeclaresExternal,
				}),
				currentPlan: authoritativePlan,
				validateEvidence: async () => {
					if (lockedTaskDeclaresExternal) {
						// Admission rests on the shared proof-currency predicates
						// (#3422 R2F3): first completion needs initial eligibility,
						// a duplicate also accepts a current proof in state
						// 'complete'. The qaExempt escape never bypasses this.
						const externalTaskEvidence = _internals.readTaskEvidenceRaw(
							directory,
							args.task_id,
						);
						const planIdentity = {
							title: authoritativePlan.title,
							swarm: authoritativePlan.swarm,
						};
						const externalWorkflow =
							getTaskWorkflowSnapshot(externalTaskEvidence);
						if (
							!isExternalEvidenceInitialCompletionEligible(
								planIdentity,
								lockedTask,
								externalTaskEvidence,
							) &&
							!(
								externalWorkflow.state === 'complete' &&
								externalProofCurrent(
									planIdentity,
									lockedTask,
									externalTaskEvidence,
								)
							)
						) {
							throw new Error(
								`TASK_COMPLETION_CAS_MISMATCH: Task ${args.task_id} declares external_git evidence but has no current matched attestation; run /swarm attest ${args.task_id} first`,
							);
						}
						return;
					}
					const lockedGate = checkReviewerGate(
						args.task_id,
						directory,
						false,
						ctx?.sessionID,
						fallbackDir ?? directory,
						lockedTask.files_touched ?? null,
					);
					const lockedCouncil = checkCouncilGate(directory, args.task_id);
					if (
						lockedCouncil.blocked ||
						(lockedPhaseRequiresReviewer &&
							!lockedCouncil.active &&
							lockedGate.blocked)
					) {
						throw new Error(
							`TASK_COMPLETION_CAS_MISMATCH: ${lockedCouncil.blocked ? lockedCouncil.reason : lockedGate.reason}`,
						);
					}
				},
				updatePlan: async () => {
					const next = await _internals.updateTaskStatus(
						directory,
						args.task_id,
						'completed',
						{ force: false, planLockAlreadyHeld: true },
					);
					const persisted = next.phases
						.flatMap((phase) => phase.tasks)
						.find((task) => task.id === args.task_id);
					if (persisted?.status !== 'completed') {
						throw new Error('TASK_STATUS_WRITE_NOT_APPLIED');
					}
					return next;
				},
			});
			updatedPlan = terminalResult.plan;
			terminalEvidence = terminalResult.evidence;
		} else if (args.status === 'blocked') {
			const terminalResult = await commitTaskTerminalUnderPlanLock({
				directory,
				taskId: args.task_id,
				actor: agentName,
				transitionId: `plan-status:${args.task_id}:blocked:${Date.now()}`,
				currentPlanStatus: lockedTask.status,
				targetStatus: 'blocked',
				qaExempt: false,
				currentPlan: authoritativePlan,
				updatePlan: async () => {
					const next = await _internals.updateTaskStatus(
						directory,
						args.task_id,
						'blocked',
						{ force: false, planLockAlreadyHeld: true },
					);
					const persisted = next.phases
						.flatMap((phase) => phase.tasks)
						.find((task) => task.id === args.task_id);
					if (persisted?.status !== 'blocked') {
						throw new Error('TASK_STATUS_WRITE_NOT_APPLIED');
					}
					return next;
				},
			});
			updatedPlan = terminalResult.plan;
			terminalEvidence = terminalResult.evidence;
		} else {
			updatedPlan =
				repairResult?.plan ??
				(await _internals.updateTaskStatus(
					directory,
					args.task_id,
					args.status as TaskStatus,
					{ force: false, planLockAlreadyHeld: true },
				));
			const persisted = updatedPlan.phases
				.flatMap((phase) => phase.tasks)
				.find((task) => task.id === args.task_id);
			if (persisted?.status !== args.status) {
				throw new Error('TASK_STATUS_WRITE_NOT_APPLIED');
			}
		}

		if (terminalEvidence) {
			const terminal = getTaskWorkflowSnapshot(terminalEvidence);
			const callerSession = ctx?.sessionID
				? swarmState.agentSessions.get(ctx.sessionID)
				: undefined;
			if (callerSession) {
				const session = callerSession;
				session.taskWorkflowStates.set(args.task_id, terminal.state);
				session.stageBCompletion?.delete(args.task_id);
				updateTaskWorkflowCache(session, args.task_id, terminal);
			}
		}

		// r14 audit repair (P1-5): the AUTHORITATIVE task release. The child
		// transports (background completion observer, sync Task handoff)
		// deliberately write only the non-final 'pending' context-map summary
		// until this point; promote it to 'approved' now. Never overwrites a
		// terminal 'rejected' entry; best-effort — it must never block the
		// status update. Gated on the context_map config like both writers.
		if (args.status === 'completed') {
			try {
				const config = loadPluginConfig(directory);
				if (config.context_map?.enabled === true) {
					// r16 (P2): the coordinated promotion — the whole
					// load→promote→save cycle runs under the cross-process
					// context-map lock so a concurrent writer cannot lose it.
					await promoteContextMapTaskReleaseLocked(directory, args.task_id);
				}
			} catch {
				// observation only — the release itself already succeeded
			}
		}

		if (args.status === 'in_progress') {
			if (ctx?.sessionID)
				ensureAgentSession(ctx.sessionID).currentTaskId = args.task_id;
			if (repairResult) {
				const callerSession = ctx?.sessionID
					? swarmState.agentSessions.get(ctx.sessionID)
					: undefined;
				if (callerSession) {
					const session = callerSession;
					session.taskWorkflowStates.set(args.task_id, 'idle');
					session.stageBCompletion?.delete(args.task_id);
					session.taskCouncilApproved?.delete(args.task_id);
					session.taskCouncilWorkflowGeneration?.delete(args.task_id);
					updateTaskWorkflowCache(session, args.task_id, {
						generation: repairResult.generation,
					});
				}
			}
		}

		return {
			success: true,
			message: 'Task status updated successfully',
			task_id: args.task_id,
			new_status: args.status,
			current_phase: updatedPlan.current_phase,
			...(scopeAdvisories && scopeAdvisories.length > 0
				? { warnings: scopeAdvisories }
				: {}),
		};
	} catch (error) {
		// Lock will be released in finally block
		return {
			success: false,
			message: 'Failed to update task status',
			errors: [error instanceof Error ? error.message : String(error)],
		} as UpdateTaskStatusResult;
	} finally {
		if (lockResult?.acquired && lockResult.lock._release) {
			try {
				await lockResult.lock._release();
			} catch (releaseError) {
				// Log but don't propagate - original error/context takes precedence
				logger.log('[update-task-status] Lock release failed:', releaseError);
			}
		}
	}
}

/**
 * Tool definition for update_task_status
 */
export const update_task_status: ToolDefinition = createSwarmTool({
	description:
		'Update the status of a specific task in the implementation plan. ' +
		'Task status can be one of: pending, in_progress, completed, blocked.',
	args: {
		task_id: z
			.string()
			.min(1)
			.regex(/^\d+\.\d+(\.\d+)*$/, 'Task ID must be in N.M or N.M.P format')
			.describe('Task ID in N.M format, e.g. "1.1", "1.2.3"'),
		status: z
			.enum(['pending', 'in_progress', 'completed', 'blocked'])
			.describe(
				'New status for the task: pending, in_progress, completed, or blocked',
			),
		working_directory: z
			.string()
			.optional()
			.describe('Working directory where the plan is located'),
		force: z
			.boolean()
			.optional()
			.default(false)
			.describe(
				'Enable the audited repair contract: re-open a settled task, or an in_progress task that reached the retry ladder user_escalation rung (issue #3389). Requires expected_state, expected_generation, target_state="idle", reason, and transition_id. Clears every workflow gate proof unless retain_stage_b_verdicts is true.',
			),
		expected_state: z
			.string()
			.optional()
			.describe('CAS workflow state expected by a force repair.'),
		expected_generation: z
			.number()
			.int()
			.min(0)
			.optional()
			.describe('ABA-safe workflow generation expected by a force repair.'),
		target_state: z
			.literal('idle')
			.optional()
			.describe(
				'Repair target state. The only valid target is idle (re-opens the task for new work).',
			),
		reason: z
			.string()
			.min(1)
			.max(2000)
			.optional()
			.describe('Required human-readable audit reason for a force repair.'),
		transition_id: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				'Caller-generated idempotency key for an audited force repair.',
			),
		retain_stage_b_verdicts: z
			.boolean()
			.optional()
			.describe(
				'Force repair only (issue #4164; ignored without force:true). Default false: the repair clears every workflow gate proof (pre_check, reviewer, test_engineer, critic, critic_sounding_board, council), so the reopened task must be re-reviewed and re-tested. Set true ONLY for an administrative reopen of UNCHANGED code (e.g. the tests_run completion-gate catch-22 escape): the reviewer, test_engineer and critic receipts are kept, and pre_check, critic_sounding_board and council are still cleared. Never set it when reopening for a defect or new work: nothing re-checks the kept receipts against the code. Part of the transition_id idempotency identity and recorded in the task_workflow_repaired audit event.',
			),
	},
	execute: async (args: unknown, _directory: string, _ctx?: ToolContext) => {
		return JSON.stringify(
			await executeUpdateTaskStatus(
				args as UpdateTaskStatusArgs,
				_directory,
				_ctx,
			),
			null,
			2,
		);
	},
});
