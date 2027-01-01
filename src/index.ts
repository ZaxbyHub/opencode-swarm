import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import type { Plugin } from '@opencode-ai/plugin';
import packageJson from '../package.json' with { type: 'json' };
import {
	type AgentDefinition,
	createAgents,
	getAgentConfigs,
	getSwarmAgents,
	resetArchitectPromptBudgetAdvisories,
} from './agents';
import {
	applySoundingBoardResponsePolicy,
	validSoundingBoardCallerCategory,
} from './agents/sounding-board-policy.js';
import {
	clearV2StepUsage,
	forgetV2StepUsage,
	ingestV2StepUsage,
} from './host/v2/usage-bridge.js';
// r12 (async lifecycle F3): re-exported for existing consumers (the policy was
// extracted from this module so the background completion observer applies
// the EXACT same contract to native-async completions).
export { applySoundingBoardResponsePolicy, validSoundingBoardCallerCategory };

import {
	type BackgroundAutomationManager,
	createAutomationManager,
	isPrFeedbackLoopEnabled,
	PlanSyncWorker,
	type PreflightTriggerManager,
	type PrFeedbackLoopRuntimeRegistration,
	PrMonitorWorker,
	registerPrFeedbackLoopRuntime,
} from './background';
import { createBackgroundCompletionObserver } from './background/completion-observer.js';
import { createParkedCompletionApplier } from './background/parked-completion-applier.js';
import { setParkedCompletionReconcileRunner } from './background/pending-completions.js';
import {
	ensurePrSubscriptionDispatcherInstalled,
	listActive as listActiveSubscriptions,
	registerPrMonitorWorkerHandler,
	removePrMonitorWorkerHandler,
} from './background/pr-subscriptions';
import {
	agentHasSwarmCommandTool,
	createSwarmCommandHandler,
} from './commands';
import { COMMAND_REGISTRY, VALID_COMMANDS } from './commands/registry.js';
import {
	getSafeDefaultConfigLoadResult,
	loadPluginConfigWithMetaAsync,
	resetConfigAdvisoryDedup,
} from './config';
import {
	buildAgentModelPins,
	resolveRegisteredAgentModel,
	resolveRuntimeAgentModel,
} from './config/agent-model.js';
import {
	failScheduledBundledSkillsSync,
	registerDeferredBundledSkillsSync,
	syncBundledProjectSkillsIfMissingAsync,
} from './config/bundled-skills.js';
import {
	DEFAULT_MODELS,
	ORCHESTRATOR_NAME,
	SUMMARIZER_EXEMPT_TOOL_NAMES,
} from './config/constants';
import { resolveWorktreeIsolationConfig } from './config/index.js';
import { writeSwarmConfigExampleIfNew } from './config/project-init';
import {
	AuthorityConfigSchema,
	AutomationConfigSchema,
	type AutoReviewConfig,
	DispatchProtectionConfigSchema,
	deriveSwarmIdentity,
	GuardrailsConfigSchema,
	KnowledgeApplicationConfigSchema,
	KnowledgeConfigSchema,
	LearningConfigSchema,
	PrMonitorConfigSchema,
	PrmConfigSchema,
	RepoGraphConfigSchema,
	resolveAutoReviewConfig,
	SelfReviewConfigSchema,
	SkillImproverConfigSchema,
	SkillPropagationConfigSchema,
	SummaryConfigSchema,
	stripKnownSwarmPrefix,
	WatchdogConfigSchema,
} from './config/schema';
import { createRoleFilterSystemHook } from './context/role-filter.js';
import {
	CONTEXT_MAP_LOCK_BUDGET_MS,
	extractContextDecisionsFromContextMd,
	resolveContextMapTaskReleaseStatus,
	updateContextMapAfterAgentLocked,
} from './context-map/post-agent-update.js';
import {
	closeDashboardServerForRootIfOwner,
	type DashboardHandle,
} from './dashboard/index.js';
import { closeGroupCommitWriter } from './db/group-commit-writer.js';
import {
	disposeObservabilityEventSink,
	registerObservabilityEventSink,
} from './db/observability-event-store.js';
import { closeProjectDb } from './db/project-db.js';
import {
	armDispatchIdentity,
	assertDispatchSpawnCircuitAdmits,
	dispatchIdentityFor,
	invocationIdForSession,
	noteDispatchSpawnFailure,
	noteDispatchSpawnSuccess,
	spawnCircuitIsTaskTool,
	takeArmedDispatchIdentity,
} from './dispatch/spawn-circuit.js';
import { acquireDispatchToken } from './dispatch/token-bucket.js';
import { createEvaluationModelDispatcher } from './evaluation/model-dispatcher.js';
import {
	observePhaseParticipationToolResult,
	reserveApprovedPhaseParticipation,
} from './evidence/phase-participation.js';
import {
	clearSessionActionCircuits,
	listBlockingActionCircuitsForInvocation,
} from './failures/action-circuit.js';
import { createActionIdentity } from './failures/action-identity.js';
import {
	classifyProviderFailure,
	isRetryableProviderFailure,
} from './failures/invocation-failure.js';
import { tickAndMaybeDispatchCadence } from './full-auto/cadence.js';
import { registerFullAutoRecoveryBlockerEvaluator } from './full-auto/recovery.js';
import {
	bindFullAutoSevereChildSession,
	clearFullAutoSevereSession,
} from './full-auto/severe-result.js';
import { loadFullAutoRunState } from './full-auto/state.js';
import {
	composeHandlers,
	createAgentActivityHooks,
	createCompactionCustomizerHook,
	createContextBudgetHandler,
	createCuratorLLMDelegate,
	createDelegationGateHook,
	createDelegationSanitizerHook,
	createDelegationTrackerHook,
	createFinalContextAccountingStep,
	createFullAutoInterceptHook,
	createGuardrailsHooks,
	createPhaseMonitorHook,
	createPipelineTrackerHook,
	createRepoGraphBuilderHook,
	createSystemEnhancerHook,
	createToolSummarizerHook,
	outputLooksLikeBackgroundRunning,
	safeHook,
} from './hooks';
import {
	detectAdversarialPatterns,
	detectDebuggingSpiral,
	handleDebuggingSpiral,
	recordToolCall,
} from './hooks/adversarial-detector.js';
import { createAutoReviewHook } from './hooks/auto-review.js';
import { createBundledSkillsFirstTurnGate } from './hooks/bundled-skills-first-turn-gate.js';
import { createCcCommandInterceptHook } from './hooks/cc-command-intercept.js';
import { createCoChangeSuggesterHook } from './hooks/co-change-suggester.js';
import { cacheCohortIdAtMessage } from './hooks/cohort-cache.js';
import { createContextCapsuleInjectHook } from './hooks/context-capsule-inject.js';
import { createDarkMatterDetectorHook } from './hooks/dark-matter-detector.js';
import { collectDelegateAcksAfter } from './hooks/delegate-ack-collector.js';
import { injectDelegateDirectivesBefore } from './hooks/delegate-directive-injection.js';
import { createDelegationLedgerHook } from './hooks/delegation-ledger.js';
import { createFullAutoDelegationHook } from './hooks/full-auto-delegation.js';
import { createFullAutoInputProbeHook } from './hooks/full-auto-input-probe.js';
import { createFullAutoPermissionHook } from './hooks/full-auto-permission.js';
import {
	isAbortLikeError,
	noteGateDenial,
	resetGateDenialStreaks,
} from './hooks/gate-denial-tracker.js';
import {
	ADVISORY_TRUNCATION_NOTE,
	boundAdvisoryBytes,
	MAX_ADVISORY_BLOCK_BYTES,
} from './hooks/guardrails/messages-transform.js';
import {
	deleteStoredInputArgs,
	setStoredInputArgs,
} from './hooks/guardrails.js';
import { createHivePromoterHook } from './hooks/hive-promoter.js';
import {
	isSessionBoundArchitect,
	type MessageArrayLike,
	resolveMessageTransformContext,
	resolveToolAfterContext,
	resolveToolBeforeContext,
} from './hooks/host-boundary.js';
import { createIncrementalVerifyHook } from './hooks/incremental-verify';
import { runInitOrphanRecovery } from './hooks/init-orphan-recovery.js';
import { createInitOrphanRecoveryAdvisoryHook } from './hooks/init-orphan-recovery-advisory';
import { createIssueTraceHook } from './hooks/issue-trace.js';
import {
	knowledgeApplicationGateBefore,
	knowledgeApplicationTransformScan,
} from './hooks/knowledge-application-gate.js';
import { createKnowledgeCuratorHook } from './hooks/knowledge-curator.js';
import {
	bumpKnowledgeGeneration,
	createKnowledgeInjectorHook,
	drainKnowledgeInjectionWrites,
} from './hooks/knowledge-injector.js';
import { materializeSystemGuidanceInPlace } from './hooks/messages-transform.js';
import { microReflectorAfter } from './hooks/micro-reflector.js';
import { maybeEmitNonArchitectAdvisory } from './hooks/non-architect-advisory.js';
import {
	isTaskToolId,
	normalizeToolName,
	normalizeToolNameLowerCase,
} from './hooks/normalize-tool-name';
import {
	loadPlanTaskIdContext,
	toTaskIdPlanContextOptions,
} from './hooks/plan-task-id-context.js';
import { createPrAutoSubscribeHook } from './hooks/pr-auto-subscribe.js';
import {
	enforcePrWorkflowToolBefore,
	recordPrFeedbackPushAttemptResult,
	terminalizePrWorkflowGateForSession,
} from './hooks/pr-workflow-gate.js';
import { createPrWorkflowResponseGate } from './hooks/pr-workflow-response-gate.js';
import { createPrWorkflowSessionResolver } from './hooks/pr-workflow-session-resolver.js';
import { recordRealtimeLearningNudge } from './hooks/realtime-learning-nudge.js';
import { collectReviewerReceiptAfter } from './hooks/review-receipt-collector.js';
import {
	beginApprovedReviewerScopeLifecycle,
	completeReviewerScopeLifecycle,
} from './hooks/reviewer-scope-lifecycle.js';
import { collectReviewerVerdictsAfter } from './hooks/reviewer-verdict-parser.js';
import { createScopeGuardHook } from './hooks/scope-guard.js';
import { createSelfReviewHook } from './hooks/self-review.js';
import { injectSkillsIntoDelegation } from './hooks/skill-injection.js';
import {
	parseDelegationArgs,
	skillPropagationGateBefore,
	skillPropagationTransformScan,
} from './hooks/skill-propagation-gate.js';
import { createSlopDetectorHook } from './hooks/slop-detector';
import { createSteeringConsumedHook } from './hooks/steering-consumed.js';
// Direct (non-barrel) import: the hooks barrel intentionally re-exports only
// the hook factories; the dispose-fence helper is a lifecycle utility used
// solely by this file's dispose block (PR #2588 bot finding 7).
import { cancelDeferredMaintenanceScans } from './hooks/system-enhancer';
import {
	appendGuidanceCarrier,
	deliveredGuidanceDelta,
	ensureGuidanceCarrier,
	type GuidanceMessage,
	guidanceCarrierEnvelopeTokens,
	messageTextOf,
	moveGuidanceCarriersToEnd,
	neutralizeFenceMarkup,
	prependGuidanceText,
} from './hooks/system-guidance-carrier.js';
import { createSystemRenderBoundaryHook } from './hooks/system-render-boundary.js';
import {
	createTrajectoryLoggerHook,
	recordDeniedToolCall,
} from './hooks/trajectory-logger';
import { estimateTokens } from './hooks/utils';
import {
	applyV2AgentModelOverride,
	hasV2AgentTransformSurface,
} from './host/v2/model-apply';
import {
	openCodeSwarmV2Setup,
	type V2SetupDependencies,
} from './host/v2/setup';
import type { V2PluginContext } from './host/v2/types';
import {
	hasGitMarkerAncestor,
	hasManifestAncestor,
	hasSwarmState,
} from './lang/manifest-files';
import { realtimeAdmissionAfter } from './learning/admission.js';
import { createMemoryLifecycleHooks } from './memory';
import type { MemoryConfig as RuntimeMemoryConfig } from './memory/config.js';
import { evictAndClose } from './memory/provider-pool.js';
import {
	advancePendingTaskModelRoute,
	advanceSessionFallbackSelection,
	bindPendingTaskModelRouteChild,
	clearPendingTaskModelRoutesForSession,
	getPendingTaskModelRouteSnapshot,
	recordSessionChatAgent,
	registerPendingTaskModelRoute,
	resolveSessionChatAgent,
	resolveSessionChatModelOverride,
	resolveTaskChatModelOverride,
} from './models/task-model-routing.js';
import { initObservability } from './observability/index.js';
import {
	disposeOtlpExporter,
	flushOtlpExporterForTesting,
	isOtlpExporterActive,
	registerOtlpExporter,
} from './observability/otlp-exporter.js';
import {
	beginStartupServerInterval,
	endStartupServerInterval,
	markStartupImportComplete,
	noteQueueScheduled,
	withStartupFirstUseTracking,
	wrapPostResolutionTask,
} from './observability/startup-contract.js';
import { loadPlan } from './plan/manager.js';
import { createPrmHook, resolvePrmPatternPersistenceOptions } from './prm';
import { cleanupOldTrajectoryFiles } from './prm/trajectory-store';
import { runRetentionSweep } from './retention/sweep';
import { createReviewModelDispatcher } from './review/contracts.js';
import { createFindingValidationScheduler } from './review/finding-validator.js';
import { captureReviewAgentModelRegistry } from './review/runtime.js';
import { resetSddSelectionAdvisories } from './sdd/effective-spec';
import { createCompactionService } from './services/compaction-service';
import { shouldRunOnStartup } from './services/config-doctor';
import {
	buildDelegationCostFields,
	type PricingConfig as CostPricingConfig,
	type DelegationCostFields,
	foldTelemetryEvents,
	isCostUpgrade,
	readTelemetryEventsAsync,
} from './services/cost-accounting.js';
import {
	advanceTurnGeneration,
	commitInjectionBudgetReceipt,
	type InjectionBudgetReceipt,
	recordProducerEmission,
	recordProducerEmissionWithReceipt,
	refundInjectionBudgetReceipt,
} from './services/injection-budget';
import {
	formatModelPreflightWarning,
	runModelPreflight,
} from './services/model-preflight';
import { scheduleVersionCheck } from './services/version-check.js';
import {
	closeSnapshotCoordinationInitialization,
	getSnapshotCoordinationStatus,
	markSnapshotCoordinationClosing,
	startSnapshotCoordinationInitialization,
} from './session/snapshot-coordination-init.js';
import { loadSnapshot } from './session/snapshot-reader.js';
import { deleteSnapshotSessionRows } from './session/snapshot-store.js';
import { createSnapshotWriterHook } from './session/snapshot-writer.js';
import {
	ensureAgentSession,
	getActiveWindow,
	getAgentSession,
	getFinalPromptPressure,
	getLiveContextModelIdentity,
	getLiveContextWindow,
	getPrimaryOwner,
	getSessionBudgetPct,
	isRegisteredSwarmSubagent,
	setLiveContextWindow,
	swarmState,
} from './state';
import {
	closeTelemetryForDirectory,
	emit as emitTelemetry,
	initTelemetry,
	startHeartbeatTracking,
	stopHeartbeatTracking,
	telemetry,
} from './telemetry';
import { buildPluginToolObject } from './tools/plugin-registration';
import { reconcilePrWorkflowCheckoutReceipts } from './tools/prepare-pr-workflow-checkout.js';
import { createTrainingCaptureObserver } from './training/capture.js';
import { error, log, sanitizeDiagnosticScope, warn } from './utils';
import { pushAdvisory } from './utils/advisory-queue';
import {
	AGENT_SHELL_ENV,
	type AgentShellCall,
	agentShellCallKey,
	HUMAN_ONLY_OVERRIDE_ENV,
} from './utils/agent-shell-marker';
import { setGitBinaryOverride } from './utils/git-executable';
import {
	ENSURE_SWARM_GIT_EXCLUDED_OUTER_TIMEOUT_MS,
	ensureSwarmGitExcluded,
} from './utils/gitignore-warning';
import { resolveProjectRootDecision } from './utils/project-boundary';
import {
	isStickyModelError,
	providerFallbackReason,
} from './utils/provider-error-classification.js';
import { withTimeout, withTimeoutSignal } from './utils/timeout';
import { truncateToolOutput } from './utils/tool-output';
import { registerCoderDispatchStaleTtl } from './workflow/coder-settlement.js';

// Startup latency contract (#2670): one performance.now() capture at the end
// of module evaluation marks the import stage. This is the only module-load
// side effect added by the contract — no I/O, no timers (invariant 1).
markStartupImportComplete();

/**
 * OpenCode Swarm Plugin
 *
 * Architect-centric agentic swarm for code generation.
 * Hub-and-spoke architecture with:
 * - Architect as central orchestrator
 * - Dynamic SME consultation (serial)
 * - Code generation with QA review
 * - Iterative refinement with triage
 */
// Heartbeat throttle map: sessionId -> last heartbeat timestamp
const _heartbeatTimers = new Map<string, number>();
// Upper bound on distinct session keys tracked for heartbeat throttling. Values are
// timestamps (not timer handles), so eviction needs no clearInterval/clearTimeout.
const MAX_TRACKED_HEARTBEAT_SESSIONS = 500;
/** One-shot bridge suppression for the messages transform immediately after compaction. */
const _architectCompactionPending = new Map<string, true>();
const MAX_TRACKED_ARCHITECT_COMPACTIONS = 500;
/**
 * Agent shell calls that have not ended: (callID, session) key to callID. A
 * human's own `!cmd` also fires `shell.env`, but its callID is never here. No
 * time limit, as a permission prompt can wait; the cap bounds calls not ended.
 */
const _agentShellCalls = new Map<string, string>();
const MAX_TRACKED_AGENT_SHELL_CALLS = 1024;
// Session-deletion is a user-visible host event. Receipt reconciliation keeps
// its own checkout lock and may outlive this budget; the short event-level
// deadline prevents slow Git/stash inventory from delaying host delivery while
// preserving the lock owner's late-settlement cleanup contract.
const SESSION_DELETION_RECEIPT_RECONCILIATION_EVENT_DEADLINE_MS = 250;

/**
 * FIFO-cap a session-keyed Map to at most `max` entries, evicting oldest first.
 * Values tracked by these maps are plain data (timestamps/usage snapshots), never
 * timer handles, so eviction requires no clearInterval/clearTimeout. Exported for
 * unit testing of the cap invariant; used by the heartbeat throttle and
 * delegation-telemetry pairing paths below.
 */
export function capSessionMap<K, V>(
	map: Map<K, V>,
	max: number,
	/** #2482 / #2244: the just-inserted key must never evict itself (a re-set
	 * entry keeps its ORIGINAL insertion position, so without this guard the
	 * fresh entry can be the oldest and evict itself at the cap — mirroring
	 * the stored-input-args guard). */
	justInserted?: K,
): void {
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined || oldest === justInserted) break;
		map.delete(oldest);
	}
}

/** Remember `call` when its tool runs a shell command. */
function trackAgentShellCall(call: AgentShellCall): void {
	const { tool, callID } = call;
	if (typeof tool !== 'string' || typeof callID !== 'string' || !callID) return;
	if (!/^(bash|shell)$/.test(normalizeToolNameLowerCase(tool))) return;
	_agentShellCalls.set(agentShellCallKey(call), callID);
	capSessionMap(_agentShellCalls, MAX_TRACKED_AGENT_SHELL_CALLS);
}

// ---------------------------------------------------------------------------
// r13 (async lifecycle F5): event fan-out isolation
// ---------------------------------------------------------------------------
//
// Defect class being closed: the `event` hook ran every independent consumer
// (PR-workflow session resolver, PR-workflow response gate, PR idle delivery,
// the durable background completion observer) inside ONE try/catch. A
// throwing sibling consumer aborted the rest of the fan-out — in particular a
// throwing prWorkflowResponseGate.event() starved backgroundCompletionObserver
// .event(), so a trusted subagent completion was never durably processed.
//
// Every consumer now runs through dispatchEventConsumerIsolated: a failure is
// contained to that consumer, surfaced through the deferred warning buffer
// (advisoryWarn — operator-visible, not silently swallowed), and rate-limited
// per consumer name so a persistently failing consumer cannot spam the buffer
// on every event. The observer's own durable replay (maintenance points,
// reconcilePending) remains the crash-recovery net for a completion whose
// processing died mid-flight.

/** Per-consumer failure-report cooldown (AGENTS.md invariant 8 convention). */
const EVENT_CONSUMER_FAILURE_COOLDOWN_MS = 60_000;
/** Bounded consumer-failure registry (FIFO eviction at the cap). */
const MAX_TRACKED_EVENT_CONSUMERS = 32;
const eventConsumerFailureAtByName = new Map<string, number>();

/**
 * Report an event-consumer failure visibly (deferred warning buffer) with a
 * per-consumer cooldown. Exported for unit testing of the isolation contract.
 */
export function reportEventConsumerFailure(
	consumer: string,
	error: unknown,
): void {
	const now = Date.now();
	const last = eventConsumerFailureAtByName.get(consumer);
	if (last !== undefined && now - last < EVENT_CONSUMER_FAILURE_COOLDOWN_MS) {
		return;
	}
	eventConsumerFailureAtByName.delete(consumer);
	while (eventConsumerFailureAtByName.size >= MAX_TRACKED_EVENT_CONSUMERS) {
		const oldest = eventConsumerFailureAtByName.keys().next().value;
		if (oldest === undefined) break;
		eventConsumerFailureAtByName.delete(oldest);
	}
	eventConsumerFailureAtByName.set(consumer, now);
	advisoryWarn(
		`[swarm] event consumer '${consumer}' failed and was isolated; downstream event consumers still ran: ${
			error instanceof Error ? error.message : String(error)
		}`,
	);
}

/**
 * Execution budget for one independent event consumer (audit P1-4): a
 * consumer that neither settles nor throws within this bound cannot starve
 * the remaining fan-out — most importantly the durable background completion
 * observer. The abandoned consumer keeps running in the background; its
 * eventual outcome is observed (a late rejection is reported, never an
 * unhandled rejection).
 *
 * r16: deliberately NOT exported — a number-valued top-level export breaks
 * OpenCode's getLegacyPlugins (TypeError, silently dropped plugin, issue
 * #675 / invariant 2, pinned by bundle-plugin-shape.test.ts).
 */
const EVENT_CONSUMER_DEADLINE_MS = 10_000;

/**
 * The durable completion observer gets a larger budget than advisory
 * siblings: its settlement/ingestion chain performs real durable work, and
 * its own replay machinery recovers anything the budget abandons. Not
 * exported for the same legacy-shape reason as EVENT_CONSUMER_DEADLINE_MS.
 */
const BACKGROUND_COMPLETION_CONSUMER_DEADLINE_MS = 60_000;

/**
 * Run one independent event consumer so its failure can neither abort the
 * remaining fan-out nor disappear silently, and so a HANGING consumer cannot
 * block the consumers behind it (audit P1-4): the wait is bounded by
 * {@link EVENT_CONSUMER_DEADLINE_MS} (or the per-consumer override). Exported
 * for unit testing.
 */
export async function dispatchEventConsumerIsolated(
	consumer: string,
	run: () => Promise<void> | void,
	deadlineMs: number = EVENT_CONSUMER_DEADLINE_MS,
): Promise<void> {
	// Normalize to a promise that NEVER rejects — the outcome travels as a
	// value — so an abandoned consumer can never surface as an unhandled
	// rejection after the fan-out has moved on.
	const outcome = (async (): Promise<
		{ kind: 'ok' } | { kind: 'error'; error: unknown }
	> => {
		try {
			await run();
			return { kind: 'ok' };
		} catch (error) {
			return { kind: 'error', error };
		}
	})();
	try {
		const result = await withTimeout(
			outcome,
			deadlineMs,
			new Error(
				`event consumer '${consumer}' did not settle within ${deadlineMs}ms; the fan-out continues (the consumer may still be running)`,
			),
		);
		if (result.kind === 'error') {
			reportEventConsumerFailure(consumer, result.error);
		}
	} catch (error) {
		reportEventConsumerFailure(consumer, error);
		// Late settlement of the abandoned consumer: visible through the same
		// bounded reporting path, never silent, never unhandled.
		void outcome.then((result) => {
			if (result.kind === 'error') {
				reportEventConsumerFailure(`${consumer} (late)`, result.error);
			}
		});
	}
}

/** Test seam: clear the per-consumer failure cooldown registry. */
export function resetEventConsumerFailureRegistryForTests(): void {
	eventConsumerFailureAtByName.clear();
}

/**
 * r14 audit repair (P1-7): staged event fan-out. Each stage runs its
 * consumers in PARALLEL (each still individually isolated and
 * deadline-bounded by {@link dispatchEventConsumerIsolated}); stages run
 * sequentially. Exported for unit testing of the staging contract.
 */
export interface EventFanoutConsumer {
	name: string;
	run: () => Promise<void> | void;
	/** Per-consumer override of the execution budget. */
	deadlineMs?: number;
}

export async function dispatchEventFanoutStages(
	stages: readonly (readonly EventFanoutConsumer[])[],
): Promise<void> {
	for (const stage of stages) {
		// dispatchEventConsumerIsolated never throws (every failure path is
		// contained and reported), so Promise.all cannot reject.
		await Promise.all(
			stage.map((consumer) =>
				dispatchEventConsumerIsolated(
					consumer.name,
					consumer.run,
					consumer.deadlineMs ?? EVENT_CONSUMER_DEADLINE_MS,
				),
			),
		);
	}
}

// ---------------------------------------------------------------------------
// Process-exit cleanup registry (issue #2472 W9 — lifecycle ownership)
// ---------------------------------------------------------------------------
//
// Defect class being closed: every server() instance registered its own
// 'exit' listener directly (process.on with the 'exit' event). Plugin re-init
// in one process accumulated one 'exit' listener per init (never removed),
// dispose left stale listeners registered against torn-down closures, and
// nothing covered SIGINT/SIGTERM. The registry below gives each instance its
// own token-keyed slot; the process-level dispatcher is registered exactly
// once per process and iterates the registry. A disposing instance removes
// itself, and the last one out removes the shared process listeners.

/** Per-instance exit cleanup, keyed by an instance token (directory + counter). */
type InstanceExitCleanup = () => void;
const instanceExitCleanups = new Map<string, InstanceExitCleanup>();
/** Disambiguates tokens when two instances share one project directory. */
let instanceExitCleanupCounter = 0;
/** Once-guard: the process-level 'exit' + signal registration runs at most once. */
let processExitCleanupRegistered = false;
/** Signal-handler pairs registered by the once-guard, for later removal. */
let processSignalCleanupHandlers: Array<{
	signal: NodeJS.Signals;
	handler: () => void;
}> = [];
/** Re-entrancy guard: a signal storm must not loop the cleanup path. */
let signalExitCleanupInFlight = false;

/** 'exit' dispatcher: run every registered per-instance cleanup, best-effort. */
function runInstanceExitCleanups(): void {
	for (const cleanup of instanceExitCleanups.values()) {
		try {
			cleanup();
		} catch {
			// best-effort by contract: one failing cleanup must not block the rest
		}
	}
}

/**
 * Best-effort SIGINT/SIGTERM coverage (issue #2472 W9): run the registered
 * cleanups synchronously, then restore default behavior by removing this
 * handler and re-raising the signal so the process terminates exactly as it
 * would have without the plugin. Deliberately minimal and re-entrancy-guarded
 * — a plugin must not trap the host process.
 */
function makeSignalExitCleanupHandler(signal: NodeJS.Signals): () => void {
	const handler = (): void => {
		if (signalExitCleanupInFlight) return; // re-entrancy guard
		signalExitCleanupInFlight = true;
		try {
			runInstanceExitCleanups();
		} catch {
			// best-effort: cleanup must never block the default disposition
		} finally {
			// Restore default behavior: remove ourselves, then re-raise.
			process.off(signal, handler);
			process.kill(process.pid, signal);
		}
	};
	return handler;
}

/**
 * Register the shared process-exit dispatcher and best-effort SIGINT/SIGTERM
 * handlers exactly once per process (the once-guard below). server() instances
 * never touch process listeners directly — they add per-instance cleanups to
 * the registry, and only the last disposing instance removes these shared
 * listeners (see the dispose hook).
 */
function registerProcessExitCleanupDispatcher(): void {
	if (processExitCleanupRegistered) {
		return;
	}
	processExitCleanupRegistered = true;
	process.on('exit', runInstanceExitCleanups);
	processSignalCleanupHandlers = [
		{ signal: 'SIGINT', handler: makeSignalExitCleanupHandler('SIGINT') },
		{ signal: 'SIGTERM', handler: makeSignalExitCleanupHandler('SIGTERM') },
	];
	for (const { signal, handler } of processSignalCleanupHandlers) {
		process.on(signal, handler);
	}
}

/**
 * Delegation-telemetry pairing state: callID → identity recorded when
 * `delegation_begin` was emitted for an admitted Task call. The Task handoff in
 * `tool.execute.after` consumes (get + delete) the entry so its
 * `delegation_end` carries the IDENTICAL sessionId/agentName/taskId as the
 * begin event. Deliberately self-owned: the `getStoredInputArgs` snapshot is
 * populated by guardrails/knowledge hooks, so relying on it would recreate the
 * feature-gating defect this map exists to fix (delegation_begin was
 * unreachable with `guardrails.enabled: false`). An entry is deleted when its
 * delegation_end is emitted; entries whose end never fires (background
 * "running" placeholders, sessions torn down mid-delegation) are bounded by
 * the `capSessionMap` FIFO cap.
 */
const _delegationTelemetryByCallID = new Map<
	string,
	{ agentName: string; taskId: string }
>();
const MAX_TRACKED_DELEGATION_TELEMETRY = 500;

/** @internal — test-only: clears delegation-telemetry pairing state so one
 * test's unconsumed entries (e.g. a before with no matching after) cannot
 * leak into the next. Mirrors resetTelemetryForTesting / resetSwarmState. */
export function _resetDelegationTelemetryPairingForTesting(): void {
	_delegationTelemetryByCallID.clear();
	pendingCostCorrectionByChildSession.clear();
	scheduledCostCorrectionRecoveryBySession.clear();
	latestAssistantUsageBySession.clear();
	clearV2StepUsage();
}

import { applyLanePermissions } from './config/lane-permissions.js';
import {
	addDeferredWarning,
	advisoryWarn,
	clearDeferredWarnings,
} from './services/warning-buffer.js';

const SWARM_COMMAND_SYSTEM_RULE_TAG = '[opencode-swarm:swarm-command-rule]';
const PACKAGE_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
);
// Upper bound for the DEFERRED bundled-skill materialization. The sync runs from
// the wrapper-owned post-resolution queue, so this ceiling does not count
// toward init latency (Invariant 1); it only protects the background task from
// running unboundedly. The copy is content-aware and bounded to ≤64 small files
// (<512KB total), so it completes in single-digit ms on a healthy FS and skips
// byte-identical files after the first run. The generous 2s ceiling is
// belt-and-suspenders for
// pathological filesystems (antivirus interception, NFS stalls) — on timeout we
// fail open and the command-path sync remains a backstop.
const SYNC_BUNDLED_SKILLS_TIMEOUT_MS = 2_000;
/** Longest time dispose waits for knowledge-injection bookkeeping. */
const KNOWLEDGE_WRITES_DISPOSE_TIMEOUT_MS = 2_000;
/** Issue #2104: hard budget for the deferred post-init background maintenance pass. */
const BACKGROUND_MAINTENANCE_INIT_TIMEOUT_MS = 10_000;

/**
 * Issue #2041 — one bounded, fail-open post-resolution pass of the PRM
 * trajectory/replay age+count cleanup. A project whose sessions never go
 * delegation-active would otherwise never reap idle files (the lazy trigger
 * rides on PRM-active tool calls), so plugin load schedules exactly one
 * sweep on the wrapper-owned post-resolution queue — never on the
 * server()-resolution path (Invariant 1).
 */
const TRAJECTORY_CLEANUP_INIT_TIMEOUT_MS = 10_000;

/**
 * Issue #2483 — hard budget for the one post-init retention sweep pass over
 * the residual keyspace families under `.swarm/`. Rides the same
 * wrapper-owned post-resolution queue as the trajectory cleanup above
 * (Invariant 1); like that pass, withTimeout bounds only how long the
 * scheduler waits — the sweep itself is bounded by its per-family caps.
 */
const RETENTION_SWEEP_INIT_TIMEOUT_MS = 5_000;

// Per Invariant 1 / Issue #704 / repro-704 T1 Windows failures: the plugin
// init path used to await `loadPluginConfigWithMetaAsync` UNBOUNDED — the only
// one of the three init-path I/O reads without a `withTimeout` wrapper. On
// cold Windows CI runners with AV/indexing, the unbounded stat+read of up to
// 2 config files can add 100–1000ms of latency, contributing to T1 misses.
// 2s matches the SYNC_BUNDLED_SKILLS_TIMEOUT_MS precedent; on timeout we fail
// open via `getSafeDefaultConfigLoadResult()` (empty config + guardrails
// enabled), which is the same shape the loader itself returns for any config
// read error. See `docs/audits/test-stability-audit.md` (issue #1782).
const LOAD_PLUGIN_CONFIG_TIMEOUT_MS = 2_000;

function createSwarmCommandSystemRuleHook(
	agentDefinitions: Record<string, AgentDefinition>,
	registeredAgents: Record<
		string,
		{
			tools?: Record<string, boolean>;
			permission?: Record<string, unknown>;
		}
	>,
	options: { surface?: 'system' | 'messages' } = {},
): (
	input: unknown,
	output: {
		system?: string[];
		deliveryBudgetReceipts?: InjectionBudgetReceipt[];
	},
) => Promise<void> {
	const surface = options.surface ?? 'system';
	return async (input, output) => {
		const { sessionID, agent, expectedGeneration } = input as {
			sessionID?: string;
			agent?: string;
			expectedGeneration?: number;
		};
		// #3320: a SESSIONLESS system-surface call (title/summary/agent-generation
		// surfaces) has no delivery owner — append no swarm-specific system text.
		// Without this guard the agentHasSwarmCommandTool fallback below resolves
		// the orchestrator and the command-rule banner is pushed onto surfaces no
		// swarm session will ever read. Scope discipline matches the
		// system-enhancer guard: the messages surface resolves identity from
		// output.messages, so only the system surface keys on input.sessionID.
		if (surface === 'system' && !sessionID) {
			return;
		}
		const activeAgentName = sessionID
			? surface === 'messages'
				? (agent ??
					swarmState.activeAgent.get(sessionID) ??
					swarmState.agentSessions.get(sessionID)?.agentName)
				: (swarmState.activeAgent.get(sessionID) ??
					agent ??
					swarmState.agentSessions.get(sessionID)?.agentName)
			: agent;
		if (
			surface === 'system' &&
			isSessionBoundArchitect(sessionID, activeAgentName)
		) {
			return;
		}
		if (
			!agentHasSwarmCommandTool(
				activeAgentName,
				agentDefinitions,
				registeredAgents,
			)
		) {
			return;
		}

		const system = Array.isArray(output.system) ? output.system : [];
		if (system.some((entry) => entry.includes(SWARM_COMMAND_SYSTEM_RULE_TAG))) {
			return;
		}

		const banner = [
			SWARM_COMMAND_SYSTEM_RULE_TAG,
			'When a user asks for a supported /swarm command and the message instructs you to call the `swarm_command` tool, call that tool exactly once with the provided JSON arguments. After the tool returns, show the tool output verbatim and do not add extra swarm state, summaries, or invented command output.',
		].join('\n');
		system.push(banner);
		// #2107 §2: fixed/base content — the banner is COUNTED against the turn
		// ledger (never claimed). System-surface producer: final accounting adds
		// this emission to the total because output.system is invisible to the
		// messages chain.
		if (sessionID) {
			if (surface === 'messages' && output.deliveryBudgetReceipts) {
				const receipt = recordProducerEmissionWithReceipt(
					sessionID,
					'swarm-command-banner',
					estimateTokens(banner),
					surface,
					{ expectedGeneration },
				);
				if (receipt) output.deliveryBudgetReceipts.push(receipt);
			} else {
				recordProducerEmission(
					sessionID,
					'swarm-command-banner',
					estimateTokens(banner),
					0,
					surface,
					{ expectedGeneration },
				);
			}
		}
	};
}

type PostResolutionTask = () => void | Promise<void>;

/**
 * Start detached initialization work only after the plugin manifest promise can
 * settle. A microtask queued from inside `initializeOpenCodeSwarm` is not truly
 * deferred when that function still has later awaits: the microtask can start
 * expensive filesystem work while `server()` remains unresolved (issue #704).
 */
