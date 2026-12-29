/**
 * Delegation Gate Hook
 *
 * Warns the architect when coder delegations are too large or batched.
 * Uses experimental.chat.messages.transform to provide non-blocking guidance.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ZodError, z } from 'zod';
import { validSoundingBoardCallerCategory } from '../agents/sounding-board-policy.js';
import type {
	BackgroundCoderReservation,
	BackgroundDelegationRecord,
	BackgroundPlanCriticDispatch,
	BackgroundTaskChangeContext,
	BackgroundWorktreeDescriptor,
	RecordPendingInput,
} from '../background/pending-delegations.js';
import {
	buildBackgroundCoderReservationId,
	findLatestCoderTaskForParentSession,
	findLatestSettledCoderFilesForTask,
	readDelegationsDetailedForDecisions,
	readDurableIngestionOutcome,
} from '../background/pending-delegations.js';
import { isStageBBarrierSatisfied } from '../background/stage-b-barrier.js';
import {
	deleteStageBDispatchBindings,
	readStageBDispatchBindings,
	recordStageBDispatchBindings,
} from '../background/stage-b-dispatch-binding-store.js';
import {
	captureWorkspaceSnapshotAsync,
	changedFilesSinceSnapshotAsync,
} from '../background/workspace-snapshot.js';
import type { PluginConfig } from '../config';
import {
	resolveEffectiveAgentOverride,
	resolveRegisteredAgentModel,
	resolveRuntimeAgentModel,
} from '../config/agent-model.js';
import { ALL_AGENT_NAMES } from '../config/agent-names.js';
import { DEFAULT_MODELS } from '../config/constants';
import {
	type Plan,
	resolveActivePhaseId,
	type Task,
} from '../config/plan-schema';
import { isKnownCanonicalRole, stripKnownSwarmPrefix } from '../config/schema';
import {
	DEFAULT_QA_GATES,
	getEffectiveGates,
	getProfileForIdentity,
	type QaGates,
} from '../db/qa-gate-profile.js';
import {
	resolveEpicDispatchPolicy,
	resolveEpicPrFeedbackConflict,
} from '../epic/gate-policy.js';
import { epicSentinelExists, isEpicOpenForProject } from '../epic/lifecycle.js';
import { commitEpicResidueAfterDelegation } from '../epic/residue-commit.js';
import { epicIsolationDegradedMessage } from '../epic/task-landing.js';
import {
	appendCoreEventSync,
	CORE_EVENT_LOCKED,
	type CoderRetryEscalationAction,
	getCoderRetryEscalationActions,
} from '../events/core-events.js';
import {
	isLegacyTaskGateRequirementsChain,
	readTaskGateRequirementsReceiptsSync,
	sessionRouteEvidenceFromTaskGateRequirements,
	type TaskGateRequirementsReceipt,
} from '../evidence/task-gate-requirements.js';
import { isReadOnlyTool } from '../full-auto/policy';
import {
	compareTaskWorkflowStateRank,
	isTaskEvidenceReceiptRollbackFailure,
	readTaskEvidenceRaw,
	type TaskRetryProvenanceEntry,
} from '../gate-evidence';
import { isMarkdownOnlyTaskChange } from '../gate-evidence-classification.js';
import { takeForegroundTransientError } from '../host/v2/foreground-transient-error.js';
import type { V2SubagentDialect } from '../host/v2/native-async-mode';
import {
	routeReviewForChanges,
	shouldParallelizeReview,
} from '../parallel/review-router.js';
import {
	extractPlanCriticVerdict,
	PLAN_CRITIC_GATE_INTENT_SIGNALS,
	PLAN_CRITIC_TASK_SIGNALS,
	recordVerifiedPlanCriticApproval,
	taskIsExplicitPlanCriticGate,
} from '../plan/critic-approval.js';
import {
	approvedSnapshotCoversPlan,
	computePlanStructureHash,
	loadLastPlanCriticApprovedSnapshot,
	takeSnapshotEvent,
} from '../plan/ledger';
import { loadPlanJsonOnly, savePlan } from '../plan/manager';
import {
	computeParallelVerdict,
	isProvablyDisjoint,
} from '../plan/parallel-verdict';
import { derivePlanId } from '../plan/utils.js';
import { resetPrmSessionState } from '../prm/index.js';
import {
	flushRouteRetirementObligation,
	isRouteBlockedForSettlement as isRouteBlockedForSettlementInRegistry,
	recordRouteFault,
	recordRouteInvalidation,
	retireRouteInvalidationsForCall,
	retireRouteInvalidationsForCallInDirectory,
} from '../review/route-invalidation-registry.js';
import {
	buildReviewRoutePending,
	buildReviewRouteReceipt,
	buildReviewRouteRouterError,
	enforcePersistedReviewRouteReceipt,
	persistReviewRouteReceipt,
	type ReviewRouteEvidence,
	type ReviewRouteRecord,
} from '../review/routing-enforcement.js';
import {
	isStageBRouteCompleteAtSettlement,
	stageBRouteSupersessionReason,
} from '../review/stage-b-route-settlement.js';
import { isPathWithinDeclaredScope } from '../scope/path-identity';
import {
	canonicalWorkspaceIdentity,
	clearExactScopeBinding,
	clearScopeBindings,
	createPrFeedbackScopeBinding,
	createScopeBinding,
	deriveChildScopeBinding,
	formatCoderScopeConflict,
	MAX_PENDING_SCOPE_BINDINGS,
	resolveCoderScopeSources,
	type ScopeBinding,
} from '../scope/scope-binding';
import {
	claimScopeBindingForChildDurably,
	clearScopeBindingFromDisk,
	persistAndRegisterScopeBinding,
	resolveScopeBindingFromDisk,
} from '../scope/scope-persistence';
import { formatScopeResolutionDiagnostic } from '../scope/scope-resolution-diagnostic';
import type { AgentSessionState, TaskWorkflowState } from '../state';
import {
	advanceTaskState,
	ensureAgentSession,
	getModifiedFilesForTask,
	getSettledStageBRouteEvidence,
	getStageBRouteEvidence,
	getTaskState,
	hasActiveLeanTurbo,
	hasActiveTurboMode,
	isCouncilGateActive,
	isStageBRouteRequired,
	markStageBRouteRequired,
	mergeStageBRouteEvidence,
	recordStageBCompletion,
	reserveStageBRouteEvidence,
	resolveDispatchParent,
	restoreDispatchParentEntry,
	swarmState,
	updateTaskWorkflowCache,
	writeDispatchParentEntry,
} from '../state';
import { telemetry } from '../telemetry.js';
import type {
	DelegationEnvelope,
	EnvelopeValidationResult,
} from '../types/delegation.js';
import * as logger from '../utils/logger';
import { isInfraTransientProviderError } from '../utils/provider-error-classification.js';
import { isStrictTaskId } from '../validation/task-id';
import {
	collectPlanTaskIdContextFromPhases,
	type PlanTaskIdContext,
	toTaskIdPlanContextOptions,
} from './plan-task-id-context.js';
import {
	EXPLICIT_TASK_ID_FIELDS,
	resolveDelegatedPlanTaskId,
	resolveTaskId,
	TASK_ID_RESOLUTION_LIMITS,
	type TaskIdPolicy,
} from './task-id-resolver.js';

export { resolveDelegatedPlanTaskId } from './task-id-resolver.js';

import {
	abortCoderSettlement,
	abortCoderSettlementIfDoomed,
	beginCoderSettlement,
	completeCoderSettlementCleanup,
	hasUnattributedEmptyScopeMutation,
	markCoderSettlementUntrackedAsync,
	recordCoderMergeProvenance,
	recoverCoderSettlement,
	releaseCoderDispatchOwnership,
	settleCoderDispatch,
	untrackedAsyncCoderHint,
} from '../workflow/coder-settlement.js';
import { recoverPreparedTaskRepair } from '../workflow/task-repair.js';
import { recoverPreparedTaskTerminal } from '../workflow/task-terminal.js';
import { isCodeModeWrapperCall } from './code-mode-wrapper';
import { recordDeadLaneReclaim } from './delegation-gate/dead-lane-reclaim';
import {
	assertTaskIdNotForeignLaneSession,
	awaitingMergeByCallID,
	checkStandardWorktreeSerializationRelease,
	cleanupStandardWorktreeForCallId,
	finishStandardWorktreeDispatch,
	getStandardWorktreeDegradationReason,
	precreateStandardWorktreeSession,
	resetStandardWorktreeIsolationState,
	resolveWorktreeIsolationConfig,
	type StandardWorktreeDispatch,
	sanitizeWorktreeTaskId,
	standardWorktreeByCallID,
	standardWorktreeSerializationSessions,
} from './delegation-gate/worktree-isolation';
import {
	consumePrFeedbackScopeDeclaration,
	readPrReviewReentryBindingContext,
	resolvePrFeedbackScopeDeclaration,
} from './pr-workflow-gate.js';
export { resetStandardWorktreeIsolationState };

import { matchesTier3 } from '../parallel/tier3-classifier.js';
import { pushAdvisory } from '../utils/advisory-queue';
import { sanitizeDenialText } from '../utils/sanitize-advisory-text';
import { bindInjectedTraceToCorrelation } from './delegate-directive-injection';
import { _internals as _wtiInternals } from './delegation-gate/worktree-isolation';
import {
	initDurableStatusPath,
	recordWorktreeMergeFailure,
} from './delegation-gate/worktree-merge-status';
import { deleteStoredInputArgs, getStoredInputArgs } from './guardrails';
import { redactEmbeddedPaths } from './guardrails/audit-log';
import { resolveMessageTransformContext } from './host-boundary';
import { parseDelegateDirectiveTraceId } from './knowledge-injector';
import { isTaskToolId, normalizeToolName } from './normalize-tool-name';
import {
	insertGuidanceCarrier,
	isGuidanceCarrier,
} from './system-guidance-carrier';
import { validateSwarmPath } from './utils';

const EvidenceTaskIdPlanSchema = z
	.object({
		phases: z
			.array(
				z
					.object({
						tasks: z
							.array(
								z
									.object({
										id: z.string(),
										status: z.string().optional(),
									})
									.passthrough(),
							)
							.optional(),
					})
					.passthrough(),
			)
			.optional(),
	})
	.passthrough();

/**
 * v6.33.1 CRIT-1: Fallback map for declared coder scope by taskId.
 * When messagesTransform sets declaredCoderScope on the architect session,
 * the coder session may not exist yet. This map allows scope-guard to look up
 * the scope by taskId when the session's declaredCoderScope is null.
 *
 * v6.70.0 gap-closure: this map is module-scoped (not inside `swarmState`) and
 * is cleared by `resetSwarmState` via `clearPendingCoderScope()` below. Without
 * that cleanup, a `/swarm close` followed by a new session with a colliding
 * taskId (e.g. "1.1") would inherit stale scope from the previous swarm.
 */
class BoundedPendingScopeMap extends Map<string, string[]> {
	private readonly expiresAtByKey = new Map<string, number>();
	private sweepExpired(now = Date.now()): void {
		for (const [key, expiresAt] of this.expiresAtByKey) {
			if (expiresAt <= now) this.delete(key);
		}
	}
	override set(key: string, value: string[]): this {
		this.sweepExpired();
		this.delete(key);
		super.set(key, value);
		this.expiresAtByKey.set(key, Date.now() + 5 * 60_000);
		while (this.size > MAX_PENDING_SCOPE_BINDINGS) {
			const oldest = this.keys().next().value as string | undefined;
			if (!oldest) break;
			this.delete(oldest);
		}
		return this;
	}
	override get(key: string): string[] | undefined {
		this.sweepExpired();
		return super.get(key);
	}
	override has(key: string): boolean {
		this.sweepExpired();
		return super.has(key);
	}
	override delete(key: string): boolean {
		this.expiresAtByKey.delete(key);
		return super.delete(key);
	}
	override clear(): void {
		this.expiresAtByKey.clear();
		super.clear();
	}
}

/** @deprecated Compatibility-only test fixture; never consulted by production. */
export const pendingCoderScopeByTaskId = new BoundedPendingScopeMap();

function pendingScopeKey(directory: string, taskId: string): string | null {
	const workspace = canonicalWorkspaceIdentity(directory);
	return workspace ? `${workspace}\0${taskId}` : null;
}

function exactProvisioningOwnerForBackgroundDescriptor(
	owner: StandardWorktreeDispatch['provisioningOwner'],
): BackgroundWorktreeDescriptor['provisioningOwner'] | undefined {
	if (
		owner?.reservationId === undefined ||
		owner.generation === undefined ||
		owner.branchName === undefined
	) {
		return undefined;
	}
	return {
		reservationId: owner.reservationId,
		generation: owner.generation,
		branchName: owner.branchName,
	};
}

export function setPendingCoderScope(
	directory: string,
	taskId: string,
	files: string[],
): void {
	const key = pendingScopeKey(directory, taskId);
	if (key) pendingCoderScopeByTaskId.set(key, files);
}

export function getPendingCoderScope(
	directory: string,
	taskId: string,
): string[] | null {
	const key = pendingScopeKey(directory, taskId);
	return key ? (pendingCoderScopeByTaskId.get(key) ?? null) : null;
}

/**
 * v6.70.0 gap-closure: clears the pending coder-scope map. Exported as a
 * helper (rather than importing the map directly from state.ts) to avoid the
 * circular import `state.ts ↔ delegation-gate.ts`. Called by `resetSwarmState`.
 */
export function clearPendingCoderScope(): void {
	pendingCoderScopeByTaskId.clear();
}

type PreparedCoderScope =
	| {
			kind: 'pr_feedback';
			plan: null;
			taskId: string;
			declaredFiles: string[] | null;
			binding: ScopeBinding;
	  }
	| {
			kind: 'plan';
			plan: Plan;
			taskId: string;
			declaredFiles: string[] | null;
			binding: ScopeBinding;
	  };

/**
 * Whether Turbo may skip the Stage A re-delegation block for `taskId`.
 *
 * Tier 3 is defined by the files a task touches (security-sensitive paths,
 * src/parallel/tier3-classifier.ts). The gate used to guess it from the task
 * id (`startsWith('3.')`): every phase-3 task was treated as Tier 3 and a
 * security-sensitive task in any other phase was bypassed. Only a task whose
 * planned `files_touched` are known and contain no Tier 3 path is bypassable;
 * an unknown task, an empty file list or an unreadable plan is not.
 */
async function turboMayBypassTask(
	directory: string,
	taskId: string,
): Promise<boolean> {
	try {
		const plan = await loadPlanJsonOnly(directory);
		for (const phase of plan?.phases ?? []) {
			for (const task of phase.tasks ?? []) {
				if (task.id !== taskId) continue;
				return (
					Array.isArray(task.files_touched) &&
					task.files_touched.length > 0 &&
					!matchesTier3(task.files_touched)
				);
			}
		}
	} catch {
		// Unreadable plan: fail closed (no bypass).
	}
	return false;
}

async function prepareCoderScope(
	directory: string,
	input: { sessionID: string; callID: string },
	args: Record<string, unknown>,
): Promise<PreparedCoderScope> {
	const rawTaskId =
		typeof args.task_id === 'string'
			? args.task_id.trim()
			: typeof args.taskId === 'string'
				? args.taskId.trim()
				: '';
	if (isStrictTaskId(rawTaskId)) {
		// Issue #2469: authenticated PR_FEEDBACK scope is a controller-owned
		// authority source, not a fallback for a missing generic plan. Resolve it
		// first even when plan.json exists, validate all caller-supplied scope
		// material before consuming it, then reserve it atomically to this call.
		const resolvedFeedbackScope = await resolvePrFeedbackScopeDeclaration(
			directory,
			input.sessionID,
			rawTaskId,
		);
		if (resolvedFeedbackScope) {
			const directives = extractTaskFileDirectives(args);
			if (directives.present && !directives.files) {
				throw new Error(
					'SCOPE_NOT_DECLARED: FILE: directives are present but empty or ambiguous; provide one complete relative path per FILE: line.',
				);
			}
			const resolved = resolveCoderScopeSources({
				explicitFiles: resolvedFeedbackScope.files,
				planFiles: null,
				fileDirectiveFiles: directives.files,
			});
			if (!resolved.ok) throw new Error(formatCoderScopeConflict(resolved));
			await _internals.beforePrFeedbackScopeConsume?.();
			const feedbackScope = await consumePrFeedbackScopeDeclaration(
				directory,
				input.sessionID,
				rawTaskId,
				input.callID,
				resolvedFeedbackScope,
			);
			if (!feedbackScope) {
				throw new Error(
					'SCOPE_NOT_DECLARED: PR-feedback scope could not be reserved by this Task invocation (the declaration was replaced, the workflow left PR_FEEDBACK, or its revision changed).',
				);
			}
			const binding = createPrFeedbackScopeBinding({
				directory,
				taskId: rawTaskId,
				files: resolved.files,
				ownerSessionId: input.sessionID,
				ownerMessageId: input.callID,
				dispatchCallId: input.callID,
				activation: 'pending_child',
				workflowSessionId: input.sessionID,
				workflowRevisionDigest: feedbackScope.revisionDigest,
			});
			if (!binding) {
				throw new Error(
					'SCOPE_NOT_DECLARED: PR-feedback scope could not be bound to this Task invocation.',
				);
			}
			return {
				kind: 'pr_feedback',
				plan: null,
				taskId: rawTaskId,
				declaredFiles: resolved.files,
				binding,
			};
		}
	}
	// loadPlanJsonOnly swallows read/parse errors and returns null for missing,
	// corrupt, or schema-invalid plan.json — it never throws (see plan/manager.ts).
	const plan = await loadPlanJsonOnly(directory);
	if (!plan) {
		// Issue #1914: no plan AND no PR-feedback declaration. One message
		// covers missing / corrupt / schema-invalid (loadPlanJsonOnly already
		// logged the validation warning).
		const planPath = path.join(directory, '.swarm', 'plan.json');
		throw new Error(
			`SCOPE_NOT_DECLARED: no valid plan found at ${planPath} (file missing or invalid). Declare a plan via save_plan or run /swarm plan first.`,
		);
	}
	const planTaskIdContext = collectPlanTaskIdContextFromPhases(plan.phases);
	const taskId = resolveDelegatedPlanTaskId(
		args,
		toTaskIdPlanContextOptions(planTaskIdContext),
	);
	if (!taskId) {
		// Cause-specific diagnostic so the architect can self-correct in one turn
		// instead of guessing (issue #1914 Defect 2).
		throw new Error(
			`SCOPE_NOT_DECLARED: ${describeCoderScopeFailure(args, planTaskIdContext)}`,
		);
	}
	const declaredFilesForTask = getPlanTaskDeclaredFiles(plan, taskId);
	if (!declaredFilesForTask) {
		const known =
			planTaskIdContext.status === 'available'
				? [...planTaskIdContext.taskIds].sort().join(', ') || '(none)'
				: '(omitted: plan task context over limit)';
		throw new Error(
			`SCOPE_NOT_DECLARED: task_id "${taskId}" does not match any known plan task id. Known: ${known}. Update the dispatch or revise the plan.`,
		);
	}
	const directives = extractTaskFileDirectives(args);
	if (directives.present && !directives.files) {
		throw new Error(
			'SCOPE_NOT_DECLARED: FILE: directives are present but empty or ambiguous; provide one complete relative path per FILE: line.',
		);
	}
	const explicitResolution = resolveScopeBindingFromDisk({
		directory,
		plan,
		taskId,
		ownerSessionId: input.sessionID,
		requireDeclaration: true,
		includeExpired: true,
	});
	if (
		explicitResolution.status === 'ambiguous' ||
		explicitResolution.status === 'expired' ||
		explicitResolution.status === 'overloaded' ||
		explicitResolution.status === 'store_unreadable'
	) {
		throw new Error(
			formatScopeResolutionDiagnostic({
				resolution: explicitResolution,
				taskId,
				sessionId: input.sessionID,
			}) ?? 'SCOPE_NOT_DECLARED: durable declaration resolution failed.',
		);
	}
	const explicitBinding =
		explicitResolution.status === 'found' ? explicitResolution.binding : null;
	const resolved = resolveCoderScopeSources({
		explicitFiles: explicitBinding?.files,
		planFiles: declaredFilesForTask,
		fileDirectiveFiles: directives.files,
	});
	if (!resolved.ok) {
		throw new Error(formatCoderScopeConflict(resolved));
	}
	const binding = createScopeBinding({
		directory,
		plan,
		taskId,
		files: resolved.files,
		ownerSessionId: input.sessionID,
		ownerMessageId: input.callID,
		dispatchCallId: input.callID,
		activation: 'pending_child',
		source: resolved.source,
	});
	if (!binding) {
		throw new Error(
			'SCOPE_NOT_DECLARED: coder scope could not be bound to this Task invocation.',
		);
	}
	return {
		kind: 'plan',
		plan,
		taskId,
		// Use the same authoritative scope that was bound for this call. When
		// an empty plan scope is supplemented by a FILE directive, retaining the
		// empty plan array here would incorrectly mint a read-only settlement
		// proof for a non-empty coder scope.
		declaredFiles: resolved.files,
		binding,
	};
}

/**
 * Issue #1151: OpenCode v1.16.2 background subagents.
 *
 * `Task` with `background=true` (gated upstream by
 * `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true`) returns a "running" placeholder
 * immediately and completes later via synthetic parent injection. The delegation gate
 * treats a foreground `Task` result as completion, so the running placeholder must be
 * tracked without terminal side effects. When the opt-in is enabled, trusted deferred
 * completion ingestion performs exact parent correlation, workspace settlement, and
 * role-appropriate state/evidence updates. With the opt-in disabled (the default while
 * upstream remains experimental), background swarm delegations are fail-closed-blocked.
 * We do NOT silently coerce `background` to false.
 */
export const SWARM_BACKGROUND_TASK_BLOCKED_MESSAGE =
	'SWARM_BACKGROUND_TASK_BLOCKED: OpenCode background subagents (Task with background=true, ' +
	'requires OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true or OPENCODE_EXPERIMENTAL=true) ' +
	'remain experimental upstream and are disabled by default in swarm. Omit `background` ' +
	'(or set background=false), or explicitly enable hooks.background_subagents only after ' +
	'reviewing the background-subagent recovery and readiness guidance.';

/**
 * Fail-closed background-flag detector. Treats both the boolean `true` and the
 * stringified `'true'` as background so a stringified flag cannot bypass the guard.
 */
export function isBackgroundTrue(value: unknown): boolean {
	return value === true || value === 'true';
}

/**
 * True when a `Task` tool RESULT looks like an OpenCode background "running"
 * placeholder (`state: "running"` or `metadata.background === true`). Belt-and-
 * suspenders for `toolAfter`; never throws.
 */
export function outputLooksLikeBackgroundRunning(output: unknown): boolean {
	if (typeof output !== 'object' || output === null) return false;
	const o = output as Record<string, unknown>;
	if (o.state === 'running') return true;
	const metadata = o.metadata;
	return (
		typeof metadata === 'object' &&
		metadata !== null &&
		(metadata as Record<string, unknown>).background === true
	);
}

/**
 * Checks if an object has the required fields to be a DelegationEnvelope.
 */
function isEnvelope(obj: unknown): boolean {
	if (typeof obj !== 'object' || obj === null) return false;
	const e = obj as Record<string, unknown>;
	return (
		typeof e.taskId === 'string' &&
		typeof e.targetAgent === 'string' &&
		typeof e.action === 'string'
	);
}

/**
 * Parses a string to extract a DelegationEnvelope.
 * Returns null if no valid envelope is found.
 * Never throws - all errors are caught and result in null.
 */
export function parseDelegationEnvelope(
	content: string,
	directory?: string,
): DelegationEnvelope | null {
	// Helper to validate file paths in an envelope
	const validateEnvelopePaths = (
		envelope: DelegationEnvelope,
	): DelegationEnvelope | null => {
		if (directory) {
			for (const filePath of envelope.files) {
				try {
					validateSwarmPath(directory, filePath);
				} catch {
					return null;
				}
				// Verify referenced files actually exist
				const resolvedPath = path.resolve(directory, filePath);
				if (!fs.existsSync(resolvedPath)) {
					return null;
				}
			}
		}
		return envelope;
	};

	try {
		// Try direct JSON parse first
		const parsed = JSON.parse(content);
		if (isEnvelope(parsed))
			return validateEnvelopePaths(parsed as DelegationEnvelope);
	} catch {
		// Try to extract JSON block from content
		const match = content.match(/\{[\s\S]*\}/);
		if (match) {
			try {
				const parsed = JSON.parse(match[0]);
				if (isEnvelope(parsed))
					return validateEnvelopePaths(parsed as DelegationEnvelope);
			} catch {
				// not an envelope
			}
		}
	}

	// Try KEY:VALUE text format
	const lines = content.split('\n');
	const keyValueMap: Record<string, string> = {};

	for (const line of lines) {
		const match = line.match(/^([^:]+):\s*(.+)$/);
		if (match) {
			const key = match[1].trim().toLowerCase();
			const value = match[2].trim();
			keyValueMap[key] = value;
		}
	}

	// Normalize key names to camelCase
	const keyNormalization: Record<string, string> = {
		taskid: 'taskId',
		task_id: 'taskId',
		targetagent: 'targetAgent',
		target_agent: 'targetAgent',
		commandtype: 'commandType',
		command_type: 'commandType',
		acceptancecriteria: 'acceptanceCriteria',
		acceptance_criteria: 'acceptanceCriteria',
		technicalcontext: 'technicalContext',
		technical_context: 'technicalContext',
		errorstrategy: 'errorStrategy',
		error_strategy: 'errorStrategy',
		platformnotes: 'platformNotes',
		platform_notes: 'platformNotes',
		action: 'action',
		files: 'files',
	};

	const normalizedMap: Record<string, string> = {};
	for (const [key, value] of Object.entries(keyValueMap)) {
		const normalized = keyNormalization[key] || key;
		normalizedMap[normalized] = value;
	}

	// If fewer than 3 envelope fields found → return null
	if (Object.keys(normalizedMap).length < 3) {
		return null;
	}

	// Required fields check
	const requiredFields = [
		'taskId',
		'targetAgent',
		'action',
		'commandType',
		'files',
		'acceptanceCriteria',
	];
	for (const field of requiredFields) {
		if (!normalizedMap[field]) {
			return null;
		}
	}

	// Parse array fields (files and acceptanceCriteria)
	const parseArrayField = (value: string): string[] => {
		let parts = value.split(',');
		if (parts.length === 1) {
			parts = value.split(';');
		}
		return parts.map((s) => s.trim()).filter((s) => s.length > 0);
	};

	// Build the envelope
	const envelope: DelegationEnvelope = {
		taskId: normalizedMap.taskId,
		targetAgent: normalizedMap.targetAgent,
		action: normalizedMap.action,
		commandType: normalizedMap.commandType as 'task' | 'slash_command',
		files: parseArrayField(normalizedMap.files),
		acceptanceCriteria: parseArrayField(normalizedMap.acceptanceCriteria),
		technicalContext: normalizedMap.technicalContext || '',
	};

	// Add optional fields if present
	if (normalizedMap.technicalContext) {
		envelope.technicalContext = normalizedMap.technicalContext;
	}
	if (normalizedMap.errorStrategy) {
		envelope.errorStrategy = normalizedMap.errorStrategy as
			| 'FAIL_FAST'
			| 'BEST_EFFORT';
	}
	if (normalizedMap.platformNotes) {
		envelope.platformNotes = normalizedMap.platformNotes;
	}

	return validateEnvelopePaths(envelope);
}

interface ValidationContext {
	planTasks: string[];
	validAgents: string[];
}

/**
 * Validates a DelegationEnvelope against the current plan and agent list.
 * Returns { valid: true } on success, or { valid: false; reason: string } on failure.
 *
 * NOTE (#1687, kept SEPARATE from {@link validateCoderReviewerAcceptanceField}):
 * this validator operates on a *structured* `DelegationEnvelope` object recovered
 * from the OLD `KEY:VALUE` envelope format (`taskId:`/`targetAgent:`/`action:`/
 * `commandType:`/`files:`/`acceptanceCriteria:`) and is consumed ADVISORY-ONLY,
 * POST-execution via {@link appendDelegationEnvelopeAdvisory} in `toolAfter` (it
 * never throws). The free-text coder/reviewer format
 * (`TASK:`/`FILE:`/`ACCEPTANCE:`) does NOT parse into this shape
 * (`parseDelegationEnvelope` returns `null`), so this path never fires on a real
 * coder/reviewer dispatch. The pre-dispatch, BLOCKING acceptance-field gate for
 * the free-text format lives in {@link validateCoderReviewerAcceptanceField};
 * the two are intentionally not merged (advisory-vs-blocking, structured-vs-
 * free-text are different contracts). Do not delete this function — it retains a
 * real purpose for the old envelope format and other delegation types.
 */
export function validateDelegationEnvelope(
	envelope: unknown,
	context: ValidationContext,
): EnvelopeValidationResult {
	// Must be a non-null object
	if (typeof envelope !== 'object' || envelope === null) {
		return { valid: false, reason: 'envelope_not_object' };
	}

	const e = envelope as Record<string, unknown>;

	// Required fields
	const requiredFields = [
		'taskId',
		'targetAgent',
		'action',
		'commandType',
		'files',
		'acceptanceCriteria',
	] as const;

	for (const field of requiredFields) {
		if (!(field in e) || e[field] === undefined || e[field] === null) {
			return { valid: false, reason: `missing_field_${field}` };
		}
	}

	// slash_command delegation is blocked
	if (e.commandType === 'slash_command') {
		return { valid: false, reason: 'slash_command_delegation_blocked' };
	}

	// taskId must be in planTasks (if planTasks is non-empty)
	const taskId = e.taskId as string;
	if (context.planTasks.length > 0 && !context.planTasks.includes(taskId)) {
		return { valid: false, reason: 'taskId_not_in_plan' };
	}

	// targetAgent must be valid after stripping swarm prefix
	const rawAgent = e.targetAgent as string;
	const normalizedAgent = stripKnownSwarmPrefix(rawAgent);
	if (!context.validAgents.includes(normalizedAgent)) {
		return { valid: false, reason: 'invalid_target_agent' };
	}

	// files must be non-empty for implement or review actions
	const action = e.action as string;
	const files = e.files as unknown[];
	if (
		(action === 'implement' || action === 'review') &&
		(!Array.isArray(files) || files.length === 0)
	) {
		return { valid: false, reason: 'files_required_for_action' };
	}

	// acceptanceCriteria must be non-empty
	const acceptanceCriteria = e.acceptanceCriteria as unknown[];
	if (!Array.isArray(acceptanceCriteria) || acceptanceCriteria.length === 0) {
		return { valid: false, reason: 'acceptanceCriteria_required' };
	}

	// M15: OPTIONAL specCriteria field. A MISSING field passes silently — it is
	// never a rejection reason and never produces advisory noise. Only a
	// POPULATED-but-malformed value is flagged: specCriteria must be a plain
	// object, and each present member (fr/sc/acceptance) must be a string[].
	if (
		'specCriteria' in e &&
		e.specCriteria !== undefined &&
		e.specCriteria !== null
	) {
		const spec = e.specCriteria;
		if (typeof spec !== 'object' || Array.isArray(spec)) {
			return { valid: false, reason: 'specCriteria_malformed' };
		}
		const specObj = spec as Record<string, unknown>;
		for (const member of ['fr', 'sc', 'acceptance'] as const) {
			const value = specObj[member];
			if (value === undefined || value === null) continue;
			if (
				!Array.isArray(value) ||
				!value.every((entry) => typeof entry === 'string')
			) {
				return { valid: false, reason: `specCriteria_${member}_malformed` };
			}
		}
	}

	return { valid: true };
}

/**
 * M15 advisory-only delegation-envelope check. NON-BLOCKING by contract: it
 * NEVER throws and NEVER rejects a delegation. It runs
 * {@link validateDelegationEnvelope} (previously reachable only from tests) on a
 * delegation prompt that ALREADY parses as a structured `DelegationEnvelope`,
 * and on validation failure appends a concise advisory to
 * `session.pendingAdvisoryMessages` — the existing non-blocking channel.
 *
 * A real, minimal free-text delegation (TASK:/FILE:/... with no structured
 * envelope) is a no-op: {@link parseDelegationEnvelope} returns `null`, so no
 * advisory is produced and nothing is rejected. The new optional `specCriteria`
 * field is OPTIONAL in the validator — a missing field passes silently; only a
 * populated-but-malformed field surfaces an advisory.
 *
 * @returns the validation result when an envelope was parsed, or `null` when the
 *   prompt was not a structured envelope. Return value is for tests/telemetry;
 *   the side effect (advisory push) is the production purpose.
 */
export function appendDelegationEnvelopeAdvisory(
	session: AgentSessionState,
	promptText: string,
	context: ValidationContext,
): EnvelopeValidationResult | null {
	try {
		const envelope = parseDelegationEnvelope(promptText);
		if (!envelope) return null; // free-text / non-envelope → no advisory, no block
		const result = validateDelegationEnvelope(envelope, context);
		if (!result.valid) {
			pushAdvisory(
				session,
				`DELEGATION ENVELOPE ADVISORY: a parsed delegation envelope failed validation (${result.reason}). ` +
					`This is advisory-only — the delegation was NOT blocked. Review the envelope's structured ` +
					`fields (including the optional specCriteria acceptance/FR/SC arrays) before the next dispatch.`,
			);
		}
		return result;
	} catch {
		// The advisory path must never throw into the caller (fail-open).
		return null;
	}
}

/**
 * FR-003 / SC-003 / SC-004 (issue #1687): pre-dispatch acceptance-criteria
 * enforcement for **coder and reviewer** delegations, operating on the REAL
 * free-text delegation prompt (`TASK:`/`FILE:`/`INPUT:`/`OUTPUT:`/`CONSTRAINT:`/
 * `ACCEPTANCE:`/`SKILLS:`) the architect actually sends via the native Task tool.
 *
 * Deliberately kept SEPARATE from {@link validateDelegationEnvelope} (see the
 * sibling note there), NOT a rename/reuse of it, because the semantics differ on
 * two axes: this function parses the FREE-TEXT `ACCEPTANCE:` line (not a
 * structured envelope object) and is consumed as a BLOCKING, PRE-execution
 * (`toolBefore`) gate (not the advisory, post-execution `toolAfter` path that
 * `validateDelegationEnvelope` feeds via {@link appendDelegationEnvelopeAdvisory}).
 * The two formats never overlap — `parseDelegationEnvelope` returns `null` for
 * the free-text coder/reviewer format — so merging them would conflate
 * advisory-vs-blocking and structured-vs-free-text contracts. M15's advisory
 * mechanism is left fully intact for the old envelope format and other
 * delegation types.
 *
 * A dispatch passes when an `ACCEPTANCE:` line exists AND the field carries
 * non-empty, non-whitespace content — either INLINE on the header line (the
 * architect-instructed same-line format) OR on the lines that FOLLOW a bare
 * `ACCEPTANCE:` header, up to (but excluding) the next INPUT-FORMAT field header
 * (`^[A-Z][A-Z0-9_]*:`, e.g. `SKILLS:`) or end of input. The multi-line form is
 * a plausible way to paste a verbatim FR/SC body that spans lines (PR #1864
 * review feedback), so treating a bare header + following content as EMPTY would
 * false-block a good-faith copy. The next-field-header terminator ensures
 * content belonging to the NEXT field (e.g. `SKILLS: none`) is never miscounted
 * as ACCEPTANCE content — an empty `ACCEPTANCE:` immediately followed by another
 * field is still correctly rejected as empty. Prompts are split on `\r?\n` so a
 * trailing `\r` (CRLF-authored prompts) never leaks into the captured content.
 *
 * Only NON-EMPTINESS is enforced here; verbatim-coverage of the mapped FR/SC
 * bodies is a SEPARATE, later check ({@link checkAcceptanceCoversFrRefs}) that
 * already newline-normalizes the whole prompt, so multi-line ACCEPTANCE content
 * is visible to it regardless.
 *
 * @param promptText the assembled delegation prompt (all text-bearing Task args
 *   joined).
 * @returns `{ valid: true }` when the ACCEPTANCE field is present and non-empty;
 *   otherwise `{ valid: false, reason }` with a diagnosable reason the caller
 *   turns into a blocking, pre-dispatch error.
 */
/**
 * Emptiness test for ACCEPTANCE content (issue #3381).
 *
 * `String.prototype.trim()` strips Unicode whitespace (Zs) but NOT format
 * (Cf) or control (Cc) code points — U+200B ZERO WIDTH SPACE, U+FEFF, bidi
 * marks and stray control bytes all survive as "content that is not content",
 * letting a criteria-free header through the pre-dispatch gate. A genuine
 * criterion keeps at least one visible character after this strip, so Cf/Cc
 * removal cannot reject real content.
 */
function hasAcceptanceContent(text: string): boolean {
	return text.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().length > 0;
}

/**
 * Resolve which text field carries the ACCEPTANCE header (issue #3381).
 *
 * The gate validates the Task text fields joined with '\n', so a bare
 * `ACCEPTANCE:` ending one field can borrow the NEXT field's first line as
 * its criteria (and the lone-CR spelling `ACCEPTANCE:\r` borrows it while no
 * field even recognizes its own header). Returns the field whose own text
 * independently satisfies the validator, or null when none does — the caller
 * fails closed in the latter case (see the ACCEPTANCE_FIELD_REQUIRED arm).
 */
export function resolveAcceptanceCarrierField(
	textFields: ReadonlyArray<string>,
): { index: number; text: string } | null {
	for (let i = 0; i < textFields.length; i++) {
		const text = textFields[i];
		if (typeof text !== 'string') continue;
		if (validateCoderReviewerAcceptanceField(text).valid) {
			return { index: i, text };
		}
	}
	return null;
}

export function validateCoderReviewerAcceptanceField(promptText: string): {
	valid: boolean;
	reason?: 'acceptance_field_missing' | 'acceptance_field_empty';
} {
	// Split on CR?LF so a trailing `\r` never leaks into captured content and so
	// a bare `ACCEPTANCE:` header's following lines can be scanned individually.
	const lines = promptText.split(/\r?\n/);
	// `^ACCEPTANCE:` anchored to a line start so an incidental "ACCEPTANCE:"
	// appearing mid-line (e.g. inside a CONSTRAINT sentence) is not mistaken for
	// the field header. Case-insensitive to match the architect's authored case.
	const headerRe = /^ACCEPTANCE:[ \t]*(.*)$/i;
	// A subsequent INPUT-FORMAT field header (TASK:/FILE:/CONSTRAINT:/SKILLS:/…):
	// an all-caps token immediately followed by a colon at line start. Terminates
	// the ACCEPTANCE section so content belonging to the NEXT field is never
	// counted as ACCEPTANCE content.
	const nextFieldRe = /^[A-Z][A-Z0-9_]*:/;

	for (let i = 0; i < lines.length; i++) {
		const match = headerRe.exec(lines[i]);
		if (!match) continue;

		// Inline content on the header line itself (the common same-line format).
		if (hasAcceptanceContent(match[1])) {
			return { valid: true };
		}
		// Bare `ACCEPTANCE:` — accept content on the following lines up to the
		// next field header / end of input (multi-line verbatim-copy format).
		for (let j = i + 1; j < lines.length; j++) {
			if (nextFieldRe.test(lines[j])) break; // next field starts
			if (hasAcceptanceContent(lines[j])) {
				return { valid: true };
			}
		}
		// Header present, but no inline content and no content before the next
		// field header / EOF.
		return { valid: false, reason: 'acceptance_field_empty' };
	}
	return { valid: false, reason: 'acceptance_field_missing' };
}

/**
 * FR-001/FR-002/FR-005/SC-001/SC-002/SC-006 (issue #1687): pull the verbatim
 * requirement BODY for a single spec id (`FR-###` / `SC-###`) out of `spec.md`.
 *
 * spec.md requirements are bold-prefixed bullets, one per (possibly wrapped)
 * bullet, e.g.
 *   `- **FR-000 — Structured task-to-FR mapping.** The plan task model SHALL ...`
 *   `- **SC-000 (FR-000).** Given a plan ..., then ...`
 * The requirement BODY is the text AFTER the FIRST closing `**` of the leading
 * bold span — i.e. everything past the `**...**` id/title prefix. Handles both
 * FR-### and SC-### uniformly (no special-casing) and stitches on any
 * immediately-following continuation lines of a wrapped bullet until the next
 * bullet / next FR-|SC- bullet / a blank line / a markdown heading.
 *
 * @returns the raw (untrimmed) body string, or `null` when the id is not present
 *   in the spec (unknown/typo/renamed) — the caller treats null as fail-open skip.
 */
export function extractSpecRequirementBodyById(
	specText: string,
	id: string,
): string | null {
	// Guard against an empty/whitespace-only id: without this, the regex below
	// degenerates to matching the FIRST bold bullet in spec.md instead of
	// correctly reporting "not found".
	if (!id || id.trim().length === 0) return null;
	// Escape regex metacharacters in the id (`-` etc.) so it matches literally.
	const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const lines = specText.split(/\r?\n/);
	// Leading bold span containing the id: optional list marker, whitespace, `**`,
	// optional whitespace, then the id at a word boundary (so `FR-001` does not
	// match `FR-0012`, and the id must open the bold span — not appear inside a
	// parenthetical like SC-000's `(FR-000)`).
	const headerRe = new RegExp(`^\\s*[-*]?\\s*\\*\\*\\s*${escapedId}\\b`);
	let headerIdx = -1;
	for (let i = 0; i < lines.length; i++) {
		if (headerRe.test(lines[i])) {
			headerIdx = i;
			break;
		}
	}
	if (headerIdx === -1) return null;

	const headerLine = lines[headerIdx];
	// Body starts after the FIRST closing `**` of the leading bold span. Using
	// indexOf from just past the opening `**` grabs the closing marker even when
	// the body itself later contains its own bold spans.
	const openIdx = headerLine.indexOf('**');
	const closeIdx = openIdx === -1 ? -1 : headerLine.indexOf('**', openIdx + 2);
	if (closeIdx === -1) return null; // malformed bullet — treat as not found
	let body = headerLine.slice(closeIdx + 2);

	// Stitch wrapped-bullet continuation lines (current spec has none, but be safe).
	for (let i = headerIdx + 1; i < lines.length; i++) {
		const line = lines[i];
		if (line.trim().length === 0) break; // blank line
		if (/^#/.test(line)) break; // markdown heading
		if (/^\s*[-*]\s/.test(line)) break; // next bullet
		if (/^\s*[-*]?\s*\*\*\s*(?:FR|SC)-/.test(line)) break; // next FR/SC bullet
		body += ` ${line}`;
	}
	return body;
}

/**
 * FR-001/FR-002 (issue #1687): symmetric normalization applied identically to
 * BOTH the extracted spec body AND the ACCEPTANCE prompt text before the
 * substring-coverage compare. Asymmetric normalization would false-block, so this
 * is deliberately the single shared normalizer. Strips markdown emphasis/code
 * markers and leading list markers, folds punctuation the architect's LLM copy
 * routinely substitutes (dash-width, curly-vs-straight quotes) so a good-faith
 * verbatim copy is not false-blocked on a `—`→`--` or `'`→`'` swap, collapses
 * ALL whitespace (incl. newlines) to single spaces, trims, and lowercases. Every
 * fold is symmetric (both sides go through this one function), so it can only
 * REDUCE false-blocks — it never opens a bypass, since covered/uncovered still
 * differ by whole words, not punctuation.
 *
 * Issue #1896: encoding tolerance. Canonicalizes Unicode via NFC first (so a
 * decomposed accent vs its composed form compare equal — same text, different
 * byte encoding), and folds the section sign `§` (U+00A7) — and the common
 * Latin-1 mojibake `Â§` a non-UTF-8 web save produces — to the spaced word token
 * " section " so `§4.2`, `§ 4.2`, `Â§ 4.2`, and `section 4.2` all compare equal.
 * Both additions are symmetric and information-preserving, so they can only
 * reduce false-blocks. A literal `??` (U+003F run, from a save that DESTROYED the
 * `§`) is NOT recoverable here — the coverage-miss diagnostic surfaces it instead.
 */
export function normalizeAcceptanceText(s: string): string {
	return (
		s
			.normalize('NFC') // canonical Unicode compose (encoding tolerance, #1896)
			.replace(/`/g, '') // inline code backticks
			.replace(/\*\*/g, '') // bold markers
			.replace(/\*/g, '') // italic / list-star markers
			.replace(/^[ \t]*[-*][ \t]+/gm, '') // leading list markers "- " / "* "
			// Fold punctuation variants AFTER the leading-list-marker strip so a
			// content em-dash normalized to a hyphen is never mistaken for a bullet.
			.replace(/[‘’]/g, "'") // curly single quotes -> straight
			.replace(/[“”]/g, '"') // curly double quotes -> straight
			.replace(/[—–]/g, '-') // em/en dash -> hyphen
			.replace(/-{2,}/g, '-') // collapse hyphen runs (incl. `--` for an em-dash)
			// #1896: fold `§` and its Latin-1 mojibake `Â§` to a SPACED word token
			// BEFORE the whitespace-collapse, so `§4.2` -> ` section 4.2` -> matches
			// `section 4.2`. A bare (unspaced) fold would yield `section4.2` and
			// false-block the no-space form.
			.replace(/Â?§/g, ' section ')
			.replace(/\s+/g, ' ') // collapse all whitespace (incl. newlines)
			.trim()
			.toLowerCase()
	);
}

/**
 * Issue #1896: bounded, diagnostic description of WHY an ACCEPTANCE text failed
 * to cover a requirement body. The coverage check is a SUBSTRING match
 * (`acceptance.includes(body)`), so "first divergence" is defined against the
 * best-aligning window: the longest prefix of the normalized expected body that
 * still appears as a substring of the normalized acceptance. `divergenceOffset`
 * is the length of that matched prefix; the snippets show the expected text at
 * the break and the acceptance text where the match ran out. All scans and
 * snippets are capped so this stays O(1)-bounded on large spec bodies. When the
 * raw (pre-normalization) text carries mojibake markers (a `??` run, U+FFFD, or a
 * Latin-1 `Â`-prefixed byte), a corruption hint is attached — this is the signal
 * that unblocks the destroyed-`§`-as-`??` case the diagnostic exists for.
 */
export interface CoverageMissDiagnostic {
	expectedSnippet: string;
	foundSnippet: string;
	divergenceOffset: number;
	/**
	 * Issue #2204: the longest matching prefix fell under
	 * `COVERAGE_DIAG_MIN_PREFIX`, so the "divergence" is coincidental
	 * punctuation/noise rather than a real aligned prefix — the requirement
	 * text is effectively absent from ACCEPTANCE. Renderers must emit the
	 * "requirement text completely missing" fallback instead of a
	 * divergence pointer.
	 *
	 * Issue #2215: a SUFFIX of the body `COVERAGE_DIAG_MIN_PREFIX`+ characters
	 * long that occurs as a substring ANYWHERE in the acceptance text ALSO
	 * prevents this flag from being set. So the flag means: no ≥10-char prefix
	 * of the body AND no ≥10-char suffix of the body appears anywhere in the
	 * acceptance text. A body that is present but not aligned at character 0
	 * (e.g. sitting behind a leading id-label glue, or embedded mid-prompt with
	 * other dispatch fields around it) keeps the divergence-pointer rendering.
	 */
	completelyMissing?: boolean;
	corruptionHint?: string;
}

const COVERAGE_DIAG_SNIPPET_CAP = 80;
const COVERAGE_DIAG_MAX_SCAN = 400;
/**
 * Issue #2204: minimum longest-matching-prefix length for the divergence
 * pointer to be meaningful. Below this, the match is treated as coincidental
 * (e.g. a short shared prefix, such as the `": "` after a field label — the
 * colon is only illustrative; ANY short coincidental content triggers this)
 * and the diagnostic reports the requirement text as completely missing
 * instead of pointing at a random "divergence" word in the prompt.
 *
 * Issue #2215: the SAME threshold is applied to the longest SUFFIX of the body
 * that occurs as a substring anywhere in the acceptance text, so a body whose
 * tail is present in ACCEPTANCE is treated as present-but-shifted rather than
 * absent.
 */
const COVERAGE_DIAG_MIN_PREFIX = 10;

/**
 * Issue #2063 (A2): per-body cap, in characters, on the raw requirement body
 * embedded verbatim in the ACCEPTANCE_FIELD_COVERAGE_MISMATCH error. Keeps the
 * thrown message bounded even for an unusually long FR/SC body; when a body
 * exceeds this cap the message states the cap and points at `.swarm/spec.md`
 * for the remainder rather than growing the error without limit.
 */
export const ACCEPTANCE_EXPECTED_BODY_CAP = 2000;

/**
 * Issue #2215: length of the longest SUFFIX of `expected` that occurs as a
 * substring ANYWHERE in `acceptance`, bounded by `maxScan` so this stays
 * O(1)-bounded on large spec bodies exactly like the prefix growth loop in
 * `describeCoverageMiss`.
 *
 * True symmetric counterpart to that loop: the prefix loop grows a PREFIX of
 * `expected` and asks `acceptance.includes(...)`; this grows a SUFFIX of
 * `expected` and asks the same question. It is anchored only on the `expected`
 * side — it does NOT assume the match sits at the literal end of `acceptance`,
 * because the "acceptance text" this diagnostic receives is the full delegation
 * prompt blob (`prompt`/`description`/`task`/`input`/`message` concatenated at
 * the toolBefore call site), not a narrow slice of the ACCEPTANCE field. The
 * dispatch examples in src/agents/architect.ts place `SKILLS:` after
 * `ACCEPTANCE:`, and `SKILLS:` is optional (coder.ts, reviewer.ts) and can
 * also be auto-injected after this check runs — so a verbatim body may sit
 * mid-blob or at its tail, and searching anywhere covers both. (A
 * tail-position character compare would miss the mid-blob case and falsely
 * report the body absent.)
 *
 * The greedy grow-until-it-fails loop is exact: if a suffix of length k is a
 * substring of `acceptance`, every shorter suffix is a substring of that one,
 * so "is a substring" is monotone in k and the first failure is the maximum.
 */
function longestCommonSuffixLength(
	expected: string,
	acceptance: string,
	maxScan: number,
): number {
	let len = 0;
	const cap = Math.min(expected.length, maxScan);
	while (
		len < cap &&
		acceptance.includes(expected.slice(expected.length - len - 1))
	) {
		len++;
	}
	return len;
}

export function describeCoverageMiss(params: {
	rawExpectedBody: string;
	rawAcceptanceText: string;
	normalizedExpected: string;
	normalizedAcceptance: string;
}): CoverageMissDiagnostic {
	const { normalizedExpected, normalizedAcceptance } = params;
	// Longest prefix of the expected body that is still a substring of the
	// acceptance text (bounded scan). Since the full body is NOT a substring
	// (that is why we are here), this stops at a proper prefix.
	let divergenceOffset = 0;
	const maxScan = Math.min(normalizedExpected.length, COVERAGE_DIAG_MAX_SCAN);
	while (
		divergenceOffset < maxScan &&
		normalizedAcceptance.includes(
			normalizedExpected.slice(0, divergenceOffset + 1),
		)
	) {
		divergenceOffset++;
	}
	const raw = `${params.rawExpectedBody}\n${params.rawAcceptanceText}`;
	let corruptionHint: string | undefined;
	if (/�/.test(raw)) {
		corruptionHint =
			'the text contains U+FFFD (the Unicode replacement char), a sign spec.md was decoded with the wrong encoding — re-save spec.md as UTF-8';
	} else if (/\?{2,}/.test(raw)) {
		corruptionHint =
			"the text contains a '??' run — a non-UTF-8 save can turn characters like § into ?? on disk; open .swarm/spec.md and re-type the affected character, then re-save as UTF-8";
	} else if (/Ã.|â€|Â[^\s]/.test(raw)) {
		corruptionHint =
			'the text contains a Latin-1 mojibake byte sequence (e.g. Â§, Ã©) — re-save spec.md as UTF-8';
	}
	// #2204: a sub-threshold longest-matching-prefix is coincidental noise (a
	// short shared run such as a `": "` after a field label — the colon is only
	// illustrative, ANY short coincidental content lands here), not an aligned
	// prefix. But a failed prefix alone does NOT prove the body is absent, so
	// #2215 checks the symmetric anchor before declaring it missing.
	if (divergenceOffset < COVERAGE_DIAG_MIN_PREFIX) {
		const suffixLen = longestCommonSuffixLength(
			normalizedExpected,
			normalizedAcceptance,
			COVERAGE_DIAG_MAX_SCAN,
		);
		if (suffixLen < COVERAGE_DIAG_MIN_PREFIX) {
			// Neither a meaningful PREFIX nor a meaningful SUFFIX of the requirement
			// body occurs anywhere in ACCEPTANCE — the text is genuinely absent, not
			// just a coincidental short prefix match (#2204).
			return {
				expectedSnippet: normalizedExpected.slice(0, COVERAGE_DIAG_SNIPPET_CAP),
				foundSnippet: '',
				divergenceOffset: 0,
				completelyMissing: true,
				...(corruptionHint ? { corruptionHint } : {}),
			};
		}
		// #2215: a meaningful SUFFIX of the body was found somewhere in ACCEPTANCE
		// even though nothing aligns from position 0 — the text is PRESENT but
		// shifted, e.g. by a leading id-label glue (a spec bullet of the form
		// `- **FR-001**: <body>` leaves a `": "` on the body extracted
		// by `extractSpecRequirementBodyById`, so a verbatim paste written as
		// `FR-001 - <body>` misaligns by two characters) or by spec.md-side
		// corruption near — not at — the start (#1896's destroyed `§`-as-`??`).
		// Point at the mismatched HEAD region instead of falsely claiming the text
		// is absent. `divergenceOffset` stays 0, which is accurate (nothing
		// meaningful aligns from the very start — any match there is under
		// `COVERAGE_DIAG_MIN_PREFIX`) and flows into the renderer's "(no aligned
		// prefix found)" divergence-pointer branch.
		const matchedSuffix = normalizedExpected.slice(
			normalizedExpected.length - suffixLen,
		);
		// >= 0 by construction: `matchedSuffix` is exactly the last window
		// `longestCommonSuffixLength` confirmed with `.includes()`. The match can
		// sit ANYWHERE in ACCEPTANCE (the prompt blob usually continues past it,
		// e.g. with a trailing `SKILLS:` line), so its position must be located
		// rather than computed from `normalizedAcceptance.length`.
		const foundIdx = normalizedAcceptance.indexOf(matchedSuffix);
		// `Math.max(0, …)` is defensive only: `suffixLen` cannot exceed
		// `normalizedExpected.length`, and it cannot EQUAL it either — that would
		// mean the whole body is a substring of ACCEPTANCE, and
		// `checkAcceptanceCoversFrRefs` only calls this function after the very
		// same `normalizedAcceptance.includes(normalizedExpected)` returned false.
		// So `expectedSnippet` below is always non-empty.
		const mismatchedHeadLen = Math.max(
			0,
			normalizedExpected.length - suffixLen,
		);
		const expectedSnippet = normalizedExpected.slice(
			0,
			Math.min(mismatchedHeadLen, COVERAGE_DIAG_SNIPPET_CAP),
		);
		// Show what precedes the matched region in ACCEPTANCE — that is where the
		// mismatched head lives. When the match starts at index 0 there is nothing
		// before it, so show the start of the matched content itself rather than
		// rendering an empty, confusing snippet.
		const foundSnippet =
			foundIdx > 0
				? normalizedAcceptance.slice(
						Math.max(0, foundIdx - COVERAGE_DIAG_SNIPPET_CAP),
						foundIdx,
					)
				: normalizedAcceptance.slice(
						0,
						Math.min(normalizedAcceptance.length, COVERAGE_DIAG_SNIPPET_CAP),
					);
		return {
			expectedSnippet,
			foundSnippet,
			divergenceOffset: 0,
			...(corruptionHint ? { corruptionHint } : {}),
		};
	}
	const expectedSnippet = normalizedExpected.slice(
		divergenceOffset,
		divergenceOffset + COVERAGE_DIAG_SNIPPET_CAP,
	);
	const matchedPrefix = normalizedExpected.slice(0, divergenceOffset);
	const foundIdx =
		matchedPrefix.length > 0 ? normalizedAcceptance.indexOf(matchedPrefix) : -1;
	const foundPos = foundIdx >= 0 ? foundIdx + matchedPrefix.length : 0;
	const foundSnippet = normalizedAcceptance.slice(
		foundPos,
		foundPos + COVERAGE_DIAG_SNIPPET_CAP,
	);
	return {
		expectedSnippet,
		foundSnippet,
		divergenceOffset,
		...(corruptionHint ? { corruptionHint } : {}),
	};
}

/**
 * Builds the ACCEPTANCE_FIELD_COVERAGE_MISMATCH error (#1687/#1896/#2063/#2204
 * contract). Exported pure so the message contract — normalized-compare note,
 * divergence pointer vs #2204 completely-missing fallback, mojibake warning,
 * fenced paste-ready requirement body with its cap, and the anti-spelunking
 * directive — stays unit-testable even though #2205's injection makes the
 * toolBefore throw structurally unreachable today (injection and the
 * coverage recheck share the same field list, id-resolution, and
 * normalization logic, so whatever injection covers, the recheck also
 * considers covered). This stays wired as defense-in-depth against a FUTURE
 * divergence — e.g. someone edits `injectSpecRequirementsIntoAcceptance`'s
 * field list, unknown-id handling, or normalization without updating
 * `checkAcceptanceCoversFrRefs` to match, or vice versa.
 */
export function buildAcceptanceCoverageMismatchError(params: {
	targetAgent: string;
	coverageTaskId: string | null;
	coverageResult: {
		covered: boolean;
		missingId?: string;
		diagnostic?: CoverageMissDiagnostic;
		expectedBody?: string;
	};
}): Error {
	const { targetAgent, coverageTaskId, coverageResult } = params;
	// #1896: the compare is a NORMALIZED substring match (Unicode NFC +
	// punctuation/whitespace folding), not a raw byte compare — so the
	// diagnostic below points at the first NORMALIZED divergence and, when
	// the text looks mojibake'd, says so.
	const diag = coverageResult.diagnostic;
	const diagLines: string[] = [];
	if (diag) {
		if (diag.completelyMissing) {
			// #2204: the sub-threshold prefix match is coincidental noise —
			// do NOT point at a "divergence" word; state the text is absent.
			// #2215: the flag now also requires the SUFFIX probe to fail, so
			// say so. Note this only reports what the two anchor probes
			// checked, not an absolute claim about the whole body: a middle
			// portion of the requirement CAN still be present verbatim in
			// ACCEPTANCE (e.g. an id-label prefix glued on the front plus a
			// truncated tail) while both anchor probes still miss.
			diagLines.push(
				`  neither the leading nor the trailing ${COVERAGE_DIAG_MIN_PREFIX} characters of the requirement text were found anywhere in ACCEPTANCE (a shorter or partial match is treated as coincidental)`,
			);
			diagLines.push(`  spec requires here: "${diag.expectedSnippet}"`);
			diagLines.push(
				'  ACCEPTANCE has here: "[Requirement text completely missing from prompt]"',
			);
		} else {
			diagLines.push(
				`  first divergence at normalized offset ${diag.divergenceOffset}` +
					(diag.divergenceOffset === 0 ? ' (no aligned prefix found)' : ''),
			);
			diagLines.push(`  spec requires here: "${diag.expectedSnippet}"`);
			diagLines.push(`  ACCEPTANCE has here: "${diag.foundSnippet}"`);
		}
		if (diag.corruptionHint) {
			diagLines.push(`  ENCODING WARNING: ${diag.corruptionHint}`);
		}
	}
	// #2063 A2: embed the raw, untrimmed requirement body verbatim (fenced,
	// capped) so the architect can paste it directly instead of re-reading
	// spec.md. `normalizeAcceptanceText`'s leading list-marker strip is
	// POSITION-dependent (only a line-initial `- `/`* ` is stripped), so a
	// bulleted multi-line body flattened onto one line can false-fail even
	// when "pasted verbatim" — hence the explicit line-break instruction.
	const rawExpectedBody = coverageResult.expectedBody ?? '';
	const truncated = rawExpectedBody.length > ACCEPTANCE_EXPECTED_BODY_CAP;
	const expectedBodyBlock = truncated
		? `${rawExpectedBody.slice(0, ACCEPTANCE_EXPECTED_BODY_CAP)}\n…[truncated — read the remainder from .swarm/spec.md under ${coverageResult.missingId}]`
		: rawExpectedBody;
	return new Error(
		`ACCEPTANCE_FIELD_COVERAGE_MISMATCH: the ${targetAgent} delegation for task ${coverageTaskId} was blocked because its ACCEPTANCE field does not cover the requirement text for ${coverageResult.missingId} from .swarm/spec.md (compared after Unicode/whitespace normalization, not raw bytes).\n${diagLines.join('\n')}\n` +
			`Replace your ACCEPTANCE text for ${coverageResult.missingId} with the exact requirement text below, ` +
			`PRESERVING ITS LINE BREAKS, then re-dispatch (body capped at ${ACCEPTANCE_EXPECTED_BODY_CAP} chars` +
			`${truncated ? ', truncated below' : ''}):\n` +
			'```\n' +
			`${expectedBodyBlock}\n` +
			'```\n' +
			`(see the ACCEPTANCE FIELD RESOLUTION section of your system prompt for how ACCEPTANCE is derived; ` +
			`if the ENCODING WARNING above is present, repair .swarm/spec.md first, then re-dispatch.) ` +
			`Do NOT investigate the installed swarm plugin package (node_modules/opencode-swarm, ~/.cache/opencode) ` +
			`— the fix is in your dispatch content, not in plugin internals. If this same error repeats after 2 fix ` +
			`attempts, STOP and present the blocker to the user.`,
	);
}

/**
 * FR-001/FR-002/FR-005/SC-001/SC-002/SC-006 (issue #1687): mechanical coverage
 * check that the ACCEPTANCE text CONTAINS the verbatim requirement body for each
 * mapped spec id. Fail-open by construction:
 *  - an id not present in spec.md (unknown/typo/renamed) is SKIPPED, never blocked;
 *  - an id whose body normalizes to empty is SKIPPED (neither trivially covered
 *    nor a miss);
 *  - each id is checked INDEPENDENTLY (per-id substring), because the architect
 *    concatenates multiple requirement bodies with an UNSPECIFIED separator — a
 *    whole-string equality compare would false-block multi-FR tasks.
 *
 * @returns `{ covered: true }` when every id is present-and-covered or skipped;
 *   `{ covered: false, missingId }` naming the FIRST id whose body is not a
 *   substring of the ACCEPTANCE text, plus `expectedBody` — the RAW, UNTRIMMED
 *   requirement body for `missingId` (issue #2063 A2) — so the throw site can
 *   embed paste-ready remediation text instead of just pointing at a location.
 */
export function checkAcceptanceCoversFrRefs(params: {
	acceptanceText: string;
	frRefs: string[];
	specText: string;
}): {
	covered: boolean;
	missingId?: string;
	diagnostic?: CoverageMissDiagnostic;
	expectedBody?: string;
} {
	const normalizedAcceptance = normalizeAcceptanceText(params.acceptanceText);
	for (const id of params.frRefs) {
		const body = extractSpecRequirementBodyById(params.specText, id);
		if (body === null) continue; // unknown id — fail-open skip
		const normalizedBody = normalizeAcceptanceText(body);
		if (normalizedBody.length === 0) continue; // empty body — skip
		if (!normalizedAcceptance.includes(normalizedBody)) {
			// #1896: surface WHAT diverged (bounded diff + encoding-corruption hint)
			// so the architect can fix the copy/encoding without hex-dumping spec.md.
			return {
				covered: false,
				missingId: id,
				diagnostic: describeCoverageMiss({
					rawExpectedBody: body,
					rawAcceptanceText: params.acceptanceText,
					normalizedExpected: normalizedBody,
					normalizedAcceptance,
				}),
				// Raw (pre-normalization) body, untrimmed — #2063 A2 embeds this
				// verbatim (fenced) in the thrown error so the architect can paste
				// it directly instead of re-reading spec.md.
				expectedBody: body,
			};
		}
	}
	return { covered: true };
}

/** Args fields (in precedence order) that may carry the ACCEPTANCE header. */
const ACCEPTANCE_ARGS_FIELDS = [
	'prompt',
	'description',
	'task',
	'input',
	'message',
] as const;

/**
 * Default requirement line written by `hooks.auto_inject_acceptance`. The marker
 * makes the synthesized origin visible to the coder/reviewer that receives it
 * (it is otherwise indistinguishable from an architect-authored criterion).
 */
const AUTO_INJECTED_ACCEPTANCE_REQUIREMENT =
	'- Complete verification of changes, tests, and documentation (auto-injected default: no task-specific acceptance criteria were supplied)';

/**
 * Synthesize a default ACCEPTANCE block into the Task args
 * (`hooks.auto_inject_acceptance`). Mutates `args` in place, like
 * {@link injectSpecRequirementsIntoAcceptance}.
 *
 * - `acceptance_field_empty`: fills the bare header in the field that actually
 *   carries it. "First header" follows the validator's field order and its
 *   `^ACCEPTANCE:` line match, and line endings are preserved, so the rewrite
 *   always edits the header that {@link validateCoderReviewerAcceptanceField}
 *   judged empty.
 * - `acceptance_field_missing`: appends a block to `prompt`, else to the first
 *   string field.
 *
 * @returns the mutated field, or `null` when no string field exists to carry the
 *   block (the caller then keeps the fail-closed rejection).
 */
function injectDefaultAcceptance(
	args: Record<string, unknown>,
	reason: 'acceptance_field_missing' | 'acceptance_field_empty',
): (typeof ACCEPTANCE_ARGS_FIELDS)[number] | null {
	const stringFields = ACCEPTANCE_ARGS_FIELDS.filter(
		(field) => typeof args[field] === 'string',
	);
	if (reason === 'acceptance_field_empty') {
		for (const field of stringFields) {
			// Capturing split keeps each line terminator at the odd indices.
			const parts = (args[field] as string).split(/(\r?\n)/);
			for (let i = 0; i < parts.length; i += 2) {
				// Exactly the validator's header regex (validateCoderReviewerAcceptanceField),
				// so a line it skips (e.g. `ACCEPTANCE:` + U+2028 or a lone CR, which `.`
				// does not match) is skipped here too and its text is never rewritten.
				const header = /^(ACCEPTANCE:)[ \t]*(.*)$/i.exec(parts[i]);
				if (!header) continue;
				parts.splice(
					i,
					1,
					header[1],
					parts[i + 1] ?? '\n',
					AUTO_INJECTED_ACCEPTANCE_REQUIREMENT,
				);
				args[field] = parts.join('');
				return field;
			}
		}
		return null;
	}
	const target = stringFields.includes('prompt') ? 'prompt' : stringFields[0];
	if (!target) return null;
	args[target] =
		`${args[target] as string}\n\nACCEPTANCE:\n${AUTO_INJECTED_ACCEPTANCE_REQUIREMENT}\n`;
	return target;
}

export interface AcceptanceInjectionOutcome {
	/** The args field that carried the ACCEPTANCE header and was mutated. */
	field: (typeof ACCEPTANCE_ARGS_FIELDS)[number];
	/** Spec ids whose verbatim bodies were appended. */
	injectedIds: string[];
}

/**
 * Issue #2205: programmatically guarantee verbatim FR/SC fidelity in the
 * ACCEPTANCE field. The architect lists the task's mapped FR-###/SC-### ids on
 * the ACCEPTANCE line (or pastes bodies itself, legacy style); this helper
 * appends the VERBATIM requirement body from .swarm/spec.md — prefixed with the
 * id, on its own line inside the ACCEPTANCE section — for every mapped id the
 * current ACCEPTANCE text does not already cover, mutating the args field in
 * place so the downstream coder/reviewer receives the exact requirement text.
 *
 * Coverage uses the SAME normalized-substring test as
 * `checkAcceptanceCoversFrRefs` (shared helpers, no drift), so:
 *  - an already-verbatim legacy dispatch is a no-op;
 *  - an id missing from spec.md is skipped (fail-open, mirrored semantics);
 *  - after injection, every extractable id is covered by construction.
 *
 * Returns null when nothing was injected (no ACCEPTANCE header in any field,
 * or every mapped id already covered). Throws never — mechanical failures are
 * the caller's concern (the coverage block is already fail-open).
 */
export function injectSpecRequirementsIntoAcceptance(params: {
	args: Record<string, unknown>;
	frRefs: string[];
	specText: string;
}): AcceptanceInjectionOutcome | null {
	const headerRe = /^ACCEPTANCE:[ \t]*(.*)$/i;
	let field: (typeof ACCEPTANCE_ARGS_FIELDS)[number] | undefined;
	let lines: string[] | undefined;
	let headerIdx = -1;
	for (const candidate of ACCEPTANCE_ARGS_FIELDS) {
		const value = params.args[candidate];
		if (typeof value !== 'string' || !/ACCEPTANCE:/i.test(value)) continue;
		const candidateLines = value.split(/\r?\n/);
		const idx = candidateLines.findIndex((line) => headerRe.test(line));
		if (idx >= 0) {
			field = candidate;
			lines = candidateLines;
			headerIdx = idx;
			break;
		}
	}
	if (!field || !lines || headerIdx < 0) return null;

	const normalizedAcceptance = normalizeAcceptanceText(lines.join('\n'));
	// Dedupe frRefs so a literal duplicate id in the caller's list is never
	// injected twice — the "already covered" check below is a snapshot taken
	// once before the loop and never reflects blocks queued earlier in this
	// same run.
	const uniqueFrRefs = [...new Set(params.frRefs)];
	const injectedIds: string[] = [];
	const injectionBlocks: string[] = [];
	for (const id of uniqueFrRefs) {
		const body = extractSpecRequirementBodyById(params.specText, id);
		if (body === null) continue; // unknown id — fail-open skip
		if (normalizedAcceptance.includes(normalizeAcceptanceText(body))) {
			continue; // already covered verbatim — nothing to inject
		}
		injectedIds.push(id);
		// trim(): extractSpecRequirementBodyById returns the RAW body (untrimmed,
		// leading space after the bold span); the injected block reads cleaner
		// trimmed, and the coverage compare normalizes whitespace anyway.
		//
		// NOT capped: the post-injection `checkAcceptanceCoversFrRefs` recheck
		// requires the FULL, UNCAPPED normalized body to be a substring of the
		// dispatch text ("after injection, every extractable id is covered by
		// construction" — see this function's docblock). Capping here would
		// break that invariant for any body longer than the cap, hard-blocking
		// a dispatch that should have succeeded.
		const trimmedBody = body.trim();
		injectionBlocks.push(`${id}: ${trimmedBody}`);
	}
	if (injectedIds.length === 0) return null;
	// Insert right after the ACCEPTANCE header line. A `FR-###:`/`SC-###:` line
	// does NOT match the next-field-header pattern (`^[A-Z][A-Z0-9_]*:` cannot
	// span the `-`), so the injected bodies stay INSIDE the ACCEPTANCE section.
	lines.splice(headerIdx + 1, 0, injectionBlocks.join('\n'));
	params.args[field] = lines.join('\n');
	logger.log(
		'[delegation-gate] injected verbatim requirement text into ACCEPTANCE',
		{ field, injected_ids: injectedIds.join(',') },
	);
	return { field, injectedIds };
}

interface MessageInfo {
	role: string;
	agent?: string;
	sessionID?: string;
}

interface MessagePart {
	type: string;
	text?: string;
	[key: string]: unknown;
}

interface MessageWithParts {
	info: MessageInfo;
	parts: MessagePart[];
}

/**
 * Extracts the TASK line content from the delegation text.
 * Returns the content after "TASK:" or null if not found.
 */
function extractTaskLine(text: string): string | null {
	const match = text.match(/TASK:\s*(.+?)(?:\n|$)/i);
	return match ? match[1].trim() : null;
}

/**
 * Extracts a plan task ID (N.M or N.M.P format) from text.
 * Checks for:
 * 1. Task IDs in task list format: "- [ ] 1.1: ..." or "- [x] 1.1: ..."
 * 2. Standalone task IDs like "1.1" or "1.2.3" near the TASK: line
 * Returns the plan task ID if found, otherwise null.
 */
function extractPlanTaskId(text: string): string | null {
	// This transcript-only path has no plan membership context. Restrict the
	// input before invoking the shared resolver so version numbers or other
	// dotted prose (for example `release v1.2.3`) cannot become task IDs.
	const taskListMatch = text.match(
		/^[ \t]*-[ \t]*(?:\[[ x]\][ \t]+)?(\d+\.\d+(?:\.\d+)*)(?=[:. ])/m,
	);
	const taskLineMatch = text.match(/^\s*TASK\s*[:=]\s*(.*)$/im);
	const taskId =
		taskListMatch?.[1] ??
		taskLineMatch?.[1].match(
			/^\s*(\d+\.\d+(?:\.\d+)*)(?=\s|$|[:\u2014-])/,
		)?.[1];
	if (!taskId) return null;
	return resolveDelegatedPlanTaskId({ task_id: taskId });
}

function outputText(output: unknown): string {
	if (typeof output === 'string') return output;
	if (typeof output === 'number' || typeof output === 'boolean') {
		return String(output);
	}
	if (Array.isArray(output)) {
		return output.map(outputText).filter(Boolean).join('\n');
	}
	if (output && typeof output === 'object') {
		const record = output as Record<string, unknown>;
		const preferred = ['output', 'text', 'content', 'message', 'result'];
		const parts: string[] = [];
		for (const key of preferred) {
			if (key in record) parts.push(outputText(record[key]));
		}
		if (parts.length > 0) return parts.filter(Boolean).join('\n');
		try {
			return JSON.stringify(output);
		} catch {
			return '';
		}
	}
	return '';
}

/**
 * Returns whether the plan in the given directory has a valid plan-critic
 * approval. Does not throw — returns `false` for any failure (fail-closed).
 */
export async function isPlanCriticApproved(
	directory: string,
): Promise<boolean> {
	try {
		const plan = await loadPlanJsonOnly(directory);
		if (!plan) return false;

		const planId = derivePlanId(plan);
		const approved = await loadLastPlanCriticApprovedSnapshot(
			directory,
			planId,
		);
		if (!approved) return false;
		if (
			approved.approval?.verdict !== 'APPROVED' ||
			approved.approval?.source !== 'plan_critic_gate'
		)
			return false;
		return approvedSnapshotCoversPlan(approved, plan);
	} catch {
		return false;
	}
}

async function assertPlanCriticApprovedForExecution(
	directory: string,
	plan: Plan | null,
): Promise<void> {
	if (!plan) return;

	const planId = derivePlanId(plan);
	// Use the plan-critic-scoped loader (not the general loadLastApprovedPlan):
	// it looks PAST unrelated `critic_approved` snapshots (e.g. per-phase
	// drift-verification snapshots from write-drift-evidence.ts) to find the
	// snapshot carrying the `plan_critic_gate` approval marker. Otherwise a later
	// drift snapshot would shadow a still-valid plan-critic approval (bug F-A2).
	const approved = await loadLastPlanCriticApprovedSnapshot(directory, planId);
	if (!approved) {
		throw new Error(
			'PLAN_CRITIC_GATE_VIOLATION: Cannot delegate to coder before plan critic approval. ' +
				'Delegate to critic in MODE: CRITIC-GATE and require VERDICT: APPROVED before EXECUTE. ' +
				'If the critic already returned APPROVED but the snapshot was not recorded ' +
				'(format/signal mismatch — issue #2012), call approve_plan_critic with a reason, ' +
				'or run /swarm approve-plan-critic <reason>, to record a manual approval.',
		);
	}

	// Verdict is still load-bearing: the loader filters on the plan_critic_gate
	// marker but not on the verdict value, so a (malformed) non-APPROVED
	// plan-critic snapshot must still be rejected here.
	if (
		approved.approval?.verdict !== 'APPROVED' ||
		approved.approval?.source !== 'plan_critic_gate'
	) {
		throw new Error(
			'PLAN_CRITIC_GATE_VIOLATION: Latest approved-plan snapshot does not contain plan critic VERDICT: APPROVED evidence. ' +
				'Re-run MODE: CRITIC-GATE and wait for explicit approval before coder execution. ' +
				'If the critic already returned APPROVED but the snapshot was not recorded ' +
				'(issue #2012), call approve_plan_critic or run /swarm approve-plan-critic.',
		);
	}

	// Compare STRUCTURAL hashes (excluding phase/task status). The plan-critic
	// snapshot is taken while all tasks are `pending`, but the EXECUTE skill
	// mandates flipping the current task to `in_progress` (a status-only
	// mutation, dual-written into plan.json) BEFORE delegating its coder. A
	// status-inclusive comparison would therefore fire on the first conforming
	// coder dispatch of every run (bug F-A1). An actual structural change
	// (description, files, dependencies, ...) still trips this staleness check;
	// a phase-boundary cursor advance alone does not (see
	// approvedSnapshotCoversPlan).
	if (!approvedSnapshotCoversPlan(approved, plan)) {
		throw new Error(
			'PLAN_CRITIC_GATE_VIOLATION: Current plan differs from the last critic-approved snapshot. ' +
				'Re-run MODE: CRITIC-GATE after plan changes before delegating to coder. ' +
				'If re-review is not possible, call approve_plan_critic or run ' +
				'/swarm approve-plan-critic to record a fresh manual approval for the current plan.',
		);
	}
}

/**
 * Resolve the effective critic-pre-plan policy for coder execution.
 *
 * Missing or unreadable profiles preserve the historical default (`true`). A
 * persisted `false` is honored, while session overrides can only ratchet it
 * back to `true` through `getEffectiveGates`.
 */
export interface PlanCriticPolicyDecision {
	required: boolean;
	source:
		| 'persisted_profile'
		| 'session_ratchet'
		| 'default_missing_profile'
		| 'corrupt_profile_conservative';
}

export function resolvePlanCriticPolicyForExecution(
	directory: string,
	plan: Plan,
	sessionOverrides: Partial<QaGates> = {},
): PlanCriticPolicyDecision {
	try {
		const profile = getProfileForIdentity(directory, {
			swarm: plan.swarm,
			title: plan.title,
		});
		if (!profile) {
			return {
				required: DEFAULT_QA_GATES.critic_pre_plan,
				source: 'default_missing_profile',
			};
		}
		const required = getEffectiveGates(
			profile,
			sessionOverrides,
		).critic_pre_plan;
		return {
			required,
			source:
				sessionOverrides.critic_pre_plan === true &&
				profile.gates.critic_pre_plan === false
					? 'session_ratchet'
					: 'persisted_profile',
		};
	} catch (error) {
		logger.warn(
			`[delegation-gate] failed to resolve critic_pre_plan profile; enforcing the gate: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return { required: true, source: 'corrupt_profile_conservative' };
	}
}

async function recordPlanCriticApprovalSnapshotIfApplicable(
	directory: string,
	input: { sessionID: string; callID: string },
	args: Record<string, unknown>,
	output: unknown,
	/**
	 * The PRE-EXECUTION plan baseline captured by this gate's toolBefore hook
	 * (audit P0-2): the structural hash of the plan as it stood BEFORE the
	 * critic child started. When present it is passed to the shared recorder
	 * so a plan edited while the critic ran can no longer be approved by the
	 * now-stale verdict.
	 *
	 * r14 audit repair (P1-6.3): when ABSENT (legacy replays, tests without
	 * a toolBefore pass) the recorder now REFUSES to record — no unproven
	 * automatic approval. The audited manual escape hatch
	 * (approve_plan_critic) remains.
	 */
	baseline?: {
		planStructureHash: string;
		planId?: string;
		promptContentDigest?: string | null;
	},
): Promise<void> {
	const targetAgent =
		typeof args.subagent_type === 'string'
			? stripKnownSwarmPrefix(args.subagent_type)
			: null;
	if (targetAgent !== 'critic') return;
	// Audit P2-1: only an EXPLICIT plan-gate dispatch (`MODE: CRITIC-GATE`)
	// may auto-record a plan-critic approval. Ordinary critic reviews that
	// merely mention plan.md / "review the plan" never release the gate —
	// the audited manual escape hatch (approve_plan_critic) remains.
	if (!taskIsExplicitPlanCriticGate(args)) return;
	if (extractPlanCriticVerdict(output) !== 'APPROVED') return;

	// r14 audit repair (P1-6.2): re-observe the dispatch prompt at approval
	// time and hand both digests to the recorder — the payload bound at
	// dispatch must be the payload observed at approval.
	const observedPromptDigest =
		typeof args.prompt === 'string'
			? createHash('sha256').update(args.prompt).digest('hex')
			: null;

	// Single shared approval implementation (src/plan/critic-approval.ts):
	// the native-async completion observer calls the exact same recorder with
	// the dispatch-time plan-structure hash, so both transports write the
	// identical ledger snapshot shape and share the replay fence.
	const recording = await recordVerifiedPlanCriticApproval(directory, {
		parentSessionId: input.sessionID,
		callId: input.callID,
		verdictText: output,
		...(baseline
			? { dispatchPlanStructureHash: baseline.planStructureHash }
			: {}),
		...(baseline?.planId !== undefined
			? { dispatchPlanId: baseline.planId }
			: {}),
		...(baseline
			? {
					dispatchPromptDigest: baseline.promptContentDigest ?? null,
					observedPromptDigest,
				}
			: {}),
		transport: 'sync_task',
	});
	if (recording.outcome === 'recorded') return;
	if (recording.outcome === 'skipped') {
		// A prior approval for this exact dispatch already exists (replay), or
		// the plan changed since the dispatch. Neither records a new snapshot;
		// the skip is diagnostic only.
		logger.log(
			`[delegation-gate] plan critic APPROVED verdict not re-recorded for call ${input.callID}: ${recording.reason}`,
		);
		return;
	}
	if (recording.outcome === 'not_approved') return;
	logger.warn(
		`[delegation-gate] plan critic APPROVED verdict could not be recorded: ` +
			`${recording.reason}. The critic_pre_plan gate will ` +
			`block coder delegation until a snapshot exists. Call ` +
			`approve_plan_critic (or /swarm approve-plan-critic) with a reason ` +
			`to record a manual approval if the critic genuinely approved.`,
	);
}

/**
 * Escape hatch for the ratchet-tighter `critic_pre_plan` gate (issue #2012).
 *
 * When the critic returns APPROVED but the mechanical snapshot recorder
 * ({@link recordPlanCriticApprovalSnapshotIfApplicable}) fails to persist it
 * (verdict-format mismatch, dispatch-signal miss, or a plan.json read race),
 * the gate blocks coder delegations when the effective `critic_pre_plan`
 * policy is enabled. This records a manual `plan_critic_gate` approval snapshot
 * so the gate unblocks, with a
 * distinct `method: 'manual_override'` audit marker so a human or downstream
 * review can distinguish a manual approval from a mechanical critic approval.
 *
 * This mirrors the established escape-hatch pattern (PR_REVIEW gate #1898:
 * `abortPrWorkflow` + `/swarm abort-pr-workflow` + `abort_pr_workflow` tool).
 *
 * Fail-closed preconditions:
 * - The session must be an active **architect** session. The escape hatch is an
 *   escalation; non-architect callers are rejected so a coder/reviewer cannot
 *   self-unblock.
 * - A plan.json must exist; you cannot approve a non-existent plan.
 *
 * @param directory - Project root containing `.swarm/`
 * @param sessionID - The caller's session id (must be an architect session)
 * @param options.reason - Optional human/agent-supplied reason (audited)
 * @param options.userConfirmed - `true` only when invoked via the restricted
 *   `/swarm approve-plan-critic` command (human-run); `false` when invoked via
 *   the `approve_plan_critic` tool (agent-initiated). Recorded in the audit so a
 *   self-approve is visible.
 */
export async function forceRecordPlanCriticApproval(
	directory: string,
	sessionID: string,
	options: { reason?: string; userConfirmed?: boolean } = {},
): Promise<{
	planId: string;
	recordedAt: string;
	reason?: string;
	userConfirmed: boolean;
}> {
	const session = ensureAgentSession(sessionID, undefined, directory);
	// Defense-in-depth: the approve_plan_critic tool is registered in
	// AGENT_TOOL_MAP.architect only, so only the architect can call it. But the
	// /swarm approve-plan-critic command passes the *current* sessionID, whose
	// agentName may not be the architect (e.g. a user ran it while a coder was
	// active). Require the active session to be the architect so a non-architect
	// context cannot self-unblock the gate. agentName may be swarm-prefixed.
	if (
		!session ||
		!session.agentName ||
		stripKnownSwarmPrefix(session.agentName) !== 'architect'
	) {
		throw new Error(
			'NOT_AUTHORIZED: approve_plan_critic requires an active architect session. ' +
				'The plan-critic gate escape hatch is an architect-only escalation; ' +
				'a coder/reviewer cannot self-unblock. Run /swarm approve-plan-critic ' +
				'from an architect context, or ask the user to run it.',
		);
	}

	const plan = await loadPlanJsonOnly(directory);
	if (!plan) {
		// loadPlanJsonOnly returns null for missing, corrupt, OR schema-invalid
		// plan.json. Distinguish so the user knows whether to save a plan or
		// repair a corrupt one.
		const planPath = path.join(directory, '.swarm', 'plan.json');
		if (fs.existsSync(planPath)) {
			throw new Error(
				'PLAN_CORRUPT: .swarm/plan.json exists but could not be parsed ' +
					'(corrupt or schema-invalid). Repair or re-save the plan before ' +
					'recording a plan-critic approval.',
			);
		}
		throw new Error(
			'PLAN_NOT_FOUND: no .swarm/plan.json — cannot record a plan-critic ' +
				'approval for a non-existent plan. Save a plan first.',
		);
	}

	const planId = derivePlanId(plan);
	const recordedAt = new Date().toISOString();
	const sanitizedReason =
		typeof options.reason === 'string' && options.reason.trim().length > 0
			? options.reason.trim().slice(0, 500)
			: undefined;
	const userConfirmed = options.userConfirmed === true;

	// Write a snapshot the gate's scoped loader accepts. `source: 'plan_critic_gate'`
	// MUST match {@link loadLastPlanCriticApprovedSnapshot}'s extraFilter so the
	// gate unblocks; `method: 'manual_override'` distinguishes it from a
	// mechanical critic approval for audit/review.
	await takeSnapshotEvent(directory, plan, {
		source: 'critic_approved',
		approvalMetadata: {
			verdict: 'APPROVED',
			source: 'plan_critic_gate',
			method: 'manual_override',
			reason: sanitizedReason,
			user_confirmed: userConfirmed,
			session_id: sessionID,
			approved_at: recordedAt,
		},
		payloadHashOverride: computePlanStructureHash(plan),
	});

	// Best-effort non-fatal audit event (matches abortPrWorkflow / knowledge-gate
	// precedent). The snapshot is authoritative for the gate; the audit event is
	// the human-readable trail. Issue #2039: appended through the core event
	// seam.
	try {
		appendCoreEventSync(directory, {
			type: 'plan_critic_gate_manual_approval',
			timestamp: recordedAt,
			sessionID,
			plan_id: planId,
			user_confirmed: userConfirmed,
			...(sanitizedReason ? { reason: sanitizedReason } : {}),
		});
	} catch (err) {
		logger.warn(
			`[delegation-gate] plan_critic_gate_manual_approval audit event write failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	return {
		planId,
		recordedAt,
		...(sanitizedReason ? { reason: sanitizedReason } : {}),
		userConfirmed,
	};
}

/**
 * Durable proof that a critic_sounding_board consultation ACTUALLY happened
 * for a task (2026-12-05 consumer field incident: 3.9/3.22 completion wedges).
 *
 * The consultation escalation slot is emitted exclusively by the bounded
 * retry-threshold error path (`enforceCoderRetryEscalation` fires at
 * retryCount >= 3). When an epoch rotates without that trigger firing —
 * settlement recovery, rework recovery, or the restart-era dispatch
 * attribution misses documented in this file — a REAL sounding-board
 * consultation can have run (dispatched, verdict returned, terminal
 * ingestion) while no slot exists. `forceRecordRetrySoundingBoardApproval`
 * then refused with APPROVE_RETRY_CONSULTATION_REQUIRED: the escape hatch
 * failed in exactly the recorder-failure mode it exists to repair, because
 * it demanded the slot whose absence IS the failure.
 *
 * Proof sources, both durable (the delegations ledger the completion
 * observer maintains — never the in-memory attribution a restart wipes):
 *  1. DIRECT: a terminal critic_sounding_board delegation record whose
 *     planTaskId is the target task.
 *  2. PARENT-CODER: a terminal task-less critic_sounding_board delegation
 *     whose parent session's latest coder delegation AT SB DISPATCH TIME
 *     (coder createdAt <= SB createdAt) binds the target task — the same
 *     durable fallback the mechanical toolAfter recorder uses, but resolved
 *     as of the dispatch rather than at approval time (a later coder leg for
 *     another task can not re-attribute an earlier consultation).
 *
 * Every qualifying record must additionally be (a) bound to the CURRENT
 * retry epoch — the SB dispatch's persisted `workflowGeneration` must be at
 * or after the generation the epoch opened in (`retryEpoch - 1`; a record
 * without a persisted generation can not be bound and never qualifies), and
 * (b) durably ACCEPTED — `readDurableIngestionOutcome` must be `accepted`
 * (rejected / skipped / stale / legacy-unverifiable never prove a
 * consultation) and, when the terminal text is recorded, its verdict must be
 * APPROVED, mirroring the mechanical path's `extractPlanCriticVerdict`
 * requirement.
 *
 * Fail-closed by construction: no matching record or an uncertain
 * parent-coder binding yields null and the caller's refusal stands; an
 * UNCERTAIN ledger read throws APPROVE_RETRY_LEDGER_UNCERTAIN (reported as
 * such, never as "no consultation"). This proof can never SUBSTITUTE for a
 * consultation, only attest one that already ran.
 */
function proveSoundingBoardConsultation(
	directory: string,
	taskId: string,
	retryEpoch: number,
): string | null {
	const read = readDelegationsDetailedForDecisions(directory);
	if (read.status !== 'ok') {
		throw new Error(
			`APPROVE_RETRY_LEDGER_UNCERTAIN: the delegations ledger is uncertain (${read.reason}), so a prior critic_sounding_board consultation for task ${taskId} can neither be proven nor ruled out. Repair the ledger (see /swarm doctor) and retry; do not re-dispatch the sounding board on this signal alone.`,
		);
	}
	const records = read.records;
	const epochFloor = Math.max(0, retryEpoch - 1);
	// Latest record per subagent session wins (append-only ledger).
	const latestBySub = new Map<string, BackgroundDelegationRecord>();
	for (const record of records) {
		const sub = record.subagentSessionId;
		if (!sub) continue;
		const prev = latestBySub.get(sub);
		if (prev === undefined || record.updatedAt >= prev.updatedAt) {
			latestBySub.set(sub, record);
		}
	}
	for (const record of latestBySub.values()) {
		const isSoundingBoard =
			record.normalizedAgent === 'critic_sounding_board' ||
			(typeof record.swarmPrefixedAgent === 'string' &&
				(record.swarmPrefixedAgent === 'critic_sounding_board' ||
					record.swarmPrefixedAgent.endsWith('_critic_sounding_board')));
		if (!isSoundingBoard) continue;
		// Only a terminally ACCEPTED ingestion proves the consultation ran end
		// to end — a pending/error/stale leg proves a dispatch, and a consumed
		// leg whose outcome was rejected/skipped/stale/legacy proves nothing.
		// A task-less leg (planTaskId null) carries no task, so an `accepted`
		// outcome (or a plain `completed` settlement, when ingestion was a
		// no-op) says nothing about the VERDICT; whichever way it settled, the
		// recorded terminal text with an APPROVED verdict is mandatory.
		const taskLess = record.planTaskId == null;
		const terminalText = record.terminalResult?.result.text;
		if (record.status === 'consumed') {
			if (readDurableIngestionOutcome(record).kind !== 'accepted') continue;
			if (
				typeof terminalText === 'string'
					? extractPlanCriticVerdict(terminalText) !== 'APPROVED'
					: taskLess
			) {
				continue;
			}
		} else if (record.status === 'completed' && taskLess) {
			if (
				typeof terminalText !== 'string' ||
				extractPlanCriticVerdict(terminalText) !== 'APPROVED'
			) {
				continue;
			}
		} else {
			continue;
		}
		// Retry-epoch binding: a consultation from an earlier epoch can not
		// satisfy this epoch's requirement.
		if (
			record.workflowGeneration === undefined ||
			record.workflowGeneration < epochFloor
		) {
			continue;
		}
		if (record.planTaskId === taskId) {
			return `direct:${record.subagentSessionId}`;
		}
		if (taskLess) {
			let latestCoder: BackgroundDelegationRecord | null = null;
			for (const candidate of records) {
				if (
					candidate.normalizedAgent !== 'coder' ||
					candidate.parentSessionId !== record.parentSessionId ||
					candidate.createdAt > record.createdAt
				) {
					continue;
				}
				if (!(candidate.evidenceTaskId ?? candidate.planTaskId)) continue;
				if (
					latestCoder === null ||
					candidate.createdAt >= latestCoder.createdAt
				) {
					latestCoder = candidate;
				}
			}
			if (
				latestCoder !== null &&
				(latestCoder.evidenceTaskId ?? latestCoder.planTaskId) === taskId
			) {
				return `parent-coder:${record.subagentSessionId}`;
			}
		}
	}
	return null;
}

/**
 * Issue #2703: architect-facing manual recovery for the coder retry circuit
 * breaker's critic_sounding_board gate. `enforceCoderRetryEscalation` blocks
 * every coder dispatch for a task until durable evidence
 * `gates.critic_sounding_board` exists, but the only foreground writer is the
 * toolAfter auto-recorder, whose conjunctive preconditions (verdict parse via
 * the plan-critic rubric, dispatch-time task attribution, launch-generation
 * binding, non-terminal output state) can each miss on a legitimate APPROVED
 * verdict — leaving the gate blocked across sessions and resets with no
 * recovery path (unlike the plan-critic gate's approve_plan_critic, issue
 * #2012). This helper writes the exact evidence the mechanical recorder would
 * have written. It records evidence ONLY, and it can reconstruct a MISSING
 * sounding_board_consultation escalation slot exclusively from durable proof
 * that the consultation already ran (see proveSoundingBoardConsultation);
 * without that proof it refuses, and it never emits
 * simplification / user_escalation, so it cannot fabricate or skip the
 * escalation protocol.
 */
export async function forceRecordRetrySoundingBoardApproval(
	directory: string,
	sessionID: string,
	options: { taskId: string; reason?: string },
): Promise<{
	taskId: string;
	generation: number;
	retryEpoch: number;
	recordedAt: string;
	auditEventRecorded: boolean;
}> {
	// Defense-in-depth mirroring forceRecordPlanCriticApproval: the
	// approve_retry_sounding_board tool is registered for the architect only,
	// but require the ACTIVE session to be the architect so a non-architect
	// context cannot self-unblock the retry gate.
	const session = ensureAgentSession(sessionID, undefined, directory);
	if (
		!session ||
		!session.agentName ||
		stripKnownSwarmPrefix(session.agentName) !== 'architect'
	) {
		throw new Error(
			'APPROVE_RETRY_SOUNDING_BOARD_ARCHITECT_REQUIRED: approve_retry_sounding_board requires an active architect session. ' +
				'The coder retry circuit-breaker escape hatch is architect-only; a coder/reviewer cannot self-unblock.',
		);
	}

	const taskId =
		typeof options.taskId === 'string' ? options.taskId.trim() : '';
	if (!taskId) {
		throw new Error(
			'APPROVE_RETRY_UNKNOWN_TASK: approve_retry_sounding_board requires the exact plan task id (e.g. "2.1").',
		);
	}

	const plan = await loadPlanJsonOnly(directory);
	if (!plan) {
		// Same missing/corrupt distinction as forceRecordPlanCriticApproval.
		const planPath = path.join(directory, '.swarm', 'plan.json');
		if (fs.existsSync(planPath)) {
			throw new Error(
				'PLAN_CORRUPT: .swarm/plan.json exists but could not be parsed ' +
					'(corrupt or schema-invalid). Repair or re-save the plan before ' +
					'recording a retry sounding-board approval.',
			);
		}
		throw new Error(
			'PLAN_NOT_FOUND: no .swarm/plan.json — cannot record a retry ' +
				'sounding-board approval without a plan. Save a plan first.',
		);
	}
	const knownTaskIds = new Set(
		plan.phases.flatMap((phase) => phase.tasks.map((task) => task.id)),
	);
	if (!knownTaskIds.has(taskId)) {
		throw new Error(
			`APPROVE_RETRY_UNKNOWN_TASK: task ${taskId} is not in the current plan. Refusing to record evidence for a foreign task id.`,
		);
	}

	const { getTaskWorkflowSnapshot, readTaskEvidence, recordGateEvidence } =
		await import('../gate-evidence');
	const evidence = await readTaskEvidence(directory, taskId);
	const workflow = getTaskWorkflowSnapshot(evidence);
	if (!evidence || !workflow.authoritative) {
		throw new Error(
			`APPROVE_RETRY_NO_WORKFLOW: no durable task workflow evidence exists for task ${taskId} — there is no retry state to recover.`,
		);
	}

	let prior: Set<CoderRetryEscalationAction>;
	try {
		prior = readCoderRetryEscalations(directory, taskId, workflow.retryEpoch);
	} catch (error) {
		// A corrupt authority index must not wedge the recovery path (plan
		// critic round 1): remap to a typed error with repair guidance,
		// mirroring enforceCoderRetryEscalation's own mapping.
		if (
			error instanceof Error &&
			error.message === 'CORE_EVENT_AUTHORITY_INDEX_UNREADABLE'
		) {
			throw new Error(
				'APPROVE_RETRY_AUDIT_INDEX_UNREADABLE: the retry audit authority index is unreadable, ' +
					'so the prior sounding_board_consultation cannot be verified. Repair the events store (see /swarm doctor) and retry.',
			);
		}
		throw error;
	}
	let reconstructedConsultationProof: string | null = null;
	if (!prior.has('sounding_board_consultation')) {
		// 2026-12-05 (consumer field incident, 3.9/3.22 completion wedges):
		// the slot this check demands is emitted ONLY by the bounded
		// retry-threshold error path, so an epoch that rotated without that
		// trigger (settlement/rework recovery, restart-era attribution misses)
		// leaves a REAL consultation un-slotted and this escape hatch refused
		// in exactly the recorder-failure mode it exists to repair. Reconstruct
		// the slot from durable proof the consultation ran; no proof → the
		// refusal stands (this tool still cannot substitute for a consultation
		// that never happened).
		const consultationProof = proveSoundingBoardConsultation(
			directory,
			taskId,
			workflow.retryEpoch,
		);
		if (consultationProof === null) {
			throw new Error(
				`APPROVE_RETRY_CONSULTATION_REQUIRED: task ${taskId} has no durable sounding_board_consultation escalation for retry epoch ${workflow.retryEpoch}. ` +
					'Dispatch critic_sounding_board first — this tool records an obtained APPROVED verdict, it cannot substitute for the consultation.',
			);
		}
		// The slot is emitted only AFTER the generation-fenced gate write
		// below succeeds, so a failed fenced write leaves no orphan slot
		// that would make a retry skip this proof.
		reconstructedConsultationProof = consultationProof;
	}

	const sanitizedReason =
		typeof options.reason === 'string' && options.reason.trim().length > 0
			? options.reason.trim().slice(0, 500)
			: undefined;
	const recordedAt = new Date().toISOString();
	// Epoch-scoped transitionId (review PRR-R2): a repeated invocation for the
	// same (session, epoch) is a duplicate transition, not a fresh rewrite.
	const transitionId = `retry-sb-manual:${sessionID}:epoch${workflow.retryEpoch}`;

	// The durable gate artifact the mechanical toolAfter recorder would have
	// written: same gate_recorded transition, same retention semantics
	// (clearWorkflowGateProof on accepted_mutation/repair_idle, and the opt-in
	// retaining repair_idle's clearVerdictGateProof — #4164 — clear it), so
	// the manual entry cannot outlive its generation any more than a
	// mechanical one can. expectedGeneration (review PRR-C1) fails the write
	// closed if a concurrent accepted_mutation/repair_idle rotated the
	// generation between the read above and this write, instead of
	// resurrecting the cleared gate on the new generation.
	await recordGateEvidence(
		directory,
		taskId,
		'critic_sounding_board',
		sessionID,
		false,
		{
			transitionId,
			expectedGeneration: workflow.generation,
		},
	);

	if (reconstructedConsultationProof !== null) {
		try {
			await emitCoderRetryEscalation(directory, {
				taskId,
				generation: workflow.generation,
				retryEpoch: workflow.retryEpoch,
				rejectionCount: workflow.retryCount,
				rejectionHistory: workflow.retryHistory,
				action: 'sounding_board_consultation',
			});
		} catch (error) {
			if (
				error instanceof Error &&
				error.message === 'CORE_EVENT_AUTHORITY_INDEX_UNREADABLE'
			) {
				throw new Error(
					'APPROVE_RETRY_AUDIT_INDEX_UNREADABLE: the retry audit authority index is unreadable, ' +
						'so the reconstructed sounding_board_consultation slot could not be recorded. Repair the events store (see /swarm doctor) and retry.',
				);
			}
			throw error;
		}
		logger.warn(
			`[delegation-gate] approve_retry_sounding_board reconstructed the missing sounding_board_consultation escalation for task ${taskId} (retry epoch ${workflow.retryEpoch}) from durable consultation proof (${reconstructedConsultationProof}); the gate evidence write above is the audit trail`,
		);
	}

	// Best-effort audit event (forceRecordPlanCriticApproval precedent): the
	// evidence write above is authoritative for the gate; this event is the
	// human-readable trail distinguishing a manual override from a mechanical
	// recording. Deduped per (taskId, retryEpoch, action).
	let auditEventRecorded = true;
	try {
		appendCoreEventSync(
			directory,
			{
				type: 'coder_retry_circuit_breaker',
				timestamp: recordedAt,
				taskId,
				generation: workflow.generation,
				retryEpoch: workflow.retryEpoch,
				rejectionCount: workflow.retryCount,
				rejectionHistory: [...workflow.retryHistory],
				phase: Number(taskId.split('.')[0]) || 0,
				action: 'sounding_board_manual_approval',
				...(sanitizedReason ? { reason: sanitizedReason } : {}),
			},
			{ dedupeOnAuthorityKey: true },
		);
	} catch (err) {
		auditEventRecorded = false;
		logger.warn(
			`[delegation-gate] sounding_board_manual_approval audit event write failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	return {
		taskId,
		generation: workflow.generation,
		retryEpoch: workflow.retryEpoch,
		recordedAt,
		auditEventRecorded,
	};
}

const ACTIVE_PARALLEL_TASK_STATES = new Set([
	'coder_delegated',
	'pre_check_passed',
	'reviewer_run',
	'tests_run',
]);

function isTaskCompletedForParallelGuidance(task: Task): boolean {
	const status = task.status ?? 'pending';
	return status === 'completed' || status === 'closed';
}

function getPlanTaskDeclaredFiles(
	plan: Plan | null,
	taskId: string | null,
): string[] | null {
	if (!plan || !taskId) return null;
	for (const phase of plan.phases) {
		const task = phase.tasks.find((candidate) => candidate.id === taskId);
		if (task) return [...task.files_touched];
	}
	return null;
}

const MAX_RAW_PLAN_SCOPE_INSPECTION_BYTES = 4 * 1024 * 1024;

/**
 * PlanSchema defaults an omitted files_touched field to [], so the parsed plan
 * cannot distinguish an explicit empty declaration from an older task that
 * omitted the field. The distinction is needed only on the rejected empty
 * scope preflight path; keep the raw read bounded and fail closed on any read
 * or parse ambiguity.
 */
async function hasExplicitEmptyPlanScope(
	directory: string,
	taskId: string,
): Promise<boolean> {
	const planPath = path.join(directory, '.swarm', 'plan.json');
	let handle: fs.promises.FileHandle | undefined;
	try {
		handle = await fs.promises.open(planPath, 'r');
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_RAW_PLAN_SCOPE_INSPECTION_BYTES) {
			return false;
		}
		const bytes = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < bytes.length) {
			const result = await handle.read(
				bytes,
				offset,
				bytes.length - offset,
				offset,
			);
			if (result.bytesRead === 0) return false;
			offset += result.bytesRead;
		}
		const parsed = JSON.parse(bytes.toString('utf8')) as {
			phases?: unknown;
		};
		if (!Array.isArray(parsed.phases)) return false;
		for (const phase of parsed.phases) {
			if (!phase || typeof phase !== 'object') continue;
			const tasks = (phase as { tasks?: unknown }).tasks;
			if (!Array.isArray(tasks)) continue;
			for (const task of tasks) {
				if (!task || typeof task !== 'object') continue;
				const record = task as {
					id?: unknown;
					files_touched?: unknown;
				};
				if (
					record.id === taskId &&
					Object.hasOwn(record, 'files_touched') &&
					Array.isArray(record.files_touched) &&
					record.files_touched.length === 0
				) {
					return true;
				}
			}
		}
	} catch {
		return false;
	} finally {
		await handle?.close().catch(() => undefined);
	}
	return false;
}

async function settleRejectedEmptyPlanScope(
	directory: string,
	input: { callID: string; sessionID: string },
	taskId: string,
	expectedGeneration: number,
): Promise<Awaited<ReturnType<typeof settleCoderDispatch>> | null> {
	const baseline = await captureWorkspaceSnapshotAsync(directory);
	if (
		baseline.gitHead === null ||
		!Array.isArray(baseline.changedFiles) ||
		baseline.changedFiles.length !== 0
	) {
		return null;
	}
	const transitionId = `coder-preflight:${input.callID}`;
	try {
		await beginCoderSettlement({
			directory,
			taskId,
			transitionId,
			actor: input.sessionID,
			expectedGeneration,
			context: {
				baseline,
				declaredFiles: [],
				workflowGeneration: expectedGeneration,
			},
		});
		const observedFiles = await changedFilesSinceSnapshotAsync(
			directory,
			baseline,
		);
		if (observedFiles === null) {
			throw new Error(
				'CODER_SETTLEMENT_BASELINE_UNAVAILABLE: empty-scope preflight could not prove a clean post-baseline workspace.',
			);
		}
		return await settleCoderDispatch({
			directory,
			taskId,
			transitionId,
			accepted: false,
			testEngineerExempt: false,
			// Preserve the raw post-baseline observation. Any concurrent mutation
			// is converted to accepted_mutation_failed by settlement rather than
			// being filtered into a read-only proof.
			observedFiles,
		});
	} catch (error) {
		try {
			await abortCoderSettlement({
				directory,
				taskId,
				transitionId,
				reason: `empty-scope preflight settlement failed: ${error instanceof Error ? error.message : String(error)}`,
			});
		} catch (abortError) {
			logger.criticalWarn(
				`[delegation-gate] failed to abort empty-scope preflight settlement for ${taskId}: ${abortError instanceof Error ? abortError.message : String(abortError)}`,
			);
		}
		throw error;
	}
}

/**
 * Builds a cause-specific diagnostic for `prepareCoderScope`'s SCOPE_NOT_DECLARED
 * throw when `resolveDelegatedPlanTaskId` returns null. Re-runs extraction with
 * diagnostics enabled so the architect can self-correct in one turn instead of
 * guessing. Issue #1914 Defect 2.
 *
 * Only invoked on the null-resolution failure path — does not affect happy-path
 * latency, and does NOT handle plan-task-shaped-but-unknown ids (those are
 * rejected by the membership gate in prepareCoderScope with their own message).
 */
function describeCoderScopeFailure(
	args: Record<string, unknown>,
	planTaskIdContext: PlanTaskIdContext,
): string {
	if (planTaskIdContext.status === 'over_limit') {
		return `loaded plan task context exceeds the shared bounded limit (${TASK_ID_RESOLUTION_LIMITS.maxKnownIds} task ids); task-id resolution fails closed instead of guessing. Provide an explicit structured scope declaration or narrow the plan context before delegating.`;
	}
	const resolution = resolveTaskId(args, {
		policy: 'plan',
		...toTaskIdPlanContextOptions(planTaskIdContext),
	});
	const knownPlanTaskIds =
		planTaskIdContext.status === 'available'
			? planTaskIdContext.taskIds
			: undefined;
	const knownSummary = knownPlanTaskIds
		? [...knownPlanTaskIds].sort().join(', ') || '(none)'
		: '(none)';
	const rawTaskId = args.task_id ?? args.taskId;
	const explicitFieldShape =
		typeof rawTaskId === 'string' && rawTaskId.trim().length > 0
			? `"${rawTaskId.trim().slice(0, 40)}" (non-plan-shaped; treated as runtime session id and ignored — falling through to text extraction)`
			: 'absent';
	const candidateTextFields = [
		args.prompt,
		args.description,
		args.task,
		args.input,
	];
	const taskLineCandidates = new Set<string>();
	let taskLineDetected = false;
	for (const field of candidateTextFields) {
		if (typeof field !== 'string') continue;
		const taskLine = extractTaskLine(field);
		if (!taskLine) continue;
		taskLineDetected = true;
		for (const m of taskLine.matchAll(/\b(\d+\.\d+(?:\.\d+)*)\b/g)) {
			if (knownPlanTaskIds?.has(m[1])) taskLineCandidates.add(m[1]);
		}
	}
	const textCandidates = new Set<string>();
	for (const field of candidateTextFields) {
		if (typeof field !== 'string') continue;
		for (const m of field.matchAll(/\b(\d+\.\d+(?:\.\d+)*)\b/g)) {
			if (knownPlanTaskIds?.has(m[1])) textCandidates.add(m[1]);
		}
	}
	if (
		resolution.status === 'invalid' &&
		typeof rawTaskId === 'string' &&
		isStrictTaskId(rawTaskId.trim())
	) {
		return `explicit task_id "${rawTaskId.trim().slice(0, 40)}" is plan-shaped but does not resolve safely against the loaded plan, so resolution fails closed before prompt fallback. Known plan task ids: ${knownSummary}.`;
	}
	if (resolution.status === 'over_limit') {
		return `task-id resolution exceeded a bounded input limit (${resolution.input}); provide exactly one concise TASK: <N.M> line or a valid explicit plan task_id. Known plan task ids: ${knownSummary}.`;
	}
	if (taskLineCandidates.size > 1) {
		return `multiple candidate task ids found in TASK: line: [${[...taskLineCandidates].sort().join(', ')}]; provide exactly one unambiguous TASK: <id> line. Known plan task ids: ${knownSummary}.`;
	}
	if (textCandidates.size > 1) {
		return `multiple candidate task ids found in prompt text: [${[...textCandidates].sort().join(', ')}]; provide exactly one unambiguous TASK: <id> line. Known plan task ids: ${knownSummary}.`;
	}
	return `no plan task id could be resolved. Include a TASK: <N.M> line or plan-task-shaped task_id arg. Explicit task_id field: ${explicitFieldShape}. TASK: line detected: ${taskLineDetected ? 'yes' : 'no'}. Known plan task ids: ${knownSummary}.`;
}

function stripSingleTrailingAnnotationSuffix(value: string): string | null {
	const suffixMatch = value.match(/(?:\s+\([^()]*\))+$/);
	if (!suffixMatch) return value;
	const suffix = suffixMatch[0];
	const annotationGroups = suffix.match(/\([^()]*\)/g) ?? [];
	if (annotationGroups.length !== 1) return null;
	const normalized = value.slice(0, -suffix.length).trimEnd();
	return normalized || null;
}

function normalizeFileDirectiveValue(rawValue: string): string | null {
	const value = rawValue.trim();
	if (!value) return null;

	const quote = value[0];
	if (quote === '"' || quote === "'") {
		const closingQuoteIndex = value.indexOf(quote, 1);
		if (closingQuoteIndex === -1) return null;

		const filePath = value.slice(1, closingQuoteIndex);
		if (!filePath) return null;

		const suffix = value.slice(closingQuoteIndex + 1);
		if (suffix.length > 0 && !/^\s+\([^()]*\)\s*$/.test(suffix)) return null;
		return filePath;
	}

	// A parenthetical is commentary only when it is a single balanced,
	// non-nested, whitespace-separated terminal suffix. Internal parentheses and
	// nested/unbalanced trailing forms are preserved as literal path text here;
	// downstream scope validation still rejects those malformed targets fail
	// closed instead of silently changing the declared file.
	const normalized = stripSingleTrailingAnnotationSuffix(value);
	if (!normalized || /[,;|]/.test(normalized)) return null;
	return normalized;
}

type FileDirectiveExtractionMode = 'enforce' | 'observe';

/**
 * Compose the workspace scope string for a delegation record (2026-12-03
 * consumer field incident, session 4cf2e1b2).
 *
 * A Stage-B gate dispatched without a live declared coder scope used to store
 * the BARE task id as its workspace scope. deriveScopeFiles drops bare task
 * ids, so the gate's freshness comparison fell back to the strict whole-tree
 * legs — and the gates' own/sibling scratch writes flipped fresh verdicts
 * stale (observed live: the 3.17 morning reviewer ×2 + TE triple-stale on a
 * dirtyHash drift with an unchanged gitHead, plus changedFileHashes captured
 * for nothing because no dirty file is named "3.17").
 *
 * Resolution order:
 *   1. the session's declared coder scope (unchanged — the coder's own
 *      declaration remains the most authoritative review scope when live);
 *   2. the dispatch prompt's FILE: directives — they name exactly the files
 *      under review (enforce mode: ANY malformed directive line nulls the set,
 *      so a well-formed subset can never silently narrow the review scope);
 *   3. the bare task id (the historical fail-closed fallback, unchanged).
 */
export function resolveGateWorkspaceScope(
	declaredCoderScope: string[] | null | undefined,
	args: Record<string, unknown>,
	evidenceTaskId: string | null,
): string | null {
	if (declaredCoderScope && declaredCoderScope.length > 0) {
		return declaredCoderScope.join(',');
	}
	// Enforce mode (cubic review on #4032): a malformed directive line must
	// NOT be silently skipped — a scope covering only the well-formed subset
	// would let changes to the dropped files pass unvalidated (fail-open vs
	// the historical whole-tree fallback). Enforce mode nulls the whole set
	// on any malformed line, and the caller falls back to the task-id path
	// (whole-tree comparison) exactly as before this fix.
	const directives = extractTaskFileDirectives(args, 'enforce');
	if (directives.files && directives.files.length > 0) {
		return directives.files.join(',');
	}
	return evidenceTaskId;
}

function extractTaskFileDirectives(
	args: Record<string, unknown>,
	mode?: FileDirectiveExtractionMode,
): {
	present: boolean;
	files: string[] | null;
} {
	const files = new Set<string>();
	let present = false;
	for (const field of [args.prompt, args.description, args.task, args.input]) {
		if (typeof field !== 'string') continue;
		for (const line of field.split(/\r?\n/)) {
			if (!/^\s*FILE\s*:/i.test(line)) continue;
			present = true;
			const value = normalizeFileDirectiveValue(
				line.replace(/^\s*FILE\s*:\s*/i, ''),
			);
			if (!value) {
				if (mode === 'observe') continue;
				return { present: true, files: null };
			}
			files.add(value);
		}
	}
	return { present, files: present && files.size > 0 ? [...files] : null };
}

/**
 * Parses structured per-task verdict lines from agent dispatch output.
 *
 * Recognized formats:
 *   [REVIEWED] | task-2.1 | APPROVED | ...
 *   [TESTED] | task-2.1 | PASS | ...
 *   [REVIEWED] | 2.1 | APPROVED | ...   (bare task ID without prefix)
 *
 * Returns a Map from task ID to verdict string (e.g. "APPROVED", "REJECTED", "PASS", "FAIL").
 * Only task IDs matching strict task ID format (N.M or N.M.P) are included.
 * Lines that don't match the pattern are silently ignored.
 *
 * @param outputText - Raw text output from the agent dispatch
 * @returns StageBAttributionResult with typed verdicts and any parsing errors
 */
export interface VerdictEntry {
	verdict: string;
	kind: 'REVIEWED' | 'TESTED';
}

export interface StageBAttributionResult {
	verdicts: Map<string, VerdictEntry>;
	errors: string[];
}

export function parsePerTaskVerdicts(
	outputText: string,
): StageBAttributionResult {
	const verdicts = new Map<string, VerdictEntry>();
	const errors: string[] = [];
	const reviewedPattern =
		/^\[REVIEWED\]\s*\|\s*(?:task-)?(\d+\.\d+(?:\.\d+)*)\s*\|\s*(APPROVED|REJECTED|CONCERNS)\s*\|?/im;
	const testedPattern =
		/^\[TESTED\]\s*\|\s*(?:task-)?(\d+\.\d+(?:\.\d+)*)\s*\|\s*(PASS|FAIL|SKIPPED)\s*\|?/im;

	for (const line of outputText.split(/\r?\n/)) {
		const trimmed = line.trim();
		let match = reviewedPattern.exec(trimmed);
		if (match) {
			const taskId = match[1];
			const verdict = match[2];
			if (isStrictTaskId(taskId)) {
				const existing = verdicts.get(taskId);
				if (existing) {
					if (existing.verdict !== verdict || existing.kind !== 'REVIEWED') {
						errors.push(
							`STAGE_B_VERDICT_CONFLICT: task ${taskId} has conflicting verdicts: ${existing.kind}/${existing.verdict} vs REVIEWED/${verdict}`,
						);
					}
				} else {
					verdicts.set(taskId, { verdict, kind: 'REVIEWED' });
				}
			}
			continue;
		}
		match = testedPattern.exec(trimmed);
		if (match) {
			const taskId = match[1];
			const verdict = match[2];
			if (isStrictTaskId(taskId)) {
				const existing = verdicts.get(taskId);
				if (existing) {
					if (existing.verdict !== verdict || existing.kind !== 'TESTED') {
						errors.push(
							`STAGE_B_VERDICT_CONFLICT: task ${taskId} has conflicting verdicts: ${existing.kind}/${existing.verdict} vs TESTED/${verdict}`,
						);
					}
				} else {
					verdicts.set(taskId, { verdict, kind: 'TESTED' });
				}
			}
		}
	}
	return { verdicts, errors };
}

/**
 * Plural variant of resolveDelegatedPlanTaskId that returns ALL discovered task IDs
 * rather than failing closed on ambiguity. Used when a single agent covers multiple tasks
 * (set-dispatch) and we need per-task attribution.
 */
async function findTaskAwaitingCompletion(
	directory: string | undefined,
	requestedTaskId?: string | null,
): Promise<string | null> {
	if (!directory) return null;

	let plan: Plan | null = null;
	try {
		plan = await loadPlanJsonOnly(directory);
	} catch {
		return null;
	}
	if (!plan) return null;

	const { getTaskWorkflowSnapshot, readTaskEvidence } = await import(
		'../gate-evidence'
	);
	const tasks = plan.phases.flatMap((phase) => phase.tasks);
	const orderedTasks = requestedTaskId
		? [
				...tasks.filter((task) => task.id === requestedTaskId),
				...tasks.filter((task) => task.id !== requestedTaskId),
			]
		: tasks;
	for (const task of orderedTasks) {
		const taskId = task.id;
		const evidence = await readTaskEvidence(directory, taskId);
		const workflow = getTaskWorkflowSnapshot(evidence);
		const councilEvidence = evidence?.gates.council as
			| (Record<string, unknown> & { verdict?: string })
			| undefined;
		const awaitsQaCompletion =
			workflow.authoritative && workflow.state === 'tests_run';
		const awaitsCouncilCompletion =
			workflow.authoritative &&
			workflow.state === 'pre_check_passed' &&
			councilEvidence?.verdict === 'APPROVE';
		if (!awaitsQaCompletion && !awaitsCouncilCompletion) continue;

		const planStatus = task.status ?? 'pending';
		if (
			planStatus === 'completed' ||
			planStatus === 'closed' ||
			planStatus === 'blocked'
		)
			continue;

		return taskId;
	}

	return null;
}

function completionGateViolationMessage(
	taskAwaitingCompletion: string,
): string {
	return (
		`TASK_COMPLETION_GATE_VIOLATION: Task ${taskAwaitingCompletion} reached tests_run but is not marked completed in plan.json/plan.md. ` +
		`Call update_task_status with task_id="${taskAwaitingCompletion}" and status="completed". ` +
		`If completion is refused and the task cannot finish, call update_task_status with task_id="${taskAwaitingCompletion}" and status="blocked" (an audited transition that releases this gate). ` +
		'Read-only inspection remains available; a proven-disjoint task may continue; if plan.json is ledger-stale, retry save_plan with reconcile_ledger_projection=true and otherwise-unchanged plan content.'
	);
}

/**
 * Issue #2039: escalation audit state moved off raw events.jsonl scans to
 * the authoritative core event index (index answer UNION the bounded
 * retained-window scan). Verdict semantics are identical to the previous
 * whole-file scan for everything within the window, and complete after
 * compaction via the index (the fold pass indexes authority lines before
 * removing them).
 */
function readCoderRetryEscalations(
	directory: string,
	taskId: string,
	retryEpoch: number,
): Set<CoderRetryEscalationAction> {
	return getCoderRetryEscalationActions(directory, taskId, retryEpoch);
}

async function emitCoderRetryEscalation(
	directory: string,
	input: {
		taskId: string;
		generation: number;
		retryEpoch: number;
		rejectionCount: number;
		rejectionHistory: string[];
		action: CoderRetryEscalationAction;
	},
): Promise<void> {
	// Issue #2039: the store's exclusive lock replaces the former
	// tryAcquireLock/proper-lockfile sentinel on this file, and
	// dedupeOnAuthorityKey restores the at-most-once contract the old
	// lock-then-recheck read enforced. The hard-fail contract is preserved —
	// sustained contention still throws TASK_RETRY_AUDIT_LOCKED.
	try {
		appendCoreEventSync(
			directory,
			{
				type: 'coder_retry_circuit_breaker',
				timestamp: new Date().toISOString(),
				taskId: input.taskId,
				generation: input.generation,
				retryEpoch: input.retryEpoch,
				rejectionCount: input.rejectionCount,
				rejectionHistory: input.rejectionHistory,
				phase: Number(input.taskId.split('.')[0]) || 0,
				action: input.action,
			},
			{ dedupeOnAuthorityKey: true },
		);
	} catch (error) {
		if (error instanceof Error && error.message === CORE_EVENT_LOCKED) {
			throw new Error('TASK_RETRY_AUDIT_LOCKED');
		}
		throw error;
	}
}

async function enforceCoderRetryEscalation(input: {
	directory: string;
	taskId: string;
	generation: number;
	retryEpoch: number;
	retryCount: number;
	retryHistory: string[];
	criticSatisfied: boolean;
	/** PR #4247 review F-2: the durable charge ledger, named in refusals. */
	retryProvenance?: TaskRetryProvenanceEntry[];
}): Promise<void> {
	if (input.retryCount < 3) return;
	const lastCharge = input.retryProvenance?.at(-1);
	const chargeNote = lastCharge
		? ` Latest charge: ${lastCharge.outcome} (transition ${lastCharge.transitionId ?? 'none'}), retry count ${lastCharge.count}.`
		: '';
	let prior: Set<CoderRetryEscalationAction>;
	try {
		prior = readCoderRetryEscalations(
			input.directory,
			input.taskId,
			input.retryEpoch,
		);
	} catch (error) {
		// A corrupt authority index fails closed (the pre-#2039 malformed-JSONL
		// throw had the same effect) — surface a typed, diagnosable code.
		if (
			error instanceof Error &&
			error.message === 'CORE_EVENT_AUTHORITY_INDEX_UNREADABLE'
		) {
			throw new Error('TASK_RETRY_AUDIT_INDEX_UNREADABLE');
		}
		throw error;
	}
	if (!prior.has('sounding_board_consultation')) {
		await emitCoderRetryEscalation(input.directory, {
			...input,
			rejectionCount: input.retryCount,
			rejectionHistory: input.retryHistory,
			action: 'sounding_board_consultation',
		});
		throw new Error(
			`TASK_RETRY_CRITIC_REQUIRED: task ${input.taskId} reached the bounded retry threshold. Dispatch critic_sounding_board for this exact task before another coder attempt.${chargeNote}`,
		);
	}
	if (prior.has('simplification')) {
		await emitCoderRetryEscalation(input.directory, {
			...input,
			rejectionCount: input.retryCount,
			rejectionHistory: input.retryHistory,
			action: 'user_escalation',
		});
		throw new Error(
			`TASK_RETRY_USER_ESCALATION_REQUIRED: task ${input.taskId} failed its critic-guided simplified retry. Stop and ask the user to change scope, authorize repair, or choose a different approach. ` +
				`If the user authorizes repair, the architect calls update_task_status on this task with status "in_progress", force true, expected_state set to the task's current workflow state, expected_generation ${input.generation}, target_state "idle", a reason, and a transition_id — the audited repair reopens the task and clears the retry circuit (issue #3389). The task's plan status must already be in_progress; a task still pending in the plan takes one ordinary in_progress status update first.${chargeNote}`,
		);
	}
	if (!input.criticSatisfied) {
		throw new Error(
			`TASK_RETRY_CRITIC_REQUIRED: task ${input.taskId} is waiting for an exact-generation critic_sounding_board APPROVED verdict.${chargeNote}`,
		);
	}
	await emitCoderRetryEscalation(input.directory, {
		...input,
		rejectionCount: input.retryCount,
		rejectionHistory: input.retryHistory,
		action: 'simplification',
	});
	// One exact-generation coder retry is admitted after durable critic proof.
	// Accepted mutation rotates the generation while retryEpoch preserves the
	// circuit; any later failure progresses directly to user escalation.
}

const COMPLETION_RECOVERY_TOOLS = new Set([
	'get_approved_plan',
	'get_qa_gate_profile',
	'check_gate_status',
]);

const TASK_GATE_AGENTS = new Set([
	'reviewer',
	'test_engineer',
	'docs',
	'designer',
	'critic',
	'critic_sounding_board',
	'critic_drift_verifier',
	'critic_hallucination_verifier',
	'critic_architecture_supervisor',
	'explorer',
	'sme',
]);

const EXPLICIT_TASK_EVIDENCE_AGENTS = new Set([
	'critic',
	'critic_sounding_board',
	'critic_drift_verifier',
	'critic_hallucination_verifier',
	'critic_architecture_supervisor',
]);

function isExplicitTaskEvidenceAgent(targetAgent: string): boolean {
	return EXPLICIT_TASK_EVIDENCE_AGENTS.has(stripKnownSwarmPrefix(targetAgent));
}

type EvidenceTaskResolutionOptions = {
	policy?: TaskIdPolicy;
	allowSessionFallback?: boolean;
};

function evidenceTaskResolutionOptions(
	targetAgent: string,
	allowSessionFallback?: boolean,
): EvidenceTaskResolutionOptions | undefined {
	if (isExplicitTaskEvidenceAgent(targetAgent)) {
		return { policy: 'attribution', allowSessionFallback: false };
	}
	if (allowSessionFallback === false) return { allowSessionFallback: false };
	return undefined;
}

/** #4168: plan/status mutators that never qualify for the in-flight gate-round
 * exemption (host Task dispatch is excluded separately via isTaskToolId). */
const ROUND_EXEMPTION_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
	'update_task_status',
	'save_plan',
	'declare_scope',
]);

export function canRunWhileTaskAwaitsCompletion(input: {
	directory: string | undefined;
	normalizedTool: string;
	args: Record<string, unknown>;
	awaitingTaskId: string;
	requestedTaskId: string | null;
	/** True only when the v2 adapter marked this exact call as the host's
	 * Code Mode `execute` wrapper (see code-mode-wrapper.ts). */
	codeModeWrapper?: boolean;
	/** #4168: the calling session. A session that is an ACTIVE ('pending' or
	 * 'running') gate-agent delegation round for the awaiting task is finishing work on
	 * that task — its in-round tool calls must not be blocked by the gate a
	 * parallel receipt armed mid-round. Optional: absent callers (legacy
	 * tests, other call sites) keep the pre-#4168 verdicts. */
	sessionID?: string;
}): boolean {
	const normalizedTool = input.normalizedTool.toLowerCase();
	// The wrapper only carries a program; each nested `tools.<name>()` call
	// re-enters this gate under its own name and is judged there. Gating the
	// wrapper denied the prescribed update_task_status remedy itself. The tool
	// name and program shape are re-checked as defence in depth: the adapter
	// clears the mark when its before chain ends (host dispatch order is not
	// verifiable here), so nested calls normally never see it. The program body
	// is NOT inspected (unlike the Full-Auto classifier): unhooked sandbox
	// effects such as fetch are not gated, and the mark is not proof of provenance.
	if (
		input.codeModeWrapper === true &&
		normalizedTool === 'execute' &&
		typeof input.args.code === 'string'
	) {
		return true;
	}
	if (isReadOnlyTool(normalizedTool)) return true;
	if (COMPLETION_RECOVERY_TOOLS.has(normalizedTool)) return true;
	if (
		normalizedTool === 'spec_write' &&
		input.directory &&
		fs.existsSync(path.join(input.directory, '.swarm', 'spec-staleness.json'))
	) {
		return true;
	}

	if (
		normalizedTool === 'save_plan' &&
		input.args.reconcile_ledger_projection === true
	) {
		// save_plan performs the authoritative under-lock equality/tail check.
		return true;
	}

	if (
		normalizedTool === 'update_task_status' &&
		input.requestedTaskId === input.awaitingTaskId
	) {
		return true;
	}

	// 2026-11-25 (tests_run catch-22, guard half): a Task dispatch that can
	// still BIND gate evidence for the awaiting task is finishing work on
	// that task, not new work — the completion gate must not block it.
	// Live: task 2.20 (three required gates sounding-board+reviewer+TE) —
	// whichever Stage-B gate bound second used to jump the workflow to
	// tests_run and the guard then blocked the still-missing gate's
	// dispatch in every order. The reducer half of the fix now counts
	// required gates, but an advisory gate that binds AFTER the Stage-B
	// pair (e.g. the escalation-required sounding-board receipt, which
	// grows required_gates only through its own event) still needs this
	// dispatch path open. Narrow: only the host Task tool, only gate
	// agents, only a gate the awaiting task has NOT bound yet, and only a
	// dispatch that is task-less (the sounding-board prose shape, bound
	// durably at settlement) or explicitly for the awaiting task.
	// Everything else keeps the completion remedy first-class.
	if (
		isTaskToolId(normalizedTool) &&
		typeof input.args.subagent_type === 'string' &&
		input.directory
	) {
		const targetAgent = stripKnownSwarmPrefix(String(input.args.subagent_type));
		if (
			TASK_GATE_AGENTS.has(targetAgent) &&
			(input.requestedTaskId === null ||
				input.requestedTaskId === input.awaitingTaskId)
		) {
			try {
				const evidence = readTaskEvidenceRaw(
					input.directory,
					input.awaitingTaskId,
				);
				if (evidence && evidence.gates[targetAgent] == null) {
					return true;
				}
			} catch {
				// Fail closed: unreadable evidence keeps the block.
			}
		}
	}

	// #4168: an ACTIVE gate-agent delegation round for the awaiting task is
	// finishing work on that task, not new work — the same rationale the
	// dispatch allowance above states, extended to the round's own EXECUTION
	// tool calls. Live shape: a parallel gate receipt completes the required
	// set mid-round, the gate arms, and the still-running reviewer/TE round's
	// execution tools (shell, swarm_command, knowledge_receipt) were denied
	// with TASK_COMPLETION_GATE_VIOLATION, cutting the round short (field:
	// 2026-12-12 task 3.6.1, route 2xR+2xTE, the T2 round blocked after T1's
	// pass receipt armed the gate). Narrow, all of:
	//  - the caller must BE a gate-agent delegation record (TASK_GATE_AGENTS;
	//    coder is not one, so the post-verification mutation prohibition is
	//    untouched) for exactly the awaiting task (plan or evidence id);
	//  - the record must be in an ACTIVE round status, 'pending' or 'running'
	//    (terminal statuses AND the never-swept 'rejected'/'ingestion_error'
	//    do not qualify; 'ingesting' is a TS-only status absent from the
	//    persisted ledger schema, so no stored record can carry it);
	//  - plan/status/dispatch mutators are EXCLUDED and keep flowing through
	//    their own narrowing rules above and below: update_task_status,
	//    save_plan, declare_scope, and host Task dispatch;
	//  - the decision-grade store read fails closed on uncertainty.
	if (
		input.sessionID &&
		input.directory &&
		!ROUND_EXEMPTION_EXCLUDED_TOOLS.has(normalizedTool) &&
		!isTaskToolId(normalizedTool)
	) {
		try {
			const outcome = readDelegationsDetailedForDecisions(input.directory);
			if (outcome.status === 'ok') {
				const activeGateRound = outcome.records.some(
					(record) =>
						record.subagentSessionId === input.sessionID &&
						(record.planTaskId === input.awaitingTaskId ||
							record.evidenceTaskId === input.awaitingTaskId) &&
						(record.status === 'pending' || record.status === 'running') &&
						TASK_GATE_AGENTS.has(stripKnownSwarmPrefix(record.normalizedAgent)),
				);
				if (activeGateRound) return true;
			}
		} catch {
			// Fail closed: an unreadable delegation store keeps the block.
		}
	}

	if (
		input.directory &&
		input.requestedTaskId &&
		input.requestedTaskId !== input.awaitingTaskId
	) {
		// Fail-closed: a verdict failure must never escape the completion gate
		// as an unexpected toolBefore error (mirrors scopeVerdictAllowsParallel).
		try {
			if (
				isProvablyDisjoint(input.directory, [
					input.awaitingTaskId,
					input.requestedTaskId,
				])
			) {
				return true;
			}
		} catch {
			return false;
		}
	}

	return false;
}

async function buildParallelExecutionGuidance(
	directory: string | undefined,
	sessionID: string,
	session: AgentSessionState,
): Promise<string | null> {
	if (!directory) return null;

	const plan: Plan | null = await loadPlanJsonOnly(directory);
	if (!plan) {
		return null;
	}

	const profile = plan.execution_profile;
	const enabled = profile?.parallelization_enabled === true;
	const maxConcurrent = profile?.max_concurrent_tasks ?? 10;
	// Check for session-scoped concurrency override (Issue #761)
	// Override only applies in standard mode — Lean Turbo short-circuits above.
	let effectiveMaxConcurrent = session?.maxConcurrencyOverride ?? maxConcurrent;

	// Adaptive backoff on errors: detect failures and reduce concurrency.
	// Only count tasks explicitly blocked by a failure, not normal dependency
	// ordering. `blocked_reason` is set by the execution engine when a task
	// fails; absent or non-failure reasons (e.g. "waiting on dependency")
	// are NOT treated as backoff-worthy failures.
	const allTasks = plan.phases.flatMap((phase) => phase.tasks);
	const blockedTasks = allTasks.filter((task) => {
		if (task.status !== 'blocked') return false;
		const reason = (task.blocked_reason ?? '').toLowerCase();
		// Treat as a failure only when the reason explicitly indicates
		// execution failure. Falls back to conservative "count nothing"
		// when the reason is absent to avoid false-positive throttling.
		return (
			reason.includes('fail') ||
			reason.includes('error') ||
			reason.includes('exception')
		);
	});
	const totalTasks = allTasks.length;
	let backoffTriggered = false;

	if (totalTasks > 0 && blockedTasks.length > 0) {
		const failureRate = blockedTasks.length / totalTasks;
		// If failure rate exceeds 20%, reduce concurrency by 50%
		const FAILURE_RATE_THRESHOLD = 0.2;
		const BACKOFF_MULTIPLIER = 0.5;

		// Require at least 2 blocked tasks to avoid throttling on single-task
		// flakiness in small plans (e.g. 1/4 = 25% should not auto-reduce).
		if (failureRate > FAILURE_RATE_THRESHOLD && blockedTasks.length >= 2) {
			const newConcurrency = Math.max(
				1,
				Math.floor(effectiveMaxConcurrent * BACKOFF_MULTIPLIER),
			);
			if (newConcurrency < effectiveMaxConcurrent) {
				// Auto-reduce the effective concurrency due to high failure rate
				effectiveMaxConcurrent = newConcurrency;
				session.maxConcurrencyOverride = newConcurrency;
				backoffTriggered = true;
			}
		}
	}

	if (!enabled || effectiveMaxConcurrent <= 1) return null;

	// Epic v2: while an epic is open its banner + epic_next_wave own the
	// dispatch guidance; the whole-phase SERIAL/Lean advisory below would
	// contradict them. Sentinel-first probe: one existsSync when off.
	if (_internals.isEpicOpenForProject(directory)) return null;

	if (hasActiveLeanTurbo(sessionID)) {
		return '[NEXT] Lean Turbo is active; use lean_turbo_run_phase and Lean Turbo lane guidance instead of standard execution-profile slot filling.';
	}

	// #2532: canonical active-phase resolution — stored cursor when it points
	// at a non-terminal phase, else first non-terminal phase. Legacy plans whose
	// persisted cursor is stuck on a completed phase now advertise the honest
	// active phase instead of returning null (which silently killed guidance).
	const currentPhaseId = resolveActivePhaseId(plan);
	const currentPhase = plan.phases.find((phase) => phase.id === currentPhaseId);
	if (!currentPhase) return null;

	const tasks = currentPhase.tasks;
	if (tasks.length === 0) return null;

	// #1674 v8 AUTOMATIC FALLBACK message: when parallelization is enabled but
	// the active phase's pending tasks are NOT provably file-disjoint, the gate
	// forces serial. Tell the architect exactly what happened and how to
	// inspect the conflict matrix, so it is never left guessing why parallel
	// dispatch was blocked.
	// #2532 (AC7): the fallback now carries the EXACT reason — which tasks lack
	// a live declaration, or which pair conflicts on which path — instead of
	// the old ambiguous "overlapping or unknown" either/or. The verdict is
	// computed ONCE here (bounded: ≤3 evidence lines in the message).
	const pendingTaskIds = collectPendingTaskIdsForActivePhase(plan);
	let fallbackReason: string | null = null;
	if (pendingTaskIds.length < 2) {
		fallbackReason =
			'fewer than two pending tasks in the active phase — nothing to parallelize';
	} else {
		try {
			const verdict = computeParallelVerdict(directory, pendingTaskIds, {
				plan,
			});
			if (verdict.verdict === 'all_disjoint') {
				// parallel continues below
			} else if (verdict.verdict === 'unknown_scopes') {
				const shown = verdict.unknownScopeTasks.slice(0, 6).join(', ');
				const more =
					verdict.unknownScopeTasks.length > 6
						? ` (and ${verdict.unknownScopeTasks.length - 6} more)`
						: '';
				fallbackReason = `no live declared scope for task${verdict.unknownScopeTasks.length === 1 ? '' : 's'}: ${shown}${more} — call declare_scope for each pending task, then retry`;
			} else {
				const conflictPair = verdict.pairs.find(
					(pair) => pair.verdict === 'conflict',
				);
				const evidence = (conflictPair?.evidence ?? []).slice(0, 3).join('; ');
				fallbackReason = `declared scopes overlap: tasks ${conflictPair?.a ?? '?'} and ${conflictPair?.b ?? '?'} conflict (${evidence || 'shared paths'})`;
			}
		} catch {
			fallbackReason =
				'verdict computation failed (fail-safe serial per v8 contract)';
		}
	}
	if (fallbackReason !== null) {
		return `[PARALLEL EXECUTION PROFILE] parallelization_enabled=true max_concurrent_tasks=${effectiveMaxConcurrent}; SERIAL fallback active (v8 automatic safety) — exact reason: ${fallbackReason}. Run plan_conflict_check on the pending tasks to inspect the conflict matrix and a suggested serialization order, or proceed serially (one coder at a time).`;
	}

	const completed = new Set<string>();
	for (const task of allTasks) {
		const taskId = task.id;
		if (isTaskCompletedForParallelGuidance(task)) completed.add(taskId);
		if (getTaskState(session, taskId) === 'complete') completed.add(taskId);
	}

	// max_concurrent_tasks is a plan-level budget, so active work in earlier or
	// later phases still occupies a standard execution slot.
	const occupied = new Set<string>();
	for (const task of allTasks) {
		const taskId = task.id;
		if (task.status === 'in_progress') occupied.add(taskId);
		const state = getTaskState(session, taskId);
		if (ACTIVE_PARALLEL_TASK_STATES.has(state)) occupied.add(taskId);
	}

	const availableSlots = Math.max(0, effectiveMaxConcurrent - occupied.size);
	if (availableSlots <= 0) {
		return `[PARALLEL EXECUTION PROFILE] parallelization_enabled=true max_concurrent_tasks=${effectiveMaxConcurrent}; all standard execution slots are occupied. Continue current active task gates before starting more coder work.`;
	}

	const eligible = tasks
		.filter((task) => {
			const taskId = task.id;
			const status = task.status ?? 'pending';
			if (status !== 'pending') return false;
			if (occupied.has(taskId)) return false;
			return task.depends.every((dep) => completed.has(dep));
		})
		.map((task) => task.id)
		.slice(0, availableSlots);

	if (eligible.length === 0) {
		return `[PARALLEL EXECUTION PROFILE] parallelization_enabled=true max_concurrent_tasks=${effectiveMaxConcurrent}; no dependency-ready pending tasks are available for a new coder slot. Continue the current task/gate.`;
	}

	const failureWarning = backoffTriggered
		? ` (${blockedTasks.length} blocked task(s) detected — concurrency auto-reduced due to failures)`
		: '';

	return `[PARALLEL EXECUTION PROFILE] parallelization_enabled=true max_concurrent_tasks=${effectiveMaxConcurrent}; ${occupied.size} slot(s) occupied. Eligible now: ${eligible.join(', ')}. [NEXT] dispatch up to ${availableSlots} eligible coder task(s) before waiting; preserve ONE task per coder call and call declare_scope for each task.${failureWarning}`;
}

/**
 * #1674 v8: collect the pending-task ids of the active phase, mirroring
 * `buildParallelExecutionGuidance`'s `currentPhase` selection EXACTLY
 * (`plan.current_phase` first, else the first non-complete phase). The
 * execution gate uses this to compute the parallel/serial verdict over the
 * same task set the advisory guidance references, so the two never disagree.
 *
 * Returns `[]` when there is no active phase or no pending tasks in it.
 */
function collectPendingTaskIdsForActivePhase(plan: Plan): string[] {
	// #2532: mirrors buildParallelExecutionGuidance's selection via the shared
	// canonical resolver so the enforcement set and the advisory can never
	// disagree (including for legacy stuck-cursor plans).
	const currentPhaseId = resolveActivePhaseId(plan);
	const currentPhase = plan.phases.find((phase) => phase.id === currentPhaseId);
	if (!currentPhase) return [];
	return currentPhase.tasks
		.filter((t) => t.status === 'pending')
		.map((t) => t.id);
}

/**
 * #1674 v8: compute whether the active phase's pending tasks are provably
 * file-disjoint. This is the AUTOMATIC fallback that enforces acceptance
 * criterion 4 (overlapping/unknown scopes → serial by default). Fail-safe:
 * any error → false (serial). Pure + bounded — the gate calls this inline
 * in `toolBefore` on every coder dispatch.
 */
function scopeVerdictAllowsParallel(directory: string, plan: Plan): boolean {
	try {
		const pendingTaskIds = collectPendingTaskIdsForActivePhase(plan);
		if (pendingTaskIds.length < 2) return false; // nothing to parallelize
		// #2532: pass the plan so the verdict resolves scopes from the v2
		// binding authority against this exact plan identity (no self-load).
		return (
			computeParallelVerdict(directory, pendingTaskIds, { plan }).verdict ===
			'all_disjoint'
		);
	} catch {
		// Fail-safe serial: a verdict-computation failure must never permit
		// parallel dispatch on potentially-overlapping scopes.
		return false;
	}
}

/**
 * Returns the task ID for evidence recording, with fallback to taskWorkflowStates
 * and plan.json when currentTaskId and lastCoderDelegationTaskId are both null.
 * Uses synchronous disk reads for the plan.json fallback.
 * Security-hardened: validates paths and only swallows expected errors.
 */
async function getEvidenceTaskId(
	session: AgentSessionState,
	directory: string,
): Promise<string | null> {
	let resolvedPlanPath: string | undefined;
	// Primary: currentTaskId or lastCoderDelegationTaskId
	const primary = session.currentTaskId ?? session.lastCoderDelegationTaskId;
	if (primary) return primary;

	// Fallback: derive from taskWorkflowStates if it has entries
	if (session.taskWorkflowStates && session.taskWorkflowStates.size > 0) {
		// Return any key from the map (deterministic: first entry)
		return session.taskWorkflowStates.keys().next().value ?? null;
	}

	// Fallback: read from .swarm/plan.json to find first in_progress task
	// Security hardening: validate and resolve paths safely
	try {
		// Validate directory is a non-empty string
		if (typeof directory !== 'string' || directory.length === 0) {
			return null;
		}

		// Resolve both paths to normalize and check for path traversal
		const resolvedDirectory = path.resolve(directory);
		const planPath = path.join(resolvedDirectory, '.swarm', 'plan.json');
		resolvedPlanPath = path.resolve(planPath);

		// Security check: ensure resolved plan path is within the working directory
		// This prevents path traversal attacks (e.g., ../../etc/plan.json)
		if (
			!resolvedPlanPath.startsWith(resolvedDirectory + path.sep) &&
			resolvedPlanPath !== resolvedDirectory
		) {
			// Path traversal attempt detected - reject
			return null;
		}

		// Read and parse the plan file
		const planContent = await fs.promises.readFile(resolvedPlanPath, 'utf-8');
		const plan = EvidenceTaskIdPlanSchema.parse(JSON.parse(planContent));

		// Only expected: missing phases array or malformed structure - return null quietly
		if (!plan || !Array.isArray(plan.phases)) {
			return null;
		}

		for (const phase of plan.phases) {
			if (Array.isArray(phase.tasks)) {
				for (const task of phase.tasks) {
					if (task.status === 'in_progress') {
						return task.id ?? null;
					}
				}
			}
		}
	} catch (err) {
		if (err instanceof ZodError) {
			const issueSummary = err.issues
				.slice(0, 3)
				.map((issue) => issue.message)
				.join('; ');
			logger.warn(
				`[delegation-gate] getEvidenceTaskId ignored invalid plan schema at ${resolvedPlanPath ?? 'unknown path'}: ${issueSummary}`,
			);
			return null;
		}
		// v6.33.7: Never re-throw from getEvidenceTaskId.
		// Previously, unexpected errors (EPERM, EBUSY, etc.) were re-thrown,
		// which propagated out of the evidence try-catch (since this call was
		// outside it) and into the toolAfter chain.  On Windows, EBUSY from
		// virus scanner file locks caused the entire hook chain to fail.
		// Evidence task ID lookup is best-effort — return null on any error.
		if (process.env.DEBUG_SWARM && err instanceof Error) {
			logger.warn(
				`[delegation-gate] getEvidenceTaskId error: ${err.message} (code=${(err as NodeJS.ErrnoException).code ?? 'none'})`,
			);
		}
		return null;
	}

	return null;
}

/**
 * Resolves the correct task ID for evidence recording by chaining the selected
 * resolver policy with an optional session-state fallback. Most roles retain
 * plan-aware prompt resolution; task-gated critic roles select attribution
 * policy and disable the fallback so only structured IDs or exact markers bind.
 *
 * This fixes parallel evidence recording where multiple reviewer/test_engineer
 * agents are dispatched for different tasks from the same architect session.
 * Issue #970.
 */
async function resolveEvidenceTaskId(
	args: Record<string, unknown> | undefined,
	session: AgentSessionState,
	directory: string,
	options: EvidenceTaskResolutionOptions = {},
): Promise<string | null> {
	// Shared bounded resolution first; session fallback is allowed only when the
	// resolver had no safe plan context and therefore made no authoritative
	// determination.
	let plan: Awaited<ReturnType<typeof loadPlanJsonOnly>> = null;
	let planTaskIdContext: PlanTaskIdContext | undefined;
	try {
		plan = await loadPlanJsonOnly(directory);
		if (plan) {
			planTaskIdContext = collectPlanTaskIdContextFromPhases(plan.phases);
		}
	} catch {
		// Plan unavailable — the resolver still handles explicit task IDs without
		// membership context, then the session fallback covers missing IDs.
	}

	if (args) {
		try {
			const policy = options.policy ?? 'plan';
			// A plan over the shared bounded-ID limit can still authorize an
			// explicitly attributed critic task. The full plan has already been
			// loaded above, so defer numeric membership validation to the existing
			// full-plan check below instead of handing the bounded resolver an
			// over-limit context that intentionally rejects numeric markers.
			const planContextOptions =
				policy === 'attribution' && planTaskIdContext?.status === 'over_limit'
					? {}
					: planTaskIdContext
						? toTaskIdPlanContextOptions(planTaskIdContext)
						: {};
			const resolutionOptions = {
				policy,
				...planContextOptions,
				// Durable critic gates accept only structured IDs or a bare TASK
				// marker; quoted and example text is not dispatch attribution.
				standaloneTaskMarkerOnly: policy === 'attribution',
			};
			const resolution = resolveTaskId(args, resolutionOptions);
			if (resolution.status === 'resolved') {
				let resolvedTaskId = resolution.taskId;
				if (policy === 'attribution' && !isStrictTaskId(resolvedTaskId)) {
					// The generic attribution resolver intentionally accepts safe named
					// IDs for non-gate consumers. Durable task-gate evidence is stricter:
					// retry marker-only attribution so a named explicit value cannot
					// shadow a valid numeric TASK marker, then fail closed otherwise.
					const markerOnlyArgs = { ...args };
					for (const field of EXPLICIT_TASK_ID_FIELDS) {
						delete markerOnlyArgs[field];
					}
					const markerResolution = resolveTaskId(
						markerOnlyArgs,
						resolutionOptions,
					);
					if (
						markerResolution.status !== 'resolved' ||
						!isStrictTaskId(markerResolution.taskId)
					) {
						return null;
					}
					resolvedTaskId = markerResolution.taskId;
				}
				if (
					planTaskIdContext?.status === 'over_limit' &&
					!plan?.phases.some((phase) =>
						phase?.tasks?.some((task) => task?.id === resolvedTaskId),
					)
				) {
					return null;
				}
				return resolvedTaskId;
			}
			if (
				resolution.status === 'invalid' ||
				resolution.status === 'ambiguous' ||
				resolution.status === 'over_limit'
			) {
				return null;
			}
		} catch {
			// Resolver failure — proceed to session fallback.
		}
	}

	// Step 3: Session-state fallback
	if (options.allowSessionFallback === false) return null;
	return getEvidenceTaskId(session, directory);
}

const recordPendingDelegationForBackground: typeof import('../background/pending-delegations.js').recordPendingDelegationDetailed =
	async (...args) =>
		(
			await import('../background/pending-delegations.js')
		).recordPendingDelegationDetailed(...args);

function sameReplayPrompt(
	existing: BackgroundDelegationRecord['prompt'],
	incoming: RecordPendingInput['prompt'],
): boolean {
	if (existing === undefined || incoming === undefined) {
		return existing === incoming;
	}
	return (
		existing.digest === incoming.digest &&
		existing.chars === incoming.chars &&
		existing.truncated === incoming.truncated &&
		existing.text === incoming.text
	);
}

function hasStableBackgroundReplayIdentity(
	existing: BackgroundDelegationRecord,
	incoming: RecordPendingInput,
): boolean {
	return (
		existing.correlationId === incoming.correlationId &&
		existing.subagentSessionId === incoming.subagentSessionId &&
		existing.parentSessionId === incoming.parentSessionId &&
		existing.callID === incoming.callID &&
		existing.jobId === incoming.jobId &&
		existing.normalizedAgent === incoming.normalizedAgent &&
		existing.swarmPrefixedAgent === incoming.swarmPrefixedAgent &&
		existing.planTaskId === incoming.planTaskId &&
		existing.evidenceTaskId === incoming.evidenceTaskId &&
		sameReplayPrompt(existing.prompt, incoming.prompt)
	);
}

function hydrateBackgroundReplayInput(
	existing: BackgroundDelegationRecord,
	incoming: RecordPendingInput,
): RecordPendingInput {
	return {
		...incoming,
		workspace: existing.workspace,
		taskChangeContext: existing.taskChangeContext,
		worktree: existing.worktree,
		coderReservationId: existing.coderReservationId,
		prompt: existing.prompt,
		// r11: preserve the ORIGINAL dispatch-time plan-critic binding. A
		// replay recomputes the draft against the CURRENT plan; if the plan
		// changed since the first launch, the replayed draft's hash would
		// differ and the completion-time approval verification would compare
		// against the wrong baseline. The existing record's binding is the
		// authoritative one for this immutable launch.
		planCriticDispatch: existing.planCriticDispatch,
		generation: existing.generation ?? 1,
	};
}

const writeDelegationFallbackForBackground: typeof import('../background/pending-delegations.js').writeDelegationFallback =
	async (...args) =>
		(
			await import('../background/pending-delegations.js')
		).writeDelegationFallback(...args);

const reserveBackgroundCoderSlotForDispatch: typeof import('../background/pending-delegations.js').reserveBackgroundCoderSlot =
	async (...args) =>
		(
			await import('../background/pending-delegations.js')
		).reserveBackgroundCoderSlot(...args);

const bindBackgroundCoderReservationForDispatch: typeof import('../background/pending-delegations.js').bindBackgroundCoderReservation =
	async (...args) =>
		(
			await import('../background/pending-delegations.js')
		).bindBackgroundCoderReservation(...args);

const releaseBackgroundCoderReservationForDispatch: typeof import('../background/pending-delegations.js').releaseBackgroundCoderReservation =
	async (...args) =>
		(
			await import('../background/pending-delegations.js')
		).releaseBackgroundCoderReservation(...args);

const maintainBackgroundDelegationsForDispatch: typeof import('../background/pending-delegations.js').maintainBackgroundDelegations =
	async (...args) =>
		(
			await import('../background/pending-delegations.js')
		).maintainBackgroundDelegations(...args);

/**
 * _internals export for testing — do not use in production code.
 * Exposes resolveEvidenceTaskId, resolveDelegatedPlanTaskId,
 * describeCoderScopeFailure, and buildParallelExecutionGuidance for unit testing.
 *
 * Worktree operation entries (provisionWorktree, removeWorktree, etc.) proxy
 * to delegation-gate/worktree-isolation._internals via getters/setters so
 * that test mutations on this object propagate to the extracted module.
 */
export const _internals = {
	isEpicOpenForProject,
	/**
	 * 2026-11-25 agent-gate wedge (layer B): the sounding-board dispatch task
	 * binding reads through this seam so tests can drive the no-task_id +
	 * settled-coder shape, the uncertain-store fail-closed shape, and the
	 * no-coder-delegation refusal shape. Production never reassigns it.
	 */
	findLatestCoderTaskForParentSession,
	/**
	 * 2026-11-24 agent-gate wedge: the review-routing durable changed-files
	 * fallback reads through this seam so tests can drive the empty-in-memory
	 * + settled-coder shape, the uncertain-store fail-closed shape, and the
	 * no-settlement refusal shape without hand-building the coordination store
	 * for every case. Production never reassigns it.
	 */
	findLatestSettledCoderFilesForTask,
	/**
	 * #3403 (review round 3, AC2): the durable scope-claim is routed through this
	 * seam so tests can drive a claim that THROWS and pin the throw-path lineage
	 * rollback. Production code never reassigns it.
	 */
	claimScopeBindingForChildDurably,
	/**
	 * #3502 review (PRR-007), #3509/#3516: set by createDelegationGateHook so
	 * tests can observe the settlement-side invalidation gate for a specific
	 * hook instance (is THIS dispatch's call blocked for this verdict task?).
	 */
	routeInvalidationProbe: null as
		| ((callID: string, sessionId: string, taskId: string) => boolean)
		| null,
	/**
	 * #3516 item 1: the safe binding-context reader is routed through this
	 * seam so tests can drive sequenced read faults (healthy first read,
	 * faulting second read) through the REAL wrapper and both REAL call sites
	 * without touching the fs fixture between them.
	 */
	readPrReviewReentryBindingContextSafe: readPrReviewReentryBindingContextSafe,
	/**
	 * #3516 item 11 (AC14): the wrapper's inner binding-context read, exposed
	 * so tests can drive the REAL wrapper's degrade path (catch -> bounded,
	 * redacted criticalWarn) with crafted faults, including long home-path
	 * messages the frozen source-scan probe cannot see.
	 */
	readPrReviewReentryBindingContextInner: readPrReviewReentryBindingContext,
	/**
	 * #3516 item 7 (AC10): the settlement loop's two receipt-enforcement reads
	 * route through this seam so per-task read faults (fault-on-first-read /
	 * fault-on-second-read) are injectable deterministically while sibling
	 * tasks in the same loop still settle.
	 */
	enforcePersistedReviewRouteReceiptAtSettlement:
		enforcePersistedReviewRouteReceipt,
	/**
	 * #3516 item 12 (AC12): the routing block's receipt persists route
	 * through this seam so tests can observe THAT a persist was attempted and
	 * WHAT it threw (distinguishing attempted-and-threw from never-attempted)
	 * instead of asserting a constant empty receipt directory.
	 */
	persistReviewRouteReceiptAtDispatch: persistReviewRouteReceipt,
	/** Epic v2 C4: wave-only coder admission + the wave's parallel/isolation policy. */
	resolveEpicDispatchPolicy,
	resolveEpicPrFeedbackConflict,
	/** Epic v2 C3 (X1): commit a non-coder writer's residue for an epic task. */
	commitEpicResidueAfterDelegation,
	/** Epic sentinel probe (one existsSync) gating the residue seam. */
	epicSentinelExists,
	recordStageBDispatchBindings,
	readStageBDispatchBindings,
	deleteStageBDispatchBindings,
	resolveEvidenceTaskId,
	resolveDelegatedPlanTaskId,
	describeCoderScopeFailure,
	parsePerTaskVerdicts,
	buildParallelExecutionGuidance,
	extractTaskFileDirectives,
	loadPlanJsonOnly,
	turboMayBypassTask,
	recordPendingDelegationForBackground,
	writeDelegationFallbackForBackground,
	reserveBackgroundCoderSlotForDispatch,
	bindBackgroundCoderReservationForDispatch,
	releaseBackgroundCoderReservationForDispatch,
	maintainBackgroundDelegationsForDispatch,
	resetStandardWorktreeIsolationState,
	PLAN_CRITIC_TASK_SIGNALS,
	PLAN_CRITIC_GATE_INTENT_SIGNALS,
	taskIsExplicitPlanCriticGate,
	extractPlanCriticVerdict,
	extractPlanTaskId,
	forceRecordPlanCriticApproval,
	beforePrFeedbackScopeConsume: undefined as (() => Promise<void>) | undefined,
	get provisionWorktree() {
		return _wtiInternals.provisionWorktree;
	},
	set provisionWorktree(v: typeof _wtiInternals.provisionWorktree) {
		_wtiInternals.provisionWorktree = v;
	},
	get removeWorktree() {
		return _wtiInternals.removeWorktree;
	},
	set removeWorktree(v: typeof _wtiInternals.removeWorktree) {
		_wtiInternals.removeWorktree = v;
	},
	get attemptMergeBackFromDirty() {
		return _wtiInternals.attemptMergeBackFromDirty;
	},
	set attemptMergeBackFromDirty(v: typeof _wtiInternals.attemptMergeBackFromDirty,) {
		_wtiInternals.attemptMergeBackFromDirty = v;
	},
	get postMergeCleanup() {
		return _wtiInternals.postMergeCleanup;
	},
	set postMergeCleanup(v: typeof _wtiInternals.postMergeCleanup) {
		_wtiInternals.postMergeCleanup = v;
	},
	get preserveBackgroundWorktreeOwnershipForCallId() {
		return _wtiInternals.preserveBackgroundWorktreeOwnershipForCallId;
	},
	set preserveBackgroundWorktreeOwnershipForCallId(v: typeof _wtiInternals.preserveBackgroundWorktreeOwnershipForCallId,) {
		_wtiInternals.preserveBackgroundWorktreeOwnershipForCallId = v;
	},
};

/**
 * Why a foreground Stage B settlement was dropped (issue #2817). The drop
 * decision itself is correct fail-closed fencing (AGENTS.md invariant 9); the
 * reason class exists so the drop is never silent — each class maps to an
 * operator-readable summary and, for `rejection_persist_failed`, a distinct
 * remedy (that leg persists a REJECTED verdict, not a clean one).
 */
type StageBSettlementDropReason =
	| 'unbound'
	| 'route_blocked'
	| 'route_capacity'
	| 'route_read_fault'
	| 'evidence_rejected'
	| 'rejection_persist_failed';

/** Human-readable drop-class summary reused by the aggregated host-log line. */
const STAGE_B_SETTLEMENT_DROP_REASONS: Record<
	StageBSettlementDropReason,
	string
> = {
	unbound:
		'unbound launch generation (the dispatch-generation binding is process-local and was lost)',
	route_blocked: 'review route receipt enforcement blocked the settlement',
	route_capacity: 'route evidence capacity exceeded',
	route_read_fault:
		'the route receipt read faulted non-ENOENT for this task (isolated drop; sibling tasks still settle)',
	evidence_rejected:
		'gate evidence recording rejected the settlement (generation fencing)',
	rejection_persist_failed: 'the rejection verdict could not be persisted',
};

/**
 * Issue #3032: a Stage B settlement admits tasks by the session's in-memory
 * workflow view while the dispatch side reads the durable evidence, so a
 * durable-only writer can wedge every later verdict silently. The COVERED
 * writers: recover_rework_task (rework_required views) and the idle-start
 * recoveries — recover_stage_a_task / stage-a-repair from idle, or a
 * mechanical Stage A write landing on another session's map — whose views
 * are absent, rework_required, or rank below the durable eligible state.
 * Recovery from a BLOCKED in-memory view (recover_stage_a_task /
 * stage-a-repair also accept blocked starts) is covered WRITER-SIDE by issue
 * #3043: both writers refresh the recovering/invoking session's view in
 * the same call (see workflow/session-view.ts; the /swarm recover
 * skip-outcome branch verifies durable via one bounded re-read), so this
 * consumer-side guard
 * keeps refusing to overwrite it — an at-or-above view in a session that did
 * NOT run the recovery (cross-session divergence) is still never repaired
 * here and needs a fresh session or a re-run of the recovery in that
 * session. A stale view is repairable when it is absent, rework_required
 * (WORKFLOW_STATE_RANK is a plan-vs-evidence PRECEDENCE order, not a
 * workflow progress order — rework_required ranks ABOVE the Stage B
 * eligible states even though rework_required -> pre_check_passed is
 * forward progress), or ranks below the durable eligible state (idle /
 * coder_delegated always, and pre_check_passed when the durable state is
 * reviewer_run). An at-or-above view (tests_run / blocked / closed /
 * complete) is never overwritten: completion permissively admits only
 * tests_run / complete (blocked and closed are terminal), a tests_run-ahead
 * view needs its missing non-Stage B gate rather than a reviewer/
 * test_engineer re-run, and a blocked view over eligible durable evidence
 * without a writer-side refresh is the cross-session residual above.
 */
function isRepairableStageBView(
	existingView: TaskWorkflowState | undefined,
	durableEligibleState: 'pre_check_passed' | 'reviewer_run',
): boolean {
	return (
		existingView === undefined ||
		existingView === 'rework_required' ||
		compareTaskWorkflowStateRank(durableEligibleState, existingView) > 0
	);
}

/**
 * Queue the session-visible advisory for one dropped Stage B settlement and
 * record the task on the per-invocation collector so the host-log warning can
 * be aggregated (one stderr line per drop class per settlement invocation —
 * issue #2817's noise posture). The advisory itself stays per task: each
 * wedged task needs its own named recovery cue, and pushAdvisory's dedupe key
 * collapses within-turn repeats.
 */
function warnStageBSettlementDropped(
	session: AgentSessionState,
	params: {
		taskId: string;
		agent: string;
		callID: string;
		reasonClass: StageBSettlementDropReason;
		detail: string;
		drops: Map<StageBSettlementDropReason, string[]>;
	},
): void {
	const { taskId, agent, reasonClass, drops } = params;
	const restartNote =
		reasonClass === 'unbound'
			? ' The dispatch-generation binding is process-local and was lost — a plugin reload or host restart between dispatch and settlement is the usual cause; no durable binding was found for this dispatch, so it cannot be reconstructed.'
			: '';
	// The dedupe token leads the message by advisory-queue convention (#1976):
	// pushAdvisory's keyed dedupe matches on key-presence in queued messages.
	// The closing bracket terminates the key so a prefix task id (1.1 vs 1.10)
	// can never substring-match another task's queued message.
	const dedupeToken = `[stageb-settlement-drop:${reasonClass}:${taskId}]`;
	// Control-char hygiene (same policy as sanitizeDenialText): callID is
	// host-supplied and detail embeds internal error text; neither may forge
	// multi-line advisory content or drive terminal escape sequences.
	const safeCallID = sanitizeDenialText(params.callID);
	const safeDetail = sanitizeDenialText(params.detail);
	const message =
		reasonClass === 'rejection_persist_failed'
			? `${dedupeToken} STAGE B SETTLEMENT DROPPED: ${agent} task ${taskId} from call ${safeCallID}: ${safeDetail}. ` +
				`The rejection verdict was not persisted (fail-closed); the task stays at its current state. ` +
				`Remedy: inspect .swarm/ evidence storage for this task and retry the rejection transition (the verdict need not be re-earned).`
			: `${dedupeToken} STAGE B SETTLEMENT DROPPED: ${agent} task ${taskId} from call ${safeCallID}: ${safeDetail}.${restartNote} ` +
				`The clean verdict was not recorded (fail-closed); the task stays at its current state. ` +
				`Remedy: re-dispatch the ${agent} gate for task ${taskId}.`;
	pushAdvisory(session, message, {
		dedupeKey: dedupeToken,
	});
	const tasks = drops.get(reasonClass) ?? [];
	tasks.push(taskId);
	drops.set(reasonClass, tasks);
}

/** Emit one ungated host-log line per drop class per settlement invocation. */
function flushStageBSettlementDropWarnings(
	drops: Map<StageBSettlementDropReason, string[]>,
): void {
	for (const [reasonClass, taskIds] of drops) {
		if (taskIds.length === 0) continue;
		// Bound the joined list so a pathological many-task drop cannot produce
		// an arbitrarily long host-log line.
		const listed = taskIds.slice(0, 10).join(', ');
		const overflow =
			taskIds.length > 10 ? ` (+${taskIds.length - 10} more)` : '';
		logger.criticalWarn(
			`[delegation-gate] Stage B settlement dropped for task(s) ${listed}${overflow}: ${STAGE_B_SETTLEMENT_DROP_REASONS[reasonClass]}. See session advisories for per-task remedies.`,
		);
	}
	drops.clear();
}

/**
 * #3516 item 7 (AC10): is this receipt-read fault the ENOENT class (absence —
 * degrade to the ordinary fail-closed no-receipt decision) rather than a
 * genuine read fault (ENOTDIR/EACCES/corruption — drop THIS task with
 * route_read_fault and let sibling tasks settle)?
 */
function isEnoentLikeRouteReadFault(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (code === 'ENOENT') return true;
	return error instanceof Error && error.message.includes('ENOENT');
}

/**
 * #3502 review (PRR-001) / #3516 item 1: the TASK_GATE block re-reads the
 * PR-review re-entry binding context OUTSIDE the routing try/catch. Two fault
 * classes must be told apart here:
 *
 *  - DELIBERATE fail-closed corruption refusals from the persistence layer
 *    (`BLOCKED: … is not valid JSON` / `BLOCKED: … is invalid` —
 *    src/pr-review/persistence.ts) are RETHROWN. Swallowing them into `null`
 *    skipped the PR-review re-entry admission machinery entirely (the
 *    activePrReviewBinding block below), so a dispatch whose gate state was
 *    CORRUPT sailed past TASK_WORKFLOW_STAGE_A_REQUIRED and flipped task
 *    attribution to session fallback — the exact authorization the refusal
 *    exists to withhold.
 *
 *  - Genuine fs faults (ENOENT/ENOTDIR/EACCES/EISDIR on a broken or locked
 *    `.swarm`) degrade locally to `null` — the same "no binding context"
 *    value the ENOENT path returns — so the dispatch-time gates still run
 *    (equal-or-tighter than the pre-#3380 skip) and the raw host-path error
 *    never reaches the model-visible rejection surface (PRR-019).
 *
 * Site trade (#3516 item 1, per-site): both call sites below (the
 * activePrReviewBinding read before resolveEvidenceTaskId, and the
 * post-reservation re-read guarding the STAGE_A_REQUIRED refusal) sit in the
 * fail-closed TASK_GATE chain, where the rethrow surfaces as a typed
 * gate refusal rather than a raw crash.
 *
 * The degraded warn is operator-visible (criticalWarn), bounded, and
 * redacted — never the raw unbounded error.message (#3516 item 11 / AC14).
 * Routed through `_internals.readPrReviewReentryBindingContextSafe` so tests
 * can drive sequenced read faults through the real wrapper.
 */
async function readPrReviewReentryBindingContextSafe(
	directory: string,
	sessionId: string,
): Promise<Awaited<ReturnType<typeof readPrReviewReentryBindingContext>>> {
	try {
		return await _internals.readPrReviewReentryBindingContextInner(
			directory,
			sessionId,
		);
	} catch (error) {
		// Bounded + redacted form of the raw error text (#3516 item 11): the
		// derivation lives in boundedRedactedErrorDetail so this wrapper body
		// never interpolates raw error text and stays formatting-stable.
		const detail = boundedRedactedErrorDetail(error);
		// Note: the prefix check runs on the coerced form, so a non-Error
		// throw whose String() starts with BLOCKED: also rethrows (fail-closed).
		if (detail.startsWith('BLOCKED:')) {
			// Deliberate corruption refusal — fail closed (see doc above).
			throw error;
		}
		logger.criticalWarn(
			`[delegation-gate] PR-review re-entry binding context unreadable (session ${sanitizeDenialText(sessionId).slice(0, 64)}): ${sanitizeDenialText(detail)}. Routing-surface fs fault degrades locally to no-binding; dispatch-time gates still run (#3380).`,
		);
		return null;
	}
}

/**
 * #3516 item 11 / AC14: the single bounded, home-path-redacted form the
 * wrapper uses for raw error text. Keeping the derivation in one helper
 * means no caller interpolates error.message unredacted or unbounded, and
 * the wrapper body itself stays free of raw error interpolation.
 */
function boundedRedactedErrorDetail(error: unknown): string {
	return redactEmbeddedPaths(
		error instanceof Error ? error.message : String(error),
	).slice(0, 200);
}

/**
 * Issue #4233 (B2, v1 hosts only): the exact host-rendered v1 Task error
 * envelope — `<task id state="error">`, an optional summary, exactly one
 * `<task_error>` element and nothing else. Element bodies may not contain
 * `<`, so text nested inside a `<task_result>` (model-authored) can never
 * match. This is deliberately NOT `parseTaskEnvelope`'s unanchored
 * first-match extraction.
 */
const FOREGROUND_HOST_TASK_ERROR_ENVELOPE_RE =
	/^\s*<task\s+id="[^"<>]+"\s+state="error"\s*>\s*(?:<summary>[^<]*<\/summary>\s*)?<task_error>([^<]*)<\/task_error>\s*<\/task>\s*$/;

/**
 * Issue #4233 (B2): true only when a foreground coder Task ended in the host's
 * own error envelope whose `<task_error>` text is a classified
 * provider/network transient (`isInfraTransientProviderError`).
 */
export function isForegroundHostInfraTaskError(output: unknown): boolean {
	if (output === null || typeof output !== 'object') return false;
	const { state, output: text } = output as {
		state?: unknown;
		output?: unknown;
	};
	if (state !== 'error' || typeof text !== 'string') return false;
	const match = FOREGROUND_HOST_TASK_ERROR_ENVELOPE_RE.exec(text);
	const errorText = match?.[1]?.trim() ?? '';
	return errorText.length > 0 && isInfraTransientProviderError(errorText);
}

/**
 * #4200 / issue #4233 (R10-2): the one CODER_SETTLEMENT_ALREADY_SETTLED
 * template, shared by the settle-failure catch (lead "failed to settle (...),
 * but", empty middle) and the accepted ack-only replay.
 */
export function buildAlreadySettledAdvisory(args: {
	taskId: string | null;
	callID: string;
	lead: string;
	middle: string;
	detail: string;
	replaced: boolean;
}): string {
	return `CODER_SETTLEMENT_ALREADY_SETTLED: task ${args.taskId} dispatch ${args.callID} ${args.lead} ${args.detail}, so ${args.middle}nothing is fenced for this dispatch. If it was reclaimed as stale or recovered before it completed, changes the coder made after that ${args.replaced ? "may be attributed to the task's new dispatch, or to nothing," : 'are not attributed to the task'} and a worktree lane's checkout may already be removed: review the working tree before continuing.`;
}

/**
 * Creates the experimental.chat.messages.transform hook for delegation gating.
 * Inspects coder delegations and warns when tasks are oversized or batched.
 *
 * PR 3922: `options.subagentDialect` carries THIS setup's resolved v2 subagent
 * dialect (resolved once from the host version in src/host/v2/setup.ts and
 * threaded through the shared init core). The optional param defaults to the
 * legacy dialect so every existing caller — and the pure-v1 entry, which
 * explicitly selects legacy — compiles unchanged and keeps foreground
 * semantics; there is no per-directory registry consulted here anymore.
 */
export function createDelegationGateHook(
	config: PluginConfig,
	directory: string,
	registeredAgents?: Record<string, { model?: unknown; mode?: unknown }>,
	options?: {
		subagentDialect?: V2SubagentDialect;
		backgroundSubagentsEnabled?: boolean;
		/**
		 * OpenCode v2 uses the adapter's host error provenance. Direct legacy
		 * callers retain the v1 foreground envelope contract.
		 */
		hostIsV2?: boolean;
	},
): {
	messagesTransform: (
		input: Record<string, never>,
		output: { messages?: MessageWithParts[] },
	) => Promise<void>;
	toolBefore: (
		input: {
			tool: string;
			sessionID: string;
			callID: string;
		},
		output: { args: unknown },
	) => Promise<void>;
	toolAfter: (
		input: {
			tool: string;
			sessionID: string;
			callID: string;
			args?: Record<string, unknown>;
		},
		output: unknown,
	) => Promise<void>;
	taskMetadata: (input: {
		callID: string;
		parentSessionID: string;
		childSessionID: string;
	}) => Promise<void>;
	sessionEnded: (sessionID: string, includeOwnedChildren?: boolean) => void;
	backgroundCompletionClaimed: (record: BackgroundDelegationRecord) => void;
	abortDeniedSettlementForCall: (
		callID: string,
		sessionID?: string,
	) => Promise<void>;
} {
	// Initialize durable worktree merge-back status before any coders dispatch
	initDurableStatusPath(directory);

	const enabled =
		(config.hooks as Record<string, unknown> | undefined)?.delegation_gate !==
		false;
	const delegationMaxChars =
		((config.hooks as Record<string, unknown> | undefined)
			?.delegation_max_chars as number | undefined) ?? 4000;

	// Plugin initialization supplies the same effective flag to the gate and
	// observer. Direct callers keep the config flag as their default.
	// PR 3922: the v2 host mode is the captured, immutable per-setup dialect
	// (bound once from the host version), not a per-directory registry read —
	// unknown/omitted values stay legacy (foreground semantics).
	const nativeV2AsyncSubagents = options?.subagentDialect === 'native-2.3';
	const backgroundSubagentsEnabled =
		options?.backgroundSubagentsEnabled ??
		config.hooks?.background_subagents === true;
	const v2Host = options?.hostIsV2 === true;
	const backgroundPendingTimeoutMs =
		(((config.hooks as Record<string, unknown> | undefined)
			?.background_pending_timeout_minutes as number | undefined) ?? 30) *
		60_000;
	const MAX_PENDING_CODER_CHANGE_CONTEXTS = 128;
	const coderTaskChangeContextByCallID = new Map<
		string,
		BackgroundTaskChangeContext
	>();
	// r13 repair (audit P0-2): the authoritative plan baseline for a plan
	// critic-gate dispatch, captured in toolBefore — BEFORE the critic child
	// starts. The after-hook (which builds the durable background record)
	// consumes this baseline instead of re-reading plan.json, so the hash on
	// the record provably describes the plan that existed before the child
	// could have received anything else. Fail-closed bounded map: silent FIFO
	// eviction would drop a binding and silently wedge the async approval;
	// a loud capacity error rejects the dispatch instead (sibling pattern:
	// begunCoderSettlementsByCallID / PRR-002).
	interface PlanCriticDispatchBaseline {
		parentSessionId: string;
		planId: string;
		planStructureHash: string;
		promptContentDigest: string | null;
		capturedAt: number;
	}
	const MAX_PLAN_CRITIC_DISPATCH_BASELINES = 64;
	const planCriticDispatchBaselinesByCallID = new Map<
		string,
		PlanCriticDispatchBaseline
	>();
	const capturePlanCriticDispatchBaseline = (
		callID: string,
		baseline: PlanCriticDispatchBaseline,
	): void => {
		if (
			!planCriticDispatchBaselinesByCallID.has(callID) &&
			planCriticDispatchBaselinesByCallID.size >=
				MAX_PLAN_CRITIC_DISPATCH_BASELINES
		) {
			throw new Error(
				`PLAN_CRITIC_BASELINE_CAPACITY: refusing plan-critic dispatch because ${MAX_PLAN_CRITIC_DISPATCH_BASELINES} live dispatch baselines are already tracked`,
			);
		}
		planCriticDispatchBaselinesByCallID.set(callID, baseline);
	};
	// Issue #2214: callID → the settlement this dispatch durably began. Used by
	// (a) the toolBefore denial rollback when a LATER fail-closed hook rejects
	// the Task call after the delegation gate already wrote the DISPATCHED WAL
	// (no toolAfter will ever fire for a denied call), and (b) the toolAfter
	// coder evidence block when resolveEvidenceTaskId cannot recover the task
	// id the toolBefore scope preflight resolved. FIFO-capped like its siblings.
	const begunCoderSettlementsByCallID = new Map<
		string,
		{ taskId: string | null; transitionId: string; hadWorktree: boolean }
	>();
	const rememberBegunCoderSettlement = (
		callID: string,
		taskId: string | null,
		transitionId: string,
		hadWorktree: boolean,
	): void => {
		if (
			!begunCoderSettlementsByCallID.has(callID) &&
			begunCoderSettlementsByCallID.size >= MAX_PENDING_CODER_CHANGE_CONTEXTS
		) {
			// Fail closed like the sibling callID maps (PRR-002): silent FIFO
			// eviction here would drop a denial-rollback entry and could
			// re-introduce the #2214 DISPATCHED wedge under load.
			throw new Error(
				`BEGUN_SETTLEMENT_CONTEXT_CAPACITY: refusing coder dispatch because ${MAX_PENDING_CODER_CHANGE_CONTEXTS} live begun settlements are already tracked`,
			);
		}
		begunCoderSettlementsByCallID.set(callID, {
			taskId,
			transitionId,
			hadWorktree,
		});
	};
	const backgroundCoderReservationByCallID = new Map<
		string,
		BackgroundCoderReservation
	>();
	const coderObservedFilesByCallID = new Map<string, string[] | null>();
	const stageBDispatchGenerationsByCallID = new Map<
		string,
		Map<string, number>
	>();
	const gateDispatchPrimaryTaskByCallID = new Map<string, string | null>();

	interface StageBDispatchContext {
		taskIds: Set<string>;
		expectedVerdictKind: 'REVIEWED' | 'TESTED';
		standalonePrReviewReentry?: boolean;
	}
	const stageBDispatchContextByCallID = new Map<
		string,
		StageBDispatchContext
	>();
	/** Versioned route receipts and the exact slot bound to each Task call. */
	const reviewRouteByTaskKey = new Map<string, ReviewRouteRecord>();
	/** #3516 item 13: the callID that last wrote each remembered route record. */
	const reviewRouteWriterCallIdByTaskKey = new Map<string, string>();
	const stageBRouteSlotByCallID = new Map<
		string,
		Map<string, ReviewRouteEvidence>
	>();
	const reviewRouteTaskKey = (sessionId: string, taskId: string): string =>
		`${sessionId}\u0000${taskId}`;
	const MAX_REVIEW_ROUTE_RECORDS = 128;
	/**
	 * #3502 + #3516 item 13: remember a route record for a task key, stamped
	 * with the WRITING callID. Kind-monotonicity closes the sibling-clobber
	 * window: a PENDING or router-error record from callID X must NOT
	 * overwrite an existing FULL `review_route_receipt` written by a
	 * DIFFERENT callID — a concurrent dispatch's live route would otherwise
	 * be dropped by a sibling whose own persist never landed (the old
	 * task-scoped forget was removed for exactly this reason: it was dead at
	 * its only call site — the failed dispatch never remembered a record, so
	 * the slot's record belonged to a PRIOR dispatch). Same-callID overwrites
	 * proceed (pending→full, full→router-error after a routing failure,
	 * retry rewrites).
	 */
	const rememberReviewRoute = (
		key: string,
		route: ReviewRouteRecord,
		writerCallID: string,
	): void => {
		const existingKind = reviewRouteByTaskKey.get(key)?.kind;
		const existingWriter = reviewRouteWriterCallIdByTaskKey.get(key);
		if (
			route.kind !== 'review_route_receipt' &&
			existingKind === 'review_route_receipt' &&
			existingWriter !== undefined &&
			existingWriter !== writerCallID
		) {
			return;
		}
		// Route records are needed across sibling Task completions, but must not
		// grow with the lifetime of the hook. Refreshing an existing key keeps the
		// most recent receipt at the hot end of the bounded FIFO.
		reviewRouteByTaskKey.delete(key);
		reviewRouteByTaskKey.set(key, route);
		reviewRouteWriterCallIdByTaskKey.delete(key);
		reviewRouteWriterCallIdByTaskKey.set(key, writerCallID);
		while (reviewRouteByTaskKey.size > MAX_REVIEW_ROUTE_RECORDS) {
			const oldest = reviewRouteByTaskKey.keys().next().value as
				| string
				| undefined;
			if (!oldest) break;
			reviewRouteByTaskKey.delete(oldest);
			reviewRouteWriterCallIdByTaskKey.delete(oldest);
		}
	};
	const clearReviewRouteStateForSession = (sessionId: string): void => {
		const prefix = `${sessionId}\u0000`;
		for (const key of reviewRouteByTaskKey.keys()) {
			if (key.startsWith(prefix)) {
				reviewRouteByTaskKey.delete(key);
				reviewRouteWriterCallIdByTaskKey.delete(key);
			}
		}
	};
	/**
	 * #3502 review (PRR-007), reworked #3509/#3516: settlement-side gate backed
	 * by the process-local route-invalidation registry — did THIS dispatch's
	 * routing fault before its pending receipt persisted? When true, a prior
	 * (possibly fail-open router-error) receipt on disk must not authorize the
	 * attempt; the settlement drops it. The whole-call fault marker blocks
	 * EVERY verdict task of the call and is removed only by whole-call
	 * retirement (settlement loop end / terminal cleanup / the background
	 * observer's confirmed commit); per-task keys consume per matched key.
	 * Exposed via _internals.routeInvalidationProbe for tests.
	 */
	const isRouteBlockedForSettlement = (
		callID: string,
		sessionId: string,
		taskId: string,
	): boolean =>
		isRouteBlockedForSettlementInRegistry(directory, callID, sessionId, taskId);
	// #3502 review (PRR-007): expose THIS hook instance's settlement-side
	// invalidation gate to tests (the maps are per-hook-instance closures).
	_internals.routeInvalidationProbe = isRouteBlockedForSettlement;
	const bindReviewRouteSlots = (
		callID: string,
		sessionId: string,
		role: 'reviewer' | 'test_engineer',
		taskIds: Iterable<string>,
	): void => {
		const bindings = new Map<string, ReviewRouteEvidence>();
		const session = swarmState.agentSessions.get(sessionId);
		for (const taskId of taskIds) {
			const route = reviewRouteByTaskKey.get(
				reviewRouteTaskKey(sessionId, taskId),
			);
			if (!route || route.kind !== 'review_route_receipt') continue;
			const identities =
				role === 'reviewer'
					? route.identities.reviewers
					: route.identities.testEngineers;
			const slots =
				role === 'reviewer'
					? (route.slots?.reviewers ?? identities)
					: (route.slots?.testEngineers ?? identities);
			if (slots.length === 0 || identities.length !== slots.length) continue;
			const prior = stageBRouteSlotByCallID.get(callID)?.get(taskId);
			const settled = session
				? getStageBRouteEvidence(session, taskId).find(
						(entry) =>
							entry.role === role &&
							entry.sessionId === sessionId &&
							entry.taskId === taskId &&
							entry.callId === callID &&
							entry.generation ===
								stageBDispatchGenerationsByCallID.get(callID)?.get(taskId),
					)
				: undefined;
			const existing = prior ?? settled;
			// Slot allocation is based on the durable completions plus live
			// reservations, rather than a monotonically increasing counter. A
			// failed or malformed dispatch releases its live reservation during
			// toolAfter, so a retry can reclaim the same slot (F-001).
			const occupiedSlots = new Set<string>();
			for (const entry of session
				? getStageBRouteEvidence(session, taskId)
				: []) {
				if (entry.role === role && entry.slotId)
					occupiedSlots.add(entry.slotId);
			}
			for (const [otherCallId, otherBindings] of stageBRouteSlotByCallID) {
				if (otherCallId === callID) continue;
				const other = otherBindings.get(taskId);
				if (
					other?.role === role &&
					other.sessionId === sessionId &&
					other.taskId === taskId &&
					other.slotId
				) {
					occupiedSlots.add(other.slotId);
				}
			}
			let slotIndex = existing
				? slots.indexOf(existing.slotId ?? '')
				: slots.findIndex((slotId) => !occupiedSlots.has(slotId));
			// Stage-B re-dispatch slot reclamation (the reviewer_run wedge
			// class — see the twin comment in resolveBackgroundStageBRoute):
			// when every slot of this role is occupied by a DIFFERENT dispatch,
			// those occupants are obsolete attempts of the same gate cycle
			// (an unsettled settlement that never advanced the workflow, or a
			// pre-rotation generation). The fresh re-dispatch replaces the
			// obsolete binding's slot instead of allocating nothing — otherwise
			// the settlement later drops it with ROUTE_RECEIPT_DISPATCH_REQUIRED
			// and the wedge can never clear. Identity count stays exact.
			if (!existing && slotIndex < 0) {
				for (const entry of session
					? getStageBRouteEvidence(session, taskId)
					: []) {
					if (entry.role !== role || !entry.slotId) continue;
					if (!identities.includes(entry.identity)) continue;
					const candidateIndex = slots.indexOf(entry.slotId);
					if (candidateIndex >= 0 && candidateIndex < slots.length) {
						slotIndex = candidateIndex;
						break;
					}
				}
			}
			if (slotIndex < 0 || slotIndex >= slots.length) continue;
			const slotId = slots[slotIndex];
			bindings.set(taskId, {
				role,
				identity: identities[slotIndex],
				sessionId,
				taskId,
				slotId,
				callId: callID,
				...(existing?.childSessionId
					? { childSessionId: existing.childSessionId }
					: {}),
				generation: stageBDispatchGenerationsByCallID.get(callID)?.get(taskId),
			});
		}
		if (bindings.size > 0) stageBRouteSlotByCallID.set(callID, bindings);
	};
	const publishedScopeBindingsByCallID = new Map<
		string,
		Array<{ directory: string; binding: PreparedCoderScope['binding'] }>
	>();
	const publishScopeBinding = async (
		callID: string,
		bindingDirectory: string,
		binding: PreparedCoderScope['binding'],
	): Promise<void> => {
		const published = await persistAndRegisterScopeBinding(
			bindingDirectory,
			binding,
		);
		if (!published.ok) {
			throw new Error(`${published.code}: ${published.message}`);
		}
		const entries = publishedScopeBindingsByCallID.get(callID) ?? [];
		entries.push({ directory: bindingDirectory, binding });
		publishedScopeBindingsByCallID.delete(callID);
		publishedScopeBindingsByCallID.set(callID, entries);
		while (publishedScopeBindingsByCallID.size > MAX_PENDING_SCOPE_BINDINGS) {
			const oldest = publishedScopeBindingsByCallID.keys().next().value;
			if (oldest === undefined) break;
			const evicted = publishedScopeBindingsByCallID.get(oldest) ?? [];
			publishedScopeBindingsByCallID.delete(oldest);
			for (const entry of evicted) {
				clearScopeBindingFromDisk({
					directory: entry.directory,
					binding: entry.binding,
				});
				clearExactScopeBinding(entry.binding);
			}
		}
	};
	const clearPublishedScopeBindings = (callID: string): void => {
		const entries = publishedScopeBindingsByCallID.get(callID) ?? [];
		if (process.env.SWARM_SCOPE_REVOKE_TRACE === '1') {
			for (const entry of entries) {
				if (entry.binding.activation !== 'active') continue;
				process.stderr.write(
					'[SWARM_SCOPE_REVOKE_TRACE] ' +
						JSON.stringify({
							at: new Date().toISOString(),
							origin: 'clearPublishedScopeBindings',
							callID,
							sessionID: entry.binding.ownerSessionId,
							worktree: entry.directory !== directory,
							leaseAgeMs: Date.now() - entry.binding.leaseStartedAt,
							remainingTtlMs: entry.binding.expiresAt - Date.now(),
							stack: new Error().stack
								?.split('\n')
								.slice(2, 6)
								.map((x) => x.trim()),
						}) +
						'\n',
				);
			}
		}
		publishedScopeBindingsByCallID.delete(callID);
		for (const entry of entries) {
			clearScopeBindingFromDisk({
				directory: entry.directory,
				binding: entry.binding,
			});
			clearExactScopeBinding(entry.binding);
		}
	};
	// #3403 (AC2, review round 3): overlapping taskMetadata attempts for ONE
	// child are serialized. Each attempt captures `previousParent` and writes
	// lineage before awaiting its durable claim; without serialization a later
	// attempt captured the earlier attempt's in-flight write as its previous
	// parent, so when both claims failed the rollback re-committed the failed
	// lineage (half-applied activation). Serialized, every attempt captures the
	// state the previous attempt rolled back to. Chains are per hook instance
	// and removed as soon as the child's tail settles (bounded).
	const taskMetadataChainByChild = new Map<string, Promise<void>>();
	const taskMetadata = (input: {
		callID: string;
		parentSessionID: string;
		childSessionID: string;
	}): Promise<void> => {
		const key = input.childSessionID;
		const prior = taskMetadataChainByChild.get(key) ?? Promise.resolve();
		const run = prior.then(() => taskMetadataAttempt(input));
		const settled = run.then(
			() => undefined,
			() => undefined,
		);
		taskMetadataChainByChild.set(key, settled);
		void settled.then(() => {
			if (taskMetadataChainByChild.get(key) === settled) {
				taskMetadataChainByChild.delete(key);
			}
		});
		return run;
	};
	const taskMetadataAttempt = async (input: {
		callID: string;
		parentSessionID: string;
		childSessionID: string;
	}): Promise<void> => {
		// #3403 (trust model, PRR-009): field-by-field authority for this
		// handler —
		//   HOST-TYPED: `parentSessionID` (the host's `part.sessionID`; never
		//   tool-controlled), `callID` (the host's Task part id), and the
		//   dispatch `directory` (plugin-resolved project root).
		//   TOOL-EMITTED: `childSessionID`. On v1 hosts it arrives in the Task
		//   part's tool-emitted `state.metadata` (the documented design choice,
		//   src/index.ts taskMetadata wiring); on v2 hosts the event pump
		//   synthesizes the same v1 shape from host progress metadata
		//   (#3401, src/host/v2/events.ts), gated on the tracked tool name so a
		//   non-subagent tool cannot masquerade.
		//   WHAT A TOOL-EMITTED CHILD ID CAN CAUSE: while a live `pending_child`
		//   generation exists for the exact (parentSessionID, callID) pair, the
		//   named session wins the durable claim — `ensureAgentSession` below
		//   creates or OVERWRITES that session's identity (agentName → 'coder',
		//   PRM ladder reset, currentTaskId/declaredCoderScope stamped from the
		//   architect's declaration). The correlation key is the fence: an id
		//   that names no live pending generation gets SCOPE_NOT_DECLARED and
		//   CLAIMS NO SCOPE BINDING AND MUTATES NO SESSION IDENTITY. It is NOT
		//   inert, though: the #3036 lineage write above records the TOOL-EMITTED
		//   child against the HOST-TYPED parent and is kept on that benign path
		//   by design. That lineage grants the child knowledge_receipt filing
		//   authority for the parent's stamps (src/tools/knowledge-receipt.ts),
		//   so a tool-emitted child id CAN widen that authority. Every other
		//   claim failure (SCOPE_BINDING_ALREADY_CLAIMED, SCOPE_BINDING_AMBIGUOUS,
		//   SCOPE_BINDING_EXPIRED, persistence and store-overload codes) and a
		//   thrown claim roll that write back. This is the documented v1 host
		//   contract; the model is stated here so the next reviewer need not
		//   re-derive it. Changing it is a product decision, not a bug fix.
		//
		// Issue #3036: record the host-observed dispatch pair BEFORE any early
		// return below — reviewer/test-engineer children return at the
		// SCOPE_NOT_DECLARED guard and never reach ensureAgentSession, yet their
		// knowledge_receipt filings still need the lineage to authorize against
		// the architect-stamped membership. The parent id here is the host's
		// `part.sessionID`, never tool-controlled metadata.
		//
		// #3403 (PRR-006): the write is generation-stamped so a FAILED claim can
		// roll exactly this write back (see the failure branch below) — no
		// half-applied activation (lineage committed while the route/full-auto
		// bindings stay permanently skipped) survives the throw, and the
		// pre-existing lineage (if any) is restored rather than deleted.
		const previousParent = resolveDispatchParent(input.childSessionID);
		const lineageWriteGeneration = writeDispatchParentEntry(
			input.childSessionID,
			input.parentSessionID,
		);
		const bindRouteChildSession = (): void => {
			const routeBindings = stageBRouteSlotByCallID.get(input.callID);
			if (!routeBindings) return;
			for (const binding of routeBindings.values()) {
				binding.childSessionId = input.childSessionID;
			}
		};
		// A claim that THROWS (corrupt or unreadable scope artifacts surface as
		// exceptions) is a failed activation too: roll the lineage write back
		// before the exception propagates, so the throw path leaves no
		// half-applied state either (review round 3, AC2).
		const result = await _internals
			.claimScopeBindingForChildDurably({
				directory,
				parentSessionId: input.parentSessionID,
				childSessionId: input.childSessionID,
				dispatchCallId: input.callID,
			})
			.catch((error: unknown) => {
				restoreDispatchParentEntry(
					input.childSessionID,
					lineageWriteGeneration,
					previousParent,
				);
				throw error;
			});
		if (!result.ok) {
			if (result.code === 'SCOPE_NOT_DECLARED') {
				// Reviewer/test-engineer tasks do not own coder scope, but their
				// route tuple still needs the host-provided child identity.
				bindRouteChildSession();
				// #3401 (PR #3402 review PRR-002): the v2 activation path makes
				// exactly one claim attempt per dispatch (the host emits one
				// child-identity progress event), so a miss here strands the
				// dispatch's pending_child generation with no later retry. Log
				// the dispatch identity (debug-gated) so a recurrence of the
				// #3401 wedge is distinguishable from this designed non-coder
				// silent path.
				logger.log('scope claim: no pending generation for dispatch', {
					parentSessionId: input.parentSessionID,
					childSessionId: input.childSessionID,
					dispatchCallId: input.callID,
				});
				return;
			}
			// #3403: roll this attempt's lineage write back before surfacing the
			// failure. Generation-gated: a stale failure (a newer write for the same
			// child landed while this claim was in flight) no-ops and never clobbers
			// the newer entry, including the same-parent case.
			restoreDispatchParentEntry(
				input.childSessionID,
				lineageWriteGeneration,
				previousParent,
			);
			throw new Error(`${result.code}: ${result.message}`);
		}
		const { previous, claimed } = result.value;
		const entries = publishedScopeBindingsByCallID.get(input.callID) ?? [];
		for (const entry of entries) {
			if (
				entry.directory === directory &&
				entry.binding.bindingId === previous.bindingId &&
				entry.binding.generationId === previous.generationId
			) {
				entry.binding = claimed;
			}
		}
		const childSession = ensureAgentSession(
			input.childSessionID,
			'coder',
			directory,
		);
		// Issue #2134: a delegation start is a fresh coder run, so it starts from a
		// clean PRM escalation ladder.
		//
		// `agentSessions` entries are never removed when a delegated session ends —
		// `sessionEnded` below clears scope bindings only, and `endAgentSession` is
		// reached solely from `/swarm close` and the Lean Turbo runner. A coder
		// session that ended while `prmHardStopPending` was armed therefore left a
		// live DENY token in the map; if that sessionID was reused, the next
		// delegation's very FIRST tool call was denied with "Pattern escalation
		// maximum reached" — the symptom reported in #2134, surviving restarts
		// because it never depended on disk state at all.
		//
		// Guarded on the dispatch callID: `taskMetadata` is driven by
		// `message.part.updated`, which fires repeatedly for the same Task part
		// while the child runs. Resetting unconditionally would clear the ladder on
		// every update and disarm PRM for the whole delegation.
		if (childSession.prmDelegationCallId !== input.callID) {
			childSession.prmDelegationCallId = input.callID;
			resetPrmSessionState(childSession, input.childSessionID);
		}
		childSession.currentTaskId = claimed.taskId;
		childSession.declaredCoderScope = [...claimed.files];
		bindRouteChildSession();
	};
	const sessionEnded = (
		sessionID: string,
		includeOwnedChildren = false,
	): void => {
		if (!sessionID) return;
		if (process.env.SWARM_SCOPE_REVOKE_TRACE === '1') {
			const matching = [...publishedScopeBindingsByCallID.entries()]
				.filter(([, entries]) =>
					entries.some(
						(entry) =>
							entry.binding.ownerSessionId === sessionID ||
							(includeOwnedChildren &&
								entry.binding.parentOwnerSessionId === sessionID),
					),
				)
				.map(([callID]) => callID);
			process.stderr.write(
				'[SWARM_SCOPE_REVOKE_TRACE] ' +
					JSON.stringify({
						at: new Date().toISOString(),
						origin: 'sessionEnded',
						sessionID,
						includeOwnedChildren,
						matchingCallIDs: matching.slice(0, 8),
						stack: new Error().stack
							?.split('\n')
							.slice(2, 6)
							.map((x) => x.trim()),
					}) +
					'\n',
			);
		}
		clearReviewRouteStateForSession(sessionID);
		const removed = clearScopeBindings(
			(binding) =>
				binding.ownerSessionId === sessionID ||
				(includeOwnedChildren && binding.parentOwnerSessionId === sessionID),
		);
		for (const binding of removed) {
			clearScopeBindingFromDisk({
				directory: binding.workspaceIdentity,
				binding,
			});
		}
		if (
			removed.some(
				(binding) =>
					binding.ownerSessionId === sessionID &&
					binding.activation === 'active',
			)
		) {
			const endedSession = swarmState.agentSessions.get(sessionID);
			if (endedSession) {
				endedSession.currentTaskId = null;
				endedSession.declaredCoderScope = null;
			}
		}
		for (const [callID, entries] of publishedScopeBindingsByCallID) {
			const remaining = entries.filter(
				(entry) =>
					entry.binding.ownerSessionId !== sessionID &&
					(!includeOwnedChildren ||
						entry.binding.parentOwnerSessionId !== sessionID),
			);
			if (remaining.length === 0) publishedScopeBindingsByCallID.delete(callID);
			else if (remaining.length !== entries.length)
				publishedScopeBindingsByCallID.set(callID, remaining);
		}
	};
	const clearCoderTaskChangeContext = (callID: string): void => {
		coderTaskChangeContextByCallID.delete(callID);
		coderObservedFilesByCallID.delete(callID);
	};
	const rememberStageBDispatchGenerations = (
		callID: string,
		sessionID: string | undefined,
		generations: Map<string, number>,
	): void => {
		if (
			!stageBDispatchGenerationsByCallID.has(callID) &&
			stageBDispatchGenerationsByCallID.size >=
				MAX_PENDING_CODER_CHANGE_CONTEXTS
		) {
			throw new Error(
				`STAGE_B_CONTEXT_CAPACITY: refusing Stage B dispatch because ${MAX_PENDING_CODER_CHANGE_CONTEXTS} live generation bindings are already tracked`,
			);
		}
		stageBDispatchGenerationsByCallID.set(callID, generations);
		// #3502 review (PRR-011): a dispatch with NO bound tasks has nothing to
		// persist — the store returns false for an empty binding list, which is
		// indistinguishable from a genuine write failure and produced a false
		// "binding write FAILED" CRITICAL-WARN on every such dispatch. Drop
		// vacuously: there is no binding to lose, so drop-on-restart holds.
		if (generations.size === 0) {
			return;
		}
		// Issue #2829: durable twin of the in-memory binding. NON-FATAL by
		// design — the in-memory map remains the primary fence; the durable
		// record only ADDS post-restart reconstruction (which still feeds the
		// existing expectedGeneration fence, invariant 9). A transient fs
		// failure degrades to today's behavior (drop-on-restart) rather than
		// failing a working dispatch. Cost: one small JSON write + rename + a
		// one-directory prune; a ~50 ms elapsed-time TELEMETRY threshold logs
		// (debug-gated) when exceeded — it observes latency, it does not bound
		// it (AGENTS #1/#3/#10).
		const durableStart = Date.now();
		const persisted = _internals.recordStageBDispatchBindings(directory, {
			sessionID: sessionID ?? '',
			callID,
			bindings: [...generations.entries()].map(([taskId, generation]) => ({
				taskId,
				generation,
			})),
		});
		const durableElapsed = Date.now() - durableStart;
		// PR #2883 review finding: a lost durable twin silently degrades this
		// dispatch to drop-on-restart — an operator-visible loss, so the
		// FAILURE uses the always-emitted channel (logger.warn/log are
		// debug-gated; #2817 set the visibility precedent for Stage B state
		// loss). The elapsed-time telemetry stays debug-gated (it observes
		// latency, it does not bound it).
		if (!persisted) {
			logger.criticalWarn(
				`[delegation-gate] Stage B durable binding write FAILED for call ${callID} — restart recovery for this dispatch is unavailable until re-dispatch (non-fatal; in-memory fencing remains active)`,
			);
		} else if (durableElapsed > 50) {
			logger.log(
				`[delegation-gate] Stage B durable binding write for call ${callID}: persisted=true elapsedMs=${durableElapsed}`,
			);
		}
	};
	const releasePrelaunchBackgroundCoderReservation = async (
		callID: string,
	): Promise<void> => {
		const reservation = backgroundCoderReservationByCallID.get(callID);
		if (!reservation) return;
		const released =
			await _internals.releaseBackgroundCoderReservationForDispatch(directory, {
				...reservation,
				reason: 'recovered',
			});
		if (released) {
			backgroundCoderReservationByCallID.delete(callID);
			return;
		}
		logger.warn(
			`[delegation-gate] pre-launch background coder reservation ${reservation.reservationId} could not be released; later admission remains fail-closed`,
		);
	};
	const rememberCoderObservedFiles = (
		callID: string,
		observedFiles: string[] | null,
	): void => {
		if (
			!coderObservedFilesByCallID.has(callID) &&
			coderObservedFilesByCallID.size >= MAX_PENDING_CODER_CHANGE_CONTEXTS
		) {
			const oldest = coderObservedFilesByCallID.keys().next().value;
			if (oldest !== undefined) coderObservedFilesByCallID.delete(oldest);
		}
		coderObservedFilesByCallID.set(callID, observedFiles);
	};
	// Async (issue #2472 W7): the baseline capture uses the bounded async
	// snapshot twin so the dispatch path never blocks the host event loop on a
	// sync git spawn. Every caller awaits it, preserving the
	// capture-before-settlement ordering below.
	const rememberCoderTaskChangeContext = async (
		callID: string,
		declaredFiles: string[] | null,
		observationDirectory = directory,
		workflowGeneration?: number,
	): Promise<void> => {
		if (
			!coderTaskChangeContextByCallID.has(callID) &&
			coderTaskChangeContextByCallID.size >= MAX_PENDING_CODER_CHANGE_CONTEXTS
		) {
			throw new Error(
				`BACKGROUND_CODER_CONTEXT_CAPACITY: refusing coder dispatch because ${MAX_PENDING_CODER_CHANGE_CONTEXTS} live change baselines are already tracked`,
			);
		}
		coderTaskChangeContextByCallID.set(callID, {
			declaredFiles,
			baseline: await captureWorkspaceSnapshotAsync(observationDirectory),
			workflowGeneration,
		});
	};
	const beginForegroundCoderSettlementIfNeeded = async (
		input: { callID: string; sessionID: string },
		taskId: string,
		background: unknown,
		worktree?: BackgroundWorktreeDescriptor,
	): Promise<void> => {
		// The native 2.3 bridge uses background settlement, but it must NOT
		// silently lose the clean-baseline guarantee that this exact task had
		// before the protocol adaptation. Other explicitly opted-in v1 background
		// tasks retain their existing (separate) background admission policy.
		const nativeBackground =
			nativeV2AsyncSubagents &&
			backgroundSubagentsEnabled &&
			isBackgroundTrue(background);
		if (
			backgroundSubagentsEnabled &&
			isBackgroundTrue(background) &&
			!nativeBackground
		)
			return;
		const context = coderTaskChangeContextByCallID.get(input.callID);
		if (!context || context.workflowGeneration === undefined) {
			throw new Error(
				`CODER_SETTLEMENT_CONTEXT_MISSING: no durable baseline or generation for task ${taskId}`,
			);
		}
		// Issue #2214: a dirty launch baseline can never support mutation
		// attribution — changedFilesSinceSnapshotAsync fails closed for any
		// pre-existing uncommitted/untracked path. Enforce the clean-baseline
		// contract at dispatch time, BEFORE the coder runs and before the
		// settlement WAL is written, so the dispatch fails fast with an
		// actionable message instead of wedging the task at DISPATCHED after
		// the coder's work is done.
		const baselineDirtyFiles = Array.isArray(context.baseline.changedFiles)
			? context.baseline.changedFiles
			: [];
		if (baselineDirtyFiles.length > 0) {
			const sample = baselineDirtyFiles.slice(0, 5).join(', ');
			throw new Error(
				`CODER_SETTLEMENT_CLEAN_BASELINE_REQUIRED: ${String(baselineDirtyFiles.length)} uncommitted/untracked change(s) present at dispatch (${sample}${baselineDirtyFiles.length > 5 ? ', …' : ''}). ` +
					"Stop and ask the user to commit these changes or set them aside before a coder is dispatched; do not run git commands that move, revert or remove the user's changes yourself. " +
					'Exact-task settlement cannot attribute coder mutations from a dirty launch baseline. ' +
					'(.swarm/ plugin runtime state is excluded from this check automatically.) ' +
					`Task ${taskId} was not dispatched and no settlement state was created.`,
			);
		}
		await beginCoderSettlement({
			directory,
			taskId,
			transitionId: `coder:${input.callID}`,
			actor: input.sessionID,
			expectedGeneration: context.workflowGeneration,
			context,
			...(worktree ? { worktree } : {}),
		});
		rememberBegunCoderSettlement(
			input.callID,
			taskId,
			`coder:${input.callID}`,
			worktree !== undefined,
		);
	};
	const shouldRememberCoderTaskChangeContext = (
		_declaredFiles: string[] | null,
		_background: unknown,
	): boolean => true;
	const backgroundCompletionClaimed = (
		record: BackgroundDelegationRecord,
	): void => {
		const callID = record.callID;
		clearPublishedScopeBindings(callID);
		clearCoderTaskChangeContext(callID);
		begunCoderSettlementsByCallID.delete(callID);
		stageBDispatchGenerationsByCallID.delete(callID);
		deleteStageBDispatchBindings(directory, record.parentSessionId, callID);
		stageBRouteSlotByCallID.delete(callID);
		gateDispatchPrimaryTaskByCallID.delete(callID);
		stageBDispatchContextByCallID.delete(callID);
		planCriticDispatchBaselinesByCallID.delete(callID);
		deleteStoredInputArgs(callID);
	};

	if (!enabled) {
		return {
			messagesTransform: async (
				_input: Record<string, never>,
				_output: { messages?: MessageWithParts[] },
			): Promise<void> => {
				// No-op when delegation gate is disabled
			},
			toolBefore: async (input, output): Promise<void> => {
				const args = output.args as Record<string, unknown> | undefined;
				if (
					!isTaskToolId(input.tool) ||
					!args ||
					typeof args.subagent_type !== 'string' ||
					stripKnownSwarmPrefix(args.subagent_type) !== 'coder'
				)
					return;
				const prepared = await prepareCoderScope(directory, input, args);
				await publishScopeBinding(input.callID, directory, prepared.binding);
			},
			toolAfter: async (input, output): Promise<void> => {
				if (
					isTaskToolId(input.tool) &&
					outputLooksLikeBackgroundRunning(output)
				)
					return;
				clearPublishedScopeBindings(input.callID);
			},
			taskMetadata,
			sessionEnded,
			backgroundCompletionClaimed,
			// Disabled gate never begins a settlement; nothing to roll back.
			abortDeniedSettlementForCall: async (): Promise<void> => {},
		};
	}

	// toolBefore: runtime reviewer gate enforcement
	// Blocks coder re-delegation when the task's workflow state is coder_delegated
	// (meaning a coder already ran but no reviewer has run yet)
	const toolBefore = async (
		input: {
			tool: string;
			sessionID: string;
			callID: string;
		},
		output: { args: unknown },
	): Promise<void> => {
		if (!input.sessionID) return;

		const normalized = normalizeToolName(input.tool);

		// ── Issue #2271 bug 4: critic model-resolution preflight ──
		// A critic dispatch whose model id does not resolve fails permanently
		// AFTER the Task leaves this gate ("Model not found"/"Forbidden"), so the
		// plan-critic gate can never produce VERDICT: APPROVED and wedges into
		// manual approve_plan_critic overrides. Deny fail-fast with an
		// actionable message instead. Fail-open: any catalog/check error lets
		// the dispatch proceed (existing retry classification still applies).
		//
		// Issue #2680: the same final-selection preflight covers EVERY
		// registered swarm agent (legacy and prefixed), not just critics —
		// an enabled role whose final model cannot resolve must not pass
		// dispatch admission silently. Primary agents are EXEMPT (short-
		// circuit before any catalog lookup): OpenCode's UI owns their model
		// selection, so validating their registered fallback model would deny
		// healthy dispatches on hosts whose catalog lacks DEFAULT_MODELS.default
		// while the UI-selected model is fine. Unregistered names remain issue
		// #2614's registry-refusal contract — untouched here.
		const preflightArgs = output.args as Record<string, unknown> | undefined;
		if (
			isTaskToolId(input.tool) &&
			preflightArgs &&
			typeof preflightArgs.subagent_type === 'string'
		) {
			// A task_id naming a lane child session this plugin created for
			// another agent would resume that session as the new agent.
			assertTaskIdNotForeignLaneSession(preflightArgs);
			const exactPreflightAgent = preflightArgs.subagent_type;
			const preflightAgent = stripKnownSwarmPrefix(exactPreflightAgent);
			const registeredMode = registeredAgents
				? Object.entries(registeredAgents).find(
						([name]) =>
							name.toLowerCase() === exactPreflightAgent.trim().toLowerCase(),
					)?.[1]
				: undefined;
			const isCriticDispatch = preflightAgent.startsWith('critic');
			const isRegistryMatchedDispatch = registeredMode !== undefined;
			const isPrimaryDispatch =
				(registeredMode as { mode?: unknown } | undefined)?.mode === 'primary';
			if (
				(isCriticDispatch || isRegistryMatchedDispatch) &&
				!isPrimaryDispatch
			) {
				let denialError: string | undefined;
				if (isCriticDispatch) {
					const legacyCriticModel =
						config.agents?.[preflightAgent]?.model ??
						DEFAULT_MODELS[preflightAgent] ??
						DEFAULT_MODELS.default;
					const criticModel = registeredAgents
						? (resolveRuntimeAgentModel(
								config,
								registeredAgents,
								exactPreflightAgent,
							) ??
							resolveRegisteredAgentModel(config, exactPreflightAgent) ??
							legacyCriticModel)
						: legacyCriticModel;
					try {
						const { checkSingleModelResolution } = await import(
							'../services/model-preflight'
						);
						const resolution = await checkSingleModelResolution(
							criticModel,
							swarmState.opencodeClient,
						);
						if (resolution === 'unresolved') {
							telemetry.modelUnresolved(
								preflightAgent,
								criticModel,
								'plan-critic dispatch preflight',
							);
							denialError =
								`PLAN_CRITIC_MODEL_UNRESOLVED: the ${sanitizeDenialText(exactPreflightAgent)} agent's effective model "${sanitizeDenialText(criticModel)}" does not resolve against the provider catalog — the critic can never run, so the plan-critic gate cannot produce VERDICT: APPROVED. ` +
								`Fix the effective model configuration for "${sanitizeDenialText(exactPreflightAgent)}" in opencode-swarm.json (including any matching swarm override or inherited critic model), then re-run MODE: CRITIC-GATE.`;
						}
					} catch (error) {
						if (
							error instanceof Error &&
							error.message.startsWith('PLAN_CRITIC_MODEL_UNRESOLVED')
						) {
							// PR-review PRR-006: a denial invalidates the catalog
							// cache so a user who fixes the model config is not
							// re-denied from a stale catalog for up to the 30 s TTL.
							const { invalidateProviderCatalogCache } = await import(
								'../services/model-preflight'
							);
							invalidateProviderCatalogCache();
							throw error;
						}
						// Catalog unavailable / check failed — fail open.
					}
				} else {
					// Issue #2680 non-critic registered-role admission.
					// PRR-003: a blank explicit override must classify
					// missing-selection here too — the resolver chain below
					// would silently fall back to DEFAULT_MODELS while the
					// init/doctor surfaces flag the same role.
					const overrideEntry = resolveEffectiveAgentOverride(
						config,
						exactPreflightAgent,
					);
					const finalModel =
						overrideEntry &&
						typeof overrideEntry.model === 'string' &&
						overrideEntry.model.trim() === ''
							? ''
							: ((registeredAgents
									? resolveRuntimeAgentModel(
											config,
											registeredAgents,
											exactPreflightAgent,
										)
									: undefined) ??
								resolveRegisteredAgentModel(config, exactPreflightAgent));
					if (finalModel === undefined || finalModel.trim() === '') {
						telemetry.modelUnresolved(
							preflightAgent,
							'(no final selection)',
							'swarm-agent dispatch preflight',
						);
						denialError =
							`SWARM_AGENT_MODEL_MISSING_SELECTION: the ${sanitizeDenialText(exactPreflightAgent)} agent is registered but has no final model selection (blank model override or a stale swarm registry entry) — dispatching it cannot succeed. ` +
							`Fix agents.<role>.model in opencode-swarm.json (the matching swarm override wins over the top-level entry) or correct the swarm configuration, then retry.`;
					} else {
						try {
							const { checkSingleModelResolution } = await import(
								'../services/model-preflight'
							);
							const resolution = await checkSingleModelResolution(
								finalModel,
								swarmState.opencodeClient,
							);
							if (resolution === 'unresolved') {
								telemetry.modelUnresolved(
									preflightAgent,
									finalModel,
									'swarm-agent dispatch preflight',
								);
								denialError =
									`SWARM_AGENT_MODEL_UNRESOLVED: the ${sanitizeDenialText(exactPreflightAgent)} agent's effective model "${sanitizeDenialText(finalModel)}" does not resolve against the provider catalog — dispatching this role will fail permanently ("Model not found"/"Forbidden"). ` +
									`Fix the effective model configuration in opencode-swarm.json (the matching swarm override wins over top-level agents.<role>.model). ` +
									`fallback_models entries only serve transient runtime failures; configure a resolvable primary model for this role.`;
							}
						} catch {
							// Catalog unavailable / check failed — fail open.
						}
					}
				}
				if (denialError !== undefined) {
					// PRR-006 (critic + #2680 non-critic): a denial invalidates
					// the catalog cache so a fixed model config takes effect on
					// the next attempt, not after the 30 s TTL.
					const { invalidateProviderCatalogCache } = await import(
						'../services/model-preflight'
					);
					invalidateProviderCatalogCache();
					throw new Error(denialError);
				}
			}
		}

		// ── Completion gate: blocks starting a different task after QA gates pass ──
		// Runs for ALL tools (declare_scope, update_task_status, Task), not just Task.
		const completionArgs = output.args as Record<string, unknown> | undefined;
		if (completionArgs) {
			// Load plan task IDs for plan-aware text extraction (filters version numbers)
			let completionPlanContext: PlanTaskIdContext | undefined;
			try {
				const plan = await loadPlanJsonOnly(directory);
				if (plan) {
					completionPlanContext = collectPlanTaskIdContextFromPhases(
						plan.phases,
					);
				}
			} catch {
				// Plan unavailable — proceed without plan filtering (safe: may over-block)
			}
			const requestedTaskId = resolveDelegatedPlanTaskId(
				completionArgs,
				completionPlanContext
					? toTaskIdPlanContextOptions(completionPlanContext)
					: undefined,
			);
			if (requestedTaskId) {
				const { getTaskWorkflowSnapshot, readTaskEvidence } = await import(
					'../gate-evidence'
				);
				// This reclaim runs before this Task call is registered as in
				// flight: index.ts runs this toolBefore before agent-activity's
				// toolBefore records the call (#4200 round 8), so the triggering
				// call cannot veto its own reclaim through the in-flight history
				// arm. A session with coder history still vetoes through the
				// recency arm while it was active within the quiet period (every
				// turn's chat.message refreshes its stamps), and through any other
				// call of it still in flight, until the stale TTL or --force.
				const recoveredCoder = await recoverCoderSettlement(
					directory,
					requestedTaskId,
				);
				if (recoveredCoder) {
					const recoveredSession = ensureAgentSession(
						input.sessionID,
						undefined,
						directory,
					);
					const workflow = getTaskWorkflowSnapshot(recoveredCoder.evidence);
					recoveredSession.taskWorkflowStates.set(
						requestedTaskId,
						workflow.state,
					);
					recoveredSession.stageBCompletion?.delete(requestedTaskId);
					updateTaskWorkflowCache(recoveredSession, requestedTaskId, workflow);
				}
				const recoveredTerminal = await recoverPreparedTaskTerminal(
					directory,
					requestedTaskId,
					input.sessionID,
				);
				if (recoveredTerminal) {
					const recoveredSession = ensureAgentSession(
						input.sessionID,
						undefined,
						directory,
					);
					const workflow = getTaskWorkflowSnapshot(recoveredTerminal.evidence);
					recoveredSession.taskWorkflowStates.set(
						requestedTaskId,
						workflow.state,
					);
					recoveredSession.stageBCompletion?.delete(requestedTaskId);
					recoveredSession.taskCouncilApproved?.delete(requestedTaskId);
					recoveredSession.taskCouncilWorkflowGeneration?.delete(
						requestedTaskId,
					);
					updateTaskWorkflowCache(recoveredSession, requestedTaskId, workflow);
				}
				// A COMMITTED-but-unaudited repair WAL makes recoverPreparedTaskRepair
				// retry its audit-event write on every call for this task (the WAL is
				// never deleted); transient events.jsonl lock contention must degrade
				// this opportunistic recovery, not hard-block toolBefore for every
				// tool call touching the task.
				let recoveredRepair: Awaited<
					ReturnType<typeof recoverPreparedTaskRepair>
				> = null;
				try {
					recoveredRepair = await recoverPreparedTaskRepair(
						directory,
						requestedTaskId,
						input.sessionID,
					);
				} catch (error) {
					// Always-emitted: a swallowed failure here means the force-repair
					// audit event may not be durably recorded yet, and warn() is
					// silenced outside OPENCODE_SWARM_DEBUG=1.
					logger.criticalWarn(
						`[delegation-gate] task-repair recovery deferred for ${requestedTaskId}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
				if (recoveredRepair) {
					const recoveredSession = ensureAgentSession(
						input.sessionID,
						undefined,
						directory,
					);
					const workflow = getTaskWorkflowSnapshot(
						await readTaskEvidence(directory, requestedTaskId),
					);
					recoveredSession.taskWorkflowStates.set(
						requestedTaskId,
						workflow.state,
					);
					recoveredSession.stageBCompletion?.delete(requestedTaskId);
					recoveredSession.taskCouncilApproved?.delete(requestedTaskId);
					recoveredSession.taskCouncilWorkflowGeneration?.delete(
						requestedTaskId,
					);
					updateTaskWorkflowCache(recoveredSession, requestedTaskId, workflow);
				}
			}
			const taskAwaitingCompletion = await findTaskAwaitingCompletion(
				directory,
				requestedTaskId,
			);
			if (taskAwaitingCompletion) {
				const permitted = canRunWhileTaskAwaitsCompletion({
					directory,
					normalizedTool: normalized,
					args: completionArgs,
					awaitingTaskId: taskAwaitingCompletion,
					requestedTaskId,
					codeModeWrapper: isCodeModeWrapperCall(input.sessionID, input.callID),
					sessionID: input.sessionID,
				});
				if (!permitted) {
					throw new Error(
						completionGateViolationMessage(taskAwaitingCompletion),
					);
				}
			}
		}

		if (!isTaskToolId(input.tool)) return;

		const args = output.args as Record<string, unknown> | undefined;
		if (!args) return;

		const subagentType = args.subagent_type;
		if (typeof subagentType !== 'string') return;

		const targetAgent = stripKnownSwarmPrefix(subagentType);

		// Issue #1151: fail-closed block for swarm background Task dispatch.
		// Placed BEFORE the coder-only early return below so reviewer/test_engineer and
		// every other swarm role are caught — not just coder. Scoped to swarm roles via
		// isKnownCanonicalRole so unrelated OpenCode Task usage (e.g. the native `general`
		// agent) is never blocked. This throw propagates through the fail-closed
		// tool.execute.before chain in src/index.ts (no safeHook wrapper), so OpenCode
		// rejects the tool before launching the background task.
		//
		// When background_subagents is opted in, the block is lifted and toolAfter
		// records the running placeholder without terminal effects. Only the later
		// trusted completion observer may apply role-appropriate state/evidence.
		// When disabled (default), the fail-closed behavior stands.
		if (
			!backgroundSubagentsEnabled &&
			isBackgroundTrue(args.background) &&
			isKnownCanonicalRole(targetAgent)
		) {
			if (nativeV2AsyncSubagents) {
				throw new Error(
					'SWARM_V2_NATIVE_ASYNC_REQUIRES_TRACKING: OpenCode 2.3.x always launches native subagents in the background. ' +
						'Durable completion tracking is disabled for this session. ' +
						'Remove an explicitly set hooks.background_subagents=false or set it to true. ' +
						'If Swarm reported a configuration error, repair it. Restart OpenCode before retrying; ' +
						'the dispatch was not started.',
				);
			}
			throw new Error(SWARM_BACKGROUND_TASK_BLOCKED_MESSAGE);
		}

		// Native-async resume guard (issue #2012's silent-loss class, observed
		// live on @opencode/cli 2.x): on a native v2 async host the model may
		// pass `sessionID` to RESUME a prior child session — the host's own
		// subagent tool invites exactly that ("call subagent again with this
		// sessionID"), and a CRITIC-GATE re-review after NEEDS_REVISION is the
		// natural moment to do it. The durable delegation store models ONE
		// immutable launch per child session: once the record is terminal,
		// the resumed round can never be re-tracked — toolAfter records a
		// correlation `conflict` for the new callID, and the follow-up
		// terminal is rejected as a late terminal (claimTerminalResult), so
		// the resumed round's verdict is SILENTLY LOST. For a MODE:
		// CRITIC-GATE re-review this wedges EXECUTE at
		// `no_approved_snapshot`, and the approve_plan_critic escape hatch
		// is architect-session-only — a non-architect orchestrator deadlocks.
		// Fail loud BEFORE the child launches: a standard canonical-role
		// dispatch that resumes a TERMINAL child is refused with an
		// actionable message. Non-terminal (pending/running) records stay
		// resumable — their single terminal is still consumable. Lane/batch
		// and PR-review records (batchId/laneId/mode/workflowLane set) manage
		// their own resume semantics and never block here; an uncertain store
		// read degrades open (the toolAfter conflict advisory still applies).
		const resumeChildSessionId =
			typeof args.sessionID === 'string' && args.sessionID.trim() !== ''
				? args.sessionID.trim()
				: null;
		if (resumeChildSessionId && isKnownCanonicalRole(targetAgent)) {
			const { findByCorrelationIdDetailed, isTerminalDelegationStatus } =
				await import('../background/pending-delegations.js');
			const existingRead = findByCorrelationIdDetailed(
				directory,
				resumeChildSessionId,
			);
			const existingRecord =
				existingRead.status === 'ok' ? existingRead.value : null;
			if (
				existingRecord &&
				isTerminalDelegationStatus(existingRecord.status) &&
				existingRecord.batchId === undefined &&
				existingRecord.laneId === undefined &&
				existingRecord.mode === undefined &&
				existingRecord.workflowLane === undefined
			) {
				throw new Error(
					`SWARM_CHILD_RESUME_UNTRACKABLE: this ${targetAgent} dispatch resumes child session ${resumeChildSessionId}, whose durable delegation record is already terminal (${existingRecord.status}). ` +
						'A resumed round of a completed child can never be durably tracked: the completion verdict of the follow-up round would be silently lost (one terminal per launch), and for a plan-critic gate that wedges execution at no_approved_snapshot. ' +
						'Launch a FRESH child for this round instead — omit the sessionID argument. Never resume a completed swarm child for a gate-bearing dispatch.',
				);
			}
		}

		// r13 repair (audit P0-2): capture the authoritative plan baseline for
		// an explicit plan critic-gate dispatch BEFORE the child starts. The
		// Task tool has NOT executed yet at this point — a later plan edit can
		// no longer re-anchor the binding (the r11 bug: the after-hook hashed
		// whatever plan.json contained AFTER the critic was already running).
		// The prompt content digest binds WHAT the critic was sent (the full
		// prompt string), not just what plan.json happened to contain.
		// Fail closed: an unreadable plan records NO baseline, and without a
		// pre-execution baseline an async APPROVED verdict can never
		// auto-approve (the audited manual escape hatch remains).
		if (targetAgent === 'critic' && taskIsExplicitPlanCriticGate(args)) {
			const planAtDispatch = await loadPlanJsonOnly(directory);
			if (planAtDispatch) {
				capturePlanCriticDispatchBaseline(input.callID, {
					parentSessionId: input.sessionID,
					planId: derivePlanId(planAtDispatch),
					planStructureHash: computePlanStructureHash(planAtDispatch),
					promptContentDigest:
						typeof args.prompt === 'string'
							? createHash('sha256').update(args.prompt).digest('hex')
							: null,
					capturedAt: Date.now(),
				});
			} else {
				logger.warn(
					'[delegation-gate] plan critic-gate dispatch could not bind a pre-execution plan baseline (plan.json unreadable); a later APPROVED verdict will not auto-approve',
				);
			}
		} else if (targetAgent === 'critic') {
			// Issue #2012 silent-loss class: a critic dispatch WITHOUT the explicit
			// plan-gate signal can never auto-record its APPROVED verdict
			// (audit P2-1: only an explicit plan-gate dispatch may auto-record;
			// P1-6.3: no pre-execution baseline without the signal). When the
			// critic_pre_plan gate is effectively REQUIRED for this plan, the
			// architect previously learned that only when the coder dispatch
			// failed with PLAN_CRITIC_GATE_VIOLATION — after the critic verdict
			// was already delivered and consumed. Fail-open advisory at DISPATCH
			// time so the architect can add the signal (or plan the manual
			// approve_plan_critic path) while the choice is still cheap. The
			// recording conditions themselves stay untouched.
			try {
				const planForCriticPolicy = await loadPlanJsonOnly(directory);
				if (planForCriticPolicy) {
					const criticSession = swarmState.agentSessions.get(input.sessionID);
					const criticPolicy = resolvePlanCriticPolicyForExecution(
						directory,
						planForCriticPolicy,
						criticSession?.qaGateSessionOverrides ?? {},
					);
					// Skip when a recorded critic-approved snapshot already covers
					// the current plan: coder admission passes in that state, so the
					// "will stay blocked" text would be false (and repeat each turn).
					if (
						criticPolicy.required &&
						criticSession &&
						!(await isPlanCriticApproved(directory))
					) {
						pushAdvisory(
							criticSession,
							'PLAN-CRITIC GATE ADVISORY: this critic dispatch does not carry the explicit plan-gate dispatch signal ("critic-gate"), so its APPROVED verdict will NOT be recorded as the critic-approved plan snapshot (only an explicit plan-gate dispatch may auto-record). The critic_pre_plan gate is enabled for this plan, so coder delegation will stay blocked by PLAN_CRITIC_GATE_VIOLATION until a recorded snapshot covering the current plan exists. Re-dispatch with the plan-gate signal in the prompt (e.g. MODE: CRITIC-GATE) for an auto-recorded review, or call approve_plan_critic after a genuine approval. This advisory does not itself block the dispatch.',
						);
					}
				}
			} catch (error) {
				logger.log(
					`[delegation-gate] plan-critic dispatch advisory skipped: ${error instanceof Error ? error.message : String(error)}`,
				);
				// Advisory path must never reject a healthy critic dispatch
				// (fail-open); the post-hoc PLAN_CRITIC_GATE_VIOLATION denial
				// remains the authoritative signal.
			}
		}

		// Review routing: every Stage-B dispatch receives a durable route receipt.
		// The receipt is the authorization boundary; the advisory remains useful
		// operator feedback but is never consulted for advancement.
		if (targetAgent === 'reviewer' || targetAgent === 'test_engineer') {
			let routedTaskId: string | null = null;
			let routeDispatchStarted = false;
			try {
				const reviewSession = swarmState.agentSessions.get(input.sessionID);
				if (reviewSession) {
					const activePrReviewBinding = await readPrReviewReentryBindingContext(
						directory,
						input.sessionID,
					);
					const reviewTaskId = await resolveEvidenceTaskId(
						args,
						reviewSession,
						directory,
						activePrReviewBinding ? { allowSessionFallback: false } : undefined,
					);
					// Route against the exact reviewed task. The singular projection is
					// compatibility-only and may point at a different concurrent task.
					let changedFiles = reviewTaskId
						? getModifiedFilesForTask(reviewSession, reviewTaskId)
						: [];
					if (reviewTaskId !== null && changedFiles.length === 0) {
						// 2026-11-24 swarm_communication_debug agent-gate wedge: a
						// host restart wipes the parent session's in-memory per-task
						// attribution while the durable coder settlement still holds
						// the executed contract's observed files. Routing
						// NO_CHANGED_FILES on that state writes a fail-open
						// review_route_router_error receipt whose completion the
						// enforcement boundary terminally refuses — the gate receipt
						// never lands and the workflow rotates stage_b_failed (6
						// lost reviewer receipts across 3 server instances; the
						// pre-restart 2.19 dispatch with a live in-memory map is the
						// working counterexample). Fall back to the LATEST SETTLED
						// coder record's observedFiles — the same list a live map
						// would hold (recordModifiedFilesForTask replaces per leg).
						// Fail-closed: an uncertain store or no settled mutation
						// keeps today's NO_CHANGED_FILES refusal — files are never
						// invented for the router.
						const durable = await _internals.findLatestSettledCoderFilesForTask(
							directory,
							reviewTaskId,
						);
						if (durable.status === 'ok' && durable.files.length > 0) {
							changedFiles = durable.files;
							logger.warn(
								`[delegation-gate] review routing for task ${reviewTaskId} used the durable settled-coder fallback (${durable.files.length} files): the in-memory per-task attribution was empty (post-restart shape)`,
							);
						}
					}
					const routeTaskId = reviewTaskId ?? `unresolved-${input.callID}`;
					routedTaskId = routeTaskId;
					markStageBRouteRequired(reviewSession, routeTaskId);
					const pendingRoute = buildReviewRoutePending({
						sessionId: input.sessionID,
						taskId: routeTaskId,
					});
					await _internals.persistReviewRouteReceiptAtDispatch({
						projectRoot: directory,
						receipt: pendingRoute,
					});
					routeDispatchStarted = true;
					rememberReviewRoute(
						reviewRouteTaskKey(input.sessionID, routeTaskId),
						pendingRoute,
						input.callID,
					);
					if (changedFiles.length === 0) {
						const routerError = buildReviewRouteRouterError({
							code: 'NO_CHANGED_FILES',
							sessionId: input.sessionID,
							taskId: routeTaskId,
						});
						await _internals.persistReviewRouteReceiptAtDispatch({
							projectRoot: directory,
							receipt: routerError,
						});
						rememberReviewRoute(
							reviewRouteTaskKey(input.sessionID, routeTaskId),
							routerError,
							input.callID,
						);
					} else {
						const routing = await routeReviewForChanges(
							directory,
							changedFiles,
						);
						// Durable test-engineer exemption: the durable
						// `test_engineer_exempt` evidence flag (set at coder
						// settlement from the declared+observed Markdown-only
						// classification in isMarkdownOnlyTaskChange) is the
						// independent declared-scope signal. It is read from the
						// unauthenticated .swarm/evidence/<task>.json (no MAC).
						// Unlike observed attribution, it may legitimately zero
						// the test-engineer requirement: an exempt task never
						// dispatches a test engineer, so a route receipt demanding
						// one can never reach completeness and wedges the workflow
						// at reviewer_run with "all required proof exists".
						const { readTaskEvidence, isTestEngineerDurablyExempt } =
							await import('../gate-evidence');
						const routedEvidence = reviewTaskId
							? await readTaskEvidence(directory, reviewTaskId)
							: null;
						const durableTestEngineerExempt =
							isTestEngineerDurablyExempt(routedEvidence);
						const routeReceipt = buildReviewRouteReceipt({
							sessionId: input.sessionID,
							taskId: routeTaskId,
							complexity: routing.depth,
							semanticRisk: routing.reason,
							requiredReviewers: Array.from(
								{ length: routing.reviewerCount },
								(_, index) => `${routeTaskId}:reviewer:${index + 1}`,
							),
							requiredTestEngineers: durableTestEngineerExempt
								? []
								: Array.from(
										// `changedFiles` is observed attribution, not an
										// independent declared scope. Require the routed
										// count here so an all-Markdown change cannot
										// self-prove its exemption — only the durable
										// evidence flag above may zero it.
										{ length: routing.testEngineerCount },
										(_, index) => `${routeTaskId}:test_engineer:${index + 1}`,
									),
						});
						await _internals.persistReviewRouteReceiptAtDispatch({
							projectRoot: directory,
							receipt: routeReceipt,
						});
						rememberReviewRoute(
							reviewRouteTaskKey(input.sessionID, routeTaskId),
							routeReceipt,
							input.callID,
						);
						if (shouldParallelizeReview(routing)) {
							pushAdvisory(
								reviewSession,
								`REVIEW ROUTING: High complexity detected (${routing.reason}). ` +
									`Consider parallel review: ${routing.reviewerCount} reviewers, ${routing.testEngineerCount} test engineers recommended.`,
							);
						}
					}
				}
			} catch (error) {
				// A route computation failure is fail-open only when an explicit
				// typed error receipt can be persisted. If persistence itself fails,
				// the pending marker or missing receipt keeps Stage-B fail closed
				// (default review_routing.enforce_receipts). The dispatch-time
				// gates below (ACCEPTANCE for coder/reviewer, TASK_GATE_AGENTS)
				// must STILL run: this catch fails the routing bookkeeping
				// locally, never the whole toolBefore (#3380). The ONE
				// deliberate exception (#3509): when the invalidation registry
				// refuses to record the fault at capacity, the catch rethrows
				// ROUTE_INVALIDATION_CAPACITY — admitting the dispatch without
				// its invalidation marker would let a stale prior receipt
				// authorize it, so admission itself fails closed.
				const detail = error instanceof Error ? error.message : String(error);
				if (!routeDispatchStarted) {
					logger.warn(
						`[delegation-gate] review route dispatch could not establish its pending receipt: ${detail}`,
					);
					// #3509: EVERY pre-persist routing fault — before task
					// resolution (routedTaskId null), under the
					// unresolved-<callID> fallback, and after resolution but
					// before the persist landed — records a call-scoped fault.
					// The marker is keyed by the WRITING callID in the
					// process-local registry (not this hook instance), so a
					// later settlement, foreground or background, refuses the
					// dispatch regardless of what a stale prior receipt on
					// disk would otherwise authorize.
					const faultRecorded = recordRouteFault(
						directory,
						input.sessionID,
						input.callID,
					);
					let keyRecorded = true;
					if (routedTaskId) {
						// Keep the per-task key consultable under the routing-time
						// task id (the verdict task of a settlement for this call
						// may legitimately differ — unresolved fallback, set
						// dispatches).
						keyRecorded = recordRouteInvalidation(
							directory,
							input.sessionID,
							input.callID,
							routedTaskId,
						);
					}
					if (!faultRecorded || !keyRecorded) {
						// Fail-closed admission (#3509): the registry is at a loud
						// capacity bound and refused the record (the registry
						// already emitted criticalWarn naming the bound). An
						// unprotected dispatch is worse than a refused one.
						// #3564: the message distinguishes the two occupancy kinds
						// an operator can be facing — live calls (settled by
						// working the lanes) vs leaked markers whose calls
						// already ended (terminal; only a reset clears them).
						throw new Error(
							`ROUTE_INVALIDATION_CAPACITY: refusing ${targetAgent} dispatch — its routing faulted before the route receipt persisted and the invalidation registry is at capacity, so the dispatch cannot be admitted without its settlement-protection marker (no marker was evicted). Occupancy can mix LIVE calls (settle or retire them) with LEAKED markers whose calls already ended — orphaned terminal markers cannot be settled; restart the plugin or run /swarm close to clear the bound`,
						);
					}
				} else {
					const routerError = buildReviewRouteRouterError({
						code: /unavailable|timed out|timeout|not found/i.test(detail)
							? 'ROUTER_UNAVAILABLE'
							: 'ROUTER_FAILED',
						sessionId: input.sessionID,
						taskId: routedTaskId ?? `unresolved-${input.callID}`,
						detail,
					});
					try {
						await _internals.persistReviewRouteReceiptAtDispatch({
							projectRoot: directory,
							receipt: routerError,
						});
						if (routedTaskId) {
							rememberReviewRoute(
								reviewRouteTaskKey(input.sessionID, routedTaskId),
								routerError,
								input.callID,
							);
						}
					} catch (persistError) {
						logger.warn(
							`[delegation-gate] review route receipt was not recorded: ${detail}; router-error persistence failed: ${persistError instanceof Error ? persistError.message : String(persistError)}`,
						);
					}
				}
			}
		}

		// FR-003/SC-003/SC-004 (#1687): pre-dispatch acceptance-criteria
		// enforcement, scoped to coder + reviewer ONLY. Runs here in toolBefore
		// (pre-execution) so a dispatch whose prompt lacks a non-empty ACCEPTANCE
		// field is rejected BEFORE the target agent runs — a genuinely new,
		// BLOCKING check, distinct from M15's advisory, post-execution
		// appendDelegationEnvelopeAdvisory (toolAfter), which is left untouched for
		// the old structured-envelope format and other delegation types. Placed
		// ABOVE the `targetAgent !== 'coder'` early-return below so reviewer (which
		// returns there and never reaches the coder-only logic) is gated too. Other
		// delegation targets (sme/explorer/critic/…) are never inspected here.
		if (targetAgent === 'coder' || targetAgent === 'reviewer') {
			// Reuse the same broad text-field extraction other checks in this file
			// use (see resolveDelegatedPlanTaskId / taskLooksLikePlanCritic) so the
			// ACCEPTANCE line is found regardless of which arg carried the prompt.
			// Issue #3381 (AC3, plan R7): the joined-text validation stays the
			// primary decision, but when the JOINED text passes we additionally
			// require SOME field to independently satisfy the validator — a bare `ACCEPTANCE:` ending
			// one field must not borrow the next field's text (and the
			// lone-CR spelling `ACCEPTANCE:\r` must not borrow it while no field
			// even recognizes its own header). Fails closed: no independently
			// valid carrier -> acceptance_field_empty.
			const acceptanceFieldTexts = (): string[] =>
				ACCEPTANCE_ARGS_FIELDS.map((field) => args[field]).filter(
					(value): value is string => typeof value === 'string',
				);
			const joinedAcceptanceCheck = (): {
				valid: boolean;
				reason?: 'acceptance_field_missing' | 'acceptance_field_empty';
			} => {
				const joined = validateCoderReviewerAcceptanceField(
					acceptanceFieldTexts().join('\n'),
				);
				if (!joined.valid) return joined;
				return resolveAcceptanceCarrierField(acceptanceFieldTexts()) === null
					? { valid: false, reason: 'acceptance_field_empty' }
					: joined;
			};
			let acceptanceCheck = joinedAcceptanceCheck();
			// Opt-in (hooks.auto_inject_acceptance, default false): synthesize a default
			// ACCEPTANCE block instead of rejecting. The injection is re-validated
			// against the exact text the validator reads, and the signal is emitted
			// only when it actually took effect; otherwise the strict rejection below
			// stands unchanged.
			if (
				!acceptanceCheck.valid &&
				acceptanceCheck.reason &&
				config.hooks?.auto_inject_acceptance
			) {
				const injectionReason = acceptanceCheck.reason;
				const originalFields = { ...args };
				const injectedField = injectDefaultAcceptance(args, injectionReason);
				if (injectedField) {
					acceptanceCheck = joinedAcceptanceCheck();
					if (!acceptanceCheck.valid) {
						// The injection did not satisfy the gate: leave the rejected
						// dispatch exactly as the caller sent it.
						args[injectedField] = originalFields[injectedField];
					} else {
						const notice = `ACCEPTANCE AUTO-INJECTED: the ${targetAgent} dispatch carried no usable ACCEPTANCE criteria (${injectionReason}), so hooks.auto_inject_acceptance wrote a generic default into ${injectedField}. State a task-specific ACCEPTANCE line in future dispatches (see ACCEPTANCE FIELD RESOLUTION).`;
						logger.warn(`[delegation-gate] ${notice}`);
						// logger.warn is debug-gated, so also surface it to the dispatching
						// session where it is model-visible.
						const noticeSession = swarmState.agentSessions.get(input.sessionID);
						if (noticeSession) pushAdvisory(noticeSession, notice);
					}
				}
			}
			if (!acceptanceCheck.valid) {
				const detail =
					acceptanceCheck.reason === 'acceptance_field_empty'
						? 'its ACCEPTANCE field is present but empty/whitespace-only'
						: 'it has no ACCEPTANCE field';
				throw new Error(
					`ACCEPTANCE_FIELD_REQUIRED: the ${targetAgent} delegation was blocked because ${detail}. ` +
						`Every coder/reviewer dispatch MUST carry a non-empty ACCEPTANCE: line in its prompt — the mapped FR-###/SC-### ids ` +
						`(for a single-task dispatch the delegation gate injects their verbatim requirement text from .swarm/spec.md automatically; ` +
						`phase/final-council multi-task reviewer dispatches are NOT auto-injected and must paste the verbatim text yourself) when the task maps to one or more ` +
						`spec requirements, or a one-line task-derived statement of what DONE looks like otherwise (see the ACCEPTANCE FIELD RESOLUTION ` +
						`section of your system prompt and .swarm/spec.md). Add an ACCEPTANCE: line to the delegation prompt and ` +
						`re-dispatch. Do NOT investigate the installed swarm plugin package (node_modules/opencode-swarm, ` +
						`~/.cache/opencode) — the fix is in your dispatch content, not in plugin internals. If this same error ` +
						`repeats after 2 fix attempts, STOP and present the blocker to the user.`,
				);
			}

			// FR-001/FR-002/FR-005/SC-001/SC-002/SC-006 (#1687): beyond "ACCEPTANCE
			// is non-empty", verify the ACCEPTANCE text actually COVERS the verbatim
			// requirement body for EACH spec FR-###/SC-### the plan task maps to.
			// Self-contained + FAIL-OPEN: it loads the plan and resolves the task-id
			// locally (reviewer returns at the coder-only guard below and never reaches
			// the existing below-guard load, so this MUST live above it to gate reviewer
			// too). A false-positive BLOCK halts a real swarm, so EVERY precondition
			// failure => skip (no block), and only a clear, high-confidence mismatch
			// throws. The whole resolution runs inside try/catch: any unexpected error
			// (fs/parse/etc.) is swallowed and treated as covered.
			let coverageResult:
				| {
						covered: boolean;
						missingId?: string;
						diagnostic?: CoverageMissDiagnostic;
						expectedBody?: string;
				  }
				| undefined;
			let coverageTaskId: string | null = null;
			try {
				const coveragePlan = await _internals.loadPlanJsonOnly(directory);
				if (coveragePlan) {
					const coveragePlanTaskContext = collectPlanTaskIdContextFromPhases(
						coveragePlan.phases,
					);
					coverageTaskId = resolveDelegatedPlanTaskId(
						args,
						toTaskIdPlanContextOptions(coveragePlanTaskContext),
					);
					if (coverageTaskId) {
						const coverageTask = coveragePlan.phases
							.flatMap((phase) => phase.tasks)
							.find((t) => t.id === coverageTaskId);
						const frRefs = coverageTask?.fr_refs;
						// FR-004: a non-spec task (no fr_refs) stays dispatchable — skip.
						if (coverageTask && Array.isArray(frRefs) && frRefs.length > 0) {
							const specText = await fs.promises.readFile(
								path.join(directory, '.swarm', 'spec.md'),
								'utf8',
							);
							// #2205: guarantee verbatim FR/SC fidelity programmatically —
							// append the exact spec.md requirement bodies for any mapped id
							// the ACCEPTANCE text does not already cover, mutating the
							// dispatch args in place so the downstream coder/reviewer sees
							// them. The architect only has to list the ids on the
							// ACCEPTANCE line; byte-for-byte copying is no longer LLM
							// responsibility. (Errors here fall to the surrounding
							// fail-open catch, same as the rest of this block.)
							injectSpecRequirementsIntoAcceptance({
								args,
								frRefs,
								specText,
							});
							// Re-derive the acceptance text from the (possibly mutated)
							// args so the coverage check validates what will actually be
							// dispatched.
							const effectiveAcceptanceText = ACCEPTANCE_ARGS_FIELDS.map(
								(field) => args[field],
							)
								.filter((value): value is string => typeof value === 'string')
								.join('\n');
							coverageResult = checkAcceptanceCoversFrRefs({
								acceptanceText: effectiveAcceptanceText,
								frRefs,
								specText,
							});
						}
					}
				}
			} catch {
				// Fail-open: never let this check break dispatch by accident.
				coverageResult = undefined;
			}
			if (coverageResult && coverageResult.covered === false) {
				// Defense-in-depth: after #2205's injection this throw is
				// structurally unreachable in the toolBefore flow today
				// (injection covers every extractable id before the check
				// runs, using the same field list, id-resolution, and
				// normalization logic as the recheck), but the check + error
				// contract stay wired for any FUTURE divergence between
				// injection and validation.
				throw buildAcceptanceCoverageMismatchError({
					targetAgent,
					coverageTaskId,
					coverageResult,
				});
			}
		}

		if (TASK_GATE_AGENTS.has(targetAgent)) {
			const isPrReviewReentryAgent =
				targetAgent === 'reviewer' || targetAgent === 'test_engineer';
			// startAgentSession registers disk rehydration asynchronously. Do not
			// classify an authorized PR-review dispatch as plan-free while that
			// durable state is still being applied; otherwise a persisted task can
			// briefly bypass the explicit-task binding requirement.
			if (isPrReviewReentryAgent && swarmState.pendingRehydrations.size > 0) {
				await Promise.allSettled([...swarmState.pendingRehydrations]);
			}
			const stageBSession = ensureAgentSession(
				input.sessionID,
				undefined,
				directory,
			);
			// #3516 item 1: routed through the _internals seam — deliberate
			// `BLOCKED:` corruption refusals rethrow (fail-closed TASK_GATE);
			// genuine fs faults degrade to null and the gates below still run.
			const activePrReviewBinding = isPrReviewReentryAgent
				? await _internals.readPrReviewReentryBindingContextSafe(
						directory,
						input.sessionID,
					)
				: null;
			const resolvedTaskId = await resolveEvidenceTaskId(
				args,
				stageBSession,
				directory,
				evidenceTaskResolutionOptions(
					targetAgent,
					activePrReviewBinding ? false : undefined,
				),
			);
			const candidateTaskIds = new Set<string>();
			if (resolvedTaskId) candidateTaskIds.add(resolvedTaskId);
			const dispatchPlan = await loadPlanJsonOnly(directory);
			if (dispatchPlan && !isExplicitTaskEvidenceAgent(targetAgent)) {
				const knownIds = new Set(
					dispatchPlan.phases.flatMap((phase) =>
						phase.tasks.map((task) => task.id),
					),
				);
				const dispatchText = [
					args.prompt,
					args.description,
					args.task,
					args.input,
				]
					.filter((value): value is string => typeof value === 'string')
					.join('\n');
				for (const match of dispatchText.matchAll(
					/(?:task-)?(\d+\.\d+(?:\.\d+)*)/gi,
				)) {
					if (match[1] && knownIds.has(match[1]))
						candidateTaskIds.add(match[1]);
				}
			}
			const generations = new Map<string, number>();
			const { getTaskWorkflowSnapshot, readTaskEvidence } = await import(
				'../gate-evidence'
			);
			// A direct PR_REVIEW re-entry is allowed to omit task_id: the controller
			// authorization is the task identity for that dispatch. Consume it here,
			// at the same fail-closed delegation boundary as task-bearing re-entry,
			// so two concurrent calls cannot both pass the earlier read-only admission
			// check while leaving the one-use token available for a later call.
			if (activePrReviewBinding && !resolvedTaskId && isPrReviewReentryAgent) {
				if (stageBSession.taskWorkflowStates.size > 0 || dispatchPlan) {
					throw new Error(
						`TASK_WORKFLOW_TASK_ID_REQUIRED: cannot dispatch ${targetAgent} for PR-review re-entry without an explicit task_id or task identifier in the prompt while a plan or task workflow state exists. Bind the re-entry to the exact task before dispatching; refusing to guess from session or plan state protects parallel tasks from cross-attribution.`,
					);
				}
				const { reserveActivePrReviewReentryAuthorization } = await import(
					'./pr-workflow-gate.js'
				);
				// #3502 review (PRR-009), corrected #3516 item 8 (AC9):
				// pre-flight the capacity fence BEFORE consuming the
				// one-use token — rememberStageBDispatchGenerations throws
				// STAGE_B_CONTEXT_CAPACITY when the fence trips, which
				// would burn a consumed authorization. The pre-flight is
				// BEST-EFFORT across the reservation await: concurrent
				// dispatches admitted during the await can fill the fence
				// between this check and the remember call below, so the
				// remember-time throw can still fire in that window. The
				// pre-flight narrows the window; it does not close it.
				if (
					!stageBDispatchGenerationsByCallID.has(input.callID) &&
					stageBDispatchGenerationsByCallID.size >=
						MAX_PENDING_CODER_CHANGE_CONTEXTS
				) {
					throw new Error(
						`STAGE_B_CONTEXT_CAPACITY: refusing Stage B dispatch because ${MAX_PENDING_CODER_CHANGE_CONTEXTS} live generation bindings are already tracked`,
					);
				}
				const consumed = await reserveActivePrReviewReentryAuthorization(
					directory,
					input.sessionID,
					{
						role:
							targetAgent === 'test_engineer' ? 'test_engineer' : 'reviewer',
						callID: input.callID,
					},
				);
				if (consumed) {
					rememberStageBDispatchGenerations(
						input.callID,
						input.sessionID,
						generations,
					);
					gateDispatchPrimaryTaskByCallID.set(input.callID, null);
					stageBDispatchContextByCallID.set(input.callID, {
						taskIds: new Set(generations.keys()),
						expectedVerdictKind:
							targetAgent === 'test_engineer' ? 'TESTED' : 'REVIEWED',
						standalonePrReviewReentry: true,
					});
					bindReviewRouteSlots(
						input.callID,
						input.sessionID,
						targetAgent as 'reviewer' | 'test_engineer',
						generations.keys(),
					);
					return;
				}
				if (
					// #3516 item 1 (second read site): after the reservation
					// await the read runs a second time and CAN fault
					// independently — a `BLOCKED:` refusal must rethrow (the
					// one-use authorization is gone AND the state is corrupt),
					// while an fs fault degrades and this STAGE_A_REQUIRED
					// refusal fires exactly as before.
					await _internals.readPrReviewReentryBindingContextSafe(
						directory,
						input.sessionID,
					)
				) {
					throw new Error(
						`TASK_WORKFLOW_STAGE_A_REQUIRED: cannot dispatch ${targetAgent} without a task workflow because its one-use PR-review re-entry authorization was already consumed or is unavailable. Issue a fresh authorization immediately before the direct Task dispatch.`,
					);
				}
			}
			for (const taskId of candidateTaskIds) {
				const workflow = getTaskWorkflowSnapshot(
					await readTaskEvidence(directory, taskId),
				);
				if (
					taskId === resolvedTaskId &&
					(await isCouncilGateActive(directory, config.council))
				) {
					if (!stageBSession.taskCouncilWorkflowGeneration) {
						stageBSession.taskCouncilWorkflowGeneration = new Map();
					}
					if (!stageBSession.taskCouncilWorkflowGeneration.has(taskId)) {
						stageBSession.taskCouncilWorkflowGeneration.set(
							taskId,
							workflow.generation,
						);
					}
				}
				if (targetAgent !== 'reviewer' && targetAgent !== 'test_engineer') {
					generations.set(taskId, workflow.generation);
					continue;
				}
				if (
					workflow.authoritative &&
					(workflow.state === 'pre_check_passed' ||
						workflow.state === 'reviewer_run')
				) {
					generations.set(taskId, workflow.generation);
					// Issue #3032: this dispatch is admitted from the DURABLE
					// workflow, but the settlement loop filters on the session's
					// in-memory view. Repair a lagging view here so a durable-only
					// Stage A writer (recovery tool, or a mechanical write landing
					// on another session's map) can never wedge this dispatch's
					// settlement. Never overwrite an at-or-above view — see
					// isRepairableStageBView.
					if (
						isRepairableStageBView(
							stageBSession.taskWorkflowStates.get(taskId),
							workflow.state,
						)
					) {
						stageBSession.taskWorkflowStates.set(taskId, workflow.state);
						updateTaskWorkflowCache(stageBSession, taskId, workflow);
					}
					continue;
				}
				if (taskId === resolvedTaskId) {
					// Issue #2383 correlated reviewer re-entry: a direct Task
					// dispatch of reviewer/test_engineer may bypass the GENERIC
					// Stage-A task-workflow requirement ONLY through a persisted
					// one-use authorization issued by the PR workflow controller
					// and still bound to the exact active session, role, head,
					// revision digest, and gate generation. No prompt-text
					// inspection is involved; a missing/expired/replayed/stale
					// authorization consumes to null and falls through to the
					// normal Stage-A error below. This is a Stage-A-ONLY
					// exemption: the council gate above, the background-task
					// block, acceptance-criteria enforcement, and every other
					// check in this hook remain fully authoritative.
					const { reserveActivePrReviewReentryAuthorization } = await import(
						'./pr-workflow-gate.js'
					);
					// #3502 review (PRR-009), corrected #3516 item 8 (AC9):
					// capacity pre-flight before consuming the one-use token
					// (same rationale as the standalone site) — BEST-EFFORT
					// across the reservation await below: concurrent
					// dispatches can fill the fence between this check and
					// the remember call, so the remember-time
					// STAGE_B_CONTEXT_CAPACITY throw can still fire and burn
					// the consumed authorization in that window.
					if (
						!stageBDispatchGenerationsByCallID.has(input.callID) &&
						stageBDispatchGenerationsByCallID.size >=
							MAX_PENDING_CODER_CHANGE_CONTEXTS
					) {
						throw new Error(
							`STAGE_B_CONTEXT_CAPACITY: refusing Stage B dispatch because ${MAX_PENDING_CODER_CHANGE_CONTEXTS} live generation bindings are already tracked`,
						);
					}
					const consumed = await reserveActivePrReviewReentryAuthorization(
						directory,
						input.sessionID,
						{
							role:
								targetAgent === 'test_engineer' ? 'test_engineer' : 'reviewer',
							callID: input.callID,
						},
					);
					if (consumed) {
						rememberStageBDispatchGenerations(
							input.callID,
							input.sessionID,
							generations,
						);
						gateDispatchPrimaryTaskByCallID.set(input.callID, resolvedTaskId);
						stageBDispatchContextByCallID.set(input.callID, {
							taskIds: new Set(generations.keys()),
							expectedVerdictKind:
								targetAgent === 'test_engineer' ? 'TESTED' : 'REVIEWED',
						});
						bindReviewRouteSlots(
							input.callID,
							input.sessionID,
							targetAgent as 'reviewer' | 'test_engineer',
							generations.keys(),
						);
						return;
					}
					// Two distinct remediation fragments (never merged into one
					// literal): rework_required has an architect-legal autonomous
					// exit (issue #2755), every other pre-Stage-A state still gets
					// the attribution-wedge guidance where /swarm recover applies.
					const stageARemediation =
						workflow.state === 'rework_required'
							? 'Remediation: if the Stage B verdict did not require a code change, call recover_rework_task for task ' +
								taskId +
								' (architect-only, audited; requires green secretscan AND sast_scan evidence newer than the verdict — normally from a fresh pre_check_batch run; unavailable when SAST is disabled), then re-dispatch. ' +
								'Otherwise delegate the coder to repair the code, re-run pre_check_batch, and re-dispatch once stage_a_passed has fired.'
							: `Remediation: run pre_check_batch on the task's changed files first. If pre_check_batch passes but the task remains coder_delegated (typical after /swarm reset-session), run /swarm recover ${taskId} to repair Stage A attribution, then re-dispatch.`;
					const handoff =
						targetAgent === 'reviewer'
							? (
									await import('./reviewer-scope-lifecycle.js')
								).describeCollectingReviewerHandoff(
									directory,
									input.sessionID,
									taskId,
								)
							: undefined;
					throw new Error(
						`TASK_WORKFLOW_STAGE_A_REQUIRED: cannot dispatch ${targetAgent} for task ${taskId} from ${workflow.state}. ` +
							`Stage B (${targetAgent}) requires the task to be at pre_check_passed (or later) — a state written only by the stage_a_passed transition, which is emitted when pre_check_batch completes with the task correctly attributed. ` +
							(handoff ?? stageARemediation) +
							(targetAgent === 'reviewer' || targetAgent === 'test_engineer'
								? ` For PR-review re-entry outside the task workflow, issue a one-use authorization with authorize_pr_review_reentry immediately before the Task dispatch.`
								: ''),
					);
				}
			}
			rememberStageBDispatchGenerations(
				input.callID,
				input.sessionID,
				generations,
			);
			gateDispatchPrimaryTaskByCallID.set(input.callID, resolvedTaskId);
			stageBDispatchContextByCallID.set(input.callID, {
				taskIds: new Set(generations.keys()),
				expectedVerdictKind:
					targetAgent === 'test_engineer' ? 'TESTED' : 'REVIEWED',
			});
			bindReviewRouteSlots(
				input.callID,
				input.sessionID,
				targetAgent as 'reviewer' | 'test_engineer',
				generations.keys(),
			);
			return;
		}

		if (targetAgent !== 'coder') return;

		// Only check for the architect session (the orchestrator)
		const session = ensureAgentSession(input.sessionID, undefined, directory);
		if (!session || !session.taskWorkflowStates) return;

		const { getTaskWorkflowSnapshot, readTaskEvidence, readTaskEvidenceState } =
			await import('../gate-evidence');
		const requestedScopeTaskId =
			typeof args.task_id === 'string'
				? args.task_id.trim()
				: typeof args.taskId === 'string'
					? args.taskId.trim()
					: '';
		// Read-only classification comes before generic task-workflow gates. It
		// intentionally creates no binding and consumes no declaration; the exact
		// declaration is revalidated and atomically consumed in prepareCoderScope.
		const classifiedFeedbackScope = isStrictTaskId(requestedScopeTaskId)
			? await resolvePrFeedbackScopeDeclaration(
					directory,
					input.sessionID,
					requestedScopeTaskId,
				)
			: null;
		const resolvedPreflightTaskId = classifiedFeedbackScope
			? null
			: await resolveEvidenceTaskId(args, session, directory);
		const preflightPlan = classifiedFeedbackScope
			? null
			: await loadPlanJsonOnly(directory);
		const preflightTaskId =
			resolvedPreflightTaskId &&
			preflightPlan?.phases.some((phase) =>
				phase.tasks.some((task) => task.id === resolvedPreflightTaskId),
			)
				? resolvedPreflightTaskId
				: null;
		// #2470/#2199: corrupt/unparseable preflight evidence must not silently
		// degrade to state 'idle' (which would skip the coder_delegated check
		// below). Missing evidence keeps the intended fail-open behavior.
		const preflightEvidenceState = preflightTaskId
			? await readTaskEvidenceState(directory, preflightTaskId)
			: null;
		if (preflightEvidenceState?.kind === 'unparseable') {
			const errorName =
				preflightEvidenceState.error instanceof Error
					? preflightEvidenceState.error.name
					: 'UnknownError';
			throw new Error(
				`TASK_EVIDENCE_UNREADABLE: Task ${preflightTaskId} evidence at ${preflightEvidenceState.evidencePath} ` +
					`is corrupt or from an incompatible build (${errorName}); refusing to treat it as idle. ` +
					'Repair or remove the evidence file (repair_gate_evidence) before dispatching.',
			);
		}
		const preflightEvidence =
			preflightEvidenceState?.kind === 'ok'
				? preflightEvidenceState.evidence
				: null;
		const preflightWorkflow = getTaskWorkflowSnapshot(preflightEvidence);
		if (preflightTaskId) {
			await enforceCoderRetryEscalation({
				directory,
				taskId: preflightTaskId,
				generation: preflightWorkflow.generation,
				retryEpoch: preflightWorkflow.retryEpoch,
				retryCount: preflightWorkflow.retryCount,
				retryHistory: preflightWorkflow.retryHistory,
				criticSatisfied: preflightEvidence?.gates.critic_sounding_board != null,
				retryProvenance: preflightWorkflow.retryProvenance,
			});
			if (preflightWorkflow.state === 'coder_delegated') {
				const turboBypass =
					hasActiveTurboMode(input.sessionID) &&
					(await turboMayBypassTask(directory, preflightTaskId));
				if (!turboBypass) {
					throw new Error(
						`STAGE_A_REQUIRED: Task ${preflightTaskId} has an accepted coder mutation that has not passed pre_check_batch. ` +
							'Run Stage A first. If Stage A fails, the task becomes rework_required and the same-task coder may repair it. ' +
							'Do not send known-broken output to reviewer.',
					);
				}
			}
		}

		// Scope preflight is mandatory and independent of the optional workflow
		// gates. It creates a staged binding but does not publish authorization.
		let preparedScope: Awaited<ReturnType<typeof prepareCoderScope>>;
		try {
			preparedScope = await prepareCoderScope(directory, input, args);
		} catch (error) {
			if (preflightTaskId) {
				const emptyScopePreflightFailure =
					error instanceof Error &&
					error.message.includes(
						'coder delegation has no complete, valid, non-empty scope.',
					);
				const explicitEmptyPlanScope =
					emptyScopePreflightFailure &&
					!extractTaskFileDirectives(args).present &&
					(await hasExplicitEmptyPlanScope(directory, preflightTaskId));
				if (explicitEmptyPlanScope && preflightWorkflow.generation === 0) {
					try {
						await settleRejectedEmptyPlanScope(
							directory,
							input,
							preflightTaskId,
							preflightWorkflow.generation,
						);
					} catch (settlementError) {
						logger.criticalWarn(
							`[delegation-gate] empty-scope preflight settlement failed for ${preflightTaskId}: ${settlementError instanceof Error ? settlementError.message : String(settlementError)}`,
						);
					}
				}
				// 2026-11-26 (task 2.16 retry-circuit wedge): a scope-prep
				// REFUSAL means no coder dispatch ever ran — it must not count
				// as a coder retry failure. The pre-fix fallback wrote a
				// `dispatch_no_mutation` transition for EVERY prepareCoderScope
				// error, so gate-side refusals (scope conflicts, malformed
				// dispatch shapes) self-escalated the retry circuit: observed
				// live, one real provider-budget abort plus two refused
				// dispatches reached the bounded retry threshold, burned the
				// critic-guided simplified retry with another refusal, and
				// wedged the task at TASK_RETRY_USER_ESCALATION_REQUIRED with
				// no coder attempt in between. Only the EXPLICIT empty-plan-
				// scope settlement above writes — it is the designed read-only
				// dispatch flow (#2763/#3560), not a failure count. The retry
				// escalation ladder itself runs on every dispatch attempt in
				// enforceCoderRetryEscalation BEFORE the scope preflight and
				// keeps its exact semantics.
			}
			throw error;
		}
		const { taskId: incomingCoderTaskId } = preparedScope;
		if (incomingCoderTaskId) {
			// Structured dispatch-context attribution (Stage A wedge fix): the
			// resolved task id comes from args.task_id / the plan-validated scope
			// resolution, not prompt-text regex, so it survives odd whitespace,
			// agent prefixes, and missing TASK: lines. This is what
			// toolAfter's coder-completion tracking (guardrails/index.ts) reads to
			// set currentTaskId, which gates every Stage A evidence write. The
			// messages-transform regex writer for this field was removed — this is
			// now the sole writer.
			session.lastCoderDelegationTaskId = incomingCoderTaskId;
		}
		const coderEvidence = incomingCoderTaskId
			? await readTaskEvidence(directory, incomingCoderTaskId)
			: null;
		const coderWorkflow = getTaskWorkflowSnapshot(coderEvidence);
		const coderDispatchGeneration = coderWorkflow.generation;
		if (incomingCoderTaskId) {
			if (incomingCoderTaskId !== preflightTaskId) {
				await enforceCoderRetryEscalation({
					directory,
					taskId: incomingCoderTaskId,
					generation: coderWorkflow.generation,
					retryEpoch: coderWorkflow.retryEpoch,
					retryCount: coderWorkflow.retryCount,
					retryHistory: coderWorkflow.retryHistory,
					criticSatisfied: coderEvidence?.gates.critic_sounding_board != null,
					retryProvenance: coderWorkflow.retryProvenance,
				});
			}
		}
		const reserveBackgroundCoderIfNeeded = async (
			maxConcurrent: number,
		): Promise<void> => {
			if (!backgroundSubagentsEnabled || !isBackgroundTrue(args.background)) {
				return;
			}
			// Maintenance point P1 (issue #2104): reconcile stale delegations and
			// expired reservation leases right before admission. Best-effort with a
			// tight 1 s lock bound — on contention or failure the inline
			// proven-terminal reconciliation inside reserveBackgroundCoderSlot
			// still guards admission, and another maintenance point will finish
			// the wider reclaim later.
			try {
				await _internals.maintainBackgroundDelegationsForDispatch(directory, {
					lockTimeoutMs: 1_000,
					reason: 'admission',
				});
			} catch (error) {
				logger.warn(
					`[delegation-gate] pre-admission background maintenance skipped: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			const occupiedTaskIds = [...session.taskWorkflowStates.entries()]
				.filter(([, state]) => state === 'coder_delegated')
				.map(([taskId]) => taskId);
			const claim = await _internals.reserveBackgroundCoderSlotForDispatch(
				directory,
				{
					parentSessionId: input.sessionID,
					planTaskId: incomingCoderTaskId || null,
					callID: input.callID,
					maxConcurrent,
					occupiedTaskIds,
					// The reservation seeds generation 1 (the first launch attempt)
					// regardless of the task's WORKFLOW retry generation: the lease
					// generation tracks only launch attempts (PR #2091 semantics),
					// and the bind site couples it to the record's actual launch
					// generation. Seeding the workflow generation here would make a
					// retry dispatch (workflow generation >= 2) refuse its own bind
					// (generation may only move forward), leaking the reservation.
				},
			);
			if (!claim.ok) {
				const detail = claim.detail ? ` ${claim.detail}` : '';
				const code =
					claim.reason === 'capacity'
						? 'PARALLEL_SLOTS_EXHAUSTED'
						: claim.reason === 'duplicate_task' ||
								claim.reason === 'duplicate_call'
							? 'BACKGROUND_CODER_TASK_RESERVED'
							: 'BACKGROUND_CODER_RESERVATION_UNCERTAIN';
				throw new Error(
					`${code}: background coder admission was blocked (${claim.reason}).${detail}`,
				);
			}
			backgroundCoderReservationByCallID.set(input.callID, claim.reservation);
		};
		if (preparedScope.kind === 'pr_feedback') {
			// Review F-007: outside the wave gate, so check it does not write
			// files a running Epic wave owns. Sentinel-first: no I/O beyond one
			// existsSync when Epic is off.
			if (_internals.epicSentinelExists(directory)) {
				const conflict = _internals.resolveEpicPrFeedbackConflict(
					directory,
					preparedScope.declaredFiles,
				);
				if (conflict) throw new Error(`${conflict.code}: ${conflict.message}`);
			}
			await reserveBackgroundCoderIfNeeded(1);
			try {
				if (
					shouldRememberCoderTaskChangeContext(
						preparedScope.declaredFiles,
						args.background,
					)
				) {
					await rememberCoderTaskChangeContext(
						input.callID,
						preparedScope.declaredFiles,
						directory,
						coderDispatchGeneration,
					);
				}
				await publishScopeBinding(
					input.callID,
					directory,
					preparedScope.binding,
				);
				await beginForegroundCoderSettlementIfNeeded(
					input,
					incomingCoderTaskId,
					args.background,
				);
			} catch (error) {
				await releasePrelaunchBackgroundCoderReservation(input.callID);
				clearPublishedScopeBindings(input.callID);
				clearCoderTaskChangeContext(input.callID);
				throw error;
			}
			return;
		}
		const plan = preparedScope.plan;
		// Epic v2 C4: while an epic is open for this plan, its ACTIVE WAVE is
		// the dispatch authority — a coder is admitted only for a wave task
		// whose declared scope stays inside the scope frozen at issue, and the
		// wave (not the execution profile) decides parallelism, isolation and
		// the slot cap. PR-feedback coders returned above (bypass by
		// construction). Gated synchronously: with no open epic this is one
		// existsSync and `null`, and every expression below is the original.
		const epicPolicy = _internals.epicSentinelExists(directory)
			? _internals.resolveEpicDispatchPolicy(
					directory,
					plan,
					incomingCoderTaskId,
					preparedScope.declaredFiles,
				)
			: null;
		if (epicPolicy?.kind === 'reject') {
			throw new Error(`${epicPolicy.code}: ${epicPolicy.message}`);
		}
		const epicWave = epicPolicy?.kind === 'allow' ? epicPolicy : null;
		const profile = plan.execution_profile;
		const parallelEnabled = profile?.parallelization_enabled === true;
		const maxConcurrent = profile?.max_concurrent_tasks ?? 10;
		const effectiveMaxConcurrent = epicWave
			? epicWave.maxConcurrent
			: (session.maxConcurrencyOverride ?? maxConcurrent);
		// #1674 v8 AUTOMATIC FALLBACK (acceptance criterion 4): parallel mode
		// additionally requires the active phase's pending tasks to be PROVABLY
		// file-disjoint. The gate computes the verdict inline via the same pure
		// helper the architect's `plan_conflict_check` tool uses; conflicts or
		// unknown scopes → serial by default, with no architect discretion.
		// (An epic wave carries its own verdict from its frozen scopes.)
		const scopeAllowsParallel =
			epicWave === null && scopeVerdictAllowsParallel(directory, plan);
		// Standard worktree isolation remains active even when the concurrency
		// verdict falls back to serial. F-014: coupling isolation to
		// `scopeAllowsParallel` made overlapping/unknown scopes run in the project
		// root, defeating the safety boundary that serial fallback is meant to keep.
		const parallelWorktreeIsolationActive =
			epicWave === null &&
			parallelEnabled &&
			effectiveMaxConcurrent > 1 &&
			!hasActiveLeanTurbo(input.sessionID);
		// Epic v2 C3 (M-b): a coder of an open git epic is always isolated in a
		// worktree (degradation refused below), whatever the profile says.
		const epicIsolationRequired = epicWave?.isolate === true;
		const standardWorktreeIsolationActive = epicWave
			? epicWave.isolate
			: parallelWorktreeIsolationActive;
		// Parallel gate exemptions and slot accounting additionally require the
		// pending tasks (an epic: the wave's unresolved tasks) to be provably
		// disjoint.
		const parallelModeActive = epicWave
			? epicWave.parallel
			: parallelWorktreeIsolationActive && scopeAllowsParallel;
		const criticPolicy = resolvePlanCriticPolicyForExecution(
			directory,
			plan,
			session.qaGateSessionOverrides ?? {},
		);
		logger.log(
			`[delegation-gate] critic_pre_plan policy task=${incomingCoderTaskId ?? 'unknown'} required=${criticPolicy.required} source=${criticPolicy.source}`,
		);
		if (criticPolicy.required) {
			await assertPlanCriticApprovedForExecution(directory, plan);
		}
		const incomingCoderDeclaredFiles = preparedScope.declaredFiles;
		const correlatedBinding = preparedScope.binding;

		// Reviewer gate: block coder re-delegation when a prior coder task awaits
		// review. In parallel mode (parallelization_enabled), dispatching a coder
		// for a DIFFERENT dependency-ready task is legitimate, so a coder_delegated
		// task only blocks a coder for the SAME task (a true re-delegation that would
		// skip review). The slot cap below bounds total in-flight unreviewed coders.
		for (const task of plan.phases.flatMap((phase) => phase.tasks)) {
			const taskId = task.id;
			// #2470/#2199: distinguish corrupt evidence from missing evidence.
			// Missing keeps the intended fail-open (idle) handling. Corrupt
			// evidence for the task being re-delegated fails closed below; for
			// OTHER tasks it keeps today's idle handling with a bounded warning
			// so one corrupt file cannot block dispatch for unrelated tasks.
			const evidenceState = await readTaskEvidenceState(directory, taskId);
			if (evidenceState.kind === 'unparseable') {
				if (incomingCoderTaskId && taskId === incomingCoderTaskId) {
					const errorName =
						evidenceState.error instanceof Error
							? evidenceState.error.name
							: 'UnknownError';
					throw new Error(
						`TASK_EVIDENCE_UNREADABLE: Task ${taskId} evidence at ${evidenceState.evidencePath} ` +
							`is corrupt or from an incompatible build (${errorName}); refusing to treat it as idle. ` +
							'Repair or remove the evidence file (repair_gate_evidence) before dispatching.',
					);
				}
				logger.warn(
					`[delegation-gate] Task ${taskId} evidence at ${evidenceState.evidencePath} is corrupt or from an incompatible build — treating as idle for this dispatch. Repair it before the task's next delegation.`,
				);
			}
			const durableWorkflow = getTaskWorkflowSnapshot(
				evidenceState.kind === 'ok' ? evidenceState.evidence : null,
			);
			const state = durableWorkflow.authoritative
				? durableWorkflow.state
				: 'idle';
			session.taskWorkflowStates.set(taskId, state);
			updateTaskWorkflowCache(session, taskId, durableWorkflow);
			if (state !== 'coder_delegated') continue;

			// Before blocking, verify this coder_delegated state is from the CURRENT session.
			// If there's no evidence of a coder delegation for this task in the current
			// session's delegation chains, the state is inherited from a prior session — reset it.
			// We use sessionRehydratedAt as the freshness threshold: any delegation chain
			// entry older than rehydration time is from the prior session. For non-rehydrated
			// sessions (sessionRehydratedAt=0), we fall back to lastPhaseCompleteTimestamp.
			const freshnessThreshold =
				session.sessionRehydratedAt > 0
					? session.sessionRehydratedAt
					: (session.lastPhaseCompleteTimestamp ?? 0);
			const delegationChains =
				swarmState.delegationChains.get(input.sessionID) ?? [];
			const hasCurrentSessionCoderDelegation = delegationChains.some(
				(d) =>
					stripKnownSwarmPrefix(d.to) === 'coder' &&
					d.timestamp > freshnessThreshold,
			);
			if (!durableWorkflow.authoritative && !hasCurrentSessionCoderDelegation) {
				// Stale state from prior session — reset to idle and allow the delegation
				session.taskWorkflowStates.set(taskId, 'idle');
				logger.warn(
					`[delegation-gate] Reset stale coder_delegated state for task ${taskId} — ` +
						`no coder delegation found in current session.`,
				);
				continue; // Skip this task, don't block
			}

			// Turbo mode bypasses the block — but Tier 3 tasks are never bypassed
			if (
				hasActiveTurboMode(input.sessionID) &&
				(await turboMayBypassTask(directory, taskId))
			) {
				continue;
			}

			// Parallel-mode exemption: a coder for a DIFFERENT task does not block.
			// Re-delegating the SAME unreviewed task still falls through and throws.
			if (
				parallelModeActive &&
				incomingCoderTaskId &&
				taskId !== incomingCoderTaskId
			) {
				continue;
			}

			throw new Error(
				`STAGE_A_REQUIRED: Task ${taskId} has an accepted coder mutation that has not passed pre_check_batch. ` +
					'Run Stage A first. If Stage A fails, the task becomes rework_required and the same-task coder may repair it. ' +
					'Do not send known-broken output to reviewer.',
			);
		}

		// Parallel slot cap: bound the number of concurrently-unreviewed coders to
		// max_concurrent_tasks so the architect cannot outrun the review gates. The
		// cap applies whenever parallel mode is active, independent of whether the
		// incoming coder's task id is parseable — an unresolvable task id must not be
		// a way to slip past the cap and oversubscribe in-flight coders (F-001).
		if (parallelModeActive) {
			let coderDelegatedCount = 0;
			for (const s of session.taskWorkflowStates.values()) {
				if (s === 'coder_delegated') coderDelegatedCount++;
			}
			if (coderDelegatedCount >= effectiveMaxConcurrent) {
				throw new Error(
					`PARALLEL_SLOTS_EXHAUSTED: ${coderDelegatedCount} coder task(s) are awaiting review ` +
						`(max_concurrent_tasks=${effectiveMaxConcurrent}). Dispatch reviewer/test_engineer for an ` +
						`in-flight coder task before starting another coder.`,
				);
			}
		}

		if (standardWorktreeSerializationSessions.has(input.sessionID)) {
			// FR-104 SC-111/SC-112: Before rejecting, check if the serialized session
			// should be released due to TTL expiry or dispatch-count threshold.
			// This makes the release check reachable through the public gating path
			// (not just via precreateStandardWorktreeSession directly).
			checkStandardWorktreeSerializationRelease(
				input.sessionID,
				resolveWorktreeIsolationConfig(config),
			);
			// After release check, re-evaluate — if TTL/count released it, allow through
			if (standardWorktreeSerializationSessions.has(input.sessionID)) {
				throw new Error(
					'STANDARD_WORKTREE_ISOLATION_SERIALIZED: prior standard worktree isolation setup failed in this session; wait for the active coder task to finish before dispatching another coder.',
				);
			}
		}

		// Background coder dispatch: reserve a slot and record task context.
		// The 5-store durable ownership system protects the resulting worktree.
		await reserveBackgroundCoderIfNeeded(
			parallelModeActive ? effectiveMaxConcurrent : 1,
		);
		try {
			if (!parallelModeActive) {
				if (
					shouldRememberCoderTaskChangeContext(
						incomingCoderDeclaredFiles,
						args.background,
					)
				) {
					await rememberCoderTaskChangeContext(
						input.callID,
						incomingCoderDeclaredFiles,
						directory,
						coderDispatchGeneration,
					);
				}
			}

			// Standard (non-background) coder: check worktree isolation and
			// short-circuit when no isolated worktree is configured.
			if (!standardWorktreeIsolationActive) {
				if (
					shouldRememberCoderTaskChangeContext(
						incomingCoderDeclaredFiles,
						args.background,
					)
				) {
					await rememberCoderTaskChangeContext(
						input.callID,
						incomingCoderDeclaredFiles,
						directory,
						coderDispatchGeneration,
					);
				}
				await publishScopeBinding(input.callID, directory, correlatedBinding);
				await beginForegroundCoderSettlementIfNeeded(
					input,
					incomingCoderTaskId,
					args.background,
				);
				return;
			}

			const resolvedTaskId = incomingCoderTaskId;
			// FR-102: pass declared scope (from pending map populated by FILE: extraction
			// or prior declare_scope) so provisionWorktree can materialize it into the
			// lane's .swarm/scopes/ for durability across plugin restart.
			const laneScope = correlatedBinding.files;
			const precreate = precreateStandardWorktreeSession({
				...(epicIsolationRequired ? { isolationRequired: true } : {}),
				config,
				directory,
				parentSessionID: input.sessionID,
				callID: input.callID,
				taskId: resolvedTaskId ?? sanitizeWorktreeTaskId(input.callID),
				planTaskId: resolvedTaskId ?? undefined,
				reservationId:
					backgroundCoderReservationByCallID.get(input.callID)?.reservationId ??
					buildBackgroundCoderReservationId({
						parentSessionId: input.sessionID,
						planTaskId: resolvedTaskId,
						callID: input.callID,
					}),
				generation: coderDispatchGeneration,
				description:
					typeof args.description === 'string' ? args.description : undefined,
				outputArgs: args,
				scope:
					laneScope && laneScope.length > 0 && resolvedTaskId
						? { taskId: resolvedTaskId, files: laneScope }
						: undefined,
			});
			// Epic v2 C3: an epic coder's isolation failure is refused as
			// EPIC_ISOLATION_DEGRADED (carrying the original error); without an
			// open epic the promise is awaited exactly as before.
			await (epicIsolationRequired
				? precreate.catch((error: unknown) => {
						throw new Error(
							epicIsolationDegradedMessage(
								incomingCoderTaskId ?? 'unknown',
								error instanceof Error ? error.message : String(error),
							),
						);
					})
				: precreate);
			const standardDispatch = standardWorktreeByCallID.get(input.callID);
			if (standardDispatch) {
				if (resolvedTaskId) {
					try {
						const childSessionId =
							typeof args.task_id === 'string' ? args.task_id.trim() : '';
						if (!childSessionId || childSessionId === input.sessionID) {
							throw new Error(
								'SCOPE_CHILD_IDENTITY_MISSING: worktree dispatch did not return a distinct child session id',
							);
						}
						// Materialize the current authoritative plan in the isolated root via
						// the ledger-aware writer. Strict child authorization never trusts a
						// binding-era snapshot or a raw hand-written plan projection.
						await savePlan(standardDispatch.handle.worktreePath, plan, {
							preserveCompletedStatuses: false,
						});
						const childBinding = deriveChildScopeBinding(correlatedBinding, {
							childDirectory: standardDispatch.handle.worktreePath,
							childSessionId,
							parentCallId: input.callID,
						});
						await publishScopeBinding(
							input.callID,
							standardDispatch.handle.worktreePath,
							childBinding,
						);
						const childSession = ensureAgentSession(
							childSessionId,
							'coder',
							standardDispatch.handle.worktreePath,
						);
						childSession.currentTaskId = childBinding.taskId;
						childSession.declaredCoderScope = [...childBinding.files];
					} catch (error) {
						clearPublishedScopeBindings(input.callID);
						await cleanupStandardWorktreeForCallId(
							input.callID,
							'denied',
							directory,
							resolveWorktreeIsolationConfig(config).worktree_dir,
						);
						throw error;
					}
				}
				// Record task-change context for the isolated worktree path.
				if (
					shouldRememberCoderTaskChangeContext(
						incomingCoderDeclaredFiles,
						args.background,
					)
				) {
					await rememberCoderTaskChangeContext(
						input.callID,
						incomingCoderDeclaredFiles,
						standardDispatch.handle.worktreePath,
						coderDispatchGeneration,
					);
				}
			} else {
				if (epicIsolationRequired) {
					throw new Error(
						epicIsolationDegradedMessage(
							incomingCoderTaskId ?? 'unknown',
							getStandardWorktreeDegradationReason(input.sessionID)?.reason ??
								'no isolated worktree was provisioned (worktree.policy is "disabled", or the session was released from serialized mode)',
						),
					);
				}
				// Isolation may degrade to the project root; capture only after the
				// provisioning attempt and before the upstream coder begins execution.
				if (
					shouldRememberCoderTaskChangeContext(
						incomingCoderDeclaredFiles,
						args.background,
					)
				) {
					await rememberCoderTaskChangeContext(
						input.callID,
						incomingCoderDeclaredFiles,
						directory,
						coderDispatchGeneration,
					);
				}
				// Issue #2271 bug 1: when this coder is running un-isolated because
				// worktree isolation degraded (not because the user disabled it),
				// record a durable event so a later dispatch_no_mutation outcome is
				// explainable from the ledger instead of looking like the coder
				// did nothing.
				const degradation = getStandardWorktreeDegradationReason(
					input.sessionID,
				);
				if (degradation) {
					try {
						appendCoreEventSync(directory, {
							type: 'worktree_isolation_degraded',
							timestamp: new Date().toISOString(),
							sessionId: input.sessionID,
							callId: input.callID,
							taskId: incomingCoderTaskId,
							// PR-review PRR-014: the reason embeds git stderr /
							// session-create error text whose producers are not
							// all length-bounded — cap the durable ledger copy.
							reason:
								degradation.reason.length > 500
									? `${degradation.reason.slice(0, 500)}… (truncated)`
									: degradation.reason,
							degradedAt: new Date(degradation.at).toISOString(),
						});
					} catch (eventError) {
						logger.log(
							`[delegation-gate] worktree_isolation_degraded event write failed: ${
								eventError instanceof Error
									? eventError.message
									: String(eventError)
							}`,
						);
					}
				}
				await publishScopeBinding(input.callID, directory, correlatedBinding);
			}
			await beginForegroundCoderSettlementIfNeeded(
				input,
				incomingCoderTaskId,
				args.background,
				standardDispatch
					? {
							callID: standardDispatch.callID,
							parentSessionId: standardDispatch.parentSessionID,
							taskId: incomingCoderTaskId,
							planTaskId: standardDispatch.planTaskId ?? null,
							worktreePath: standardDispatch.handle.worktreePath,
							branchName: standardDispatch.handle.branchName,
							worktreeId: standardDispatch.handle.id,
							worktreeSessionId: standardDispatch.handle.sessionId,
							mergeStrategy: standardDispatch.mergeStrategy,
							laneIndex: standardDispatch.laneIndex,
							worktreeDir: standardDispatch.worktree_dir ?? null,
							reservationId: standardDispatch.reservationId,
							generation: standardDispatch.generation,
							canonicalBranch: standardDispatch.canonicalBranch,
							canonicalPath: standardDispatch.canonicalPath,
							provisioningOwner: exactProvisioningOwnerForBackgroundDescriptor(
								standardDispatch.provisioningOwner,
							),
						}
					: undefined,
			);
		} catch (error) {
			await releasePrelaunchBackgroundCoderReservation(input.callID);
			clearPublishedScopeBindings(input.callID);
			clearCoderTaskChangeContext(input.callID);
			throw error;
		}
	};

	// toolAfter: resets qaSkip fields and advances task states based on delegation type
	// #3564: per-call defer signals for the structural retirement backstop.
	// The background block below adds a callID when (and only when) that
	// call's marker ownership transfers to the completion observer: a durable
	// correlation record that is live, gate-bearing, and observer-consumable.
	// Every other exit path flushes in toolAfter's finally, which consumes its
	// OWN call's entry — a Set, not a slot, so concurrently-deferring calls can
	// never overwrite one another's signals.
	const deferredRouteRetirements = new Set<string>();
	// Uses stored input args from guardrails when available, falls back to delegationChains
	const toolAfterInner = async (
		input: {
			tool: string;
			sessionID: string;
			callID: string;
			args?: Record<string, unknown>;
		},
		_output: unknown,
	): Promise<void> => {
		const normalized = normalizeToolName(input.tool);
		const isTaskTool = isTaskToolId(input.tool);
		if (!input.sessionID) {
			if (isTaskTool && !outputLooksLikeBackgroundRunning(_output))
				clearPublishedScopeBindings(input.callID);
			return;
		}
		const session = swarmState.agentSessions.get(input.sessionID);
		if (!session) {
			if (isTaskTool && !outputLooksLikeBackgroundRunning(_output))
				clearPublishedScopeBindings(input.callID);
			return;
		}

		// Detect task tool calls
		// Cache council-active status; if true, per-task Stage B advancement is
		// replaced by the council verdict path — reviewer/test_engineer may still
		// be dispatched as council members but do not advance state via the
		// Stage B barrier. The advancement event is the council verdict (handled
		// in the submit_council_verdicts branch below).
		// isCouncilGateActive returns false when the plan or QA gate profile is
		// missing, which is the safe default. Pass session overrides so an
		// operator-applied `/swarm qa-gates override council_mode=true` is
		// honoured without requiring a full set_qa_gates call.
		const { qaGateSessionOverrides } = ensureAgentSession(
			input.sessionID,
			undefined,
			directory,
		);
		const councilActive = await isCouncilGateActive(
			directory,
			config.council,
			qaGateSessionOverrides ?? {},
		);

		// Council branch: handle submit_council_verdicts tool calls. Records the verdict on the
		// session, and if APPROVE + allCriteriaMet + zero required fixes, advances the
		// task to 'complete'. State machine still requires pre_check_passed (Stage A).
		if (normalized === 'submit_council_verdicts') {
			try {
				// _output may be a string (older runtimes) or already-parsed object.
				const parsed =
					typeof _output === 'string' ? JSON.parse(_output) : _output;
				const result = parsed as {
					success?: boolean;
					overallVerdict?: 'APPROVE' | 'REJECT' | 'CONCERNS';
					allCriteriaMet?: boolean;
					requiredFixesCount?: number;
					roundNumber?: number;
					// Quorum metadata: present on success responses from
					// submit_council_verdicts. Used downstream to validate the
					// fast-path APPROVE has sufficient distinct members.
					quorumSize?: number;
				} | null;
				if (
					result &&
					typeof result === 'object' &&
					result.success === true &&
					typeof result.overallVerdict === 'string'
				) {
					const directArgs = input.args as Record<string, unknown> | undefined;
					const storedArgs = getStoredInputArgs(input.callID) as
						| Record<string, unknown>
						| undefined;
					const taskIdRaw = directArgs?.taskId ?? storedArgs?.taskId;
					const taskId = typeof taskIdRaw === 'string' ? taskIdRaw : null;
					if (taskId) {
						if (!session.taskCouncilApproved)
							session.taskCouncilApproved = new Map();
						// Preserve a prior reward dedup flag: this .set overwrites the
						// entry on every submit_council_verdicts resolution, so without
						// carrying `rewarded` forward a re-submission for an already-
						// rewarded task would clear the guard and reward twice (A.4
						// requires at-most-once per task).
						const priorRewarded =
							session.taskCouncilApproved.get(taskId)?.rewarded === true;
						session.taskCouncilApproved.set(taskId, {
							verdict: result.overallVerdict,
							roundNumber:
								typeof result.roundNumber === 'number' ? result.roundNumber : 1,
							// ?? 1: conservative fallback when the tool result lacks
							// quorumSize (e.g. older tool versions). The fast-path
							// will reject this against the default minimumMembers=3.
							quorumSize:
								typeof result.quorumSize === 'number' ? result.quorumSize : 1,
							rewarded: priorRewarded,
						});
						if (
							councilActive &&
							result.overallVerdict === 'APPROVE' &&
							result.allCriteriaMet === true &&
							(result.requiredFixesCount ?? 0) === 0
						) {
							pushAdvisory(
								session,
								`Council approved task ${taskId}. Call update_task_status with status="completed" so the central plan/evidence transaction can commit it.`,
							);
						}
					}
				}
			} catch (err) {
				logger.log(
					`[delegation-gate] toolAfter submit_council_verdicts: failed to parse output: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			// Return early — gate-evidence recording (inside the Task branch below)
			// does not apply to submit_council_verdicts: it is a synthesis tool, not a gate
			// delegation, and 'submit_council_verdicts' is not in the gateAgents list.
			return;
		}

		if (isTaskTool) {
			// The delegated tool has returned (success or failure). Revoke the exact
			// Task-call authorization before any merge/QA bookkeeping runs.
			// Primary source: input.args from OpenCode's tool.execute.after hook (authoritative)
			// Fallback: stored args from guardrails toolBefore (legacy path)
			const standardDispatch = standardWorktreeByCallID.get(input.callID);
			const directArgsRaw = input.args as Record<string, unknown> | undefined;
			const directArgs = directArgsRaw ? { ...directArgsRaw } : undefined;
			if (standardDispatch && directArgs) {
				if (standardDispatch.planTaskId) {
					directArgs.task_id = standardDispatch.planTaskId;
				} else {
					delete directArgs.task_id;
				}
			}
			const storedArgs = getStoredInputArgs(input.callID) as
				| Record<string, unknown>
				| undefined;
			const subagentType =
				directArgs?.subagent_type ?? storedArgs?.subagent_type;
			const backgroundResultIsRunning =
				outputLooksLikeBackgroundRunning(_output);

			// Issue #1151: background swarm Task handling.
			// A background swarm Task returns a "running" placeholder; it must NEVER advance
			// Stage B or record completed gate evidence here. Detect background from args
			// (direct or stored) or from the result shape, scoped to swarm roles.
			//   - PR 1 (flag OFF): defensive belt-and-suspenders — bail before any advancement.
			//   - PR 2 Stage A (flag ON): additionally record a DURABLE pending delegation so a
			//     later (Stage B) trusted completion can be correlated. Still no gate effect.
			// Either way: clean up stored args so the callID entry does not leak, then bail.
			// A terminal failure must not record a
			// pending delegation — there is no later trusted completion to correlate.
			const outputTerminalState = (_output as { state?: string } | undefined)
				?.state;
			const isTerminalFailure =
				outputTerminalState === 'failed' ||
				outputTerminalState === 'error' ||
				outputTerminalState === 'cancelled' ||
				outputTerminalState === 'canceled';
			if (
				!isTerminalFailure &&
				typeof subagentType === 'string' &&
				isKnownCanonicalRole(stripKnownSwarmPrefix(subagentType)) &&
				(isBackgroundTrue(directArgs?.background) ||
					isBackgroundTrue(storedArgs?.background) ||
					backgroundResultIsRunning)
			) {
				const coderReservation = backgroundCoderReservationByCallID.get(
					input.callID,
				);
				let backgroundRecordDurable = !backgroundSubagentsEnabled;
				let backgroundOwnershipDurable = backgroundRecordDurable;
				let backgroundCorrelationConflict = false;
				if (backgroundSubagentsEnabled) {
					const protectUntrackedBackgroundWorktree = async (
						taskId: string | null | undefined,
						reason: string,
					): Promise<{ detail: string; durable: boolean }> => {
						if (!standardDispatch) {
							return {
								detail: 'no isolated worktree ownership tag was available',
								durable: false,
							};
						}
						let detail: string;
						let durable = false;
						try {
							const preserved =
								await _wtiInternals.preserveBackgroundWorktreeOwnershipForCallId(
									input.callID,
								);
							durable = preserved.outcome === 'preserved';
							detail = durable
								? `ownership tag ${preserved.tag} at ${preserved.ref}`
								: `ownership preservation failed: ${preserved.error ?? preserved.outcome}`;
						} catch (err) {
							detail = `ownership preservation threw: ${err instanceof Error ? err.message : String(err)}`;
						}
						recordWorktreeMergeFailure(taskId ?? undefined, {
							outcome: 'failed',
							stage: 'background-correlation-persist',
							message:
								`${reason}; ${detail}. ` +
								'Automatic orphan reclamation is blocked until the dispatch is recovered.',
							worktreePath: standardDispatch.handle.worktreePath,
							branch: standardDispatch.handle.branchName,
							queuedAt: Date.now(),
						});
						return { detail, durable };
					};
					try {
						const { extractDispatchIds } = await import(
							'../background/task-envelope.js'
						);
						const { buildPromptSnapshot, findByCorrelationIdDetailed } =
							await import('../background/pending-delegations.js');
						// Issue #2472 W7: the ASYNC twin — binding the sync capture here
						// would put a sync git spawn back on the hot toolAfter path.
						const { captureWorkspaceSnapshotAsync } = await import(
							'../background/workspace-snapshot.js'
						);
						const { subagentSessionId, jobId } = extractDispatchIds(_output);
						if (!subagentSessionId && !backgroundResultIsRunning) {
							await releasePrelaunchBackgroundCoderReservation(input.callID);
							clearPublishedScopeBindings(input.callID);
							clearCoderTaskChangeContext(input.callID);
							if (storedArgs !== undefined) deleteStoredInputArgs(input.callID);
							// #3509: this early return skips the generic toolAfter
							// cleanup below, so retire the call's route-invalidation
							// marker HERE — a no-correlation background dispatch is
							// terminal (no settlement will ever consult it), and
							// settled traffic must leave no registry residue.
							retireRouteInvalidationsForCallInDirectory(
								directory,
								input.callID,
							);
							return;
						}
						if (subagentSessionId) {
							const mergedArgs = { ...(storedArgs ?? {}), ...directArgs };
							const normalizedSubagentType =
								stripKnownSwarmPrefix(subagentType);
							let evidenceTaskId = await resolveEvidenceTaskId(
								mergedArgs,
								session,
								directory,
								evidenceTaskResolutionOptions(normalizedSubagentType),
							);
							// 2026-11-25 (layer D): workflow generation bound from
							// durable task evidence when the in-memory generation
							// map has no entry for this call/task (task-less SB
							// dispatch resolved only here, in toolAfter).
							let durableWorkflowGeneration: number | undefined;
							if (
								evidenceTaskId === null &&
								normalizedSubagentType === 'critic_sounding_board'
							) {
								// 2026-11-25 swarm_communication_debug (restart-era
								// agent-gate wedge, layer B): a sounding-board dispatch
								// carries NO task_id argument — the task id rides only in
								// free prompt prose, which the strict attribution policy
								// correctly refuses. Before the host-restart era the
								// in-memory session fallback (currentTaskId) supplied the
								// binding; after a restart that map is empty and the
								// record persisted task-less — the completion ingestion is
								// then a no-op by definition (taskId null → no Stage-B
								// evidence side effects) and the SB gate receipt can never
								// land. Durable substitute for the lost session context:
								// the LATEST coder delegation of the SAME parent session —
								// the SB context is the retry escalation of exactly that
								// coder chain. Fail-closed: an uncertain store or no coder
								// delegation keeps null.
								const durableTask =
									await _internals.findLatestCoderTaskForParentSession(
										directory,
										input.sessionID,
									);
								if (
									durableTask.status === 'ok' &&
									durableTask.taskId !== null
								) {
									evidenceTaskId = durableTask.taskId;
									logger.warn(
										`[delegation-gate] sounding-board dispatch (call ${input.callID}) bound task ${evidenceTaskId} via the durable latest-coder fallback: no task_id argument and no in-memory session task context (post-restart shape)`,
									);
									// 2026-11-25 (layer D): the in-memory generation
									// map (stageBDispatchGenerationsByCallID) is filled
									// in the dispatch-preparation path keyed by the
									// RESOLVED task id — which was null for a task-less
									// SB dispatch, so the record would carry NO
									// workflowGeneration and the completion ingestion
									// refuses with TASK_WORKFLOW_GENERATION_REQUIRED
									// forever (live: ses_ded837dfdffe, status
									// ingestion_error, retryable loop, gate receipt
									// never lands). Bind the workflow generation from
									// the durable task evidence at dispatch time —
									// the same fence input the in-memory map would
									// hold.
									try {
										const gateEvidenceModule = await import('../gate-evidence');
										const evidence = await gateEvidenceModule.readTaskEvidence(
											directory,
											evidenceTaskId,
										);
										durableWorkflowGeneration =
											gateEvidenceModule.getTaskWorkflowSnapshot(
												evidence,
											)?.generation;
									} catch {
										// Fail closed: no readable evidence → no
										// generation → the ingestion keeps its
										// refusal instead of binding a wrong fence.
									}
								}
							}
							// 2026-12-03 (consumer field incident, session 4cf2e1b2): see
							// resolveGateWorkspaceScope — a gate dispatched without a live
							// declared coder scope must not fall back to the bare task id
							// while its own prompt names the files under review.
							const scope = resolveGateWorkspaceScope(
								session.declaredCoderScope,
								mergedArgs,
								evidenceTaskId,
							);
							const prHeadShaRaw =
								mergedArgs.prHeadSha ?? mergedArgs.pr_head_sha;
							const prHeadSha =
								typeof prHeadShaRaw === 'string' ? prHeadShaRaw : null;
							const taskChangeContext =
								stripKnownSwarmPrefix(subagentType) === 'coder'
									? coderTaskChangeContextByCallID.get(input.callID)
									: undefined;
							// Hoisted out of the object literal: the fallback capture is
							// async (issue #2472 W7) and must resolve before the record
							// is built.
							const fallbackWorkspace = taskChangeContext
								? { ...taskChangeContext.baseline, prHeadSha, scope }
								: await captureWorkspaceSnapshotAsync(directory, {
										prHeadSha,
										scope,
										captureChangedFileHashes: true,
									});
							// r13 repair (audit P0-2): the binding is the PRE-EXECUTION
							// baseline captured by this gate's toolBefore hook BEFORE
							// the critic child started. The after-hook NEVER re-reads
							// plan.json here — the r11 code did exactly that, so a plan
							// edited between child start and this record write would
							// have re-anchored the binding to the edited plan and let
							// the critic's older APPROVED verdict release it. Fail
							// closed: without a provable pre-execution baseline there
							// is NO binding, and an async APPROVED verdict can never
							// auto-approve (the audited manual escape hatch
							// approve_plan_critic remains).
							let planCriticDispatch: BackgroundPlanCriticDispatch | undefined;
							if (
								normalizedSubagentType === 'critic' &&
								taskIsExplicitPlanCriticGate(mergedArgs)
							) {
								const baseline = planCriticDispatchBaselinesByCallID.get(
									input.callID,
								);
								if (baseline && baseline.parentSessionId === input.sessionID) {
									planCriticDispatch = {
										planStructureHash: baseline.planStructureHash,
										recordedAt: baseline.capturedAt,
										planId: baseline.planId,
										...(baseline.promptContentDigest
											? { promptContentDigest: baseline.promptContentDigest }
											: {}),
									};
								} else {
									logger.warn(
										'[delegation-gate] background plan-critic dispatch has no provable pre-execution plan baseline (missing or foreign baseline for this call); a later async APPROVED verdict will not auto-approve',
									);
								}
								planCriticDispatchBaselinesByCallID.delete(input.callID);
							}
							// Bind the trace the injector minted for this call to the child
							// correlation id (in-memory; NOT a stored record field, so no
							// on-disk format change). Completion-side ack reconciliation
							// reads it back by correlation id.
							bindInjectedTraceToCorrelation(
								input.callID,
								subagentSessionId,
								typeof mergedArgs.prompt === 'string'
									? parseDelegateDirectiveTraceId(mergedArgs.prompt)
									: undefined,
							);
							const pendingInputDraft: RecordPendingInput = {
								correlationId: subagentSessionId,
								jobId,
								subagentSessionId,
								parentSessionId: input.sessionID,
								callID: input.callID,
								normalizedAgent: stripKnownSwarmPrefix(subagentType),
								swarmPrefixedAgent: subagentType,
								planTaskId: evidenceTaskId,
								evidenceTaskId,
								workspace: fallbackWorkspace,
								taskChangeContext,
								// r13 audit repair (P1-3): persist the VALIDATED
								// caller-owned sounding-board category at dispatch,
								// bound to this exact call/child identity, so the
								// async completion path applies the SAME policy input
								// as the sync transport (free text can never override
								// architect metadata; invalid values fall back
								// conservatively).
								...(normalizedSubagentType === 'critic_sounding_board'
									? (() => {
											const category =
												validSoundingBoardCallerCategory(mergedArgs);
											return category
												? { soundingBoardCategory: category }
												: {};
										})()
									: {}),
								// 2026-11-25 (layer D): fall back to the durable
								// workflow generation bound from task evidence for
								// task-less SB dispatches (the in-memory map is keyed
								// by the resolved task id, which was null at
								// dispatch-preparation time).
								workflowGeneration: TASK_GATE_AGENTS.has(normalizedSubagentType)
									? (stageBDispatchGenerationsByCallID
											.get(input.callID)
											?.get(evidenceTaskId ?? '') ??
										(normalizedSubagentType === 'critic_sounding_board'
											? durableWorkflowGeneration
											: undefined))
									: undefined,
								worktree: standardDispatch
									? {
											callID: standardDispatch.callID,
											parentSessionId: standardDispatch.parentSessionID,
											taskId: standardDispatch.taskId,
											planTaskId: standardDispatch.planTaskId ?? null,
											worktreePath: standardDispatch.handle.worktreePath,
											branchName: standardDispatch.handle.branchName,
											worktreeId: standardDispatch.handle.id,
											worktreeSessionId: standardDispatch.handle.sessionId,
											mergeStrategy: standardDispatch.mergeStrategy,
											laneIndex: standardDispatch.laneIndex,
											worktreeDir: standardDispatch.worktree_dir ?? null,
											provisioningOwner:
												exactProvisioningOwnerForBackgroundDescriptor(
													standardDispatch.provisioningOwner,
												),
											reservationId: standardDispatch.reservationId,
											generation: standardDispatch.generation,
											canonicalBranch: standardDispatch.canonicalBranch,
											canonicalPath: standardDispatch.canonicalPath,
										}
									: undefined,
								coderReservationId: coderReservation?.reservationId,
								prompt:
									typeof mergedArgs.prompt === 'string'
										? buildPromptSnapshot(mergedArgs.prompt, delegationMaxChars)
										: undefined,
								planCriticDispatch,
								generation: 1,
							};
							// Issue #2511: owner-replay verification — an unreadable
							// store cannot prove the launch has no existing owner, and
							// treating it as null would let a genuine re-dispatch skip
							// the replay hydration and be misreported as a fresh
							// correlation conflict. Fail closed as "cannot verify
							// owner"; the surrounding catch routes this into the
							// established durability-failure advisory (worktree
							// preserved, task advancement blocked).
							const existingOwnerRead = findByCorrelationIdDetailed(
								directory,
								subagentSessionId,
							);
							if (existingOwnerRead.status === 'uncertain') {
								throw new Error(
									`delegation store unreadable after ${existingOwnerRead.attempts} attempts (${existingOwnerRead.reason}); cannot verify the existing owner for background correlation ${subagentSessionId}`,
								);
							}
							const existingOwner = existingOwnerRead.value;
							const pendingInput =
								existingOwner &&
								hasStableBackgroundReplayIdentity(
									existingOwner,
									pendingInputDraft,
								)
									? hydrateBackgroundReplayInput(
											existingOwner,
											pendingInputDraft,
										)
									: pendingInputDraft;
							const primaryOutcome =
								await _internals.recordPendingDelegationForBackground(
									directory,
									pendingInput,
									{ staleTimeoutMs: backgroundPendingTimeoutMs },
								);
							// #3564: the fallback artifact's record (when the primary write
							// failed) — the observer-ownership decision below must apply the
							// SAME consumable/gate-bearing checks to it as to a primary record
							// (a null-evidence fallback is NOT observer-settleable).
							let fallbackRecord: Awaited<
								ReturnType<
									typeof _internals.writeDelegationFallbackForBackground
								>
							> = null;
							backgroundRecordDurable =
								primaryOutcome.status === 'recorded' ||
								primaryOutcome.status === 'duplicate';
							backgroundCorrelationConflict =
								primaryOutcome.status === 'conflict';
							if (primaryOutcome.status === 'conflict') {
								const preservation = await protectUntrackedBackgroundWorktree(
									evidenceTaskId ?? standardDispatch?.planTaskId,
									'background correlation id conflicts with an existing immutable launch owner',
								);
								const worktreeStatus = !standardDispatch
									? 'No isolated worktree was attached to this conflicting call.'
									: preservation.durable
										? `The current worktree was durably preserved with ${preservation.detail}.`
										: `The current worktree was not durably preserved (${preservation.detail}); automatic reclamation remains blocked pending recovery.`;
								const reservationStatus = coderReservation
									? `The current reservation ${coderReservation.reservationId} was retained and was not bound to the conflicting correlation.`
									: primaryOutcome.record.coderReservationId
										? `No new reservation was present for this replay; the durable owner's reservation ${primaryOutcome.record.coderReservationId} remains unchanged.`
										: 'No current or durable-owner coder reservation was present.';
								backgroundOwnershipDurable = preservation.durable;
								pushAdvisory(
									session,
									`BACKGROUND DELEGATION CORRELATION CONFLICT: ${subagentType} (${subagentSessionId}) collided with a different durable launch owner (parent=${primaryOutcome.record.parentSessionId}, call=${primaryOutcome.record.callID}, agent=${primaryOutcome.record.swarmPrefixedAgent}, task=${primaryOutcome.record.planTaskId ?? 'none'}). Inspect that existing owner and reconcile it before continuing. ${worktreeStatus} ${reservationStatus} No fallback owner was written and no reservation was bound. Do not abort, delete, or re-dispatch this correlation until reconciliation is complete. Do not advance task ${evidenceTaskId ?? 'unknown'} until the collision is resolved.`,
								);
							} else if (primaryOutcome.status === 'failed') {
								fallbackRecord =
									await _internals.writeDelegationFallbackForBackground(
										directory,
										pendingInput,
									);
								backgroundRecordDurable = fallbackRecord !== null;
								if (backgroundRecordDurable) {
									logger.warn(
										`[delegation-gate] background delegation ${subagentSessionId} persisted to the independent fallback artifact after the primary ledger write failed`,
									);
								}
							}
							// #3564: observer-ownership decision for the call's
							// route-invalidation marker. Defer retirement to the
							// completion observer ONLY when a durable correlation
							// record exists that is live, gate-bearing, and
							// observer-consumable (the exact classes the observer's
							// retire-on-confirmed-consumed and the pending-record
							// stale sweep now own end-to-end). Output-running shape
							// is deliberately NOT part of this decision: a
							// terminal-output background dispatch with a live
							// durable record is consumed by the observer too.
							// Recorded/duplicate consult the existing record's
							// status; a failed primary consults the fallback
							// record (freshly written, hence pending).
							if (backgroundRecordDurable) {
								const recordForOwnership =
									primaryOutcome.status === 'failed'
										? fallbackRecord?.record
										: primaryOutcome.record;
								const consumable =
									recordForOwnership?.status === 'pending' ||
									recordForOwnership?.status === 'running' ||
									recordForOwnership?.status === 'completed' ||
									recordForOwnership?.status === 'ingestion_error';
								const gateBearing = recordForOwnership?.evidenceTaskId != null;
								if (consumable && gateBearing) {
									deferredRouteRetirements.add(input.callID);
								}
							}
							if (!backgroundCorrelationConflict && !backgroundRecordDurable) {
								const preservation = await protectUntrackedBackgroundWorktree(
									evidenceTaskId ?? standardDispatch?.planTaskId,
									'both background correlation stores failed',
								);
								backgroundOwnershipDurable = preservation.durable;
								pushAdvisory(
									session,
									`BACKGROUND DELEGATION UNTRACKED: ${subagentType} (${subagentSessionId}) launched, but both durable correlation stores failed. Recovery protection: ${preservation.detail}. Do not advance task ${evidenceTaskId ?? 'unknown'} until the dispatch is recovered.`,
								);
							} else if (!backgroundCorrelationConflict) {
								backgroundOwnershipDurable = true;
								if (coderReservation) {
									const bound =
										await _internals.bindBackgroundCoderReservationForDispatch(
											directory,
											{
												...coderReservation,
												correlationId: subagentSessionId,
												// Bind to the record's launch generation (issue
												// #2104): the reservation tracks exactly the
												// generation that owns the durable correlation.
												generation: pendingInput.generation ?? 1,
											},
										);
									if (!bound) {
										pushAdvisory(
											session,
											`BACKGROUND CODER RESERVATION UNBOUND: task ${evidenceTaskId ?? 'unknown'} is durably tracked, but its pre-launch reservation could not be bound to ${subagentSessionId}. Further coder admission remains fail-closed until completion or recovery reconciles it.`,
										);
									}
								}
								// Issue #4202 AC2/AC7 (D.4): a legacy-dialect background
								// coder opens its durable coder round here, only after its
								// delegation row is durable (a launch refused earlier
								// opens nothing). A native 2.3 or 2.4+ foreground-shaped
								// coder already opened it through beginCoderSettlement.
								if (
									normalizedSubagentType === 'coder' &&
									!nativeV2AsyncSubagents &&
									evidenceTaskId !== null &&
									taskChangeContext?.workflowGeneration !== undefined &&
									!begunCoderSettlementsByCallID.has(input.callID)
								) {
									try {
										const gateEvidenceModule = await import('../gate-evidence');
										// PC-11: a completion that already settled opens no
										// dead round, decided under the evidence lock.
										await gateEvidenceModule.transitionTaskWorkflowEvidence(
											directory,
											evidenceTaskId,
											{
												type: 'dispatch_attempted',
												agentType: 'coder',
												expectedGeneration:
													taskChangeContext.workflowGeneration,
												transitionId: `coder:${input.callID}`,
												context: {
													skipIfTransitionSettled: `background-coder:${subagentSessionId}`,
												},
											},
										);
									} catch (err) {
										const reason =
											err instanceof Error ? err.message : String(err);
										logger.warn(
											`[delegation-gate] background coder round for task ${evidenceTaskId} was not recorded: ${reason}`,
										);
										pushAdvisory(
											session,
											`BACKGROUND CODER ROUND UNRECORDED: task ${evidenceTaskId} dispatch ${input.callID} is durably tracked, but its coder round could not be recorded (${reason}). Its completion falls back to the task-state admission rule. If the completion is later refused or the task stays held as CODER_DISPATCH_IN_PROGRESS, ask the user to run \`/swarm recover ${evidenceTaskId}\`.`,
										);
									}
								}
							}
						} else {
							// No usable correlation id (no jobId and no parseable dispatch
							// envelope). Do not invent an owner. Preserve the isolated
							// worktree durably and tell the architect to fail closed.
							const preservation = await protectUntrackedBackgroundWorktree(
								standardDispatch?.planTaskId,
								'background dispatch returned no trusted correlation id',
							);
							backgroundOwnershipDurable = preservation.durable;
							logger.warn(
								'[delegation-gate] background dispatch had no correlation id (no jobId / no envelope) — not tracked',
							);
							pushAdvisory(
								session,
								`BACKGROUND DELEGATION UNCORRELATED: ${subagentType} launched without a trusted session correlation. Recovery protection: ${preservation.detail}. Do not advance the task until the dispatch is recovered or safely re-dispatched.`,
							);
						}
					} catch (err) {
						const preservation = await protectUntrackedBackgroundWorktree(
							standardDispatch?.planTaskId,
							'background dispatch correlation recording threw',
						);
						backgroundOwnershipDurable = preservation.durable;
						logger.warn(
							`[delegation-gate] background pending recording failed: ${err instanceof Error ? err.message : String(err)}`,
						);
						pushAdvisory(
							session,
							`BACKGROUND DELEGATION DURABILITY FAILURE: ${subagentType} launched, but its completion owner could not be persisted. Recovery protection: ${preservation.detail}. Do not advance the task until the dispatch is recovered.`,
						);
					}
				}
				if (backgroundOwnershipDurable) {
					const provisioningOwner =
						standardDispatch?.provisioningOwner ??
						(standardDispatch?.reservationId !== undefined &&
						standardDispatch?.generation !== undefined
							? {
									reservationId: standardDispatch.reservationId,
									generation: standardDispatch.generation,
									branchName: standardDispatch.handle.branchName,
								}
							: undefined);
					_wtiInternals.removeWorktreeProvisioningOwner(
						directory,
						input.callID,
						provisioningOwner,
					);
				}
				if (
					!backgroundSubagentsEnabled &&
					backgroundResultIsRunning &&
					typeof subagentType === 'string' &&
					stripKnownSwarmPrefix(subagentType) === 'coder'
				) {
					// Issue #4234 (C): the host returned a running placeholder while
					// background tracking is off, so no completion will settle this
					// coder's DISPATCHED WAL. Keep it owned (the task stays blocked)
					// and record the launch shape so recovery refusals name the fix.
					const begun = begunCoderSettlementsByCallID.get(input.callID);
					if (begun?.taskId) {
						try {
							if (
								await markCoderSettlementUntrackedAsync({
									directory,
									taskId: begun.taskId,
									transitionId: begun.transitionId,
								})
							) {
								pushAdvisory(
									session,
									`CODER_DISPATCH_UNTRACKED_ASYNC: task ${begun.taskId} dispatch ${input.callID} returned a running placeholder while background tracking is off, so no completion will settle it and the task stays blocked. ${untrackedAsyncCoderHint(begun.taskId)}`,
								);
							}
						} catch (err) {
							logger.warn(
								`[delegation-gate] untracked background coder marker failed for ${begun.taskId}: ${err instanceof Error ? err.message : String(err)}`,
							);
						}
					}
				}
				if (backgroundRecordDurable) {
					clearCoderTaskChangeContext(input.callID);
					stageBDispatchGenerationsByCallID.delete(input.callID);
					deleteStageBDispatchBindings(
						directory,
						input.sessionID ?? '',
						input.callID,
					);
					gateDispatchPrimaryTaskByCallID.delete(input.callID);
					stageBDispatchContextByCallID.delete(input.callID);
					if (storedArgs !== undefined) deleteStoredInputArgs(input.callID);
				}
				if (!backgroundCorrelationConflict) {
					backgroundCoderReservationByCallID.delete(input.callID);
				}
				if (!backgroundResultIsRunning)
					clearPublishedScopeBindings(input.callID);
				return;
			}
			const foregroundCoderTaskId =
				typeof subagentType === 'string' &&
				stripKnownSwarmPrefix(subagentType) === 'coder'
					? (standardDispatch?.planTaskId ??
						standardDispatch?.taskId ??
						(typeof directArgs?.task_id === 'string'
							? directArgs.task_id
							: typeof storedArgs?.task_id === 'string'
								? storedArgs.task_id
								: null))
					: null;
			// The child has returned, so its exact write lease must end before
			// settlement/merge bookkeeping. A durability failure fences the output;
			// it must not leave the child authorized to create more unattributed work.
			clearPublishedScopeBindings(input.callID);
			try {
				if (typeof subagentType === 'string') {
					try {
						const mergedArgs = { ...(storedArgs ?? {}), ...(directArgs ?? {}) };
						// Audit P0-2: hand the PRE-EXECUTION baseline (captured by
						// toolBefore for this exact call) to the sync recorder so a
						// plan edited while the critic ran cannot be approved by
						// the stale verdict.
						const criticBaseline = planCriticDispatchBaselinesByCallID.get(
							input.callID,
						);
						await recordPlanCriticApprovalSnapshotIfApplicable(
							directory,
							input,
							mergedArgs,
							_output,
							criticBaseline &&
								criticBaseline.parentSessionId === input.sessionID
								? {
										planStructureHash: criticBaseline.planStructureHash,
										planId: criticBaseline.planId,
										promptContentDigest: criticBaseline.promptContentDigest,
									}
								: undefined,
						);
						planCriticDispatchBaselinesByCallID.delete(input.callID);
					} catch (err) {
						logger.warn(
							`[delegation-gate] plan critic approval snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
				}

				// M15 advisory-only: surface delegation-envelope validation issues
				// WITHOUT blocking. toolAfter runs POST-execution (the tool already ran),
				// so this can never reject a delegation. appendDelegationEnvelopeAdvisory
				// runs validateDelegationEnvelope — formerly dead production code — only
				// when the prompt parses as a STRUCTURED envelope; a real free-text
				// delegation is a no-op. planTasks is left empty so an off-plan taskId is
				// never advised; validAgents covers the canonical role set so a genuinely
				// unknown target agent (or a populated-but-malformed specCriteria field)
				// is surfaced.
				if (typeof subagentType === 'string') {
					const advisoryArgs = { ...(storedArgs ?? {}), ...(directArgs ?? {}) };
					const advisoryPrompt = advisoryArgs.prompt;
					if (typeof advisoryPrompt === 'string' && advisoryPrompt.length > 0) {
						appendDelegationEnvelopeAdvisory(session, advisoryPrompt, {
							planTasks: [],
							validAgents: [...ALL_AGENT_NAMES],
						});
					}
				}

				let standardWorktreeSettled = !standardDispatch;
				let coderSettlementCommitted = false;
				// Issue #4233 (R6-1): the settle acked an already-settled
				// transition without writing; the accepted session block is skipped.
				let coderSettlementAckOnly = false;
				let coderSettlementEvidence:
					| Awaited<ReturnType<typeof settleCoderDispatch>>['evidence']
					| null = null;
				// A terminal failure (cancelled/error/failed) must not attempt merge-back.
				// The worktree is preserved for inspection and cleaned up without merging.
				const isStandardWorktreeFailure =
					outputTerminalState === 'cancelled' ||
					outputTerminalState === 'failed' ||
					outputTerminalState === 'error';
				if (standardDispatch && !isStandardWorktreeFailure) {
					const taskChangeContext = coderTaskChangeContextByCallID.get(
						input.callID,
					);
					if (taskChangeContext) {
						// Async (issue #2472 W11/R-1): the changed-files derivation
						// sync-spawned transitively through its internal capture/diff;
						// hook paths use the async twin.
						rememberCoderObservedFiles(
							input.callID,
							await changedFilesSinceSnapshotAsync(
								taskChangeContext.baseline.directory,
								taskChangeContext.baseline,
							),
						);
					}
					// SC-115: Move from active → awaiting-merge BEFORE calling merge-back.
					// The dispatch is removed from standardWorktreeByCallID here and
					// added to awaitingMergeByCallID so /swarm lanes can show the real state.
					// finishStandardWorktreeDispatch removes it from awaitingMergeByCallID
					// after the merge completes (merged/partial/failed); the .catch() below
					// handles the thrown-rejection path.
					standardWorktreeByCallID.delete(input.callID);
					awaitingMergeByCallID.set(input.callID, {
						callID: input.callID,
						parentSessionID: standardDispatch.parentSessionID,
						taskId: standardDispatch.taskId,
						planTaskId: standardDispatch.planTaskId,
						branch: standardDispatch.handle.branchName,
						worktreePath: standardDispatch.handle.worktreePath,
						mergeStrategy: standardDispatch.mergeStrategy,
						queuedAt: Date.now(),
					});
					const observedForMerge = coderObservedFilesByCallID.get(input.callID);
					if (!Array.isArray(observedForMerge)) {
						throw new Error(
							`CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN: isolated task ${standardDispatch.planTaskId ?? standardDispatch.taskId} changed files could not be proven from its clean launch baseline`,
						);
					}
					const settlement = await finishStandardWorktreeDispatch(
						directory,
						standardDispatch,
						config,
						input.callID,
						{
							operationId: `coder:${input.callID}`,
							onBeforeMerge: (provenance) =>
								recordCoderMergeProvenance({
									directory,
									taskId:
										standardDispatch.planTaskId ?? standardDispatch.taskId,
									transitionId: `coder:${input.callID}`,
									provenance,
									observedFiles: observedForMerge,
								}),
							onMerged: async (merged) => {
								const unattributedEmptyScopeMutation =
									hasUnattributedEmptyScopeMutation(
										coderTaskChangeContextByCallID.get(input.callID)
											?.declaredFiles,
										observedForMerge,
									);
								const result = await settleCoderDispatch({
									directory,
									taskId:
										standardDispatch.planTaskId ?? standardDispatch.taskId,
									transitionId: `coder:${input.callID}`,
									accepted:
										observedForMerge.length > 0 ||
										unattributedEmptyScopeMutation,
									testEngineerExempt: isMarkdownOnlyTaskChange(
										coderTaskChangeContextByCallID.get(input.callID)
											?.declaredFiles,
										observedForMerge,
									),
									// #2508: stamp the landing shape on the WAL so the
									// later completeCoderSettlementCleanup pass retains
									// the lane branch instead of deleting it as residue.
									landedUnstaged: merged.strategy === 'squash-unstaged',
									observedFiles: observedForMerge,
									settlementFailed: unattributedEmptyScopeMutation,
								});
								coderSettlementEvidence = result.evidence;
								coderSettlementAckOnly = result.ackOnly === true;
								coderSettlementCommitted = true;
							},
						},
					).catch((err) => {
						const reason = err instanceof Error ? err.message : String(err);
						logger.warn(
							`[delegation-gate] standard worktree merge-back failed for ${standardDispatch.taskId}: ${reason}`,
						);
						// A thrown merge-back is a hard failure: the task's work
						// did not land. Record it so Epic Rule 2 skips the
						// completion marker (same contract as the partial/failed
						// returns inside finishStandardWorktreeDispatch).
						recordWorktreeMergeFailure(
							standardDispatch.planTaskId ?? standardDispatch.taskId,
							{
								outcome: 'failed',
								stage: 'merge-back',
								message: reason,
								worktreePath: standardDispatch.handle.worktreePath,
								branch: standardDispatch.handle.branchName,
								completedAt: Date.now(),
							},
						);
						const dispatchSession = ensureAgentSession(
							standardDispatch.parentSessionID,
							undefined,
							directory,
						);
						pushAdvisory(
							dispatchSession,
							`STANDARD_WORKTREE_MERGE_FAILED: task ${standardDispatch.taskId} preserved at ${standardDispatch.handle.worktreePath}; reason: ${reason}.`,
						);
						// SC-115: Remove from awaiting-merge registry after recording failure.
						awaitingMergeByCallID.delete(input.callID);
					});
					standardWorktreeSettled = settlement?.outcome === 'merged';
				}
				if (standardDispatch && isStandardWorktreeFailure) {
					// Terminal failure: preserve the worktree for inspection, clean up
					// the lane without merge-back, and record the failure.
					//
					// #3888 G2: this branch deletes the active map entry FIRST and
					// then destroys the lane directly — the exact window where a
					// same-task re-dispatch can provision the identical path/branch
					// (its pre-provision collision check no longer sees this
					// dispatch). Re-validate lane ownership BEFORE the map delete,
					// preservation, or any destructive step.
					// #3888 G2 atomicity: hold the provisioning lifecycle lock across
					// classification (a re-dispatch's marker publication takes the
					// same lock, so classification cannot interleave with a
					// publication). Lock failure degrades to the uncertain arm
					// (preservation, retryable).
					// #3903 FB-001/FB-017: use the SAME bounded-wait acquisition as
					// G1 (15s) instead of a single ~150ms try. A short try made
					// ordinary contention deterministically take the uncertain
					// arm, retaining the dead dispatch's map entry and hard-stopping
					// a same-task re-dispatch with PREPROVISION_COLLISION_ACTIVE.
					// The helper uses WORKTREE_LIFECYCLE_LOCK_FILE internally, so
					// there is no duplicated lock-path literal. A synchronous
					// acquisition failure fails closed to the uncertain arm.
					let terminalSuperseding:
						| Awaited<
								ReturnType<typeof _wtiInternals.findSupersedingLaneDispatch>
						  >
						| undefined;
					let terminalLock:
						| Awaited<
								ReturnType<
									typeof _wtiInternals.acquireWorktreeLifecycleLockWithin
								>
						  >
						| undefined;
					let terminalLockFailure: string | undefined;
					try {
						terminalLock =
							await _wtiInternals.acquireWorktreeLifecycleLockWithin(
								directory,
								input.callID,
								_wtiInternals.worktreeCleanupLockWaitMs,
							);
					} catch (error) {
						terminalLockFailure =
							error instanceof Error ? error.message : String(error);
					}
					if (!terminalLock?.acquired) {
						terminalSuperseding = {
							kind: 'uncertain',
							reason: terminalLockFailure
								? `worktree lifecycle lock acquisition failed: ${terminalLockFailure}`
								: 'worktree lifecycle lock busy after bounded wait (teardown classification)',
						};
					} else {
						try {
							terminalSuperseding =
								await _wtiInternals.findSupersedingLaneDispatch(
									directory,
									input.callID,
									standardDispatch.handle.worktreePath,
									standardDispatch.handle.branchName,
								);
						} finally {
							await terminalLock.lock._release?.();
						}
					}
					if (terminalSuperseding && terminalSuperseding.kind !== 'uncertain') {
						// Confirmed re-provision: the lane belongs to a live
						// dispatch. Skip preserve/remove/postMerge entirely
						// (preserve would `git add -A` + commit inside the LIVE
						// lane); drop only our own tracking entries.
						standardWorktreeByCallID.delete(input.callID);
						awaitingMergeByCallID.delete(input.callID);
						recordWorktreeMergeFailure(
							standardDispatch.planTaskId ?? standardDispatch.taskId,
							{
								outcome: 'failed',
								stage: 'task-result',
								message: `task terminated with ${outputTerminalState ?? 'terminal-failure'} (lane re-provisioned by ${terminalSuperseding.kind} ${terminalSuperseding.callID}; teardown skipped)`,
							},
						);
						pushAdvisory(
							ensureAgentSession(
								standardDispatch.parentSessionID,
								undefined,
								directory,
							),
							`STANDARD_WORKTREE_CLEANUP_SKIPPED_REPROVISIONED: dispatch ${input.callID} skipped teardown of lane ${standardDispatch.handle.worktreePath} (${standardDispatch.handle.branchName}) — now owned by ${terminalSuperseding.kind} ${terminalSuperseding.callID}; worktree, branch and live-owner record preserved.`,
						);
					} else if (terminalSuperseding) {
						// Uncertain ownership inventory: fail closed — keep the
						// tracking entries for a later retry, destroy nothing.
						recordWorktreeMergeFailure(
							standardDispatch.planTaskId ?? standardDispatch.taskId,
							{
								outcome: 'failed',
								stage: 'task-result',
								message: `task terminated with ${outputTerminalState ?? 'terminal-failure'} (teardown deferred: ownership inventory uncertain: ${terminalSuperseding.reason})`,
							},
						);
						pushAdvisory(
							ensureAgentSession(
								standardDispatch.parentSessionID,
								undefined,
								directory,
							),
							`STANDARD_WORKTREE_CLEANUP_SKIPPED_REPROVISIONED_OWNERSHIP_UNCERTAIN: dispatch ${input.callID} skipped teardown of lane ${standardDispatch.handle.worktreePath} (${standardDispatch.handle.branchName}) — the ownership inventory was unreadable (${terminalSuperseding.reason}); retry later.`,
						);
					} else {
						// #3888 r2: preserve BEFORE deleting the active entry - the
						// preservation helper looks the dispatch up by callID in the maps
						// (worktree-isolation preserveDirtyWorktreeForCallId) and would
						// otherwise report {outcome:"clean"} without ever inspecting dirty
						// work. The entry is deleted by the cleanup itself.
						const reason = (
							outputTerminalState === 'cancelled' ? 'cancelled' : 'denied'
						) as 'cancelled' | 'denied';
						// #3888 r3: route the destructive tail through
						// cleanupStandardWorktreeForCallId so it runs UNDER the
						// provisioning lifecycle lock across the ENTIRE tail —
						// including removeWorktree's residual-directory deletion —
						// and re-classifies ownership under that lock, catching any
						// re-provision that landed between the G2 classification
						// above and this call. The inline preserve/remove/postMerge
						// sequence previously released its lock before the tail.
						const terminalCleanup =
							await _wtiInternals.cleanupStandardWorktreeForCallId(
								input.callID,
								reason,
								directory,
								standardDispatch.worktree_dir,
							);
						if (
							!terminalCleanup.removedWorktree &&
							!terminalCleanup.skippedReprovisioned &&
							!terminalCleanup.skippedOwnershipUncertain &&
							// #3903 FB-004: a preserved recovery lane OR a
							// preservation failure is intentional (the lane was
							// left in place to protect dirty work), not a removal
							// failure. Without both exclusions the strand store
							// and WORKTREE_LANE_STRANDED advisory misreport them.
							!terminalCleanup.preservedRecoveryLane &&
							!terminalCleanup.preservationFailed
						) {
							// Issue #2599 AC6: typed strand record + diagnostic
							// instead of a silently wedged lane.
							recordDeadLaneReclaim(directory, {
								lanePath: standardDispatch.handle.worktreePath,
								branchName: standardDispatch.handle.branchName,
								parentSessionId: standardDispatch.parentSessionID,
								taskId: standardDispatch.taskId,
								reason: 'worktree removal failed at terminal teardown',
							});
							pushAdvisory(
								ensureAgentSession(
									standardDispatch.parentSessionID,
									undefined,
									directory,
								),
								`WORKTREE_LANE_STRANDED: lane ${standardDispatch.handle.worktreePath} could not be removed at terminal teardown. ` +
									'A child session or system process may hold .swarm/swarm.db (WAL); its DB handle was released via closeProjectDb inside the cleanup attempt. ' +
									'reclaim scheduled at next start.',
							);
						}
						if (terminalCleanup.skippedOwnershipUncertain) {
							// #3888 r4: the inner (locked) classification came back
							// UNCERTAIN — no destructive step ran and the helper
							// RETAINED both tracking entries for a later retry.
							// Keep them: do not delete, do not claim cleanup ran;
							// record the failure and surface the deferral.
							recordWorktreeMergeFailure(
								standardDispatch.planTaskId ?? standardDispatch.taskId,
								{
									outcome: 'failed',
									stage: 'task-result',
									message: `task terminated with ${outputTerminalState ?? 'terminal-failure'} (teardown deferred: ownership inventory uncertain; tracking retained for retry)`,
								},
							);
							pushAdvisory(
								ensureAgentSession(
									standardDispatch.parentSessionID,
									undefined,
									directory,
								),
								`STANDARD_WORKTREE_TASK_FAILED: task ${standardDispatch.taskId} terminated with ${outputTerminalState ?? 'terminal-failure'}; lane teardown deferred (ownership uncertain) and retained for retry.`,
							);
						} else {
							awaitingMergeByCallID.delete(input.callID);
							standardWorktreeByCallID.delete(input.callID);
							recordWorktreeMergeFailure(
								standardDispatch.planTaskId ?? standardDispatch.taskId,
								{
									outcome: 'failed',
									stage: 'task-result',
									message: `task terminated with ${outputTerminalState ?? 'terminal-failure'}`,
								},
							);
							const dispatchSession = ensureAgentSession(
								standardDispatch.parentSessionID,
								undefined,
								directory,
							);
							// #3888 r5: report the ACTUAL cleanup outcome — never
							// claim removal completed when the helper skipped or
							// preserved.
							const terminalOutcomeNote = terminalCleanup.skippedReprovisioned
								? 'lane teardown skipped: re-provisioned by a live dispatch; lane preserved.'
								: terminalCleanup.preservedRecoveryLane
									? 'lane preserved as a recovery lane; no removal performed.'
									: !terminalCleanup.removedWorktree
										? 'worktree preserved; removal did not complete (see cleanup advisories).'
										: terminalCleanup.cleanedBranch
											? 'dirty work preserved pre-removal; worktree and lane branch removed.'
											: 'dirty work preserved pre-removal; worktree removed, lane branch retained.';
							pushAdvisory(
								dispatchSession,
								`STANDARD_WORKTREE_TASK_FAILED: task ${standardDispatch.taskId} terminated with ${outputTerminalState ?? 'terminal-failure'}; ${terminalOutcomeNote}`,
							);
						}
					}
				}

				// Track if we detected reviewer and/or test_engineer via stored args
				let hasReviewer = false;
				let hasTestEngineer = false;

				// Primary path: use stored input args if available
				if (typeof subagentType === 'string') {
					const targetAgent = stripKnownSwarmPrefix(subagentType);

					// Track which agents have been delegated to
					if (targetAgent === 'reviewer') hasReviewer = true;
					if (targetAgent === 'test_engineer') hasTestEngineer = true;

					// When council_mode is enabled, per-task Stage B (reviewer + test_engineer
					// barrier) is replaced by the council verdict path (submit_council_verdicts).
					// Stage B delegations may still occur as part of the 5-member council dispatch,
					// but they do not advance state through the Stage B barrier.
					const standalonePrReviewReentry =
						stageBDispatchContextByCallID.get(input.callID)
							?.standalonePrReviewReentry === true;
					if (!councilActive && !standalonePrReviewReentry) {
						const stageBParallelEnabled = true;

						if (stageBParallelEnabled) {
							// ── PR 2 Stage B parallel path ──────────────────────────────────
							// Order-independent barrier: record each completion independently.
							// Advance to tests_run only when BOTH reviewer and test_engineer
							// have completed. Either may complete first.
							// A terminal failure must never advance Stage B.
							const outputStatus = (_output as { status?: string } | undefined)
								?.status;
							if (
								outputStatus !== 'failed' &&
								!isStandardWorktreeFailure &&
								(targetAgent === 'reviewer' ||
									targetAgent === 'test_engineer') &&
								session.taskWorkflowStates
							) {
								const stageBEligibleStates = [
									'pre_check_passed',
									'reviewer_run',
								] as const;
								type EligibleState = (typeof stageBEligibleStates)[number];

								// FR-007: Try to parse per-task verdicts from dispatch output.
								// When a reviewer or test_engineer covers multiple tasks (set-dispatch),
								// it emits structured verdict lines like:
								//   [REVIEWED] | task-2.1 | APPROVED | ...
								//   [TESTED] | task-2.1 | PASS | ...
								// If parseable, attribute per-task rather than over-attributing to
								// every task in taskWorkflowStates.
								const attributionResult = parsePerTaskVerdicts(
									outputText(_output),
								);
								for (const err of attributionResult.errors) {
									logger.warn(`[delegation-gate] ${err}`);
								}
								// Issue #2817: dropped Stage B settlements must be
								// session-visible. Per-invocation collector; flushed after the
								// settlement loop so the host-log warning is one line per drop
								// class regardless of how many tasks dropped.
								const stageBSettlementDrops = new Map<
									StageBSettlementDropReason,
									string[]
								>();
								do {
									if (attributionResult.verdicts.size === 0) {
										const dispatchCtx = stageBDispatchContextByCallID.get(
											input.callID,
										);
										const expectedTasks = dispatchCtx
											? [...dispatchCtx.taskIds].join(', ')
											: (gateDispatchPrimaryTaskByCallID.get(input.callID) ??
												'unknown');
										logger.warn(
											`[delegation-gate] STAGE_B_ATTRIBUTION_MISSING: ${targetAgent} dispatch for call ${input.callID} returned no structured verdict lines. Expected tasks: ${expectedTasks}. Agent output must include [REVIEWED] or [TESTED] verdict lines.`,
										);
										const failClosedTaskIds = dispatchCtx
											? [...dispatchCtx.taskIds]
											: gateDispatchPrimaryTaskByCallID.has(input.callID)
												? [gateDispatchPrimaryTaskByCallID.get(input.callID)!]
												: [];
										for (const failTaskId of failClosedTaskIds) {
											const failState =
												session.taskWorkflowStates.get(failTaskId);
											if (
												failState &&
												(stageBEligibleStates as readonly string[]).includes(
													failState,
												)
											) {
												session.taskWorkflowStates.set(
													failTaskId,
													'rework_required',
												);
												session.stageBCompletion?.delete(failTaskId);
												logger.warn(
													`[delegation-gate] STAGE_B_ATTRIBUTION_MISSING fail-closed: task ${failTaskId} → rework_required`,
												);
											}
										}
										break;
									}

									const {
										getTaskWorkflowSnapshot,
										isTestEngineerDurablyExempt,
										readTaskEvidence,
										transitionTaskWorkflowEvidence,
									} = await import('../gate-evidence');
									for (const [taskId, state] of session.taskWorkflowStates) {
										if (!attributionResult.verdicts.has(taskId)) continue;
										let effectiveState = state;
										if (
											!(stageBEligibleStates as readonly string[]).includes(
												state,
											)
										) {
											// Issue #3032: the in-memory view may lag the durable
											// evidence when a durable-only writer (recovery tool,
											// or a mechanical Stage A write landing on another
											// session's map) advanced the task between dispatch
											// and settlement. Re-read durable for THIS
											// verdict-carrying, in-context task only; a genuinely
											// ineligible durable state still skips (fail-closed),
											// and an at-or-above in-memory view is never
											// downgraded (isRepairableStageBView).
											const dispatchCtxTasks =
												stageBDispatchContextByCallID.get(
													input.callID,
												)?.taskIds;
											if (dispatchCtxTasks?.has(taskId)) {
												const durableSnapshot = getTaskWorkflowSnapshot(
													await readTaskEvidence(directory, taskId),
												);
												if (
													durableSnapshot.authoritative &&
													(stageBEligibleStates as readonly string[]).includes(
														durableSnapshot.state,
													) &&
													isRepairableStageBView(
														state,
														durableSnapshot.state as EligibleState,
													)
												) {
													session.taskWorkflowStates.set(
														taskId,
														durableSnapshot.state,
													);
													updateTaskWorkflowCache(
														session,
														taskId,
														durableSnapshot,
													);
													effectiveState = durableSnapshot.state;
													logger.log(
														`[delegation-gate] resynced Stage B settlement view for ${taskId} from durable evidence (in-memory said ${state})`,
													);
												}
											}
											if (
												!(stageBEligibleStates as readonly string[]).includes(
													effectiveState,
												)
											)
												continue;
										}
										const eligibleState = effectiveState as EligibleState;
										let launchGeneration = stageBDispatchGenerationsByCallID
											.get(input.callID)
											?.get(taskId);
										if (launchGeneration === undefined) {
											// Issue #2829: the in-memory binding is missing (the
											// usual cause is a plugin reload or host restart between
											// dispatch and settlement — it is process-local).
											// Reconstruct from the durable twin BEFORE dropping:
											// the reconstructed generation feeds the SAME
											// expectedGeneration fence below, so a stale binding
											// still dies on TASK_WORKFLOW_GENERATION_MISMATCH
											// (invariant 9 — never the reverse); a missing/invalid
											// durable record keeps today's fail-closed drop.
											const durable = _internals.readStageBDispatchBindings(
												directory,
												input.sessionID,
												input.callID,
											);
											const reconstructed = durable?.bindings.find(
												(b) => b.taskId === taskId,
											)?.generation;
											if (
												reconstructed !== undefined &&
												Number.isInteger(reconstructed) &&
												reconstructed >= 0
											) {
												launchGeneration = reconstructed;
												logger.log(
													`[delegation-gate] reconstructed Stage B binding for ${taskId} from durable store (call ${input.callID}, generation ${reconstructed}) — fencing proceeds as in-process`,
												);
											}
										}
										if (launchGeneration === undefined) {
											logger.warn(
												`[delegation-gate] ignoring unbound Stage B settlement for ${taskId} from call ${input.callID}`,
											);
											warnStageBSettlementDropped(session, {
												taskId,
												agent: targetAgent,
												callID: input.callID,
												reasonClass: 'unbound',
												detail: 'ignoring unbound Stage B settlement',
												drops: stageBSettlementDrops,
											});
											continue;
										}
										const verdictEntry = attributionResult.verdicts.get(taskId);
										const dispatchCtxForVerdict =
											stageBDispatchContextByCallID.get(input.callID);
										// A SKIPPED TESTED verdict means the tests were not run
										// (e.g. prohibited scope, framework detection none) — a
										// tool-argument outcome, not a code failure. Leave the
										// task in its Stage B eligible state with the reviewer
										// proof intact so the architect can re-dispatch the test
										// gate instead of forcing a coder rework (issue #2756).
										if (
											dispatchCtxForVerdict?.expectedVerdictKind === 'TESTED' &&
											verdictEntry?.verdict === 'SKIPPED'
										) {
											logger.warn(
												`[delegation-gate] Stage B test gate SKIPPED (tests not run) for task ${taskId} from call ${input.callID} — leaving state ${effectiveState} for test-gate re-dispatch; reviewer proof preserved`,
											);
											continue;
										}
										const positiveVerdict =
											dispatchCtxForVerdict?.expectedVerdictKind === 'TESTED'
												? verdictEntry?.verdict === 'PASS'
												: verdictEntry?.verdict === 'APPROVED';
										if (!positiveVerdict) {
											try {
												const rejected = await transitionTaskWorkflowEvidence(
													directory,
													taskId,
													{
														type: 'stage_b_failed',
														gate: targetAgent as 'reviewer' | 'test_engineer',
														expectedGeneration: launchGeneration,
														transitionId: `gate-failed:${input.callID}:${taskId}`,
													},
												);
												session.taskWorkflowStates.set(
													taskId,
													'rework_required',
												);
												session.stageBCompletion?.delete(taskId);
												updateTaskWorkflowCache(
													session,
													taskId,
													getTaskWorkflowSnapshot(rejected),
												);
											} catch (err) {
												logger.warn(
													`[delegation-gate] Stage B rejection could not be persisted for ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
												);
												warnStageBSettlementDropped(session, {
													taskId,
													agent: targetAgent,
													callID: input.callID,
													reasonClass: 'rejection_persist_failed',
													detail: `rejection could not be persisted: ${err instanceof Error ? err.message : String(err)}`,
													drops: stageBSettlementDrops,
												});
											}
											continue;
										}
										const routeBinding = stageBRouteSlotByCallID
											.get(input.callID)
											?.get(taskId);
										const legacyUnrouted =
											!isStageBRouteRequired(session, taskId) &&
											!routeBinding &&
											(() => {
												try {
													return isLegacyTaskGateRequirementsChain(
														readTaskGateRequirementsReceiptsSync(
															directory,
															taskId,
														),
													);
												} catch {
													return false;
												}
											})();
										// Pending reservations own capacity but never satisfy
										// completeness. Durable siblings remain visible even
										// after the first post-restart live binding settles.
										// The durable view is scoped to THIS parent session:
										// rows other parent sessions appended to the
										// task-scoped chain (session-continuation heads) would
										// fail this session-bound admission with
										// ROUTE_RECEIPT_SESSION_MISMATCH and drop the verdict.
										const liveRouteEvidence = getSettledStageBRouteEvidence(
											session,
											taskId,
										);
										let settlementChain: TaskGateRequirementsReceipt[] | null =
											null;
										let existingRouteEvidence = liveRouteEvidence;
										try {
											settlementChain = readTaskGateRequirementsReceiptsSync(
												directory,
												taskId,
											);
											existingRouteEvidence = mergeStageBRouteEvidence(
												liveRouteEvidence,
												sessionRouteEvidenceFromTaskGateRequirements(
													settlementChain,
													input.sessionID,
												),
											);
										} catch {
											existingRouteEvidence = liveRouteEvidence;
										}
										const prospectiveRouteEvidence = routeBinding
											? [
													// Same-identity supersede (the Stage-B re-dispatch
													// wedge class): an existing entry of this role bound
													// to the SAME route identity belongs to an obsolete
													// attempt of this gate cycle — an unsettled
													// settlement that never advanced the workflow, or a
													// pre-rotation generation. The fresh dispatch
													// replaces it; keeping both would fail every
													// downstream barrier with ROUTE_RECEIPT_DUPLICATE.
													// Different identities (sibling slots) and other
													// dispatches are preserved untouched.
													...existingRouteEvidence.filter(
														(entry) =>
															entry.role !== routeBinding.role ||
															(entry.identity !== routeBinding.identity &&
																(entry.sessionId !== routeBinding.sessionId ||
																	entry.taskId !== routeBinding.taskId ||
																	entry.callId !== routeBinding.callId ||
																	entry.childSessionId !==
																		routeBinding.childSessionId ||
																	entry.generation !==
																		routeBinding.generation)),
													),
													routeBinding,
												]
											: existingRouteEvidence;
										const routeEnforcementEnabled =
											config.review_routing?.enforce_receipts ?? true;
										// #3502 (PRR-007) / #3509: THIS dispatch's routing
										// faulted before its pending receipt persisted
										// (registry-recorded at the routing catch) — a prior
										// fail-open router-error receipt on disk must not
										// authorize it. Withhold advancement regardless of
										// disk state. The whole-call fault marker blocks every
										// verdict task of this call; per-task keys consume per
										// matched key; the record retires at this loop's end.
										const routeInvalidatedHere = isRouteBlockedForSettlement(
											input.callID,
											input.sessionID,
											taskId,
										);
										if (routeInvalidatedHere && routeEnforcementEnabled) {
											logger.warn(
												`[delegation-gate] Stage B route receipt blocked ${taskId}: ROUTE_RECEIPT_INVALIDATED (this dispatch's routing faulted before its receipt persisted; a prior receipt does not authorize it)`,
											);
											warnStageBSettlementDropped(session, {
												taskId,
												agent: targetAgent,
												callID: input.callID,
												reasonClass: 'route_blocked',
												detail:
													'route receipt invalidated: this dispatch route persist failed',
												drops: stageBSettlementDrops,
											});
											continue;
										}
										// #3516 item 7 (AC10): BOTH receipt reads are
										// per-task — a non-ENOENT read fault (POSIX ENOTDIR
										// beneath a file-ancestor, EACCES, corruption
										// refusals) drops THIS task only (route_read_fault)
										// so sibling tasks in the same settlement loop still
										// settle. Routed through the _internals seam so
										// fault-on-first-read / fault-on-second-read are
										// deterministically injectable in tests.
										let routeDecision: ReturnType<
											typeof enforcePersistedReviewRouteReceipt
										>;
										try {
											routeDecision =
												_internals.enforcePersistedReviewRouteReceiptAtSettlement(
													{
														projectRoot: directory,
														sessionId: input.sessionID,
														taskId,
														receipts: prospectiveRouteEvidence,
														enforcementEnabled: routeEnforcementEnabled,
														legacyUnrouted,
														requireEvidenceBindings: true,
														requireCompleteEvidence: false,
														expectedDispatch: routeBinding
															? {
																	role: routeBinding.role,
																	identity: routeBinding.identity,
																	callId: routeBinding.callId,
																	childSessionId: routeBinding.childSessionId,
																	generation: routeBinding.generation,
																}
															: undefined,
													},
												);
										} catch (err) {
											if (!isEnoentLikeRouteReadFault(err)) {
												// PRR-004 (review pr3553-20261103): the fault text
												// carries absolute receipt paths — bound and redact
												// it like every other operator/model-visible fault
												// detail (same helper the safe wrapper uses).
												const readFaultDetail = boundedRedactedErrorDetail(err);
												logger.warn(
													`[delegation-gate] Stage B route receipt read fault for ${taskId}: ${readFaultDetail}`,
												);
												warnStageBSettlementDropped(session, {
													taskId,
													agent: targetAgent,
													callID: input.callID,
													reasonClass: 'route_read_fault',
													detail: `route receipt read faulted: ${readFaultDetail}`,
													drops: stageBSettlementDrops,
												});
												continue;
											}
											// ENOENT-class absence degrades to the ordinary
											// fail-closed no-receipt decision.
											routeDecision = {
												canAdvance: false,
												mode: 'enforced',
												reason: 'ROUTE_RECEIPT_MISSING (read faulted ENOENT)',
											};
										}
										if (!routeDecision.canAdvance) {
											logger.warn(
												`[delegation-gate] Stage B route receipt blocked ${taskId}: ${routeDecision.reason ?? 'unknown reason'}`,
											);
											warnStageBSettlementDropped(session, {
												taskId,
												agent: targetAgent,
												callID: input.callID,
												reasonClass: 'route_blocked',
												detail: `route receipt blocked: ${routeDecision.reason ?? 'unknown reason'}`,
												drops: stageBSettlementDrops,
											});
											continue;
										}
										// Supersession fence: the session-scoped view above
										// also hides a LATER head's rows from this session, so
										// a superseded head's verdict would otherwise be
										// admitted over the later head's settled gates.
										const supersededReason =
											routeEnforcementEnabled && routeBinding && settlementChain
												? stageBRouteSupersessionReason({
														directory,
														sessionId: input.sessionID,
														taskId,
														receipts: settlementChain,
													})
												: null;
										if (supersededReason) {
											logger.warn(
												`[delegation-gate] Stage B route receipt superseded ${taskId}: ${supersededReason}`,
											);
											warnStageBSettlementDropped(session, {
												taskId,
												agent: targetAgent,
												callID: input.callID,
												reasonClass: 'route_blocked',
												detail: `route receipt superseded: ${supersededReason}`,
												drops: stageBSettlementDrops,
											});
											continue;
										}
										let routeCompleteDecision:
											| ReturnType<typeof enforcePersistedReviewRouteReceipt>
											| undefined;
										if (routeEnforcementEnabled && routeBinding) {
											try {
												// Exempt wedge: honor the durable test-engineer
												// exemption (evidence flag, no MAC) so a receipt that
												// still lists test-engineer slots cannot block the
												// reviewer-only Stage B barrier of a Markdown-only task.
												const exemptEvidence = await readTaskEvidence(
													directory,
													taskId,
												);
												routeCompleteDecision =
													_internals.enforcePersistedReviewRouteReceiptAtSettlement(
														{
															projectRoot: directory,
															sessionId: input.sessionID,
															taskId,
															receipts: prospectiveRouteEvidence,
															enforcementEnabled: true,
															requireEvidenceBindings: true,
															requireCompleteEvidence: true,
															testEngineerExempt:
																isTestEngineerDurablyExempt(exemptEvidence),
														},
													);
											} catch (err) {
												if (!isEnoentLikeRouteReadFault(err)) {
													// PRR-004: bound+redact, matching the read twin.
													const completenessFaultDetail =
														boundedRedactedErrorDetail(err);
													logger.warn(
														`[delegation-gate] Stage B route completeness read fault for ${taskId}: ${completenessFaultDetail}`,
													);
													warnStageBSettlementDropped(session, {
														taskId,
														agent: targetAgent,
														callID: input.callID,
														reasonClass: 'route_read_fault',
														detail: `route completeness read faulted: ${completenessFaultDetail}`,
														drops: stageBSettlementDrops,
													});
													continue;
												}
												// ENOENT-class absence: no complete route.
												routeCompleteDecision = {
													canAdvance: false,
													mode: 'enforced',
													reason:
														'ROUTE_RECEIPT_MISSING (completeness read faulted ENOENT)',
												};
											}
										}
										const routeComplete =
											routeEnforcementEnabled && routeBinding
												? (routeCompleteDecision?.canAdvance ?? false)
												: routeDecision.canAdvance;
										let settledRouteComplete = routeComplete;
										// Same rollback-safe live-replacement contract as the
										// background twin: the reserve REPLACES the obsolete
										// same-identity live binding (one fresh entry per slot),
										// so later live-read consumers (update_task_status,
										// later settlements) never see the superseded entry
										// beside the fresh one (ROUTE_RECEIPT_DUPLICATE).
										const routeEvidenceRollback = routeBinding
											? reserveStageBRouteEvidence(
													session,
													taskId,
													routeBinding,
												)
											: null;
										if (routeBinding && !routeEvidenceRollback) {
											logger.warn(
												`[delegation-gate] Stage B route evidence capacity exceeded for ${taskId}`,
											);
											warnStageBSettlementDropped(session, {
												taskId,
												agent: targetAgent,
												callID: input.callID,
												reasonClass: 'route_capacity',
												detail: 'route evidence capacity exceeded',
												drops: stageBSettlementDrops,
											});
											continue;
										}
										if (
											routeEvidenceRollback &&
											!routeEvidenceRollback.beginPublication()
										) {
											routeEvidenceRollback();
											warnStageBSettlementDropped(session, {
												taskId,
												agent: targetAgent,
												callID: input.callID,
												reasonClass: 'evidence_rejected',
												detail:
													'route evidence publication already in progress',
												drops: stageBSettlementDrops,
											});
											continue;
										}
										try {
											const turbo = hasActiveTurboMode(input.sessionID);
											const { recordGateEvidence } = await import(
												'../gate-evidence'
											);
											await recordGateEvidence(
												directory,
												taskId,
												targetAgent as 'reviewer' | 'test_engineer',
												input.sessionID,
												turbo,
												{
													expectedGeneration: launchGeneration,
													transitionId: `gate:${input.callID}:${taskId}`,
													routeBinding,
													routeComplete:
														routeEnforcementEnabled && routeBinding
															? (routeCompleteDecision?.canAdvance ?? false)
															: undefined,
													resolveRouteComplete:
														routeEnforcementEnabled && routeBinding
															? async () => {
																	const current = routeBinding;
																	if (!current) return false;
																	const currentEvidence =
																		await readTaskEvidence(directory, taskId);
																	return isStageBRouteCompleteAtSettlement({
																		directory,
																		session,
																		sessionId: input.sessionID,
																		taskId,
																		current,
																		legacyUnrouted: false,
																		testEngineerExempt:
																			isTestEngineerDurablyExempt(
																				currentEvidence,
																			),
																	});
																}
															: undefined,
													beforeCommit: routeEvidenceRollback
														? () => {
																if (!routeEvidenceRollback.isCurrent()) {
																	throw new Error('STAGE_B_ROUTE_SUPERSEDED');
																}
															}
														: undefined,
												},
											);
											// The durable route-evidence write succeeded: commit
											// the live reservation so its chain metadata
											// (predecessor links) is pruned — settled slots must
											// not retain the binding history of every
											// re-dispatch (PR 3919 round-2 review finding; the
											// same shared contract as the background twin).
											routeEvidenceRollback?.settle();
										} catch (err) {
											if (!isTaskEvidenceReceiptRollbackFailure(err))
												routeEvidenceRollback?.();
											logger.warn(
												`[delegation-gate] Stage B settlement rejected for ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
											);
											warnStageBSettlementDropped(session, {
												taskId,
												agent: targetAgent,
												callID: input.callID,
												reasonClass: 'evidence_rejected',
												detail: `gate evidence recording rejected the settlement: ${err instanceof Error ? err.message : String(err)}`,
												drops: stageBSettlementDrops,
											});
											continue;
										} finally {
											routeEvidenceRollback?.endPublication();
										}
										recordStageBCompletion(
											session,
											taskId,
											targetAgent as 'reviewer' | 'test_engineer',
										);
										const taskEvidence = await readTaskEvidence(
											directory,
											taskId,
										);
										if (routeEnforcementEnabled && routeBinding) {
											try {
												settledRouteComplete =
													isStageBRouteCompleteAtSettlement({
														directory,
														session,
														sessionId: input.sessionID,
														taskId,
														current: routeBinding,
														legacyUnrouted: false,
														testEngineerExempt:
															isTestEngineerDurablyExempt(taskEvidence),
													});
											} catch {
												// Durable evidence already succeeded; fail closed only for
												// the live advancement decision rather than undoing it.
												settledRouteComplete = false;
											}
										}
										// Issue #4229: the shared Stage-B barrier predicate
										// (src/background/stage-b-barrier.ts), identical to the
										// background settlement loop. Its durable tests_run
										// fallback is bound to this dispatch's launch generation,
										// a deliberate tightening: an earlier generation's durable
										// tests_run no longer advances a newer cycle's live view.
										if (
											isStageBBarrierSatisfied({
												session,
												taskId,
												routeComplete: settledRouteComplete,
												agent: targetAgent as 'reviewer' | 'test_engineer',
												testEngineerExempt:
													isTestEngineerDurablyExempt(taskEvidence),
												durableWorkflow: taskEvidence?.workflow ?? null,
												expectedGeneration: launchGeneration,
											})
										) {
											// Barrier reached: both reviewer and test_engineer have completed.
											// Advance through reviewer_run → tests_run in a single compound
											// step so the state machine stays consistent.
											try {
												if (
													getTaskState(session, taskId) === 'pre_check_passed'
												) {
													advanceTaskState(session, taskId, 'reviewer_run', {
														telemetrySessionId: input.sessionID,
													});
												}
												advanceTaskState(session, taskId, 'tests_run', {
													telemetrySessionId: input.sessionID,
												});
											} catch (err) {
												logger.warn(
													`[delegation-gate] toolAfter stage-b-parallel: could not advance ${taskId} (${eligibleState}) → tests_run: ${err instanceof Error ? err.message : String(err)}`,
												);
											}
										} else {
											// Intermediate advancement: advance state immediately when a
											// single Stage B agent completes, without waiting for the barrier.
											// This preserves the sequential-equivalent state machine contract:
											//   coder_delegated → reviewer_run  (when reviewer completes)
											//   reviewer_run → tests_run        (when test_engineer completes)
											// The barrier path above handles the case where both complete
											// while state is still coder_delegated (compound step).
											try {
												if (
													targetAgent === 'reviewer' &&
													eligibleState === 'pre_check_passed'
												) {
													advanceTaskState(session, taskId, 'reviewer_run', {
														telemetrySessionId: input.sessionID,
													});
												} else if (
													settledRouteComplete &&
													targetAgent === 'test_engineer' &&
													eligibleState === 'reviewer_run'
												) {
													advanceTaskState(session, taskId, 'tests_run', {
														telemetrySessionId: input.sessionID,
													});
												}
											} catch (err) {
												logger.warn(
													`[delegation-gate] toolAfter stage-b-parallel intermediate: could not advance ${taskId} (${eligibleState}) after ${targetAgent}: ${err instanceof Error ? err.message : String(err)}`,
												);
											}
										}
									}
								} while (false as boolean);
								// Issue #2817: surface every dropped Stage B settlement from
								// this invocation — session advisories were queued per task
								// above; this emits the aggregated ungated host-log line(s).
								flushStageBSettlementDropWarnings(stageBSettlementDrops);
								// #3509: foreground retirement owner — this loop IS the
								// terminal outcome for every verdict task of the call
								// (settled or dropped), so the call-scoped invalidation
								// marker's work is done and it retires here (empty
								// session/directory containers are pruned by the registry).
								// A later healthy dispatch is a different callID and records
								// nothing.
								retireRouteInvalidationsForCall(
									directory,
									input.sessionID,
									input.callID,
								);
							}
						}
					} // end if (!councilActive) — primary Stage B path
				}

				// Record gate evidence for stored-args path
				// v6.33.7: Entire block wrapped in try-catch — getEvidenceTaskId can
				// re-throw unexpected errors (EPERM, EBUSY on Windows) which previously
				// escaped outside the evidence try-catch and propagated to safeHook.
				if (typeof subagentType === 'string') {
					let coderSettleTaskId: string | null = null;
					try {
						const mergedArgs = { ...(storedArgs ?? {}), ...directArgs };
						const targetAgentForEvidence = stripKnownSwarmPrefix(subagentType);
						const begunCoderSettlement = begunCoderSettlementsByCallID.get(
							input.callID,
						);
						let evidenceTaskId = await resolveEvidenceTaskId(
							mergedArgs,
							session,
							directory,
							evidenceTaskResolutionOptions(targetAgentForEvidence),
						);
						// The begun settlement owns the coder task identity for this
						// call. Worktree routing mutates stored Task args in place to the
						// lane child session ID, and recovery can clear the dispatch
						// descriptor before a late toolAfter arrives.
						if (
							targetAgentForEvidence === 'coder' &&
							typeof begunCoderSettlement?.taskId === 'string'
						) {
							evidenceTaskId = begunCoderSettlement.taskId;
						}
						coderSettleTaskId = evidenceTaskId;
						if (
							targetAgentForEvidence === 'coder' &&
							begunCoderSettlement?.hadWorktree === true &&
							typeof begunCoderSettlement.taskId === 'string' &&
							!standardDispatch &&
							!isTerminalFailure
						) {
							throw new Error(
								`CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN: isolated task ${begunCoderSettlement.taskId} completed after its recovered worktree lane was removed`,
							);
						}
						if (evidenceTaskId) {
							const turbo = hasActiveTurboMode(input.sessionID);
							const gateAgents = [
								'reviewer',
								'test_engineer',
								'docs',
								'designer',
								'critic',
								'critic_sounding_board',
								'explorer',
								'sme',
							];
							if (gateAgents.includes(targetAgentForEvidence)) {
								if (
									targetAgentForEvidence === 'reviewer' ||
									targetAgentForEvidence === 'test_engineer'
								) {
									// Primary Stage B handling above is the sole verdict-aware writer.
								} else {
									const positiveGateSettlement =
										!isTerminalFailure &&
										((targetAgentForEvidence !== 'critic' &&
											targetAgentForEvidence !== 'critic_sounding_board') ||
											extractPlanCriticVerdict(_output) === 'APPROVED');
									if (!positiveGateSettlement) {
										throw new Error(
											`TASK_GATE_NOT_SATISFIED: ${targetAgentForEvidence} did not return a trusted positive verdict`,
										);
									}
									const { recordGateEvidence } = await import(
										'../gate-evidence'
									);
									let gateLaunchGeneration = stageBDispatchGenerationsByCallID
										.get(input.callID)
										?.get(evidenceTaskId);
									if (
										TASK_GATE_AGENTS.has(targetAgentForEvidence) &&
										gateLaunchGeneration === undefined
									) {
										// PR #2883 review finding: the durable twin serves
										// every generation-fenced settlement — this evidence
										// path's fenced members (docs/designer/critic/
										// critic_sounding_board/explorer/sme), not only the
										// reviewer/test_engineer Stage B loop. (The three
										// specialized verifier critics settle via the
										// pre-existing recordAgentDispatch path, which does
										// not consume this fence.) Same contract as the
										// settlement path: the reconstructed generation feeds
										// the SAME expectedGeneration fence below (a stale
										// binding dies on
										// TASK_WORKFLOW_GENERATION_MISMATCH, invariant 9);
										// a missing/invalid durable record keeps the throw.
										const durable = _internals.readStageBDispatchBindings(
											directory,
											input.sessionID,
											input.callID,
										);
										const reconstructed = durable?.bindings.find(
											(b) => b.taskId === evidenceTaskId,
										)?.generation;
										if (
											reconstructed !== undefined &&
											Number.isInteger(reconstructed) &&
											reconstructed >= 0
										) {
											gateLaunchGeneration = reconstructed;
											logger.log(
												`[delegation-gate] reconstructed Stage B gate binding for ${evidenceTaskId} from durable store (call ${input.callID}, generation ${reconstructed}) — fencing proceeds as in-process`,
											);
										}
									}
									if (
										TASK_GATE_AGENTS.has(targetAgentForEvidence) &&
										gateLaunchGeneration === undefined
									) {
										throw new Error(
											`TASK_WORKFLOW_GENERATION_REQUIRED: no launch binding for ${targetAgentForEvidence} task ${evidenceTaskId}`,
										);
									}
									await recordGateEvidence(
										directory,
										evidenceTaskId,
										targetAgentForEvidence,
										input.sessionID,
										turbo,
										{
											expectedGeneration: gateLaunchGeneration,
											transitionId: `gate:${input.callID}:${evidenceTaskId}`,
										},
									);
								}
							} else {
								const { getTaskWorkflowSnapshot, recordAgentDispatch } =
									await import('../gate-evidence');
								const taskChangeContext =
									targetAgentForEvidence === 'coder'
										? coderTaskChangeContextByCallID.get(input.callID)
										: undefined;
								const rawObservedFiles = taskChangeContext
									? (coderObservedFilesByCallID.get(input.callID) ??
										(await changedFilesSinceSnapshotAsync(
											taskChangeContext.baseline.directory,
											taskChangeContext.baseline,
										)))
									: null;
								if (
									targetAgentForEvidence === 'coder' &&
									!Array.isArray(rawObservedFiles)
								) {
									throw new Error(
										`CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN: shared-root task ${evidenceTaskId} changed files could not be proven from its clean launch baseline`,
									);
								}
								const observedFiles =
									taskChangeContext?.declaredFiles &&
									Array.isArray(rawObservedFiles)
										? rawObservedFiles.filter((filePath) =>
												isPathWithinDeclaredScope(
													filePath,
													taskChangeContext.declaredFiles as string[],
													taskChangeContext.baseline.directory,
												),
											)
										: [];
								const unattributedEmptyScopeMutation =
									hasUnattributedEmptyScopeMutation(
										taskChangeContext?.declaredFiles,
										rawObservedFiles,
									);
								const context = {
									testEngineerExempt:
										targetAgentForEvidence === 'coder' &&
										isMarkdownOnlyTaskChange(
											taskChangeContext?.declaredFiles,
											observedFiles,
										),
								};
								if (targetAgentForEvidence === 'coder') {
									const accepted =
										(!standardDispatch || !isTerminalFailure) &&
										standardWorktreeSettled &&
										Array.isArray(observedFiles) &&
										(observedFiles.length > 0 ||
											unattributedEmptyScopeMutation);
									let updated: Awaited<
										ReturnType<typeof settleCoderDispatch>
									>['evidence'];
									if (standardDispatch && !isStandardWorktreeFailure) {
										if (!coderSettlementCommitted || !coderSettlementEvidence) {
											throw new Error(
												`CODER_SETTLEMENT_NOT_COMMITTED: isolated merge for ${evidenceTaskId} did not durably publish accepted-mutation evidence`,
											);
										}
										updated = coderSettlementEvidence;
									} else {
										const settlement = await settleCoderDispatch({
											directory,
											taskId: evidenceTaskId,
											transitionId: `coder:${input.callID}`,
											accepted,
											testEngineerExempt: context.testEngineerExempt === true,
											settlementFailed:
												(!standardDispatch && isTerminalFailure) ||
												unattributedEmptyScopeMutation,
											observedFiles: rawObservedFiles,
											// A host-classified provider outage keeps the content
											// budget intact for a clean foreground settlement.
											// PR #4247 review F-7: any raw observed file, even an
											// out-of-scope one, is a real mutation and charges.
											...(!accepted &&
											!standardDispatch &&
											rawObservedFiles?.length === 0 &&
											(v2Host
												? takeForegroundTransientError(_output)
												: isForegroundHostInfraTaskError(_output))
												? { infraFailure: true }
												: {}),
										});
										updated = settlement.evidence;
										coderSettlementAckOnly = settlement.ackOnly === true;
										coderSettlementCommitted = true;
									}
									if (accepted && coderSettlementAckOnly) {
										// Issue #4233 (R6-1, R8-2, R9-2): the settlement was
										// already committed; leave the session untouched and
										// say so. Never throws: a throw here would push a
										// false durability advisory for a settled call.
										try {
											pushAdvisory(
												session,
												buildAlreadySettledAdvisory({
													taskId: evidenceTaskId,
													callID: input.callID,
													lead: 'completed after its settlement was already committed',
													middle: 'no new evidence was written and ',
													detail: '(its settlement WAL is already COMMITTED)',
													replaced: false,
												}),
											);
										} catch {
											// Advisory delivery is best-effort here.
										}
									} else if (accepted) {
										const workflow = getTaskWorkflowSnapshot(updated);
										session.taskWorkflowStates.set(
											evidenceTaskId,
											workflow.state,
										);
										session.stageBCompletion?.delete(evidenceTaskId);
										session.taskCouncilApproved?.delete(evidenceTaskId);
										session.taskCouncilWorkflowGeneration?.delete(
											evidenceTaskId,
										);
										updateTaskWorkflowCache(session, evidenceTaskId, workflow);
									}
								} else {
									await recordAgentDispatch(
										directory,
										evidenceTaskId,
										targetAgentForEvidence,
										turbo,
										context,
									);
								}
							}
						}
					} catch (err) {
						const normalizedAgent = stripKnownSwarmPrefix(subagentType);
						logger.warn(
							`[delegation-gate] evidence recording failed: ${err instanceof Error ? err.message : String(err)}`,
						);
						if (normalizedAgent === 'coder') {
							// Issue #2214: a coder settle failure that never reached
							// settleCoderDispatch leaves the DISPATCHED WAL with its
							// in-memory ownership key retained — same-process recovery
							// would throw CODER_DISPATCH_IN_PROGRESS forever. Release the
							// key (idempotent) so recoverCoderSettlement can retry, and
							// abort the WAL outright when its recorded launch baseline
							// was structurally attribution-doomed (non-git or dirty at
							// dispatch) — that settlement can never complete.
							let terminalAbort = false;
							if (coderSettleTaskId && !coderSettlementCommitted) {
								releaseCoderDispatchOwnership(
									directory,
									coderSettleTaskId,
									`coder:${input.callID}`,
								);
								try {
									const abortOutcome = await abortCoderSettlementIfDoomed({
										directory,
										taskId: coderSettleTaskId,
										transitionId: `coder:${input.callID}`,
									});
									terminalAbort =
										abortOutcome === 'aborted' ||
										abortOutcome === 'already-aborted';
								} catch (abortErr) {
									logger.warn(
										`[delegation-gate] doomed settlement abort failed for ${coderSettleTaskId}: ${
											abortErr instanceof Error
												? abortErr.message
												: String(abortErr)
										}`,
									);
								}
								if (terminalAbort) {
									// PRR-001: the dispatch is terminally settled; its
									// change context is exhausted (recovery reads the WAL).
									clearCoderTaskChangeContext(input.callID);
								}
							}
							if (terminalAbort) {
								pushAdvisory(
									session,
									`CODER_SETTLEMENT_ABORTED: task ${coderSettleTaskId} dispatch ${input.callID} was settled as ABORTED (for example its launch baseline was dirty or had no git history, or recovery self-healed a missing lane worktree), so the coder's changes cannot be attributed. Stop and ask the user to commit or set aside the coder's output, then repair the task with update_task_status and re-dispatch from a clean tree.`,
								);
							} else {
								// #4200 round 6: a completion that arrives after a stale-ttl
								// reclaim or /swarm recover settled its WAL is refused
								// before this call writes anything (one of these codes),
								// and nothing is fenced; say so. Any other failure, or a
								// WAL still in flight for this call, keeps the durability
								// advisory: a COMMITTED WAL alone does not prove the
								// evidence landed if this call itself failed mid-commit.
								const errMessage =
									err instanceof Error ? err.message : String(err);
								let superseded: { replaced: boolean; detail: string } | null =
									null;
								if (
									coderSettleTaskId &&
									!coderSettlementCommitted &&
									/^CODER_SETTLEMENT_(?:IDEMPOTENCY_CONFLICT|WAL_REPLACED|ATTRIBUTION_UNCERTAIN)\b/.test(
										errMessage,
									)
								) {
									try {
										// Dynamic: a static import would shift the line
										// citations into this file.
										const { describeSupersededCoderCompletion } = await import(
											'../workflow/coder-settlement.js'
										);
										superseded = await describeSupersededCoderCompletion({
											directory,
											taskId: coderSettleTaskId,
											transitionId: `coder:${input.callID}`,
										});
									} catch {
										superseded = null;
									}
								}
								pushAdvisory(
									session,
									superseded !== null
										? buildAlreadySettledAdvisory({
												taskId: coderSettleTaskId,
												callID: input.callID,
												lead: `failed to settle (${errMessage}), but`,
												middle: '',
												detail: superseded.detail,
												replaced: superseded.replaced,
											})
										: `CODER_SETTLEMENT_DURABILITY_FAILURE: task output remains fenced until accepted-mutation evidence for call ${input.callID} is recovered.`,
								);
							}
							throw err;
						}
					} finally {
						if (stripKnownSwarmPrefix(subagentType) === 'coder') {
							if (coderSettlementCommitted) {
								clearCoderTaskChangeContext(input.callID);
								clearPublishedScopeBindings(input.callID);
							}
							// PRR-001: both purposes of the begun-settlement entry —
							// denial rollback (a denied call never reaches toolAfter)
							// and the task-id fallback above — are exhausted once
							// toolAfter has run for this callID.
							begunCoderSettlementsByCallID.delete(input.callID);
							// The coder settle failure above RETHROWS, so the post-block
							// cleanup (stored args, Stage B generation bindings) never
							// runs on that path — drain it here instead. Idempotent
							// with the success-path deletes below.
							if (!coderSettlementCommitted) {
								stageBDispatchGenerationsByCallID.delete(input.callID);
								deleteStageBDispatchBindings(
									directory,
									input.sessionID ?? '',
									input.callID,
								);
								gateDispatchPrimaryTaskByCallID.delete(input.callID);
								deleteStoredInputArgs(input.callID);
							}
						}
					}
				}

				// Always clean up stored args if they exist, regardless of subagent_type validity
				if (storedArgs !== undefined) {
					deleteStoredInputArgs(input.callID);
				}

				// Fallback: use delegationChains if stored args not available.
				// Also runs when councilActive so the chain scan can reset qaSkipCount
				// after council members (reviewer + test_engineer) complete — the primary
				// path sets hasReviewer=true which would otherwise suppress this scan.
				if (!subagentType || !hasReviewer || councilActive) {
					const delegationChain = swarmState.delegationChains.get(
						input.sessionID,
					);
					if (delegationChain && delegationChain.length > 0) {
						// Find the index of the last 'coder' entry in the chain
						let lastCoderIndex = -1;
						for (let i = delegationChain.length - 1; i >= 0; i--) {
							const target = stripKnownSwarmPrefix(delegationChain[i].to);
							if (target.includes('coder')) {
								lastCoderIndex = i;
								break;
							}
						}

						// If no coder in chain, skip qaSkip reset but still scan the
						// full chain for reviewer/test_engineer so state advancement
						// can proceed (pure verification tasks have no coder delegation).
						const searchStart = lastCoderIndex === -1 ? 0 : lastCoderIndex;

						// Walk forward from coder index (or start of chain if no coder)
						const afterCoder = delegationChain.slice(searchStart);
						for (const delegation of afterCoder) {
							const target = stripKnownSwarmPrefix(delegation.to);
							if (target === 'reviewer') hasReviewer = true;
							if (target === 'test_engineer') hasTestEngineer = true;
						}

						// Only reset qaSkip when BOTH have been seen since last coder
						// (skip qaSkip reset entirely when there's no coder in chain).
						// Council members include reviewer + test_engineer, so when
						// councilActive is true the reset fires via the chain scan even
						// though Stage B advancement is skipped below.
						if (lastCoderIndex !== -1 && hasReviewer && hasTestEngineer) {
							session.qaSkipCount = 0;
							session.qaSkipTaskIds = [];
						}
					}
				}

				// Epic v2 C3 (X1) seam: a non-coder writer (test_engineer, docs, …)
				// that returned for a task of the open epic has its attributed
				// main-tree writes committed on the epic branch, so a rework
				// coder's worktree (cut from HEAD) starts from them. Never throws.
				// Gated synchronously: with no open epic it is one existsSync and
				// no extra await.
				if (
					typeof subagentType === 'string' &&
					_internals.epicSentinelExists(directory)
				) {
					const routeBindings = stageBRouteSlotByCallID.get(input.callID);
					await _internals.commitEpicResidueAfterDelegation({
						directory,
						agent: subagentType,
						sessionID: input.sessionID,
						resolveTaskIds: async () => {
							const ids = [...(routeBindings?.keys() ?? [])];
							if (ids.length > 0) return ids;
							const resolved = await resolveEvidenceTaskId(
								{ ...(storedArgs ?? {}), ...(directArgs ?? {}) },
								session,
								directory,
								evidenceTaskResolutionOptions(
									stripKnownSwarmPrefix(subagentType),
								),
							);
							return resolved ? [resolved] : [];
						},
						childSessionIds: async () => {
							const { extractDispatchIds } = await import(
								'../background/task-envelope.js'
							);
							return [
								...[...(routeBindings?.values() ?? [])].map(
									(binding) => binding.childSessionId,
								),
								extractDispatchIds(_output).subagentSessionId,
							];
						},
					});
				}

				stageBDispatchGenerationsByCallID.delete(input.callID);
				deleteStageBDispatchBindings(
					directory,
					input.sessionID ?? '',
					input.callID,
				);
				stageBRouteSlotByCallID.delete(input.callID);
				gateDispatchPrimaryTaskByCallID.delete(input.callID);
				stageBDispatchContextByCallID.delete(input.callID);
				// #3509: failed-output terminal path (and any settlement-skip):
				// a reviewer/test_engineer call that returned a terminal failure
				// never runs the settlement loop above, so this generic cleanup
				// is its retirement owner — the invalidation marker must not
				// outlive the call it protects. Session-agnostic sweep because
				// this path does not re-derive the session key.
				retireRouteInvalidationsForCallInDirectory(directory, input.callID);

				// ── Completion gate: push advisory if a task awaits completion ──
				// B3 (issue #1976): the `break` below only caps pushes to one per
				// toolBefore invocation; without cross-invocation state, a task stuck
				// in tests_run re-injected the identical directive on EVERY Task tool
				// call. Track warned task IDs so the same stuck task warns once.
				if (session.taskWorkflowStates) {
					for (const [, state] of session.taskWorkflowStates) {
						if (state === 'tests_run') {
							const taskAwaiting = await findTaskAwaitingCompletion(directory);
							if (
								taskAwaiting &&
								!session.completionGateWarnedForTask.has(taskAwaiting)
							) {
								pushAdvisory(
									session,
									completionGateViolationMessage(taskAwaiting),
								);
								session.completionGateWarnedForTask.add(taskAwaiting);
							}
							break; // only push once
						}
					}
				}
				if (standardWorktreeSettled && coderSettlementCommitted) {
					if (foregroundCoderTaskId) {
						await completeCoderSettlementCleanup(
							directory,
							foregroundCoderTaskId,
							`coder:${input.callID}`,
						);
					}
				}
			} finally {
				if (foregroundCoderTaskId) {
					releaseCoderDispatchOwnership(
						directory,
						foregroundCoderTaskId,
						`coder:${input.callID}`,
					);
				}
			}
		}
	};

	// #3564: structural retirement backstop. toolAfterInner keeps its original
	// body; this wrapper guarantees every recorded route-invalidation marker
	// either had a retirement owner run (the legacy sites discharge the
	// obligation inside the registry retire functions) or its ownership was
	// deliberately deferred to the completion observer — no early return,
	// catch arm, or non-registry throw between record and retirement can
	// leave the marker with no reachable retirement owner.
	const toolAfter = async (
		input: {
			tool: string;
			sessionID: string;
			callID: string;
			args?: Record<string, unknown>;
		},
		_output: unknown,
	): Promise<void> => {
		try {
			await toolAfterInner(input, _output);
		} finally {
			// Consume THIS call's own entry only: a deferred call's finally
			// leaves its marker to the completion observer; every other exit
			// flushes. Concurrent calls each consume their own entry.
			const deferred = deferredRouteRetirements.delete(input.callID);
			if (!deferred) {
				flushRouteRetirementObligation(
					directory,
					input.sessionID || undefined,
					input.callID,
				);
			}
		}
	};

	return {
		toolBefore,
		messagesTransform: async (
			_input: Record<string, never>,
			output: { messages?: MessageWithParts[] },
		): Promise<void> => {
			// biome-ignore lint/suspicious/noExplicitAny: output type from LLM API is not fully typed
			const messages = (output as any).messages;
			if (!messages || messages.length === 0) return;

			// Find the last user message
			let lastUserMessageIndex = -1;
			for (let i = messages.length - 1; i >= 0; i--) {
				if (messages[i]?.info?.role === 'user') {
					lastUserMessageIndex = i;
					break;
				}
			}

			if (lastUserMessageIndex === -1) return;

			const lastUserMessage = messages[lastUserMessageIndex];
			if (!lastUserMessage?.parts) return;

			// Only operate when architect is the active agent
			// Check if agent is undefined (main session = architect) or is 'architect' (after stripping prefix)
			// Skip empty string agent names (invalid/uninitialized state)
			// #3320: identity resolves through the shared message-transform context
			// (session state first, last user message's info.agent fallback), so v2
			// sessions seeded with a native agent (plan/build) are not treated as
			// the architect main session.
			// #3320 review round: the shared resolver's truthiness filter collapses
			// an empty-string agent to undefined, so the raw last-user-message
			// value is checked here first — an explicit empty-string identity is
			// invalid/uninitialized state and must skip injection (pinned by
			// tests/unit/hooks/delegation-gate-task-1-5.validation.test.ts).
			const rawLastUserAgent = lastUserMessage.info?.agent;
			if (rawLastUserAgent === '') return; // Skip empty string explicitly
			const mctx = resolveMessageTransformContext(
				output as Parameters<typeof resolveMessageTransformContext>[0],
			);
			const agent = mctx.agent;
			const strippedAgent = agent ? stripKnownSwarmPrefix(agent) : undefined;
			if (strippedAgent && strippedAgent !== 'architect') return;

			// Find the first text part
			const textPartIndex = lastUserMessage.parts.findIndex(
				(p: MessagePart) => p?.type === 'text' && p.text !== undefined,
			);

			if (textPartIndex === -1) return;

			const textPart = lastUserMessage.parts[textPartIndex];
			const text = textPart.text ?? '';

			// Progressive task disclosure: trim task list to a window around the current task
			// Scans the text for task list blocks containing '- [ ]' or '- [x]' with task IDs.
			// If more than 5 tasks are visible, trims to: currentTask ± window.
			const taskDisclosureSessionID = lastUserMessage.info?.sessionID;
			if (taskDisclosureSessionID) {
				const taskSession = ensureAgentSession(
					taskDisclosureSessionID,
					undefined,
					directory,
				);
				const currentTaskIdForWindow = taskSession.currentTaskId;
				if (currentTaskIdForWindow) {
					// Match task list lines: '- [ ] N.M: ...' or '- [x] N.M: ...' or '- N.M: ...'
					const taskLineRegex =
						/^[ \t]*-[ \t]*(?:\[[ x]\][ \t]+)?(\d+\.\d+(?:\.\d+)*)[:. ].*/gm;
					const taskLines: Array<{
						line: string;
						taskId: string;
						index: number;
					}> = [];
					taskLineRegex.lastIndex = 0;
					let regexMatch = taskLineRegex.exec(text);
					while (regexMatch !== null) {
						taskLines.push({
							line: regexMatch[0],
							taskId: regexMatch[1],
							index: regexMatch.index,
						});
						regexMatch = taskLineRegex.exec(text);
					}

					if (taskLines.length > 5) {
						// Find the index of the current task in the task list
						const currentIdx = taskLines.findIndex(
							(t) => t.taskId === currentTaskIdForWindow,
						);
						const windowStart = Math.max(0, currentIdx - 2);
						const windowEnd = Math.min(taskLines.length - 1, currentIdx + 3);
						const visibleTasks = taskLines.slice(windowStart, windowEnd + 1);
						const hiddenBefore = windowStart;
						const hiddenAfter = taskLines.length - 1 - windowEnd;
						const totalTasks = taskLines.length;
						const visibleCount = visibleTasks.length;

						// Build the trimmed text:
						// Replace the task list region with the windowed version
						const firstTaskIndex = taskLines[0].index;
						const lastTask = taskLines[taskLines.length - 1];
						const lastTaskEnd = lastTask.index + lastTask.line.length;

						const before = text.slice(0, firstTaskIndex);
						const after = text.slice(lastTaskEnd);

						const visibleLines = visibleTasks.map((t) => t.line).join('\n');
						const trimComment = `[Task window: showing ${visibleCount} of ${totalTasks} tasks]`;
						const trimmedMiddle =
							(hiddenBefore > 0
								? `[...${hiddenBefore} tasks hidden...]\n`
								: '') +
							visibleLines +
							(hiddenAfter > 0 ? `\n[...${hiddenAfter} tasks hidden...]` : '');

						textPart.text = `${before}${trimmedMiddle}\n${trimComment}${after}`;
					}
				}
			}

			// Check for zero-coder-delegation violation (v6.12 Anti-Process-Violation)
			// Detect when architect writes to non-.swarm/ files without ever delegating to coder
			// This check runs for ALL architect messages (not just coder delegations)
			const sessionID = lastUserMessage.info?.sessionID;

			// Step 1: Extract task ID - prefer plan task ID (N.M format) when present,
			// otherwise fall back to full TASK line text for workflow state keys
			const planTaskId = extractPlanTaskId(text);
			const taskIdMatch = text.match(/TASK:\s*(.+?)(?:\n|$)/i);
			const taskIdFromLine = taskIdMatch ? taskIdMatch[1].trim() : null;
			// Use plan task ID if found, otherwise fall back to full TASK line text
			const currentTaskId = planTaskId ?? taskIdFromLine;

			// Step 2: Detect if this is a coder delegation BEFORE running violation check
			const coderDelegationPattern = /(?:^|\n)\s*(?:\w+_)?coder\s*\n\s*TASK:/i;
			const isCoderDelegation = coderDelegationPattern.test(text);

			// Capture the prior coder task ID BEFORE the violation check below.
			// lastCoderDelegationTaskId is written ONLY by the structured
			// dispatch path (prepareCoderScope success in toolBefore) — the old
			// prompt-regex writer here was removed (Stage A wedge fix): regex
			// extraction of `N.M` from free text could disagree with the
			// plan-validated scope binding and clobber the structured value on
			// the next transcript transform.
			const priorCoderTaskId = sessionID
				? (swarmState.agentSessions.get(sessionID)?.lastCoderDelegationTaskId ??
					null)
				: null;

			// Step 3: If this is a coder delegation with a task ID, extract FILE:
			// directive values → declaredCoderScope. The task id itself is NOT
			// tracked here anymore — see the structured writer in the coder
			// dispatch path.
			if (sessionID && isCoderDelegation && currentTaskId) {
				const session = ensureAgentSession(sessionID, undefined, directory);

				// v6.21 Task 5.3: Extract FILE: directive values → declaredCoderScope
				const directives = extractTaskFileDirectives(
					{ prompt: text },
					'observe',
				);
				session.declaredCoderScope = directives.files;

				// Dispatch text is only an attempt. Durable workflow debt is created
				// after tool settlement proves a non-empty accepted mutation.
			}

			// Step 4: Run zero-coder-delegation warning only if:
			// - Not a coder delegation message
			// - Has a task ID (not null)
			// - Architect has written files
			// - Task ID differs from last coder delegation
			if (sessionID && !isCoderDelegation && currentTaskId) {
				const session = ensureAgentSession(sessionID, undefined, directory);
				if (
					session.architectWriteCount > 0 &&
					session.lastCoderDelegationTaskId !== currentTaskId
				) {
					// Inject warning as model-only system guidance (not visible to user)
					const warningText = `[DELEGATION VIOLATION] Code modifications detected for task ${currentTaskId} with zero coder delegations. Rule 1: DELEGATE all coding to coder. You do NOT write code.`;

					// Add as model-only guidance. Issue #2526: the host's converter
					// drops role:'system' entries on the messages transform surface,
					// so guidance rides a user-role carrier instead.
					const carrierIdx = messages.findIndex(
						(m: MessageWithParts) => m && isGuidanceCarrier(m),
					);
					const insertIdx = carrierIdx >= 0 ? carrierIdx + 1 : 0;

					insertGuidanceCarrier(messages, 'delegation', warningText, insertIdx);
				}
			}

			// Deliberation preamble: inject last-gate context + [NEXT] directive as model-only guidance
			// This runs for ALL architect messages (before coder-delegation early return)
			{
				const deliberationSessionID = lastUserMessage.info?.sessionID;
				if (deliberationSessionID) {
					// Fix 1: Validate sessionID format before calling ensureAgentSession()
					if (!/^[a-zA-Z0-9_-]{1,128}$/.test(deliberationSessionID)) {
						// Invalid format - skip guidance injection
					} else {
						const deliberationSession = ensureAgentSession(
							deliberationSessionID,
							undefined,
							directory,
						);
						const lastGate = deliberationSession.lastGateOutcome;
						const parallelGuidance = await buildParallelExecutionGuidance(
							directory,
							deliberationSessionID,
							deliberationSession,
						);
						const taskAwaitingCompletion =
							await findTaskAwaitingCompletion(directory);
						let guidance: string;
						if (taskAwaitingCompletion) {
							guidance =
								`[TASK COMPLETION REQUIRED] Task ${taskAwaitingCompletion} has completed reviewer/test_engineer gates and is awaiting durable plan update.\n` +
								`[NEXT] Print the task completion checklist, then call update_task_status with task_id="${taskAwaitingCompletion}" and status="completed" before declare_scope or starting another task.`;
						} else if (lastGate?.taskId) {
							const gateResult = lastGate.passed ? 'PASSED' : 'FAILED';
							// Sanitize interpolated values
							const sanitizedGate = lastGate.gate
								.replace(/</g, '&lt;')
								.replace(/>/g, '&gt;')
								.replace(/\[ \]/g, '()')
								.replace(/\[/g, '(')
								.replace(/\]/g, ')')
								.replace(/[\r\n]/g, ' ')
								.slice(0, 64);
							const sanitizedTaskId = lastGate.taskId
								.replace(/</g, '&lt;')
								.replace(/>/g, '&gt;')
								.replace(/\[/g, '(')
								.replace(/\]/g, ')')
								.replace(/[\r\n]/g, ' ')
								.slice(0, 32);
							// Concise [NEXT] directive with last-gate status
							guidance = `[Last gate: ${sanitizedGate} ${gateResult} for task ${sanitizedTaskId}]\n${
								parallelGuidance ??
								'[NEXT] Execute the next gate for the current task.'
							}`;
						} else {
							// Concise [NEXT] directive to begin first plan task
							// Also handles case where lastGate exists but taskId is missing
							guidance =
								parallelGuidance ??
								'[NEXT] Begin the first plan task and run gates sequentially.';
						}

						// Inject as model-only guidance (not visible in message
						// output). Issue #2526: user-role carrier — the host drops
						// role:'system' entries on this surface.
						const carrierIdx = messages.findIndex(
							(m: MessageWithParts) => m && isGuidanceCarrier(m),
						);
						const insertIdx = carrierIdx >= 0 ? carrierIdx + 1 : 0;

						insertGuidanceCarrier(messages, 'delegation', guidance, insertIdx);
					}
				}
			}

			// Run heuristic checks and collect warnings
			const warnings: string[] = [];

			// Check for oversized delegation
			if (text.length > delegationMaxChars) {
				warnings.push(
					`Delegation exceeds recommended size (${text.length} chars, limit ${delegationMaxChars}). Consider splitting into smaller tasks.`,
				);
			}

			// Check for multiple FILE: directives — only applies to coder delegations
			if (isCoderDelegation) {
				const fileMatches = text.match(/^FILE:/gm);
				if (fileMatches && fileMatches.length > 1) {
					warnings.push(
						`Multiple FILE: directives detected (${fileMatches.length}). Each coder task should target ONE file.`,
					);
				}
			}

			// Check for multiple TASK: sections — only applies to coder delegations
			if (isCoderDelegation) {
				const taskMatches = text.match(/^TASK:/gm);
				if (taskMatches && taskMatches.length > 1) {
					warnings.push(
						`Multiple TASK: sections detected (${taskMatches.length}). Send ONE task per coder call.`,
					);
				}
			}

			// Check for batching language — only applies to coder delegations
			if (isCoderDelegation) {
				const batchingPattern =
					/\b(?:and also|then also|additionally|as well as|along with|while you'?re at it)[.,]?\b/gi;
				const batchingMatches = text.match(batchingPattern);
				if (batchingMatches && batchingMatches.length > 0) {
					warnings.push(
						`Batching language detected (${batchingMatches.join(', ')}). Break compound objectives into separate coder calls.`,
					);
				}
			}

			// Check for " and " connecting separate actions in the TASK line — only for coder delegations
			if (isCoderDelegation) {
				const taskLine = extractTaskLine(text);
				if (taskLine) {
					// Simple heuristic: " and " followed by a verb-like word
					// Pattern: "word(s) and verb" where verb is action-like
					const andPattern =
						/\s+and\s+(update|add|remove|modify|refactor|implement|create|delete|fix|change|build|deploy|write|test|move|rename|extend|extract|convert|migrate|upgrade|replace)\b/i;
					if (andPattern.test(taskLine)) {
						warnings.push(
							'TASK line contains "and" connecting separate actions',
						);
					}
				}
			}

			// Check for protocol violation: coder → coder without reviewer/test_engineer
			// Only relevant for coder delegations (the current message must be a coder delegation)
			if (isCoderDelegation && sessionID) {
				const delegationChain = swarmState.delegationChains.get(sessionID);
				if (delegationChain && delegationChain.length >= 2) {
					// Find the two most recent coder delegations
					const coderIndices: number[] = [];
					for (let i = delegationChain.length - 1; i >= 0; i--) {
						if (
							stripKnownSwarmPrefix(delegationChain[i].to).includes('coder')
						) {
							coderIndices.unshift(i);
							if (coderIndices.length === 2) break;
						}
					}

					// Only check if there are at least 2 coder delegations (previous + current)
					if (coderIndices.length === 2) {
						const prevCoderIndex = coderIndices[0];
						// Check between previous coder and end of chain for reviewer and test_engineer
						const betweenCoders = delegationChain.slice(prevCoderIndex + 1);
						const hasReviewer = betweenCoders.some(
							(d) => stripKnownSwarmPrefix(d.to) === 'reviewer',
						);
						const hasTestEngineer = betweenCoders.some(
							(d) => stripKnownSwarmPrefix(d.to) === 'test_engineer',
						);

						// State machine secondary signal: if the prior task is still in
						// 'coder_delegated' state, reviewer and tests never ran for it.
						const session = ensureAgentSession(sessionID, undefined, directory);
						const priorTaskStuckAtCoder =
							priorCoderTaskId !== null &&
							getTaskState(session, priorCoderTaskId) === 'coder_delegated';

						if (!hasReviewer || !hasTestEngineer || priorTaskStuckAtCoder) {
							// Escalating enforcement: warn on first skip, hard block on second
							if (session.qaSkipCount >= 1) {
								telemetry.qaSkipViolation(
									_input.sessionID,
									session.agentName,
									session.qaSkipCount + 1,
								);
								const skippedTasks = session.qaSkipTaskIds.join(', ');
								throw new Error(
									`🛑 QA GATE ENFORCEMENT: ${session.qaSkipCount + 1} consecutive coder delegations without reviewer/test_engineer. ` +
										`Skipped tasks: [${skippedTasks}]. ` +
										`DELEGATE to reviewer and test_engineer NOW before any further coder work.`,
								);
							}
							// First skip: warn but don't block
							session.qaSkipCount++;
							session.qaSkipTaskIds.push(currentTaskId ?? 'unknown');
							warnings.push(
								`⚠️ PROTOCOL VIOLATION: Previous coder task completed, but QA gate was skipped. ` +
									`You MUST delegate to reviewer (code review) and test_engineer (test execution) ` +
									`before starting a new coder task. Review RULES 7-8 in your system prompt.`,
							);
						}
					}
				}
			}

			// If no warnings, return
			if (warnings.length === 0) return;

			// Build warning text in v6.12 format
			const warningLines = warnings.map((w) => `Detected signal: ${w}`);
			const warningText = `⚠️ BATCH DETECTED: Your coder delegation appears to contain multiple tasks.
Rule 3: ONE task per coder call. Split this into separate delegations.
${warningLines.join('\n')}`;

			// Inject warning as model-only guidance (not visible to user).
			// Issue #2526: user-role carrier — the host drops role:'system'
			// entries on this surface.
			const batchWarnCarrierIdx = messages.findIndex(
				(m: MessageWithParts) => m && isGuidanceCarrier(m),
			);
			const batchWarnInsertIdx =
				batchWarnCarrierIdx >= 0 ? batchWarnCarrierIdx + 1 : 0;
			insertGuidanceCarrier(
				messages,
				'delegation',
				warningText,
				batchWarnInsertIdx,
			);
		},
		toolAfter,
		taskMetadata,
		sessionEnded,
		backgroundCompletionClaimed,
		/**
		 * Issue #2214: roll back a settlement this call durably began when a
		 * LATER fail-closed hook denies the Task call (the delegation gate runs
		 * at step 4; full-auto/knowledge/skill gates at steps 5-8 can still
		 * throw). A denied call never fires toolAfter, so without this rollback
		 * the DISPATCHED WAL and its in-memory ownership key wedge the task
		 * until a process restart. Never throws — the denial itself propagates.
		 *
		 * F-002 (PR #2223 review): cleanup runs in a FINALLY so every failure
		 * class (settlement-lock contention, WAL_MISSING/REPLACED/UNREADABLE,
		 * write errors) still releases the in-memory ownership key and the
		 * callID bookkeeping — an abort that throws must not leave a louder
		 * in-process CODER_DISPATCH_IN_PROGRESS wedge behind.
		 */
		abortDeniedSettlementForCall: async (
			callID: string,
			sessionID?: string,
		): Promise<void> => {
			// Reviewer/test-engineer reservations do not create a coder settlement,
			// so the early return below must still drain their call-scoped route
			// bindings. Otherwise a denied dispatch can strand the only slot and make
			// the retry fail closed as unbound (issue #2491, F-001).
			stageBRouteSlotByCallID.delete(callID);
			stageBDispatchContextByCallID.delete(callID);
			// #3509: a denied call never fires toolAfter, so its route
			// invalidation marker (recorded when its routing faulted) retires
			// HERE — the dispatch was refused and no settlement will ever
			// consult the marker again.
			if (sessionID) {
				retireRouteInvalidationsForCall(directory, sessionID, callID);
			} else {
				retireRouteInvalidationsForCallInDirectory(directory, callID);
			}
			// PR #2883 review finding (CRITICAL): the in-memory
			// dispatch-generation binding is call-scoped state of exactly the
			// same kind and must drain here too. The map's cap
			// (MAX_PENDING_CODER_CHANGE_CONTEXTS, in rememberStageBDispatchGenerations)
			// hard-rejects NEW dispatches with STAGE_B_CONTEXT_CAPACITY rather
			// than evicting, so an entry leaked past the early return below
			// would permanently consume an admission slot for the process
			// lifetime. reviewer/test-engineer denies never begin a coder
			// settlement, so this is their only drain; the idempotent delete in
			// the finally below covers the begun path.
			stageBDispatchGenerationsByCallID.delete(callID);
			// Issue #2829: the durable dispatch-generation twin is another
			// call-scoped reservation of exactly this kind — drain it BEFORE
			// the coder-settlement early return so a denied reviewer/
			// test-engineer dispatch (which never begins a coder settlement)
			// still evicts its durable binding.
			if (sessionID) {
				deleteStageBDispatchBindings(directory, sessionID, callID);
			}
			const begun = begunCoderSettlementsByCallID.get(callID);
			if (!begun?.taskId) return;
			try {
				await abortCoderSettlement({
					directory,
					taskId: begun.taskId,
					transitionId: begun.transitionId,
					reason:
						'dispatch denied by a fail-closed gate after settlement began',
				});
			} catch (error) {
				logger.criticalWarn(
					`[delegation-gate] denied-dispatch settlement rollback failed for call ${callID} (task ${begun.taskId}): ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			} finally {
				// Unconditional (idempotent) cleanup, mirroring
				// backgroundCompletionClaimed: a denied call never reaches the
				// toolAfter cleanup path, so this is the only drain for these
				// entries.
				releaseCoderDispatchOwnership(
					directory,
					begun.taskId,
					begun.transitionId,
				);
				begunCoderSettlementsByCallID.delete(callID);
				clearCoderTaskChangeContext(callID);
				clearPublishedScopeBindings(callID);
				stageBDispatchGenerationsByCallID.delete(callID);
				gateDispatchPrimaryTaskByCallID.delete(callID);
				planCriticDispatchBaselinesByCallID.delete(callID);
				deleteStoredInputArgs(callID);
			}
		},
	};
}
