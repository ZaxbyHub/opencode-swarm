/**
 * Shared state module for OpenCode Swarm plugin.
 * Provides a module-scoped singleton for cross-hook state sharing.
 *
 * This module is used by multiple hooks (tool.execute.before, tool.execute.after,
 * chat.message, system-enhancer) to share state like active agents, tool call tracking,
 * and delegation chains.
 */

// FR-007: This module spans 6+ distinct concerns (session management, agent tracking,
// tool call history, spiral detection, QA gate overrides, worktree tracking) with 48
// exported symbols and 100+ importing files. Splitting is deferred pending a concrete
// driver. See .swarm/spec.md FR-007.

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { OpencodeClient } from '@opencode-ai/sdk';
import { ALL_AGENT_NAMES, ALL_SUBAGENT_NAMES } from './config/agent-names';
import { ORCHESTRATOR_NAME } from './config/constants';
import { loadPluginConfig, loadPluginConfigWithMeta } from './config/loader';
import { type Plan, PlanSchema, type TaskStatus } from './config/plan-schema';
import { stripKnownSwarmPrefix } from './config/schema';
import { computeCouncilReviewIdentity } from './council/council-review-identity';
import type { CouncilAgent } from './council/types';
import {
	getEffectiveGates,
	getProfileLookupForIdentity,
	type QaGates,
} from './db/qa-gate-profile.js';
import { clearOverrideForSession } from './db/qa-gate-session-override.js';
import {
	detectEnvironmentProfile,
	type EnvironmentProfile,
} from './environment/profile.js';
import { epicSentinelExists, isEpicOpenForProject } from './epic/lifecycle.js';
import {
	clearAllActionCircuits,
	clearInvocationActionCircuits,
} from './failures/action-circuit.js';
import {
	compareTaskWorkflowStateRank,
	getTaskWorkflowSnapshot,
	parseTaskEvidence,
	type TaskEvidence,
	type TaskWorkflowMetadata,
} from './gate-evidence';
import {
	clearPendingCoderScope,
	resetStandardWorktreeIsolationState,
} from './hooks/delegation-gate.js';
import { resetExecutionStallState } from './hooks/guardrails/execution-stall.js';
import {
	clearRealtimeLearningNudgeSession,
	resetRealtimeLearningNudgeState,
} from './hooks/realtime-learning-nudge.js';
import { clearTrajectoryStepCounters } from './hooks/trajectory-step-state.js';
import { resetSessionQueue } from './learning/candidate-queue.js';
import { resetPrmPatternSupport } from './learning/prm-pattern-support.js';
import {
	clearAllTaskModelRoutingState,
	clearPendingTaskModelRoutesForSession,
} from './models/task-model-routing.js';
import { loadPlanJsonOnly } from './plan/manager.js';
import { derivePlanId } from './plan/utils.js';
import type { EscalationTracker } from './prm/escalation.js';
import { clearTrajectoryCache } from './prm/trajectory-store.js';
import type { PatternMatch, PrmEpisodeState } from './prm/types.js';
import { _test_exports as routeInvalidationRegistryTestExports } from './review/route-invalidation-registry.js';
import type { ReviewRouteEvidence } from './review/routing-enforcement.js';
import { clearScopeBindings } from './scope/scope-binding.js';
import { clearScopeBindingFromDisk } from './scope/scope-persistence.js';
import { clearAllTurnLedgers } from './services/injection-budget';
import {
	captureCurrentHydrationAuthority,
	clearHydrationOwnershipState,
	getRehydrationCache,
	type HydrationAuthorityToken,
	hydrationProjectKey,
	isHydrationAuthorityCurrent,
	nextSessionHydrationStamp,
	setRehydrationCache,
} from './session/hydration-ownership.js';
import { recordSessionStart } from './session/session-start-store.js';
import {
	claimSnapshotSessionOwnership,
	clearSnapshotSessionOwnerships,
	deleteSnapshotSessionRows,
	isSnapshotSessionAuthoritativelyStale,
	isSnapshotSessionOwnedLocally,
	releaseSnapshotSessionOwnership,
} from './session/snapshot-store.js';
import { maybeSuggestWorktreeLink } from './session/worktree-link-suggestion.js';
import { AgentRunContext } from './state/agent-run-context.js';
import { noteTelemetrySessionProject, telemetry } from './telemetry.js';
import * as logger from './utils/logger';
import { canonicalAttributionPath } from './utils/path';

// Kept as a read-only diagnostic seam for restart/cache reconciliation tests.
export { getRehydrationCache };
export { AgentRunContext } from './state/agent-run-context.js';

/**
 * Cached plan + evidence data read at plugin init by buildRehydrationCache().
 * Applied synchronously to every new session via applyRehydrationCache() so that
 * guardrails always see correct workflow state — even when no snapshot exists.
 *
 * Issue #2667: the cache is PROJECT-OWNED. It lives keyed by canonical project
 * key in `src/session/hydration-ownership.ts` (`setRehydrationCache`), never in
 * a process singleton — whichever project built last must not win the slot for
 * every other project's sessions.
 */
interface RehydrationCache {
	planTaskStates: Map<string, TaskWorkflowState>;
	evidenceMap: Map<string, TaskEvidence>;
	/** Inputs for validating rehydrated task-council review identity (#2102). */
	taskIdentityContext: {
		plan: Plan | null;
		councilConfig: import('./council/types').CouncilConfig | undefined;
	};
}

/** Optional controls for rebuilding the project-owned rehydration cache. */
export interface RehydrationCacheBuildOptions {
	/**
	 * Explicitly recovered plan state.  Presence of this property, including a
	 * null value, means the caller already resolved the authoritative plan and
	 * the builder must not fall back to the derived plan.json projection.
	 */
	planOverride?: Plan | null;
	/** Return false when the captured hydration scope was superseded mid-read. */
	shouldCommit?: () => boolean;
}

/** Result of a cache rebuild, including whether its publication committed. */
export interface RehydrationCacheBuildResult {
	committed: boolean;
	reason?: 'superseded';
}

/**
 * Tracks plan IDs that have already received the "council disagreement" warn.
 * One warning per plan_id, per process lifetime. Cleared by resetSwarmState.
 */
const _councilDisagreementWarned = new Set<string>();

/**
 * Represents a single tool call entry for tracking purposes
 */
export interface ToolCallEntry {
	tool: string;
	sessionID: string;
	callID: string;
	startTime: number;
}

/**
 * Aggregated statistics for a specific tool
 */
export interface ToolAggregate {
	tool: string;
	count: number;
	successCount: number;
	failureCount: number;
	totalDuration: number;
	/**
	 * A small, bounded, deduplicated sample of WHY this tool failed (issue
	 * #2349 follow-up: agent-activity.ts previously collapsed `output.error`
	 * into a pure boolean and discarded the value). Capped at
	 * MAX_TOOL_FAILURE_REASONS distinct entries, each truncated to
	 * MAX_TOOL_FAILURE_REASON_LENGTH chars, so a tool that fails thousands of
	 * times with the same or varying reasons cannot grow this unboundedly.
	 * Omitted (absent, not an empty array) when no reason was ever recorded.
	 */
	failureReasons?: string[];
}

/**
 * Represents a delegation from one agent to another
 */
export interface DelegationEntry {
	from: string;
	to: string;
	timestamp: number;
}

/**
 * Reason a non-architect agent was activated during delegation tracking.
 * Used by delegation-tracker.ts to record why a delegation occurred.
 */
export type DelegationReason =
	| 'normal_delegation'
	| 'review_rejected'
	| 'critic_consultation'
	| 'retry_circuit_breaker'
	| 'conflict_escalation'
	| 'stale_recovery';

/**
 * Per-session PR subscription state for the background PR poller.
 * Keyed by `${repoFullName}::${prNumber}` within the session's prSubscriptions Map.
 */
export interface PrSubscriptionState {
	prNumber: number;
	repoFullName: string;
	prUrl: string;
	lastKnownStatus: string;
	lastPollTime: number;
	errorCount: number;
	isWatching: boolean;
}

/**
 * Per-task workflow state for gate progression tracking.
 * Transitions must be forward-only: idle → coder_delegated → pre_check_passed → reviewer_run → tests_run → complete
 */
export type TaskWorkflowState =
	| 'idle'
	| 'coder_delegated'
	| 'pre_check_passed'
	| 'reviewer_run'
	| 'tests_run'
	| 'rework_required'
	| 'complete'
	| 'blocked'
	| 'closed';

export interface TaskWorkflowCacheEntry {
	generation: number;
	retryCount: number;
	lastOutcome: TaskWorkflowMetadata['lastOutcome'];
	lastTransitionId: string | null;
	updatedAt: string;
}

/**
 * Upper bound for per-session task file-attribution entries.
 *
 * Runtime concurrency is capped well below this value. When the map is full,
 * only workflow-complete entries may be reclaimed; live task attribution is
 * never evicted to make room.
 */
export const MAX_TRACKED_TASK_FILE_ATTRIBUTIONS = 128;

/**
 * Canonical ordering of TaskWorkflowState values for forward-only transition checks.
 * Used by advanceTaskState, canAdvanceTaskState, and applyRehydrationCache.
 * Extracted from three duplicate local literals to a single module-level constant
 * to eliminate duplication and prevent future drift.
 */
const LINEAR_STATE_ORDER: Array<
	Extract<
		TaskWorkflowState,
		| 'idle'
		| 'coder_delegated'
		| 'pre_check_passed'
		| 'reviewer_run'
		| 'tests_run'
		| 'complete'
	>
> = [
	'idle',
	'coder_delegated',
	'pre_check_passed',
	'reviewer_run',
	'tests_run',
	'complete',
];

function compareWorkflowStatePrecedence(
	left: TaskWorkflowState,
	right: TaskWorkflowState,
): number {
	return compareTaskWorkflowStateRank(left, right);
}

/** Typed per-file capture failure retained on a generation (issue #2100). */
export interface ReviewerScopeCaptureFailure {
	file: string;
	code: string;
	retryable: boolean;
	attempts: number;
	at: number;
}

/**
 * Merge-back provenance for lane-captured generations. `verified` records the
 * primary-checkout match that makes the generation reviewable from the primary
 * root; the failure arm retains an actionable typed reason instead of
 * relabeling the generation as generic reviewer-stale.
 */
export type ReviewerScopeMergebackState =
	| { verifiedAt: number; primaryWorkspaceIdentity: string }
	| { failedAt: number; reason: string };

/** Exact lifecycle state for one coder generation and its paired reviewer. */
export interface ReviewerScopeGeneration {
	taskId: string;
	coderCallID: string;
	generation: number;
	sessionIncarnation: string;
	background: boolean;
	/** Canonical root every capture/equality site must use (lane or primary). */
	captureDirectory: string;
	/** Canonical workspace identity of `captureDirectory` (issue #2100 root correctness). */
	workspaceIdentity: string;
	/**
	 * Git HEAD captured when the coder dispatch began (issue #3655). The
	 * completion lifecycle reconciles committed changes since this head into
	 * the generation when guardrail write-routing observed nothing. Undefined
	 * on generations created before the field existed and null on non-git
	 * workspaces — both reconcile as degraded (fail-closed typed denial),
	 * never as proof of no change.
	 */
	dispatchGitHead?: string | null;
	declaredFiles: string[];
	modifiedFiles: string[];
	modifiedFileFingerprints: import('./hooks/reviewer-scope-file-fingerprint.js').ReviewerScopeFileFingerprint[];
	/** Last typed capture failure per file; cleared when that file later captures. */
	captureFailures: ReviewerScopeCaptureFailure[];
	status:
		| 'collecting'
		| 'ready'
		| 'claimed'
		| 'no_change'
		| 'mergeback_pending'
		| 'mergeback_mismatch';
	createdAt: number;
	readyAt?: number;
	reviewerCallID?: string;
	reviewerDispatchScope?: ReviewerScopeDispatchSnapshot;
	/** Reviewer Task calls that successfully recorded APPROVED for this generation. */
	consumedReviewerCallIDs?: string[];
	mergeback?: ReviewerScopeMergebackState;
}

export interface ReviewerScopeDispatchSnapshot {
	hash: string;
	description: string;
	files: string[];
	headSha: string;
	taskId: string;
	coderCallID: string;
	generation: number;
	sessionIncarnation: string;
}

function cloneReviewerScopeGeneration(
	generation: ReviewerScopeGeneration,
): ReviewerScopeGeneration {
	return {
		...generation,
		declaredFiles: [...generation.declaredFiles],
		modifiedFiles: [...generation.modifiedFiles],
		modifiedFileFingerprints: generation.modifiedFileFingerprints.map(
			(entry) => ({
				...entry,
			}),
		),
		captureFailures: generation.captureFailures.map((entry) => ({ ...entry })),
		consumedReviewerCallIDs: generation.consumedReviewerCallIDs
			? [...generation.consumedReviewerCallIDs]
			: undefined,
		reviewerDispatchScope: generation.reviewerDispatchScope
			? {
					...generation.reviewerDispatchScope,
					files: [...generation.reviewerDispatchScope.files],
				}
			: undefined,
	};
}

export interface ReviewerScopeGenerationIdentity {
	generation: number;
	coderCallID: string;
	sessionIncarnation: string;
}

/**
 * Immutable ownership provenance retained after a background generation's
 * reviewer consumes the live handoff. Delayed sibling completion ingestion may
 * consult this bounded history, but only exact fingerprints and overlapping
 * dispatch intervals can establish ownership.
 */
export interface ReviewerScopeOwnershipTombstone
	extends ReviewerScopeGenerationIdentity {
	parentSessionID: string;
	taskId: string;
	background: true;
	captureDirectory: string;
	workspaceIdentity: string;
	declaredFiles: string[];
	modifiedFiles: string[];
	modifiedFileFingerprints: import('./hooks/reviewer-scope-file-fingerprint.js').ReviewerScopeFileFingerprint[];
	createdAt: number;
	readyAt: number;
	consumedAt: number;
}

function cloneReviewerScopeOwnershipTombstone(
	tombstone: ReviewerScopeOwnershipTombstone,
): ReviewerScopeOwnershipTombstone {
	return {
		...tombstone,
		declaredFiles: [...tombstone.declaredFiles],
		modifiedFiles: [...tombstone.modifiedFiles],
		modifiedFileFingerprints: tombstone.modifiedFileFingerprints.map(
			(fingerprint) => ({ ...fingerprint }),
		),
	};
}

/**
 * Represents per-session state for guardrail tracking.
 * Budget fields (toolCallCount, consecutiveErrors, etc.) have moved to InvocationWindow.
 * This interface now tracks session-level metadata and window management.
 */
export interface AgentSessionState {
	/** Current agent identity for this session */
	agentName: string;
	/** Timestamp of most recent tool call (for session-level stale detection) */
	lastToolCallTime: number;
	/** Timestamp of most recent agent identity event (chat.message) */
	lastAgentEventTime: number;
	/**
	 * Timestamp of this session's most recent tool completion of any outcome,
	 * stamped by agent-activity's tool.execute.after just before it clears the
	 * call's in-flight entry (#4200 round 14). It bridges the gap until
	 * guardrails' later after-hook stamps the window's `lastSuccessTimeMs`, and
	 * counts as activity for the idle-session sweep. Not persisted in the
	 * snapshot: rehydration resets every session stamp to the rehydration
	 * instant anyway.
	 */
	lastToolCompletionTime?: number;
	/** Whether active delegation is in progress for this session */
	delegationActive: boolean;
	/** Reason the most recent non-architect agent was activated */
	lastDelegationReason?: DelegationReason;

	// Window tracking (per-invocation budgets)
	/** Current active invocation ID for this agent */
	activeInvocationId: number;
	/** Last invocation ID by agent name (e.g., { "coder": 3, "reviewer": 1 }) */
	lastInvocationIdByAgent: Record<string, number>;
	/** Active invocation windows keyed by "${agentName}:${invId}" */
	windows: Record<string, InvocationWindow>;
	/**
	 * In-memory only circuit for known non-transient tool failures. Deliberately
	 * omitted from snapshots so a restarted host never inherits a stale stop.
	 */
	nonTransientCircuit?: NonTransientCircuitState;
	/** Bounded in-memory correlation for original commands replaced by wrappers. */
	pendingToolExecutions?: Map<string, PendingToolExecution>;

	/** Last tool-call threshold at which a compaction hint was issued */
	lastCompactionHint: number;

	// v6.12 Anti-Process-Violation Detection
	/** Count of architect direct writes to non-.swarm/ files */
	architectWriteCount: number;
	/** Last task ID that was delegated to coder (for zero-delegation detection) */
	lastCoderDelegationTaskId: string | null;
	/** Current task ID being worked on (set when coder delegation fires, used for per-task gate tracking) */
	currentTaskId: string | null;
	/** Gate names observed for current task (taskId → Set of gates) */
	gateLog: Map<string, Set<string>>;
	/** Reviewer delegations per phase (phaseNumber → count) */
	reviewerCallCount: Map<number, number>;
	/** Last gate failure for self-fix detection */
	lastGateFailure: {
		tool: string;
		taskId: string;
		timestamp: number;
		code?: string;
	} | null;
	/** Task IDs for which partial gate warning has already been issued (prevents per-task spam) */
	partialGateWarningsIssuedForTask: Set<string>;
	/** Task IDs for which the completion-gate violation advisory has already been issued
	 *  (issue #1976 B3: prevents re-injecting the identical, unactionable directive on
	 *  every subsequent Task tool call while the same task stays stuck in tests_run). */
	completionGateWarnedForTask: Set<string>;
	/** Whether architect attempted self-fix write after gate failure */
	selfFixAttempted: boolean;
	/** Value of architectWriteCount at the time the self-coding warning was last injected.
	 *  Warning is suppressed unless architectWriteCount has increased since last injection. */
	selfCodingWarnedAtCount: number;
	/** Phases that have already received a catastrophic zero-reviewer warning */
	catastrophicPhaseWarnings: Set<number>;

	// QA Skip Hard-Block Enforcement (v6.17)
	/** Number of consecutive coder delegations without reviewer/test_engineer between them */
	qaSkipCount: number;
	/** Task IDs skipped without QA (for audit trail), reset when reviewer/test_engineer fires */
	qaSkipTaskIds: string[];

	// v6.21 Per-task state machine
	/** Per-task workflow state — taskId → current state */
	taskWorkflowStates: Map<string, TaskWorkflowState>;
	/** Exact-task workflow cache keyed by taskId. Durable evidence remains authoritative. */
	taskWorkflowCache?: Map<string, TaskWorkflowCacheEntry>;
	/**
	 * PR 2 Stage B barrier: per-task set of completed Stage B agents.
	 * Order-independent — either 'reviewer' or 'test_engineer' may complete first.
	 * When both are present, the task may advance to tests_run regardless of order.
	 * Always populated — Stage B is unconditionally parallel.
	 */
	stageBCompletion?: Map<string, Set<'reviewer' | 'test_engineer'>>;
	/** Exact route-bound Stage B evidence; role presence alone is not authoritative. */
	stageBRouteEvidence?: Map<string, ReviewRouteEvidence[]>;
	/**
	 * Tasks dispatched through v1 review routing. This positive marker prevents a
	 * missing route receipt from being mistaken for pre-v1 legacy state.
	 */
	stageBRouteRequiredTasks?: Set<string>;
	/** v6.71+ Council mode: per-task council verdict, recorded by delegation-gate when submit_council_verdicts resolves. */
	taskCouncilApproved?: Map<
		string,
		{
			verdict: 'APPROVE' | 'REJECT' | 'CONCERNS';
			roundNumber: number;
			/**
			 * Distinct council members that voted on this verdict.
			 * Validated by the council fast-path against `council.minimumMembers`
			 * (default 3). Old evidence files without this field rehydrate as
			 * quorumSize: 1 — conservative; forces a fresh council run.
			 */
			quorumSize: number;
			/**
			 * A.4 dedup guard: set true once the positive council reward
			 * (EMA step on session-recalled memories) has fired for this task.
			 * Ensures the reward is applied at most once per task even if the
			 * APPROVE→complete path is re-entered.
			 */
			rewarded?: boolean;
		}
	>;
	/** Generation captured when the first member of a task council is dispatched. */
	taskCouncilWorkflowGeneration?: Map<string, number>;
	/**
	 * Per-(task,round) required council members for the next submission attempt.
	 * Key format: `${taskId}:${roundNumber}`.
	 */
	pendingCouncilRequirements?: Map<string, Set<CouncilAgent>>;
	/** Last gate outcome for deliberation preamble injection */
	lastGateOutcome: {
		gate: string;
		taskId: string;
		passed: boolean;
		timestamp: number;
	} | null;
	/** Declared file scope for current coder task (null = no scope declared) */
	declaredCoderScope: string[] | null;
	/**
	 * Issue #2002: the root this session actually EXECUTES in, when it differs
	 * from the plugin-root `ctx.directory`.
	 *
	 * Worktree-isolated coder children are created with
	 * `session.create({ query: { directory: <lane> } })`, and their scope binding
	 * is derived and published against that lane. The write gates are constructed
	 * once at plugin init with `ctx.directory` and would otherwise resolve every
	 * session's binding, containment, and `.swarm/` reads against the project
	 * root — which can never match a lane-rooted binding.
	 *
	 * TRUST BOUNDARY: written ONLY by `recordSessionWorkspaceRoot`, whose single
	 * closed allowlist of production callers each pass `provisionWorktree`'s own
	 * output. `ensureAgentSession`'s `directory` argument (which can carry an
	 * agent-supplied `working_directory`, e.g. via `declare_scope`) must NEVER
	 * write this field.
	 *
	 * DELIBERATELY NOT SNAPSHOTTED (issue #2002 follow-up). `serializeAgentSession`
	 * (`src/session/snapshot-writer.ts`) intentionally omits this field, and it
	 * MUST stay omitted. The reason is trust, not oversight: `.swarm/session/state.json`
	 * lives under the project-root `.swarm/` directory, which the architect agent
	 * can write, so a restored string in that file is not a trusted resolution
	 * root — a tampered or stale snapshot could install an arbitrary root, or
	 * re-point a session at a *different* lane it never owned (cross-lane
	 * containment re-rooting). Persisting it would only be safe if rehydrate could
	 * revalidate the restored value against a durable, plugin-owned record of
	 * provisioned lanes, and no such record exists:
	 *   - `worktree-provisioning-owner.ts`'s durable marker
	 *     (`recordWorktreeProvisioningOwner`) stores no `worktreePath` at all, and
	 *     its `worktreeSessionId` field is always the *parent* session id
	 *     (`worktree-isolation.ts` passes `args.parentSessionID`, confirmed by
	 *     every production and test call site) — it cannot answer "does child
	 *     session X own lane path Y".
	 *   - `background-delegations.jsonl` (`src/background/pending-delegations.ts`)
	 *     does carry a `worktree.worktreePath` keyed by the child session id, but
	 *     it is written only inside the `isBackgroundTrue(...)` branch of
	 *     `delegation-gate.ts` (~line 3157) — i.e. only for `background: true` Task
	 *     dispatches. It is never written for the ordinary synchronous worktree
	 *     dispatch in `worktree-isolation.ts`, nor for the Lean Turbo dispatch in
	 *     `src/turbo/lean/lane-scope.ts`, which are the two actual
	 *     `recordSessionWorkspaceRoot` callers. It does not cover the field it
	 *     would need to validate.
	 *   - Re-deriving the expected path from `provisionWorktree`'s own naming
	 *     scheme (`resolveWorktreeBaseDir(directory, worktreeDir)/parentSessionId/taskId`,
	 *     or the `os.tmpdir()/swwt/...` Windows-shortened form) does not close the
	 *     gap either: it requires the child's *parent* session id, which is only
	 *     available from `delegationChains` in the very same untrusted snapshot —
	 *     validating one untrusted field with another untrusted field is circular,
	 *     not a validation. It would also require spawning `git worktree list` per
	 *     restored session inside `loadSnapshot`, which runs on the plugin-init
	 *     path under a bounded timeout (AGENTS.md invariant 1 / repro-704).
	 * Net effect: a plugin restart mid-lane loses the recorded root, and
	 * `resolveSessionWorkspaceDirectory` falls back to the plugin-root directory —
	 * fail-closed, byte-identical to pre-#2002 behaviour, never a widened
	 * authority (see its own doc comment). The lane coder is blocked with
	 * `SCOPE_NOT_DECLARED` (`src/hooks/scope-guard.ts`,
	 * `src/hooks/guardrails/tool-before.ts`) until a human/architect re-dispatches
	 * it, exactly like the pre-fix bug — not worse. `rehydrateState` (which would
	 * apply a restored value) only runs from `loadSnapshot`, itself only called at
	 * plugin init (`src/index.ts`), so this window is a real process restart, not
	 * something that can strip a live in-session lane coder of its root.
	 * Do NOT add this field to `TRANSIENT_SESSION_FIELDS`
	 * (`src/session/snapshot-reader.ts`) either — it is never restored in the
	 * first place, so there is nothing to reset.
	 */
	workspaceDirectory?: string;
	/** Last scope violation message (null = no violation) */
	lastScopeViolation: string | null;
	/** Flag for one-shot scope violation warning injection in messagesTransform */
	scopeViolationDetected?: boolean;
	/** Task-keyed files modified by coder work. Bounded by MAX_TRACKED_TASK_FILE_ATTRIBUTIONS. */
	modifiedFilesByTask: Map<string, string[]>;
	/**
	 * Compatibility projection for callers that still inspect the active task.
	 * Helpers in this module keep it synchronized only with `currentTaskId`.
	 */
	modifiedFilesThisCoderTask: string[];
	/** Bounded coder generations awaiting exact reviewer claims. */
	reviewerScopeGenerations?: Map<string, ReviewerScopeGeneration>;
	/** Monotonic per-session generation source; call identity remains authoritative. */
	reviewerScopeGenerationCounter?: number;
	/** Non-reused identity for this in-memory parent-session incarnation. */
	reviewerScopeIncarnation?: string;
	/** Latest generation token by task, retained through async validation. */
	reviewerScopeLatestGenerationByTask?: Map<
		string,
		ReviewerScopeGenerationIdentity
	>;
	/** Bounded recent background ownership retained after reviewer consumption. */
	reviewerScopeOwnershipHistory?: Map<string, ReviewerScopeOwnershipTombstone>;

	// Bounded Coder Revisions (v6.33)
	/** Number of coder revisions in the current task (incremented on each coder delegation completion) */
	coderRevisions: number;
	/** Flag set when coder revisions hit the configured ceiling */
	revisionLimitHit: boolean;

	// Phase completion tracking
	/** Timestamp of most recent phase completion */
	lastPhaseCompleteTimestamp: number;
	/** Phase number of most recent phase completion */
	lastPhaseCompletePhase: number;
	/** Set of agents dispatched in current phase (normalized names) */
	phaseAgentsDispatched: Set<string>;
	/** Set of agents dispatched in the most recently completed phase (persisted across phase reset) */
	lastCompletedPhaseAgentsDispatched: Set<string>;