function schedulePostResolutionTasks(
	tasks: readonly PostResolutionTask[],
): void {
	if (tasks.length === 0) return;
	// Startup latency contract (#2670): the settle-interval origin is drain
	// scheduling; every task is wrapped so its outcome (completed/failed,
	// bounded error) is recorded. The wrapper re-raises, preserving the
	// non-fatal catch semantics below; it adds no I/O and no new awaits on
	// the init path (invariant 1 — optional work never gates the manifest).
	noteQueueScheduled();
	const timer = setTimeout(() => {
		for (const task of tasks) {
			const wrapped = wrapPostResolutionTask(task);
			try {
				void Promise.resolve(wrapped()).catch((err: unknown) => {
					log('post-resolution startup task failed (non-fatal)', {
						error: err instanceof Error ? err.message : String(err),
					});
				});
			} catch (err) {
				log('post-resolution startup task failed (non-fatal)', {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}, 0);
	if (typeof (timer as { unref?: () => void }).unref === 'function') {
		(timer as { unref: () => void }).unref();
	}
}

let createRepoGraphBuilderHookForInit = createRepoGraphBuilderHook;
let schedulePostResolutionTasksForInit = schedulePostResolutionTasks;
// Init-path I/O indirections (issue #1782): the three parallelized reads in
// `initializeOpenCodeSwarm` route through these aliases so tests can inject
// stalls / failures deterministically (the `overrideIndexInternalsForTest`
// seam extension below). Default assignment preserves production behavior.
let loadPluginConfigWithMetaAsyncForInit = loadPluginConfigWithMetaAsync;
let loadSnapshotForInit = loadSnapshot;
let ensureSwarmGitExcludedForInit = ensureSwarmGitExcluded;
let resolveAutoReviewConfigForInit = resolveAutoReviewConfig;
type RegenerateMemoryReflectionForInit = (
	directory: string,
	config: Partial<RuntimeMemoryConfig>,
) => Promise<unknown>;
let regenerateMemoryReflectionForInit: RegenerateMemoryReflectionForInit =
	async (directory, config) => {
		const { regenerateMemoryReflection } = await import(
			'./memory/reflection-service.js'
		);
		return regenerateMemoryReflection(directory, config);
	};

export function overrideIndexInternalsForTest(overrides: {
	createRepoGraphBuilderHook?: typeof createRepoGraphBuilderHook;
	schedulePostResolutionTasks?: typeof schedulePostResolutionTasks;
	loadPluginConfigWithMetaAsync?: typeof loadPluginConfigWithMetaAsync;
	loadSnapshot?: typeof loadSnapshot;
	ensureSwarmGitExcluded?: typeof ensureSwarmGitExcluded;
	resolveAutoReviewConfig?: typeof resolveAutoReviewConfig;
	regenerateMemoryReflection?: RegenerateMemoryReflectionForInit;
}): () => void {
	const previousCreateRepoGraphBuilderHook = createRepoGraphBuilderHookForInit;
	const previousSchedulePostResolutionTasks =
		schedulePostResolutionTasksForInit;
	const previousLoadPluginConfigWithMetaAsync =
		loadPluginConfigWithMetaAsyncForInit;
	const previousLoadSnapshot = loadSnapshotForInit;
	const previousEnsureSwarmGitExcluded = ensureSwarmGitExcludedForInit;
	const previousResolveAutoReviewConfig = resolveAutoReviewConfigForInit;
	const previousRegenerateMemoryReflection = regenerateMemoryReflectionForInit;
	if (overrides.createRepoGraphBuilderHook) {
		createRepoGraphBuilderHookForInit = overrides.createRepoGraphBuilderHook;
	}
	if (overrides.schedulePostResolutionTasks) {
		schedulePostResolutionTasksForInit = overrides.schedulePostResolutionTasks;
	}
	if (overrides.loadPluginConfigWithMetaAsync) {
		loadPluginConfigWithMetaAsyncForInit =
			overrides.loadPluginConfigWithMetaAsync;
	}
	if (overrides.loadSnapshot) {
		loadSnapshotForInit = overrides.loadSnapshot;
	}
	if (overrides.ensureSwarmGitExcluded) {
		ensureSwarmGitExcludedForInit = overrides.ensureSwarmGitExcluded;
	}
	if (overrides.resolveAutoReviewConfig) {
		resolveAutoReviewConfigForInit = overrides.resolveAutoReviewConfig;
	}
	if (overrides.regenerateMemoryReflection) {
		regenerateMemoryReflectionForInit = overrides.regenerateMemoryReflection;
	}
	return () => {
		createRepoGraphBuilderHookForInit = previousCreateRepoGraphBuilderHook;
		schedulePostResolutionTasksForInit = previousSchedulePostResolutionTasks;
		loadPluginConfigWithMetaAsyncForInit =
			previousLoadPluginConfigWithMetaAsync;
		loadSnapshotForInit = previousLoadSnapshot;
		ensureSwarmGitExcludedForInit = previousEnsureSwarmGitExcluded;
		resolveAutoReviewConfigForInit = previousResolveAutoReviewConfig;
		regenerateMemoryReflectionForInit = previousRegenerateMemoryReflection;
	};
}

export function schedulePostResolutionTasksForTest(
	tasks: readonly PostResolutionTask[],
): void {
	schedulePostResolutionTasks(tasks);
}

/**
 * #2789 test seam: the recovery readback is module-internal (no other
 * consumer), so this thin wrapper gives the unknown-preservation contract a
 * non-booting unit-test surface, mirroring `schedulePostResolutionTasksForTest`.
 */
export async function recoverPendingCostCorrectionForTest(
	directory: string,
	parentSessionId: string,
	childSessionId: string,
	pricing?: CostPricingConfig,
): Promise<PendingCostCorrection | null | undefined> {
	return recoverPendingCostCorrection(
		directory,
		parentSessionId,
		childSessionId,
		pricing,
	);
}

/**
 * Compute the effective set of tools eligible for line-based truncation.
 *
 * SUMMARIZER_EXEMPT_TOOL_NAMES is applied as an unconditional floor
 * subtraction against BOTH the default allowlist and any operator-configured
 * `tool_output.truncation_tools` override (finding R6). Line-truncating a
 * lane/retrieval tool's payload destroys the `output_ref` rows a caller needs
 * to recover the full content — the same unrecoverable-payload defect class
 * the summarizer/context-budget floor already guards against — so operator
 * config must never be able to reintroduce it via this separate rewriting
 * layer.
 */
export function computeEffectiveTruncatableTools(
	defaultTools: ReadonlySet<string>,
	configuredTools: readonly string[] | undefined,
): Set<string> {
	const effective =
		configuredTools && configuredTools.length > 0
			? new Set(configuredTools)
			: new Set(defaultTools);
	for (const exempt of SUMMARIZER_EXEMPT_TOOL_NAMES) {
		effective.delete(exempt);
	}
	return effective;
}

/**
 * Shared server-initialization wrapper (issue #3004 / ADR-0003): the startup
 * latency contract (#2670) brackets, the initialization core, and the
 * post-resolution task SCHEDULING all live here. Consumed by the v1
 * `server()` entrypoint and — dependency-injected — by the v2 `setup()`
 * entrypoint (src/host/v2/setup.ts), so a v2 host gets the identical
 * bounded-init behavior including the deferred-task drain (bundled-skill
 * sync, repo-graph, retention sweeps).
 */
let serverInitInvocations = 0;

const runServerInit = async (ctx: Parameters<Plugin>[0]) => {
	serverInitInvocations += 1;
	if (serverInitInvocations > 1) {
		log(
			'[opencode-swarm] WARNING: plugin initialization invoked more than once in this process; module-level swarm state is shared between invocations (dual host load?)',
		);
	}
	// Startup latency contract (#2670): server-interval origin. begin() also
	// opens the startup advisory window and resets per-boot contract state.
	beginStartupServerInterval();
	const postResolutionTasks: PostResolutionTask[] = [];
	const initFailureReleases: Array<() => void> = [];
	try {
		const hooks = await initializeOpenCodeSwarm(
			ctx,
			postResolutionTasks,
			initFailureReleases,
		);
		schedulePostResolutionTasksForInit(postResolutionTasks);
		// Contract emission happens after the queue is scheduled (so the
		// settle-interval origin precedes resolution) and before the manifest
		// is returned. Pure in-memory timing; no I/O, no new awaits.
		endStartupServerInterval();
		return hooks;
	} catch (err) {
		// No dispose handle will ever exist: release what init acquired.
		for (const release of initFailureReleases) release();
		// OpenCode's plugin loader silently drops plugins whose entry rejects,
		// leaving the user staring at "in plugins" with no commands/agents and no
		// visible error (issue #675). Surface init failures to stderr so the real
		// cause is visible, then re-throw so the host still observes the rejection.
		const stack =
			err instanceof Error ? (err.stack ?? err.message) : String(err);
		// Intentional FATAL surface: OpenCode's plugin loader silently drops a
		// plugin whose entry rejects, leaving the user with no commands/agents and
		// no visible error (issue #675). Raw stderr here is the one place it is
		// justified. biome-ignore added in PR5 of epic #1752 when noConsole was enabled.
		// biome-ignore lint/suspicious/noConsole: FATAL initialization failure — user must see this to debug plugin load issues (issue #675)
		console.error(
			'[opencode-swarm] FATAL: plugin initialization failed. Plugin will not be available.',
		);
		// biome-ignore lint/suspicious/noConsole: FATAL initialization failure — user must see this to debug plugin load issues (issue #675)
		console.error(stack);
		throw err;
	}
};

const OpenCodeSwarm: Plugin = async (ctx) => runServerInit(ctx);

const MAX_TRACKED_ASSISTANT_USAGE_EVENTS = 200;
const latestAssistantUsageBySession = new Map<string, unknown>();

type PendingCostCorrection = {
	recordId: string;
	identityFingerprint: string;
	parentSessionId: string;
	parentSessionDigest: string;
	agentName: string;
	taskId: string;
	model: string;
	gate?: string;
	retryIndex?: number;
	pricing?: CostPricingConfig;
	version: number;
	currentFields: DelegationCostFields;
};

const pendingCostCorrectionByChildSession = new Map<
	string,
	PendingCostCorrection
>();
const scheduledCostCorrectionRecoveryBySession = new Set<string>();

function trackPendingCostCorrection(
	childSessionId: string,
	pending: PendingCostCorrection,
): void {
	pendingCostCorrectionByChildSession.delete(childSessionId);
	pendingCostCorrectionByChildSession.set(childSessionId, pending);
	while (
		pendingCostCorrectionByChildSession.size >
		MAX_TRACKED_ASSISTANT_USAGE_EVENTS
	) {
		const oldest = pendingCostCorrectionByChildSession.keys().next().value;
		if (oldest === undefined) break;
		pendingCostCorrectionByChildSession.delete(oldest);
	}
}

function emitPendingCostCorrection(sessionId: string, raw: unknown): boolean {
	const pending = pendingCostCorrectionByChildSession.get(sessionId);
	if (!pending) return false;
	const fields = buildDelegationCostFields({
		raw,
		model: pending.model,
		gate: pending.gate,
		retry_index: pending.retryIndex,
		pricing: pending.pricing,
	});
	// A partial or unknown-currency late event is retained in the ordinary usage
	// cache, but cannot replace the initial snapshot.
	if (fields.evidence_status !== 'complete') return true;
	if (
		!isCostUpgrade(
			pending.currentFields.cost_evidence ?? [],
			fields.cost_evidence ?? [],
		)
	) {
		return true;
	}
	const nextVersion = pending.version + 1;
	emitTelemetry(
		'delegation_cost_correction' as Parameters<typeof emitTelemetry>[0],
		{
			sessionId: pending.parentSessionId,
			agentName: pending.agentName,
			taskId: pending.taskId,
			record_id: pending.recordId,
			identity_fingerprint: pending.identityFingerprint,
			parent_session_digest: pending.parentSessionDigest,
			version: nextVersion,
			...fields,
		},
	);
	pending.version = nextVersion;
	pending.currentFields = fields;
	return true;
}

async function recoverPendingCostCorrection(
	directory: string,
	parentSessionId: string,
	childSessionId: string,
	pricing?: CostPricingConfig,
): Promise<PendingCostCorrection | null | undefined> {
	const events = await readTelemetryEventsAsync(directory);
	const folded = foldTelemetryEvents(events);
	const parentSessionDigest = createHash('sha256')
		.update(`delegation-cost-parent-v1\0${parentSessionId}`)
		.digest('hex')
		.slice(0, 32);
	const childSessionDigest = createHash('sha256')
		.update(`delegation-cost-child-v1\0${childSessionId}`)
		.digest('hex')
		.slice(0, 32);
	const candidates = folded.events.filter(
		(event) =>
			event.event === 'delegation_end' &&
			event.parent_session_digest === parentSessionDigest &&
			event.cost_source !== 'reported' &&
			typeof event.record_id === 'string' &&
			typeof event.identity_fingerprint === 'string',
	);
	const exactCandidates = candidates.filter(
		(event) => event.child_session_digest === childSessionDigest,
	);
	const selectedCandidates =
		exactCandidates.length > 0 ? exactCandidates : candidates;
	// Zero candidates commonly means usage arrived before Task terminal; retain
	// the already-bounded usage cache and let the terminal path consume it.
	if (selectedCandidates.length === 0) return null;
	if (selectedCandidates.length !== 1) return undefined;
	const event = selectedCandidates[0];
	const effective = event;
	if (effective.cost_source === 'reported') return null;
	const currentFields = {
		// #2789: unknown-preserving readback — an axis the recorded event does
		// not hold stays null instead of being coerced to a fabricated 0.
		tokens_input:
			typeof effective.tokens_input === 'number'
				? effective.tokens_input
				: null,
		tokens_output:
			typeof effective.tokens_output === 'number'
				? effective.tokens_output
				: null,
		tokens_reasoning:
			typeof effective.tokens_reasoning === 'number'
				? effective.tokens_reasoning
				: null,
		tokens_cache:
			typeof effective.tokens_cache === 'number'
				? effective.tokens_cache
				: null,
		cost_usd:
			typeof effective.cost_usd === 'number' ? effective.cost_usd : null,
		cost_source:
			effective.cost_source === 'reported' ||
			effective.cost_source === 'estimated'
				? effective.cost_source
				: 'unavailable',
		cost_evidence: Array.isArray(effective.cost_evidence)
			? (effective.cost_evidence as DelegationCostFields['cost_evidence'])
			: undefined,
	} satisfies DelegationCostFields;
	return {
		recordId: event.record_id as string,
		identityFingerprint: event.identity_fingerprint as string,
		parentSessionId,
		parentSessionDigest,
		agentName:
			typeof event.agentName === 'string' ? event.agentName : 'unknown',
		taskId: typeof event.taskId === 'string' ? event.taskId : '',
		model: typeof event.model === 'string' ? event.model : 'unknown',
		gate: typeof event.gate === 'string' ? event.gate : undefined,
		retryIndex:
			typeof event.retry_index === 'number' ? event.retry_index : undefined,
		pricing,
		version: folded.versions[event.record_id as string] ?? 1,
		currentFields,
	};
}

function rememberAssistantUsageEvent(
	input: unknown,
): { sessionId: string; raw: unknown } | undefined {
	const event = isPlainRecord(input) ? input.event : undefined;
	if (!isPlainRecord(event)) return undefined;
	if (event.type === 'message.updated') {
		const properties = isPlainRecord(event.properties)
			? event.properties
			: undefined;
		const info = isPlainRecord(properties?.info) ? properties.info : undefined;
		if (info?.role === 'assistant') {
			rememberAssistantUsage(info.sessionID, info);
			return typeof info.sessionID === 'string'
				? { sessionId: info.sessionID, raw: info }
				: undefined;
		}
		return undefined;
	}
	if (event.type === 'message.part.updated') {
		const properties = isPlainRecord(event.properties)
			? event.properties
			: undefined;
		const part = isPlainRecord(properties?.part) ? properties.part : undefined;
		if (part?.type === 'step-finish') {
			// Native v2 steps are INDIVIDUAL durable model executions. Accumulate
			// by verified session and event ID; a last-step-wins Map.set loses
			// multi-step usage, and replay must not bill a step twice.
			if (part.swarmV2UsageStep === true) {
				const aggregate = ingestV2StepUsage(part);
				if (!aggregate) return undefined;
				rememberAssistantUsage(aggregate.sessionID, aggregate);
				return { sessionId: aggregate.sessionID, raw: aggregate };
			}
			rememberAssistantUsage(part.sessionID, part);
			return typeof part.sessionID === 'string'
				? { sessionId: part.sessionID, raw: part }
				: undefined;
		}
	}
	return undefined;
}

function rememberAssistantUsage(sessionID: unknown, raw: unknown): void {
	if (typeof sessionID !== 'string' || sessionID.trim() === '') return;
	latestAssistantUsageBySession.set(sessionID, raw);
	while (
		latestAssistantUsageBySession.size > MAX_TRACKED_ASSISTANT_USAGE_EVENTS
	) {
		const oldest = latestAssistantUsageBySession.keys().next().value;
		if (oldest === undefined) break;
		latestAssistantUsageBySession.delete(oldest);
	}
}

function consumeAssistantUsageForTask(
	_parentSessionID: string,
	taskOutput: unknown,
): unknown {
	// Provider usage belongs to the delegated child. Consuming the parent's most
	// recent assistant event can silently attribute the architect's own cost to
	// a Task result when both sessions have usage (#2043).
	const sessionIDs = collectSessionIDs(taskOutput);
	for (const sessionID of sessionIDs) {
		const usage = latestAssistantUsageBySession.get(sessionID);
		if (usage !== undefined) {
			latestAssistantUsageBySession.delete(sessionID);
			forgetV2StepUsage(sessionID);
			return usage;
		}
	}
	return undefined;
}

function collectSessionIDs(raw: unknown): string[] {
	const found: string[] = [];
	const seen = new Set<unknown>();
	const visit = (value: unknown, depth: number): void => {
		if (depth > 3 || !isPlainRecord(value) || seen.has(value)) return;
		seen.add(value);
		for (const key of ['sessionID', 'sessionId', 'session_id']) {
			const candidate = value[key];
			if (typeof candidate === 'string' && candidate.trim() !== '') {
				found.push(candidate);
			}
		}
		for (const key of [
			'metadata',
			'data',
			'info',
			'message',
			'response',
			'output',
		]) {
			visit(value[key], depth + 1);
		}
	};
	visit(raw, 0);
	return [...new Set(found)];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Return type intentionally inferred so the literal `{ name: ..., agent: ... }`
// does not trip excess-property checks against `Hooks`. The wrapper above is
// typed as `Plugin`, which validates the structural shape at the call site.
/**
 * Durable, bounded record of a bootstrap root redirect (#2679), written under
 * the OWNING project root's `.swarm/advisories/` (init-orphan-recovery
 * pattern) so the operator has a persistent, operator-understandable result
 * beyond the `/swarm diagnose` advisory. Best-effort: that advisory is
 * buffered before this write, so a write failure is swallowed.
 */
function writeBootstrapRootRedirectRecord(
	bootstrapRoot: string,
	openedDirectory: string,
): void {
	try {
		const advisoriesDir = path.join(bootstrapRoot, '.swarm', 'advisories');
		mkdirSync(advisoriesDir, { recursive: true });
		writeFileSync(
			path.join(advisoriesDir, 'bootstrap-root-redirect.json'),
			JSON.stringify({
				kind: 'bootstrap-root-redirect',
				opened_directory: openedDirectory,
				project_root: bootstrapRoot,
				note: 'Runtime state, project config, and telemetry for the opened workspace are owned by the project root.',
			}),
		);
	} catch {
		// bounded best-effort record; the /swarm diagnose advisory was buffered
	}
}

async function initializeOpenCodeSwarm(
	ctx: Parameters<Plugin>[0],
	postResolutionTasks: PostResolutionTask[],
	initFailureReleases: Array<() => void>,
) {
	// Issue #2236 RC3 item 3: the running plugin version was never logged at
	// startup, so a user hitting a stale-cache/behavior-mismatch issue had no
	// way to confirm which version was actually loaded (packageJson.version
	// previously only reached observability provenance and the throttled
	// staleness warning, never a plain startup line). `packageJson.version`
	// is already imported at module scope, so this is zero extra I/O and does
	// not touch AGENTS.md invariant 1.
	// Issue #3405: an UNCONDITIONAL stderr banner corrupts the bubbletea TUI
	// (the host renders plugin stderr as a full-width overlay — the #1249
	// class), so the banner rides the debug-gated logger and keeps a raw
	// stderr leg ONLY behind OPENCODE_SWARM_VERSION_BANNER=1 (headless/CLI
	// stale-cache diagnosis and spike load detection; literal kept verbatim).
	log(`[opencode-swarm] running v${packageJson.version}`);
	if (process.env.OPENCODE_SWARM_VERSION_BANNER === '1') {
		// biome-ignore lint/suspicious/noConsole: opt-in raw stderr version line (OPENCODE_SWARM_VERSION_BANNER=1) for headless/CLI stale-cache diagnosis (issues #2236, #3405)
		console.warn(`[opencode-swarm] running v${packageJson.version}`);
	}

	// Clear deferred warnings at the very start of the session, BEFORE any
	// init-path work that buffers advisories via advisoryWarn (config load,
	// ensureSwarmGitExcluded). The clear isolates the
	// new session from the PREVIOUS session's buffer; running it after config
	// load (the historical placement) would wipe the current session's
	// config-validation warnings before /swarm diagnose can surface them
	// (epic #1752 PR2 — config-load warnings now route through advisoryWarn,
	// not raw stderr, so the buffer is the only /swarm diagnose channel).
	// The config-advisory DEDUP state resets with the buffer so a config
	// problem fixed and later re-introduced warns again in the new session
	// instead of staying suppressed by a pre-fix signature (issue #2524
	// review PRR-007). O(1) — bounded, no init-path I/O.
	clearDeferredWarnings();
	resetConfigAdvisoryDedup();
	resetArchitectPromptBudgetAdvisories();
	resetSddSelectionAdvisories();

	// Project-root ownership (issue #2679): resolve ONCE, synchronously, before
	// any init-path consumer touches a directory. This applies the same boundary
	// policy as the write-time sinks (`assertProjectRoot`) to the bootstrap
	// boundary, so an ordinary child directory of a project root that already
	// owns `.swarm/` state can no longer receive a second runtime-state tree.
	// Bounded (invariant 1): one realpath + at most MAX_PROJECT_ROOT_DEPTH (20)
	// ancestor `.swarm` probes, with the indicator list consulted only for an
	// ancestor that has `.swarm`; a directory with a direct `.git`/`.opencode`
	// marker short-circuits after 1-2 lstat probes. No subprocess — comparable
	// to the `hasManifestAncestor` walk already on this path.
	const rootDecision = resolveProjectRootDecision(ctx.directory);
	// Project surface (all `.swarm` state + `.opencode` project config/agent
	// overrides) anchors at the bootstrap root; the opened workspace surface
	// (git diffs, file authority, language-backend probes) keeps ctx.directory.
	const bootstrapRoot =
		rootDecision.kind === 'redirect' ? rootDecision.owningRoot : ctx.directory;
	const bootstrapStateWritesEnabled = rootDecision.kind !== 'fail-closed';

	// PARALLEL INIT I/O (issue #1782 / repro-704 T1 Windows failures).
	//
	// Three independent bounded reads used to be awaited SEQUENTIALLY here:
	//   (1) loadPluginConfigWithMetaAsync — reads `.opencode/` config
	//   (2) loadSnapshot                  — reads `.swarm/session-snapshot.json`
	//   (3) ensureSwarmGitExcluded       — runs `git rev-parse` + writes `.git/info/exclude`
	//
	// Verified independent (cross-checked by two independent plan-critic rounds):
	//   - loadSnapshot has NO `config` import (`src/session/snapshot-reader.ts`
	//     imports only fs, state, hooks/utils, bun-compat, logger).
	//   - loadPluginConfigWithMetaAsync does only `stat`+`readFile`+pure
	//     computation; writes nothing other `init` steps read.
	//   - ensureSwarmGitExcluded's `quiet` option is currently void-discarded
	//     (`src/utils/gitignore-warning.ts`), so passing `{ quiet: false }`
	//     is behavior-identical to the prior `{ quiet: config.quiet }`.
	//   - `_swarmGitExcludedChecked` deduplication is sync check-and-set before
	//     any `await`, so parallel invocation cannot double-spawn git.
	//
	// On cold Windows CI runners with AV/indexing, each step can take 100–500ms;
	// the prior sequential shape summed them, easily exceeding the 400ms
	// repro-704 T1 deadline. Parallelizing drops the floor to `max()` of the
	// three. Snapshot and Git hygiene are additionally skipped when a bounded
	// filesystem preflight proves there is no `.swarm/` state or Git boundary;
	// those operations cannot produce useful work in a source-only workspace.
	// Promise.all preserves the in-source ordering contract at `src/index.ts`
	// (the `.swarm/` writes below run only after all scheduled reads resolve, so
	// `ensureSwarmGitExcluded` still completes before any `.swarm/` artifact is
	// created).
	const __initIoStart = performance.now();
	const configLoadP = withTimeout(
		loadPluginConfigWithMetaAsyncForInit(bootstrapRoot),
		LOAD_PLUGIN_CONFIG_TIMEOUT_MS,
		new Error(
			`loadPluginConfigWithMetaAsync exceeded ${LOAD_PLUGIN_CONFIG_TIMEOUT_MS}ms budget; continuing with safe-default config`,
		),
	).catch((err: unknown) => {
		const msg = err instanceof Error ? err.message : String(err);
		log('loadPluginConfig timed out or failed (non-fatal)', { error: msg });
		// advisoryWarn (not debug log) so `/swarm diagnose` surfaces this: on
		// this path the user's agents/models/guardrails/full_auto settings are
		// silently ignored for the entire session. The safe-default shape
		// matches what the loader itself returns when no config file exists.
		advisoryWarn(
			`[opencode-swarm] Config load exceeded ${LOAD_PLUGIN_CONFIG_TIMEOUT_MS}ms budget; running with default configuration for this session.`,
		);
		return getSafeDefaultConfigLoadResult();
	});
	const snapshotP =
		bootstrapStateWritesEnabled && hasSwarmState(bootstrapRoot)
			? withTimeout(
					loadSnapshotForInit(bootstrapRoot),
					5_000,
					new Error(
						'loadSnapshot exceeded 5s budget; continuing without snapshot rehydration',
					),
				).catch((err: unknown) => {
					const msg = err instanceof Error ? err.message : String(err);
					log('loadSnapshot timed out or failed (non-fatal)', { error: msg });
				})
			: Promise.resolve();
	const gitExcludeP =
		bootstrapStateWritesEnabled && hasGitMarkerAncestor(bootstrapRoot)
			? withTimeout(
					// `quiet` defaults to false; the option is currently void-discarded in
					// `ensureSwarmGitExcluded` (src/utils/gitignore-warning.ts), so
					// dropping `{ quiet: config.quiet }` is behavior-identical AND lets us
					// parallelize without waiting on the config read.
					ensureSwarmGitExcludedForInit(bootstrapRoot),
					ENSURE_SWARM_GIT_EXCLUDED_OUTER_TIMEOUT_MS,
					new Error(
						`ensureSwarmGitExcluded exceeded ${ENSURE_SWARM_GIT_EXCLUDED_OUTER_TIMEOUT_MS}ms budget; continuing without git-hygiene check`,
					),
				).catch((err: unknown) => {
					const msg = err instanceof Error ? err.message : String(err);
					log('ensureSwarmGitExcluded timed out or failed (non-fatal)', {
						error: msg,
					});
				})
			: Promise.resolve();
	// Phase 4b: resolve language-agnostic project context in parallel with the
	// other independent init reads. Starting the lazy backend import here keeps
	// its cold-module cost off the tail of the critical path while preserving the
	// existing requirement that prompt construction waits for the result. A
	// source-only workspace has no possible backend context, so skip the heavy
	// language-backend graph entirely after the cheap bounded ancestor preflight.
	const projectContextP = hasManifestAncestor(ctx.directory)
		? (() => {
				const timeoutError = new Error(
					'language-backend detection exceeded 300ms; ' +
						'continuing with unresolved sentinels',
				);
				return withTimeoutSignal(
					async (signal) => {
						const mod = await import('./agents/project-context');
						return mod.buildProjectContext(ctx.directory, signal);
					},
					300, // LANG_BACKEND_DETECTION_TIMEOUT_MS — see project-context.ts
					timeoutError,
				).catch((err: unknown) => {
					const msg = err instanceof Error ? err.message : String(err);
					log('language-backend detection timed out or failed (non-fatal)', {
						error: msg,
					});
					return null;
				});
			})()
		: Promise.resolve(null);
	await Promise.all([configLoadP, snapshotP, gitExcludeP, projectContextP]);
	const { config, loadedFromFile, backgroundSubagentsOmitted } =
		await configLoadP;
	// One effective flag for the legacy gate and all its completion consumers.
	// A native 2.3 host always schedules its subagents asynchronously.
	const rawSubagentDialect = (ctx as { subagentDialect?: unknown })
		.subagentDialect;
	const subagentDialect: 'native-2.3' | 'legacy' =
		rawSubagentDialect === 'native-2.3' ? 'native-2.3' : 'legacy';
	// Issue #4234 (A1): an OpenCode v2 host from 2.4 on returns subagent
	// results asynchronously through the legacy dialect, so an omitted flag
	// defaults tracking on there too. An explicit false always wins.
	const v2AsyncSubagentResultHost =
		(ctx as { v2AsyncSubagentResultHost?: unknown })
			.v2AsyncSubagentResultHost === true;
	const backgroundSubagentsEnabled =
		config.hooks?.background_subagents === true ||
		(backgroundSubagentsOmitted === true &&
			(subagentDialect === 'native-2.3' || v2AsyncSubagentResultHost));
	// Issue #4233 (ASK-5): the v2 adapter always sets a dialect; only the
	// pure-v1 entry omits it. The foreground infra exemption is v1-only.
	const hostIsV2 = rawSubagentDialect !== undefined;
	if (rootDecision.kind === 'redirect') {
		// Actionable, bounded parent-root hint (AC1), delivered WITHOUT a raw
		// stderr leg: a plugin console.warn renders as a full-width overlay
		// over the bubbletea TUI (#1249 class), so the operator-visible
		// channels are the double-buffered advisory surfaces — /swarm diagnose
		// (addDeferredWarning) and the debug log (advisoryWarn) — plus the
		// durable bootstrap record below (#3405).
		const redirectHint = `[opencode-swarm] project-root ownership: "${ctx.directory}" is an ordinary subdirectory — runtime state, project config, and telemetry for this workspace are owned by the project root "${bootstrapRoot}". Open the project root (or add a .git/.opencode marker in "${ctx.directory}") to make this directory independent.`;
		// UNCONDITIONAL (not quiet-gated): a boot whose state silently lands
		// under a different root is a containment signal the operator must
		// see once per boot in /swarm diagnose even with `quiet: true`.
		addDeferredWarning(redirectHint);
		advisoryWarn(redirectHint);
		writeBootstrapRootRedirectRecord(bootstrapRoot, ctx.directory);
	} else if (rootDecision.kind === 'fail-closed') {
		// Same #3405 shape: buffered advisory channels only, no raw stderr
		// leg. The hint tells the operator state writes are disabled for this
		// boot (#2679) through /swarm diagnose and the debug log.
		const failClosedHint = `[opencode-swarm] project-root ownership: cannot verify "${ctx.directory}" (${rootDecision.reason}) — runtime state is disabled for this session. Reopen the project from its verified root.`;
		addDeferredWarning(failClosedHint);
		advisoryWarn(failClosedHint);
	}
	log(
		`init-path I/O completed in ${(performance.now() - __initIoStart).toFixed(1)}ms (parallel: config+snapshot+git-exclude)`,
	);

	// Register the git-executable resolver override once per init (issue
	// #2236 hardening, F4). `setGitBinaryOverride` is a plain sync object
	// assignment — no I/O, no probe — so this cannot regress the init
	// budget. The env var `OPENCODE_SWARM_GIT_BINARY` always wins over this
	// config value at resolution time (src/utils/git-executable.ts).
	//
	// SECURITY (CWE-427): `config.git?.binary` is safe to pass straight
	// through because the loader has already stripped any PROJECT-supplied
	// value — `git.binary` is honored only from the user-level config and the
	// env var, since a repo can commit both a config naming a shim and the
	// shim itself (`enforceGitBinaryProvenance`, src/config/loader.ts).
	setGitBinaryOverride(config.git?.binary);

	// Full-auto mode validation: critic model must differ from architect model
	if (config.full_auto?.enabled === true) {
		// Resolve critic model (full_auto.critic_model override takes precedence,
		// then config.agents.critic.model, then DEFAULT_MODELS.critic)
		const criticModel =
			config.full_auto.critic_model ??
			config.agents?.critic?.model ??
			DEFAULT_MODELS.critic;

		// Resolve architect model (config.agents.architect.model takes precedence,
		// then DEFAULT_MODELS.default)
		const architectModel =
			config.agents?.architect?.model ?? DEFAULT_MODELS.default;

		if (criticModel === architectModel) {
			const warning =
				'[opencode-swarm] Full-auto mode warning: critic model matches architect model. Model validation is advisory-only; full-auto remains enabled. (Runtime architect model is determined by the orchestrator)';
			if (!config.quiet) {
				// biome-ignore lint/suspicious/noConsole: Full-auto mode warning — user must see when critic/architect models match
				console.warn(warning);
			} else {
				addDeferredWarning(warning);
			}
		}
	}

	// Warn once about agents with custom models but no fallback_models configured.
	// Collect all violating agents across top-level agents and all swarms, then
	// emit a single consolidated message so the TUI is not spammed per-agent.
	// Note: fallback_models:[] is treated as "no fallback" — an empty array provides
	// no runtime protection (resolveFallbackModel returns null for length === 0).
	{
		const noFallback: string[] = [];
		const hasNoFallback = (cfg: {
			model?: string;
			fallback_models?: string[];
		}) =>
			cfg.model && (!cfg.fallback_models || cfg.fallback_models.length === 0);

		if (config.agents) {
			for (const [name, cfg] of Object.entries(config.agents)) {
				if (hasNoFallback(cfg)) noFallback.push(`${name}(${cfg.model})`);
			}
		}
		if (config.swarms) {
			for (const [swarmId, swarm] of Object.entries(config.swarms)) {
				if (swarm.agents) {
					for (const [name, cfg] of Object.entries(swarm.agents)) {
						if (hasNoFallback(cfg))
							noFallback.push(`${swarmId}/${name}(${cfg.model})`);
					}
				}
			}
		}
		if (noFallback.length > 0) {
			const msg =
				`[opencode-swarm] WARNING: ${noFallback.length} agent(s) use a custom model without fallback_models: ` +
				noFallback.join(', ') +
				'. Add "fallback_models": ["model-a"] to each agent config for reliability.';
			if (!config.quiet) {
				// biome-ignore lint/suspicious/noConsole: User-facing warning about missing fallback_models — must reach user even when config.quiet=false
				console.warn(msg);
			} else {
				addDeferredWarning(msg);
			}
		}
	}

	// Track whether full-auto mode is enabled in config
	swarmState.fullAutoEnabledInConfig = config.full_auto?.enabled === true;

	// Store SDK client for curator LLM delegation
	swarmState.opencodeClient = ctx.client;

	// `loadSnapshot` was awaited in the parallel block above. Its comment
	// (preserved here for context): bounded with a 5s timeout (issue #704);
	// read-only, so timing out is safe — it only affects rehydration, not
	// durable state. A slow filesystem (network home, iCloud-backed mount)
	// must never block the plugin host's `await server(...)` indefinitely.

	// Observability provenance/lineage (issue #2029) must be established BEFORE
	// `initTelemetry`, so no `emit()` can produce an observation with empty
	// lineage. `initObservability` performs zero I/O — it only hashes strings
	// already in memory — so it adds no measurable cost to the bounded init path
	// (AGENTS.md invariant 1) and it never throws (AGENTS.md invariant 1
	// "fail-open"): plugin registration resolves even if it fails.
	//
	// `gitSha` and `configHash` are deliberately absent, i.e. explicitly UNKNOWN
	// rather than zero (issue #2029 item 4). Init already shells out to git via
	// `ensureSwarmGitExcluded`, but only for `rev-parse --show-toplevel` and
	// `--git-path info/exclude`; neither yields a HEAD SHA, and adding a third
	// init-path subprocess to obtain one is exactly what invariant 1 forbids.
	// Populating it is #2047's call, off the init path.
	initObservability({
		directory: bootstrapRoot,
		provenance: {
			pluginVersion: packageJson.version,
			// Detected via `process.versions`, never a `Bun` global reference —
			// AGENTS.md invariant 2 confines `Bun.*` to src/utils/bun-compat.ts,
			// and this module must stay Node-ESM-loadable.
			runtime: process.versions.bun === undefined ? 'node' : 'bun',
			runtimeVersion: process.versions.bun ?? process.versions.node,
			os: process.platform,
			arch: process.arch,
		},
	});

	// Construct the repo-graph hook before any other side-task, but register its
	// scan with the wrapper-owned post-resolution queue. Issue #704: the
	// previous code invoked `repoGraphHook.init()` inline; because async
	// function bodies execute synchronously up to the first `await`, the
	// inline call blocked the event loop on the recursive workspace scan.
	// The fix is twofold: (a) `init()` itself yields before doing any work
	// and uses an async chunked walker; (b) the wrapper starts it from an
	// unref'd timer only after `initializeOpenCodeSwarm` resolves, with a 30s
	// watchdog around the detached scan.
	// Ensure .swarm/ exists before repo graph init tries to save the first graph.
	// #2482: register the SQLite observability sink FIRST so the very first
	// emitted event is captured. Registration is O(1) (one listener push),
	// never opens the DB, and never throws — safe on the init path.
	const instanceExitCleanupToken = `${bootstrapRoot}#${++instanceExitCleanupCounter}`;
	if (bootstrapStateWritesEnabled) {
		registerObservabilityEventSink(bootstrapRoot, instanceExitCleanupToken);
		initTelemetry(bootstrapRoot, instanceExitCleanupToken);
	}
	startHeartbeatTracking(instanceExitCleanupToken);
	// Everything acquired above (and by the OTLP registration below) is owned by
	// this instance's token; dispose and a failed init release it the same way.
	const releaseInstanceObservability = (): void => {
		const steps: Array<[string, () => void]> = [
			['OTLP exporter', () => disposeOtlpExporter(instanceExitCleanupToken)],
			[
				'observability sink',
				() => disposeObservabilityEventSink(instanceExitCleanupToken),
			],
			[
				'telemetry stream',
				() =>
					closeTelemetryForDirectory(bootstrapRoot, instanceExitCleanupToken),
			],
			[
				'heartbeat tracking',
				() => stopHeartbeatTracking(instanceExitCleanupToken),
			],
		];
		for (const [name, step] of steps) {
			try {
				step();
			} catch (err) {
				log(`dispose ${name} failed (non-fatal)`, {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	};
	initFailureReleases.push(releaseInstanceObservability);

	// #2485: opt-in remote OTLP/OpenInference export. Registration is O(1)
	// (one listener push + one unref'd interval), never throws, and its only
	// I/O is one small state read, gated on enabled — safe on the init path
	// (invariant 1). With the default config (exporter off), the kill switch
	// set, or an invalid endpoint, NOTHING is registered and no
	// `.swarm/otlp-export/` directory is created.
	const otlpExportConfig = config.observability?.export;
	if (otlpExportConfig !== undefined && bootstrapStateWritesEnabled) {
		registerOtlpExporter(
			bootstrapRoot,
			otlpExportConfig,
			instanceExitCleanupToken,
		);
		if (isOtlpExporterActive()) {
			postResolutionTasks.push(() => {
				// Post-resolution first flush (spool replay after restart).
				// Fire-and-forget by design — the queue retains nothing; the
				// flush is bounded internally and the interval owns ongoing
				// work. `flushOtlpExporterForTesting` is the drain-now entry
				// point (single-flight, bounded iterations), used here and by
				// checks/tests alike.
				void flushOtlpExporterForTesting(bootstrapRoot).catch(() => {
					/* fail-open: the interval retries */
				});
			});
		}
	}

	const repoGraphConfig = RepoGraphConfigSchema.parse(config.repo_graph ?? {});
	const repoGraphHookFactory = createRepoGraphBuilderHookForInit;
	const repoGraphHook =
		repoGraphConfig.enabled && bootstrapStateWritesEnabled
			? repoGraphHookFactory(bootstrapRoot, undefined, {
					enabled: true,
					initRefresh: repoGraphConfig.init_refresh,
					refreshCap: repoGraphConfig.refresh_cap,
					walkBudgetMs: repoGraphConfig.walk_budget_ms,
					maxFiles: repoGraphConfig.max_files,
					excludeDirs: repoGraphConfig.exclude_dirs,
				})
			: null;
	let repoGraphInitPromise: Promise<void> | undefined;
	if (repoGraphHook) {
		postResolutionTasks.push(() => {
			const watchdog = setTimeout(() => {
				log(
					'[repo-graph] init exceeded 30s budget; scan will continue but is overdue',
				);
			}, 30_000);
			if (typeof (watchdog as { unref?: () => void }).unref === 'function') {
				(watchdog as { unref: () => void }).unref();
			}
			repoGraphInitPromise = repoGraphHook
				.init()
				.catch(() => {
					/* logged inside init */
				})
				.finally(() => clearTimeout(watchdog));
		});
	}

	// Issue #2481: SQLite first-open, legacy snapshot import, and canonical
	// rehydration are intentionally post-resolution. The readiness registry in
	// snapshot-coordination-init retains the underlying promise; this detached
	// scheduler is only the trigger and is never treated as the owner.
	postResolutionTasks.push(function snapshotCoordinationPostResolutionTask() {
		if (!bootstrapStateWritesEnabled) return Promise.resolve();
		return startSnapshotCoordinationInitialization(bootstrapRoot);
	});

	// Issue #2271 bug 4 / issue #2680: model-resolution preflight runs OFF the
	// resolution path (it makes an HTTP call to the host's provider catalog —
	// exactly the class of work invariant 1 keeps out of `server()` awaits).
	// Pushed AFTER the repo-graph task: tests and tooling index the
	// post-resolution queue, and the #704 ordering contract invokes
	// scheduledTasks[0] as the repo-graph scan. Fail-open by construction:
	// catalog errors surface nothing, and only a POSITIVE unresolved (or
	// missing-selection) detection warns. Issue #2680: the run validates the
	// FINAL effective selection of every ENABLED legacy and prefixed
	// multi-swarm role (the live generated-name registry, populated by
	// createAgents before server() resolves, with a config-only enumeration
	// fallback); primary roles are host-controlled and stay silent, and
	// disabled/optional roles are never collected, so no consumer-default
	// warning noise is produced.
	postResolutionTasks.push(() => {
		void runModelPreflight(config, swarmState.opencodeClient, {
			generatedAgentNames: swarmState.generatedAgentNames,
		})
			.then((result) => {
				const msg = formatModelPreflightWarning(result);
				if (!msg) return;
				if (!config.quiet) {
					// biome-ignore lint/suspicious/noConsole: user-facing operational warning — must be visible even outside debug mode
					console.warn(msg);
				} else {
					addDeferredWarning(msg);
				}
				for (const resolution of result.resolutions) {
					if (
						resolution.status === 'unresolved' ||
						resolution.status === 'missing-selection'
					) {
						telemetry.modelUnresolved(
							resolution.agent,
							resolution.model || '(no final selection)',
							resolution.detail ?? 'does not resolve',
						);
					}
				}
			})
			.catch(() => {
				/* fail-open: preflight must never surface as an error */
			});
	});

	// `ensureSwarmGitExcluded` was awaited in the parallel block above. Its
	// comment (preserved here for context): protects .swarm/ from Git before
	// any write; uses git CLI so worktrees and submodules (where .git is a
	// file, not a directory) are handled correctly. HARD-BOUNDED via
	// withTimeout because the OpenCode plugin host silently drops a plugin
	// whose entry never resolves (issue #704). Promise.all above guarantees
	// the exclude write completes before any `.swarm/` artifact is created
	// below — matching the in-source ordering contract.

	// FR-103: Startup orphan recovery — reclaim orphaned worktrees and branches
	// from crashed sessions. At plugin init no sessions are active yet, so
	// runInitOrphanRecovery with an empty activeSessionIds array will remove
	// ALL swarm-lane branches (orphans). git worktree prune cleans up stale
	// worktree metadata. Results are written to .swarm/advisories/ so the
	// architect sees any state-unreadable conditions on their NEXT TURN.
	//
	// DEFERRED via the wrapper-owned post-resolution queue (NOT awaited on the
	// server()-resolution path) per Invariant 1 / Issue #704.
	// Fails open so plugin init is never blocked. The companion hook
	// createInitOrphanRecoveryAdvisoryHook surfaces results to the architect
	// on their first turn after plugin init.
	postResolutionTasks.push(() => {
		if (bootstrapStateWritesEnabled)
			void runInitOrphanRecovery(bootstrapRoot).catch((err: unknown) => {
				const msg = err instanceof Error ? err.message : String(err);
				log('initOrphanRecovery failed (non-fatal)', { error: msg });
			});
	});

	// Issue #2041 — one bounded, fail-open PRM trajectory/replay cleanup pass.
	// The lazy trigger inside the PRM hook only fires for sessions that go
	// delegation-active; a project that never delegates would otherwise never
	// reap idle trajectory files. This pass rides the wrapper-owned
	// post-resolution queue (never the server()-resolution path) and fails
	// open. Bound honesty (maintainer review #2395): withTimeout bounds only
	// how long the SCHEDULER waits before giving up on the awaited promise —
	// the fire-and-forget sweep itself is bounded by the sweeper's own
	// maxDeletionsPerRun/maxFilesPerDir caps, not by the timeout. The lazy
	// per-session trigger and every subsequent plugin load remain as backstops.
	postResolutionTasks.push(function trajectoryCleanupPostInitTask() {
		return withTimeout(
			bootstrapStateWritesEnabled
				? cleanupOldTrajectoryFiles(bootstrapRoot)
				: Promise.resolve(),
			TRAJECTORY_CLEANUP_INIT_TIMEOUT_MS,
			new Error(
				`trajectory cleanup exceeded ${TRAJECTORY_CLEANUP_INIT_TIMEOUT_MS}ms post-init budget; continuing without it (lazy per-session cleanup remains a backstop)`,
			),
		)
			.catch((err: unknown) => {
				const msg = err instanceof Error ? err.message : String(err);
				log('post-init trajectory cleanup timed out or failed (non-fatal)', {
					error: msg,
				});
			})
			.then(() => undefined);
	});

	// Issue #2483 — one bounded, fail-open retention sweep pass over the
	// residual keyspace families under `.swarm/`. `/swarm close` sweeps at
	// close time, but a project that never closes would otherwise keep every
	// residual family forever, so plugin load schedules exactly one pass. It
	// rides the wrapper-owned post-resolution queue (never the
	// server()-resolution path — Invariant 1) and fails open; the timeout
	// bounds the scheduler's wait, not the sweep's per-family deletion caps.
	postResolutionTasks.push(function retentionSweepPostInitTask() {
		if (!bootstrapStateWritesEnabled) return Promise.resolve();
		const retentionConfig = (config as Record<string, unknown> | undefined)
			?.retention as { enabled?: unknown; dry_run?: unknown } | undefined;
		const retentionSummaries = (config as Record<string, unknown> | undefined)
			?.summaries as { retention_days?: unknown } | undefined;
		const retentionDaysValue = retentionSummaries?.retention_days;
		// Review FB-10: when the outer budget expires, flip the sweep's
		// cooperative stop token so the in-flight pass abandons the remaining
		// families instead of finishing them after the awaiter moved on.
		let sweepCancelled = false;
		return withTimeout(
			runRetentionSweep(bootstrapRoot, {
				enabled: retentionConfig?.enabled !== false,
				dryRun: retentionConfig?.dry_run === true,
				summariesRetentionDays:
					typeof retentionDaysValue === 'number' && retentionDaysValue >= 1
						? retentionDaysValue
						: undefined,
				shouldContinue: () => !sweepCancelled,
			}),
			RETENTION_SWEEP_INIT_TIMEOUT_MS,
			new Error(
				`retention sweep exceeded ${RETENTION_SWEEP_INIT_TIMEOUT_MS}ms post-init budget; continuing without it (close-time sweeps remain a backstop)`,
			),
		)
			.catch((err: unknown) => {
				sweepCancelled = true;
				const msg = err instanceof Error ? err.message : String(err);
				log('post-init retention sweep timed out or failed (non-fatal)', {
					error: msg,
				});
			})
			.then(() => undefined);
	});

	// Issue #2104 — maintenance point P5: one deferred, time-bounded,
	// non-fatal background maintenance pass after plugin registration. It only
	// runs when the effective host configuration enables background tracking.
	// Like the bundled-skill sync, it lives on the wrapper-owned post-resolution
	// queue — never on the server()-resolution path — and is hard-bounded by
	// withTimeout; on timeout/error it fails open (other maintenance points
	// remain as backstops).
	if (backgroundSubagentsEnabled) {
		postResolutionTasks.push(function backgroundMaintenancePostInitTask() {
			if (!bootstrapStateWritesEnabled) return Promise.resolve();
			// Returned (not `void`ed) so the task is awaitable like
			// regenerateMemoryReflectionTask — tests and any future awaiter of
			// the post-resolution queue can observe completion. The scheduler
			// already treats tasks as void | Promise<void>.
			return withTimeout(
				import('./background/post-init-maintenance.js')
					.then((m) =>
						m.runPostInitMaintenance(bootstrapRoot, {
							lockTimeoutMs: 5_000,
							reason: 'post-init',
							onLegacyCoderSettlementReconciled:
								backgroundCompletionObserver.reconcilePending,
							onLegacyCoderSettlementAdvisoryReplaced:
								backgroundCompletionObserver.notifyLegacyCoderSettlementAdvisoryReplaced,
							onPendingCompletion: applyParkedPendingCompletion,
						}),
					)
					.then(() =>
						// r15 audit repair (P3): recover context-map task-release
						// promotions lost to a best-effort promotion failure at
						// update_task_status. Idempotent, config-gated, fail-closed
						// on QA proof; best-effort like the maintenance above.
						import('./context-map/post-agent-update.js').then((m) =>
							m.reconcileContextMapTaskReleases(bootstrapRoot),
						),
					),
				BACKGROUND_MAINTENANCE_INIT_TIMEOUT_MS,
				new Error(
					`background maintenance exceeded ${BACKGROUND_MAINTENANCE_INIT_TIMEOUT_MS}ms post-init budget; continuing without it (other maintenance points remain)`,
				),
			)
				.catch((err: unknown) => {
					const msg = err instanceof Error ? err.message : String(err);
					log(
						'post-init background maintenance timed out or failed (non-fatal)',
						{
							error: msg,
						},
					);
				})
				.then(() => undefined);
		});
	}

	// Side tasks are small and scoped to `<bootstrapRoot>/.swarm/`
	// or `<bootstrapRoot>/.opencode/`, so none risks a home-tree scan.
	if (bootstrapStateWritesEnabled) {
		writeSwarmConfigExampleIfNew(bootstrapRoot);
	}
	// Materialize the bundled architect MODE skills into the project so the
	// architect's first auto-entered mode (e.g. SPECIFY on a fresh project) can
	// load its `.swarm/bundled-skills/<mode>/SKILL.md` without first running a /swarm
	// command and restarting the session. Previously these were synced ONLY as a
	// side effect of a subset of /swarm commands (commands/registry.ts), so a
	// brand-new project's architect hit missing skill files on turn one and a
	// weaker model would hallucinate the workflow instead of executing it.
	//
	// DEFERRED via the wrapper-owned post-resolution queue (NOT awaited on the
	// server()-resolution path) per Invariant 1 / Issue #704. The
	// sync touches the bounded bundled-skill inventory; awaiting it inline added cold-FS
	// latency that pushed server() past the 400ms repro-704 T1 deadline on
	// Windows. Deferring keeps server() fast: the sync starts from the wrapper's
	// post-resolution timer and runs in the background. The architect normally
	// cannot read a SKILL.md until a later tool turn, and command-path sync remains
	// a backstop if that practical timing assumption does not hold. It is
	// still HARD-BOUNDED + fail-open: the async variant yields between files so
	// withTimeout can bound it; content-equality-checked,
	// atomic-overwrite-with-rollback, symlink-guarded, byte/file-bounded. On timeout/error we
	// fail open — the command-path sync remains as a backstop.
	//
	// #3364: PRE-REGISTER the deferred materialization handle at ENQUEUE time so
	// the first-turn gate can join it even if the first chat transform arrives
	// before the post-resolution task fires. Cost: one bounded SYNCHRONOUS
	// realpath (canonicalRootKeyFresh, the same helper the sync itself uses at
	// run time) plus one map write — no AWAITED I/O, init-path safe. The call
	// is count-bounded, not time-bounded by construction (the path is warm —
	// init already canonicalized it); repro-704 measured green with the call
	// present (T1 160.9 ms vs the 400 ms deadline), and the init contract
	// stays pinned by tests/unit/index-startup-contract-outcomes-2670.test.ts
	// plus the CI repro-704 smoke leg.
	if (bootstrapStateWritesEnabled) {
		if (
			registerDeferredBundledSkillsSync(bootstrapRoot) ===
			'registration-refused'
		) {
			// A-3: the all-pending cap refused this root's handle — the gate
			// degrades to 'not-started' (command-path backstop ordering).
			// Practically unreachable (one root per plugin process); logged so
			// a future multi-root regression is visible in diagnostics.
			log('bundled-skills materialization registration refused (cap)', {
				projectRoot: bootstrapRoot,
			});
		}
	}
	postResolutionTasks.push(() => {
		if (!bootstrapStateWritesEnabled) return;
		void withTimeout(
			syncBundledProjectSkillsIfMissingAsync(
				bootstrapRoot,
				PACKAGE_ROOT,
				config.quiet,
			),
			SYNC_BUNDLED_SKILLS_TIMEOUT_MS,
			new Error(
				`syncBundledProjectSkillsIfMissingAsync exceeded ${SYNC_BUNDLED_SKILLS_TIMEOUT_MS}ms budget; continuing without skill materialization (command-path sync remains a backstop)`,
			),
		).catch((err: unknown) => {
			const msg = err instanceof Error ? err.message : String(err);
			log('bundled skill materialization timed out or failed (non-fatal)', {
				error: msg,
			});
			// #3364: if the sync never ADOPTED the scheduled entry (it threw
			// before starting), settle it failed so the gate cannot wait on a
			// handle whose work will never run. No-op once adopted — after
			// adoption only the sync promise itself settles the entry (the 2 s
			// outer await timeout above is a race, never a cancellation).
			failScheduledBundledSkillsSync(bootstrapRoot);
		});
	});
	// Background staleness check against npm. Detached, never blocks init,
	// throttled to 24h on disk. See services/version-check.ts (issue #675).
	if (config.version_check !== false) {
		postResolutionTasks.push(() => {
			scheduleVersionCheck(packageJson.version, (msg) => {
				if (config.quiet) {
					addDeferredWarning(msg);
				} else {
					// biome-ignore lint/suspicious/noConsole: Version check warning — must surface to user when not quiet
					console.warn(msg);
				}
			});
		});
	}
	// `projectContextP` was started alongside config/snapshot/git I/O above and
	// is already settled before prompt construction. The bounded, fail-open
	// result supplies `null` when backend detection is unavailable; prompts then
	// retain their unresolved sentinels for the architect's DISCOVER mode.
	const projectContext = await projectContextP;

	let autoReviewConfig: AutoReviewConfig;
	try {
		// #2504: the resolved preset rides the release context so a conservative
		// config keeps the pre-flip default even if the parsed section somehow
		// reached here without the loader's base-layer materialization.
		autoReviewConfig = resolveAutoReviewConfigForInit(
			config.auto_review ?? {},
			{
				preset: config.preset,
			},
		);
	} catch (error) {
		addDeferredWarning(
			`[swarm] Invalid auto_review configuration; auto-review is disabled until corrected: ${error instanceof Error ? error.message : String(error)}`,
		);
		autoReviewConfig = resolveAutoReviewConfigForInit({ enabled: false });
	}
	// Agent prompts must use the same release-aware resolution as runtime hooks.
	// In particular, a future approved v8 default must not leave the reviewer on
	// the legacy output contract merely because `auto_review` was omitted.
	const configWithResolvedAutoReview = {
		...config,
		auto_review: autoReviewConfig,
	};
	const agents = getAgentConfigs(
		configWithResolvedAutoReview,
		bootstrapRoot,
		undefined,
		projectContext ?? undefined,
	);
	// Issue #4129: explicit `agents.*.model` pins for the generated agent names.
	// The shared table above strips primary models (a v1-host rule), so the v2
	// registration path cannot recover a pinned primary from it; this map is the
	// channel that carries the pins to `ctx.agent.transform` (and the rebuild
	// source re-computes it on refresh). Explicit pins only — an unpinned role
	// keeps host-controlled selection. Pure in-memory work: no I/O, no await.
	const agentModelPins = buildAgentModelPins(
		configWithResolvedAutoReview,
		Object.keys(agents),
	);
	// PRR-004 (issue #1649 observability): emit the rendered architect prompt
	// size at session init so operators and support traces can see the budget
	// without re-running tests. Debug-gated — visible only when
	// OPENCODE_SWARM_DEBUG=1, never to chat-visible streams. Find the largest
	// architect prompt across all swarms so multi-swarm configs (where
	// `agents.architect` is undefined and only `cloud_architect`/
	// `mega_architect` are present) still produce a meaningful value.
	const largestArchitectChars = Object.entries(agents).reduce(
		(max, [name, cfg]) => {
			if (!name.endsWith('_architect') && name !== 'architect') return max;
			const len = (cfg as { prompt?: string }).prompt?.length ?? 0;
			return len > max ? len : max;
		},
		0,
	);
	log('architect prompt size', {
		chars: largestArchitectChars,
	});
	const agentDefinitions = createAgents(
		configWithResolvedAutoReview,
		projectContext ?? undefined,
	);
	const agentDefinitionMap = Object.fromEntries(
		agentDefinitions.map((agent) => [agent.name, agent]),
	);
	const instanceGeneratedAgentNames = Object.freeze(Object.keys(agents));

	// Collect all registered curator agent names across all swarms.
	// The factory resolves the correct name at call time by matching the active
	// session's agent prefix — so multi-swarm deployments each get their own curator.
	swarmState.curatorInitAgentNames = Object.keys(agents).filter(
		(k) => k === 'curator_init' || k.endsWith('_curator_init'),
	);
	swarmState.curatorPhaseAgentNames = Object.keys(agents).filter(
		(k) => k === 'curator_phase' || k.endsWith('_curator_phase'),
	);
	swarmState.curatorPostmortemAgentNames = Object.keys(agents).filter(
		(k) => k === 'curator_postmortem' || k.endsWith('_curator_postmortem'),
	);
	swarmState.curatorConsolidationAgentNames = Object.keys(agents).filter(
		(k) =>
			k === 'curator_consolidation' || k.endsWith('_curator_consolidation'),
	);
	// v2: skill_improver and spec_writer agent registries — same multi-swarm
	// resolution pattern as curator. Used by skill-improver-llm-factory to
	// pick the right prefixed agent under named swarms.
	swarmState.skillImproverAgentNames = Object.keys(agents).filter(
		(k) => k === 'skill_improver' || k.endsWith('_skill_improver'),
	);
	swarmState.specWriterAgentNames = Object.keys(agents).filter(
		(k) => k === 'spec_writer' || k.endsWith('_spec_writer'),
	);
	// Populate the generated-agent registry used by Full-Auto v2's strict
	// canonical-role extraction (resolveGeneratedAgentRole). Without this,
	// user-supplied prose like `not_an_architect` could collapse to
	// `architect` via suffix-only matching and slip past the delegation
	// guard (adversarial review C1 fix).
	swarmState.generatedAgentNames = [...instanceGeneratedAgentNames];

	const pipelineHook = createPipelineTrackerHook(config, bootstrapRoot);
	const systemEnhancerHook = createSystemEnhancerHook(config, bootstrapRoot);
	const architectMessagesEnhancerHook = createSystemEnhancerHook(
		config,
		bootstrapRoot,
		{
			surface: 'messages',
			deferRealtimeLearningNudgeState: true,
			reservedEnvelopeTokens:
				guidanceCarrierEnvelopeTokens('architect-session'),
		},
	);
	const contextCapsuleInjectHook = createContextCapsuleInjectHook(
		config,
		bootstrapRoot,
	);
	const compactionHook = createCompactionCustomizerHook(config, bootstrapRoot);
	const resolveIncomingAgentModel = (agentName: string): string | undefined =>
		resolveRuntimeAgentModel(config, agents, agentName);
	const resolveTaskRouteModelChain = (
		exactAgentName: string | undefined,
	): {
		exactAgentName: string;
		role: string;
		swarmID?: string;
		primaryModel?: string;
		fallbackModels: readonly string[];
	} | null => {
		if (!exactAgentName) return null;
		const trimmedAgentName = exactAgentName.trim();
		if (!trimmedAgentName) return null;
		const role = stripKnownSwarmPrefix(trimmedAgentName);
		// Derive the swarm id by length delta from the canonical role — NOT a
		// naive first-underscore split — because role names themselves contain
		// an underscore (`test_engineer`, `curator_phase`), which a split would
		// misread as a swarm prefix and collapse the fallback chain to [] in
		// the default swarm (issue #2960). Mirrors
		// src/hooks/curator-llm-factory.ts.
		//
		// The `_<role>` suffix test is required, not redundant: the role
		// extractor is case-insensitive and also accepts `-`/` ` separators
		// (src/config/schema.ts SEPARATORS), so `role !== trimmedAgentName`
		// is true for a name carrying NO prefix at all — `Coder` extracts role
		// `coder`, `code-reviewer` extracts `reviewer`. Slicing those yields a
		// garbage id (`Code`), a guaranteed map miss and an empty chain, which
		// reintroduces the #2960 symptom for inputs that worked before the
		// change. Only a real `<swarmId>_<role>` prefix may be sliced; the
		// suffix is matched case-insensitively while the slice uses the RAW
		// name, so a case-carrying swarm id (`Case_coder` → `Case`) survives.
		// Shape follows src/failures/action-identity.ts `canonicalRole`.
		//
		// The derived id must additionally be schema-valid: a swarm id may not
		// contain an underscore (src/config/schema.ts `Swarm ID must not
		// contain underscores`), so a malformed doubled-separator name
		// (`local__coder` → `local_`) can never match a registered swarm.
		// Such names fall through to the default swarm rather than slicing a
		// prefix that cannot exist — the fail-closed direction. (Base's naive
		// split happened to yield the valid `local` here; that is an accident
		// of splitting on the FIRST underscore, not a contract.)
		// #3330: the guarded derivation lives in one shared helper
		// (deriveSwarmIdentity) — this site keeps the exact #3324 semantics
		// without carrying its own copy of the guard.
		const { swarmID } = deriveSwarmIdentity(trimmedAgentName);
		const swarmAgents = getSwarmAgents(swarmID);
		return {
			exactAgentName: trimmedAgentName,
			role,
			swarmID,
			primaryModel:
				resolveRuntimeAgentModel(config, agents, trimmedAgentName) ??
				resolveRegisteredAgentModel(config, trimmedAgentName),
			fallbackModels: swarmAgents?.[role]?.fallback_models ?? [],
		};
	};
	const extractBoundedErrorSignal = (value: unknown, depth = 0): string[] => {
		if (depth > 4) return [];
		if (typeof value === 'string') {
			const trimmed = value.trim();
			return trimmed ? [trimmed.slice(0, 512)] : [];
		}
		if (typeof value === 'number' || typeof value === 'boolean') {
			return [String(value)];
		}
		if (!value || typeof value !== 'object') return [];
		if (value instanceof Error) {
			return [
				...extractBoundedErrorSignal(value.name, depth + 1),
				...extractBoundedErrorSignal(value.message, depth + 1),
			];
		}
		const record = value as Record<string, unknown>;
		const parts: string[] = [];
		for (const key of [
			'message',
			'reason',
			'code',
			'status',
			'statusCode',
			'error',
			'cause',
			'detail',
			'details',
			// Issue #2529: SDK session.error payloads nest the provider text
			// under error.data (e.g. {name:'APIError', data:{message:'429…',
			// statusCode:429}}); without these keys the signal is empty and
			// the task-route fallback never advances.
			'data',
			'name',
		]) {
			parts.push(...extractBoundedErrorSignal(record[key], depth + 1));
		}
		return parts;
	};
	const extractSessionErrorSignal = (
		properties: Record<string, unknown> | undefined,
	): string => {
		if (!properties) return '';
		return extractBoundedErrorSignal(properties)
			.filter(Boolean)
			.join(' ')
			.slice(0, 2048);
	};
	const resolveTaskRouteForChildSession = (childSessionID: string) => {
		const trimmedChildSessionID = childSessionID.trim();
		if (!trimmedChildSessionID) return undefined;
		return getPendingTaskModelRouteSnapshot().find(
			(route) => route.childSessionID === trimmedChildSessionID,
		);
	};
	const lookupParentSessionIDForTaskRoute = async (
		childSessionID: string,
	): Promise<string | undefined> => {
		const sessionApi = ctx.client?.session as
			| {
					get?: (args: {
						path: { id: string };
						query: { directory: string };
					}) => Promise<{ data?: { parentID?: unknown }; error?: unknown }>;
			  }
			| undefined;
		if (!sessionApi?.get) return undefined;
		try {
			const result = await sessionApi.get({
				path: { id: childSessionID },
				query: { directory: bootstrapRoot },
			});
			return typeof result?.data?.parentID === 'string' &&
				result.data.parentID.trim() !== ''
				? result.data.parentID.trim()
				: undefined;
		} catch {
			return undefined;
		}
	};
	const schedulePendingCostCorrectionRecovery = (rememberedUsage: {
		sessionId: string;
		raw: unknown;
	}): void => {
		if (
			scheduledCostCorrectionRecoveryBySession.has(rememberedUsage.sessionId)
		) {
			return;
		}
		scheduledCostCorrectionRecoveryBySession.add(rememberedUsage.sessionId);
		while (
			scheduledCostCorrectionRecoveryBySession.size >
			MAX_TRACKED_ASSISTANT_USAGE_EVENTS
		) {
			const oldest = scheduledCostCorrectionRecoveryBySession
				.values()
				.next().value;
			if (oldest === undefined) break;
			scheduledCostCorrectionRecoveryBySession.delete(oldest);
		}
		void (async () => {
			const parentSessionId = await withTimeout(
				lookupParentSessionIDForTaskRoute(rememberedUsage.sessionId),
				1_000,
				new Error('late cost parent lookup exceeded 1000ms'),
			).catch(() => undefined);
			if (!parentSessionId) return;
			const recovered = await recoverPendingCostCorrection(
				bootstrapRoot,
				parentSessionId,
				rememberedUsage.sessionId,
				config.pricing,
			);
			let corrected = false;
			if (recovered) {
				trackPendingCostCorrection(rememberedUsage.sessionId, recovered);
				emitTelemetry(
					'delegation_cost_binding' as Parameters<typeof emitTelemetry>[0],
					{
						sessionId: parentSessionId,
						parent_session_digest: recovered.parentSessionDigest,
						record_id: recovered.recordId,
						identity_fingerprint: recovered.identityFingerprint,
						child_session_digest: createHash('sha256')
							.update(`delegation-cost-child-v1\0${rememberedUsage.sessionId}`)
							.digest('hex')
							.slice(0, 32),
					},
				);
				corrected = emitPendingCostCorrection(
					rememberedUsage.sessionId,
					rememberedUsage.raw,
				);
			}
			if (recovered === null) corrected = true;
			if (!corrected) {
				emitTelemetry(
					'delegation_cost_join' as Parameters<typeof emitTelemetry>[0],
					{
						sessionId: parentSessionId,
						reason: 'join_miss',
					},
				);
			}
		})()
			.catch(() => undefined)
			.finally(() => {
				scheduledCostCorrectionRecoveryBySession.delete(
					rememberedUsage.sessionId,
				);
			});
	};
	registerFullAutoRecoveryBlockerEvaluator(({ sessionID }) => {
		const invocationID = getAgentSession(sessionID)?.activeInvocationId ?? 0;
		if (invocationID <= 0) return [];
		return [
			...new Set(
				listBlockingActionCircuitsForInvocation(sessionID, invocationID).map(
					(entry) => entry.circuitKind,
				),
			),
		];
	});
	const contextBudgetHandler = createContextBudgetHandler(
		config,
		resolveIncomingAgentModel,
		// #2044: scopes + persists the headroom health observation under the
		// owning project (the chat-transform hook input carries no directory).
		bootstrapRoot,
	);
	// #2107 §3: the ONE final accounting step (registered after
	// consolidation in the messages.transform chain).
	const finalContextAccountingStep = createFinalContextAccountingStep({
		config,
		// #2044: scopes the model-limit health observation to this project.
		directory: bootstrapRoot,
		// Same seam createContextBudgetHandler consumes: keeps the final
		// accounting step's model-identity ladder identical to physical
		// pruning's (agent handoffs included).
		resolveAgentModelFn: resolveIncomingAgentModel,
	});
	const evaluationModelDispatcher = createEvaluationModelDispatcher(
		ctx.client,
		config.pricing,
	);
	const reviewModelDispatcher = createReviewModelDispatcher(
		ctx.client,
		config.pricing,
	);
	const findingValidationScheduler = createFindingValidationScheduler();
	const reviewAgentModelRegistry = captureReviewAgentModelRegistry(
		config,
		instanceGeneratedAgentNames,
	);
	const getActiveReviewAgentName = (sessionID: string): string | undefined =>
		swarmState.activeAgent.get(sessionID) ??
		swarmState.agentSessions.get(sessionID)?.agentName;
	const roleFilterSystemHook = createRoleFilterSystemHook(
		getActiveReviewAgentName,
	);
	const systemRenderBoundaryHook = createSystemRenderBoundaryHook();
	const commandHandler = createSwarmCommandHandler(
		bootstrapRoot,
		agentDefinitionMap,
		{
			getActiveAgentName: getActiveReviewAgentName,
			config,
			backgroundSubagents: backgroundSubagentsEnabled,
			packageRoot: PACKAGE_ROOT,
			registeredAgents: agents,
			evaluationModelDispatcher,
			reviewModelDispatcher,
			autoReviewConfig,
			reviewAgentModelRegistry,
		},
	);
	const swarmCommandSystemRuleHook = createSwarmCommandSystemRuleHook(
		agentDefinitionMap,
		agents,
	);
	const architectMessagesCommandRuleHook = createSwarmCommandSystemRuleHook(
		agentDefinitionMap,
		agents,
		{ surface: 'messages' },
	);
	const activityHooks = createAgentActivityHooks(config, bootstrapRoot);
	// #1821 Workstream B: real-time admission + PRM pattern persistence budgets.
	// Parsed once at init (pure Zod, no I/O) so the hot hook path reads plain
	// numbers rather than re-parsing per tool call.
	const learningConfig = LearningConfigSchema.parse(config.learning ?? {});
	// Parsed once, shared by the PRM hook and the trajectory logger: the
	// `prm.max_trajectory_lines` knob is the ONE budget governing the session
	// store's cache trim AND disk compaction (issue #2041 Required 5) — the
	// append path previously hardcoded 1000 here and at the denied-call site
	// while the schema default never reached production.
	const prmConfig = config.prm ?? PrmConfigSchema.parse({});
	const prmHook = createPrmHook(
		prmConfig,
		bootstrapRoot,
		// #1821 F3: this mapping used to be an inline literal that ANDed
		// `realtime_admission.enabled` into the producer's `enabled` flag, which
		// also disabled the hook's durable `appendInsightCandidates` backstop — so
		// a deployment with real-time admission off wrote no PRM candidate to
		// `.swarm/insight-candidates.jsonl` and the phase-boundary drain never saw
		// one, the exact loss AC8 forbids. `resolvePrmPatternPersistenceOptions`
		// owns the coupling now (durable ← `prm_persistence.enabled`, enqueue ←
		// `realtime_admission.enabled`) and is asserted directly by
		// tests/unit/learning/wiring.test.ts.
		resolvePrmPatternPersistenceOptions(learningConfig),
	);
	const trajectoryLoggerHook = createTrajectoryLoggerHook(
		{
			enabled: true,
			max_lines: prmConfig.max_trajectory_lines,
		},
		bootstrapRoot,
	);
	const delegationGateHooks = createDelegationGateHook(
		configWithResolvedAutoReview,
		bootstrapRoot,
		agents,
		{ subagentDialect, backgroundSubagentsEnabled, hostIsV2 },
	);
	const advisoryInjector = (sessionId: string, message: string) => {
		const session = swarmState.agentSessions.get(sessionId);
		if (session) {
			pushAdvisory(session, message);
		}
	};
	// Advisory ingester for trusted background-subagent completion signals.
	// No-op when background tracking is disabled for this host.
	const backgroundCompletionObserver = createBackgroundCompletionObserver({
		config: {
			enabled: backgroundSubagentsEnabled,
		},
		directory: bootstrapRoot,
		// r12 (F2): the async completion path writes the SAME context-map
		// post-agent summary the sync Task handoff writes — gated on the same
		// feature flag, never more often.
		contextMap: {
			enabled: config.context_map?.enabled === true,
		},
		reviewerReceiptOptions: {
			dispatcher: reviewModelDispatcher,
			config: autoReviewConfig,
			generatedAgentNames: instanceGeneratedAgentNames,
			agentModelRegistry: reviewAgentModelRegistry,
			injectAdvisory: advisoryInjector,
			validationScheduler: findingValidationScheduler,
		},
	});
	// #4094 (+ the 2026-12-08 field variant, task 3.10 Teil-2b): apply one
	// durably parked native-subagent completion through the SAME observer
	// pipeline as a live event (claim + settlement landing + closeout +
	// advisory). The synthesized event re-runs the observer's identity checks
	// against the durable row, so application widens nothing — a fabricated
	// or foreign notice has no matching row and never applies.
	const applyParkedPendingCompletion = createParkedCompletionApplier({
		observer: backgroundCompletionObserver,
		directory: bootstrapRoot,
	});
	// Issue #2104 — maintenance point P3 helper. The dynamic import is
	// memoized once so terminal session events never re-resolve the module
	// (it stays off the init path entirely). The 2 s lock bound is a step
	// looser than admission's 1 s (hot dispatch path) and tighter than the
	// post-init pass's 5 s (nothing user-facing waits on it): a session-close
	// event is rare, but the event hook must still return promptly.
	let pendingDelegationsModulePromise: Promise<
		typeof import('./background/pending-delegations.js')
	> | null = null;
	const maintainBackgroundDelegationsOnSessionEvent =
		async (): Promise<void> => {
			// A rejected import must not poison the memo: reset the promise so the
			// next session-close event retries instead of skipping
			// maintenance for the rest of the process lifetime. The local
			// binding is required — after a rejection resets the memo, a fresh
			// call may have replaced it while this call still awaits (and
			// surfaces) the original rejection.
			let modulePromise = pendingDelegationsModulePromise;
			if (modulePromise === null) {
				modulePromise = import('./background/pending-delegations.js').catch(
					(err: unknown) => {
						pendingDelegationsModulePromise = null;
						throw err;
					},
				);
				pendingDelegationsModulePromise = modulePromise;
			}
			const module = await modulePromise;
			await module.maintainBackgroundDelegations(bootstrapRoot, {
				lockTimeoutMs: 2_000,
				reason: 'session-close',
				onLegacyCoderSettlementReconciled:
					backgroundCompletionObserver.reconcilePending,
				onLegacyCoderSettlementAdvisoryReplaced:
					backgroundCompletionObserver.notifyLegacyCoderSettlementAdvisoryReplaced,
				onPendingCompletion: applyParkedPendingCompletion,
			});
		};
	// Communication-latency bound (#4121-class): a durably parked completion
	// must not wait for the next rare maintenance trigger. OpenCode 2.4 hosts
	// never emit the v1 session.idle surface the session-close trigger rides,
	// so in the field a parked entry sat 41 minutes with zero reconcile
	// attempts. The park itself now schedules a short delayed reconcile
	// (single-flight per root; bounded follow-up at the no-row TTL horizon).
	// Map-set only — no I/O on the init path (invariant 1). Gated exactly like
	// the session-close maintenance (feature on AND state writes allowed): with
	// the feature off or the root fail-closed, parked entries are not applied.
	// The disposer evicts the runner + pending timers on plugin dispose.
	const disposeParkedReconcileRunner =
		backgroundSubagentsEnabled && bootstrapStateWritesEnabled
			? setParkedCompletionReconcileRunner(bootstrapRoot, async () => {
					let modulePromise = pendingDelegationsModulePromise;
					if (modulePromise === null) {
						modulePromise = import('./background/pending-delegations.js').catch(
							(err: unknown) => {
								pendingDelegationsModulePromise = null;
								throw err;
							},
						);
						pendingDelegationsModulePromise = modulePromise;
					}
					const module = await modulePromise;
					await module.maintainBackgroundDelegations(bootstrapRoot, {
						lockTimeoutMs: 1_000,
						reason: 'parked-completion-reconcile',
						onLegacyCoderSettlementReconciled:
							backgroundCompletionObserver.reconcilePending,
						onLegacyCoderSettlementAdvisoryReplaced:
							backgroundCompletionObserver.notifyLegacyCoderSettlementAdvisoryReplaced,
						onPendingCompletion: applyParkedPendingCompletion,
					});
				})
			: undefined;
	const delegationSanitizerHook = createDelegationSanitizerHook(bootstrapRoot);
	// #2486 (D7): the consent-gated training-content capture observer.
	// Construction performs NO I/O (invariant 1) — consent is read lazily on
	// the first observation, so an unconsented project pays nothing.
	const trainingCaptureObserver = createTrainingCaptureObserver(bootstrapRoot);
	const memoryLifecycleHooks = createMemoryLifecycleHooks({
		directory: bootstrapRoot,
		config: config.memory,
		getActiveAgentName: (sessionID) =>
			sessionID ? swarmState.activeAgent.get(sessionID) : undefined,
		// B.1 — resolve the unit-of-work (task) id from the SAME session's
		// currentTaskId. `?? undefined` normalizes the null sentinel so an absent
		// id persists as NULL and recall degrades to session-scoped runId.
		getActiveTaskId: (sessionID) =>
			sessionID
				? (swarmState.agentSessions.get(sessionID)?.currentTaskId ?? undefined)
				: undefined,
	});
	// Issue #1989: reflection regeneration performs provider, graph, and artifact
	// I/O, so it belongs in the wrapper-owned post-resolution queue. Keeping the
	// service behind a dynamic import prevents this optional startup feature from
	// expanding the manifest-resolution path. The timeout and catch are both
	// fail-open: a corrupt/oversized store never prevents plugin registration.
	if (
		config.memory?.enabled === true &&
		config.memory.reflection?.enabled === true
	) {
		const reflectionConfig = config.memory as Partial<RuntimeMemoryConfig>;
		const regenerateMemoryReflectionTask = () =>
			withTimeout(
				repoGraphInitPromise ?? Promise.resolve(),
				5_000,
				new Error('repo graph refresh exceeded reflection wait budget'),
			)
				.catch(() => undefined)
				.then(() =>
					withTimeout(
						bootstrapStateWritesEnabled
							? regenerateMemoryReflectionForInit(
									bootstrapRoot,
									reflectionConfig,
								)
							: Promise.resolve(),
						15_000,
						new Error('memory reflection startup regeneration exceeded 15s'),
					),
				)
				.catch((err: unknown) => {
					log('memory reflection startup regeneration failed (non-fatal)', {
						error: err instanceof Error ? err.message : String(err),
					});
				})
				.then(() => undefined);
		postResolutionTasks.push(regenerateMemoryReflectionTask);
	}
	// Fail-secure: honor explicit guardrails.enabled === false (preserving the full
	// guardrails block), otherwise let Zod schema defaults fill in enabled: true.
	const guardrailsFallback =
		config.guardrails?.enabled === false
			? { ...config.guardrails, enabled: false }
			: (config.guardrails ?? {});
	const guardrailsConfig = GuardrailsConfigSchema.parse(guardrailsFallback);
	// #4199 / #4200 NF2: the stale in-process coder-claim TTL is derived from
	// THIS parsed object (the one createGuardrailsHooks enforces below), never
	// from a later re-read of the config file, so a mid-session config edit
	// cannot let recovery reclaim a coder the running hooks still allow.
	// Cost: one bounded synchronous realpath of the already-warm bootstrap
	// root plus one map write, never throws (the #3364 precedent below);
	// no config re-read, no awaited I/O.
	// #4200 review R1: with agent_activity off, in-flight tool calls are
	// invisible to the reclaim's liveness guard, so the reclaim is disabled.
	registerCoderDispatchStaleTtl(bootstrapRoot, guardrailsConfig, {
		toolCallsTracked: config.hooks?.agent_activity !== false,
	});

	// Issue #2507 (G3): dispatch protection for native task delegations.
	// Zod defaults fill enabled/threshold/half-open/rate/burst when the
	// section is absent; explicit enabled === false disables both the
	// spawn circuit and the rate limiter.
	const dispatchProtectionConfig = DispatchProtectionConfigSchema.parse(
		config.dispatch_protection ?? {},
	);

	// SECURITY AUDIT: Emit explicit warning when guardrails are disabled via user config
	// This is a security-relevant action that requires explicit acknowledgment
	// Warnings are emitted via debug logger only (OPENCODE_SWARM_DEBUG=1) to prevent
	// TUI corruption. Users can enable debug mode to see the full warning.
	if (loadedFromFile && guardrailsConfig.enabled === false) {
		warn('');
		warn('══════════════════════════════════════════════════════════════');
		warn('[opencode-swarm] 🔴 SECURITY WARNING: GUARDRAILS ARE DISABLED');
		warn('══════════════════════════════════════════════════════════════');
		warn('Guardrails have been explicitly disabled in user configuration.');
		warn('This disables safety measures including:');
		warn('  - Tool call limits');
		warn('  - Duration limits');
		warn('  - Repetition detection');
		warn('  - Error rate limits');
		warn('  - Idle timeouts');
		warn('');
		warn(
			'Only disable guardrails if you fully understand the security implications.',
		);
		warn(
			'To re-enable guardrails, set "guardrails.enabled" to true in your config.',
		);
		warn('══════════════════════════════════════════════════════════════');
		warn('');
	}

	const delegationHandler = createDelegationTrackerHook(
		config,
		guardrailsConfig.enabled,
		bootstrapRoot,
	);
	const authorityConfig = AuthorityConfigSchema.parse(config.authority ?? {});
	const worktreeDirOverride =
		resolveWorktreeIsolationConfig(config).worktree_dir;
	const worktreeBaseDirOverrides = worktreeDirOverride
		? [worktreeDirOverride]
		: [];
	const guardrailsHooks = createGuardrailsHooks(
		bootstrapRoot,
		undefined,
		guardrailsConfig,
		authorityConfig,
		worktreeBaseDirOverrides,
		resolveIncomingAgentModel,
		resolveTaskRouteModelChain,
	);
	const durableBackgroundAdvisoryMessagesTransform = async (
		input: Record<string, never>,
		output: {
			messages?: Array<{
				info: { role: string; agent?: string; sessionID?: string };
				parts: Array<{ type: string; text?: string; [key: string]: unknown }>;
			}>;
		},
	): Promise<void> => {
		const mctx = resolveMessageTransformContext(output);
		if (!mctx.sessionID) {
			await guardrailsHooks.messagesTransform(input, output);
			return;
		}
		const observedTexts = (output.messages ?? []).flatMap((message) =>
			(message.parts ?? [])
				.filter((part) => part.type === 'text' && typeof part.text === 'string')
				.map((part) => part.text as string),
		);
		await backgroundCompletionObserver.ackObservedAdvisories(
			mctx.sessionID,
			observedTexts,
		);
		const prepared = await backgroundCompletionObserver.prepareAdvisories(
			mctx.sessionID,
		);
		if (!prepared) {
			await guardrailsHooks.messagesTransform(input, output);
			return;
		}
		const session = swarmState.agentSessions.get(mctx.sessionID);
		// Snapshot guardrails-affected session flags so a failed advisory
		// injection can fully undo guardrails' one-shot side effects (e.g.
		// resumeModelAdvisoryDone, configModelAdvisoryDone). Without this,
		// a rollback leaves those flags permanently set, and guardrails
		// skips the corresponding advisories on the next turn.
		const guardrailsSnapshot = session
			? {
					resumeModelAdvisoryDone: session.resumeModelAdvisoryDone,
					configModelAdvisoryDone: session.configModelAdvisoryDone,
					lastObservedModel: session.lastObservedModel,
					lastObservedProviderID: session.lastObservedProviderID,
					lastProviderRecoveryFingerprint:
						session.lastProviderRecoveryFingerprint,
					loopWarningPending: session.loopWarningPending,
				}
			: undefined;
		// Capture messages BEFORE the try block so a structuredClone failure
		// never leaves messagesBefore uninitialized (issue #1961 M-1).
		const messagesBefore = output.messages
			? structuredClone(output.messages)
			: undefined;
		try {
			// 2026-12-03 (consumer field incident, session 4cf2e1b2): inject the
			// prepared advisories DIRECTLY into this request. The old path pushed
			// them onto the parent session's pendingAdvisoryMessages and relied
			// on the guardrails drain — which requires an in-memory
			// agentSessions entry AND an architect-classified session. The
			// incident session (a v2 host main session whose seeding events were
			// never observed by this process) had neither, so every durable
			// advisory — including the #4014 stale reason+remedy notices — sat
			// at state=pending forever and the parent only learned of lost
			// verdicts by polling check_gate_status. The durable record itself
			// proves this session is a swarm parent; the injection no longer
			// depends on session-state identity or classification.
			const carrier = ensureGuidanceCarrier(
				(output.messages ?? []) as unknown as GuidanceMessage[],
				'background-advisories',
			);
			// Same hygiene the guardrails drain applies at its choke point: drop
			// blank entries, collapse exact duplicates, and bound the block
			// keep-latest by bytes. The [ADVISORIES] wrapper format is
			// load-bearing — acknowledgeObservedBackgroundAdvisories parses it to
			// commit delivery once a later request reflects the text back.
			const seenAdvisories = new Set<string>();
			const cleanedAdvisories: string[] = [];
			for (const message of prepared.messages) {
				if (!message.trim()) continue;
				if (seenAdvisories.has(message)) continue;
				seenAdvisories.add(message);
				cleanedAdvisories.push(message);
			}
			const { kept, truncated } = boundAdvisoryBytes(
				cleanedAdvisories,
				MAX_ADVISORY_BLOCK_BYTES,
			);
			if (kept.length > 0) {
				const headerNote = truncated ? `${ADVISORY_TRUNCATION_NOTE}\n` : '';
				const advisoryBlock = `[ADVISORIES]\n${headerNote}${kept.join('\n---\n')}\n[/ADVISORIES]\n`;
				prependGuidanceText(carrier, 'background-advisories', advisoryBlock);
			}
			await guardrailsHooks.messagesTransform(input, output);
			// 2026-12-03 (cubic review on #4032): prependGuidanceText sanitizes
			// embedded directive-fence markup before insertion, so an advisory
			// whose text contains the tag sequence is inserted in its SANITIZED
			// form — the delivery check must compare the same form, or such an
			// advisory would falsely fail, roll back, and stay pending forever.
			const sanitizedMessages = prepared.messages.map((message) =>
				neutralizeFenceMarkup(message),
			);
			const delivered = sanitizedMessages.every((message) =>
				(output.messages ?? []).some((candidate) =>
					(candidate.parts ?? []).some(
						(part) =>
							part.type === 'text' &&
							typeof part.text === 'string' &&
							part.text.includes(message),
					),
				),
			);
			if (!delivered) {
				throw new Error('durable background advisory insertion failed');
			}
		} catch (error) {
			// Restore guardrails-specific session flags to their pre-guardrails
			// state so a retry does not skip one-shot advisories (PRR-001).
			if (session && guardrailsSnapshot) {
				session.resumeModelAdvisoryDone =
					guardrailsSnapshot.resumeModelAdvisoryDone;
				session.configModelAdvisoryDone =
					guardrailsSnapshot.configModelAdvisoryDone;
				session.lastObservedModel = guardrailsSnapshot.lastObservedModel;
				session.lastObservedProviderID =
					guardrailsSnapshot.lastObservedProviderID;
				session.lastProviderRecoveryFingerprint =
					guardrailsSnapshot.lastProviderRecoveryFingerprint;
				session.loopWarningPending = guardrailsSnapshot.loopWarningPending;
			}
			// Restore IN PLACE (issue #1619). Rebinding `output.messages` here
			// only redirected the *later* handlers in the composed chain — the
			// host keeps its own reference to the array we were handed, so the
			// half-inserted advisories from the failed attempt still reached the
			// model while downstream hooks operated on the discarded clone.
			if (Array.isArray(output.messages) && messagesBefore) {
				output.messages.length = 0;
				// Loop rather than `push(...messagesBefore)`: chat history length is
				// unbounded and spreading it can exceed the argument limit.
				for (const message of messagesBefore) {
					output.messages.push(message);
				}
			} else {
				// `output.messages` is not an array we can mutate in place (absent, or
				// replaced by a non-host caller), so there is nothing to restore into.
				// Fall back to the pre-#1619 assignment rather than skipping the
				// rollback: the host ALWAYS supplies an array, so this branch is
				// unreachable in production and reachable only from tests and non-host
				// callers — where the assignment is the only thing that restores the
				// pre-attempt value. Allowlisted in
				// tests/unit/hooks/chat-transform-rebind-guard.test.ts.
				output.messages = messagesBefore;
			}
			await backgroundCompletionObserver.releaseAdvisories(
				mctx.sessionID,
				prepared,
			);
			warn(
				`[background] advisory injection rolled back for ${mctx.sessionID}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	// Full-auto intercept: autonomous oversight when full-auto mode is active
	const fullAutoInterceptHook = createFullAutoInterceptHook(
		config,
		bootstrapRoot,
	);

	// Full-Auto v2 hooks: permission, input-probe, delegation. Always armed
	// (first-class toggle); each gates at runtime on the durable per-session
	// run state, so they no-op for sessions that never ran
	// `/swarm full-auto on`. Hook ordering (tool.execute.before):
	//   1. guardrails (existing)
	//   2. scope-guard (existing)
	//   3. delegation-gate (existing)
	//   4. full-auto-permission (NEW — adds an additional decision layer)
	//   5. full-auto-delegation outbound (NEW — Task tool only)
	// Hook ordering (tool.execute.after):
	//   - full-auto-input-probe runs after guardrails/delegation-gate so it can
	//     observe tool output AFTER existing safety has cleaned it up.
	//   - full-auto-delegation return check runs alongside.
	const fullAutoPermissionHook = createFullAutoPermissionHook({
		config,
		directory: bootstrapRoot,
	});
	const fullAutoInputProbeHook = createFullAutoInputProbeHook({
		config,
		directory: bootstrapRoot,
	});
	const fullAutoDelegationHook = createFullAutoDelegationHook({
		config,
		directory: bootstrapRoot,
	});

	// CC command intercept: handle Claude Code command interception
	const ccCommandInterceptHook = createCcCommandInterceptHook({});

	// Issue trace: mode-transition workflow for traced GitHub issues
	const issueTraceHook = createIssueTraceHook(config, bootstrapRoot);

	// Watchdog: scope-guard + delegation-ledger
	const watchdogConfig = WatchdogConfigSchema.parse(config.watchdog ?? {});

	const scopeGuardHook = createScopeGuardHook(
		{
			enabled: watchdogConfig.scope_guard,
		},
		bootstrapRoot,
		advisoryInjector,
	);
	const prWorkflowResponseGate = createPrWorkflowResponseGate({
		directory: bootstrapRoot,
		client: ctx.client,
	});
	const prWorkflowSessionResolver = createPrWorkflowSessionResolver({
		directory: bootstrapRoot,
		client: ctx.client,
	});

	const delegationLedgerHook = createDelegationLedgerHook(
		{ enabled: watchdogConfig.delegation_ledger },
		bootstrapRoot,
		advisoryInjector,
	);

	// Init orphan recovery advisory: surfaces plugin-init orphan reclamation results
	// to the architect on their next turn via pendingAdvisoryMessages.
	const initOrphanRecoveryAdvisoryHook =
		createInitOrphanRecoveryAdvisoryHook(bootstrapRoot);
	// #3364: order the first chat turn after the deferred bundled-skill
	// materialization (single bounded wait; see the gate module for the
	// latch/concurrency semantics and the disclosed degradation bounds).
	const bundledSkillsFirstTurnGate =
		createBundledSkillsFirstTurnGate(bootstrapRoot);

	// Self-review advisory hook
	const selfReviewConfig = SelfReviewConfigSchema.parse(
		config.self_review ?? {},
	);
	const selfReviewHook = createSelfReviewHook(
		{
			enabled: selfReviewConfig.enabled,
			skip_in_turbo: selfReviewConfig.skip_in_turbo,
		},
		advisoryInjector,
	);

	// Auto-review hook (opt-in): dispatches the reviewer agent over an
	// ephemeral session to review the execution diff at task/phase
	// boundaries. Advisory + fire-and-forget — never blocks a tool call.
	const autoReviewHook = createAutoReviewHook({
		config: autoReviewConfig,
		directory: bootstrapRoot,
		dispatcher: reviewModelDispatcher,
		generatedAgentNames: instanceGeneratedAgentNames,
		agentModelRegistry: reviewAgentModelRegistry,
		getActiveAgentName: getActiveReviewAgentName,
		injectAdvisory: advisoryInjector,
	});

	const summaryConfig = SummaryConfigSchema.parse(config.summaries ?? {});
	const toolSummarizerHook = createToolSummarizerHook(
		summaryConfig,
		bootstrapRoot,
	);

	// v6.17 Knowledge system hooks — fire-and-forget, wrapped in safeHook
	const knowledgeConfigBase = config.knowledge ?? {};
	const knowledgeConfig = KnowledgeConfigSchema.parse(knowledgeConfigBase);
	const skillImproverConfig = SkillImproverConfigSchema.parse(
		config.skill_improver ?? {},
	);
	const skillPropagationConfig = SkillPropagationConfigSchema.parse(
		config.skillPropagation ?? {},
	);
	if (
		skillImproverConfig.enabled &&
		skillImproverConfig.trigger === 'scheduled'
	) {
		postResolutionTasks.push(() => {
			return import('./services/skill-consolidation.js')
				.then(({ runSkillConsolidationFireAndForget }) => {
					runSkillConsolidationFireAndForget(
						{
							directory: bootstrapRoot,
							config: skillImproverConfig,
							source: 'startup',
							enrichmentQuota: {
								maxCalls: knowledgeConfig.enrichment.max_calls_per_day,
								window: knowledgeConfig.enrichment.quota_window,
							},
							evaluateDrafts: true,
						},
						undefined,
						(err) => {
							const msg = err instanceof Error ? err.message : String(err);
							log('scheduled skill consolidation failed (non-fatal)', {
								error: msg,
							});
						},
					);
				})
				.catch((err: unknown) => {
					const msg = err instanceof Error ? err.message : String(err);
					log('failed to schedule skill consolidation (non-fatal)', {
						error: msg,
					});
				});
		});
	}
	// skill_improver keeps its own proposal quota; curator/micro-reflector
	// enrichment uses knowledge.enrichment below.
	const knowledgeCuratorHook = knowledgeConfig.enabled
		? createKnowledgeCuratorHook(bootstrapRoot, knowledgeConfig, {
				llmDelegateFactory: (sessionID) =>
					createCuratorLLMDelegate(bootstrapRoot, 'phase', sessionID),
				enrichmentQuota: {
					maxCalls: knowledgeConfig.enrichment.max_calls_per_day,
					window: knowledgeConfig.enrichment.quota_window,
				},
			})
		: undefined;
	const hivePromoterHook =
		knowledgeConfig.enabled && knowledgeConfig.hive_enabled
			? createHivePromoterHook(bootstrapRoot, knowledgeConfig)
			: undefined;
	const knowledgeInjectorHook = knowledgeConfig.enabled
		? createKnowledgeInjectorHook(
				bootstrapRoot,
				knowledgeConfig,
				config.context_budget?.model_limits ?? {},
				config.context_budget?.unified_injection_tokens,
				prWorkflowSessionResolver.resolveParent,
			)
		: undefined;

	// v6.18 Steering acknowledgment hook — auto-acknowledges unconsumed steering directives
	const steeringConsumedHook = createSteeringConsumedHook(bootstrapRoot);

	// v6.18 Agent intelligence hooks — co-change suggestions and dark-matter gap detection
	const coChangeSuggesterHook = createCoChangeSuggesterHook(bootstrapRoot);
	const darkMatterDetectorHook = createDarkMatterDetectorHook(bootstrapRoot);
	const slopDetectorHook =
		config.slop_detector?.enabled !== false
			? createSlopDetectorHook(
					config.slop_detector ?? {
						enabled: true,
						classThreshold: 3,
						commentStripThreshold: 5,
						diffLineThreshold: 200,
						importHygieneThreshold: 2,
					},
					bootstrapRoot,
					(sessionId, message) => {
						const s = swarmState.agentSessions.get(sessionId);
						if (s) {
							pushAdvisory(s, message);
						}
					},
				)
			: null;
	const incrementalVerifyHook =
		config.incremental_verify?.enabled !== false
			? createIncrementalVerifyHook(
					config.incremental_verify ?? {
						enabled: true,
						command: null,
						timeoutMs: 30000,
						triggerAgents: ['coder'],
					},
					bootstrapRoot,
					(sessionId, message) => {
						const s = swarmState.agentSessions.get(sessionId);
						if (s) {
							pushAdvisory(s, message);
						}
					},
				)
			: null;
	const compactionServiceHook =
		config.compaction_service?.enabled !== false
			? createCompactionService(
					config.compaction_service ?? {
						enabled: true,
						observationThreshold: 40,
						reflectionThreshold: 60,
						emergencyThreshold: 80,
						preserveLastNTurns: 5,
					},
					bootstrapRoot,
					(sessionId, message) => {
						const s = swarmState.agentSessions.get(sessionId);
						if (s) {
							pushAdvisory(s, message);
						}
					},
				)
			: null;
	// v6.18 Session persistence — write state snapshot after each tool call
	const snapshotWriterHook = bootstrapStateWritesEnabled
		? createSnapshotWriterHook(bootstrapRoot)
		: async () => {}; // fail-closed (#2679): per-tool-call snapshot writes disabled

	// Parse automation config (v6.7 feature flags)
	// Read flags without activating - scaffold only for now
	const automationConfig = AutomationConfigSchema.parse(
		config.automation ?? {},
	);

	// Initialize background automation framework (scaffold only - no business features yet)
	// Only enabled when automation mode is not 'manual' (default-off behavior)
	let automationManager: BackgroundAutomationManager | undefined;
	let preflightTriggerManager: PreflightTriggerManager | undefined;
	let prMonitorWorker: PrMonitorWorker | null = null;
	let planSyncWorker: PlanSyncWorker | null = null;

	if (automationConfig.mode !== 'manual') {
		automationManager = createAutomationManager(automationConfig);
		if (bootstrapStateWritesEnabled) automationManager.start();

		// v6.7 Task 5.5: Initialize trigger manager (plumbing only, no preflight logic yet)
		const { PreflightTriggerManager: PTM } = await import(
			'./background/trigger'
		);
		preflightTriggerManager = new PTM(automationConfig);

		// v6.7 Task 5.5 + issue #2669: initialize status artifact for GUI
		// visibility. The artifact is optional output that nothing later in
		// init reads, so per AGENTS.md invariant 1 ("Bounded is not free")
		// its write is registered on the wrapper-owned post-resolution queue
		// rather than the awaited init path: a directory conflict or
		// permission failure can never block manifest delivery, and the
		// writer itself contains the failure with a bounded categorized
		// diagnostic.
		const { getSharedAutomationStatusArtifact } = await import(
			'./background/status-artifact'
		);
		const swarmDir = path.resolve(bootstrapRoot, '.swarm');
		const automationStatusArtifactPostInitTask = async () => {
			try {
				// Shared per-swarmDir instance: the preflight integration
				// constructs its artifact during init (before this deferred
				// task runs) and shares the same in-memory snapshot, so a
				// later recordOutcome can never clobber the config written
				// here (PR #2695 review: stale-load-then-clobber).
				const artifact = getSharedAutomationStatusArtifact(swarmDir);
				artifact.updateConfig(
					automationConfig.mode,
					automationConfig.capabilities,
				);
			} catch (err) {
				// Belt-and-braces: the writer contains write failures itself;
				// this guards the (defensive) construction path too.
				log('automation status artifact init failed (non-fatal)', {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		};
		if (bootstrapStateWritesEnabled)
			postResolutionTasks.push(automationStatusArtifactPostInitTask);

		// v6.8 Task 1.1: Wire evidence summary integration
		if (
			automationConfig.capabilities?.evidence_auto_summaries === true &&
			bootstrapStateWritesEnabled
		) {
			const { createEvidenceSummaryIntegration } = await import(
				'./background/evidence-summary-integration'
			);
			createEvidenceSummaryIntegration({
				automationConfig,
				directory: bootstrapRoot,
				projectDir: bootstrapRoot,
				summaryFilename: 'evidence-summary.json',
			});
			log('Evidence summary integration initialized', {
				directory: bootstrapRoot,
			});
		}

		// v6.8 Task 2.2: Wire preflight integration
		if (
			automationConfig.capabilities?.phase_preflight === true &&
			bootstrapStateWritesEnabled
		) {
			const { createPreflightIntegration } = await import(
				'./services/preflight-integration'
			);
			try {
				const { manager } = createPreflightIntegration({
					automationConfig,
					directory: bootstrapRoot,
					swarmDir,
				});
				preflightTriggerManager = manager;
				log('Preflight integration initialized', { directory: bootstrapRoot });
			} catch (err) {
				log('Preflight integration failed to initialize (non-fatal)', {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		// v6.8 Task 3.2: Wire PlanSyncWorker for plan.json -> plan.md sync
		if (
			automationConfig.capabilities?.plan_sync === true &&
			bootstrapStateWritesEnabled
		) {
			try {
				planSyncWorker = new PlanSyncWorker({
					directory: bootstrapRoot,
					// Using defaults: debounceMs=500, pollIntervalMs=2000
				});
				planSyncWorker.start();
				log('PlanSyncWorker initialized', { directory: bootstrapRoot });
			} catch (err) {
				log('PlanSyncWorker failed to initialize (non-fatal)', {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		log('Automation framework initialized', {
			mode: automationConfig.mode,
			enabled: automationManager?.isEnabled(),
			running: automationManager?.isActive(),
			preflightEnabled: preflightTriggerManager?.isEnabled(),
		});
	}

	// PR Monitor Worker — starts when pr_monitor.enabled and subscriptions exist.
	// Worker creation is idempotent: first call creates, subsequent calls no-op.
	const prMonitorConfig = PrMonitorConfigSchema.parse(config.pr_monitor ?? {});

	function ensurePrMonitorWorkerRunning(directory: string): void {
		try {
			if (!prMonitorConfig.enabled) return;
			if (!prMonitorWorker) {
				prMonitorWorker = new PrMonitorWorker({
					directory,
					config: prMonitorConfig,
				});
			}
			if (!prMonitorWorker.isRunning()) {
				prMonitorWorker.start();
				log('PR Monitor Worker started', { directory });
			}
		} catch (err) {
			error('[pr-monitor] Worker failed to start (non-fatal)', {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	// Wire the lazy-start callback into the subscription store so the
	// worker starts automatically when a new PR is subscribed.
	// Multi-project ownership (PR #2588, review finding 5 / PRR-011): a single
	// process-wide DISPATCHER is installed once per process
	// (ensurePrSubscriptionDispatcherInstalled — identity-guarded), routing
	// each subscription event to the live server() instance that owns the
	// event's project root via the registry in pr-subscriptions.ts. The old
	// wiring tore down the previous instance's PR event subscribers at init
	// and re-registered a callback closing over THIS instance's worker
	// starter, so initializing project B killed project A's subscribers and
	// stole A's subscription events. Ownership is now per-instance: B's init
	// leaves A's registry entry untouched; each instance's cleanupAutomation
	// removes only its own entry.
	ensurePrSubscriptionDispatcherInstalled();
	registerPrMonitorWorkerHandler(bootstrapRoot, ensurePrMonitorWorkerRunning);

	// Register PR event subscribers for event delivery to active sessions
	let prEventCleanup: (() => void) | null = null;
	let prFeedbackLoopRuntimeCleanup: PrFeedbackLoopRuntimeRegistration | null =
		null;
	if (isPrFeedbackLoopEnabled(config)) {
		try {
			// Pure in-memory registration only. Head polling, agent dispatch, and
			// all other external work remain event-driven and off the init path.
			const registration = registerPrFeedbackLoopRuntime({
				client: ctx.client,
				directory: ctx.directory,
				config,
				agentNames: instanceGeneratedAgentNames,
				resolveSessionAgent: (sessionID) =>
					swarmState.activeAgent.get(sessionID) ??
					getAgentSession(sessionID)?.agentName,
			});
			prFeedbackLoopRuntimeCleanup = registration;
			postResolutionTasks.push(() => registration.promote());
		} catch (err) {
			log('[pr-feedback-loop] Runtime registration failed (non-fatal)', {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	// Wake-delivery module handle (prompt mode). Populated only when
	// pr_monitor is enabled with event_delivery === 'prompt' — same
	// enabled-gated dynamic-import pattern as the subscribers (invariant 1:
	// zero added init work when the feature is disabled).
	let prEventDelivery: {
		noteSessionIdle: (sessionID: string, directory: string) => void;
		unregister: () => void;
	} | null = null;
	if (prMonitorConfig.enabled) {
		try {
			const { registerPrEventSubscribers } = await import(
				'./background/pr-event-subscribers'
			);
			prEventCleanup = registerPrEventSubscribers({
				directory: bootstrapRoot,
				config: prMonitorConfig,
				packageRoot: PACKAGE_ROOT,
			});
		} catch (err) {
			log('[pr-monitor] Failed to register PR event subscribers (non-fatal)', {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		if (prMonitorConfig.event_delivery === 'prompt') {
			try {
				const deliveryModule = await import('./background/pr-event-delivery');
				const registration = deliveryModule.registerPrEventDelivery({
					client: ctx.client,
					directory: bootstrapRoot,
					config: prMonitorConfig,
				});
				postResolutionTasks.push(() => registration.promote());
				prEventDelivery = {
					noteSessionIdle: (sessionID, directory) =>
						deliveryModule.noteSessionIdle(sessionID, directory),
					unregister: registration,
				};
			} catch (err) {
				log('[pr-monitor] Failed to register wake delivery (non-fatal)', {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	// Auto-subscribe on `gh pr create` (tool.execute.after observer).
	// Cheap to construct; all gating (enabled + auto_subscribe_on_pr_create)
	// happens inside the hook.
	const prAutoSubscribeHook = createPrAutoSubscribeHook(
		bootstrapRoot,
		prMonitorConfig,
	);

	// Startup scan: resume worker for existing subscriptions after plugin restart.
	// Deferred via the wrapper-owned post-resolution queue (fail-open).
	if (prMonitorConfig.enabled) {
		postResolutionTasks.push(() => {
			void listActiveSubscriptions(bootstrapRoot)
				.then((active) => {
					if (active.length > 0) {
						ensurePrMonitorWorkerRunning(bootstrapRoot);
					}
				})
				.catch((err) => {
					error('[pr-monitor] Startup scan failed (non-fatal)', {
						error: err instanceof Error ? err.message : String(err),
					});
				});
		});
	}

	// Cleanup: stop automation manager and workers on process exit.
	// Idempotent (issue #2472 W9): the per-instance `cleaned` flag is set
	// BEFORE any teardown step, so a dispose/'exit' interleaving can never
	// double-stop workers or double-run the durable-state closes.
	let automationCleaned = false;
	const cleanupAutomation = () => {
		if (automationCleaned) return;
		automationCleaned = true;
		automationManager?.stop();
		prMonitorWorker?.stop();
		planSyncWorker?.stop();
		// Issue #2509: stop the opt-in dashboard listener — owner-guarded so a
		// stale dispose from a replaced instance cannot close a newer
		// instance's live listener on the same root (PRR-011 pattern); a null
		// ref (dispose before the deferred start registered) matches nothing,
		// and the in-flight start sees the disposed flag and closes itself.
		dashboardDisposed = true;
		try {
			closeDashboardServerForRootIfOwner(
				bootstrapRoot,
				dashboardHandleRef.current,
			);
		} catch {
			// best-effort by contract
		}
		// Remove THIS instance's per-project worker-handler registry entry
		// (PR #2588, review finding 5): the dispatcher routes subscription
		// events per canonical root, so only this project's entry may go —
		// other live projects' entries must survive this instance's teardown.
		// The expected-handler guard makes a stale dispose arriving after a
		// same-root re-init a no-op instead of stripping the newer
		// instance's registration (final-critic follow-up, this round).
		removePrMonitorWorkerHandler(bootstrapRoot, ensurePrMonitorWorkerRunning);
		prEventCleanup?.();
		prEventDelivery?.unregister();
		prFeedbackLoopRuntimeCleanup?.();
		markSnapshotCoordinationClosing(bootstrapRoot);
		// #2480: durable-state close: flush queued group-commit writes, then
		// closeProjectDb (its own best-effort TRUNCATE→PASSIVE checkpoint is
		// contention-reporting and stays fast, so it is safe on the exit path).
		try {
			closeGroupCommitWriter(bootstrapRoot);
			// Exit handlers cannot await the retained initialization promise. If it
			// is still running, leave the handle to OS process teardown rather than
			// closing it underneath the import transaction.
			if (getSnapshotCoordinationStatus(bootstrapRoot).settled) {
				closeProjectDb(bootstrapRoot);
			}
		} catch {
			// best-effort by contract
		}
	};
	// Register THIS instance's cleanup in the shared once-guarded process
	// dispatcher's registry (issue #2472 W9) — never process.on directly, which
	// accumulated one 'exit' listener per init and never removed any.
	registerProcessExitCleanupDispatcher();
	instanceExitCleanups.set(instanceExitCleanupToken, cleanupAutomation);

	// v6.7 Task 5.7: Config Doctor - run on startup if automation flags permit
	// Runs in background-safe way (non-blocking, no errors propagate)
	// SECURITY: Default is scan-only (autoFix=false). Autofix requires explicit opt-in
	// via config_doctor_autofix capability.
	if (shouldRunOnStartup(automationConfig)) {
		// Autofix is opt-in only - requires explicit config_doctor_autofix capability
		const enableAutofix =
			automationConfig.capabilities?.config_doctor_autofix === true;

		postResolutionTasks.push(() => {
			// Dynamically import to avoid circular dependencies
			return import('./services/config-doctor').then(
				({ runConfigDoctorWithFixes }) => {
					// Default to scan-only mode (autoFix=false) for security
					// Autofix only runs when explicitly enabled via capability
					return runConfigDoctorWithFixes(bootstrapRoot, config, enableAutofix)
						.then((doctorResult) => {
							if (doctorResult.result.findings.length > 0) {
								log('Config Doctor ran on startup', {
									findings: doctorResult.result.findings.length,
									errors: doctorResult.result.summary.error,
									warnings: doctorResult.result.summary.warn,
									appliedFixes: doctorResult.appliedFixes.length,
									autofixEnabled: enableAutofix,
								});

								// Emit advisory for auto-fixable findings.
								// Guarded by config.quiet to avoid stderr writes that bypass the host TUI.
								// Wrapped in try/catch per AGENTS.md invariant #1 (fail-open).
								try {
									const autoFixableCount = doctorResult.result.findings.filter(
										(f) => f.autoFixable,
									).length;
									const appliedCount = doctorResult.appliedFixes.length;

									if (!enableAutofix && autoFixableCount > 0) {
										const msg = `[opencode-swarm] Config Doctor found ${autoFixableCount} auto-fixable issue(s). Run /swarm config doctor --fix to apply.`;
										if (!config.quiet) {
											// biome-ignore lint/suspicious/noConsole: Config Doctor auto-fixable warning — user must see to run --fix
											console.warn(msg);
										} else {
											addDeferredWarning(msg);
										}
									} else if (enableAutofix) {
										// Report what was applied, and — crucially — nudge for any
										// auto-fixable finding NOT applied because it is lossy.
										// Over-length fallback_models is never trimmed silently at
										// startup; the user must opt in via --fix (issue #1886).
										const parts: string[] = [];
										if (appliedCount > 0) {
											parts.push(
												`applied ${appliedCount} fix(es) automatically`,
											);
										}
										const unapplied = Math.max(
											0,
											autoFixableCount - appliedCount,
										);
										if (unapplied > 0) {
											parts.push(
												`${unapplied} auto-fixable issue(s) need explicit review — run /swarm config doctor --fix`,
											);
										}
										if (parts.length > 0) {
											const msg = `[opencode-swarm] Config Doctor: ${parts.join('; ')}.`;
											if (!config.quiet) {
												// biome-ignore lint/suspicious/noConsole: Config Doctor autofix summary — user must see what was fixed / still needs --fix
												console.warn(msg);
											} else {
												addDeferredWarning(msg);
											}
										}
									}
								} catch {
									// Advisory emission must never block startup
								}
							}
						})
						.catch((err) => {
							// Config doctor errors should NOT block startup
							log('Config Doctor error (non-fatal)', {
								error: err instanceof Error ? err.message : String(err),
							});
						});
				},
			);
		});
	}

	// Issue #2509 (Workstream G5): opt-in local mission-control dashboard.
	// The port IS the opt-in — absent config or 0 schedules NOTHING (zero
	// footprint: no task, no listener, no `.swarm/` artifact). When enabled,
	// the listener starts from this wrapper-owned post-resolution queue,
	// never the awaited init path (AGENTS invariant 1); the server unrefs
	// itself and this instance's cleanup closes it, so it can never keep the
	// host alive. The task body carries its own bounded try/catch (#2669
	// belt-and-braces posture): a missing or broken dashboard module degrades
	// to one bounded log line and can never reject the queue.
	//
	// Review round 2 (F-A/D1): the cleanup closes only THIS instance's handle
	// (owner-guarded close — a stale dispose from a replaced instance must
	// never tear down a newer instance's live listener on the same root),
	// and a dispose that lands before the deferred start registers flips the
	// disposed flag so the in-flight start closes itself instead of leaking
	// an unowned listener.
	const dashboardPort = config.dashboard?.port ?? 0;
	const dashboardHandleRef: { current: DashboardHandle | null } = {
		current: null,
	};
	let dashboardDisposed = false;
	if (dashboardPort > 0) {
		postResolutionTasks.push(
			async function dashboardServerPostResolutionTask() {
				try {
					const { startDashboardServer } = await import('./dashboard');
					const handle = await startDashboardServer({
						port: dashboardPort,
						host: '127.0.0.1',
						directory: bootstrapRoot,
					});
					if (!handle.listening) {
						// Disable-with-notice (AC3/AC7): the handle + the
						// `.swarm/dashboard-status.json` notice file carry the
						// signal; surface one bounded advisory too.
						advisoryWarn(
							`Swarm dashboard disabled: port ${dashboardPort} is unavailable (in use or bind failed). Free the port or change dashboard.port in opencode-swarm.json.`,
						);
						return;
					}
					if (dashboardDisposed) {
						// Dispose already ran while this start was in flight —
						// close immediately instead of leaking an unowned
						// listener (unref'd, so it never held the host).
						void handle.close();
						return;
					}
					dashboardHandleRef.current = handle;
					log('swarm dashboard listening (loopback, token-protected)', {
						port: handle.port,
					});
				} catch (err) {
					log('dashboard startup failed (non-fatal)', {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			},
		);
	}

	log('Plugin initialized', {
		maxIterations: config.max_iterations,
		agentCount: Object.keys(agents).length,
		hooks: {
			pipeline: !!pipelineHook['experimental.chat.messages.transform'],
			systemEnhancer:
				!!systemEnhancerHook['experimental.chat.system.transform'],
			compaction: !!compactionHook['experimental.session.compacting'],
			contextBudget: !!contextBudgetHandler,
			commands: true,
			agentActivity: config.hooks?.agent_activity !== false,
			delegationTracker: config.hooks?.delegation_tracker === true,
			guardrails: guardrailsConfig.enabled,
			toolSummarizer: summaryConfig.enabled,
			knowledge: knowledgeConfig.enabled,
		},
		// v6.7 automation flags (scaffold only - not yet active)
		automation: {
			mode: automationConfig.mode,
			capabilities: automationConfig.capabilities,
		},
	});

	// Named transform handlers (issue #2472 W5): every element passed into the
	// two composeHandlers chains below is a NAMED handler (identifier reference
	// or named function expression). Anonymous inline arrows made safeHook's
	// failure log print "unknown" (`fn.name || 'unknown'`), so a failing stage
	// could not be attributed. Bodies are byte-identical to the previous inline
	// arrows — same order, same capture, same behavior; only the binding moved.

	/**
	 * messages.transform stage: delegation-ledger resume + [DIAG] start marker.
	 * Injects the delegation summary when an architect session resumes.
	 */
	/**
	 * messages.transform stage: consent-gated training-content capture
	 * (issue #2486). Read-only observer — NEVER mutates `output.messages`
	 * (invariant 10), never throws, and captures nothing unless a durable,
	 * project-bound consent record exists under `.swarm/training/v1/`.
	 * Plugin-injected guidance carriers are skipped by construction.
	 */
	const messagesTransformTrainingCaptureStep = (
		_input: unknown,
		output: unknown,
	): Promise<void> => {
		return trainingCaptureObserver.observeMessages(
			output as Parameters<typeof trainingCaptureObserver.observeMessages>[0],
		);
	};

	const messagesTransformDelegationLedgerStep = (
		_input: unknown,
		output: unknown,
	): Promise<void> => {
		if (process.env.DEBUG_SWARM)
			// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM diagnostic output — only fires when explicitly enabled
			console.error(`[DIAG] messagesTransform START`);
		// (#1849) The SDK messages.transform input is `{}` — sessionID is
		// NOT on input. Recover it from output.messages[].info.sessionID.
		const mctx = resolveMessageTransformContext(output as MessageArrayLike);
		if (mctx.sessionID) {
			const archAgent = swarmState.activeAgent.get(mctx.sessionID);
			const archSession = swarmState.agentSessions.get(mctx.sessionID);
			const agentName = archAgent ?? archSession?.agentName ?? '';
			if (stripKnownSwarmPrefix(agentName) === ORCHESTRATOR_NAME) {
				try {
					delegationLedgerHook.onArchitectResume(mctx.sessionID);
				} catch {
					/* non-blocking */
				}
			}
		}
		return Promise.resolve();
	};

	type StagedArchitectGuidance = {
		sessionID: string;
		agent: string;
		system: string[];
		deferredRealtimeLearningNudges: string[];
		turnLedgerGeneration?: number;
		systemEnhancerBudgetReceipt?: InjectionBudgetReceipt;
		fenceBudgetReceipt?: InjectionBudgetReceipt;
		deliveryBudgetReceipts: InjectionBudgetReceipt[];
	};
	const stagedArchitectGuidanceByMessages = new WeakMap<
		object,
		StagedArchitectGuidance
	>();
	const settleDeliveryBudgetReceipts = (
		receipts: readonly InjectionBudgetReceipt[],
		action: 'commit' | 'refund',
	): void => {
		for (const receipt of receipts) {
			if (action === 'commit') commitInjectionBudgetReceipt(receipt);
			else refundInjectionBudgetReceipt(receipt);
		}
	};

	/**
	 * Early messages.transform stage for the session-bound architect path.
	 * OpenCode invokes messages.transform before system.transform, so the full
	 * enhancer runs here against a request-local array and is delivered only at
	 * the tail after the other message consumers have finished.
	 */
	const messagesTransformArchitectEnhancerStage = async (
		_input: unknown,
		output: MessageArrayLike,
	): Promise<void> => {
		const messages = output?.messages;
		if (!Array.isArray(messages)) return;
		const mctx = resolveMessageTransformContext(output);
		const sessionID = mctx.sessionID;
		if (!sessionID) return;
		// Compaction is correlated to the immediately following messages pass,
		// regardless of which agent owns that pass. Consume it before the architect
		// predicate so a non-architect summary cannot leave a stale suppression that
		// unexpectedly affects a later architect turn in the same session.
		const compactionPending = _architectCompactionPending.delete(sessionID);
		if (!isSessionBoundArchitect(sessionID, mctx.agent) || compactionPending)
			return;

		const identity = getLiveContextModelIdentity(sessionID);
		const context = identity
			? getLiveContextWindow(sessionID, identity)
			: undefined;
		const model = identity
			? {
					id: identity.modelID,
					providerID: identity.providerID,
					limit: context === undefined ? undefined : { context },
				}
			: undefined;
		const stagedOutput: {
			deliveryBudgetReceipts: InjectionBudgetReceipt[];
			system: string[];
			deferredRealtimeLearningNudges: string[];
			turnLedgerGeneration?: number;
			systemEnhancerBudgetReceipt?: InjectionBudgetReceipt;
			fenceBudgetReceipt?: InjectionBudgetReceipt;
		} = {
			system: [] as string[],
			deliveryBudgetReceipts: [],
			deferredRealtimeLearningNudges: [] as string[],
		};
		const enhancer = architectMessagesEnhancerHook[
			'experimental.chat.system.transform'
		] as
			| ((
					input: unknown,
					output: {
						system: string[];
						deferredRealtimeLearningNudges?: string[];
						turnLedgerGeneration?: number;
						systemEnhancerBudgetReceipt?: InjectionBudgetReceipt;
						fenceBudgetReceipt?: InjectionBudgetReceipt;
					},
			  ) => Promise<void>)
			| undefined;
		try {
			if (typeof enhancer === 'function') {
				await enhancer({ sessionID, model }, stagedOutput);
			}
			const stagedAgent =
				mctx.agent ??
				swarmState.activeAgent.get(sessionID) ??
				swarmState.agentSessions.get(sessionID)?.agentName ??
				'architect';
			stagedArchitectGuidanceByMessages.set(messages, {
				sessionID,
				agent: stagedAgent,
				system: stagedOutput.system,
				deferredRealtimeLearningNudges:
					stagedOutput.deferredRealtimeLearningNudges ?? [],
				turnLedgerGeneration: stagedOutput.turnLedgerGeneration,
				systemEnhancerBudgetReceipt: stagedOutput.systemEnhancerBudgetReceipt,
				fenceBudgetReceipt: stagedOutput.fenceBudgetReceipt,
				deliveryBudgetReceipts: stagedOutput.deliveryBudgetReceipts,
			});
		} catch {
			settleDeliveryBudgetReceipts(
				stagedOutput.deliveryBudgetReceipts,
				'refund',
			);
			if (stagedOutput.systemEnhancerBudgetReceipt) {
				refundInjectionBudgetReceipt(stagedOutput.systemEnhancerBudgetReceipt);
			}
			if (stagedOutput.fenceBudgetReceipt) {
				refundInjectionBudgetReceipt(stagedOutput.fenceBudgetReceipt);
			}
			// The enhancer is advisory; a failed staging pass must not block the
			// host's message transform or alter the persisted conversation.
		}
	};

	/**
	 * Late architect delivery stage. Role filtering and the conditional command
	 * banner operate on the staged strings before one renderable user carrier is
	 * appended, so downstream message consumers never mistake the staged payload
	 * for user speech.
	 */
	const messagesTransformArchitectEnhancerDeliveryStep = async (
		_input: unknown,
		output: MessageArrayLike & {
			messages?: import('./hooks/system-guidance-carrier.js').GuidanceMessage[];
		},
	): Promise<void> => {
		const messages = output?.messages;
		if (!Array.isArray(messages)) return;
		const staged = stagedArchitectGuidanceByMessages.get(messages);
		if (!staged) return;
		stagedArchitectGuidanceByMessages.delete(messages);

		let deliveryConfirmed = false;
		try {
			const stagedOutput = {
				system: staged.system,
				deliveryBudgetReceipts: staged.deliveryBudgetReceipts,
			};
			await roleFilterSystemHook['experimental.chat.system.transform'](
				{
					sessionID: staged.sessionID,
					agent: staged.agent,
					expectedGeneration: staged.turnLedgerGeneration,
				},
				stagedOutput,
			);
			await architectMessagesCommandRuleHook(
				{
					sessionID: staged.sessionID,
					agent: staged.agent,
					expectedGeneration: staged.turnLedgerGeneration,
				},
				stagedOutput,
			);
			const text = stagedOutput.system
				.filter((entry) => entry.trim())
				.join('\n\n');
			const carrier = appendGuidanceCarrier(
				messages,
				'architect-session',
				text,
				{ sessionID: staged.sessionID },
			);
			// Delivery is considered successful only after the final carrier has
			// the exact host-renderable user-role shape.
			if (!deliveredGuidanceDelta(carrier, text)) {
				settleDeliveryBudgetReceipts(staged.deliveryBudgetReceipts, 'refund');
				if (staged.systemEnhancerBudgetReceipt) {
					refundInjectionBudgetReceipt(staged.systemEnhancerBudgetReceipt);
				}
				if (staged.fenceBudgetReceipt) {
					refundInjectionBudgetReceipt(staged.fenceBudgetReceipt);
				}
				return;
			}
			// Settle reservations immediately after the host-renderable carrier is
			// confirmed. Later advisory bookkeeping errors must not roll back a
			// carrier that is already visible to the model.
			if (staged.systemEnhancerBudgetReceipt) {
				commitInjectionBudgetReceipt(staged.systemEnhancerBudgetReceipt);
			}
			if (staged.fenceBudgetReceipt) {
				commitInjectionBudgetReceipt(staged.fenceBudgetReceipt);
			}
			settleDeliveryBudgetReceipts(staged.deliveryBudgetReceipts, 'commit');
			deliveryConfirmed = true;
			for (const sessionID of staged.deferredRealtimeLearningNudges) {
				recordRealtimeLearningNudge(sessionID);
			}
			const carrierTokens = estimateTokens(messageTextOf(carrier));
			const stagedTokens = estimateTokens(text);
			const fenceOverheadTokens = Math.max(0, carrierTokens - stagedTokens);
			if (fenceOverheadTokens > 0) {
				if (staged.sessionID && staged.turnLedgerGeneration !== undefined) {
					recordProducerEmission(
						staged.sessionID,
						'guidance-carrier-fence',
						fenceOverheadTokens,
						0,
						'messages',
						{ expectedGeneration: staged.turnLedgerGeneration },
					);
				}
			}
		} catch {
			if (!deliveryConfirmed) {
				settleDeliveryBudgetReceipts(staged.deliveryBudgetReceipts, 'refund');
				if (staged.systemEnhancerBudgetReceipt) {
					refundInjectionBudgetReceipt(staged.systemEnhancerBudgetReceipt);
				}
				if (staged.fenceBudgetReceipt) {
					refundInjectionBudgetReceipt(staged.fenceBudgetReceipt);
				}
			}
			// Guidance is fail-open at this boundary; the host still receives the
			// unmodified real message array.
		}
	};

	/**
	 * messages.transform stage: scan latest architect-authored message for
	 * KNOWLEDGE_APPLIED / KNOWLEDGE_IGNORED / KNOWLEDGE_CONTRADICTED /
	 * KNOWLEDGE_VIOLATED markers and record each via the dedup-aware path.
	 * Best-effort; never throws.
	 */
	const messagesTransformKnowledgeApplicationScanStep = (
		_input: unknown,
		output: unknown,
	): Promise<void> => {
		try {
			// (#1849) sessionID from output.messages[].info, not input.
			const mctx = resolveMessageTransformContext(output as MessageArrayLike);
			return knowledgeApplicationTransformScan(
				bootstrapRoot,
				output as {
					messages?: import('./hooks/knowledge-types.js').MessageWithParts[];
				},
				mctx.sessionID,
			);
		} catch {
			return Promise.resolve();
		}
	};

	/**
	 * messages.transform stage: scan for skill propagation warnings and
	 * compliance tracking.
	 */
	const messagesTransformSkillPropagationScanStep = (
		_input: unknown,
		output: unknown,
	): Promise<void> => {
		try {
			if (!skillPropagationConfig.enabled) {
				return Promise.resolve();
			}
			// (#1849) sessionID from output.messages[].info, not input.
			const mctx = resolveMessageTransformContext(output as MessageArrayLike);
			return skillPropagationTransformScan(
				bootstrapRoot,
				output as {
					messages?: import('./hooks/knowledge-types.js').MessageWithParts[];
				},
				mctx.sessionID,
				skillPropagationConfig,
			);
		} catch {
			return Promise.resolve();
		}
	};

	/**
	 * messages.transform final structure-mutating stage: materialize any
	 * remaining role:'system' entries into user-role guidance carriers (issue
	 * #2526). The pinned host's converter drops role:'system' entries on this
	 * surface and throws on flat entries without `parts`, so every plugin
	 * producer now splices carriers directly and this boundary converts — or
	 * drops — anything that still arrives as a system entry from an
	 * un-migrated or third-party injector. Handles both the production
	 * `{info,parts}` shape and the flat `{role,content}` shape (issue #1778
	 * H1). MUST mutate `output.messages` IN PLACE (issue #1619): the host
	 * discards this hook's return value and afterwards reads its own local
	 * message array — a rebind never reaches the model. See
	 * `materializeSystemGuidanceInPlace`.
	 */
	const messagesTransformSystemGuidanceMaterializeStep = (
		_input: unknown,
		output: {
			messages?: import('./hooks/messages-transform.js').Message[];
		},
	): Promise<void> => {
		if (Array.isArray(output.messages)) {
			materializeSystemGuidanceInPlace(output.messages);
		}
		if (process.env.DEBUG_SWARM)
			// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM diagnostic output — only fires when explicitly enabled
			console.error(`[DIAG] messagesTransform DONE`);
		return Promise.resolve();
	};

	/** Final request-boundary partition: real conversation first, carriers last. */
	const messagesTransformGuidanceCarrierOrderStep = (
		_input: unknown,
		output: { messages?: GuidanceMessage[] },
	): Promise<void> => {
		if (Array.isArray(output?.messages)) {
			moveGuidanceCarriersToEnd(output.messages);
		}
		return Promise.resolve();
	};

	/** system.transform stage: [DIAG] start marker. */
	const systemTransformStartDiagnostic = async (
		_input: unknown,
		_output: unknown,
	): Promise<void> => {
		if (process.env.DEBUG_SWARM)
			// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM diagnostic output — only fires when explicitly enabled
			console.error(`[DIAG] systemTransform START`);
	};

	/** system.transform stage: [DIAG] marker after the system enhancer. */
	const systemTransformEnhancerDoneDiagnostic = async (
		_input: unknown,
		_output: unknown,
	): Promise<void> => {
		if (process.env.DEBUG_SWARM)
			// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM diagnostic output — only fires when explicitly enabled
			console.error(`[DIAG] systemTransform enhancer DONE`);
	};

	/** system.transform stage: heartbeat, throttled to 30s per session. */
	const systemTransformHeartbeatStep = (
		input: unknown,
		_output: unknown,
	): Promise<void> => {
		try {
			const { sessionID } = input as { sessionID?: string };
			if (!sessionID) return Promise.resolve();
			const lastTime = _heartbeatTimers.get(sessionID);
			if (Date.now() - (lastTime ?? 0) > 30_000) {
				_heartbeatTimers.set(sessionID, Date.now());
				// FIFO-cap the KEY count to bound memory (mirrors
				// latestAssistantUsageBySession). Values are timestamps, so no
				// clearInterval/clearTimeout is needed on eviction. The
				// just-inserted key guard (#2482 / #2244) keeps the fresh
				// entry from evicting itself at the cap.
				capSessionMap(
					_heartbeatTimers,
					MAX_TRACKED_HEARTBEAT_SESSIONS,
					sessionID,
				);
				telemetry.heartbeat(sessionID);
			}
		} catch {
			// never throws
		}
		return Promise.resolve();
	};

	let knowledgeWritesDrain: Promise<void> | undefined;

	return {
		name: 'opencode-swarm',
		// Issue #4129: explicit agent model pins for the v2 registration snapshot
		// (see the computation next to `getAgentConfigs`). v1 hosts ignore the
		// unknown key; the v2 adapter seeds its per-owner snapshot from it.
		agentModelPins,

		// #2480: durable-state close hook. The Hooks type declares
		// `dispose?` (@opencode-ai/plugin dist/index.d.ts); whether the host
		// invokes it is not verifiable from this repo, so it is best-effort
		// with the process-exit close in `cleanupAutomation` as the backstop.
		// Inert if never called, correct if called: flush queued group-commit
		// writes, TRUNCATE→PASSIVE checkpoint, close the canonical handle.
		// Issue #2472 W9 extended it to full lifecycle ownership: stop the
		// workers via the shared idempotent cleanup, remove this instance from
		// the exit-cleanup registry (removing the shared process listeners when
		// the registry empties), and evict this project's scoped pooled
		// provider handles.
		dispose: async (): Promise<void> => {
			// PR #2588 bot finding 7 (#2472 W4): fence this project's deferred
			// maintenance scans (doc-index directory walk / dark-matter git
			// scan + `.swarm` writes, scheduled by the system-enhancer
			// transform that was created for ctx.directory). A pending or
			// in-flight background task must not fire into — or keep writing
			// artifacts for — a directory whose plugin instance is being torn
			// down. Best-effort and fail-open: cancellation is bookkeeping
			// only and must never block teardown; a future re-init for the
			// same directory (new system-enhancer instance) un-serves it.
			disposeParkedReconcileRunner?.();
			try {
				cancelDeferredMaintenanceScans(bootstrapRoot);
			} catch (err) {
				log('dispose deferred-scan cancellation failed (non-fatal)', {
					error: err instanceof Error ? err.message : String(err),
				});
			}
			// Stop automation manager / pr monitor / plan sync workers, PR event
			// subscribers + delivery, and the durable snapshot/db state.
			// Idempotent: safe even if the 'exit' dispatcher already ran it.
			cleanupAutomation();
			// Remove THIS instance's registration; when the registry empties,
			// remove the shared process listeners so repeated init/dispose
			// cycles cannot accumulate them.
			releaseInstanceObservability();
			instanceExitCleanups.delete(instanceExitCleanupToken);
			if (instanceExitCleanups.size === 0 && processExitCleanupRegistered) {
				process.off('exit', runInstanceExitCleanups);
				for (const { signal, handler } of processSignalCleanupHandlers) {
					process.off(signal, handler);
				}
				processSignalCleanupHandlers = [];
				processExitCleanupRegistered = false;
			}
			// Scoped provider eviction (issue #2472 W9): force-close only THIS
			// project's pooled memory provider handles via evictAndClose. Never
			// the global pool-clearing variant — the module-level pool is shared
			// process-wide and other projects' handles must survive this
			// instance's teardown.
			evictAndClose(bootstrapRoot);
			try {
				await closeSnapshotCoordinationInitialization(bootstrapRoot);
				closeGroupCommitWriter(bootstrapRoot);
				closeProjectDb(bootstrapRoot);
			} catch (err) {
				log('dispose durable-state close failed (non-fatal)', {
					error: err instanceof Error ? err.message : String(err),
				});
			}
			// Last: while snapshot coordination is closing, a new instance of this
			// root cannot start. The tracked writes use files only; an injection run
			// still in flight can reopen the DB (loadPlan), as it could before.
			// Kept after a timeout only, so a repeated dispose does not wait for a
			// hung write again but does wait for work that is new since a success.
			knowledgeWritesDrain ??= withTimeoutSignal(
				(signal) => drainKnowledgeInjectionWrites(bootstrapRoot, signal),
				KNOWLEDGE_WRITES_DISPOSE_TIMEOUT_MS,
				new Error(
					`knowledge bookkeeping still running after ${KNOWLEDGE_WRITES_DISPOSE_TIMEOUT_MS}ms`,
				),
			)
				.then(() => {
					knowledgeWritesDrain = undefined;
				})
				.catch((err: unknown) => {
					log('dispose knowledge-write drain failed (non-fatal)', {
						error: err instanceof Error ? err.message : String(err),
					});
				});
			await knowledgeWritesDrain;
		},

		// Register all agents
		agent: agents,

		// Register tools, respecting knowledge.enabled config
		tool: buildPluginToolObject(
			agentDefinitionMap,
			config,
			evaluationModelDispatcher,
			reviewModelDispatcher,
			instanceGeneratedAgentNames,
			reviewAgentModelRegistry,
			getActiveReviewAgentName,
			backgroundSubagentsEnabled,
			PACKAGE_ROOT,
		),

		// Observe and ingest trusted background-subagent terminal signals. Errors
		// are caught locally so completion handling can never block event delivery
		// or plugin load. The observer is gated by the effective tracking setting.
		event: async (input: { event: unknown }): Promise<void> => {
			try {
				const rememberedUsage = rememberAssistantUsageEvent(input);
				if (rememberedUsage) {
					const corrected = emitPendingCostCorrection(
						rememberedUsage.sessionId,
						rememberedUsage.raw,
					);
					if (!corrected) {
						schedulePendingCostCorrectionRecovery(rememberedUsage);
					}
				}
				const lifecycleEvent = input.event as
					| {
							type?: string;
							properties?: {
								sessionID?: string;
								sessionId?: string;
								id?: string;
								status?: string | { type?: string };
								part?: {
									id?: string;
									sessionID?: string;
									callID?: string;
									type?: string;
									tool?: string;
									state?: {
										metadata?: {
											sessionId?: string;
										};
									};
								};
								info?: { id?: string; sessionID?: string };
							};
					  }
					| undefined;
				if (lifecycleEvent?.type === 'message.part.updated') {
					const part = lifecycleEvent.properties?.part;
					const metadata = part?.state?.metadata;
					// Scope-activation event sourcing: the PARENT is the SDK-typed
					// `part.sessionID` — the Task ToolPart lives in the parent
					// (architect) session's message stream, and `sessionID` is required
					// on every Part variant (same sourcing as the background
					// completion-observer). The CHILD is `state.metadata.sessionId`,
					// the key opencode's task tool emits at v1.1.x (upstream dev also
					// adds metadata.parentSessionId, but 1.1.x-era runtimes never emit
					// it — gating on it left bindings stuck at pending_child and every
					// default-mode coder write failing SCOPE_NOT_DECLARED). Metadata is
					// tool-controlled, so it is never trusted for the parent identity;
					// empty/whitespace ids fail closed (no activation, no fallback).
					const eventParentSessionID =
						typeof part?.sessionID === 'string' && part.sessionID.trim() !== ''
							? part.sessionID
							: undefined;
					const eventChildSessionID =
						typeof metadata?.sessionId === 'string' &&
						metadata.sessionId.trim() !== ''
							? metadata.sessionId
							: undefined;
					if (
						part?.type === 'tool' &&
						typeof part?.tool === 'string' &&
						isTaskToolId(part.tool) &&
						typeof part.callID === 'string' &&
						part.callID.trim() !== '' &&
						eventParentSessionID !== undefined &&
						eventChildSessionID !== undefined &&
						eventParentSessionID !== eventChildSessionID
					) {
						await delegationGateHooks.taskMetadata({
							callID: part.callID,
							parentSessionID: eventParentSessionID,
							childSessionID: eventChildSessionID,
						});
						bindPendingTaskModelRouteChild({
							parentSessionID: eventParentSessionID,
							callID: part.callID,
							childSessionID: eventChildSessionID,
						});
						const fullAutoRunState = loadFullAutoRunState(
							bootstrapRoot,
							eventParentSessionID,
						);
						if (fullAutoRunState?.runGeneration !== undefined) {
							bindFullAutoSevereChildSession({
								childSessionID: eventChildSessionID,
								parentSessionID: eventParentSessionID,
								parentCallID: part.callID,
								generation: fullAutoRunState.runGeneration,
							});
						}
					}
				}
				if (lifecycleEvent?.type === 'session.error') {
					const properties = lifecycleEvent.properties as
						| Record<string, unknown>
						| undefined;
					const childSessionID =
						typeof properties?.sessionID === 'string'
							? properties.sessionID
							: typeof properties?.sessionId === 'string'
								? properties.sessionId
								: typeof properties?.info === 'object' &&
										properties.info &&
										typeof (properties.info as { id?: unknown }).id === 'string'
									? ((properties.info as { id: string }).id ?? '')
									: '';
					const route = childSessionID
						? resolveTaskRouteForChildSession(childSessionID)
						: undefined;
					// Issue #2989 review (F-001): the no-route (primary-session)
					// arm resolves from the chat-boundary-recorded agent FIRST —
					// the shared activeAgent pointer is reset to the bare
					// orchestrator name by every Task-tool completion, which
					// would misresolve a same-turn provider error for a
					// swarm-prefixed primary agent onto the wrong (or an empty)
					// chain.
					// #3331: for a routed Task child, the route's dispatched (trimmed)
					// name is the identity the chat boundary reports
					// (String(input.agent) equals the subagent_type), so it is
					// resolved FIRST — a machinery-recorded bare-role pointer
					// (agentSessions/activeAgent) or the stripped `route.role`
					// can resolve a DIFFERENT primary, and the resulting chain
					// signature mismatch silently discards the advance below.
					const routeModel = resolveTaskRouteModelChain(
						route
							? (route.agentName ??
									swarmState.activeAgent.get(childSessionID) ??
									swarmState.agentSessions.get(childSessionID)?.agentName ??
									route.role)
							: (resolveSessionChatAgent(childSessionID) ??
									swarmState.activeAgent.get(childSessionID) ??
									swarmState.agentSessions.get(childSessionID)?.agentName),
					);
					const errorSignal = extractSessionErrorSignal(properties);
					if (
						route &&
						routeModel &&
						errorSignal &&
						isRetryableProviderFailure(classifyProviderFailure(errorSignal))
					) {
						const routedAdvance = advancePendingTaskModelRoute({
							childSessionID,
							role: route.role,
							actionDigest: route.actionDigest,
							primaryModel: routeModel.primaryModel,
							fallbackModels: routeModel.fallbackModels,
						});
						// Issue #3022 (AC3): on v2 hosts the advanced model has no
						// output.message.model surface to land on — rewrite the
						// REGISTERED agent's model reference (exact name; the v2
						// editor is create-or-update and a bare role key would
						// mint a phantom agent on multi-swarm configs). No-op on v1.
						if (routedAdvance?.accepted && !routedAdvance.exhausted) {
							// #3029 review F-003: fallbackIndex counts positions in the
							// NORMALIZED chain (deduped, parse-filtered), so it must index
							// the chain's own modelString — indexing the raw fallback list
							// mismaps when a fallback duplicates the primary or is
							// unparseable (applies the failing primary or skips a valid
							// fallback).
							// #3029 review F-002: the v2 apply is host-global (sticky until
							// restart), so only apply it for the sticky-appropriate error
							// classes — the retired/unavailable-model scenario this
							// surface exists for, or quota exhaustion — never for a single
							// transient timeout/5xx.
							const stickyEligible = isStickyModelError(errorSignal);
							const chainModel = routedAdvance.modelString;
							if (
								stickyEligible &&
								typeof chainModel === 'string' &&
								chainModel.length > 0
							) {
								// #3331: the advance arm may resolve the chain from
								// a RAW name whose spelling is not a roster key
								// (e.g. `code-coder` with the roster keyed by
								// `coder`, or a case variant). The v2 editor is
								// create-or-update, so applying an unregistered
								// spelling would mint a phantom agent. Resolve the
								// REGISTERED key and apply that (never the raw
								// spelling after a case-insensitive match).
								const routedApply = resolveRegisteredRosterAgentKey(
									agents,
									routeModel.exactAgentName,
								);
								if (routedApply.registeredName) {
									void applyV2AgentModelOverride(
										routedApply.registeredName,
										chainModel,
									);
								} else if (routedApply.ambiguous) {
									// #3617 review PRR-001: case-colliding roster
									// keys — skip rather than silently writing
									// whichever colliding key hashed first.
									logV2ApplySkip(
										`v2 model apply skipped: registered roster keys collide case-insensitively for ${sanitizeDiagnosticScope(routeModel.exactAgentName)}`,
									);
								} else {
									// #3617 review F-02: an unregistered spelling
									// skips the v2 apply observably (the advance
									// itself remains recorded; v1 hosts apply it
									// at the chat boundary and log nothing here).
									logV2ApplySkip(
										`v2 model apply skipped: no registered roster key for ${sanitizeDiagnosticScope(routeModel.exactAgentName)} (init-time roster snapshot)`,
									);
								}
							}
						}
					} else if (
						!route &&
						routeModel &&
						routeModel.fallbackModels.length > 0 &&
						errorSignal &&
						isRetryableProviderFailure(classifyProviderFailure(errorSignal))
					) {
						// Issue #2989: a session with NO Task route is a
						// primary/host-driven session (the user's own chat).
						// The classifier already recognizes the provider text
						// (e.g. GitHub Copilot's 429 quota-exceeded envelope,
						// extracted from error.data per #2529), but before this
						// branch the error was silently dropped: every fallback
						// advance surface required a plugin-owned dispatch
						// identity. Advance the session's own role-scoped chain
						// (sticky for the session; see
						// clearPendingTaskModelRoutesForSession's
						// 'invocation' mode) and apply it at the next
						// chat.message boundary below.
						const advanced = advanceSessionFallbackSelection({
							sessionID: childSessionID,
							role: routeModel.role,
							swarmID: routeModel.swarmID,
							primaryModel: routeModel.primaryModel,
							fallbackModels: routeModel.fallbackModels,
						});
						const reason = providerFallbackReason(errorSignal);
						const reasonLabel =
							reason === 'unavailable' ? 'model-unavailable' : reason;
						telemetry.modelFallback(
							childSessionID,
							routeModel.role,
							routeModel.primaryModel ?? 'unknown',
							advanced.modelString ?? 'exhausted',
							reason,
						);
						const session = swarmState.agentSessions.get(childSessionID);
						if (session) {
							if (advanced.exhausted) {
								pushAdvisory(
									session,
									`MODEL FALLBACK: [primary-model-fallback-exhausted:${routeModel.role}] all configured fallback models for ${routeModel.role} failed after a provider ${reasonLabel} error; staying on the session's selected model.`,
									{
										dedupeKey: `[primary-model-fallback-exhausted:${routeModel.role}]`,
									},
								);
							} else if (advanced.accepted && advanced.modelString) {
								// #3617 review PRR-007: on a v2 host the sticky
								// apply below is gated on a REGISTERED roster
								// key — when that apply will not land, do not
								// tell the user the model switched. On v1 the
								// chat-boundary override applies the session
								// fallback regardless of the roster key, so the
								// advisory stays.
								const noRouteSurface = hasV2AgentTransformSurface();
								const noRouteSticky = isStickyModelError(errorSignal);
								const noRouteApply = noRouteSticky
									? resolveRegisteredRosterAgentKey(
											agents,
											routeModel.exactAgentName,
										)
									: {};
								const v2ApplyLands =
									noRouteSurface && noRouteApply.registeredName !== undefined;
								if (!noRouteSurface || v2ApplyLands) {
									pushAdvisory(
										session,
										`MODEL FALLBACK: [primary-model-fallback:${routeModel.role}] switching ${routeModel.role} from configured primary ${routeModel.primaryModel ?? 'unknown'} to ${advanced.modelString} after a provider ${reasonLabel} error; the next message uses the fallback.`,
										{
											dedupeKey: `[primary-model-fallback:${routeModel.role}]`,
										},
									);
								}
								// Issue #3022 (AC3): apply the advanced model on v2
								// hosts by rewriting the REGISTERED agent's model
								// reference (no-op on v1, where the chat-boundary
								// override owns application). #3029 review F-002: the
								// v2 apply is host-global (sticky until restart), so
								// gate it to the sticky-appropriate error classes —
								// retired/unavailable model or quota — never a single
								// transient timeout/5xx.
								if (noRouteSticky) {
									// #3331 (same gate as the routed arm): the
									// editor is create-or-update — apply only
									// through a REGISTERED roster key. #3617
									// review PRR-001: exact key first, unique
									// case-insensitive match second, ambiguity
									// refused; PRR-007/F-02: a skipped apply is
									// observable, never silent.
									if (noRouteApply.registeredName) {
										void applyV2AgentModelOverride(
											noRouteApply.registeredName,
											advanced.modelString,
										);
									} else if (noRouteApply.ambiguous) {
										logV2ApplySkip(
											`v2 model apply skipped: registered roster keys collide case-insensitively for ${sanitizeDiagnosticScope(routeModel.exactAgentName)}`,
										);
									} else if (noRouteSurface) {
										log(
											`v2 model apply skipped: no registered roster key for ${sanitizeDiagnosticScope(routeModel.exactAgentName)} (init-time roster snapshot)`,
										);
									}
								}
							}
						}
						// Unknown identity (error before any chat.message recorded
						// it and no activeAgent/agentSessions entry exists):
						// routeModel above is null and the whole branch is a
						// silent no-op — fail-open, identical to the pre-fix
						// behavior for that session.
					}
				}
				const lifecycleStatus = lifecycleEvent?.properties?.status;
				const isTerminalSessionEvent =
					lifecycleEvent?.type === 'session.deleted' ||
					lifecycleEvent?.type === 'session.removed' ||
					lifecycleEvent?.type === 'session.idle' ||
					lifecycleEvent?.type === 'session.error' ||
					(lifecycleEvent?.type === 'session.status' &&
						(lifecycleStatus === 'idle' ||
							(typeof lifecycleStatus === 'object' &&
								(lifecycleStatus.type === 'idle' ||
									lifecycleStatus.type === 'error'))));
				// r13 (F5): each independent event consumer is isolated — a throwing
				// sibling must never starve the durable completion observer (or any
				// other consumer) of this event. Failures surface through the
				// deferred warning buffer with a per-consumer cooldown.
				//
				// r14 audit repair (P1-7): the fan-out is STAGED, and the durable
				// completion observer is PRIORITIZED into the first stage.
				//
				// Ordering-dependency analysis (the reason this is a staged fan-out
				// and not one parallel pool):
				//  - background-completion-observer acts ONLY on
				//    `message.part.updated` synthetic task envelopes.
				//  - terminal-session-event acts ONLY on `session.*` lifecycle
				//    events — event-type-DISJOINT from the observer, so the two can
				//    never act on the same event (its maintenance pass touches the
				//    same durable delegation store, but only on session events,
				//    where the observer is a no-op — and the store's CAS/leases
				//    fence even cross-event concurrency).
				//  - pr-workflow-session-resolver mutates ONLY its private
				//    child→parent map (session.created/updated observation).
				//  - pr-event-idle-delivery acts ONLY on `session.idle` (also
				//    event-type-disjoint from the observer).
				//  These four run in PARALLEL in stage 1 — no shared mutation
				//  surface on any single event.
				//  - pr-workflow-response-gate is the ONE consumer with a potential
				//  shared surface (PR-workflow session/advisory state) relative to
				//  the observer, so it stays SEQUENTIAL — in stage 2, AFTER the
				//  observer, so it now observes post-settlement state (previously
				//  it ran before the observer and could act on stale lane state).
				//
				// Timing effect: a hanging sibling can no longer delay the durable
				// observer at all (worst case was 4 × 10 s of sequential advisory
				// siblings ahead of it; now it starts immediately and the gate adds
				// at most one 10 s stage after). A promise abandoned by a deadline
				// keeps running (documented on dispatchEventConsumerIsolated); its
				// late durable effects are fenced by the closeout-step leases and
				// the idempotent sinks (r14 P1-4).
				await dispatchEventFanoutStages([
					[
						{
							// The durable completion consumer — isolated like every
							// sibling so a failure here is contained and VISIBLE (its
							// own replay machinery recovers the completion later). It
							// runs FIRST and on a LARGER budget: its
							// settlement/ingestion chain performs real durable work.
							name: 'background-completion-observer',
							run: () => backgroundCompletionObserver.event(input),
							deadlineMs: BACKGROUND_COMPLETION_CONSUMER_DEADLINE_MS,
						},
						{
							name: 'terminal-session-event',
							run: async () => {
								if (isTerminalSessionEvent) {
									const properties = lifecycleEvent.properties;
									const sessionID =
										properties?.sessionID ??
										properties?.sessionId ??
										properties?.info?.sessionID ??
										properties?.info?.id ??
										properties?.id;
									// session.idle / session.error / status-idle are NOT terminal
									// for scope ownership. A delegated coder child that ends its
									// turn while a background shell (or any deferred work) is
									// still in flight goes idle MID-TASK and wakes on the
									// completion notification; revoking its scope binding and
									// currentTaskId at idle is the "task-correlated write scope
									// detached mid-task" defect (SCOPE_NOT_DECLARED 'task
									// unknown' right after a background-shell completion
									// notification — 2.15/3.8/3.11 field incidents; idle without
									// a background wait never tickled it, which is why it looked
									// intermittent). Only true removal (session.deleted /
									// session.removed) revokes scope. An abandoned binding
									// keeps its 60-min TTL in memory and is also ended by
									// the dispatch lifecycle and endAgentSession (close /
									// lean runner); on disk it stays live, and the same
									// owner session can revive it for up to 24 h after
									// lapse (each revival re-arms the 60-min TTL). The v2
									// adapter already refuses to map live
									// busy/retry to session.idle for the same class (#3022) —
									// this closes the genuine-idle gap on the consumer side.
									const isSessionRemoval =
										lifecycleEvent.type === 'session.deleted' ||
										lifecycleEvent.type === 'session.removed';
									if (sessionID) {
										if (isSessionRemoval) {
											delegationGateHooks.sessionEnded(sessionID, true);
										}
										if (isSessionRemoval) {
											// Exact-owner cleanup: a deleted session can never consume the
											// one-shot bridge marker, so release it at the terminal event.
											_architectCompactionPending.delete(sessionID);
											// Session deletion is an exact-owner terminal boundary. Keep gate
											// terminalization and receipt cleanup independent and fail-open so a
											// foreign active gate or unavailable stash inventory cannot undo the
											// durable owner-state cleanup.
											try {
												await terminalizePrWorkflowGateForSession(
													bootstrapRoot,
													sessionID,
												);
											} catch {
												warn(
													'PR workflow gate terminalization on session deletion failed (non-fatal)',
												);
											}
											try {
												const reconciliation =
													reconcilePrWorkflowCheckoutReceipts(
														bootstrapRoot,
														sessionID,
													);
												const summary = await withTimeout(
													reconciliation,
													SESSION_DELETION_RECEIPT_RECONCILIATION_EVENT_DEADLINE_MS,
													new Error(
														'PR workflow checkout receipt reconciliation exceeded the session-deletion event budget',
													),
												);
												log(
													'PR workflow checkout receipts reconciled on session deletion',
													{
														inspected: summary.inspectedReceiptCount,
														collected: summary.collectedStashOids.length,
														retiredMissing:
															summary.retiredMissingStashOids.length,
														preserved: summary.preservedStashOids.length,
														failures: summary.failures.length,
													},
												);
											} catch {
												warn(
													'PR workflow checkout receipt reconciliation on session deletion failed or exceeded its event budget (non-fatal)',
												);
											}
											if (bootstrapStateWritesEnabled) {
												deleteSnapshotSessionRows(bootstrapRoot, sessionID);
											}
											clearPendingTaskModelRoutesForSession(sessionID);
											clearSessionActionCircuits(sessionID);
											clearFullAutoSevereSession(sessionID);
										}
										// Issue #2104 — maintenance point P3: a closed/idle
										// session is a listed runtime maintenance trigger (a
										// parent that dies without a later dispatch must not
										// strand reservations). Opt-in only; bounded by the
										// maintenance service's own tight lock bound and
										// fail-open — failures are recorded in the durable
										// facts ring, never fatal to the event hook.
										if (
											backgroundSubagentsEnabled &&
											bootstrapStateWritesEnabled
										) {
											try {
												await maintainBackgroundDelegationsOnSessionEvent();
											} catch {
												// observation only; the facts ring records it
											}
										}
										// Communication debug-log lifecycle (the consumer-anchored
										// "resolved entries are removed" policy, made programmatic):
										// a closed/idle session is a listed maintenance trigger, so
										// the same event prunes incident entries whose closure is
										// durably provable (every named task's evidence complete).
										// Bounded (1 MB read cap + mtime memo) and fail-open; unclear
										// entries are NEVER auto-removed — they are the audited
										// prune_communication_log tool's AI-release worklist.
										try {
											const { pruneCommunicationLog } = await import(
												'./maintenance/communication-log.js'
											);
											await pruneCommunicationLog(bootstrapRoot);
										} catch {
											// fail-open: the log is prose, never control flow
										}
										// Issue #2045 crash recovery (blocking lanes): NOT gated
										// on backgroundSubagentsEnabled — blocking dispatch_lanes
										// runs regardless of that flag, so its only terminal-receipt
										// recovery path must too. Bounded (64-record cap + 5s
										// admission budget), fail-open, near-zero cost on an empty
										// or fully-recovered ledger.
										try {
											const { recoverTerminalLaneReceipts } = await import(
												'./background/delegation-lifecycle.js'
											);
											await recoverTerminalLaneReceipts(bootstrapRoot);
										} catch {
											// fail-open — recovery must never break the event hook
										}
									}
								}
							},
						},
						{
							name: 'pr-workflow-session-resolver',
							run: () => prWorkflowSessionResolver.observeEvent(input),
						},
						{
							// PR wake delivery: session.idle flushes that session's
							// queued PR events. No-op unless prompt-mode delivery is
							// registered.
							name: 'pr-event-idle-delivery',
							run: async () => {
								if (prEventDelivery) {
									const evt = input.event as
										| {
												type?: string;
												properties?: { sessionID?: string };
												data?: { sessionID?: string };
										  }
										| undefined;
									const idleSessionID =
										evt?.properties?.sessionID ?? evt?.data?.sessionID;
									if (
										evt?.type === 'session.idle' &&
										typeof idleSessionID === 'string'
									) {
										prEventDelivery.noteSessionIdle(
											idleSessionID,
											ctx.directory,
										);
									}
								}
							},
						},
					],
					[
						{
							// r13 (F5): a throwing PR-workflow gate must never starve the
							// durable completion observer — isolate it. r14 (P1-7): it
							// runs AFTER the observer (stage 2) so it observes
							// post-settlement state; it stays sequential because it is
							// the one consumer with a potential shared session-state
							// surface relative to the observer.
							name: 'pr-workflow-response-gate',
							run: () => prWorkflowResponseGate.event(input),
						},
					],
				]);
			} catch (err) {
				warn(
					`[swarm] event hook error: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		},

		// Configure OpenCode - merge agents into config
		config: async (opencodeConfig: Record<string, unknown>) => {
			// #2910 W3: the body lives in the shared module-scope builder
			// (applySwarmRegistrationTables) so the v2 fresh-tables path
			// (buildV2RegistrationTables) reproduces the EXACT registration
			// inputs from one source; v1 behavior is byte-equivalent.
			applySwarmRegistrationTables(opencodeConfig, agents, {
				directory: ctx.directory,
				lanePermissions: config?.worktree?.lane_permissions ?? 'scoped_allow',
				autoSelectArchitect: config?.auto_select_architect,
			});
		},

		// Inject phase reminders before API calls. The startup-contract
		// observation wrapper (#2670) returns the composed handler's own
		// result untouched and only records the first-turn interval when the
		// invocation settles — no extra awaits, no argument writes, no
		// rebinding (invariant 10 in-place mutation contract unaffected).
		'experimental.chat.messages.transform': withStartupFirstUseTracking(
			'first_turn',
			undefined,
			composeHandlers(
				...[
					// #3364 FIRST: gate the turn on bundled-skill materialization so
					// the architect MODE self-load read cannot race the deferred copy.
					// Single shared wait, fail-open, no input/output mutation.
					bundledSkillsFirstTurnGate,
					// OpenCode runs messages.transform before system.transform. Stage
					// session-bound architect guidance against this request's live array.
					messagesTransformArchitectEnhancerStage,
					// #2486 (D7): consent-gated training capture (read-only, fail-open).
					messagesTransformTrainingCaptureStep,
					// Delegation ledger: inject summary when architect session resumes
					messagesTransformDelegationLedgerStep,
					pipelineHook['experimental.chat.messages.transform'],
					contextBudgetHandler,
					initOrphanRecoveryAdvisoryHook.messagesTransform,
					durableBackgroundAdvisoryMessagesTransform,
					fullAutoInterceptHook?.messagesTransform,
					ccCommandInterceptHook?.messagesTransform,
					delegationGateHooks.messagesTransform,
					issueTraceHook.messagesTransform,
					delegationSanitizerHook,
					memoryLifecycleHooks.messagesTransform,
					knowledgeInjectorHook, // v6.17 knowledge injection
					// v2: scan latest architect-authored message for KNOWLEDGE_APPLIED
					// / KNOWLEDGE_IGNORED / KNOWLEDGE_CONTRADICTED /
					// KNOWLEDGE_VIOLATED markers and record
					// each via the dedup-aware path. Best-effort; never throws.
					messagesTransformKnowledgeApplicationScanStep,
					// v2: scan for skill propagation warnings and compliance tracking
					messagesTransformSkillPropagationScanStep,
					// Deliver staged architect guidance only after all message consumers
					// have completed their last-user/last-message scans.
					messagesTransformArchitectEnhancerDeliveryStep,
					// Final structure-mutating handler: materialize any remaining
					// role:'system' entries into user-role guidance carriers (issue
					// #2526). The pinned host's converter drops role:'system' entries
					// on this surface and throws on flat entries without `parts`, so
					// every plugin producer now splices carriers directly and this
					// boundary converts — or drops — anything that still arrives as a
					// system entry from an un-migrated or third-party injector.
					// Handles both the production `{info,parts}` shape and the flat
					// `{role,content}` shape (issue #1778 H1).
					//
					// MUST mutate `output.messages` IN PLACE (issue #1619). The host
					// discards this hook's return value and afterwards reads its own
					// local message array — a rebind never reaches the model. See
					// `materializeSystemGuidanceInPlace`.
					messagesTransformSystemGuidanceMaterializeStep,
					// Terminal structure mutation: keep the persisted conversation prefix
					// stable and move all plugin guidance carriers to the request tail.
					messagesTransformGuidanceCarrierOrderStep,
					// #2107 §3: final context accounting. Runs AFTER the terminal carrier
					// partition (the last STRUCTURE-mutating handler). Read-mostly:
					// measures the final model-visible surface once, resolves the real
					// model limit through the same ladder physical pruning uses, records
					// the snapshot in session state + telemetry, and may prepend ONE
					// bounded advisory warning in place to the last user message. The
					// handler order (advisory drain < memory < knowledge < consolidation <
					// accounting) is pinned by tests/unit/hooks/hook-composition-order.test.ts.
					finalContextAccountingStep,
				].filter((fn): fn is NonNullable<typeof fn> => Boolean(fn)),
				// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
			) as any,
			// biome-ignore lint/suspicious/noExplicitAny: observation wrapper preserves the any-typed hook surface
		) as any,

		// Correctness boundary: while a durable PR workflow gate exists, architect
		// text is prepended with a workflow-active banner so it cannot masquerade
		// as a terminal verdict or closure response. Raw-await this hook so
		// gate-state read failures block text completion.
		'experimental.text.complete': prWorkflowResponseGate.textComplete,

		// Inject system prompt enhancements + phase monitor (when phase_preflight or knowledge enabled)
		'experimental.chat.system.transform': composeHandlers(
			...([
				systemTransformStartDiagnostic,
				systemEnhancerHook['experimental.chat.system.transform'],
				systemTransformEnhancerDoneDiagnostic,
				contextCapsuleInjectHook['experimental.chat.system.transform'],
				// Heartbeat: throttled to 30s per session
				systemTransformHeartbeatStep,
				automationConfig.capabilities?.phase_preflight === true &&
				preflightTriggerManager
					? createPhaseMonitorHook(
							bootstrapRoot,
							preflightTriggerManager,
							undefined,
							(sessionId) =>
								createCuratorLLMDelegate(bootstrapRoot, 'init', sessionId),
						)
					: knowledgeConfig.enabled
						? createPhaseMonitorHook(
								bootstrapRoot,
								undefined,
								undefined,
								(sessionId) =>
									createCuratorLLMDelegate(bootstrapRoot, 'init', sessionId),
							)
						: undefined,
				swarmCommandSystemRuleHook,
				roleFilterSystemHook['experimental.chat.system.transform'],
				// (#2673) System render boundary — LAST in the chain, after every
				// producer and the role filter, so the finalized shape is decided
				// once. The historical note it supersedes (#1619): an unconditional
				// "collapse output.system to a single entry" handler was deliberately
				// absent — the c8ad147e version REBOUND `output.system` (invisible to
				// the host, which reads its own array), and an in-place unconditional
				// collapse would move the host's prompt-cache breakpoints (first two
				// system messages) behind per-request varying content. #2673 resolves
				// the per-request rendering capability from the model the host hands
				// this hook: strict single-system providers (Qwen3.6/Gemma class,
				// v6.85.1) get exactly ONE in-place-joined system entry;
				// cache-capable and unknown providers are left byte-identical. See
				// src/hooks/system-render-boundary.ts and
				// docs/engineering-invariants.md § "Issue #2673 — system render
				// capability at the final request boundary".
				systemRenderBoundaryHook['experimental.chat.system.transform'],
			].filter(Boolean) as Array<
				(input: unknown, output: unknown) => Promise<void>
			>),
			// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
		) as any,

		// Handle session compaction. Two obligations live here, deliberately in
		// one always-registered wrapper (issue #2533):
		// 1. Advance the per-turn injection ledger generation (#2107 §4):
		//    compaction changes the message surface, so per-turn
		//    accounting/dedup state must not survive into the next request
		//    composition. This must fire on EVERY host compaction — the host
		//    still compacts when the plugin's customization is disabled.
		// 2. Delegate to the compaction customizer, which enriches the summary
		//    with bounded plan/context facts. createCompactionCustomizerHook
		//    omits the handler when hooks.compaction is false, so the delegate
		//    is optional and must never be called unguarded. compactionHook's
		//    input carries { sessionID } (src/hooks/compaction-customizer.ts).
		'experimental.session.compacting': (async (
			input: unknown,
			output: unknown,
		) => {
			const { sessionID } = (input ?? {}) as { sessionID?: string };
			if (sessionID) {
				_architectCompactionPending.delete(sessionID);
				_architectCompactionPending.set(sessionID, true);
				capSessionMap(
					_architectCompactionPending,
					MAX_TRACKED_ARCHITECT_COMPACTIONS,
					sessionID,
				);
				advanceTurnGeneration(sessionID);
			}
			const delegate = compactionHook['experimental.session.compacting'] as
				| ((input: unknown, output: unknown) => Promise<void>)
				| undefined;
			if (typeof delegate === 'function') {
				await delegate(input, output);
			}
			// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
		}) as any,

		// Handle /swarm commands
		// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
		'command.execute.before': safeHook(commandHandler) as any,

		// Track tool usage + guardrails
		// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
		'tool.execute.before': (async (input: any, output: any) => {
			trackAgentShellCall(input);
			if (process.env.DEBUG_SWARM)
				// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM diagnostic output — only fires when explicitly enabled
				console.error(
					`[DIAG] toolBefore tool=${normalizeToolName(input.tool) ?? input.tool} session=${input.sessionID}`,
				);
			const hostProvidedAgent = readHostAgent(input);
			// If no active agent is mapped for this session, seed it with the
			// host-provided agent when the host supplied one (OpenCode v2), else the
			// primary agent (architect). Subagent delegations always set activeAgent
			// via chat.message before tool calls.
			// #3320 review round: an existing 'unknown' entry is the ensureAgentSession
			// placeholder (session created without an agent name), not an identity —
			// treat it as unmapped so the architect default (and the swarm-only
			// enforcement keyed on identity downstream) still applies to it.
			if (
				!swarmState.activeAgent.has(input.sessionID) ||
				swarmState.activeAgent.get(input.sessionID) === 'unknown'
			) {
				swarmState.activeAgent.set(
					input.sessionID,
					hostProvidedAgent || ORCHESTRATOR_NAME,
				);
			}

			// Revert to primary agent if delegation appears stale. Skipped whenever
			// the host supplied input.agent (OpenCode v2 passes the authoritative
			// agent on every tool hook); hosts that do not send it keep this revert.
			// Delegation is stale when ALL of these conditions are met:
			// 0. The host did NOT provide input.agent (!hostProvidedAgent), AND
			// 1. delegationActive is explicitly false (set by chat.message or Task toolAfter), AND
			// 2. The session's lastAgentEventTime is >10s old (subagent completed, no chat.message reset)
			// Using AND (&&) ensures active delegations are never interrupted — the
			// delegationActive flag is the authoritative signal that a subagent is running.
			// The 10s timer is a secondary safety net for cases where chat.message is delayed
			// after Task tool completion sets delegationActive=false.
			// NOTE: Uses lastAgentEventTime (not lastToolCallTime) to ensure tool activity
			// does not prevent stale subagent identity from being detected
			// #3320: the revert exists to rescue a parent stuck on a swarm SUBAGENT
			// identity, so it applies only to registered swarm subagents. Native
			// agent identities (plan/build/general on the v2 pump, where the
			// re-seed precedes this hook and nothing sets delegationActive) must
			// survive it. The restore target is the session's PRIMARY owner.
			const session = swarmState.agentSessions.get(input.sessionID);
			const activeAgent = swarmState.activeAgent.get(input.sessionID);
			if (
				!hostProvidedAgent &&
				session &&
				activeAgent &&
				activeAgent !== ORCHESTRATOR_NAME
			) {
				const stripActive = stripKnownSwarmPrefix(activeAgent);
				if (
					stripActive !== ORCHESTRATOR_NAME &&
					isRegisteredSwarmSubagent(stripActive)
				) {
					const staleDelegation =
						!session.delegationActive &&
						Date.now() - session.lastAgentEventTime > 10000;
					if (staleDelegation) {
						const revertOwner =
							getPrimaryOwner(input.sessionID) ?? ORCHESTRATOR_NAME;
						swarmState.activeAgent.set(input.sessionID, revertOwner);
						ensureAgentSession(input.sessionID, revertOwner, bootstrapRoot);
					}
				}
			}

			// ---------------------------------------------------------------
			// FAIL-CLOSED CHAIN — DO NOT wrap any of the calls below in
			// safeHook() or composeHandlers(). Both helpers swallow throws,
			// which would silently disable the policy and let the tool run
			// anyway. The OpenCode host treats a propagated throw from
			// `tool.execute.before` as a tool rejection.
			//
			// The semantically equivalent `composeBlockingHandlers` helper in
			// src/hooks/utils.ts exists for new fail-closed compositions. The
			// raw-await pattern below is preserved so each hook's role is
			// individually documented for future maintainers.
			//
			// Regression test: tests/unit/hooks/hook-composition.test.ts
			// static-analysis block reads THIS file and asserts raw `await` for
			// guardrailsHooks, scopeGuardHook, the PR-workflow enforcement pair
			// (prWorkflowSessionResolver.resolve + enforcePrWorkflowToolBefore),
			// delegationGateHooks, and both Full-Auto hooks. It also pins that order.
			// It does NOT
			// yet cover knowledgeApplicationGateBefore or skillPropagationGateBefore
			// — those two callsites are unpinned, so do not assume a safeHook
			// regression on them would be caught by that test.
			// ---------------------------------------------------------------

			// B1 (#2063): everything below runs inside a try/catch so a fail-closed
			// denial can be COUNTED and DECORATED before it propagates. The raw awaits
			// and rethrow semantics are unchanged — the catch always rethrows the SAME
			// object it caught. The intentional chain order is documented below.
			let failClosedRegionCompleted = false;
			try {
				// 0. Dispatch protection (issue #2507, G3) — native task route
				//    only. Order is deliberate: the spawn-circuit assert runs
				//    FIRST so a denied dispatch never consumes a rate token,
				//    then the token bucket PACES (awaits, never denies).
				//    The armed identity is computed from PRE-mutation args so
				//    the toolAfter recorder consumes the same digest even
				//    when later steps mutate output.args.
				if (
					dispatchProtectionConfig.enabled &&
					spawnCircuitIsTaskTool(input.tool)
				) {
					const armed = armDispatchIdentity(
						input.callID,
						input.tool,
						output.args,
					);
					const invocationID = invocationIdForSession(input.sessionID);
					assertDispatchSpawnCircuitAdmits({
						sessionID: input.sessionID,
						invocationID,
						actionDigest: armed.digest,
						threshold: dispatchProtectionConfig.spawn_failure_threshold,
						halfOpenAfterMs: dispatchProtectionConfig.half_open_after_ms,
					});
					await acquireDispatchToken({
						directory: bootstrapRoot,
						ratePerSecond: dispatchProtectionConfig.rate_per_second,
						burstCapacity: dispatchProtectionConfig.burst_capacity,
					});
				}

				// 1. Guardrails authority enforcement (FAIL-CLOSED).
				//    Throws must propagate to block tools.
				await guardrailsHooks.toolBefore(input, output);

				// 2. Scope-guard watchdog (FAIL-CLOSED).
				//    Blocks out-of-scope writes by non-architect agents.
				await scopeGuardHook.toolBefore(input, output);

				// 3. PR workflow obligation gate (FAIL-CLOSED).
				//    This mode-specific authority runs before the generic delegation gate
				//    so an active PR_REVIEW direct Task receives the actionable structured-
				//    dispatch denial before generic delegation processing can validate its
				//    prompt or publish delegation, scope, or background state. Guardrails and
				//    scope-guard remain first.
				const prWorkflowTool = normalizeToolName(input.tool) ?? input.tool;
				let prWorkflowControllerSessionID: string;
				try {
					prWorkflowControllerSessionID =
						await prWorkflowSessionResolver.resolve(input.sessionID);
				} catch (error) {
					if (
						prWorkflowTool !== 'abort_pr_workflow' &&
						prWorkflowTool !== 'pr_workflow_status'
					) {
						throw error;
					}
					// The recovery tools resolve their own authority even when the
					// strict resolver cannot read the current gate.
					prWorkflowControllerSessionID = input.sessionID;
				}
				const prWorkflowToolContext = resolveToolBeforeContext(
					input as { tool: string; sessionID: string; callID: string },
					output as { args?: unknown },
				);
				await enforcePrWorkflowToolBefore(
					bootstrapRoot,
					prWorkflowControllerSessionID,
					prWorkflowTool,
					prWorkflowToolContext.args ?? undefined,
					instanceGeneratedAgentNames,
					input.callID,
				);

				// 4. Reviewer/delegation gate (FAIL-CLOSED).
				//    Enforces acceptance, scope preflight, and coder re-delegation only
				//    after an active PR workflow has admitted the requested operation.
				await delegationGateHooks.toolBefore(input, output);

				// 5. Full-Auto v2 outbound delegation guard (FAIL-CLOSED).
				//    Throws FULL_AUTO_DELEGATION_DENY on disallowed Task
				//    delegations (unknown canonical role, missing coder scope).
				await fullAutoDelegationHook.toolBefore(input, output);

				// 6. Full-Auto v2 permission policy (FAIL-CLOSED).
				//    Throws FULL_AUTO_DENY / FULL_AUTO_BLOCKED / FULL_AUTO_PAUSED /
				//    FULL_AUTO_ESCALATE_HUMAN on denied actions and dispatches the
				//    critic when escalate_critic is needed.
				await fullAutoPermissionHook.toolBefore(input, output);

				// 7. v2 knowledge-application gate (FAIL-CLOSED in enforce mode).
				//    Reads in-memory currentCriticalShownIds populated at injection
				//    time and the in-process ack dedup set. Throws
				//    KNOWLEDGE_ENFORCE_GATE_DENY for high-risk architect actions
				//    (save_plan / update_task_status / phase_complete / Task) when
				//    a critical directive was shown but no ack was recorded.
				//    In `warn` mode it appends to events.jsonl and returns.
				await knowledgeApplicationGateBefore(
					bootstrapRoot,
					{
						// (#1849) tool.execute.before input has no agent/sessionID-derived
						// agent; use the host-boundary adapter (reads swarmState.activeAgent).
						tool: input.tool,
						agent: resolveToolBeforeContext(
							input as { tool: string; sessionID: string; callID: string },
							output as { args?: unknown },
						).agent,
						sessionID: input.sessionID,
					},
					KnowledgeApplicationConfigSchema.parse(
						config.knowledge_application ?? {},
					),
				);
				// 7. Skill propagation gate (soft warning when SKILLS field missing).
				//    Logs to events.jsonl when architect delegates to skill-capable
				//    agents without a SKILLS field. Also pushes a visible warning
				//    to pendingAdvisoryMessages for injection into the architect's
				//    next prompt. When enforce=true, blocks the delegation entirely.
				// This gate always performs mandatory explicit-reference validation
				// before its optional propagation-enabled early return. Calling it once
				// avoids reopening every referenced skill twice.
				const skillResult = await skillPropagationGateBefore(
					bootstrapRoot,
					{
						// (#1849) agent + args via the host-boundary adapter.
						tool: input.tool,
						agent: resolveToolBeforeContext(
							input as { tool: string; sessionID: string; callID: string },
							output as { args?: unknown },
						).agent,
						sessionID: input.sessionID,
						args:
							resolveToolBeforeContext(
								input as { tool: string; sessionID: string; callID: string },
								output as { args?: unknown },
							).args ?? undefined,
					},
					skillPropagationConfig,
				);
				if (skillResult.blocked) {
					throw new Error(
						skillResult.reason ?? 'Blocked by skill propagation gate',
					);
				}
				if (skillResult.reason) {
					const skillSession = ensureAgentSession(
						input.sessionID,
						swarmState.activeAgent.get(input.sessionID) ?? ORCHESTRATOR_NAME,
						bootstrapRoot,
					);
					pushAdvisory(skillSession, skillResult.reason);
				}

				// 8. Skill injection: auto-inject recommended skills when SKILLS field
				//    is missing from the delegation prompt. Preserves explicit
				//    SKILLS: none and architect-set SKILLS fields. Implemented in
				//    src/hooks/skill-injection.ts (issue #1770) so the injection +
				//    usage-recording path is testable against the REAL implementation.
				//    The function mutates `input.args.prompt` in place and records
				//    usage with the TARGET subagent (canonicalized via
				//    stripKnownSwarmPrefix so 'mega_coder' and 'coder' produce the
				//    same usage attribution as the gate's site 4a) + real taskID
				//    (not the architect + synthetic 'injection' literal the inline
				//    block used).
				// (#1849) Resolve the real mutable args from output.args (the SDK
				// mutation target), not input.args (which the host never populates).
				const toolBeforeCtx = resolveToolBeforeContext(
					input as { tool: string; sessionID: string; callID: string },
					output as { args?: unknown },
				);
				const toolBeforeArgs = toolBeforeCtx.args ?? {};
				const skillAttributionPlanTaskOptions = toTaskIdPlanContextOptions(
					await loadPlanTaskIdContext(bootstrapRoot),
				);
				injectSkillsIntoDelegation(
					bootstrapRoot,
					toolBeforeArgs,
					skillResult.recommendedSkills,
					stripKnownSwarmPrefix(
						parseDelegationArgs(toolBeforeArgs)?.targetAgent ?? '',
					) || toolBeforeCtx.agent,
					input.sessionID,
					{
						quiet: config.quiet,
						...skillAttributionPlanTaskOptions,
					},
				);
				// ---------------------------------------------------------------

				// B1 (#2063): the fail-closed region completed, so a throw from the
				// ADVISORY steps below must NOT be counted as a gate denial.
				// NOTE: the streak RESET deliberately does not happen here. Steps
				// below (notably beginApprovedReviewerScopeLifecycle, which is
				// raw-awaited and does unguarded I/O) can still throw and reject the
				// call. Clearing the streak here would let a repeatable advisory-tail
				// failure silently zero the counter on every attempt, so the ladder
				// would never climb. The reset lives at the very end of the handler.
				failClosedRegionCompleted = true;

				// 9. Per-delegate knowledge directive injection (Change 1, Task 1.4).
				//    ADVISORY: prepends the role-scoped <delegate_knowledge_directives>
				//    block to a Task delegation's prompt so the subagent sees the
				//    directives + ack contract. Internally fail-open; never blocks.
				if (knowledgeConfig.enabled) {
					await injectDelegateDirectivesBefore(
						bootstrapRoot,
						{
							tool: input.tool,
							callID: input.callID,
							agent: toolBeforeCtx.agent,
							sessionID: input.sessionID,
							args: toolBeforeArgs,
						},
						knowledgeConfig,
					);
				}
				// (#1849) Re-snapshot output.args after (optional) directive injection
				// so tool.execute.after consumers recover the FINAL args. This store is
				// UNCONDITIONAL (issue #2214): the SDK toolAfter input carries no args,
				// guardrails' snapshot sits below its `if (!resolved) return` early-out
				// and therefore never runs for the architect session, and this line is
				// the only production store site for architect Task dispatches. Gating
				// it on knowledgeConfig.enabled left subagent_type unresolvable in
				// toolAfter when knowledge is disabled, silently skipping coder
				// settlement finalization, Stage B advancement, and gate-evidence
				// recording for every architect delegation.
				setStoredInputArgs(input.callID, output.args);

				// v6.29: One-time 50% context pressure warning. #2107 §3: the
				// numerator is now the FINAL PROMPT PRESSURE (estimated total prompt
				// vs the real model window, measured after all injectors) — not the
				// legacy swarm injection-footprint pct mislabeled as window usage.
				// Fall back to the footprint pct before the final accounting step
				// has run for the session.
				const pressurePct =
					getFinalPromptPressure(input.sessionID)?.pct ??
					getSessionBudgetPct(input.sessionID);
				if (pressurePct >= 50) {
					const pressureSession = ensureAgentSession(
						input.sessionID,
						swarmState.activeAgent.get(input.sessionID) ?? ORCHESTRATOR_NAME,
						bootstrapRoot,
					);
					if (!pressureSession.contextPressureWarningSent) {
						pressureSession.contextPressureWarningSent = true;
						pushAdvisory(
							pressureSession,
							`CONTEXT PRESSURE (estimated): ${pressurePct.toFixed(1)}% estimated prompt pressure of the model context window. Prioritize completing the current task before starting new work.`,
						);
					}
				}

				// ADVISORY — activity tracking is observer-only.
				// Wrapped in safeHook intentionally: errors here must NOT block
				// the tool call that the fail-closed chain above has already
				// approved.
				// Stage-B scope state begins only after every blocking before-hook
				// above approved this exact Task call. Starting or claiming earlier
				// would strand identity-bound state when a later policy gate throws.
				if (autoReviewConfig.enabled) {
					await beginApprovedReviewerScopeLifecycle({
						directory: bootstrapRoot,
						tool: input.tool,
						args: toolBeforeArgs,
						asyncSubagent:
							v2AsyncSubagentResultHost &&
							backgroundSubagentsEnabled &&
							input.v2NativeSubagent === true,
						parentSessionID: input.sessionID,
						callID: input.callID,
						maxBytes: autoReviewConfig.max_diff_kb * 1024,
					});
				}

				await safeHook(activityHooks.toolBefore)(input, output);

				// Bind durable phase-role participation only after every blocking and
				// lifecycle-start operation approved the exact Task call. Foreground
				// completions correlate by parent session + call ID; background calls
				// promote that binding in tool.execute.after.
				await reserveApprovedPhaseParticipation({
					directory: bootstrapRoot,
					tool: input.tool,
					parentSessionId: input.sessionID,
					callId: input.callID,
					args: toolBeforeArgs,
					policy: config.phase_complete,
				});
				if (
					// Issue #2529: the host's task tool id is lowercase `task`;
					// route through the shared boundary so the host id, the
					// legacy capitalised spelling, and colon-namespaced ids all
					// register, while a dotted custom tool id never does.
					isTaskToolId(input.tool) &&
					typeof toolBeforeArgs.subagent_type === 'string' &&
					toolBeforeArgs.subagent_type.trim() !== ''
				) {
					const actionIdentity = createActionIdentity({
						tool: input.tool,
						args: toolBeforeArgs,
					});
					registerPendingTaskModelRoute({
						parentSessionID: input.sessionID,
						invocationID: String(
							getAgentSession(input.sessionID)?.activeInvocationId ?? 0,
						),
						callID: input.callID,
						// #3625: derive the route role from the TRIMMED name —
						// the same one-token trim the sibling swarmID derivation
						// below already applies. The suffix extractor cannot see
						// a real `_<role>` ending through surrounding whitespace,
						// so a padded dispatch would otherwise store the padded
						// spelling as the role while resolveTaskRouteModelChain
						// derives the bare role, and the chat boundary would
						// mismatch the route.
						role: stripKnownSwarmPrefix(toolBeforeArgs.subagent_type.trim()),
						actionDigest: actionIdentity.digest,
						// #3330/#3331: the route's swarm id comes from the shared
						// guarded derivation (fail-closed to the default swarm for
						// malformed doubled-separator names), NOT from the action
						// digest's trim+lowercase canonicalization (hashed into
						// digests only, never a swarm id after this change).
						// agentName stores the dispatched name as received; normalizeRoute
						// trims it on store, so the session.error advance arm resolves
						// the same identity the chat boundary sees. The swarm id is derived from the
						// TRIMMED name, exactly as resolveTaskRouteModelChain does.
						swarmID: deriveSwarmIdentity(toolBeforeArgs.subagent_type.trim())
							.swarmID,
						agentName: toolBeforeArgs.subagent_type,
					});
				}

				// B1 (#2063): the WHOLE handler completed, so this tool call is
				// actually going to run — the denial streak for it is genuinely over.
				// Scoped to this tool so a successful `read` cannot erase an
				// in-progress `Task` denial loop, and (reviewer round-4) to this
				// call's dispatch target so a successful `Task` → `explorer` cannot
				// erase an in-progress `Task` → `coder` one. `toolBeforeArgs` is the
				// resolved args of the call that just succeeded.
				resetGateDenialStreaks(input.sessionID, input.tool, toolBeforeArgs);
				if (isTaskToolId(input.tool)) {
					const delegatedAgent =
						typeof toolBeforeArgs.subagent_type === 'string' &&
						toolBeforeArgs.subagent_type.length > 0
							? toolBeforeArgs.subagent_type
							: (swarmState.activeAgent.get(input.sessionID) ?? 'unknown');
					const delegationTaskId =
						swarmState.agentSessions.get(input.sessionID)?.currentTaskId ?? '';
					_delegationTelemetryByCallID.set(input.callID, {
						agentName: delegatedAgent,
						taskId: delegationTaskId,
					});
					capSessionMap(
						_delegationTelemetryByCallID,
						MAX_TRACKED_DELEGATION_TELEMETRY,
						input.callID,
					);
					telemetry.delegationBegin(
						input.sessionID,
						delegatedAgent,
						delegationTaskId,
					);
				}
			} catch (err) {
				// A denied call never reaches tool.execute.after.
				_agentShellCalls.delete(agentShellCallKey(input));
				// A fail-closed gate denied this call. Count the denial, record it as
				// a trajectory failure, and APPEND escalating guidance to the message
				// the agent reads — then rethrow the SAME object so the host still
				// rejects the tool and every consumer that matches on the leading code
				// token sees a byte-identical prefix.
				if (!failClosedRegionCompleted) {
					// Read the message BEFORE noteGateDenial decorates it, so the
					// trajectory carries the gate's own text, not our advisory.
					const deniedMessage =
						err &&
						typeof err === 'object' &&
						typeof (err as { message?: unknown }).message === 'string'
							? (err as { message: string }).message
							: null;
					// Resolved args of the DENIED call. `toolBeforeArgs` is declared
					// inside the try above and is therefore NOT in scope here, so the
					// args are re-resolved — in their own try/catch, because a throw
					// escaping this catch block would change WHICH error propagates.
					let deniedArgs: Record<string, unknown> | undefined;
					try {
						deniedArgs =
							resolveToolBeforeContext(
								input as {
									tool: string;
									sessionID: string;
									callID: string;
								},
								output as { args?: unknown },
							).args ?? undefined;
					} catch {
						deniedArgs = undefined;
					}
					if (deniedMessage !== null && !isAbortLikeError(err)) {
						try {
							await recordDeniedToolCall(
								input.sessionID,
								{
									tool: input.tool,
									callID: input.callID,
									args: deniedArgs,
								},
								deniedMessage,
								bootstrapRoot,
								// Same knob as the successful-call path (issue
								// #2041 Required 5): prm.max_trajectory_lines.
								{ maxLines: prmConfig.max_trajectory_lines },
							);
						} catch {
							/* D1 recording is observational; never alters the rethrow */
						}
					}
					// noteGateDenial never throws and mutates err.message in place.
					// `deniedArgs` sub-scopes the streak by dispatch target so an
					// interleaved successful `Task` → `explorer` cannot zero a
					// `Task` → `coder` denial loop (reviewer round-4).
					noteGateDenial(
						input.sessionID,
						input.tool,
						err,
						{
							enabled: guardrailsConfig.enabled,
							warnThreshold: guardrailsConfig.gate_denial_warn_threshold,
							stopThreshold: guardrailsConfig.gate_denial_stop_threshold,
						},
						deniedArgs,
					);
				}
				// Issue #2214: a denied Task call never fires toolAfter. If the
				// delegation gate (step 4) already durably began a coder
				// settlement for this callID before ANY later step in this
				// handler rejected it — fail-closed gates 5-8 OR the advisory
				// tail above the flag (issue #2268) — roll the DISPATCHED WAL
				// back to ABORTED so the task is not wedged until a process
				// restart. Never throws — the original denial propagates
				// unchanged.
				//
				// INVARIANT (issue #2268): rollback eligibility deliberately does
				// NOT consult `failClosedRegionCompleted`. This catch only runs
				// when toolBefore THREW, so the Task tool never executes and any
				// begun settlement is orphaned regardless of which region threw.
				// abortDeniedSettlementForCall is a callID-keyed no-op when no
				// settlement was begun for this call, so firing it
				// unconditionally is safe for non-settlement throws (reviewer/
				// docs/other tools). The gate-denial-wiring static guard pins
				// this contract.
				if (isTaskToolId(input.tool)) {
					try {
						await delegationGateHooks.abortDeniedSettlementForCall(
							input.callID,
							input.sessionID,
						);
					} catch {
						/* rollback is best-effort; the denial still propagates */
					}
				}
				throw err;
			}
			// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
		}) as any,

		// Track tool usage + guardrails (after)
		// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
		'tool.execute.after': (async (input: any, output: any) => {
			_agentShellCalls.delete(agentShellCallKey(input));
			const _dbg = !!process.env.DEBUG_SWARM;
			const _toolName = normalizeToolName(input.tool) ?? input.tool;
			if (_dbg)
				// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
				console.error(
					`[DIAG] toolAfter START tool=${_toolName} session=${input.sessionID}`,
				);

			const isTaskTool = isTaskToolId(input.tool);
			// r12 (async lifecycle F2): a native-async Task dispatch returns a
			// running placeholder, not a terminal result. Classify it ONCE here,
			// before the hook chain, so terminal-only side effects (the context-map
			// post-agent update below and the Task-handoff telemetry) gate on it —
			// the child has not finished, so nothing may record a final status yet.
			const taskOutputIsRunningPlaceholder =
				isTaskTool && outputLooksLikeBackgroundRunning(output);
			// (#1849) Resolve tool.execute.after args ONCE from the callID snapshot
			// (the SDK toolAfter input has NO args). Reused by the knowledge ack/
			// verdict/receipt collectors below so they see the delegation prompt +
			// subagent_type.
			const afterCtx = resolveToolAfterContext(
				input as { tool: string; sessionID: string; callID: string },
			);
			// #2486 (D7): consent-gated training-content capture. Fail-open
			// observational step — never alters the after-hook result. Consumes
			// the same callID args snapshot as the collectors above (the SDK
			// toolAfter input has no args); the observer itself re-checks the
			// active consent on every observation.
			await safeHook(() =>
				trainingCaptureObserver.observeToolExecution({
					tool: input.tool,
					sessionID: input.sessionID,
					input: afterCtx.args,
					output,
					error: output?.state === 'error' ? output : undefined,
				}),
			)(input, output);
			// Issue #2507 (G3): spawn-protection outcome recorder — native
			// task route only, fail-open (observational, never alters the
			// after-hook). Consumes the digest ARMED at toolBefore step 0
			// (pre-mutation args) so a corrected success clears exactly the
			// circuit the before-hook keyed; falls back to recomputing from
			// the stored args snapshot when no armed digest exists (pure
			// compute — never re-inserts into the bounded armed map). The
			// recorder gate uses the same shared normalizer as the before
			// gate so a prefixed spelling cannot arm without recording.
			// Denials never fire toolAfter (#2214), so policy denials cannot
			// count as spawn failures.
			if (
				dispatchProtectionConfig.enabled &&
				spawnCircuitIsTaskTool(input.tool)
			) {
				try {
					const armed = takeArmedDispatchIdentity(input.callID);
					const identity =
						armed ?? dispatchIdentityFor(input.tool, afterCtx.args);
					const invocationID = invocationIdForSession(input.sessionID);
					if (output?.state === 'error') {
						const { opened } = noteDispatchSpawnFailure({
							sessionID: input.sessionID,
							invocationID,
							actionDigest: identity.digest,
							threshold: dispatchProtectionConfig.spawn_failure_threshold,
							halfOpenAfterMs: dispatchProtectionConfig.half_open_after_ms,
						});
						if (opened) {
							// One bounded structured event on the
							// false-to-true transition (invariant 9); no raw
							// prompt, secret, URL, command, or output text.
							telemetry.loopDetected(
								input.sessionID,
								swarmState.activeAgent.get(input.sessionID) ?? 'agent',
								`dispatch.spawn:${identity.pattern}`,
							);
						}
					} else if (output?.state === 'completed') {
						noteDispatchSpawnSuccess({
							sessionID: input.sessionID,
							invocationID,
							actionDigest: identity.digest,
						});
					}
				} catch {
					/* observational only; never alters the after-hook */
				}
			}
			// Issue #2108: record the durable result of an admitted exact-bound
			// push (`PR_FEEDBACK` publication attempts). Fail-open — a missed
			// observation is recovered by the gate's reaper as `uncertain`, and
			// publication truth always comes from complete_pr_workflow's direct
			// remote verification. The gate session is resolved exactly as the
			// tool-before enforcement does (child sessions walk to their parent).
			try {
				const pushCommand = afterCtx.args?.command;
				if (
					typeof pushCommand === 'string' &&
					/^\s*git\s+push/i.test(pushCommand)
				) {
					const pushAttemptSessionID = await prWorkflowSessionResolver.resolve(
						input.sessionID,
					);
					await recordPrFeedbackPushAttemptResult(
						bootstrapRoot,
						{
							sessionID: pushAttemptSessionID,
							callID: input.callID,
							tool: input.tool,
						},
						pushCommand,
						output,
					);
				}
			} catch {
				// Fail-open by design (see comment above).
			}
			if (autoReviewConfig.enabled && isTaskTool) {
				await completeReviewerScopeLifecycle({
					directory: bootstrapRoot,
					tool: input.tool,
					args: afterCtx.args,
					output,
					parentSessionID: input.sessionID,
					callID: input.callID,
				});
			}

			const hookChain = async (): Promise<void> => {
				await activityHooks.toolAfter(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(`[DIAG] toolAfter activity done tool=${_toolName}`);
				await safeHook(trajectoryLoggerHook.toolAfter)(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(
						`[DIAG] toolAfter trajectoryLogger done tool=${_toolName}`,
					);
				// Per-delegate ack collection (Change 1, Task 1.5): reconcile the
				// directives shown to a returning subagent against its ack markers.
				// Fail-open; never blocks. Only acts on Task tool calls.
				// (#1849) tool.execute.after input has NO args — recover them from the
				// callID snapshot taken in toolBefore (guardrails/tool-before.ts) via
				// the host-boundary adapter, so the ack/verdict collectors see the
				// delegation prompt + subagent_type.
				if (knowledgeConfig.enabled) {
					await safeHook(() =>
						collectDelegateAcksAfter(
							bootstrapRoot,
							{
								tool: input.tool,
								sessionID: input.sessionID,
								args: afterCtx.args,
							},
							output,
						),
					)(input, output);
					// Reviewer DIRECTIVE_COMPLIANCE reconciliation (Change 2, Task 2.3):
					// parse a returning reviewer's per-ID verdicts into knowledge events.
					await safeHook(() =>
						collectReviewerVerdictsAfter(
							bootstrapRoot,
							{
								tool: input.tool,
								sessionID: input.sessionID,
								args: afterCtx.args,
							},
							output,
						),
					)(input, output);
					// Micro-reflector (Change 6, Task 5.1): on a delegate failure/partial
					// return, emit 0-2 v3 insight candidates from the trajectory +
					// transcript. Quota-gated; classification-only without an LLM client.
					await safeHook(() =>
						microReflectorAfter(
							bootstrapRoot,
							input,
							output,
							createCuratorLLMDelegate(bootstrapRoot, 'phase', input.sessionID),
							{
								maxCalls: knowledgeConfig.enrichment.max_calls_per_day,
								window: knowledgeConfig.enrichment.quota_window,
							},
							// #1821: also hand new candidates to the same-session
							// admission queue. The durable append stays the crash backstop.
							{
								enabled: learningConfig.realtime_admission.enabled,
								maxQueueSize: learningConfig.realtime_admission.max_queue_size,
							},
						),
					)(input, output);
				}
				// #1821 Workstream B: drain the same-session admission queue.
				// Called UNCONDITIONALLY and self-gating inside — there is deliberately
				// NO `return` here or anywhere else in `hookChain`, because an early
				// return would skip every downstream hook for non-Task tool calls.
				// The adapter's first check is `isTaskTool`, and its second is an O(1)
				// queue-depth probe, so the non-Task path does no I/O and takes no lock.
				await safeHook(async () => {
					const summary = await realtimeAdmissionAfter(
						bootstrapRoot,
						{ tool: input.tool, sessionID: input.sessionID },
						learningConfig.realtime_admission,
						async () => {
							const plan = await loadPlan(bootstrapRoot).catch(() => null);
							return {
								knowledgeConfig,
								projectName: plan?.title ?? 'unknown',
								phaseNumber: plan?.current_phase ?? 1,
								sessionID: input.sessionID,
								llmDelegate: createCuratorLLMDelegate(
									bootstrapRoot,
									'phase',
									input.sessionID,
								),
								onKnowledgeChanged: bumpKnowledgeGeneration,
							};
						},
					);
					// `DrainSummary`'s counters were computed and discarded here, which
					// made `deferred` and `failed` — the two that say the drain did NOT
					// finish its work — unobservable in production (issue #1821).
					// `log` is gated on OPENCODE_SWARM_DEBUG and writes to stdout
					// (src/utils/logger.ts), never to a chat-visible stream
					// (AGENTS.md invariant 10). `undefined`
					// means a gate short-circuited before any drain ran, which is the
					// overwhelmingly common case on the hot path and must stay silent.
					if (summary) {
						log('realtime admission drain', {
							sessionID: input.sessionID,
							...summary,
						});
					}
				})(input, output);
				// Reviewer receipt collection: persist a returning reviewer Task's
				// VERDICT/RISK/ISSUES block as a durable review receipt. Fail-open;
				// independent of the knowledge system.
				// (#1849) tool.execute.after input has NO args — pass the snapshot-
				// recovered args so the collector can parse subagent_type/prompt.
				await safeHook(async () => {
					await collectReviewerReceiptAfter(
						bootstrapRoot,
						{
							tool: input.tool,
							sessionID: input.sessionID,
							callID: input.callID,
							args: afterCtx.args,
						},
						output,
						{
							dispatcher: reviewModelDispatcher,
							config: autoReviewConfig,
							generatedAgentNames: instanceGeneratedAgentNames,
							agentModelRegistry: reviewAgentModelRegistry,
							injectAdvisory: advisoryInjector,
							validationScheduler: findingValidationScheduler,
						},
					);
				})(input, output);
				// Auto-review (opt-in): fire-and-forget execution-diff review by
				// the reviewer model at task/phase boundaries.
				await safeHook(autoReviewHook.toolAfter)(input, afterCtx);
				await safeHook(prmHook.toolAfter)(input, output);
				await guardrailsHooks.toolAfter(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(`[DIAG] toolAfter guardrails done tool=${_toolName}`);
				await safeHook(delegationLedgerHook.toolAfter)(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(`[DIAG] toolAfter ledger done tool=${_toolName}`);
				await safeHook(selfReviewHook.toolAfter)(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(`[DIAG] toolAfter selfReview done tool=${_toolName}`);
				await safeHook(memoryLifecycleHooks.toolAfter)(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(`[DIAG] toolAfter memory done tool=${_toolName}`);
				await safeHook(delegationGateHooks.toolAfter)(input, output);
				await safeHook(async () => {
					await observePhaseParticipationToolResult({
						directory: bootstrapRoot,
						tool: input.tool,
						parentSessionId: input.sessionID,
						callId: input.callID,
						output,
					});
				})(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(
						`[DIAG] toolAfter delegationGate done tool=${_toolName}`,
					);

				// Full-Auto v2: prompt-injection probe + subagent return check.
				// Both are non-throwing observers (errors swallowed by safeHook).
				await safeHook(fullAutoInputProbeHook.toolAfter)(input, output);
				await safeHook(fullAutoDelegationHook.toolAfter)(input, output);

				// PR auto-subscribe: observe `gh pr create` bash output and
				// subscribe the session to the created PR (fail-open observer;
				// internally gated by pr_monitor.enabled + auto_subscribe_on_pr_create).
				await safeHook(prAutoSubscribeHook.toolAfter)(input, output);

				// Adversarial semantic pattern detection on agent output
				if (isTaskTool && typeof output.output === 'string') {
					try {
						const adversarialMatches = detectAdversarialPatterns(output.output);
						if (adversarialMatches.length > 0) {
							const sessionId = input.sessionID;
							const session = swarmState.agentSessions.get(sessionId);
							if (session) {
								pushAdvisory(
									session,
									`ADVERSARIAL PATTERN DETECTED: ${adversarialMatches.map((p) => p.pattern).join(', ')}. ` +
										'Review agent output for potential prompt injection or gate bypass.',
								);
							}
							// Telemetry: emit event for adversarial pattern detection
							if ('adversarialPatternDetected' in telemetry) {
								// biome-ignore lint/suspicious/noExplicitAny: telemetry method may not exist yet
								(telemetry as Record<string, any>).adversarialPatternDetected(
									input.sessionID,
									adversarialMatches,
								);
							}
						}
					} catch {
						// adversarial detection errors must never block
					}
				}

				// Record tool call for debugging spiral detection
				try {
					// (#1849) tool.execute.after input has no args; recover from the
					// callID snapshot taken in toolBefore (guardrails/tool-before.ts).
					recordToolCall(
						_toolName,
						resolveToolAfterContext(
							input as { tool: string; sessionID: string; callID: string },
						).args,
						input.sessionID,
					);
				} catch {
					// non-fatal
				}

				// Debugging spiral detection
				try {
					const spiralMatch = await detectDebuggingSpiral(
						bootstrapRoot,
						input.sessionID,
					);
					if (spiralMatch) {
						const taskId =
							swarmState.agentSessions.get(input.sessionID)?.currentTaskId ??
							`session-${input.sessionID.slice(0, 12)}`;
						const spiralResult = await handleDebuggingSpiral(
							spiralMatch,
							taskId,
							bootstrapRoot,
						);
						const session = swarmState.agentSessions.get(input.sessionID);
						if (session) {
							pushAdvisory(session, spiralResult.message);
						}
					}
				} catch {
					// non-fatal
				}

				if (knowledgeCuratorHook)
					await safeHook(knowledgeCuratorHook)(input, output);
				if (hivePromoterHook) await safeHook(hivePromoterHook)(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(`[DIAG] toolAfter knowledge done tool=${_toolName}`);
				await safeHook(steeringConsumedHook)(input, output);
				await safeHook(coChangeSuggesterHook)(input, output);
				await safeHook(darkMatterDetectorHook)(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(`[DIAG] toolAfter intelligence done tool=${_toolName}`);
				await snapshotWriterHook(input, output);
				await toolSummarizerHook?.(input, output);
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(
						`[DIAG] toolAfter snapshot+summarizer done tool=${_toolName}`,
					);
				const execMode = config.execution_mode ?? 'balanced';
				if (execMode === 'strict') {
					if (slopDetectorHook) await slopDetectorHook.toolAfter(input, output);
					if (incrementalVerifyHook)
						await incrementalVerifyHook.toolAfter(input, output);
				}
				// Compaction service runs in both strict and balanced modes
				// (context management is critical regardless of quality strictness level)
				if (execMode !== 'fast' && compactionServiceHook) {
					await compactionServiceHook.toolAfter(input, output);
				}

				// Repo graph incremental update on write tools
				if (repoGraphHook) {
					await safeHook(repoGraphHook.toolAfter)(input, output);
				}

				// Context Map: post-agent update after Task tool completes
				if (
					isTaskTool &&
					// r12 (F2): a native-async running placeholder is a dispatch
					// boundary, not a completion — writing final_status here would
					// mark the task completed the moment the child STARTS. The real
					// completion is processed by the background completion observer.
					!taskOutputIsRunningPlaceholder &&
					config.context_map?.enabled === true &&
					input.sessionID
				) {
					try {
						const contextMapSession = swarmState.agentSessions.get(
							input.sessionID,
						);
						const contextMapTaskId = contextMapSession?.currentTaskId ?? null;
						if (contextMapTaskId) {
							const agentOutput =
								typeof output.output === 'string' ? output.output : '';
							// r14 audit repair (P1-5): a child completion is not a task
							// release. The sync handoff writes the same NON-FINAL status
							// as the async observer until the authoritative release
							// (update_task_status) promotes the summary.
							const syncReleaseStatus =
								await resolveContextMapTaskReleaseStatus(
									bootstrapRoot,
									contextMapTaskId,
								);
							// r16 (P2): the COORDINATED write — the whole
							// load→update→save cycle runs under the cross-process
							// context-map lock. Awaited so the hook chain (and the
							// test hosts that drive it) observe the completed write;
							// the surrounding try/catch keeps it non-blocking.
							// r17 (P1): the acquisition wait is BOUNDED to the hook
							// budget — an optional context-map write must not delay
							// a delegation's completion signal by the evidence
							// lock's 60 s default. On budget timeout the update is
							// skipped whole (the callback never started — no
							// partial write) and the background observer's journaled
							// closeout re-drives it.
							await updateContextMapAfterAgentLocked(
								{
									task_id: contextMapTaskId,
									agent_role:
										swarmState.activeAgent.get(input.sessionID) ?? 'unknown',
									files_touched: [],
									implementation_summary: agentOutput.slice(0, 500),
									task_goal: '',
									final_status: syncReleaseStatus,
									decisions: extractContextDecisionsFromContextMd(
										bootstrapRoot,
										{
											agent_role:
												resolveSessionChatAgent(input.sessionID) ??
												swarmState.activeAgent.get(input.sessionID) ??
												'unknown',
										},
									),
									directory: bootstrapRoot,
								},
								CONTEXT_MAP_LOCK_BUDGET_MS.hook,
							);
						}
					} catch {
						// Post-agent update must never block the hook chain
					}
				}

				// Tool output truncation (after summarizer to avoid double-processing)
				const toolOutputConfig = config.tool_output;
				if (
					toolOutputConfig &&
					toolOutputConfig.truncation_enabled !== false &&
					typeof output.output === 'string'
				) {
					const defaultTruncatableTools = new Set([
						'diff',
						'symbols',
						'bash',
						'shell',
						'test_runner',
						'lint',
						'pre_check_batch',
						'complexity_hotspots',
						'pkg_audit',
						'sbom_generate',
						'schema_drift',
					]);
					const configuredTools = toolOutputConfig.truncation_tools;
					const truncatableTools = computeEffectiveTruncatableTools(
						defaultTruncatableTools,
						configuredTools,
					);
					const maxLines =
						toolOutputConfig.per_tool?.[input.tool] ??
						toolOutputConfig.max_lines ??
						150;
					if (truncatableTools.has(input.tool)) {
						output.output = truncateToolOutput(
							output.output,
							maxLines,
							input.tool,
							10,
						);
					}
				}
			};

			try {
				await hookChain();
			} catch (err) {
				const warning = `[swarm] toolAfter hook chain error tool=${_toolName}: ${err instanceof Error ? err.message : String(err)}`;
				if (!config.quiet) {
					// biome-ignore lint/suspicious/noConsole: toolAfter hook chain error — user must see to debug hook failures
					console.warn(warning);
				} else {
					addDeferredWarning(warning);
				}
			}

			// ── Task handoff runs AFTER hooks ───────────────────────────────
			// Hooks must see the original subagent identity to record evidence
			// correctly. The handoff restores architect identity afterward.
			if (isTaskTool) {
				// r12: reuse the pre-hook-chain classification (same pure
				// predicate) instead of recomputing it after the hooks.
				const backgroundResultIsRunning = taskOutputIsRunningPlaceholder;
				const sessionId = input.sessionID;
				// Delegated-agent identity for this whole handoff (model resolution for
				// cost fields, pipeline advisories, and the delegation_end emit).
				// activeAgent is NOT a reliable source: subagents run in child sessions,
				// so the parent's activeAgent stays the architect, which mislabelled
				// every production delegation_end and kept the reviewer/critic pipeline
				// advisories below permanently dark.
				//
				// Two independent sources now resolve it, kept in this order:
				//  1. The pairing entry recorded when tool.execute.before emitted
				//     delegation_begin for this exact callID. Preferred, because using
				//     the begin-side value is what makes the begin/end pair symmetric.
				//     Deleted only when its delegation_end is emitted; background
				//     "running" placeholders retain theirs defensively (the host is not
				//     known to deliver a second tool.execute.after for the same callID
				//     today, so retained entries are simply bounded by the FIFO cap).
				//  2. The stored args snapshot's subagent_type. Equivalent in practice
				//     (the begin derives from the same field) and retained so this path
				//     still resolves if no begin was recorded for the callID — e.g. a
				//     plugin restart between before and after.
				const beganDelegation = _delegationTelemetryByCallID.get(input.callID);
				const storedSubagentType =
					typeof afterCtx.args?.subagent_type === 'string'
						? afterCtx.args.subagent_type
						: undefined;
				const agentName =
					beganDelegation?.agentName ||
					storedSubagentType ||
					swarmState.activeAgent.get(sessionId) ||
					'unknown';
				const baseAgentName = stripKnownSwarmPrefix(agentName);
				const preHandoffSession = swarmState.agentSessions.get(sessionId);
				const activeWindow = getActiveWindow(sessionId);
				const configuredModel =
					resolveRegisteredAgentModel(config, agentName) ??
					DEFAULT_MODELS[baseAgentName] ??
					DEFAULT_MODELS.default;
				const assistantUsage = consumeAssistantUsageForTask(sessionId, output);
				const costFields = buildDelegationCostFields({
					raw: { metadata: output.metadata, output, assistant: assistantUsage },
					model: configuredModel,
					gate: preHandoffSession?.lastDelegationReason,
					retry_index: activeWindow?.transientRetryCount,
					pricing: config.pricing,
				});
				const childSessionID = collectSessionIDs(output)[0];
				const recordMaterial = `${sessionId}\0${input.callID}`;
				costFields.record_id = createHash('sha256')
					.update(`delegation-cost-id-v1\0${recordMaterial}`)
					.digest('hex')
					.slice(0, 32);
				costFields.identity_fingerprint = createHash('sha256')
					.update(
						`delegation-cost-identity-v1\0${recordMaterial}\0${agentName}\0${configuredModel}`,
					)
					.digest('hex')
					.slice(0, 32);
				costFields.version = 1;
				costFields.parent_session_digest = createHash('sha256')
					.update(`delegation-cost-parent-v1\0${sessionId}`)
					.digest('hex')
					.slice(0, 32);
				if (childSessionID) {
					costFields.child_session_digest = createHash('sha256')
						.update(`delegation-cost-child-v1\0${childSessionID}`)
						.digest('hex')
						.slice(0, 32);
				}
				// #3320: the parent's identity after a Task handoff is the session's
				// PRIMARY owner — the architect for swarm sessions (unchanged
				// behavior), the recorded native agent (build/plan/general) for
				// non-swarm sessions, so the native-agent exemptions keyed on
				// identity survive the handoff. Absent a recorded owner, a host-provided
				// parent agent (OpenCode v2 custom orchestrators) is preserved, else the
				// architect.
				const handoffOwner =
					getPrimaryOwner(sessionId) ??
					readHostAgent(input) ??
					ORCHESTRATOR_NAME;
				swarmState.activeAgent.set(sessionId, handoffOwner);
				ensureAgentSession(sessionId, handoffOwner, bootstrapRoot);
				const taskSession = swarmState.agentSessions.get(sessionId);
				if (taskSession) {
					taskSession.delegationActive = false;
					taskSession.lastAgentEventTime = Date.now();
					// A background Task's running placeholder is a handoff boundary,
					// not terminal completion. Restore architect continuation now, but
					// defer completion telemetry/advisories to the trusted terminal event.
					if (!backgroundResultIsRunning) {
						// Consume the pairing entry only now that its delegation_end is
						// actually emitted. agentName already prefers the begin-side
						// identity above. taskId uses `||` (not `??`) so a begin-side
						// EMPTY taskId — no task was current at dispatch — falls
						// through to currentTaskId, which guardrails toolAfter may
						// have populated during this very call.
						const costTaskId =
							beganDelegation?.taskId || taskSession.currentTaskId || '';
						_delegationTelemetryByCallID.delete(input.callID);
						telemetry.delegationEnd(
							sessionId,
							agentName,
							costTaskId,
							'completed',
							costFields,
						);
						if (
							childSessionID &&
							costFields.evidence_status !== 'complete' &&
							costFields.record_id &&
							costFields.identity_fingerprint
						) {
							trackPendingCostCorrection(childSessionID, {
								recordId: costFields.record_id,
								identityFingerprint: costFields.identity_fingerprint,
								parentSessionId: sessionId,
								parentSessionDigest: costFields.parent_session_digest,
								agentName,
								taskId: costTaskId,
								model: configuredModel,
								gate: preHandoffSession?.lastDelegationReason,
								retryIndex: activeWindow?.transientRetryCount,
								pricing: config.pricing,
								version: 1,
								currentFields: costFields,
							});
						}
						// Pipeline continuation advisory — prevents happy-path stall when
						// delegated agents return clean results. The architect must resume
						// direct tool execution for remaining QA gate steps.
						if (
							baseAgentName === 'reviewer' ||
							baseAgentName === 'test_engineer' ||
							baseAgentName === 'critic' ||
							baseAgentName === 'critic_sounding_board'
						) {
							pushAdvisory(
								taskSession,
								`[PIPELINE] ${baseAgentName} delegation complete for task ${taskSession.currentTaskId ?? 'unknown'}. ` +
									`Resume the QA gate pipeline — check your task pipeline steps for the next required action. ` +
									`Do not stop here.`,
							);
						}
						// Issue #414: Wire Target B — parse sounding-board response and inject verdict advisory.
						// Note: output.output is NOT truncated for task tools (tool name 'task' is not
						// in defaultTruncatableTools), so the full critic response is available here.
						if (baseAgentName === 'critic_sounding_board') {
							const rawResponse =
								typeof output.output === 'string' ? output.output : '';
							const parsed = applySoundingBoardResponsePolicy(
								rawResponse,
								afterCtx.args,
							);
							if (parsed) {
								let verdictMsg = `[SOUNDING_BOARD] Verdict: ${parsed.verdict}. ${parsed.reasoning}`;
								if (parsed.category)
									verdictMsg += ` Category: ${parsed.category}`;
								if (parsed.improvedQuestion)
									verdictMsg += ` Rephrase to: ${parsed.improvedQuestion}`;
								if (parsed.answer) verdictMsg += ` Answer: ${parsed.answer}`;
								if (parsed.warning) verdictMsg += ` WARNING: ${parsed.warning}`;
								pushAdvisory(taskSession, verdictMsg);
								taskSession.lastDelegationReason = 'critic_consultation';
							} else {
								// Parsing failed — inject a fallback so the architect is not left without
								// guidance. Use conservative behavior: treat as REPHRASE (needs review)
								// rather than silently approving. Expected format:
								// "Verdict: [APPROVED|REPHRASE|RESOLVE|UNNECESSARY]"
								pushAdvisory(
									taskSession,
									`[SOUNDING_BOARD] WARNING: Could not parse a structured verdict from ` +
										`critic_sounding_board response (${rawResponse.length} chars). ` +
										`Treat as REPHRASE — review the raw response before surfacing to user or escalating. ` +
										`Do not silently accept as resolved.`,
								);
							}
						}
					}
				}
				if (_dbg)
					// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
					console.error(
						`[DIAG] Task handoff DONE session=${sessionId} activeAgent=${swarmState.activeAgent.get(sessionId)}`,
					);
			}

			deleteStoredInputArgs(input.callID);
			if (_dbg)
				// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for tool execution flow
				console.error(`[DIAG] toolAfter COMPLETE tool=${_toolName}`);
			// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
		}) as any,

		// Mark agent shell calls, so that the CLI refuses human-only commands
		// from them. The host merges `output.env` over its own environment, so
		// blanking is the only way to drop an inherited override. OpenCode 2
		// has no such hook; there the CLI reads the host's own session variable.
		'shell.env': async (
			input: { callID?: string },
			output: { env: Record<string, string> },
		): Promise<void> => {
			if (![..._agentShellCalls.values()].includes(input.callID ?? '')) return;
			output.env[AGENT_SHELL_ENV] = '1';
			output.env[HUMAN_ONLY_OVERRIDE_ENV] = '';
		},

		// Track agent delegations and active agent
		// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
		'chat.message': (async (input: any, output: any) => {
			// Model-chain exhaustion is a blocking request-boundary condition. Keep
			// this preflight outside safeHook so the host cannot silently continue on
			// the primary/default model after every configured model is exhausted.
			try {
				if (input?.sessionID && typeof input?.agent === 'string') {
					// Issue #2989 review (F-001): record the exact chat-boundary
					// agent BEFORE anything else. The session.error no-route
					// branch resolves its chain from this identity — the shared
					// activeAgent pointer is reset by every Task-tool
					// completion and would misresolve a same-turn provider
					// error for a swarm-prefixed primary agent.
					recordSessionChatAgent(String(input.sessionID), input.agent);
					const routeModel = resolveTaskRouteModelChain(String(input.agent));
					if (routeModel) {
						const resolution = await resolveTaskChatModelOverride({
							childSessionID: String(input.sessionID),
							role: routeModel.role,
							primaryModel: routeModel.primaryModel,
							fallbackModels: routeModel.fallbackModels,
							lookupParentSessionID: lookupParentSessionIDForTaskRoute,
						});
						if (resolution.status === 'exhausted') {
							const error = new Error(
								`MODEL_FALLBACK_EXHAUSTED: no configured model remains for ${routeModel.role}`,
							);
							error.name = 'TaskModelFallbackExhaustedError';
							throw error;
						}
					}
				}
			} catch (error) {
				if (
					error instanceof Error &&
					error.name === 'TaskModelFallbackExhaustedError'
				) {
					throw error;
				}
				// Parent lookup is advisory when no bound route can be resolved. The
				// existing safe handler below preserves diagnostics without blocking an
				// unrelated message.
			}

			await safeHook(
				// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
				async (input: any, output: any) => {
					if (process.env.DEBUG_SWARM)
						// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for chat message flow
						console.error(
							`[DIAG] chat.message agent=${input.agent ?? 'none'} session=${input.sessionID}`,
						);
					// Issue #2493 (K3 UX-3): one-time first-run advisory when a
					// session runs on a non-architect agent (see
					// src/hooks/non-architect-advisory.ts). Fail-open: never
					// blocks message processing.
					try {
						if (
							input?.sessionID &&
							typeof input?.agent === 'string' &&
							input.agent.trim() !== ''
						) {
							maybeEmitNonArchitectAdvisory(
								String(input.sessionID),
								String(input.agent),
							);
						}
					} catch {
						// Advisory-only; never block chat processing.
					}
					if (
						input?.sessionID &&
						typeof input?.agent === 'string' &&
						output &&
						typeof output === 'object' &&
						typeof (output as { message?: unknown }).message === 'object' &&
						(output as { message?: unknown }).message !== null
					) {
						const routeModel = resolveTaskRouteModelChain(String(input.agent));
						if (routeModel) {
							const resolution = await resolveTaskChatModelOverride({
								childSessionID: String(input.sessionID),
								role: routeModel.role,
								primaryModel: routeModel.primaryModel,
								fallbackModels: routeModel.fallbackModels,
								lookupParentSessionID: lookupParentSessionIDForTaskRoute,
							});
							if (resolution.status === 'override' && resolution.model) {
								(
									output as {
										message: {
											model?: {
												providerID: string;
												modelID: string;
											};
										};
									}
								).message.model = resolution.model;
							} else if (resolution.status === 'missing') {
								// Issue #2989: no Task route for this session —
								// a primary/host-driven session. Apply its own
								// role-scoped fallback selection (advanced on
								// session.error) at this request boundary. The
								// read is non-seeding, so a session with no
								// prior provider failure is untouched. An
								// exhausted chain never throws here: a primary
								// session's user message must never be blocked
								// by the plugin (the exhaustion advisory was
								// already emitted on the error).
								const sessionResolution = resolveSessionChatModelOverride({
									sessionID: String(input.sessionID),
									role: routeModel.role,
									swarmID: routeModel.swarmID,
									primaryModel: routeModel.primaryModel,
									fallbackModels: routeModel.fallbackModels,
								});
								if (
									sessionResolution.status === 'override' &&
									sessionResolution.model
								) {
									(
										output as {
											message: {
												model?: {
													providerID: string;
													modelID: string;
												};
											};
										}
									).message.model = sessionResolution.model;
								}
							}
						}
					}
					// Seed the model/provider identity before messages.transform. The
					// system hook later supplies the authoritative context limit; this
					// bounded identity relay lets the earlier architect adapter select
					// the same model without inventing a durable prompt state.
					if (input?.sessionID) {
						const messageModel = (
							output as {
								message?: {
									model?: {
										id?: unknown;
										modelID?: unknown;
										providerID?: unknown;
									};
								};
							}
						).message?.model;
						if (messageModel && typeof messageModel === 'object') {
							setLiveContextWindow(String(input.sessionID), undefined, {
								modelID:
									typeof messageModel.modelID === 'string'
										? messageModel.modelID
										: typeof messageModel.id === 'string'
											? messageModel.id
											: undefined,
								providerID:
									typeof messageModel.providerID === 'string'
										? messageModel.providerID
										: undefined,
							});
						}
					}
					await delegationHandler(input, output);

					// (#1849) Resolve + cache the canonical cohort id once per session
					// at chat.message (where sessionID + agent are reliably present), so
					// the system-enhancer's cohort-identity line and the
					// PromotionEvidenceRecord writer never re-run resolveCohortId (git)
					// on a hot path. Fail-open + bounded; ignored error leaves the cache
					// unset and callers fall back to readLinkPointer / re-resolve-once.
					if (input?.sessionID) {
						try {
							await cacheCohortIdAtMessage(bootstrapRoot, input.sessionID);
						} catch {
							/* non-blocking — cache stays unset */
						}
					}

					// Full-Auto v2 cadence: increment architect-turn counter and, when a
					// cadence trigger fires (every N turns / minutes / near-limit
					// denials), dispatch a critic oversight call in the background.
					// Critic-internal tool calls run on ephemeral sessions that have
					// no durable run state, so they short-circuit inside
					// tickAndMaybeDispatchCadence and do NOT recurse.
					try {
						// First-class toggle: no config.full_auto.enabled gate — the
						// tick short-circuits on the durable run state when Full-Auto
						// was never activated for this session.
						if (input?.sessionID && input?.agent) {
							const stripped = stripKnownSwarmPrefix(String(input.agent));
							if (stripped === 'architect') {
								tickAndMaybeDispatchCadence(
									bootstrapRoot,
									input.sessionID,
									'architectTurns',
									config,
									{ activeAgent: String(input.agent) },
								);
							}
						}
					} catch {
						// Best-effort — never block chat.message.
					}

					if (process.env.DEBUG_SWARM)
						// biome-ignore lint/suspicious/noConsole: DEBUG_SWARM-gated diagnostic for chat message flow
						console.error(
							`[DIAG] chat.message DONE agent=${input.agent ?? 'none'}`,
						);
				},
			)(input, output);
			// biome-ignore lint/suspicious/noExplicitAny: Plugin API requires generic hook wrappers
		}) as any,

		// v6.7 Background automation framework (scaffold only)
		// Exposed for future Task 5.x business feature integration
		automation: automationManager,
	};
}

/**
 * Read the host-provided agent name off a tool hook input (OpenCode v2 sends
 * it on every tool hook; v1 does not). Returns the trimmed name, or undefined
 * when absent / empty / not a string, so a malformed value can never throw.
 */
function readHostAgent(input: unknown): string | undefined {
	const agent = (input as { agent?: unknown } | undefined)?.agent;
	return typeof agent === 'string' ? agent.trim() || undefined : undefined;
}

/**
 * Shared registration-table builder (#2910 W3): the EXACT body the v1
 * `config` hook runs, extracted so the v2 fresh-tables builder
 * (`buildV2RegistrationTables`) reproduces the registration inputs from ONE
 * source — agent merge, worktree-lane permission scoping, auto-select
 * promotions and the /swarm command table. Mutates `opencodeConfig` in
 * place; v1 behavior is byte-equivalent (the v1 hook still runs against its
 * own synthetic object with its init-time closure values).
 */
function applySwarmRegistrationTables(
	opencodeConfig: Record<string, unknown>,
	agents: Record<string, unknown>,
	inputs: {
		directory: string;
		lanePermissions: Parameters<typeof applyLanePermissions>[2];
		autoSelectArchitect: boolean | string | undefined;
	},
): void {
	const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
		typeof value === 'object' && value !== null;
	const pluginConfig = opencodeConfig as Record<string, unknown> & {
		agent?: Record<string, unknown>;
	};

	// Normalize agent config to a plain object if it's absent or a non-object primitive
	if (!isObjectRecord(pluginConfig.agent)) {
		pluginConfig.agent = {};
	}
	const agentConfig = pluginConfig.agent;

	// Merge agent configs (don't override default_agent)
	Object.assign(agentConfig, agents);

	// Worktree-lane permission scoping.
	//
	// OpenCode partitions permission state per directory, and `Plugin.state`
	// is built through the same directory-keyed InstanceState cache as
	// `Permission.state` — so when this hook runs inside a lane instance,
	// `inputs.directory` IS the lane path. Pre-resolving `external_directory`
	// here prevents the ask from ever being raised, which matters because a
	// lane instance has no TUI that could answer one (the host's
	// `Permission.ask` awaits its deferred with no timeout).
	//
	// A no-op for every ordinary session: `applyLanePermissions` mutates
	// nothing unless the directory resolves as a swarm worktree lane.
	// Wrapped because a config-hook throw is logged and ignored by the host
	// (`tryPromise` + `tapError` + `ignore`), which would silently drop the
	// agent registration work above on some future refactor.
	try {
		// The lane mode is read straight off the caller's `config` rather than
		// via
		// `resolveWorktreeIsolationConfig`: that resolver is a spread over
		// DEFAULT_WORKTREE_ISOLATION_CONFIG whose `lane_permissions` default
		// is this same 'scoped_allow', so the two are behaviourally
		// identical here — and the direct read keeps this builder off the
		// resolver's import chain. Do not "simplify" it into that import
		// without re-checking the init-path cost.
		applyLanePermissions(
			opencodeConfig,
			inputs.directory,
			inputs.lanePermissions,
		);
	} catch (err) {
		addDeferredWarning(
			`[swarm] lane permission scoping failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	// Auto-select architect: disable competing built-in agents when enabled
	const autoSelect = inputs.autoSelectArchitect;
	if (autoSelect) {
		// Check that at least one architect agent exists in the generated set
		const hasArchitect = Object.keys(agents).some(
			(name) => stripKnownSwarmPrefix(name) === 'architect',
		);
		if (hasArchitect) {
			// Disable build and plan built-in agents
			for (const builtin of ['build', 'plan'] as const) {
				const existing = agentConfig[builtin];
				if (isObjectRecord(existing) && existing.disable === true) {
					// User already disabled this agent — respect their override
					continue;
				}
				agentConfig[builtin] = {
					...(isObjectRecord(existing) ? existing : {}),
					disable: true,
				};
			}

			// Warn when boolean true and multiple architects are primary
			if (autoSelect === true) {
				const primaryArchitects = Object.entries(agents).filter(
					([name, cfg]) =>
						stripKnownSwarmPrefix(name) === 'architect' &&
						isObjectRecord(cfg) &&
						cfg.mode === 'primary',
				);
				if (primaryArchitects.length > 1) {
					const names = primaryArchitects.map(([n]) => n).join(', ');
					addDeferredWarning(
						`[swarm] auto_select_architect is true but ${primaryArchitects.length} architect agents are primary (${names}). Consider setting auto_select_architect to a specific agent name.`,
					);
				}
			}

			// When a specific architect name is provided, demote non-matching architects to subagent
			if (typeof autoSelect === 'string' && autoSelect !== '') {
				const targetName = autoSelect;
				// Only proceed if the target is actually an architect-role agent
				const targetIsArchitect =
					Object.hasOwn(agents, targetName) &&
					stripKnownSwarmPrefix(targetName) === 'architect';

				if (targetIsArchitect) {
					// Demote non-matching architects to subagent
					for (const [name, cfg] of Object.entries(agents)) {
						if (
							stripKnownSwarmPrefix(name) === 'architect' &&
							name !== targetName
						) {
							agentConfig[name] = {
								...(isObjectRecord(cfg) ? cfg : {}),
								mode: 'subagent',
							};
						}
					}
					// Promote the target architect to primary
					const targetExisting = agentConfig[targetName];
					const targetAgent = agents[targetName];
					agentConfig[targetName] = {
						...(isObjectRecord(targetExisting) ? targetExisting : {}),
						...(isObjectRecord(targetAgent) ? targetAgent : {}),
						mode: 'primary',
					};
				} else {
					// Target is not a valid architect — warn the user
					addDeferredWarning(
						`[swarm] auto_select_architect is set to "${targetName}" but that is not a known architect agent. No architect demotion applied.`,
					);
				}
			}
		} else {
			// No architect agents found — warn the user
			addDeferredWarning(
				'[swarm] auto_select_architect is enabled but no architect agents were found in the generated set. The option has no effect.',
			);
		}
	}

	// Register /swarm command
	// Build a model-facing shortcut description from the registry entry (SSOT — can't drift).
	const shortcutDescription = (cmd: string): string => {
		const entry = COMMAND_REGISTRY[cmd as keyof typeof COMMAND_REGISTRY] as
			| { description?: string }
			| undefined;
		if (!entry?.description) {
			return `Use /swarm ${cmd}`; // fallback if registry entry is somehow missing
		}
		const desc =
			entry.description.charAt(0).toLowerCase() + entry.description.slice(1);
		return `Use /swarm ${cmd} to ${desc}`;
	};
	opencodeConfig.command = {
		...((opencodeConfig.command as Record<string, unknown>) || {}),
		swarm: {
			// Template is required by OpenCode and always sent to the LLM.
			// Keep it minimal — instructional text confuses non-frontier models.
			// The actual command is handled by command.execute.before hook.
			template: '/swarm $ARGUMENTS',
			description: (() => {
				// Derive the command list from the registry (single source of truth).
				// Include standalone (non-alias, non-deprecated, non-subcommand) commands.
				const standaloneCommands = VALID_COMMANDS.filter((cmd) => {
					const entry = COMMAND_REGISTRY[
						cmd as keyof typeof COMMAND_REGISTRY
					] as {
						aliasOf?: string;
						deprecated?: boolean;
						subcommandOf?: string;
					};
					return !entry.aliasOf && !entry.deprecated && !entry.subcommandOf;
				});
				return `Swarm management commands: /swarm [${standaloneCommands.join('|')}]`;
			})(),
		},
		// Individual subcommands for discoverability by weaker models (Haiku-class)
		'swarm-status': {
			template: '/swarm status',
			description:
				'Use /swarm status to show current swarm status and active phase',
		},
		'swarm-show-plan': {
			template: '/swarm show-plan $ARGUMENTS',
			description:
				'Use /swarm show-plan to view or filter the current execution plan',
		},
		'swarm-plan': {
			// #2493 review F-06: the palette previously typed the
			// deprecated alias `/swarm plan`; point the template at the
			// canonical command while keeping the shortcut key stable
			// for existing muscle memory and parity snapshots.
			template: '/swarm show-plan $ARGUMENTS',
			description:
				'Deprecated alias for /swarm show-plan (runs the canonical command)',
		},
		'swarm-agents': {
			template: '/swarm agents',
			description: 'Use /swarm agents to list registered swarm agents',
		},
		'swarm-history': {
			template: '/swarm history',
			description: 'Use /swarm history to show completed phases summary',
		},
		'swarm-config': {
			template: '/swarm config $ARGUMENTS',
			description: 'Use /swarm config to show or validate configuration',
		},
		'swarm-evidence': {
			template: '/swarm evidence $ARGUMENTS',
			description: 'Use /swarm evidence to view evidence bundles and summaries',
		},
		'swarm-receipt': {
			template: '/swarm receipt $ARGUMENTS',
			description:
				'Use /swarm receipt to emit or verify portable verification receipts (task|phase <id> [--export] | --verify <bundle>)',
		},
		'swarm-handoff': {
			template: '/swarm handoff',
			description:
				'Use /swarm handoff to prepare handoff brief for switching models mid-task',
		},
		'swarm-archive': {
			template: '/swarm archive',
			description: 'Use /swarm archive to archive old evidence bundles',
		},
		'swarm-diagnose': {
			template: '/swarm diagnose',
			description: 'Use /swarm diagnose to run health checks on swarm state',
		},
		'swarm-diagnosis': {
			template: '/swarm diagnosis',
			description: 'Use /swarm diagnosis to run health checks on swarm state',
		},
		'swarm-preflight': {
			template: '/swarm preflight',
			description: 'Use /swarm preflight to run preflight automation checks',
		},
		'swarm-sync-plan': {
			template: '/swarm sync-plan',
			description: 'Use /swarm sync-plan to sync plan.json with plan.md',
		},
		'swarm-benchmark': {
			template: '/swarm benchmark',
			description: 'Use /swarm benchmark to show performance metrics',
		},
		'swarm-gate-audit': {
			template: '/swarm gate-audit $ARGUMENTS',
			description:
				'Use /swarm gate-audit to run the bounded Tier-1 production gate matrix',
		},
		'swarm-gate-stats': {
			template: '/swarm gate-stats $ARGUMENTS',
			description:
				'Use /swarm gate-stats to summarize stored gate-audit evidence',
		},
		'swarm-skill-opt': {
			template: '/swarm skill-opt $ARGUMENTS',
			description:
				'Use /swarm skill-opt to govern skill optimization (plan|run|status|diff|approve|reject|rollback|history)',
		},
		'swarm-harness-opt': {
			template: '/swarm harness-opt $ARGUMENTS',
			description:
				'Use /swarm harness-opt to govern harness optimization rounds (plan|run|status|stop|history)',
		},
		'swarm-costs': {
			template: '/swarm costs $ARGUMENTS',
			description:
				'Use /swarm costs to show per-agent, task, gate, and retry token/cost totals',
		},
		'swarm-report': {
			template: '/swarm report $ARGUMENTS',
			description:
				'Use /swarm report to query swarm observability events (--task/--session/--trace/--run/--since/--json)',
		},
		'swarm-dashboard': {
			template: '/swarm dashboard',
			description:
				'Use /swarm dashboard to show the opt-in local mission-control dashboard URL and status',
		},
		'swarm-export': {
			template: '/swarm export',
			description: 'Use /swarm export to export plan and context as JSON',
		},
		'swarm-dataset-consent': {
			template: '/swarm dataset consent $ARGUMENTS',
			description:
				'Use /swarm dataset consent to grant or revoke the training-content consent (human-only, confirm token)',
		},
		'swarm-dataset-export': {
			template: '/swarm dataset export $ARGUMENTS',
			description:
				'Use /swarm dataset export to preview/write the deterministic governed dataset export (human-only, confirm token)',
		},
		'swarm-dataset-withdraw': {
			template: '/swarm dataset withdraw $ARGUMENTS',
			description:
				'Use /swarm dataset withdraw to purge vault content, tombstone, and revoke exports (human-only, confirm token)',
		},
		'swarm-reset': {
			template: '/swarm reset --confirm',
			description:
				'Use /swarm reset --confirm to clear swarm state (requires --confirm)',
		},
		'swarm-rollback': {
			template: '/swarm rollback $ARGUMENTS',
			description: 'Use /swarm rollback to restore swarm state to a checkpoint',
		},
		'swarm-retrieve': {
			template: '/swarm retrieve $ARGUMENTS',
			description: 'Use /swarm retrieve to retrieve full output from summary',
		},
		'swarm-clarify': {
			template: '/swarm clarify $ARGUMENTS',
			description:
				'Use /swarm clarify to clarify and refine a feature specification',
		},
		'swarm-analyze': {
			template: '/swarm analyze',
			description:
				'Use /swarm analyze to analyze spec vs plan for coverage gaps',
		},
		'swarm-specify': {
			template: '/swarm specify $ARGUMENTS',
			description:
				'Use /swarm specify to generate or import a feature specification',
		},
		'swarm-brainstorm': {
			template: '/swarm brainstorm $ARGUMENTS',
			description:
				'Use /swarm brainstorm to enter the architect MODE: BRAINSTORM planning workflow',
		},
		'swarm-loop': {
			template: '/swarm loop $ARGUMENTS',
			description:
				'Use /swarm loop <objective> to run a compound-engineering loop: brainstorm → plan → build → review → improve, iterating until done [--max-cycles 1..5] [--autonomy checkpoint|auto] [--depth standard|exhaustive] [--resume]',
		},
		'swarm-council': {
			template: '/swarm council $ARGUMENTS',
			description:
				'Use /swarm council <question> to convene a multi-model General Council deliberation (generalist / skeptic / domain expert) [--spec-review]',
		},
		'swarm-pr-review': {
			template: '/swarm pr-review $ARGUMENTS',
			description:
				'Use /swarm pr-review to launch deep PR review with multi-lane analysis',
		},
		'swarm-review': {
			template: '/swarm review $ARGUMENTS',
			description:
				'Use /swarm review to run the bounded whole-diff review engine for the selected local scope',
		},
		'swarm-pr-feedback': {
			template: '/swarm pr-feedback $ARGUMENTS',
			description:
				'Use /swarm pr-feedback to ingest and close known PR feedback (review comments, CI failures, conflicts) without a fresh broad review',
		},
		'swarm-abort-pr-workflow': {
			template: '/swarm abort-pr-workflow $ARGUMENTS',
			description:
				'Use /swarm abort-pr-workflow to clear a stuck PR_REVIEW/PR_FEEDBACK mechanical gate and stop the auto-resume loop; cancel an armed PR_FEEDBACK without publication with PR_FEEDBACK --cancel-publication <reason...> (human-only escape hatch)',
		},
		'swarm-pr-feedback-loop': {
			template: '/swarm pr-feedback-loop $ARGUMENTS',
			description:
				'Use /swarm pr-feedback-loop stop <reason...> to stop the autonomous PR babysitting settling loop for this session (human-only)',
		},
		'swarm-approve-plan-critic': {
			template: '/swarm approve-plan-critic $ARGUMENTS',
			description:
				'Use /swarm approve-plan-critic to record a MANUAL plan-critic approval that unblocks the ratchet-tighter critic_pre_plan execution gate when the critic already returned APPROVED but the snapshot was not recorded (human-only escape hatch)',
		},
		'swarm-approve-write': {
			template: '/swarm approve-write $ARGUMENTS',
			description:
				'Use /swarm approve-write to issue one exact, session-bound, one-shot write approval (human-only)',
		},
		'swarm-ci-monitor': {
			template: '/swarm ci-monitor $ARGUMENTS',
			description:
				'Use /swarm ci-monitor to drive an already-reviewed, approved PR to green and merged (monitor CI, fix, merge)',
		},
		'swarm-pr-subscribe': {
			template: '/swarm pr subscribe $ARGUMENTS',
			description: shortcutDescription('pr subscribe'),
		},
		'swarm-pr-unsubscribe': {
			template: '/swarm pr unsubscribe $ARGUMENTS',
			description: shortcutDescription('pr unsubscribe'),
		},
		'swarm-pr-status': {
			template: '/swarm pr status',
			description: shortcutDescription('pr status'),
		},
		'swarm-ci-simulate': {
			template: '/swarm ci-simulate $ARGUMENTS',
			description: shortcutDescription('ci-simulate'),
		},
		'swarm-ci': {
			template: '/swarm ci $ARGUMENTS',
			description: shortcutDescription('ci'),
		},
		'swarm-learning': {
			template: '/swarm learning',
			description: shortcutDescription('learning'),
		},
		'swarm-post-mortem': {
			template: '/swarm post-mortem $ARGUMENTS',
			description: shortcutDescription('post-mortem'),
		},
		'swarm-deep-dive': {
			template: '/swarm deep-dive $ARGUMENTS',
			description:
				'Use /swarm deep-dive to launch a read-only deep audit with parallel explorer waves, dual reviewers, and critic challenge',
		},
		'swarm-deep-research': {
			template: '/swarm deep-research $ARGUMENTS',
			description:
				'Use /swarm deep-research <question> to run a multi-source, fact-checked deep research pass and synthesize a cited report [--depth standard|exhaustive] [--max-researchers 1..6] [--rounds 1..4] [--brief]',
		},
		'swarm-codebase-review': {
			template: '/swarm codebase-review $ARGUMENTS',
			description:
				'Use /swarm codebase-review to launch codebase-review-swarm for a quote-grounded full-repo or large-subsystem audit',
		},
		'swarm-design-docs': {
			template: '/swarm design-docs $ARGUMENTS',
			description:
				'Use /swarm design-docs to generate or sync language-agnostic design docs for the project under build',
		},
		'swarm-sdd': {
			template: '/swarm sdd $ARGUMENTS',
			description:
				'Use /swarm sdd to inspect OpenSpec-compatible SDD artifacts',
		},
		'swarm-sdd-status': {
			template: '/swarm sdd status',
			description:
				'Use /swarm sdd status to show effective spec and OpenSpec artifact status',
		},
		'swarm-sdd-validate': {
			template: '/swarm sdd validate $ARGUMENTS',
			description:
				'Use /swarm sdd validate to validate OpenSpec-compatible SDD artifacts',
		},
		'swarm-sdd-project': {
			template: '/swarm sdd project $ARGUMENTS',
			description:
				'Use /swarm sdd project to materialize OpenSpec artifacts into .swarm/spec.md',
		},
		'swarm-blueprint-validate': {
			template: '/swarm blueprint validate $ARGUMENTS',
			description: shortcutDescription('blueprint validate'),
		},
		'swarm-blueprint-current': {
			template: '/swarm blueprint current',
			description: shortcutDescription('blueprint current'),
		},
		'swarm-blueprint-history': {
			template: '/swarm blueprint history',
			description: shortcutDescription('blueprint history'),
		},
		'swarm-blueprint-diff': {
			template: '/swarm blueprint diff $ARGUMENTS',
			description: shortcutDescription('blueprint diff'),
		},
		'swarm-blueprint-export': {
			template: '/swarm blueprint export $ARGUMENTS',
			description: shortcutDescription('blueprint export'),
		},
		'swarm-harness-candidate-validate': {
			template: '/swarm harness candidate validate $ARGUMENTS',
			description: shortcutDescription('harness candidate validate'),
		},
		'swarm-harness-candidate-show': {
			template: '/swarm harness candidate show $ARGUMENTS',
			description: shortcutDescription('harness candidate show'),
		},
		'swarm-harness-candidate-diff': {
			template: '/swarm harness candidate diff $ARGUMENTS',
			description: shortcutDescription('harness candidate diff'),
		},
		'swarm-issue': {
			template: '/swarm issue $ARGUMENTS',
			description:
				'Use /swarm issue to ingest a GitHub issue into the swarm workflow',
		},
		'swarm-qa-gates': {
			template: '/swarm qa-gates $ARGUMENTS',
			description:
				'Use /swarm qa-gates to view or modify QA gate profile for the current plan',
		},
		'swarm-dark-matter': {
			template: '/swarm dark-matter',
			description: 'Use /swarm dark-matter to detect hidden file couplings',
		},
		'swarm-knowledge': {
			template: '/swarm knowledge $ARGUMENTS',
			description:
				'Use /swarm knowledge for knowledge management (quarantine/restore/migrate)',
		},
		'swarm-memory': {
			template: '/swarm memory $ARGUMENTS',
			description:
				'Use /swarm memory for memory status, JSONL export/import, and SQLite migration',
		},
		'swarm-memory-status': {
			template: '/swarm memory status',
			description:
				'Use /swarm memory status to show provider and migration status',
		},
		'swarm-memory-export': {
			template: '/swarm memory export',
			description: 'Use /swarm memory export to write current memory to JSONL',
		},
		'swarm-memory-import': {
			template: '/swarm memory import',
			description:
				'Use /swarm memory import to import legacy JSONL into SQLite',
		},
		'swarm-memory-migrate': {
			template: '/swarm memory migrate',
			description:
				'Use /swarm memory migrate to run the one-time SQLite migration',
		},
		'swarm-curate': {
			template: '/swarm curate',
			description:
				'Use /swarm curate to curate knowledge artifacts and entries',
		},
		'swarm-consolidate': {
			template: '/swarm consolidate $ARGUMENTS',
			description:
				'Use /swarm consolidate to run quota-bounded skill-improver consolidation',
		},
		'swarm-concurrency': {
			template: '/swarm concurrency $ARGUMENTS',
			description:
				'Use /swarm concurrency to manage runtime concurrency override for plan execution',
		},
		'swarm-turbo': {
			template: '/swarm turbo',
			description: 'Use /swarm turbo to enable turbo mode for faster execution',
		},
		'swarm-epic': {
			template: '/swarm epic $ARGUMENTS',
			description: shortcutDescription('epic'),
		},
		'swarm-coupling': {
			template: '/swarm coupling $ARGUMENTS',
			description: shortcutDescription('coupling'),
		},
		'swarm-lanes': {
			template: '/swarm lanes',
			description: shortcutDescription('lanes'),
		},
		'swarm-guardrail-explain': {
			template: '/swarm guardrail explain $ARGUMENTS',
			description: shortcutDescription('guardrail explain'),
		},
		'swarm-guardrail-reset': {
			template: '/swarm guardrail reset $ARGUMENTS',
			description: shortcutDescription('guardrail reset'),
		},
		'swarm-guardrail-log': {
			template: '/swarm guardrail-log $ARGUMENTS',
			description: shortcutDescription('guardrail-log'),
		},
		'swarm-full-auto': {
			template: '/swarm full-auto $ARGUMENTS',
			description: 'Toggle Full-Auto Mode for the active session [on|off]',
		},
		'swarm-auto-proceed': {
			template: '/swarm auto-proceed $ARGUMENTS',
			description: 'Toggle auto-proceed mode for automatic phase advancement',
		},
		'swarm-write-retro': {
			template: '/swarm write-retro $ARGUMENTS',
			description:
				'Use /swarm write-retro to manually write a phase retrospective',
		},
		'swarm-reset-session': {
			template: '/swarm reset-session',
			description:
				'Use /swarm reset-session to clear session state and delegation chains',
		},
		'swarm-recover': {
			template: '/swarm recover $ARGUMENTS',
			description:
				'Use /swarm recover to settle wedged coder settlements [task_id] [--force]',
		},
		'swarm-attest': {
			template: '/swarm attest $ARGUMENTS',
			description:
				'Use /swarm attest to verify a git-external deliverable with pinned read-only anchors [task_id]',
		},
		'swarm-simulate': {
			template: '/swarm simulate $ARGUMENTS',
			description: 'Use /swarm simulate to run a simulated agent session',
		},
		'swarm-promote': {
			template: '/swarm promote $ARGUMENTS',
			description:
				'Use /swarm promote to promote knowledge entries to production',
		},
		'swarm-checkpoint': {
			template: '/swarm checkpoint $ARGUMENTS',
			description: 'Use /swarm checkpoint to save or restore git checkpoints',
		},
		'swarm-config-doctor': {
			template: '/swarm config doctor',
			description: 'Use /swarm config doctor to diagnose configuration issues',
		},
		'swarm-evidence-summary': {
			template: '/swarm evidence summary',
			description: 'Use /swarm evidence summary to generate evidence summaries',
		},
		'swarm-finalize': {
			template: '/swarm finalize',
			description:
				'Use /swarm finalize to archive the swarm project and close active state',
		},
		'swarm-close': {
			template: '/swarm close',
			description: 'Deprecated alias for /swarm finalize',
		},
		'swarm-acknowledge-spec-drift': {
			template: '/swarm acknowledge-spec-drift',
			description:
				'Use /swarm acknowledge-spec-drift to acknowledge spec drift and suppress further warnings',
		},
		'swarm-doctor-tools': {
			template: '/swarm doctor tools',
			description:
				'Use /swarm doctor tools to run tool registration coherence check',
		},
		'swarm-context-map-stats': {
			template: '/swarm context-map stats',
			description: shortcutDescription('context-map-stats'),
		},
		'swarm-link': {
			template: '/swarm link $ARGUMENTS',
			description:
				'Use /swarm link to link this worktree to a shared knowledge store [name|status]',
		},
		'swarm-unlink': {
			template: '/swarm unlink $ARGUMENTS',
			description:
				'Use /swarm unlink to unlink this worktree from the shared knowledge store [--no-copy]',
		},
	};

	log('Config applied', {
		agents: Object.keys(agents),
		commands: ['swarm'],
	});
}

/**
 * Fresh registration-table builder for the v2 host path (#2910 W3 / AC5).
 * Injected into `openCodeSwarmV2Setup` as the per-instance config rebuild
 * source: a FRESH config read through the async loader (never the init-time
 * closure), the same release-aware auto-review resolution, project context
 * and lane-permission application the v1 init path feeds
 * `getAgentConfigs`, and the SAME shared table builder — no
 * side-effecting init re-run (no snapshot / repo-graph / bundled-skill
 * work). Invoked only from the user-triggered registration refresh, never
 * from plugin init.
 */
export async function buildV2RegistrationTables(directory: string): Promise<{
	agentTable: Record<string, unknown>;
	commandTable: Record<string, unknown>;
	agentModelPins: Record<string, string>;
}> {
	const loaded = await withTimeout(
		loadPluginConfigWithMetaAsync(directory),
		LOAD_PLUGIN_CONFIG_TIMEOUT_MS,
		new Error(
			`[opencode-swarm] v2: registration rebuild config read exceeded the ${LOAD_PLUGIN_CONFIG_TIMEOUT_MS}ms budget`,
		),
	).catch((err: unknown) => {
		log('v2 registration rebuild config read failed (non-fatal)', {
			error: err instanceof Error ? err.message : String(err),
		});
		return getSafeDefaultConfigLoadResult();
	});
	const config = loaded.config;
	let autoReviewConfig: AutoReviewConfig;
	try {
		// Same release-aware resolution as the init path (the
		// configWithResolvedAutoReview equivalent at the getAgentConfigs call).
		autoReviewConfig = resolveAutoReviewConfigForInit(
			config.auto_review ?? {},
			{
				preset: config.preset,
			},
		);
	} catch (error) {
		log('v2 registration rebuild auto_review resolution failed (non-fatal)', {
			error: error instanceof Error ? error.message : String(error),
		});
		autoReviewConfig = resolveAutoReviewConfigForInit({ enabled: false });
	}
	const configWithResolvedAutoReview = {
		...config,
		auto_review: autoReviewConfig,
	};
	// Project-context parity with the init path's parallel bounded read
	// (src/index.ts projectContextP): same 300ms language-backend budget, a
	// source-only workspace skips the graph entirely.
	const projectContext = hasManifestAncestor(directory)
		? await withTimeoutSignal(
				async (signal) => {
					const mod = await import('./agents/project-context');
					return mod.buildProjectContext(directory, signal);
				},
				300, // LANG_BACKEND_DETECTION_TIMEOUT_MS — see project-context.ts
				new Error(
					'[opencode-swarm] v2: registration rebuild language-backend detection exceeded 300ms',
				),
			).catch((err: unknown) => {
				log(
					'v2 registration rebuild language-backend detection failed (non-fatal)',
					{ error: err instanceof Error ? err.message : String(err) },
				);
				return null;
			})
		: null;
	// Review PRR-016 (swarm-pr-review pr3444-20261025): a STABLE sessionId —
	// getAgentConfigs writes an `agent-tools-<sid>.json` evidence snapshot,
	// and an undefined sid became `init-<Date.now()>`, so EVERY refresh (even
	// one that later concludes tables-unchanged — the write happens inside
	// getAgentConfigs, before the comparison) added a NEW timestamped file
	// with no retention sweep. The stable sid makes the file a single
	// overwritten agent-tools-v2-registration-refresh.json (getAgentConfigs
	// only interpolates the sid into the filename — any non-numeric string is
	// fine).
	const agents = getAgentConfigs(
		configWithResolvedAutoReview,
		directory,
		'v2-registration-refresh',
		projectContext ?? undefined,
	);
	const synthetic: Record<string, unknown> = {};
	applySwarmRegistrationTables(synthetic, agents, {
		directory,
		lanePermissions: config.worktree?.lane_permissions ?? 'scoped_allow',
		autoSelectArchitect: config.auto_select_architect,
	});
	return {
		agentTable: (synthetic.agent ?? {}) as Record<string, unknown>,
		commandTable: (synthetic.command ?? {}) as Record<string, unknown>,
		// Issue #4129: the refresh re-reads configuration, so it must also
		// re-derive the pins; otherwise a pin-only edit (which leaves the
		// stripped table byte-identical) would never reach the transform.
		agentModelPins: buildAgentModelPins(
			configWithResolvedAutoReview,
			Object.keys(agents),
		),
	};
}

// Dual-shape plugin entrypoint (issue #3004 / ADR-0003):
//
// v1 hosts (OpenCode 1, @opencode-ai/plugin 1.x): readV1Plugin reads
// `mod.default`, requires at least one of { id, server, tui } and calls
// `server()` — it never consults other keys, so the added `setup` is inert
// there (verified against anomalyco/opencode readV1Plugin at v1.18.3 and
// v1.18.33; issue #675 history preserved below).
//
// v2 hosts (OpenCode 2, @opencode/plugin 2.x): the plugin-module loader
// decodes `mod.default` against Schema.Struct({ default: Union([{id, effect},
// {id, setup}]) }) — excess keys are ignored — and calls `setup(ctx)` with the
// v2 Context. The v2 registration surface lives in src/host/v2/ (see
// docs/host/v2-hook-inventory.md for the full v1→v2 mapping).
//
// `satisfies` keeps the wrapper type-checked against the inferred shape without
// loosening the OpenCodeSwarm function's `Plugin` type. The id literal must
// match the package name in package.json.
export default {
	id: 'opencode-swarm' as const,
	server: OpenCodeSwarm,
	setup: (ctx: unknown) =>
		openCodeSwarmV2Setup(ctx as V2PluginContext, {
			// Dependency-injected so src/host/v2 never imports this module (no
			// index ↔ host cycle); the cast bridges the structural subset the
			// adapter declares to the full inferred hooks type.
			runInit: runServerInit as unknown as V2SetupDependencies['runInit'],
			// #2910 W3: the fresh-tables builder is this setup instance's config
			// rebuild source — a successful config-doctor --fix dispatch refreshes
			// the v2 registration tables through it.
			buildV2RegistrationTables,
		}),
} satisfies {
	id: string;
	server: Plugin;
	setup: (ctx: never) => Promise<() => Promise<void>>;
};

// Type re-exports remain — they are erased at runtime so they do not appear
// in Object.values(mod) and cannot break OpenCode's plugin loader.
export type { AgentDefinition } from './agents';
// SQLite archive snapshot engine (issue #2030). Re-exported so the Node-side
// parity proof (scripts/repro-2030-archive-node.mjs) can exercise the REAL
// shipped engine — including the byte-budget preflight, typed reason_code,
// temp-then-rename publish, and row-count validation — under node:sqlite via
// the shared loader, not a standalone shim. Pure until invoked.
export { archiveSqliteSnapshot } from './commands/archive-sqlite.js';
export type {
	AgentName,
	AutomationCapabilities,
	AutomationConfig,
	AutomationMode,
	PipelineAgentName,
	PluginConfig,
	QAAgentName,
} from './config';
export { loadTier1EvaluationTasks } from './evaluation/fixtures.js';
export { recordTestImpactGateGroundTruth } from './evaluation/gate-ground-truth.js';
export type { EvaluatePrReviewRecoveryV1Options } from './evaluation/pr-review-recovery.js';
export { evaluatePrReviewRecoveryV1 } from './evaluation/pr-review-recovery.js';
export type {
	EvaluateCandidateV1Options,
	EvaluateCandidateV1Result,
} from './evaluation/public-api.js';
// Public evaluation API used by package-smoke and external optimizer tooling.
// These exports are pure until invoked and add no plugin-initialization work.
export {
	evaluateCandidateV1,
	evaluationV1,
} from './evaluation/public-api.js';
export type {
	AgentBlueprintV1,
	BlueprintPatchV1,
	HarnessBlueprintV1,
	HarnessCandidateManifestV1,
	OrchestrationSpecV1,
	PromptArtifactV1,
	ToolSpecV1,
} from './harness/contracts.js';
// Public declarative harness API. Callable and pure until explicitly invoked;
// it performs no plugin-initialization work and exposes no autonomous executor.
export { harnessMutationV1 } from './harness/public-api.js';

// Issue #3617 feedback round (PRR-001): the v2 model-apply gates resolve the
// registered roster key with an EXACT-match preference; a case-insensitive
// match is honored only when exactly one roster key matches, and a
// case-colliding pair ('Local' + 'local') is reported ambiguous instead of
// silently writing the sticky override onto whichever key hashed first.
// Module scope (hoisted): placed here so the pinned producer-citation lines
// earlier in this file never shift.
function resolveRegisteredRosterAgentKey(
	agents: Record<string, unknown>,
	exactAgentName: string,
): { registeredName?: string; ambiguous?: true } {
	const trimmed = exactAgentName.trim();
	const keys = Object.keys(agents);
	const exact = keys.find((name) => name === trimmed);
	if (exact !== undefined) return { registeredName: exact };
	const lower = trimmed.toLowerCase();
	const caseMatches = keys.filter((name) => name.toLowerCase() === lower);
	if (caseMatches.length === 1) return { registeredName: caseMatches[0] };
	if (caseMatches.length > 1) return { ambiguous: true };
	return {};
}

// Diagnostic identity strings are sanitized by the shared
// sanitizeDiagnosticScope helper (src/utils/diagnostic-scope.ts).

// Issue #3617 automation review (head bb0823236): the routed arm's "v2 model
// apply skipped" diagnostics must only fire on a v2 host — on v1 the
// applyV2AgentModelOverride call is a no-op and the advance lands at the
// chat.message boundary, so a skip line would misreport. The no-route arm
// uses the same helper for its collide line and noRouteSurface for no-key.
function logV2ApplySkip(message: string): void {
	if (hasV2AgentTransformSurface()) log(message);
}
