import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { loadPluginConfigWithMeta } from '../config/index.js';
import {
	KnowledgeConfigSchema,
	stripKnownSwarmPrefix,
} from '../config/schema.js';
import { observeReceiptTransition } from '../health/learning-health';
import { sanitizeDiagnosticText } from '../scope/path-identity.js';
import { directiveResolution } from './directive-resolution.js';
import { extractPhaseIdFromLabel } from './extractors.js';
import {
	type ArchiveCodec,
	type ArchiveCommitments,
	type ArchivePrefixCommitment,
	addCanonicalRecord,
	addIdentity,
	commitViews,
	describeArchiveFault,
	isPlainRecord,
	type LoadedArchives,
	loadArchives,
	planArchiveAppend,
	readArchivedTraces,
	readArchiveRows,
	removeIdentity,
	restoreAllStep,
	stableReceiptJson,
	startCanonicalDigest,
	warmArchiveViews,
	writeArchivePlan,
} from './knowledge-receipt-archive.js';
import {
	describeFullJournal,
	scopeText,
	truncateCodePoints,
} from './knowledge-receipt-capacity.js';
import {
	appendFsynced,
	atomicWriteFsynced,
	RECEIPT_CUTOVER_VERSION,
	RECEIPT_SCHEMA_VERSION,
	type ReceiptLedgerPaths,
	ReceiptStoreError,
	type ReceiptStoreErrorCode,
	readBytesIfPresent,
	readUtf8IfPresent,
	receiptRecordHash,
	resolveReceiptLedgerPaths,
	withReceiptLedgerLock,
} from './knowledge-receipt-ledger-storage.js';
import {
	emitKnowledgeReceiptTransition,
	type KnowledgeReceiptObservationReasonCode,
	type KnowledgeReceiptTransitionObservation,
} from './knowledge-receipt-observability.js';
import { captureCorruptJournal } from './knowledge-receipt-quarantine.js';
import {
	isGateRow,
	planRetention,
	selectArchivableLifecycles,
} from './knowledge-receipt-retention.js';

// #3767: re-export the typed request-rejection code union so receipt
// consumers can import it from the ledger surface they already use.
export type { ReceiptRequestRejectionCode } from './knowledge-receipt-ledger-storage.js';

/**
 * Canonical terminal-outcome vocabulary for the authoritative receipt ledger
 * (issue #2032). This is the single declaration the outcome-aware consumers
 * import and derive from: the shared validator (`VALID_OUTCOMES`), the
 * collectors, the application and phase gates, the counter rollups, the
 * scoring signal, and the diagnostics. (The curator consumes outcomes only
 * through the derived signal and counter rollups — it does not switch on
 * this set directly.) Semantics: `applied` = followed (positive signal;
 * reviewer VERIFIED maps here); `ignored` = judged relevant but deliberately
 * not followed (negative signal, policy consequences retained);
 * `contradicted` = current authority disproves (negative); `violated` =
 * runtime violation (negative, blocks phase completion until remediated);
 * `n_a` = not applicable to the current action (neutral — clears only the
 * acknowledgement/applicability obligation, never proves application, never
 * feeds promotion evidence).
 */
export type ReceiptOutcome =
	| 'applied'
	| 'ignored'
	| 'contradicted'
	| 'violated'
	| 'n_a';

/** Runtime set form of {@link ReceiptOutcome} — derive, never redeclare. */
export const RECEIPT_TERMINAL_OUTCOMES: ReadonlySet<ReceiptOutcome> =
	new Set<ReceiptOutcome>([
		'applied',
		'ignored',
		'contradicted',
		'violated',
		'n_a',
	]);

/**
 * Canonical terminal-source taxonomy (issue #2032). `source` answers WHO
 * produced the terminal as a provenance class, while the separate `agent`
 * field records the agent identity. Storage stays permissive (`string`) for
 * legacy tolerance: a legacy record with an absent or ambiguous source is
 * preserved as `'unknown'` and is never coerced to delegate, ignored, or any
 * other class. New producers must stamp one of the closed values below.
 */
export type ReceiptSourceCode =
	| 'delegate'
	| 'reviewer'
	| 'architect'
	| 'architect_marker'
	| 'test_engineer'
	| 'phase_override'
	| 'application_gate_staleness_release'
	| 'application_gate_denial_limit_release'
	| 'application_gate_session_reset_release'
	| 'manual'
	| 'migration'
	| 'unknown';

/** Closed set form of {@link ReceiptSourceCode}. */
export const CANONICAL_RECEIPT_SOURCES: ReadonlySet<string> = new Set([
	'delegate',
	'reviewer',
	'architect',
	'architect_marker',
	'test_engineer',
	'phase_override',
	'application_gate_staleness_release',
	'application_gate_denial_limit_release',
	'application_gate_session_reset_release',
	'manual',
	'migration',
	'unknown',
]);

/**
 * Receipt sources that count as INDEPENDENT corroboration for shared-knowledge
 * promotion evidence (#3820 H1(b)): only a source representing a DIFFERENT
 * ROLE applying the lesson than the one that authored it may satisfy the
 * `validated_terminal_applications` promotion gate.
 *
 * Everything outside this allowlist FAILS CLOSED:
 *  - `delegate` — the author's own self-report, never independent;
 *  - `architect_marker` — an architect ACKNOWLEDGMENT, not an application;
 *  - the three `application_gate_*_release` classes — staleness /
 *    denial-count escape hatches, stored as gate releases rather than
 *    terminal applications;
 *  - `manual`, `migration`, `phase_override` — legacy/ambiguous provenance,
 *    not proof of independence;
 *  - `unknown` / absent source — legacy ambiguity is not proof of
 *    independence.
 *
 * The documented `promotion_min_terminal_applications: 0` operator opt-out is
 * the compatibility escape, not a source on this list.
 */
export const INDEPENDENT_RECEIPT_SOURCES: ReadonlySet<string> = new Set([
	'reviewer',
	'architect',
	'test_engineer',
]);

/**
 * Normalize a would-be terminal source to the canonical taxonomy (issue
 * #2032 review F-001): a canonical value passes through verbatim; anything
 * else (absent, whitespace, out-of-taxonomy string such as a legacy agent
 * name) becomes the honest `'unknown'` class. Deliberately NOT a hard
 * reject — storage stays permissive for legacy tolerance, and reads of the
 * historical journal remain unchanged; only NEW commit boundaries normalize.
 */
export function normalizeReceiptSource(value: unknown): string {
	if (typeof value !== 'string') return 'unknown';
	const trimmed = value.trim();
	return CANONICAL_RECEIPT_SOURCES.has(trimmed) ? trimmed : 'unknown';
}

export interface ReceiptPredicateCheck {
	predicate: string;
	result: 'pass' | 'fail' | 'error';
	detail: string;
}

export interface ReceiptTerminal {
	outcome: ReceiptOutcome;
	source: string;
	reason?: string;
	predicate_check?: ReceiptPredicateCheck;
	event_id: string;
	committed_at: string;
	authorized_transition?: {
		actor: 'manual-override' | 'reviewer-remediation' | 'phase-override';
		reason: string;
		previous_event_id: string;
		previous_outcome?: ReceiptOutcome;
	};
}

export interface ReceiptApplicationMarker {
	outcome: ReceiptOutcome;
	source: string;
	reason?: string;
	event_id: string;
	committed_at: string;
}

export interface ReceiptGateRelease {
	source: string;
	reason?: string;
	event_id: string;
	committed_at: string;
	membership_event_id: string;
}

export interface ReceiptMembership {
	trace_id: string;
	entry_id: string;
	session_id: string;
	phase?: string;
	/** Stable numeric phase id (#2947); explicit-only at commit, except for the recall that ends a repair. Legacy rows are undefined until backfilled. */
	phase_id?: number;
	task_id?: string;
	agent?: string;
	critical: boolean;
	rank?: number;
	score?: number;
	committed_at: string;
	membership_event_id: string;
	grace_days: number;
	phase_close_intent_at?: string;
	phase_closed_at?: string;
	terminal?: ReceiptTerminal;
	/** Append-only audited terminal transitions; `terminal` is the current gate state. */
	terminal_history?: ReceiptTerminal[];
	application_marker?: ReceiptApplicationMarker;
	gate_release?: ReceiptGateRelease;
	cohort_id?: string;
	source_link_id?: string;
	exposure_kind: ReceiptExposureKind;
	origin: 'v2' | 'legacy';
	/** Times a late answer brought this row back from the archive (#4328). */
	archive_revision?: number;
}

export interface ReceiptRepairUncertainty {
	phase: string;
	session_id: string;
	task_id?: string;
	reason: string;
	repair_id: string;
	installed_at: string;
	raw_journal_sha256: string;
	raw_journal_bytes: number;
	salvage_through_seq: number;
	salvage_through_hash: string;
}

/**
 * The audit of a repair block that the architect ended without its recall,
 * because the session of the block has ended (#4386).
 */
export interface RepairBlockRelease {
	release_id: string;
	released_at: string;
	/** The session that released the block. */
	released_by: string;
	reason: string;
	/** What showed that the session has ended. */
	evidence: string;
	session_id: string;
	phase: string;
	repair_id: string;
}

export type ReceiptExposureKind =
	| 'architect_directive'
	| 'delegate_directive'
	| 'manual_recall'
	| 'legacy_unknown';

export interface EmptyTrace {
	trace_id: string;
	session_id: string;
	phase?: string;
	task_id?: string;
	committed_at: string;
	empty_event_id: string;
	grace_days: number;
	phase_close_intent_at?: string;
	phase_closed_at?: string;
	terminal_event_id?: string;
}

export interface PhaseLifecycle {
	phase: string;
	/** Stable numeric phase id (#2947); optional so pre-existing lifecycle rows keep parsing. */
	phase_id?: number;
	session_id: string;
	task_id?: string;
	intent_event_id?: string;
	intent_at?: string;
	closed_event_id?: string;
	closed_at?: string;
}

interface ReceiptAuditSummary {
	original_seq: number;
	original_hash: string;
	event_id: string;
	timestamp: string;
	kind: ReceiptTransitionKind;
	trace_id?: string;
	phase?: string;
	entry_ids?: string[];
	reason_codes?: string[];
}

export type ReceiptTransitionKind =
	| 'membership_committed'
	| 'empty_retrieval_committed'
	| 'terminal_committed'
	| 'terminal_attempt_rejected'
	| 'terminal_attempt_idempotent'
	| 'authorized_transition_committed'
	| 'application_marker_committed'
	| 'gate_release_committed'
	| 'phase_close_intent'
	| 'phase_closed'
	| 'phase_id_backfilled'
	| 'membership_restored'
	| 'repair_uncertainty_installed'
	| 'repair_uncertainty_cleared'
	| 'legacy_imported'
	| 'legacy_unverifiable'
	| 'cutover_completed'
	| 'checkpoint';

interface JournalRecord {
	schema_version: 2;
	cutover_version: 1;
	seq: number;
	prev_hash: string;
	event_id: string;
	timestamp: string;
	kind: ReceiptTransitionKind;
	payload: Record<string, unknown>;
	/**
	 * Parent of each child session that has critical rows (#4364); null when two
	 * sources disagree. It is on the envelope, not in the payload, because
	 * released versions accept an unknown envelope key and refuse an unknown
	 * payload key as corruption.
	 */
	session_parents?: Record<string, string | null>;
	/**
	 * Releases of repair blocks (#4386): one on the record that ends the block,
	 * and the newest ones on a checkpoint. On the envelope for the same reason.
	 */
	repair_releases?: RepairBlockRelease[];
	hash: string;
}

interface ParentIndex {
	/** Sessions with an open gate row. */
	gated: Set<string>;
	/** Children with a recorded parent not checked for replacement, oldest first. */
	candidates: string[];
}

interface LedgerState {
	memberships: Map<string, ReceiptMembership>;
	traceIds: Set<string>;
	emptyTraces: Map<string, EmptyTrace>;
	cutoverCompleted: boolean;
	legacyUnverifiable: boolean;
	legacyTraceRegistry: Set<string>;
	legacyUnverifiableTraceIds: Set<string>;
	phaseLifecycle: Map<string, PhaseLifecycle>;
	repairUncertainties: Map<string, ReceiptRepairUncertainty>;
	/** See `JournalRecord.repair_releases`. Oldest first. */
	repairReleases: RepairBlockRelease[];
	/** See `JournalRecord.session_parents`. */
	sessionParents: Map<string, string | null>;
	/** Built when a new child needs it; undefined after a row can have closed. */
	parentIndex?: ParentIndex;
	auditTail: ReceiptAuditSummary[];
	archiveCommitments: ArchiveCommitments;
	/** Loaded and checked archive files; undefined until a caller needs them. */
	archives?: ReceiptArchives;
	/** Size of the journal file, kept current across appends. */
	journalBytes: number;
	/** Size of the checkpoint record the journal starts with, else 0. */
	checkpointBytes: number;
	/** No append may take the journal past this size. */
	journalLimit: number;
	lastSeq: number;
	lastHash: string;
	recordCount: number;
	observations: KnowledgeReceiptTransitionObservation[];
}

export type ReceiptUnavailable = {
	ok: false;
	code: ReceiptStoreErrorCode | 'legacy_unverifiable';
	detail: string;
	/** Compatibility alias for hook responses that surface typed uncertainty. */
	uncertainty: string;
	/** The journal is at a size limit; `detail` names the step that frees space. */
	journal_full?: true;
	/** A repair block refuses; `detail` names its session, its phase and the way out. */
	repair_block?: true;
};

class ReceiptJournalFullError extends ReceiptStoreError {
	constructor(message: string) {
		super('receipt_policy_rejected', message);
	}
}

class ReceiptRepairBlockError extends ReceiptStoreError {
	constructor(message: string) {
		super('receipt_policy_rejected', message);
	}
}

export type ReceiptLedgerResult<T> = ({ ok: true } & T) | ReceiptUnavailable;

/**
 * #2965: permanent identity-conflict codes for the empty-trace immutability
 * rule. The conflict itself stays legitimate — only its category changes: a
 * deterministic policy rejection must never ride the retry-inviting
 * `store_unavailable` store channel (AGENTS.md invariant 9).
 */
export type ReceiptEmptyTraceConflictCode =
	| 'wrong_task'
	| 'wrong_phase'
	| 'duplicate_conflicting_terminal';

/** #2965: typed rejection for a conflicting `'none'`-sentinel re-file. */
export type ReceiptEmptyTraceConflict = {
	ok: false;
	code: ReceiptEmptyTraceConflictCode;
	detail: string;
};

export type CommitEmptyRetrievalResult =
	| { ok: true; event_id: string; terminal_event_id: string }
	| ReceiptEmptyTraceConflict
	| ReceiptUnavailable;

const GENESIS_HASH = 'GENESIS';
const MAX_JOURNAL_RECORDS = 2_000;
const MAX_AUDIT_TAIL_RECORDS = 256;
const MAX_JOURNAL_BYTES = 32 * 1024 * 1024;
/**
 * New exposures stop here. The rest is kept for answers, releases and phase
 * closes, so a full journal can never block the work that empties it.
 */
const EXPOSURE_JOURNAL_BYTES = 28 * 1024 * 1024;
/** A repair that leaves less room than this for new receipts says what is next. */
const NEW_RECEIPT_RESERVE_BYTES = 256 * 1024;
/** Size pressure starts at the high mark and stops at the low mark. */
const JOURNAL_HIGH_BYTES = 3 * 1024 * 1024;
const JOURNAL_LOW_BYTES = 1.5 * 1024 * 1024;
/** Growth since the last checkpoint before size pressure runs again. */
const PRESSURE_RERUN_BYTES = 1024 * 1024;
/** Only an explicit repair reads a journal above MAX_JOURNAL_BYTES. */
const MAX_RECOVERY_JOURNAL_BYTES = 128 * 1024 * 1024;
/** Rows released by time alone wait for a batch, to avoid small rewrites. */
const AGED_BATCH_ROWS = 256;
const MAX_LIVE_CLOSED_LIFECYCLES = 1_000;
const MAX_ARCHIVE_RECORDS = 10_000;
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_LEGACY_BYTES = 32 * 1024 * 1024;
const DEFAULT_RECEIPT_GRACE_DAYS = 7;
/** Longest list of dropped scopes that a repair reports. */
const MAX_DROPPED_SCOPES = 20;
/** A repair that needs more blocks than this for dropped directives refuses. */
const MAX_REPAIR_BLOCKS = 5_000;
/** Releases of repair blocks that the journal keeps, the newest ones. */
const MAX_REPAIR_RELEASES = 200;
const MAX_RELEASE_REASON_CHARS = 500;
/** A session that did nothing for this long counts as ended. */
const SESSION_ENDED_IDLE_MS = 7 * 86_400_000;
/** Blocks that one text or result names. */
const MAX_NAMED_BLOCKS = 5;
/** Children beyond this get no parent, so their critical rows stay live. */
const MAX_SESSION_PARENTS = 1_000;
/** Event id prefix of a phase close that a parent session made for a child. */
const PARENT_CLOSE_PREFIX = 'parent-close:';
/** Event id prefix of the record that releases a repair block. */
const BLOCK_RELEASE_PREFIX = 'repair-release:';
const keyOf = (traceId: string, entryId: string): string =>
	`${traceId.length}:${traceId}${entryId}`;
const emptyKeyOf = (traceId: string, sessionId: string): string =>
	`${traceId.length}:${traceId}${sessionId}`;
// #2965: bounded, sanitized rendering for empty-trace conflict details.
// Every dynamic component passes through the canonical single-line sanitizer
// (the same helper the wrong_session detail uses) plus code-point-safe
// truncation, so control/bidi characters are neutralized, a truncation
// boundary can never split a surrogate pair, and a truncated value is
// visibly partial ('…'). Every rendered component is length-bounded, so the
// detail stays bounded for arbitrary inputs, and the axis sentence is always
// emitted in full (no tail slice exists to elide it).
const MAX_CONFLICT_ID_CHARS = 40;
const MAX_CONFLICT_FIELD_CHARS = 64;
// Quote doubling via split/join — never a quote-bearing regex literal, which
// desyncs the naive string/comment lexers used by the repo's source scanners.
const doubleSingleQuotes = (value: string): string =>
	value.split("'").join("''");
const renderConflictValue = (value: string | undefined): string =>
	value === undefined
		? 'omitted'
		: `'${doubleSingleQuotes(
				sanitizeDiagnosticText(
					truncateCodePoints(value, MAX_CONFLICT_FIELD_CHARS),
				),
			)}'`;
const renderConflictId = (value: string): string =>
	sanitizeDiagnosticText(truncateCodePoints(value, MAX_CONFLICT_ID_CHARS));
const phaseLifecycleKey = (
	phase: string,
	sessionId: string,
	taskId?: string,
): string =>
	`${sessionId.length}:${sessionId}${phase.length}:${phase}${
		taskId === undefined ? 'u:' : `s:${taskId.length}:${taskId}`
	}`;
const repairUncertaintyKey = (phase: string, sessionId: string): string =>
	`${sessionId.length}:${sessionId}${phase.length}:${phase}`;

/**
 * #2947 phase identity: one rule for every membership/lifecycle match.
 * With a stable phase id available, a record matches by (1) explicit
 * `phase_id`, or — for id-less rows — (2) the id parsed from its immutable
 * stored label. The verbatim-label arm (3) is BASE-PARITY and unconditional:
 * the stable id EXTENDS matching (it recovers rows whose label drifted after
 * commit — the status and cursor skews #2947 fixes); it never NARROWS base
 * label matching. Narrowing would re-open the closing window: an injection
 * after phase N's last task completes is stamped with the cursor-advanced id
 * N+1, and phase_complete(N)'s gate must still see it (base did — reviewed
 * four ways on PR #2984). Without a queried id the match is exactly base's
 * verbatim-label equality.
 */
function membershipMatchesPhaseIdentity(
	membership: { phase?: string; phase_id?: number },
	phase: string,
	phaseId: number | undefined,
): boolean {
	if (phaseId === undefined) return membership.phase === phase;
	if (membership.phase_id === phaseId) return true;
	if (
		membership.phase_id === undefined &&
		extractPhaseIdFromLabel(membership.phase) === phaseId
	)
		return true;
	return membership.phase === phase;
}

/**
 * #4183: receipt-filing phase tolerance. The knowledge_receipt tool exposes
 * only a free-form `phase` string — there is no phase_id argument and no
 * server-side plan resolution on that path — while the exposure side stamps
 * memberships with the full composed plan label ("Phase 3: <name> [STATUS]").
 * A filer who honestly abbreviates that label to "3" or "Phase 3" therefore
 * failed the verbatim arm and was PERMANENTLY rejected wrong_phase (field:
 * 2026-12-12..14, every orchestrator filing across tasks and plan
 * generations; delegates passed only because the delegate-ack collector
 * files with phase undefined, which skips the check entirely). Id-equivalence
 * EXTENDS matching in the #2947 spirit — it never narrows: verbatim still
 * wins, an id-equal short form is accepted, and an id-UNEQUAL or unparsable
 * label still rejects, so the cross-phase misattribution fence stays
 * fail-closed.
 */
function receiptFilingPhaseId(label: string): number | undefined {
	const strict = extractPhaseIdFromLabel(label);
	if (strict !== undefined) return strict;
	const trimmed = label.trim();
	if (/^\d+$/.test(trimmed)) {
		const id = Number(trimmed);
		return Number.isSafeInteger(id) && id >= 1 ? id : undefined;
	}
	return undefined;
}

/**
 * #4183: true when the filer's phase label and the membership resolve to the
 * same stable phase id (input side: "Phase 3…" or bare "3"; membership side:
 * explicit phase_id with label-parse fallback). Both sides must parse — a
 * label that carries no id never becomes equivalent.
 */
function receiptPhaseLabelIdEquivalent(
	inputPhase: string,
	membership: { phase?: string; phase_id?: number },
): boolean {
	const inputId = receiptFilingPhaseId(inputPhase);
	if (inputId === undefined) return false;
	const membershipId =
		membership.phase_id ?? extractPhaseIdFromLabel(membership.phase);
	return membershipId === inputId;
}

/**
 * #2947: resolve a lifecycle entry for a phase scope. The exact label key is
 * tried first (cheap), but only trusted when it does not CONTRADICT the
 * caller's phase id — a lifecycle created under a cursor-skewed label can
 * carry a different explicit phase_id than the caller's, and trusting the
 * label hit then would misattribute closure across phases. On contradiction
 * (or label miss), any same-session/task lifecycle whose explicit or
 * label-parsed id matches the scope wins, so a closed phase is found
 * regardless of the label form it was closed under.
 */
function findClosedLifecycleForPhase(
	state: Pick<LedgerState, 'phaseLifecycle'>,
	scope: {
		phase?: string;
		phase_id?: number;
		session_id: string;
		task_id?: string;
	},
): PhaseLifecycle | undefined {
	const labelKey = phaseLifecycleKey(
		scope.phase ?? '',
		scope.session_id,
		scope.task_id,
	);
	const byLabel = state.phaseLifecycle.get(labelKey);
	if (
		byLabel !== undefined &&
		(scope.phase_id === undefined ||
			byLabel.phase_id === undefined ||
			byLabel.phase_id === scope.phase_id)
	)
		return byLabel;
	if (scope.phase_id === undefined) return undefined;
	for (const lifecycle of state.phaseLifecycle.values()) {
		if (
			lifecycle.session_id === scope.session_id &&
			lifecycle.task_id === scope.task_id &&
			(lifecycle.phase_id === scope.phase_id ||
				(lifecycle.phase_id === undefined &&
					extractPhaseIdFromLabel(lifecycle.phase) === scope.phase_id))
		) {
			return lifecycle;
		}
	}
	return undefined;
}

/** True when only a parent session closed this phase for the session. */
function isClosedByParent(lifecycle: PhaseLifecycle): boolean {
	return lifecycle.closed_event_id?.startsWith(PARENT_CLOSE_PREFIX) === true;
}

/**
 * The close that the session made itself. A close by its parent releases old
 * rows, but it must not refuse the session's new rows or its own close: a gate
 * of the session would then open without an answer.
 */
function ownCloseEventId(
	lifecycle: PhaseLifecycle | undefined,
): string | undefined {
	return lifecycle && !isClosedByParent(lifecycle)
		? lifecycle.closed_event_id
		: undefined;
}

/** Closed phases beyond the newest ones live in the archive files (#4328). */
function findArchivedLifecycleForPhase(
	state: LedgerState,
	scope: Parameters<typeof findClosedLifecycleForPhase>[1],
): PhaseLifecycle | undefined {
	// One label can be archived several times under different phase ids, so look
	// at each record, newest first.
	for (const lifecycle of archivedLifecycles(state).reverse()) {
		if (isClosedByParent(lifecycle)) continue;
		const found = findClosedLifecycleForPhase(
			{
				phaseLifecycle: new Map([
					[
						phaseLifecycleKey(
							lifecycle.phase,
							lifecycle.session_id,
							lifecycle.task_id,
						),
						lifecycle,
					],
				]),
			},
			scope,
		);
		if (found) return found;
	}
	return undefined;
}

/** The lifecycle of one scope, from the journal, else from the archive files. */
const findLifecycle = (
	state: LedgerState,
	scope: Parameters<typeof findClosedLifecycleForPhase>[1],
): PhaseLifecycle | undefined =>
	findClosedLifecycleForPhase(state, scope) ??
	findArchivedLifecycleForPhase(state, scope);

/**
 * An archived row as it would be now if it had stayed live: a phase that was
 * closed after the row left the journal is closed for the row too.
 */
function withLaterPhaseClose(
	state: LedgerState,
	row: ReceiptMembership,
): ReceiptMembership {
	if (row.phase_closed_at) return row;
	for (const lifecycle of [
		...state.phaseLifecycle.values(),
		...archivedLifecycles(state),
	]) {
		if (
			lifecycle.closed_at &&
			lifecycle.session_id === row.session_id &&
			lifecycle.task_id === row.task_id &&
			Date.parse(lifecycle.closed_at) >= Date.parse(row.committed_at) &&
			membershipMatchesPhaseIdentity(row, lifecycle.phase, lifecycle.phase_id)
		) {
			return { ...row, phase_closed_at: lifecycle.closed_at };
		}
	}
	return row;
}

function nowIso(): string {
	return new Date(_internals.nowMs()).toISOString();
}

function configuredGraceDays(directory: string): number {
	try {
		const { config } = loadPluginConfigWithMeta(directory);
		return KnowledgeConfigSchema.parse(config.knowledge ?? {})
			.receipt_close_grace_days;
	} catch {
		return DEFAULT_RECEIPT_GRACE_DAYS;
	}
}

function emptyState(
	observations: KnowledgeReceiptTransitionObservation[] = [],
): LedgerState {
	return {
		memberships: new Map(),
		traceIds: new Set(),
		emptyTraces: new Map(),
		cutoverCompleted: false,
		legacyUnverifiable: false,
		legacyTraceRegistry: new Set(),
		legacyUnverifiableTraceIds: new Set(),
		phaseLifecycle: new Map(),
		repairUncertainties: new Map(),
		repairReleases: [],
		sessionParents: new Map(),
		auditTail: [],
		archiveCommitments: { segments: [] },
		journalBytes: 0,
		checkpointBytes: 0,
		journalLimit: _internals.maxJournalBytes,
		lastSeq: 0,
		lastHash: GENESIS_HASH,
		recordCount: 0,
		observations,
	};
}