	// Turbo Mode (v6.26)
	/** Session-scoped Turbo Mode flag for controlling LLM inference speed */
	turboMode: boolean;

	// Lean Turbo Mode (Phase 2)
	/** Session-scoped turbo strategy selection — standard or lean. When undefined,
	 *  falls back to standard (current behavior). */
	turboStrategy?: 'standard' | 'lean';
	/** Whether Lean Turbo is actively running in this session. Requires
	 *  turboStrategy === 'lean'. */
	leanTurboActive?: boolean;
	/** Current phase number when Lean Turbo is active (for durable state sync). */
	leanTurboCurrentPhase?: number;
	/** Session-scoped concurrency override for max_concurrent_tasks (Issue #761).
	 *  When set, overrides the plan's execution_profile.max_concurrent_tasks
	 *  for delegation-gate guidance. Cleared on session reset. */
	maxConcurrencyOverride?: number;

	// Auto-proceed session overrides (Phase 1)
	/** Session-scoped override for execution_profile.auto_proceed.
	 *  When set, overrides the plan's auto_proceed for this session.
	 *  true = auto-advance, false = do not auto-advance. Cleared on session reset. */
	autoProceedOverride?: boolean;
	/** Tracks whether the FR-004 nudge ("would you like to auto-advance?") has already been shown this session. */
	autoProceedNudgeDone?: boolean;

	// QA Gate Profile session overrides (ratchet-tighter only)
	/** Session-level QA gate overrides layered on top of the spec-level profile.
	 *  Overrides can only enable gates (true); false values are ignored by
	 *  getEffectiveGates. Durable runtime policy (#2668): the authoritative copy
	 *  lives in the project DB (qa_gate_session_override), written durable-first
	 *  by `/swarm qa-gates override`, restored by rehydrateState, and deleted in
	 *  lockstep with the session (end/stale-eviction/reset). Optional for
	 *  backwards compatibility with pre-existing session state fixtures;
	 *  consumers should read via `session.qaGateSessionOverrides ?? {}`. */
	qaGateSessionOverrides?: Partial<QaGates>;

	// Full Auto Mode (Phase 2)
	/** Session-scoped Full Auto flag for autonomous multi-agent oversight */
	fullAutoMode: boolean;
	/** Count of full-auto interactions this phase (for max_interactions_per_phase limit) */
	fullAutoInteractionCount: number;
	/** Count of detected deadlocks (repeated identical questions) in full-auto mode */
	fullAutoDeadlockCount: number;
	/** Hash of last question asked (for deadlock detection via hash comparison) */
	fullAutoLastQuestionHash: string | null;

	// Loop Detection (v6.29)
	/** Sliding window of last 10 Task delegation hashes for loop detection */
	loopDetectionWindow?: Array<{ hash: string; timestamp: number }>;
	/** Pending loop warning message to inject into next messagesTransform (cleared after injection) */
	loopWarningPending?: { agent: string; message: string; timestamp: number };
	/** Flag to track if the 50% context pressure warning has been sent this session */
	contextPressureWarningSent?: boolean;
	/** Queue of advisory messages (e.g., SLOP, context pressure) pending injection into next messagesTransform */
	pendingAdvisoryMessages?: string[];
	/** Fingerprint of the most recent provider-failure transcript that received recovery guidance */
	lastProviderRecoveryFingerprint?: string;

	// Stale state detection (Bug B)
	/** Timestamp when session was rehydrated from snapshot (0 if never rehydrated) */
	sessionRehydratedAt: number;

	// Hydration ownership and generation fencing (issue #2667)
	/**
	 * Canonical project key that owns this session's live state. Written ONLY
	 * by `startAgentSession` (from its `directory` argument) and by
	 * `rehydrateState` (from the HYDRATING directory). A hydration for project
	 * K evicts only sessions whose `owningProjectKey` is K.
	 *
	 * DELIBERATELY NOT SNAPSHOTTED: `serializeAgentSession` is field-explicit
	 * so this never round-trips. Ownership is defined by which project's
	 * plugin instance created/restored the session, never by snapshot bytes —
	 * a snapshot is per-project on disk, so the hydrating directory is the
	 * only trustworthy attribution source. `undefined` = unowned (created
	 * without a directory): such sessions survive every hydration — fail-open
	 * toward preservation.
	 */
	owningProjectKey?: string;
	/**
	 * Hydration generation this session was created/restored AT.
	 * `startAgentSession` stamps `currentGeneration + 1` (newer than any
	 * in-flight hydration); `rehydrateState` stamps its applying generation.
	 * A hydration at authority `{ generation: g, epoch: e }` evicts owned
	 * sessions from another epoch and same-epoch sessions with
	 * `hydrationStamp <= g`, so sessions created after `g` began survive only
	 * within the same authority incarnation.
	 * `hydrationAuthorityEpoch` disambiguates a numerically reused generation
	 * after bounded project-authority eviction or reset. Also never snapshotted.
	 */
	hydrationStamp?: number;
	/**
	 * Process-local authority epoch paired with `hydrationStamp`. A session from
	 * an older project-authority incarnation is stale even when its numeric
	 * generation is larger than the current generation (issue #2668 ABA guard).
	 * Deliberately omitted from snapshots with the other ownership fields.
	 */
	hydrationAuthorityEpoch?: number;

	// PRM (Process Remediation Manager) - Phase 1
	/** Pattern type to detection count mapping */
	prmPatternCounts: Map<string, number>;
	/** Current escalation level (0=none, 1=guidance, 2=strong guidance, 3=hard stop) */
	prmEscalationLevel: number;
	/** Last pattern detected (if any) */
	prmLastPatternDetected: PatternMatch | null;
	/** Current trajectory step counter */
	prmTrajectoryStep: number;
	/** Whether a hard stop has been triggered */
	prmHardStopPending: boolean;
	/**
	 * Issue #2063 C2 — second, independent one-shot token for the PRM hard stop.
	 *
	 * `prmHardStopPending` is the DENY token: guardrails `toolBefore` consumes it
	 * by throwing the HARD STOP denial once. `prmHardStopInjectPending` is the
	 * INJECT token: `messagesTransform` consumes it by prepending the
	 * `[HARD STOP]` block into the next completion. They are deliberately
	 * separate because either consumer can run first, and a single shared flag
	 * meant whichever ran first disarmed the other — so the escalation was either
	 * denied without ever being explained, or explained without ever being
	 * denied.
	 *
	 * Optional: ~25 existing test/session literals enumerate the required PRM
	 * fields, and this one is additive.
	 */
	prmHardStopInjectPending?: boolean;
	/**
	 * Issue #2134 — episode ledger for the escalation ladder.
	 *
	 * Maps an episode key (`patternType|startStep`) to the occurrence count that
	 * episode had when it last recorded a strike. A detector re-emits the SAME
	 * ongoing episode on every tool call with a growing `stepRange[1]` (a coder
	 * reading more files extends one `context_thrash` run), and the trajectory
	 * cursor cannot suppress that because the episode's end step always advances
	 * past it. Counting each re-emission as a fresh strike walked ONE ordinary
	 * episode from level 1 to level 3 in three tool calls and wedged healthy coder
	 * sessions behind a hard stop.
	 *
	 * A match strikes when its episode is new, or when that episode has gained
	 * another full threshold's worth of occurrences since it last struck. Both
	 * rungs are needed: three of the five detectors never advance an episode's
	 * start step while it runs, so without the growth rung they would strike
	 * exactly once and could never reach level 2 or 3. See the EPISODE GATE
	 * comment in `src/prm/index.ts` for the per-detector derivation.
	 *
	 * Optional for the same reason as `prmHardStopInjectPending`: ~25 existing
	 * test/session literals enumerate the required PRM fields, and this is additive.
	 */
	prmStruckEpisodes?: Map<string, number>;
	/**
	 * Issue #2134 follow-up — mirror of the escalation tracker's LADDER counts,
	 * keyed by `resolveLadderKey(match)` (`pattern|target`, or bare `pattern` for
	 * a pattern reporting a growing target set).
	 *
	 * Deliberately separate from `prmPatternCounts`, which stays keyed by pattern
	 * type as the observable per-pattern tally that telemetry and tests read. The
	 * two are different keyspaces and must not be conflated: the tracker-rebuild
	 * path below used to seed itself from `prmPatternCounts`, which would now
	 * hand pattern-type keys to a ladder that counts by target and silently
	 * mis-restore every count.
	 */
	prmLadderCounts?: Map<string, number>;
	/** Issue #2678 — per-ladder hard-stop episode state mirrored from the
	 * escalation tracker (terminal flag, cooldown, trigger latch); reset with
	 * the ladder counts it is keyed alongside. Not serialized. */
	prmEpisodes?: Map<string, PrmEpisodeState>;
	/** Issue #2678 — tracker generation mirrored per strike; owner-checked
	 * PRM resets must match it exactly or fail closed. */
	prmEpisodeGeneration?: number;
	/**
	 * Issue #2134 — dispatch identity of the delegation whose start already reset
	 * this session's PRM state. Holds the Task tool `callID`, which is unique per
	 * dispatch.
	 *
	 * The reset hook (`delegationGateHooks.taskMetadata`) is driven by
	 * `message.part.updated`, which fires repeatedly for the SAME Task part as the
	 * child runs. An unguarded reset there would clear the escalation ladder on
	 * every part update and disarm PRM permanently — a fail-open far worse than
	 * the wedge it is meant to prevent. Comparing against this field makes the
	 * reset exactly once per dispatch.
	 */
	prmDelegationCallId?: string;
	// NOTE (issue #2063 C2, reviewer round-4 REQUIRED 3): there is deliberately
	// NO `prmHardStopDeliveredAt` field. A delivery timestamp was added here and
	// stamped at the deny site, but it had zero readers and was never serialized,
	// so it was write-only state on a hot, bounded session object. The
	// `prm_hard_stop_delivered` telemetry event — which already carries
	// sessionID, pattern, level, and count — is the delivery-observability
	// surface. Do not reintroduce the field without a reader.
	/** Per-session escalation tracker instance (set lazily by PRM hook) */
	prmEscalationTracker?: EscalationTracker;
	/** Cross-turn set of already-injected PRM advisory dedupe keys
	 *  (issue #1976 B1). The pushAdvisory helper only dedupes WITHIN a turn
	 *  (the drain clears pendingAdvisoryMessages each turn); this set suppresses
	 *  re-injecting the same pattern@level on subsequent tool calls until the
	 *  pattern's count advances escalation. Bounded by distinct (pattern, level)
	 *  pairs — at most (numPatterns × 3 levels). */
	prmInjectedAdvisoryKeys: Set<string>;

	/**
	 * Issue #2063 B3/B5 — whether an "execution episode" is currently armed for
	 * this session.
	 *
	 * An episode arms when the session actually attempts execution work (a `Task`
	 * dispatch to a mutating/verifying role, or an `update_task_status(...,
	 * in_progress)` that succeeds) and disarms on episode lapse. Consumers read
	 * it through {@link isExecutionEpisodeArmed} in
	 * `src/hooks/guardrails/execution-episode.ts` rather than touching the field,
	 * so the arming policy has exactly one owner.
	 *
	 * Deliberately reset on rehydrate (see `src/session/snapshot-reader.ts`): a
	 * stale `in_progress` task left over from a previous session must NOT arm a
	 * fresh one.
	 */
	executionEpisodeArmed?: boolean;

	// PR Monitor subscriptions (Phase 1)
	/** Active PR subscriptions for the background poller, keyed by `${repoFullName}::${prNumber}` */
	prSubscriptions: Map<string, PrSubscriptionState>;

	// Linked Knowledge (#1849)
	/**
	 * Cached canonical cohort id for this session's directory (issue #1849).
	 * Resolved once at `chat.message` (where sessionID + agent are reliably
	 * present) and reused by the system-enhancer's cohort-identity line and the
	 * PromotionEvidenceRecord writer — so neither re-runs `resolveCohortId`
	 * (which spawns git) on a per-turn / per-receipt hot path. Persisted through
	 * snapshots so restored sessions keep the value. `undefined` when not yet
	 * resolved (pre-existing sessions, restored old snapshots, or resolution
	 * failed); callers must handle the miss with a bounded fallback.
	 */
	cachedCohortId?: string;

	// Model divergence detection (#1896)
	/**
	 * The `provider/model` most recently OBSERVED on this (architect/primary)
	 * session's assistant turns (e.g. "anthropic/claude"). Persisted through
	 * snapshots and deliberately NOT reset on rehydration, so a silent model
	 * switch across an interrupt can be detected on resume by comparing the
	 * pre-interrupt observation with the first post-resume one. `undefined` until
	 * first observed.
	 */
	lastObservedModel?: string;
	/** Provider id paired with `lastObservedModel` (#1896). */
	lastObservedProviderID?: string;
	/** One-shot guard: the resume model-change advisory has fired for this rehydration (#1896). */
	resumeModelAdvisoryDone?: boolean;
	/** One-shot guard: the config-vs-UI model advisory has fired for this session (#1896). */
	configModelAdvisoryDone?: boolean;
	/**
	 * One-shot guard: the first-run non-architect advisory has fired for this
	 * session (#2493 K3 UX-3). Keyed by sessionID only — "session starts on a
	 * non-architect agent" is operationalized as the first user message
	 * arriving on a non-architect agent (the OpenCode plugin v1 shape has no
	 * session-start hook).
	 */
	nonArchitectAdvisoryDone?: boolean;
}

export type NonTransientErrorCategory =
	| 'shell_parse_error'
	| 'command_not_found'
	| 'sandbox_wrapper_failure'
	| 'general_permanent';

export interface NonTransientCircuitState {
	ownerAgent: string;
	ownerInvocationId: number;
	category: NonTransientErrorCategory | null;
	sameCategoryCount: number;
	hardStop: boolean;
	lastSignal: string | null;
}

export interface PendingToolExecution {
	tool: string;
	originalCommand: string;
	sandboxWrapped: boolean;
	ownerAgent: string;
	ownerInvocationId: number;
}

function createNonTransientCircuitState(
	agentName: string,
	invocationId: number,
): NonTransientCircuitState {
	return {
		ownerAgent: stripKnownSwarmPrefix(agentName),
		ownerInvocationId: invocationId,
		category: null,
		sameCategoryCount: 0,
		hardStop: false,
		lastSignal: null,
	};
}

/**
 * Represents a single agent invocation window with isolated guardrail budgets.
 * Each time the architect delegates to an agent, a new window is created.
 * Architect never creates windows (unlimited).
 */
export interface InvocationWindow {
	/** Unique ID for this invocation (increments per agent type) */
	id: number;
	/** Agent name (stripped of swarm prefix) */
	agentName: string;
	/** Timestamp when this invocation started */
	startedAtMs: number;
	/** Tool calls made in this invocation */
	toolCalls: number;
	/** Consecutive errors in this invocation */
	consecutiveErrors: number;
	/** Whether hard limit was hit for this invocation */
	hardLimitHit: boolean;
	/** Timestamp of most recent successful tool call */
	lastSuccessTimeMs: number;
	/** Circular buffer of recent tool calls (max 20) for repetition detection */
	recentToolCalls: Array<{ tool: string; argsHash: number; timestamp: number }>;
	/** Whether soft warning has been issued for this invocation */
	warningIssued: boolean;
	/** Human-readable warning reason */
	warningReason: string;
	/** Transient model error retry count for this invocation (resets per window) */
	transientRetryCount: number;
}

// Process-global tool aggregates — intentionally shared across all run contexts.
// Isolated per-run maps live on AgentRunContext; this one is a cross-run accumulator.
const _toolAggregates = new Map<string, ToolAggregate>();

/**
 * Default run context — the single active run for current single-threaded behavior.
 * PR 2 will create additional contexts for parallel dispatcher slots.
 */
export const defaultRunContext = new AgentRunContext<
	ToolCallEntry,
	ToolAggregate,
	DelegationEntry,
	AgentSessionState,
	EnvironmentProfile
>('default', _toolAggregates);

// Registry for future multi-run dispatch (dark, not yet populated by production code).
const _runContexts = new Map<string, typeof defaultRunContext>();

/**
 * Return the AgentRunContext for the given runId.
 * No argument or unknown runId returns defaultRunContext (single-run semantics preserved).
 */
export function getRunContext(runId?: string): typeof defaultRunContext {
	if (!runId) return defaultRunContext;
	return _runContexts.get(runId) ?? defaultRunContext;
}

/**
 * Singleton state object for sharing data across hooks.
 * Per-run maps are backed by defaultRunContext so that swarmState references
 * stay valid and single-run behavior is unchanged.
 */
export const swarmState = {
	/** Active tool calls — keyed by callID for before→after correlation */
	activeToolCalls: defaultRunContext.activeToolCalls,

	/** Aggregated tool usage stats — process-global accumulator */
	toolAggregates: defaultRunContext.toolAggregates,

	/** Active agent per session — keyed by sessionID, updated by chat.message hook */
	activeAgent: defaultRunContext.activeAgent,

	/**
	 * Primary owner per session — keyed by sessionID (#3320). The last PRIMARY
	 * agent identity recorded through chat.message / the v2 seed: the swarm
	 * architect (plain or prefixed) or any non-swarm agent (build/plan/general).
	 * Swarm SUBAGENT names never become the primary owner; handoffs restore
	 * `getPrimaryOwner(sessionID) ?? ORCHESTRATOR_NAME`.
	 */
	primaryOwnerBySession: new Map<string, string>(),

	/** Delegation chains per session — keyed by sessionID */
	delegationChains: defaultRunContext.delegationChains,

	/** Number of events since last flush */
	pendingEvents: 0,

	/** SDK client — set at plugin init for curator LLM delegation */
	opencodeClient: null as OpencodeClient | null,

	/** All registered curator agent names across all swarms (with their swarm prefix).
	 * e.g. ['curator_init'] for a single default swarm, or
	 * ['swarm1_curator_init', 'swarm2_curator_init', ...] for multiple named swarms.
	 * Set at plugin init after agents are built. The factory resolves the correct
	 * name at call time by matching the active session's agent prefix. */
	curatorInitAgentNames: [] as string[],
	curatorPhaseAgentNames: [] as string[],
	curatorPostmortemAgentNames: [] as string[],
	curatorConsolidationAgentNames: [] as string[],

	/** All registered skill_improver / spec_writer agent names across swarms,
	 * mirroring curatorInitAgentNames so the LLM delegate factory can resolve
	 * the correct prefixed agent under multi-swarm configs. */
	skillImproverAgentNames: [] as string[],
	specWriterAgentNames: [] as string[],

	/** v2: in-memory cache of "currently-active critical directive ids" per
	 *  session+task, populated by the knowledge-injector when it injects a
	 *  critical+matching directive. Read by the toolBefore enforcement gate
	 *  so we don't re-scan the entire knowledge file on every high-risk tool
	 *  call. Cleared by phase change, curator commits, knowledge mutations,
	 *  and resetSwarmState. FIFO-capped — see setCriticalShownIds. */
	currentCriticalShownIds: new Map<
		string,
		{ ids: string[]; taskId?: string; phase?: string; generatedAt: number }
	>(),

	/** v2: dedup set for ack records. Key = `${sessionId}|${id}|${result}`.
	 *  Prevents the chat.messages.transform path AND a knowledge_ack tool call
	 *  from double-counting the same ack within a session. FIFO-capped —
	 *  see addKnowledgeAckDedup. */
	knowledgeAckDedup: new Set<string>(),

	/** v2: per-session denial counter for the knowledge-application enforcement
	 *  gate's deadlock escape hatch (`knowledgeApplicationGateBefore`). Keyed by
	 *  sessionID; each entry also records the `directiveKey` (a sorted, joined
	 *  fingerprint of the critical-directive-id set the count was accumulated
	 *  against) so a session that has its critical directives swapped out from
	 *  under it — an ordinary occurrence on phase/task transitions via
	 *  `setCriticalShownIds` — does not carry a stale denial count into an
	 *  unrelated new directive's budget. FIFO-capped — see
	 *  incrementGateDenialCount/clearGateDenialCount. */
	gateDenialCounts: new Map<string, { count: number; directiveKey: string }>(),

	/**
	 * All generated agent names registered with OpenCode at plugin init.
	 * Used by Full-Auto v2 delegation guard to apply strict registry-aware
	 * canonical-role extraction (so user-supplied prose like
	 * `not_an_architect` cannot collapse to `architect` via suffix-only
	 * matching). Populated by `src/index.ts` after `createAgents`.
	 */
	generatedAgentNames: [] as string[],

	/**
	 * Last known context budget per session — keyed by sessionID.
	 *
	 * `pct` is the budget percentage (0-100); `tokens` is the DENOMINATOR it was
	 * computed against. They are stored together because a percentage without
	 * its denominator cannot be turned back into a token estimate, and
	 * `/swarm status` renders both — reading them from different sources would
	 * show a token figure that does not match the percentage beside it.
	 *
	 * Keyed rather than global (AGENTS.md invariant 8). These were two bare
	 * module-level scalars, which was harmless only while the budget check threw
	 * on every call and left them pinned at 0. Now that the check runs, a bare
	 * global leaks across sessions: a busy session reporting 85% would trip the
	 * default-on compaction service's emergency tier — and the `>= 50%` CONTEXT
	 * PRESSURE advisory — inside an unrelated small session. compaction-service
	 * keys its *hysteresis* per session, so the wrong session's state machine
	 * would advance on another session's number.
	 *
	 * Write via `setSessionBudget`, read via `getSessionBudgetPct` /
	 * `getSessionBudgetTokens`; `/swarm status` uses `getDisplayBudget`.
	 */
	lastBudgetBySession: new Map<string, { pct: number; tokens: number }>(),

	/**
	 * Final model-visible prompt pressure per session (#2107 §3) — the ONE
	 * truthful measurement taken after every injector has run and the system
	 * messages have been consolidated. Unlike `lastBudgetBySession` (the swarm
	 * INJECTION FOOTPRINT pct measured from an intermediate file surface),
	 * this is estimated total prompt tokens vs the same model limit physical
	 * pruning uses. Written by the final-context-accounting step; read by the
	 * compaction tiers, the CONTEXT PRESSURE advisory, and `/swarm status`.
	 * Bounded via {@link setFinalPromptPressure} (AGENTS.md invariant 8).
	 */
	finalPromptPressureBySession: new Map<
		string,
		{
			pct: number;
			usedTokens: number;
			limitTokens: number;
			estimatorSource: string;
			providerReported: boolean;
		}
	>(),

	/**
	 * Per-session final-accounting warning-band latch (#2107 §3): one bounded
	 * advisory per session per band (warn / critical). Kept here — not in the
	 * hook module — so `resetSwarmState` covers it like every other
	 * session-keyed map (AGENTS.md invariant 8). Bounded via
	 * {@link setFinalAccountingWarningBand}.
	 */
	finalAccountingWarningBandsBySession: new Map<
		string,
		{ warn: boolean; critical: boolean }
	>(),

	/**
	 * Live `model.limit.context` per session — keyed by sessionID and bound to
	 * the reporting model/provider identity. Recorded by the
	 * `experimental.chat.system.transform` hook (the only hook the host
	 * gives a `Model` to) and read by the `experimental.chat.messages.transform`
	 * consumers, which receive messages but no model object. Bounded via
	 * {@link setLiveContextWindow} (AGENTS.md invariant 8).
	 */
	liveContextWindows: new Map<
		string,
		{ tokens?: number; modelID?: string; providerID?: string }
	>(),

	/**
	 * Issue #3036: dispatch lineage — child session id → the session id of the
	 * architect whose Task call dispatched that child. Populated authoritatively
	 * by the delegation gate's taskMetadata hook (host-observed pair; the parent
	 * id always comes from `part.sessionID`, never from tool-controlled
	 * metadata) and best-effort by injection-time pending adoption at child
	 * registration. Read by the knowledge_receipt tool to authorize a child's
	 * filing against its dispatching architect's receipt-membership stamps.
	 * Bounded via {@link MAX_TRACKED_DISPATCH_PARENTS} (AGENTS.md invariant 8);
	 * cleared with the other session-keyed maps on reset and end-of-session.
	 */
	dispatchParentByChildSession: new Map<string, DispatchParentEntry>(),

	/**
	 * Issue #3036: injection-time dispatch facts awaiting child registration.
	 * Recorded when the architect-side delegate-directive injection commits a
	 * membership (parent session + delegated target role), consumed when a
	 * child session with a matching role is created before its taskMetadata
	 * event arrives. Entries expire via
	 * {@link PENDING_DISPATCH_AUTHORIZATION_TTL_MS} and the queue is capped by
	 * {@link MAX_TRACKED_DISPATCH_PARENTS}.
	 */
	pendingDispatchAuthorizations: [] as PendingDispatchAuthorization[],

	/** Per-session guardrail state — keyed by sessionID */
	agentSessions: defaultRunContext.agentSessions,

	/** In-flight rehydration promises — awaited by rehydrateState before clearing agentSessions */
	pendingRehydrations: new Set<Promise<void>>(),

	// Full Auto Mode (Phase 4)
	/** Whether full-auto mode is enabled in config */
	fullAutoEnabledInConfig: false,

	/** Per-session environment profiles — keyed by sessionID */
	environmentProfiles: defaultRunContext.environmentProfiles,
};

/**
 * Reset all state to initial values - useful for testing
 */
