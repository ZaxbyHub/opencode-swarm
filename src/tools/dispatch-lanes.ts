import { createHash } from 'node:crypto';
import pLimit from 'p-limit';
import { z } from 'zod';
import { criticPromptProvenance } from '../agents/critic.js';
import { getSwarmAgents } from '../agents/index.js';
import {
	CANDIDATE_FIELD_COUNT,
	CANDIDATE_HEADERS,
	CLEAN_FIELD_COUNT,
	CLEAN_TEMPLATES,
} from '../background/candidate-contract.js';
import {
	emitDelegationBegin,
	isBenignSettleOutcome,
	recoverTerminalLaneReceipts,
	settleDelegationTerminal,
} from '../background/delegation-lifecycle.js';
import {
	hasLaneOutputBeenDelivered,
	markLaneOutputDelivered,
	resetLaneDeliveryStoreForTests,
} from '../background/lane-delivery-store.js';
import {
	buildLaneOutputPreview,
	readLaneOutput,
	storeLaneOutput,
} from '../background/lane-output-store.js';
import {
	appendDelegationTransition,
	type BackgroundDelegationRecord,
	type BackgroundDelegationResult,
	type BackgroundDelegationWorkflowLaneRecovery,
	buildTypedDelegationTerminal,
	DEFAULT_STALE_DELEGATION_TIMEOUT_MS,
	findByBatchIdDetailed,
	findByCorrelationIdDetailed,
	PR_REVIEW_BUDGET_EXHAUSTED,
	recordPendingDelegationDetailed,
	supersedeStaleLivenessVerdictLane,
} from '../background/pending-delegations.js';
import {
	encodePrReviewCollectionReceiptFooter,
	encodePrReviewCollectionReceiptShedMarkerFromReceipt,
	MAX_PR_REVIEW_COLLECTION_RECEIPT_ITEM_IDS,
	PR_REVIEW_COLLECTION_RECEIPT_PREFIX,
	PR_REVIEW_COLLECTION_RECEIPT_SHED_PREFIX,
	parsePrReviewCollectionReceiptFooter,
	parsePrReviewCollectionReceiptShedMarker,
	projectPrReviewCollectionReceipt,
	projectPrReviewCollectionReceiptShedMarker,
} from '../background/pr-review-collection-receipt.js';
import {
	buildPrReviewContractCard,
	decodePrReviewWorkflowBinding,
	encodePrReviewWorkflowBinding,
	firstPrReviewVerdictRowTemplateLine,
	PrReviewLaneResultEnvelopeSchema,
	prReviewLegacyTranscriptCompatibilityEnabled,
} from '../background/pr-review-contract.js';
import {
	PR_REVIEW_TRIGGER_DEFINITIONS,
	PrReviewInlineTriggerRowSchema,
	validatePrReviewInlineTriggerLedger,
} from '../background/pr-review-trigger-contract.js';
import {
	resolveExactMergeBaseAsync,
	resolvePrWorkflowRevisionDigestAsync,
	resolvePrWorkflowRevisionDigestDetailedAsync,
} from '../background/workspace-snapshot.js';
import {
	PR_REVIEW_CHILD_AGENT_TOOL_MAP,
	WRITE_TOOL_NAMES,
} from '../config/constants.js';
import { loadPluginConfig } from '../config/loader.js';
import {
	DEFAULT_PR_REVIEW_RESILIENCE_CONFIG,
	deriveSwarmIdentity,
	isKnownCanonicalRole,
	type PrReviewResilienceConfig,
	resolveGeneratedAgentRole,
} from '../config/schema.js';
import {
	classifyProviderFailure,
	sanitizeFailureEvidenceDisplay,
} from '../failures/invocation-failure.js';
import {
	activatePrWorkflow,
	assertCurrentCheckoutHead,
	assertPrReviewBaseCoverageSettled,
	bindPrReviewBase,
	bindPrReviewTriggerLedger,
	collectPrWorkflowPendingLaneLiveness,
	declareAndEnforcePrFeedbackVerification,
	derivePrReviewCriticDispatchInputs,
	derivePrReviewPresentationOrder,
	describePrWorkflowRevisionDigestFailure,
	enforcePrReviewBaseDimensions,
	enforcePrWorkflowDispatchLanesAsync,
	formatPrReviewLaneValidationFailure,
	PR_REVIEW_BASE_DIMENSION_IDS,
	PR_REVIEW_BASE_LANE_FLOORS,
	PR_REVIEW_MICRO_LANE_FLOORS,
	PR_REVIEW_PHASE_ADMITTED_ROLES,
	PR_WORKFLOW_PROBE_SKIPPED_NO_BUDGET_REASON,
	type PrReviewDepthTier,
	type PrReviewLaneValidationFailure,
	PrReviewResilienceCircuitOpenError,
	PrReviewResilienceRetryExhaustedError,
	type PrReviewVerdictCollectionReceipt,
	type PrWorkflowPendingLaneLiveness,
	readPrWorkflowGateState,
	recordPrFeedbackGateBatch,
	recordPrReviewMicroFamilyDispatch,
	recordPrReviewValidationBatch,
	rollbackPrReviewBaseAdmissionIfUnlaunched,
	rollbackPrReviewValidationBatchIfUnlaunched,
	validateExactStructuredReceiptCoverage,
	validatePrFeedbackVerificationOwnershipShape,
	validatePrReviewDiscoveryLaneCompletion,
	validatePrWorkflowTransportRecovery,
} from '../hooks/pr-workflow-gate.js';
import { buildLaneOrientationBlock } from '../hooks/repo-graph-injection.js';
import type { ParallelDispatcher } from '../parallel/dispatcher/parallel-dispatcher.js';
import { createParallelDispatcher } from '../parallel/dispatcher/parallel-dispatcher.js';
import { CIRCUIT_TERMINAL_DELEGATION_STATUSES } from '../pr-review/circuit.js';
import {
	type PrWorkflowPersistedStateBase,
	readPrWorkflowGateStateFromDisk,
} from '../pr-review/persistence.js';
import { reducePrReviewEvent } from '../pr-review/reducer.js';
import { swarmState } from '../state.js';
import { canonicalRootKeyFresh } from '../utils/canonical-root.js';
import { teardownEphemeralSession } from '../utils/ephemeral-session-teardown.js';
import * as logger from '../utils/logger.js';
import { dispatchWithModelFallback } from '../utils/model-dispatch-fallback.js';
import { isTransientProviderError } from '../utils/provider-error-classification.js';
import { createSwarmTool } from './create-tool.js';

/** Gate-state shape the collect identity read needs (structural superset of base). */
interface PrReviewCollectParentGateState
	extends PrWorkflowPersistedStateBase,
		PrReviewCollectParentStateSlice {}

export const MAX_LANES = 8;
export const MAX_PROMPT_CHARS = 80_000;
const COMMON_PROMPT_SEPARATOR = '\n\n';
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_ASYNC_LAUNCH_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 1_800_000;
const MAX_LANE_OUTPUT_CHARS = 20_000;
const ASYNC_MESSAGE_FETCH_LIMIT = 50;
const MAX_ERROR_CHARS = 200;
const ERROR_TRUNCATION_SUFFIX = '...';
const MAX_BATCH_ID_CHARS = 120;
// One canonical staleness horizon across the delegation subsystem (issue #2242
// R2): the gate's presumed-stale lane settlement and this collector must not
// disagree about when a lane counts as abandoned.
// Issue #2385 (recurrence class G-7): one canonical stale horizon
// (DEFAULT_STALE_DELEGATION_TIMEOUT_MS, re-exported by src/pr-review/
// lifecycle.ts); this local name is kept for the collect-timeout default
// below and reads the canonical constant directly.
const DEFAULT_ASYNC_STALE_TIMEOUT_MS = DEFAULT_STALE_DELEGATION_TIMEOUT_MS;
function isTerminalDelegationStatus(status: string): boolean {
	// Issue #2385: the single shared terminal-status vocabulary.
	return (
		CIRCUIT_TERMINAL_DELEGATION_STATUSES.has(status) || status === 'consumed'
	);
}

const DEFAULT_COLLECT_TIMEOUT_MS = DEFAULT_ASYNC_STALE_TIMEOUT_MS;
const MAX_COLLECT_TIMEOUT_MS = 60 * 60_000;
const COLLECT_POLL_INTERVAL_MS = 500;
const MAX_COLLECT_POLL_INTERVAL_MS = 10_000;
const MAX_STATUS_CALL_BUDGET_MS = 2_000;
// #2276: per-lane-kind final-response budgets for swarm-pr-review lanes. All
// derive from the 20_000-char inline preview window (MAX_LANE_OUTPUT_CHARS):
// every budget stays ≥2_000 under it, so a conforming lane's preview is never
// truncated and its terminal machine-readable rows always ride inside the
// preview. These bound ONLY the final response — never investigation volume.
const PR_REVIEW_RESPONSE_BUDGET_CEILING_CHARS = 18_000;
// A base lane owns one of the six full dimensions with multi-file analysis —
// the largest sustainable budget (observed runs need ~18k of row-bearing text).
const PR_REVIEW_BASE_LANE_RESPONSE_BUDGET_CHARS = 18_000;
// A micro family lane owns a narrow scope; 12k matched every successful
// caller-side budget instruction in the observed tier-L run. A consolidated
// micro lane (owned_workflow_lanes, allowed at depth tiers S/M — see the
// dispatch gate that rejects consolidation only at tier L) settles one
// attestation per owned lane, so its budget scales with the owned count.
const PR_REVIEW_MICRO_LANE_RESPONSE_BUDGET_CHARS = 12_000;
const PR_REVIEW_MICRO_PER_OWNED_LANE_CHARS = 2_000;
// A council lane settles a single attestation: the dispatch gate forbids
// owned_workflow_lanes on council/reviewer/critic lanes outright (consolidation
// applies only to base and micro discovery lanes), so its budget is flat.
const PR_REVIEW_COUNCIL_LANE_RESPONSE_BUDGET_CHARS = 12_000;
// Reviewer/critic verdict rows scale with the assigned item count: a floor
// plus a per-item increment, capped at the ceiling.
const PR_REVIEW_VERDICT_RESPONSE_FLOOR_CHARS = 6_000;
const PR_REVIEW_VERDICT_RESPONSE_PER_ITEM_CHARS = 1_500;
// Terminal-output guidance for lanes without a derived budget (the
// swarm-pr-feedback modes, which #2276 leaves on the pre-existing flat cap).
const PR_WORKFLOW_PROTOCOL_OUTPUT_MAX_CHARS = 12_000;
const MAX_ZOD_ISSUES_LISTED = 20;

/**
 * Issue #3358 AC1/AC3: the controller-authored suspension of the critic
 * agent's default PLAN REVIEW structure. Injected by
 * `applyPrWorkflowPromptContract` into every bound swarm-pr-review:critic
 * lane's CONTROLLER-BOUND block — the ONLY activation path (the critic agent's
 * own prompt no longer carries any PR-review text). Exported so the dispatch
 * admission belt and tests compare against the exact producer text.
 */
export const CRITIC_PROTOCOL_SELECTION_CLAUSE =
	"PROTOCOL SELECTION (#3358): the critic agent's default PLAN REVIEW output structure does not apply to this lane. Do not begin with PLAN REVIEW and do not call get_approved_plan; emit only the [CRITIC] verdict rows the contract card specifies, exactly one per assigned item id, and nothing else.";
/**
 * Configured session.create retry cap (issue #1615 / #2473): the 1-based
 * `generation` on a lane result and its delegation record counts create
 * attempts. Exported because the frozen per-scenario launch budget manifest
 * (tests/unit/tools/dispatch-lanes-launch-budget-manifest.ts, issue #2473)
 * derives its integer create-attempt bound from this contract constant
 * instead of re-hardcoding the value.
 */
export const MAX_SESSION_CREATE_GENERATIONS = 2;
const MAX_CREATE_FAILURE_WALK_NODES = 64;
const MAX_CREATE_FAILURE_WALK_DEPTH = 6;
const MAX_CREATE_FAILURE_SIGNAL_CHARS = 8_192;

const TRANSIENT_CREATE_STATUS_CODES = new Set([
	408, 429, 500, 502, 503, 504, 529,
]);
const TRANSIENT_CREATE_SIGNAL_PATTERN =
	/\b(?:408|429|500|502|503|504|529)\b|rate.?limit|timeout|timed.?out|overloaded|temporarily.?unavailable|provider[_\s-]?unavailable|server.?error|network.?connection.?lost|connection.?(?:refused|reset|timeout|lost)|bad.?gateway|gateway.?timeout|internal.?server.?error|service.?unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|broken.?pipe|dns(?:[\s_-]+(?:resolution)?)?[\s_-]+fail|name.?not.?resolved|EAI_AGAIN/i;
const PERMANENT_CREATE_SIGNAL_PATTERN =
	/authentication|unauthori[sz]ed|forbidden|invalid[_\s-]?(?:api[_\s-]?key|token|credential|configuration|config|agent|model)|unknown[_\s-]?(?:agent|model)|unsupported[_\s-]?(?:agent|model)|model.?not.?found|agent.?not.?found|permission.?denied|access.?denied|quota|usage.?limit|insufficient.?(?:quota|credits?)|payment.?required|credit.?balance|out of credits|billing.?(?:hard.?)?limit/i;
const PERMANENT_CREATE_STATUS_CODES = new Set([
	400, 401, 402, 403, 404, 405, 409, 410, 413, 422,
]);
const CREATE_FAILURE_FIELD_KEYS = [
	'status',
	'statusCode',
	'status_code',
	'httpStatus',
	'http_status',
	'code',
	'errorCode',
	'error_code',
	'message',
	'detail',
	'reason',
	'cause',
	'error',
	'response',
	'data',
	'body',
	'details',
	'errors',
	'isRetryable',
	'retryable',
] as const;
const CREATE_FAILURE_SCALAR_KEYS = new Set<string>(CREATE_FAILURE_FIELD_KEYS);
const CREATE_FAILURE_STATUS_KEYS = new Set([
	'status',
	'statusCode',
	'status_code',
	'httpStatus',
	'http_status',
	'code',
	'errorCode',
	'error_code',
	'response',
]);

const AGENT_NAME_SEPARATORS = ['_', '-', ' '] as const;

/**
 * Lane-output redelivery dedupe (issue #1988 C7, plan §7.4).
 * `collect_lane_results` is polled repeatedly by the PR-review protocol; once
 * a settled lane's output has been delivered once, re-delivering the same
 * bounded preview on every subsequent poll is the dominant controller-context
 * driver behind PR-review compaction loops (see S1.1). Delivery state is
 * tracked per `${batchId}\0${laneId}\0${digest}` key so later polls can omit
 * the `output` field (setting `output_omitted_repeat: true` instead) while
 * still returning every other metadata field unchanged.
 *
 * The state lives in `src/background/lane-delivery-store.ts`: keyed by the
 * collecting session and persisted to `.swarm/lane-delivery-cache.json`
 * (bounded 1024 keys, cross-session FIFO, best-effort write, fail-open load)
 * so dedupe survives plugin restarts and compaction cycles within a session.
 * Session keying also removes the old global-Set cross-session false
 * suppression (two sessions reusing batch_id/laneId/digest). `output` is only
 * ever suppressed when BOTH a digest AND a durable ref (`output_ref`,
 * recoverable via `retrieve_lane_output`) are present; if either is missing
 * — e.g. the artifact write failed — delivery falls open and keeps returning
 * the text inline, since there would otherwise be no way to recover it.
 */

/**
 * Formats a Zod issue list for error output, bounded to the first
 * {@link MAX_ZOD_ISSUES_LISTED} entries with a trailing "... and N more"
 * marker when truncated. A badly-malformed multi-lane payload can otherwise
 * produce dozens of issue lines, uncapped unlike every other error path in
 * this file (see MAX_ERROR_CHARS).
 */
function boundZodIssues(issues: readonly z.ZodIssue[]): string[] {
	const formatted = issues.map(
		(issue) => `${issue.path.join('.')}: ${issue.message}`,
	);
	if (formatted.length <= MAX_ZOD_ISSUES_LISTED) return formatted;
	const shown = formatted.slice(0, MAX_ZOD_ISSUES_LISTED);
	shown.push(`... and ${formatted.length - MAX_ZOD_ISSUES_LISTED} more`);
	return shown;
}

const PR_WORKFLOW_LANE_CHECKLISTS: Readonly<Record<string, string>> = {
	'intent-architecture':
		'obligations, claimed versus actual behavior, design fit, callers, consumers, sibling patterns, and documentation',
	'correctness-state':
		'control flow, boundary conditions, error paths, invariants, state transitions, persistence, and rollback behavior',
	'tests-falsifiability':
		'assertion strength, negative paths, fixtures and mocks, isolation, CI behavior, and falsification probes',
	'security-trust':
		'authentication, authorization, untrusted inputs, secrets, injection sinks, privilege, and write authority',
	'reliability-performance':
		'timeouts, retries, concurrency, cleanup, resource bounds, failure recovery, and performance regressions',
	'compatibility-delivery':
		'public contracts, schemas, migrations, platform portability, dependencies, packaging, deployment, and release behavior',
	'auth-identity-secrets':
		'identity, session, permission, authentication, authorization, secret, and cryptographic boundaries',
	'untrusted-input-boundaries':
		'parsing, serialization, query, template, filesystem, and network sources through every reachable sink',
	'subprocess-platform':
		'array-form execution, cwd, stdin, timeout, output bounds, kill paths, quoting, and OS/runtime portability',
	'concurrency-state':
		'locks, queues, caches, transactions, retries, races, session isolation, eviction, and state-machine transitions',
	'dependencies-build-release':
		'manifests, lockfiles, installers, build scripts, CI, artifacts, provenance, packaging, deployment, and release hygiene',
	'api-schema-migrations':
		'public APIs, wire/config/storage schemas, compatibility, defaults, migrations, flags, and rollback paths',
	'test-infrastructure':
		'test validity, isolation, mock leakage, fixtures, harnesses, coverage claims, and CI matrices',
	'ui-accessibility-i18n':
		'user interaction, rendering, keyboard and screen-reader access, focus, localization, and error states',
	'privacy-observability':
		'logs, telemetry, analytics, traces, diagnostics, retention, redaction, and sensitive-data exposure',
	'generated-provenance':
		'generated, vendored, binary, model-produced, codegen, and checked-in artifact source and reproducibility',
	'unclassified-risk':
		'every changed artifact or behavior not fully covered by another lane, with conservative escalation of ambiguity',
	'stage-b-reviewer':
		'every feedback item against the exact diff, fix correctness, adjacent regressions, repository contracts, and evidence quality',
	'stage-b-test':
		'every feedback item with independent targeted negative-path and regression probes on the Stage-A-bound revision',
	'closeout-reviewer':
		'the complete feedback inventory, final diff, tests, docs, release artifacts, scope, and unresolved risk',
	'closeout-critic':
		'challenge the closeout evidence, omissions, false confidence, severity, scope, and publication readiness',
};

const CONTROLLER_FIELD_CONTROL_SEPARATOR_PATTERN = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;

function canonicalizeControllerField(value: string): string {
	return value.replace(CONTROLLER_FIELD_CONTROL_SEPARATOR_PATTERN, ' ').trim();
}

type ControllerTokenClassification =
	| { ok: true; token: string }
	| { ok: false; reason: 'empty' | 'multiple' };

function classifyControllerTokenField(
	value: string,
): ControllerTokenClassification {
	const normalized = canonicalizeControllerField(value);
	if (!normalized) return { ok: false, reason: 'empty' };
	const tokens = normalized.split(/\s+/).filter(Boolean);
	if (tokens.length !== 1) return { ok: false, reason: 'multiple' };
	return { ok: true, token: tokens[0] ?? '' };
}

/**
 * Exported so a test can assert the RENDERED contract, not its source text: the
 * pipe-escaping rule is a backslash inside a template literal, where a single
 * backslash is silently dropped and would instruct lanes to emit the exact
 * character that breaks row parsing.
 */
const EXPLORER_CANDIDATE_COMMON_RULES = `

IMPORTANT — OUTPUT FORMAT REQUIREMENT:
When this lane's contract explicitly requires transcript rows, emit findings as
a pipe-delimited [CANDIDATE] table. The FIRST [CANDIDATE]-prefixed line is the
literal column header shown below, copied verbatim with field NAMES as its
values; data rows follow it.

Every candidate data row has exactly ${CANDIDATE_FIELD_COUNT} fields after the
marker. A literal pipe inside any field MUST be written as \\| — an unescaped |
starts a new field, and the row is rejected as malformed. The confidence value
is the final data field and must be exactly one token: HIGH, MEDIUM, or LOW.

Candidate IDs must be globally unique across the run; prefix them with the
exact workflow_lane value from this dispatch. Emit the header and machine rows
as plain text, never inside Markdown code fences; fenced rows are ignored as
quoted or example material.`;

const EXPLORER_CANDIDATE_COMMON_END = `
A [CLEAN] row has exactly ${CLEAN_FIELD_COUNT - 1} fields after the marker and NO
confidence field. A [CLEAN] attestation covers exactly ONE obligation (one lane or
micro_lane identity) that has zero findings for it — never alongside [CANDIDATE] rows
for the SAME obligation. A consolidated lane that owns multiple obligations MAY emit
[CLEAN] alongside [CANDIDATE] rows when they are for DIFFERENT obligations: [CANDIDATE]
rows for obligations where it found issues, and a distinct fully-populated [CLEAN]
attestation for each remaining owned obligation that had zero findings; every owned
obligation must receive exactly one of the two.
Write a substantive coverage_scope of at least 12 characters and concrete evidence of at least 20
characters; bare header-only output is UNATTESTED for every PR-review lane.
Do NOT use the default PROJECT/STRUCTURE output format for this dispatch.`;

const PR_REVIEW_DISCOVERY_RESULT_SUBMISSION_GUIDANCE = `

Profile A structured settlement comes first: call \`submit_pr_review_result\`
exactly once with the canonical lane result, then stop. Do not append duplicate
\`[CANDIDATE]\` / \`[CLEAN]\` transcript rows or recap prose after that tool
call. The transcript rows below are deprecated legacy-compatibility output only:
emit them only when the dispatched lane explicitly enables legacy transcript
compatibility.`;

export const BASE_EXPLORER_CANDIDATE_FORMAT_SUFFIX = `${EXPLORER_CANDIDATE_COMMON_RULES}

${PR_REVIEW_DISCOVERY_RESULT_SUBMISSION_GUIDANCE}

BASE WORKED EXAMPLE — copy only this shape. The first line is the header, not a finding:
${CANDIDATE_HEADERS.base_explorer}
[CANDIDATE] | example-base-001 | example-base | MEDIUM | correctness | src/a.ts:12 | claim without pipes | evidence without pipes | impact without pipes | HIGH

If this base explorer finds zero issues, emit its header followed by exactly:
${CLEAN_TEMPLATES.base_explorer}
${EXPLORER_CANDIDATE_COMMON_END}`;

export const MICRO_EXPLORER_CANDIDATE_FORMAT_SUFFIX = `${EXPLORER_CANDIDATE_COMMON_RULES}

${PR_REVIEW_DISCOVERY_RESULT_SUBMISSION_GUIDANCE}

MICRO WORKED EXAMPLE — copy only this shape. The first line is the header, not a finding:
${CANDIDATE_HEADERS.micro_lane}
[CANDIDATE] | example-micro-001 | example-micro | MEDIUM | correctness | src/a.ts:12 | claim without pipes | invariant without pipes | evidence without pipes | HIGH

If this micro or council explorer finds zero issues, emit its header followed by exactly:
${CLEAN_TEMPLATES.micro_lane}
${EXPLORER_CANDIDATE_COMMON_END}`;

/**
 * Issue #3310: council explorer lanes get a council-specific contract. The
 * shared MICRO suffix embeds the Profile A structured-settlement guidance, but
 * the settlement tool accepts only base and micro lanes and the council
 * agent's own prompt demands a fenced JSON block — obeying both produces
 * output no collector can settle. Rows only, no settlement guidance, and an
 * explicit response-format override.
 */
export const COUNCIL_EXPLORER_CANDIDATE_FORMAT_SUFFIX = `${EXPLORER_CANDIDATE_COMMON_RULES}

Response-format override (#3310): your reply is plain marker rows, not the fenced JSON block your default instructions request — emit the rows below as unfenced plain text. Profile A structured settlement does not apply to council lanes; the plain marker rows are the transport.

COUNCIL WORKED EXAMPLE — copy only this shape. The first line is the header, not a finding:
${CANDIDATE_HEADERS.micro_lane}
[CANDIDATE] | example-council-001 | example-council | MEDIUM | correctness | src/a.ts:12 | claim without pipes | invariant without pipes | evidence without pipes | HIGH

If this council explorer finds zero issues, emit its header followed by exactly:
${CLEAN_TEMPLATES.micro_lane}
${EXPLORER_CANDIDATE_COMMON_END}`;

/** Generic non-PR compatibility contract. PR-review modes use one family only. */
export const EXPLORER_CANDIDATE_FORMAT_SUFFIX = `${EXPLORER_CANDIDATE_COMMON_RULES}

Choose exactly one family from the dispatch context. Never combine fields from
the two families.

BASE WORKED EXAMPLE:
${CANDIDATE_HEADERS.base_explorer}
[CANDIDATE] | example-base-001 | example-base | MEDIUM | correctness | src/a.ts:12 | claim without pipes | evidence without pipes | impact without pipes | HIGH
Zero findings: ${CLEAN_TEMPLATES.base_explorer}

MICRO WORKED EXAMPLE:
${CANDIDATE_HEADERS.micro_lane}
[CANDIDATE] | example-micro-001 | example-micro | MEDIUM | correctness | src/a.ts:12 | claim without pipes | invariant without pipes | evidence without pipes | HIGH
Zero findings: ${CLEAN_TEMPLATES.micro_lane}
${EXPLORER_CANDIDATE_COMMON_END}`;

const READ_ONLY_LANE_ROLES: ReadonlySet<string> = new Set([
	'explorer',
	'reviewer',
	'test_engineer',
	'critic',
	'critic_oversight',
	'critic_sounding_board',
	'critic_drift_verifier',
	'critic_hallucination_verifier',
	'critic_architecture_supervisor',
	'critic_finding_validator',
	'sme',
	'researcher',
	'council_generalist',
	'council_skeptic',
	'council_domain_expert',
]);

const READ_ONLY_TOOL_DENYLIST = [
	...new Set([
		...WRITE_TOOL_NAMES,
		'extract_code_blocks',
		'multiedit',
		'multi_edit',
		'todo_write',
		'save_plan',
		'update_task_status',
		'phase_complete',
		'declare_scope',
		'declare_council_criteria',
		'submit_council_verdicts',
		'submit_phase_council_verdicts',
		'set_qa_gates',
		'write_retro',
		'write_drift_evidence',
		'write_hallucination_evidence',
		'write_mutation_evidence',
		'knowledge_add',
		'knowledge_remove',
		// Issue #1821 Workstream C: mining persists a report under `.swarm/`,
		// so it must not run inside a read-only lane.
		'consensus_mine',
		'summarize_work',
		'doc_scan',
		'lint',
	]),
] as const;

const LaneSchema = z.object({
	id: z
		.string()
		.min(1)
		.max(80)
		.regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)
		.describe('Stable lane identifier, unique within this dispatch batch'),
	agent: z
		.string()
		.min(1)
		.max(120)
		.describe(
			'Read-only swarm agent name, including any generated swarm prefix',
		),
	prompt: z
		.string()
		.min(1)
		.max(MAX_PROMPT_CHARS)
		.describe('Full lane prompt to send to the requested agent'),
	workflow_lane: z
		.string()
		.min(1)
		.max(120)
		.optional()
		.describe(
			'Required mechanical policy identifier in PR workflows; distinct from the retry-safe lane id',
		),
	owned_workflow_lanes: z
		.array(z.string().trim().min(1).max(120))
		.min(1)
		.max(11)
		.optional()
		.describe(
			'Complete dimension/family set a consolidated PR-review base or micro lane covers under the controller-computed depth tier; must include workflow_lane. Omit for singleton lanes.',
		),
	feedback_item_ids: z
		.array(z.string().trim().min(1).max(120))
		.min(1)
		.optional()
		.describe('PR-feedback ledger item IDs owned exclusively by this lane'),
	review_item_ids: z
		.array(z.string().trim().min(1).max(160))
		.min(1)
		.max(MAX_PR_REVIEW_COLLECTION_RECEIPT_ITEM_IDS)
		.optional()
		.describe(
			'Candidate/finding IDs owned by a PR-review reviewer or critic lane; every ID requires a parseable verdict row',
		),
});

const DispatchLanesArgsSchema = z
	.object({
		lanes: z
			.array(LaneSchema)
			.min(1)
			.max(MAX_LANES)
			.describe('Read-only lane specs to dispatch concurrently'),
		common_prompt: z
			.string()
			.min(1)
			// Must carry real content: a whitespace-only value would prepend a blank
			// prefix + separator to every lane prompt without adding any context.
			.regex(/\S/, 'common_prompt must contain non-whitespace content')
			// Reserve room for the separator + at least 1 char of lane prompt so any
			// schema-valid common_prompt can coexist with the shortest valid lane
			// prompt without the combined length exceeding MAX_PROMPT_CHARS.
			.max(MAX_PROMPT_CHARS - COMMON_PROMPT_SEPARATOR.length - 1)
			.optional()
			.describe(
				'Optional shared context prepended to every lane prompt. Send large shared context (PR diff, obligation ledger, scope) ONCE here instead of inlining the same blob into each lane prompt; this keeps the tool-call payload small and avoids malformed/truncated tool-call JSON. Combined common_prompt + per-lane prompt must not exceed the per-lane character limit.',
			),
		max_concurrent: z
			.number()
			.int()
			.min(1)
			.max(MAX_LANES)
			.optional()
			.describe('Maximum lanes in flight at once; defaults to lane count'),
		timeout_ms: z
			.number()
			.int()
			.min(10)
			.max(MAX_TIMEOUT_MS)
			.optional()
			.describe(
				'Per-lane timeout in milliseconds. For blocking dispatch this covers session create and prompt execution; for async dispatch this covers launch only, never lane runtime.',
			),
		orientation: z
			.boolean()
			.optional()
			.describe(
				'Prepend a bounded, deterministic repo-graph orientation block (mission-relevant files, repo hubs, freshness line) to common_prompt when the repo graph is fresh and relevant. No schema default: availability depends on graph state, resolved at execute time (omitted ⇒ attempted, skipped when no fresh graph exists). Explicitly false disables the block entirely.',
			),
	})
	.superRefine(refineWorkflowLaneNamespace);

/**
 * Issue #2971: parse-time base/micro workflow-lane namespace disjointness.
 * A base dispatch cannot carry a micro trigger id and vice versa — the invalid
 * namespace must fail ARGUMENT PARSING, before a child session is created.
 * Generic (non-PR-review) modes keep the free-form lane label. Mode matching
 * uses the same raw `startsWith('swarm-pr-review:')` convention as the
 * downstream namespace checks. This gate is a namespace check only — it is
 * deliberately the looser side; stricter downstream mode-equality checks
 * still fail closed on their own terms for a mode that parses but does not
 * match at runtime.
 */
const PR_REVIEW_MICRO_TRIGGER_LANE_IDS: ReadonlySet<string> = new Set(
	PR_REVIEW_TRIGGER_DEFINITIONS.map((definition) => definition.id),
);

function refineWorkflowLaneNamespace(
	value: {
		mode?: string;
		lanes: Array<{ workflow_lane?: string; owned_workflow_lanes?: string[] }>;
	},
	ctx: z.RefinementCtx,
): void {
	const mode = value.mode;
	if (!mode) return;
	const isBase = mode.startsWith('swarm-pr-review:base');
	const isMicro = mode.startsWith('swarm-pr-review:micro');
	if (!isBase && !isMicro) return;
	const valid = isBase
		? new Set<string>(PR_REVIEW_BASE_DIMENSION_IDS)
		: PR_REVIEW_MICRO_TRIGGER_LANE_IDS;
	const vocabulary = isBase
		? PR_REVIEW_BASE_DIMENSION_IDS.join(', ')
		: [...PR_REVIEW_MICRO_TRIGGER_LANE_IDS].join(', ');
	const kind = isBase ? 'base dimension' : 'micro trigger';
	for (const lane of value.lanes) {
		const labels = [
			...(lane.workflow_lane ? [lane.workflow_lane] : []),
			...(lane.owned_workflow_lanes ?? []),
		];
		for (const label of labels) {
			if (!valid.has(label)) {
				ctx.addIssue({
					code: 'custom',
					path: ['lanes'],
					message: `lane workflow label "${label}" is not a ${kind} id for mode "${mode}"; valid ids: ${vocabulary}`,
				});
				return;
			}
		}
	}
}

const DispatchLanesAsyncArgsSchema = DispatchLanesArgsSchema.extend({
	launch_timeout_ms: z
		.number()
		.int()
		.min(10)
		.max(MAX_TIMEOUT_MS)
		.optional()
		.describe(
			'Async launch acceptance timeout in milliseconds. This only bounds session creation and promptAsync acceptance; it is never a lane runtime timeout. Deprecated alias: timeout_ms.',
		),
	batch_id: z
		.string()
		.min(1)
		.max(MAX_BATCH_ID_CHARS)
		.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/)
		.optional()
		.describe(
			'Stable async batch id for later collection; generated when omitted',
		),
	mode: z
		.string()
		.min(1)
		.max(80)
		.optional()
		.describe(
			'Advisory workflow mode, such as deep-dive. PR-review stages are COLON-SUFFIXED and the suffix is required. Accepted values: swarm-pr-review:base, swarm-pr-review:micro, swarm-pr-review:council, swarm-pr-review:reviewer, swarm-pr-review:critic, swarm-pr-feedback:verification. A bare "swarm-pr-review" does NOT enter the PR-review path — it skips the merge-base bind and later fails with "exact merge-base scope was not verified".',
		),
	pr_head_sha: z
		.string()
		.min(1)
		.max(80)
		.optional()
		.describe(
			'Full 40-char SHA of the PR head commit under review. Required when mode starts with swarm-pr-review: or swarm-pr-feedback:.',
		),
	base_sha: z
		.string()
		.regex(/^[0-9a-f]{6,64}$/i)
		.optional()
		.describe(
			'Exact merge base of base_ref and pr_head_sha — NOT the base branch tip. The controller recomputes `git merge-base -- <base_ref> <pr_head_sha>` and rejects any mismatch. Required when mode starts with swarm-pr-review:.',
		),
	base_ref: z
		.string()
		.regex(/^(?!-)[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/)
		.optional()
		.describe(
			'Base branch ref used to recompute the merge base. Use the REMOTE-TRACKING form (origin/main), and compute base_sha against that same ref. A local branch ref (main, refs/heads/main) is only as fresh as the last fetch — the PR-review preflight fetches refs/pull/<N>/head and not the base branch, so a local ref commonly resolves to a different merge base and the dispatch is rejected. Required when mode starts with swarm-pr-review:.',
		),
	scope: z.string().min(1).max(500).optional(),
	trigger_evaluation: z
		.array(PrReviewInlineTriggerRowSchema)
		.min(1)
		.optional()
		.describe(
			'Complete repository-agnostic trigger ledger required for the first swarm-pr-review:micro dispatch. The first successful micro dispatch freezes it in same-session workflow state; any subsequent micro batch may omit this property and reuse that exact frozen ledger. If supplied later, it must remain exactly identical. MATCHED families are dispatched and inapplicable families are NOT_TRIGGERED.',
		),
	feedback_inventory: z
		.array(z.string().trim().min(1).max(120))
		.min(1)
		.optional()
		.describe(
			'Complete immutable feedback item inventory required for swarm-pr-feedback:verification',
		),
	pr_review_wave_stage: z
		.enum(['canary', 'fanout'])
		.optional()
		.describe(
			'PR_REVIEW base-only staged dispatch marker. Required with pr_review_wave_attempt at depth tier M or L while pr_review_resilience is enabled. Use "canary" for the singleton probe lane and "fanout" for the follow-up batch that partitions the remaining unresolved base obligations.',
		),
	pr_review_wave_attempt: z
		.number()
		.int()
		.min(0)
		.max(2)
		.optional()
		.describe(
			'PR_REVIEW base-only staged attempt number, required together with pr_review_wave_stage at depth tier M or L while resilience is enabled: attempt 0 is the initial wave, followed by at most two retry attempts (1 and 2) over the exact unresolved-obligation target left by the previous attempt.',
		),
	pr_review_contract_retry: z
		.boolean()
		.optional()
		.describe(
			'PR_REVIEW base-only contract retry marker. Use only for one admitted retry of exactly one dimension whose previous terminal record was a contract failure; it is mutually exclusive with pr_review_wave_stage and pr_review_wave_attempt and does not consume staged retry budget.',
		),
});

const CollectLaneResultsArgsSchema = z.object({
	batch_id: z.string().min(1).max(MAX_BATCH_ID_CHARS),
	wait: z
		.boolean()
		.optional()
		.describe('Poll until all lanes settle or timeout'),
	timeout_ms: z
		.number()
		.int()
		.min(0)
		.max(MAX_COLLECT_TIMEOUT_MS)
		.optional()
		.describe('Total wait budget when wait=true'),
	include_pending: z
		.boolean()
		.optional()
		.describe(
			'Include pending/running lanes in lane_results. Defaults to true for non-blocking polls and false for wait=true joins.',
		),
	cancel_pending: z
		.boolean()
		.optional()
		.describe(
			'Deprecated destructive flag: a no-op request, kept for schema compatibility. This collector is observation-only and never aborts or settles a lane. When true, the response carries typed cancellation_refused guidance pointing at cancel_lane_batch (confirm + reason), the only authorized cancellation surface.',
		),
});

export type DispatchLaneSpec = z.infer<typeof LaneSchema>;

function validatePrReviewMicroDispatch(
	args: DispatchLanesAsyncArgs,
	depthTier: PrReviewDepthTier,
): void {
	const evaluation = args.trigger_evaluation;
	if (!evaluation) {
		throw new Error(
			'BLOCKED: initial PR_REVIEW micro dispatch requires the complete trigger_evaluation ledger; after the first successful same-session micro dispatch freezes it, a later micro batch may omit the property and reuse that exact ledger',
		);
	}
	let validated: ReturnType<typeof validatePrReviewInlineTriggerLedger>;
	try {
		validated = validatePrReviewInlineTriggerLedger(evaluation);
	} catch (error) {
		throw new Error(
			`BLOCKED: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const required = new Set<string>(validated.matchedIds);
	const laneOwnership = args.lanes.map((lane) => ({
		label: lane.workflow_lane ?? '',
		owned: lane.owned_workflow_lanes?.length
			? lane.owned_workflow_lanes
			: lane.workflow_lane
				? [lane.workflow_lane]
				: [],
	}));
	if (
		depthTier === 'L' &&
		laneOwnership.some((lane) => lane.owned.length !== 1)
	) {
		throw new Error(
			'BLOCKED: PR_REVIEW micro dispatch at depth tier L requires one dedicated lane per risk family; consolidated owned_workflow_lanes are allowed only at tiers S and M',
		);
	}
	const flattened = laneOwnership.flatMap((lane) => lane.owned);
	const duplicates = flattened.filter(
		(value, index) => flattened.indexOf(value) !== index,
	);
	const unmatched = flattened.filter((triggerId) => !required.has(triggerId));
	const invalidLabels = laneOwnership
		.filter(
			(lane) => lane.label.length === 0 || !lane.owned.includes(lane.label),
		)
		.map((lane) => lane.label || '(missing workflow_lane)');
	if (
		invalidLabels.length > 0 ||
		duplicates.length > 0 ||
		unmatched.length > 0
	) {
		throw new Error(
			`BLOCKED: PR_REVIEW micro lanes must have unique workflow_lane IDs from the mandatory repository-agnostic lane set, with workflow_lane contained in its own owned set; invalid: ${[
				...new Set([...invalidLabels, ...duplicates, ...unmatched]),
			].join(', ')}`,
		);
	}
	// Per-tier consolidation floor for a full sweep of the MATCHED set. The
	// ledger still evaluates all eleven families, but NOT_TRIGGERED families are
	// intentionally absent from dispatch and therefore from this floor.
	// Partial retry batches (a subset of families) are exempt so re-dispatching a
	// failed family never deadlocks; the aggregate floor on the final attestation
	// (write_pr_review_trigger_eval) catches any split-consolidation that dodges
	// this per-batch check.
	const coversAllFamilies =
		required.size > 0 && [...required].every((id) => flattened.includes(id));
	const microFloor = Math.min(
		PR_REVIEW_MICRO_LANE_FLOORS[depthTier],
		required.size,
	);
	if (coversAllFamilies && laneOwnership.length < microFloor) {
		throw new Error(
			`BLOCKED: PR_REVIEW micro dispatch at depth tier ${depthTier} covering all ${required.size} matched risk families requires at least ${microFloor} lanes; received ${laneOwnership.length}. Partial retry batches covering a subset of matched families are exempt; NOT_TRIGGERED families must not be dispatched.`,
		);
	}
}
export type DispatchLanesArgs = z.infer<typeof DispatchLanesArgsSchema>;
export type DispatchLanesAsyncArgs = z.infer<
	typeof DispatchLanesAsyncArgsSchema
>;
export type CollectLaneResultsArgs = z.infer<
	typeof CollectLaneResultsArgsSchema
>;

export type DispatchLaneStatus =
	| 'pending'
	| 'completed'
	| 'failed'
	| 'rejected'
	| 'cancelled'
	| 'stale'
	| 'ingesting'
	| 'consumed';

export interface DispatchLaneResult {
	id: string;
	agent: string;
	role: string;
	status: DispatchLaneStatus;
	session_id?: string;
	slot_id?: string;
	run_id?: string;
	/** One-based session.create attempt that produced this result. */
	generation?: number;
	started_at: string;
	completed_at: string;
	output?: string;
	output_chars?: number;
	output_truncated?: boolean;
	output_ref?: string;
	output_digest?: string;
	output_preview_chars?: number;
	output_degraded?: boolean;
	output_artifact_error?: string;
	transcript_incomplete?: boolean;
	message_count?: number;
	workflow_lane_failure_class?: BackgroundDelegationResult['workflowLaneFailureClass'];
	salvaged_workflow_lanes?: string[];
	salvaged_workflow_lane_recoveries?: Array<{
		workflow_lane: string;
		kind: BackgroundDelegationWorkflowLaneRecovery['kind'];
		reason: string;
	}>;
	accepted_review_item_ids?: string[];
	rejected_review_item_ids?: string[];
	/**
	 * Set to true when this lane's `output` preview was withheld because an
	 * identical preview (same batch, lane, and result digest) was already
	 * delivered on an earlier `collect_lane_results` poll. All other result
	 * metadata (`output_ref`, `output_digest`, `output_chars`, etc.) is still
	 * present, so callers who need the full text again should retrieve it via
	 * `retrieve_lane_output` using `output_ref` rather than re-polling for it.
	 */
	output_omitted_repeat?: boolean;
	error?: string;
}

export interface DispatchLanesResult {
	success: boolean;
	failure_class?: 'invalid_args' | 'no_client';
	message?: string;
	dispatched: number;
	completed: number;
	failed: number;
	rejected: number;
	max_concurrent: number;
	timeout_ms: number;
	lane_results: DispatchLaneResult[];
	errors?: string[];
}

export interface DispatchLanesAsyncResult {
	success: boolean;
	failure_class?:
		| 'invalid_args'
		| 'no_client'
		/**
		 * Connected host client without `promptAsync` (e.g. the v2 session
		 * shim): the async LAUNCH capability is missing, which is distinct
		 * from the whole client being unavailable (`no_client`). No lane is
		 * launched and no blocking route is substituted for the async
		 * receipt.
		 */
		| 'async_unsupported'
		| 'circuit_open'
		| 'retry_exhausted';
	message?: string;
	batch_id: string | null;
	dispatched: number;
	pending: number;
	failed: number;
	rejected: number;
	max_concurrent: number;
	launch_timeout_ms: number;
	/** Deprecated alias for launch_timeout_ms; retained for existing callers. */
	timeout_ms: number;
	lane_results: DispatchLaneResult[];
	errors?: string[];
}

export interface CollectLaneResultsResult {
	success: boolean;
	/**
	 * 'store_unreadable' (issue #2511) is distinct from 'not_found': the
	 * delegation store could not be read, so the batch is UNKNOWN, not absent.
	 */
	failure_class?:
		| 'invalid_args'
		| 'not_found'
		| 'no_client'
		| 'store_unreadable';
	message?: string;
	batch_id: string;
	total: number;
	completed: number;
	failed: number;
	cancelled: number;
	stale: number;
	pending: number;
	consumed: number;
	all_settled: boolean;
	lane_results: DispatchLaneResult[];
	/**
	 * Alert-only host liveness advisory for still-pending async lanes past
	 * the pending-liveness threshold (issue #2280 Part B). Present only when at
	 * least one such lane exists; never affects `success`, counts, settlement,
	 * or any lane's state.
	 */
	pending_liveness?: PrWorkflowPendingLaneLiveness[];
	/**
	 * Issue #2381: identities of every lane that had NOT settled when this
	 * collection returned. Present whenever any lane is unsettled, INDEPENDENT of
	 * `include_pending` — a caller must never have to opt in to learn that work is
	 * still outstanding, and a wait budget expiring is not evidence the work died.
	 *
	 * Purely additive: `lane_results` filtering and every aggregate counter are
	 * unchanged, so existing consumers are unaffected.
	 */
	pending_lanes?: CollectPendingLaneIdentity[];
	/** Host-exhausted attempts. Partial output is context for a fresh retry. */
	unsettled_coverage?: Array<{
		lane_id: string;
		dimension: string;
		owned_workflow_lanes?: string[];
		output_ref?: string;
	}>;
	/**
	 * Issue #2971: typed refusal entries present when the caller passed
	 * cancel_pending: true. The collector is observation-only — it never
	 * aborts or settles anything — so an ordinary cancellation request is
	 * answered with lane id, liveness evidence, and the next action (the
	 * authorized surface is cancel_lane_batch with confirm + reason).
	 */
	cancellation_refused?: CollectCancellationRefusal[];
	errors?: string[];
}

/**
 * Issue #2381: minimal, stable identity of an unsettled lane. `output_ref` is
 * carried when the record already has one (for example an `ingesting` lane whose
 * artifact was written before settlement) so a caller can still recover partial
 * output via `retrieve_lane_output` without a second collection.
 */
export interface CollectPendingLaneIdentity {
	batch_id: string;
	lane_id: string;
	status: string;
	output_ref?: string;
}

/**
 * Issue #2971: typed refusal for an ordinary (unconfirmed) cancellation
 * request against an active lane. Carries the lane id, the liveness evidence
 * the refusal is based on, and the next action — never an abort or a settle.
 */
export interface CollectCancellationRefusal {
	lane_id: string;
	host_status?: string;
	degraded_reason?: string;
	next_action: string;
}

export interface SessionOps {
	create(args: {
		body?: { parentID?: string; title?: string };
		query: { directory: string };
	}): Promise<{ data?: { id?: string } | null; error?: unknown }>;
	prompt(args: {
		path: { id: string };
		body: {
			agent: string;
			model?: { providerID: string; modelID: string };
			tools: ReadOnlyToolPermissions;
			parts: Array<{ type: 'text'; text: string }>;
		};
		signal?: AbortSignal;
	}): Promise<{
		data?: { parts?: Array<{ type: string; text?: string }> } | null;
		error?: unknown;
	}>;
	promptAsync?: (args: {
		path: { id: string };
		query?: { directory?: string };
		body: {
			agent: string;
			model?: { providerID: string; modelID: string };
			tools: ReadOnlyToolPermissions;
			parts: Array<{ type: 'text'; text: string }>;
		};
		signal?: AbortSignal;
	}) => Promise<{ data?: unknown; error?: unknown }>;
	messages?: (args: {
		path: { id: string };
		query?: { directory?: string; limit?: number };
	}) => Promise<{
		data?: Array<{
			info?: {
				role?: string;
				time?: { completed?: number };
				finish?: string;
				error?: unknown;
			};
			parts?: Array<{ type: string; text?: string }>;
		}> | null;
		error?: unknown;
	}>;
	status?: (args: { query?: { directory?: string } }) => Promise<{
		data?: Record<string, { type?: string }> | null;
		error?: unknown;
	}>;
	abort?: (args: { path: { id: string } }) => Promise<unknown>;
	delete(args: { path: { id: string } }): Promise<unknown>;
}

export const _internals: {
	getSessionOps: () => SessionOps | null;
	getGeneratedAgentNames: () => readonly string[];
	createParallelDispatcher: typeof createParallelDispatcher;
	loadPluginConfig: typeof loadPluginConfig;
	resolvePrWorkflowRevisionDigestAsync: typeof resolvePrWorkflowRevisionDigestAsync;
	resolveExactMergeBaseAsync: typeof resolveExactMergeBaseAsync;
	validatePrWorkflowTransportRecovery: typeof validatePrWorkflowTransportRecovery;
	validateExactStructuredReceiptCoverage: typeof validateExactStructuredReceiptCoverage;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
} = {
	getSessionOps: () =>
		(swarmState.opencodeClient?.session as unknown as SessionOps | undefined) ??
		null,
	getGeneratedAgentNames: () => swarmState.generatedAgentNames,
	createParallelDispatcher,
	loadPluginConfig,
	resolvePrWorkflowRevisionDigestAsync,
	resolveExactMergeBaseAsync,
	validatePrWorkflowTransportRecovery,
	validateExactStructuredReceiptCoverage,
	now: () => Date.now(),
	sleep,
};

export const _test_exports = {
	validatePrReviewMicroDispatch,
	ownPropertySeverityLookup,
	resolveCollectExpectedWorkflowIdentity,
	applyCommonPrompt,
	applyExplorerFormatSuffix,
	applyPrWorkflowPromptContract,
	augmentCommonPromptWithOrientation,
	buildCollectResult,
	buildReadOnlyTools,
	buildLaneSessionCreateArgs,
	extractAssistantTranscript,
	formatError,
	nextCollectPollInterval,
	promptHash,
	reserveCollectionLaneCallBudgets,
	reserveConcurrentLaneCallBudgets,
	assembleCollectionDiagnostics,
	addLaneDiagnostic,
	isRetryableSessionCreateFailure,
	DispatchLanesArgsSchema,
	DispatchLanesAsyncArgsSchema,
	DEFAULT_TIMEOUT_MS,
	DEFAULT_ASYNC_LAUNCH_TIMEOUT_MS,
	DEFAULT_ASYNC_STALE_TIMEOUT_MS,
	DEFAULT_COLLECT_TIMEOUT_MS,
	/**
	 * Clears the lane-output delivery de-dupe state (see S1.1) so tests can
	 * assert first-poll vs. repeat-poll behavior without cross-test
	 * bleed-through. Delegates to the persistent lane-delivery store's
	 * in-memory reset; disk state is untouched.
	 */
	resetDeliveredLaneOutputs: () => {
		resetLaneDeliveryStoreForTests();
	},
	// Test-only export seam: lets tests exercise the S1.1 output-delivery
	// de-duplication logic directly against in-memory record literals,
	// without round-tripping through the durable delegation store or a
	// SessionOps mock.
	recordToLaneResult,
	appendPrReviewCollectionReceipt,
	parsePrReviewCollectionReceipt,
	resolvePrReviewReceiptFallbacks,
	resolvePrReviewReceiptFallbacksFromState,
	consumePrReviewReceiptAppendFailureLog,
	startAsyncLanePrompt,
	// #2276: pure per-lane-kind budget derivation, exported beside the prompt
	// contract builder so budget scaling can be asserted without prompt-text
	// parsing (file precedent: prompt-construction internals live here).
	prReviewLaneResponseBudgetChars,
	// #3710: minimal test-only export. The collect-settlement inlineDetail
	// redaction seam (the PR_WORKFLOW_CONTRACT_INVALID thrown-cause site)
	// lives inside settleCollectedLane and is otherwise reachable only
	// through a full collect orchestration; exporting the pure composer lets
	// the regression suite drive it (plus its persisted lane-rejection
	// artifact via persistLaneRejectionDetail) directly.
	composeLaneRejectionError,
};

type ReadOnlyToolPermissions = Record<string, boolean> & {
	write: false;
	edit: false;
	patch: false;
};

export interface DispatchLanesExecutionContext {
	callerAgent?: string;
	sessionID?: string;
	/** Optional host-verified structured transport. Absent on current hosts. */
	prReviewStructuredPromptAdapter?: PrReviewStructuredPromptAdapter;
}

export interface PrReviewStructuredPromptAdapter {
	promptJsonSchema(args: {
		sessionId: string;
		agent: string;
		schema: unknown;
		parts: unknown[];
	}): Promise<unknown>;
}

/** Explicit pre-execution capability miss; the only adapter error that falls back. */
export class PrReviewStructuredPromptUnsupportedError extends Error {
	constructor(
		message = 'structured PR-review prompt transport is unsupported',
	) {
		super(message);
		this.name = 'PrReviewStructuredPromptUnsupportedError';
	}
}

/**
 * Issue #2382 split policy (critic-reviewed): the `enabled` flag is LIVE — the
 * current resolved config always wins, so disabling `pr_review_resilience`
 * immediately disarms an already-admitted workflow and a persisted snapshot can
 * never keep resilience semantics alive against a disabled config. Numeric
 * knobs are SNAPSHOT-STICKY: an admitted workflow keeps the knob values it was
 * admitted under (snapshot ?? configured), so mid-flight config edits cannot
 * move the threshold under an in-progress wave.
 */
function effectivePrReviewResilienceConfig(
	configured: PrReviewResilienceConfig,
	gateState?: {
		prReviewResilience?: {
			policy?: {
				enabled: boolean;
				canaryProbeMs: number;
				statusProbeTimeoutMs: number;
				correlatedFailureThreshold: number;
				maxRetryAttemptsAfterInitial: number;
				circuitOpenDurationMs?: number;
			};
		};
	},
): PrReviewResilienceConfig {
	const policy = gateState?.prReviewResilience?.policy;
	return {
		enabled: configured.enabled,
		canary_probe_ms: policy?.canaryProbeMs ?? configured.canary_probe_ms,
		status_probe_timeout_ms:
			policy?.statusProbeTimeoutMs ?? configured.status_probe_timeout_ms,
		correlated_failure_threshold:
			policy?.correlatedFailureThreshold ??
			configured.correlated_failure_threshold,
		max_retry_attempts_after_initial:
			policy?.maxRetryAttemptsAfterInitial ??
			configured.max_retry_attempts_after_initial,
		circuit_open_duration_ms:
			policy?.circuitOpenDurationMs ?? configured.circuit_open_duration_ms,
	};
}

export async function executeDispatchLanes(
	args: unknown,
	directory: string,
	context: DispatchLanesExecutionContext = {},
): Promise<DispatchLanesResult> {
	const parsed = DispatchLanesArgsSchema.safeParse(args);
	if (!parsed.success) {
		return failureResult({
			failure_class: 'invalid_args',
			message: 'Invalid dispatch_lanes arguments',
			errors: boundZodIssues(parsed.error.issues),
		});
	}

	const duplicateLaneIds = findDuplicateLaneIds(parsed.data.lanes);
	if (duplicateLaneIds.length > 0) {
		return failureResult({
			failure_class: 'invalid_args',
			message: 'Lane IDs must be unique within one dispatch_lanes batch',
			errors: duplicateLaneIds.map((id) => `Duplicate lane id: ${id}`),
		});
	}

	if (context.sessionID?.trim()) {
		try {
			await enforcePrWorkflowDispatchLanesAsync(
				directory,
				context.sessionID,
				'dispatch_lanes',
			);
		} catch (error) {
			return failureResult({
				failure_class: 'invalid_args',
				message:
					error instanceof Error
						? error.message
						: 'PR workflow gate rejected dispatch',
			});
		}
	}

	const session = _internals.getSessionOps();
	if (!session) {
		return failureResult({
			failure_class: 'no_client',
			message: 'OpenCode session client is not available',
		});
	}

	const orientedCommonPrompt = await augmentCommonPromptWithOrientation(
		directory,
		parsed.data.lanes,
		parsed.data.common_prompt,
		parsed.data.orientation,
		context.sessionID,
	);
	const common = applyCommonPrompt(parsed.data.lanes, orientedCommonPrompt);
	if (!common.ok) {
		return failureResult({
			failure_class: 'invalid_args',
			message: 'Invalid dispatch_lanes arguments',
			errors: common.errors,
		});
	}
	const requiresMandatoryExplorerFormat = common.lanes.some(
		(lane) =>
			lane.workflow_lane !== undefined ||
			(lane.owned_workflow_lanes?.length ?? 0) > 0,
	);
	const formatted = applyExplorerFormatSuffix(common.lanes, {
		failClosed: requiresMandatoryExplorerFormat,
	});
	if (!formatted.ok) {
		return failureResult({
			failure_class: 'invalid_args',
			message: 'Invalid explorer output-format contract',
			errors: formatted.errors,
		});
	}
	const lanes = formatted.lanes;
	const maxConcurrent = Math.min(
		parsed.data.max_concurrent ?? lanes.length,
		lanes.length,
		MAX_LANES,
	);
	const timeoutMs = parsed.data.timeout_ms ?? DEFAULT_TIMEOUT_MS;
	const dispatcher = _internals.createParallelDispatcher({
		enabled: true,
		maxConcurrentTasks: maxConcurrent,
		evidenceLockTimeoutMs: 0,
	});
	const limit = pLimit(maxConcurrent);

	try {
		const laneResults = await Promise.all(
			lanes.map((lane) =>
				limit(() =>
					runLane(session, dispatcher, lane, directory, timeoutMs, context),
				),
			),
		);
		return buildResult(laneResults, maxConcurrent, timeoutMs);
	} finally {
		dispatcher.shutdown();
	}
}

export async function executeDispatchLanesAsync(
	args: unknown,
	directory: string,
	context: DispatchLanesExecutionContext = {},
): Promise<DispatchLanesAsyncResult> {
	const parsed = DispatchLanesAsyncArgsSchema.safeParse(args);
	if (!parsed.success) {
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message: 'Invalid dispatch_lanes_async arguments',
			errors: boundZodIssues(parsed.error.issues),
		});
	}
	// Normalize `mode` ONCE, before any consumer reads it. Roughly twenty sites
	// below branch on `parsed.data.mode` with `startsWith` or strict equality, so
	// surrounding whitespace on an otherwise correct value silently misroutes:
	// " swarm-pr-review:base" fails every `startsWith('swarm-pr-review:')` check
	// and skips the merge-base bind entirely, surfacing much later as "exact
	// merge-base scope was not verified" — the merge base blamed for a typo.
	// "swarm-pr-review:base " passes the bind but fails the strict-equality
	// batch-recording branch. Normalizing in one place is what makes that whole
	// near-miss family impossible, instead of closing one literal at a time.
	if (typeof parsed.data.mode === 'string') {
		const normalizedMode = parsed.data.mode.trim();
		parsed.data.mode = normalizedMode.length > 0 ? normalizedMode : undefined;
	}

	const duplicateLaneIds = findDuplicateLaneIds(parsed.data.lanes);
	if (duplicateLaneIds.length > 0) {
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message: 'Lane IDs must be unique within one dispatch_lanes_async batch',
			errors: duplicateLaneIds.map((id) => `Duplicate lane id: ${id}`),
		});
	}

	const requestedBatchId = parsed.data.batch_id ?? makeBatchId();
	const session = _internals.getSessionOps();
	if (!session) {
		return asyncFailureResult({
			failure_class: 'no_client',
			message: 'OpenCode session promptAsync client is not available',
		});
	}
	// restore-v2-explorer-dispatch 1.1: a CONNECTED host that lacks
	// `promptAsync` (the v2 session shim's deliberate surface —
	// src/host/v2/session-client.ts exposes create/prompt/abort/delete/get only)
	// is a capability miss, not a missing client. The v2 shim's blocking
	// `prompt` route is a DIFFERENT lifecycle contract (it blocks until
	// completion), so this refusal must not claim the whole client is
	// unavailable and must never silently substitute a blocking launch for
	// an async receipt. The client-absent branch above keeps its exact
	// `no_client` class + message (pinned by the AC7 tests).
	if (typeof session.promptAsync !== 'function') {
		return asyncFailureResult({
			failure_class: 'async_unsupported',
			message:
				'OpenCode session client is connected but does not expose promptAsync, so async lane launch is unsupported on this host; no lane was launched. The blocking dispatch_lanes route is unaffected.',
		});
	}

	const orientedCommonPrompt = await augmentCommonPromptWithOrientation(
		directory,
		parsed.data.lanes,
		parsed.data.common_prompt,
		parsed.data.orientation,
		context.sessionID,
	);
	const common = applyCommonPrompt(parsed.data.lanes, orientedCommonPrompt);
	if (!common.ok) {
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message: 'Invalid dispatch_lanes_async arguments',
			errors: common.errors,
		});
	}
	let lanes = common.lanes;
	const batchId = requestedBatchId;
	const duplicateRead = findByBatchIdDetailed(directory, batchId);
	if (duplicateRead.status === 'uncertain') {
		// Issue #2511 fail-closed: uniqueness cannot be verified, so the batch
		// id must not be treated as fresh.
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message: `batch uniqueness unverifiable: delegation store unreadable after ${duplicateRead.attempts} attempts (${duplicateRead.reason})`,
			errors: [
				`batch_id uniqueness could not be verified: ${batchId}; retry once the delegation store is readable`,
			],
		});
	}
	if (duplicateRead.value.length > 0) {
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message: `Async lane batch already exists: ${batchId}`,
			errors: [`batch_id must be unique: ${batchId}`],
		});
	}
	let verifiedPrHead: string | undefined;
	let workflowRevisionDigest: string | undefined;
	let verifiedReviewBaseSha: string | undefined;
	let prReviewWorkflowInstanceId: string | undefined;
	let prReviewWorkflowRevision: number | undefined;
	// Reject a bare, colon-less PR workflow mode explicitly. Every downstream
	// check keys on the colon-suffixed prefix, so `mode: "swarm-pr-review"` used
	// to slip past the merge-base bind entirely and surface much later as
	// "exact merge-base scope was not verified" — blaming the merge base for what
	// is actually a mode-string typo, while the caller's base_ref/base_sha were
	// correct. The old `mode` description advertised exactly that bad value.
	const bareWorkflowMode = ['swarm-pr-review', 'swarm-pr-feedback'].find(
		(prefix) => parsed.data.mode?.trim() === prefix,
	);
	if (bareWorkflowMode) {
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message:
				bareWorkflowMode === 'swarm-pr-review'
					? 'BLOCKED: mode "swarm-pr-review" is missing its required stage suffix. Use one of: swarm-pr-review:base, swarm-pr-review:micro, swarm-pr-review:council, swarm-pr-review:reviewer, swarm-pr-review:critic.'
					: 'BLOCKED: mode "swarm-pr-feedback" is missing its required stage suffix. Use swarm-pr-feedback:verification.',
		});
	}
	if (
		(parsed.data.pr_review_wave_stage !== undefined ||
			parsed.data.pr_review_wave_attempt !== undefined) &&
		parsed.data.mode !== 'swarm-pr-review:base'
	) {
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message:
				'BLOCKED: pr_review_wave_stage and pr_review_wave_attempt are valid only when mode is exactly "swarm-pr-review:base".',
		});
	}
	if (
		parsed.data.pr_review_contract_retry &&
		parsed.data.mode !== 'swarm-pr-review:base'
	) {
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message:
				'BLOCKED: pr_review_contract_retry is valid only when mode is exactly "swarm-pr-review:base".',
		});
	}
	if (
		context.sessionID?.trim() &&
		parsed.data.pr_head_sha &&
		(parsed.data.mode?.startsWith('swarm-pr-review:') ||
			parsed.data.mode?.startsWith('swarm-pr-feedback:'))
	) {
		try {
			verifiedPrHead = await assertCurrentCheckoutHead(
				directory,
				parsed.data.pr_head_sha,
				parsed.data.mode?.startsWith('swarm-pr-feedback:')
					? 'PR_FEEDBACK'
					: 'PR_REVIEW',
			);
			// Issue #1968 P2.2: name the exact bound that fired. The pre-existing
			// `string | null` seam keeps priority when a test injected it, so every
			// existing fixture drives this path unchanged; production takes the
			// discriminated twin and gets a diagnosable reason.
			const resolvedDigest =
				_internals.resolvePrWorkflowRevisionDigestAsync !==
				resolvePrWorkflowRevisionDigestAsync
					? await _internals
							.resolvePrWorkflowRevisionDigestAsync(
								directory,
								parsed.data.pr_head_sha,
							)
							.then((digest) =>
								digest
									? ({ ok: true, digest } as const)
									: ({ ok: false, reason: 'seam-unavailable' } as const),
							)
					: await resolvePrWorkflowRevisionDigestDetailedAsync(
							directory,
							parsed.data.pr_head_sha,
						);
			if (!resolvedDigest.ok) {
				throw new Error(
					'BLOCKED: PR workflow could not compute a bounded current-revision digest for ' +
						`pr_head_sha "${parsed.data.pr_head_sha}"; ` +
						describePrWorkflowRevisionDigestFailure(resolvedDigest),
				);
			}
			workflowRevisionDigest = resolvedDigest.digest;
			if (parsed.data.mode?.startsWith('swarm-pr-review:')) {
				if (!parsed.data.base_sha || !parsed.data.base_ref) {
					throw new Error(
						'BLOCKED: PR_REVIEW dispatch requires exact base_sha and base_ref',
					);
				}
				const resolvedBase = await _internals.resolveExactMergeBaseAsync(
					directory,
					parsed.data.base_ref,
					parsed.data.pr_head_sha,
				);
				// Split the two structurally different failures and print the
				// receipt. Collapsing them into one opaque string told a caller
				// whose ref never resolved that their SHA was wrong, and told a
				// caller with a genuine mismatch nothing about what was computed —
				// leaving trial-and-error as the only recovery. The dominant real
				// cause is ref FORM: a local `main` / `refs/heads/main` is whatever
				// the clone last fetched, while `origin/main` is current, so the
				// same base_sha verifies against one and not the other. Mirrors the
				// diagnostic style already used by write-pr-review-trigger-eval and
				// assertCurrentCheckoutHead.
				if (!resolvedBase) {
					throw new Error(
						`BLOCKED: PR_REVIEW could not resolve a merge base for base_ref="${parsed.data.base_ref}" and pr_head_sha=${parsed.data.pr_head_sha} in "${directory}". The ref may not exist locally — the PR-review preflight fetches only refs/pull/<N>/head, not the base branch. Fetch it and pass the remote-tracking form using two separate standalone commands. First run: git -C "${directory}" fetch origin <base-branch>. Then run: git -C "${directory}" merge-base -- origin/<base-branch> ${parsed.data.pr_head_sha}`,
					);
				}
				if (resolvedBase.toLowerCase() !== parsed.data.base_sha.toLowerCase()) {
					throw new Error(
						`BLOCKED: PR_REVIEW merge-base mismatch. git merge-base -- "${parsed.data.base_ref}" ${parsed.data.pr_head_sha} in "${directory}" resolved to ${resolvedBase}, but base_sha=${parsed.data.base_sha} was passed. If you computed base_sha against a remote-tracking ref, pass that SAME ref as base_ref — a local branch of the same name (main, refs/heads/main) may be stale and yields a different merge base. Verify with: git -C "${directory}" merge-base -- "${parsed.data.base_ref}" ${parsed.data.pr_head_sha}`,
					);
				}
				verifiedReviewBaseSha = resolvedBase;
			}
		} catch (error) {
			return asyncFailureResult({
				failure_class: 'invalid_args',
				message:
					error instanceof Error
						? error.message
						: 'PR workflow checkout head verification failed',
			});
		}
	}
	if (
		parsed.data.mode?.startsWith('swarm-pr-review:') &&
		!parsed.data.pr_head_sha
	) {
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message: 'BLOCKED: active PR_REVIEW dispatch requires pr_head_sha',
		});
	}
	if (
		parsed.data.mode?.startsWith('swarm-pr-feedback:') &&
		!parsed.data.pr_head_sha
	) {
		return asyncFailureResult({
			failure_class: 'invalid_args',
			message: 'BLOCKED: PR_FEEDBACK dispatch requires pr_head_sha',
		});
	}
	// Issue #2906: derive the counterbalancing inputs before prompt assembly.
	// Both derivations are read-only gate reads, so a failure is still a
	// side-effect-free invalid request. Issue #3341: the same per-request
	// guarantee covers the state-free admission checks (lane roles and
	// launchability, the staged/contract-retry shape, and unknown modes): those
	// reject without activating, binding, or otherwise mutating durable workflow
	// state, and any pre-existing workflow state is preserved unchanged.
	// State-dependent checks are not covered by this guarantee. Reviewer batches receive the
	// presentation order the gate will stamp (passed on to
	// recordPrReviewValidationBatch as expectedPresentationOrder, so the
	// stamped receipt can never disagree with the rendered prompt); critic
	// batches receive the order-unstable item ids from the composed reviewer
	// verdicts.
	let prReviewPresentationOrder: 'A' | 'B' | undefined;
	let prReviewOrderUnstableItemIds: string[] | undefined;
	let prReviewReviewerSeverities: Record<string, string> | undefined;
	if (
		context.sessionID?.trim() &&
		parsed.data.pr_head_sha &&
		(parsed.data.mode === 'swarm-pr-review:reviewer' ||
			parsed.data.mode === 'swarm-pr-review:critic')
	) {
		try {
			// Fail-open when no active PR_REVIEW workflow exists yet: a
			// first-ever reviewer/critic dispatch activates the gate mid-flow
			// inside enforcePrWorkflowDispatchLanesAsync below, so this
			// derivation must not pre-empt that activation — the later
			// enforcement keeps ownership of rejecting unbound dispatches.
			// Only a derivation failure on an ALREADY-active workflow is a
			// real invalid-args signal.
			const preflightGateState = await readPrWorkflowGateState(
				directory,
				context.sessionID,
			);
			if (preflightGateState?.mode === 'PR_REVIEW') {
				if (parsed.data.mode === 'swarm-pr-review:reviewer') {
					prReviewPresentationOrder = await derivePrReviewPresentationOrder(
						directory,
						context.sessionID,
					);
				} else {
					// #3358 AC6: one gate context and one reviewer composition feed
					// both critic inputs (order-unstable ids, #2906; reviewer
					// severities, #3310 — UPHELD keeps that exact rank). An empty
					// severity map renders nothing extra.
					const criticInputs = await derivePrReviewCriticDispatchInputs(
						directory,
						context.sessionID,
					);
					prReviewOrderUnstableItemIds = criticInputs.orderUnstableItemIds;
					const derivedSeverities = criticInputs.reviewerSeverities;
					if (derivedSeverities.size > 0) {
						// Own-property lookup only (#3362): an assigned item id
						// colliding with a prototype key must not render inherited
						// members into the block.
						prReviewReviewerSeverities =
							ownPropertySeverityLookup(derivedSeverities);
					}
				}
			}
		} catch (error) {
			return asyncFailureResult({
				failure_class: 'invalid_args',
				message:
					error instanceof Error
						? error.message
						: 'PR workflow counterbalancing derivation failed',
			});
		}
	}
	// Validate every controller-owned prompt before publishing gate ownership.
	// Every rejection raised BEFORE gate activation/binding — the
	// prompt-contract formatting failures below, the PR_REVIEW phase
	// role/launchability/critic-prompt admission hoisted into
	// assertPrReviewPhaseLaneAdmission (#3358), the base/micro
	// launchability probe added to validatePrWorkflowLaneAdmission (#3644
	// AC2), the request-pure PR_FEEDBACK verification ownership-shape
	// preflight (#3644 AC1), and the state-free request-shape checks in
	// validatePrWorkflowLaneAdmission (#3341: lane roles,
	// owned-workflow-lane shape, the staged/contract-retry shape, and
	// unknown modes) — is a side-effect-free invalid request:
	// otherwise an unlaunchable batch consumes durable workflow state
	// and cannot be retried with the same identity. Rejections raised
	// after activation (batch recording) are not side-effect-free, which
	// is exactly why admission runs first.
	const formatExplorerLanes = (input: DispatchLaneSpec[]) =>
		applyExplorerFormatSuffix(input, {
			failClosed: Boolean(
				parsed.data.mode?.startsWith('swarm-pr-review:') ||
					parsed.data.mode?.startsWith('swarm-pr-feedback:'),
			),
			mode: parsed.data.mode,
		});
	const contractPromptLanes = (input: DispatchLaneSpec[]) =>
		applyPrWorkflowPromptContract(input, {
			mode: parsed.data.mode,
			batchId:
				parsed.data.mode === 'swarm-pr-review:base' ||
				parsed.data.mode === 'swarm-pr-review:micro'
					? batchId
					: undefined,
			prHeadSha: verifiedPrHead,
			revisionDigest: workflowRevisionDigest,
			scope: verifiedReviewBaseSha
				? `complete PR diff ${verifiedReviewBaseSha}...${verifiedPrHead}`
				: 'the complete immutable feedback inventory on the exact checked-out revision',
			callerFocus: parsed.data.scope,
			presentationOrder: prReviewPresentationOrder,
			orderUnstableItemIds: prReviewOrderUnstableItemIds,
			reviewerSeverities: prReviewReviewerSeverities,
		});
	// Explicitly owned base/micro discovery lanes carry controller-owned row markers
	// in the PR contract's owned-workflow line. Format those caller prompts before
	// appending the PR contract so the explorer pass cannot mistake
	// controller-authored markers for operator-authored text. Fanout remains
	// format-first; ordinary workflow_lane-only lanes retain the established
	// contract-then-format path.
	const formatFirst =
		parsed.data.pr_review_wave_stage === 'fanout' ||
		((parsed.data.mode === 'swarm-pr-review:base' ||
			parsed.data.mode === 'swarm-pr-review:micro') &&
			parsed.data.lanes.some(
				(lane) => (lane.owned_workflow_lanes?.length ?? 0) > 0,
			));
	if (formatFirst) {
		const formatted = formatExplorerLanes(lanes);
		if (!formatted.ok) {
			return asyncFailureResult({
				failure_class: 'invalid_args',
				message: 'Invalid mandatory PR workflow explorer output contract',
				errors: formatted.errors,
			});
		}
		const contracted = contractPromptLanes(formatted.lanes);
		if (!contracted.ok) {
			return asyncFailureResult({
				failure_class: 'invalid_args',
				message: 'Invalid mandatory PR workflow prompt contract',
				errors: contracted.errors,
			});
		}
		lanes = contracted.lanes;
	} else {
		const contracted = contractPromptLanes(lanes);
		if (!contracted.ok) {
			return asyncFailureResult({
				failure_class: 'invalid_args',
				message: 'Invalid mandatory PR workflow prompt contract',
				errors: contracted.errors,
			});
		}
		const formatted = formatExplorerLanes(contracted.lanes);
		if (!formatted.ok) {
			return asyncFailureResult({
				failure_class: 'invalid_args',
				message: 'Invalid mandatory PR workflow explorer output contract',
				errors: formatted.errors,
			});
		}
		lanes = formatted.lanes;
	}
	// #3358 AC3: the effective critic lane prompt must carry the controller
	// suspension clause — admission verifies what the model will actually see,
	// not only the agent name. The clause is controller-authored text, so this
	// holds for a default AND a customPrompt critic agent.
	if (parsed.data.mode === 'swarm-pr-review:critic') {
		const missingClause = lanes.find(
			(lane) => !lane.prompt.includes(CRITIC_PROTOCOL_SELECTION_CLAUSE),
		);
		if (missingClause) {
			return asyncFailureResult({
				failure_class: 'invalid_args',
				message: `BLOCKED: PR_REVIEW critic lane "${missingClause.id}" effective prompt does not carry the PR-contract suspension clause — the controller failed to compose the critic protocol selection block`,
			});
		}
	}
	if (context.sessionID?.trim()) {
		try {
			let gateState = await enforcePrWorkflowDispatchLanesAsync(
				directory,
				context.sessionID,
				'dispatch_lanes_async',
			);
			// Issue #3341 / #3358 AC11: run every state-free request-shape
			// check BEFORE any state mutation for this request: lane roles,
			// owned-workflow-lane shape, phase-lane agent launchability, the
			// staged/contract-retry shape, and unknown swarm-pr-review:*
			// suffixes. enforcePrWorkflowDispatchLanesAsync is read-only, so a
			// rejection here consumes no durable workflow state; pre-existing
			// state (any mode) is preserved unchanged. The reachability guard
			// matches the historical post-binding condition exactly, so the
			// set of rejected requests is unchanged. Checks that need gate
			// state or resilience config (lane count and max_concurrent for
			// tiers M and L, canary-first and fanout order, trigger
			// evaluation, PR_FEEDBACK verification ownership) still run after
			// activation. The council/reviewer/critic arm delegates to
			// assertPrReviewPhaseLaneAdmission (#3358 AC8/AC11), which owns
			// the phase role table, launchability, and critic-prompt
			// provenance for those modes.
			validatePrWorkflowLaneAdmission(
				parsed.data.mode ?? '',
				parsed.data.lanes,
				context,
				!gateState || gateState.mode === 'PR_REVIEW',
				{
					contractRetry: parsed.data.pr_review_contract_retry === true,
					waveStage: parsed.data.pr_review_wave_stage,
					waveAttempt: parsed.data.pr_review_wave_attempt,
				},
			);
			// Issue #3644 AC1: the request-pure verification ownership shape
			// (lane ownership vs the requested inventory, and in-request
			// exclusivity) is validated BEFORE any state mutation for this
			// request — before PR_FEEDBACK activation on a fresh session and
			// before the inventory declaration on an active one — so a request
			// rejected here leaves the gate state null (fresh) or byte-for-byte
			// unchanged (active), and the corrected retry is not wedged by the
			// append-only inventory amendment rule. Foreign-mode sessions keep
			// their historical error path (the guard matches the verification
			// modes that can own the session).
			if (
				parsed.data.mode === 'swarm-pr-feedback:verification' &&
				(!gateState || gateState.mode === 'PR_FEEDBACK')
			) {
				validatePrFeedbackVerificationOwnershipShape(
					parsed.data.feedback_inventory ?? [],
					parsed.data.lanes.map((lane) => ({
						laneId: lane.id,
						ownedItemIds: lane.feedback_item_ids ?? [],
					})),
				);
			}
			// Issue #3752 AC2: every RECOGNIZED PR_FEEDBACK lane mode (the five
			// above; unknown suffixes keep their historical error) probes lane
			// agent launchability here, at the admission site — before the
			// verification record (declare/enforce transaction), before the
			// ordered-gate batch (recordPrFeedbackGateBatch), and before lane
			// launch itself would refuse the agent. The probe is the SAME
			// validateLaneAgent call launchAsyncLane runs, so the
			// rejected-request set is unchanged (launch would refuse the same
			// agents); only the durable-state consumption moves. For a request
			// failing both this probe and the in-branch ordered-role check,
			// this error wins (both are pre-record invalid_args rejections —
			// an intended, documented precedence).
			if (
				(parsed.data.mode === 'swarm-pr-feedback:verification' ||
					parsed.data.mode === 'swarm-pr-feedback:stage-b-reviewer' ||
					parsed.data.mode === 'swarm-pr-feedback:stage-b-test' ||
					parsed.data.mode === 'swarm-pr-feedback:closeout-reviewer' ||
					parsed.data.mode === 'swarm-pr-feedback:closeout-critic') &&
				(!gateState || gateState.mode === 'PR_FEEDBACK')
			) {
				for (const lane of parsed.data.lanes) {
					const agentValidation = validateLaneAgent(lane.agent, context);
					if (!agentValidation.ok) {
						throw new Error(
							`BLOCKED: PR_FEEDBACK ${parsed.data.mode.slice('swarm-pr-feedback:'.length)} lane "${lane.id}" agent "${lane.agent}" is not launchable on this host: ${agentValidation.error}`,
						);
					}
				}
			}
			if (!gateState && parsed.data.mode?.startsWith('swarm-pr-review:')) {
				gateState = await activatePrWorkflow(
					directory,
					context.sessionID,
					'PR_REVIEW',
					{ requireCheckoutPreflight: true },
				);
			} else if (
				!gateState &&
				parsed.data.mode === 'swarm-pr-feedback:verification'
			) {
				gateState = await activatePrWorkflow(
					directory,
					context.sessionID,
					'PR_FEEDBACK',
					{ requireCheckoutPreflight: true },
				);
			}
			if (gateState?.mode === 'PR_REVIEW') {
				const headSha = parsed.data.pr_head_sha;
				if (!headSha) {
					throw new Error(
						'BLOCKED: active PR_REVIEW dispatch requires pr_head_sha',
					);
				}
				if (!verifiedReviewBaseSha || !parsed.data.base_ref) {
					throw new Error(
						'BLOCKED: PR_REVIEW exact merge-base scope was not verified',
					);
				}
				gateState = await bindPrReviewBase(directory, context.sessionID, {
					prHeadSha: headSha,
					baseRef: parsed.data.base_ref,
					baseSha: verifiedReviewBaseSha,
				});
				const laneSpecs = parsed.data.lanes.map((lane) => ({
					laneId: lane.id,
					workflowLane: lane.workflow_lane,
					reviewItemIds: lane.review_item_ids,
					ownedWorkflowLanes: lane.owned_workflow_lanes,
					// Issue #3340 AC1: thread the declared agent so the gate
					// recorder can assert the critic-role rule itself instead
					// of trusting this call site (#3310).
					agent: lane.agent,
				}));
				const depthTier: PrReviewDepthTier = gateState.prReviewDepthTier ?? 'L';
				if (parsed.data.mode === 'swarm-pr-review:base') {
					const configuredResilience: PrReviewResilienceConfig =
						_internals.loadPluginConfig(directory).pr_review_resilience ??
						DEFAULT_PR_REVIEW_RESILIENCE_CONFIG;
					const effectiveResilience = effectivePrReviewResilienceConfig(
						configuredResilience,
						gateState,
					);
					const contractRetry = parsed.data.pr_review_contract_retry === true;
					const waveStage = parsed.data.pr_review_wave_stage;
					const waveAttempt = parsed.data.pr_review_wave_attempt as
						| 0
						| 1
						| 2
						| undefined;
					// The contract-retry exclusion and the wave-stage/attempt pairing
					// are state-free and are validated before activation in
					// validatePrWorkflowLaneAdmission (#3341).
					if (
						waveStage !== undefined &&
						waveAttempt !== undefined &&
						(!effectiveResilience.enabled || depthTier === 'S')
					) {
						throw new Error(
							'BLOCKED: staged PR_REVIEW base dispatch is valid only when pr_review_resilience is enabled at depth tier M or L',
						);
					}
					if (
						effectiveResilience.enabled &&
						depthTier !== 'S' &&
						!contractRetry &&
						(waveStage === undefined || waveAttempt === undefined)
					) {
						throw new Error(
							'BLOCKED: PR_REVIEW base dispatch at depth tier M or L requires canary-first pr_review_wave_stage and pr_review_wave_attempt while pr_review_resilience is enabled',
						);
					}
					const stagedBaseDispatch =
						effectiveResilience.enabled &&
						depthTier !== 'S' &&
						waveStage !== undefined &&
						waveAttempt !== undefined;
					// Issue #2835: the schema documents max_concurrent as "defaults
					// to lane count", so the PR_REVIEW acknowledgment checks below
					// must compare the DEFAULTED value — an omitted max_concurrent
					// means "lane count", not a validation failure.
					const effectiveMaxConcurrent =
						parsed.data.max_concurrent ?? parsed.data.lanes.length;
					const isInitialBase =
						(gateState.prReviewBaseDispatches?.length ?? 0) === 0;
					if (isInitialBase && !stagedBaseDispatch) {
						const ownedDimensionIds = parsed.data.lanes.flatMap((lane) =>
							lane.owned_workflow_lanes?.length
								? lane.owned_workflow_lanes
								: lane.workflow_lane
									? [lane.workflow_lane]
									: [],
						);
						const coversAllSixExactlyOnce =
							ownedDimensionIds.length ===
								PR_REVIEW_BASE_DIMENSION_IDS.length &&
							new Set(ownedDimensionIds).size ===
								PR_REVIEW_BASE_DIMENSION_IDS.length &&
							PR_REVIEW_BASE_DIMENSION_IDS.every((dimensionId) =>
								ownedDimensionIds.includes(dimensionId),
							);
						if (depthTier === 'L') {
							if (
								parsed.data.lanes.length !== 6 ||
								effectiveMaxConcurrent !== 6 ||
								parsed.data.lanes.some(
									(lane) => (lane.owned_workflow_lanes?.length ?? 1) !== 1,
								)
							) {
								throw new Error(
									`BLOCKED: initial PR_REVIEW base dispatch requires exactly six lanes and max_concurrent: 6 at depth tier L (consolidated owned_workflow_lanes are allowed only at tiers S and M); each lane owns exactly one dimension and may set workflow_lane to it, omitting owned_workflow_lanes; valid dimensions: ${PR_REVIEW_BASE_DIMENSION_IDS.join(', ')}`,
								);
							}
						} else if (
							!coversAllSixExactlyOnce ||
							parsed.data.lanes.length <
								PR_REVIEW_BASE_LANE_FLOORS[depthTier] ||
							parsed.data.lanes.length > PR_REVIEW_BASE_DIMENSION_IDS.length ||
							effectiveMaxConcurrent !== parsed.data.lanes.length
						) {
							throw new Error(
								`BLOCKED: initial PR_REVIEW base dispatch at depth tier ${depthTier} requires between ${PR_REVIEW_BASE_LANE_FLOORS[depthTier]} and ${PR_REVIEW_BASE_DIMENSION_IDS.length} lanes whose owned_workflow_lanes partition all six dimensions exactly once, with max_concurrent equal to the lane count; valid dimensions: ${PR_REVIEW_BASE_DIMENSION_IDS.join(', ')}; a lane with one dimension may set workflow_lane to it and omit owned_workflow_lanes`,
							);
						}
					}
					if (stagedBaseDispatch) {
						if (waveStage === 'canary') {
							if (
								parsed.data.lanes.length !== 1 ||
								effectiveMaxConcurrent !== 1 ||
								parsed.data.lanes.some(
									(lane) => (lane.owned_workflow_lanes?.length ?? 1) !== 1,
								)
							) {
								throw new Error(
									'BLOCKED: PR_REVIEW staged base canary requires exactly one singleton lane and max_concurrent: 1',
								);
							}
						} else if (effectiveMaxConcurrent !== parsed.data.lanes.length) {
							throw new Error(
								'BLOCKED: PR_REVIEW staged base fanout requires max_concurrent equal to the lane count',
							);
						}
					}
					// Lane admission (explorer-role) for base lanes is validated
					// pre-activation in validatePrWorkflowLaneAdmission (#3341).
					gateState = await enforcePrReviewBaseDimensions(
						directory,
						context.sessionID,
						laneSpecs,
						{
							batchId,
							prHeadSha: headSha,
							// Reuse the digest already resolved above (issue #1968 MS-5).
							// The tier-L retry predicate and the batch GC both need
							// per-dimension artifact state; neither may add a fresh
							// synchronous digest resolution to the dispatch path.
							revisionDigest: workflowRevisionDigest,
							prReviewContractRetry: contractRetry,
							prReviewWaveStage: waveStage,
							prReviewWaveAttempt: waveAttempt,
							prReviewResiliencePolicy: effectiveResilience,
						},
					);
					prReviewWorkflowInstanceId = gateState.workflowInstanceId;
					prReviewWorkflowRevision = gateState.revision;
				} else if (parsed.data.mode === 'swarm-pr-review:micro') {
					await assertPrReviewBaseCoverageSettled(directory, context.sessionID);
					if (gateState.prHeadSha && gateState.prHeadSha !== headSha) {
						throw new Error(
							`BLOCKED: PR_REVIEW head mismatch; expected "${gateState.prHeadSha}", received "${headSha}"`,
						);
					}
					// Lane admission (explorer-role) for micro lanes is validated
					// pre-activation in validatePrWorkflowLaneAdmission (#3341).
					const effectiveTriggerEvaluation =
						parsed.data.trigger_evaluation !== undefined
							? parsed.data.trigger_evaluation
							: gateState.prReviewTriggerLedger;
					validatePrReviewMicroDispatch(
						{
							...parsed.data,
							trigger_evaluation: effectiveTriggerEvaluation,
						},
						depthTier,
					);
					gateState = await bindPrReviewTriggerLedger(
						directory,
						context.sessionID,
						effectiveTriggerEvaluation,
					);
					// Issue #2878: persist this dispatch as one counted attempt
					// per family the lanes own, so the dead-family admission in
					// write_pr_review_trigger_eval can mechanically prove the
					// bounded retry budget was exhausted before disclosing a
					// liveness-dead family. Recorded after the ledger bind and
					// before any lane session is created (crash-window
					// disposition on the recording function).
					gateState = await recordPrReviewMicroFamilyDispatch(
						directory,
						context.sessionID,
						laneSpecs,
						{
							batchId,
							prHeadSha: headSha,
						},
					);
					prReviewWorkflowInstanceId = gateState.workflowInstanceId;
					prReviewWorkflowRevision = gateState.revision;
				} else if (
					parsed.data.mode === 'swarm-pr-review:council' ||
					parsed.data.mode === 'swarm-pr-review:reviewer' ||
					parsed.data.mode === 'swarm-pr-review:critic'
				) {
					const phase = parsed.data.mode.endsWith(':council')
						? 'council'
						: parsed.data.mode.endsWith(':reviewer')
							? 'reviewer'
							: 'critic';
					// Lane admission (owned_workflow_lanes, admitted roles,
					// launchability, critic prompt provenance) ran pre-activation
					// in validatePrWorkflowLaneAdmission ->
					// assertPrReviewPhaseLaneAdmission (#3358 AC11 / #3341); the
					// gate recorder re-asserts the declared-agent rule at the
					// boundary that persists the batch (assertCriticLaneAgents,
					// #3340/#3358).
					await recordPrReviewValidationBatch(
						directory,
						context.sessionID,
						phase,
						laneSpecs,
						{
							batchId,
							prHeadSha: headSha,
							expectedPresentationOrder: prReviewPresentationOrder,
							// Issue #3340 AC1: resolve declared lane agents through
							// the same registry this call site's admission loop
							// uses, so the gate's critic-role assertion reaches the
							// identical verdict for prefixed generated names.
							generatedAgentNames: swarmState.generatedAgentNames,
						},
					);
				} else {
					throw new Error(
						'BLOCKED: active PR_REVIEW requires a structured base, micro, council, reviewer, or critic mode',
					);
				}
			} else if (gateState?.mode === 'PR_FEEDBACK') {
				const headSha = parsed.data.pr_head_sha;
				if (!headSha) {
					throw new Error('BLOCKED: PR_FEEDBACK dispatch requires pr_head_sha');
				}
				if (parsed.data.lanes.some((lane) => lane.owned_workflow_lanes)) {
					throw new Error(
						'BLOCKED: PR_FEEDBACK lanes must not declare owned_workflow_lanes; depth-tier consolidation applies only to PR_REVIEW base and micro discovery lanes',
					);
				}
				if (parsed.data.mode === 'swarm-pr-feedback:verification') {
					// Issue #3752 AC1: the declare and the enforce run as ONE
					// transaction — every rejection (declaration-shaped or
					// stateful) throws before any inventory-amendment,
					// publication-invalidation, capacity-prune,
					// retired-ownership-ledger, or verification-record write, so
					// a rejected verification dispatch consumes no durable state
					// and the corrected retry is never wedged by the
					// append-only amendment rule.
					await declareAndEnforcePrFeedbackVerification(
						directory,
						context.sessionID,
						parsed.data.feedback_inventory ?? [],
						parsed.data.lanes.map((lane) => ({
							laneId: lane.id,
							ownedItemIds: lane.feedback_item_ids ?? [],
						})),
						{ prHeadSha: headSha, batchId },
					);
				} else if (
					parsed.data.mode === 'swarm-pr-feedback:stage-b-reviewer' ||
					parsed.data.mode === 'swarm-pr-feedback:stage-b-test' ||
					parsed.data.mode === 'swarm-pr-feedback:closeout-reviewer' ||
					parsed.data.mode === 'swarm-pr-feedback:closeout-critic'
				) {
					if (
						parsed.data.lanes.length !== 1 ||
						// Issue #3315 E7: an omitted max_concurrent defaults to the
						// lane count (PR_REVIEW parity, #2835). lanes.length === 1 is
						// separately enforced, so the omitted value is unambiguous;
						// only an explicit non-1 value (or a multi-lane dispatch)
						// rejects below.
						(parsed.data.max_concurrent ?? parsed.data.lanes.length) !== 1
					) {
						throw new Error(
							'BLOCKED: each ordered PR_FEEDBACK gate requires exactly one lane and max_concurrent: 1',
						);
					}
					const phase = parsed.data.mode.slice('swarm-pr-feedback:'.length) as
						| 'stage-b-reviewer'
						| 'stage-b-test'
						| 'closeout-reviewer'
						| 'closeout-critic';
					const lane = parsed.data.lanes[0];
					const role = resolveGeneratedAgentRole(
						lane.agent,
						swarmState.generatedAgentNames,
					);
					const expectedRole =
						phase === 'stage-b-test'
							? 'test_engineer'
							: phase === 'closeout-critic'
								? 'critic'
								: 'reviewer';
					// Issue #3340 AC2 (recorded decision): closeout-critic requires
					// the role to be EXACTLY `critic` — aligned with the PR_REVIEW
					// critic rule (#3310). The pre-#3340 predicate accepted any
					// role starting with `critic`, but the closeout gate settles on
					// one [CLOSEOUT-CRITIC] verdict row per feedback item, the same
					// row-emission contract the other critic-family agents cannot
					// produce under their own output contracts.
					if (lane.workflow_lane !== phase || role !== expectedRole) {
						throw new Error(
							`BLOCKED: PR_FEEDBACK ${phase} requires workflow_lane "${phase}" and role "${expectedRole}"`,
						);
					}
					await recordPrFeedbackGateBatch(
						directory,
						context.sessionID,
						phase,
						{
							laneId: lane.id,
							ownedItemIds: lane.feedback_item_ids ?? [],
						},
						{
							batchId,
							prHeadSha: headSha,
							revisionDigest: workflowRevisionDigest ?? '',
						},
					);
				} else {
					throw new Error(
						'BLOCKED: active PR_FEEDBACK requires structured verification, Stage B reviewer/test, and closeout reviewer/critic modes',
					);
				}
			}
		} catch (error) {
			return asyncFailureResult({
				failure_class:
					error instanceof PrReviewResilienceCircuitOpenError
						? 'circuit_open'
						: error instanceof PrReviewResilienceRetryExhaustedError
							? 'retry_exhausted'
							: 'invalid_args',
				message:
					error instanceof Error
						? error.message
						: 'PR workflow gate rejected dispatch',
			});
		}
	}
	const canonicalWorkflowScope = verifiedReviewBaseSha
		? `complete PR diff ${verifiedReviewBaseSha}...${verifiedPrHead}`
		: parsed.data.mode?.startsWith('swarm-pr-feedback:')
			? 'the complete immutable feedback inventory on the exact checked-out revision'
			: parsed.data.scope;
	const maxConcurrent = Math.min(
		parsed.data.max_concurrent ?? lanes.length,
		lanes.length,
		MAX_LANES,
	);
	const launchTimeoutMs =
		parsed.data.launch_timeout_ms ??
		parsed.data.timeout_ms ??
		DEFAULT_ASYNC_LAUNCH_TIMEOUT_MS;
	const dispatcher = _internals.createParallelDispatcher({
		enabled: true,
		maxConcurrentTasks: maxConcurrent,
		evidenceLockTimeoutMs: 0,
	});
	const limit = pLimit(maxConcurrent);

	try {
		const laneResults = await Promise.all(
			lanes.map((lane) =>
				limit(() =>
					launchAsyncLane({
						session,
						dispatcher,
						lane,
						directory,
						timeoutMs: launchTimeoutMs,
						context,
						batchId,
						mode: parsed.data.mode,
						prHeadSha: parsed.data.pr_head_sha,
						gitHead: verifiedPrHead,
						dirtyHash: workflowRevisionDigest,
						scope: canonicalWorkflowScope,
						prReviewWorkflowInstanceId,
						prReviewWorkflowRevision,
					}),
				),
			),
		);
		if (
			parsed.data.mode === 'swarm-pr-review:base' &&
			context.sessionID?.trim() &&
			(parsed.data.pr_review_wave_stage !== undefined ||
				parsed.data.pr_review_contract_retry === true)
		) {
			try {
				await rollbackPrReviewBaseAdmissionIfUnlaunched(
					directory,
					context.sessionID,
					batchId,
					parsed.data.pr_review_contract_retry === true,
				);
			} catch (error) {
				logger.log('pr-review base-admission rollback failed', {
					batchId,
					sessionID: context.sessionID,
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		}
		// Issue #3311 (ghost owners): a reviewer/critic dispatch that launched
		// ZERO lanes must not leave its validation batch recorded — the declared
		// owner lanes would have no delegation record and block N-of-M
		// settlement forever (the silence constraint keeps that fail-closed, so
		// the batch is rolled back instead). Unlike the base rollback above this
		// does not rethrow: the structured lane_results below already report
		// every rejected/failed lane, and replacing them with a raw error would
		// hide which agents failed.
		if (
			(parsed.data.mode === 'swarm-pr-review:reviewer' ||
				parsed.data.mode === 'swarm-pr-review:critic') &&
			context.sessionID?.trim() &&
			!laneResults.some((lane) => lane.status === 'pending')
		) {
			try {
				await rollbackPrReviewValidationBatchIfUnlaunched(
					directory,
					context.sessionID,
					batchId,
				);
			} catch (error) {
				logger.log('pr-review validation-batch rollback failed', {
					batchId,
					sessionID: context.sessionID,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		const failed = laneResults.filter((lane) => lane.status === 'failed');
		const rejected = laneResults.filter((lane) => lane.status === 'rejected');
		const pending = laneResults.filter((lane) => lane.status === 'pending');
		return {
			success: failed.length === 0 && rejected.length === 0,
			batch_id: batchId,
			dispatched: laneResults.length,
			pending: pending.length,
			failed: failed.length,
			rejected: rejected.length,
			max_concurrent: maxConcurrent,
			launch_timeout_ms: launchTimeoutMs,
			timeout_ms: launchTimeoutMs,
			lane_results: laneResults,
		};
	} finally {
		dispatcher.shutdown();
	}
}

export async function executeCollectLaneResults(
	args: unknown,
	directory: string,
	context: Pick<DispatchLanesExecutionContext, 'sessionID'> = {},
): Promise<CollectLaneResultsResult> {
	const parsed = CollectLaneResultsArgsSchema.safeParse(args);
	if (!parsed.success) {
		return collectFailureResult({
			failure_class: 'invalid_args',
			batch_id: '',
			message: 'Invalid collect_lane_results arguments',
			errors: boundZodIssues(parsed.error.issues),
		});
	}
	const timeoutMs = parsed.data.timeout_ms ?? DEFAULT_COLLECT_TIMEOUT_MS;
	const deadline = _internals.now() + timeoutMs;
	const hostTimeouts = new Set<string>();
	const collectionResourceFailures: LaneDiagnostics = new Map();
	// This call processes at most MAX_LANES records, so this per-invocation set
	// is bounded and prevents a persistently unencodable terminal receipt from
	// logging once per wait-loop poll.
	const receiptAppendFailureLogs = new Set<string>();
	// Issue #2349: bounded the same way (at most MAX_LANES entries, keyed by lane
	// label), and self-clearing when a later poll settles the lane successfully.
	const settleFailureLogs: LaneDiagnostics = new Map();
	const batchFilter =
		context.sessionID !== undefined
			? { parentSessionId: context.sessionID }
			: undefined;
	const initialRead = findByBatchIdDetailed(
		directory,
		parsed.data.batch_id,
		batchFilter,
	);
	if (initialRead.status === 'uncertain') {
		// Issue #2511: an unreadable store is not an empty batch. 'not_found'
		// stays reserved for genuine, provable absence.
		return collectFailureResult({
			failure_class: 'store_unreadable',
			batch_id: parsed.data.batch_id,
			message: `Delegation store unreadable after ${initialRead.attempts} attempts; batch ${parsed.data.batch_id} is UNKNOWN, not absent (${initialRead.reason})`,
		});
	}
	let records = initialRead.value;
	if (records.length === 0) {
		return collectFailureResult({
			failure_class: 'not_found',
			batch_id: parsed.data.batch_id,
			message: `No async lane batch found for ${parsed.data.batch_id}`,
		});
	}
	// Issue #2045 crash recovery, once per invocation: terminal lane records are
	// invisible to the active-record settle loop below, so a lane whose terminal
	// claim landed but whose observation pass died would never reconcile its
	// authoritative receipts again. Replaying here (from the durable
	// terminalResult transcript) is the async-lane restart recovery path —
	// ledger-idempotent, fail-open, and never re-emits diagnostics.
	await recoverTerminalLaneReceipts(directory, records);
	// Issue #2381: one bounded revision context per unique (project root, PR head)
	// for THIS invocation only. Deliberately NOT keyed by any `generation`: the
	// record's `generation` is `createLaneSession`'s session-create RETRY counter
	// (see :149/:2076/:2139), not a PR workflow generation, and no PR-workflow
	// generation value is reachable from the collection path at all. Keying on it
	// would resolve the digest twice whenever one lane needed a create retry —
	// exactly the redundancy this snapshot removes. Invocation-locality IS the
	// epoch boundary: a new workflow generation necessarily means a new
	// `collect_lane_results` call, hence a fresh map, so a later invocation always
	// resolves again. The key equals the digest function's own argument list, so it
	// can never hand one lane a digest computed for another lane's head.
	//
	// The map stores the RAW resolution promise, never a budget-wrapped one. Digest
	// budgets are per-lane (`reserveCollectionLaneCallBudgets`), and
	// `withCollectionDeadline` throws immediately at a zero budget; memoizing a
	// wrapped promise would let one starved lane poison every other lane in the
	// invocation. Each lane wraps the shared promise in its OWN deadline instead.
	const revisionSnapshots = new Map<string, Promise<string | null>>();
	// Issue #3312 (AC32): invocation-local supersession-scan bookkeeping. Each
	// terminal stale/liveness reviewer/critic record gets at most ONE
	// transcript-fetch attempt per collect invocation, so a `wait: true` poll
	// loop never re-spends host calls on a record this invocation already
	// scanned (a later invocation re-evaluates with fresh eyes).
	const supersessionScannedCorrelationIds = new Set<string>();

	const session = _internals.getSessionOps();
	if (!session || typeof session.messages !== 'function') {
		// Issue #2381: an unavailable host messages client is an OBSERVER transport
		// failure. It says nothing about the child work, so it must never write a
		// terminal transition. Return the STORED status plus a typed diagnostic,
		// for every mode — the previous PR-review-only terminalization branch is
		// deleted, and the non-review branch's zeroed-counter shape is replaced by
		// the same truthful stored-status view.
		const reviewReceiptFallbacks = await resolvePrReviewReceiptFallbacks(
			directory,
			context.sessionID,
			records,
		);
		const result = buildCollectResult(
			parsed.data.batch_id,
			records,
			parsed.data.include_pending ?? parsed.data.wait !== true,
			{
				directory,
				sessionID: context.sessionID,
				reviewReceipts: reviewReceiptFallbacks,
			},
		);
		// Issue #2385 (final-critic finding 2): the observation transition is
		// reducer-owned — the adapter emits `collection_observed`, and the
		// reducer's emit_diagnostic effect is the bounded diagnostic this
		// branch reports (state is unchanged by construction; the reducer
		// rejects any attempt to treat observer evidence as terminal).
		const observed = reducePrReviewEvent(
			{
				sessionID: context.sessionID ?? '',
				revision: 0,
			},
			{
				type: 'collection_observed',
				diagnostic: 'host_unavailable',
				pendingLaneIds: records
					.filter((record) => !isTerminalDelegationStatus(record.status))
					.map((record) => record.laneId ?? record.correlationId),
			},
		);
		const diagnosticCode =
			observed.status === 'applied'
				? (observed.effects.find((effect) => effect.kind === 'emit_diagnostic')
						?.code ?? 'collection_host_unavailable')
				: 'collection_host_unavailable';
		result.failure_class = 'no_client';
		result.message =
			'OpenCode session messages client is not available; lane state is reported as stored and no lane was cancelled or terminalized. Poll again once the host client is available, or use cancel_lane_batch (confirm + reason) for an explicit cancellation; the presumed-stale backstop remains.';
		if (parsed.data.cancel_pending === true) {
			const refusals = collectCancellationRefusals(
				records,
				null,
				'observer-unavailable',
			);
			if (refusals.length > 0) {
				result.cancellation_refused = refusals;
			}
		}
		result.errors = [
			`OpenCode session messages client is not available (${diagnosticCode})`,
		];
		await attachPendingLaneLiveness(result, directory, records, deadline);
		return result;
	}

	let keepPolling = true;
	let pollIntervalMs = COLLECT_POLL_INTERVAL_MS;
	let lastStatusTypes: ReadonlyMap<string, string> | null = null;
	while (keepPolling) {
		// Liveness evidence is only consumed for lanes that could still be
		// live: a pass where every record is already terminal (repeat collects
		// served from the durable delivery cache) must spend ZERO host calls,
		// so the batched status probe is skipped for it (wait-budget contract).
		// Deliberate exception (issue #3312): the post-collect supersession
		// scan below re-scans unscanned stale/liveness verdict lanes once per
		// invocation even on an all-terminal pass — its transcript fetches are
		// the one sanctioned host spend for an otherwise terminal batch.
		if (
			records.some(
				(record) => record.status === 'pending' || record.status === 'running',
			)
		) {
			lastStatusTypes = await probeLaneStatusTypesForPass(
				session,
				directory,
				deadline,
				hostTimeouts,
			);
		}
		await collectOnce(
			session,
			directory,
			records,
			lastStatusTypes,
			deadline,
			hostTimeouts,
			receiptAppendFailureLogs,
			collectionResourceFailures,
			settleFailureLogs,
			revisionSnapshots,
		);
		// Issue #3312 (AC32): after the active-record pass, scan the terminal
		// stale/liveness reviewer/critic records collectOnce filtered OUT — a
		// lane the sweep killed as liveness-dead may have since produced a
		// fully-valid transcript, and the validated rows are claimable evidence
		// the run should not lose. Bounded by the same deadline and one attempt
		// per record per invocation.
		await supersedeStaleLivenessVerdictLanesFromCollect({
			session,
			directory,
			records,
			deadline,
			hostTimeouts,
			revisionSnapshots,
			scannedCorrelationIds: supersessionScannedCorrelationIds,
		});
		await sweepStaleAsyncLaneRecords(
			session,
			directory,
			records,
			DEFAULT_ASYNC_STALE_TIMEOUT_MS,
			deadline,
			hostTimeouts,
		);
		const pollRead = findByBatchIdDetailed(
			directory,
			parsed.data.batch_id,
			batchFilter,
		);
		if (pollRead.status === 'uncertain') {
			// Issue #2511: an uncertain re-read proves nothing about settlement
			// — keep the last known records and keep polling within the
			// deadline; never exit the loop on uncertainty (last-known records
			// that happen to be all-terminal are not proof of settlement).
			addLaneDiagnostic(
				collectionResourceFailures,
				`batch:${parsed.data.batch_id}`,
				`collect re-read uncertain: delegation store unreadable after ${pollRead.attempts} attempts (${pollRead.reason}); settlement UNKNOWN, continuing to poll`,
			);
			if (parsed.data.wait !== true) {
				keepPolling = false;
				continue;
			}
		} else {
			records = pollRead.value;
			if (allSettled(records) || parsed.data.wait !== true) {
				keepPolling = false;
				continue;
			}
		}
		if (_internals.now() >= deadline) {
			keepPolling = false;
			continue;
		}
		await _internals.sleep(
			Math.min(pollIntervalMs, Math.max(0, deadline - _internals.now())),
		);
		pollIntervalMs = nextCollectPollInterval(pollIntervalMs);
	}

	const reviewReceiptFallbacks = await resolvePrReviewReceiptFallbacks(
		directory,
		context.sessionID,
		records,
	);
	const result = buildCollectResult(
		parsed.data.batch_id,
		records,
		parsed.data.include_pending ?? parsed.data.wait !== true,
		{
			directory,
			sessionID: context.sessionID,
			reviewReceipts: reviewReceiptFallbacks,
		},
	);
	await attachPendingLaneLiveness(result, directory, records, deadline);
	if (parsed.data.cancel_pending === true) {
		// Issue #2971: cancel_pending is a guidance-only request. The collector
		// NEVER aborts or settles anything; every still-open lane gets a typed
		// refusal carrying liveness evidence and the authorized next action.
		const refusals = collectCancellationRefusals(
			records,
			lastStatusTypes,
			'observer-degraded',
		);
		if (refusals.length > 0) {
			result.cancellation_refused = refusals;
			result.message = `${result.message ? `${result.message} ` : ''}cancel_pending is observation-only: ${refusals.length} lane(s) refused; use cancel_lane_batch (confirm: true + reason) for an authorized cancellation.`;
		}
	}
	if (hostTimeouts.size > 0) {
		result.message =
			result.pending > 0
				? 'Collection deadline exhausted while waiting for OpenCode host calls; pending lanes remain safe to retry.'
				: 'Collection recovered and settled all lanes despite bounded OpenCode host-call timeouts; no collection retry is required.';
	}

	// Issue #2859 (F5): a starved pending-liveness probe used to be visible only
	// inside `pending_liveness[].degradedReason`; surface it at the top level
	// too, ADDITIVELY (never replacing the host-timeout sentence above), so the
	// `pending === 0` edge case still reports it.
	const starvedProbeCount = (result.pending_liveness ?? []).filter(
		(lane) =>
			lane.degradedReason === PR_WORKFLOW_PROBE_SKIPPED_NO_BUDGET_REASON,
	).length;
	if (starvedProbeCount > 0) {
		result.message = `${result.message ? `${result.message} ` : ''}${starvedProbeCount} pending-liveness probe(s) skipped for budget (${PR_WORKFLOW_PROBE_SKIPPED_NO_BUDGET_REASON}); lanes may be further settled than reported.`;
	}
	// Issue #2349: `errors` is assigned from the UNION of host-call timeouts and
	// terminal-settle write failures. `result.message` stays keyed on
	// `hostTimeouts` alone, so a settle failure never mislabels itself as a
	// collection-deadline exhaustion. Assigning inside the `hostTimeouts` block
	// (as this previously did) meant a settle failure with zero host timeouts
	// never surfaced at all — the exact silent-wedge class this issue exists to
	// close.
	// Issue #2381 adds `collectionResourceFailures` to this union. It was
	// write-only after the wait-deadline terminalizer (its sole reader) was
	// deleted, which silently dropped the transcript-fetch TRANSPORT-ERROR
	// diagnostic the issue requires — the timeout half surfaced via
	// `hostTimeouts`, the error half surfaced nowhere. `result.message` stays
	// keyed on `hostTimeouts` alone so a transport error is never mislabelled as
	// a collection-deadline exhaustion.
	const diagnostics = assembleCollectionDiagnostics(
		hostTimeouts,
		settleFailureLogs,
		collectionResourceFailures,
	);
	if (diagnostics.length > 0) {
		result.errors = diagnostics;
	}
	return result;
}

/**
 * Issue #2280 Part B / #2381: alert-only host liveness advisory for still-pending
 * async lanes (any mode). Fail-open (degrades per lane on any failure), bounded
 * (at most one host probe call, none below the threshold, none beyond the
 * caller's remaining collection budget), and it NEVER mutates lane state.
 *
 * Issue #2381 runs this on every path that can return pending work — including
 * the no-client path, which previously returned before liveness was ever
 * evaluated. `collectPrWorkflowPendingLaneLiveness` already distinguishes
 * busy/retry from idle/unknown/absent via `hostStatus`, and reports
 * `probe-unavailable` (host client unavailable), `probe-error`, `probe-timeout`
 * (a probe RAN and hit its deadline), `probe-no-data`, `advisory-unavailable`,
 * and `probe-skipped-no-budget` (issue #2815: the caller's probe budget was
 * already exhausted, so NO probe was attempted — an observer-side budget
 * artifact, not a host finding) via `degradedReason`. These are
 * observer diagnostics: none of them may be read as terminal provider failure.
 */
async function attachPendingLaneLiveness(
	result: CollectLaneResultsResult,
	directory: string,
	records: readonly BackgroundDelegationRecord[],
	deadline: number,
): Promise<void> {
	if (result.pending <= 0) return;
	const pendingLiveness = await collectPrWorkflowPendingLaneLiveness(
		directory,
		records,
		{ probeBudgetMs: Math.max(0, deadline - _internals.now()) },
	);
	if (pendingLiveness.length > 0) {
		result.pending_liveness = pendingLiveness;
	}
}

type LaneSessionCreateOutcome =
	| {
			ok: true;
			sessionId: string;
			generation: number;
			slotId: string;
			runId: string;
	  }
	| {
			ok: false;
			error: string;
			generation: number;
			slotId?: string;
			runId?: string;
	  };

/**
 * Create a child session before any prompt can execute. Only this pre-execution
 * operation is safe to retry. A failed attempt releases its dispatcher slot and
 * synchronously reacquires before the second attempt, preserving the configured
 * concurrency ceiling without introducing an unbounded waiter.
 */
async function createLaneSession(args: {
	session: SessionOps;
	dispatcher: ParallelDispatcher;
	lane: DispatchLaneSpec;
	directory: string;
	timeoutMs: number;
	context: DispatchLanesExecutionContext;
}): Promise<LaneSessionCreateOutcome> {
	let generation = 1;
	let decision = args.dispatcher.dispatch(args.lane.id);
	while (true) {
		if (decision.action !== 'dispatch') {
			return {
				ok: false,
				generation,
				error: `dispatcher ${decision.action}: ${decision.reason}`,
			};
		}

		const createTimeoutMessage = `Lane "${args.lane.id}" session.create timed out after ${args.timeoutMs}ms`;
		let createPromise: ReturnType<SessionOps['create']>;
		try {
			createPromise = args.session.create(
				buildLaneSessionCreateArgs(args.directory, args.lane, args.context),
			);
		} catch (error) {
			createPromise = Promise.reject(error);
		}
		let createTimedOut = false;
		createPromise
			.then((result) => {
				if (createTimedOut && result.data?.id) {
					scheduleSessionCleanup(args.session, result.data.id);
				}
			})
			.catch(() => undefined);

		let failureSignal: unknown;
		let failureMessage: string;
		try {
			const result = await withTimeout(
				createPromise,
				args.timeoutMs,
				createTimeoutMessage,
			);
			if (result.data?.id) {
				return {
					ok: true,
					sessionId: result.data.id,
					generation,
					slotId: decision.slot.slotId,
					runId: decision.slot.runId,
				};
			}
			failureSignal = result.error;
			failureMessage =
				result.error === undefined || result.error === null
					? 'session.create failed: malformed response without a session id'
					: `session.create failed: ${formatError(result.error)}`;
		} catch (error) {
			failureSignal = error;
			failureMessage = formatError(error);
			if (failureMessage === createTimeoutMessage) createTimedOut = true;
		}

		const retryable =
			createTimedOut || isRetryableSessionCreateFailure(failureSignal);
		if (retryable && generation < MAX_SESSION_CREATE_GENERATIONS) {
			// No await may be inserted between these calls: the released capacity is
			// immediately reclaimed for the same lane generation.
			args.dispatcher.releaseSlot(decision.slot.slotId);
			generation++;
			decision = args.dispatcher.dispatch(args.lane.id);
			continue;
		}

		return {
			ok: false,
			error: failureMessage,
			generation,
			slotId: decision.slot.slotId,
			runId: decision.slot.runId,
		};
	}
}

function isRetryableSessionCreateFailure(error: unknown): boolean {
	if (error === undefined || error === null) return false;
	const seen = new WeakSet<object>();
	const pending: Array<{ value: unknown; depth: number; key?: string }> = [
		{ value: error, depth: 0 },
	];
	let visited = 0;
	let signalChars = 0;
	let transient = false;
	let permanent = false;
	let truncated = false;

	while (pending.length > 0 && visited < MAX_CREATE_FAILURE_WALK_NODES) {
		const current = pending.shift()!;
		visited++;
		const { value, depth, key } = current;
		if ((key === 'isRetryable' || key === 'retryable') && value === false) {
			permanent = true;
		}

		if (typeof value === 'number' && Number.isInteger(value)) {
			if (key === undefined || CREATE_FAILURE_STATUS_KEYS.has(key)) {
				if (TRANSIENT_CREATE_STATUS_CODES.has(value)) transient = true;
				if (PERMANENT_CREATE_STATUS_CODES.has(value)) permanent = true;
			}
			continue;
		}
		if (typeof value === 'string') {
			if (key !== undefined && !CREATE_FAILURE_SCALAR_KEYS.has(key)) continue;
			if (
				key !== undefined &&
				CREATE_FAILURE_STATUS_KEYS.has(key) &&
				/^\d+$/.test(value)
			) {
				const numericStatus = Number(value);
				if (TRANSIENT_CREATE_STATUS_CODES.has(numericStatus)) transient = true;
				if (PERMANENT_CREATE_STATUS_CODES.has(numericStatus)) permanent = true;
			}
			const remaining = MAX_CREATE_FAILURE_SIGNAL_CHARS - signalChars;
			if (remaining <= 0) {
				truncated = true;
				continue;
			}
			const signal = value.slice(0, remaining);
			if (signal.length < value.length) truncated = true;
			signalChars += signal.length;
			if (PERMANENT_CREATE_SIGNAL_PATTERN.test(signal)) permanent = true;
			if (TRANSIENT_CREATE_SIGNAL_PATTERN.test(signal)) transient = true;
			continue;
		}
		if (
			(typeof value !== 'object' && typeof value !== 'function') ||
			value === null
		) {
			continue;
		}
		const object = value as object;
		if (seen.has(object)) continue;
		seen.add(object);
		if (depth >= MAX_CREATE_FAILURE_WALK_DEPTH) {
			truncated = true;
			continue;
		}
		let isArray = false;
		try {
			isArray = Array.isArray(object);
		} catch {
			truncated = true;
			continue;
		}
		if (isArray) {
			let arrayLength: number;
			try {
				const lengthDescriptor = Object.getOwnPropertyDescriptor(
					object,
					'length',
				);
				if (
					!lengthDescriptor ||
					!('value' in lengthDescriptor) ||
					typeof lengthDescriptor.value !== 'number' ||
					!Number.isSafeInteger(lengthDescriptor.value) ||
					lengthDescriptor.value < 0
				) {
					truncated = true;
					continue;
				}
				arrayLength = lengthDescriptor.value;
			} catch {
				truncated = true;
				continue;
			}
			const remainingNodes = MAX_CREATE_FAILURE_WALK_NODES - visited;
			const itemCount = Math.min(arrayLength, remainingNodes);
			if (itemCount < arrayLength) truncated = true;
			for (let index = 0; index < itemCount; index++) {
				let descriptor: PropertyDescriptor | undefined;
				try {
					descriptor = Object.getOwnPropertyDescriptor(object, index);
				} catch {
					truncated = true;
					continue;
				}
				if (!descriptor) continue;
				if (!('value' in descriptor)) {
					truncated = true;
					continue;
				}
				pending.push({
					value: descriptor.value,
					depth: depth + 1,
					key,
				});
			}
			continue;
		}
		for (const propertyKey of CREATE_FAILURE_FIELD_KEYS) {
			if (pending.length + visited >= MAX_CREATE_FAILURE_WALK_NODES) {
				truncated = true;
				break;
			}
			let descriptor: PropertyDescriptor | undefined;
			try {
				descriptor = Object.getOwnPropertyDescriptor(object, propertyKey);
			} catch {
				truncated = true;
				continue;
			}
			if (!descriptor) continue;
			if (!('value' in descriptor)) {
				truncated = true;
				continue;
			}
			pending.push({
				value: descriptor.value,
				depth: depth + 1,
				key: propertyKey,
			});
		}
	}

	if (pending.length > 0) truncated = true;
	return transient && !permanent && !truncated;
}

async function launchAsyncLane(args: {
	session: SessionOps;
	dispatcher: ParallelDispatcher;
	lane: DispatchLaneSpec;
	directory: string;
	timeoutMs: number;
	context: DispatchLanesExecutionContext;
	batchId: string;
	mode?: string;
	prHeadSha?: string;
	gitHead?: string;
	dirtyHash?: string;
	scope?: string;
	prReviewWorkflowInstanceId?: string;
	prReviewWorkflowRevision?: number;
}): Promise<DispatchLaneResult> {
	const validation = validateLaneAgent(args.lane.agent, args.context);
	const role = validation.role;
	const startedAt = isoNow();
	if (!validation.ok) {
		return {
			id: args.lane.id,
			agent: args.lane.agent,
			role,
			status: 'rejected',
			started_at: startedAt,
			completed_at: isoNow(),
			error: validation.error,
		};
	}
	const create = await createLaneSession({
		session: args.session,
		dispatcher: args.dispatcher,
		lane: args.lane,
		directory: args.directory,
		timeoutMs: args.timeoutMs,
		context: args.context,
	});
	try {
		if (!create.ok) {
			return failedLane(
				args.lane,
				role,
				startedAt,
				create.error,
				create.slotId,
				create.runId,
				undefined,
				create.generation,
			);
		}
		const sessionId = create.sessionId;
		// Issue #2385 (recurrence class G-3): the raw config read resolves
		// through the contract module's strict boolean resolver — one
		// definition of what the flag means.
		const legacyTranscriptCompatibility =
			args.mode === 'swarm-pr-review:base' ||
			args.mode === 'swarm-pr-review:micro'
				? prReviewLegacyTranscriptCompatibilityEnabled(
						_internals.loadPluginConfig(args.directory)
							.pr_review_legacy_transcript_compatibility,
					)
				: undefined;

		const pendingOutcome = await recordPendingDelegationDetailed(
			args.directory,
			{
				correlationId: sessionId,
				jobId: args.prReviewWorkflowInstanceId
					? encodePrReviewWorkflowBinding(args.prReviewWorkflowInstanceId)
					: null,
				subagentSessionId: sessionId,
				parentSessionId:
					args.context.sessionID?.trim() ||
					`dispatch_lanes_async:${args.batchId}`,
				callID: args.batchId,
				normalizedAgent: role,
				swarmPrefixedAgent: args.lane.agent,
				planTaskId: null,
				evidenceTaskId: null,
				batchId: args.batchId,
				laneId: args.lane.id,
				mode: args.mode ?? 'advisory',
				workflowLane: args.lane.workflow_lane,
				ownedWorkflowLanes: args.lane.owned_workflow_lanes,
				prReviewLegacyTranscriptCompatibility: legacyTranscriptCompatibility,
				promptHash: promptHash(args.lane, args.directory, args.batchId),
				workspace: {
					directory: args.directory,
					gitHead: args.gitHead ?? null,
					dirtyHash: args.dirtyHash ?? null,
					prHeadSha: args.prHeadSha ?? null,
					scope: args.scope ?? null,
				},
				...(args.prReviewWorkflowRevision !== undefined
					? { workflowGeneration: args.prReviewWorkflowRevision }
					: {}),
				generation: create.generation,
			},
		);
		if (
			pendingOutcome.status === 'duplicate' ||
			pendingOutcome.status === 'conflict'
		) {
			return failedLane(
				args.lane,
				role,
				startedAt,
				pendingOutcome.status === 'duplicate'
					? 'Async lane session.create returned an already-recorded correlation id'
					: 'Async lane session.create returned a correlation id owned by a different background delegation',
				create.slotId,
				create.runId,
				sessionId,
				create.generation,
			);
		}
		if (pendingOutcome.status === 'failed') {
			cleanupAsyncLaunchSession(args.session, sessionId);
			return failedLane(
				args.lane,
				role,
				startedAt,
				'Failed to record async lane in background delegation ledger',
				create.slotId,
				create.runId,
				sessionId,
				create.generation,
			);
		}

		// Issue #2045: begin/end cost-event parity with Task delegations — the
		// terminal claim in the collect path emits the pairing delegation_end.
		emitDelegationBegin(pendingOutcome.record);

		scheduleAsyncLanePrompt({
			session: args.session,
			directory: args.directory,
			sessionId,
			lane: args.lane,
			timeoutMs: args.timeoutMs,
			mode: args.mode,
			structuredAdapter: args.context.prReviewStructuredPromptAdapter,
		});

		return {
			id: args.lane.id,
			agent: args.lane.agent,
			role,
			status: 'pending',
			session_id: sessionId,
			slot_id: create.slotId,
			run_id: create.runId,
			generation: create.generation,
			started_at: startedAt,
			completed_at: isoNow(),
		};
	} catch (error) {
		return failedLane(
			args.lane,
			role,
			startedAt,
			formatError(error),
			create.slotId,
			create.runId,
			create.ok ? create.sessionId : undefined,
			create.generation,
		);
	} finally {
		if (create.slotId) args.dispatcher.releaseSlot(create.slotId);
	}
}

async function collectOnce(
	session: SessionOps,
	directory: string,
	records: BackgroundDelegationRecord[],
	/**
	 * Issue #2971: ONE batched host-wide status probe per collection pass
	 * (replacing the per-lane status round-trip). `null` when the host has no
	 * status client or the probe degraded — every lane then reads readiness
	 * 'unknown' (the #2381 fail-open salvage path), never a terminal.
	 */
	statusTypes: ReadonlyMap<string, string> | null,
	deadline: number,
	hostTimeouts: Set<string>,
	receiptAppendFailureLogs: Set<string>,
	collectionResourceFailures: LaneDiagnostics,
	/**
	 * Issue #2349: lane labels whose terminal-error settle write did NOT land.
	 * Distinct from `hostTimeouts` on purpose — reusing that set would falsely
	 * claim a host-deadline exhaustion in `result.message`. Entries are removed
	 * again when a later poll settles the same lane, so the diagnostic reflects
	 * current state rather than history.
	 */
	settleFailureLogs: LaneDiagnostics,
	/**
	 * Issue #2381: invocation-local revision snapshots, keyed by
	 * `${directory}\0${prHeadSha}`. Holds the RAW resolution promise so each lane
	 * can apply its own per-lane budget without one starved lane poisoning the
	 * rest. See the map's definition in `executeCollectLaneResults`.
	 */
	revisionSnapshots: Map<string, Promise<string | null>>,
): Promise<void> {
	const activeRecords = records.filter(
		(record) => record.status === 'pending' || record.status === 'running',
	);
	if (activeRecords.length === 0) return;
	// Issue #2859 (F5): the per-lane record refresh (session.status /
	// session.messages - and the self-contained cancel path) previously ran
	// SEQUENTIALLY against this one absolute deadline, so slow early calls
	// starved every later lane to a `(0ms)` budget and the pending-liveness
	// probe degraded to probe-skipped-no-budget while lanes that had already
	// completed looked "running" for minutes. Fetch concurrently under a small
	// cap; ALL state-mutating processing stays sequential below, in lane order,
	// and the cancel path stays self-contained per lane.
	type CollectLaneFetchOutcome =
		| {
				kind: 'fetched';
				readiness: Awaited<ReturnType<typeof getLaneCollectionReadiness>>;
				messages: Awaited<ReturnType<NonNullable<SessionOps['messages']>>>;
				laneBudgets: ReturnType<typeof reserveConcurrentLaneCallBudgets>;
		  }
		| { kind: 'skipped' }
		| { kind: 'messages-error'; error: unknown };

	const refreshLimit = pLimit(COLLECT_REFRESH_CONCURRENCY);
	const fetchLaneRecord = async (
		record: BackgroundDelegationRecord,
	): Promise<CollectLaneFetchOutcome> => {
		const laneLabel = record.laneId ?? record.correlationId;
		const needsRevisionDigest = Boolean(record.workspace?.prHeadSha);
		const laneBudgets = reserveConcurrentLaneCallBudgets(
			deadline,
			activeRecords.length,
			typeof session.status === 'function',
			needsRevisionDigest,
		);
		// Issue #2971: the destructive cancel_pending branch is DELETED — the
		// collector is observation-only and can never abort or settle a lane.
		// An ordinary cancel_pending request is answered after collection with
		// typed cancellation_refused guidance (see executeCollectLaneResults);
		// the only authorized cancellation surface is cancel_lane_batch.
		const readiness = laneReadinessFromProbeTypes(
			statusTypes,
			record.subagentSessionId,
		);
		if (readiness === 'busy') return { kind: 'skipped' };
		try {
			const messages = await withCollectionDeadline(
				() =>
					session.messages!({
						path: { id: record.subagentSessionId },
						query: { directory, limit: ASYNC_MESSAGE_FETCH_LIMIT },
					}),
				deadline,
				`session.messages for lane "${laneLabel}"`,
				hostTimeouts,
				laneBudgets.messagesBudgetMs,
			);
			return { kind: 'fetched', readiness, messages, laneBudgets };
		} catch (error) {
			return { kind: 'messages-error', error };
		}
	};
	const fetched = await Promise.all(
		activeRecords.map((record) => refreshLimit(() => fetchLaneRecord(record))),
	);
	const pendingSettlements: Promise<void>[] = [];
	for (let index = 0; index < activeRecords.length; index++) {
		const record = activeRecords[index];
		const laneLabel = record.laneId ?? record.correlationId;
		const outcome = fetched[index];
		if (!outcome || outcome.kind === 'skipped') continue;
		if (outcome.kind === 'messages-error') {
			const messageTimeoutPrefix = `session.messages for lane "${laneLabel}" exceeded the remaining collect_lane_results budget`;
			if (
				![...hostTimeouts].some((entry) =>
					entry.startsWith(messageTimeoutPrefix),
				)
			) {
				// Issue #2381: a transcript-fetch TRANSPORT ERROR (as opposed to a
				// budget timeout, which `hostTimeouts` already reports) leaves the lane
				// pending. That is correct - a broken observer transport says nothing
				// about the child - but it must not be SILENT. The only consumer of
				// this signal used to be the wait-deadline terminalizer, which read it
				// to choose a failure class; deleting the terminalizer left this
				// recording site with no reader, so the ERROR half of the issue's
				// "pending plus diagnostic" requirement reported nothing at all.
				addLaneDiagnostic(
					collectionResourceFailures,
					laneLabel,
					`session.messages transport error for lane "${laneLabel}"; lane left pending: ${safeDiagnosticCause(
						outcome.error,
					)}`,
				);
			}
			continue;
		}
		const { readiness, messages, laneBudgets } = outcome;
		if (!messages.data) {
			if (messages.error) {
				// Same class: the host answered with an error payload and no
				// transcript. Pending, and now stated rather than swallowed.
				addLaneDiagnostic(
					collectionResourceFailures,
					laneLabel,
					`session.messages returned an error for lane "${laneLabel}"; lane left pending: ${safeDiagnosticCause(
						messages.error,
					)}`,
				);
			}
			continue;
		}
		// Issue #2381: the transcript fetch SUCCEEDED, so any transport diagnostic
		// an earlier poll recorded for this lane is now history, not current state.
		// Retire it here rather than on the settle path: a lane whose transport
		// recovered may still be legitimately running, and it should not carry a
		// stale "lane left pending" reason into a later result — least of all one
		// that reports `success: true`. This mirrors the same-shape clearing done
		// for `settleFailureLogs`, and closes the identical staleness hole in the
		// other producer.
		clearLaneDiagnostics(collectionResourceFailures, laneLabel);
		const transcript = extractAssistantTranscript(messages.data);
		if (
			record.prReviewBudgetExhausted &&
			(readiness === 'idle' || transcript.terminalAssistantProof)
		) {
			pendingSettlements.push(
				settleCollectedLane({
					directory,
					record,
					transcript,
					deadline,
					hostTimeouts,
					revisionDigestBudgetMs: laneBudgets.revisionDigestBudgetMs,
					receiptAppendFailureLogs,
					revisionSnapshots,
					settleFailureLogs,
				}),
			);
			continue;
		}
		// Issue #2349: a lane whose backing session died AFTER promptAsync
		// acceptance (provider quota/billing/auth exhaustion at first inference)
		// records an assistant message carrying `info.error` and zero text parts.
		// Before this branch the `!transcript.text` guard below skipped it on
		// every poll, so the lane sat `pending` until the 30-minute presumed-stale
		// sweep or a manual cancel. Settle it here on POSITIVE error evidence.
		//
		// The predicate deliberately does NOT use elapsed time: readiness collapses
		// six distinct conditions (including status-budget exhaustion caused purely
		// by lane pressure) into 'unknown', so a timer would terminalize healthy
		// lanes. Instead it requires a second, independent turn-over discriminator
		// — a stamped `time.completed` OR an affirmative `idle` — either of which
		// rules out a live in-flight retry, which the host models as an ApiError
		// carried on a still-running message.
		// PR #2363 review (FB-004): `completedAt` stamped is not, on its own,
		// proof the session won't retry — the host models an in-flight retry as
		// an ApiError already carrying a completed message within the same
		// SDK-modeled turn (RetryPart/SessionStatus.retry), and this repo has no
		// test exercising that exact combination. When readiness is affirmatively
		// 'idle' the host has told us directly there is nothing left running, so
		// the completedAt fallback is only load-bearing when readiness could NOT
		// be read (the six-way 'unknown' collapse). In that narrower case, refuse
		// to settle+delete a lane the host explicitly marked retryable —
		// `hostRetryable` (ApiError.data.isRetryable) was previously computed and
		// discarded; gate on it instead of silently deleting a session the host
		// itself said may still recover. Aborts are exempt: `MessageAbortedError`
		// is unambiguous and carries no `isRetryable` semantics.
		const relyingOnCompletedAtOnly =
			readiness !== 'idle' && Number.isFinite(transcript.completedAt);
		const hostSaysRetryable =
			transcript.terminalError?.kind !== 'aborted' &&
			transcript.terminalError?.hostRetryable === true;
		if (
			transcript.terminalError &&
			// Load-bearing: a lane that produced REAL OUTPUT must keep taking the
			// existing settlement route below, so partial findings are preserved
			// rather than replaced by an error settle. Dropping this term silently
			// discards the output of any lane that spoke and then died.
			!transcript.text &&
			// NOT `transcriptIncomplete`: that also folds in the terminal
			// finish==='length'/'content-filter' cases, which would make the
			// output_length classification unreachable. Only the fetch-window
			// truncation term is relevant to "did this lane produce no output".
			!transcript.windowTruncated &&
			(Number.isFinite(transcript.completedAt) || readiness === 'idle') &&
			!(relyingOnCompletedAtOnly && hostSaysRetryable)
		) {
			const settledStatus =
				transcript.terminalError.kind === 'aborted' ? 'cancelled' : 'error';
			const reason = laneTerminalErrorReason(transcript.terminalError);
			const settled = await settleDelegationTerminal(
				directory,
				record,
				{
					status: settledStatus,
					result: {
						error: reason,
						chars: reason.length,
						truncated: false,
						digest: digestText(reason),
						// Issue #2382: durable typed classification — only a lane
						// settled from a real child run with a classified terminal
						// error carries it. Aborted lanes settle `cancelled`, which
						// the circuit ignores regardless; carrying the class keeps
						// the record's provenance complete.
						terminalErrorClass: terminalErrorClassFromLaneTerminalError(
							transcript.terminalError,
						),
						// Issue #3311: a provider terminal that settles ERROR (never
						// the aborted -> cancelled arm) is typed 'resource' so
						// class-keyed consumers (base-dimension disclosure, N-of-M
						// admission, micro dead-family) can represent it. Same rule
						// and same scope as the #2615 launch-rejection stamp: every
						// lane, not only PR modes — the circuit keys on status, and
						// an aborted (cancelled) terminal must stay unclassed so a
						// host abort can never launder into typed-dead evidence.
						...(settledStatus === 'error'
							? {
									workflowLaneFailureClass: 'resource' as const,
								}
							: {}),
					},
				},
				// No transcript observation: this branch requires !transcript.text,
				// so there is no output to reconcile.
				{},
				_internals.now(),
			);
			if (settled.kind === 'claimed') {
				// Only tear down once the terminal write is CONFIRMED.
				// `settleDelegationTerminal` returns not_open/missing/uncertain
				// when the claim did not land; deleting the host session in those
				// cases would leave the record open with no readable session — a
				// permanent wedge strictly worse than the bug being fixed.
				clearLaneDiagnostics(settleFailureLogs, laneLabel);
				cleanupAsyncLaunchSession(session, record.subagentSessionId);
			} else if (isBenignSettleOutcome(settled.kind)) {
				// Benign: the record was ALREADY terminal, so a concurrent writer
				// (the 30-minute stale sweep, an abort, an earlier pass) settled it
				// first and the exactly-once claim correctly rejected ours. The lane
				// is settled either way, so this is not a failure — logging it would
				// cry wolf on every routine race. Teardown belongs to whoever landed
				// the write, so we do not perform it here.
				clearLaneDiagnostics(settleFailureLogs, laneLabel);
			} else if (settled.kind === 'uncertain') {
				// Issue #2511: the store could not be re-read to classify the
				// rejected claim — the lane is not provably settled and not
				// provably missing, so it stays open for a later pass. Distinct
				// from the missing/not_open diagnostic below on purpose: no
				// settle-failure blame, retry-later only.
				addLaneDiagnostic(
					settleFailureLogs,
					laneLabel,
					`terminal settle deferred for lane "${laneLabel}"; delegation store unreadable (${settled.reason ?? 'unclassified'}); lane left open for retry`,
				);
			} else {
				// Genuine failure: the claim did not land and nothing settled it, so
				// the reason would otherwise vanish.
				addLaneDiagnostic(
					settleFailureLogs,
					laneLabel,
					`terminal settle write did not land for lane "${laneLabel}"; lane left open`,
				);
			}
			continue;
		}
		// Issue #3312/#3313 (AC28/AC29): a record that already carries the child's
		// exactly-once structured result receipt holds durable settlement proof —
		// it must not wait for a terminal transcript boundary (or the 30-minute
		// stale sweep) when the fetched window has no assistant text. Settle
		// straight from the receipt through the #2865 exact-coverage validation;
		// an unbound receipt (foreign laneId) keeps the lane pending — never a
		// receipt-launders settle. The settle is a DIRECT typed transition, NOT
		// settleCollectedLane: this shape has no transcript text, so a receipt
		// settle that declines falls back to the ordinary empty-text logic below
		// instead. A lane WITH good transcript text skips this branch entirely
		// and goes through settleCollectedLane, whose #2865 re-read branch
		// re-adopts the receipt and credits it (feedback F1: the old
		// `readiness === 'unknown'` preemption stole that ordinary credit path).
		if (record.result?.prReviewResultReceipt && !transcript.text) {
			const receiptSettled = await settleCollectedLaneFromReceipt({
				directory,
				record,
				deadline,
				hostTimeouts,
				revisionSnapshots,
				revisionDigestBudgetMs: laneBudgets.revisionDigestBudgetMs,
				settleFailureLogs,
			});
			// Feedback F1: only an ACCEPTED receipt settle that actually landed is
			// terminal for this pass. A rejected/absent validation (unbound or
			// non-discovery mode) or a settle that did not land falls through to
			// the ordinary idle/empty-text logic below — a declined settle must no
			// longer suppress the ordinary path.
			if (receiptSettled) continue;
		}
		// Issue #3313 (AC30/AC31): a lane whose window holds NO assistant text is
		// provably finished when the host affirmatively reports idle, or the
		// transcript itself carries terminal assistant proof (finite completedAt,
		// terminal finish, no error). Settle it NOW with the typed 'liveness'
		// class — the same class the idle stale sweep arm assigns — instead of
		// wedging it open until the stale horizon. The window must be non-empty:
		// a lane session always contains its dispatch prompt, so a zero-message
		// fetch is an observer artifact that says nothing about the child (#2381
		// discipline — an authorized cancel must still be able to claim the open
		// lane). Busy readiness never reaches the sequential loop (the fetch
		// stage skips it), and unknown without proof keeps the pending skip
		// below: a busy session may still speak and an unobservable one is not
		// proven dead.
		if (
			!transcript.text &&
			!transcript.terminalError &&
			messages.data.length > 0 &&
			(readiness === 'idle' || transcript.terminalAssistantProof === true)
		) {
			// Feedback F15: re-read the record fresh before the liveness settle.
			// The fetch stage ran concurrently with other writers, so a
			// structured result receipt may have landed on the durable record
			// AFTER the in-memory `record` was loaded — settling this lane as
			// textless-liveness now would erase a concurrent receipt credit the
			// next pass would otherwise take. If the fresh record carries the
			// receipt, skip: the next pass settles from it (or the fall-through
			// from a declined receipt settle reaches this same guard).
			const freshRecordRead = findByCorrelationIdDetailed(
				directory,
				record.correlationId,
			);
			const freshRecord =
				freshRecordRead.status === 'ok' ? freshRecordRead.value : null;
			if (freshRecordRead.status !== 'ok' || !freshRecord) {
				// Feedback F15 edge: an UNCERTAIN store read must not be read as
				// absence (#2511 discipline) — the transition cannot be proven
				// safe, so defer the settle to the next pass rather than risk
				// erasing a concurrent receipt credit.
				continue;
			}
			if (freshRecord.result?.prReviewResultReceipt) continue;
			const silentLaneReason =
				readiness === 'idle'
					? `lane ${laneLabel} idle with no assistant output: settled as liveness without waiting the stale horizon`
					: `lane ${laneLabel} ended with a terminal but textless assistant message: settled as liveness`;
			const silentLivenessResult: BackgroundDelegationResult = record.result
				? {
						...record.result,
						workflowLaneFailureClass: 'liveness',
					}
				: {
						error: silentLaneReason,
						chars: silentLaneReason.length,
						truncated: false,
						digest: digestText(silentLaneReason),
						workflowLaneFailureClass: 'liveness',
					};
			const idleTransitioned = await appendDelegationTransition(
				directory,
				record.correlationId,
				{
					status: 'stale',
					result: silentLivenessResult,
					expectedCurrentStatuses: ['pending', 'running'],
					terminalResult: buildTypedDelegationTerminal(
						record,
						'stale',
						silentLivenessResult,
						_internals.now(),
					),
				},
			);
			if (!idleTransitioned) {
				// Feedback F8: a refused/uncertain transition must not vanish
				// silently — record the settle failure so the operator sees why
				// the lane is still open (mirrors the terminal-error arm).
				addLaneDiagnostic(
					settleFailureLogs,
					laneLabel,
					`idle liveness settle write did not land for lane "${laneLabel}"; lane left open for retry`,
				);
			}
			continue;
		}
		if (!transcript.text) continue;
		if (readiness === 'unknown' && !transcript.terminalAssistantProof) {
			continue;
		}
		// Start digest/validation settlement without awaiting it here. Host status
		// and transcript collection remain ordered and fair, while one slow digest
		// cannot prevent later lanes from receiving their collection opportunity.
		pendingSettlements.push(
			settleCollectedLane({
				directory,
				record,
				transcript,
				deadline,
				hostTimeouts,
				revisionDigestBudgetMs: laneBudgets.revisionDigestBudgetMs,
				receiptAppendFailureLogs,
				revisionSnapshots,
				settleFailureLogs,
			}),
		);
	}
	await Promise.all(pendingSettlements);
}

/**
 * Issue #3312 (AC32): the narrow record shape the post-collect supersession
 * scan targets — terminal `stale`, reviewer/critic verdict mode, typed
 * `liveness` failure class. Discovery modes, operator cancellations, and any
 * other class/status are invisible to the scan by construction (AC34/AC35).
 */
function isSupersedeableStaleLivenessVerdictRecord(
	record: BackgroundDelegationRecord,
): boolean {
	return (
		record.status === 'stale' &&
		(record.mode === 'swarm-pr-review:reviewer' ||
			record.mode === 'swarm-pr-review:critic') &&
		(record.result?.workflowLaneFailureClass === 'liveness' ||
			record.terminalResult?.result.workflowLaneFailureClass === 'liveness')
	);
}

/**
 * Issue #3312 (AC32-AC35, AC44): post-collect supersession scan for terminal
 * stale/liveness reviewer/critic lanes.
 *
 * `collectOnce` only processes pending/running records, so a lane the liveness
 * sweep killed stays dead even when its host session later finished and the
 * transcript holds fully-valid verdict rows. For each such record this scan
 * fetches the session transcript (same session-ops path collectOnce uses; skip
 * on fetch failure or budget exhaustion), re-validates the rows for the lane's
 * assigned items through the SAME transport-recovery chain verdict lanes
 * settle under (the legacy-transcript adapter against the declared batch), and
 * on a passing validation asks the delegation store's narrow supersession
 * transition to flip the record to `completed` with the validated rows. Every
 * refusal — invalid rows, discovery mode, operator cancellation, a persisted
 * verdict-settlement receipt citing the record — is silent and leaves the
 * durable record untouched. Bounded: one transcript-fetch attempt per record
 * per invocation, all host calls under the collect deadline.
 */
async function supersedeStaleLivenessVerdictLanesFromCollect(args: {
	session: SessionOps;
	directory: string;
	records: readonly BackgroundDelegationRecord[];
	deadline: number;
	hostTimeouts: Set<string>;
	revisionSnapshots: Map<string, Promise<string | null>>;
	scannedCorrelationIds: Set<string>;
}): Promise<void> {
	if (typeof args.session.messages !== 'function') return;
	const candidates = args.records
		.filter(isSupersedeableStaleLivenessVerdictRecord)
		.filter((record) => !args.scannedCorrelationIds.has(record.correlationId));
	if (candidates.length === 0) return;
	const budgets = reserveCollectionLaneCallBudgets(
		args.deadline,
		candidates.length,
		typeof args.session.status === 'function',
		candidates.some((record) => Boolean(record.workspace?.prHeadSha)),
	);
	for (const record of candidates) {
		if (args.deadline - _internals.now() <= 0) return;
		// Feedback F11: mark the record scanned only AFTER the deadline check —
		// a record skipped for budget exhaustion must stay unscanned so a LATER
		// collect invocation retries it, instead of being silently retired.
		args.scannedCorrelationIds.add(record.correlationId);
		const laneLabel = record.laneId ?? record.correlationId;
		let messages: Awaited<ReturnType<NonNullable<SessionOps['messages']>>>;
		try {
			messages = await withCollectionDeadline(
				() =>
					args.session.messages!({
						path: { id: record.subagentSessionId },
						query: {
							directory: args.directory,
							limit: ASYNC_MESSAGE_FETCH_LIMIT,
						},
					}),
				args.deadline,
				`session.messages for lane "${laneLabel}" (stale-liveness supersession scan)`,
				args.hostTimeouts,
				budgets.messagesBudgetMs,
			);
		} catch {
			// Fetch failure or budget timeout: skip silently, a later collect
			// invocation retries this record.
			continue;
		}
		if (!messages.data) continue;
		const transcript = extractAssistantTranscript(messages.data);
		if (!transcript.text) continue;
		const digestResolution = await resolveCollectLaneRevisionDigest({
			directory: args.directory,
			prHeadSha: record.workspace?.prHeadSha,
			laneLabel,
			deadline: args.deadline,
			hostTimeouts: args.hostTimeouts,
			revisionSnapshots: args.revisionSnapshots,
			budgetMs: budgets.revisionDigestBudgetMs,
		});
		if (digestResolution.status === 'unavailable') continue;
		const output = prepareLaneOutput({
			directory: args.directory,
			batchId: record.batchId ?? record.callID,
			laneId: record.laneId ?? record.correlationId,
			agent: record.swarmPrefixedAgent,
			role: record.normalizedAgent,
			sessionId: record.subagentSessionId,
			parentSessionId: record.parentSessionId,
			mode: record.mode,
			workflowLane: record.workflowLane,
			prHeadSha: record.workspace?.prHeadSha ?? undefined,
			gitHead: record.workspace?.gitHead ?? undefined,
			revisionDigest: digestResolution.digest,
			scope: record.workspace?.scope ?? undefined,
			source: 'collect_lane_results',
			text: transcript.text,
			messageCount: transcript.messageCount,
			transcriptIncomplete: transcript.transcriptIncomplete,
		});
		const validatedResult: BackgroundDelegationResult = {
			text: output.output,
			chars: output.output_chars,
			truncated: output.output_truncated,
			digest: output.output_digest,
			...(output.output_ref ? { outputRef: output.output_ref } : {}),
			outputPreviewChars: output.output.length,
			...(output.output_degraded !== undefined
				? { outputDegraded: output.output_degraded }
				: {}),
			...(output.output_artifact_error
				? { outputArtifactError: output.output_artifact_error }
				: {}),
			...(output.transcript_incomplete !== undefined
				? { transcriptIncomplete: output.transcript_incomplete }
				: {}),
			messageCount: transcript.messageCount,
		};
		// The adapter gate (AC33): the supersession is admitted only when the
		// later transcript's rows are genuinely valid for the lane's assigned
		// items — the same verdict validation chain the ordinary settle runs.
		const artifact = output.output_ref
			? (readLaneOutput(args.directory, output.output_ref)?.artifact ?? null)
			: null;
		let validation: Awaited<
			ReturnType<typeof validatePrWorkflowTransportRecovery>
		>;
		try {
			validation = await withCollectionDeadline(
				() =>
					_internals.validatePrWorkflowTransportRecovery({
						directory: args.directory,
						record,
						result: validatedResult,
						artifact,
						revisionDigest: digestResolution.digest ?? '',
					}),
				args.deadline,
				`transport recovery validation for lane "${laneLabel}" (stale-liveness supersession scan)`,
				args.hostTimeouts,
			);
		} catch {
			continue;
		}
		if (!validation.ok) continue;
		try {
			await supersedeStaleLivenessVerdictLane(args.directory, {
				correlationId: record.correlationId,
				validatedResult,
			});
		} catch {
			// Store unavailable: skip silently — a later invocation retries.
		}
	}
}

/**
 * Issue #2381: key for the invocation-local revision-snapshot map. Exactly the
 * argument list of `resolvePrWorkflowRevisionDigestAsync(directory, prHeadSha)`,
 * so a memoized entry can never be handed to a lane bound to a different head.
 * NUL-joined because neither component may contain a NUL byte.
 */
function revisionSnapshotKey(
	directory: string,
	prHeadSha: string | undefined | null,
): string {
	return `${canonicalRootKeyFresh(directory)}\u0000${prHeadSha ?? ''}`;
}

/**
 * Issue #2381 (PR review follow-up): lane-keyed collection diagnostics.
 *
 * These were message-keyed `Set<string>`s, which forced clearing to match on the
 * quoted lane label inside the message. Because entries embed host-derived error
 * text, one lane's error could literally contain another lane's quoted id and
 * clear it — a missing diagnostic, never a wrong lane state, but a real residue.
 * Keying by lane removes the class outright: clearing is an exact `delete`, and
 * no message content can ever influence another lane's entries.
 */
type LaneDiagnostics = Map<string, Set<string>>;

/**
 * Per-lane and aggregate caps. Entries dedupe by string, but host error text can
 * vary per poll (timestamps, remaining-ms), so a long `wait: true` invocation
 * could otherwise accumulate one entry per poll per lane. These bound the worst
 * case regardless of what the host emits.
 */
const MAX_DIAGNOSTICS_PER_LANE = 3;
/**
 * Per-CHANNEL caps, applied independently before the channels are concatenated.
 *
 * An earlier revision used one shared total and spread `hostTimeouts` first.
 * That was wrong twice over. `hostTimeouts` is NOT bounded by lane count: a lane
 * can time out on `session.abort`, `session.status`, `session.messages`, and the
 * revision digest within a single poll, plus the stale-sweep sites, and each
 * entry embeds the remaining budget in its text — so a `wait: true` invocation
 * accrues fresh, never-cleared entries on every poll. Spread first into a shared
 * slice, that unbounded channel could consume the whole budget and truncate the
 * lane-keyed transport-error diagnostics this issue exists to surface, which is
 * precisely the starvation the shared cap was meant to prevent.
 *
 * Capping each channel on its own removes the coupling: no channel can starve
 * another, and the union stays bounded regardless of how one channel behaves.
 */
const MAX_HOST_TIMEOUT_DIAGNOSTICS = MAX_LANES * 4;
const MAX_LANE_DIAGNOSTICS_PER_CHANNEL = MAX_LANES * MAX_DIAGNOSTICS_PER_LANE;

/**
 * Assemble `result.errors` from the three diagnostic channels.
 *
 * Extracted as a pure function so the starvation invariant is testable without
 * having to drive the poll loop into a real timeout flood: each channel is
 * bounded INDEPENDENTLY, so no channel can crowd out another no matter how one
 * of them behaves. The lane-keyed channels lead because they carry the per-lane
 * cause an operator acts on; `hostTimeouts` is the coarser "a host call ran out
 * of budget" signal and takes its own slice.
 */
function assembleCollectionDiagnostics(
	hostTimeouts: ReadonlySet<string>,
	settleFailureLogs: LaneDiagnostics,
	collectionResourceFailures: LaneDiagnostics,
): string[] {
	return [
		...flattenLaneDiagnostics(settleFailureLogs),
		...flattenLaneDiagnostics(collectionResourceFailures),
		...[...hostTimeouts].slice(0, MAX_HOST_TIMEOUT_DIAGNOSTICS),
	];
}

function addLaneDiagnostic(
	diagnostics: LaneDiagnostics,
	laneLabel: string,
	message: string,
): void {
	let entries = diagnostics.get(laneLabel);
	if (entries === undefined) {
		entries = new Set<string>();
		diagnostics.set(laneLabel, entries);
	}
	if (entries.has(message)) return;
	// Keep the FIRST diagnostics for a lane rather than the most recent: the
	// original failure is the one an operator needs, and later polls of a wedged
	// lane tend to repeat the same cause with drifting detail.
	if (entries.size >= MAX_DIAGNOSTICS_PER_LANE) return;
	entries.add(message);
}

/** Exact, by-key retirement — no message content is consulted. */
function clearLaneDiagnostics(
	diagnostics: LaneDiagnostics,
	laneLabel: string,
): void {
	diagnostics.delete(laneLabel);
}

function flattenLaneDiagnostics(diagnostics: LaneDiagnostics): string[] {
	const flat: string[] = [];
	for (const entries of diagnostics.values()) {
		for (const entry of entries) {
			if (flat.length >= MAX_LANE_DIAGNOSTICS_PER_CHANNEL) return flat;
			flat.push(entry);
		}
	}
	return flat;
}

/**
 * Render host/provider error text for an operator-visible diagnostic.
 *
 * `formatError` returns a raw `Error.message` unbounded, or a `JSON.stringify`
 * of an arbitrary payload — either can carry URLs with credentials, secrets,
 * commands, or prompt/output fragments. Truncation is not redaction, so route
 * it through the repository's existing failure-evidence redactor (URL and
 * credential redaction plus control-character stripping) and bound it tightly.
 * The lane, the operation, and the fact that the lane stayed pending are carried
 * by the caller's own text; this is only the trailing cause.
 */
const MAX_DIAGNOSTIC_CAUSE_CHARS = 160;

function safeDiagnosticCause(error: unknown): string {
	const redacted = sanitizeFailureEvidenceDisplay(formatError(error));
	if (redacted.length === 0) return '(no detail)';
	return redacted.length > MAX_DIAGNOSTIC_CAUSE_CHARS
		? `${redacted.slice(0, MAX_DIAGNOSTIC_CAUSE_CHARS)}…`
		: redacted;
}

/**
 * Issue #2585 live-proof defect (found by AC11 case-01 against the real host,
 * present byte-identically on main 3ea01cbc7): the collect-time discovery
 * validation built its `expected` WITHOUT the workflow identity triple, so
 * `validateExactStructuredReceiptCoverage` rejected EVERY child-submitted
 * structured receipt with `missing live workflow instance/revision/base
 * identity` — deterministic, prompt-insensitive, unrepairable from the
 * orchestrator — and every base dimension settled as a contract failure
 * (NO_COVERAGE → forced INCOMPLETE). The dispatch-side record carries the
 * instance (jobId binding) and revision (workflowGeneration); the live gate
 * state of the dispatching parent carries the merge-base. Derive the triple
 * from those two authoritative sources instead of leaving it undefined.
 *
 * Pure: exported through `_test_exports` for the regression test. Returns
 * undefined whenever any leg is missing — callers then keep the validator's
 * explicit missing-identity rejection (today's behavior) rather than guessing.
 */
/** Minimal structural slice of the PR_REVIEW gate state the identity needs. */
interface PrReviewCollectParentStateSlice {
	mode?: string;
	workflowInstanceId?: string;
	prReviewBaseSha?: string;
}

export function resolveCollectExpectedWorkflowIdentity(
	record: BackgroundDelegationRecord,
	parentState: PrReviewCollectParentStateSlice | null,
):
	| { workflowInstanceId: string; workflowRevision: number; baseSha: string }
	| undefined {
	if (
		record.mode !== 'swarm-pr-review:base' &&
		record.mode !== 'swarm-pr-review:micro' &&
		record.mode !== 'swarm-pr-review:council'
	) {
		return undefined;
	}
	const workflowInstanceId = decodePrReviewWorkflowBinding(record.jobId);
	const workflowRevision = record.workflowGeneration;
	if (!workflowInstanceId || workflowRevision === undefined) return undefined;
	if (!parentState || parentState.mode !== 'PR_REVIEW') return undefined;
	// Cross-check the record's instance against the LIVE gate: a record left
	// over from an aborted-and-reactivated workflow (new instance id) must not
	// settle against the new identity — the reducer's stale-generation
	// protections own that class, and this guard keeps collect consistent.
	if (parentState.workflowInstanceId !== workflowInstanceId) return undefined;
	const baseSha = parentState.prReviewBaseSha;
	if (!baseSha) return undefined;
	return { workflowInstanceId, workflowRevision, baseSha };
}

/**
 * Issue #3312 (AC28/U7): bounded revision-digest resolution shared by the
 * collect-time receipt settle and the stale-liveness supersession scan. Same
 * memoization/eviction contract as `settleCollectedLane`'s digest block — one
 * RAW promise per (project root, PR head) so a starved lane degrades only
 * itself, rejected snapshots evicted so a transient `git` failure is never
 * terminal for the invocation. An 'unavailable' outcome merely defers the
 * caller to a later pass: nothing is ever settled from an unresolved digest.
 */
async function resolveCollectLaneRevisionDigest(args: {
	directory: string;
	prHeadSha: string | null | undefined;
	laneLabel: string;
	deadline: number;
	hostTimeouts: Set<string>;
	revisionSnapshots: Map<string, Promise<string | null>>;
	budgetMs: number;
}): Promise<
	{ status: 'resolved'; digest: string | undefined } | { status: 'unavailable' }
> {
	if (!args.prHeadSha) return { status: 'resolved', digest: undefined };
	try {
		const key = revisionSnapshotKey(args.directory, args.prHeadSha);
		let snapshot = args.revisionSnapshots.get(key);
		if (snapshot === undefined) {
			snapshot = _internals.resolvePrWorkflowRevisionDigestAsync(
				args.directory,
				args.prHeadSha,
			);
			const pending = snapshot;
			pending.catch(() => {
				if (args.revisionSnapshots.get(key) === pending) {
					args.revisionSnapshots.delete(key);
				}
			});
			args.revisionSnapshots.set(key, pending);
		}
		const shared = snapshot;
		const digest =
			(await withCollectionDeadline(
				() => shared,
				args.deadline,
				`revision digest for lane "${args.laneLabel}"`,
				args.hostTimeouts,
				args.budgetMs,
			)) ?? undefined;
		return { status: 'resolved', digest };
	} catch {
		return { status: 'unavailable' };
	}
}

/**
 * Issue #3312/#3313 (AC28/AC29): settle a receipt-bearing discovery lane
 * DIRECTLY from its exactly-once structured receipt, inside `collectOnce`.
 *
 * Runs the #2865 exact-coverage validation with the expected identity triple
 * from `resolveCollectExpectedWorkflowIdentity` (without it the validator
 * rejects every receipt — the #2585 trap). Only an ACCEPTED validation that
 * lands its transition is terminal for this record's pass (returns true); a
 * validator 'absent' status (non-base/micro mode), a validation failure, a
 * degraded artifact store, or a transition that does not land returns false so
 * `collectOnce` falls through to its ordinary idle/empty-text logic (feedback
 * F1/F8 — a declined settle must not suppress the ordinary path, and a settle
 * write that does not land must be diagnosable, not silent). An accepted
 * receipt stores its serialized form through the lane-output store and settles
 * with a CREDITABLE result — text/chars/truncated/digest/outputRef mirroring
 * `prepareLaneOutput`'s field names — so `recordsPassingBatchIntegrity`
 * accepts the record and the structured-receipt credit branch can credit the
 * dimension instead of wedging the lane as an uncreditable contract error.
 */
async function settleCollectedLaneFromReceipt(args: {
	directory: string;
	record: BackgroundDelegationRecord;
	deadline: number;
	hostTimeouts: Set<string>;
	revisionSnapshots: Map<string, Promise<string | null>>;
	revisionDigestBudgetMs: number;
	settleFailureLogs: LaneDiagnostics;
}): Promise<boolean> {
	const { directory, record } = args;
	const laneLabel = record.laneId ?? record.correlationId;
	if (
		record.mode !== 'swarm-pr-review:base' &&
		record.mode !== 'swarm-pr-review:micro' &&
		record.mode !== 'swarm-pr-review:council'
	) {
		return false;
	}
	const digestResolution = await resolveCollectLaneRevisionDigest({
		directory,
		prHeadSha: record.workspace?.prHeadSha,
		laneLabel,
		deadline: args.deadline,
		hostTimeouts: args.hostTimeouts,
		revisionSnapshots: args.revisionSnapshots,
		budgetMs: args.revisionDigestBudgetMs,
	});
	if (digestResolution.status === 'unavailable') return false;
	// Fail-open identity read, mirroring settleCollectedLane: an unreadable gate
	// leaves the triple undefined and the validator keeps its explicit
	// missing-identity rejection instead of guessing.
	let collectExpectedIdentity:
		| ReturnType<typeof resolveCollectExpectedWorkflowIdentity>
		| undefined;
	if (record.parentSessionId?.trim()) {
		try {
			const parentState =
				await readPrWorkflowGateStateFromDisk<PrReviewCollectParentGateState>(
					directory,
					record.parentSessionId.trim(),
				);
			collectExpectedIdentity = resolveCollectExpectedWorkflowIdentity(
				record,
				parentState,
			);
		} catch {
			collectExpectedIdentity = undefined;
		}
	}
	const receiptExpected: Parameters<
		typeof validatePrReviewDiscoveryLaneCompletion
	>[0]['expected'] = {
		mode: record.mode,
		workflowLane: record.workflowLane ?? '',
		ownedWorkflowLanes: record.ownedWorkflowLanes,
		prHeadSha: record.workspace?.prHeadSha ?? '',
		gitHead: record.workspace?.gitHead ?? '',
		revisionDigest: digestResolution.digest ?? '',
		reviewScope: record.workspace?.scope ?? undefined,
		...(collectExpectedIdentity ?? {}),
	};
	const receiptProspectiveResult: BackgroundDelegationResult = {
		// Base fallback mirrors the publish path's ordinary result shape so the
		// required chars/truncated/digest fields exist even for a bare record.
		...(record.result ?? {
			chars: 0,
			truncated: false,
			digest: digestText(''),
		}),
	};
	const structuredCoverage = _internals.validateExactStructuredReceiptCoverage({
		record,
		result: receiptProspectiveResult,
		artifact: null,
		expected: receiptExpected,
	});
	if (structuredCoverage.status !== 'accepted') return false;
	// Feedback F1: an accepted receipt must settle CREDITABLE — serialize the
	// validated receipt and store it through the lane-output store exactly like
	// persistLaneRejectionDetail does (same identity fields, source
	// 'collect_lane_results'), then build the settled result mirroring the
	// ordinary prepareLaneOutput result field names (text preview / chars /
	// truncated / digest / outputRef) so the analyzeLaneRecordResultIntegrity
	// chain (chars > 0, digest, outputRef) accepts it and the gate's
	// structured-receipt credit branch credits the dimension.
	const receipt = structuredCoverage.receipt;
	const receiptText = JSON.stringify(receipt, null, 2);
	const stored = storeLaneOutput(directory, {
		batchId: record.batchId ?? record.callID,
		laneId: record.laneId ?? record.correlationId,
		agent: record.swarmPrefixedAgent,
		role: record.normalizedAgent,
		sessionId: record.subagentSessionId,
		parentSessionId: record.parentSessionId,
		mode: record.mode,
		workflowLane: record.workflowLane,
		prHeadSha: record.workspace?.prHeadSha ?? undefined,
		gitHead: record.workspace?.gitHead ?? undefined,
		revisionDigest: digestResolution.digest ?? undefined,
		scope: record.workspace?.scope ?? undefined,
		source: 'collect_lane_results',
		text: receiptText,
	});
	if (!stored.ref || stored.degraded) {
		// Fail-closed: without a retrievable artifact the result would not be
		// creditable. Keep the lane pending for a later pass and say why.
		addLaneDiagnostic(
			args.settleFailureLogs,
			laneLabel,
			`receipt settle deferred for lane "${laneLabel}"; lane-output store degraded (${stored.error ?? 'no artifact ref'}); lane left open for retry`,
		);
		return false;
	}
	const preview = buildLaneOutputPreview({
		text: receiptText,
		ref: stored.ref,
		degraded: stored.degraded,
		maxChars: MAX_LANE_OUTPUT_CHARS,
	});
	const settledResult: BackgroundDelegationResult = {
		text: preview.output,
		chars: stored.chars,
		truncated: preview.output_truncated,
		digest: stored.digest,
		outputRef: stored.ref,
		prReviewResultReceipt: receipt,
	};
	const settled = await appendDelegationTransition(
		directory,
		record.correlationId,
		{
			status: 'completed',
			result: settledResult,
			expectedCurrentStatuses: ['pending', 'running'],
			terminalResult: buildTypedDelegationTerminal(
				record,
				'completed',
				settledResult,
				_internals.now(),
			),
		},
	);
	if (!settled) {
		// Feedback F8: a null return means the typed transition did not land
		// (record absent, status raced past the expected set, or the store
		// rejected the write). Dropping it silently would leave the lane pending
		// with no trace of why the receipt settle never took.
		addLaneDiagnostic(
			args.settleFailureLogs,
			laneLabel,
			`receipt settle write did not land for lane "${laneLabel}"; lane left open`,
		);
		return false;
	}
	return true;
}

/**
 * Issue #3313 (AC36): the offending row id for a rejection summary.
 *
 * The verdict row contract renders its failure `actual` as a JSON envelope
 * whose `unexpectedIds` / `invalidOrMissingIds` members name the exact rows
 * that broke the contract; the discovery row diagnostics name their offending
 * row by line number instead. Both live inside the bounded failure strings —
 * extract, never guess, and degrade to an explicit sentinel when neither shape
 * is recoverable (including a bounded envelope truncated past its members).
 */
const LANE_REJECTION_ROW_UNIDENTIFIED = '(unidentified)';

function extractLaneRejectionRowId(failure: {
	predicate: string;
	expected: string;
	actual: string;
}): string {
	try {
		const parsed = JSON.parse(failure.actual) as {
			unexpectedIds?: unknown;
			invalidOrMissingIds?: unknown;
		};
		const candidate = [
			...(Array.isArray(parsed.unexpectedIds) ? parsed.unexpectedIds : []),
			...(Array.isArray(parsed.invalidOrMissingIds)
				? parsed.invalidOrMissingIds
				: []),
		].find((id) => typeof id === 'string' && id.trim().length > 0);
		if (typeof candidate === 'string') return candidate;
	} catch {
		// Not a parseable JSON envelope: fall through to the raw-string scan.
	}
	// Feedback F5: the failure `actual` is BOUNDED, so a wide envelope can be
	// truncated past the point JSON.parse recovers it. The first offending id
	// is still recoverable from the RAW string whenever the truncation cut it
	// inside one of the id arrays — regex-scan the original (possibly
	// truncated) text before degrading to the sentinel.
	// Priority mirrors the JSON.parse branch (unexpectedIds first, then
	// invalidOrMissingIds); envelope key order would otherwise surface
	// invalidOrMissingIds first.
	const strayId = /"unexpectedIds":\s*\[\s*"([^"]+)"/.exec(failure.actual);
	if (strayId) return strayId[1]!;
	const missingId = /"invalidOrMissingIds":\s*\[\s*"([^"]+)"/.exec(
		failure.actual,
	);
	if (missingId) return missingId[1]!;
	const discoveryRow = /\brow (\d+)\b/.exec(failure.actual);
	if (discoveryRow) return discoveryRow[1]!;
	return LANE_REJECTION_ROW_UNIDENTIFIED;
}

/**
 * Issue #3313 (AC37): persist the COMPLETE untruncated rejection detail as a
 * SECOND lane-output artifact for this exact lane — same store, same ref
 * format, same `retrieve_lane_output` read path as the lane transcript — so
 * the 1_024-char error slice never has to carry the whole diagnosis.
 */
function persistLaneRejectionDetail(
	directory: string,
	record: BackgroundDelegationRecord,
	fullDetail: string,
): string | undefined {
	const stored = storeLaneOutput(directory, {
		batchId: record.batchId ?? record.callID,
		laneId: record.laneId ?? record.correlationId,
		agent: record.swarmPrefixedAgent,
		role: record.normalizedAgent,
		sessionId: record.subagentSessionId,
		parentSessionId: record.parentSessionId,
		mode: record.mode,
		workflowLane: record.workflowLane,
		prHeadSha: record.workspace?.prHeadSha ?? undefined,
		gitHead: record.workspace?.gitHead ?? undefined,
		scope: record.workspace?.scope ?? undefined,
		source: 'collect_lane_results',
		text: fullDetail,
	});
	return stored.ref;
}

/**
 * Issue #3313 (AC36/AC37): compose a lane-contract rejection error and its
 * durable detail artifact.
 *
 * The summary leads with the error code, the offending row id, and the
 * violated predicate — with maximal schema-legal batch/lane ids the old
 * header-first composition exhausted the first 200 characters before the
 * discriminating content appeared. The complete detail (summary header, lane
 * identity, the bounded expected/actual render, and any site tail) is stored
 * via {@link persistLaneRejectionDetail} and its ref is cited in the sliced
 * error; the bounded rendered detail rides inline after the citation so
 * short-form consumers keep the predicate evidence, exactly as before.
 */
function composeLaneRejectionError(args: {
	directory: string;
	record: BackgroundDelegationRecord;
	errorCode: string;
	/** The validation failure; omit when the site has none (thrown-cause catch). */
	failure?: PrReviewLaneValidationFailure;
	/** Bounded inline detail for sites without a failure object (the thrown cause). */
	inlineDetail?: string;
	/** Site tail appended to both the artifact detail and the inline slice. */
	detailTail?: string;
}): string {
	// #3710: the inline detail is raw error text (formatError output); the
	// persisted lane-rejection artifact and the returned terminal error both
	// derive from it, so redact once at entry — downstream of every classifier
	// and discriminator read of the formatted string at the callers.
	const inlineDetail = args.inlineDetail
		? sanitizeFailureEvidenceDisplay(args.inlineDetail)
		: undefined;
	const rowId = args.failure
		? extractLaneRejectionRowId(args.failure)
		: LANE_REJECTION_ROW_UNIDENTIFIED;
	const predicate = args.failure
		? args.failure.predicate
		: LANE_REJECTION_ROW_UNIDENTIFIED;
	const header = `${args.errorCode}: row=${rowId} predicate=${predicate}`;
	const identity = `; batch=${args.record.batchId ?? '(missing)'} lane=${args.record.laneId ?? '(missing)'} workflow_lane=${args.record.workflowLane ?? '(missing)'}`;
	const renderedDetail = args.failure
		? formatPrReviewLaneValidationFailure(args.failure)
		: (inlineDetail ?? '');
	const tail = args.detailTail ? `; ${args.detailTail}` : '';
	const artifactRef = persistLaneRejectionDetail(
		args.directory,
		args.record,
		`${header}${identity}\n${renderedDetail}${inlineDetail ? `\n${inlineDetail}` : ''}${tail}`,
	);
	return `${header}${identity}; detail in artifact ${artifactRef ?? '(unavailable)'}; ${renderedDetail}${tail}`.slice(
		0,
		1_024,
	);
}

async function settleCollectedLane(args: {
	directory: string;
	record: BackgroundDelegationRecord;
	transcript: ReturnType<typeof extractAssistantTranscript>;
	deadline: number;
	hostTimeouts: Set<string>;
	revisionDigestBudgetMs: number;
	receiptAppendFailureLogs: Set<string>;
	revisionSnapshots: Map<string, Promise<string | null>>;
	settleFailureLogs: LaneDiagnostics;
}): Promise<void> {
	const {
		directory,
		record,
		transcript,
		deadline,
		hostTimeouts,
		receiptAppendFailureLogs,
		revisionSnapshots,
		settleFailureLogs,
	} = args;
	const laneLabel = record.laneId ?? record.correlationId;
	let collectedRevisionDigest: string | undefined;
	const prHeadSha = record.workspace?.prHeadSha;
	if (prHeadSha && (transcript.text || !record.prReviewBudgetExhausted)) {
		try {
			// Issue #2381: resolve at most once per (project root, PR head) for this
			// invocation. The map holds the RAW promise; the per-lane deadline wraps
			// the AWAIT of that shared promise, so a lane with no remaining budget
			// degrades only itself instead of binding its starved budget to every
			// other lane's view of the digest.
			const key = revisionSnapshotKey(directory, prHeadSha);
			let snapshot = revisionSnapshots.get(key);
			if (snapshot === undefined) {
				snapshot = _internals.resolvePrWorkflowRevisionDigestAsync(
					directory,
					prHeadSha,
				);
				const pending = snapshot;
				// Two jobs, both required:
				//  1. Never let this surface as an unhandled rejection — a lane whose
				//     own budget expires stops awaiting, so nothing else may be
				//     attached by then.
				//  2. EVICT a rejected snapshot. Eviction runs before the awaiting
				//     lanes' own catch handlers, so within one pass a later lane on
				//     the same head may start a fresh resolution — at worst one host
				//     call per lane for a head that is failing outright. That is
				//     INTENTIONAL: retrying is the entire point of evicting, each
				//     lane now carries its own digest reserve, and the retry is
				//     bounded by the lane count and writes nothing.
				//     The map outlives a single poll
				//     iteration (it is invocation-scoped so that `wait: true` does not
				//     re-resolve the digest on every poll), so caching a REJECTION
				//     would make one transient `git` failure terminal for the whole
				//     invocation: every later poll would re-await the same rejected
				//     promise and the lane would stay pending until the caller's
				//     budget ran out. Memoize successes, retry failures.
				pending.catch(() => {
					if (revisionSnapshots.get(key) === pending) {
						revisionSnapshots.delete(key);
					}
				});
				revisionSnapshots.set(key, pending);
			}
			const shared = snapshot;
			// EVERY digest-needing lane awaits under its OWN budget, whether it
			// started the resolution or is reusing one already in flight. That is
			// what keeps a slow resolution from becoming an unbounded wait for the
			// lanes that merely joined it: each lane fails on its own clock and is
			// left pending with its own diagnostic. `collectOnce` correspondingly
			// prices one digest call for every such lane.
			collectedRevisionDigest =
				(await withCollectionDeadline(
					() => shared,
					deadline,
					`revision digest for lane "${laneLabel}"`,
					hostTimeouts,
					args.revisionDigestBudgetMs,
				)) ?? undefined;
		} catch (error) {
			// Issue #2381: without a bounded, current digest the durable artifact
			// cannot be correlated safely, so the lane stays PENDING and is retried
			// on a later collection — snapshot failure is never converted into a
			// child failure. This previously returned silently, so an operator saw a
			// lane sit pending with no stated reason. Report it through the existing
			// settle-diagnostic channel, which surfaces in `result.errors`.
			addLaneDiagnostic(
				settleFailureLogs,
				laneLabel,
				`revision snapshot unavailable for lane "${laneLabel}"; lane left pending: ${safeDiagnosticCause(
					error,
				)}`,
			);
			return;
		}
	}
	// Issue #2381: the digest resolved (or was not needed), so this lane is
	// proceeding to settle. Retire any diagnostic an earlier poll recorded for
	// it — otherwise a lane that failed its digest once and succeeded on the next
	// poll would keep reporting "lane left pending" on a collection that actually
	// completed. Diagnostics describe CURRENT state, not history.
	clearLaneDiagnostics(settleFailureLogs, laneLabel);
	const output = prepareLaneOutput({
		directory,
		batchId: record.batchId ?? record.callID,
		laneId: record.laneId ?? record.correlationId,
		agent: record.swarmPrefixedAgent,
		role: record.normalizedAgent,
		sessionId: record.subagentSessionId,
		parentSessionId: record.parentSessionId,
		mode: record.mode,
		workflowLane: record.workflowLane,
		prHeadSha: record.workspace?.prHeadSha ?? undefined,
		gitHead: record.workspace?.gitHead ?? undefined,
		revisionDigest: collectedRevisionDigest,
		scope: record.workspace?.scope ?? undefined,
		source: 'collect_lane_results',
		text: transcript.text,
		messageCount: transcript.messageCount,
		transcriptIncomplete: transcript.transcriptIncomplete,
	});
	let prospectiveResult: BackgroundDelegationResult = {
		text: output.output,
		chars: output.output_chars,
		truncated: output.output_truncated,
		digest: output.output_digest,
		...(transcript.text && output.output_ref
			? { outputRef: output.output_ref }
			: {}),
		outputPreviewChars: output.output.length,
		...(output.output_degraded !== undefined
			? { outputDegraded: output.output_degraded }
			: {}),
		...(output.output_artifact_error
			? { outputArtifactError: output.output_artifact_error }
			: {}),
		...(output.transcript_incomplete !== undefined
			? { transcriptIncomplete: output.transcript_incomplete }
			: {}),
		messageCount: transcript.messageCount,
		...(record.result?.prReviewResultReceipt
			? { prReviewResultReceipt: record.result.prReviewResultReceipt }
			: {}),
	};
	let terminalStatus: 'completed' | 'error' = 'completed';
	if (record.prReviewBudgetExhausted) {
		terminalStatus = 'error';
		prospectiveResult.error = PR_REVIEW_BUDGET_EXHAUSTED;
		prospectiveResult.workflowLaneFailureClass = 'contract';
	} else if (
		record.mode === 'swarm-pr-review:base' ||
		record.mode === 'swarm-pr-review:micro' ||
		record.mode === 'swarm-pr-review:council'
	) {
		const artifact = output.output_ref
			? (readLaneOutput(directory, output.output_ref)?.artifact ?? null)
			: null;
		// Issue #2585 live-proof fix: supply the live workflow identity triple
		// (see resolveCollectExpectedWorkflowIdentity) so an exact child-bound
		// structured receipt can actually settle. Bounded, fail-open read: an
		// unreadable gate leaves the identity undefined and the validator keeps
		// its explicit missing-identity rejection instead of guessing.
		let collectExpectedIdentity:
			| ReturnType<typeof resolveCollectExpectedWorkflowIdentity>
			| undefined;
		if (record.parentSessionId?.trim()) {
			try {
				const parentState =
					await readPrWorkflowGateStateFromDisk<PrReviewCollectParentGateState>(
						directory,
						record.parentSessionId.trim(),
					);
				collectExpectedIdentity = resolveCollectExpectedWorkflowIdentity(
					record,
					parentState,
				);
			} catch {
				collectExpectedIdentity = undefined;
			}
		}
		const expectedValidation: Parameters<
			typeof validatePrReviewDiscoveryLaneCompletion
		>[0]['expected'] = {
			mode: record.mode,
			workflowLane: record.workflowLane ?? '',
			ownedWorkflowLanes: record.ownedWorkflowLanes,
			prHeadSha: record.workspace?.prHeadSha ?? '',
			gitHead: record.workspace?.gitHead ?? '',
			revisionDigest: collectedRevisionDigest ?? '',
			reviewScope: record.workspace?.scope ?? undefined,
			...(collectExpectedIdentity ?? {}),
		};
		let validation = validatePrReviewDiscoveryLaneCompletion({
			record,
			result: prospectiveResult,
			artifact,
			expected: expectedValidation,
		});
		if (!validation.ok && !prospectiveResult.prReviewResultReceipt) {
			// Issue #2865: the validation above decided from this collect pass's
			// entry-time record snapshot (findByBatchIdDetailed at invocation
			// start / the previous poll). The child's exactly-once receipt
			// publish can land in the window between that snapshot and this
			// settle, so a lane that genuinely settled would otherwise be
			// terminally failed with "missing structured receipt" while the
			// durable record — which the terminal claim itself re-reads under
			// lock — already holds its receipt. Re-read the lane's record once
			// and re-validate when a receipt has appeared. An `uncertain` read
			// changes nothing: settle on the stale verdict, as before.
			const freshRead = findByCorrelationIdDetailed(
				directory,
				record.correlationId,
			);
			const freshReceipt =
				freshRead.status === 'ok'
					? (freshRead.value?.result?.prReviewResultReceipt ??
						freshRead.value?.terminalResult?.result.prReviewResultReceipt)
					: undefined;
			if (freshReceipt) {
				prospectiveResult = {
					...prospectiveResult,
					prReviewResultReceipt: freshReceipt,
				};
				validation = validatePrReviewDiscoveryLaneCompletion({
					record,
					result: prospectiveResult,
					artifact,
					expected: expectedValidation,
				});
			}
		}
		if (validation.ok && validation.salvaged?.length) {
			// Persist the repair on the durable ledger: a salvaged lane is
			// accepted, so nothing downstream would otherwise record that its
			// artifact needed fixing.
			prospectiveResult.salvagedWorkflowLanes = [...validation.salvaged];
			if (validation.recoveries?.length) {
				prospectiveResult.salvagedWorkflowLaneRecoveries = [
					...validation.recoveries,
				];
			}
		}
		if (!validation.ok) {
			// Unknown status reaches settlement only when the transcript itself has
			// terminal assistant proof. That proof is sufficient to persist a
			// deterministic contract failure instead of leaving the lane pending.
			terminalStatus = 'error';
			prospectiveResult.workflowLaneFailureClass = 'contract';
			const family =
				record.mode === 'swarm-pr-review:base' ? 'base_explorer' : 'micro_lane';
			// Issue #3313 (AC36/AC37): summary-first composition — the offending
			// discovery row id and violated predicate lead the sliced error, and
			// the complete detail (including the expected row templates) lives in
			// the lane's durable rejection artifact.
			prospectiveResult.error = composeLaneRejectionError({
				directory,
				record,
				errorCode: 'PR_REVIEW_DISCOVERY_CONTRACT_INVALID',
				failure: validation.failure,
				detailTail: `expected candidate row: ${CANDIDATE_HEADERS[family]}; expected clean row: ${CLEAN_TEMPLATES[family]}`,
			});
		}
	}
	const isPrReviewVerdictLane =
		record.mode === 'swarm-pr-review:reviewer' ||
		record.mode === 'swarm-pr-review:critic';
	if (
		(isPrReviewVerdictLane ||
			record.mode === 'swarm-pr-feedback:verification' ||
			record.mode === 'swarm-pr-feedback:stage-b-reviewer' ||
			record.mode === 'swarm-pr-feedback:stage-b-test' ||
			record.mode === 'swarm-pr-feedback:closeout-reviewer' ||
			record.mode === 'swarm-pr-feedback:closeout-critic') &&
		(isPrReviewVerdictLane ||
			prospectiveResult.truncated === true ||
			prospectiveResult.transcriptIncomplete === true)
	) {
		const artifact = output.output_ref
			? (readLaneOutput(directory, output.output_ref)?.artifact ?? null)
			: null;
		const transportValidationOperation = `transport recovery validation for lane "${record.laneId ?? record.correlationId}"`;
		const transportValidationDeadlineDiagnosticPrefix = `${transportValidationOperation} exceeded the remaining collect_lane_results budget (`;
		let validation:
			| Awaited<ReturnType<typeof validatePrWorkflowTransportRecovery>>
			| undefined;
		try {
			validation = await withCollectionDeadline(
				() =>
					_internals.validatePrWorkflowTransportRecovery({
						directory,
						record,
						result: prospectiveResult,
						artifact,
						revisionDigest: collectedRevisionDigest ?? '',
					}),
				deadline,
				transportValidationOperation,
				hostTimeouts,
			);
		} catch (error) {
			if (
				formatError(error).startsWith(
					transportValidationDeadlineDiagnosticPrefix,
				)
			) {
				return;
			}
			terminalStatus = 'error';
			// Issue #3313 (AC36/AC37): summary-first composition; the thrown cause
			// (the site's discriminating content — no failure object exists for a
			// crashed validation) rides inline after the artifact citation.
			prospectiveResult.error = composeLaneRejectionError({
				directory,
				record,
				errorCode: 'PR_WORKFLOW_CONTRACT_INVALID',
				inlineDetail: formatError(error),
			});
			// Issue #3311: a verdict lane whose transport-validation step threw
			// carries its own typed class so widened N-of-M admission can settle
			// it once the retry budget is exhausted. PR-feedback modes sharing
			// this catch keep their classless terminal (AC3 floor).
			// Issue #3397 (RC-03): a lane the HOST aborted must stay unclassed
			// even when it produced partial text — an aborted transcript's
			// contract failure cannot authenticate as typed-dead evidence
			// (AC26: aborted terminals never typed; classless records block
			// N-of-M admission by design, verdict-settlement.ts rejects
			// classless owners before the budget arm).
			if (
				isPrReviewVerdictLane &&
				transcript.terminalError?.kind !== 'aborted'
			) {
				prospectiveResult.workflowLaneFailureClass = 'verdict_contract';
			}
			await settleDelegationTerminal(
				directory,
				record,
				{ status: terminalStatus, result: prospectiveResult },
				{},
				_internals.now(),
			);
			return;
		}
		if (validation.receipt) {
			// Issue #2906: thread the batch's stamped presentation order into
			// the receipt footer. Fail-open — without readable gate state (or a
			// batchless record) the footer simply omits the field; the per-batch
			// coherence record remains the authoritative per-pass receipt.
			let receiptPresentationOrder: 'A' | 'B' | undefined;
			try {
				const gateStateForReceipt = record.batchId
					? await readPrWorkflowGateState(directory, record.parentSessionId)
					: null;
				receiptPresentationOrder =
					gateStateForReceipt?.prReviewBatchCoherence?.[record.batchId ?? '']
						?.presentationOrder;
			} catch {
				receiptPresentationOrder = undefined;
			}
			const resultWithReceipt = appendPrReviewCollectionReceipt(
				record,
				prospectiveResult,
				validation.receipt,
				receiptPresentationOrder,
			);
			// Never publish a reviewer/critic terminal status without its exact retry
			// receipt. A later poll can repeat this deterministic in-memory step.
			if (!resultWithReceipt) {
				if (
					consumePrReviewReceiptAppendFailureLog(
						receiptAppendFailureLogs,
						record.parentSessionId,
						record.correlationId,
					)
				) {
					logger.log(
						`[dispatch-lanes] withheld PR-review terminal result without receipt: correlation=${record.correlationId} batch=${record.batchId ?? '(missing)'} lane=${record.laneId ?? '(missing)'}`,
					);
				}
				return;
			}
			prospectiveResult = resultWithReceipt;
		}
		if (!validation.ok) {
			// See the terminal-proof gate in collectOnce: status unavailability must
			// not suppress a conclusive, lane-atomic rejected receipt.
			terminalStatus = 'error';
			const errorCode =
				validation.failure?.predicate === 'reviewer.verdict_rows' ||
				validation.failure?.predicate === 'critic.verdict_rows'
					? 'PR_REVIEW_VERDICT_CONTRACT_INVALID'
					: 'PR_WORKFLOW_CONTRACT_INVALID';
			// Issue #3313 (AC36/AC37): summary-first composition — the offending
			// verdict row id and violated predicate lead the sliced error (with
			// maximal schema-legal ids the old header-first order exhausted the
			// first 200 chars before the row id appeared), and the complete
			// expected/actual render lives in the lane's rejection artifact.
			prospectiveResult.error = composeLaneRejectionError({
				directory,
				record,
				errorCode,
				failure: validation.failure,
				...(validation.failure ? {} : { inlineDetail: validation.reason }),
			});
			// Issue #3311: EVERY failed validation of a verdict lane (whatever the
			// predicate — verdict-row contract, transcript_incomplete, or any
			// other) carries the typed class, so a persistently failing
			// reviewer/critic lane can settle through N-of-M admission once the
			// retry budget is exhausted instead of wedging the run. Scoped to
			// swarm-pr-review:reviewer|critic only; PR-feedback modes keep their
			// classless terminal (AC3 floor).
			// Issue #3397 (RC-03): EXCEPT a lane the host aborted after partial
			// text — the abort branch above requires !transcript.text, so a
			// partial-text abort reaches this stamp, and an aborted transcript's
			// failure is not authentic typed-dead evidence (AC26). Unclassed
			// keeps blocking N-of-M admission by design (verdict-settlement.ts
			// rejects classless owners before the budget arm).
			if (
				isPrReviewVerdictLane &&
				transcript.terminalError?.kind !== 'aborted'
			) {
				prospectiveResult.workflowLaneFailureClass = 'verdict_contract';
			}
		} else if (validation.recoveries?.length) {
			const workflowLane = record.workflowLane?.trim();
			if (workflowLane) {
				prospectiveResult.salvagedWorkflowLanes = [workflowLane];
			}
			prospectiveResult.salvagedWorkflowLaneRecoveries = [
				...(prospectiveResult.salvagedWorkflowLaneRecoveries ?? []),
				...validation.recoveries,
			];
		}
	}
	// Issue #2045: the normal settle routes through the shared exactly-once
	// terminal claim (Task parity) with the full observation bundle — the lane
	// transcript feeds knowledge ACK/verdict reconciliation, and the claimed
	// record emits the cost + trajectory observations the Task path produces
	// through its tool.execute hooks.
	const settleOutcome = await settleDelegationTerminal(
		directory,
		record,
		{ status: terminalStatus, result: prospectiveResult },
		{
			transcript: transcript.text,
			startedAt: record.createdAt,
			model: laneConfiguredModel(record),
		},
		_internals.now(),
	);
	// Issue #2865 review (PRR-004): a refused stale-decision claim surfaces as
	// `not_open` (the record is still open), which previously ended this pass
	// silently — the receipt-bearing lane would sit pending with no stated
	// reason until the next pass settled it. Diagnostics describe CURRENT
	// state and are cleared when a later pass settles the lane, so this stays
	// bounded and accurate for any claim that did not land.
	if (settleOutcome.kind === 'not_open') {
		addLaneDiagnostic(
			settleFailureLogs,
			laneLabel,
			`terminal settle claim did not land for lane "${laneLabel}"; record still open — left for the next collection pass`,
		);
	}
}

/**
 * Configured model for a lane's cost attribution — resolved from the swarm
 * agent map exactly as the dispatch path resolves it (prefixed agent → role →
 * model). Model-only: lane transcripts carry no usage evidence, so the cost
 * projection stays honestly `missing_cost` rather than pricing a zero.
 */
function laneConfiguredModel(
	record: Pick<
		BackgroundDelegationRecord,
		'swarmPrefixedAgent' | 'normalizedAgent'
	>,
): string | undefined {
	const prefixed = record.swarmPrefixedAgent;
	const { role: baseRole, swarmID } = deriveSwarmIdentity(prefixed);
	return getSwarmAgents(swarmID)?.[baseRole]?.model;
}

// Issue #2381: the PR-review wait-deadline terminalizer and its entire helper
// cluster were deleted here. A collection wait budget is an OBSERVER deadline;
// its expiry says nothing about the child and must never write a terminal
// transition. The 30-minute presumed-stale sweep (src/hooks/pr-workflow-gate.ts,
// PR_WORKFLOW_STALE_LANE_TIMEOUT_MS, issue #2251) remains the only terminal
// backstop for an active PR-review lane.
//
// Known consequence: the `'deadline'` failure class is gone — its last
// producer was deleted in #2381, and the union member itself was removed in
// #2615. Presumed-stale flips carry a typed `liveness` result since #2615 on
// every path — the Task-side sweep writes status+result directly under the
// store lock, and this file's collect-path sweep stamps both the idle-host
// stale flip and the unobservable-host settle — so the partial-base-coverage
// admission gate sees them: the claim-settled shapes (cancel, unobservable
// host) through their claimed `terminalResult`, and the claim-less stale
// flips through the gate's class-carrying `record.result` admission fallback
// (`latestTypedFailureForBaseDimension`, src/pr-review/completion.ts). The
// `'contract'` and `'resource'` producers that classify a lane on the CHILD's own
// evidence are unaffected (`settleCollectedLane`, `appendAsyncLaneLaunchError`),
// and normal six-of-six completion is unaffected. Note the removed no-client
// branch also used to stamp `'resource'` from observer transport failure; that
// classification is intentionally gone too, since an observer's broken transport
// is not evidence about the child. Terminal N-of-6 completion is issue #2383
// (PR 3 of the #2380 program); this PR deliberately does not pre-empt it.
function consumePrReviewReceiptAppendFailureLog(
	loggedFailures: Set<string>,
	parentSessionId: string,
	correlationId: string,
): boolean {
	const key = `${parentSessionId}\u0000${correlationId}`;
	if (loggedFailures.has(key)) return false;
	loggedFailures.add(key);
	return true;
}

/**
 * Issue #2473: thrown when the host RESPONDED to a prompt/promptAsync LAUNCH
 * call without an accept payload — the SDK `result.error` rejection envelope
 * (async site) or any response lacking `result.data` (sync site, which reads
 * `result.error` for the message when present). The server responded, so the
 * prompt was provably never accepted. Transport-level throws
 * (ECONNRESET/ETIMEDOUT/broken pipe — no server response) and withTimeout
 * deadlines stay plain Errors: acceptance is unknowable there, so the launch
 * classify callbacks must treat them as permanent (single-shot) instead of
 * failover-eligible. Extends Error with the byte-identical message (#2349):
 * the distinction rides on the class, never on the message text.
 */
class LanePromptLaunchRejectionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'LanePromptLaunchRejectionError';
	}
}

function scheduleAsyncLanePrompt(args: {
	session: SessionOps;
	directory: string;
	sessionId: string;
	lane: DispatchLaneSpec;
	timeoutMs: number;
	mode?: string;
	structuredAdapter?: PrReviewStructuredPromptAdapter;
}): void {
	queueMicrotask(() => {
		void startAsyncLanePrompt(args).catch(async (error) => {
			const message = formatError(error);
			await appendAsyncLaneLaunchError(
				args.directory,
				args.session,
				args.sessionId,
				message,
			);
		});
	});
}

async function startAsyncLanePrompt(args: {
	session: SessionOps;
	directory: string;
	sessionId: string;
	lane: DispatchLaneSpec;
	timeoutMs: number;
	mode?: string;
	structuredAdapter?: PrReviewStructuredPromptAdapter;
}): Promise<void> {
	if (
		args.structuredAdapter &&
		(args.mode === 'swarm-pr-review:base' ||
			args.mode === 'swarm-pr-review:micro')
	) {
		try {
			await withTimeout(
				args.structuredAdapter.promptJsonSchema({
					sessionId: args.sessionId,
					agent: args.lane.agent,
					schema: z.toJSONSchema(PrReviewLaneResultEnvelopeSchema),
					parts: [{ type: 'text', text: args.lane.prompt }],
				}),
				args.timeoutMs,
				`Lane "${args.lane.id}" structured PR-review launch timed out after ${args.timeoutMs}ms`,
			);
			return;
		} catch (error) {
			if (!(error instanceof PrReviewStructuredPromptUnsupportedError)) {
				await appendAsyncLaneLaunchError(
					args.directory,
					args.session,
					args.sessionId,
					formatError(error),
				);
				return;
			}
		}
	}
	const promptController = new AbortController();
	const { role: baseRole, swarmID } = deriveSwarmIdentity(args.lane.agent);
	const swarmAgents = getSwarmAgents(swarmID);
	// Issue #2614 defense-in-depth: when the generated-name registry proves the
	// lane agent is NOT registered (non-empty registry, no member match) and the
	// swarm agent map has no resolvable entry or model, refuse instead of
	// launching a lane the host cannot run. validateLaneAgent rejects this
	// shape first on every launchAsyncLane path; this gate protects direct
	// callers. The empty-registry (legacy/unconfigured) shape must NOT fire —
	// bare-role launches without a swarm map are the documented legacy path.
	const lanePrimaryModel = swarmAgents?.[baseRole]?.model;
	const laneFallbackModels = swarmAgents?.[baseRole]?.fallback_models ?? [];
	const registry = _internals.getGeneratedAgentNames();
	const registryProvesUnregistered =
		registry.length > 0 &&
		!registry.some(
			(name) => name.toLowerCase() === args.lane.agent.toLowerCase(),
		);
	// Issue #3617 review F-05: a PREFIXED spelling whose swarm id no
	// longer resolves (deriveSwarmIdentity fail-closed, e.g. the
	// hyphen form 'acme-prod-coder') must refuse even when the
	// DEFAULT swarm has a matching entry — base refused it because
	// its derived swarm id did not exist, and launching against the
	// default-swarm entry would run an agent name the host does not
	// have. Bare roles (baseRole === raw) keep the legacy path.
	const prefixedUnresolvable =
		baseRole !== args.lane.agent && swarmID === undefined;
	if (
		registryProvesUnregistered &&
		(prefixedUnresolvable ||
			(!swarmAgents?.[baseRole] &&
				!lanePrimaryModel &&
				laneFallbackModels.length === 0))
	) {
		await appendAsyncLaneLaunchError(
			args.directory,
			args.session,
			args.sessionId,
			`Lane "${args.lane.id}" agent "${args.lane.agent}" resolves no registered swarm agent and no model; refusing to launch a lane the host cannot run`,
		);
		return;
	}
	let promptResult: { data?: unknown; error?: unknown };
	try {
		const dispatched = await dispatchWithModelFallback({
			dispatch: async (model, context) => {
				const result = await withTimeout(
					args.session.promptAsync!({
						path: { id: args.sessionId },
						query: { directory: args.directory },
						body: {
							agent: args.lane.agent,
							...(model ? { model } : {}),
							tools: buildReadOnlyTools(args.mode),
							parts: [{ type: 'text', text: args.lane.prompt }],
						},
						signal: promptController.signal,
					}),
					context.remainingMs ?? args.timeoutMs,
					`Lane "${args.lane.id}" session.promptAsync launch timed out after ${context.remainingMs ?? args.timeoutMs}ms`,
					promptController,
				);
				if (result.error) {
					throw new LanePromptLaunchRejectionError(
						`session.promptAsync launch failed: ${formatError(result.error)}`,
					);
				}
				return result;
			},
			classify: (error) => {
				// Issue #2473: only a definitive server rejection (the host
				// returned `result.error`) proves the launch was never accepted.
				// Transport throws (ECONNRESET/ETIMEDOUT/broken pipe) and
				// withTimeout deadlines leave acceptance unknowable, so they
				// classify permanent — re-dispatching them would duplicate an
				// uncertain execution. The pre-fix `/timed out/i` special case
				// is subsumed by this default.
				if (!(error instanceof LanePromptLaunchRejectionError)) {
					return 'permanent';
				}
				return isTransientProviderError(error.message)
					? 'transient'
					: 'permanent';
			},
			maxTransientRetriesPerModel: 0,
			deadlineAtMs: _internals.now() + args.timeoutMs,
			now: _internals.now,
			scope: {
				sessionID: args.sessionId,
				invocationID: `dispatch-lanes-async:${args.lane.id}`,
				swarmID,
				role: baseRole,
			},
			primaryModel: swarmAgents?.[baseRole]?.model,
			fallbackModels: swarmAgents?.[baseRole]?.fallback_models ?? [],
		});
		promptResult = dispatched.result;
	} catch (error) {
		await appendAsyncLaneLaunchError(
			args.directory,
			args.session,
			args.sessionId,
			formatError(error),
		);
		return;
	}
	if (promptResult.error) {
		await appendAsyncLaneLaunchError(
			args.directory,
			args.session,
			args.sessionId,
			`session.promptAsync launch failed: ${formatError(promptResult.error)}`,
		);
		return;
	}
	await appendDelegationTransition(args.directory, args.sessionId, {
		status: 'running',
	});
}

async function appendAsyncLaneLaunchError(
	directory: string,
	session: SessionOps,
	sessionId: string,
	message: string,
): Promise<void> {
	const recordRead = findByCorrelationIdDetailed(directory, sessionId);
	if (recordRead.status === 'uncertain') {
		// Issue #2511 audited safe-skip: neither settle (needs the record) nor
		// the bare never-launched transition (would fabricate absence) may run.
		// Host teardown still fires; a later sweep re-derives the durable state
		// once the store is readable.
		warnDelegationReadUncertainOnce(
			`launch-error settle skipped for lane session ${sessionId}`,
			recordRead,
		);
		cleanupAsyncLaunchSession(session, sessionId);
		return;
	}
	const record = recordRead.value;
	// Issue #2615: every launch rejection is typed 'resource' — the lane never
	// started, so no transcript evidence can exist — not only PR-review lanes.
	// #3710: the terminal triple (error/chars/truncated/digest) derives from
	// ONE sanitized message with the established #2045/#2349 semantics, so all
	// four fields describe the same value; callers already consumed the raw
	// formatted string for classification before reaching this sink.
	const sanitizedMessage = sanitizeFailureEvidenceDisplay(message);
	const launchErrorResult = {
		error: sanitizedMessage.slice(0, MAX_ERROR_CHARS),
		chars: sanitizedMessage.length,
		truncated: sanitizedMessage.length > MAX_ERROR_CHARS,
		digest: digestText(sanitizedMessage),
		workflowLaneFailureClass: 'resource' as const,
	};
	if (record) {
		// Issue #2045: launch failures are terminal events on the shared
		// lifecycle — the claim gives them the same exactly-once identity as any
		// other lane terminal. No transcript observation: nothing ran.
		await settleDelegationTerminal(
			directory,
			record,
			{ status: 'error', result: launchErrorResult },
			{},
			_internals.now(),
		);
	} else {
		// Record never landed (start write failed): keep the legacy bare
		// transition so the failure is still durably visible. Issue #2700: it
		// still carries the typed terminal event (jobId unknown — null identity
		// material), so a partial-landing race that leaves a readable record
		// settles typed exactly like the in-record path above.
		await appendDelegationTransition(directory, sessionId, {
			status: 'error',
			result: launchErrorResult,
			terminalResult: buildTypedDelegationTerminal(
				{ correlationId: sessionId, jobId: null },
				'error',
				launchErrorResult,
				_internals.now(),
			),
		});
	}
	cleanupAsyncLaunchSession(session, sessionId);
}

type LaneCollectionReadiness = 'idle' | 'busy' | 'unknown';

/**
 * Issue #2971: ONE batched host-wide status probe per collection pass. The
 * host's `session.status` returns a map for EVERY session in the directory, so
 * the pre-fix per-lane round-trip was pure duplication (N lanes = N identical
 * host calls). The probe is budgeted from the remaining observer budget BEFORE
 * any transcript work, so liveness evidence can never be starved by messages
 * fetches. Returns `null` when there is no status client or the probe degraded
 * or timed out (the bounded diagnostic lands in `hostTimeouts`); callers then
 * read every lane as readiness 'unknown' — never a terminal (issue #2381).
 */
async function probeLaneStatusTypesForPass(
	session: SessionOps,
	directory: string,
	deadline: number,
	hostTimeouts: Set<string>,
): Promise<ReadonlyMap<string, string> | null> {
	if (typeof session.status !== 'function') return null;
	const remainingMs = Math.max(0, deadline - _internals.now());
	if (remainingMs === 0) return null;
	const allowedMs = Math.min(MAX_STATUS_CALL_BUDGET_MS, remainingMs);
	try {
		const status = await withCollectionDeadline(
			() => session.status!({ query: { directory } }),
			deadline,
			'session.status batched lane probe for collect pass',
			hostTimeouts,
			allowedMs,
		);
		if (status.error || !status.data) return null;
		const types = new Map<string, string>();
		for (const [sessionId, entry] of Object.entries(status.data)) {
			if (entry && typeof entry.type === 'string') {
				types.set(sessionId, entry.type);
			}
		}
		return types;
	} catch {
		return null;
	}
}

const CANCELLATION_REFUSAL_NEXT_ACTION =
	'collect_lane_results cannot cancel: issue cancel_lane_batch (confirm: true + reason) for an authorized cancellation';

/**
 * Issue #2971: typed refusal entries for a guidance-only cancel_pending
 * request — lane id, liveness evidence (or the degraded reason), and the next
 * action. Never an abort, never a settle.
 */
function collectCancellationRefusals(
	records: readonly BackgroundDelegationRecord[],
	statusTypes: ReadonlyMap<string, string> | null,
	degradedReason: string,
): CollectCancellationRefusal[] {
	const refusals: CollectCancellationRefusal[] = [];
	for (const record of records) {
		if (isTerminalDelegationStatus(record.status)) continue;
		const laneId = record.laneId ?? record.correlationId;
		if (!statusTypes) {
			refusals.push({
				lane_id: laneId,
				degraded_reason: degradedReason,
				next_action: CANCELLATION_REFUSAL_NEXT_ACTION,
			});
			continue;
		}
		const type = statusTypes.get(record.subagentSessionId);
		refusals.push({
			lane_id: laneId,
			host_status: type ?? 'unknown',
			next_action:
				type === 'busy' || type === 'retry'
					? `${CANCELLATION_REFUSAL_NEXT_ACTION}; the host reports this lane ${type} (live)`
					: CANCELLATION_REFUSAL_NEXT_ACTION,
		});
	}
	return refusals;
}

/**
 * Issue #2971: pure readiness read from a batched status map — the same
 * three-value contract as `getLaneCollectionReadiness` ('busy' covers busy and
 * retry; anything degraded/absent/unrecognized reads 'unknown').
 */
function laneReadinessFromProbeTypes(
	statusTypes: ReadonlyMap<string, string> | null,
	sessionId: string,
): LaneCollectionReadiness {
	if (!statusTypes) return 'unknown';
	const type = statusTypes.get(sessionId);
	if (type === undefined) return 'unknown';
	if (type === 'idle') return 'idle';
	if (type === 'busy' || type === 'retry') return 'busy';
	return 'unknown';
}

async function getLaneCollectionReadiness(
	session: SessionOps,
	directory: string,
	sessionId: string,
	deadline: number,
	hostTimeouts: Set<string>,
	statusBudgetMs: number,
): Promise<LaneCollectionReadiness> {
	if (typeof session.status !== 'function') return 'unknown';
	// Issue #2815: no silent statusBudgetMs <= 0 pre-check anymore. A zero
	// budget flows into `withCollectionDeadline`, which records the same
	// "... exceeded the remaining collect_lane_results budget (0ms)"
	// diagnostic the sibling messages fetch emits (and throws before invoking
	// the host call), then this function's catch returns 'unknown' — identical
	// readiness semantics, symmetric observability.
	try {
		const status = await withCollectionDeadline(
			() => session.status!({ query: { directory } }),
			deadline,
			`session.status for lane session "${sessionId}"`,
			hostTimeouts,
			statusBudgetMs,
		);
		if (status.error || !status.data) return 'unknown';
		const current = status.data[sessionId];
		if (current === undefined) return 'unknown';
		if (current.type === 'idle') return 'idle';
		if (current.type === 'busy' || current.type === 'retry') return 'busy';
		return 'unknown';
	} catch {
		return 'unknown';
	}
}

/**
 * Bounded delegation-read uncertainty log dedup (issue #2511): label+reason
 * keyed, FIFO-evicted — safe-skip sites that run inside poll loops log each
 * distinct (label, reason) once per process instead of once per iteration.
 */
const DELEGATION_READ_UNCERTAIN_LOG_LIMIT = 64;
const delegationReadUncertainLogged = new Set<string>();

function warnDelegationReadUncertainOnce(
	label: string,
	uncertain: { reason: string; attempts: number },
): void {
	const key = `${label}\0${uncertain.reason}`;
	if (delegationReadUncertainLogged.has(key)) return;
	if (
		delegationReadUncertainLogged.size >= DELEGATION_READ_UNCERTAIN_LOG_LIMIT
	) {
		const oldest = delegationReadUncertainLogged.values().next().value;
		if (oldest !== undefined) delegationReadUncertainLogged.delete(oldest);
	}
	delegationReadUncertainLogged.add(key);
	logger.warn(
		`${label}: delegation store unreadable after ${uncertain.attempts} attempts (${uncertain.reason}); skipping this pass`,
	);
}

/**
 * Issue #2615 (review finding): dedicated budget slice for the stale sweep's
 * dead-lane liveness settle, independent of the shared per-lane status budget.
 * In a busy batch (`reserveCollectionLaneCallBudgets` divides the remaining
 * deadline by the FULL record count) the shared status budget floors to zero
 * even while wall-clock budget remains — the #2609 12-lane wedge, where the
 * sweep could never ask the status question and an unobservable-host lane
 * stayed open for the whole wait window. The reserve is bounded by the
 * REMAINING deadline at sweep entry; when it is empty the deadline itself is
 * exhausted and the #2381 non-destructive observer contract applies (no
 * settle, lane left open).
 */
const SWEEP_LIVENESS_SETTLE_BUDGET_MS = 250;

async function sweepStaleAsyncLaneRecords(
	session: SessionOps,
	directory: string,
	records: BackgroundDelegationRecord[],
	staleTimeoutMs: number,
	deadline: number,
	hostTimeouts: Set<string>,
): Promise<void> {
	if (staleTimeoutMs <= 0) return;
	const now = _internals.now();
	const settleReserveMs = Math.min(
		SWEEP_LIVENESS_SETTLE_BUDGET_MS,
		Math.max(0, deadline - now),
	);
	for (const record of records) {
		const currentBeforeReadiness = getCurrentStaleSweepCandidate(
			directory,
			record,
			staleTimeoutMs,
			now,
		);
		if (!currentBeforeReadiness) continue;
		const statusBudgetMs = reserveCollectionLaneCallBudgets(
			deadline,
			records.length,
			typeof session.status === 'function',
		).statusBudgetMs;
		// Issue #2381/#2615: the unobservable-host settle below is only valid
		// when the status question was actually asked (or unaskable because the
		// host has no status client). Askability keys on the sweep's dedicated
		// settle reserve, NOT the shared per-lane status budget — busy-batch
		// lane pressure floors that budget to zero while wall-clock budget
		// remains (#2609 12-lane wedge). The question itself still prefers the
		// shared budget when it survived; the reserve funds it only when the
		// shared budget starved. When even the reserve is empty the pass proves
		// nothing about the host session — skip and leave the record open,
		// preserving the non-destructive observer contract (a wait-budget
		// expiry never terminalizes a lane).
		const statusQuestionAskable =
			typeof session.status !== 'function' ||
			(settleReserveMs > 0 && deadline - _internals.now() > 0);
		if (!statusQuestionAskable) continue;
		const readiness = await getLaneCollectionReadiness(
			session,
			directory,
			currentBeforeReadiness.subagentSessionId,
			deadline,
			hostTimeouts,
			Math.max(statusBudgetMs, settleReserveMs),
		);
		if (readiness === 'busy') continue;
		if (readiness === 'unknown') {
			// Issue #2615: an unobservable host session (absent from the status
			// map, or no status client at all) used to be retained forever as an
			// open row. Past the stale horizon with no transcript result, it is a
			// host-side abandonment — settle a typed 'liveness' terminal, never a
			// child-failure class.
			const currentUnknown = getCurrentStaleSweepCandidate(
				directory,
				record,
				staleTimeoutMs,
				now,
			);
			if (!currentUnknown) continue;
			if (currentUnknown.result) continue;
			const laneLabel = currentUnknown.laneId ?? currentUnknown.correlationId;
			const reason = currentUnknown.prReviewBudgetExhausted
				? PR_REVIEW_BUDGET_EXHAUSTED
				: `lane ${laneLabel} presumed dead: host session unobservable`;
			await settleDelegationTerminal(
				directory,
				currentUnknown,
				{
					status: 'error',
					result: {
						error: reason,
						chars: reason.length,
						truncated: false,
						digest: digestText(reason),
						workflowLaneFailureClass: 'liveness',
					},
				},
				{},
				_internals.now(),
			);
			continue;
		}
		const currentAfterReadiness = getCurrentStaleSweepCandidate(
			directory,
			record,
			staleTimeoutMs,
			now,
		);
		if (!currentAfterReadiness) continue;
		// Issue #2615: the idle-host stale flip must carry the typed 'liveness'
		// class (same bounded shape as the unobservable-host settle above, same
		// pre-existing-result merge as the Task-side sweep) so the
		// partial-base-coverage admission gate can settle a stale-swept dimension
		// through its record.result fallback instead of refusing an untyped
		// terminal. Issue #2700: the flip also writes its typed terminal event
		// (same identity rules as the claim path) so the lane is never
		// liveness-terminal without its typed result.
		const idleLaneLabel =
			currentAfterReadiness.laneId ?? currentAfterReadiness.correlationId;
		const idleStaleReason = `lane ${idleLaneLabel} presumed stale: idle host session past the stale horizon`;
		const idleLivenessResult: BackgroundDelegationResult =
			currentAfterReadiness.result
				? {
						...currentAfterReadiness.result,
						workflowLaneFailureClass: 'liveness',
					}
				: {
						error: idleStaleReason,
						chars: idleStaleReason.length,
						truncated: false,
						digest: digestText(idleStaleReason),
						workflowLaneFailureClass: 'liveness',
					};
		const idleTerminal = buildTypedDelegationTerminal(
			currentAfterReadiness,
			'stale',
			idleLivenessResult,
			_internals.now(),
		);
		await appendDelegationTransition(
			directory,
			currentAfterReadiness.correlationId,
			{
				status: 'stale',
				result: idleLivenessResult,
				expectedCurrentStatuses: ['pending', 'running', 'ingestion_error'],
				terminalResult: idleTerminal,
			},
		);
	}
}

function getCurrentStaleSweepCandidate(
	directory: string,
	record: BackgroundDelegationRecord,
	staleTimeoutMs: number,
	now: number,
): BackgroundDelegationRecord | null {
	const currentRead = findByCorrelationIdDetailed(
		directory,
		record.correlationId,
	);
	if (currentRead.status === 'uncertain') {
		// Issue #2511 audited safe-skip: staleness cannot be proven on an
		// unreadable store — skip this record this pass (the sweep re-runs on
		// every poll), never terminalize on uncertainty.
		warnDelegationReadUncertainOnce(
			`stale sweep skipped lane ${record.laneId ?? record.correlationId}`,
			currentRead,
		);
		return null;
	}
	const current = currentRead.value;
	if (!current) return null;
	if (current.subagentSessionId !== record.subagentSessionId) return null;
	if ((current.generation ?? 1) !== (record.generation ?? 1)) return null;
	if (
		current.status !== 'pending' &&
		current.status !== 'running' &&
		current.status !== 'ingestion_error'
	) {
		return null;
	}
	if (now - current.updatedAt <= staleTimeoutMs) return null;
	return current;
}

/**
 * Issue #2349: a terminal error read off the last assistant message of a lane
 * session, classified for settlement.
 *
 * `kind` derives from the SDK's discriminated `AssistantMessage.error` union and
 * is AUTHORITATIVE for the settled lane status. `category`/`retryClass` come
 * from the canonical {@link classifyProviderFailure} and are advisory
 * classification for operator legibility. The two are NOT required to agree: an
 * `APIError` whose message merely contains the word "aborted" settles as an
 * error (the SDK says `APIError`) while carrying `provider.cancelled` from the
 * text classifier. The reason string names both so the divergence is visible.
 */
interface LaneTerminalError {
	kind: 'provider' | 'aborted' | 'output_length' | 'unknown';
	/** SDK discriminator (`error.name`), bounded. */
	name: string;
	/** Sanitized + bounded provider message. */
	message: string;
	statusCode: number | undefined;
	/** `ApiError.data.isRetryable` — host-stated, not inferred. */
	hostRetryable: boolean | undefined;
	category: string;
}

/**
 * Per-field budget for the settled reason string (issue #2349).
 *
 * Downstream signature/normalization consumers bound themselves to 160 chars,
 * so the DISCRIMINATING content — category and provider message — must lead,
 * and the constant `kind`/`name` suffix must be small enough that it cannot
 * push the discriminator out of the window. Composing in the other order would
 * collapse genuinely different failures into one correlated-failure signature.
 */
const LANE_TERMINAL_REASON_MESSAGE_BUDGET = 100;

function laneTerminalErrorReason(error: LaneTerminalError): string {
	const message = error.message.slice(0, LANE_TERMINAL_REASON_MESSAGE_BUDGET);
	const status =
		error.statusCode === undefined ? '' : ` status=${error.statusCode}`;
	const retryable =
		error.hostRetryable === undefined
			? ''
			: ` host_retryable=${error.hostRetryable}`;
	// Discriminating content first (category, message), constant tail last.
	return `${error.category}: ${message} [kind=${error.kind} name=${error.name}${status}${retryable}]`;
}

/**
 * Issue #2382: bounded structured classification persisted beside the display
 * reason so the PR-review resilience circuit can trust a typed
 * provider-terminal signal without parsing display text. Category is clamped
 * to the durable schema bound; a missing category degrades to `unknown`.
 */
function terminalErrorClassFromLaneTerminalError(
	error: LaneTerminalError,
): NonNullable<BackgroundDelegationResult['terminalErrorClass']> {
	const category =
		error.category.trim().length > 0
			? error.category.trim().slice(0, 128)
			: 'unknown';
	return {
		kind: error.kind,
		category,
		...(error.statusCode === undefined ? {} : { statusCode: error.statusCode }),
		...(error.hostRetryable === undefined
			? {}
			: { hostRetryable: error.hostRetryable }),
	};
}

function readErrorDataRecord(error: unknown): Record<string, unknown> {
	if (typeof error !== 'object' || error === null) return {};
	const data = (error as { data?: unknown }).data;
	return typeof data === 'object' && data !== null
		? (data as Record<string, unknown>)
		: {};
}

/**
 * Issue #2349: classify an `AssistantMessage.error` union value for lane
 * settlement. Host truth (the SDK discriminator and `ApiError.data.isRetryable`)
 * takes precedence over text pattern matching; the provider message is still run
 * through the canonical {@link classifyProviderFailure} for its category and
 * bounded, sanitized display.
 *
 * Never throws: an unrecognized or malformed shape degrades to `unknown`.
 */
function classifyLaneTerminalError(error: unknown): LaneTerminalError {
	const name =
		typeof (error as { name?: unknown } | null)?.name === 'string'
			? (error as { name: string }).name.slice(0, 64)
			: 'UnknownError';
	const data = readErrorDataRecord(error);
	// Shape-agnostic on purpose (issue #2349, AC3). The ASYNC path supplies an
	// `AssistantMessage.error` union (`{ name, data: { message } }`) while the
	// SYNC path supplies a `session.prompt` ENVELOPE error whose message sits at
	// the top level. Normalizing both here is what lets the two paths report the
	// same category for the same underlying provider condition; classifying only
	// one shape would make async strictly better-labeled than sync.
	const topLevelMessage = (error as { message?: unknown } | null)?.message;
	const rawMessage =
		typeof data.message === 'string' && data.message.trim().length > 0
			? data.message
			: typeof topLevelMessage === 'string' && topLevelMessage.trim().length > 0
				? topLevelMessage
				: typeof error === 'string' && error.trim().length > 0
					? error
					: name;
	const statusCode =
		typeof data.statusCode === 'number' && Number.isFinite(data.statusCode)
			? data.statusCode
			: undefined;
	const hostRetryable =
		typeof data.isRetryable === 'boolean' ? data.isRetryable : undefined;
	const kind: LaneTerminalError['kind'] =
		name === 'MessageAbortedError'
			? 'aborted'
			: name === 'MessageOutputLengthError'
				? 'output_length'
				: name === 'APIError' || name === 'ProviderAuthError'
					? 'provider'
					: 'unknown';
	// Reuse the canonical classifier (AGENTS.md invariant 9: structured,
	// source-aware classification with bounded display). `info.error` is a
	// provider channel, not arbitrary tool output, so the provider quota
	// patterns apply correctly here.
	// Feed the host-stated status IN rather than patching it on afterwards: the
	// classifier's own status-driven branches (401/403 → auth, 429 → rate limit)
	// are otherwise unreachable from this path, which produced self-contradictory
	// records like `provider.unknown … status=429`.
	const classified = classifyProviderFailure(
		statusCode === undefined
			? rawMessage
			: { message: rawMessage, status: statusCode },
	);
	// The SDK discriminator is authoritative for an abort. `isAbortLike` tests
	// /\baborted\b/, which does NOT match inside the single token
	// "MessageAbortedError", so an abort carrying no `data.message` would
	// otherwise be recorded as `provider.unknown` — and per the approved plan
	// that empty-data shape is the one empirically proven to occur.
	const category =
		kind === 'aborted' ? 'provider.cancelled' : classified.category;
	return {
		kind,
		name,
		message: classified.evidence.display,
		statusCode: statusCode ?? classified.evidence.statusCode,
		hostRetryable,
		category,
	};
}

function extractAssistantTranscript(
	messages: Array<{
		info?: {
			role?: string;
			time?: { completed?: number };
			finish?: string;
			error?: unknown;
		};
		parts?: Array<{ type: string; text?: string }>;
	}>,
): {
	text: string;
	messageCount: number;
	transcriptIncomplete: boolean;
	terminalAssistantProof: boolean;
	/**
	 * Issue #2349: `time.completed` of the last assistant message, surfaced so the
	 * collection loop can require positive turn-over evidence before settling a
	 * lane on an error. Previously computed here but discarded.
	 */
	completedAt: number | undefined;
	/**
	 * Issue #2349: the fetch-window truncation term ALONE, deliberately split out
	 * of {@link transcriptIncomplete}. `transcriptIncomplete` also folds in the
	 * TERMINAL `finish === 'length' | 'content-filter'` cases, so gating the
	 * error-settle on it would make the `output_length` classification
	 * unreachable. Only the "there may be unfetched earlier messages" signal is
	 * relevant to "did this lane really produce no output".
	 */
	windowTruncated: boolean;
	/**
	 * Issue #2349: the classified terminal error from the last assistant message,
	 * when present. The host records this on the persisted message; before this
	 * change the value was read only as an `=== undefined` existence test for
	 * {@link terminalAssistantProof} and then discarded, so no caller could ever
	 * learn WHY a lane died.
	 */
	terminalError: LaneTerminalError | undefined;
} {
	const assistantTexts: string[] = [];
	let lastAssistantInfo:
		| {
				role?: string;
				time?: { completed?: number };
				finish?: string;
				error?: unknown;
		  }
		| undefined;
	for (const message of messages) {
		if (message.info?.role !== 'assistant') continue;
		lastAssistantInfo = message.info;
		const text = extractText(message.parts);
		if (text.trim().length > 0) assistantTexts.push(text);
	}
	const completedAt = lastAssistantInfo?.time?.completed;
	const finish =
		typeof lastAssistantInfo?.finish === 'string'
			? lastAssistantInfo.finish.toLowerCase()
			: '';
	const terminalAssistantFinish =
		finish === 'stop' || finish === 'length' || finish === 'content-filter';
	const terminalAssistantProof =
		typeof completedAt === 'number' &&
		Number.isFinite(completedAt) &&
		terminalAssistantFinish &&
		lastAssistantInfo?.error === undefined;
	// Issue #3313: the count-truncation term keys on the window ENDING at a
	// terminal assistant message — the same terminal discriminator as
	// terminalAssistantProof, evaluated on the window's FINAL message of any
	// role. Only then does the fetch window provably contain the session's
	// newest output: a terminal assistant message buried under later turns
	// leaves room for a still-unfetched later assistant reply, so the
	// "there MAY be unfetched earlier messages" signal stays honest there.
	const lastMessageInfo = messages[messages.length - 1]?.info;
	// When the window's final message IS an assistant message, the loop's
	// lastAssistantInfo is that same message, so terminalAssistantProof
	// already carries the full error-free terminal discriminator for it —
	// reuse that derivation rather than re-reading the error channel here.
	const windowEndsAtTerminalAssistant =
		lastMessageInfo?.role === 'assistant' && terminalAssistantProof;
	return {
		text: assistantTexts.join('\n\n'),
		messageCount: assistantTexts.length,
		// Total message count (not just assistant) is the correct signal for the
		// TRUNCATION term: the API limit is applied to all message types, so
		// hitting it means there may be earlier messages of any role — including
		// assistant — that were not fetched. Issue #3313: the count term is a
		// "there MAY be unfetched earlier messages" signal, not an "unfinished"
		// signal, so it keys on the window NOT ending at its terminal assistant
		// message. A 50-message window whose final message is the lane's
		// terminal assistant turn has proven it holds the newest output and is
		// NOT incomplete on count alone; the finish terms are untouched.
		transcriptIncomplete:
			(messages.length >= ASYNC_MESSAGE_FETCH_LIMIT &&
				!windowEndsAtTerminalAssistant) ||
			finish === 'length' ||
			finish === 'content-filter',
		terminalAssistantProof,
		completedAt: typeof completedAt === 'number' ? completedAt : undefined,
		windowTruncated: messages.length >= ASYNC_MESSAGE_FETCH_LIMIT,
		terminalError:
			lastAssistantInfo?.error === undefined
				? undefined
				: classifyLaneTerminalError(lastAssistantInfo.error),
	};
}

function reserveCollectionLaneCallBudgets(
	deadline: number,
	remainingLaneCount: number,
	hasStatusCall: boolean,
	hasRevisionDigestCall = false,
): {
	laneBudgetMs: number;
	statusBudgetMs: number;
	messagesBudgetMs: number;
	revisionDigestBudgetMs: number;
} {
	const remainingMs = Math.max(0, deadline - _internals.now());
	if (remainingMs === 0) {
		return {
			laneBudgetMs: 0,
			statusBudgetMs: 0,
			messagesBudgetMs: 0,
			revisionDigestBudgetMs: 0,
		};
	}
	const laneBudgetMs = Math.min(
		remainingMs,
		Math.max(1, Math.floor(remainingMs / Math.max(1, remainingLaneCount))),
	);
	const callCount = 1 + Number(hasStatusCall) + Number(hasRevisionDigestCall);
	const statusBudgetMs = hasStatusCall
		? Math.min(MAX_STATUS_CALL_BUDGET_MS, Math.floor(laneBudgetMs / callCount))
		: 0;
	const afterStatusMs = laneBudgetMs - statusBudgetMs;
	const revisionDigestBudgetMs = hasRevisionDigestCall
		? Math.floor(afterStatusMs / 2)
		: 0;
	return {
		laneBudgetMs,
		statusBudgetMs,
		messagesBudgetMs: afterStatusMs - revisionDigestBudgetMs,
		revisionDigestBudgetMs,
	};
}

/**
 * Issue #2859 (F5): per-lane budget share for the concurrent record-refresh
 * fan-out in `collectOnce`. Same split math as `reserveCollectionLaneCallBudgets`,
 * but the per-lane share carries a small floor so every lane gets a real probe
 * attempt instead of a `(0ms)` budget once earlier slow calls have consumed the
 * shared deadline. The floor is clamped by the remaining budget (`min` with
 * `remainingMs`), so it can never push any single call past the caller's total
 * deadline - `withCollectionDeadline` remains the hard cap. With the fan-out
 * running lanes concurrently, wall-clock cost is the MAX of the per-lane
 * budgets, not their sum.
 */
const MIN_CONCURRENT_LANE_BUDGET_MS = 1000;
const COLLECT_REFRESH_CONCURRENCY = 4;

function reserveConcurrentLaneCallBudgets(
	deadline: number,
	laneCount: number,
	hasStatusCall: boolean,
	hasRevisionDigestCall = false,
): {
	laneBudgetMs: number;
	statusBudgetMs: number;
	messagesBudgetMs: number;
	revisionDigestBudgetMs: number;
} {
	const remainingMs = Math.max(0, deadline - _internals.now());
	if (remainingMs === 0) {
		return {
			laneBudgetMs: 0,
			statusBudgetMs: 0,
			messagesBudgetMs: 0,
			revisionDigestBudgetMs: 0,
		};
	}
	const laneBudgetMs = Math.min(
		remainingMs,
		Math.max(
			MIN_CONCURRENT_LANE_BUDGET_MS,
			Math.floor(remainingMs / Math.max(1, laneCount)),
		),
	);
	const callCount = 1 + Number(hasStatusCall) + Number(hasRevisionDigestCall);
	const statusBudgetMs = hasStatusCall
		? Math.min(MAX_STATUS_CALL_BUDGET_MS, Math.floor(laneBudgetMs / callCount))
		: 0;
	const afterStatusMs = laneBudgetMs - statusBudgetMs;
	const revisionDigestBudgetMs = hasRevisionDigestCall
		? Math.floor(afterStatusMs / 2)
		: 0;
	return {
		laneBudgetMs,
		statusBudgetMs,
		messagesBudgetMs: afterStatusMs - revisionDigestBudgetMs,
		revisionDigestBudgetMs,
	};
}

function nextCollectPollInterval(currentMs: number): number {
	if (currentMs <= 0) return COLLECT_POLL_INTERVAL_MS;
	return Math.min(currentMs * 2, MAX_COLLECT_POLL_INTERVAL_MS);
}

async function runLane(
	session: SessionOps,
	dispatcher: ParallelDispatcher,
	lane: DispatchLaneSpec,
	directory: string,
	timeoutMs: number,
	context: DispatchLanesExecutionContext,
): Promise<DispatchLaneResult> {
	const validation = validateLaneAgent(lane.agent, context);
	const role = validation.role;
	const startedAt = isoNow();
	// Issue #2349 (AC3 parity): set at the dispatch-failure site, consumed by the
	// outer catch. Carried out-of-band so the thrown message — which the
	// model-failover classifier reads — stays byte-identical to its prior form.
	let syncClassifiedReason: string | undefined;
	if (!validation.ok) {
		return {
			id: lane.id,
			agent: lane.agent,
			role,
			status: 'rejected',
			started_at: startedAt,
			completed_at: isoNow(),
			error: validation.error,
		};
	}

	const promptController = new AbortController();
	const create = await createLaneSession({
		session,
		dispatcher,
		lane,
		directory,
		timeoutMs,
		context,
	});
	let sessionId: string | undefined = create.ok ? create.sessionId : undefined;
	// Issue #2045: blocking-lane start record. Declared outside the try so the
	// catch path can always await it; a session that was never created keeps
	// the resolved-null sentinel.
	let lifecycleRecordPromise: Promise<BackgroundDelegationRecord | null> =
		Promise.resolve(null);
	try {
		if (!create.ok) {
			return failedLane(
				lane,
				role,
				startedAt,
				create.error,
				create.slotId,
				create.runId,
				undefined,
				create.generation,
			);
		}
		sessionId = create.sessionId;
		const createdSessionId = sessionId;
		// The start record is written WITHOUT gating the prompt — the delegation
		// ledger's evidence lock must never serialize concurrent blocking lanes'
		// prompt starts (the dispatch concurrency contract is owned by the
		// dispatcher slots, not by the ledger). The promise is awaited before the
		// terminal settle, so the record always precedes its claim; a failed
		// write degrades to the fail-open path below.
		//
		// `callID` uses the `blocking:` + sessionId convention already used by
		// the lane-output store's batchId. NO `batchId` field: async-only
		// surfaces (findOpenAsyncLaneBatches, collect, liveness advisories)
		// filter on batchId presence and must stay async-only.
		const lifecycleRecordPromiseInner: Promise<BackgroundDelegationRecord | null> =
			recordPendingDelegationDetailed(directory, {
				correlationId: createdSessionId,
				jobId: null,
				subagentSessionId: createdSessionId,
				parentSessionId:
					context.sessionID?.trim() || `dispatch_lanes:${createdSessionId}`,
				callID: `blocking:${createdSessionId}`,
				normalizedAgent: role,
				swarmPrefixedAgent: lane.agent,
				planTaskId: null,
				evidenceTaskId: null,
				laneId: lane.id,
				mode: 'blocking',
				promptHash: promptHash(lane, directory, `blocking:${createdSessionId}`),
				workspace: {
					directory,
					gitHead: null,
					dirtyHash: null,
					prHeadSha: null,
					scope: null,
				},
				generation: create.generation,
			}).then((pendingOutcome) => {
				if (pendingOutcome.status === 'recorded') {
					emitDelegationBegin(pendingOutcome.record);
					return pendingOutcome.record;
				}
				// duplicate/conflict are impossible for a fresh session id; a
				// failed write is the fail-open path. State it so the gap is
				// visible rather than silent.
				logger.log(
					`[dispatch-lanes] blocking lane start record did not land (status ${pendingOutcome.status}); lane ${lane.id} proceeds without durable lifecycle`,
				);
				return null;
			});
		lifecycleRecordPromise = lifecycleRecordPromiseInner;
		const { role: baseRole, swarmID } = deriveSwarmIdentity(lane.agent);
		const swarmAgents = getSwarmAgents(swarmID);
		const dispatched = await dispatchWithModelFallback({
			dispatch: async (model, context) => {
				// Reset per ATTEMPT. `dispatchWithModelFallback` invokes this callback
				// once per model in its fallback chain, and the variable is scoped to
				// the whole of `runLane`. Without this, attempt 1's provider reason
				// survives into (a) attempt 2 failing for an unrelated cause — a
				// timeout, a non-provider fault — and (b) attempt 2 SUCCEEDING and a
				// later step (prepareLaneOutput/extractText, inside the same `try`)
				// throwing. Either way the outer catch would record the stale
				// attempt-1 reason: a wrong-attribution bug, which is the exact class
				// #2349 exists to close.
				syncClassifiedReason = undefined;
				const result = await withTimeout(
					session.prompt({
						path: { id: createdSessionId },
						body: {
							agent: lane.agent,
							...(model ? { model } : {}),
							tools: buildReadOnlyTools(),
							parts: [{ type: 'text', text: lane.prompt }],
						},
						signal: promptController.signal,
					}),
					context.remainingMs ?? timeoutMs,
					`Lane "${lane.id}" session.prompt timed out after ${context.remainingMs ?? timeoutMs}ms`,
					promptController,
				);
				if (!result.data) {
					// Issue #2349 (AC3 parity): record the CLASSIFIED reason out-of-band
					// and throw the RAW message unchanged.
					//
					// The `classify` callback below reads this thrown message to decide
					// transient-vs-permanent, which gates model failover in
					// `dispatchWithModelFallback`. Composing the classified reason INTO
					// the message changed that decision in both directions — the
					// LANE_TERMINAL_REASON_MESSAGE_BUDGET truncation can cut a transient
					// token (e.g. "overloaded") past char 100, flipping transient →
					// permanent and silently losing failover, and an injected
					// `status=NNN` can flip permanent → transient. So the message stays
					// byte-identical to its pre-#2349 form and only the recorded lane
					// reason is classified.
					syncClassifiedReason = `session.prompt failed: ${laneTerminalErrorReason(
						classifyLaneTerminalError(result.error),
					)}`;
					throw new LanePromptLaunchRejectionError(
						`session.prompt failed: ${formatError(result.error)}`,
					);
				}
				return result;
			},
			classify: (error) => {
				// Issue #2473: only a definitive server rejection (the host
				// returned `result.error`) proves the launch was never accepted.
				// Transport throws (ECONNRESET/ETIMEDOUT/broken pipe) and
				// withTimeout deadlines leave acceptance unknowable, so they
				// classify permanent — re-dispatching them would duplicate an
				// uncertain execution. The pre-fix `/timed out/i` special case
				// is subsumed by this default.
				if (!(error instanceof LanePromptLaunchRejectionError)) {
					return 'permanent';
				}
				return isTransientProviderError(error.message)
					? 'transient'
					: 'permanent';
			},
			maxTransientRetriesPerModel: 0,
			deadlineAtMs: _internals.now() + timeoutMs,
			now: _internals.now,
			scope: {
				sessionID: sessionId,
				invocationID: `dispatch-lanes-sync:${lane.id}`,
				swarmID,
				role: baseRole,
			},
			primaryModel: swarmAgents?.[baseRole]?.model,
			fallbackModels: swarmAgents?.[baseRole]?.fallback_models ?? [],
		});
		const promptResult = dispatched.result;
		if (!promptResult.data) {
			return failedLane(
				lane,
				role,
				startedAt,
				// NOTE: this branch is defensive and currently UNREACHABLE — the
				// dispatch callback above throws whenever `!result.data`, and
				// dispatchWithModelFallback only returns a dispatch-produced result
				// or rethrows. Left byte-identical to its pre-#2349 form rather than
				// given new behavior, so no unwired code is introduced here; the
				// AC3 classification lives at the reachable throw site above.
				`session.prompt failed: ${formatError(promptResult.error)}`,
				create.slotId,
				create.runId,
				sessionId,
				create.generation,
			);
		}

		const laneOutput = prepareLaneOutput({
			directory,
			batchId: `blocking:${sessionId}`,
			laneId: lane.id,
			agent: lane.agent,
			role,
			sessionId,
			parentSessionId: context.sessionID,
			source: 'dispatch_lanes',
			text: extractText(promptResult.data.parts),
		});
		// Issue #2045: settle the blocking lane's terminal BEFORE the result is
		// returned (this is the only place the durable lifecycle can close), with
		// the full observation bundle — transcript feeds ACK/verdict
		// reconciliation, exactly like an async collect settle. The start record
		// is awaited here so it always precedes its terminal claim.
		const lifecycleRecord = await lifecycleRecordPromise;
		if (lifecycleRecord) {
			await settleDelegationTerminal(
				directory,
				lifecycleRecord,
				{
					status: 'completed',
					result: {
						text: laneOutput.output,
						chars: laneOutput.output_chars,
						truncated: laneOutput.output_truncated,
						digest: laneOutput.output_digest,
						...(laneOutput.output_ref
							? { outputRef: laneOutput.output_ref }
							: {}),
					},
				},
				{
					transcript: laneOutput.output,
					startedAt: Date.parse(startedAt) || undefined,
					model: swarmAgents?.[baseRole]?.model,
				},
				_internals.now(),
			);
		}
		return {
			id: lane.id,
			agent: lane.agent,
			role,
			status: 'completed',
			session_id: sessionId,
			slot_id: create.slotId,
			run_id: create.runId,
			generation: create.generation,
			started_at: startedAt,
			completed_at: isoNow(),
			...laneOutput,
		};
	} catch (error) {
		// Issue #2045: timeout-shaped and provider failures settle as an `error`
		// terminal (Task has no separate timeout status; parity keeps the same
		// mapping) BEFORE failedLane returns — the classified reason carried the
		// #2349 contract is preserved verbatim in the result. The start-record
		// promise is awaited (and its failure swallowed) so a record that never
		// landed cannot leave an unhandled rejection.
		const lifecycleRecord = await lifecycleRecordPromise.catch(() => null);
		if (lifecycleRecord) {
			// #3710: the persisted terminal error carries REDACTED provider
			// text; syncClassifiedReason is an already-classified string and
			// the formatError path was consumed by the sync classifiers above.
			const failureReason = sanitizeFailureEvidenceDisplay(
				syncClassifiedReason ?? formatError(error),
			);
			await settleDelegationTerminal(
				directory,
				lifecycleRecord,
				{
					status: 'error',
					result: {
						error: failureReason.slice(0, MAX_ERROR_CHARS),
						chars: failureReason.length,
						truncated: failureReason.length > MAX_ERROR_CHARS,
						digest: digestText(failureReason),
					},
				},
				{ startedAt: Date.parse(startedAt) || undefined },
				_internals.now(),
			);
		}
		return failedLane(
			lane,
			role,
			startedAt,
			// Issue #2349 (AC3 parity): prefer the classified reason captured at the
			// dispatch-failure site, so the sync path records the same category as
			// the async collect path. Falls back to the raw message for every other
			// failure kind reaching this catch (timeouts, session-create faults),
			// whose text is deliberately left untouched.
			syncClassifiedReason ?? formatError(error),
			create.slotId,
			create.runId,
			sessionId,
			create.generation,
		);
	} finally {
		if (create.slotId) dispatcher.releaseSlot(create.slotId);
		promptController.abort();
		if (sessionId) {
			scheduleSessionCleanup(session, sessionId);
		}
	}
}

function buildResult(
	laneResults: DispatchLaneResult[],
	maxConcurrent: number,
	timeoutMs: number,
): DispatchLanesResult {
	const completed = laneResults.filter((lane) => lane.status === 'completed');
	const failed = laneResults.filter((lane) => lane.status === 'failed');
	const rejected = laneResults.filter((lane) => lane.status === 'rejected');
	return {
		success: failed.length === 0 && rejected.length === 0,
		dispatched: laneResults.length,
		completed: completed.length,
		failed: failed.length,
		rejected: rejected.length,
		max_concurrent: maxConcurrent,
		timeout_ms: timeoutMs,
		lane_results: laneResults,
	};
}

function buildCollectResult(
	batchId: string,
	records: BackgroundDelegationRecord[],
	includePending: boolean,
	deliveryContext?: LaneResultDeliveryContext,
): CollectLaneResultsResult {
	const laneResults = records
		.filter(
			(record) =>
				includePending ||
				(record.status !== 'pending' &&
					record.status !== 'running' &&
					record.status !== 'ingesting'),
		)
		.map((record) => recordToLaneResult(record, batchId, deliveryContext));
	const completed = records.filter((record) => record.status === 'completed');
	const failed = records.filter(
		(record) =>
			record.status === 'error' || record.status === 'ingestion_error',
	);
	const cancelled = records.filter((record) => record.status === 'cancelled');
	const stale = records.filter((record) => record.status === 'stale');
	const pending = records.filter(
		(record) =>
			record.status === 'pending' ||
			record.status === 'running' ||
			record.status === 'ingesting',
	);
	const consumed = records.filter((record) => record.status === 'consumed');
	const unsettledCoverage = records.flatMap((record) => {
		const ref = record.result?.outputRef;
		const exhausted =
			record.prReviewBudgetExhausted &&
			((record.status === 'error' &&
				record.result?.error === PR_REVIEW_BUDGET_EXHAUSTED) ||
				record.status === 'stale');
		return exhausted && record.workflowLane
			? [
					{
						lane_id: record.laneId ?? record.correlationId,
						dimension: record.workflowLane,
						...(record.ownedWorkflowLanes
							? { owned_workflow_lanes: record.ownedWorkflowLanes }
							: {}),
						...(ref ? { output_ref: ref } : {}),
					},
				]
			: [];
	});
	// Issue #2381: pending identities are derived from the UNFILTERED record set,
	// so they are reported even when `includePending` excluded these lanes from
	// `lane_results` (the default under `wait: true`).
	const pendingLanes: CollectPendingLaneIdentity[] = pending.map((record) => ({
		batch_id: batchId,
		lane_id: record.laneId ?? record.correlationId,
		status: record.status,
		...(record.result?.outputRef
			? { output_ref: record.result.outputRef }
			: {}),
	}));
	return {
		success:
			pending.length === 0 &&
			failed.length === 0 &&
			cancelled.length === 0 &&
			stale.length === 0,
		batch_id: batchId,
		total: records.length,
		completed: completed.length,
		failed: failed.length,
		cancelled: cancelled.length,
		stale: stale.length,
		pending: pending.length,
		consumed: consumed.length,
		all_settled: pending.length === 0,
		lane_results: laneResults,
		...(pendingLanes.length > 0 ? { pending_lanes: pendingLanes } : {}),
		...(unsettledCoverage.length > 0
			? { unsettled_coverage: unsettledCoverage }
			: {}),
	};
}

interface LaneResultDeliveryContext {
	directory?: string;
	sessionID?: string;
	reviewReceipts?: ReadonlyMap<string, PrReviewVerdictCollectionReceipt>;
}

async function resolvePrReviewReceiptFallbacks(
	directory: string,
	sessionID: string | undefined,
	records: readonly BackgroundDelegationRecord[],
): Promise<ReadonlyMap<string, PrReviewVerdictCollectionReceipt>> {
	const receipts = new Map<string, PrReviewVerdictCollectionReceipt>();
	if (!sessionID) return receipts;
	const unresolved = records.filter(
		(record) =>
			(record.mode === 'swarm-pr-review:reviewer' ||
				record.mode === 'swarm-pr-review:critic') &&
			!parsePrReviewCollectionReceipt(record) &&
			record.result !== undefined &&
			parsePrReviewCollectionReceiptShedMarker(record, record.result) !== null,
	);
	if (unresolved.length === 0) return receipts;
	let state: Awaited<ReturnType<typeof readPrWorkflowGateState>>;
	try {
		state = await readPrWorkflowGateState(directory, sessionID);
	} catch (error) {
		logger.log(
			`[dispatch-lanes] unable to reconstruct compacted PR-review receipts: ${formatError(error)}`,
		);
		return receipts;
	}
	if (!state || state.mode !== 'PR_REVIEW') return receipts;
	return resolvePrReviewReceiptFallbacksFromState(unresolved, state);
}

interface PrReviewReceiptFallbackState {
	prReviewValidationBatches?: Array<{
		batchId: string;
		phase: string;
		lanes: Array<{
			laneId: string;
			workflowLane: string;
			reviewItemIds?: string[];
		}>;
	}>;
}

function resolvePrReviewReceiptFallbacksFromState(
	records: readonly BackgroundDelegationRecord[],
	state: PrReviewReceiptFallbackState,
): ReadonlyMap<string, PrReviewVerdictCollectionReceipt> {
	const receipts = new Map<string, PrReviewVerdictCollectionReceipt>();
	for (const record of records) {
		const phase =
			record.mode === 'swarm-pr-review:reviewer'
				? 'reviewer'
				: record.mode === 'swarm-pr-review:critic'
					? 'critic'
					: null;
		if (!phase || !record.batchId || !record.laneId) continue;
		if (
			record.status !== 'completed' &&
			record.status !== 'error' &&
			record.status !== 'ingestion_error' &&
			record.status !== 'cancelled' &&
			record.status !== 'stale'
		) {
			continue;
		}
		const lane = (state.prReviewValidationBatches ?? [])
			.find(
				(batch) => batch.batchId === record.batchId && batch.phase === phase,
			)
			?.lanes.find(
				(candidate) =>
					candidate.laneId === record.laneId &&
					candidate.workflowLane === record.workflowLane,
			);
		const itemIds = lane?.reviewItemIds ?? [];
		if (itemIds.length === 0) continue;
		const marker = record.result
			? parsePrReviewCollectionReceiptShedMarker(record, record.result)
			: null;
		const projected = marker
			? projectPrReviewCollectionReceiptShedMarker(marker, itemIds)
			: null;
		if (projected) receipts.set(record.correlationId, projected);
	}
	return receipts;
}

function appendPrReviewCollectionReceipt(
	record: BackgroundDelegationRecord,
	result: BackgroundDelegationResult,
	receipt: PrReviewVerdictCollectionReceipt,
	presentationOrder?: 'A' | 'B',
): BackgroundDelegationResult | null {
	const sanitizedPreview = (result.text ?? '')
		.split(/\r?\n/)
		.filter(
			(line) =>
				!line.startsWith(PR_REVIEW_COLLECTION_RECEIPT_PREFIX) &&
				!line.startsWith(PR_REVIEW_COLLECTION_RECEIPT_SHED_PREFIX),
		)
		.join('\n');
	// Issue #2906: the delegation record already satisfies the footer binding
	// structurally; spread the optional presentation order in when supplied so
	// the receipt footer names the counterbalanced pass. Absent value ⇒ the
	// field key is omitted entirely (byte-identical pre-#2906 footer).
	const footer =
		encodePrReviewCollectionReceiptFooter(
			{ ...record, ...(presentationOrder ? { presentationOrder } : {}) },
			result,
			receipt,
		) ??
		encodePrReviewCollectionReceiptShedMarkerFromReceipt(
			record,
			result,
			receipt,
		);
	if (!footer) return null;
	const text = sanitizedPreview ? `${sanitizedPreview}\n${footer}` : footer;
	return { ...result, text, outputPreviewChars: text.length };
}

function parsePrReviewCollectionReceipt(
	record: BackgroundDelegationRecord,
): PrReviewVerdictCollectionReceipt | null {
	if (!record.result) return null;
	const payload = parsePrReviewCollectionReceiptFooter(record, record.result);
	return payload ? projectPrReviewCollectionReceipt(payload) : null;
}

function recordToLaneResult(
	record: BackgroundDelegationRecord,
	batchId: string,
	deliveryContext?: LaneResultDeliveryContext,
): DispatchLaneResult {
	const status =
		record.status === 'error'
			? 'failed'
			: record.status === 'ingestion_error'
				? 'failed'
				: record.status === 'running' || record.status === 'ingesting'
					? 'pending'
					: record.status;
	const laneId = record.laneId ?? record.correlationId;
	// Only settled lanes have a result worth de-duplicating; a pending/running
	// record has no result text anyway. If the digest is missing we fail open
	// (always deliver) rather than risk silently withholding output forever.
	const digest = record.result?.digest;
	const outputRef = record.result?.outputRef?.trim();
	let alreadyDelivered = false;
	const reviewReceipt =
		parsePrReviewCollectionReceipt(record) ??
		deliveryContext?.reviewReceipts?.get(record.correlationId);
	if (
		record.result?.text !== undefined &&
		status !== 'pending' &&
		digest &&
		outputRef
	) {
		const key = `${batchId}\0${laneId}\0${digest}`;
		alreadyDelivered = hasLaneOutputBeenDelivered(
			deliveryContext?.directory,
			deliveryContext?.sessionID,
			key,
		);
		if (!alreadyDelivered) {
			markLaneOutputDelivered(
				deliveryContext?.directory,
				deliveryContext?.sessionID,
				key,
			);
		}
	}
	return {
		id: laneId,
		agent: record.swarmPrefixedAgent,
		role: record.normalizedAgent,
		status,
		session_id: record.subagentSessionId,
		generation: record.generation ?? 1,
		started_at: new Date(record.createdAt).toISOString(),
		completed_at: new Date(
			record.completedAt ?? record.updatedAt,
		).toISOString(),
		...(record.result?.text !== undefined
			? {
					...(alreadyDelivered
						? { output_omitted_repeat: true }
						: { output: record.result.text }),
					output_chars: record.result.chars,
					output_truncated: record.result.truncated,
					output_digest: record.result.digest,
					...(record.result.outputRef
						? { output_ref: record.result.outputRef }
						: {}),
					...(record.result.outputPreviewChars !== undefined
						? { output_preview_chars: record.result.outputPreviewChars }
						: {}),
					...(record.result.outputDegraded !== undefined
						? { output_degraded: record.result.outputDegraded }
						: {}),
					...(record.result.outputArtifactError
						? { output_artifact_error: record.result.outputArtifactError }
						: {}),
					...(record.result.transcriptIncomplete !== undefined
						? { transcript_incomplete: record.result.transcriptIncomplete }
						: {}),
					...(record.result.messageCount !== undefined
						? { message_count: record.result.messageCount }
						: {}),
					...(record.result.workflowLaneFailureClass !== undefined
						? {
								workflow_lane_failure_class:
									record.result.workflowLaneFailureClass,
							}
						: {}),
					...(record.result.salvagedWorkflowLanes?.length
						? {
								salvaged_workflow_lanes: [
									...record.result.salvagedWorkflowLanes,
								],
							}
						: {}),
					...(record.result.salvagedWorkflowLaneRecoveries?.length
						? {
								salvaged_workflow_lane_recoveries:
									record.result.salvagedWorkflowLaneRecoveries.map(
										(recovery) => ({
											workflow_lane: recovery.workflowLane,
											kind: recovery.kind,
											reason: recovery.reason,
										}),
									),
							}
						: {}),
				}
			: {}),
		...(record.result?.error !== undefined
			? { error: record.result.error }
			: {}),
		...(reviewReceipt
			? {
					accepted_review_item_ids: [...reviewReceipt.acceptedReviewItemIds],
					rejected_review_item_ids: [...reviewReceipt.rejectedReviewItemIds],
				}
			: {}),
	};
}

function allSettled(records: BackgroundDelegationRecord[]): boolean {
	return records.every(
		(record) => record.status !== 'pending' && record.status !== 'running',
	);
}

function failedLane(
	lane: DispatchLaneSpec,
	role: string,
	startedAt: string,
	error: string,
	slotId?: string,
	runId?: string,
	sessionId?: string,
	generation?: number,
): DispatchLaneResult {
	return {
		id: lane.id,
		agent: lane.agent,
		role,
		status: 'failed',
		session_id: sessionId,
		slot_id: slotId,
		run_id: runId,
		generation,
		started_at: startedAt,
		completed_at: isoNow(),
		error,
	};
}

function validateLaneAgent(
	agent: string,
	context: DispatchLanesExecutionContext,
): { ok: true; role: string } | { ok: false; role: string; error: string } {
	const generatedAgentNames = _internals.getGeneratedAgentNames();
	const role = resolveGeneratedAgentRole(agent, generatedAgentNames);
	if (!isKnownCanonicalRole(role)) {
		return {
			ok: false,
			role,
			error: `Agent "${agent}" is not registered as a generated swarm agent or canonical role`,
		};
	}
	if (!READ_ONLY_LANE_ROLES.has(role)) {
		return {
			ok: false,
			role,
			error: `Agent role "${role}" is not allowed for read-only lane dispatch`,
		};
	}

	// Issue #2614: a bare canonical role (e.g. "explorer") resolves as a known
	// role before the generated-name registry is consulted, so on multi-swarm
	// hosts that register only prefixed agents the lane would launch against an
	// agent the host does not have. Refuse at dispatch time with the registered
	// names so the caller can self-correct; never auto-prefix (ambiguous).
	if (generatedAgentNames.length > 0) {
		const normalized = agent.toLowerCase();
		const registered = generatedAgentNames.find(
			(name) => name.toLowerCase() === normalized,
		);
		if (!registered) {
			const shown = generatedAgentNames.slice(0, 8).join(', ');
			const overflow =
				generatedAgentNames.length > 8
					? `, and ${generatedAgentNames.length - 8} more`
					: '';
			return {
				ok: false,
				role,
				error: `Agent "${agent}" is not registered on this host. Registered generated agent names: ${shown}${overflow}. Use a registered name (bare canonical roles are only valid when the host registers them).`,
			};
		}
	}

	const callerPrefix = context.callerAgent
		? getGeneratedAgentPrefix(context.callerAgent, generatedAgentNames)
		: null;
	if (callerPrefix) {
		const lanePrefix = getGeneratedAgentPrefix(agent, generatedAgentNames);
		if (lanePrefix !== callerPrefix) {
			return {
				ok: false,
				role,
				error: `Agent "${agent}" does not match caller swarm prefix "${callerPrefix}"`,
			};
		}
	}

	return { ok: true, role };
}

function getGeneratedAgentPrefix(
	agent: string,
	generatedAgentNames: readonly string[],
): string | null {
	const role = resolveGeneratedAgentRole(agent, generatedAgentNames);
	if (!isKnownCanonicalRole(role)) return null;
	const normalized = agent.toLowerCase();
	if (normalized === role) return null;
	for (const separator of AGENT_NAME_SEPARATORS) {
		const suffix = `${separator}${role}`;
		if (normalized.endsWith(suffix)) {
			return normalized.slice(0, -suffix.length);
		}
	}
	return null;
}

/**
 * Issue #3341: state-free request-shape admission validation for PR-workflow
 * dispatches, run BEFORE activatePrWorkflow/bindPrReviewBase so every
 * rejection here is side-effect-free for the request — no activation,
 * binding, or other durable workflow-state mutation happens, and any
 * pre-existing workflow state is preserved unchanged. Every predicate is a
 * pure function of the request, the generated-agent registry, and the
 * launchability probe; nothing here reads gate state. Covered: lane roles,
 * owned-workflow-lane shape, phase-lane agent launchability, base/micro lane
 * agent launchability (#3644 AC2), the contract-retry
 * exclusion, the wave-stage/attempt pairing, and unknown swarm-pr-review:*
 * suffixes. The request-pure PR_FEEDBACK verification ownership SHAPE runs as a
 * sibling pre-activation check at the same call site (#3644 AC1). Not covered
 * (they need gate state or resilience config):
 * tier-dependent lane count and max_concurrent, canary-first and fanout
 * order, trigger evaluation, and the STATEFUL PR_FEEDBACK verification
 * ownership predicates (batch-id duplicate, capacity, cross-batch
 * exclusivity — they read durable records and run inside the single-write
 * declareAndEnforcePrFeedbackVerification transaction, so a rejection
 * leaves nothing durable).
 * `reachable` mirrors the post-binding condition
 * these checks historically ran under (an active PR_REVIEW gate for this
 * session): it is false only when a different workflow mode owns the
 * session, which keeps the pre-fix reachability (and therefore the set of
 * rejected requests) exactly the same — only the durable-state consumption
 * changes.
 */
function validatePrWorkflowLaneAdmission(
	mode: string,
	lanes: ReadonlyArray<DispatchLaneSpec>,
	context: DispatchLanesExecutionContext,
	reachable: boolean,
	waveShape: {
		contractRetry: boolean;
		waveStage: unknown;
		waveAttempt: unknown;
	},
): void {
	if (!reachable) return;
	if (mode === 'swarm-pr-review:base') {
		// Staged and contract-retry request shape is a pure function of the
		// request arguments (no gate state, no resilience config), so it is
		// rejected here, before any activation, rather than after binding.
		const { contractRetry, waveStage, waveAttempt } = waveShape;
		if (
			contractRetry &&
			(waveStage !== undefined || waveAttempt !== undefined)
		) {
			throw new Error(
				'BLOCKED: PR_REVIEW contract retry is mutually exclusive with pr_review_wave_stage and pr_review_wave_attempt',
			);
		}
		if ((waveStage === undefined) !== (waveAttempt === undefined)) {
			throw new Error(
				'BLOCKED: PR_REVIEW staged base dispatch requires both pr_review_wave_stage and pr_review_wave_attempt together',
			);
		}
		for (const lane of lanes) {
			if (
				resolveGeneratedAgentRole(
					lane.agent,
					swarmState.generatedAgentNames,
				) !== 'explorer'
			) {
				throw new Error(
					`BLOCKED: PR_REVIEW base lane "${lane.id}" must use the explorer role`,
				);
			}
			// Issue #3644 AC2: probe launchability pre-activation with the SAME
			// validateLaneAgent call launchAsyncLane runs later — including the
			// #2614 bare-canonical-role registry refusal. Role resolution alone
			// admits a bare 'explorer' on a prefixed-only host (the name is
			// itself a canonical role), so without this probe an unlaunchable
			// batch activates the workflow and binds the base before launch
			// rejects it. The rejected-request set is unchanged (launch would
			// refuse the same agent anyway); only the durable-state consumption
			// moves, matching the #3341 admission contract.
			const agentValidation = validateLaneAgent(lane.agent, context);
			if (!agentValidation.ok) {
				throw new Error(
					`BLOCKED: PR_REVIEW base lane "${lane.id}" agent "${lane.agent}" is not launchable on this host: ${agentValidation.error}`,
				);
			}
		}
		return;
	}
	if (mode === 'swarm-pr-review:micro') {
		for (const lane of lanes) {
			if (
				resolveGeneratedAgentRole(
					lane.agent,
					swarmState.generatedAgentNames,
				) !== 'explorer'
			) {
				throw new Error(
					`BLOCKED: PR_REVIEW micro lane "${lane.id}" must use the explorer role`,
				);
			}
			// Issue #3644 AC2: same pre-activation launchability probe as the
			// base arm above — micro batches otherwise record the trigger
			// ledger and family dispatches before launch refuses the agent.
			const agentValidation = validateLaneAgent(lane.agent, context);
			if (!agentValidation.ok) {
				throw new Error(
					`BLOCKED: PR_REVIEW micro lane "${lane.id}" agent "${lane.agent}" is not launchable on this host: ${agentValidation.error}`,
				);
			}
		}
		return;
	}
	if (
		mode === 'swarm-pr-review:council' ||
		mode === 'swarm-pr-review:reviewer' ||
		mode === 'swarm-pr-review:critic'
	) {
		// #3358 AC8/AC11: the council/reviewer/critic admission table,
		// launchability probe, and critic-prompt provenance check live in
		// assertPrReviewPhaseLaneAdmission — the ONE source the gate recorder
		// and artifact integrity also read (PR_REVIEW_PHASE_ADMITTED_ROLES) —
		// so this hoist delegates instead of re-deriving the predicates.
		assertPrReviewPhaseLaneAdmission(
			mode,
			lanes,
			context,
			_internals.getGeneratedAgentNames(),
		);
		return;
	}
	// Any other swarm-pr-review:* suffix is not a structured PR_REVIEW mode.
	// Rejected here, before activation, so an unknown suffix leaves no gate.
	if (mode.startsWith('swarm-pr-review:')) {
		throw new Error(
			'BLOCKED: active PR_REVIEW requires a structured base, micro, council, reviewer, or critic mode',
		);
	}
}

function buildReadOnlyTools(mode?: string): ReadOnlyToolPermissions {
	const tools: Record<string, boolean> = {};
	for (const toolName of READ_ONLY_TOOL_DENYLIST) {
		tools[toolName] = false;
	}
	tools.write = false;
	tools.edit = false;
	tools.patch = false;
	if (mode === 'swarm-pr-review:base' || mode === 'swarm-pr-review:micro') {
		for (const toolName of PR_REVIEW_CHILD_AGENT_TOOL_MAP.explorer ?? []) {
			tools[toolName] = true;
		}
	}
	return tools as ReadOnlyToolPermissions;
}

function prepareLaneOutput(args: {
	directory: string;
	batchId: string;
	laneId: string;
	agent: string;
	role: string;
	sessionId?: string;
	parentSessionId?: string;
	mode?: string;
	workflowLane?: string;
	prHeadSha?: string;
	gitHead?: string;
	revisionDigest?: string;
	scope?: string;
	source: 'dispatch_lanes' | 'collect_lane_results';
	text: string;
	messageCount?: number;
	transcriptIncomplete?: boolean;
}): {
	output: string;
	output_chars: number;
	output_truncated: boolean;
	output_ref?: string;
	output_digest: string;
	output_preview_chars: number;
	output_degraded?: boolean;
	output_artifact_error?: string;
	transcript_incomplete?: boolean;
	message_count?: number;
} {
	const stored = storeLaneOutput(args.directory, {
		batchId: args.batchId,
		laneId: args.laneId,
		agent: args.agent,
		role: args.role,
		sessionId: args.sessionId,
		parentSessionId: args.parentSessionId,
		mode: args.mode,
		workflowLane: args.workflowLane,
		prHeadSha: args.prHeadSha,
		gitHead: args.gitHead,
		revisionDigest: args.revisionDigest,
		scope: args.scope,
		source: args.source,
		text: args.text,
		messageCount: args.messageCount,
		transcriptIncomplete: args.transcriptIncomplete,
	});
	const preview = buildLaneOutputPreview({
		text: args.text,
		ref: stored.ref,
		degraded: stored.degraded,
		maxChars: MAX_LANE_OUTPUT_CHARS,
	});
	return {
		...preview,
		output_ref: stored.ref,
		output_digest: stored.digest,
		output_preview_chars: preview.output.length,
		...(stored.degraded ? { output_degraded: true } : {}),
		...(stored.error ? { output_artifact_error: stored.error } : {}),
		...(args.transcriptIncomplete !== undefined
			? { transcript_incomplete: args.transcriptIncomplete }
			: {}),
		...(args.messageCount !== undefined
			? { message_count: args.messageCount }
			: {}),
	};
}

function failureResult(args: {
	failure_class: 'invalid_args' | 'no_client';
	message: string;
	errors?: string[];
}): DispatchLanesResult {
	return {
		success: false,
		failure_class: args.failure_class,
		message: args.message,
		dispatched: 0,
		completed: 0,
		failed: 0,
		rejected: 0,
		max_concurrent: 0,
		timeout_ms: 0,
		lane_results: [],
		errors: args.errors,
	};
}

function asyncFailureResult(args: {
	failure_class:
		| 'invalid_args'
		| 'no_client'
		| 'async_unsupported'
		| 'circuit_open'
		| 'retry_exhausted';
	message: string;
	errors?: string[];
}): DispatchLanesAsyncResult {
	return {
		success: false,
		failure_class: args.failure_class,
		message: args.message,
		batch_id: null,
		dispatched: 0,
		pending: 0,
		failed: 0,
		rejected: 0,
		max_concurrent: 0,
		launch_timeout_ms: 0,
		timeout_ms: 0,
		lane_results: [],
		errors: args.errors,
	};
}

function collectFailureResult(args: {
	failure_class:
		| 'invalid_args'
		| 'not_found'
		| 'no_client'
		| 'store_unreadable';
	batch_id: string;
	message: string;
	errors?: string[];
}): CollectLaneResultsResult {
	return {
		success: false,
		failure_class: args.failure_class,
		message: args.message,
		batch_id: args.batch_id,
		total: 0,
		completed: 0,
		failed: 0,
		cancelled: 0,
		stale: 0,
		pending: 0,
		consumed: 0,
		all_settled: false,
		lane_results: [],
		errors: args.errors,
	};
}

type ApplyCommonPromptResult =
	| { ok: true; lanes: DispatchLaneSpec[] }
	| { ok: false; errors: string[] };

/**
 * Prepend an optional shared `common_prompt` to every lane prompt so callers can
 * send large shared context once instead of inlining it into each lane (which
 * bloats the tool-call payload and triggers truncated/malformed tool-call JSON).
 * Returns an error when any assembled prompt exceeds the per-lane character limit.
 *
 * Always returns a fresh array the caller owns: a shallow copy of the originals
 * when no `commonPrompt` is provided, or shallow-copied lanes with rewritten
 * prompts when it is. Callers may treat the returned array as their own.
 */
interface OrientationAugmentDeps {
	buildBlock?: typeof buildLaneOrientationBlock;
}

/**
 * Conservative headroom reserved inside the orientation overflow check for the
 * LATER prompt-size appends (applyExplorerFormatSuffix and
 * applyPrWorkflowPromptContract), each of which independently hard-fails the
 * dispatch on MAX_PROMPT_CHARS. Without this reserve, a PR-review lane whose
 * common_prompt + prompt + suffixes fit before could hard-fail purely because
 * a fresh graph made an orientation block available (review finding F-09).
 */
const ORIENTATION_SUFFIX_RESERVE_CHARS = 5_000;

/**
 * Resolve the `orientation` arg into an augmented common_prompt (issue #1988 C2).
 *
 * Execute-time resolution (no zod default — a schema default cannot depend on
 * graph state): `false` skips entirely; `true` or undefined attempts the block,
 * and buildLaneOrientationBlock itself returns null unless a fresh graph
 * exists, so undefined degrades to "false when no fresh graph".
 *
 * Overflow rule: the drop decision runs ONCE here, at the common+lane stage —
 * max over lanes of (common_prompt + orientation + separator + lane.prompt +
 * ORIENTATION_SUFFIX_RESERVE_CHARS) versus MAX_PROMPT_CHARS — BEFORE
 * appending. If any lane would exceed the cap the block is dropped (debug
 * log) rather than truncating content or failing dispatch. The reserve keeps
 * typical suffix appends (fixed worst case ≈3.2k chars) out of failure
 * territory they would not have reached without the block; extreme but
 * schema-valid configurations (maxed item-id/owned-lane arrays) can exceed
 * the reserve, and anything beyond it remains the caller's own size
 * responsibility, as before this feature.
 *
 * Fail-open: any builder error degrades to the un-augmented common_prompt.
 */
async function augmentCommonPromptWithOrientation(
	directory: string,
	lanes: readonly { prompt: string }[],
	commonPrompt: string | undefined,
	orientation: boolean | undefined,
	sessionID: string | undefined,
	deps?: OrientationAugmentDeps,
): Promise<string | undefined> {
	if (orientation === false) return commonPrompt;
	const buildBlock = deps?.buildBlock ?? buildLaneOrientationBlock;
	let block: string | null = null;
	try {
		block = await buildBlock(
			directory,
			lanes.map((lane) => lane.prompt),
			sessionID ? { sessionID } : undefined,
		);
	} catch (error) {
		logger.log('lane orientation block failed open', {
			error: error instanceof Error ? error.message : String(error),
		});
		return commonPrompt;
	}
	if (!block) return commonPrompt;
	const combined = commonPrompt
		? `${commonPrompt}${COMMON_PROMPT_SEPARATOR}${block}`
		: block;
	const overflow = lanes.some(
		(lane) =>
			combined.length +
				COMMON_PROMPT_SEPARATOR.length +
				lane.prompt.length +
				ORIENTATION_SUFFIX_RESERVE_CHARS >
			MAX_PROMPT_CHARS,
	);
	if (overflow) {
		logger.log(
			'lane orientation block dropped: combined common_prompt + orientation + lane prompt + suffix reserve would exceed MAX_PROMPT_CHARS',
			{ maxPromptChars: MAX_PROMPT_CHARS, blockChars: block.length },
		);
		return commonPrompt;
	}
	return combined;
}

function applyCommonPrompt(
	lanes: DispatchLaneSpec[],
	commonPrompt: string | undefined,
): ApplyCommonPromptResult {
	if (!commonPrompt) return { ok: true, lanes: [...lanes] };
	const errors: string[] = [];
	const merged = lanes.map((lane) => {
		const prompt = `${commonPrompt}${COMMON_PROMPT_SEPARATOR}${lane.prompt}`;
		if (prompt.length > MAX_PROMPT_CHARS) {
			errors.push(
				`Lane "${lane.id}" combined common_prompt + prompt is ${prompt.length} chars ` +
					`(common_prompt ${commonPrompt.length} + separator ${COMMON_PROMPT_SEPARATOR.length} + ` +
					`lane prompt ${lane.prompt.length}; max ${MAX_PROMPT_CHARS})`,
			);
		}
		return { ...lane, prompt };
	});
	if (errors.length > 0) return { ok: false, errors };
	return { ok: true, lanes: merged };
}

function applyExplorerFormatSuffix(
	lanes: DispatchLaneSpec[],
	options: { failClosed?: boolean; mode?: string } = {},
): ApplyCommonPromptResult {
	const generatedAgentNames = _internals.getGeneratedAgentNames();
	const errors: string[] = [];
	const formatted = lanes.map((lane) => {
		const role = resolveGeneratedAgentRole(lane.agent, generatedAgentNames);
		const isPrReviewCouncilExplorer =
			options.mode === 'swarm-pr-review:council' && role.startsWith('council_');
		if (role !== 'explorer' && !isPrReviewCouncilExplorer) return lane;
		const isPrReviewDiscovery =
			options.mode === 'swarm-pr-review:base' ||
			options.mode === 'swarm-pr-review:micro' ||
			isPrReviewCouncilExplorer;
		const rowFamilyIdentity =
			options.mode === 'swarm-pr-review:base'
				? 'For this base explorer lane, use the base row family and put the exact workflow_lane only in the `lane` field.'
				: options.mode === 'swarm-pr-review:micro' || isPrReviewCouncilExplorer
					? 'For this micro/council lane, use the micro row family and put the exact workflow_lane only in the `micro_lane` field; do not use the base `lane` field.'
					: "Use the row family applicable to this dispatch and put the exact workflow_lane only in that family's `lane` or `micro_lane` field.";
		const exactLaneInput = lane.workflow_lane ?? lane.id;
		const exactLaneResult = classifyControllerTokenField(exactLaneInput);
		if (!exactLaneResult.ok) {
			const reason =
				exactLaneResult.reason === 'multiple'
					? 'must be exactly one token after controller sanitization'
					: 'must not be empty after controller sanitization';
			const diagnostic = `Lane "${lane.id}" workflow_lane ${reason}`;
			if (options.failClosed) {
				errors.push(diagnostic);
				return lane;
			}
			logger.log(
				`[dispatch-lanes] applyExplorerFormatSuffix: ${diagnostic}; preserving the caller prompt for generic compatibility`,
			);
			return lane;
		}
		const ownedLaneResults = lane.owned_workflow_lanes?.length
			? lane.owned_workflow_lanes.map((owned, index) => ({
					index,
					result: classifyControllerTokenField(owned),
				}))
			: [{ index: 0, result: exactLaneResult }];
		const invalidOwnedLane = ownedLaneResults.find(({ result }) => !result.ok);
		if (invalidOwnedLane) {
			const reason =
				!invalidOwnedLane.result.ok &&
				invalidOwnedLane.result.reason === 'multiple'
					? 'must be exactly one token after controller sanitization'
					: 'must not be empty after controller sanitization';
			const diagnostic = `Lane "${lane.id}" owned_workflow_lanes[${invalidOwnedLane.index}] ${reason}`;
			if (options.failClosed) {
				errors.push(diagnostic);
				return lane;
			}
			logger.log(
				`[dispatch-lanes] applyExplorerFormatSuffix: ${diagnostic}; preserving the caller prompt for generic compatibility`,
			);
			return lane;
		}
		const ownedLanes = ownedLaneResults.map(({ result }) =>
			result.ok ? result.token : '',
		);
		const identity =
			ownedLanes.length === 1
				? `every output row MUST use the exact lane value "${ownedLanes[0]}"`
				: `this consolidated lane covers ${ownedLanes.length} obligations — evaluate EVERY one and emit a distinct [CANDIDATE] row set or fully populated [CLEAN] attestation for EACH of: ${ownedLanes
						.map((owned) => `"${owned}"`)
						.join(
							', ',
						)}; every output row MUST use the exact lane value of the obligation it reports`;
		const formatSuffix =
			options.mode === 'swarm-pr-review:base'
				? BASE_EXPLORER_CANDIDATE_FORMAT_SUFFIX
				: options.mode === 'swarm-pr-review:micro'
					? MICRO_EXPLORER_CANDIDATE_FORMAT_SUFFIX
					: isPrReviewCouncilExplorer
						? COUNCIL_EXPLORER_CANDIDATE_FORMAT_SUFFIX
						: EXPLORER_CANDIDATE_FORMAT_SUFFIX;
		const controllerIdentity = `CONTROLLER-BOUND OUTPUT IDENTITY: ${identity}. Placeholder text such as "workflow_lane" is invalid. ${rowFamilyIdentity}`;
		const knownSuffixes = [
			EXPLORER_CANDIDATE_FORMAT_SUFFIX,
			BASE_EXPLORER_CANDIDATE_FORMAT_SUFFIX,
			MICRO_EXPLORER_CANDIDATE_FORMAT_SUFFIX,
			COUNCIL_EXPLORER_CANDIDATE_FORMAT_SUFFIX,
		];
		const embeddedKnownSuffixes = knownSuffixes.filter((suffix) =>
			lane.prompt.includes(suffix),
		);
		const expectedSuffixOccurrences =
			lane.prompt.split(formatSuffix).length - 1;
		const isControllerOwnedIdempotent =
			lane.prompt.endsWith(formatSuffix) &&
			lane.prompt.includes(controllerIdentity) &&
			embeddedKnownSuffixes.length === 1 &&
			expectedSuffixOccurrences === 1;
		const controllerIdentityStart = lane.prompt.lastIndexOf(
			controllerIdentity,
			lane.prompt.length - formatSuffix.length,
		);
		const operatorPrompt = isControllerOwnedIdempotent
			? `${lane.prompt.slice(0, controllerIdentityStart)}${lane.prompt.slice(controllerIdentityStart + controllerIdentity.length, -formatSuffix.length)}`.trimEnd()
			: lane.prompt;
		const rejectForbiddenPrReviewOperatorPrompt = (prompt: string): boolean => {
			if (!isPrReviewDiscovery) return false;
			const encouragesVerbatimShellQuoting =
				/(?:\b(?:quote|copy|transcribe|reproduce)\b.{0,80}\b(?:pipeline|shell|command|text)\b.{0,80}\b(?:faithfully|verbatim|exactly|literally)\b|\b(?:faithfully|verbatim|exactly|literally)\b.{0,80}\b(?:quote|copy|transcribe|reproduce)\b.{0,80}\b(?:pipeline|shell|command|text)\b)/i.test(
					prompt,
				);
			const forbidden = [
				prompt.includes(CANDIDATE_HEADERS.base_explorer)
					? 'the canonical base discovery header'
					: null,
				prompt.includes(CANDIDATE_HEADERS.micro_lane)
					? 'the canonical micro discovery header'
					: null,
				/\[CANDIDATE\]/.test(prompt) ? '[CANDIDATE]' : null,
				/\[CLEAN\]/.test(prompt) ? '[CLEAN]' : null,
				encouragesVerbatimShellQuoting
					? 'verbatim shell or pipeline quoting guidance'
					: null,
			].find((value): value is string => value !== null);
			if (!forbidden) return false;
			errors.push(
				`Lane "${lane.id}" operator prompt contains ${forbidden}; PR-review discovery prompts carry content only and the controller injects the authoritative output contract. Remove the format/template text from the lane prompt and retry — the controller appends the authoritative contract automatically.`,
			);
			return true;
		};
		if (isControllerOwnedIdempotent) {
			rejectForbiddenPrReviewOperatorPrompt(operatorPrompt);
			return lane;
		}
		if (embeddedKnownSuffixes.length > 0) {
			const diagnostic = `Lane "${lane.id}" prompt contains an incompatible, duplicate, or controller-unbound explorer output contract for mode "${options.mode ?? 'generic'}"`;
			if (options.failClosed) {
				errors.push(diagnostic);
				return lane;
			}
			logger.log(
				`[dispatch-lanes] applyExplorerFormatSuffix: ${diagnostic}; preserving the caller prompt for generic compatibility`,
			);
			return lane;
		}
		if (rejectForbiddenPrReviewOperatorPrompt(lane.prompt)) return lane;
		const prompt = `${lane.prompt}

${controllerIdentity}${formatSuffix}`;
		if (prompt.length > MAX_PROMPT_CHARS) {
			const diagnostic = `Lane "${lane.id}" prompt plus mandatory explorer output contract is ${prompt.length} chars; max ${MAX_PROMPT_CHARS} (a repo-graph orientation block may have been prepended to common_prompt — retry with orientation: false to exclude it)`;
			if (options.failClosed) {
				errors.push(diagnostic);
				return lane;
			}
			logger.log(
				`[dispatch-lanes] applyExplorerFormatSuffix: lane "${lane.id}" prompt too long ` +
					`(${lane.prompt.length} chars + suffix = ${prompt.length}, max ${MAX_PROMPT_CHARS}); ` +
					`format enforcement skipped — explorer may not emit [CANDIDATE] rows`,
			);
			return lane;
		}
		return { ...lane, prompt };
	});
	return errors.length > 0
		? { ok: false, errors }
		: { ok: true, lanes: formatted };
}

/**
 * #2276: derive the final-response character budget for a PR-review lane from
 * the lane's owned workload. Returns `undefined` for modes without a derived
 * budget (the swarm-pr-feedback modes keep their flat
 * {@link PR_WORKFLOW_PROTOCOL_OUTPUT_MAX_CHARS} guidance).
 */
function prReviewLaneResponseBudgetChars(
	mode: string,
	lane: DispatchLaneSpec,
): number | undefined {
	if (mode === 'swarm-pr-review:base') {
		return PR_REVIEW_BASE_LANE_RESPONSE_BUDGET_CHARS;
	}
	if (mode === 'swarm-pr-review:micro') {
		// Consolidated micro lanes (depth tiers S/M) settle one attestation per
		// owned workflow lane; a single-family micro lane (tier L) owns one.
		const owned = Math.max(1, lane.owned_workflow_lanes?.length ?? 1);
		return Math.min(
			PR_REVIEW_RESPONSE_BUDGET_CEILING_CHARS,
			PR_REVIEW_MICRO_LANE_RESPONSE_BUDGET_CHARS +
				(owned - 1) * PR_REVIEW_MICRO_PER_OWNED_LANE_CHARS,
		);
	}
	if (mode === 'swarm-pr-review:council') {
		return PR_REVIEW_COUNCIL_LANE_RESPONSE_BUDGET_CHARS;
	}
	if (
		mode === 'swarm-pr-review:reviewer' ||
		mode === 'swarm-pr-review:critic'
	) {
		const items = Math.max(0, lane.review_item_ids?.length ?? 0);
		return Math.min(
			PR_REVIEW_RESPONSE_BUDGET_CEILING_CHARS,
			PR_REVIEW_VERDICT_RESPONSE_FLOOR_CHARS +
				items * PR_REVIEW_VERDICT_RESPONSE_PER_ITEM_CHARS,
		);
	}
	return undefined;
}

/**
 * #3362: the critic preflight's reviewer-severity lookup, deliberately
 * null-prototype so an assigned item id that collides with an Object
 * prototype key (toString, constructor, ...) can never resolve an inherited
 * member — an id WITHOUT a settled severity renders bare. Exported through
 * _test_exports for the behavioral pin; reverting to a plain
 * Object.fromEntries object re-fails it.
 */
function ownPropertySeverityLookup(
	derived: Map<string, string>,
): Record<string, string> {
	return Object.assign(Object.create(null), Object.fromEntries(derived));
}

function applyPrWorkflowPromptContract(
	lanes: DispatchLaneSpec[],
	options: {
		mode?: string;
		batchId?: string;
		prHeadSha?: string;
		revisionDigest?: string;
		scope?: string;
		callerFocus?: string;
		/**
		 * Issue #2906: reviewer lanes only. 'A' renders assigned_item_ids in
		 * canonical sorted order, 'B' in the exact reverse, plus a
		 * presentation_order contract line. Undefined is exactly absent —
		 * prompts stay byte-identical to the pre-#2906 rendering.
		 */
		presentationOrder?: 'A' | 'B';
		/**
		 * Issue #2906: critic lanes only. Item ids whose verdicts flipped across
		 * counterbalanced reviewer passes; rendered as an
		 * order_unstable_item_ids line (intersected with the lane's assigned
		 * ids; '(none)' when the intersection is empty). Undefined is exactly
		 * absent — no line is rendered.
		 */
		orderUnstableItemIds?: string[];
		/**
		 * Issue #3310: critic lanes only. Assigned item id -> the reviewer
		 * severity the composed reviewer phase settled for that item, so the
		 * critic knows the exact rank UPHELD must keep. Rendered per item on
		 * its own `reviewer_severity: <id>=<SEVERITY>` line while
		 * assigned_item_ids keeps bare ids (#3358 AC8; a verbatim copy of the
		 * old same-line decoration voided the lane). Ids without an entry get
		 * no line. An absent, undefined, or EMPTY map renders the pre-#3310
		 * byte-shape exactly.
		 */
		reviewerSeverities?: Record<string, string>;
	},
): ApplyCommonPromptResult {
	const mode = options.mode;
	if (
		!mode?.startsWith('swarm-pr-review:') &&
		!mode?.startsWith('swarm-pr-feedback:')
	) {
		return { ok: true, lanes: [...lanes] };
	}
	if (!options.prHeadSha || !options.revisionDigest) {
		return {
			ok: false,
			errors: [
				'PR workflow prompts require controller-verified head and revision bindings',
			],
		};
	}
	const errors: string[] = [];
	// #3358 AC7: recognize our OWN output (exactly contractCard + operator
	// text + one trailing controller block for the current bindings) so
	// re-applying the contract is idempotent. Recognition is an idempotence
	// optimization, NEVER authentication: the recognized controller-owned
	// parts are always discarded and rebuilt from the current options below,
	// and only the extracted operator remainder is linted and reused — forged
	// controller text cannot survive into the composed prompt.
	const contractCardPrefix =
		mode?.startsWith('swarm-pr-review:') === true
			? `${buildPrReviewContractCard()}\n\n`
			: '';
	const CONTRACT_BLOCK_HEADER = '[CONTROLLER-BOUND PR WORKFLOW CONTRACT]';
	const CONTRACT_BLOCK_FOOTER = '[END CONTROLLER-BOUND PR WORKFLOW CONTRACT]';
	const stripControllerOwnedPrompt = (prompt: string): string | null => {
		if (contractCardPrefix === '' || !prompt.startsWith(contractCardPrefix)) {
			return null;
		}
		const withoutCard = prompt.slice(contractCardPrefix.length);
		const blockStart = withoutCard.lastIndexOf(CONTRACT_BLOCK_HEADER);
		if (blockStart < 0) return null;
		const blockEnd = withoutCard.lastIndexOf(CONTRACT_BLOCK_FOOTER);
		if (blockEnd < blockStart) return null;
		const expectedEnd = blockEnd + CONTRACT_BLOCK_FOOTER.length;
		if (expectedEnd !== withoutCard.length) return null;
		const block = withoutCard.slice(blockStart, expectedEnd);
		// The recognized block must bind the CURRENT options; a stale or forged
		// block fails this and stays operator text. The lints reject verdict-row
		// template text, not block text; the residual exposure is bounded by
		// the real block being appended last, where it declares itself
		// authoritative over conflicting caller text (feedback-round wording
		// fix: the lints never claimed to reject block text).
		const modeOk = block.includes(`mode: ${mode}`);
		const headOk =
			options.prHeadSha !== undefined &&
			block.includes(`pr_head_sha: ${options.prHeadSha}`);
		const digestOk =
			options.revisionDigest !== undefined &&
			block.includes(`revision_digest: ${options.revisionDigest}`);
		if (!modeOk || !headOk || !digestOk) return null;
		// Feedback F-006: the composition appends exactly "\n\n" before the
		// block header, so a faithful strip removes exactly that separator;
		// keeping it made every re-application grow the prompt by two
		// characters (6882→6890 over five passes in the review probe) while
		// still passing the exactly-one-block assertion. Removing the exact
		// separator restores the pre-composition text byte-identically.
		const remainder = withoutCard.slice(0, blockStart);
		return remainder.endsWith('\n\n')
			? remainder.slice(0, remainder.length - 2)
			: remainder;
	};
	const contracted = lanes.map((lane) => {
		const lanePrompt = stripControllerOwnedPrompt(lane.prompt) ?? lane.prompt;
		const normalizedMode = classifyControllerTokenField(mode);
		const workflowLane = classifyControllerTokenField(lane.workflow_lane ?? '');
		const prHeadSha = classifyControllerTokenField(options.prHeadSha ?? '');
		const revisionDigest = classifyControllerTokenField(
			options.revisionDigest ?? '',
		);
		const batchId = classifyControllerTokenField(options.batchId ?? '');
		const laneId = classifyControllerTokenField(lane.id);
		const requiresSettlementProvenance =
			options.batchId !== undefined &&
			normalizedMode.ok &&
			(normalizedMode.token === 'swarm-pr-review:base' ||
				normalizedMode.token === 'swarm-pr-review:micro');
		const declaredScope = canonicalizeControllerField(
			options.scope ??
				'the exact checked-out PR revision and repository-defined diff context',
		);
		const callerFocus = canonicalizeControllerField(options.callerFocus ?? '');
		const assignedIdResults = (
			lane.review_item_ids ??
			lane.feedback_item_ids ??
			[]
		).map((itemId) => classifyControllerTokenField(itemId));
		const invalidAssignedId = assignedIdResults.find((result) => !result.ok);
		if (
			!normalizedMode.ok ||
			!prHeadSha.ok ||
			!revisionDigest.ok ||
			(requiresSettlementProvenance && (!batchId.ok || !laneId.ok))
		) {
			errors.push(
				`Lane "${lane.id}" mandatory PR workflow contract requires non-empty single-token mode, pr_head_sha, revision_digest, and (for base/micro lanes) batch/lane provenance after controller sanitization`,
			);
			return lane;
		}
		if (!workflowLane.ok && workflowLane.reason === 'multiple') {
			errors.push(
				`Lane "${lane.id}" workflow_lane must be exactly one token after controller sanitization`,
			);
			return lane;
		}
		if (invalidAssignedId) {
			errors.push(
				`Lane "${lane.id}" assigned_item_ids must contain exactly one token per item after controller sanitization`,
			);
			return lane;
		}
		// #3310 (AC8): reviewer/critic operator prompts carry content only. A
		// verdict-row template embedded in the operator prompt competes with the
		// injected contract card (wrong-arity retries, #3275 RC4) — reject it
		// side-effect-free, before any contract is appended or gate ownership is
		// published. A mid-sentence prose mention of the marker word — with no
		// marker-pipe row shape anywhere in the text — is NOT rejected; a line
		// consisting of the bare marker IS rejected, because the parser accepts
		// it as an (arity-1) row (#3335).
		const prReviewVerdictTemplateToken =
			normalizedMode.token === 'swarm-pr-review:reviewer'
				? '[REVIEWED]'
				: normalizedMode.token === 'swarm-pr-review:critic'
					? '[CRITIC]'
					: null;
		// Whitespace-tolerant and grammar-derived (#3335): the parser accepts a
		// marker followed by ANY String.prototype.trim() whitespace run before
		// the pipe (U+3000, U+00A0, U+FEFF, U+202F, a lone \r, ...), so the row
		// arm calls the parser itself via firstPrReviewVerdictRowTemplateLine —
		// any line that parses as a live row rejects the prompt. The second arm
		// keeps the anywhere-in-text anti-teaching shape (a marker-pipe fragment
		// mid-sentence teaches the format even though it would not parse as a
		// row); its whitespace class is trim-whitespace minus `\n` — the one
		// character the transport's `/\r?\n/` line-split guarantees to break on
		// (a lone `\r` stays in-line and is trimmable, so it belongs IN the
		// class; a CRLF `\r` never reaches it because `\n` ends the run).
		// Checked on every operator-controlled channel that reaches the lane
		// prompt: lane.prompt AND callerFocus, which is rendered verbatim after
		// the authoritative card.
		if (prReviewVerdictTemplateToken) {
			const kind =
				prReviewVerdictTemplateToken === '[REVIEWED]'
					? ('reviewer' as const)
					: ('critic' as const);
			const markerPipeAnywhere = new RegExp(
				`\\[${prReviewVerdictTemplateToken.slice(1, -1)}\\][^\\S\\n]*\\|`,
			);
			const operatorChannels: Array<[string, string]> = [
				['lane prompt', lanePrompt],
				['caller scope', options.callerFocus ?? ''],
			];
			const offending = operatorChannels.find(
				([, text]) =>
					firstPrReviewVerdictRowTemplateLine(text, kind) !== null ||
					markerPipeAnywhere.test(text),
			);
			if (offending) {
				errors.push(
					`Lane "${lane.id}" operator ${offending[0]} contains ${prReviewVerdictTemplateToken} | verdict-row template text; PR-review reviewer and critic prompts carry content only and the controller injects the authoritative output contract. Remove the format/template text from the lane prompt and retry.`,
				);
				return lane;
			}
		}
		const fallbackChecklist = normalizedMode.token.endsWith(':reviewer')
			? 're-read every assigned candidate at its exact location; prove classification, reachability, mitigation, severity, and falsification path'
			: normalizedMode.token.endsWith(':critic')
				? 'challenge every assigned verdict for evidence, reachability, mitigation, severity, coherence, and required report changes'
				: 'inspect the bound scope using the complete repository-defined contract for this lane';
		const ownedLaneResults = lane.owned_workflow_lanes?.length
			? lane.owned_workflow_lanes.map((owned) =>
					classifyControllerTokenField(owned),
				)
			: undefined;
		const invalidOwnedLane = ownedLaneResults?.find((result) => !result.ok);
		if (invalidOwnedLane) {
			errors.push(
				`Lane "${lane.id}" owned_workflow_lanes must contain exactly one token per item after controller sanitization`,
			);
			return lane;
		}
		const ownedLanes = ownedLaneResults?.map((result) =>
			result.ok ? result.token : '',
		);
		const assignedIds = assignedIdResults.map((result) =>
			result.ok ? result.token : '',
		);
		// Issue #2906: counterbalanced presentation order for reviewer lanes.
		// 'A' renders the canonical (lexicographically sorted) id order, 'B' the
		// exact reverse; absent keeps the caller-declared order verbatim so
		// legacy prompts stay byte-identical. The rendered order covers the
		// controller-owned id list; the contract line additionally instructs the
		// lane to order its candidate prose identically (instruction-mediated —
		// the caller authors the prose before this contract is appended).
		const normalizedModeToken = normalizedMode.ok ? normalizedMode.token : '';
		const presentationOrder =
			normalizedModeToken === 'swarm-pr-review:reviewer' &&
			options.presentationOrder
				? options.presentationOrder
				: undefined;
		const renderedIds = presentationOrder
			? presentationOrder === 'A'
				? [...assignedIds].sort()
				: [...assignedIds].sort().reverse()
			: assignedIds;
		// #3310 / #3358 AC8: critic lanes see each assigned item's reviewer
		// severity on its OWN `reviewer_severity:` line, never decorating the id
		// token (a verbatim copy of `c1 (HIGH)` voided the lane as an
		// unassigned id). Unknown ids get no line; an absent/empty map keeps the
		// pre-#3310 byte-shape exactly.
		const severityEntries =
			options.reviewerSeverities &&
			Object.keys(options.reviewerSeverities).length > 0
				? options.reviewerSeverities
				: undefined;
		const severityLines =
			severityEntries && normalizedModeToken === 'swarm-pr-review:critic'
				? renderedIds.flatMap((id) =>
						severityEntries[id]
							? [`reviewer_severity: ${id}=${severityEntries[id]}`]
							: [],
					)
				: [];
		const severityBlock =
			severityLines.length > 0
				? `\nreviewer_severity lines annotate assigned ids and are never item ids; UPHELD must keep the listed severity.\n${severityLines.join('\n')}`
				: '';
		const orderLine = presentationOrder
			? `\npresentation_order: ${presentationOrder} (${presentationOrder === 'A' ? 'canonical' : 'reversed'}; order candidate prose in this order)`
			: '';
		// Issue #2906: order-unstable flagging for critic lanes — assigned ids
		// whose verdicts flipped across presentation orders, so the critic
		// prioritizes them. Rendered only when the option is supplied; an empty
		// intersection renders the explicit (none) form.
		const unstableAssigned =
			normalizedModeToken === 'swarm-pr-review:critic' &&
			options.orderUnstableItemIds
				? options.orderUnstableItemIds.filter((itemId) =>
						assignedIds.includes(itemId),
					)
				: undefined;
		const unstableLine = unstableAssigned
			? `\norder_unstable_item_ids: ${unstableAssigned.length > 0 ? unstableAssigned.join(', ') : '(none)'}`
			: '';
		const checklist = ownedLanes
			? ownedLanes
					.map(
						(owned) =>
							`[${owned}] ${PR_WORKFLOW_LANE_CHECKLISTS[owned] ?? fallbackChecklist}`,
					)
					.join(' ')
			: (PR_WORKFLOW_LANE_CHECKLISTS[
					workflowLane.ok ? workflowLane.token : ''
				] ?? fallbackChecklist);
		const ownedLine = ownedLanes
			? `\nowned_workflow_lanes: ${ownedLanes.join(', ')} — every owned obligation requires its own [CANDIDATE] rows or fully populated [CLEAN] attestation naming that obligation`
			: '';
		const responseBudget = prReviewLaneResponseBudgetChars(
			normalizedMode.token,
			lane,
		);
		const budgetLine =
			responseBudget !== undefined
				? `\nfinal_response_char_budget: ${responseBudget}`
				: '';
		const outputCap = responseBudget ?? PR_WORKFLOW_PROTOCOL_OUTPUT_MAX_CHARS;
		const budgetParagraph =
			responseBudget !== undefined
				? `\nDelivery budget (#2276): Only your final response is bounded: keep the complete final response at or below ${responseBudget} characters. Investigation and tool-call volume are NOT capped by this budget. Spend the budget on the terminal machine-readable rows first: they are non-negotiable, must always fit inside the budget with room to spare, and are emitted before any supporting prose. Verify each target exactly once. Never restate a completed verification and never re-emit a row. The moment analysis is complete, emit the terminal rows immediately.`
				: '';
		const structuredSubmissionParagraph =
			normalizedMode.token === 'swarm-pr-review:base' ||
			normalizedMode.token === 'swarm-pr-review:micro'
				? `\nStructured settlement rule (issues #2384, #2835): call \`submit_pr_review_result\` exactly once with the canonical discovery result${batchId.ok && laneId.ok ? `, using batchId \`${batchId.token}\` and laneId \`${laneId.token}\`` : ''}, and pass revisionDigest \`${revisionDigest.token}\` exactly as rendered here — the receipt contract requires that 64-hex value verbatim and rejects the submission without it — and then stop. The authenticated child delegation remains authoritative and resolves the batch and lane identifiers when omitted. Transcript machine rows are deprecated legacy compatibility only for lanes whose snapped contract explicitly enables them, and a present structured result never falls back because of extra prose, truncation, or transcript incompleteness.`
				: '';
		const budgetCheckpointParagraph =
			structuredSubmissionParagraph ||
			normalizedMode.token === 'swarm-pr-review:council'
				? '\nIf the host stops your execution on a tool-call or duration limit, stop using tools and return the partial rows you already verified. The host records incomplete coverage for a fresh attempt.'
				: '';
		// Pre-seeded statement of the read-only shell classifier's rules
		// (#2276): the same enforcement already runs at tool time for BOTH the
		// pr-review and pr-feedback gates; stating it up front saves the 2-4
		// empirically-discovered rejections each lane otherwise spends.
		// #3310 (AC6): reviewer lanes are told, at dispatch, that the Stage-B
		// STRUCTURED VERDICT LINE mandate does not apply to them. The system
		// prompt is static (createReviewerAgent is mode-less), so this clause is
		// the observable PR-protocol suppression; the Stage-B contract itself
		// stays intact for non-PR reviewers and its consumer.
		const reviewerProtocolClause =
			normalizedMode.token === 'swarm-pr-review:reviewer'
				? `\nPROTOCOL SELECTION (#3310): the Stage-B "STRUCTURED VERDICT LINE" mandate does not apply to this lane. Do not emit a [REVIEWED] | task-<taskId> | VERDICT | summary row — that Stage-B task-keyed row is not this lane's contract; settle only via the live [REVIEWED] rows the contract card specifies for your assigned item ids.`
				: '';
		// #3358 AC1: the critic counterpart. The critic agent prompt is static
		// and PR-free; this clause is the only place the PLAN REVIEW structure
		// is suspended, and only for a bound critic lane.
		const criticProtocolClause =
			normalizedMode.token === 'swarm-pr-review:critic'
				? `\n${CRITIC_PROTOCOL_SELECTION_CLAUSE}`
				: '';
		// Feedback round F-001: the phrase-activated overrides removed from the
		// critic and reviewer agent prompts (#3358 AC1) were also the only
		// suppression the swarm-pr-feedback verdict lanes had — the base
		// controller block header activated them on feedback lanes too (base
		// appended the same header for every mode), so the reviewer Stage-B
		// mandate and the critic PLAN REVIEW structure were suppressed there.
		// The replacement clauses above are gated to swarm-pr-review modes
		// only, which regressed the feedback lanes: the reviewer prompt still
		// mandates the Stage-B task-keyed row and the critic prompt still
		// mandates "Begin directly with PLAN REVIEW", while the feedback gate
		// settles on one phase-specific positive row per item. Re-home the
		// suppression as controller-authored mode-scoped clauses. Stage-b-test
		// originally carried no arm because the test_engineer prompt never had
		// a phrase-activated override (no #3358 regression existed there), but
		// #3645 closed the pre-existing conflict: the test_engineer STATIC
		// prompt mandates task-keyed [TESTED] "STRUCTURED VERDICT LINE" rows
		// while the gate settles stage-b-test lanes on item-keyed [STAGE-B-TEST]
		// rows — the same conflict class that voided reviewer lanes before
		// #3310 built this mechanism — so it now carries the same suspension.
		const FEEDBACK_VERDICT_PROTOCOL_CLAUSES: Record<string, string> = {
			'swarm-pr-feedback:stage-b-reviewer':
				'\nPROTOCOL SELECTION (feedback stage-b): the reviewer prompt\'s Stage-B "STRUCTURED VERDICT LINE" mandate does not apply to this lane. Do not emit a [REVIEWED] | task-<taskId> | VERDICT | summary row — settle only via one positive [STAGE-B-REVIEW] | <item_id> | APPROVE | <notes> row per assigned feedback item, exactly as the controller block and the [STAGE-B-REVIEW] row family require.',
			// #3645: the fourth ordered PR-feedback gate. The test_engineer
			// static prompt's task-keyed [TESTED] verdict mandate conflicts
			// with this gate's item-keyed [STAGE-B-TEST] PASS settlement; the
			// clause is the only controller-authored suppression surface
			// (PR-feedback lanes receive no contract card).
			'swarm-pr-feedback:stage-b-test':
				'\nPROTOCOL SELECTION (feedback stage-b): the test_engineer prompt\'s task-keyed [TESTED] "STRUCTURED VERDICT LINE" mandate does not apply to this lane. Do not emit a [TESTED] | task-<taskId> | VERDICT | summary row — settle only via one positive [STAGE-B-TEST] | <item_id> | PASS | <notes> row per assigned feedback item, exactly as the controller block and the [STAGE-B-TEST] row family require.',
			'swarm-pr-feedback:closeout-reviewer':
				'\nPROTOCOL SELECTION (feedback closeout): the reviewer prompt\'s Stage-B "STRUCTURED VERDICT LINE" mandate does not apply to this lane. Do not emit a [REVIEWED] | task-<taskId> | VERDICT | summary row — settle only via one positive [CLOSEOUT-REVIEW] | <item_id> | APPROVE | <notes> row per assigned feedback item, exactly as the controller block and the [CLOSEOUT-REVIEW] row family require.',
			'swarm-pr-feedback:closeout-critic':
				'\nPROTOCOL SELECTION (feedback closeout): the critic prompt\'s default "Begin directly with PLAN REVIEW" structure does not apply to this lane. Do not produce a PLAN REVIEW of a plan document and do not call get_approved_plan — settle only via one positive [CLOSEOUT-CRITIC] | <item_id> | APPROVE | <notes> row per assigned feedback item, exactly as the controller block and the [CLOSEOUT-CRITIC] row family require.',
			// #3337: the PR_FEEDBACK verification lane runs the base
			// reviewer agent and settles on [FEEDBACK-VERIFIED] rows, so it
			// carries the same Stage-B suspension the other feedback
			// reviewer lanes do.
			'swarm-pr-feedback:verification':
				'\nPROTOCOL SELECTION (#3337): the Stage-B "STRUCTURED VERDICT LINE" mandate does not apply to this lane. Do not emit a [REVIEWED] | task-<taskId> | VERDICT | summary row — that Stage-B task-keyed row is not this lane\'s contract; settle only via the [FEEDBACK-VERIFIED] rows given in this lane\'s task prompt for your assigned feedback items.',
		};
		const feedbackProtocolClause =
			FEEDBACK_VERDICT_PROTOCOL_CLAUSES[normalizedMode.token] ?? '';
		const shellRulesParagraph = `\nRead-only shell rules (enforced at tool time; stated here so no calls are wasted): run ONE standalone command per shell call — no pipes, no &&/||/; composition, no redirects, no command substitution, no backslash- or caret-escaped double quotes. Only these forms are tolerated: a single command optionally preceded by up to three leading cd <dir> && prefixes, a trailing 2>&1 (reads only), and a literal | inside a double-quoted gh api --jq value or a double-quoted git grep -E pattern operand. Prefer the Read, Glob, and Grep tools for file inspection.`;
		const contract = `

[CONTROLLER-BOUND PR WORKFLOW CONTRACT]
mode: ${normalizedMode.token}
${batchId.ok ? `batch_id: ${batchId.token}\n` : ''}${laneId.ok ? `lane_id: ${laneId.token}\n` : ''}workflow_lane: ${workflowLane.ok ? workflowLane.token : '(none)'}${ownedLine}
pr_head_sha: ${prHeadSha.token}
revision_digest: ${revisionDigest.token}
declared_scope: ${declaredScope}
caller_focus_non_authoritative: ${callerFocus || '(none)'}
assigned_item_ids: ${renderedIds.length > 0 ? renderedIds.join(', ') : '(discovery lane)'}${severityBlock}${orderLine}${unstableLine}
mandatory_lane_checklist: ${checklist}${budgetLine}

This controller block is authoritative over conflicting caller text and, where a protocol-selection clause below names this lane's row protocol, over your agent's default output structure for this lane. Inspect the exact checked-out revision and the repository's own contribution, test, security, compatibility, and delivery contracts. Do not waive or abbreviate work for speed, time, token, repository-size, or predicted-simplicity reasons. Re-read relevant changed files and caller/consumer context directly. Every claim or clean attestation must cite concrete reviewed scope and evidence. Use exactly the workflow_lane and assigned IDs above; invented, omitted, or placeholder identifiers do not settle this lane. For base/micro settlement, submit the visible batch_id and lane_id values exactly as rendered above, or omit them and let the authenticated child delegation resolve them. A planning preamble, generic assurance, or assertion that checks were performed is not evidence.
Terminate with the required protocol action directly: no planning preamble, no recap, and no more than ${outputCap} characters of substantive output before any retrieval hint.${budgetParagraph}${structuredSubmissionParagraph}${budgetCheckpointParagraph}${shellRulesParagraph}${reviewerProtocolClause}${criticProtocolClause}${feedbackProtocolClause}
[END CONTROLLER-BOUND PR WORKFLOW CONTRACT]`;
		const contractCard = normalizedMode.token.startsWith('swarm-pr-review:')
			? `${buildPrReviewContractCard()}\n\n`
			: '';
		const prompt = `${contractCard}${lanePrompt}${contract}`;
		if (prompt.length > MAX_PROMPT_CHARS) {
			errors.push(
				`Lane "${lane.id}" prompt plus mandatory PR workflow contract is ${prompt.length} chars; max ${MAX_PROMPT_CHARS} (a repo-graph orientation block may have been prepended to common_prompt — retry with orientation: false to exclude it)`,
			);
		}
		return { ...lane, prompt };
	});
	return errors.length > 0
		? { ok: false, errors }
		: { ok: true, lanes: contracted };
}

function findDuplicateLaneIds(lanes: DispatchLaneSpec[]): string[] {
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	for (const lane of lanes) {
		if (seen.has(lane.id)) duplicates.add(lane.id);
		seen.add(lane.id);
	}
	return [...duplicates];
}

/**
 * Issue #3358 AC8/AC11 / #3341: side-effect-free PR_REVIEW council/reviewer/
 * critic lane admission — pure input validation over the dispatch args, run
 * before gate activation/binding so a refused batch leaves no durable
 * workflow state. Checks, per lane: no owned_workflow_lanes (discovery-only
 * feature), the resolved role is in PR_REVIEW_PHASE_ADMITTED_ROLES[phase]
 * (exact membership — never a prefix), the agent is launchable on this host
 * (#3311 ghost owners), and, for the critic phase, that the registered critic
 * agent was NOT registered with a custom prompt (its output contract cannot
 * be mechanically verified to emit [CRITIC] rows).
 */
function assertPrReviewPhaseLaneAdmission(
	mode: string,
	lanes: readonly DispatchLaneSpec[],
	context: { sessionID?: string },
	generatedAgentNames: readonly string[],
): void {
	const phase = mode.endsWith(':council')
		? 'council'
		: mode.endsWith(':reviewer')
			? 'reviewer'
			: mode.endsWith(':critic')
				? 'critic'
				: null;
	if (!phase) return;
	if (lanes.some((lane) => lane.owned_workflow_lanes)) {
		throw new Error(
			`BLOCKED: PR_REVIEW ${phase} lanes must not declare owned_workflow_lanes; depth-tier consolidation applies only to base and micro discovery lanes`,
		);
	}
	const admittedRoles = PR_REVIEW_PHASE_ADMITTED_ROLES[phase];
	for (const lane of lanes) {
		const role = resolveGeneratedAgentRole(lane.agent, generatedAgentNames);
		if (!admittedRoles.includes(role)) {
			throw new Error(
				`BLOCKED: PR_REVIEW ${phase} lane "${lane.id}" uses invalid role "${role || lane.agent}"${phase === 'critic' ? ' — PR critic lanes must use the critic agent (critic_finding_validator and other critic-family roles cannot emit [CRITIC] rows)' : ` — PR ${phase} lanes must use one of: ${admittedRoles.join(', ')}`}`,
			);
		}
		// Issue #3311 (ghost owners): validate the agent BEFORE the validation
		// batch is recorded. launchAsyncLane would reject this agent after the
		// record exists, leaving an owner lane with no delegation record that
		// N-of-M admission correctly refuses (the #3101 silence constraint)
		// but that should never have been declared an owner at all.
		const agentValidation = validateLaneAgent(lane.agent, context);
		if (!agentValidation.ok) {
			throw new Error(
				`BLOCKED: PR_REVIEW ${phase} lane "${lane.id}" agent "${lane.agent}" is not launchable on this host: ${agentValidation.error}`,
			);
		}
		// #3358 AC3: PR critic lanes require the built-in critic prompt. The
		// provenance record is captured at registration (createAgents), so
		// this adds no filesystem I/O to the dispatch path; the registry
		// matches names case-insensitively, so the lookup does too.
		if (phase === 'critic') {
			const registeredName = generatedAgentNames.find(
				(name) => name.toLowerCase() === lane.agent.trim().toLowerCase(),
			);
			const provenance = registeredName
				? criticPromptProvenance(registeredName)
				: undefined;
			if (provenance?.replaced || provenance?.appended) {
				throw new Error(
					`BLOCKED: PR_REVIEW critic lane "${lane.id}" cannot use agent "${lane.agent}" — it was registered with a custom critic prompt (${provenance.replaced ? 'replacement critic.md' : 'append critic_append.md'}); its output contract cannot be mechanically verified to emit [CRITIC] rows. Remove the custom prompt file from the opencode-swarm prompts directory and restart OpenCode, or run the review without PR critic lanes`,
				);
			}
		}
	}
}

function scheduleSessionCleanup(session: SessionOps, sessionId: string): void {
	// #2123: teardown awaits a graceful `session.abort()` (so opencode flushes
	// the final part/message) before the cascade-delete, closing the FOREIGN KEY
	// constraint race. Fire-and-forget — the ordering holds inside the unit.
	void teardownEphemeralSession(session, sessionId);
}

function cleanupAsyncLaunchSession(
	session: SessionOps,
	sessionId: string,
): void {
	// teardown owns the awaited abort→delete ordering; the prior manual
	// fire-and-forget abort let the delete race opencode's flush (#2123).
	void teardownEphemeralSession(session, sessionId);
}

async function withCollectionDeadline<T>(
	operationPromise: () => Promise<T>,
	deadline: number,
	operation: string,
	hostTimeouts: Set<string>,
	budgetMs?: number,
): Promise<T> {
	const remainingMs = Math.max(0, deadline - _internals.now());
	const allowedMs =
		budgetMs === undefined
			? remainingMs
			: Math.min(remainingMs, Math.max(0, budgetMs));
	const diagnostic = `${operation} exceeded the remaining collect_lane_results budget (${allowedMs}ms)`;
	if (allowedMs === 0) {
		hostTimeouts.add(diagnostic);
		throw new Error(diagnostic);
	}
	try {
		return await withTimeout(operationPromise(), allowedMs, diagnostic);
	} catch (error) {
		if (formatError(error) === diagnostic) hostTimeouts.add(diagnostic);
		throw error;
	}
}

async function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
	controller?: AbortController,
): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => {
					controller?.abort();
					reject(new Error(message));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

function extractText(
	parts: Array<{ type: string; text?: string }> | undefined,
): string {
	if (!Array.isArray(parts)) return '';
	return parts
		.filter((part) => part.type === 'text')
		.map((part) => part.text ?? '')
		.join('\n');
}

function formatError(error: unknown): string {
	if (error instanceof Error) return error.message;
	let text: string;
	if (typeof error === 'string') {
		text = error;
	} else if (typeof error === 'object' && error !== null) {
		try {
			text = JSON.stringify(error);
		} catch {
			text = String(error);
		}
	} else {
		text = String(error);
	}
	return boundErrorString(text);
}

function boundErrorString(text: string): string {
	if (text.length <= MAX_ERROR_CHARS) return text;
	return `${text.slice(0, MAX_ERROR_CHARS)}${ERROR_TRUNCATION_SUFFIX}`;
}

function isoNow(): string {
	return new Date(_internals.now()).toISOString();
}

function buildLaneSessionCreateArgs(
	directory: string,
	lane: DispatchLaneSpec,
	context: Pick<DispatchLanesExecutionContext, 'sessionID'>,
): {
	body: { parentID?: string; title: string };
	query: { directory: string };
} {
	const parentID = context.sessionID?.trim();
	// Escape parentheses in agent name for title to prevent ambiguous nesting
	const escapedAgent = lane.agent
		.replace(/\(/g, '&#40;')
		.replace(/\)/g, '&#41;');
	return {
		body: {
			...(parentID ? { parentID } : {}),
			title: `${lane.id} (${escapedAgent})`,
		},
		query: { directory },
	};
}

function makeBatchId(): string {
	return `lanes-${_internals.now().toString(36)}`;
}

function promptHash(
	lane: DispatchLaneSpec,
	directory: string,
	batchId: string,
): string {
	return digestText(
		JSON.stringify({
			batchId,
			laneId: lane.id,
			agent: lane.agent,
			directory,
			prompt: lane.prompt.replace(/\r\n/g, '\n'),
		}),
	);
}

function digestText(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

function sleep(ms: number): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

export const dispatch_lanes: ReturnType<typeof createSwarmTool> =
	createSwarmTool({
		description:
			'Dispatch multiple read-only exploration/review lanes concurrently and BLOCK until every lane finishes, returning a structured join result. This blocks the caller until completion; for non-blocking dispatch that lets you keep working while lanes run, prefer dispatch_lanes_async + collect_lane_results and use this blocking variant only when promptAsync is unavailable. Keep each lane prompt compact: send large shared context once via common_prompt (or have lanes read it from a file by absolute path) instead of inlining it into every lane prompt. A bounded repo-graph orientation block is prepended to common_prompt by default when the graph is fresh and relevant (set orientation: false to disable).',
		args: {
			lanes: DispatchLanesArgsSchema.shape.lanes,
			common_prompt: DispatchLanesArgsSchema.shape.common_prompt,
			max_concurrent: DispatchLanesArgsSchema.shape.max_concurrent,
			timeout_ms: DispatchLanesArgsSchema.shape.timeout_ms,
			orientation: DispatchLanesArgsSchema.shape.orientation,
		},
		execute: async (args: unknown, directory: string, ctx): Promise<string> => {
			const result = await executeDispatchLanes(args, directory, {
				callerAgent: getContextAgent(ctx),
				sessionID: getContextSessionID(ctx),
			});
			return JSON.stringify(result, null, 2);
		},
	});

export const dispatch_lanes_async: ReturnType<typeof createSwarmTool> =
	createSwarmTool({
		description:
			'Launch multiple read-only advisory lanes with OpenCode promptAsync and return IMMEDIATELY with a batch id and lane session handles (non-blocking). launch_timeout_ms only bounds session creation and promptAsync acceptance; it is NOT a lane runtime timeout. After launching, keep working on non-dependent investigation while lanes run — poll incrementally with collect_lane_results (wait omitted or false) to process settled lanes as they complete, or use wait: true only at workflow boundaries where all results are needed. Keep each lane prompt compact: send large shared context once via common_prompt (or have lanes read it from a file by absolute path) instead of inlining it into every lane prompt, which can produce oversized or malformed tool-call JSON. A bounded repo-graph orientation block is prepended to common_prompt by default when the graph is fresh and relevant (set orientation: false to disable).',
		args: {
			lanes: DispatchLanesAsyncArgsSchema.shape.lanes,
			common_prompt: DispatchLanesAsyncArgsSchema.shape.common_prompt,
			max_concurrent: DispatchLanesAsyncArgsSchema.shape.max_concurrent,
			launch_timeout_ms: DispatchLanesAsyncArgsSchema.shape.launch_timeout_ms,
			timeout_ms: DispatchLanesAsyncArgsSchema.shape.timeout_ms,
			batch_id: DispatchLanesAsyncArgsSchema.shape.batch_id,
			mode: DispatchLanesAsyncArgsSchema.shape.mode,
			pr_head_sha: DispatchLanesAsyncArgsSchema.shape.pr_head_sha,
			base_sha: DispatchLanesAsyncArgsSchema.shape.base_sha,
			base_ref: DispatchLanesAsyncArgsSchema.shape.base_ref,
			scope: DispatchLanesAsyncArgsSchema.shape.scope,
			trigger_evaluation: DispatchLanesAsyncArgsSchema.shape.trigger_evaluation,
			feedback_inventory: DispatchLanesAsyncArgsSchema.shape.feedback_inventory,
			pr_review_contract_retry:
				DispatchLanesAsyncArgsSchema.shape.pr_review_contract_retry,
			pr_review_wave_stage:
				DispatchLanesAsyncArgsSchema.shape.pr_review_wave_stage,
			pr_review_wave_attempt:
				DispatchLanesAsyncArgsSchema.shape.pr_review_wave_attempt,
			orientation: DispatchLanesAsyncArgsSchema.shape.orientation,
		},
		execute: async (args: unknown, directory: string, ctx): Promise<string> => {
			const result = await executeDispatchLanesAsync(args, directory, {
				callerAgent: getContextAgent(ctx),
				sessionID: getContextSessionID(ctx),
			});
			return JSON.stringify(result, null, 2);
		},
	});

export const collect_lane_results: ReturnType<typeof createSwarmTool> =
	createSwarmTool({
		description:
			'Collect or poll results for a dispatch_lanes_async batch — OBSERVATION ONLY; it can never cancel or abort a lane (issue #2971). A presumed-stale sweep runs on EVERY call: lanes past the stale horizon settle — idle host sessions to stale, unobservable host sessions to a typed liveness error. Supports two modes: (1) non-blocking poll (wait omitted or false) — performs one collection pass (one batched session.status probe, then transcript work under the remaining budget) and returns current lane status plus any settled results while you continue independent work; (2) blocking join (wait: true) — polls until all lanes settle or the collection wait budget expires. The wait budget (timeout_ms) bounds THIS OBSERVER CALL ONLY: its expiry, a missing messages client, or a degraded liveness probe does not cancel, kill, or fail the lanes, is not evidence that a lane died, and never settles anything. timeout_ms: 0 is a valid immediate, non-destructive snapshot. Any unsettled lane is reported in pending_lanes (batch_id, lane_id, stored status, output_ref when one exists) regardless of include_pending, so outstanding work is never silently omitted. If a collection returns pending lanes, poll again first — busy/retry host status is live evidence, not failure. Cancellation is a distinct, explicit, authorized, potentially destructive action: use cancel_lane_batch (confirm: true + reason), never this collector; cancel_pending is a deprecated no-op request answered with typed cancellation_refused guidance. An explicit operator cancellation settles as the distinct operator_cancelled class — never liveness. Busy/retry lanes do not become stale solely because they run for a long time; any lane pending for minutes carries an alert-only pending_liveness diagnostic (lane id, elapsed ms, host session status, stalledSuspect, degradedReason) that never cancels anything or proves provider failure. A lane whose backing session records a terminal provider error (quota/billing/auth) AND produced no output AND has an over turn (a completed timestamp, or an idle host) settles immediately with the classified reason instead of staying pending — as failed, or as cancelled when the host reports the turn was aborted. A lane that produced output, or whose turn may still be retrying, keeps polling. Host-exhausted PR-review discovery attempts report unsettled_coverage. Retry the same unresolved dimensions on the same head under the workflow retry policy. Any output_ref is partial context for the retry. Does not advance workflow gates.',
		args: {
			batch_id: CollectLaneResultsArgsSchema.shape.batch_id,
			wait: CollectLaneResultsArgsSchema.shape.wait,
			timeout_ms: CollectLaneResultsArgsSchema.shape.timeout_ms,
			include_pending: CollectLaneResultsArgsSchema.shape.include_pending,
			cancel_pending: CollectLaneResultsArgsSchema.shape.cancel_pending,
		},
		execute: async (args: unknown, directory: string, ctx): Promise<string> => {
			const result = await executeCollectLaneResults(args, directory, {
				sessionID: getContextSessionID(ctx),
			});
			return JSON.stringify(result, null, 2);
		},
	});

function getContextAgent(ctx: unknown): string | undefined {
	if (!ctx || typeof ctx !== 'object') return undefined;
	const value = (ctx as Record<string, unknown>).agent;
	return typeof value === 'string' ? value : undefined;
}

function getContextSessionID(ctx: unknown): string | undefined {
	if (!ctx || typeof ctx !== 'object') return undefined;
	const value = (ctx as Record<string, unknown>).sessionID;
	return typeof value === 'string' ? value : undefined;
}