function hasOnlyKeys(
	value: Record<string, unknown>,
	allowed: readonly string[],
): boolean {
	const allow = new Set(allowed);
	return Object.keys(value).every((key) => allow.has(key));
}

function isOptionalString(value: unknown): value is string | undefined {
	return value === undefined || typeof value === 'string';
}

function isValidTimestamp(value: unknown): value is string {
	return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function parsePredicateCheck(value: unknown): ReceiptPredicateCheck | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, ['predicate', 'result', 'detail']) ||
		typeof value.predicate !== 'string' ||
		(value.result !== 'pass' &&
			value.result !== 'fail' &&
			value.result !== 'error') ||
		typeof value.detail !== 'string'
	) {
		return null;
	}
	return {
		predicate: value.predicate,
		result: value.result,
		detail: value.detail,
	};
}

function parseAuthorizedTransition(
	value: unknown,
): ReceiptTerminal['authorized_transition'] | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, [
			'actor',
			'reason',
			'previous_event_id',
			'previous_outcome',
		]) ||
		(value.actor !== 'manual-override' &&
			value.actor !== 'reviewer-remediation' &&
			value.actor !== 'phase-override') ||
		typeof value.reason !== 'string' ||
		typeof value.previous_event_id !== 'string' ||
		(value.previous_outcome !== undefined &&
			!isReceiptOutcome(value.previous_outcome))
	) {
		return null;
	}
	return {
		actor: value.actor,
		reason: value.reason,
		previous_event_id: value.previous_event_id,
		previous_outcome: value.previous_outcome,
	};
}

function parseTerminal(value: unknown): ReceiptTerminal | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, [
			'outcome',
			'source',
			'reason',
			'predicate_check',
			'event_id',
			'committed_at',
			'authorized_transition',
		]) ||
		!isReceiptOutcome(value.outcome) ||
		typeof value.source !== 'string' ||
		!isOptionalString(value.reason) ||
		typeof value.event_id !== 'string' ||
		!value.event_id ||
		!isValidTimestamp(value.committed_at)
	) {
		return null;
	}
	const predicate =
		value.predicate_check === undefined
			? undefined
			: parsePredicateCheck(value.predicate_check);
	if (predicate === null) return null;
	const authorization =
		value.authorized_transition === undefined
			? undefined
			: parseAuthorizedTransition(value.authorized_transition);
	if (authorization === null) return null;
	return {
		outcome: value.outcome,
		source: value.source,
		reason: value.reason,
		predicate_check: predicate,
		event_id: value.event_id,
		committed_at: value.committed_at,
		authorized_transition: authorization,
	};
}

function parseApplicationMarker(
	value: unknown,
): ReceiptApplicationMarker | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, [
			'outcome',
			'source',
			'reason',
			'event_id',
			'committed_at',
		]) ||
		!isReceiptOutcome(value.outcome) ||
		typeof value.source !== 'string' ||
		!isOptionalString(value.reason) ||
		typeof value.event_id !== 'string' ||
		!value.event_id ||
		!isValidTimestamp(value.committed_at)
	) {
		return null;
	}
	return {
		outcome: value.outcome,
		source: value.source,
		reason: value.reason,
		event_id: value.event_id,
		committed_at: value.committed_at,
	};
}

function parseGateRelease(value: unknown): ReceiptGateRelease | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, [
			'source',
			'reason',
			'event_id',
			'committed_at',
			'membership_event_id',
		]) ||
		typeof value.source !== 'string' ||
		!isOptionalString(value.reason) ||
		typeof value.event_id !== 'string' ||
		!value.event_id ||
		!isValidTimestamp(value.committed_at) ||
		typeof value.membership_event_id !== 'string' ||
		!value.membership_event_id
	) {
		return null;
	}
	return {
		source: value.source,
		reason: value.reason,
		event_id: value.event_id,
		committed_at: value.committed_at,
		membership_event_id: value.membership_event_id,
	};
}

function parseRepairUncertainty(
	value: unknown,
): ReceiptRepairUncertainty | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, [
			'phase',
			'session_id',
			'task_id',
			'reason',
			'repair_id',
			'installed_at',
			'raw_journal_sha256',
			'raw_journal_bytes',
			'salvage_through_seq',
			'salvage_through_hash',
		]) ||
		typeof value.phase !== 'string' ||
		!value.phase ||
		typeof value.session_id !== 'string' ||
		!value.session_id ||
		!isOptionalString(value.task_id) ||
		typeof value.reason !== 'string' ||
		!value.reason ||
		typeof value.repair_id !== 'string' ||
		!value.repair_id ||
		!isValidTimestamp(value.installed_at) ||
		typeof value.raw_journal_sha256 !== 'string' ||
		!/^[a-f0-9]{64}$/.test(value.raw_journal_sha256) ||
		!Number.isInteger(value.raw_journal_bytes) ||
		(value.raw_journal_bytes as number) < 0 ||
		!Number.isInteger(value.salvage_through_seq) ||
		(value.salvage_through_seq as number) < 0 ||
		typeof value.salvage_through_hash !== 'string' ||
		!value.salvage_through_hash
	) {
		return null;
	}
	return {
		phase: value.phase,
		session_id: value.session_id,
		task_id: value.task_id,
		reason: value.reason,
		repair_id: value.repair_id,
		installed_at: value.installed_at,
		raw_journal_sha256: value.raw_journal_sha256,
		raw_journal_bytes: value.raw_journal_bytes as number,
		salvage_through_seq: value.salvage_through_seq as number,
		salvage_through_hash: value.salvage_through_hash,
	};
}

function parseBlockReleases(value: unknown): RepairBlockRelease[] {
	return (Array.isArray(value) ? value : []).filter(
		(item): item is RepairBlockRelease =>
			isPlainRecord(item) &&
			[
				item.release_id,
				item.released_at,
				item.released_by,
				item.reason,
				item.evidence,
				item.session_id,
				item.phase,
				item.repair_id,
			].every((field) => typeof field === 'string'),
	);
}

function parseMembership(value: unknown): ReceiptMembership | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, [
			'trace_id',
			'entry_id',
			'session_id',
			'phase',
			'phase_id',
			'task_id',
			'agent',
			'critical',
			'rank',
			'score',
			'committed_at',
			'membership_event_id',
			'grace_days',
			'phase_close_intent_at',
			'phase_closed_at',
			'terminal',
			'terminal_history',
			'application_marker',
			'gate_release',
			'cohort_id',
			'source_link_id',
			'exposure_kind',
			'origin',
			'archive_revision',
		]) ||
		typeof value.trace_id !== 'string' ||
		!value.trace_id ||
		typeof value.entry_id !== 'string' ||
		!value.entry_id ||
		typeof value.session_id !== 'string' ||
		!value.session_id ||
		!isOptionalString(value.phase) ||
		(value.phase_id !== undefined &&
			(!Number.isSafeInteger(value.phase_id) ||
				(value.phase_id as number) < 1)) ||
		!isOptionalString(value.task_id) ||
		!isOptionalString(value.agent) ||
		typeof value.critical !== 'boolean' ||
		(value.rank !== undefined && !Number.isFinite(value.rank)) ||
		(value.score !== undefined && !Number.isFinite(value.score)) ||
		!isValidTimestamp(value.committed_at) ||
		typeof value.membership_event_id !== 'string' ||
		!value.membership_event_id ||
		!Number.isFinite(value.grace_days) ||
		(value.grace_days as number) < 0 ||
		(value.phase_close_intent_at !== undefined &&
			!isValidTimestamp(value.phase_close_intent_at)) ||
		(value.phase_closed_at !== undefined &&
			!isValidTimestamp(value.phase_closed_at)) ||
		!isOptionalString(value.cohort_id) ||
		!isOptionalString(value.source_link_id) ||
		!isReceiptExposureKind(value.exposure_kind) ||
		(value.origin !== 'v2' && value.origin !== 'legacy') ||
		(value.archive_revision !== undefined &&
			(!Number.isSafeInteger(value.archive_revision) ||
				(value.archive_revision as number) < 1))
	) {
		return null;
	}
	const terminal =
		value.terminal === undefined ? undefined : parseTerminal(value.terminal);
	if (terminal === null) return null;
	let terminalHistory: ReceiptTerminal[] | undefined;
	if (value.terminal_history !== undefined) {
		if (!Array.isArray(value.terminal_history)) return null;
		terminalHistory = [];
		for (const item of value.terminal_history) {
			const parsed = parseTerminal(item);
			if (!parsed) return null;
			terminalHistory.push(parsed);
		}
	}
	const marker =
		value.application_marker === undefined
			? undefined
			: parseApplicationMarker(value.application_marker);
	if (marker === null) return null;
	const gateRelease =
		value.gate_release === undefined
			? undefined
			: parseGateRelease(value.gate_release);
	if (gateRelease === null) return null;
	return {
		trace_id: value.trace_id,
		entry_id: value.entry_id,
		session_id: value.session_id,
		phase: value.phase,
		phase_id: value.phase_id as number | undefined,
		task_id: value.task_id,
		agent: value.agent,
		critical: value.critical,
		rank: value.rank as number | undefined,
		score: value.score as number | undefined,
		committed_at: value.committed_at,
		membership_event_id: value.membership_event_id,
		grace_days: value.grace_days as number,
		phase_close_intent_at: value.phase_close_intent_at as string | undefined,
		phase_closed_at: value.phase_closed_at as string | undefined,
		terminal,
		terminal_history: terminalHistory,
		application_marker: marker,
		gate_release: gateRelease,
		cohort_id: value.cohort_id,
		source_link_id: value.source_link_id,
		exposure_kind: value.exposure_kind,
		origin: value.origin,
		archive_revision: value.archive_revision as number | undefined,
	};
}

function isReceiptExposureKind(value: unknown): value is ReceiptExposureKind {
	return (
		value === 'architect_directive' ||
		value === 'delegate_directive' ||
		value === 'manual_recall' ||
		value === 'legacy_unknown'
	);
}

function legacyExposureKind(
	event: Record<string, unknown>,
): ReceiptExposureKind {
	if (event.retrieval_mode === 'auto_injection') return 'architect_directive';
	if (event.retrieval_mode === 'delegate_inject') return 'delegate_directive';
	if (event.retrieval_mode === 'manual') return 'manual_recall';
	return 'legacy_unknown';
}

function normalizeExposureKind(value: unknown): ReceiptExposureKind {
	if (isReceiptExposureKind(value)) return value;
	// Normalize the short-lived pre-schema spelling before persistence. Strict
	// reload may not admit an arbitrary enum, but existing callers must not write
	// a journal row that immediately poisons their next receipt transition.
	if (value === 'delegate') return 'delegate_directive';
	return 'legacy_unknown';
}

export interface ArchivedEmptyTrace extends EmptyTrace {
	summary_kind: 'empty_trace';
}

interface ArchivedPhaseLifecycle extends PhaseLifecycle {
	summary_kind: 'phase_lifecycle';
}

type ArchiveSummary =
	| ReceiptMembership
	| ArchivedEmptyTrace
	| ArchivedPhaseLifecycle;

/** What callers need from an archive file without reading its rows again. */
interface ArchiveDerived {
	legacyTraceIds: Set<string>;
	/** Whether a row that is not a legacy import is in the file. */
	hasV2Rows: boolean;
	/** Traces per session with a row that had no terminal when it was archived. */
	unansweredTraces: Map<string, Set<string>>;
	/** Displays per entry. A restored row is the same display, so it is not counted. */
	shownCounts: Map<string, number>;
	/** Rows with a terminal or a marker. */
	answered: ReceiptMembership[];
	/** Scopes of rows archived before their phase was closed. */
	openScopes: Map<
		string,
		{
			phase?: string;
			phase_id?: number;
			session_id: string;
			task_id?: string;
			label_only: boolean;
		}
	>;
	lifecycles: PhaseLifecycle[];
	/** Sessions with a row that only an architect session gets. */
	architectSessions: Set<string>;
	/** The newest time in the rows of each session, in milliseconds. */
	lastActive: Map<string, number>;
}

type ReceiptArchives = LoadedArchives<ArchiveSummary, ArchiveDerived>;

function parseEmptyTrace(
	value: unknown,
	requireSummaryKind = false,
): EmptyTrace | ArchivedEmptyTrace | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, [
			'trace_id',
			'session_id',
			'phase',
			'task_id',
			'committed_at',
			'empty_event_id',
			'grace_days',
			'phase_close_intent_at',
			'phase_closed_at',
			'terminal_event_id',
			'summary_kind',
		]) ||
		(requireSummaryKind && value.summary_kind !== 'empty_trace') ||
		(!requireSummaryKind && value.summary_kind !== undefined) ||
		typeof value.trace_id !== 'string' ||
		!value.trace_id ||
		typeof value.session_id !== 'string' ||
		!value.session_id ||
		!isOptionalString(value.phase) ||
		!isOptionalString(value.task_id) ||
		!isValidTimestamp(value.committed_at) ||
		typeof value.empty_event_id !== 'string' ||
		!value.empty_event_id ||
		!Number.isFinite(value.grace_days) ||
		(value.grace_days as number) < 0 ||
		(value.phase_close_intent_at !== undefined &&
			!isValidTimestamp(value.phase_close_intent_at)) ||
		(value.phase_closed_at !== undefined &&
			!isValidTimestamp(value.phase_closed_at)) ||
		!isOptionalString(value.terminal_event_id)
	) {
		return null;
	}
	const trace: EmptyTrace = {
		trace_id: value.trace_id,
		session_id: value.session_id,
		phase: value.phase,
		task_id: value.task_id,
		committed_at: value.committed_at,
		empty_event_id: value.empty_event_id,
		grace_days: value.grace_days as number,
		phase_close_intent_at: value.phase_close_intent_at as string | undefined,
		phase_closed_at: value.phase_closed_at as string | undefined,
		terminal_event_id: value.terminal_event_id,
	};
	return requireSummaryKind ? { ...trace, summary_kind: 'empty_trace' } : trace;
}

function parsePhaseLifecycle(value: unknown): PhaseLifecycle | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, [
			'phase',
			'phase_id',
			'session_id',
			'task_id',
			'intent_event_id',
			'intent_at',
			'closed_event_id',
			'closed_at',
		]) ||
		typeof value.phase !== 'string' ||
		!value.phase ||
		(value.phase_id !== undefined &&
			(!Number.isSafeInteger(value.phase_id) ||
				(value.phase_id as number) < 1)) ||
		typeof value.session_id !== 'string' ||
		!value.session_id ||
		!isOptionalString(value.task_id) ||
		!isOptionalString(value.intent_event_id) ||
		(value.intent_at !== undefined && !isValidTimestamp(value.intent_at)) ||
		!isOptionalString(value.closed_event_id) ||
		(value.closed_at !== undefined && !isValidTimestamp(value.closed_at))
	) {
		return null;
	}
	return {
		phase: value.phase,
		phase_id: value.phase_id as number | undefined,
		session_id: value.session_id,
		task_id: value.task_id,
		intent_event_id: value.intent_event_id,
		intent_at: value.intent_at as string | undefined,
		closed_event_id: value.closed_event_id,
		closed_at: value.closed_at as string | undefined,
	};
}

function parseAuditSummary(value: unknown): ReceiptAuditSummary | null {
	if (!isPlainRecord(value)) return null;
	if (
		!hasOnlyKeys(value, [
			'original_seq',
			'original_hash',
			'event_id',
			'timestamp',
			'kind',
			'trace_id',
			'phase',
			'entry_ids',
			'reason_codes',
		]) ||
		!Number.isInteger(value.original_seq) ||
		(value.original_seq as number) <= 0 ||
		typeof value.original_hash !== 'string' ||
		!value.original_hash ||
		typeof value.event_id !== 'string' ||
		!value.event_id ||
		!isValidTimestamp(value.timestamp) ||
		typeof value.kind !== 'string' ||
		!isOptionalString(value.trace_id) ||
		!isOptionalString(value.phase) ||
		(value.entry_ids !== undefined &&
			(!Array.isArray(value.entry_ids) ||
				!value.entry_ids.every(
					(entryId) => typeof entryId === 'string' && !!entryId,
				))) ||
		(value.reason_codes !== undefined &&
			(!Array.isArray(value.reason_codes) ||
				!value.reason_codes.every(
					(reason) => typeof reason === 'string' && !!reason,
				)))
	) {
		return null;
	}
	const kind = value.kind as ReceiptTransitionKind;
	if (
		!(
			[
				'membership_committed',
				'empty_retrieval_committed',
				'terminal_committed',
				'terminal_attempt_rejected',
				'terminal_attempt_idempotent',
				'authorized_transition_committed',
				'application_marker_committed',
				'gate_release_committed',
				'phase_close_intent',
				'phase_closed',
				'phase_id_backfilled',
				'membership_restored',
				'repair_uncertainty_installed',
				'repair_uncertainty_cleared',
				'legacy_imported',
				'legacy_unverifiable',
				'cutover_completed',
				'checkpoint',
			] as unknown[]
		).includes(kind)
	)
		return null;
	return {
		original_seq: value.original_seq as number,
		original_hash: value.original_hash,
		event_id: value.event_id,
		timestamp: value.timestamp,
		kind,
		trace_id: value.trace_id,
		phase: value.phase,
		entry_ids: value.entry_ids as string[] | undefined,
		reason_codes: value.reason_codes as string[] | undefined,
	};
}

function summarizeRecord(record: JournalRecord): ReceiptAuditSummary {
	const payload = record.payload;
	const entryIds = new Set<string>();
	for (const collection of [
		payload.memberships,
		payload.transitions,
		payload.markers,
		payload.rejected,
		payload.items,
	]) {
		if (!Array.isArray(collection)) continue;
		for (const item of collection) {
			if (isPlainRecord(item) && typeof item.entry_id === 'string') {
				entryIds.add(item.entry_id);
			}
		}
	}
	for (const entryId of Array.isArray(payload.entry_ids)
		? payload.entry_ids
		: []) {
		if (typeof entryId === 'string') entryIds.add(entryId);
	}
	const reasonCodes = new Set<string>();
	for (const reason of Array.isArray(payload.reason_codes)
		? payload.reason_codes
		: []) {
		if (typeof reason === 'string') reasonCodes.add(reason);
	}
	for (const rejected of Array.isArray(payload.rejected)
		? payload.rejected
		: []) {
		if (isPlainRecord(rejected) && typeof rejected.reason === 'string') {
			reasonCodes.add(rejected.reason);
		}
	}
	return {
		original_seq: record.seq,
		original_hash: record.hash,
		event_id: record.event_id,
		timestamp: record.timestamp,
		kind: record.kind,
		trace_id:
			typeof payload.trace_id === 'string'
				? payload.trace_id
				: typeof payload.empty_trace_id === 'string'
					? payload.empty_trace_id
					: undefined,
		phase: typeof payload.phase === 'string' ? payload.phase : undefined,
		entry_ids: entryIds.size ? [...entryIds].sort() : undefined,
		reason_codes: reasonCodes.size ? [...reasonCodes].sort() : undefined,
	};
}

function isMembershipSummary(
	summary: ArchiveSummary,
): summary is ReceiptMembership {
	return 'entry_id' in summary;
}

function isAnswered(membership: ReceiptMembership): boolean {
	return (
		membership.terminal !== undefined ||
		membership.application_marker !== undefined ||
		(membership.terminal_history?.length ?? 0) > 0
	);
}

/** The newest time at which a row shows that its session did something. */
function lastActiveMs(summary: ArchiveSummary): number {
	const times = isMembershipSummary(summary)
		? [
				summary.committed_at,
				summary.terminal?.committed_at,
				summary.application_marker?.committed_at,
				summary.gate_release?.committed_at,
			]
		: summary.summary_kind === 'empty_trace'
			? [summary.committed_at]
			: [
					summary.intent_at,
					// The parent made this close, not the session.
					isClosedByParent(summary) ? undefined : summary.closed_at,
				];
	return Math.max(0, ...times.map((time) => (time ? Date.parse(time) : 0)));
}

function parseArchiveSummary(value: unknown): ArchiveSummary | null {
	if (isPlainRecord(value) && value.summary_kind === 'phase_lifecycle') {
		const { summary_kind: _kind, ...rest } = value;
		const lifecycle = parsePhaseLifecycle(rest);
		return lifecycle?.closed_event_id && lifecycle.closed_at
			? { ...lifecycle, summary_kind: 'phase_lifecycle' }
			: null;
	}
	const membership = parseMembership(value);
	if (membership) return membership;
	return parseEmptyTrace(value, true) as ArchivedEmptyTrace | null;
}

function archiveKey(summary: ArchiveSummary): string {
	if (isMembershipSummary(summary)) {
		return `membership:${keyOf(summary.trace_id, summary.entry_id)}`;
	}
	if (summary.summary_kind === 'empty_trace') {
		// The event is part of the key: a caller can file the same id again after
		// the first sentinel was archived, and stores from before #4328 have such
		// pairs. Each filing is its own receipt.
		return `empty:${emptyKeyOf(summary.trace_id, summary.session_id)}:${summary.empty_event_id}`;
	}
	// The close event is part of the key: the same scope can be closed again
	// under another phase id after the first record was archived.
	return `lifecycle:${summary.closed_event_id ?? ''}:${phaseLifecycleKey(
		summary.phase,
		summary.session_id,
		summary.task_id,
	)}`;
}

const archiveCodec: ArchiveCodec<ArchiveSummary, ArchiveDerived> = {
	parse: parseArchiveSummary,
	key: archiveKey,
	traceId: (summary) => ('trace_id' in summary ? summary.trace_id : undefined),
	revision: (summary) =>
		isMembershipSummary(summary) ? (summary.archive_revision ?? 0) : 0,
	identity: (summary) =>
		stableReceiptJson({ key: archiveKey(summary), value: summary }),
	createDerived: () => ({
		legacyTraceIds: new Set(),
		shownCounts: new Map(),
		answered: [],
		openScopes: new Map(),
		lifecycles: [],
		hasV2Rows: false,
		unansweredTraces: new Map(),
		architectSessions: new Set(),
		lastActive: new Map(),
	}),
	derive: (derived, summary) => {
		derived.lastActive.set(
			summary.session_id,
			Math.max(
				derived.lastActive.get(summary.session_id) ?? 0,
				lastActiveMs(summary),
			),
		);
		if (!isMembershipSummary(summary)) {
			if (summary.summary_kind === 'phase_lifecycle') {
				const { summary_kind: _kind, ...lifecycle } = summary;
				derived.lifecycles.push(lifecycle);
				return;
			}
		} else {
			if (summary.origin === 'legacy') {
				derived.legacyTraceIds.add(summary.trace_id);
			} else {
				derived.hasV2Rows = true;
			}
			if (isArchitectRow(summary)) {
				derived.architectSessions.add(summary.session_id);
			}
			if (summary.archive_revision === undefined) {
				derived.shownCounts.set(
					summary.entry_id,
					(derived.shownCounts.get(summary.entry_id) ?? 0) + 1,
				);
			}
			if (isAnswered(summary)) derived.answered.push(summary);
			if (!summary.terminal) {
				const traces =
					derived.unansweredTraces.get(summary.session_id) ?? new Set();
				traces.add(summary.trace_id);
				derived.unansweredTraces.set(summary.session_id, traces);
			}
		}
		if (
			!summary.phase_closed_at &&
			(summary.phase !== undefined || isMembershipSummary(summary))
		) {
			const scope = {
				phase: summary.phase,
				phase_id: isMembershipSummary(summary) ? summary.phase_id : undefined,
				session_id: summary.session_id,
				task_id: summary.task_id,
				// Empty traces match a phase by label only, as they do when live.
				label_only: !isMembershipSummary(summary),
			};
			if (scope.phase !== undefined || scope.phase_id !== undefined) {
				derived.openScopes.set(stableReceiptJson(scope), scope);
			}
		}
	},
};

/** Files are always read under the fixed caps; tests lower only the write caps. */
const ARCHIVE_READ_LIMITS = {
	maxRecords: MAX_ARCHIVE_RECORDS,
	maxBytes: MAX_ARCHIVE_BYTES,
};

function parseArchivePrefixCommitment(
	value: unknown,
): ArchivePrefixCommitment | null {
	if (
		!isPlainRecord(value) ||
		!hasOnlyKeys(value, ['count', 'digest']) ||
		!Number.isSafeInteger(value.count) ||
		(value.count as number) < 1 ||
		(value.count as number) > MAX_ARCHIVE_RECORDS ||
		typeof value.digest !== 'string' ||
		!/^[0-9a-f]{64}$/.test(value.digest)
	) {
		return null;
	}
	return { count: value.count as number, digest: value.digest };
}

/** Every live row that may also exist, unchanged, in an archive file. */
function* liveSummaries(state: LedgerState): Iterable<ArchiveSummary> {
	yield* state.memberships.values();
	for (const trace of state.emptyTraces.values()) {
		yield { ...trace, summary_kind: 'empty_trace' };
	}
	for (const lifecycle of state.phaseLifecycle.values()) {
		yield { ...lifecycle, summary_kind: 'phase_lifecycle' };
	}
}

/** Load all archive files once per lock and check them against the journal. */
async function ensureArchives(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
): Promise<ReceiptArchives> {
	if (state.archives) return state.archives;
	if (!state.cutoverCompleted) {
		for (const membership of state.memberships.values()) {
			if (
				membership.origin === 'legacy' &&
				!state.legacyTraceRegistry.has(membership.trace_id)
			) {
				throw new ReceiptStoreError(
					'store_corrupt',
					'pre-cutover legacy membership is missing its trace registry marker',
				);
			}
		}
	}
	const rows = new Map<string, ArchiveSummary>();
	for (const summary of liveSummaries(state)) {
		rows.set(archiveKey(summary), summary);
	}
	state.archives = await loadArchives(
		paths,
		{
			recordCount: state.recordCount,
			commitments: state.archiveCommitments,
			rows,
		},
		archiveCodec,
		ARCHIVE_READ_LIMITS,
	);
	return state.archives;
}

/** Parse archive files before the lock, so that the lock stays short. */
async function warmArchives(directory: string): Promise<void> {
	let paths: ReceiptLedgerPaths;
	try {
		paths = resolveReceiptLedgerPaths(directory);
	} catch {
		return; // The locked call reports the real error.
	}
	await warmArchiveViews(paths, archiveCodec, ARCHIVE_READ_LIMITS);
}

function archivedLifecycles(state: LedgerState): PhaseLifecycle[] {
	return (state.archives?.views ?? []).flatMap(
		(view) => view.derived.lifecycles,
	);
}

/**
 * True for a row that an architect session can have and a lane child cannot. A
 * row of unknown kind can be an architect's. Only the architect can name a phase
 * in a manual recall (repair re-evaluation).
 */