export function resetSwarmState(): void {
	swarmState.activeToolCalls.clear();
	swarmState.toolAggregates.clear();
	swarmState.activeAgent.clear();
	swarmState.primaryOwnerBySession.clear();
	swarmState.delegationChains.clear();
	swarmState.pendingEvents = 0;
	swarmState.lastBudgetBySession.clear();
	swarmState.finalPromptPressureBySession.clear();
	clearAllTurnLedgers();
	swarmState.finalAccountingWarningBandsBySession.clear();
	swarmState.liveContextWindows.clear();
	swarmState.agentSessions.clear();
	clearSnapshotSessionOwnerships();
	// Reset the opportunistic idle-sweep cooldown so a fresh process / test run
	// sweeps on first session activity (invariant 8: bounded global state with
	// an explicit reset path).
	_lastIdleSweepAtMs = 0;
	clearTrajectoryCache();
	clearTrajectoryStepCounters();
	swarmState.pendingRehydrations.clear();
	swarmState.opencodeClient = null;
	swarmState.curatorInitAgentNames = [];
	swarmState.curatorPhaseAgentNames = [];
	swarmState.curatorPostmortemAgentNames = [];
	swarmState.curatorConsolidationAgentNames = [];
	swarmState.skillImproverAgentNames = [];
	swarmState.specWriterAgentNames = [];
	swarmState.currentCriticalShownIds.clear();
	swarmState.knowledgeAckDedup.clear();
	swarmState.gateDenialCounts.clear();
	swarmState.generatedAgentNames = [];
	// Issue #3036: dispatch lineage is session-scoped state — clear it with the
	// other session-keyed maps (the re-dispatch repopulates before any child files).
	swarmState.dispatchParentByChildSession.clear();
	swarmState.pendingDispatchAuthorizations = [];
	// Issue #2667: per-project hydration ownership/generation/cache registries.
	clearHydrationOwnershipState();
	// Full Auto Mode (Phase 4)
	swarmState.fullAutoEnabledInConfig = false;
	swarmState.environmentProfiles.clear();
	clearAllActionCircuits();
	clearAllTaskModelRoutingState();
	// v6.70.0 gap-closure (#496): clear the module-scoped pending coder-scope
	// map so a /swarm close + new session with a colliding taskId (e.g. "1.1")
	// cannot inherit stale scope from the previous swarm.
	clearPendingCoderScope();
	for (const binding of clearScopeBindings()) {
		clearScopeBindingFromDisk({
			directory: binding.workspaceIdentity,
			binding,
		});
	}
	resetStandardWorktreeIsolationState();
	// Issues #3509/#3516: the process-local route-invalidation registry is
	// module-scoped bounded state — clear it with the rest so every test suite
	// and /swarm reset-session starts from an empty registry (invariant 8).
	routeInvalidationRegistryTestExports.reset();
	// Issue #3608: the execution-stall monitor keeps module-scoped
	// session-keyed state (armed episode + non-progress counter, pending
	// dispatch roles). Without this clear, a later session reusing the same
	// sessionID counts against a stale episode and can be denied at the
	// stall threshold with no visible cause. Same class as the route-invalidation
	// registry above (invariant 8: explicit reset path for bounded global state).
	resetExecutionStallState();
	resetRealtimeLearningNudgeState();
	// v6.71+ Clear the council-mode disagreement warn-once memo so tests and
	// fresh sessions observe consistent first-time warnings.
	_councilDisagreementWarned.clear();
	// Note: Session-scoped fields (architectWriteCount, gateLog, reviewerCallCount, lastGateFailure)
	// are cleared when agentSessions entries are deleted
}

/**
 * Reset swarm state while preserving the 8 module-scoped singletons that are
 * populated once at plugin init and must survive a /swarm close + re-init
 * within the same process lifetime.
 *
 * The preserved fields are:
 * - opencodeClient (SDK client for curator/full-auto delegation)
 * - fullAutoEnabledInConfig (config flag read at init)
 * - curatorInitAgentNames, curatorPhaseAgentNames, curatorPostmortemAgentNames,
 *   curatorConsolidationAgentNames (curator registry)
 * - skillImproverAgentNames, specWriterAgentNames (skill/spec registry)
 * - generatedAgentNames (full-auto delegation guard registry)
 *
 * Implementation: save all to locals, call resetSwarmState(), restore all.
 * Synchronous (matches resetSwarmState contract). Errors from resetSwarmState
 * propagate to caller (no try/catch wrapper).
 */
export function resetSwarmStatePreservingSingletons(): void {
	const preservedOpencodeClient = swarmState.opencodeClient;
	const preservedFullAutoEnabledInConfig = swarmState.fullAutoEnabledInConfig;
	const preservedCuratorInitAgentNames = swarmState.curatorInitAgentNames;
	const preservedCuratorPhaseAgentNames = swarmState.curatorPhaseAgentNames;
	const preservedCuratorPostmortemAgentNames =
		swarmState.curatorPostmortemAgentNames;
	const preservedCuratorConsolidationAgentNames =
		swarmState.curatorConsolidationAgentNames;
	const preservedSkillImproverAgentNames = swarmState.skillImproverAgentNames;
	const preservedSpecWriterAgentNames = swarmState.specWriterAgentNames;
	const preservedGeneratedAgentNames = swarmState.generatedAgentNames;

	resetSwarmState();

	swarmState.opencodeClient = preservedOpencodeClient;
	swarmState.fullAutoEnabledInConfig = preservedFullAutoEnabledInConfig;
	swarmState.curatorInitAgentNames = preservedCuratorInitAgentNames;
	swarmState.curatorPhaseAgentNames = preservedCuratorPhaseAgentNames;
	swarmState.curatorPostmortemAgentNames = preservedCuratorPostmortemAgentNames;
	swarmState.curatorConsolidationAgentNames =
		preservedCuratorConsolidationAgentNames;
	swarmState.skillImproverAgentNames = preservedSkillImproverAgentNames;
	swarmState.specWriterAgentNames = preservedSpecWriterAgentNames;
	swarmState.generatedAgentNames = preservedGeneratedAgentNames;
}

/**
 * Default idle-TTL (ms) after which a session with no tool activity is
 * considered stale and eligible for eviction (2 hours). Extracted to a single
 * constant so startAgentSession (eager eviction) and the opportunistic idle
 * sweep share one source of truth instead of duplicating the literal.
 * Exported for the coder-settlement stale-claim policy (#4200 round 15): a
 * liveness quiet period longer than this cannot be honoured, because the
 * sweep drops the session the guard reads, so such a config turns automatic
 * reclaim off.
 */
export const STALE_SESSION_TTL_MS = 7_200_000;

/**
 * How long a tool call still in flight keeps its session from the idle sweep
 * (#4200 round 14): 510 minutes, the longest stale-claim TTL any config can
 * produce (the schema's largest coder max_duration_minutes, 480, plus the
 * 30-minute margin of computeCoderDispatchStaleTtlMs). The coder-settlement
 * liveness guard treats a call in flight for that long as dead, so the
 * session it belongs to is kept at least as long as the guard counts the
 * call. The bound matters: agent-activity's in-flight entries are cleared only
 * by tool.execute.after, so a killed call's entry is never removed, and an
 * unbounded exemption would keep its session forever (AGENTS.md invariant 8).
 */
export const STALE_SESSION_IN_FLIGHT_MAX_MS = (480 + 30) * 60_000;

/** Match the Stage-B scope builder's hard file-count ceiling. */
export const MAX_REVIEWER_SCOPE_GENERATION_FILES = 256;
/** One parent session may retain at most this many parallel task generations. */
export const MAX_REVIEWER_SCOPE_GENERATIONS = 256;
/** A generation cannot authorize more than this many distinct reviewer calls. */
export const MAX_CONSUMED_REVIEWER_CALL_IDS = 256;
/** Recent consumed owners are bounded to the maximum parallel generation set. */
export const MAX_REVIEWER_SCOPE_OWNERSHIP_HISTORY = 256;
/** Generation expiry never exceeds the parent session's normal idle TTL. */
export const REVIEWER_SCOPE_GENERATION_TTL_MS = STALE_SESSION_TTL_MS;

/**
 * Issue #3036: dispatch-lineage bounds (AGENTS.md invariant 8). Both the
 * child→parent map and the pending-authorization queue are capped and
 * FIFO-evicted at the same limit; pendings additionally expire so an
 * unconsumed dispatch fact cannot be adopted much later.
 */
export const MAX_TRACKED_DISPATCH_PARENTS = 200;
export const PENDING_DISPATCH_AUTHORIZATION_TTL_MS = 600_000;

/** Issue #3036: an injection-time dispatch fact awaiting child registration. */
export interface PendingDispatchAuthorization {
	parentSessionId: string;
	agentName: string;
	recordedAt: number;
}

function pruneExpiredPendingDispatchAuthorizations(now: number): void {
	const pendings = swarmState.pendingDispatchAuthorizations;
	if (pendings.length === 0) return;
	const alive = pendings.filter(
		(pending) =>
			now - pending.recordedAt <= PENDING_DISPATCH_AUTHORIZATION_TTL_MS,
	);
	if (alive.length !== pendings.length) {
		swarmState.pendingDispatchAuthorizations = alive;
	}
}

/**
 * Issue #3036: record an injection-time dispatch fact (parent session +
 * delegated target role) so the child session created for that dispatch can
 * adopt its dispatch parent at registration time if its taskMetadata event
 * has not landed yet. Bounded FIFO; never throws.
 */
export function recordPendingDispatchAuthorization(
	parentSessionId: string,
	agentName: string,
): void {
	if (!parentSessionId || !agentName) return;
	const now = Date.now();
	pruneExpiredPendingDispatchAuthorizations(now);
	swarmState.pendingDispatchAuthorizations.push({
		parentSessionId,
		agentName: stripKnownSwarmPrefix(agentName).toLowerCase(),
		recordedAt: now,
	});
	if (
		swarmState.pendingDispatchAuthorizations.length >
		MAX_TRACKED_DISPATCH_PARENTS
	) {
		swarmState.pendingDispatchAuthorizations.splice(
			0,
			swarmState.pendingDispatchAuthorizations.length -
				MAX_TRACKED_DISPATCH_PARENTS,
		);
	}
}

/**
 * #3403: one dispatch-lineage entry. `writeGeneration` is a per-write
 * monotonically increasing token allocated by every lineage write (see
 * writeDispatchParentEntry / setDispatchParentEntry) so a failed activation's
 * rollback can only undo ITS OWN write — a stale failure no-ops against any
 * newer write for the same child, including a newer attempt that wrote the
 * SAME parent (value equality alone cannot distinguish those).
 */
export interface DispatchParentEntry {
	parent: string;
	writeGeneration: number;
}

let dispatchParentWriteGeneration = 0;

/**
 * Issue #3036: authoritative dispatch-lineage write (host-observed pair — the
 * delegation gate's taskMetadata path). Overwrites any earlier best-effort
 * adoption for the same child and consumes the matching pending fact so it
 * cannot be adopted by a later same-role registration. Returns the write
 * generation allocated to this write (0 when the input was rejected).
 */
function setDispatchParentEntry(
	childSessionId: string,
	parentSessionId: string,
): number {
	if (!childSessionId || !parentSessionId) return 0;
	dispatchParentWriteGeneration += 1;
	// Delete-then-set refreshes insertion order so re-confirmed pairs are
	// evicted last (FIFO by last write, not by first insert).
	swarmState.dispatchParentByChildSession.delete(childSessionId);
	swarmState.dispatchParentByChildSession.set(childSessionId, {
		parent: parentSessionId,
		writeGeneration: dispatchParentWriteGeneration,
	});
	if (
		swarmState.dispatchParentByChildSession.size > MAX_TRACKED_DISPATCH_PARENTS
	) {
		const oldestKey = swarmState.dispatchParentByChildSession
			.keys()
			.next().value;
		if (oldestKey !== undefined) {
			swarmState.dispatchParentByChildSession.delete(oldestKey);
		}
	}
	return dispatchParentWriteGeneration;
}

/**
 * The complete Issue #3036 authoritative write (entry + expired-pending prune
 * + exactly-one matching pending-authorization consumption). Shared by the
 * generation-returning write entry point (writeDispatchParentEntry) so every
 * authoritative lineage write goes through one body.
 */
function commitDispatchParent(
	childSessionId: string,
	parentSessionId: string,
): number {
	if (!childSessionId || !parentSessionId) return 0;
	const generation = setDispatchParentEntry(childSessionId, parentSessionId);
	const now = Date.now();
	pruneExpiredPendingDispatchAuthorizations(now);
	const normalizedParent = parentSessionId;
	const pendings = swarmState.pendingDispatchAuthorizations;
	// Role is unknown here; consume the oldest pending for this parent if one
	// exists (the host-observed pair supersedes any queued fact for it).
	const matchIndex = pendings.findIndex(
		(pending) => pending.parentSessionId === normalizedParent,
	);
	if (matchIndex >= 0) pendings.splice(matchIndex, 1);
	return generation;
}

/**
 * #3403: the authoritative lineage write. The delegation gate's taskMetadata
 * uses the returned generation to scope a failed claim's rollback to exactly
 * this write.
 */
export function writeDispatchParentEntry(
	childSessionId: string,
	parentSessionId: string,
): number {
	return commitDispatchParent(childSessionId, parentSessionId);
}

/**
 * #3403: attempt-scoped lineage rollback. Acts ONLY when the live entry is
 * still the write identified by `writtenGeneration` — a newer write for the
 * same child (any parent, including the same parent) is never clobbered by an
 * older failure. Restores `previousParent` as a fresh generation, or deletes
 * the entry when this attempt's write created it.
 *
 * Deliberately NOT re-queued: the pending dispatch authorization the original
 * write consumed stays consumed (the host-observed pair superseded the queued
 * fact; restoring the pre-existing lineage is the state the failed activation
 * should leave behind).
 */
export function restoreDispatchParentEntry(
	childSessionId: string,
	writtenGeneration: number,
	previousParent: string | undefined,
): void {
	if (
		!childSessionId ||
		!Number.isSafeInteger(writtenGeneration) ||
		writtenGeneration <= 0
	)
		return;
	const live = swarmState.dispatchParentByChildSession.get(childSessionId);
	if (!live || live.writeGeneration !== writtenGeneration) return;
	if (previousParent === undefined) {
		swarmState.dispatchParentByChildSession.delete(childSessionId);
		return;
	}
	setDispatchParentEntry(childSessionId, previousParent);
}

/** Issue #3036: resolve a child session's registered dispatch parent, if any. */
export function resolveDispatchParent(
	childSessionId: string,
): string | undefined {
	return swarmState.dispatchParentByChildSession.get(childSessionId)?.parent;
}

/**
 * Issue #3036: best-effort adoption for a freshly created child session whose
 * taskMetadata event has not landed yet. Only fires when the child has no
 * lineage entry (the taskMetadata write is authoritative and can never be
 * clobbered) and consumes the OLDEST non-expired pending whose role matches
 * the create-time agent name. Fence note: pending roles are always delegated
 * targets (isDelegatedAgent gate at injection time) while transitive filer
 * registrations (cohort-cache) create under 'architect' — structurally
 * non-colliding; pinned by tests/unit/state/dispatch-parent-lineage-3036.test.ts.
 */
function adoptPendingDispatchAuthorization(
	newSessionId: string,
	agentName: string,
): void {
	if (swarmState.dispatchParentByChildSession.has(newSessionId)) return;
	const normalizedRole = stripKnownSwarmPrefix(agentName).toLowerCase();
	if (!normalizedRole) return;
	const now = Date.now();
	pruneExpiredPendingDispatchAuthorizations(now);
	const pendings = swarmState.pendingDispatchAuthorizations;
	const matchIndex = pendings.findIndex(
		(pending) => pending.agentName === normalizedRole,
	);
	if (matchIndex < 0) return;
	const [adopted] = pendings.splice(matchIndex, 1);
	if (!adopted) return;
	setDispatchParentEntry(newSessionId, adopted.parentSessionId);
}

/** Issue #3036: clear dispatch lineage for a session (child-keyed and parent-valued). */
export function clearDispatchLineageForSession(sessionId: string): void {
	swarmState.dispatchParentByChildSession.delete(sessionId);
	for (const [child, entry] of swarmState.dispatchParentByChildSession) {
		if (entry.parent === sessionId) {
			swarmState.dispatchParentByChildSession.delete(child);
		}
	}
	// The queued dispatch facts of the ended parent are equally dead — drop them
	// so a later same-role child cannot adopt lineage to a dead session.
	swarmState.pendingDispatchAuthorizations =
		swarmState.pendingDispatchAuthorizations.filter(
			(pending) => pending.parentSessionId !== sessionId,
		);
}

function isBoundedGenerationValue(value: string, maxLength: number): boolean {
	return (
		value.length > 0 &&
		value.length <= maxLength &&
		!Array.from(value).some((char) => {
			const code = char.charCodeAt(0);
			return code <= 0x1f || code === 0x7f;
		})
	);
}

function reviewerScopeGenerationKey(
	taskId: string,
	coderCallID: string,
	generation: number,
): string {
	return `${taskId}\0${coderCallID}\0${generation}`;
}

function reviewerScopeOwnershipKey(
	taskId: string,
	coderCallID: string,
	generation: number,
	sessionIncarnation: string,
): string {
	return `${taskId}\0${coderCallID}\0${generation}\0${sessionIncarnation}`;
}

function ensureReviewerScopeGenerationState(session: AgentSessionState): {
	generations: Map<string, ReviewerScopeGeneration>;
	counter: number;
	incarnation: string;
	latestByTask: Map<string, ReviewerScopeGenerationIdentity>;
	ownershipHistory: Map<string, ReviewerScopeOwnershipTombstone>;
} {
	session.reviewerScopeGenerations ??= new Map();
	session.reviewerScopeGenerationCounter ??= 0;
	session.reviewerScopeIncarnation ??= randomUUID();
	session.reviewerScopeLatestGenerationByTask ??= new Map();
	session.reviewerScopeOwnershipHistory ??= new Map();
	return {
		generations: session.reviewerScopeGenerations,
		counter: session.reviewerScopeGenerationCounter,
		incarnation: session.reviewerScopeIncarnation,
		latestByTask: session.reviewerScopeLatestGenerationByTask,
		ownershipHistory: session.reviewerScopeOwnershipHistory,
	};
}

function sweepReviewerScopeGenerations(
	session: AgentSessionState,
	now: number,
): void {
	const { generations } = ensureReviewerScopeGenerationState(session);
	for (const [key, entry] of generations) {
		// Claimed state is correlated to a durable reviewer delegation. Its
		// terminal/error/stale lifecycle owns cleanup; an unrelated in-memory
		// clock sweep must never invalidate a reviewer that is still running.
		// Merge-back states are actionable recovery state (issue #2100
		// contract D: conflicts RETAIN the generation) — capacity eviction and
		// same-task supersession remain their bounds, not the idle TTL.
		if (
			entry.status === 'claimed' ||
			entry.status === 'mergeback_pending' ||
			entry.status === 'mergeback_mismatch'
		) {
			continue;
		}
		if (
			!Number.isFinite(entry.createdAt) ||
			now < entry.createdAt ||
			now - entry.createdAt > REVIEWER_SCOPE_GENERATION_TTL_MS
		) {
			generations.delete(key);
		}
	}
}

/** Begin one exact coder generation after the full blocking before-chain passes. */
export function startReviewerScopeGeneration(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	background?: boolean;
	declaredFiles?: string[];
	/** Canonical root post-write capture must read from (lane or primary). */
	captureDirectory: string;
	/** Canonical workspace identity of `captureDirectory` (scope-binding identity). */
	workspaceIdentity: string;
	/** Dispatch-time git HEAD for committed-change reconciliation (issue #3655). */
	dispatchGitHead?: string | null;
	createdAt?: number;
}): ReviewerScopeGeneration | null {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (
		!session ||
		!isBoundedGenerationValue(input.taskId, 512) ||
		!isBoundedGenerationValue(input.coderCallID, 512) ||
		!input.captureDirectory.trim() ||
		!input.workspaceIdentity.trim()
	) {
		return null;
	}
	const now = input.createdAt ?? Date.now();
	sweepReviewerScopeGenerations(session, now);
	const { generations, counter, incarnation, latestByTask } =
		ensureReviewerScopeGenerationState(session);
	// A new coder call for the same task supersedes only older unclaimed
	// generations. Claimed generations remain bound to their already-approved
	// reviewer calls while the new coder generation proceeds independently.
	for (const [key, entry] of generations) {
		if (entry.taskId === input.taskId && entry.status !== 'claimed') {
			generations.delete(key);
		}
	}
	while (generations.size >= MAX_REVIEWER_SCOPE_GENERATIONS) {
		const oldestUnclaimed = [...generations.entries()].find(
			([, entry]) => entry.status !== 'claimed',
		)?.[0];
		if (!oldestUnclaimed) return null;
		generations.delete(oldestUnclaimed);
	}
	session.reviewerScopeGenerationCounter =
		counter >= Number.MAX_SAFE_INTEGER ? 1 : counter + 1;
	const generation: ReviewerScopeGeneration = {
		taskId: input.taskId,
		coderCallID: input.coderCallID,
		generation: session.reviewerScopeGenerationCounter,
		sessionIncarnation: incarnation,
		background: input.background === true,
		captureDirectory: input.captureDirectory,
		workspaceIdentity: input.workspaceIdentity,
		declaredFiles: [...new Set(input.declaredFiles ?? [])],
		modifiedFiles: [],
		modifiedFileFingerprints: [],
		captureFailures: [],
		status: 'collecting',
		dispatchGitHead:
			input.dispatchGitHead === undefined ? null : input.dispatchGitHead,
		createdAt: now,
	};
	if (!latestByTask.has(generation.taskId)) {
		while (latestByTask.size >= MAX_REVIEWER_SCOPE_GENERATIONS) {
			const oldestTask = latestByTask.keys().next().value as string | undefined;
			if (!oldestTask) break;
			latestByTask.delete(oldestTask);
		}
	}
	latestByTask.delete(generation.taskId);
	latestByTask.set(generation.taskId, {
		generation: generation.generation,
		coderCallID: generation.coderCallID,
		sessionIncarnation: generation.sessionIncarnation,
	});
	const key = reviewerScopeGenerationKey(
		generation.taskId,
		generation.coderCallID,
		generation.generation,
	);
	generations.set(key, generation);
	return cloneReviewerScopeGeneration(generation);
}

/** Route one child-observed write to its exact parent/task/coder generation. */
export function recordReviewerScopeGenerationFile(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	file: string;
	now?: number;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (
		!session ||
		!isBoundedGenerationValue(input.file, 4_096) ||
		!isBoundedGenerationValue(input.taskId, 512) ||
		!isBoundedGenerationValue(input.coderCallID, 512)
	) {
		return false;
	}
	sweepReviewerScopeGenerations(session, input.now ?? Date.now());
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			entry.taskId === input.taskId &&
			entry.coderCallID === input.coderCallID &&
			entry.status === 'collecting',
	);
	if (matches.length !== 1) return false;
	const generation = matches[0];
	if (generation.modifiedFiles.includes(input.file)) return true;
	if (generation.modifiedFiles.length >= MAX_REVIEWER_SCOPE_GENERATION_FILES) {
		const key = reviewerScopeGenerationKey(
			generation.taskId,
			generation.coderCallID,
			generation.generation,
		);
		generations.delete(key);
		return false;
	}
	generation.modifiedFiles.push(input.file);
	return true;
}

/**
 * Record the bounded post-write state only after a guarded child write returns
 * successfully. Pre-write routing in modifiedFiles remains authorization metadata.
 * A successful capture clears any retained typed failure for that file.
 */
export function recordReviewerScopeGenerationFileFingerprint(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	fingerprint: import('./hooks/reviewer-scope-file-fingerprint.js').ReviewerScopeFileFingerprint;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			entry.taskId === input.taskId &&
			entry.coderCallID === input.coderCallID &&
			entry.status === 'collecting',
	);
	if (matches.length !== 1) return false;
	const generation = matches[0];
	if (!generation.modifiedFiles.includes(input.fingerprint.file)) return false;
	generation.captureFailures = generation.captureFailures.filter(
		(entry) => entry.file !== input.fingerprint.file,
	);
	const existingIndex = generation.modifiedFileFingerprints.findIndex(
		(entry) => entry.file === input.fingerprint.file,
	);
	if (existingIndex >= 0) {
		generation.modifiedFileFingerprints[existingIndex] = {
			...input.fingerprint,
		};
		return true;
	}
	if (
		generation.modifiedFileFingerprints.length >=
		MAX_REVIEWER_SCOPE_GENERATION_FILES
	) {
		return false;
	}
	generation.modifiedFileFingerprints.push({ ...input.fingerprint });
	return true;
}

/**
 * Retain the LAST typed capture failure per file (upsert by file, bounded at
 * the generation file cap). Failures are diagnostic recovery metadata — they
 * never invalidate a generation by themselves.
 */
export function recordReviewerScopeGenerationCaptureFailure(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	file: string;
	code: string;
	retryable: boolean;
	at?: number;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session || !isBoundedGenerationValue(input.file, 4_096)) return false;
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			entry.taskId === input.taskId &&
			entry.coderCallID === input.coderCallID &&
			entry.status === 'collecting',
	);
	if (matches.length !== 1) return false;
	const generation = matches[0];
	const now = input.at ?? Date.now();
	// Latest observation wins: a failure recorded after a success retires the
	// stale fingerprint (its bytes are no longer the last-seen state) so the
	// completeness gate fails closed instead of publishing stale evidence.
	generation.modifiedFileFingerprints =
		generation.modifiedFileFingerprints.filter(
			(entry) => entry.file !== input.file,
		);
	const existingIndex = generation.captureFailures.findIndex(
		(entry) => entry.file === input.file,
	);
	if (existingIndex >= 0) {
		const existing = generation.captureFailures[existingIndex];
		generation.captureFailures[existingIndex] = {
			...existing,
			code: input.code,
			retryable: input.retryable,
			attempts: existing.attempts + 1,
			at: now,
		};
		return true;
	}
	if (
		generation.captureFailures.length >= MAX_REVIEWER_SCOPE_GENERATION_FILES
	) {
		generation.captureFailures.shift();
	}
	generation.captureFailures.push({
		file: input.file,
		code: input.code,
		retryable: input.retryable,
		attempts: 1,
		at: now,
	});
	return true;
}

/**
 * Mark the exact coder call terminal. Transactional publication (issue #2100
 * contract E): `ready` is published only when every observed file has exactly
 * one exact fingerprint — a half-populated fingerprint array is never exposed
 * as reviewable. Incomplete generations stay `collecting` (recoverable).
 */
export function markReviewerScopeGenerationReady(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	readyAt?: number;
	/** Canonical identity of the primary checkout; a lane-rooted generation is not reviewable from it until merge-back verification repoints the root. */
	primaryWorkspaceIdentity?: string;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const now = input.readyAt ?? Date.now();
	sweepReviewerScopeGenerations(session, now);
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			entry.taskId === input.taskId &&
			entry.coderCallID === input.coderCallID &&
			(entry.status === 'collecting' || entry.status === 'ready'),
	);
	if (matches.length !== 1) return false;
	const generation = matches[0];
	if (generation.status === 'ready') return true;
	if (
		input.primaryWorkspaceIdentity &&
		generation.workspaceIdentity !== input.primaryWorkspaceIdentity
	) {
		// Lane-captured bytes were never merge-back verified against this
		// primary: publishing ready would strand every later capture on a
		// lane directory that merge-back cleanup deletes.
		return false;
	}
	const complete =
		generation.modifiedFiles.length ===
			generation.modifiedFileFingerprints.length &&
		generation.modifiedFiles.every((file) =>
			generation.modifiedFileFingerprints.some((entry) => entry.file === file),
		);
	if (!complete) return false;
	generation.status = 'ready';
	generation.readyAt = now;
	return true;
}

/** Truthful no-change terminal: zero observed writes, verified zero diff (issue #2100 contract F). */
export function markReviewerScopeGenerationNoChange(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	at?: number;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const now = input.at ?? Date.now();
	sweepReviewerScopeGenerations(session, now);
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			entry.taskId === input.taskId &&
			entry.coderCallID === input.coderCallID &&
			entry.status === 'collecting',
	);
	if (matches.length !== 1) return false;
	const generation = matches[0];
	if (generation.modifiedFiles.length !== 0) return false;
	generation.status = 'no_change';
	generation.readyAt = now;
	return true;
}

/**
 * A lane-captured generation awaits merge-back verification before it is
 * reviewable from the primary root. Conflicts/deferred merges retain the
 * generation here — they are never relabeled as generic reviewer-stale.
 */
export function markReviewerScopeGenerationMergebackPending(input: {
	parentSessionID: string;
	taskId?: string;
	coderCallID: string;
	at?: number;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			(input.taskId === undefined || entry.taskId === input.taskId) &&
			entry.coderCallID === input.coderCallID &&
			(entry.status === 'collecting' || entry.status === 'ready'),
	);
	if (matches.length !== 1) return false;
	if (matches[0].status === 'mergeback_pending') return true;
	matches[0].status = 'mergeback_pending';
	return true;
}

/**
 * Pure state transition for merge-back settlement: a verified primary match
 * publishes `ready`; a typed reason retains the generation as
 * `mergeback_mismatch` for an actionable architect retry.
 */
export function settleReviewerScopeMergeback(input: {
	parentSessionID: string;
	taskId?: string;
	coderCallID: string;
	outcome:
		| {
				verified: true;
				primaryWorkspaceIdentity: string;
				primaryDirectory: string;
				at?: number;
		  }
		| { verified: false; reason: string; at?: number };
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			(input.taskId === undefined || entry.taskId === input.taskId) &&
			entry.coderCallID === input.coderCallID &&
			entry.status === 'mergeback_pending',
	);
	if (matches.length !== 1) return false;
	const generation = matches[0];
	const now = input.outcome.at ?? Date.now();
	if (input.outcome.verified) {
		generation.status = 'ready';
		if (generation.readyAt === undefined) generation.readyAt = now;
		generation.mergeback = {
			verifiedAt: now,
			primaryWorkspaceIdentity: input.outcome.primaryWorkspaceIdentity,
		};
		// The lane directory is torn down right after a verified merge-back;
		// every later capture/equality site must read the primary checkout the
		// manifest was verified against (issue #2100 F-001).
		generation.captureDirectory = input.outcome.primaryDirectory;
		generation.workspaceIdentity = input.outcome.primaryWorkspaceIdentity;
		return true;
	}
	generation.status = 'mergeback_mismatch';
	generation.mergeback = { failedAt: now, reason: input.outcome.reason };
	return true;
}

/** Read one exact coder generation for terminal guardrail/evidence checks. */
export function getReviewerScopeGenerationForCoderCall(input: {
	parentSessionID: string;
	taskId?: string;
	coderCallID: string;
	now?: number;
}): ReviewerScopeGeneration | null {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return null;
	sweepReviewerScopeGenerations(session, input.now ?? Date.now());
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			entry.coderCallID === input.coderCallID &&
			(input.taskId === undefined || entry.taskId === input.taskId),
	);
	return matches.length === 1 ? cloneReviewerScopeGeneration(matches[0]) : null;
}

/**
 * True when THIS coder call's generation is gone from the live set while a
 * NEWER coder call for the same task holds the latest-generation slot — the
 * exact supersession `startReviewerScopeGeneration` performs on re-dispatch
 * (it deletes every older unclaimed generation of the task). A completion
 * whose generation was superseded this way can never reconstruct its scope
 * handoff: retrying the ingestion just burns the redrive budget while the
 * successor dispatch is already running. Callers use this to consume such
 * completions as terminal-negative stale instead of retrying them.
 *
 * Deliberately NOT supersession when the session state is missing entirely
 * (a restart wiped it) — that case is not provable as superseded and keeps
 * the pre-existing retry semantics.
 */
export function isReviewerScopeGenerationSupersededForCoderCall(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const { generations, latestByTask } =
		ensureReviewerScopeGenerationState(session);
	const stillPresent = [...generations.values()].some(
		(entry) =>
			entry.taskId === input.taskId && entry.coderCallID === input.coderCallID,
	);
	if (stillPresent) return false;
	const latest = latestByTask.get(input.taskId);
	return latest !== undefined && latest.coderCallID !== input.coderCallID;
}

/** Inspect the only ready generation for a task without claiming it. */
export function peekReadyReviewerScopeGeneration(input: {
	parentSessionID: string;
	taskId: string;
	now?: number;
}): ReviewerScopeGeneration | null {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return null;
	sweepReviewerScopeGenerations(session, input.now ?? Date.now());
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) => entry.taskId === input.taskId && entry.status === 'ready',
	);
	return matches.length === 1 ? cloneReviewerScopeGeneration(matches[0]) : null;
}

/**
 * Inspect the single generation for a task in a NON-ready status
 * (`collecting` | `no_change` | `mergeback_pending` | `mergeback_mismatch`)
 * so lifecycle denials can name the exact typed recovery action instead of
 * generic stale. `collecting` was added for issue #3655's typed
 * attribution-empty / capture-incomplete denials.
 */
export function peekReviewerScopeGenerationByStatus(input: {
	parentSessionID: string;
	taskId: string;
	status:
		| 'collecting'
		| 'no_change'
		| 'mergeback_pending'
		| 'mergeback_mismatch';
	now?: number;
}): ReviewerScopeGeneration | null {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return null;
	sweepReviewerScopeGenerations(session, input.now ?? Date.now());
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) => entry.taskId === input.taskId && entry.status === input.status,
	);
	return matches.length === 1 ? cloneReviewerScopeGeneration(matches[0]) : null;
}

/**
 * Claim the only ready generation for an exact task after every blocking
 * reviewer before-hook has passed. Ambiguity fails closed to no receipt.
 */
export function claimReviewerScopeGeneration(input: {
	parentSessionID: string;
	taskId: string;
	reviewerCallID: string;
	now?: number;
}): ReviewerScopeGeneration | null {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (
		!session ||
		!isBoundedGenerationValue(input.taskId, 512) ||
		!isBoundedGenerationValue(input.reviewerCallID, 512)
	) {
		return null;
	}
	sweepReviewerScopeGenerations(session, input.now ?? Date.now());
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.entries()].filter(
		([, entry]) => entry.taskId === input.taskId && entry.status === 'ready',
	);
	if (matches.length !== 1) return null;
	const [key, generation] = matches[0];
	const consumedReviewerCallIDs = generation.consumedReviewerCallIDs ?? [];
	// Preserve every consumed ID. The next admission retires a full generation
	// instead of evicting an older ID and making that call replayable.
	if (consumedReviewerCallIDs.length >= MAX_CONSUMED_REVIEWER_CALL_IDS) {
		generations.delete(key);
		return null;
	}
	if (consumedReviewerCallIDs.includes(input.reviewerCallID)) return null;
	generation.status = 'claimed';
	generation.reviewerCallID = input.reviewerCallID;
	return cloneReviewerScopeGeneration(generation);
}

/** Bind the immutable scope captured immediately before the reviewer Task dispatch. */
export function attachReviewerScopeGenerationDispatchSnapshot(input: {
	parentSessionID: string;
	taskId: string;
	reviewerCallID: string;
	snapshot: ReviewerScopeDispatchSnapshot;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			entry.taskId === input.taskId &&
			entry.reviewerCallID === input.reviewerCallID &&
			entry.status === 'claimed' &&
			entry.coderCallID === input.snapshot.coderCallID &&
			entry.generation === input.snapshot.generation &&
			entry.sessionIncarnation === input.snapshot.sessionIncarnation,
	);
	if (matches.length !== 1) return false;
	matches[0].reviewerDispatchScope = {
		...input.snapshot,
		files: [...input.snapshot.files],
	};
	return true;
}

/** Terminal one-shot consumption by exact task and reviewer Task call. */
export function takeReviewerScopeGeneration(input: {
	parentSessionID: string;
	taskId: string;
	reviewerCallID: string;
	now?: number;
}): ReviewerScopeGeneration | null {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return null;
	sweepReviewerScopeGenerations(session, input.now ?? Date.now());
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.entries()].filter(
		([, entry]) =>
			entry.taskId === input.taskId &&
			entry.reviewerCallID === input.reviewerCallID &&
			entry.status === 'claimed',
	);
	if (matches.length !== 1) return null;
	const [key, generation] = matches[0];
	if (
		generation.background === true &&
		generation.readyAt !== undefined &&
		Number.isFinite(generation.createdAt) &&
		Number.isFinite(generation.readyAt)
	) {
		const { ownershipHistory } = ensureReviewerScopeGenerationState(session);
		while (ownershipHistory.size >= MAX_REVIEWER_SCOPE_OWNERSHIP_HISTORY) {
			const oldestKey = ownershipHistory.keys().next().value as
				| string
				| undefined;
			if (!oldestKey) break;
			ownershipHistory.delete(oldestKey);
		}
		const tombstone: ReviewerScopeOwnershipTombstone = {
			parentSessionID: input.parentSessionID,
			taskId: generation.taskId,
			coderCallID: generation.coderCallID,
			generation: generation.generation,
			sessionIncarnation: generation.sessionIncarnation,
			background: true,
			captureDirectory: generation.captureDirectory,
			workspaceIdentity: generation.workspaceIdentity,
			declaredFiles: [...generation.declaredFiles],
			modifiedFiles: [...generation.modifiedFiles],
			modifiedFileFingerprints: generation.modifiedFileFingerprints.map(
				(fingerprint) => ({ ...fingerprint }),
			),
			createdAt: generation.createdAt,
			readyAt: generation.readyAt ?? input.now ?? Date.now(),
			consumedAt: input.now ?? Date.now(),
		};
		ownershipHistory.set(
			reviewerScopeOwnershipKey(
				tombstone.taskId,
				tombstone.coderCallID,
				tombstone.generation,
				tombstone.sessionIncarnation,
			),
			tombstone,
		);
	}
	generations.delete(key);
	return cloneReviewerScopeGeneration(generation);
}

/** Read bounded immutable ownership history for delayed background ingestion. */
export function getReviewerScopeOwnershipHistory(input: {
	parentSessionID: string;
}): ReviewerScopeOwnershipTombstone[] {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return [];
	const { ownershipHistory } = ensureReviewerScopeGenerationState(session);
	return [...ownershipHistory.values()].map(
		cloneReviewerScopeOwnershipTombstone,
	);
}

/** Inspect one exact reviewer claim without consuming retryable state. */
export function peekReviewerScopeGenerationClaim(input: {
	parentSessionID: string;
	taskId: string;
	reviewerCallID: string;
	now?: number;
}): ReviewerScopeGeneration | null {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return null;
	sweepReviewerScopeGenerations(session, input.now ?? Date.now());
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.values()].filter(
		(entry) =>
			entry.taskId === input.taskId &&
			entry.reviewerCallID === input.reviewerCallID &&
			entry.status === 'claimed',
	);
	return matches.length === 1 ? cloneReviewerScopeGeneration(matches[0]) : null;
}

/** Clear one exact terminal/stale reviewer claim without touching parallel tasks. */
export function discardReviewerScopeGenerationClaim(input: {
	parentSessionID: string;
	taskId?: string;
	reviewerCallID: string;
	coderCallID?: string;
	generation?: number;
	sessionIncarnation?: string;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.entries()].filter(
		([, entry]) =>
			(input.taskId === undefined || entry.taskId === input.taskId) &&
			(input.coderCallID === undefined ||
				entry.coderCallID === input.coderCallID) &&
			(input.generation === undefined ||
				entry.generation === input.generation) &&
			(input.sessionIncarnation === undefined ||
				entry.sessionIncarnation === input.sessionIncarnation) &&
			entry.reviewerCallID === input.reviewerCallID &&
			entry.status === 'claimed',
	);
	if (matches.length !== 1) return false;
	generations.delete(matches[0][0]);
	return true;
}

/**
 * Return one exact, current APPROVED reviewer claim to ready for a distinct
 * reviewer call. Fail closed for superseded identities or exhausted replay state.
 */
export function releaseApprovedReviewerScopeGenerationClaim(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	generation: number;
	sessionIncarnation: string;
	reviewerCallID: string;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (
		!session ||
		!isBoundedGenerationValue(input.taskId, 512) ||
		!isBoundedGenerationValue(input.coderCallID, 512) ||
		!Number.isSafeInteger(input.generation) ||
		input.generation < 1 ||
		!isBoundedGenerationValue(input.sessionIncarnation, 512) ||
		!isBoundedGenerationValue(input.reviewerCallID, 512) ||
		!isReviewerScopeGenerationCurrent(input)
	) {
		return false;
	}
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.entries()].filter(
		([, entry]) =>
			entry.taskId === input.taskId &&
			entry.coderCallID === input.coderCallID &&
			entry.generation === input.generation &&
			entry.sessionIncarnation === input.sessionIncarnation &&
			entry.reviewerCallID === input.reviewerCallID &&
			entry.status === 'claimed',
	);
	if (matches.length !== 1) return false;
	const [key, generation] = matches[0];
	const consumedReviewerCallIDs = generation.consumedReviewerCallIDs ?? [];
	if (
		consumedReviewerCallIDs.length >= MAX_CONSUMED_REVIEWER_CALL_IDS ||
		consumedReviewerCallIDs.includes(input.reviewerCallID)
	) {
		generations.delete(key);
		return false;
	}
	generation.consumedReviewerCallIDs = [
		...consumedReviewerCallIDs,
		input.reviewerCallID,
	];
	generation.status = 'ready';
	delete generation.reviewerCallID;
	delete generation.reviewerDispatchScope;
	return true;
}

/**
 * Repo-relative spelling for declared-scope overlap comparison: forward
 * slashes, no leading `./`, surrounding whitespace trimmed. Local twin of the
 * stage-b-gates attribution normalizer (`normalizeAttributionPath`) —
 * importing it here would create a state.ts <-> stage-b-gates.ts cycle.
 */
function normalizeDeclaredOverlapEntry(file: string): string {
	return file
		.trim()
		.replaceAll('\\', '/')
		.replace(/^\.\/+/, '');
}

/**
 * Case-fold declared-scope keys on Windows only, mirroring the coder write
 * gate (`scope/path-identity` `normalizePathIdentity`) and the stage-b
 * scope-membership key: git `core.ignorecase` can report declared and routed
 * paths with different casing, so overlap must not be case-blind there.
 * Case-sensitive platforms keep exact matching.
 */
const DECLARED_OVERLAP_CASE_FOLD = process.platform === 'win32';

function declaredOverlapKey(entry: string): string {
	return DECLARED_OVERLAP_CASE_FOLD ? entry.toLowerCase() : entry;
}

/**
 * Segment-aware collision between two normalized declared-scope keys: equal
 * paths, or one entry is a directory container of the other. Exact-equality
 * matching alone treated `context` and `context/a.ts` as disjoint, so two
 * concurrently collecting coder generations sharing one checkout could each
 * receive mutation credit for `context/a.ts` even with identical
 * fingerprints (PR 3918 review F-002).
 */
function declaredOverlapKeysCollide(aKey: string, bKey: string): boolean {
	if (aKey === bKey) return true;
	if (aKey.length === 0 || bKey.length === 0) return false;
	return bKey.startsWith(`${aKey}/`) || aKey.startsWith(`${bKey}/`);
}

/**
 * Detect a concurrently collecting coder generation whose declaration overlaps
 * this exact coder call. Shared declared paths cannot be attributed safely from
 * one workspace snapshot, even when child write routing observed both calls.
 * Overlap is segment-aware: a directory declaration collides with every
 * descendant file declaration (and vice versa), not just with an identical
 * string — the receipts handoff filters route directory descendants through
 * this predicate, so exact matching would let ambiguous concurrent writes be
 * credited to more than one task.
 */
export function reviewerScopeGenerationHasDeclaredOverlap(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	declaredFiles: string[];
	workspaceIdentity?: string;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const { generations } = ensureReviewerScopeGenerationState(session);
	const declaredKeys = input.declaredFiles.map((file) =>
		declaredOverlapKey(normalizeDeclaredOverlapEntry(file)),
	);
	return [...generations.values()].some(
		(entry) =>
			entry.status === 'collecting' &&
			(!input.workspaceIdentity ||
				!entry.workspaceIdentity ||
				entry.workspaceIdentity === input.workspaceIdentity) &&
			(entry.taskId !== input.taskId ||
				entry.coderCallID !== input.coderCallID) &&
			entry.declaredFiles.some((file) =>
				declaredKeys.some((candidate) =>
					declaredOverlapKeysCollide(
						candidate,
						declaredOverlapKey(normalizeDeclaredOverlapEntry(file)),
					),
				),
			),
	);
}

/** Clear one exact collecting/ready coder generation on terminal error/stale. */
export function discardReviewerScopeGenerationForCoderCall(input: {
	parentSessionID: string;
	taskId?: string;
	coderCallID: string;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const { generations } = ensureReviewerScopeGenerationState(session);
	const matches = [...generations.entries()].filter(
		([, entry]) =>
			(input.taskId === undefined || entry.taskId === input.taskId) &&
			entry.coderCallID === input.coderCallID &&
			entry.status !== 'claimed',
	);
	if (matches.length !== 1) return false;
	generations.delete(matches[0][0]);
	return true;
}

/** Validate an async result against the latest coder generation for its task. */
export function isReviewerScopeGenerationCurrent(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	generation: number;
	sessionIncarnation: string;
}): boolean {
	const session = swarmState.agentSessions.get(input.parentSessionID);
	if (!session) return false;
	const { incarnation, latestByTask } =
		ensureReviewerScopeGenerationState(session);
	const latest = latestByTask.get(input.taskId);
	return (
		incarnation === input.sessionIncarnation &&
		latest?.generation === input.generation &&
		latest.coderCallID === input.coderCallID &&
		latest.sessionIncarnation === input.sessionIncarnation
	);
}

/**
 * Minimum interval (ms) between opportunistic idle sweeps triggered from the
 * per-tool-call hot path. Bounds the O(n) stale scan to at most once per
 * window so per-tool-call accounting stays effectively O(1) in the common
 * case while still reclaiming idle session state on a long-lived host.
 */
const IDLE_SWEEP_COOLDOWN_MS = 60_000;

/**
 * Cooldown timestamp (ms epoch) of the most recent opportunistic idle sweep.
 * Module-level state, but bounded by IDLE_SWEEP_COOLDOWN_MS and reset to 0 by
 * resetSwarmState so a fresh process / test sweeps on first activity
 * (invariant 8: keyed/bounded global state with an explicit reset path).
 */
let _lastIdleSweepAtMs = 0;

/**
 * The newest activity stamp of a session for the idle sweep (#4200 round
 * 14): `lastToolCallTime` (stamped when a tool call STARTS, and on every
 * chat.message), `lastToolCompletionTime` (agent-activity, any outcome), and
 * every invocation window's `lastSuccessTimeMs` (guardrails, on each
 * completion it does not classify as a failure). Measuring from the start
 * stamp alone dropped a coder 2 h after a long call started even when it had
 * completed minutes before, taking guardrails' idle clock with it, so the
 * coder-settlement liveness guard reclaimed a coder guardrails still treats
 * as live. `lastAgentEventTime` is not needed: every writer of it runs
 * ensureAgentSession, which sets `lastToolCallTime` to the same instant,
 * first. A non-finite stamp is ignored; a non-finite `lastToolCallTime`
 * with no other stamp keeps the pre-existing never-stale result.
 */
function newestSessionActivityMs(session: AgentSessionState): number {
	let newest = session.lastToolCallTime;
	const consider = (stamp: unknown): void => {
		if (
			typeof stamp === 'number' &&
			Number.isFinite(stamp) &&
			!(stamp <= newest)
		)
			newest = stamp;
	};
	consider(session.lastToolCompletionTime);
	if (session.windows) {
		for (const window of Object.values(session.windows))
			consider(window?.lastSuccessTimeMs);
	}
	return newest;
}

/**
 * Evict every agent session whose newest activity (newestSessionActivityMs)
 * is older than staleDurationMs, unless it has a tool call in flight that
 * started less than STALE_SESSION_IN_FLIGHT_MAX_MS ago, and drop the delegation chain and activeAgent entry keyed
 * by that same sessionID (both maps are keyed by sessionID — see
 * delegation-tracker.ts, which does `delegationChains.set(input.sessionID,
 * ...)` and `activeAgent.set(input.sessionID, ...)`). This is the single
 * eviction loop reused by BOTH startAgentSession (eager, on new session start)
 * and maybeSweepStaleSessions (opportunistic, on the hot path) so the logic is
 * never duplicated.
 *
 * @param staleDurationMs - Age threshold in ms (default 2h)
 * @param now - Current time in ms (injectable for deterministic tests)
 * @param directory - Optional project root whose locally-owned durable rows are tombstoned
 * @returns The list of evicted session IDs
 */
export function sweepStaleSessions(
	staleDurationMs = STALE_SESSION_TTL_MS,
	now = Date.now(),
	directory?: string,
): string[] {
	// Preserve the original strict-greater-than comparison so the existing
	// eager-eviction behavior and tests are byte-for-byte unchanged.
	const staleIds: string[] = [];
	// #4200 round 14: one pass over the in-flight calls, so the sweep stays
	// O(sessions + calls).
	const newestInFlightStart = new Map<string, number>();
	for (const call of swarmState.activeToolCalls.values()) {
		const started = call.startTime;
		if (typeof started !== 'number' || !Number.isFinite(started)) continue;
		const known = newestInFlightStart.get(call.sessionID);
		if (known === undefined || started > known)
			newestInFlightStart.set(call.sessionID, started);
	}
	for (const [id, session] of swarmState.agentSessions) {
		const inFlightStart = newestInFlightStart.get(id);
		if (
			inFlightStart !== undefined &&
			now - inFlightStart < STALE_SESSION_IN_FLIGHT_MAX_MS
		)
			continue;
		if (now - newestSessionActivityMs(session) > staleDurationMs) {
			if (
				directory &&
				isSnapshotSessionOwnedLocally(id) &&
				!isSnapshotSessionAuthoritativelyStale(
					directory,
					id,
					staleDurationMs,
					now,
				)
			) {
				continue;
			}
			staleIds.push(id);
		}
	}
	for (const id of staleIds) {
		if (directory && isSnapshotSessionOwnedLocally(id)) {
			try {
				deleteSnapshotSessionRows(directory, id, 'stale');
			} catch (error) {
				logger.warn(
					'[state] durable stale-session teardown failed:',
					error instanceof Error ? error.message : String(error),
				);
			}
			// #2668: the session's durable QA override row is session-keyed
			// policy — it goes in lockstep with the evicted session so a
			// dead session's tightening can never resurrect on a later
			// rehydrate. Best-effort, same as the snapshot-row teardown.
			try {
				clearOverrideForSession(directory, id);
			} catch (error) {
				logger.warn(
					'[state] durable stale-session override teardown failed:',
					error instanceof Error ? error.message : String(error),
				);
			}
		}
		releaseSnapshotSessionOwnership(id);
		swarmState.agentSessions.delete(id);
		// delegationChains is keyed by sessionID; the evicted session's chain is
		// now unreachable, so drop it in the same pass to reclaim its memory.
		swarmState.delegationChains.delete(id);
		// Issue #3036: swept sessions must drop their dispatch lineage too —
		// otherwise ghost child→parent entries outlive the session they key.
		clearDispatchLineageForSession(id);
		// activeAgent is keyed by sessionID too. Without this, evicted sessions
		// leave permanent ghost entries that the snapshot writer re-serializes
		// on every tool.execute.after, growing state.json without bound and
		// polluting whole-map consumers (curator-llm-factory's heuristic scan).
		// A session active on the tool path is never its own victim —
		// ensureAgentSession refreshes lastToolCallTime before it sweeps.
		// Known bounded edge: a subagent turn that goes >staleDurationMs
		// between two tool calls loses this entry along with its session state
		// (the session eviction itself is pre-existing); the next tool call
		// re-bootstraps the entry to ORCHESTRATOR_NAME (src/index.ts
		// tool.execute.before) until the next chat.message re-establishes the
		// real agent. The recreated session's delegationActive=false already
		// forces that same identity convergence, so the ghost entry this
		// replaces only masked the edge briefly, at unbounded-growth cost.
		// Do not "fix" the edge by skipping sessions with pending
		// pendingToolExecutions: those entries are shell-only and carry no
		// timestamp, so an interrupted turn would make its session permanently
		// unevictable — a worse leak than the one this pass closes. The
		// in-flight exemption above (#4200 round 14) differs: activeToolCalls
		// entries carry their start time, and the exemption lapses
		// STALE_SESSION_IN_FLIGHT_MAX_MS after it, so a killed call's entry
		// (never cleared) delays its session's eviction by a bounded time only.
		swarmState.activeAgent.delete(id);
		// #3320 review round: the primary-owner record is session-keyed like the
		// maps above — sweep it in the same pass so owner entries cannot outlive
		// the sessions they key (they would otherwise reach the FIFO cap sooner
		// and evict live sessions' owners via recordPrimaryOwner's refresh).
		swarmState.primaryOwnerBySession.delete(id);
	}
	return staleIds;
}

/**
 * Opportunistic, cooldown-guarded wrapper around sweepStaleSessions, intended
 * to be called from a frequently-hit code path (per-tool-call accounting in
 * ensureAgentSession). This reclaims accumulated session state even when no
 * new session is ever started — closing the gap where eager eviction only ran
 * inside startAgentSession, so a long-lived host that stopped creating
 * sessions never reclaimed old ones.
 *
 * Bounded work (invariant 8): the O(n) scan runs at most once per
 * IDLE_SWEEP_COOLDOWN_MS. The cooldown timestamp advances whenever the cooldown
 * has elapsed — even when zero sessions are evicted — so an idle/empty map does
 * not re-scan on every call.
 *
 * No timers, no init-path work (invariant 1): this only runs when a hook
 * actively calls it on the hot path; it never schedules background work.
 *
 * @param staleDurationMs - Age threshold in ms (default 2h)
 * @param now - Current time in ms (injectable for deterministic tests)
 * @param directory - Optional project root whose durable rows are tombstoned
 * @returns Evicted session IDs ([] when the cooldown blocks this run)
 */
export function maybeSweepStaleSessions(
	staleDurationMs = STALE_SESSION_TTL_MS,
	now = Date.now(),
	directory?: string,
): string[] {
	if (now - _lastIdleSweepAtMs < IDLE_SWEEP_COOLDOWN_MS) {
		return [];
	}
	_lastIdleSweepAtMs = now;
	return sweepStaleSessions(staleDurationMs, now, directory);
}

/**
 * Start a new agent session with initialized guardrail state.
 * Also removes any stale sessions older than staleDurationMs.
 * @param sessionId - The session identifier
 * @param agentName - The agent associated with this session
 * @param staleDurationMs - Age threshold for stale session eviction (default: 120 min)
 * @param directory - Optional project directory for rehydrating workflow state from disk
 */