function isArchitectRow(row: ReceiptMembership): boolean {
	return (
		row.exposure_kind === 'architect_directive' ||
		row.exposure_kind === 'legacy_unknown' ||
		(row.exposure_kind === 'manual_recall' && row.phase !== undefined)
	);
}

/**
 * Every session that can have gates of its own, live or archived: it was shown
 * architect directives, or it started to close a phase itself.
 */
function architectSessions(state: LedgerState): Set<string> {
	const sessions = new Set<string>();
	for (const row of state.memberships.values()) {
		if (isArchitectRow(row)) sessions.add(row.session_id);
	}
	for (const lifecycle of [
		...state.phaseLifecycle.values(),
		...archivedLifecycles(state),
	]) {
		if (lifecycle.intent_event_id || !isClosedByParent(lifecycle)) {
			sessions.add(lifecycle.session_id);
		}
	}
	for (const view of state.archives?.views ?? []) {
		for (const session of view.derived.architectSessions) sessions.add(session);
	}
	return sessions;
}

/**
 * The parent of a lane child. Undefined, so that the rows stay live, when the
 * parent is unknown or contradictory, when the session has gates of its own, or
 * when the archive files were not read.
 */
function provenParent(
	state: LedgerState,
	architects: ReadonlySet<string>,
	session: string,
): string | undefined {
	if (!state.archives || architects.has(session)) return undefined;
	return state.sessionParents.get(session) ?? undefined;
}

function buildParentIndex(
	state: Pick<LedgerState, 'memberships' | 'sessionParents'>,
): ParentIndex {
	const gated = new Set<string>();
	for (const row of state.memberships.values()) {
		if (isGateRow(row)) gated.add(row.session_id);
	}
	return { gated, candidates: [...state.sessionParents.keys()] };
}

/**
 * Record the parent that a new row names, before the row is applied. A full map
 * gives up the oldest parent that no gate row needs, but never a contradiction.
 */
function rememberSessionParent(
	state: LedgerState,
	child: string,
	parent: string | null,
): void {
	const parents = state.sessionParents;
	const known = parents.get(child);
	if (known !== undefined) {
		if (known !== parent) parents.set(child, null);
		return;
	}
	state.parentIndex ??= _internals.buildParentIndex(state);
	const { gated, candidates } = state.parentIndex;
	while (parents.size >= _internals.maxSessionParents) {
		const oldest = candidates.shift();
		if (oldest === undefined) return;
		if (parents.get(oldest) !== null && !gated.has(oldest)) {
			parents.delete(oldest);
		}
	}
	// An open gate row without a recorded parent can have another parent, which
	// a full map refused. This parent must not close it.
	parents.set(child, gated.has(child) ? null : parent);
	candidates.push(child);
}

/**
 * The parents that a rewrite keeps: every contradiction, and the parent of each
 * child with a row that can block a gate. A child with other live rows keeps its
 * parent too, so that a second parent shows up as a contradiction. Those use at
 * most half of the space, the newest first, because a child without space gets
 * no parent at all.
 */
function parentsToKeep(
	parents: ReadonlyMap<string, string | null>,
	memberships: ReadonlyMap<string, ReceiptMembership>,
): Map<string, string | null> {
	const live = new Set<string>();
	const gated = new Set<string>();
	for (const row of memberships.values()) {
		live.add(row.session_id);
		if (isGateRow(row)) gated.add(row.session_id);
	}
	const needed: Array<[string, string | null]> = [];
	const recent: Array<[string, string | null]> = [];
	for (const entry of parents) {
		const [child, parent] = entry;
		if (parent === null || gated.has(child)) needed.push(entry);
		else if (live.has(child)) recent.push(entry);
	}
	const space = Math.max(
		0,
		Math.floor(_internals.maxSessionParents / 2) - needed.length,
	);
	return new Map([
		...recent.slice(Math.max(0, recent.length - space)),
		...needed,
	]);
}

/**
 * One digest over live and archived authority. Rows enter as a sum, so moving a
 * row between the journal and any archive file does not change the result.
 */
function receiptIdentity(
	state: LedgerState,
	archives: ReceiptArchives,
): string {
	let rowSum = 0n;
	const legacyRegistry = new Set(state.legacyTraceRegistry);
	for (const view of archives.views) {
		rowSum = BigInt.asUintN(256, rowSum + view.identitySum);
		for (const traceId of view.derived.legacyTraceIds) {
			legacyRegistry.add(traceId);
		}
	}
	for (const summary of liveSummaries(state)) {
		rowSum = addIdentity(rowSum, archiveCodec.identity(summary));
		if (isMembershipSummary(summary) && summary.origin === 'legacy') {
			legacyRegistry.add(summary.trace_id);
		}
	}
	// A row that an interrupted compaction left in both places counts once.
	for (const summary of archives.stillLive) {
		rowSum = removeIdentity(rowSum, archiveCodec.identity(summary));
	}
	const hash = startCanonicalDigest(
		'opencode-swarm/knowledge-receipt-identity/v2',
	);
	addCanonicalRecord(hash, {
		cutover_completed: state.cutoverCompleted,
		legacy_unverifiable: state.legacyUnverifiable,
		rows: rowSum.toString(16),
		legacy_trace_registry: [...legacyRegistry].sort(),
		legacy_unverifiable_trace_ids: [...state.legacyUnverifiableTraceIds].sort(),
		repair_uncertainties: Object.fromEntries(state.repairUncertainties),
		audit_tail: state.auditTail,
	});
	return hash.digest('hex');
}

function applyRecord(state: LedgerState, record: JournalRecord): void {
	const parents = Object.entries(
		isPlainRecord(record.session_parents) ? record.session_parents : {},
	).map(
		([child, parent]) =>
			[child, typeof parent === 'string' && parent ? parent : null] as const,
	);
	const releases = parseBlockReleases(record.repair_releases);
	if (releases.length > 0 || record.kind === 'checkpoint') {
		state.repairReleases = (
			record.kind === 'checkpoint'
				? releases
				: [...state.repairReleases, ...releases]
		).slice(-_internals.maxRepairReleases);
	}
	if (record.kind === 'checkpoint') {
		applyRecordPayload(state, record);
		state.sessionParents = new Map(
			parents.slice(0, _internals.maxSessionParents),
		);
	} else {
		for (const [child, parent] of parents) {
			rememberSessionParent(state, child, parent);
		}
		applyRecordPayload(state, record);
	}
	if (record.kind === 'phase_closed') state.parentIndex = undefined;
}

function applyRecordPayload(state: LedgerState, record: JournalRecord): void {
	const memberships = record.payload.memberships;
	if (record.kind === 'checkpoint') {
		state.memberships.clear();
		state.traceIds.clear();
		state.emptyTraces.clear();
		state.legacyTraceRegistry.clear();
		state.legacyUnverifiableTraceIds.clear();
		state.phaseLifecycle.clear();
		state.repairUncertainties.clear();
		state.auditTail = [];
		if (Array.isArray(memberships)) {
			for (const value of memberships) {
				const membership = parseMembership(value);
				if (membership) {
					state.traceIds.add(membership.trace_id);
					state.memberships.set(
						keyOf(membership.trace_id, membership.entry_id),
						membership,
					);
				}
			}
		}
		for (const value of Array.isArray(record.payload.empty_traces)
			? record.payload.empty_traces
			: []) {
			const trace = parseEmptyTrace(value);
			if (trace && !('summary_kind' in trace)) {
				state.emptyTraces.set(emptyKeyOf(trace.trace_id, trace.session_id), {
					...trace,
				});
			}
		}
		for (const traceId of Array.isArray(record.payload.legacy_trace_registry)
			? record.payload.legacy_trace_registry
			: []) {
			if (typeof traceId === 'string' && traceId) {
				state.legacyTraceRegistry.add(traceId);
			}
		}
		for (const traceId of Array.isArray(
			record.payload.legacy_unverifiable_trace_ids,
		)
			? record.payload.legacy_unverifiable_trace_ids
			: []) {
			if (typeof traceId === 'string' && traceId) {
				state.legacyUnverifiableTraceIds.add(traceId);
			}
		}
		for (const value of Array.isArray(record.payload.phase_lifecycle)
			? record.payload.phase_lifecycle
			: []) {
			const lifecycle = parsePhaseLifecycle(value);
			if (lifecycle)
				state.phaseLifecycle.set(
					phaseLifecycleKey(
						lifecycle.phase,
						lifecycle.session_id,
						lifecycle.task_id,
					),
					lifecycle,
				);
		}
		for (const value of Array.isArray(record.payload.repair_uncertainties)
			? record.payload.repair_uncertainties
			: []) {
			const uncertainty = parseRepairUncertainty(value);
			if (uncertainty) {
				state.repairUncertainties.set(
					repairUncertaintyKey(uncertainty.phase, uncertainty.session_id),
					uncertainty,
				);
			}
		}
		for (const value of Array.isArray(record.payload.audit_tail)
			? record.payload.audit_tail
			: []) {
			const summary = parseAuditSummary(value);
			if (summary) state.auditTail.push(summary);
		}
		state.cutoverCompleted = record.payload.cutover_completed === true;
		state.legacyUnverifiable = record.payload.legacy_unverifiable === true;
		state.archiveCommitments = {
			segments: (record.payload.archive_segments ??
				[]) as ArchivePrefixCommitment[],
			prefix: record.payload.archive_prefix as
				| ArchivePrefixCommitment
				| undefined,
		};
	} else if (
		record.kind === 'membership_committed' ||
		record.kind === 'membership_restored' ||
		record.kind === 'legacy_imported'
	) {
		if (Array.isArray(memberships)) {
			for (const value of memberships) {
				const membership = parseMembership(value);
				if (membership) {
					state.traceIds.add(membership.trace_id);
					state.memberships.set(
						keyOf(membership.trace_id, membership.entry_id),
						membership,
					);
					if (isGateRow(membership)) {
						state.parentIndex?.gated.add(membership.session_id);
					}
					if (record.kind === 'legacy_imported') {
						state.legacyTraceRegistry.add(membership.trace_id);
					}
				}
			}
		}
	} else if (record.kind === 'empty_retrieval_committed') {
		const trace = parseEmptyTrace(record.payload.trace);
		if (trace && !('summary_kind' in trace)) {
			state.emptyTraces.set(emptyKeyOf(trace.trace_id, trace.session_id), {
				...trace,
			});
		}
	} else if (
		record.kind === 'terminal_committed' ||
		record.kind === 'authorized_transition_committed'
	) {
		for (const value of Array.isArray(record.payload.transitions)
			? record.payload.transitions
			: []) {
			const transition = value as {
				trace_id: string;
				entry_id: string;
				terminal: unknown;
				cohort_id?: string;
				source_link_id?: string;
			};
			const membership = state.memberships.get(
				keyOf(transition.trace_id, transition.entry_id),
			);
			const terminal = parseTerminal(transition.terminal);
			if (membership && terminal) {
				const history = membership.terminal_history ?? [];
				if (!history.some((item) => item.event_id === terminal.event_id)) {
					history.push({ ...terminal });
				}
				membership.terminal_history = history;
				membership.terminal = { ...terminal };
				if (transition.cohort_id !== undefined) {
					membership.cohort_id = transition.cohort_id;
				}
				if (transition.source_link_id !== undefined) {
					membership.source_link_id = transition.source_link_id;
				}
			}
		}
		const emptyTraceId = record.payload.empty_trace_id;
		if (typeof emptyTraceId === 'string') {
			const emptySessionId = record.payload.empty_trace_session_id;
			const trace =
				typeof emptySessionId === 'string'
					? state.emptyTraces.get(emptyKeyOf(emptyTraceId, emptySessionId))
					: [...state.emptyTraces.values()].find(
							(candidate) => candidate.trace_id === emptyTraceId,
						);
			if (trace) trace.terminal_event_id = record.event_id;
		}
	} else if (record.kind === 'application_marker_committed') {
		for (const value of Array.isArray(record.payload.transitions)
			? record.payload.transitions
			: []) {
			const transition = value as {
				trace_id: string;
				entry_id: string;
				terminal: unknown;
			};
			const membership = state.memberships.get(
				keyOf(transition.trace_id, transition.entry_id),
			);
			const terminal = parseTerminal(transition.terminal);
			if (membership && terminal) {
				const history = membership.terminal_history ?? [];
				if (!history.some((item) => item.event_id === terminal.event_id)) {
					history.push({ ...terminal });
				}
				membership.terminal_history = history;
				membership.terminal = { ...terminal };
			}
		}
		for (const value of Array.isArray(record.payload.markers)
			? record.payload.markers
			: []) {
			const transition = value as {
				trace_id: string;
				entry_id: string;
				marker: unknown;
			};
			const membership = state.memberships.get(
				keyOf(transition.trace_id, transition.entry_id),
			);
			const marker = parseApplicationMarker(transition.marker);
			if (membership && marker) {
				membership.application_marker = { ...marker };
			}
		}
	} else if (record.kind === 'gate_release_committed') {
		for (const value of Array.isArray(record.payload.releases)
			? record.payload.releases
			: []) {
			const transition = value as {
				trace_id: string;
				entry_id: string;
				release: unknown;
			};
			const membership = state.memberships.get(
				keyOf(transition.trace_id, transition.entry_id),
			);
			const release = parseGateRelease(transition.release);
			if (
				membership &&
				release &&
				release.membership_event_id === membership.membership_event_id
			) {
				membership.gate_release = { ...release };
			}
		}
	} else if (
		record.kind === 'phase_close_intent' ||
		record.kind === 'phase_closed'
	) {
		const phase = record.payload.phase;
		const sessionId = record.payload.session_id;
		const taskId = record.payload.task_id;
		const rawPhaseId = record.payload.phase_id;
		const phaseId =
			Number.isSafeInteger(rawPhaseId) && (rawPhaseId as number) >= 1
				? (rawPhaseId as number)
				: undefined;
		if (
			typeof phase === 'string' &&
			typeof sessionId === 'string' &&
			isOptionalString(taskId)
		) {
			let lifecycleKey = phaseLifecycleKey(phase, sessionId, taskId);
			let lifecycle = state.phaseLifecycle.get(lifecycleKey);
			// #2947: when the record carries the stable phase id, unify with any
			// existing lifecycle for that id (explicit or label-parsed) so a
			// label-skewed intent/close pair stamps ONE lifecycle.
			if (lifecycle === undefined && phaseId !== undefined) {
				for (const [candidateKey, candidate] of state.phaseLifecycle) {
					if (
						candidate.session_id === sessionId &&
						candidate.task_id === taskId &&
						(candidate.phase_id === phaseId ||
							(candidate.phase_id === undefined &&
								extractPhaseIdFromLabel(candidate.phase) === phaseId))
					) {
						lifecycleKey = candidateKey;
						lifecycle = candidate;
						break;
					}
				}
			}
			if (lifecycle === undefined) {
				lifecycle = {
					phase,
					session_id: sessionId,
					task_id: taskId,
				};
			}
			if (lifecycle.phase_id === undefined && phaseId !== undefined) {
				lifecycle.phase_id = phaseId;
			}
			if (record.kind === 'phase_close_intent' && !lifecycle.intent_event_id) {
				lifecycle.intent_event_id = record.event_id;
				lifecycle.intent_at = record.timestamp;
			} else if (
				record.kind === 'phase_closed' &&
				(!lifecycle.closed_event_id || isClosedByParent(lifecycle))
			) {
				lifecycle.closed_event_id = record.event_id;
				lifecycle.closed_at = record.timestamp;
			}
			state.phaseLifecycle.set(lifecycleKey, lifecycle);
			for (const membership of state.memberships.values()) {
				if (
					!membershipMatchesPhaseIdentity(membership, phase, phaseId) ||
					membership.session_id !== sessionId ||
					membership.task_id !== taskId
				)
					continue;
				if (
					record.kind === 'phase_close_intent' &&
					!membership.phase_close_intent_at
				)
					membership.phase_close_intent_at = record.timestamp;
				else if (record.kind === 'phase_closed' && !membership.phase_closed_at)
					membership.phase_closed_at = record.timestamp;
			}
			// Empty traces stay label-keyed (out of scope for #2947; disclosed).
			for (const trace of state.emptyTraces.values()) {
				if (
					trace.phase !== phase ||
					trace.session_id !== sessionId ||
					trace.task_id !== taskId
				)
					continue;
				if (
					record.kind === 'phase_close_intent' &&
					!trace.phase_close_intent_at
				) {
					trace.phase_close_intent_at = record.timestamp;
				} else if (record.kind === 'phase_closed' && !trace.phase_closed_at) {
					trace.phase_closed_at = record.timestamp;
				}
			}
		}
	} else if (record.kind === 'phase_id_backfilled') {
		// #2947: durable phase-id backfill. Idempotent by construction — items
		// name exact (trace_id, entry_id) keys and only rows still lacking an
		// id are set; a re-applied record is a no-op. Absent targets (e.g.
		// archived between backfill and replay) are skipped without state
		// change, mirroring the tolerant posture of the neighboring arms.
		for (const item of Array.isArray(record.payload.items)
			? record.payload.items
			: []) {
			const candidate = item as {
				trace_id?: unknown;
				entry_id?: unknown;
				phase_id?: unknown;
			};
			if (
				typeof candidate.trace_id !== 'string' ||
				typeof candidate.entry_id !== 'string' ||
				!Number.isSafeInteger(candidate.phase_id) ||
				(candidate.phase_id as number) < 1
			)
				continue;
			const membership = state.memberships.get(
				keyOf(candidate.trace_id, candidate.entry_id),
			);
			if (membership && membership.phase_id === undefined) {
				membership.phase_id = candidate.phase_id as number;
			}
		}
	} else if (record.kind === 'repair_uncertainty_installed') {
		const uncertainty = parseRepairUncertainty(record.payload.uncertainty);
		if (uncertainty) {
			state.repairUncertainties.set(
				repairUncertaintyKey(uncertainty.phase, uncertainty.session_id),
				uncertainty,
			);
		}
	} else if (record.kind === 'repair_uncertainty_cleared') {
		const phase = record.payload.phase;
		const sessionId = record.payload.session_id;
		const repairId = record.payload.repair_id;
		if (
			typeof phase === 'string' &&
			phase &&
			typeof sessionId === 'string' &&
			sessionId
		) {
			const key = repairUncertaintyKey(phase, sessionId);
			const existing = state.repairUncertainties.get(key);
			if (!repairId || existing?.repair_id === repairId) {
				state.repairUncertainties.delete(key);
			}
		}
	} else if (record.kind === 'cutover_completed') {
		state.cutoverCompleted = true;
		for (const traceId of Array.isArray(record.payload.imported_trace_ids)
			? record.payload.imported_trace_ids
			: []) {
			if (typeof traceId === 'string' && traceId)
				state.legacyTraceRegistry.add(traceId);
		}
	} else if (record.kind === 'legacy_unverifiable') {
		state.legacyUnverifiable = true;
		for (const traceId of Array.isArray(record.payload.trace_ids)
			? record.payload.trace_ids
			: []) {
			if (typeof traceId === 'string' && traceId) {
				state.legacyUnverifiableTraceIds.add(traceId);
			}
		}
	}
	if (record.kind !== 'checkpoint') {
		state.auditTail.push(summarizeRecord(record));
		if (state.auditTail.length > MAX_AUDIT_TAIL_RECORDS) {
			state.auditTail.splice(
				0,
				state.auditTail.length - MAX_AUDIT_TAIL_RECORDS,
			);
		}
	}
	state.lastSeq = record.seq;
	state.lastHash = record.hash;
	state.recordCount++;
}

function isTerminalTransition(value: unknown): boolean {
	if (!isPlainRecord(value)) return false;
	return (
		hasOnlyKeys(value, [
			'trace_id',
			'entry_id',
			'terminal',
			'cohort_id',
			'source_link_id',
		]) &&
		typeof value.trace_id === 'string' &&
		!!value.trace_id &&
		typeof value.entry_id === 'string' &&
		!!value.entry_id &&
		parseTerminal(value.terminal) !== null &&
		isOptionalString(value.cohort_id) &&
		isOptionalString(value.source_link_id)
	);
}

function isMarkerTransition(value: unknown): boolean {
	if (!isPlainRecord(value)) return false;
	return (
		hasOnlyKeys(value, ['trace_id', 'entry_id', 'marker']) &&
		typeof value.trace_id === 'string' &&
		!!value.trace_id &&
		typeof value.entry_id === 'string' &&
		!!value.entry_id &&
		parseApplicationMarker(value.marker) !== null
	);
}

function isAuthorizationPayload(value: unknown): boolean {
	if (!isPlainRecord(value)) return false;
	return (
		hasOnlyKeys(value, [
			'actor',
			'reason',
			'expected_event_id',
			'expected_outcome',
		]) &&
		(value.actor === 'manual-override' ||
			value.actor === 'reviewer-remediation' ||
			value.actor === 'phase-override') &&
		typeof value.reason === 'string' &&
		typeof value.expected_event_id === 'string' &&
		(value.expected_outcome === undefined ||
			isReceiptOutcome(value.expected_outcome))
	);
}

function validateRecordPayload(row: JournalRecord): boolean {
	const payload = row.payload;
	if (!isPlainRecord(payload)) return false;
	switch (row.kind) {
		case 'membership_committed':
		case 'legacy_imported':
			return (
				hasOnlyKeys(payload, ['memberships']) &&
				Array.isArray(payload.memberships) &&
				payload.memberships.length > 0 &&
				payload.memberships.every((item) => parseMembership(item) !== null)
			);
		case 'membership_restored':
			return (
				hasOnlyKeys(payload, ['memberships']) &&
				Array.isArray(payload.memberships) &&
				payload.memberships.length > 0 &&
				payload.memberships.every(
					(item) => parseMembership(item)?.archive_revision !== undefined,
				)
			);
		case 'empty_retrieval_committed':
			return (
				hasOnlyKeys(payload, ['trace']) &&
				parseEmptyTrace(payload.trace) !== null
			);
		case 'terminal_committed':
		case 'authorized_transition_committed': {
			if (
				!hasOnlyKeys(payload, [
					'transitions',
					'authorization',
					'empty_trace_id',
					'empty_trace_session_id',
				])
			)
				return false;
			const transitionsValid =
				payload.transitions === undefined ||
				(Array.isArray(payload.transitions) &&
					payload.transitions.every(isTerminalTransition));
			const emptyValid =
				payload.empty_trace_id === undefined ||
				(typeof payload.empty_trace_id === 'string' &&
					!!payload.empty_trace_id &&
					typeof payload.empty_trace_session_id === 'string' &&
					!!payload.empty_trace_session_id);
			const authorizationValid =
				payload.authorization === undefined ||
				isAuthorizationPayload(payload.authorization);
			return (
				transitionsValid &&
				emptyValid &&
				authorizationValid &&
				(payload.transitions !== undefined ||
					payload.empty_trace_id !== undefined)
			);
		}
		case 'application_marker_committed':
			return (
				hasOnlyKeys(payload, ['markers', 'transitions']) &&
				(payload.markers === undefined ||
					(Array.isArray(payload.markers) &&
						payload.markers.every(isMarkerTransition))) &&
				(payload.transitions === undefined ||
					(Array.isArray(payload.transitions) &&
						payload.transitions.every(isTerminalTransition))) &&
				(payload.markers !== undefined || payload.transitions !== undefined)
			);
		case 'gate_release_committed':
			return (
				hasOnlyKeys(payload, ['releases']) &&
				Array.isArray(payload.releases) &&
				payload.releases.every(
					(item) =>
						isPlainRecord(item) &&
						hasOnlyKeys(item, ['trace_id', 'entry_id', 'release']) &&
						typeof item.trace_id === 'string' &&
						!!item.trace_id &&
						typeof item.entry_id === 'string' &&
						!!item.entry_id &&
						parseGateRelease(item.release) !== null,
				)
			);
		case 'terminal_attempt_idempotent':
			return (
				hasOnlyKeys(payload, ['trace_id', 'entry_ids']) &&
				typeof payload.trace_id === 'string' &&
				Array.isArray(payload.entry_ids) &&
				payload.entry_ids.every(
					(entryId) => typeof entryId === 'string' && !!entryId,
				)
			);
		case 'terminal_attempt_rejected':
			return (
				hasOnlyKeys(payload, ['trace_id', 'rejected']) &&
				typeof payload.trace_id === 'string' &&
				Array.isArray(payload.rejected) &&
				payload.rejected.every(
					(item) =>
						isPlainRecord(item) &&
						hasOnlyKeys(item, ['entry_id', 'reason']) &&
						typeof item.entry_id === 'string' &&
						typeof item.reason === 'string',
				)
			);
		case 'phase_close_intent':
		case 'phase_closed':
			return (
				hasOnlyKeys(payload, ['phase', 'phase_id', 'session_id', 'task_id']) &&
				typeof payload.phase === 'string' &&
				!!payload.phase &&
				(payload.phase_id === undefined ||
					(Number.isSafeInteger(payload.phase_id) &&
						(payload.phase_id as number) >= 1)) &&
				typeof payload.session_id === 'string' &&
				!!payload.session_id &&
				isOptionalString(payload.task_id)
			);
		case 'phase_id_backfilled':
			return (
				hasOnlyKeys(payload, ['items']) &&
				Array.isArray(payload.items) &&
				payload.items.length > 0 &&
				payload.items.every(
					(item) =>
						isPlainRecord(item) &&
						hasOnlyKeys(item, ['trace_id', 'entry_id', 'phase_id']) &&
						typeof item.trace_id === 'string' &&
						!!item.trace_id &&
						typeof item.entry_id === 'string' &&
						!!item.entry_id &&
						Number.isSafeInteger(item.phase_id) &&
						(item.phase_id as number) >= 1,
				)
			);
		case 'repair_uncertainty_installed':
			return (
				hasOnlyKeys(payload, ['uncertainty']) &&
				parseRepairUncertainty(payload.uncertainty) !== null
			);
		case 'repair_uncertainty_cleared':
			return (
				hasOnlyKeys(payload, [
					'phase',
					'session_id',
					'task_id',
					'repair_id',
					'cleared_by_event_id',
					'cleared_by_trace_id',
					'cleared_by_kind',
				]) &&
				typeof payload.phase === 'string' &&
				!!payload.phase &&
				typeof payload.session_id === 'string' &&
				!!payload.session_id &&
				isOptionalString(payload.task_id) &&
				isOptionalString(payload.repair_id) &&
				typeof payload.cleared_by_event_id === 'string' &&
				!!payload.cleared_by_event_id &&
				typeof payload.cleared_by_trace_id === 'string' &&
				!!payload.cleared_by_trace_id &&
				(payload.cleared_by_kind === 'membership_committed' ||
					payload.cleared_by_kind === 'empty_retrieval_committed')
			);
		case 'legacy_unverifiable':
			return (
				hasOnlyKeys(payload, ['reason_codes', 'trace_ids']) &&
				Array.isArray(payload.reason_codes) &&
				payload.reason_codes.every(
					(reason) => typeof reason === 'string' && !!reason,
				) &&
				(payload.trace_ids === undefined ||
					(Array.isArray(payload.trace_ids) &&
						payload.trace_ids.every(
							(traceId) => typeof traceId === 'string' && !!traceId,
						)))
			);
		case 'cutover_completed':
			return (
				hasOnlyKeys(payload, ['imported_count', 'imported_trace_ids']) &&
				Number.isInteger(payload.imported_count) &&
				(payload.imported_count as number) >= 0 &&
				Array.isArray(payload.imported_trace_ids) &&
				payload.imported_trace_ids.every(
					(traceId) => typeof traceId === 'string' && !!traceId,
				)
			);
		case 'checkpoint':
			return (
				hasOnlyKeys(payload, [
					'memberships',
					'empty_traces',
					'cutover_completed',
					'legacy_unverifiable',
					'legacy_trace_registry',
					'legacy_unverifiable_trace_ids',
					'phase_lifecycle',
					'repair_uncertainties',
					'audit_tail',
					'archive_prefix',
					'archive_segments',
				]) &&
				(payload.archive_segments === undefined ||
					(Array.isArray(payload.archive_segments) &&
						payload.archive_segments.length > 0 &&
						payload.archive_prefix !== undefined &&
						payload.archive_segments.every(
							(item) => parseArchivePrefixCommitment(item) !== null,
						))) &&
				(payload.archive_prefix === undefined ||
					parseArchivePrefixCommitment(payload.archive_prefix) !== null) &&
				Array.isArray(payload.memberships) &&
				payload.memberships.every((item) => parseMembership(item) !== null) &&
				Array.isArray(payload.empty_traces) &&
				payload.empty_traces.every((item) => parseEmptyTrace(item) !== null) &&
				typeof payload.cutover_completed === 'boolean' &&
				typeof payload.legacy_unverifiable === 'boolean' &&
				Array.isArray(payload.legacy_trace_registry) &&
				payload.legacy_trace_registry.every(
					(traceId) => typeof traceId === 'string' && !!traceId,
				) &&
				Array.isArray(payload.legacy_unverifiable_trace_ids) &&
				payload.legacy_unverifiable_trace_ids.every(
					(traceId) => typeof traceId === 'string' && !!traceId,
				) &&
				Array.isArray(payload.phase_lifecycle) &&
				payload.phase_lifecycle.every(
					(item) => parsePhaseLifecycle(item) !== null,
				) &&
				Array.isArray(payload.repair_uncertainties) &&
				payload.repair_uncertainties.every(
					(item) => parseRepairUncertainty(item) !== null,
				) &&
				Array.isArray(payload.audit_tail) &&
				payload.audit_tail.length <= MAX_AUDIT_TAIL_RECORDS &&
				payload.audit_tail.every((item) => parseAuditSummary(item) !== null)
			);
	}
}