/**
 * Config-seeded initial value for `AgentSessionState.turboMode` (issue #2901):
 * `turbo_mode: true` in the project config starts new sessions with turbo
 * mode on. Resolved once per NEW session (ensureAgentSession early-returns
 * for live ones), scoped to the session's own directory; directory-less
 * constructions (e.g. the recovery session) and any config-read failure
 * default to false. `/swarm turbo` remains the per-session authority after
 * construction.
 *
 * Epic seam: while an epic is open for the project's current plan
 * (`isEpicOpenForProject` — config-gated and identity-checked) config
 * cannot seed Turbo on, because Turbo waives per-task QA that Epic never
 * waives. The sentinel is probed only when config would otherwise seed
 * `true`, so the common path does no extra I/O and a project without an
 * open epic gets the identical result.
 */
export function resolveInitialTurboMode(directory?: string): boolean {
	if (!directory) return false;
	try {
		return (
			_internals.loadPluginConfigWithMeta(directory).config.turbo_mode ===
				true &&
			// Sentinel fast path first (no I/O beyond one existsSync when no
			// epic was ever opened); only then the full config-gated,
			// identity-checked probe, so a leftover sentinel (config off, or
			// an orphaned epic) does not suppress seeding.
			!(epicSentinelExists(directory) && isEpicOpenForProject(directory))
		);
	} catch {
		// Session construction must never fail because a config read
		// hiccupped; the loader itself is fail-open for malformed configs,
		// so this guards only unexpected boundary failures.
		return false;
	}
}

export function startAgentSession(
	sessionId: string,
	agentName: string,
	staleDurationMs = STALE_SESSION_TTL_MS,
	directory?: string,
): void {
	const now = Date.now();
	claimSnapshotSessionOwnership(sessionId, true);
	// A blank/whitespace directory names no project: treat it as absent so no
	// disk-touching branch below resolves it against process.cwd().
	if (typeof directory === 'string' && directory.trim() === '') {
		directory = undefined;
	}

	// Issue #2667: ownership/stamp must be computed BEFORE the sessionState
	// literal below, so they are assigned before agentSessions.set() and
	// before applyRehydrationCache() resolves this session's project cache.
	const owningProjectKey = directory
		? hydrationProjectKey(directory)
		: undefined;
	// Direct session rehydration does not initiate a hydration, so capture the
	// exact current authority before any await. This also ensures a bounded
	// project record exists after FIFO eviction without bumping generation.
	const hydrationAuthority = owningProjectKey
		? captureCurrentHydrationAuthority(owningProjectKey)
		: undefined;
	const hydrationStamp = owningProjectKey
		? nextSessionHydrationStamp(owningProjectKey)
		: undefined;
	const hydrationAuthorityEpoch = hydrationAuthority?.authorityEpoch;

	// Evict stale sessions based on last activity, not start time.
	// Default: 2 hours — should exceed typical agent durations (evicts inactive
	// sessions). Reuses the shared eviction loop (also used by the opportunistic
	// idle sweep) so the logic stays single-sourced.
	sweepStaleSessions(staleDurationMs, now, directory);

	// Config-seeded turbo default (issue #2901): resolve BEFORE the literal so
	// the ownership → stamps → sweep → literal sequence above stays untouched
	// and the config read stays visible outside the literal. One bounded read
	// per NEW session only (ensureAgentSession early-returns for live ones).
	const initialTurboMode = resolveInitialTurboMode(directory);

	// Create new session state
	const sessionState: AgentSessionState = {
		agentName,
		lastToolCallTime: now,
		lastAgentEventTime: now,
		delegationActive: false,
		activeInvocationId: 0,
		lastInvocationIdByAgent: {},
		windows: {},
		nonTransientCircuit: createNonTransientCircuitState(agentName, 0),
		pendingToolExecutions: new Map(),
		lastCompactionHint: 0,
		// v6.12 Anti-Process-Violation Detection
		architectWriteCount: 0,
		lastCoderDelegationTaskId: null,
		currentTaskId: null,
		gateLog: new Map(),
		reviewerCallCount: new Map(),
		lastGateFailure: null,
		partialGateWarningsIssuedForTask: new Set(),
		completionGateWarnedForTask: new Set(),
		selfFixAttempted: false,
		selfCodingWarnedAtCount: 0,
		catastrophicPhaseWarnings: new Set(),
		// Phase completion tracking
		lastPhaseCompleteTimestamp: 0,
		lastPhaseCompletePhase: 0,
		phaseAgentsDispatched: new Set(),
		lastCompletedPhaseAgentsDispatched: new Set(),
		// QA Skip Hard-Block Enforcement (v6.17)
		qaSkipCount: 0,
		qaSkipTaskIds: [],
		// v6.21 Per-task state machine
		taskWorkflowStates: new Map(),
		taskWorkflowCache: new Map(),
		stageBCompletion: new Map(),
		stageBRouteEvidence: new Map(),
		stageBRouteRequiredTasks: new Set(),
		taskCouncilApproved: new Map(),
		taskCouncilWorkflowGeneration: new Map(),
		pendingCouncilRequirements: new Map(),
		lastGateOutcome: null,
		declaredCoderScope: null,
		lastScopeViolation: null,
		scopeViolationDetected: false,
		modifiedFilesByTask: new Map(),
		modifiedFilesThisCoderTask: [],
		reviewerScopeGenerations: new Map(),
		reviewerScopeGenerationCounter: 0,
		reviewerScopeIncarnation: randomUUID(),
		reviewerScopeLatestGenerationByTask: new Map(),
		reviewerScopeOwnershipHistory: new Map(),
		// Turbo Mode (v6.26); seeded from config at construction (issue #2901)
		turboMode: initialTurboMode,
		// Lean Turbo Mode (Phase 2)
		turboStrategy: undefined,
		leanTurboActive: false,
		leanTurboCurrentPhase: undefined,
		maxConcurrencyOverride: undefined,
		// QA Gate Profile session overrides
		qaGateSessionOverrides: {},
		// Full Auto Mode (Phase 2)
		fullAutoMode: false,
		fullAutoInteractionCount: 0,
		fullAutoDeadlockCount: 0,
		fullAutoLastQuestionHash: null,
		// Bounded Coder Revisions (v6.33)
		coderRevisions: 0,
		revisionLimitHit: false,
		loopDetectionWindow: [],
		pendingAdvisoryMessages: [],
		sessionRehydratedAt: 0,
		owningProjectKey,
		hydrationStamp,
		hydrationAuthorityEpoch,
		// PRM (Process Remediation Manager) - Phase 1
		prmPatternCounts: new Map(),
		prmEscalationLevel: 0,
		prmLastPatternDetected: null,
		prmTrajectoryStep: 0,
		prmHardStopPending: false,
		// Issue #2063 C2: the inject token is independent of the deny token
		// above; both start disarmed and are re-armed together by the PRM
		// producer on every level-3 detection.
		prmHardStopInjectPending: false,
		prmInjectedAdvisoryKeys: new Set(),
		// Issue #2134: empty ledger — no episode has struck yet, so the first
		// detection of any pattern type is always allowed to record strike 1.
		prmStruckEpisodes: new Map<string, number>(),
		// Issue #2134 follow-up: ladder counts start empty alongside the episode
		// ledger they are advanced by.
		prmLadderCounts: new Map<string, number>(),
		// Issue #2678: no hard-stop episodes yet; generation starts at 0.
		prmEpisodes: new Map<string, PrmEpisodeState>(),
		prmEpisodeGeneration: 0,
		// Issue #2063 B3/B5: no execution episode until this session actually
		// attempts execution work.
		executionEpisodeArmed: false,
		// PR Monitor subscriptions
		prSubscriptions: new Map<string, PrSubscriptionState>(),
	};

	swarmState.agentSessions.set(sessionId, sessionState);

	// Persist session start timestamp for cross-process session-scoping (#444 item 9).
	// Best-effort — fail-open if disk write fails.
	if (directory) {
		try {
			recordSessionStart(directory, now);
		} catch {
			// non-fatal — fail-open
		}
		// Advisory: if this repo has multiple worktrees and this one is unlinked,
		// suggest `/swarm link`. Runs after this synchronous call returns, starts no
		// subprocess, and is fully fail-open internally.
		queueMicrotask(() => {
			maybeSuggestWorktreeLink(directory, sessionId);
		});
	}

	telemetry.sessionStarted(sessionId, agentName);
	// Keep activeAgent map in sync so guardrails can always resolve the agent name
	// without falling back to ORCHESTRATOR_NAME for legitimately-named sessions.
	swarmState.activeAgent.set(sessionId, agentName);

	// Apply cached plan+evidence data so new sessions start with correct workflow
	// state even when no snapshot existed at init time.
	_internals.applyRehydrationCache(sessionState);

	// Rehydrate workflow state from disk if directory provided (non-fatal).
	// Register the promise in pendingRehydrations so rehydrateState can await it
	// before clearing agentSessions, preventing a race that would silently discard
	// in-flight workflow state.
	if (directory) {
		const liveSession = sessionState;
		const shouldCommitRehydration = () =>
			hydrationAuthority !== undefined &&
			isHydrationAuthorityCurrent(hydrationAuthority) &&
			swarmState.agentSessions.get(sessionId) === liveSession;
		let rehydrationPromise: Promise<void>;
		rehydrationPromise = _internals
			.rehydrateSessionFromDisk(
				directory,
				sessionState,
				shouldCommitRehydration,
			)
			.then(async () => {
				if (!shouldCommitRehydration()) return;
				// Rehydrate PR subscriptions for this session (fail-open).
				try {
					const subscriptions = await _internals.rehydratePrSubscriptions(
						sessionId,
						directory,
					);
					if (!shouldCommitRehydration()) return;
					sessionState.prSubscriptions = subscriptions;
				} catch (err) {
					logger.warn(
						'[state] PR subscription rehydration failed, starting with empty subscriptions:',
						err instanceof Error ? err.message : String(err),
					);
				}
			})
			.catch((err) => {
				logger.warn(
					'[state] Rehydration failed:',
					err instanceof Error ? err.message : String(err),
				);
			})
			.finally(() => {
				swarmState.pendingRehydrations.delete(rehydrationPromise);
			});
		swarmState.pendingRehydrations.add(rehydrationPromise);
	}
}

/**
 * End an agent session by removing it from the state.
 * Called at session terminal state transitions (task completion, error, or session
 * teardown) to prevent unbounded Map growth. Double-calls are safe: Map.delete is
 * a no-op for missing keys (FR-010).
 * @param sessionId - The session identifier to remove
 * @param directory - Optional project root whose durable snapshot row must be tombstoned
 */
export function endAgentSession(sessionId: string, directory?: string): void {
	if (directory) {
		try {
			deleteSnapshotSessionRows(directory, sessionId);
		} catch (error) {
			logger.warn(
				'[state] durable snapshot session teardown failed:',
				error instanceof Error ? error.message : String(error),
			);
		}
		// #2668: the session's durable QA override row is deleted in lockstep
		// with the ended session ("cleared on session reset"). Best-effort:
		// an override-row teardown failure must not abort session teardown.
		try {
			clearOverrideForSession(directory, sessionId);
		} catch (error) {
			logger.warn(
				'[state] durable session override teardown failed:',
				error instanceof Error ? error.message : String(error),
			);
		}
	}
	releaseSnapshotSessionOwnership(sessionId);
	const removedBindings = clearScopeBindings(
		(binding) =>
			binding.ownerSessionId === sessionId ||
			binding.parentOwnerSessionId === sessionId,
	);
	for (const binding of removedBindings) {
		clearScopeBindingFromDisk({
			directory: binding.workspaceIdentity,
			binding,
		});
	}
	swarmState.agentSessions.delete(sessionId);
	// Drop the session-keyed satellite maps in the same pass. Leaving them
	// behind orphans entries that no sweep can ever reclaim (sweepStaleSessions
	// iterates agentSessions, which no longer contains this id), so they would
	// persist in memory and in every state.json snapshot until process exit.
	swarmState.activeAgent.delete(sessionId);
	swarmState.delegationChains.delete(sessionId);
	// #3320 review round: the primary-owner record is a session-keyed satellite
	// like the two above — drop it in the same pass.
	swarmState.primaryOwnerBySession.delete(sessionId);
	// Issue #3036: dispatch lineage is a session-keyed satellite too — clear
	// this session's child entry and any children keyed to it as parent.
	clearDispatchLineageForSession(sessionId);
	clearRealtimeLearningNudgeSession(sessionId);
	// #1821: the same-session learning loop keeps per-session module state (the
	// candidate queue and the PRM pattern-support/cooldown ledger). Both are
	// already bounded by a 500-key FIFO, but releasing them at session end is
	// what keeps that bound from being load-bearing — and it mirrors the
	// nudge cleanup directly above (invariant 8).
	resetSessionQueue(sessionId);
	resetPrmPatternSupport(sessionId);
}

/**
 * Get an agent session state by session ID.
 * @param sessionId - The session identifier
 * @returns The AgentSessionState or undefined if not found
 */
export function getAgentSession(
	sessionId: string,
): AgentSessionState | undefined {
	return swarmState.agentSessions.get(sessionId);
}

/**
 * Ensure a guardrail session exists for the given sessionID.
 * If one exists and agentName is provided and different, update it.
 * If none exists, create one.
 * Always updates lastToolCallTime.
 * @param sessionId - The session identifier
 * @param agentName - Optional agent name (if known)
 * @returns The AgentSessionState
 */
export function ensureAgentSession(
	sessionId: string,
	agentName?: string,
	directory?: string,
): AgentSessionState {
	const now = Date.now();
	// Multi-project telemetry routing (misfiling fix): every seeding path —
	// v1 chat.message and every v2 adapter — funnels through here, so this is
	// the single choke point that binds a session to its project root for
	// emit-time routing (session-bound events carry sessionId, not directory).
	// Cold path, bounded registry; unresolvable roots fail open inside.
	if (typeof directory === 'string' && directory.length > 0) {
		noteTelemetrySessionProject(sessionId, directory);
	}
	// A host tool invocation establishes local ownership. Rehydration does not
	// call this function, so foreign snapshot rows remain read-only here.
	claimSnapshotSessionOwnership(sessionId, true);
	let session = swarmState.agentSessions.get(sessionId);

	if (session) {
		// Update agent name if provided and different from current
		if (agentName && agentName !== session.agentName) {
			const oldName = session.agentName;
			session.agentName = agentName;
			telemetry.agentActivated(sessionId, agentName, oldName);
			session.delegationActive = false;
			session.lastAgentEventTime = now;
			session.nonTransientCircuit = createNonTransientCircuitState(
				agentName,
				0,
			);

			// Initialize window tracking if missing (migration from old state)
			if (!session.windows) {
				session.activeInvocationId = 0;
				session.lastInvocationIdByAgent = {};
				session.windows = {};
			}
		}

		// Ensure window tracking exists (migration safety)
		if (!session.windows) {
			session.activeInvocationId = 0;
			session.lastInvocationIdByAgent = {};
			session.windows = {};
		}
		if (session.nonTransientCircuit === undefined) {
			session.nonTransientCircuit = createNonTransientCircuitState(
				session.agentName,
				session.activeInvocationId ?? 0,
			);
		}
		if (session.pendingToolExecutions === undefined) {
			session.pendingToolExecutions = new Map();
		}

		// FR-009: The `=== undefined` migration guards below are intentional
		// forward-compatibility checks. The `undefined` value carries different semantics
		// from an explicit default. Do not replace with default-value coalescing.
		// See .swarm/spec.md FR-009.
		// Initialize lastCompactionHint if missing (migration safety)
		if (session.lastCompactionHint === undefined) {
			session.lastCompactionHint = 0;
		}

		// Initialize v6.12 fields if missing (migration safety)
		if (session.architectWriteCount === undefined) {
			session.architectWriteCount = 0;
		}
		if (session.lastCoderDelegationTaskId === undefined) {
			session.lastCoderDelegationTaskId = null;
		}
		if (session.currentTaskId === undefined) {
			session.currentTaskId = null;
		}
		if (!session.gateLog) {
			session.gateLog = new Map();
		}
		if (!session.reviewerCallCount) {
			session.reviewerCallCount = new Map();
		}
		if (session.lastGateFailure === undefined) {
			session.lastGateFailure = null;
		}
		if (!session.partialGateWarningsIssuedForTask) {
			session.partialGateWarningsIssuedForTask = new Set();
		}
		if (!session.completionGateWarnedForTask) {
			session.completionGateWarnedForTask = new Set();
		}
		if (session.selfFixAttempted === undefined) {
			session.selfFixAttempted = false;
		}
		if (session.selfCodingWarnedAtCount === undefined) {
			session.selfCodingWarnedAtCount = 0;
		}
		if (!session.catastrophicPhaseWarnings) {
			session.catastrophicPhaseWarnings = new Set();
		}
		// Phase completion tracking migration safety
		if (session.lastPhaseCompleteTimestamp === undefined) {
			session.lastPhaseCompleteTimestamp = 0;
		}
		if (session.lastPhaseCompletePhase === undefined) {
			session.lastPhaseCompletePhase = 0;
		}
		if (!session.phaseAgentsDispatched) {
			session.phaseAgentsDispatched = new Set();
		}
		if (!session.lastCompletedPhaseAgentsDispatched) {
			session.lastCompletedPhaseAgentsDispatched = new Set();
		}
		// QA Skip Hard-Block Enforcement migration safety (v6.17)
		if (session.qaSkipCount === undefined) {
			session.qaSkipCount = 0;
		}
		if (!session.qaSkipTaskIds) {
			session.qaSkipTaskIds = [];
		}
		// v6.21 Per-task state machine migration safety
		if (!session.taskWorkflowStates) {
			session.taskWorkflowStates = new Map();
		}
		if (!session.taskWorkflowCache) {
			session.taskWorkflowCache = new Map();
		}
		// PR 2 Stage B barrier migration safety
		if (!session.stageBCompletion) {
			session.stageBCompletion = new Map();
		}
		if (!session.stageBRouteEvidence) {
			session.stageBRouteEvidence = new Map();
		}
		if (!session.stageBRouteRequiredTasks) {
			session.stageBRouteRequiredTasks = new Set();
		}
		// v6.71+ Council mode migration safety
		if (!session.taskCouncilApproved) {
			session.taskCouncilApproved = new Map();
		}
		if (!session.pendingCouncilRequirements) {
			session.pendingCouncilRequirements = new Map();
		}
		if (session.lastGateOutcome === undefined) {
			session.lastGateOutcome = null;
		}
		if (session.declaredCoderScope === undefined) {
			session.declaredCoderScope = null;
		}
		if (session.lastScopeViolation === undefined) {
			session.lastScopeViolation = null;
		}
		if (!(session.modifiedFilesByTask instanceof Map)) {
			session.modifiedFilesByTask = new Map();
			if (
				isValidTaskId(session.currentTaskId) &&
				Array.isArray(session.modifiedFilesThisCoderTask) &&
				session.modifiedFilesThisCoderTask.length > 0
			) {
				session.modifiedFilesByTask.set(session.currentTaskId!, [
					...new Set(session.modifiedFilesThisCoderTask),
				]);
			}
		}
		// modifiedFilesThisCoderTask is a derived compatibility view of the
		// authoritative modifiedFilesByTask map. Re-project on every
		// ensureAgentSession call so direct mutation/reassignment is discarded.
		projectModifiedFilesForActiveTask(session);
		if (!session.reviewerScopeGenerations) {
			session.reviewerScopeGenerations = new Map();
		}
		if (session.reviewerScopeGenerationCounter === undefined) {
			session.reviewerScopeGenerationCounter = 0;
		}
		if (!session.reviewerScopeIncarnation) {
			session.reviewerScopeIncarnation = randomUUID();
		}
		if (!session.reviewerScopeLatestGenerationByTask) {
			session.reviewerScopeLatestGenerationByTask = new Map();
		}
		if (!session.reviewerScopeOwnershipHistory) {
			session.reviewerScopeOwnershipHistory = new Map();
		}
		if (session.scopeViolationDetected === undefined) {
			session.scopeViolationDetected = false;
		}
		// Turbo Mode migration safety (v6.26). Deliberately conservative: the
		// config seed applies only at session construction (issue #2901), so a
		// legacy session missing this field never flips turbo on mid-life.
		if (session.turboMode === undefined) {
			session.turboMode = false;
		}
		// Lean Turbo Mode migration safety (Phase 2)
		if (session.turboStrategy === undefined) {
			session.turboStrategy = undefined;
		}
		if (session.leanTurboActive === undefined) {
			session.leanTurboActive = false;
		}
		if (session.leanTurboCurrentPhase === undefined) {
			session.leanTurboCurrentPhase = undefined;
		}
		// QA Gate Profile session overrides migration safety
		if (session.qaGateSessionOverrides === undefined) {
			session.qaGateSessionOverrides = {};
		}
		if (session.loopDetectionWindow === undefined) {
			session.loopDetectionWindow = [];
		}
		if (session.pendingAdvisoryMessages === undefined) {
			session.pendingAdvisoryMessages = [];
		}
		// Bounded coder revisions migration safety (v6.33)
		if (session.coderRevisions === undefined) {
			session.coderRevisions = 0;
		}
		if (session.revisionLimitHit === undefined) {
			session.revisionLimitHit = false;
		}
		// Stale state detection migration safety (Bug B)
		if (session.sessionRehydratedAt === undefined) {
			session.sessionRehydratedAt = 0;
		}
		// PRM migration safety (Phase 1)
		if (session.prmPatternCounts === undefined) {
			session.prmPatternCounts = new Map();
		}
		if (session.prmEscalationLevel === undefined) {
			session.prmEscalationLevel = 0;
		}
		if (session.prmLastPatternDetected === undefined) {
			session.prmLastPatternDetected = null;
		}
		if (session.prmTrajectoryStep === undefined) {
			session.prmTrajectoryStep = 0;
		}
		if (session.prmHardStopPending === undefined) {
			session.prmHardStopPending = false;
		}
		if (session.prmHardStopInjectPending === undefined) {
			session.prmHardStopInjectPending = false;
		}
		if (!session.prmInjectedAdvisoryKeys) {
			session.prmInjectedAdvisoryKeys = new Set();
		}
		if (!session.prmStruckEpisodes) {
			session.prmStruckEpisodes = new Map<string, number>();
		}
		if (!session.prmLadderCounts) {
			session.prmLadderCounts = new Map<string, number>();
		}
		if (session.executionEpisodeArmed === undefined) {
			session.executionEpisodeArmed = false;
		}
		// PR Monitor subscriptions migration safety
		if (!session.prSubscriptions) {
			session.prSubscriptions = new Map<string, PrSubscriptionState>();
		}

		session.lastToolCallTime = now;
		// Opportunistic idle-TTL sweep (cooldown-guarded) on the per-tool-call
		// hot path. Reclaims stale SIBLING sessions even when this long-lived
		// host has stopped starting new sessions — independent of
		// startAgentSession. The session just refreshed above (lastToolCallTime
		// = now) is never its own victim, so there is no cross-session
		// pollution.
		maybeSweepStaleSessions(STALE_SESSION_TTL_MS, now, directory);
		return session;
	}

	// Create new session
	_internals.startAgentSession(
		sessionId,
		agentName ?? 'unknown',
		7200000,
		directory,
	);
	session = swarmState.agentSessions.get(sessionId);
	if (!session) {
		// This should never happen, but TypeScript needs it
		throw new Error(`Failed to create guardrail session for ${sessionId}`);
	}
	// Issue #3036: a freshly created child session whose dispatch already
	// happened (architect-side injection ran first) adopts its pending
	// dispatch parent best-effort; the taskMetadata event later overwrites
	// with the authoritative host-observed pair. Only real agent names adopt —
	// 'unknown' and the cohort-cache 'architect' fallback never match a
	// delegated-target pending (fence-preserving; see adoptPending... docs).
	if (agentName && agentName !== 'unknown') {
		adoptPendingDispatchAuthorization(sessionId, agentName);
	}
	return session;
}

/**
 * Registered swarm agent name sets (#3320), derived from the dependency-free
 * agent-name registry leaf. Membership is checked AFTER stripKnownSwarmPrefix
 * so prefixed names (mega_coder, mega_architect) resolve to their base roles.
 */
const SWARM_AGENT_NAME_SET: ReadonlySet<string> = new Set(ALL_AGENT_NAMES);
const SWARM_SUBAGENT_NAME_SET: ReadonlySet<string> = new Set(
	ALL_SUBAGENT_NAMES,
);

/** Bounded size of the primary-owner map (invariant 8: bounded, FIFO-evicted). */
const MAX_TRACKED_PRIMARY_OWNERS = 1000;

/**
 * Identities that may observe a session transiently (host housekeeping and
 * helper agents) but can never OWN it (#3320 review round): recording one as
 * the primary owner would let a title/summary/compaction/explore observation
 * permanently demote a swarm architect session via the owner-restore sites.
 */
const NON_OWNABLE_AGENT_NAMES: ReadonlySet<string> = new Set([
	'compaction',
	'title',
	'summary',
	'explore',
]);

/**
 * Record a session's PRIMARY owner (#3320).
 *
 * PRIMARY identities: the swarm architect (plain or swarm-prefixed) and
 * non-swarm agent names (OpenCode native primaries such as build/plan/general,
 * plus custom non-swarm primaries). Two exclusion classes never become the
 * owner — the owner is who the session belongs to, not who is currently
 * driving it:
 * - swarm SUBAGENT names (coder, reviewer, ... after prefix-strip) —
 *   delegation workers;
 * - host housekeeping/helper identities (compaction, title, summary,
 *   explore) — transient observers, not owners.
 *
 * Note the classification uses the shared `stripKnownSwarmPrefix` role scan,
 * so a CUSTOM agent whose name merely suffix-collides with a swarm role
 * (e.g. `helper_coder`) is also excluded and fails toward the architect
 * default at handoffs — the same restricted treatment such names received at
 * base (where unknown agents were denied file authority outright).
 */
export function recordPrimaryOwner(sessionId: string, agentName: string): void {
	if (!sessionId || !agentName) return;
	if (isRegisteredSwarmSubagent(agentName)) return;
	if (NON_OWNABLE_AGENT_NAMES.has(agentName.toLowerCase())) return;
	// Delete THIS key first so a size-neutral refresh of an already-tracked
	// session never evicts an unrelated live session's owner (review finding
	// PRR-009: the eviction loop used to run before the same-key delete).
	swarmState.primaryOwnerBySession.delete(sessionId);
	while (swarmState.primaryOwnerBySession.size >= MAX_TRACKED_PRIMARY_OWNERS) {
		const oldest = swarmState.primaryOwnerBySession.keys().next().value;
		if (typeof oldest !== 'string') break;
		swarmState.primaryOwnerBySession.delete(oldest);
	}
	swarmState.primaryOwnerBySession.set(sessionId, agentName);
}

/**
 * The session's last recorded PRIMARY agent identity (#3320), or undefined
 * when none is recorded (fresh session, plugin restart, or subagent-only
 * activity). Handoff sites restore `getPrimaryOwner(id) ?? ORCHESTRATOR_NAME`.
 */
export function getPrimaryOwner(sessionId: string): string | undefined {
	return swarmState.primaryOwnerBySession.get(sessionId);
}

/**
 * True when `agentName` (after prefix-strip) names a registered swarm
 * SUBAGENT — the identity class the stale-delegation revert exists to rescue.
 * The architect is deliberately excluded (it is the revert TARGET, not a
 * state to revert FROM).
 */
export function isRegisteredSwarmSubagent(agentName: string): boolean {
	const stripped = stripKnownSwarmPrefix(agentName);
	return SWARM_SUBAGENT_NAME_SET.has(stripped);
}

/**
 * True when the session's resolved identity is a registered swarm agent
 * (#3320) — the ownership class swarm-only injections and enforcement gates
 * key on. Resolution follows the isSessionBoundArchitect order
 * (activeAgent first, then the agentSessions record). Unresolved sessions
 * return false; message stages keep their own unresolved default.
 */
export function isSwarmOwnedSession(sessionID: string): boolean {
	const resolved =
		swarmState.activeAgent.get(sessionID) ??
		swarmState.agentSessions.get(sessionID)?.agentName;
	if (typeof resolved !== 'string' || !resolved) return false;
	return SWARM_AGENT_NAME_SET.has(stripKnownSwarmPrefix(resolved));
}

/**
 * Issue #2002 — record the root a session actually EXECUTES in, when it
 * differs from the plugin-root `ctx.directory`.
 *
 * TRUST BOUNDARY (security-critical): this function performs NO path
 * validation. `laneRoot` is trusted purely because of WHO calls it, not
 * because of its shape — `provisionWorktree` can legitimately relocate a lane
 * outside the swarm worktree base (e.g. a `os.tmpdir()`-shortened path on
 * Windows when the path-budget check trips), so a shape predicate would
 * refuse a legitimately provisioned lane and silently reintroduce the bug
 * this closes.
 *
 * The only thing standing between this setter and a privilege-escalation bug
 * is a closed allowlist of production callers, each of which passes
 * `provisionWorktree`'s own return value — never a tool argument, never
 * `ensureAgentSession`'s `directory` parameter (which CAN carry an
 * agent-supplied `working_directory`, e.g. via `declare_scope`). That
 * allowlist is mechanically enforced by
 * `tests/unit/state/session-workspace-root-trusted-callers.test.ts`. Adding a
 * new call site is a privilege-escalation review, not a formality: the
 * reviewer must confirm the new caller passes `provisionWorktree` output
 * before adding it to that test's allowlist.
 *
 * A blank or whitespace-only `laneRoot` is ignored (treated as unset) rather
 * than being recorded and later resolving to `path.resolve('')` (cwd).
 *
 * ORDERING IS PART OF THE CONTRACT. This never creates the session — callers
 * MUST register it with its real agent name (`ensureAgentSession(sessionId,
 * 'coder', laneRoot)`) FIRST. Calling this on an unregistered session is a
 * deliberate no-op, so resolution falls back to the plugin root and the write
 * is blocked. Creating the session here instead would register
 * `swarmState.activeAgent` as 'unknown', which fails OPEN rather than closed —
 * see the inline comment in the body for the full chain.
 *
 * @param sessionId - The session identifier
 * @param laneRoot - `provisionWorktree`'s own output; never agent-supplied
 */
export function recordSessionWorkspaceRoot(
	sessionId: string,
	laneRoot: string,
): void {
	const trimmed = laneRoot.trim();
	if (!trimmed) return;
	// MUST NOT create the session. `ensureAgentSession(sessionId)` with no agent
	// name routes to `startAgentSession(..., 'unknown', ...)`, which sets
	// `swarmState.activeAgent` to 'unknown' — and a later
	// `ensureAgentSession(id, 'coder', dir)` updates `session.agentName` but
	// never repairs `activeAgent`. That would FAIL OPEN, not closed: 'unknown'
	// is truthy, so it passes the no-active-agent guards in
	// `src/hooks/guardrails/tool-before.ts`, then lands in the `noScopeLenient`
	// branch that skips the authority check for non-coder/non-architect roles,
	// while `src/hooks/scope-guard.ts` returns early because the role is not
	// 'coder'. A lane child's shell write would execute unenforced.
	//
	// Callers therefore register the session (with its real agent name) FIRST.
	// If they have not, this is a no-op and resolution falls back to the plugin
	// root — the fail-closed outcome.
	const session = swarmState.agentSessions.get(sessionId);
	if (!session) return;
	session.workspaceDirectory = trimmed;
}

/**
 * Issue #2002 — resolve the root a write gate should evaluate path
 * containment and scope-binding lookups against for a given session.
 *
 * Fail-closed: returns `fallbackDirectory` (the plugin-root `ctx.directory`)
 * whenever no root was recorded for this session, or the recorded value is
 * blank/unset — i.e. byte-identical to pre-#2002 behaviour for every session
 * that was never lane-rooted.
 *
 * @param sessionId - The session identifier
 * @param fallbackDirectory - The plugin-root directory to fall back to
 * @returns the session's recorded workspace root, or `fallbackDirectory`
 */
export function resolveSessionWorkspaceDirectory(
	sessionId: string,
	fallbackDirectory: string,
): string {
	const session = swarmState.agentSessions.get(sessionId);
	const recorded = session?.workspaceDirectory;
	if (recorded?.trim()) return recorded;
	return fallbackDirectory;
}

/**
 * Update only the agent event timestamp (for stale detection).
 * Does NOT change agent name or reset guardrail state.
 * @param sessionId - The session identifier
 */
export function updateAgentEventTime(sessionId: string): void {
	const session = swarmState.agentSessions.get(sessionId);
	if (session) {
		session.lastAgentEventTime = Date.now();
	}
}

/**
 * Begin a new invocation window for the given agent.
 * Increments invocation ID, creates fresh budget counters.
 * Returns null for architect (unlimited, no budget window), while still
 * advancing the invocation identity and clearing invocation-local safety state.
 *
 * @param sessionId - Session identifier
 * @param agentName - Agent name (with or without swarm prefix)
 * @returns New window or null if architect
 */
export function beginInvocation(
	sessionId: string,
	agentName: string,
): InvocationWindow | null {
	const session = swarmState.agentSessions.get(sessionId);
	if (!session) {
		throw new Error(
			`Cannot begin invocation: session ${sessionId} does not exist`,
		);
	}

	const stripped = stripKnownSwarmPrefix(agentName);

	// Advance every agent's invocation identity. Architects do not receive a
	// budget window, but non-transient STOP state and before/after correlation
	// must never leak into a corrected follow-up turn.
	const lastId = session.lastInvocationIdByAgent[stripped] || 0;
	if (lastId > 0) {
		clearInvocationActionCircuits(sessionId, lastId);
		// Issue #2989: 'invocation' mode preserves the primary session's
		// sticky fallback selection (empty-invocationID scope) — a provider
		// quota does not heal between turns, so resetting it here would send
		// every other turn back to the dead primary. The session-end clear
		// (index.ts terminal-session path) still uses the default 'session'
		// mode and removes it.
		clearPendingTaskModelRoutesForSession(sessionId, 'invocation');
	}
	const newId = lastId + 1;
	session.lastInvocationIdByAgent[stripped] = newId;
	session.activeInvocationId = newId;
	session.nonTransientCircuit = createNonTransientCircuitState(stripped, newId);
	// Keep bounded correlation records from the prior invocation so a late
	// tool-after result can be identified and ignored instead of poisoning this
	// fresh circuit. Entries are consumed on return or evicted at the map cap.

	// Architect never creates budget windows (unlimited).
	if (stripped === ORCHESTRATOR_NAME) {
		return null;
	}

	// Create new window
	const now = Date.now();
	const window: InvocationWindow = {
		id: newId,
		agentName: stripped,
		startedAtMs: now,
		toolCalls: 0,
		consecutiveErrors: 0,
		hardLimitHit: false,
		lastSuccessTimeMs: now,
		recentToolCalls: [],
		warningIssued: false,
		warningReason: '',
		transientRetryCount: 0,
	};

	const key = `${stripped}:${newId}`;
	session.windows[key] = window;

	// Prune old windows to prevent memory leak
	pruneOldWindows(sessionId, 24 * 60 * 60 * 1000, 50); // 24h max age, 50 max windows

	// NOTE: `delegation_begin` telemetry is NOT emitted here. This function is
	// guardrails bookkeeping — every reachable call site is gated on guardrails
	// being enabled, so an emission here is unreachable with
	// `guardrails.enabled: false` while its `delegation_end` counterpart (the
	// Task handoff in src/index.ts tool.execute.after) still fires. The paired
	// emission lives at the Task-delegation boundary in src/index.ts
	// (tool.execute.before), keyed by callID so begin/end carry identical
	// sessionId/agentName/taskId.
	return window;
}

/**
 * Get the currently active invocation window for the session.
 * Returns undefined if no window exists (e.g., architect session).
 *
 * @param sessionId - Session identifier
 * @returns Active window or undefined
 */
export function getActiveWindow(
	sessionId: string,
): InvocationWindow | undefined {
	const session = swarmState.agentSessions.get(sessionId);
	if (!session || !session.windows) {
		return undefined;
	}

	const stripped = stripKnownSwarmPrefix(session.agentName);
	const key = `${stripped}:${session.activeInvocationId}`;
	return session.windows[key];
}

/**
 * Prune old invocation windows to prevent unbounded memory growth.
 * Removes windows older than maxAgeMs and keeps only the most recent maxWindows.
 *
 * @param sessionId - Session identifier
 * @param maxAgeMs - Maximum age in milliseconds (default 24 hours)
 * @param maxWindows - Maximum number of windows to keep (default 50)
 */
export function pruneOldWindows(
	sessionId: string,
	maxAgeMs = 24 * 60 * 60 * 1000,
	maxWindows = 50,
): void {
	const session = swarmState.agentSessions.get(sessionId);
	if (!session || !session.windows) {
		return;
	}

	const now = Date.now();
	const entries = Object.entries(session.windows);

	// Remove windows older than maxAgeMs
	const validByAge = entries.filter(
		([_, window]) => now - window.startedAtMs < maxAgeMs,
	);

	// Sort by timestamp descending, keep most recent maxWindows
	const sorted = validByAge.sort((a, b) => b[1].startedAtMs - a[1].startedAtMs);
	const toKeep = sorted.slice(0, maxWindows);

	// Rebuild windows object
	session.windows = Object.fromEntries(toKeep);
}

/**
 * Record an agent dispatch for phase completion tracking.
 * Normalizes the agent name via stripKnownSwarmPrefix before adding to phaseAgentsDispatched.
 * @param sessionId - Session identifier
 * @param agentName - Agent name to record (will be normalized)
 */
export function recordPhaseAgentDispatch(
	sessionId: string,
	agentName: string,
): void {
	const session = swarmState.agentSessions.get(sessionId);
	if (!session) {
		return;
	}

	// Ensure phaseAgentsDispatched exists (migration safety)
	if (!session.phaseAgentsDispatched) {
		session.phaseAgentsDispatched = new Set();
	}

	const normalizedName = stripKnownSwarmPrefix(agentName);
	session.phaseAgentsDispatched.add(normalizedName);
}

function ensureModifiedFilesByTask(
	session: AgentSessionState,
): Map<string, string[]> {
	if (!(session.modifiedFilesByTask instanceof Map)) {
		session.modifiedFilesByTask = new Map();
	}
	return session.modifiedFilesByTask;
}

function projectModifiedFilesForActiveTask(session: AgentSessionState): void {
	const taskId = session.currentTaskId;
	session.modifiedFilesThisCoderTask =
		isValidTaskId(taskId) && session.modifiedFilesByTask instanceof Map
			? [...(session.modifiedFilesByTask.get(taskId!) ?? [])]
			: [];
}

/**
 * Ensure an attribution slot exists without evicting live task data.
 * Completed entries are reclaimed oldest-first (Map insertion order).
 */
function ensureModifiedFileTaskSlot(
	session: AgentSessionState,
	taskId: string,
): boolean {
	if (!isValidTaskId(taskId)) return false;
	const entries = ensureModifiedFilesByTask(session);
	if (entries.has(taskId)) return true;

	while (entries.size >= MAX_TRACKED_TASK_FILE_ATTRIBUTIONS) {
		const reclaimable = [...entries.keys()].find(
			(candidate) =>
				candidate !== taskId &&
				session.taskWorkflowStates?.get(candidate) === 'complete',
		);
		if (!reclaimable) return false;
		entries.delete(reclaimable);
	}

	entries.set(taskId, []);
	return true;
}

/**
 * Atomically replace one task's attributed file list.
 *
 * Callers MUST pass `workspaceDirectory`: omitting it silently drops
 * absolute entries (issue #2925 review, PRR-014).
 *
 * Issue #2925: entries are canonicalized at this write boundary to the
 * portable form (repo-relative against `workspaceDirectory` when provided,
 * forward-slashed, win32-case-folded via `normalizePath`); entries that
 * cannot be proven canonical — absolutes without a base, `..`-escapes —
 * drop silently (entries are advisory). Legacy snapshot entries bypass this
 * boundary by design (deserializeModifiedFilesByTask builds the map
 * directly) and stay readable via read-side canonicalization.
 *
 * Returns false without mutation when the task id is invalid or the bounded
 * map has no reclaimable workflow-complete slot.
 */
export function recordModifiedFilesForTask(
	session: AgentSessionState,
	taskId: string,
	files: readonly string[],
	workspaceDirectory?: string,
): boolean {
	if (!ensureModifiedFileTaskSlot(session, taskId)) return false;
	const normalized = [
		...new Set(
			files
				.map((file) => canonicalAttributionPath(file, workspaceDirectory))
				.filter((file): file is string => file !== null),
		),
	];
	session.modifiedFilesByTask.set(taskId, normalized);
	if (session.currentTaskId === taskId) {
		projectModifiedFilesForActiveTask(session);
	}
	return true;
}

/**
 * Add one file to a task's attribution without disturbing its existing files.
 *
 * Callers MUST pass `workspaceDirectory`: omitting it silently drops
 * absolute entries (they cannot be proven in-workspace), with no other
 * signal (issue #2925 review, PRR-014).
 *
 * Issue #2925: the INCOMING entry is canonicalized against
 * `workspaceDirectory` (same rules as the plural setter); a
 * non-canonicalizable incoming entry drops silently with a `true` return
 * (advisory no-op — pre-existing invalid-input/invalid-taskId paths still
 * return false). Stored legacy raw entries are deliberately NOT
 * re-canonicalized by an append; they persist verbatim until the task's list
 * is atomically replaced by a producer.
 */
export function recordModifiedFileForTask(
	session: AgentSessionState,
	taskId: string,
	file: string,
	workspaceDirectory?: string,
): boolean {
	if (typeof file !== 'string' || file.trim().length === 0) return false;
	if (!ensureModifiedFileTaskSlot(session, taskId)) return false;
	const canonical = canonicalAttributionPath(file, workspaceDirectory);
	if (canonical === null) return true;
	const entries = ensureModifiedFilesByTask(session);
	const current = entries.get(taskId) ?? [];
	if (current.includes(canonical)) return true;
	entries.set(taskId, [...current, canonical]);
	if (session.currentTaskId === taskId) {
		projectModifiedFilesForActiveTask(session);
	}
	return true;
}

/**
 * Whether a per-task attribution slot EXISTS for the task (present-but-empty
 * counts as present). Distinguishes "no record" from "record with zero files"
 * for callers that must not conflate the two (issue #2926 follow-up).
 */
export function hasModifiedFilesForTask(
	session: AgentSessionState | undefined,
	taskId: string,
): boolean {
	if (!session) return false;
	if (!isValidTaskId(taskId)) return false;
	if (!(session.modifiedFilesByTask instanceof Map)) return false;
	return session.modifiedFilesByTask.has(taskId);
}

/**
 * Return a defensive copy of the files attributed to one task.
 */
export function getModifiedFilesForTask(
	session: AgentSessionState,
	taskId: string,
): string[] {
	if (!isValidTaskId(taskId)) return [];
	return [...(ensureModifiedFilesByTask(session).get(taskId) ?? [])];
}

/**
 * Reset one task's attribution. `remove` is used at terminal cleanup; the
 * default keeps an empty live-task slot ready for subsequent writes.
 */
export function resetModifiedFilesForTask(
	session: AgentSessionState,
	taskId: string,
	options?: { remove?: boolean },
): boolean {
	if (!isValidTaskId(taskId)) return false;
	const entries = ensureModifiedFilesByTask(session);
	if (options?.remove) {
		entries.delete(taskId);
	} else {
		if (!ensureModifiedFileTaskSlot(session, taskId)) return false;
		entries.set(taskId, []);
	}
	if (session.currentTaskId === taskId) {
		projectModifiedFilesForActiveTask(session);
	}
	return true;
}

/**
 * Apply task-completion retention rules.
 *
 * Attribution is released at the workflow-complete boundary, except while an
 * epic is open for the session's project: then it is retained until its
 * wave closes (`epic_next_wave` → `wave-close.ts` reads it for divergence
 * and releases it). The project comes from the session's owning project key
 * (a canonical root path); an unowned session is treated as non-Epic. With
 * no epic the probe costs one `existsSync`.
 */
export function completeModifiedFilesForTask(
	session: AgentSessionState,
	taskId: string,
): void {
	const projectRoot = session.owningProjectKey;
	if (projectRoot === undefined || !isEpicOpenForProject(projectRoot)) {
		resetModifiedFilesForTask(session, taskId, { remove: true });
	}
}

/**
 * Check if a task ID is valid (not null, undefined, empty, or whitespace-only).
 * @param taskId - The task identifier to validate
 * @returns true if valid, false otherwise
 */
function isValidTaskId(taskId: string | null | undefined): boolean {
	if (taskId === null || taskId === undefined) {
		return false;
	}
	if (typeof taskId !== 'string') {
		return false;
	}
	const trimmed = taskId.trim();
	return trimmed.length > 0;
}

function ensureTaskWorkflowCache(
	session: AgentSessionState,
): Map<string, TaskWorkflowCacheEntry> {
	if (!session.taskWorkflowCache) {
		session.taskWorkflowCache = new Map();
	}
	return session.taskWorkflowCache;
}

export function updateTaskWorkflowCache(
	session: AgentSessionState,
	taskId: string,
	overrides: Partial<TaskWorkflowCacheEntry>,
): void {
	const cache = ensureTaskWorkflowCache(session);
	const existing = cache.get(taskId);
	cache.set(taskId, {
		generation: overrides.generation ?? existing?.generation ?? 0,
		retryCount: overrides.retryCount ?? existing?.retryCount ?? 0,
		lastOutcome: overrides.lastOutcome ?? existing?.lastOutcome ?? 'none',
		lastTransitionId:
			overrides.lastTransitionId ?? existing?.lastTransitionId ?? null,
		updatedAt: overrides.updatedAt ?? existing?.updatedAt ?? '',
	});
}

/**
 * Advance a task's workflow state. Validates forward-only transitions.
 * Throws 'INVALID_TASK_STATE_TRANSITION: [taskId] [current] → [requested]' on illegal transition.
 * Safely returns without mutating state when taskId is null, undefined, empty, or whitespace-only.
 *
 * Valid forward order: idle → coder_delegated → pre_check_passed → reviewer_run → tests_run → complete
 *
 * @param session - The agent session state
 * @param taskId - The task identifier
 * @param newState - The requested new state
 */
export function advanceTaskState(
	session: AgentSessionState,
	taskId: string,
	newState: TaskWorkflowState,
	options?: {
		telemetrySessionId?: string;
		emitTelemetry?: boolean;
	},
	councilConfig?: { minimumMembers?: number; requireAllMembers?: boolean },
): void {
	// Guard against invalid taskId - safely return without mutating state
	if (!isValidTaskId(taskId)) {
		return;
	}

	if (!session || !(session.taskWorkflowStates instanceof Map)) {
		throw new Error(
			'INVALID_SESSION: session.taskWorkflowStates must be a Map instance',
		);
	}

	const current = session.taskWorkflowStates.get(taskId) ?? 'idle';
	const currentIndex = LINEAR_STATE_ORDER.indexOf(
		current as (typeof LINEAR_STATE_ORDER)[number],
	);
	const newIndex = LINEAR_STATE_ORDER.indexOf(
		newState as (typeof LINEAR_STATE_ORDER)[number],
	);

	if (currentIndex === -1 || newIndex === -1 || newIndex <= currentIndex) {
		throw new Error(
			`INVALID_TASK_STATE_TRANSITION: ${taskId} ${current} → ${newState}`,
		);
	}

	// 'complete' can only be reached from 'tests_run' — enforce sequential progression
	if (newState === 'complete' && current !== 'tests_run') {
		// Council fast-path: if council_mode is enabled and submit_council_verdicts
		// recorded an APPROVE verdict, allow advancement from any state past
		// pre_check_passed, bypassing the Stage B states (reviewer_run, tests_run).
		// Pre-check (pre_check_passed) is still required to avoid skipping Stage A.
		// Quorum gate: an APPROVE verdict only short-circuits the gate sequence
		// when it was recorded with at least `minimumMembers` distinct member
		// verdicts. Default 3; `requireAllMembers: true` overrides to 5.
		// Callers without `councilConfig` get the default — old single-member
		// approvals are no longer trusted automatically.
		const councilEntry = session.taskCouncilApproved?.get(taskId);
		const effectiveMinimum = councilConfig?.requireAllMembers
			? 5
			: (councilConfig?.minimumMembers ?? 3);
		const councilApproved =
			councilEntry?.verdict === 'APPROVE' &&
			// ?? 0: final safety net for Map entries lacking quorumSize. Old
			// evidence rehydrates as quorumSize: 1 (Task 3.3); a missing field
			// here is more conservative still and forces a fresh council run.
			(councilEntry.quorumSize ?? 0) >= effectiveMinimum;
		const pastPreCheck =
			currentIndex >= LINEAR_STATE_ORDER.indexOf('pre_check_passed');
		if (!councilApproved || !pastPreCheck) {
			throw new Error(
				`INVALID_TASK_STATE_TRANSITION: ${taskId} cannot reach complete from ${current} — must pass through tests_run first (or have council APPROVE after pre_check)`,
			);
		}
	}

	session.taskWorkflowStates.set(taskId, newState);
	updateTaskWorkflowCache(session, taskId, {
		updatedAt: new Date().toISOString(),
	});
	// Clear Stage B completion bits when a task reaches 'complete' so that
	// any future retry/restart cycle starts the barrier fresh and does not
	// fire prematurely from stale completion data.
	if (newState === 'complete') {
		session.stageBCompletion?.delete(taskId);
		clearStageBRouteEvidence(session, taskId);
		clearStageBRouteRequired(session, taskId);
		completeModifiedFilesForTask(session, taskId);
	}
	if (options?.emitTelemetry !== false) {
		telemetry.taskStateChanged(
			options?.telemetrySessionId ?? session.agentName,
			taskId,
			newState,
			current,
		);
	}
}

/**
 * Returns true iff calling `advanceTaskState(session, taskId, newState)` would
 * succeed without throwing. Use this predicate to guard call sites that cannot
 * catch `INVALID_TASK_STATE_TRANSITION` as a control-flow mechanism.
 *
 * Does NOT perform side effects or emit telemetry.
 *
 * @param session - The agent session state
 * @param taskId - The task identifier
 * @param newState - The requested new state
 * @param councilConfig - Optional council quorum config (required when newState='complete')
 */
export function canAdvanceTaskState(
	session: AgentSessionState,
	taskId: string,
	newState: TaskWorkflowState,
	councilConfig?: { minimumMembers?: number; requireAllMembers?: boolean },
): boolean {
	if (!isValidTaskId(taskId)) return false;
	if (!session || !(session.taskWorkflowStates instanceof Map)) return false;

	const current = session.taskWorkflowStates.get(taskId) ?? 'idle';
	const currentIndex = LINEAR_STATE_ORDER.indexOf(
		current as (typeof LINEAR_STATE_ORDER)[number],
	);
	const newIndex = LINEAR_STATE_ORDER.indexOf(
		newState as (typeof LINEAR_STATE_ORDER)[number],
	);

	if (currentIndex === -1 || newIndex === -1 || newIndex <= currentIndex)
		return false;

	if (newState === 'complete' && current !== 'tests_run') {
		const councilEntry = session.taskCouncilApproved?.get(taskId);
		const effectiveMinimum = councilConfig?.requireAllMembers
			? 5
			: (councilConfig?.minimumMembers ?? 3);
		const councilApproved =
			councilEntry?.verdict === 'APPROVE' &&
			(councilEntry.quorumSize ?? 0) >= effectiveMinimum;
		const pastPreCheck =
			currentIndex >= LINEAR_STATE_ORDER.indexOf('pre_check_passed');
		if (!councilApproved || !pastPreCheck) return false;
	}

	return true;
}

/**
 * Legacy compatibility wrapper for diagnostic-only intermediate projections.
 * Durable coder/terminal boundaries must use the exact-task evidence reducer
 * and the plan→evidence transaction/WAL; this wrapper intentionally refuses
 * those states so no caller can recreate the former split-brain writer.
 */
export async function advanceTaskStateAndPersist(
	session: AgentSessionState,
	taskId: string,
	newState: TaskWorkflowState,
	_directory: string,
	options?: {
		telemetrySessionId?: string;
		emitTelemetry?: boolean;
	},
	councilConfig?: { minimumMembers?: number; requireAllMembers?: boolean },
): Promise<void> {
	if (newState === 'coder_delegated' || newState === 'complete') {
		throw new Error(
			`TASK_WORKFLOW_CENTRAL_TRANSACTION_REQUIRED: ${taskId} → ${newState} must use exact-task durable transition APIs`,
		);
	}
	advanceTaskState(session, taskId, newState, options, councilConfig);
}

/**
 * Get the current workflow state for a task.
 * Returns 'idle' if no entry exists.
 * Returns 'idle' for invalid taskId (null, undefined, empty, or whitespace-only).
 * If taskWorkflowStates is missing/invalid, initializes it as a new Map.
 *
 * @param session - The agent session state
 * @param taskId - The task identifier
 * @returns Current task workflow state
 */
export function getTaskState(
	session: AgentSessionState,
	taskId: string,
): TaskWorkflowState {
	// Guard against invalid taskId - safely return 'idle'
	if (!isValidTaskId(taskId)) {
		return 'idle';
	}

	if (!session.taskWorkflowStates) {
		session.taskWorkflowStates = new Map();
	}

	return session.taskWorkflowStates.get(taskId) ?? 'idle';
}