function validateRecord(value: unknown, state: ChainHead): JournalRecord {
	if (!value || typeof value !== 'object')
		throw new Error('record is not an object');
	const row = value as JournalRecord;
	if (
		row.schema_version !== RECEIPT_SCHEMA_VERSION ||
		row.cutover_version !== RECEIPT_CUTOVER_VERSION ||
		row.seq !== state.lastSeq + 1 ||
		row.prev_hash !== state.lastHash ||
		!Number.isInteger(row.seq) ||
		typeof row.event_id !== 'string' ||
		!row.event_id ||
		!isValidTimestamp(row.timestamp) ||
		!(
			[
				'membership_committed',
				'empty_retrieval_committed',
				'terminal_committed',
				'terminal_attempt_rejected',
				'terminal_attempt_idempotent',
				'authorized_transition_committed',
				'application_marker_committed',
				'gate_release_committed',
				'phase_close_intent',
				'phase_closed',
				'phase_id_backfilled',
				'membership_restored',
				'repair_uncertainty_installed',
				'repair_uncertainty_cleared',
				'legacy_imported',
				'legacy_unverifiable',
				'cutover_completed',
				'checkpoint',
			] as unknown[]
		).includes(row.kind) ||
		typeof row.hash !== 'string'
	)
		throw new Error('record contract or chain mismatch');
	const { hash, ...withoutHash } = row;
	if (receiptRecordHash(withoutHash) !== hash)
		throw new Error('record hash mismatch');
	if (!validateRecordPayload(row)) throw new Error('record payload mismatch');
	return row;
}

/** Some editors add one mark when they save a file. It is not journal content. */
const withoutByteOrderMark = (bytes: Buffer): Buffer =>
	bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
		? bytes.subarray(3)
		: bytes;

async function loadState(
	paths: ReceiptLedgerPaths,
	observations: KnowledgeReceiptTransitionObservation[] = [],
	maxBytes = _internals.maxJournalBytes,
): Promise<LedgerState> {
	let bytes: Buffer | null;
	try {
		bytes = await readBytesIfPresent(paths.journal, maxBytes);
	} catch (error) {
		// The size limit is the only reason a read reports corruption.
		if (error instanceof ReceiptStoreError && error.code === 'store_corrupt') {
			throw new ReceiptStoreError(
				'store_corrupt',
				`receipt journal exceeds ${maxBytes} bytes; the architect must run repair_knowledge_receipt_ledger. It moves history to the archive files and loses no receipt. It cannot move critical receipts that can still block a gate: when those alone exceed the limit, it says so and no supported step can free enough space`,
			);
		}
		throw error;
	}
	const state = emptyState(observations);
	if (!bytes) return state;
	state.journalBytes = bytes.byteLength;
	const raw = withoutByteOrderMark(bytes).toString('utf8');
	const lines = raw.split('\n');
	const endedWithNewline = raw.endsWith('\n');
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line) continue;
		try {
			const record = validateRecord(JSON.parse(line), state);
			applyRecord(state, record);
			if (record.kind === 'checkpoint') {
				state.checkpointBytes = Buffer.byteLength(line, 'utf8') + 1;
			}
		} catch (error) {
			const tailDetail =
				i === lines.length - 1 && !endedWithNewline
					? ' (including an unterminated final record)'
					: '';
			throw new ReceiptStoreError(
				'store_corrupt',
				`receipt journal corruption at line ${i + 1}${tailDetail}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return state;
}

/** The end of the hash chain: the next record continues from here. */
type ChainHead = Pick<LedgerState, 'lastSeq' | 'lastHash'>;

const headAfter = (row: JournalRecord): ChainHead => ({
	lastSeq: row.seq,
	lastHash: row.hash,
});

function makeRecord(
	head: ChainHead,
	kind: ReceiptTransitionKind,
	payload: Record<string, unknown>,
	eventId: string = randomUUID(),
	sessionParents: ReadonlyMap<string, string | null> = new Map(),
	repairReleases: readonly RepairBlockRelease[] = [],
): JournalRecord {
	const withoutHash = {
		schema_version: RECEIPT_SCHEMA_VERSION as 2,
		cutover_version: RECEIPT_CUTOVER_VERSION as 1,
		seq: head.lastSeq + 1,
		prev_hash: head.lastHash,
		event_id: eventId,
		timestamp: nowIso(),
		kind,
		payload,
		...(sessionParents.size > 0
			? { session_parents: Object.fromEntries(sessionParents) }
			: {}),
		...(repairReleases.length > 0
			? { repair_releases: [...repairReleases] }
			: {}),
	};
	return { ...withoutHash, hash: receiptRecordHash(withoutHash) };
}

/**
 * Append a chain of records with one write and one sync. The first `required`
 * records must all fit, else nothing is written. Of the others, those that fit
 * are written. Returns the number of records written.
 */
async function appendRecords(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
	rows: readonly JournalRecord[],
	required = rows.length,
	limit = state.journalLimit,
): Promise<number> {
	let text = '';
	let bytes = 0;
	let count = 0;
	for (const row of rows) {
		const line = `${JSON.stringify(row)}\n`;
		const lineBytes = Buffer.byteLength(line, 'utf8');
		if (count >= required && state.journalBytes + bytes + lineBytes > limit)
			break;
		text += line;
		bytes += lineBytes;
		count++;
	}
	if (count === 0) return 0;
	if (state.journalBytes + bytes > limit) {
		throw new ReceiptJournalFullError(explainFullJournal(state, limit, bytes));
	}
	await _internals.appendFsynced(paths.journal, text);
	state.journalBytes += bytes;
	for (const row of rows.slice(0, count)) {
		applyRecord(state, row);
		queueRecordObservations(state, row);
	}
	return count;
}

async function appendRecord(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
	row: JournalRecord,
): Promise<void> {
	await appendRecords(paths, state, [row]);
}

function rejectionReasonCode(
	value: unknown,
): KnowledgeReceiptObservationReasonCode {
	switch (value) {
		case 'trace_not_found':
		case 'no_relevant_on_nonempty_trace':
		case 'id_not_in_trace':
		case 'wrong_session':
		case 'wrong_phase':
		case 'wrong_task':
		case 'duplicate_conflicting_terminal':
		case 'event_id_conflict':
		case 'invalid_outcome':
		case 'empty_receipt':
		case 'unauthorized_transition':
		case 'legacy_unverifiable':
			return value;
		default:
			return 'store_unavailable';
	}
}

function queueRecordObservations(state: LedgerState, row: JournalRecord): void {
	const base = {
		transition: row.kind,
		schemaVersion: RECEIPT_SCHEMA_VERSION,
	} as const;
	if (
		row.kind === 'membership_committed' ||
		row.kind === 'membership_restored' ||
		row.kind === 'legacy_imported'
	) {
		for (const value of Array.isArray(row.payload.memberships)
			? row.payload.memberships
			: []) {
			const membership = parseMembership(value);
			if (!membership) continue;
			state.observations.push({
				...base,
				reasonCode: 'committed',
				knowledgeTraceId: membership.trace_id,
				knowledgeEntryId: membership.entry_id,
				sessionId: membership.session_id,
				taskId: membership.task_id,
				phase: membership.phase,
				// A restored row can carry an outcome that was reported before.
				...(row.kind === 'membership_restored'
					? {}
					: {
							receiptOutcome: membership.terminal?.outcome,
							receiptSource: membership.terminal?.source,
						}),
			});
		}
		return;
	}
	if (row.kind === 'empty_retrieval_committed') {
		const trace = row.payload.trace as EmptyTrace | undefined;
		if (trace?.trace_id) {
			state.observations.push({
				...base,
				reasonCode: 'committed',
				knowledgeTraceId: trace.trace_id,
				sessionId: trace.session_id,
				taskId: trace.task_id,
				phase: trace.phase,
				receiptOutcome: trace.terminal_event_id ? 'no_relevant' : undefined,
			});
		}
		return;
	}
	if (
		row.kind === 'terminal_committed' ||
		row.kind === 'authorized_transition_committed' ||
		row.kind === 'application_marker_committed'
	) {
		const values =
			row.kind === 'application_marker_committed'
				? row.payload.markers
				: row.payload.transitions;
		for (const value of Array.isArray(values) ? values : []) {
			const transition = value as {
				trace_id?: string;
				entry_id?: string;
				terminal?: ReceiptTerminal;
				marker?: ReceiptApplicationMarker;
			};
			const outcome =
				transition.terminal?.outcome ?? transition.marker?.outcome;
			const source = transition.terminal?.source ?? transition.marker?.source;
			state.observations.push({
				...base,
				reasonCode: 'committed',
				knowledgeTraceId: transition.trace_id,
				knowledgeEntryId: transition.entry_id,
				receiptOutcome: outcome,
				receiptSource: source,
			});
		}
		if (typeof row.payload.empty_trace_id === 'string') {
			state.observations.push({
				...base,
				reasonCode: 'committed',
				knowledgeTraceId: row.payload.empty_trace_id,
				receiptOutcome: 'no_relevant',
			});
		}
		return;
	}
	if (row.kind === 'terminal_attempt_rejected') {
		for (const value of Array.isArray(row.payload.rejected)
			? row.payload.rejected
			: []) {
			const rejected = value as { entry_id?: string; reason?: string };
			state.observations.push({
				...base,
				reasonCode: rejectionReasonCode(rejected.reason),
				knowledgeTraceId:
					typeof row.payload.trace_id === 'string'
						? row.payload.trace_id
						: undefined,
				knowledgeEntryId: rejected.entry_id,
			});
		}
		return;
	}
	if (row.kind === 'gate_release_committed') {
		for (const value of Array.isArray(row.payload.releases)
			? row.payload.releases
			: []) {
			if (!isPlainRecord(value)) continue;
			const release = parseGateRelease(value.release);
			if (!release) continue;
			state.observations.push({
				...base,
				reasonCode: 'committed',
				knowledgeTraceId:
					typeof value.trace_id === 'string' ? value.trace_id : undefined,
				knowledgeEntryId:
					typeof value.entry_id === 'string' ? value.entry_id : undefined,
				receiptSource: release.source,
			});
		}
		return;
	}
	if (row.kind === 'terminal_attempt_idempotent') {
		for (const entryId of Array.isArray(row.payload.entry_ids)
			? row.payload.entry_ids
			: []) {
			state.observations.push({
				...base,
				reasonCode: 'idempotent',
				knowledgeTraceId:
					typeof row.payload.trace_id === 'string'
						? row.payload.trace_id
						: undefined,
				knowledgeEntryId: typeof entryId === 'string' ? entryId : undefined,
			});
		}
		return;
	}
	state.observations.push({
		...base,
		reasonCode:
			row.kind === 'legacy_unverifiable' ? 'legacy_unverifiable' : 'committed',
		knowledgeTraceId:
			typeof row.payload.trace_id === 'string'
				? row.payload.trace_id
				: undefined,
		phase:
			typeof row.payload.phase === 'string' ? row.payload.phase : undefined,
	});
}

async function writeSnapshot(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
): Promise<void> {
	const snapshot = {
		schema_version: RECEIPT_SCHEMA_VERSION,
		cutover_version: RECEIPT_CUTOVER_VERSION,
		authoritative: false,
		rebuildable: true,
		through_seq: state.lastSeq,
		through_hash: state.lastHash,
		memberships: [...state.memberships.values()],
		empty_traces: [...state.emptyTraces.values()],
		cutover_completed: state.cutoverCompleted,
		legacy_unverifiable: state.legacyUnverifiable,
		legacy_trace_registry: [...state.legacyTraceRegistry].sort(),
		legacy_unverifiable_trace_ids: [...state.legacyUnverifiableTraceIds].sort(),
		phase_lifecycle: [...state.phaseLifecycle.values()],
		repair_uncertainties: [...state.repairUncertainties.values()],
		audit_tail: state.auditTail,
	};
	await atomicWriteFsynced(paths.snapshot, `${JSON.stringify(snapshot)}\n`);
}

function unavailable(error: unknown): ReceiptUnavailable {
	if (error instanceof ReceiptStoreError)
		return {
			ok: false,
			code: error.code,
			detail: error.message,
			uncertainty: error.message,
			...(error instanceof ReceiptJournalFullError
				? { journal_full: true as const }
				: {}),
			...(error instanceof ReceiptRepairBlockError
				? { repair_block: true as const }
				: {}),
		};
	const detail = error instanceof Error ? error.message : String(error);
	return { ok: false, code: 'store_unavailable', detail, uncertainty: detail };
}

async function ensureCutoverLocked(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
	graceDays: number,
): Promise<void> {
	if (state.cutoverCompleted) return;
	// Validate before cutover can turn a missing journal into apparent
	// authority for a pre-existing archive.
	if (state.recordCount === 0) await ensureArchives(paths, state);
	let imported: ReceiptMembership[] = [];
	const unverifiable = new Set<string>();
	const unverifiableTraceIds = new Set<string>();
	if (existsSync(paths.linkPointer)) {
		unverifiable.add('linked_legacy_store');
	} else {
		let raw: string | null = null;
		try {
			raw = await readUtf8IfPresent(paths.legacyEvents, MAX_LEGACY_BYTES);
		} catch (error) {
			if (
				error instanceof ReceiptStoreError &&
				error.code === 'store_corrupt'
			) {
				unverifiable.add('oversized_legacy_store');
			} else {
				throw error;
			}
		}
		if (raw) {
			const events: Array<Record<string, unknown>> = [];
			for (const line of raw.split('\n').filter(Boolean)) {
				try {
					events.push(JSON.parse(line) as Record<string, unknown>);
				} catch {
					unverifiable.add('malformed_legacy_line');
				}
			}
			const retrievals = new Map<string, Array<Record<string, unknown>>>();
			const observedTraceIds = new Set<string>();
			for (const event of events) {
				if (typeof event.trace_id === 'string' && event.trace_id) {
					observedTraceIds.add(event.trace_id);
				}
				if (event.type !== 'retrieved' || typeof event.trace_id !== 'string') {
					continue;
				}
				const rows = retrievals.get(event.trace_id) ?? [];
				rows.push(event);
				retrievals.set(event.trace_id, rows);
			}
			for (const [traceId, rows] of retrievals) {
				if (rows.length !== 1) {
					unverifiable.add('duplicate_legacy_trace');
					unverifiableTraceIds.add(traceId);
					continue;
				}
				const event = rows[0];
				if (
					typeof event.session_id !== 'string' ||
					!event.session_id ||
					!Array.isArray(event.result_ids)
				) {
					unverifiable.add('malformed_legacy_membership');
					unverifiableTraceIds.add(traceId);
					continue;
				}
				const timestamp =
					typeof event.timestamp === 'string' ? event.timestamp : '';
				if (!Number.isFinite(Date.parse(timestamp))) {
					unverifiable.add('malformed_legacy_timestamp');
					unverifiableTraceIds.add(traceId);
					continue;
				}
				// Legacy diagnostics contain no durable phase-close proof. A structurally
				// complete unresolved membership therefore remains live regardless of age;
				// timestamp-only expiry would discard multi-day phases.
				const entryIds = event.result_ids;
				if (
					entryIds.length === 0 ||
					entryIds.some((entryId) => typeof entryId !== 'string' || !entryId) ||
					new Set(entryIds).size !== entryIds.length
				) {
					unverifiable.add('malformed_legacy_membership');
					unverifiableTraceIds.add(traceId);
					continue;
				}
				const traceMemberships: ReceiptMembership[] = [];
				let traceUnverifiable = false;
				for (const entryId of entryIds as string[]) {
					const terminals = events.filter(
						(candidate) =>
							isReceiptOutcome(candidate.type) &&
							candidate.trace_id === traceId &&
							candidate.knowledge_id === entryId &&
							candidate.session_id === event.session_id,
					);
					const distinctOutcomes = new Set(
						terminals.map((terminal) => terminal.type),
					);
					if (distinctOutcomes.size > 1) {
						unverifiable.add('conflicting_legacy_terminal');
						unverifiableTraceIds.add(traceId);
						traceUnverifiable = true;
						break;
					}
					const terminalEvent = terminals.at(-1);
					let terminal: ReceiptTerminal | undefined;
					if (terminalEvent) {
						if (
							typeof terminalEvent.event_id !== 'string' ||
							!terminalEvent.event_id ||
							typeof terminalEvent.timestamp !== 'string' ||
							!Number.isFinite(Date.parse(terminalEvent.timestamp))
						) {
							unverifiable.add('malformed_legacy_terminal');
							unverifiableTraceIds.add(traceId);
							traceUnverifiable = true;
							break;
						}
						terminal = {
							outcome: terminalEvent.type as ReceiptOutcome,
							// Legacy cutover: an out-of-taxonomy legacy source (e.g.
							// the pre-#2032 agent-name strings) is legacy ambiguity —
							// typed 'unknown', never inferred (#2032 review F-001).
							source: normalizeReceiptSource(terminalEvent.source),
							reason:
								typeof terminalEvent.reason === 'string'
									? terminalEvent.reason
									: undefined,
							event_id: terminalEvent.event_id,
							committed_at: terminalEvent.timestamp,
						};
					}
					traceMemberships.push({
						trace_id: traceId,
						entry_id: entryId,
						session_id: event.session_id,
						phase: typeof event.phase === 'string' ? event.phase : undefined,
						task_id:
							typeof event.task_id === 'string' ? event.task_id : undefined,
						agent: typeof event.agent === 'string' ? event.agent : undefined,
						// Legacy rows did not persist an exact critical snapshot. Preserve the
						// fail-closed obligation instead of inferring a safe non-critical value.
						critical: true,
						committed_at: timestamp,
						membership_event_id:
							typeof event.event_id === 'string' && event.event_id
								? event.event_id
								: randomUUID(),
						grace_days: graceDays,
						exposure_kind: legacyExposureKind(event),
						origin: 'legacy',
						terminal,
						terminal_history: terminal ? [{ ...terminal }] : undefined,
					});
				}
				if (!traceUnverifiable) {
					// A repair can come before the cutover, and the rows it keeps are newer.
					imported.push(
						...traceMemberships.filter(
							(row) =>
								!state.memberships.has(keyOf(row.trace_id, row.entry_id)),
						),
					);
				}
			}
			for (const traceId of observedTraceIds) {
				if (!retrievals.has(traceId)) {
					unverifiable.add('evicted_legacy_membership');
					unverifiableTraceIds.add(traceId);
				}
			}
		} else {
			unverifiable.add(
				existsSync(paths.legacyEvents)
					? 'empty_legacy_store'
					: 'missing_legacy_store',
			);
		}
	}
	if (imported.length) {
		const row = makeRecord(state, 'legacy_imported', { memberships: imported });
		if (
			state.journalBytes + Buffer.byteLength(JSON.stringify(row), 'utf8') >
			_internals.exposureJournalBytes
		) {
			// Too large for the journal: the same outcome as a legacy file above its
			// read limit. The file itself stays untouched.
			unverifiable.add('oversized_legacy_store');
			for (const { trace_id } of imported) unverifiableTraceIds.add(trace_id);
			imported = [];
		} else {
			await appendRecord(paths, state, row);
		}
	}
	if (unverifiable.size) {
		await appendRecord(
			paths,
			state,
			makeRecord(state, 'legacy_unverifiable', {
				reason_codes: [...unverifiable].sort(),
				trace_ids: [...unverifiableTraceIds].sort(),
			}),
		);
	}
	await appendRecord(
		paths,
		state,
		makeRecord(state, 'cutover_completed', {
			imported_count: imported.length,
			imported_trace_ids: [
				...new Set(imported.map((membership) => membership.trace_id)),
			].sort(),
		}),
	);
}

function isReceiptOutcome(value: unknown): value is ReceiptOutcome {
	return (
		value === 'applied' ||
		value === 'ignored' ||
		value === 'contradicted' ||
		value === 'violated' ||
		value === 'n_a'
	);
}

function isLegacyUnverifiableTrace(
	state: LedgerState,
	traceId: string,
): boolean {
	if (state.legacyTraceRegistry.has(traceId)) return true;
	if (state.legacyUnverifiableTraceIds.has(traceId)) return true;
	if (!state.legacyUnverifiable) return false;
	if (state.archives?.views.some((view) => view.derived.hasV2Rows)) {
		return false;
	}
	// A project with no V2 authority yet cannot distinguish an absent/evicted
	// pre-cutover trace. Once exact V2 memberships exist, unrelated unknown IDs
	// are ordinary trace misses rather than being mislabeled legacy forever.
	return ![...state.memberships.values()].some(
		(membership) => membership.origin === 'v2',
	);
}

function rawSha256(value: Buffer | string): string {
	return createHash('sha256').update(value).digest('hex');
}

/**
 * The repair blocks that a phase and session meet. A label holds the status of
 * the phase, which changes when its last task ends, so one number is one phase.
 * A label without a number, and a query without a session, match only the exact
 * label: a block must not hide the directives of other sessions.
 */
function overlappingRepairUncertainties(
	state: LedgerState,
	filters: {
		phase?: string;
		phase_id?: number;
		session_id?: string;
	},
): ReceiptRepairUncertainty[] {
	const phaseId = filters.session_id
		? (filters.phase_id ?? receiptFilingPhaseId(filters.phase ?? ''))
		: undefined;
	return [...state.repairUncertainties.values()].filter((uncertainty) => {
		if (filters.session_id && filters.session_id !== uncertainty.session_id) {
			return false;
		}
		if (
			filters.phase &&
			filters.phase !== uncertainty.phase &&
			(phaseId === undefined ||
				receiptFilingPhaseId(uncertainty.phase) !== phaseId)
		) {
			return false;
		}
		return true;
	});
}

function repairBlockError(
	uncertainties: ReceiptRepairUncertainty[],
): ReceiptRepairBlockError {
	const scoped = uncertainties
		.slice(0, MAX_NAMED_BLOCKS)
		.map(
			({ session_id, phase }) => `${scopeText(session_id)}/${scopeText(phase)}`,
		)
		.join(', ');
	const others = uncertainties.length - MAX_NAMED_BLOCKS;
	// #3767: pending re-evaluation is a deterministic policy state, not store
	// unavailability — the block clears only via the repair re-evaluation flow.
	return new ReceiptRepairBlockError(
		`receipt authority pending re-evaluation for repaired phase/session scope: ${scoped}${others > 0 ? ` and ${others} more` : ''}. In each of these sessions, as architect, run repair_knowledge_receipt_ledger for the phase and then the knowledge_recall that it names`,
	);
}

function hasAuthoritativeEventId(state: LedgerState, eventId: string): boolean {
	for (const membership of state.memberships.values()) {
		if (
			membership.membership_event_id === eventId ||
			membership.application_marker?.event_id === eventId ||
			membership.gate_release?.event_id === eventId ||
			membership.terminal?.event_id === eventId ||
			membership.terminal_history?.some(
				(terminal) => terminal.event_id === eventId,
			)
		) {
			return true;
		}
	}
	for (const trace of state.emptyTraces.values()) {
		if (
			trace.empty_event_id === eventId ||
			trace.terminal_event_id === eventId
		) {
			return true;
		}
	}
	for (const lifecycle of state.phaseLifecycle.values()) {
		if (
			lifecycle.intent_event_id === eventId ||
			lifecycle.closed_event_id === eventId
		) {
			return true;
		}
	}
	return state.auditTail.some((summary) => summary.event_id === eventId);
}

async function runLocked<T>(
	directory: string,
	graceDays: number | undefined,
	action: (
		paths: ReceiptLedgerPaths,
		state: LedgerState,
		resolvedGraceDays: number,
	) => Promise<T>,
	options: {
		compact?: boolean;
		writeSnapshot?: boolean;
		/** Load archive files for a read. A call that compacts always does. */
		archives?: boolean;
	} = {},
): Promise<ReceiptLedgerResult<T>> {
	const observations: KnowledgeReceiptTransitionObservation[] = [];
	const needsArchives = options.compact !== false || options.archives === true;
	if (needsArchives) await warmArchives(directory);
	try {
		const result = await withReceiptLedgerLock(directory, async (paths) => {
			const state = await loadState(paths, observations);
			const resolvedGraceDays =
				graceDays ??
				(state.cutoverCompleted
					? DEFAULT_RECEIPT_GRACE_DAYS
					: configuredGraceDays(directory));
			if (needsArchives) await ensureArchives(paths, state);
			if (options.compact !== false) await settleArchivedRows(paths, state);
			await ensureCutoverLocked(paths, state, resolvedGraceDays);
			if (options.compact !== false) await compactIfNeeded(paths, state);
			const result = await action(paths, state, resolvedGraceDays);
			// The journal is authoritative and has already been fsynced. A derived
			// snapshot failure must never turn that commit into an apparent failure or
			// suppress an exposure whose membership is now durable.
			if (options.writeSnapshot !== false) {
				await _internals.writeSnapshot(paths, state).catch(() => undefined);
			}
			return { ok: true as const, ...result };
		});
		for (const observation of observations) {
			emitKnowledgeReceiptTransition(observation);
			// Learning-health liveness feed (#2044): fresh commit transitions only
			// (never journal replay — `queueRecordObservations` runs on append).
			// Never-throw; no I/O; keeps the ledger drain on its hot path.
			observeReceiptTransition({
				directory,
				kind: observation.transition,
				traceId: observation.knowledgeTraceId ?? '',
				receiptOutcome: observation.receiptOutcome,
				receiptSource: observation.receiptSource,
			});
		}
		return result;
	} catch (error) {
		for (const observation of observations) {
			emitKnowledgeReceiptTransition(observation);
			observeReceiptTransition({
				directory,
				kind: observation.transition,
				traceId: observation.knowledgeTraceId ?? '',
				receiptOutcome: observation.receiptOutcome,
				receiptSource: observation.receiptSource,
			});
		}
		return unavailable(error);
	}
}

export async function withValidatedReceiptIdentity<T>(
	directory: string,
	action: (identity: string) => Promise<T>,
): Promise<T> {
	await warmArchives(directory);
	const result = await withReceiptLedgerLock(directory, async (paths) => {
		const state = await loadState(paths);
		const identity = receiptIdentity(state, await ensureArchives(paths, state));
		// The lock wrapper classifies receipt I/O failures. Preserve an
		// independent plan failure through lock release.
		try {
			return { ok: true as const, value: await action(identity) };
		} catch (error) {
			return { ok: false as const, error };
		}
	});
	if (!result.ok) throw result.error;
	return result.value;
}

function buildCheckpointPayload(
	state: LedgerState,
	commitments: ArchiveCommitments,
): Record<string, unknown> {
	return {
		memberships: [...state.memberships.values()],
		empty_traces: [...state.emptyTraces.values()],
		cutover_completed: state.cutoverCompleted,
		legacy_unverifiable: state.legacyUnverifiable,
		legacy_trace_registry: [...state.legacyTraceRegistry].sort(),
		legacy_unverifiable_trace_ids: [...state.legacyUnverifiableTraceIds].sort(),
		phase_lifecycle: [...state.phaseLifecycle.values()],
		repair_uncertainties: [...state.repairUncertainties.values()],
		audit_tail: state.auditTail,
		...(commitments.prefix ? { archive_prefix: commitments.prefix } : {}),
		// Written only after a second file exists.
		...(commitments.segments.length
			? { archive_segments: commitments.segments }
			: {}),
	};
}

function makeCheckpoint(
	base: LedgerState,
	state: LedgerState,
	commitments: ArchiveCommitments,
): JournalRecord {
	return makeRecord(
		base,
		'checkpoint',
		buildCheckpointPayload(state, commitments),
		undefined,
		state.sessionParents,
		state.repairReleases,
	);
}

interface ExposureInput {
	trace_id: string;
	phase?: string;
	session_id: string;
	task_id?: string;
	repair_re_evaluation?: ReceiptRepairReevaluationProof;
}

/** The repair that a retrieval re-evaluates, only with a proof that names it. */
function repairAnsweredBy(
	state: LedgerState,
	input: ExposureInput,
): ReceiptRepairUncertainty | undefined {
	const proof = input.repair_re_evaluation;
	if (!input.phase || !proof?.scope_complete) return undefined;
	// A journal of an older version can hold two blocks of one phase.
	return overlappingRepairUncertainties(state, {
		phase: input.phase,
		session_id: input.session_id,
	}).find(
		(active) =>
			proof.repair_id === active.repair_id &&
			(active.task_id === undefined || input.task_id === active.task_id),
	);
}

/**
 * Commit the records of one new exposure. New exposures stop below the hard
 * limit, with one exception: the re-evaluation that an active repair waits for.
 * A gate of the phase stays shut until then, so a journal above that limit could
 * never be emptied (#4364). The record that ends the repair is in the same
 * write, so each repair gets this space once.
 */
async function commitExposure(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
	input: ExposureInput,
	rows: [JournalRecord, ...JournalRecord[]],
): Promise<void> {
	const repair = repairAnsweredBy(state, input);
	if (!repair) {
		const limit = Math.min(state.journalLimit, _internals.exposureJournalBytes);
		await appendRecords(paths, state, rows, rows.length, limit);
		return;
	}
	const cleared = makeRecord(
		headAfter(rows.at(-1) as JournalRecord),
		'repair_uncertainty_cleared',
		{
			phase: repair.phase,
			session_id: input.session_id,
			task_id: input.task_id,
			repair_id: repair.repair_id,
			cleared_by_event_id: rows[0].event_id,
			cleared_by_trace_id: input.trace_id,
			cleared_by_kind: rows[0].kind,
		},
	);
	await appendRecords(paths, state, [...rows, cleared]);
}

/** A phase of a session that needs a repair block, because of dropped records. */
export interface DroppedScope {
	session_id: string;
	phase: string;
}

interface SalvagedReceiptJournal {
	state: LedgerState;
	/** The records after the valid prefix that are intact themselves. */
	dropped: Iterable<JournalRecord>;
	corruption_detail: string;
	salvage_through_seq: number;
	salvage_through_hash: string;
}

/**
 * The intact records of the dropped lines, also the first one when only its
 * place in the chain is wrong. The chain is broken there, so a line counts only
 * with a valid hash and payload of its own. A repeated line counts once.
 */
function* intactRecords(
	lines: readonly Buffer[],
	decoder: TextDecoder,
	seen: Set<string>,
): Iterable<JournalRecord> {
	for (const line of lines) {
		let record: JournalRecord;
		try {
			const value = JSON.parse(decoder.decode(line));
			record = validateRecord(value, {
				lastSeq: value.seq - 1,
				lastHash: value.prev_hash,
			});
		} catch {
			continue;
		}
		if (seen.has(record.hash)) continue;
		seen.add(record.hash);
		yield record;
	}
}

/**
 * Apply a dropped record to a state that shows the store before the damage. Two
 * histories can be mixed there, so no row that is known is replaced, and a
 * checkpoint only adds what it holds.
 */
function replayDropped(state: LedgerState, record: JournalRecord): void {
	const { memberships, phase_lifecycle, repair_uncertainties } = record.payload;
	if (!Array.isArray(memberships)) {
		applyRecord(state, record);
		return;
	}
	const isCheckpoint = record.kind === 'checkpoint';
	applyRecord(state, {
		...record,
		kind: isCheckpoint ? 'membership_committed' : record.kind,
		payload: {
			memberships: memberships.filter((value) => {
				const row = parseMembership(value);
				const known =
					row && state.memberships.get(keyOf(row.trace_id, row.entry_id));
				return (
					!known || (row?.archive_revision ?? 0) > (known.archive_revision ?? 0)
				);
			}),
		},
	});
	if (!isCheckpoint) return;
	for (const value of phase_lifecycle as unknown[]) {
		const row = parsePhaseLifecycle(value);
		if (!row) continue;
		const key = phaseLifecycleKey(row.phase, row.session_id, row.task_id);
		if (!state.phaseLifecycle.has(key)) state.phaseLifecycle.set(key, row);
	}
	for (const value of repair_uncertainties as unknown[]) {
		const block = parseRepairUncertainty(value);
		if (!block) continue;
		const key = repairUncertaintyKey(block.phase, block.session_id);
		if (!state.repairUncertainties.has(key)) {
			state.repairUncertainties.set(key, block);
		}
	}
}

/**
 * A replayed row with the answer that counts. Dropped lines can be from an old
 * copy of the journal, and they never replace a newer answer that is kept. Only an
 * authorized transition replaces an answer, so a kept one always wins. Else the
 * later answer counts.
 */
function withKeptAnswer(
	row: ReceiptMembership,
	kept: ReceiptMembership | undefined,
): ReceiptMembership {
	const { terminal } = row;
	if (!terminal || !kept?.terminal) return row;
	const keptWins =
		kept.terminal.authorized_transition !== undefined ||
		kept.terminal.committed_at > terminal.committed_at;
	return keptWins ? { ...row, terminal: kept.terminal } : row;
}

/** A session with open critical directives that name no phase number. */
type UnnumberedScope = Omit<DroppedScope, 'phase'> & { phase?: string };

/**
 * The sessions and phases with an open critical directive that the repair
 * dropped, in whole or only its last answer. `before` is the store before the
 * damage, as far as it can be read, and `kept` is what the repair keeps.
 *
 * `numbered` are those whose phase close waited for it, so they need a block. A
 * close belongs to one task, but a block covers the whole phase. So this looks at
 * each row, and one open directive of any task is enough. No phase close waits
 * for `unnumbered` ones, because phase_complete asks with a number. Lane children
 * close no phase, so they are in neither list.
 *
 * `violations` are the dropped receipts of `numbered` phases whose current answer
 * is a violation without a later `applied`. An older `applied` can be in the kept
 * part, and it must not count as the answer to them.
 */
function openDroppedScopes(
	before: LedgerState,
	kept: LedgerState,
): {
	numbered: DroppedScope[];
	unnumbered: UnnumberedScope[];
	violations: Set<ReceiptMembership>;
} {
	const scopes = new Map<
		string,
		UnnumberedScope & {
			id?: number;
			directives: Map<string, ReceiptMembership[]>;
		}
	>();
	for (const replayed of before.memberships.values()) {
		if (!isGateRow(replayed)) continue;
		// Only settled receipts go to an archive file, so this is an old copy of one.
		const archived = before.archives?.views.some(
			(view) =>
				(view.revisions.get(archiveKey(replayed)) ?? -1) >=
				(replayed.archive_revision ?? 0),
		);
		if (archived) continue;
		const row = withKeptAnswer(
			replayed,
			kept.memberships.get(keyOf(replayed.trace_id, replayed.entry_id)),
		);
		// A close finds a row by its phase number or by its label, and the two can
		// name different phases.
		const labelId = extractPhaseIdFromLabel(row.phase);
		const ids = [row.phase_id ?? labelId];
		if (labelId !== undefined && labelId !== ids[0]) ids.push(labelId);
		for (const id of ids) {
			const key = JSON.stringify([row.session_id, id ?? [row.phase]]);
			const scope = scopes.get(key) ?? {
				session_id: row.session_id,
				phase: id === undefined ? row.phase : `Phase ${id}`,
				id,
				directives: new Map(),
			};
			scopes.set(key, scope);
			if (labelId === id) scope.phase = row.phase;
			const rows = scope.directives.get(row.entry_id);
			if (rows) rows.push(row);
			else scope.directives.set(row.entry_id, [row]);
		}
	}
	const architects = architectSessions(before);
	const isLost = (row: ReceiptMembership): boolean => {
		const same = kept.memberships.get(keyOf(row.trace_id, row.entry_id));
		return !same || same.terminal?.event_id !== row.terminal?.event_id;
	};
	// A close sees the rows with its number. It sees a row with another number
	// only while the plan has exactly the label of that row. An answer that one of
	// these closes does not see must not hide that it was open there.
	const violations = new Set<ReceiptMembership>();
	const isOpen = (rows: ReceiptMembership[], id?: number): boolean => {
		const numberOf = (row: ReceiptMembership) =>
			row.phase_id ?? extractPhaseIdFromLabel(row.phase);
		const own = rows.filter((row) => numberOf(row) === id);
		const byLabel = rows.filter((row) => numberOf(row) !== id);
		let open = false;
		for (const label of [
			undefined,
			...new Set(byLabel.map((row) => row.phase)),
		]) {
			const seen = own.concat(byLabel.filter((row) => row.phase === label));
			const { resolved, unremediated } = directiveResolution(seen);
			if (resolved || !seen.some(isLost)) continue;
			open = true;
			if (id === undefined) continue;
			for (const row of unremediated) if (isLost(row)) violations.add(row);
		}
		return open;
	};
	const numbered: DroppedScope[] = [];
	const unnumbered: UnnumberedScope[] = [];
	for (const { session_id, phase, id, directives } of scopes.values()) {
		if (provenParent(before, architects, session_id) !== undefined) continue;
		// Each directive is looked at, because each can have a violation.
		const open = [...directives.values()].filter((rows) => isOpen(rows, id));
		if (open.length === 0) continue;
		if (id === undefined) unnumbered.push({ session_id, phase });
		else numbered.push({ session_id, phase: phase ?? `Phase ${id}` });
	}
	return { numbered, unnumbered, violations };
}

/**
 * Put a dropped receipt with its answer back into the rows that a repair keeps.
 * It keeps the time of the answer, because only a later `applied` remediates it.
 */
function carryOver(
	kept: LedgerState,
	before: LedgerState,
	row: ReceiptMembership,
): void {
	kept.memberships.set(keyOf(row.trace_id, row.entry_id), row);
	if (row.origin === 'legacy') kept.legacyTraceRegistry.add(row.trace_id);
	// No parent was proven for its session before the damage. The records that
	// showed this can be dropped, and then a parent's close would settle the row.
	if (before.sessionParents.has(row.session_id)) {
		kept.sessionParents.set(row.session_id, null);
	}
}

/** The first scopes for a result, and the same with the number of others as text. */
function nameScopes<T extends UnnumberedScope>(
	scopes: readonly T[],
): { shown: T[]; text: string } {
	const shown = scopes.slice(0, MAX_DROPPED_SCOPES).map((scope) => ({
		...scope,
		session_id: scopeText(scope.session_id),
		...(scope.phase === undefined ? {} : { phase: scopeText(scope.phase) }),
	}));
	const names = shown.map(
		({ session_id, phase }) =>
			`session ${JSON.stringify(session_id)}, ${phase === undefined ? 'no phase' : `phase ${JSON.stringify(phase)}`}`,
	);
	if (scopes.length > shown.length) {
		names.push(`and ${scopes.length - shown.length} more`);
	}
	return { shown, text: names.join('; ') };
}

/** One phase number of one session is one scope, whatever its label is. */
const blockScopeKey = ({ session_id, phase }: DroppedScope): string =>
	JSON.stringify([session_id, receiptFilingPhaseId(phase) ?? phase]);

function salvageReceiptJournal(
	journal: Buffer,
	observations: KnowledgeReceiptTransitionObservation[],
): SalvagedReceiptJournal {
	const state = emptyState(observations);
	const raw = withoutByteOrderMark(journal);
	const lines: Buffer[] = [];
	let start = 0;
	for (let index = 0; index < raw.byteLength; index++) {
		if (raw[index] !== 0x0a) continue;
		lines.push(raw.subarray(start, index));
		start = index + 1;
	}
	if (start < raw.byteLength) lines.push(raw.subarray(start));
	const endedWithNewline = raw.at(-1) === 0x0a;
	// Without ignoreBOM a mark before any line would be dropped here but not by
	// `loadState`.
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const seen = new Set<string>();
	for (let i = 0; i < lines.length; i++) {
		const lineBytes = lines[i];
		if (lineBytes.byteLength === 0) continue;
		try {
			const line = decoder.decode(lineBytes);
			const record = validateRecord(JSON.parse(line), state);
			applyRecord(state, record);
			seen.add(record.hash);
		} catch (error) {
			const tailDetail =
				i === lines.length - 1 && !endedWithNewline
					? ' (including an unterminated final record)'
					: '';
			return {
				state,
				corruption_detail: `receipt journal corruption at line ${i + 1}${tailDetail}: ${
					error instanceof Error ? error.message : String(error)
				}`,
				salvage_through_seq: state.lastSeq,
				salvage_through_hash: state.lastHash,
				dropped: intactRecords(lines.slice(i), decoder, seen),
			};
		}
	}
	// #3767: repair on a readable authority is a failed policy precondition,
	// not a store failure — retrying the identical repair fails forever.
	throw new ReceiptStoreError(
		'receipt_policy_rejected',
		'repair requested on readable receipt authority',
	);
}

/** Archive check of a repair. It comes before every write of the repair. */
async function checkArchivesForRepair(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
): Promise<ReceiptArchives> {
	try {
		return await ensureArchives(paths, state);
	} catch (error) {
		if (error instanceof ReceiptStoreError && error.code === 'store_corrupt') {
			throw new ReceiptStoreError(
				'store_corrupt',
				describeArchiveFault(
					paths,
					state.archiveCommitments,
					state.lastSeq > 0,
					error,
				),
			);
		}
		throw error;
	}
}

export interface RepairKnowledgeReceiptLedgerInput {
	phase: string;
	session_id: string;
	task_id?: string;
	reason: string;
	grace_days?: number;
}

export interface ReceiptRepairReevaluationProof {
	repair_id: string;
	/** Exact producer assertion that this retrieval covered the full repaired scope. */
	scope_complete: boolean;
}

type RepairBlockRef = Pick<
	ReceiptRepairUncertainty,
	'repair_id' | 'phase' | 'task_id'
>;

interface ReceiptRepairOutcome {
	status:
		| 'validated_projection'
		| 'repaired_authority'
		| 'pending_re_evaluation'
		| 'recovered_oversized';
	pending_re_evaluation: boolean;
	/** Receipts moved to the archive files by an oversized-journal recovery. */
	archived_receipts?: number;
	repair_id?: string;
	/** Phase label of the block. A repeated repair can come with a newer label. */
	phase?: string;
	/** Task that the re-evaluation must name: the one of the first repair. */
	task_id?: string;
	salvage_through_seq: number;
	salvage_through_hash: string;
	/** File that holds the exact bytes of the corrupt journal. */
	capture_file?: string;
	/** What the repair could not keep in the journal, and where it is. */
	salvage_note?: string;
	/**
	 * Scopes that the repair blocked besides its own, because the dropped lines
	 * held an open critical directive or an older block of them. At most 20.
	 */
	dropped_scopes?: DroppedScope[];
	/** The number of all those scopes. */
	dropped_scopes_total?: number;
	/**
	 * Sessions whose open critical directives were dropped and name no phase
	 * number. No phase close waits for these, so they get no block. At most 20.
	 */
	unblocked_scopes?: UnnumberedScope[];
	/** The number of all those scopes. */
	unblocked_scopes_total?: number;
	/** Other blocks of this session. Each of them needs its own recall. */
	other_blocks?: RepairBlockRef[];
	other_blocks_total?: number;
	/** The journal is still full: the step that lets new receipts in. */
	next_step?: string;
}

/**
 * The blocks of the session that the result does not name yet. The application
 * gate reads all phases, so each of them stops the session.
 */
function otherBlocks(
	state: LedgerState,
	session_id: string,
	namedId: string | undefined,
): Pick<ReceiptRepairOutcome, 'other_blocks' | 'other_blocks_total'> {
	const others = overlappingRepairUncertainties(state, { session_id }).filter(
		(block) => block.repair_id !== namedId,
	);
	if (others.length === 0) return {};
	return {
		other_blocks: others
			.slice(0, MAX_NAMED_BLOCKS)
			.map(({ repair_id, phase, task_id }) => ({ repair_id, phase, task_id })),
		other_blocks_total: others.length,
	};
}

/** Set when a repaired journal still refuses new receipts. */
function nextStepIfFull(
	state: LedgerState,
	session: string,
): Pick<ReceiptRepairOutcome, 'next_step'> {
	const limit = _internals.exposureJournalBytes;
	const reserve = _internals.newReceiptReserveBytes;
	if (state.journalBytes + reserve <= limit) return {};
	return { next_step: explainFullJournal(state, limit, reserve, session) };
}

/**
 * Repair of a journal with a corrupt line (#4364). Nothing is written until the
 * valid prefix is salvaged in memory and the archive files are checked. The
 * exact original is then kept in a capture file before the journal is replaced
 * in one step, so a crash at any point leaves the original or the repair.
 */
async function replaceCorruptJournal(
	directory: string,
	paths: ReceiptLedgerPaths,
	input: RepairKnowledgeReceiptLedgerInput,
	reason: string,
	observations: KnowledgeReceiptTransitionObservation[],
): Promise<ReceiptRepairOutcome> {
	const raw =
		(await readBytesIfPresent(
			paths.journal,
			_internals.maxRecoveryJournalBytes,
		).catch((error: unknown) => {
			// The size limit is the only reason a read reports corruption.
			if (
				!(error instanceof ReceiptStoreError) ||
				error.code !== 'store_corrupt'
			) {
				throw error;
			}
			throw new ReceiptStoreError(
				'store_corrupt',
				`receipt journal exceeds ${_internals.maxRecoveryJournalBytes} bytes, the most that a repair can read. Repair changed no receipt file, and repeating it does not help. ${restoreAllStep(paths)}`,
			);
		})) ?? Buffer.alloc(0);
	const salvaged = salvageReceiptJournal(raw, observations);
	const { corruption_detail, salvage_through_seq, salvage_through_hash } =
		salvaged;
	const graceDays =
		input.grace_days ??
		(salvaged.state.cutoverCompleted
			? DEFAULT_RECEIPT_GRACE_DAYS
			: configuredGraceDays(directory));
	const archives = await checkArchivesForRepair(paths, salvaged.state).catch(
		(error: unknown) => {
			if (!(error instanceof ReceiptStoreError)) throw error;
			throw new ReceiptStoreError(
				error.code,
				`${corruption_detail}; ${error.message}`,
			);
		},
	);

	// The newest receipts of a blocked session can be in the dropped lines. So the
	// wait for the release of an older block starts again now.
	const repairedAt = nowIso();
	for (const block of salvaged.state.repairUncertainties.values()) {
		block.installed_at = repairedAt;
	}
	const journalHash = rawSha256(raw);
	const startFrom = (kept: LedgerState) => {
		const state = emptyState(observations);
		const checkpoint = makeCheckpoint(state, kept, commitViews(archives.views));
		applyRecord(state, checkpoint);
		return { fresh: state, checkpointLine: `${JSON.stringify(checkpoint)}\n` };
	};
	let { fresh, checkpointLine } = startFrom(salvaged.state);
	const recordBlock = (uncertainty: ReceiptRepairUncertainty): JournalRecord =>
		makeRecord(fresh, 'repair_uncertainty_installed', { uncertainty });
	const newBlock = (
		scope: DroppedScope & { task_id?: string },
		blockReason: string,
		repairId: string,
	): ReceiptRepairUncertainty => ({
		phase: scope.phase,
		session_id: scope.session_id,
		task_id: scope.task_id,
		reason: blockReason,
		repair_id: repairId,
		installed_at: nowIso(),
		raw_journal_sha256: journalHash,
		raw_journal_bytes: raw.byteLength,
		salvage_through_seq,
		salvage_through_hash,
	});

	// The checkpoint is text by now, and `fresh` has rows of its own. So the
	// salvaged state is free to become the store before the damage.
	const before = salvaged.state;
	for (const record of salvaged.dropped) replayDropped(before, record);
	const covered = new Set(
		[...fresh.repairUncertainties.values()].map(blockScopeKey),
	);
	const addedBlocks: ReceiptRepairUncertainty[] = [];
	const addBlock = (block: ReceiptRepairUncertainty): void => {
		const key = blockScopeKey(block);
		if (covered.has(key)) return;
		covered.add(key);
		addedBlocks.push(block);
	};
	// An older block keeps its repair id, so the recall that it names still works.
	for (const block of before.repairUncertainties.values()) {
		addBlock({ ...block, installed_at: repairedAt });
	}
	const ownScope = blockScopeKey(input);
	const existing = [...fresh.repairUncertainties.values(), ...addedBlocks].find(
		(block) => blockScopeKey(block) === ownScope,
	);
	covered.add(ownScope);
	const open = openDroppedScopes(before, fresh);
	for (const scope of open.numbered) {
		addBlock(
			newBlock(
				scope,
				`a receipt repair in session ${scopeText(input.session_id)} dropped open critical directives of this phase`,
				randomUUID(),
			),
		);
	}
	const otherScopes = addedBlocks
		.filter((block) => block !== existing)
		.map(({ session_id, phase }) => ({ session_id, phase }));
	const blockedScopes = nameScopes(otherScopes);
	const unblockedScopes = nameScopes(open.unnumbered);
	if (addedBlocks.length > _internals.maxRepairBlocks) {
		throw new ReceiptStoreError(
			'receipt_policy_rejected',
			`${corruption_detail}; the dropped lines hold open critical directives of ${otherScopes.length} other phases, counted for each session, and one repair can block only ${_internals.maxRepairBlocks}. Without a block such a phase could close without an answer. So the repair changed no receipt file, every receipt gate stays shut, and repeating the repair does not help. ${restoreAllStep(paths)}. This needs such a backup, and it loses every receipt that was recorded after the backup. Without a backup, no supported step exists. The phases are: ${blockedScopes.text}`,
		);
	}
	const releases = new Map(
		[...fresh.repairReleases, ...before.repairReleases].map((release) => [
			release.release_id,
			release,
		]),
	);
	if (open.violations.size > 0 || releases.size > fresh.repairReleases.length) {
		// An old copy of a line can add an older audit, so the time decides.
		fresh.repairReleases = [...releases.values()]
			.sort((a, b) => Date.parse(a.released_at) - Date.parse(b.released_at))
			.slice(-_internals.maxRepairReleases);
		for (const row of open.violations) carryOver(fresh, before, row);
		({ fresh, checkpointLine } = startFrom(fresh));
	}
	const checkpointBytes = Buffer.byteLength(checkpointLine, 'utf8');
	let blockLines = '';
	for (const block of addedBlocks) {
		const record = recordBlock(block);
		applyRecord(fresh, record);
		blockLines += `${JSON.stringify(record)}\n`;
	}
	const blockBytes = Buffer.byteLength(blockLines, 'utf8');
	// Only this record depends on the repair id, so the others are made once.
	const installFor = (repairId: string): JournalRecord =>
		recordBlock(newBlock(input, reason, repairId));
	const newRepairId = existing?.repair_id ?? randomUUID();
	const planned =
		checkpointBytes +
		blockBytes +
		(existing ? 0 : sizeOf(installFor(newRepairId)));
	if (planned > _internals.maxRecoveryJournalBytes) {
		throw new ReceiptStoreError(
			'receipt_policy_rejected',
			`the repaired receipt journal would exceed ${_internals.maxRecoveryJournalBytes} bytes, the most that a repair can read. Repair changed no receipt file, and repeating it does not help`,
		);
	}

	const capture = await captureCorruptJournal(paths, raw, journalHash, {
		repair_id: newRepairId,
		created_at: nowIso(),
		phase: input.phase,
		session_id: input.session_id,
		task_id: input.task_id,
		reason,
		corruption_detail,
		salvage_through_seq,
		salvage_through_hash,
	});
	// A repair that stopped before the journal write continues under its first id.
	const install = existing ? undefined : installFor(capture.repair_id);
	const installLine = install ? `${JSON.stringify(install)}\n` : '';
	await _internals.atomicWriteFsynced(
		paths.journal,
		checkpointLine + blockLines + installLine,
	);
	if (install) applyRecord(fresh, install);
	fresh.journalBytes =
		checkpointBytes + blockBytes + Buffer.byteLength(installLine, 'utf8');
	fresh.checkpointBytes = checkpointBytes;
	if (fresh.journalBytes > fresh.journalLimit) {
		fresh.journalLimit = _internals.maxRecoveryJournalBytes;
	}
	fresh.archives = archives;

	const salvage_note = [
		corruption_detail,
		`Records from that line on, including those of other sessions, are only in ${capture.file_name}`,
		...(salvage_through_seq === 0
			? ['No record of the journal could be kept']
			: []),
		'What a line held that is unreadable or has no valid hash of its own is not known. An open critical directive that was only there no longer blocks a phase close, of any session',
		...(otherScopes.length > 0
			? [
					`The dropped lines that could be read held open critical directives, or an older repair block, of: ${blockedScopes.text}. Each of these phases is blocked for its session until that session runs repair_knowledge_receipt_ledger for the phase and then the knowledge_recall that it names`,
					'An ended session needs no action, because its block stops no other session. If such a block must go, use operation release_ended_session of the same tool',
				]
			: []),
		...(open.violations.size > 0
			? [
					`The journal still has ${open.violations.size} of the dropped receipts, with the answer "violated" or "contradicted". For each, the phase close also needs a later answer "applied" or an authorized override`,
				]
			: []),
		...(open.unnumbered.length > 0
			? [
					`The dropped lines that could be read also held open critical directives without a phase number, of: ${unblockedScopes.text}. No phase close waits for these, so they got no block, and no gate asks for the dropped receipts any more`,
				]
			: []),
	].join('. ');
	let archivedReceipts = 0;
	try {
		await ensureCutoverLocked(paths, fresh, graceDays);
		if (fresh.journalBytes > _internals.journalHighBytes) {
			archivedReceipts = await recoverOversizedJournal(paths, fresh);
		}
	} catch (error) {
		const { code, detail } = unavailable(error);
		throw new ReceiptStoreError(
			code as ReceiptStoreErrorCode,
			`the corrupt receipt journal was copied to ${capture.file_name} and replaced, but the repair did not finish: ${detail}${
				code === 'receipt_policy_rejected' ? '' : '. Run the repair again'
			}. ${salvage_note}`,
		);
	}
	await _internals.writeSnapshot(paths, fresh).catch(() => undefined);
	return {
		status: 'repaired_authority',
		pending_re_evaluation: true,
		// Only the id of the block in the journal can end it.
		repair_id: existing?.repair_id ?? capture.repair_id,
		phase: existing ? existing.phase : input.phase,
		task_id: existing ? existing.task_id : input.task_id,
		...(archivedReceipts > 0 ? { archived_receipts: archivedReceipts } : {}),
		salvage_through_seq,
		salvage_through_hash,
		capture_file: capture.file_name,
		salvage_note,
		...(otherScopes.length > 0
			? {
					dropped_scopes: blockedScopes.shown,
					dropped_scopes_total: otherScopes.length,
				}
			: {}),
		...(open.unnumbered.length > 0
			? {
					unblocked_scopes: unblockedScopes.shown,
					unblocked_scopes_total: open.unnumbered.length,
				}
			: {}),
		...otherBlocks(
			fresh,
			input.session_id,
			existing?.repair_id ?? capture.repair_id,
		),
		...nextStepIfFull(fresh, input.session_id),
	};
}

/** At least 12 characters, and not only a word that says nothing. */
const isSubstantiveReason = (reason: string): boolean =>
	reason.length >= 12 &&
	!/^(fix|repair|test|debug|unknown|n\/?a|none)$/i.test(reason);

/**
 * phase_complete asks with a number, so a block with another label stops no
 * phase, and a repair never sets one.
 */
const phaseNumberMissing = (): ReceiptStoreError =>
	new ReceiptStoreError(
		'receipt_policy_rejected',
		'receipt repair requires the phase number (1 or higher), for example "Phase 2" or "2". Repair changed no receipt file',
	);

export async function repairKnowledgeReceiptLedger(
	directory: string,
	request: RepairKnowledgeReceiptLedgerInput,
): Promise<ReceiptLedgerResult<ReceiptRepairOutcome>> {
	const label = request.phase.trim();
	const numbered = receiptFilingPhaseId(label) !== undefined;
	// An older block without a number matches only its exact label.
	const input = { ...request, phase: numbered ? label : request.phase };
	const observations: KnowledgeReceiptTransitionObservation[] = [];
	await warmArchives(directory);
	try {
		const result = await withReceiptLedgerLock(directory, async (paths) => {
			const repairReason = input.reason.trim();
			if (
				!label ||
				!input.session_id.trim() ||
				!isSubstantiveReason(repairReason)
			) {
				throw new ReceiptStoreError(
					'receipt_policy_rejected',
					'receipt repair requires a phase, the exact session and a substantive reason',
				);
			}
			let state: LedgerState;
			try {
				state = await loadState(
					paths,
					observations,
					_internals.maxRecoveryJournalBytes,
				);
			} catch (error) {
				// Only an error of the journal itself starts a salvage.
				if (
					!(error instanceof ReceiptStoreError) ||
					error.code !== 'store_corrupt'
				) {
					throw error;
				}
				// This repair drops receipts, so the phase needs a block that
				// phase_complete meets. An older block without a number is none.
				if (!numbered) throw phaseNumberMissing();
				return {
					ok: true as const,
					...(await replaceCorruptJournal(
						directory,
						paths,
						input,
						repairReason,
						observations,
					)),
				};
			}
			if (
				!numbered &&
				overlappingRepairUncertainties(state, {
					phase: input.phase,
					session_id: input.session_id,
				}).length === 0
			) {
				throw phaseNumberMissing();
			}
			const oversized = state.journalBytes > state.journalLimit;
			if (oversized) state.journalLimit = _internals.maxRecoveryJournalBytes;
			await checkArchivesForRepair(paths, state);
			await ensureCutoverLocked(
				paths,
				state,
				input.grace_days ??
					(state.cutoverCompleted
						? DEFAULT_RECEIPT_GRACE_DAYS
						: configuredGraceDays(directory)),
			);
			const archivedReceipts =
				state.journalBytes > _internals.journalHighBytes
					? await recoverOversizedJournal(paths, state)
					: 0;
			const recovered = oversized || archivedReceipts > 0;
			const overlaps = overlappingRepairUncertainties(state, {
				phase: input.phase,
				session_id: input.session_id,
			});
			await _internals.writeSnapshot(paths, state).catch(() => undefined);
			return {
				ok: true as const,
				status:
					overlaps.length > 0
						? ('pending_re_evaluation' as const)
						: recovered
							? ('recovered_oversized' as const)
							: ('validated_projection' as const),
				pending_re_evaluation: overlaps.length > 0,
				...(overlaps[0]
					? {
							repair_id: overlaps[0].repair_id,
							phase: overlaps[0].phase,
							task_id: overlaps[0].task_id,
						}
					: {}),
				...(recovered ? { archived_receipts: archivedReceipts } : {}),
				salvage_through_seq: state.lastSeq,
				salvage_through_hash: state.lastHash,
				...otherBlocks(state, input.session_id, overlaps[0]?.repair_id),
				...nextStepIfFull(state, input.session_id),
			};
		});
		for (const observation of observations) {
			emitKnowledgeReceiptTransition(observation);
		}
		return result;
	} catch (error) {
		for (const observation of observations) {
			emitKnowledgeReceiptTransition(observation);
		}
		return unavailable(error);
	}
}

/** What the host says about a session, for the release of its repair block. */
export type HostSessionState =
	| { kind: 'found'; last_active_ms: number }
	| { kind: 'not_found' }
	/** The host gave no clear answer. */
	| { kind: 'unknown'; detail: string };

/** The newest receipt, answer or phase close of a session, live or archived. */
function newestSessionRecordMs(
	state: LedgerState,
	archives: ReceiptArchives,
	sessionId: string,
): number {
	let newest = 0;
	for (const row of liveSummaries(state)) {
		if (row.session_id === sessionId) {
			newest = Math.max(newest, lastActiveMs(row));
		}
	}
	for (const { derived } of archives.views) {
		newest = Math.max(newest, derived.lastActive.get(sessionId) ?? 0);
	}
	return newest;
}

/**
 * Why the session of a block counts as ended, as text for the audit. No host can
 * prove that a session never continues, so only a long silence counts. Every
 * doubt refuses the release: the block then stays, and it stops only its own
 * session.
 */
function sessionEndedEvidence(
	state: LedgerState,
	archives: ReceiptArchives,
	block: ReceiptRepairUncertainty,
	host: HostSessionState,
): string {
	const refusal = (why: string): ReceiptStoreError =>
		new ReceiptStoreError(
			'receipt_policy_rejected',
			`session ${JSON.stringify(scopeText(block.session_id))} does not count as ended: ${why}. Its block stays. A session that continues ends the block itself: it runs repair_knowledge_receipt_ledger for the phase and then the knowledge_recall that it names`,
		);
	if (host.kind === 'unknown') {
		throw refusal(`OpenCode gave no clear answer (${host.detail})`);
	}
	const lastActive = Math.max(
		newestSessionRecordMs(state, archives, block.session_id),
		// A session that this host does not know is deleted, or it is open in
		// another OpenCode installation. Its newest receipts can be in the dropped
		// lines, so the time of the block is then the last known sign of it.
		host.kind === 'found'
			? host.last_active_ms
			: Date.parse(block.installed_at),
	);
	const since = new Date(lastActive).toISOString();
	const known = host.kind === 'found' ? '' : 'OpenCode does not know it, and ';
	if (_internals.nowMs() - lastActive < _internals.sessionEndedIdleMs) {
		throw refusal(
			`${known}its last known activity was at ${since}. A session counts as ended after ${_internals.sessionEndedIdleMs / 86_400_000} days without activity`,
		);
	}
	return `${known}it had no known activity after ${since}`;
}

/**
 * End the repair block of a session that has ended and can make no recall
 * (#4386). Nobody checks the dropped directives of that phase then, except a
 * violation that the repair kept. So this asks for a reason and keeps an audit
 * entry in the journal and its checkpoints.
 */
export async function releaseRepairBlock(
	directory: string,
	input: {
		/** The phase and the session of the block. */
		phase: string;
		session_id: string;
		released_by: string;
		reason: string;
		host: HostSessionState;
	},
): Promise<ReceiptLedgerResult<{ releases: RepairBlockRelease[] }>> {
	return runLocked(directory, undefined, async (paths, state) => {
		const reason = input.reason.trim();
		if (!isSubstantiveReason(reason)) {
			throw new ReceiptStoreError(
				'receipt_policy_rejected',
				'the release of a repair block requires a substantive reason',
			);
		}
		if (input.released_by === input.session_id) {
			throw new ReceiptStoreError(
				'receipt_policy_rejected',
				'a session cannot release its own repair block. It ends the block with the knowledge_recall that repair_knowledge_receipt_ledger names',
			);
		}
		const label = input.phase.trim();
		const blocks = label
			? overlappingRepairUncertainties(state, {
					// An older block without a number matches only its exact label.
					phase:
						receiptFilingPhaseId(label) === undefined ? input.phase : label,
					session_id: input.session_id,
				})
			: [];
		if (blocks.length === 0) {
			throw new ReceiptStoreError(
				'receipt_policy_rejected',
				'this session has no repair block for this phase, so there is nothing to release',
			);
		}
		// The newest rows of the session can be archived, also by this call. An
		// archive file that cannot be read refuses the release here.
		const archives = await ensureArchives(paths, state);
		const rows: JournalRecord[] = [];
		const releases: RepairBlockRelease[] = [];
		for (const block of blocks) {
			const release: RepairBlockRelease = {
				release_id: `${BLOCK_RELEASE_PREFIX}${randomUUID()}`,
				released_at: nowIso(),
				released_by: input.released_by,
				reason: sanitizeDiagnosticText(reason, MAX_RELEASE_REASON_CHARS),
				evidence: sessionEndedEvidence(state, archives, block, input.host),
				session_id: block.session_id,
				phase: block.phase,
				repair_id: block.repair_id,
			};
			releases.push(release);
			const last = rows.at(-1);
			rows.push(
				makeRecord(
					last ? headAfter(last) : state,
					'repair_uncertainty_cleared',
					{
						phase: block.phase,
						session_id: block.session_id,
						task_id: block.task_id,
						repair_id: block.repair_id,
						cleared_by_event_id: release.release_id,
						cleared_by_trace_id: release.release_id,
						// Released versions accept only two kinds here and no other key. No
						// retrieval was made: the release on the envelope says what was.
						cleared_by_kind: 'empty_retrieval_committed',
					},
					release.release_id,
					undefined,
					[release],
				),
			);
		}
		await appendRecords(paths, state, rows);
		return { releases };
	});
}

interface OpenTrace {
	/** True when a displayed row of the trace exists, live or archived. */
	exists: boolean;
	membership(entryId: string): ReceiptMembership | undefined;
	/** The live sentinel, else the newest archived one that matches. */
	empty(
		sessionId: string,
		matchesArchived?: (trace: EmptyTrace) => boolean,
	): EmptyTrace | undefined;
	/** Bring archived rows back to the journal before they are changed. */
	restore(entryIds: readonly string[]): Promise<void>;
}

/** Find a trace in the journal, then in the archive files (#4328). */
async function openTrace(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
	traceId: string,
): Promise<OpenTrace> {
	const archives = await ensureArchives(paths, state);
	const archivedMemberships = new Map<string, ReceiptMembership>();
	const archivedEmpties: EmptyTrace[] = [];
	for (const summary of (
		await readArchivedTraces(
			archives.views,
			[traceId],
			archiveCodec,
			ARCHIVE_READ_LIMITS,
		)
	).values()) {
		if (isMembershipSummary(summary)) {
			archivedMemberships.set(
				summary.entry_id,
				withLaterPhaseClose(state, summary),
			);
		} else if (summary.summary_kind === 'empty_trace') {
			const { summary_kind: _kind, ...trace } = summary;
			archivedEmpties.push(trace);
		}
	}
	return {
		exists: state.traceIds.has(traceId) || archivedMemberships.size > 0,
		membership: (entryId) =>
			state.memberships.get(keyOf(traceId, entryId)) ??
			archivedMemberships.get(entryId),
		empty: (sessionId, matchesArchived = () => true) =>
			state.emptyTraces.get(emptyKeyOf(traceId, sessionId)) ??
			archivedEmpties
				.filter(
					(trace) => trace.session_id === sessionId && matchesArchived(trace),
				)
				.at(-1),
		restore: async (entryIds) => {
			const memberships = [...new Set(entryIds)].flatMap((entryId) => {
				const archived = archivedMemberships.get(entryId);
				if (!archived || state.memberships.has(keyOf(traceId, entryId))) {
					return [];
				}
				return [
					{
						...archived,
						archive_revision: (archived.archive_revision ?? 0) + 1,
					},
				];
			});
			if (memberships.length === 0) return;
			await appendRecord(
				paths,
				state,
				makeRecord(state, 'membership_restored', { memberships }),
			);
		},
	};
}

export interface CommitDisplayedMembershipInput {
	trace_id: string;
	session_id: string;
	phase?: string;
	/** Stable numeric phase id (#2947); explicit-only, except that a recall that ends a repair gets it from its label. */
	phase_id?: number;
	task_id?: string;
	agent?: string;
	entries: Array<{
		entry_id: string;
		critical: boolean;
		rank?: number;
		score?: number;
	}>;
	grace_days?: number;
	cohort_id?: string;
	source_link_id?: string;
	/** Producer provenance used by application gates; omitted callers fail closed. */
	exposure_kind?: ReceiptExposureKind;
	/** Explicit repair-bound proof; ordinary retrievals intentionally omit this. */
	repair_re_evaluation?: ReceiptRepairReevaluationProof;
	/**
	 * Direct parent of the session, from a proven source (#4364). A phase close
	 * by that parent releases the critical rows of this session. Null when two
	 * sources disagree: the session then never counts as a lane child.
	 */
	parent_session_id?: string | null;
	/**
	 * The session itself started the delegate, as an architect. It can have a gate
	 * of its own then, so a parent that is known by now counts as contradictory.
	 */
	architect_dispatch?: boolean;
}

export async function commitDisplayedMembership(
	directory: string,
	input: CommitDisplayedMembershipInput,
): Promise<
	ReceiptLedgerResult<{ event_id: string; memberships: ReceiptMembership[] }>
> {
	return runLocked(
		directory,
		input.grace_days,
		async (paths, state, graceDays) => {
			if (!input.trace_id || !input.session_id || input.entries.length === 0)
				throw new ReceiptStoreError(
					'receipt_policy_rejected',
					'invalid displayed membership',
				);
			// #2947: reject an out-of-range phase_id at the write boundary — a
			// row written with phase_id < 1 would fail parseMembership on the
			// next load and brick the whole store as store_corrupt.
			if (
				input.phase_id !== undefined &&
				(!Number.isSafeInteger(input.phase_id) || input.phase_id < 1)
			)
				throw new ReceiptStoreError(
					'receipt_policy_rejected',
					'invalid displayed membership: phase_id must be a safe integer >= 1',
				);
			const eventId = randomUUID();
			const committedAt = nowIso();
			const exposureKind = normalizeExposureKind(input.exposure_kind);
			const memberships: ReceiptMembership[] = [];
			const newMemberships: ReceiptMembership[] = [];
			// Hoisted: the closed-lifecycle guard depends only on the input, not
			// on the per-entry loop variable (#2947 review).
			// A recall gives only a label, and the phase can be closed under another.
			const exactScope = {
				phase: input.phase,
				phase_id: input.phase_id ?? receiptFilingPhaseId(input.phase ?? ''),
				session_id: input.session_id,
				task_id: input.task_id,
			};
			const closedLifecycle =
				findLifecycle(state, exactScope) ??
				(input.task_id !== undefined
					? findLifecycle(state, { ...exactScope, task_id: undefined })
					: undefined);
			// The recall that ends a repair must be accepted for a closed phase too,
			// or the gates of the session stay shut. The repair blocked the whole
			// phase, and a dropped directive can be of any task. So its rows are
			// open and name no task: the phase needs an answer to them.
			const endsRepair = repairAnsweredBy(state, input) !== undefined;
			const trace = await openTrace(paths, state, input.trace_id);
			for (const entry of input.entries) {
				const existing = trace.membership(entry.entry_id);
				if (existing) {
					// The rows of a recall that ended a repair have no task. A repeat of
					// that call with its task is a conflict: the repair is over, so the
					// call is a plain one now.
					if (
						existing.session_id !== input.session_id ||
						existing.phase !== input.phase ||
						(existing.phase_id !== undefined &&
							input.phase_id !== undefined &&
							existing.phase_id !== input.phase_id) ||
						existing.task_id !== input.task_id ||
						existing.critical !== entry.critical ||
						existing.cohort_id !== input.cohort_id ||
						existing.source_link_id !== input.source_link_id ||
						existing.exposure_kind !== exposureKind
					) {
						throw new ReceiptStoreError(
							// #3767: an immutable-record mismatch is a permanent
							// semantic conflict, not a store failure (J15 class).
							'receipt_conflict',
							`conflicting immutable membership for ${input.trace_id}/${entry.entry_id}`,
						);
					}
					memberships.push({
						...existing,
						terminal: existing.terminal ? { ...existing.terminal } : undefined,
					});
					continue;
				}
				if (input.phase && ownCloseEventId(closedLifecycle) && !endsRepair) {
					throw new ReceiptStoreError(
						'receipt_policy_rejected',
						`cannot add receipt membership to closed lifecycle ${input.session_id}/${input.phase}`,
					);
				}
				const membership: ReceiptMembership = {
					trace_id: input.trace_id,
					entry_id: entry.entry_id,
					session_id: input.session_id,
					phase: input.phase,
					// A repair can name the phase as "1", which no gate reads as a label.
					phase_id: endsRepair ? exactScope.phase_id : input.phase_id,
					task_id: endsRepair ? undefined : input.task_id,
					agent: input.agent,
					critical: entry.critical,
					rank: entry.rank,
					score: entry.score,
					committed_at: committedAt,
					membership_event_id: eventId,
					grace_days: graceDays,
					cohort_id: input.cohort_id,
					source_link_id: input.source_link_id,
					exposure_kind: exposureKind,
					origin: 'v2',
				};
				memberships.push(membership);
				newMemberships.push(membership);
			}
			if (newMemberships.length) {
				const contradicts =
					input.architect_dispatch === true &&
					Boolean(state.sessionParents.get(input.session_id));
				const parent = contradicts ? null : input.parent_session_id;
				const recordsParent =
					contradicts ||
					(parent !== undefined &&
						parent !== '' &&
						parent !== input.session_id &&
						newMemberships.some((row) => row.critical));
				await commitExposure(paths, state, input, [
					makeRecord(
						state,
						'membership_committed',
						{ memberships: newMemberships },
						eventId,
						recordsParent
							? new Map([[input.session_id, parent ?? null]])
							: undefined,
					),
				]);
			}
			return {
				event_id: newMemberships.length
					? eventId
					: memberships[0].membership_event_id,
				memberships,
			};
		},
	);
}

export async function commitEmptyRetrieval(
	directory: string,
	input: Omit<CommitDisplayedMembershipInput, 'entries'>,
): Promise<CommitEmptyRetrievalResult> {
	const outcome = await runLocked<
		| { event_id: string; terminal_event_id: string }
		| { conflict: { code: ReceiptEmptyTraceConflictCode; detail: string } }
	>(directory, input.grace_days, async (paths, state, graceDays) => {
		const isSameFiling = (trace: EmptyTrace): boolean =>
			trace.phase === input.phase &&
			trace.task_id === input.task_id &&
			trace.grace_days === graceDays;
		// An archived sentinel answers a repeat of itself. It does not stop a new
		// filing for other work under the same id.
		const existing = (await openTrace(paths, state, input.trace_id)).empty(
			input.session_id,
			isSameFiling,
		);
		if (existing) {
			if (!isSameFiling(existing)) {
				// #2965: the immutability conflict is a permanent semantic
				// mismatch, not a store failure. Return the typed rejection
				// instead of throwing so runLocked's catch-all never reports a
				// deterministic policy rejection as retry-inviting
				// store_unavailable. Task axis first, then phase; a grace_days
				// drift alone is indistinguishable from any residual mismatch.
				const axis =
					existing.task_id !== input.task_id
						? {
								code: 'wrong_task' as const,
								detail: `recorded task ${renderConflictValue(existing.task_id)} differs from filed ${renderConflictValue(input.task_id)}`,
							}
						: existing.phase !== input.phase
							? {
									code: 'wrong_phase' as const,
									detail: `recorded phase ${renderConflictValue(existing.phase)} differs from filed ${renderConflictValue(input.phase)}`,
								}
							: {
									code: 'duplicate_conflicting_terminal' as const,
									detail: `recorded grace_days ${existing.grace_days} differs from resolved ${graceDays}`,
								};
				return {
					conflict: {
						code: axis.code,
						// Every component is length-bounded and no tail slice
						// exists, so the axis naming can never be elided.
						detail: `conflicting immutable empty retrieval for ${renderConflictId(input.trace_id)}/${renderConflictId(input.session_id)}: ${axis.detail}`,
					},
				};
			}
			if (!existing.terminal_event_id) {
				const terminal = makeRecord(state, 'terminal_committed', {
					empty_trace_id: input.trace_id,
					empty_trace_session_id: input.session_id,
				});
				await appendRecord(paths, state, terminal);
			}
			return {
				event_id: existing.empty_event_id,
				terminal_event_id: existing.terminal_event_id as string,
			};
		}
		const eventId = randomUUID();
		const terminalEventId = randomUUID();
		const trace: EmptyTrace = {
			trace_id: input.trace_id,
			session_id: input.session_id,
			phase: input.phase,
			task_id: input.task_id,
			committed_at: nowIso(),
			empty_event_id: eventId,
			grace_days: graceDays,
		};
		const empty = makeRecord(
			state,
			'empty_retrieval_committed',
			{ trace },
			eventId,
		);
		await commitExposure(paths, state, input, [
			empty,
			makeRecord(
				headAfter(empty),
				'terminal_committed',
				{
					empty_trace_id: input.trace_id,
					empty_trace_session_id: input.session_id,
				},
				terminalEventId,
			),
		]);
		return { event_id: eventId, terminal_event_id: terminalEventId };
	});
	if (!outcome.ok) return outcome;
	if ('conflict' in outcome) return { ok: false, ...outcome.conflict };
	return outcome;
}

export interface TerminalBatchInput {
	trace_id: string;
	session_id: string;
	phase?: string;
	/** #2947: stable phase id — the wrong_phase reject matches id-first with label fallback. */
	phase_id?: number;
	task_id?: string;
	agent?: string;
	cohort_id?: string;
	source_link_id?: string;
	grace_days?: number;
	items?: Array<{
		entry_id: string;
		outcome: ReceiptOutcome;
		source?: string;
		reason?: string;
		predicate_check?: ReceiptPredicateCheck;
		event_id?: string;
	}>;
	/** Alias used by reviewer/delegate batch producers. */
	terminals?: Array<{
		entry_id: string;
		outcome: ReceiptOutcome;
		source?: string;
		reason?: string;
		predicate_check?: ReceiptPredicateCheck;
		event_id?: string;
	}>;
	no_relevant_knowledge?: boolean;
	/**
	 * Issue #3036: sessions authorized to file this batch beyond the filer
	 * itself — resolved server-side from registered dispatch lineage (the
	 * knowledge_receipt tool passes the filer plus its dispatch parent). A
	 * membership whose stamp is in this set is fileable even when it differs
	 * from the filer's session (a legitimately dispatched child filing the
	 * architect-stamped delegate_directive exposure). Unrelated to the
	 * `authorization` terminal-override field below.
	 */
	authorized_filing_sessions?: string[];
	authorization?: {
		actor: 'manual-override' | 'reviewer-remediation' | 'phase-override';
		reason: string;
		expected_event_id: string;
		expected_outcome?: ReceiptOutcome;
	};
}

/**
 * Issue #3036: upper bound on lineage-attested sessions accepted per terminal
 * batch (applied after trim + dedupe). The only production caller passes at
 * most two host-minted ids (filer + dispatch parent).
 */
export const MAX_AUTHORIZED_FILING_SESSIONS = 8;

export async function validateAndCommitTerminalBatch(
	directory: string,
	input: TerminalBatchInput,
): Promise<
	ReceiptLedgerResult<{
		accepted: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			event_id: string;
		}>;
		committed: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			event_id: string;
		}>;
		idempotent: string[];
		idempotent_events: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			event_id: string;
		}>;
		rejected: Array<{ entry_id: string; reason: string }>;
		closes_no_relevant: boolean;
		terminal_event_id?: string;
		/**
		 * Issue #3036: entry_id → the membership's recorded session id for every
		 * wrong_session rejection in this batch. Out-of-band by design — the
		 * per-item `rejected` shape stays byte-identical for existing consumers —
		 * so the validator can name both sides of the mismatch and a remedy.
		 */
		wrong_session_membership_sessions?: Record<string, string>;
	}>
> {
	return runLocked(directory, input.grace_days, async (paths, state) => {
		const items = input.items ?? input.terminals ?? [];
		if (
			items.some(
				(item) =>
					typeof item.entry_id !== 'string' ||
					!item.entry_id ||
					!isReceiptOutcome(item.outcome) ||
					!isOptionalString(item.source) ||
					!isOptionalString(item.reason) ||
					(item.predicate_check !== undefined &&
						parsePredicateCheck(item.predicate_check) === null) ||
					!isOptionalString(item.event_id),
			)
		) {
			throw new ReceiptStoreError(
				'receipt_policy_rejected',
				'invalid terminal payload',
			);
		}
		const accepted: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			event_id: string;
		}> = [];
		const idempotent: string[] = [];
		const idempotentEvents: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			event_id: string;
		}> = [];
		const rejected: Array<{ entry_id: string; reason: string }> = [];
		const trace = await openTrace(paths, state, input.trace_id);
		if (input.no_relevant_knowledge) {
			const empty = trace.empty(input.session_id);
			if (!empty || empty.session_id !== input.session_id || items.length) {
				// Field incident (3.22 test-engineer receipt wedge): a delegate that
				// filed `no_relevant_knowledge:true` against a trace that surfaced
				// entries got a bare `trace_not_found` - a false diagnosis, because
				// the trace exists; it is just not an EMPTY retrieval trace.
				// Split ONLY that case: no empty-trace record for this trace_id
				// (`empty === undefined`) while the store-global membership
				// registry (`state.traceIds`, which also holds terminal/closed
				// memberships and is NOT scoped to input.session_id) knows it.
				// Every other shape stays `trace_not_found`: an unknown trace, an
				// empty-trace record owned by a DIFFERENT session, or
				// no_relevant_knowledge combined with items. Because the registry
				// is store-global, a foreign-session filer can reach this branch
				// too; the remedy text says per-entry outcomes must come from the
				// session that was shown the directives.
				if (empty === undefined && trace.exists) {
					return {
						accepted,
						committed: accepted,
						idempotent,
						idempotent_events: idempotentEvents,
						rejected: [
							{
								entry_id: '',
								reason: 'no_relevant_on_nonempty_trace',
							},
						],
						closes_no_relevant: false,
						terminal_event_id: undefined,
					};
				}
				return {
					accepted,
					committed: accepted,
					idempotent,
					idempotent_events: idempotentEvents,
					rejected: [{ entry_id: '', reason: 'trace_not_found' }],
					closes_no_relevant: false,
					terminal_event_id: undefined,
				};
			}
			if (!empty.terminal_event_id) {
				const row = makeRecord(state, 'terminal_committed', {
					empty_trace_id: input.trace_id,
					empty_trace_session_id: input.session_id,
				});
				await appendRecord(paths, state, row);
			}
			return {
				accepted,
				committed: accepted,
				idempotent,
				idempotent_events: idempotentEvents,
				rejected,
				closes_no_relevant: true,
				terminal_event_id: empty.terminal_event_id,
			};
		}
		const transitions: Array<{
			trace_id: string;
			entry_id: string;
			terminal: ReceiptTerminal;
			cohort_id?: string;
			source_link_id?: string;
		}> = [];
		const traceExists = trace.exists;
		const stagedOutcomes = new Map<string, ReceiptOutcome>();
		const reservedEventIds = new Set<string>();
		// Issue #3036: sanitized authorized-filer set — trimmed, non-empty,
		// deduped, then capped (dedupe before cap so duplicates never crowd out
		// distinct authorized sessions). The filer's own session is authorized
		// by the equality path below; this set carries only lineage-attested
		// additional sessions.
		const authorizedFilingSessions = new Set(
			[
				...new Set(
					(input.authorized_filing_sessions ?? []).filter(
						(candidate): candidate is string => typeof candidate === 'string',
					),
				),
			]
				.map((candidate) => candidate.trim())
				.filter((candidate) => candidate.length > 0)
				.slice(0, MAX_AUTHORIZED_FILING_SESSIONS),
		);
		const wrongSessionStamps: Record<string, string> = {};
		let authorized = false;
		for (const item of items) {
			const membership = trace.membership(item.entry_id);
			if (!membership) {
				rejected.push({
					entry_id: item.entry_id,
					reason: traceExists
						? 'id_not_in_trace'
						: isLegacyUnverifiableTrace(state, input.trace_id)
							? 'legacy_unverifiable'
							: 'trace_not_found',
				});
				continue;
			}
			if (membership.session_id !== input.session_id) {
				// Issue #3036: a legitimately dispatched child may file its
				// architect's stamp when the caller attests the dispatch lineage
				// AND the filing agent role matches the exposure target. Every
				// other session mismatch stays fail-closed wrong_session.
				const roleMatches =
					!membership.agent ||
					(input.agent !== undefined &&
						input.agent !== '' &&
						stripKnownSwarmPrefix(membership.agent).toLowerCase() ===
							stripKnownSwarmPrefix(input.agent).toLowerCase());
				const sessionAuthorized =
					authorizedFilingSessions.has(membership.session_id) && roleMatches;
				if (!sessionAuthorized) {
					rejected.push({
						entry_id: item.entry_id,
						reason: 'wrong_session',
					});
					wrongSessionStamps[item.entry_id] = membership.session_id;
					continue;
				}
			}
			if (
				input.phase !== undefined &&
				!membershipMatchesPhaseIdentity(
					membership,
					input.phase,
					input.phase_id,
				) &&
				// #4183: the tool path can never supply phase_id (the receipt
				// tool has no such argument), so the verbatim arm alone decided.
				// Accept an id-equivalent short form ("3"/"Phase 3") against the
				// membership's stable id; id-unequal labels still reject below.
				// Only when the caller supplied NO phase_id: an explicit id is
				// authoritative for the #2947 id-first arm, and a label that
				// disagrees with it must not re-open the match.
				!(
					input.phase_id === undefined &&
					receiptPhaseLabelIdEquivalent(input.phase, membership)
				)
			) {
				rejected.push({ entry_id: item.entry_id, reason: 'wrong_phase' });
				continue;
			}
			if (input.task_id !== undefined && membership.task_id !== input.task_id) {
				rejected.push({ entry_id: item.entry_id, reason: 'wrong_task' });
				continue;
			}
			const stagedOutcome = stagedOutcomes.get(item.entry_id);
			if (stagedOutcome !== undefined) {
				if (stagedOutcome === item.outcome) {
					idempotent.push(item.entry_id);
					const stagedCommit = accepted.find(
						(entry) => entry.entry_id === item.entry_id,
					);
					if (stagedCommit) idempotentEvents.push(stagedCommit);
				} else
					rejected.push({
						entry_id: item.entry_id,
						reason: 'duplicate_conflicting_terminal',
					});
				continue;
			}
			stagedOutcomes.set(item.entry_id, item.outcome);
			if (
				membership.terminal?.outcome === item.outcome &&
				!input.authorization
			) {
				idempotent.push(item.entry_id);
				idempotentEvents.push({
					entry_id: item.entry_id,
					outcome: item.outcome,
					event_id: membership.terminal.event_id,
				});
				continue;
			}
			if (membership.terminal) {
				const auth = input.authorization;
				if (
					!auth ||
					!auth.reason ||
					auth.expected_event_id !== membership.terminal.event_id ||
					(auth.expected_outcome !== undefined &&
						auth.expected_outcome !== membership.terminal.outcome)
				) {
					rejected.push({
						entry_id: item.entry_id,
						reason: 'duplicate_conflicting_terminal',
					});
					continue;
				}
				authorized = true;
			} else if (input.authorization) {
				if (
					!input.authorization.reason ||
					input.authorization.expected_event_id !== ''
				) {
					rejected.push({
						entry_id: item.entry_id,
						reason: 'unauthorized_transition',
					});
					continue;
				}
				authorized = true;
			}
			if (
				(input.cohort_id !== undefined &&
					membership.cohort_id !== undefined &&
					membership.cohort_id !== input.cohort_id) ||
				(input.source_link_id !== undefined &&
					membership.source_link_id !== undefined &&
					membership.source_link_id !== input.source_link_id)
			) {
				throw new ReceiptStoreError(
					// #3767: correlation metadata disagreement with recorded
					// authority is a permanent semantic conflict.
					'receipt_conflict',
					`conflicting receipt correlation metadata for ${input.trace_id}/${item.entry_id}`,
				);
			}
			const requestedEventId = item.event_id?.trim();
			if (requestedEventId) {
				if (
					hasAuthoritativeEventId(state, requestedEventId) ||
					reservedEventIds.has(requestedEventId)
				) {
					rejected.push({
						entry_id: item.entry_id,
						reason: 'event_id_conflict',
					});
					continue;
				}
			}
			const eventId = requestedEventId || randomUUID();
			reservedEventIds.add(eventId);
			transitions.push({
				trace_id: input.trace_id,
				entry_id: item.entry_id,
				terminal: {
					outcome: item.outcome,
					source: normalizeReceiptSource(item.source),
					reason: item.reason,
					predicate_check: item.predicate_check,
					event_id: eventId,
					committed_at: nowIso(),
					...(input.authorization
						? {
								authorized_transition: {
									actor: input.authorization.actor,
									reason: input.authorization.reason,
									previous_event_id: membership.terminal?.event_id ?? '',
									previous_outcome: membership.terminal?.outcome,
								},
							}
						: {}),
				},
				cohort_id: input.cohort_id,
				source_link_id: input.source_link_id,
			});
			accepted.push({
				entry_id: item.entry_id,
				outcome: item.outcome,
				event_id: eventId,
			});
		}
		if (transitions.length) {
			await trace.restore(transitions.map((item) => item.entry_id));
			await appendRecord(
				paths,
				state,
				makeRecord(
					state,
					authorized ? 'authorized_transition_committed' : 'terminal_committed',
					{
						transitions,
						authorization: authorized ? input.authorization : undefined,
					},
				),
			);
		}
		if (idempotent.length)
			await appendRecord(
				paths,
				state,
				makeRecord(state, 'terminal_attempt_idempotent', {
					trace_id: input.trace_id,
					entry_ids: idempotent,
				}),
			);
		if (rejected.length)
			await appendRecord(
				paths,
				state,
				makeRecord(state, 'terminal_attempt_rejected', {
					trace_id: input.trace_id,
					rejected,
				}),
			);
		return {
			accepted,
			committed: accepted,
			idempotent,
			idempotent_events: idempotentEvents,
			rejected,
			closes_no_relevant: false,
			terminal_event_id: undefined,
			...(Object.keys(wrongSessionStamps).length > 0
				? { wrong_session_membership_sessions: wrongSessionStamps }
				: {}),
		};
	});
}

interface ApplicationMarkerBatchInput {
	trace_id: string;
	session_id: string;
	items?: Array<{
		entry_id: string;
		outcome: ReceiptOutcome;
		source?: string;
		reason?: string;
	}>;
	markers?: Array<{
		entry_id: string;
		outcome: ReceiptOutcome;
		source?: string;
		reason?: string;
	}>;
}

async function commitApplicationMarkerBatch(
	directory: string,
	input: ApplicationMarkerBatchInput,
): Promise<
	ReceiptLedgerResult<{
		committed: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			event_id: string;
		}>;
		idempotent: string[];
		rejected: Array<{ entry_id: string; reason: string }>;
	}>
> {
	return runLocked(directory, undefined, async (paths, state) => {
		const items = input.items ?? input.markers ?? [];
		const committed: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			event_id: string;
		}> = [];
		const idempotent: string[] = [];
		const rejected: Array<{ entry_id: string; reason: string }> = [];
		const transitions: Array<{
			trace_id: string;
			entry_id: string;
			marker: ReceiptApplicationMarker;
		}> = [];
		const trace = await openTrace(paths, state, input.trace_id);
		const traceExists = trace.exists;
		const staged = new Map<string, ReceiptOutcome>();
		for (const item of items) {
			const membership = trace.membership(item.entry_id);
			if (!membership) {
				rejected.push({
					entry_id: item.entry_id,
					reason: traceExists
						? 'id_not_in_trace'
						: isLegacyUnverifiableTrace(state, input.trace_id)
							? 'legacy_unverifiable'
							: 'trace_not_found',
				});
				continue;
			}
			if (membership.session_id !== input.session_id) {
				rejected.push({ entry_id: item.entry_id, reason: 'wrong_session' });
				continue;
			}
			const stagedOutcome = staged.get(item.entry_id);
			if (stagedOutcome !== undefined) {
				if (stagedOutcome === item.outcome) idempotent.push(item.entry_id);
				else {
					rejected.push({
						entry_id: item.entry_id,
						reason: 'duplicate_conflicting_terminal',
					});
				}
				continue;
			}
			staged.set(item.entry_id, item.outcome);
			if (membership.application_marker?.outcome === item.outcome) {
				idempotent.push(item.entry_id);
				continue;
			}
			if (membership.application_marker) {
				rejected.push({
					entry_id: item.entry_id,
					reason: 'duplicate_conflicting_terminal',
				});
				continue;
			}
			const eventId = randomUUID();
			const marker: ReceiptApplicationMarker = {
				outcome: item.outcome,
				source: normalizeReceiptSource(item.source),
				reason: item.reason,
				event_id: eventId,
				committed_at: nowIso(),
			};
			transitions.push({
				trace_id: input.trace_id,
				entry_id: item.entry_id,
				marker,
			});
			committed.push({
				entry_id: item.entry_id,
				outcome: item.outcome,
				event_id: eventId,
			});
		}
		if (transitions.length) {
			await trace.restore(transitions.map((item) => item.entry_id));
			await appendRecord(
				paths,
				state,
				makeRecord(state, 'application_marker_committed', {
					markers: transitions,
				}),
			);
		}
		return { committed, idempotent, rejected };
	});
}

export interface GateReleaseBatchInput {
	trace_id: string;
	session_id: string;
	grace_days?: number;
	items: Array<{
		entry_id: string;
		source?: string;
		reason?: string;
	}>;
}

export async function commitGateReleaseBatch(
	directory: string,
	input: GateReleaseBatchInput,
): Promise<
	ReceiptLedgerResult<{
		committed: Array<{
			entry_id: string;
			event_id: string;
			membership_event_id: string;
		}>;
		idempotent: Array<{
			entry_id: string;
			event_id: string;
		}>;
		rejected: Array<{ entry_id: string; reason: string }>;
	}>
> {
	return runLocked(directory, input.grace_days, async (paths, state) => {
		const committed: Array<{
			entry_id: string;
			event_id: string;
			membership_event_id: string;
		}> = [];
		const idempotent: Array<{
			entry_id: string;
			event_id: string;
		}> = [];
		const rejected: Array<{ entry_id: string; reason: string }> = [];
		const releases: Array<{
			trace_id: string;
			entry_id: string;
			release: ReceiptGateRelease;
		}> = [];
		const trace = await openTrace(paths, state, input.trace_id);
		const traceExists = trace.exists;
		const staged = new Set<string>();
		for (const item of input.items) {
			const membership = trace.membership(item.entry_id);
			if (!membership) {
				rejected.push({
					entry_id: item.entry_id,
					reason: traceExists
						? 'id_not_in_trace'
						: isLegacyUnverifiableTrace(state, input.trace_id)
							? 'legacy_unverifiable'
							: 'trace_not_found',
				});
				continue;
			}
			if (membership.session_id !== input.session_id) {
				rejected.push({ entry_id: item.entry_id, reason: 'wrong_session' });
				continue;
			}
			if (staged.has(item.entry_id)) {
				idempotent.push({
					entry_id: item.entry_id,
					event_id:
						membership.gate_release?.event_id ??
						releases.at(-1)?.release.event_id ??
						'',
				});
				continue;
			}
			staged.add(item.entry_id);
			if (
				membership.gate_release?.membership_event_id ===
				membership.membership_event_id
			) {
				idempotent.push({
					entry_id: item.entry_id,
					event_id: membership.gate_release.event_id,
				});
				continue;
			}
			const release: ReceiptGateRelease = {
				source: normalizeReceiptSource(item.source),
				reason: item.reason,
				event_id: randomUUID(),
				committed_at: nowIso(),
				membership_event_id: membership.membership_event_id,
			};
			releases.push({
				trace_id: input.trace_id,
				entry_id: item.entry_id,
				release,
			});
			committed.push({
				entry_id: item.entry_id,
				event_id: release.event_id,
				membership_event_id: release.membership_event_id,
			});
		}
		if (releases.length) {
			await trace.restore(releases.map((item) => item.entry_id));
			await appendRecord(
				paths,
				state,
				makeRecord(state, 'gate_release_committed', {
					releases,
				}),
			);
		}
		return { committed, idempotent, rejected };
	});
}

export interface ApplicationOutcomeBatchInput {
	trace_id: string;
	session_id: string;
	grace_days?: number;
	items: Array<{
		entry_id: string;
		outcome: ReceiptOutcome;
		source?: string;
		reason?: string;
	}>;
}

/**
 * Atomically commit the architect application marker and its receipt terminal.
 * Each exact pair is validated before either state projection is staged, so a
 * terminal conflict can never leave a marker behind. Existing same-outcome
 * state is preserved and any missing half is repaired in the same journal row.
 */
export async function commitApplicationOutcomeBatch(
	directory: string,
	input: ApplicationOutcomeBatchInput,
): Promise<
	ReceiptLedgerResult<{
		committed: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			marker_event_id: string;
			terminal_event_id: string;
		}>;
		idempotent: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			marker_event_id: string;
			terminal_event_id: string;
		}>;
		rejected: Array<{ entry_id: string; reason: string }>;
	}>
> {
	return runLocked(directory, input.grace_days, async (paths, state) => {
		const committed: Array<{
			entry_id: string;
			outcome: ReceiptOutcome;
			marker_event_id: string;
			terminal_event_id: string;
		}> = [];
		const idempotent: typeof committed = [];
		const rejected: Array<{ entry_id: string; reason: string }> = [];
		const markers: Array<{
			trace_id: string;
			entry_id: string;
			marker: ReceiptApplicationMarker;
		}> = [];
		const transitions: Array<{
			trace_id: string;
			entry_id: string;
			terminal: ReceiptTerminal;
		}> = [];
		const trace = await openTrace(paths, state, input.trace_id);
		const traceExists = trace.exists;
		const staged = new Map<string, ReceiptOutcome>();
		const stagedResults = new Map<string, (typeof committed)[number]>();
		for (const item of input.items) {
			const membership = trace.membership(item.entry_id);
			if (!membership) {
				rejected.push({
					entry_id: item.entry_id,
					reason: traceExists
						? 'id_not_in_trace'
						: isLegacyUnverifiableTrace(state, input.trace_id)
							? 'legacy_unverifiable'
							: 'trace_not_found',
				});
				continue;
			}
			if (membership.session_id !== input.session_id) {
				rejected.push({ entry_id: item.entry_id, reason: 'wrong_session' });
				continue;
			}
			const stagedOutcome = staged.get(item.entry_id);
			if (stagedOutcome !== undefined) {
				const stagedResult = stagedResults.get(item.entry_id);
				if (stagedOutcome === item.outcome && stagedResult) {
					idempotent.push(stagedResult);
				} else {
					rejected.push({
						entry_id: item.entry_id,
						reason: 'duplicate_conflicting_terminal',
					});
				}
				continue;
			}
			staged.set(item.entry_id, item.outcome);
			if (
				(membership.application_marker &&
					membership.application_marker.outcome !== item.outcome) ||
				(membership.terminal && membership.terminal.outcome !== item.outcome)
			) {
				rejected.push({
					entry_id: item.entry_id,
					reason: 'duplicate_conflicting_terminal',
				});
				continue;
			}

			const now = nowIso();
			const source = normalizeReceiptSource(item.source);
			const marker =
				membership.application_marker ??
				({
					outcome: item.outcome,
					source,
					reason: item.reason,
					event_id: randomUUID(),
					committed_at: now,
				} satisfies ReceiptApplicationMarker);
			const terminal =
				membership.terminal ??
				({
					outcome: item.outcome,
					source,
					reason: item.reason,
					event_id: randomUUID(),
					committed_at: now,
				} satisfies ReceiptTerminal);
			if (!membership.application_marker) {
				markers.push({
					trace_id: input.trace_id,
					entry_id: item.entry_id,
					marker,
				});
			}
			if (!membership.terminal) {
				transitions.push({
					trace_id: input.trace_id,
					entry_id: item.entry_id,
					terminal,
				});
			}
			const result = {
				entry_id: item.entry_id,
				outcome: item.outcome,
				marker_event_id: marker.event_id,
				terminal_event_id: terminal.event_id,
			};
			stagedResults.set(item.entry_id, result);
			if (membership.application_marker && membership.terminal) {
				idempotent.push(result);
			} else {
				committed.push(result);
			}
		}
		if (markers.length || transitions.length) {
			await trace.restore(
				[...markers, ...transitions].map((item) => item.entry_id),
			);
			await appendRecord(
				paths,
				state,
				makeRecord(state, 'application_marker_committed', {
					markers,
					transitions,
				}),
			);
		}
		return { committed, idempotent, rejected };
	});
}

export async function queryLiveMemberships(
	directory: string,
	filters: {
		phase?: string;
		/** #2947: stable phase id — matches id-first with label fallback for legacy rows. */
		phase_id?: number;
		task_id?: string;
		session_id?: string;
		include_terminal?: boolean;
		include_phase_closed?: boolean;
		exposure_kind?: ReceiptExposureKind;
		grace_days?: number;
		/**
		 * Also return archived rows, for a caller that is about to record an
		 * answer. Without `trace_ids`: every trace of `session_id` that still had
		 * an unanswered row when it was archived.
		 */
		archived?: { trace_ids?: readonly string[] };
		/**
		 * For a caller that needs only the rows that exist: return them, although
		 * a repair block says that others can be missing. These are the reviewer
		 * list, the check of the injector that its cached rows still exist, and
		 * the recording of an answer to a named receipt. A gate must never set
		 * this.
		 */
		ignore_repair_blocks?: boolean;
	} = {},
): Promise<ReceiptLedgerResult<{ memberships: ReceiptMembership[] }>> {
	return runLocked(
		directory,
		filters.grace_days,
		async (paths, state) => {
			const overlaps = filters.ignore_repair_blocks
				? []
				: overlappingRepairUncertainties(state, {
						phase: filters.phase,
						phase_id: filters.phase_id,
						session_id: filters.session_id,
					});
			if (overlaps.length > 0) throw repairBlockError(overlaps);
			const archived = filters.archived
				? await archivedMembershipsToAnswer(
						paths,
						state,
						filters.session_id,
						filters.archived.trace_ids,
					)
				: [];
			return {
				memberships: [...state.memberships.values(), ...archived]
					.filter(
						(m) =>
							(filters.phase_id === undefined ||
								membershipMatchesPhaseIdentity(
									m,
									filters.phase ?? '',
									filters.phase_id,
								)) &&
							(!filters.phase ||
								filters.phase_id !== undefined ||
								m.phase === filters.phase) &&
							(!filters.task_id || m.task_id === filters.task_id) &&
							(!filters.session_id || m.session_id === filters.session_id) &&
							(filters.include_terminal !== false || !m.terminal) &&
							(filters.include_phase_closed !== false || !m.phase_closed_at) &&
							(!filters.exposure_kind ||
								m.exposure_kind === filters.exposure_kind),
					)
					.map((m) => ({
						...m,
						terminal: m.terminal ? { ...m.terminal } : undefined,
					})),
			};
		},
		{
			compact: false,
			writeSnapshot: false,
			archives: filters.archived !== undefined,
		},
	);
}

async function archivedMembershipsToAnswer(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
	sessionId: string | undefined,
	traceIds: readonly string[] | undefined,
): Promise<ReceiptMembership[]> {
	const { views } = await ensureArchives(paths, state);
	const wanted = new Set(
		traceIds ??
			views.flatMap((view) => [
				...(view.derived.unansweredTraces.get(sessionId ?? '') ?? []),
			]),
	);
	const rows = await readArchivedTraces(
		views,
		[...wanted],
		archiveCodec,
		ARCHIVE_READ_LIMITS,
	);
	const found: ReceiptMembership[] = [];
	for (const row of rows.values()) {
		if (
			isMembershipSummary(row) &&
			!state.memberships.has(keyOf(row.trace_id, row.entry_id))
		) {
			found.push(withLaterPhaseClose(state, row));
		}
	}
	return found;
}

/**
 * Receipts from the journal and all archive files, one row per receipt.
 *
 * `answeredOnly` returns only rows with a terminal or a marker and uses the
 * parsed files in memory. `shown_counts` always covers every display, so a
 * caller that counts displays does not need the unanswered rows.
 */
export async function queryHistoricalOutcomes(
	directory: string,
	entryIds?: string[],
	graceDays?: number,
	options: { answeredOnly?: boolean } = {},
): Promise<
	ReceiptLedgerResult<{
		memberships: ReceiptMembership[];
		shown_counts: Map<string, number>;
	}>
> {
	return runLocked(
		directory,
		graceDays,
		async (paths, state) => {
			const wanted = entryIds ? new Set(entryIds) : null;
			const archives = await ensureArchives(paths, state);
			const memberships = new Map<string, ReceiptMembership>();
			const shownCounts = new Map<string, number>();
			const addShown = (entryId: string, count: number): void => {
				if (wanted && !wanted.has(entryId)) return;
				shownCounts.set(entryId, (shownCounts.get(entryId) ?? 0) + count);
			};
			const add = (membership: ReceiptMembership): void => {
				if (wanted && !wanted.has(membership.entry_id)) return;
				if (options.answeredOnly && !isAnswered(membership)) return;
				const key = archiveKey(membership);
				const known = memberships.get(key);
				if (
					!known ||
					(membership.archive_revision ?? 0) > (known.archive_revision ?? 0)
				) {
					memberships.set(key, { ...membership });
				}
			};
			for (const membership of state.memberships.values()) {
				add(membership);
				if (membership.archive_revision === undefined) {
					addShown(membership.entry_id, 1);
				}
			}
			for (const view of archives.views) {
				for (const [entryId, count] of view.derived.shownCounts) {
					addShown(entryId, count);
				}
				const rows = options.answeredOnly
					? view.derived.answered
					: await readArchiveRows(
							view.filePath,
							archiveCodec,
							ARCHIVE_READ_LIMITS,
						);
				for (const row of rows) if (isMembershipSummary(row)) add(row);
			}
			// Rows that an interrupted compaction left in both places.
			for (const row of archives.stillLive) {
				if (isMembershipSummary(row) && row.archive_revision === undefined) {
					addShown(row.entry_id, -1);
				}
			}
			return {
				memberships: [...memberships.values()],
				shown_counts: shownCounts,
			};
		},
		{ compact: false, writeSnapshot: false, archives: true },
	);
}

/**
 * Compact the authoritative receipt journal under its dedicated lock.
 * Read-only queries intentionally never rewrite receipt state, so maintenance
 * callers and focused recovery tests use this explicit mutation boundary.
 */
export async function compactKnowledgeReceiptLedger(
	directory: string,
): Promise<ReceiptLedgerResult<{ compacted: true }>> {
	return runLocked(directory, undefined, async () => ({ compacted: true }));
}

/**
 * The closes that a session makes for the critical rows of its direct lane
 * children when it closes a phase (#4364), one for each child session and task.
 * A child never closes a phase, so its rows would stay live for ever. This runs
 * on every close, also when the parent's own scope was closed before: a new plan
 * can use the same phase id again.
 *
 * phase_complete(N) often uses the label of the next phase, because the plan went
 * on. A close also matches by label, so it gets one that no open row of another
 * phase has, first of all the label of a row that it closes.
 */
function laneChildCloses(
	state: LedgerState,
	close: {
		phase: string;
		phase_id?: number;
		session_id: string;
		task_id?: string;
	},
): Array<Record<string, unknown>> {
	const { phase } = close;
	const phaseId = close.phase_id ?? extractPhaseIdFromLabel(phase);
	const architects = architectSessions(state);
	const scopes = new Map<
		string,
		{
			session_id: string;
			task_id?: string;
			/** Labels of the rows to close. */
			labels: Set<string>;
			/** Labels of open rows of other phases. */
			others: Set<string>;
		}
	>();
	for (const row of state.memberships.values()) {
		if (
			!isGateRow(row) ||
			(close.task_id !== undefined && row.task_id !== close.task_id) ||
			provenParent(state, architects, row.session_id) !== close.session_id
		)
			continue;
		const key = phaseLifecycleKey(phase, row.session_id, row.task_id);
		const scope = scopes.get(key) ?? {
			session_id: row.session_id,
			task_id: row.task_id,
			labels: new Set(),
			others: new Set(),
		};
		scopes.set(key, scope);
		if ((row.phase_id ?? extractPhaseIdFromLabel(row.phase)) !== phaseId) {
			if (row.phase !== undefined) scope.others.add(row.phase);
		} else if (membershipMatchesPhaseIdentity(row, phase, phaseId)) {
			scope.labels.add(row.phase ?? phase);
		}
	}
	return [...scopes.values()].flatMap(({ labels, others, ...scope }) => {
		const label =
			labels.size > 0
				? [...labels, phase].find((name) => !others.has(name))
				: undefined;
		return label === undefined
			? []
			: [
					{
						phase: label,
						...(phaseId !== undefined ? { phase_id: phaseId } : {}),
						...scope,
					},
				];
	});
}

export interface PhaseTransitionResult {
	event_id: string;
	/**
	 * Closes for lane children that did not fit in the journal. Their rows stay
	 * live, and the next close of the phase releases them.
	 */
	skipped_child_closes?: number;
}

async function phaseTransition(
	directory: string,
	phase: string,
	kind: 'phase_close_intent' | 'phase_closed',
	sessionId?: string,
	taskId?: string,
	graceDays?: number,
	phaseId?: number,
): Promise<ReceiptLedgerResult<PhaseTransitionResult>> {
	return runLocked(directory, graceDays, async (paths, state) => {
		if (!phase.trim()) {
			throw new ReceiptStoreError(
				'receipt_policy_rejected',
				'phase is required',
			);
		}
		const effectivePhaseId =
			phaseId !== undefined && Number.isSafeInteger(phaseId) && phaseId >= 1
				? phaseId
				: undefined;
		const scopeKeys = new Map<
			string,
			{ session_id: string; task_id?: string }
		>();
		const addScope = (scopeSessionId: string, scopeTaskId?: string) => {
			if (
				(sessionId !== undefined && scopeSessionId !== sessionId) ||
				(taskId !== undefined && scopeTaskId !== taskId)
			)
				return;
			scopeKeys.set(phaseLifecycleKey(phase, scopeSessionId, scopeTaskId), {
				session_id: scopeSessionId,
				task_id: scopeTaskId,
			});
		};
		// #2947: the membership leg matches id-first (label fallback for legacy
		// rows); the lifecycle leg resolves through the same identity so a
		// label-skewed close stamps the ONE lifecycle for the phase id. Empty
		// traces stay label-keyed (out of scope; disclosed).
		for (const membership of state.memberships.values()) {
			if (membershipMatchesPhaseIdentity(membership, phase, effectivePhaseId))
				addScope(membership.session_id, membership.task_id);
		}
		for (const trace of state.emptyTraces.values()) {
			if (trace.phase === phase) addScope(trace.session_id, trace.task_id);
		}
		for (const lifecycle of state.phaseLifecycle.values()) {
			if (
				effectivePhaseId !== undefined
					? (lifecycle.phase_id === effectivePhaseId ||
							(lifecycle.phase_id === undefined &&
								extractPhaseIdFromLabel(lifecycle.phase) ===
									effectivePhaseId)) &&
						(sessionId === undefined || lifecycle.session_id === sessionId)
					: lifecycle.phase === phase
			)
				addScope(lifecycle.session_id, lifecycle.task_id);
		}
		// A row archived before its phase was closed still has a scope to close.
		for (const view of state.archives?.views ?? []) {
			for (const scope of view.derived.openScopes.values()) {
				if (
					scope.label_only
						? scope.phase === phase
						: membershipMatchesPhaseIdentity(scope, phase, effectivePhaseId)
				)
					addScope(scope.session_id, scope.task_id);
			}
		}
		if (scopeKeys.size === 0 && sessionId !== undefined) {
			const scope = {
				phase,
				phase_id: effectivePhaseId,
				session_id: sessionId,
				task_id: taskId,
			};
			const closedLifecycle =
				findClosedLifecycleForPhase(state, scope) ??
				findArchivedLifecycleForPhase(state, scope);
			if (closedLifecycle) {
				addScope(closedLifecycle.session_id, closedLifecycle.task_id);
			}
		}
		if (scopeKeys.size === 0 && sessionId !== undefined) {
			addScope(sessionId, taskId);
		}
		if (scopeKeys.size === 0) {
			throw new ReceiptStoreError(
				'receipt_policy_rejected',
				'no exact receipt lifecycle scope exists for phase closure',
			);
		}
		if (sessionId === undefined && scopeKeys.size !== 1) {
			throw new ReceiptStoreError(
				'receipt_policy_rejected',
				'receipt lifecycle scope is ambiguous without an exact session identity',
			);
		}
		let eventId = '';
		const rows: JournalRecord[] = [];
		const addRow = (
			payload: Record<string, unknown>,
			id?: string,
		): JournalRecord => {
			const last = rows.at(-1);
			const row = makeRecord(last ? headAfter(last) : state, kind, payload, id);
			rows.push(row);
			return row;
		};
		const ownCloses: Array<
			[string, PhaseLifecycle | undefined, JournalRecord]
		> = [];
		// Each scope has its own session and task, so none reads the record of
		// another one.
		for (const [key, scope] of scopeKeys) {
			const lifecycleScope = {
				phase,
				phase_id: effectivePhaseId,
				session_id: scope.session_id,
				task_id: scope.task_id,
			};
			const lifecycle =
				findClosedLifecycleForPhase(state, lifecycleScope) ??
				state.phaseLifecycle.get(key);
			const archived = lifecycle
				? undefined
				: findArchivedLifecycleForPhase(state, lifecycleScope);
			if (archived) {
				// Closed long ago and archived. Closing it again changes nothing.
				eventId ||=
					(kind === 'phase_close_intent' && archived.intent_event_id) ||
					(archived.closed_event_id as string);
				continue;
			}
			const existingEventId =
				kind === 'phase_close_intent'
					? lifecycle?.intent_event_id
					: ownCloseEventId(lifecycle);
			if (existingEventId) {
				eventId ||= existingEventId;
				continue;
			}
			const row = addRow({
				phase,
				...(effectivePhaseId !== undefined
					? { phase_id: effectivePhaseId }
					: {}),
				...scope,
			});
			ownCloses.push([key, lifecycle, row]);
			eventId ||= row.event_id;
		}
		// One write for all closes: a sync for each child would hold the lock too
		// long. The own closes come first and must fit.
		const own = rows.length;
		if (kind === 'phase_closed' && sessionId !== undefined) {
			for (const payload of laneChildCloses(state, {
				phase,
				phase_id: effectivePhaseId,
				session_id: sessionId,
				task_id: taskId,
			})) {
				addRow(payload, `${PARENT_CLOSE_PREFIX}${randomUUID()}`);
			}
		}
		const skipped =
			rows.length - (await appendRecords(paths, state, rows, own));
		for (const [key, lifecycle, row] of ownCloses) {
			if (lifecycle === undefined) {
				const { session_id, task_id } = row.payload as {
					session_id: string;
					task_id?: string;
				};
				state.phaseLifecycle.set(key, {
					phase,
					...(effectivePhaseId !== undefined
						? { phase_id: effectivePhaseId }
						: {}),
					session_id,
					task_id,
					intent_event_id:
						kind === 'phase_close_intent' ? row.event_id : undefined,
					intent_at: kind === 'phase_close_intent' ? row.timestamp : undefined,
					closed_event_id: kind === 'phase_closed' ? row.event_id : undefined,
					closed_at: kind === 'phase_closed' ? row.timestamp : undefined,
				});
			} else {
				// The record replays into state on the next load; mirror the
				// stamp in-memory so same-lock callers observe it immediately.
				if (lifecycle.phase_id === undefined && effectivePhaseId !== undefined)
					lifecycle.phase_id = effectivePhaseId;
				if (kind === 'phase_close_intent' && !lifecycle.intent_event_id) {
					lifecycle.intent_event_id = row.event_id;
					lifecycle.intent_at = row.timestamp;
				} else if (kind === 'phase_closed' && !lifecycle.closed_event_id) {
					lifecycle.closed_event_id = row.event_id;
					lifecycle.closed_at = row.timestamp;
				}
			}
		}
		if (kind === 'phase_closed') await compactIfNeeded(paths, state);
		return {
			event_id: eventId,
			...(skipped > 0 ? { skipped_child_closes: skipped } : {}),
		};
	});
}

export const recordPhaseCloseIntent = (
	directory: string,
	phase: string,
	sessionId?: string,
	taskId?: string,
	phaseId?: number,
) =>
	phaseTransition(
		directory,
		phase,
		'phase_close_intent',
		sessionId,
		taskId,
		undefined,
		phaseId,
	);
export const commitPhaseClosed = (
	directory: string,
	phase: string,
	sessionId?: string,
	taskId?: string,
	phaseId?: number,
) =>
	phaseTransition(
		directory,
		phase,
		'phase_closed',
		sessionId,
		taskId,
		undefined,
		phaseId,
	);
export async function reconcilePhaseClose(
	directory: string,
	phase: string,
	durablePlanClosed: boolean,
	sessionId?: string,
	taskId?: string,
	phaseId?: number,
): Promise<
	ReceiptLedgerResult<{ reconciled: boolean; skipped_child_closes?: number }>
> {
	if (!durablePlanClosed) return { ok: true, reconciled: false };
	const result = await commitPhaseClosed(
		directory,
		phase,
		sessionId,
		taskId,
		phaseId,
	);
	if (!result.ok) return result;
	const { skipped_child_closes } = result;
	return {
		ok: true,
		reconciled: true,
		...(skipped_child_closes ? { skipped_child_closes } : {}),
	};
}

/**
 * Rewrite the journal as one checkpoint without the given rows, after adding
 * those rows to the archive files. The archive is written first: a crash in
 * between leaves rows in both places, and the next call settles them.
 *
 * Returns false, with nothing written, when the checkpoint would not fit.
 */
async function rewriteJournal(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
	rows: readonly ArchiveSummary[],
	verify?: (next: LedgerState, archives: ReceiptArchives) => void,
): Promise<boolean> {
	const archives = await ensureArchives(paths, state);
	const limits = {
		maxRecords: _internals.maxArchiveRecords,
		maxBytes: _internals.maxArchiveBytes,
	};
	const settled = new Set(archives.stillLive.map(archiveKey));
	const moved = rows.filter(
		(row) =>
			!settled.has(archiveKey(row)) &&
			// A single row above the file cap could never be read back.
			Buffer.byteLength(JSON.stringify(row), 'utf8') < limits.maxBytes,
	);
	const plan = planArchiveAppend(paths, archives, moved, limits);

	const next: LedgerState = {
		...state,
		memberships: new Map(state.memberships),
		emptyTraces: new Map(state.emptyTraces),
		phaseLifecycle: new Map(state.phaseLifecycle),
		archiveCommitments: plan.commitments,
		parentIndex: undefined,
	};
	const archivedLegacy = new Set(
		archives.views.flatMap((view) => [...view.derived.legacyTraceIds]),
	);
	for (const row of [...archives.stillLive, ...moved]) {
		if (isMembershipSummary(row)) {
			next.memberships.delete(keyOf(row.trace_id, row.entry_id));
			if (row.origin === 'legacy') archivedLegacy.add(row.trace_id);
		} else if (row.summary_kind === 'empty_trace') {
			next.emptyTraces.delete(emptyKeyOf(row.trace_id, row.session_id));
		} else {
			for (const [key, lifecycle] of next.phaseLifecycle) {
				if (lifecycle.closed_event_id === row.closed_event_id) {
					next.phaseLifecycle.delete(key);
				}
			}
		}
	}
	const liveLegacy = new Set<string>();
	next.traceIds = new Set();
	for (const membership of next.memberships.values()) {
		next.traceIds.add(membership.trace_id);
		if (membership.origin === 'legacy') liveLegacy.add(membership.trace_id);
	}
	next.legacyTraceRegistry = new Set(
		[...state.legacyTraceRegistry].filter(
			(traceId) => liveLegacy.has(traceId) || !archivedLegacy.has(traceId),
		),
	);

	next.sessionParents = parentsToKeep(state.sessionParents, next.memberships);

	const checkpoint = makeCheckpoint(emptyState(), next, plan.commitments);
	const line = `${JSON.stringify(checkpoint)}\n`;
	const lineBytes = Buffer.byteLength(line, 'utf8');
	if (lineBytes > _internals.maxJournalBytes) return false;

	next.archives = {
		views: await writeArchivePlan(
			archives,
			plan,
			archiveCodec,
			ARCHIVE_READ_LIMITS,
			_internals.atomicWriteFsynced,
		),
		stillLive: [],
	};
	verify?.(next, next.archives);
	await _internals.atomicWriteFsynced(paths.journal, line);
	Object.assign(state, next, {
		journalBytes: lineBytes,
		checkpointBytes: lineBytes,
		journalLimit: _internals.maxJournalBytes,
		lastSeq: checkpoint.seq,
		lastHash: checkpoint.hash,
		recordCount: 1,
	});
	queueRecordObservations(state, checkpoint);
	return true;
}

/** Finish a compaction that stopped after its archive write. */
async function settleArchivedRows(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
): Promise<void> {
	const archives = await ensureArchives(paths, state);
	if (archives.stillLive.length === 0) return;
	if (!(await rewriteJournal(paths, state, []))) {
		throw new ReceiptStoreError(
			'receipt_policy_rejected',
			'receipt journal checkpoint exceeds its size limit',
		);
	}
}

const sizeOf = (value: unknown): number =>
	Buffer.byteLength(JSON.stringify(value), 'utf8') + 1;

function hasBytes(rows: readonly ArchiveSummary[], minimum: number): boolean {
	let bytes = 0;
	for (const row of rows) {
		bytes += sizeOf(row);
		if (bytes >= minimum) return true;
	}
	return false;
}

/** Every row that a repair may move now, pressure rows oldest first. */
function movableByRepair(state: LedgerState): {
	settled: ArchiveSummary[];
	pressure: ArchiveSummary[];
} {
	const retention = planRetention({
		memberships: state.memberships,
		emptyTraces: state.emptyTraces,
		lifecycles: state.phaseLifecycle,
		nowMs: _internals.nowMs(),
		includeRecent: true,
	});
	return {
		settled: [...retention.settled, ...retention.aged],
		pressure: retention.pressure,
	};
}

/** The step that frees space in a journal at `limit`, for the refused bytes. */
function explainFullJournal(
	state: LedgerState,
	limit: number,
	neededBytes: number,
	repairSession?: string,
): string {
	const { settled, pressure } = movableByRepair(state);
	const movable = settled.concat(pressure);
	const checkpoint = makeCheckpoint(
		emptyState(),
		state,
		state.archiveCommitments,
	);
	let repairedBytes = sizeOf(checkpoint);
	const leaving = new Set(movable.map(archiveKey));
	for (const row of movable) repairedBytes -= sizeOf(row);
	const staying = [...state.memberships.values()].filter(
		(row) => !leaving.has(archiveKey(row)),
	);
	// Only an architect session can run phase_complete. The session that runs
	// this repair is one.
	const architects = architectSessions(state);
	if (repairSession) architects.add(repairSession);
	// A full journal has many rows but few scopes, and a lookup reads all closes.
	const closedScopes = new Map<string, boolean>();
	return describeFullJournal({
		staying,
		repairs: [...state.repairUncertainties.values()],
		repairKnowsMore: repairSession === undefined,
		journalBytes: state.journalBytes,
		repairedBytes,
		neededBytes,
		limit,
		newReceiptLimit: _internals.exposureJournalBytes,
		hardLimit: _internals.maxJournalBytes,
		closingSession: ({ session_id: session }) => {
			const closer = provenParent(state, architects, session) ?? session;
			return architects.has(closer) ? closer : undefined;
		},
		alreadyClosed: ({ phase, phase_id, session_id, task_id }) => {
			// Only an architect session closes a phase for itself. The sessions of
			// lane children can be many, and they need no lookup.
			if (!architects.has(session_id)) return false;
			const scope = {
				phase,
				phase_id: phase_id ?? extractPhaseIdFromLabel(phase),
				session_id,
				task_id,
			};
			const key = JSON.stringify(Object.values(scope));
			const closed =
				closedScopes.get(key) ??
				ownCloseEventId(findLifecycle(state, scope)) !== undefined;
			closedScopes.set(key, closed);
			return closed;
		},
	});
}

/** Oldest rows first, only until the checkpoint is under the low mark. */
function takeUntilLowMark(
	state: LedgerState,
	moved: readonly ArchiveSummary[],
	candidates: readonly ArchiveSummary[],
): ArchiveSummary[] {
	let bytes = sizeOf(buildCheckpointPayload(state, state.archiveCommitments));
	for (const row of moved) bytes -= sizeOf(row);
	const taken: ArchiveSummary[] = [];
	for (const row of candidates) {
		if (bytes <= _internals.journalLowBytes) break;
		taken.push(row);
		bytes -= sizeOf(row);
	}
	return taken;
}

function withArchivableLifecycles(
	state: LedgerState,
	rows: readonly ArchiveSummary[],
): ArchiveSummary[] {
	const leaving = new Set(rows.map(archiveKey));
	const staying = [...liveSummaries(state)].filter(
		(row) =>
			!('summary_kind' in row && row.summary_kind === 'phase_lifecycle') &&
			!leaving.has(archiveKey(row)),
	);
	return [
		...rows,
		...selectArchivableLifecycles(
			state.phaseLifecycle.values(),
			staying,
			_internals.nowMs(),
			_internals.maxLiveClosedLifecycles,
		).map(
			(lifecycle): ArchivedPhaseLifecycle => ({
				...lifecycle,
				summary_kind: 'phase_lifecycle',
			}),
		),
	];
}

async function compactIfNeeded(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
): Promise<void> {
	const retention = planRetention({
		memberships: state.memberships,
		emptyTraces: state.emptyTraces,
		lifecycles: state.phaseLifecycle,
		nowMs: _internals.nowMs(),
	});
	const aboveHighMark = state.journalBytes > _internals.journalHighBytes;
	// A rewrite must be worth its cost: either the journal grew, or enough rows
	// can move. The second case also covers a large checkpoint whose rows only
	// became old enough later.
	const underPressure =
		aboveHighMark &&
		(state.journalBytes - state.checkpointBytes >=
			_internals.pressureRerunBytes ||
			hasBytes(
				[...retention.aged, ...retention.pressure],
				_internals.pressureRerunBytes,
			));
	if (
		retention.settled.length === 0 &&
		retention.aged.length < AGED_BATCH_ROWS &&
		state.recordCount <= _internals.maxJournalRecords &&
		!underPressure
	)
		return;
	// `concat`, not `push(...rows)`: a large journal has more rows than a call
	// accepts as arguments.
	let rows: ArchiveSummary[] = [...retention.settled, ...retention.aged];
	if (aboveHighMark) {
		rows = rows.concat(takeUntilLowMark(state, rows, retention.pressure));
	}
	await rewriteJournal(paths, state, withArchivableLifecycles(state, rows));
}

/**
 * Repair of a valid journal that grew too large (#4328). Moves history to the
 * archive files and proves that no receipt changed before it replaces the
 * journal. Returns the number of rows moved.
 */
async function recoverOversizedJournal(
	paths: ReceiptLedgerPaths,
	state: LedgerState,
): Promise<number> {
	const { settled, pressure } = movableByRepair(state);
	const rows = settled.concat(takeUntilLowMark(state, settled, pressure));
	const archives = await ensureArchives(paths, state);
	const before = receiptIdentity(state, archives);
	const liveBefore = state.memberships.size + state.emptyTraces.size;
	const written = await rewriteJournal(
		paths,
		state,
		withArchivableLifecycles(state, rows),
		(next, nextArchives) => {
			if (receiptIdentity(next, nextArchives) !== before) {
				throw new ReceiptStoreError(
					'store_unavailable',
					'receipt recovery would change receipt authority; the journal was not replaced',
				);
			}
		},
	);
	if (!written) {
		throw new ReceiptStoreError(
			'receipt_policy_rejected',
			`critical receipts of open phases alone exceed ${_internals.maxJournalBytes} bytes, and receipts that can still block a gate are never moved. No receipt was moved. Do not retry: no supported step can free enough space`,
		);
	}
	return liveBefore - state.memberships.size - state.emptyTraces.size;
}

export async function ensureLegacyCutover(
	directory: string,
	graceDays?: number,
): Promise<ReceiptLedgerResult<{ completed: true }>> {
	return runLocked(directory, graceDays, async () => ({
		completed: true as const,
	}));
}

export interface ReceiptPhaseIdInspection {
	/** Live memberships that carry no explicit phase_id. */
	missing: number;
	/** Subset of `missing` whose stored label parses to a phase id (backfillable). */
	backfillable: number;
	/** Subset of `missing` whose label carries no parsable id (needs operator attention). */
	unparsable: Array<{ trace_id: string; entry_id: string; label?: string }>;
}

/**
 * #2947 doctor read: report how many live memberships lack a stable phase id
 * and how many of those a backfill could repair. Lock-taking (like every
 * ledger read; on a legacy store the standard cutover bootstrap may append
 * records — base-identical behavior, no phase-data mutation); the doctor
 * treats any store error as "skipped" (fail-open, advisory).
 */
export async function inspectMembershipPhaseIds(
	directory: string,
): Promise<ReceiptLedgerResult<ReceiptPhaseIdInspection>> {
	return runLocked(
		directory,
		undefined,
		async (_paths, state) => {
			let backfillable = 0;
			const unparsable: ReceiptPhaseIdInspection['unparsable'] = [];
			let missing = 0;
			for (const membership of state.memberships.values()) {
				if (membership.phase_id !== undefined) continue;
				missing++;
				if (membership.phase === undefined) {
					unparsable.push({
						trace_id: membership.trace_id,
						entry_id: membership.entry_id,
					});
					continue;
				}
				if (extractPhaseIdFromLabel(membership.phase) !== undefined) {
					backfillable++;
				} else {
					unparsable.push({
						trace_id: membership.trace_id,
						entry_id: membership.entry_id,
						label: membership.phase,
					});
				}
			}
			return { missing, backfillable, unparsable };
		},
		{ compact: false, writeSnapshot: false },
	);
}

/**
 * #2947 backfill: durably stamp `phase_id` on live memberships that lack one,
 * deriving the id from the `Phase N` prefix of their stored label. Journaled
 * as ONE `phase_id_backfilled` record; labels are NEVER rewritten; rows that
 * already carry an id are untouched; a second run appends nothing.
 * Unparsable labels are skipped and reported.
 */
export async function backfillMembershipPhaseIds(directory: string): Promise<
	ReceiptLedgerResult<{
		backfilled: number;
		skipped: Array<{ trace_id: string; entry_id: string; label?: string }>;
		journal_records: number;
	}>
> {
	return runLocked(directory, undefined, async (paths, state) => {
		const items: Array<{
			trace_id: string;
			entry_id: string;
			phase_id: number;
		}> = [];
		const skipped: Array<{
			trace_id: string;
			entry_id: string;
			label?: string;
		}> = [];
		for (const membership of state.memberships.values()) {
			if (membership.phase_id !== undefined) continue;
			const phaseId = extractPhaseIdFromLabel(membership.phase);
			if (phaseId === undefined) {
				skipped.push({
					trace_id: membership.trace_id,
					entry_id: membership.entry_id,
					label: membership.phase,
				});
				continue;
			}
			items.push({
				trace_id: membership.trace_id,
				entry_id: membership.entry_id,
				phase_id: phaseId,
			});
		}
		if (items.length > 0) {
			const eventId = randomUUID();
			const row = makeRecord(state, 'phase_id_backfilled', { items }, eventId);
			await appendRecord(paths, state, row);
			for (const item of items) {
				const membership = state.memberships.get(
					keyOf(item.trace_id, item.entry_id),
				);
				if (membership && membership.phase_id === undefined) {
					membership.phase_id = item.phase_id;
				}
			}
		}
		return {
			backfilled: items.length,
			skipped,
			journal_records: items.length > 0 ? 1 : 0,
		};
	});
}

export const _internals = {
	nowMs: (): number => Date.now(),
	writeSnapshot,
	atomicWriteFsynced,
	appendFsynced,
	/** Test-only migration fixture for pre-atomic marker-only state. */
	commitApplicationMarkerBatch,
	maxJournalRecords: MAX_JOURNAL_RECORDS,
	maxJournalBytes: MAX_JOURNAL_BYTES,
	exposureJournalBytes: EXPOSURE_JOURNAL_BYTES,
	newReceiptReserveBytes: NEW_RECEIPT_RESERVE_BYTES,
	journalHighBytes: JOURNAL_HIGH_BYTES,
	journalLowBytes: JOURNAL_LOW_BYTES,
	pressureRerunBytes: PRESSURE_RERUN_BYTES,
	maxLiveClosedLifecycles: MAX_LIVE_CLOSED_LIFECYCLES,
	maxSessionParents: MAX_SESSION_PARENTS,
	maxRepairBlocks: MAX_REPAIR_BLOCKS,
	maxRepairReleases: MAX_REPAIR_RELEASES,
	sessionEndedIdleMs: SESSION_ENDED_IDLE_MS,
	buildParentIndex,
	maxArchiveRecords: MAX_ARCHIVE_RECORDS,
	maxArchiveBytes: MAX_ARCHIVE_BYTES,
	maxRecoveryJournalBytes: MAX_RECOVERY_JOURNAL_BYTES,
};