/**
 * PR 2 Stage B barrier: record that a Stage B agent has completed for a task.
 * Order-independent — either 'reviewer' or 'test_engineer' may complete first.
 * Initializes the per-task set on first write.
 *
 * @param session - The agent session state
 * @param taskId - The task identifier
 * @param agent - Which Stage B agent completed ('reviewer' or 'test_engineer')
 */
export function recordStageBCompletion(
	session: AgentSessionState,
	taskId: string,
	agent: 'reviewer' | 'test_engineer',
): void {
	if (!isValidTaskId(taskId)) return;
	if (!session.stageBCompletion) {
		session.stageBCompletion = new Map();
	}
	const existing = session.stageBCompletion.get(taskId);
	if (existing) {
		existing.add(agent);
	} else {
		session.stageBCompletion.set(taskId, new Set([agent]));
	}
}

/**
 * Per-reservation chain record for `reserveStageBRouteEvidence` rollbacks.
 *
 * Each reservation installs its own entry object (a "token") into the live
 * array. Replacing reservations form a chain token → prev → prev… rooted
 * either at the binding that occupied the slot before the first reservation
 * (`replace`) or at nothing (`append`). A record is marked `failed` exactly
 * when its rollback fires; an unmarked record belongs to a reservation that
 * is still in flight or settled (its rollback was discarded).
 */
type StageBRouteReservation =
	| {
			kind: 'replace';
			prev: ReviewRouteEvidence;
			failed: boolean;
			publishing: boolean;
	  }
	| { kind: 'append'; failed: boolean; publishing: boolean };

/**
 * Tokens are in-memory-only entry objects, never serialized, so a module-level
 * WeakMap keyed by the token keeps the chains without touching the session
 * state shape and lets the records be collected with their tokens.
 */
const stageBRouteReservations = new WeakMap<
	ReviewRouteEvidence,
	StageBRouteReservation
>();

/**
 * Resolve what a slot should show after the given reservation chain link
 * failed: the LAST VALID binding — the most recent predecessor whose own
 * reservation did not fail — or `'deleted'` when the whole chain roots at a
 * failed append (the slot only ever existed because of failed reservations).
 * The walk is finite: a chain's predecessor always existed before its token.
 * A record-less entry (a plain binding, or a token whose reservation SETTLED
 * and pruned its metadata) is a valid stop: settled means the corresponding
 * durable evidence write succeeded.
 */
function resolveLastValidStageBBinding(
	start: ReviewRouteEvidence,
): ReviewRouteEvidence | 'deleted' {
	let cursor: ReviewRouteEvidence = start;
	while (true) {
		const record = stageBRouteReservations.get(cursor);
		if (!record || !record.failed) return cursor;
		if (record.kind === 'append') return 'deleted';
		cursor = record.prev;
	}
}

/**
 * Rollback handle for a Stage-B route-evidence reservation.
 *
 * Invoking the function rolls the reservation back after the corresponding
 * durable evidence write FAILED. Calling `settle()` commits it after that
 * write SUCCEEDED: the token's chain metadata is pruned (no predecessor
 * links, no WeakMap record), so a long-lived slot does not retain the binding
 * history of every settled re-dispatch. The two are mutually exclusive and
 * each is idempotent — in particular, settling after a rollback must not
 * un-fail the chain link for later rollbacks walking past it.
 */
export type StageBRouteEvidenceRollback = (() => void) & {
	settle: () => void;
	/** True only while this reservation still owns its live slot. */
	isCurrent: () => boolean;
	/** Block replacement of this token until its durable publication ends. */
	beginPublication: () => boolean;
	endPublication: () => void;
};

/**
 * Build the public rollback/settle handle around one reservation token. The
 * `finalized` flag makes the handle single-shot: rollback-then-settle and
 * settle-then-rollback are both no-ops, so a settled reservation can never be
 * rolled back onto the live array and a failed link can never be pruned.
 */
function makeStageBRouteReservationHandle(
	token: ReviewRouteEvidence,
	onRollback: () => void,
	isCurrent: () => boolean,
): StageBRouteEvidenceRollback {
	let finalized = false;
	let publishing = false;
	const endPublication = () => {
		if (!publishing) return;
		publishing = false;
		const record = stageBRouteReservations.get(token);
		if (record) record.publishing = false;
	};
	return Object.assign(
		() => {
			if (finalized) return;
			finalized = true;
			endPublication();
			onRollback();
		},
		{
			settle: () => {
				if (finalized) return;
				finalized = true;
				endPublication();
				// Prune the chain metadata: a settled slot must not retain its
				// predecessor links (the round-2 unbounded-retention finding), and
				// the resolve walk already treats a record-less token as a valid
				// binding, so overlapping rollbacks still stop here correctly.
				stageBRouteReservations.delete(token);
			},
			isCurrent: () => finalized === false && isCurrent(),
			beginPublication: () => {
				if (finalized || publishing || !isCurrent()) return false;
				const record = stageBRouteReservations.get(token);
				if (!record || record.failed) return false;
				record.publishing = true;
				publishing = true;
				return true;
			},
			endPublication,
		},
	);
}

/**
 * Reserve a bounded in-memory route-evidence slot and return a rollback for
 * callers that still have to publish the corresponding durable evidence.
 *
 * The reservation remains visible while the caller awaits its durable write,
 * which prevents concurrent completions from oversubscribing the 32-entry
 * projection. If that write fails, invoking the rollback restores the LAST
 * VALID binding of the slot (or removes a newly-added slot), so a retry is not
 * poisoned by a failed attempt. Overlapping reservations are safe in every
 * failure order: reservations on one slot form a chain, each rollback marks
 * its own token failed, and the restore walks past failed tokens to the most
 * recent predecessor that did NOT fail — B replacing A, then A and B both
 * failing (in either order), lands back on the binding that was valid before
 * A, never on A's failed token.
 *
 * A fully-bound reservation (callId/childSessionId/generation present) does not
 * only replace an exact replay of the same dispatch tuple: it also replaces the
 * obsolete LIVE binding of the SAME route slot (role + identity) when a fresh
 * Stage-B re-dispatch re-earns that identity — the same-process twin of the
 * durable latest-row-wins collapse in routeEvidenceFromTaskGateRequirements.
 * Keeping exactly one entry per (role, identity) is what every downstream
 * barrier relies on: two same-identity entries read back as
 * ROUTE_RECEIPT_DUPLICATE. Sibling slots (same role, different identity) are
 * preserved untouched, and a foreign identity is never rebadged — the incoming
 * binding's identity is always the one the CURRENT route receipt sanctioned.
 * A rollback whose token a NEWER reservation already took over never touches
 * the live array (the newer reservation owns the slot until it settles or its
 * own rollback runs). Callers that successfully published the durable evidence
 * invoke `settle()` on the returned handle: settling prunes the reservation's
 * chain metadata so settled slots retain no predecessor links, while a failed
 * predecessor's later rollback still cannot overwrite the settled state (the
 * resolve walk stops at the record-less settled token).
 */
export function reserveStageBRouteEvidence(
	session: AgentSessionState,
	taskId: string,
	evidence: ReviewRouteEvidence,
): StageBRouteEvidenceRollback | null {
	if (!isValidTaskId(taskId)) return null;
	if (!session.stageBRouteEvidence) session.stageBRouteEvidence = new Map();
	const entries = session.stageBRouteEvidence.get(taskId) ?? [];
	// 2026-11-25 (post-catch-22 accumulation wedge): the replacement key is
	// the route IDENTITY, not the exact dispatch — a sanctioned re-dispatch
	// (a recover_* opening) or an exact replay of the same deterministic
	// dispatch tuple both re-earn the slot, and a legacy partial binding
	// (no dispatch tuple) can only match another partial, never strip a
	// dispatch-bound settlement of its tuple. See the merged #3919 for the
	// fenced publication path this source now feeds.
	const dispatchIdentity = (entry: ReviewRouteEvidence): string | null => {
		if (
			!entry.callId ||
			!entry.childSessionId ||
			typeof entry.generation !== 'number'
		) {
			return null;
		}
		return [
			entry.role,
			entry.sessionId ?? '',
			entry.taskId ?? '',
			entry.callId,
			entry.childSessionId,
			String(entry.generation),
		].join('\u0000');
	};
	const incomingDispatchIdentity = dispatchIdentity(evidence);
	const existingIndex = entries.findIndex((entry) => {
		if (entry.role !== evidence.role) return false;
		if (incomingDispatchIdentity !== null) {
			// An exact replay of the same deterministic dispatch tuple, OR a fresh
			// re-dispatch of the same gate cycle re-earning this route identity
			// (the obsolete binding occupies the slot): both take over the slot.
			return (
				dispatchIdentity(entry) === incomingDispatchIdentity ||
				entry.identity === evidence.identity
			);
		}
		// Legacy partial evidence (no dispatch tuple) keeps matching only legacy
		// entries of the same slot, so a partial binding cannot strip a
		// dispatch-bound settlement of its tuple.
		return (
			dispatchIdentity(entry) === null && entry.identity === evidence.identity
		);
	});
	if (existingIndex >= 0) {
		// A retry replaces the same deterministic slot binding, and a validated
		// reclaim replaces the obsolete binding of the same route slot. Keeping
		// one entry per (role, identity) prevents a later successful retry from
		// counting twice and never presents a duplicate identity downstream.
		const previousEntry = entries[existingIndex];
		const previousReservation = stageBRouteReservations.get(previousEntry);
		if (previousReservation?.publishing) return null;
		const reservedEntry = { ...evidence };
		stageBRouteReservations.set(reservedEntry, {
			kind: 'replace',
			prev: previousEntry,
			failed: false,
			publishing: false,
		});
		entries[existingIndex] = reservedEntry;
		session.stageBRouteEvidence.set(taskId, entries);
		return makeStageBRouteReservationHandle(
			reservedEntry,
			() => {
				// Mark the chain link failed FIRST: even when a newer reservation has
				// already taken the slot (our token is gone — never overwrite that
				// newer completion), its own rollback must be able to walk past our
				// failed token to the last valid binding.
				const record = stageBRouteReservations.get(reservedEntry);
				if (record && record.kind === 'replace') record.failed = true;
				if (session.stageBRouteEvidence?.get(taskId) !== entries) return;
				const reservedIndex = entries.indexOf(reservedEntry);
				if (reservedIndex < 0) return;
				// Restore the LAST VALID binding: skip predecessors whose own
				// reservation failed (any failure order converges here), never a
				// failed reservation's token. A SETTLED (record-less) predecessor is
				// a valid stop.
				const restore = resolveLastValidStageBBinding(previousEntry);
				if (restore === 'deleted') {
					// Defensive only: reachable when a failed append's token lingered
					// in the slot (its own rollback could not splice it). Release the
					// slot instead of restoring a failed reservation's binding.
					entries.splice(reservedIndex, 1);
					if (entries.length === 0) session.stageBRouteEvidence?.delete(taskId);
					return;
				}
				entries[reservedIndex] = restore;
			},
			() => entries.includes(reservedEntry),
		);
	}
	if (entries.length >= 32) return null;
	const reservedEntry = { ...evidence };
	entries.push(reservedEntry);
	stageBRouteReservations.set(reservedEntry, {
		kind: 'append',
		failed: false,
		publishing: false,
	});
	session.stageBRouteEvidence.set(taskId, entries);
	return makeStageBRouteReservationHandle(
		reservedEntry,
		() => {
			// Mark the chain root failed FIRST: a later reservation that replaced
			// this appended token must resolve to slot-release when it rolls back.
			const record = stageBRouteReservations.get(reservedEntry);
			if (record) record.failed = true;
			if (session.stageBRouteEvidence?.get(taskId) !== entries) return;
			const reservedIndex = entries.indexOf(reservedEntry);
			if (reservedIndex < 0) return;
			// Do not require this reservation to remain the last entry. A concurrent
			// completion can append its own slot before the durable write settles;
			// removing by token releases only the failed dispatch and preserves
			// that later completion.
			entries.splice(reservedIndex, 1);
			if (entries.length === 0) session.stageBRouteEvidence?.delete(taskId);
		},
		() => entries.includes(reservedEntry),
	);
}

export function recordStageBRouteEvidence(
	session: AgentSessionState,
	taskId: string,
	evidence: ReviewRouteEvidence,
): boolean {
	const reservation = reserveStageBRouteEvidence(session, taskId, evidence);
	if (!reservation) return false;
	// The fire-and-forget recorder commits immediately: no durable write is
	// pending for it, so the reservation settles and its chain metadata is
	// pruned like every successfully published binding.
	reservation.settle();
	return true;
}

/**
 * Test-only introspection of the live reservation-chain metadata (the
 * production walk is `resolveLastValidStageBBinding`; this mirror never
 * drives it). `undefined` means the slot's live entry carries NO reservation
 * record — a plain binding, or a token whose reservation settled and pruned
 * its predecessor links.
 */
export const _test_exports = {
	liveStageBRouteReservation: (
		session: AgentSessionState,
		taskId: string,
		identity: string,
	): { kind: 'replace' | 'append'; failed: boolean } | undefined => {
		const entries = session.stageBRouteEvidence?.get(taskId) ?? [];
		const entry = entries.find((candidate) => candidate.identity === identity);
		if (!entry) return undefined;
		const record = stageBRouteReservations.get(entry);
		return record ? { kind: record.kind, failed: record.failed } : undefined;
	},
};

export function getStageBRouteEvidence(
	session: AgentSessionState,
	taskId: string,
): ReviewRouteEvidence[] {
	return (session.stageBRouteEvidence?.get(taskId) ?? []).map((entry) => ({
		...entry,
	}));
}

/** Live bindings whose durable write has settled; pending reservations are excluded. */
export function getSettledStageBRouteEvidence(
	session: AgentSessionState,
	taskId: string,
): ReviewRouteEvidence[] {
	return (session.stageBRouteEvidence?.get(taskId) ?? [])
		.filter((entry) => !stageBRouteReservations.has(entry))
		.map((entry) => ({ ...entry }));
}

/**
 * Complete route view for barriers: durable bindings supply siblings and win
 * same-identity conflicts; settled live bindings fill identities not yet present
 * in the durable projection. Pending reservations never satisfy completeness.
 */
export function mergeStageBRouteEvidence(
	live: readonly ReviewRouteEvidence[],
	durable: readonly ReviewRouteEvidence[],
): ReviewRouteEvidence[] {
	const merged = durable.map((entry) => ({ ...entry }));
	const identities = new Set(merged.map((entry) => entry.identity));
	for (const entry of live) {
		if (identities.has(entry.identity)) continue;
		identities.add(entry.identity);
		merged.push({ ...entry });
	}
	return merged;
}

/**
 * Route view for one completion while its evidence lock is held. Durable
 * siblings win generally, but the completion currently being persisted must
 * replace an older same-identity durable row so completeness is evaluated over
 * the exact fresh dispatch tuple rather than its superseded predecessor.
 */
export function stageBRouteEvidenceForSettlement(
	session: AgentSessionState,
	taskId: string,
	durable: readonly ReviewRouteEvidence[],
	current: ReviewRouteEvidence,
): ReviewRouteEvidence[] {
	const merged = mergeStageBRouteEvidence(
		getSettledStageBRouteEvidence(session, taskId),
		durable,
	);
	const index = merged.findIndex(
		(entry) => entry.identity === current.identity,
	);
	if (index < 0) {
		merged.push({ ...current });
	} else {
		merged[index] = { ...current };
	}
	return merged;
}

export function clearStageBRouteEvidence(
	session: AgentSessionState,
	taskId: string,
): void {
	session.stageBRouteEvidence?.delete(taskId);
}

/** Mark a task as requiring the versioned review-route receipt contract. */
export function markStageBRouteRequired(
	session: AgentSessionState,
	taskId: string,
): void {
	if (!session.stageBRouteRequiredTasks) {
		session.stageBRouteRequiredTasks = new Set();
	}
	session.stageBRouteRequiredTasks.add(taskId);
}

/** True only for a task positively marked as v1-routed in this session. */
export function isStageBRouteRequired(
	session: AgentSessionState,
	taskId: string,
): boolean {
	return session.stageBRouteRequiredTasks?.has(taskId) === true;
}

/** Clear the route requirement after a task reaches its terminal state. */
export function clearStageBRouteRequired(
	session: AgentSessionState,
	taskId: string,
): void {
	session.stageBRouteRequiredTasks?.delete(taskId);
}

/**
 * PR 2 Stage B barrier: returns true iff both 'reviewer' and 'test_engineer' have
 * been recorded for the given task in this session.
 *
 * @param session - The agent session state
 * @param taskId - The task identifier
 * @returns true when both Stage B agents have completed
 */
export function hasBothStageBCompletions(
	session: AgentSessionState,
	taskId: string,
): boolean {
	if (!isValidTaskId(taskId)) return false;
	const completions = session.stageBCompletion?.get(taskId);
	if (!completions) return false;
	return completions.has('reviewer') && completions.has('test_engineer');
}

/**
 * Returns true iff per-task council mode is active (replaces Stage B).
 *
 * AND semantics: requires BOTH `pluginConfig.council.enabled === true`
 * AND `QaGates.council_mode === true` for the plan associated with this directory.
 *
 * If exactly one of the two flags is true, a one-time warning is logged per plan_id
 * (so operators can see the deadlock case) and the function falls back to `false`,
 * which keeps Stage B running as the default.
 *
 * Returns false when the plan or QA gate profile cannot be loaded — when the plan
 * is missing the council cannot meaningfully be "authoritative".
 */
export async function isCouncilGateActive(
	directory: string,
	council: { enabled?: boolean } | undefined,
	sessionOverrides: Partial<QaGates> = {},
): Promise<boolean> {
	const enabled = council?.enabled === true;

	let plan: Plan | null = null;
	try {
		plan = await loadPlanJsonOnly(directory);
	} catch {
		plan = null;
	}
	if (!plan) {
		return false;
	}

	const planId = derivePlanId(plan);
	let lookup: ReturnType<typeof getProfileLookupForIdentity> | null = null;
	try {
		lookup = getProfileLookupForIdentity(directory, plan);
	} catch (err) {
		// getProfile returns null on missing DB; it only throws on unexpected I/O or
		// SQLite errors (EACCES, EBUSY, corrupt database). Log those so they're visible.
		const msg = err instanceof Error ? err.message : String(err);
		const isBenign = msg.includes('SQLITE_CANTOPEN') || msg.includes('ENOENT');
		if (!isBenign) {
			logger.warn(
				`[isCouncilGateActive] getProfile threw unexpectedly for plan ${planId}: ${msg}. Treating council as inactive.`,
			);
		}
		lookup = null;
	}
	if (!lookup || lookup.kind === 'missing') {
		return false;
	}
	if (lookup.kind === 'unbound_legacy') {
		return enabled && lookup.profile.gates.council_mode === true;
	}
	const profile = lookup.profile;

	const councilMode =
		getEffectiveGates(profile, sessionOverrides).council_mode === true;

	if (enabled && councilMode) {
		return true;
	}

	// Disagreement case: warn once per plan_id, then fall back.
	if (enabled !== councilMode && !_councilDisagreementWarned.has(planId)) {
		_councilDisagreementWarned.add(planId);
		logger.warn(
			`[delegation-gate] Council mode mismatch for plan ${planId}: ` +
				`pluginConfig.council.enabled=${enabled}, QaGates.council_mode=${councilMode}. ` +
				'Falling back to Stage B (non-council) per-task advancement.',
		);
	}

	return false;
}

/**
 * Test-only helper: clear the warn-once memo so each test can observe a fresh
 * disagreement warning. Not part of the public surface.
 */
export function _resetCouncilDisagreementWarnings(): void {
	_councilDisagreementWarned.clear();
}

/**
 * Maps plan task status to task workflow state.
 * - 'pending' -> 'idle' (no work started yet)
 * - 'in_progress' -> 'idle' (plan intent alone is not mutation proof)
 * - 'completed' -> 'complete' (done)
 * - 'blocked' -> 'blocked' (durable terminal blocker)
 */
function planStatusToWorkflowState(status: TaskStatus): TaskWorkflowState {
	switch (status) {
		case 'in_progress':
			return 'idle';
		case 'completed':
			return 'complete';
		case 'blocked':
			return 'blocked';
		case 'closed':
			return 'closed';
		default:
			return 'idle';
	}
}

/**
 * Maps evidence gates to task workflow state.
 * Exact-task workflow metadata is authoritative when present.
 * Legacy evidence written before the workflow schema marker is treated as
 * non-authoritative and cannot by itself prove a passed gate.
 */
function evidenceToWorkflowState(evidence: TaskEvidence): {
	state: TaskWorkflowState;
	generation: number;
	authoritative: boolean;
	retryCount: number;
	lastOutcome: TaskWorkflowCacheEntry['lastOutcome'];
	lastTransitionId: string | null;
	updatedAt: string;
} {
	const snapshot = getTaskWorkflowSnapshot(evidence);
	return {
		state: snapshot.state,
		generation: snapshot.generation,
		authoritative: snapshot.authoritative,
		retryCount: snapshot.retryCount,
		lastOutcome: snapshot.lastOutcome,
		lastTransitionId: snapshot.lastTransitionId,
		updatedAt: snapshot.updatedAt,
	};
}

/**
 * Reads and parses plan.json from the given directory.
 * Returns null if file doesn't exist or is malformed (non-fatal).
 */
async function readPlanFromDisk(directory: string): Promise<Plan | null> {
	try {
		const planPath = path.join(directory, '.swarm', 'plan.json');
		const content = await fs.readFile(planPath, 'utf-8');
		const parsed = JSON.parse(content);
		return PlanSchema.parse(parsed) as Plan;
	} catch {
		// Non-fatal: missing or malformed plan.json
		return null;
	}
}

/**
 * Reads gate evidence files from .swarm/evidence/*.json (written by recordGateEvidence).
 * Returns a Map of taskId -> TaskEvidence (only valid gate evidence parsed).
 * Validates that each file has the gate evidence schema: { taskId: string, required_gates: string[] }.
 * Non-fatal: skips malformed files without throwing.
 */
async function readGateEvidenceFromDisk(
	directory: string,
): Promise<Map<string, TaskEvidence>> {
	const evidenceMap = new Map<string, TaskEvidence>();

	try {
		const evidenceDir = path.join(directory, '.swarm', 'evidence');
		const entries = await fs.readdir(evidenceDir, { withFileTypes: true });

		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith('.json')) {
				continue;
			}

			const taskId = entry.name.replace(/\.json$/, '');
			// Validate taskId format to prevent path traversal
			if (!/^\d+\.\d+(\.\d+)*$/.test(taskId)) {
				continue;
			}

			try {
				const filePath = path.join(evidenceDir, entry.name);
				const content = await fs.readFile(filePath, 'utf-8');
				const parsed = parseTaskEvidence(content, taskId);
				evidenceMap.set(taskId, parsed);
			} catch {
				// Skip malformed evidence files (non-fatal)
			}
		}
	} catch {
		// Evidence directory doesn't exist (non-fatal)
	}

	return evidenceMap;
}

/**
 * Rehydrates session workflow state from durable swarm files.
 *
 * Reads `.swarm/plan.json` and `.swarm/evidence/*.json` from the provided
 * project directory, derives task workflow states from this data, and merges
 * them into the target AgentSessionState.
 *
 * Merge rules:
 * - Evidence-derived progression wins over plan-only state
 * - Existing in-memory workflow states for the same task IDs are NOT downgraded
 * - Missing/malformed `.swarm` data is non-fatal (silently skipped)
 *
 * This helper is useful for session restart scenarios where in-memory state
 * is lost but durable files persist.
 *
 * @param directory - Project root containing .swarm/ subdirectory
 * @param session - Target AgentSessionState to merge rehydrated state into
 */
/**
 * Reads plan.json + evidence/*.json from the project directory and populates the
 * module-level _rehydrationCache.  Called at plugin init by loadSnapshot() and
 * refreshed after compaction by the compaction hook (src/hooks/compaction-customizer.ts).
 * Non-fatal: missing/malformed files leave an empty cache.
 */
export async function buildRehydrationCache(
	directory: string,
	options?: RehydrationCacheBuildOptions,
): Promise<RehydrationCacheBuildResult> {
	const projectKey = hydrationProjectKey(directory);
	// Capture the authority before any filesystem/config await.  Publication
	// must use this exact incarnation; setter-time capture would let a delayed
	// pre-eviction build be mislabeled current after FIFO reintroduction (ABA).
	const buildAuthority: HydrationAuthorityToken =
		captureCurrentHydrationAuthority(projectKey);
	const planTaskStates = new Map<string, TaskWorkflowState>();

	const plan =
		options && Object.hasOwn(options, 'planOverride')
			? options.planOverride
			: await readPlanFromDisk(directory);
	const cachePlan = plan ?? null;
	if (plan) {
		for (const phase of plan.phases ?? []) {
			for (const task of phase.tasks ?? []) {
				planTaskStates.set(task.id, planStatusToWorkflowState(task.status));
			}
		}
	}

	const evidenceMap = await readGateEvidenceFromDisk(directory);
	// Council review identity context (issue #2102): rehydrated task-council
	// approvals must be bound to the CURRENT review-relevant plan content and
	// council policy. The plan is already loaded above; the config read is a
	// small bounded JSON load.
	let councilConfig: import('./council/types').CouncilConfig | undefined;
	try {
		councilConfig = loadPluginConfig(directory).council;
	} catch {
		councilConfig = undefined;
	}
	if (
		(options?.shouldCommit && !options.shouldCommit()) ||
		!isHydrationAuthorityCurrent(buildAuthority)
	) {
		return { committed: false, reason: 'superseded' };
	}
	const committed = setRehydrationCache(
		projectKey,
		{
			planTaskStates,
			evidenceMap,
			taskIdentityContext: { plan: cachePlan, councilConfig },
		} satisfies RehydrationCache,
		buildAuthority,
	);
	return committed
		? { committed: true }
		: { committed: false, reason: 'superseded' };
}

/**
 * Synchronously applies the cached plan+evidence data to a session.
 * Merge rules:
 *   - evidence-derived state: only applied if it advances past existing state
 *   - plan-only derived state: only applied if it advances past existing state
 * No-op when no cache exists for the session's project.
 *
 * Issue #2667: the cache is project-owned. `projectKey` wins when given;
 * otherwise it resolves from `session.owningProjectKey`. New callers must
 * ensure ownership is stamped on the session (or pass the key explicitly)
 * BEFORE calling — a session with no project context intentionally gets no
 * cache application rather than another project's data.
 */
export function applyRehydrationCache(
	session: AgentSessionState,
	projectKey?: string,
): void {
	const resolvedKey = projectKey ?? session.owningProjectKey;
	if (!resolvedKey) {
		return;
	}
	const cache = getRehydrationCache(resolvedKey) as
		| RehydrationCache
		| undefined;
	if (!cache) {
		return;
	}

	if (!session.taskWorkflowStates) {
		session.taskWorkflowStates = new Map();
	}
	if (!session.taskWorkflowCache) {
		session.taskWorkflowCache = new Map();
	}
	if (!session.taskCouncilApproved) {
		session.taskCouncilApproved = new Map();
	}

	const { planTaskStates, evidenceMap, taskIdentityContext } = cache;

	for (const [taskId, planState] of planTaskStates) {
		const existingState = session.taskWorkflowStates.get(taskId);
		const existingCache = ensureTaskWorkflowCache(session).get(taskId);
		const evidence = evidenceMap.get(taskId);

		if (evidence) {
			const derivedWorkflow = evidenceToWorkflowState(evidence);
			if (derivedWorkflow.authoritative) {
				session.taskWorkflowStates.set(taskId, derivedWorkflow.state);
				updateTaskWorkflowCache(session, taskId, {
					generation: derivedWorkflow.generation,
					retryCount: derivedWorkflow.retryCount,
					lastOutcome: derivedWorkflow.lastOutcome,
					lastTransitionId: derivedWorkflow.lastTransitionId,
					updatedAt: derivedWorkflow.updatedAt,
				});
				continue;
			}
		}

		// Plan-only: only advance past existing state, never downgrade a newer
		// authoritative generation.
		const existingGeneration = existingCache?.generation ?? 0;
		if (existingGeneration > 0) {
			continue;
		}
		const strongerPlanState =
			existingState == null ||
			compareWorkflowStatePrecedence(planState, existingState) > 0;
		if (strongerPlanState) {
			session.taskWorkflowStates.set(taskId, planState);
		}
	}

	// Rehydrate council verdicts from evidenceMap for ALL tasks (not just planTaskStates).
	// In-memory entries take priority; skip on malformed or missing data.
	const VALID_COUNCIL_VERDICTS = new Set([
		'APPROVE',
		'REJECT',
		'CONCERNS',
	] as const);
	for (const [taskId, evidence] of evidenceMap) {
		// Cast to extended type — verdict/roundNumber/quorumSize are preserved via
		// passthrough() but not in the base GateEvidence interface (which only has
		// sessionId/timestamp/agent).
		const council = evidence.gates?.council as
			| {
					verdict?: string;
					roundNumber?: number;
					quorumSize?: number;
					workflowGeneration?: number;
					identity_digest?: unknown;
			  }
			| undefined;
		if (!council) {
			session.taskCouncilApproved.delete(taskId);
			continue;
		}
		// Council review identity cutover (issue #2102): evidence must carry the
		// identity digest of the review-relevant plan + council policy it was
		// approved under, and that digest must still match the CURRENT identity.
		// Legacy evidence without identity proof fails closed (fresh council run),
		// mirroring the pre-quorum cutover precedent above. A status-only plan
		// change keeps the identity stable, so ordinary progress never trips this.
		const rawIdentityDigest = council.identity_digest;
		if (
			typeof rawIdentityDigest !== 'string' ||
			!/^[a-f0-9]{64}$/.test(rawIdentityDigest)
		) {
			session.taskCouncilApproved.delete(taskId);
			continue;
		}
		const expectedIdentity = computeCouncilReviewIdentity({
			level: 'task',
			scope: { kind: 'task', taskId },
			plan: taskIdentityContext.plan,
			config: taskIdentityContext.councilConfig,
		});
		if (rawIdentityDigest !== expectedIdentity.identityDigest) {
			session.taskCouncilApproved.delete(taskId);
			continue;
		}
		const councilWorkflow = getTaskWorkflowSnapshot(evidence);
		if (
			!councilWorkflow.authoritative ||
			council.workflowGeneration !== councilWorkflow.generation ||
			councilWorkflow.state !== 'pre_check_passed'
		) {
			session.taskCouncilApproved.delete(taskId);
			continue;
		}
		const rawVerdict = council.verdict;
		if (!rawVerdict || typeof rawVerdict !== 'string') {
			continue;
		}
		if (
			!VALID_COUNCIL_VERDICTS.has(
				rawVerdict as 'APPROVE' | 'REJECT' | 'CONCERNS',
			)
		) {
			continue;
		}
		const verdict = rawVerdict as 'APPROVE' | 'REJECT' | 'CONCERNS';
		let roundNumber = council.roundNumber;
		if (typeof roundNumber !== 'number' || !Number.isFinite(roundNumber)) {
			roundNumber = 1;
		}
		// Conservative default: pre-quorum evidence files (without quorumSize)
		// rehydrate as 1, which fails the fast-path against the default
		// minimumMembers=3 — forcing a fresh council run after upgrade rather
		// than trusting an unverified single-member APPROVE.
		const rawQuorumSize = council.quorumSize;
		const quorumSize =
			typeof rawQuorumSize === 'number' &&
			Number.isFinite(rawQuorumSize) &&
			rawQuorumSize >= 1
				? rawQuorumSize
				: 1;
		session.taskCouncilApproved.set(taskId, {
			verdict,
			roundNumber,
			quorumSize,
		});
	}
}

/**
 * Rehydrates session workflow state from durable swarm files.
 * Builds (or refreshes) the rehydration cache from disk, then applies it
 * to the target session.
 */
export async function rehydrateSessionFromDisk(
	directory: string,
	session: AgentSessionState,
	shouldCommit?: () => boolean,
): Promise<void> {
	const cacheBuild = shouldCommit
		? await _internals.buildRehydrationCache(directory, { shouldCommit })
		: await _internals.buildRehydrationCache(directory);
	// Keep compatibility with existing DI stubs that predate the result object,
	// while refusing to apply a superseded production rebuild.
	if (cacheBuild && !cacheBuild.committed) return;
	if (shouldCommit && !shouldCommit()) return;
	_internals.applyRehydrationCache(session, hydrationProjectKey(directory));
}

/**
 * Check if Turbo Mode is enabled for a specific session or ANY session.
 * @param sessionID - Optional session ID to check. If provided, checks only that session.
 *                    If omitted, checks all sessions (backward-compatible global behavior).
 * @returns true if the specified session has turboMode: true, or if any session has turboMode: true when no sessionID provided
 */
export function hasActiveTurboMode(sessionID?: string): boolean {
	if (sessionID) {
		const session = swarmState.agentSessions.get(sessionID);
		return session?.turboMode === true;
	}
	// Global fallback — existing behavior when no sessionID provided
	for (const [_sessionId, session] of swarmState.agentSessions) {
		if (session.turboMode === true) {
			return true;
		}
	}
	return false;
}

/**
 * Check if Full Auto Mode is enabled for a specific session or ANY session.
 * @param sessionID - Optional session ID to check. If provided, checks only that session.
 *                    If omitted, checks all sessions (backward-compatible global behavior).
 * @returns true if the specified session has fullAutoMode: true (model validation is advisory-only).
 */
export function hasActiveFullAuto(sessionID?: string): boolean {
	if (sessionID) {
		const session = swarmState.agentSessions.get(sessionID);
		return session?.fullAutoMode === true;
	}
	// Global fallback — existing behavior when no sessionID provided
	for (const [_sessionId, session] of swarmState.agentSessions) {
		if (session.fullAutoMode === true) {
			return true;
		}
	}
	return false;
}

/**
 * Issue #1781 E2: return the sessionID of any currently-active Full-Auto
 * session, or `undefined` if none. Used by `/swarm status` to scope its
 * escalation-detail read to the live session (avoids surfacing stale
 * escalations from prior sessions persisted in `.swarm/full-auto-state.json`).
 * If multiple sessions are active, the one with the most recent tool-call
 * timestamp wins (a proxy for "most recently touched").
 */
export function getActiveFullAutoSessionID(): string | undefined {
	let activeId: string | undefined;
	let activeLastToolCall = -1;
	for (const [id, session] of swarmState.agentSessions) {
		if (session.fullAutoMode !== true) continue;
		const lastToolCall = session.lastToolCallTime ?? 0;
		if (activeId === undefined || lastToolCall > activeLastToolCall) {
			activeId = id;
			activeLastToolCall = lastToolCall;
		}
	}
	return activeId;
}

/**
 * Check if Lean Turbo Mode is active for a specific session or ANY session.
 * @param sessionID - Optional session ID to check. If provided, checks only that session.
 *                    If omitted, checks all sessions.
 * @returns true if the specified session has turboStrategy: 'lean' AND leanTurboActive: true,
 *          or if any session has that combination when no sessionID provided.
 */
export function hasActiveLeanTurbo(sessionID?: string): boolean {
	if (sessionID) {
		const session = swarmState.agentSessions.get(sessionID);
		return (
			session?.turboMode === true &&
			session?.turboStrategy === 'lean' &&
			session?.leanTurboActive === true
		);
	}
	// Global fallback
	for (const [_sessionId, session] of swarmState.agentSessions) {
		if (
			session.turboMode === true &&
			session.turboStrategy === 'lean' &&
			session.leanTurboActive === true
		) {
			return true;
		}
	}
	return false;
}

/**
 * Resolves the effective auto_proceed value for a session.
 * Session override (autoProceedOverride) takes precedence over the plan default.
 * Accepts `boolean | undefined` for the plan default so callers can pass
 * `plan?.execution_profile?.auto_proceed` directly without a falsy fallback.
 */
export function getResolvedAutoProceed(
	session: AgentSessionState,
	planAutoProceed: boolean | undefined,
): boolean {
	return session.autoProceedOverride ?? planAutoProceed ?? false;
}

// ============================================================================
// Environment Profile Helpers
// ============================================================================

export function setSessionEnvironment(
	sessionId: string,
	profile: EnvironmentProfile,
): void {
	swarmState.environmentProfiles.set(sessionId, profile);
}

export function getSessionEnvironment(
	sessionId: string,
): EnvironmentProfile | undefined {
	return swarmState.environmentProfiles.get(sessionId);
}

export function ensureSessionEnvironment(
	sessionId: string,
): EnvironmentProfile {
	const existing = swarmState.environmentProfiles.get(sessionId);
	if (existing) return existing;
	const profile = detectEnvironmentProfile();
	swarmState.environmentProfiles.set(sessionId, profile);
	void import('./telemetry.js')
		.then(({ telemetry }) => {
			telemetry.environmentDetected(
				sessionId,
				profile.hostOS,
				profile.shellFamily,
				profile.executionMode,
			);
		})
		.catch(() => {
			// telemetry emission failure must not block environment detection
		});
	return profile;
}

// Bounded-collection caps for v2 knowledge state (AGENTS.md invariant #8 —
// "Module-level global state must have an explicit eviction strategy").
// Values mirror MAX_TRACKED_SESSIONS in adversarial-detector.ts. The Map
// preserves insertion order so `Map.keys().next()` is the FIFO oldest.
export const MAX_TRACKED_BUDGET_SESSIONS = 500;
export const MAX_TRACKED_CRITICAL_SHOWN = 500;
export const MAX_TRACKED_KNOWLEDGE_ACKS = 5000;
export const MAX_TRACKED_GATE_DENIALS = 500;
export const MAX_TRACKED_CONTEXT_WINDOWS = 500;

/**
 * Record the live `model.limit.context` the host reported for `sessionID`,
 * bound to the reporting model/provider identity and FIFO-evicting the oldest
 * entry past {@link MAX_TRACKED_CONTEXT_WINDOWS}.
 *
 * Only accepts a finite number ≥ 1 — the caller (`src/config/context-window.ts`
 * `isUsableContextWindow`) applies the real plausibility floor, and storing a
 * junk value here would hand it to every `messages.transform` consumer. A
 * rejected value leaves any previously recorded window in place rather than
 * clobbering it, so one malformed turn does not blank a good reading.
 */
export function setLiveContextWindow(
	sessionID: string | undefined,
	tokens: unknown,
	identity?: { modelID?: string; providerID?: string },
): void {
	if (!sessionID) return;
	const map = swarmState.liveContextWindows;
	// Preserve the host's spelling for case-sensitive model_limits lookup and
	// diagnostics. Equality is normalized separately below so host casing drift
	// does not make the same provider/model look like a handoff.
	const modelID = trimLiveContextIdentity(identity?.modelID);
	const providerID = trimLiveContextIdentity(identity?.providerID);
	const hasIdentity = Boolean(modelID || providerID);
	const existing = map.get(sessionID);
	const hasUsableTokens =
		typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 1;
	if (!hasUsableTokens) {
		if (!hasIdentity) return;
		if (
			existing &&
			liveContextIdentityMatches(existing, { modelID, providerID }) &&
			existing.tokens !== undefined
		) {
			return;
		}
		if (map.has(sessionID)) map.delete(sessionID);
		map.set(sessionID, { modelID, providerID });
		evictOldestLiveContextWindow(map, sessionID);
		return;
	}
	// A numeric host sample without a usable identity is safe as an initial
	// generic fallback, but it must not erase a prior exact binding. Otherwise a
	// malformed system.transform turn can make messages.transform relay the new
	// generic denominator as if it still belonged to the previous model.
	if (!hasIdentity && existing && (existing.modelID || existing.providerID)) {
		return;
	}
	if (map.has(sessionID)) map.delete(sessionID);
	map.set(sessionID, {
		tokens: Math.floor(tokens as number),
		modelID,
		providerID,
	});
	evictOldestLiveContextWindow(map, sessionID);
}

/**
 * Read the live context window recorded for `sessionID`, or `undefined` when
 * no `system.transform` has run for it yet or the requested model/provider
 * identity does not exactly match the reporter. Callers must degrade to the
 * static resolution rungs rather than reuse a stale handoff denominator.
 */
export function getLiveContextWindow(
	sessionID: string | undefined,
	identity?: { modelID?: string; providerID?: string },
): number | undefined {
	if (!sessionID) return undefined;
	const cached = swarmState.liveContextWindows.get(sessionID);
	if (!cached) return undefined;
	if (identity && !liveContextIdentityMatches(cached, identity)) {
		return undefined;
	}
	return cached.tokens;
}

export function getLiveContextModelIdentity(
	sessionID: string | undefined,
): { modelID?: string; providerID?: string } | undefined {
	if (!sessionID) return undefined;
	const cached = swarmState.liveContextWindows.get(sessionID);
	if (!cached) return undefined;
	return { modelID: cached.modelID, providerID: cached.providerID };
}

function evictOldestLiveContextWindow(
	map: typeof swarmState.liveContextWindows,
	sessionID: string,
): void {
	if (map.size <= MAX_TRACKED_CONTEXT_WINDOWS) return;
	const oldest = map.keys().next().value;
	if (oldest !== undefined && oldest !== sessionID) map.delete(oldest);
}

function trimLiveContextIdentity(
	value: string | undefined,
): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function normalizeLiveContextIdentity(value: string | undefined): string {
	return trimLiveContextIdentity(value)?.toLowerCase() ?? '';
}

function liveContextIdentityMatches(
	left: { modelID?: string; providerID?: string },
	right: { modelID?: string; providerID?: string },
): boolean {
	return (
		normalizeLiveContextIdentity(left.modelID) ===
			normalizeLiveContextIdentity(right.modelID) &&
		normalizeLiveContextIdentity(left.providerID) ===
			normalizeLiveContextIdentity(right.providerID)
	);
}

/** Record this session's budget percentage and the denominator it was computed
 *  against, FIFO-evicting the oldest entry if the cap is exceeded. The two are
 *  written together so `/swarm status` can never pair a pct from one report
 *  with a denominator from another. */
export function setSessionBudget(
	sessionID: string,
	pct: number,
	tokens: number,
): void {
	const map = swarmState.lastBudgetBySession;
	if (map.has(sessionID)) map.delete(sessionID);
	map.set(sessionID, { pct, tokens });
	if (map.size > MAX_TRACKED_BUDGET_SESSIONS) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined && oldest !== sessionID) {
			map.delete(oldest);
		}
	}
}

/**
 * Record this session's final prompt pressure (#2107 §3), FIFO-evicting the
 *  oldest entry past {@link MAX_TRACKED_BUDGET_SESSIONS}. Written once per request
 *  composition by the final-context-accounting step.
 */
export function setFinalPromptPressure(
	sessionID: string,
	snapshot: {
		pct: number;
		usedTokens: number;
		limitTokens: number;
		estimatorSource: string;
		providerReported: boolean;
	},
): void {
	const map = swarmState.finalPromptPressureBySession;
	if (map.has(sessionID)) map.delete(sessionID);
	map.set(sessionID, snapshot);
	if (map.size > MAX_TRACKED_BUDGET_SESSIONS) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined && oldest !== sessionID) {
			map.delete(oldest);
		}
	}
}

/** The session's final prompt pressure snapshot, or undefined when the final
 *  accounting step has not run for it (e.g. native-agent sessions). */
export function getFinalPromptPressure(sessionID: string | undefined):
	| {
			pct: number;
			usedTokens: number;
			limitTokens: number;
			estimatorSource: string;
			providerReported: boolean;
	  }
	| undefined {
	if (!sessionID) return undefined;
	return swarmState.finalPromptPressureBySession.get(sessionID);
}

/** Record that this session's #2107 §3 advisory already fired for a band
 *  (one advisory per session per band), FIFO-evicting past the cap. */
export function setFinalAccountingWarningBand(
	sessionID: string,
	band: 'warn' | 'critical',
): void {
	const map = swarmState.finalAccountingWarningBandsBySession;
	const entry = map.get(sessionID) ?? { warn: false, critical: false };
	if (map.has(sessionID)) map.delete(sessionID);
	if (band === 'critical') entry.critical = true;
	else entry.warn = true;
	map.set(sessionID, entry);
	if (map.size > MAX_TRACKED_BUDGET_SESSIONS) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined && oldest !== sessionID) {
			map.delete(oldest);
		}
	}
}

/** Whether this session already received the band's advisory. */
export function getFinalAccountingWarningBand(
	sessionID: string | undefined,
	band: 'warn' | 'critical',
): boolean {
	if (!sessionID) return false;
	const entry = swarmState.finalAccountingWarningBandsBySession.get(sessionID);
	if (!entry) return false;
	return band === 'critical' ? entry.critical : entry.warn;
}

/** Clear all band latches (used by resetSwarmState and tests). */
export function clearFinalAccountingWarningBands(): void {
	swarmState.finalAccountingWarningBandsBySession.clear();
}

/** This session's last budget percentage, or 0 if it has not been measured.
 *  Consumers that ACT on a session (compaction, the context-pressure advisory)
 *  MUST use this rather than any cross-session aggregate. */
export function getSessionBudgetPct(sessionID: string | undefined): number {
	if (!sessionID) return 0;
	return swarmState.lastBudgetBySession.get(sessionID)?.pct ?? 0;
}

/** The denominator this session's percentage was computed against, or 0. */
export function getSessionBudgetTokens(sessionID: string | undefined): number {
	if (!sessionID) return 0;
	return swarmState.lastBudgetBySession.get(sessionID)?.tokens ?? 0;
}

/** The most-pressured session's budget snapshot, for process-wide DISPLAY only
 *  (`/swarm status` has no single session in scope). Returns the pct and its
 *  OWN denominator as a pair, so the two figures shown side by side always come
 *  from the same report. Null when nothing has been measured yet. Never use
 *  this to decide whether to act on a particular session. */
export function getDisplayBudget(): { pct: number; tokens: number } | null {
	let best: { pct: number; tokens: number } | null = null;
	for (const entry of swarmState.lastBudgetBySession.values()) {
		if (entry.pct > 0 && (best === null || entry.pct > best.pct)) {
			best = entry;
		}
	}
	return best;
}

/**
 * The most-pressured session's FINAL prompt pressure snapshot, for
 * process-wide DISPLAY only (`/swarm status` has no single session in scope).
 * The snapshot is returned whole so the pct, used tokens, limit, and estimator
 * source shown together always come from one measurement (#2107 §3).
 */
export function getDisplayFinalPromptPressure(): {
	pct: number;
	usedTokens: number;
	limitTokens: number;
	estimatorSource: string;
	providerReported: boolean;
} | null {
	let best: {
		pct: number;
		usedTokens: number;
		limitTokens: number;
		estimatorSource: string;
		providerReported: boolean;
	} | null = null;
	for (const entry of swarmState.finalPromptPressureBySession.values()) {
		if (entry.pct > 0 && (best === null || entry.pct > best.pct)) {
			best = entry;
		}
	}
	return best;
}

/** Set the critical shown ids for a session, FIFO-evicting the oldest entry
 * if the cap is exceeded. Re-setting an existing key keeps insertion order
 * fresh for that key (delete-then-set). */
export function setCriticalShownIds(
	sessionID: string,
	value: {
		ids: string[];
		taskId?: string;
		phase?: string;
		generatedAt: number;
	},
): void {
	const map = swarmState.currentCriticalShownIds;
	if (map.has(sessionID)) map.delete(sessionID);
	map.set(sessionID, value);
	if (map.size > MAX_TRACKED_CRITICAL_SHOWN) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined && oldest !== sessionID) {
			map.delete(oldest);
		}
	}
}

/** Clear the critical shown ids for a session. Centralised so call sites do
 *  not bypass the FIFO-cap pathway with a direct `.delete()`. Returns
 *  whether an entry was removed. */
export function clearCriticalShownIds(sessionID: string): boolean {
	return swarmState.currentCriticalShownIds.delete(sessionID);
}

/** Build the directive-identity fingerprint used to key the gate denial
 *  counter — a sorted, joined snapshot of a critical-directive ENTRY-id set.
 *  Two calls with the same entry-id set (regardless of order, and regardless
 *  of which trace ids re-displayed those entries — issue #2398) produce the
 *  same key, so re-injecting the same directive on a later turn does not
 *  reset the counter, but swapping to a genuinely different directive set
 *  does. */
export function buildGateDenialDirectiveKey(ids: string[]): string {
	return [...ids].sort().join(',');
}

/** Increment (or start) the per-session gate denial counter for the given
 *  directive identity, FIFO-evicting the oldest session entry if the cap is
 *  exceeded. When the stored entry's `directiveKey` does not match
 *  `directiveKey`, the counter restarts at 1 instead of continuing to
 *  accumulate — this is what prevents a stale denial count from an earlier,
 *  unrelated critical directive from carrying into a fresh one's
 *  `max_gate_denials` budget. Returns the resulting count. */
export function incrementGateDenialCount(
	sessionID: string,
	directiveKey: string,
): number {
	const map = swarmState.gateDenialCounts;
	const existing = map.get(sessionID);
	const count =
		existing && existing.directiveKey === directiveKey ? existing.count + 1 : 1;
	if (map.has(sessionID)) map.delete(sessionID);
	map.set(sessionID, { count, directiveKey });
	if (map.size > MAX_TRACKED_GATE_DENIALS) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined && oldest !== sessionID) {
			map.delete(oldest);
		}
	}
	return count;
}

/** Clear the gate denial counter for a session. Centralised so call sites do
 *  not bypass the FIFO-cap pathway with a direct `.delete()`. */
export function clearGateDenialCount(sessionID: string): void {
	swarmState.gateDenialCounts.delete(sessionID);
}

/** Add a knowledge ack dedup key, FIFO-evicting the oldest if the cap is
 * exceeded. Sets preserve insertion order in JS. */
export function addKnowledgeAckDedup(key: string): void {
	const set = swarmState.knowledgeAckDedup;
	if (set.has(key)) return;
	set.add(key);
	if (set.size > MAX_TRACKED_KNOWLEDGE_ACKS) {
		const oldest = set.values().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
}

/**
 * Rehydrate PR subscriptions for a given session from durable storage.
 * Reads active subscriptions from the JSONL store and filters to those
 * belonging to the specified sessionID, converting each to a PrSubscriptionState.
 *
 * @param sessionID - The session identifier to filter subscriptions by
 * @param directory - Project root containing .swarm/ subdirectory
 * @returns Map of PrSubscriptionState keyed by `${repoFullName}::${prNumber}`
 */
export async function rehydratePrSubscriptions(
	sessionID: string,
	directory: string,
): Promise<Map<string, PrSubscriptionState>> {
	const map = new Map<string, PrSubscriptionState>();

	try {
		const { listActive } = await import('./background/pr-subscriptions.js');
		const records = await listActive(directory);

		for (const record of records) {
			if (record.sessionID !== sessionID) continue;

			const key = `${record.repoFullName}::${record.prNumber}`;
			map.set(key, {
				prNumber: record.prNumber,
				repoFullName: record.repoFullName,
				prUrl: record.prUrl,
				lastKnownStatus: record.mergeableState ?? 'unknown',
				lastPollTime: record.lastCheckedAt,
				errorCount: record.errorCount,
				isWatching: record.isWatching,
			});
		}
	} catch (err) {
		logger.warn(
			`[state] rehydratePrSubscriptions failed for session ${sessionID}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	return map;
}

/**
 * Test-only dependency-injection seam. Production code calls
 * `_internals.*` for key exported functions and objects so tests can replace
 * them without using `mock.module` — `mock.module` from `bun:test` leaks
 * across files in Bun's shared test-runner process, which would corrupt
 * unrelated test suites. Mutating this local object is file-scoped and
 * trivially restorable via `afterEach`.
 */
export const _internals: {
	swarmState: typeof swarmState;
	resetSwarmState: typeof resetSwarmState;
	ensureAgentSession: typeof ensureAgentSession;
	startAgentSession: typeof startAgentSession;
	loadPluginConfigWithMeta: typeof loadPluginConfigWithMeta;
	resolveInitialTurboMode: typeof resolveInitialTurboMode;
	getAgentSession: typeof getAgentSession;
	beginInvocation: typeof beginInvocation;
	getActiveWindow: typeof getActiveWindow;
	advanceTaskState: typeof advanceTaskState;
	getTaskState: typeof getTaskState;
	hasActiveFullAuto: typeof hasActiveFullAuto;
	hasActiveTurboMode: typeof hasActiveTurboMode;
	hasActiveLeanTurbo: typeof hasActiveLeanTurbo;
	buildRehydrationCache: typeof buildRehydrationCache;
	applyRehydrationCache: typeof applyRehydrationCache;
	rehydrateSessionFromDisk: typeof rehydrateSessionFromDisk;
	rehydratePrSubscriptions: typeof rehydratePrSubscriptions;
	isCouncilGateActive: typeof isCouncilGateActive;
	defaultRunContext: typeof defaultRunContext;
} = {
	swarmState,
	resetSwarmState,
	ensureAgentSession,
	startAgentSession,
	loadPluginConfigWithMeta,
	resolveInitialTurboMode,
	getAgentSession,
	beginInvocation,
	getActiveWindow,
	advanceTaskState,
	getTaskState,
	hasActiveFullAuto,
	hasActiveTurboMode,
	hasActiveLeanTurbo,
	buildRehydrationCache,
	applyRehydrationCache,
	rehydrateSessionFromDisk,
	rehydratePrSubscriptions,
	isCouncilGateActive,
	defaultRunContext,
};
