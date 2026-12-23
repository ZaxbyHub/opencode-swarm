import * as fs from 'node:fs';
import { createWriteStream } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ObservabilityEvent } from './observability/envelope.js';
import {
	canonicalLineContent,
	createObservation,
	toLegacyTelemetryLine,
} from './observability/index.js';
import type { DelegationCostFields } from './services/cost-accounting.js';
// Non-fatal re-home close logging (issue #2472 W9). Cycle-safe: src/utils'
// barrel (errors/logger/merge/regex) never imports telemetry.
import { log } from './utils';
// Canonical project-root identity for the re-home same-directory check
// (issue #2472 / PR #2588 PRR-019): raw string === mis-fires on Windows case
// differences and symlink/junction spellings of the SAME root, churning the
// stream. canonical-root.ts imports only node:* builtins — cycle-safe here.
// canonicalRootKey is the MEMOIZED form — the multi-project emit router
// (issue: telemetry single-home misfiling) may not pay a fresh fs resolution
// per emitted event; sameProjectRoot (fresh) stays on cold paths only.
import { canonicalRootKey, sameProjectRoot } from './utils/canonical-root.js';
import { isBlankDirectory } from './utils/path-security.js';

// ============================================================================
// Types
// ============================================================================

export type TelemetryEvent =
	| 'session_started'
	| 'session_ended'
	| 'agent_activated'
	| 'delegation_begin'
	| 'delegation_end'
	| 'delegation_read_uncertain'
	| 'delegation_cost_correction'
	| 'delegation_cost_binding'
	| 'delegation_cost_join'
	| 'task_state_changed'
	| 'gate_passed'
	| 'gate_failed'
	| 'gate_parse_error'
	| 'reviewer_gate_decision'
	| 'phase_changed'
	| 'budget_updated'
	| 'context_pruned'
	| 'retrieval_routed'
	| 'model_fallback'
	/**
	 * Issue #2271 bug 4 — a configured agent model id was POSITIVELY confirmed
	 * unresolvable against the live provider catalog (distinct from a runtime
	 * model_fallback: this fires at preflight, before any dispatch attempt).
	 */
	| 'model_unresolved'
	| 'hard_limit_hit'
	| 'revision_limit_hit'
	| 'loop_detected'
	| 'no_op_strong_warning'
	| 'scope_violation'
	| 'qa_skip_violation'
	| 'heartbeat'
	| 'turbo_mode_changed'
	| 'auto_oversight_escalation'
	| 'environment_detected'
	// PR 1 parallelization foundation events (dark — emitted but no live parallel paths)
	| 'evidence_lock_acquired'
	| 'evidence_lock_contended'
	| 'evidence_lock_stale_recovered'
	| 'plan_ledger_cas_retry'
	| 'plan_md_write_failed'
	| 'snapshot_failed' // FR-004: emitted when snapshot write exhausts retries
	// Gate-denial containment (issue #2063 B1): emitted when the same
	// (session, tool, denial-code) streak reaches the hard rung.
	| 'gate_denial_loop'
	/**
	 * Issue #2063 B5 — an ARMED execution episode reached the advisory rung:
	 * `execution_stall_warn_calls` tool calls with no delegation completion, no
	 * file write, no `update_task_status`, and no workspace change. Emitted once
	 * per non-progress streak.
	 */
	| 'execution_stall_warning'
	/**
	 * Issue #2063 B5 — the same episode reached `execution_stall_stop_calls` and
	 * a non-productive tool (read/glob/grep/bash/shell) was hard-denied. Emitted
	 * once per non-progress streak; the denial itself repeats until a progress
	 * event clears the rung.
	 */
	| 'execution_stall_denied'
	/**
	 * Issue #2063 B4 — a read/glob/grep/bash call resolved to a path inside the
	 * INSTALLED opencode-swarm package and was denied. `target` is relative to the
	 * package root so no user home path is written to the ledger.
	 */
	| 'swarm_internals_read_denied'
	// PRM events
	| 'prm_pattern_detected'
	| 'prm_course_correction_injected'
	| 'prm_escalation_triggered'
	| 'prm_hard_stop'
	/**
	 * Issue #2678 — a PRM hard-stop EPISODE reached its bounded TERMINAL/handoff
	 * state, fired exactly once per terminal transition by
	 * `src/prm/escalation.ts`. The third of the three noninterchangeable PRM
	 * stop counters: TRIGGER (`prm_hard_stop`), DELIVERY
	 * (`prm_hard_stop_delivered`), TERMINAL (this member).
	 */
	| 'prm_hard_stop_terminal'
	/**
	 * Issue #2063 C2 — DELIVERY of a PRM hard stop, as distinct from the
	 * `prm_hard_stop` TRIGGER emitted by `src/prm/escalation.ts`. A trigger with
	 * no matching delivery means the containment never reached the agent.
	 */
	| 'prm_hard_stop_delivered'
	// Emitted by src/hooks/conflict-resolution.ts. Until issue #2029 this member
	// was MISSING and that producer reached `emit` through
	// `'agent_conflict_detected' as Parameters<typeof emit>[0]` — a cast that
	// defeated the type system, so a live production event kind existed in
	// `.swarm/telemetry.jsonl` that no type, catalog, or consumer knew about.
	// That is the exact defect class this issue targets; the cast is now gone.
	| 'agent_conflict_detected'
	// Close/archive observability (issue #2030): structured event carrying per-artifact
	// requiredness/attempt/validation/source_disposition plus aggregate
	// archive_valid/archive_empty health facts (counts only, no row content).
	| 'close_archive_result'
	| 'knowledge_receipt_transition' // Diagnostic projection only; the V2 journal is authoritative.
	// Human-only hive-store maintenance audit (issue #2033): one metadata-only event per
	// preview/commit/rollback phase with bounded abort codes, counts, hash prefixes, and
	// token prefixes. No lesson text and no filesystem paths ever enter the payload.
	| 'knowledge_maintenance'
	// Atomic-write residue health (issue #2035): bounded counts emitted when a
	// quarantine run moves verified stale temp files (close clean stage or
	// `/swarm config doctor --quarantine-residue`). Counts and registered
	// grammar ids only — no file names, no paths, no content.
	| 'residue_health'
	// Context-map telemetry storage health (issue #2037): bounded counts emitted
	// on compaction and close for the bounded `.swarm/context-telemetry.jsonl`
	// store — accepted/compacted/retained/dropped/corrupt counts, oldest/newest
	// timestamps, and byte figures. Counts only; no capsule/query content, no
	// paths.
	| 'context_telemetry_health'
	// Skill-usage health (issue #2038): bounded counts emitted on compaction,
	// migration, consumption, and pressure events for skill-usage tracking.
	// Counts only, no per-skill identifiers or filesystem paths — the
	// adversarial case is thousands of distinct skill IDs, so a per-skill
	// label would be an unbounded label set.
	| 'skill_usage_health'
	// Core event store health (issue #2039): bounded counts emitted on
	// compaction and close for the bounded `.swarm/events.jsonl` store —
	// accepted/compacted/retained/dropped/corrupt counts, authority-index
	// size and eviction counts, oldest/newest timestamps, byte figures.
	// Counts only; no event content, no paths.
	| 'core_events_health'
	// Shell-audit store health (issue #2040): bounded counts emitted on
	// compaction and close for the bounded `.swarm/session/shell-audit.jsonl`
	// security-audit store — accepted/compacted/retained/dropped/corrupt
	// counts, oldest/newest timestamps, byte figures. Counts only; no
	// commands, no paths, no agents, no session IDs.
	| 'shell_audit_health'
	// PRM session-trajectory store health (issue #2041): bounded counts
	// emitted on compaction, cleanup sweeps, and lock-skipped appends for the
	// bounded `.swarm/trajectories/` store — retained/dropped/corrupt counts,
	// lock-skip counts, byte figures. Counts only; no session IDs, no paths,
	// no trajectory content.
	| 'trajectory_health'
	// Learning/operations health alarms (issue #2044): bounded-window alarm
	// transitions raised/sustained/recovered by the learning-health registry
	// (`src/observability/learning-health.ts`) for the eight PR-16 alarm
	// families. Payload is counts, closed-vocabulary enums, millisecond
	// timestamps, model/provider identity, and 16-hex salted session refs —
	// no raw session IDs, paths, queries, prompts, or content.
	| 'learning_health_alarm'
	// PR-monitor subscription store health (issue #2042): bounded counts
	// emitted on terminal compaction, legacy migration completion, legacy
	// archive, and foreign/corrupt checkpoint recovery for the bounded
	// `.swarm/pr-monitor/` checkpoint store — active/terminal counts,
	// compaction and corrupt/drop counters, byte figures. Counts only; no
	// correlationIds, no paths, no repo identities.
	| 'pr_subscription_health'
	// Execution-attempt trace records (issue #2676 / D16): ONE event per
	// task/call/invocation/generation attempt with a closed attempt-class
	// vocabulary and an unknown-honest cost block. Produced by
	// src/services/execution-attempt.ts.
	| 'execution_attempt_recorded'
	// Council attempt / accepted-transition observations (issue #2046 item 9):
	// every durably-appended task/phase/final council audit record and every
	// accepted-projection move, joined to the lifecycle correlation system via
	// `hostSessionId`/`taskId`/`phaseId` plus the server-derived round identity
	// `councilRoundId`. Payloads are identifiers, enums, counts, and hashes
	// only (privacy class `pseudonymous`); observability is not the
	// authoritative gate store.
	| 'council_attempt'
	| 'council_round_transition'
	| 'council_attempt_unscoped'
	// #2482 (D3): context-source savings attribution (#1990 honesty rule —
	// emitted ONLY when cited-file token sizes are known; unknown measurements
	// are omitted entirely, never recorded as zeros) and the #2184
	// verdict-row pipe-recovery fidelity class (identifiers/enums only).
	| 'context_source_attribution'
	| 'verdict_row_pipe_recovery'
	// #2486 (D7): counts-only training vault health — stop reasons, quarantine
	// and withdrawal aggregates for the consented training-content vault.
	// Payload is a pseudonymous project ref, a reason enum, and a count —
	// never vault content or raw paths.
	| 'training_vault_health'
	// Issue #2794 — plan-recovery supersession counts (F-004 follow-up on
	// #2777/#2668): emitted exactly once per snapshot-coordination
	// initialization attempt that settles superseded, at the settlement
	// chokepoint in src/session/snapshot-coordination-init.ts. Payload is a
	// within-process cumulative count and a closed two-value trigger
	// vocabulary ('plan_recovery' = typed PlanRecoverySupersededError path;
	// 'coordination_fence' = any generation-fence outcome) — counts only, no
	// paths, no session or project identity.
	| 'plan_recovery_superseded'
	| 'store_lock_stale_broken'; // #2967: fenced stale store-lock break
/** Stable classification for how a reviewer-gate decision was established. */
export type ReviewerGateEvidenceKind =
	| 'genuine'
	| 'fallback'
	| 'data_quality'
	| 'block';

/**
 * Stable reason codes for reviewer-gate decision telemetry.
 *
 * These values are persisted in telemetry.jsonl and consumed by offline gate
 * analytics, so additions are allowed but existing values must not be renamed.
 */
export type ReviewerGateReasonCode =
	// Retired in #3165 E, still possible in older telemetry.jsonl rows:
	// 'lean_turbo_completed_lane', 'standard_turbo_non_tier3'.
	| 'durable_evidence_complete'
	| 'workflow_state_complete'
	| 'stage_b_parallel_complete'
	| 'no_active_sessions'
	| 'zero_valid_sessions'
	| 'restart_recovery_complete'
	| 'scoped_delegation_complete'
	| 'unscoped_delegation_complete'
	| 'corrupt_evidence'
	| 'required_gates_missing'
	| 'inspection_error';

export type TelemetryListener = (
	event: TelemetryEvent,
	data: Record<string, unknown>,
	/**
	 * The canonical observability envelope built by this emit (issue #2482).
	 * Always passed positionally by `emit()`; optional so every existing
	 * two-argument listener stays assignable. The SQLite observability sink
	 * (`src/db/observability-event-store.ts`) is the canonical consumer.
	 */
	canonical?: ObservabilityEvent,
	/**
	 * The canonical JSONL line content for `canonical` (no trailing EOL),
	 * stringified exactly once by `emit()` and handed to listeners so the
	 * sink's line-hash path never re-stringifies the same envelope (issue
	 * #2487 review PRR-005).
	 */
	canonicalContent?: string,
) => void;

// ============================================================================
// Internal State
// ============================================================================

let _writeStream: ReturnType<typeof createWriteStream> | null = null;
let _projectDirectory: string | null = null;
const _listeners: TelemetryListener[] = [];
let _disabled: boolean = false;

// ── Heartbeat tracking (FR-010) ───────────────────────────────────
// Production listener captures latest heartbeat timestamp per sessionId.
// Used by /swarm status to render "Last activity: Xs ago".
let _heartbeatTrackingActive = false;
let _heartbeatListener: TelemetryListener | null = null;
const _heartbeatOwners = new Set<string>();
const heartbeatTimestamps = new Map<string, number>();

function capHeartbeatMap(): void {
	// Cap at 500 entries (matches _heartbeatTimers pattern in src/index.ts).
	while (heartbeatTimestamps.size >= 500) {
		const oldestKey = heartbeatTimestamps.keys().next().value;
		if (oldestKey === undefined) break;
		heartbeatTimestamps.delete(oldestKey);
	}
}

export function startHeartbeatTracking(ownerToken?: string): void {
	// Owners are recorded at the start call itself (not at dispose
	// registration), so an instance still initializing keeps tracking alive.
	if (ownerToken !== undefined) _heartbeatOwners.add(ownerToken);
	if (_heartbeatTrackingActive) return;
	_heartbeatTrackingActive = true;
	// Track the listener reference so stopHeartbeatTracking can remove it.
	// addTelemetryListener is push-only with no return disposer; without
	// tracking here, repeated start/stop cycles would leak listeners on _listeners.
	const listener: TelemetryListener = (event, data) => {
		if (event !== 'heartbeat') return;
		const payload = data as { sessionId?: string } | undefined;
		if (!payload?.sessionId) return;
		heartbeatTimestamps.set(payload.sessionId, Date.now());
		capHeartbeatMap();
	};
	_heartbeatListener = listener;
	addTelemetryListener(listener);
}

export function getLastHeartbeat(sessionId: string): number | undefined {
	return heartbeatTimestamps.get(sessionId);
}

/**
 * With `ownerToken`, release one owner and stop only when none remain.
 * Without it, stop unconditionally.
 */
export function stopHeartbeatTracking(ownerToken?: string): void {
	if (ownerToken !== undefined) {
		_heartbeatOwners.delete(ownerToken);
		if (_heartbeatOwners.size > 0) return;
	}
	_heartbeatOwners.clear();
	_heartbeatTrackingActive = false;
	// Remove the previously-registered listener to prevent accumulation on
	// repeated start/stop cycles. _listeners.filter preserves the registration
	// order of unrelated listeners.
	if (_heartbeatListener !== null) {
		const idx = _listeners.indexOf(_heartbeatListener);
		if (idx >= 0) _listeners.splice(idx, 1);
		_heartbeatListener = null;
	}
}

export function resetHeartbeatTrackingForTesting(): void {
	_heartbeatTrackingActive = false;
	_heartbeatOwners.clear();
	heartbeatTimestamps.clear();
	// Drain any heartbeat listener from _listeners so the next test starts
	// from a clean slate. Without this, listener accumulation would skew
	// listener-count assertions in the test suite.
	if (_heartbeatListener !== null) {
		const idx = _listeners.indexOf(_heartbeatListener);
		if (idx >= 0) _listeners.splice(idx, 1);
		_heartbeatListener = null;
	}
}

/**
 * Number of emits between rotation checks. 50 keeps the overhead at one
 * `statSync` per 50 telemetry writes (~once per few seconds in a busy
 * session, roughly once per minute in a quiet one). Counted per project
 * stream entry since the multi-project routing fix.
 */
export const ROTATION_CHECK_INTERVAL = 50;

/** Default rotation ceiling per project telemetry file (10 MiB). */
const DEFAULT_TELEMETRY_ROTATION_MAX_BYTES = 10 * 1024 * 1024;

// ============================================================================
// Multi-project stream routing (field defect 2026-12-03: telemetry misfiling)
// ============================================================================
//
// A single plugin process (opencode serve --service) hosts sessions for
// MULTIPLE project roots. The pre-fix module state held exactly ONE live
// telemetry stream: every `initTelemetry(root)` re-home captured the stream
// for the newest root, and every `emit()` — from ANY project — appended to
// that last-homed project's `.swarm/telemetry.jsonl`. Field evidence: a serve
// hosting sessions for the consumer project and the plugin repo wrote 4199
// consumer-origin events (evidence locks, heartbeats, delegation telemetry)
// into the PLUGIN repo's telemetry file while the consumer's own file went
// silent from the re-home moment on — and every telemetry-based field
// diagnosis for the silenced project returned false negatives.
//
// Fix: one stream PER project root (bounded), plus emit-time routing.
// Resolution order: (1) an explicit `data.directory` that canonical-matches a
// known root (evidence locks and every directory-aware emitter carry it);
// (2) `data.sessionId` via the bounded session→root registry populated at the
// session-seeding choke point (`ensureAgentSession`); (3) the default entry
// (last-initialized root) — preserving single-project behavior byte-for-byte.
// Unresolvable events keep today's fail-open semantics.

/** Live per-root telemetry stream state. */
type TelemetryProjectStreamEntry = {
	/** The project directory as given to initTelemetry (path joins use it). */
	root: string;
	/** canonicalRootKey(root) — the map key; memoized, no per-emit fs cost. */
	canonicalKey: string;
	stream: ReturnType<typeof createWriteStream> | null;
	disabled: boolean;
	emitCount: number;
	/** Live plugin instance tokens owning this stream (ref-counted close). */
	owners: Set<string>;
};

/**
 * Bounded per-process map of canonical root key → live stream entry
 * (invariant 8: bounded with explicit FIFO eviction, never evicting the
 * default entry). A serve realistically hosts a handful of project roots;
 * the cap keeps descriptor usage bounded even under pathological churn.
 */
const _projectStreams = new Map<string, TelemetryProjectStreamEntry>();
const MAX_TELEMETRY_PROJECT_STREAMS = 8;

/** The last-initialized root's entry — the routing fallback. */
let _defaultEntry: TelemetryProjectStreamEntry | null = null;

/**
 * Bounded sessionId → canonical root key registry (invariant 8: FIFO with
 * re-note refresh). Populated via noteTelemetrySessionProject from the
 * session-seeding choke point so session-bound events (heartbeats,
 * delegation telemetry, gate events) route to the owning project's file.
 */
const _sessionProjectRoots = new Map<string, string>();
const MAX_TELEMETRY_SESSION_ROOTS = 512;

/**
 * Record that `sessionId` belongs to the project at `root` so its
 * session-bound telemetry events route to that root's stream. Cold path
 * (seeding); the canonical key is computed once here, never per emit.
 */
export function noteTelemetrySessionProject(
	sessionId: string,
	root: string,
): void {
	if (typeof sessionId !== 'string' || sessionId.length === 0) return;
	if (typeof root !== 'string' || root.length === 0) return;
	let key: string;
	try {
		key = canonicalRootKey(root);
	} catch {
		return; // unresolvable root (e.g. vanished path) — fail open
	}
	// Re-note refreshes FIFO position so long-lived sessions survive churn.
	_sessionProjectRoots.delete(sessionId);
	_sessionProjectRoots.set(sessionId, key);
	while (_sessionProjectRoots.size > MAX_TELEMETRY_SESSION_ROOTS) {
		const oldest = _sessionProjectRoots.keys().next().value;
		if (oldest === undefined) break;
		_sessionProjectRoots.delete(oldest);
	}
}

/**
 * Roots whose last owner released them (bounded FIFO). Late events tagged
 * with one are dropped instead of falling back to another project's stream.
 */
const _closedRoots = new Set<string>();
const MAX_TELEMETRY_CLOSED_ROOTS = 64;

/**
 * Roots that are still owned but lost their stream to the cap (bounded FIFO).
 * Their events skip the file write and still reach listeners.
 */
const _evictedRoots = new Map<string, Set<string>>();

/** Routing result for an evicted root: no file, listeners only. */
const DETACHED_ENTRY: TelemetryProjectStreamEntry = {
	root: '',
	canonicalKey: '',
	stream: null,
	disabled: false,
	emitCount: 0,
	owners: new Set(),
};

function trimOldest(map: Set<string> | Map<string, Set<string>>): void {
	while (map.size > MAX_TELEMETRY_CLOSED_ROOTS) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

function markRootClosed(key: string): void {
	_closedRoots.add(key);
	trimOldest(_closedRoots);
}

/** Sync the legacy module vars with the default entry's current state. */
function syncDefaultVars(entry: TelemetryProjectStreamEntry | null): void {
	_defaultEntry = entry;
	if (entry === null) {
		_writeStream = null;
		_projectDirectory = null;
		_disabled = false;
		return;
	}
	_writeStream = entry.stream;
	_projectDirectory = entry.root;
	_disabled = entry.disabled;
}

/**
 * Resolve the stream entry an emit must land on. Directory routing first,
 * then session routing, then the default entry. Returns null when nothing
 * is initialized (today's drop semantics).
 */
function resolveStreamEntry(
	data: Record<string, unknown>,
): TelemetryProjectStreamEntry | null {
	const directory = data.directory;
	if (typeof directory === 'string' && directory.length > 0) {
		let key: string;
		try {
			key = canonicalRootKey(directory);
		} catch {
			key = '';
		}
		if (key !== '') {
			const byDirectory = _projectStreams.get(key);
			if (byDirectory) return byDirectory;
			if (_closedRoots.has(key)) return null;
			if (_evictedRoots.has(key)) return DETACHED_ENTRY;
		}
	}
	const sessionId = data.sessionId;
	if (typeof sessionId === 'string' && sessionId.length > 0) {
		const rootKey = _sessionProjectRoots.get(sessionId);
		if (rootKey) {
			const bySession = _projectStreams.get(rootKey);
			if (bySession) return bySession;
			if (_closedRoots.has(rootKey)) return null;
			if (_evictedRoots.has(rootKey)) return DETACHED_ENTRY;
		}
	}
	return _defaultEntry;
}

/**
 * End and drop streams past the cap, oldest first and never the default.
 * Ownerless streams go first; an owned one goes only when no other candidate
 * exists, because the host is not guaranteed to call dispose.
 */
function evictOverflowProjectStreams(): void {
	while (_projectStreams.size > MAX_TELEMETRY_PROJECT_STREAMS) {
		let evicted: TelemetryProjectStreamEntry | undefined;
		for (const entry of _projectStreams.values()) {
			if (entry === _defaultEntry) continue;
			if (entry.owners.size === 0) {
				evicted = entry;
				break;
			}
			evicted ??= entry;
		}
		if (evicted === undefined) break;
		_projectStreams.delete(evicted.canonicalKey);
		// An owned root lost its stream to the cap: keep its later events out
		// of other projects' files, and remember who may still release it.
		if (evicted.owners.size > 0) {
			_evictedRoots.set(evicted.canonicalKey, evicted.owners);
			trimOldest(_evictedRoots);
		}
		try {
			evicted.stream?.end();
		} catch {
			// best-effort close
		}
	}
}

/** @internal - For testing only */
export function resetTelemetryForTesting(): void {
	_disabled = false;
	_projectDirectory = null;
	_listeners.length = 0;
	resetHeartbeatTrackingForTesting();
	if (_writeStream !== null) {
		_writeStream.end();
		_writeStream = null;
	}
	for (const entry of _projectStreams.values()) {
		try {
			entry.stream?.end();
		} catch {
			// best-effort close
		}
	}
	_projectStreams.clear();
	_sessionProjectRoots.clear();
	_closedRoots.clear();
	_evictedRoots.clear();
	_defaultEntry = null;
}

/**
 * Release a plugin instance's ownership of `projectDirectory`'s telemetry
 * stream and end the underlying WriteStream once no live owner remains. A token
 * that does not own the stream releases nothing.
 *
 * If the closed entry held `_defaultEntry`, the most recently inserted
 * remaining entry (or `null`) becomes the new default. Later events tagged with
 * the closed root (by directory or session) are dropped until it is
 * initialized again.
 */
export function closeTelemetryForDirectory(
	projectDirectory: string,
	ownerToken: string,
): void {
	if (isBlankDirectory(projectDirectory)) {
		return;
	}
	let key: string;
	try {
		key = canonicalRootKey(projectDirectory);
	} catch {
		return;
	}
	const entry = _projectStreams.get(key);
	if (entry === undefined) {
		const owners = _evictedRoots.get(key);
		if (owners?.delete(ownerToken) && owners.size === 0) {
			_evictedRoots.delete(key);
			markRootClosed(key);
		}
		return;
	}
	if (!entry.owners.delete(ownerToken)) {
		return;
	}
	if (entry.owners.size > 0) {
		return;
	}
	_projectStreams.delete(key);
	// Session mappings are kept (bounded) so late session events resolve to the
	// closed root and are dropped.
	markRootClosed(key);
	const stream = entry.stream;
	entry.stream = null;
	if (_defaultEntry === entry) {
		let nextDefault: TelemetryProjectStreamEntry | null = null;
		for (const candidate of _projectStreams.values()) {
			nextDefault = candidate;
		}
		syncDefaultVars(nextDefault);
	}
	if (stream !== null) {
		try {
			stream.end();
		} catch (error) {
			log(
				`[telemetry] failed to close telemetry stream on dispose (non-fatal): ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}
}

// ============================================================================
// Core Functions
// ============================================================================

/**
 * Initialize telemetry with the project directory.
 * Creates `.swarm/` if it doesn't exist and opens `telemetry.jsonl` for appending.
 * Idempotent — calling multiple times with the SAME directory has no effect
 * after the first successful call.
 *
 * Re-home (issue #2472 W9): when called with a projectDirectory DIFFERENT
 * from the latched `_projectDirectory` while a stream exists (a second
 * server() instance initializing in this process for another project root),
 * telemetry re-initializes for the new directory exactly as a fresh init
 * does — the previous behavior latched the first directory forever, so the
 * second project's `.swarm/telemetry.jsonl` was never created. A disabled
 * telemetry state stays disabled.
 *
 * No-drop ordering + fail-open ownership retention (PR #2588, review finding
 * 6 / PRR-019): the NEW stream is created and published FIRST, and the previous
 * default is parked, not ended; a stream ends only when its last owner releases
 * it or the stream cap evicts it. The earlier
 * close-then-create order nulled `_writeStream` before the replacement
 * existed, so any emit racing the re-home was dropped by the
 * `_writeStream === null` guard, and a new-stream creation FAILURE took the
 * whole process's telemetry down (`_disabled = true`) after the old stream
 * was already gone. On creation failure the OLD stream is now retained
 * (logged non-fatally, no re-home) — events keep flowing to the previous
 * directory until a later successful init.
 *
 * ROUTING AND OWNERSHIP: each project root has its own stream. The last
 * initialized root is the default for events that carry neither a known
 * directory nor a known session. Every `ownerToken` passed for a root owns its
 * stream until released through `closeTelemetryForDirectory`. Same-directory
 * detection uses canonical project-root identity (`sameProjectRoot`), so
 * Windows case differences and symlink/junction spellings of one root do not
 * churn the stream. Past the stream cap the oldest non-default stream is ended
 * (ownerless first) and, if it had owners, its later events reach listeners but no file.
 *
 * @param projectDirectory - Absolute path to the project root (blank: no-op)
 * @param ownerToken - Plugin instance token that holds the stream open
 */
export function initTelemetry(
	projectDirectory: string,
	ownerToken?: string,
): void {
	if (_disabled || isBlankDirectory(projectDirectory)) {
		return; // #3165 B: a blank root would put .swarm/ under the cwd
	}
	if (
		_writeStream !== null &&
		_projectDirectory !== null &&
		sameProjectRoot(_projectDirectory, projectDirectory)
	) {
		if (ownerToken !== undefined && _defaultEntry !== null) {
			_defaultEntry.owners.add(ownerToken);
		}
		return;
	}
	// Multi-project routing: when this root already owns a PARKED stream
	// (another root currently holds the default slot), revive that entry as
	// the default instead of opening a duplicate descriptor. Reviving keeps
	// every other root's parked entry alive — no stream is ever ended here.
	let parked: TelemetryProjectStreamEntry | undefined;
	try {
		parked = _projectStreams.get(canonicalRootKey(projectDirectory));
	} catch {
		parked = undefined;
	}
	if (parked !== undefined) {
		if (ownerToken !== undefined) {
			parked.owners.add(ownerToken);
		}
		if (parked !== _defaultEntry) {
			syncDefaultVars(parked);
		}
		return;
	}
	try {
		const swarmDir = path.join(projectDirectory, '.swarm');

		if (!fs.existsSync(swarmDir)) {
			fs.mkdirSync(swarmDir, { recursive: true });
		}

		const telemetryPath = path.join(swarmDir, 'telemetry.jsonl');
		const stream = createWriteStream(telemetryPath, { flags: 'a' });

		const canonicalKey = canonicalRootKey(projectDirectory);
		// A root re-opened after eviction keeps the owners that never released it.
		const owners = new Set(_evictedRoots.get(canonicalKey));
		if (ownerToken !== undefined) {
			owners.add(ownerToken);
		}
		const entry: TelemetryProjectStreamEntry = {
			root: projectDirectory,
			canonicalKey,
			stream,
			disabled: false,
			emitCount: 0,
			owners,
		};

		// Guard on stream identity, per entry: a stale stream that was already
		// replaced (by rotation or re-home) or ended (by resetTelemetryForTesting)
		// must NOT clobber the currently-active stream's state when it emits a
		// late 'error' — otherwise one dead stream permanently disables telemetry
		// for the live one.
		stream.on('error', () => {
			if (entry.stream === stream) {
				entry.disabled = true;
				if (_defaultEntry === entry) {
					syncDefaultVars(entry);
				}
			}
		});

		// Publish the NEW entry BEFORE making it the default (the
		// rotateTelemetryIfNeeded / flushAndDrainTelemetry ordering): every
		// emit after the swap lands on the new project's stream — there is no
		// `_writeStream === null` window in which racing emits are dropped.
		_projectStreams.set(entry.canonicalKey, entry);
		_closedRoots.delete(entry.canonicalKey);
		_evictedRoots.delete(entry.canonicalKey);
		// The previous default is PARKED, not ended (multi-project misfiling
		// fix): its project's events keep flowing to its own file through the
		// map. Overflow past MAX_TELEMETRY_PROJECT_STREAMS ends the oldest
		// non-default entry (never the default).
		syncDefaultVars(entry);
		evictOverflowProjectStreams();
	} catch (error) {
		// Fail-open ownership retention: keep the OLD stream latched (when one
		// exists) and do NOT re-home. Logging only — a failed re-home must not
		// disable the still-working previous stream.
		log(
			`[telemetry] failed to open the new project's telemetry stream (retaining the previous stream, non-fatal): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return;
	}
}

/**
 * Emit a telemetry event.
 * Writes a JSONL line to `.swarm/telemetry.jsonl` and notifies all registered listeners.
 * Fire-and-forget — errors are silently swallowed and never propagate to the caller.
 * @param event - The event type
 * @param data - Arbitrary event payload (sessionId always required by convention)
 */
export function emit(
	event: TelemetryEvent,
	data: Record<string, unknown>,
): void {
	try {
		// Multi-project routing (telemetry misfiling fix): resolve the owning
		// project's stream entry — explicit `data.directory` first, then the
		// session→root registry, then the default (last-initialized) entry.
		// A resolved entry that is disabled or streamless drops the event:
		// the pre-routing process-wide `_disabled || _writeStream === null`
		// fail-open guard, now per project instead of per process.
		const entry = resolveStreamEntry(data);
		if (entry === null || entry.disabled) return;
		if (entry.stream === null && entry !== DETACHED_ENTRY) return;

		// Build the canonical observability event (issue #2029), then project it
		// down to the legacy JSONL line. `createObservation` performs no I/O, never
		// throws, and never clones or traverses `data` — see
		// `docs/observability-event-contract.md`.
		//
		// The written line is BYTE-IDENTICAL to the previous inline construction:
		// `toLegacyTelemetryLine` takes `timestamp` from `canonical.observedAt`
		// (stamped with the same `new Date().toISOString()`) and spreads the
		// caller's original `data` object last. Proven by
		// `tests/unit/telemetry/emit-line-parity.test.ts` against a corpus
		// deliberately regenerated at `0aa722596` (issue #2789; originally
		// captured from the unmodified tree at e50386b9).
		//
		// `JSON.stringify` still throws here for circular/BigInt payloads, before
		// the listener fan-out below — preserving the ordering asserted by
		// `src/telemetry.test.ts:137-162`.
		const canonical = _internals.createObservation(event, data);
		// Stringify exactly once; both the JSONL write and the sink's
		// line-hash path consume the same string (issue #2487 review PRR-005).
		const content = _internals.canonicalLineContent(canonical);
		const line = content + os.EOL;

		const stream = entry.stream;
		stream?.write(line, (err) => {
			// Only disable on write error if this entry still owns the stream.
			if (err && entry.stream === stream) {
				entry.disabled = true;
				if (_defaultEntry === entry) {
					syncDefaultVars(entry);
				}
			}
		});

		for (const listener of _listeners) {
			try {
				listener(event, data, canonical, content);
			} catch {
				// Listener errors must NOT propagate
			}
		}

		// Throttled rotation check — only every ROTATION_CHECK_INTERVAL emits,
		// so the hot path pays a single integer increment per call and the
		// statSync only fires occasionally. Per-entry: each project's stream
		// rotates its own file. Safe to call opportunistically: it guards on
		// size and swallows errors.
		if (stream === null) return;
		entry.emitCount++;
		if (entry.emitCount >= ROTATION_CHECK_INTERVAL) {
			entry.emitCount = 0;
			if (entry === _defaultEntry) {
				// Default entry: keep the #1273 spyable wiring — tests and the
				// close pipeline observe rotation through this indirection;
				// rotateTelemetryIfNeeded delegates to the same per-entry path.
				_internals.rotateTelemetryIfNeeded(
					DEFAULT_TELEMETRY_ROTATION_MAX_BYTES,
				);
			} else {
				rotateProjectStreamIfNeeded(
					entry,
					DEFAULT_TELEMETRY_ROTATION_MAX_BYTES,
				);
			}
		}
	} catch {
		// emit() must never throw to the caller
	}
}

/**
 * Register a listener for telemetry events.
 * Listeners receive every event that is emitted (if telemetry is not disabled).
 * Listener errors are silently swallowed — they never break execution.
 * @param callback - Function called with (event, data) on each emit
 */
export function addTelemetryListener(callback: TelemetryListener): void {
	_listeners.push(callback);
}

/**
 * Remove a previously registered telemetry listener (issue #2044).
 * Currently unused in-tree: the learning-health registry no longer attaches a
 * listener (its six store feeds call the observer directly), and the heartbeat
 * teardown splices `_listeners` inline by design. Kept as the public disposer
 * complement to `addTelemetryListener` — push-only registration with no
 * removal path was an API gap. Removing a listener that was never registered
 * is a no-op.
 */
export function removeTelemetryListener(callback: TelemetryListener): void {
	const idx = _listeners.indexOf(callback);
	if (idx >= 0) _listeners.splice(idx, 1);
}

/**
 * Rotate the DEFAULT project's telemetry file if it exceeds maxBytes.
 * Renames `telemetry.jsonl` → `telemetry.jsonl.1` and reopens a fresh stream.
 * Errors are silently swallowed.
 * @param maxBytes - Size threshold in bytes (default: 10MB)
 */
export function rotateTelemetryIfNeeded(
	maxBytes: number = DEFAULT_TELEMETRY_ROTATION_MAX_BYTES,
): void {
	if (_defaultEntry === null) {
		return;
	}
	rotateProjectStreamIfNeeded(_defaultEntry, maxBytes);
}

/**
 * Rotate one project entry's telemetry file if it exceeds maxBytes.
 * Renames that root's `telemetry.jsonl` → `telemetry.jsonl.1` and reopens a
 * fresh stream on the SAME entry (identity-guarded, default vars kept in
 * lockstep when this entry is the default). Errors are silently swallowed.
 */
function rotateProjectStreamIfNeeded(
	entry: TelemetryProjectStreamEntry,
	maxBytes: number,
): void {
	try {
		const telemetryPath = path.join(entry.root, '.swarm', 'telemetry.jsonl');

		if (!fs.existsSync(telemetryPath)) {
			return;
		}

		const stats = fs.statSync(telemetryPath);
		if (stats.size < maxBytes) {
			return;
		}

		const rotatedPath = path.join(entry.root, '.swarm', 'telemetry.jsonl.1');
		fs.renameSync(telemetryPath, rotatedPath);

		const oldStream = entry.stream;
		if (oldStream !== null) {
			// Publish the fresh stream on the entry BEFORE ending the old
			// handle (the initTelemetry / flushAndDrainTelemetry no-drop
			// ordering) — a racing emit lands on the live stream.
			const stream = createWriteStream(telemetryPath, { flags: 'a' });
			// Same per-entry identity guard as initTelemetry: the just-ended
			// old stream must not disable telemetry for this fresh
			// post-rotation stream.
			stream.on('error', () => {
				if (entry.stream === stream) {
					entry.disabled = true;
					if (_defaultEntry === entry) {
						syncDefaultVars(entry);
					}
				}
			});
			entry.stream = stream;
			if (_defaultEntry === entry) {
				syncDefaultVars(entry);
			}
			oldStream.end();
		}
	} catch {
		// Rotation errors must be silent
	}
}

/**
 * Flush any buffered telemetry records to disk and reopen the append stream.
 *
 * Why this exists (issue #2030 item 8): `/swarm close` archives
 * `telemetry.jsonl` via `fs.copyFile`, but the writer holds an open buffered
 * `WriteStream` whose in-memory buffer is not reflected in the on-disk file
 * until the OS accepts the bytes. Archiving without flushing silently loses the
 * tail records of the session.
 *
 * Ordering (race fix, swarm-pr-review F-003): the replacement stream is created
 * and assigned to `_writeStream` BEFORE `end()` is called on the old handle, so
 * a concurrent `emit()` that races across the await lands on the live stream.
 * The old handle's write callback would otherwise fire
 * `ERR_STREAM_WRITE_AFTER_END`, latch `_disabled = true`, and kill telemetry for
 * every subsequent session until restart (server-scoped plugin process). This
 * mirrors the already-safe `rotateTelemetryIfNeeded` ordering.
 *
 * `WriteStream.end(cb)` invokes `cb` on the `'finish'` event — AFTER the buffer
 * has been drained to the OS — so awaiting that callback is the documented way
 * to guarantee the on-disk file contains every emitted record up to this point.
 *
 * Fail-open: any error during reopen disables telemetry rather than throwing —
 * a flush failure must never block the close pipeline.
 */
export async function flushAndDrainTelemetry(): Promise<void> {
	const stream = _writeStream;
	if (stream === null || _projectDirectory === null) {
		return;
	}
	// Create the replacement stream and install it BEFORE ending the old one,
	// so a racing emit() lands on the live stream and the old handle fails the
	// identity guard in the emit() error handler.
	let next: ReturnType<typeof createWriteStream>;
	try {
		const telemetryPath = path.join(
			_projectDirectory,
			'.swarm',
			'telemetry.jsonl',
		);
		next = createWriteStream(telemetryPath, { flags: 'a' });
		next.on('error', () => {
			if (_writeStream === next) {
				_disabled = true;
				_writeStream = null;
			}
		});
		_writeStream = next;
		// Multi-project routing: keep the default entry's stream handle in
		// lockstep — a routed emit resolving to this entry must never write
		// into the just-ended old stream (that would latch the entry
		// disabled via ERR_STREAM_WRITE_AFTER_END).
		if (_defaultEntry !== null && _defaultEntry.stream === stream) {
			_defaultEntry.stream = next;
		}
	} catch {
		// Reopen failed — leave telemetry disabled rather than throwing.
		_disabled = true;
		_writeStream = null;
		if (_defaultEntry !== null && _defaultEntry.stream === stream) {
			_defaultEntry.disabled = true;
		}
		return;
	}
	// Now drain the old handle. Racing emits go to `next` (already installed).
	await new Promise<void>((resolve) => {
		stream.end(() => resolve());
	});
}

// ============================================================================
// Telemetry Convenience Object
// ============================================================================
export const telemetry = {
	sessionStarted(sessionId: string, agentName: string): void {
		_internals.emit('session_started', { sessionId, agentName });
	},

	sessionEnded(sessionId: string, reason: string): void {
		_internals.emit('session_ended', { sessionId, reason });
	},

	agentActivated(sessionId: string, agentName: string, oldName?: string): void {
		_internals.emit('agent_activated', { sessionId, agentName, oldName });
	},

	delegationBegin(sessionId: string, agentName: string, taskId: string): void {
		_internals.emit('delegation_begin', { sessionId, agentName, taskId });
	},

	delegationEnd(
		sessionId: string,
		agentName: string,
		taskId: string,
		result: string,
		costFields?: Partial<DelegationCostFields>,
	): void {
		_internals.emit('delegation_end', {
			sessionId,
			agentName,
			taskId,
			result,
			...costFields,
			// #2789: null-preserving unknown semantics — an axis the producer did
			// not hold is emitted as null (like cost_usd below), never fabricated
			// as 0. Placing these defaults AFTER the spread also means a caller
			// passing an explicitly-undefined axis still normalizes to null
			// instead of leaking an absent key onto the wire.
			tokens_input: costFields?.tokens_input ?? null,
			tokens_output: costFields?.tokens_output ?? null,
			tokens_reasoning: costFields?.tokens_reasoning ?? null,
			tokens_cache: costFields?.tokens_cache ?? null,
			cost_usd: costFields?.cost_usd ?? null,
			cost_source: costFields?.cost_source ?? 'unavailable',
			model: costFields?.model,
			gate: costFields?.gate,
			retry_index: costFields?.retry_index,
		});
	},

	/**
	 * Issue #2511: bounded, content-free signal that an advisory delegation
	 * store read stayed uncertain after its one bounded retry. Payload is
	 * redaction-by-omission: no paths, no raw reason text, no session content.
	 */
	delegationReadUncertain(event: {
		attempt: number;
		reasonCode: string;
		source: string;
	}): void {
		_internals.emit('delegation_read_uncertain', {
			attempt: event.attempt,
			reasonCode: event.reasonCode.slice(0, 64),
			source: event.source,
		});
	},

	taskStateChanged(
		sessionId: string,
		taskId: string,
		newState: string,
		oldState?: string,
	): void {
		_internals.emit('task_state_changed', {
			sessionId,
			taskId,
			newState,
			oldState,
		});
	},

	gatePassed(sessionId: string, gate: string, taskId: string): void {
		_internals.emit('gate_passed', { sessionId, gate, taskId });
	},

	gateParseError(taskId: string, error: Error): void {
		_internals.emit('gate_parse_error', {
			taskId,
			errorName: error.name,
			errorMessage: error.message.slice(0, 200),
		});
	},

	gateFailed(
		sessionId: string,
		gate: string,
		taskId: string,
		reason: string,
	): void {
		_internals.emit('gate_failed', { sessionId, gate, taskId, reason });
	},

	reviewerGateDecision(
		sessionId: string,
		taskId: string,
		blocked: boolean,
		reasonCode: ReviewerGateReasonCode,
		evidenceKind: ReviewerGateEvidenceKind,
	): void {
		_internals.emit('reviewer_gate_decision', {
			sessionId,
			gate: 'qa_gate',
			taskId,
			blocked,
			allowed: !blocked,
			reasonCode,
			evidenceKind,
		});
	},

	phaseChanged(sessionId: string, oldPhase: number, newPhase: number): void {
		_internals.emit('phase_changed', { sessionId, oldPhase, newPhase });
	},

	budgetUpdated(sessionId: string, budgetPct: number, agentName: string): void {
		_internals.emit('budget_updated', { sessionId, budgetPct, agentName });
	},

	contextPruned(data: {
		sessionId: string;
		agentName: string;
		trigger: 'agent_switch' | 'critical_threshold';
		usageSource: 'provider' | 'estimated';
		beforeTokens: number;
		afterTokens: number;
		modelLimit: number;
		maskedMessages: number;
		maskedToolParts: number;
		maskedTokensFreed: number;
		prunedMessages: number;
		prunedTextParts: number;
		prunedToolParts: number;
		prunedTokensFreed: number;
	}): void {
		_internals.emit('context_pruned', data);
	},

	modelFallback(
		sessionId: string,
		agentName: string,
		fromModel: string,
		toModel: string,
		reason: string,
	): void {
		_internals.emit('model_fallback', {
			sessionId,
			agentName,
			fromModel,
			toModel,
			reason,
		});
	},

	/**
	 * Issue #2271 bug 4 — preflight confirmed a configured model id does not
	 * resolve against the provider catalog. Emitted once per detected model.
	 */
	modelUnresolved(agentName: string, model: string, detail: string): void {
		_internals.emit('model_unresolved', {
			sessionId: 'preflight',
			agentName,
			model,
			detail,
		});
	},

	hardLimitHit(
		sessionId: string,
		agentName: string,
		limitType: string,
		value: number,
	): void {
		_internals.emit('hard_limit_hit', {
			sessionId,
			agentName,
			limitType,
			value,
		});
	},

	revisionLimitHit(sessionId: string, agentName: string): void {
		_internals.emit('revision_limit_hit', { sessionId, agentName });
	},

	loopDetected(sessionId: string, agentName: string, loopType: string): void {
		_internals.emit('loop_detected', { sessionId, agentName, loopType });
	},

	/**
	 * Issue #2063 B2 — stage 2 of the no-op ladder fired: the session has made
	 * `count` consecutive tool calls with no file write and no subagent dispatch,
	 * at or beyond 2× `no_op_warning_threshold`.
	 */
	noOpStrongWarning(
		sessionId: string,
		agentName: string,
		count: number,
		threshold: number,
	): void {
		_internals.emit('no_op_strong_warning', {
			sessionId,
			agentName,
			count,
			threshold,
		});
	},

	/**
	 * Issue #2063 B1 — a fail-closed `tool.execute.before` denial streak reached
	 * the hard rung: `count` consecutive denials with the same classification
	 * (`code`) for the same tool in the same session. Emitted from
	 * `src/hooks/gate-denial-tracker.ts` at every denial at or past the rung, so
	 * the ledger shows how long the model kept retrying after being told to stop.
	 */
	gateDenialLoop(
		sessionId: string,
		tool: string,
		code: string,
		count: number,
	): void {
		_internals.emit('gate_denial_loop', { sessionId, tool, code, count });
	},

	/**
	 * Issue #2063 B5 — advisory rung of the execution-stall ladder. Emitted from
	 * `src/hooks/guardrails/execution-stall.ts` once per non-progress streak, so
	 * a warning with no matching `execution_stall_denied` means the agent
	 * recovered on its own.
	 */
	executionStallWarning(
		sessionId: string,
		count: number,
		threshold: number,
	): void {
		_internals.emit('execution_stall_warning', {
			sessionId,
			count,
			threshold,
		});
	},

	/**
	 * Issue #2063 B5 — hard rung of the execution-stall ladder. `tool` is the
	 * normalized name of the denied non-productive tool.
	 */
	executionStallDenied(
		sessionId: string,
		tool: string,
		count: number,
		threshold: number,
	): void {
		_internals.emit('execution_stall_denied', {
			sessionId,
			tool,
			count,
			threshold,
		});
	},

	/**
	 * Issue #2063 B4 — a call targeting the installed plugin package was denied.
	 * `target` is package-root-relative (never an absolute user path).
	 */
	swarmInternalsReadDenied(
		sessionId: string,
		tool: string,
		target: string,
	): void {
		_internals.emit('swarm_internals_read_denied', {
			sessionId,
			tool,
			target,
		});
	},

	scopeViolation(
		sessionId: string,
		agentName: string,
		file: string,
		reason: string,
	): void {
		_internals.emit('scope_violation', { sessionId, agentName, file, reason });
	},

	qaSkipViolation(
		sessionId: string,
		agentName: string,
		skipCount: number,
	): void {
		_internals.emit('qa_skip_violation', { sessionId, agentName, skipCount });
	},

	heartbeat(sessionId: string): void {
		_internals.emit('heartbeat', { sessionId });
	},

	turboModeChanged(
		sessionId: string,
		enabled: boolean,
		agentName: string,
	): void {
		_internals.emit('turbo_mode_changed', { sessionId, enabled, agentName });
	},

	autoOversightEscalation(
		sessionId: string,
		reason: string,
		interactionCount: number,
		deadlockCount: number,
		phase?: number,
	): void {
		_internals.emit('auto_oversight_escalation', {
			sessionId,
			reason,
			interactionCount,
			deadlockCount,
			phase,
		});
	},

	environmentDetected(
		sessionId: string,
		hostOS: string,
		shellFamily: string,
		executionMode: string,
	): void {
		_internals.emit('environment_detected', {
			sessionId,
			hostOS,
			shellFamily,
			executionMode,
		});
	},

	prmPatternDetected(
		sessionId: string,
		pattern: string,
		severity: string,
		category: string,
		stepRange: [number, number],
	): void {
		_internals.emit('prm_pattern_detected', {
			sessionId,
			pattern,
			severity,
			category,
			stepRange,
		});
	},

	prmCourseCorrectionInjected(
		sessionId: string,
		pattern: string,
		level: number,
	): void {
		_internals.emit('prm_course_correction_injected', {
			sessionId,
			pattern,
			level,
		});
	},

	prmEscalationTriggered(
		sessionId: string,
		pattern: string,
		level: number,
		occurrenceCount: number,
	): void {
		_internals.emit('prm_escalation_triggered', {
			sessionId,
			pattern,
			level,
			occurrenceCount,
		});
	},

	prmHardStop(
		sessionId: string,
		pattern: string,
		level: number,
		occurrenceCount: number,
	): void {
		_internals.emit('prm_hard_stop', {
			sessionId,
			pattern,
			level,
			occurrenceCount,
		});
	},

	/**
	 * Issue #2678 — a PRM hard-stop EPISODE reached its bounded TERMINAL/handoff
	 * state. Fired exactly once per terminal transition by the escalation
	 * tracker. Distinct from `prm_hard_stop` (the TRIGGER, once per
	 * false-to-true transition) and `prm_hard_stop_delivered` (the DELIVERY,
	 * emitted by the guardrails deny consumer): the three counters are
	 * noninterchangeable.
	 */
	prmHardStopTerminal(
		sessionId: string,
		pattern: string,
		level: number,
		occurrenceCount: number,
	): void {
		// Literal (not the PRM_HARD_STOP_TERMINAL_EVENT const) because the
		// event-contract gate greps this line for the kind; equality between
		// the literal and the const is pinned by issue-2678-bounded-episode.test.ts.
		_internals.emit('prm_hard_stop_terminal', {
			sessionId,
			pattern,
			level,
			occurrenceCount,
		});
	},

	/**
	 * Close/archive structured result (issue #2030). This single event is the
	 * shared source of truth for both the user-facing close summary prose and
	 * the telemetry stream, so the two cannot disagree. Carries per-artifact
	 * structured fields plus aggregate `archive_valid`/`archive_empty` health
	 * facts. Row counts are counts ONLY — no row content is ever emitted (issue
	 * item 4/9), enabling PR 16 to alarm and PR 20 to report without leaking
	 * data.
	 */
	closeArchiveResult(data: {
		archive_valid: boolean;
		archive_empty: boolean;
		file_count: number;
		bundle: string;
		artifacts: Array<{
			artifact: string;
			requiredness: string;
			attempt: string;
			validation: string;
			source_disposition: string;
			method: string;
			reason_code: string;
			row_counts?: {
				schema_migrations_max_version: number | null;
				project_constraints: number;
				qa_gate_profile: number;
			};
		}>;
	}): void {
		_internals.emit('close_archive_result', data);
	},

	/**
	 * Atomic-write residue health (issue #2035). Emitted after a residue
	 * quarantine run (close clean stage / doctor flag). Bounded payload:
	 * counts, one bounded age figure, total bytes, and per-grammar counts
	 * keyed by the frozen registry ids — never file names, paths, or content,
	 * enabling later reporting (PR 16/19) without leaking workspace layout.
	 */
	residueHealth(data: {
		trigger: string;
		scanned: number;
		matched: number;
		eligible: number;
		ambiguous: number;
		quarantined: number;
		preserved: number;
		total_bytes: number;
		oldest_age_ms: number;
		grammar_counts: Record<string, number>;
	}): void {
		_internals.emit('residue_health', data);
	},

	/**
	 * Context-map telemetry storage health (issue #2037). Emitted after a
	 * compaction or close cut for the bounded `.swarm/context-telemetry.jsonl`
	 * store. Bounded payload: accepted/compacted/retained/dropped/corrupt
	 * counts, oldest/newest timestamps, and byte figures. Counts ONLY — no
	 * capsule/query content and no filesystem paths, matching the observability
	 * contract's no-content-in-metrics rule. Enables PR 16 to alarm and PR 20 to
	 * report without leaking workspace layout or capsule contents.
	 */
	/**
	 * Training vault health (issue #2486). Emitted on capture-stop transitions
	 * (quota/disk/consent), quarantine aggregates, and withdrawals for the
	 * consented training-content vault. Bounded payload: the pseudonymous
	 * project ref, a reason enum, and a count — no vault content, no raw
	 * paths, matching the observability contract's no-content rule.
	 */
	trainingVaultHealth(data: {
		project_ref: string;
		reason:
			| 'quota_bytes'
			| 'quota_records'
			| 'disk_floor'
			| 'consent_missing'
			| 'withdrawal_executed';
		count: number;
	}): void {
		_internals.emit('training_vault_health', data);
	},

	contextTelemetryHealth(data: {
		trigger: 'compaction' | 'close';
		accepted_count: number;
		compacted_count: number;
		retained_count: number;
		dropped_count: number;
		corrupt_count: number;
		oldest_timestamp: string | null;
		newest_timestamp: string | null;
		bytes: number;
		limit_bytes: number;
	}): void {
		_internals.emit('context_telemetry_health', data);
	},

	/**
	 * Skill-usage health (issue #2038). Emitted on compaction, migration,
	 * consumption, and pressure events for skill-usage tracking. Bounded
	 * payload: accepted/compacted/dropped/corrupt/retained counts, retry and
	 * curator figures, oldest/newest timestamps, and byte figures. Counts
	 * ONLY — no skill path, no per-skill identifier, no content, matching the
	 * observability contract's no-content-in-metrics rule. The adversarial
	 * case is thousands of distinct skill IDs, so a per-skill label would be
	 * an unbounded label set.
	 */
	skillUsageHealth(data: {
		trigger: 'compaction' | 'migration' | 'consumption' | 'pressure';
		accepted: number;
		compacted: number;
		dropped: number;
		skills_dropped: number;
		corrupt: number;
		pending_retained: number;
		uncertain_retained: number;
		uncertain_expired: number;
		pending_evicted: number;
		no_source_knowledge: number;
		no_matching_knowledge: number;
		bump_retry: number;
		bump_unrecoverable: number;
		bump_applied_zero: number;
		pressure: number;
		curator_skipped: number;
		bytes: number;
		limit_bytes: number;
		oldest_timestamp: string | null;
		newest_timestamp: string | null;
		coverage: boolean;
	}): void {
		_internals.emit('skill_usage_health', data);
	},

	/**
	 * Core event store health (issue #2039): emitted on compaction and close
	 * for the bounded `.swarm/events.jsonl` store. Counts ONLY — no event
	 * content and no filesystem paths, matching the observability contract's
	 * no-content-in-metrics rule. `authority_index_count` /
	 * `authority_evicted_count` disclose the authoritative partition's size
	 * and FIFO-eviction total (eviction is the only reachable
	 * absent-after-compaction case for authority lookups).
	 */
	coreEventsHealth(data: {
		trigger: 'compaction' | 'close';
		accepted_count: number;
		compacted_count: number;
		retained_count: number;
		dropped_count: number;
		corrupt_count: number;
		authority_index_count: number;
		authority_evicted_count: number;
		oldest_timestamp: string | null;
		newest_timestamp: string | null;
		bytes: number;
		limit_bytes: number;
	}): void {
		_internals.emit('core_events_health', data);
	},

	/**
	 * Shell-audit store health (issue #2040): emitted on compaction and close
	 * for the bounded `.swarm/session/shell-audit.jsonl` security-audit
	 * store. Counts ONLY — no command content, no filesystem paths, no agent
	 * or session identifiers, matching the observability contract's
	 * no-content-in-metrics rule (issue #2040 requirement 5). `dropped_count`
	 * discloses allowed-class decisions folded by the age ceiling;
	 * `compacted_count` budget folds (byte/count caps).
	 */
	shellAuditHealth(data: {
		trigger: 'compaction' | 'close';
		accepted_count: number;
		compacted_count: number;
		retained_count: number;
		dropped_count: number;
		corrupt_count: number;
		oldest_timestamp: string | null;
		newest_timestamp: string | null;
		bytes: number;
		limit_bytes: number;
	}): void {
		_internals.emit('shell_audit_health', data);
	},

	/**
	 * PRM session-trajectory store health (issue #2041): emitted on
	 * compaction, cleanup sweeps, and (cooldown-bounded) lock-skipped appends
	 * for the bounded `.swarm/trajectories/` store. Counts ONLY — no session
	 * identifiers, no filesystem paths, no trajectory content — matching the
	 * observability contract's no-content-in-metrics rule.
	 * `dropped_count` discloses entries folded by compaction (line budget or
	 * the sovereign byte ceiling) and files removed by cleanup; `skipped_lock_count`
	 * discloses appends skipped because the per-file cross-process lock stayed
	 * busy (best-effort store: telemetry loss is preferred over corruption).
	 */
	trajectoryHealth(data: {
		trigger: 'compaction' | 'cleanup' | 'append_skip';
		retained_count: number;
		dropped_count: number;
		corrupt_count: number;
		skipped_lock_count: number;
		bytes: number;
		limit_bytes: number;
	}): void {
		_internals.emit('trajectory_health', data);
	},

	/**
	 * PR-monitor subscription store health (issue #2042): emitted on terminal
	 * compaction, legacy migration completion, legacy archive, and
	 * foreign/corrupt checkpoint recovery for the bounded `.swarm/pr-monitor/`
	 * checkpoint store. Counts ONLY — no correlationIds, no filesystem paths,
	 * no repo identities — matching the observability contract's
	 * no-content-in-metrics rule. `corrupt_count` discloses legacy lines
	 * skipped by the bounded fold; `dropped_audit_count` discloses audit-tail
	 * transitions dropped by the high/low-water rewrite.
	 */
	prSubscriptionHealth(data: {
		trigger:
			| 'compact'
			| 'migrate-complete'
			| 'archive'
			| 'foreign-rebind'
			| 'corrupt-quarantine';
		active_count: number;
		terminal_count: number;
		compactions: number;
		corrupt_count: number;
		dropped_audit_count: number;
		recovery_resets: number;
		checkpoint_bytes: number;
		limit_bytes: number;
	}): void {
		_internals.emit('pr_subscription_health', data);
	},

	/**
	 * Learning/operations health alarm transition (issue #2044): emitted by the
	 * learning-health registry (`src/observability/learning-health.ts`) when an
	 * alarm family raises, re-emits past its cooldown (`sustained`), or
	 * recovers. Payload is counts, closed-vocabulary enums (`alarm` from the
	 * eight-family closed set, `transition`, `severity`, `scope_class`),
	 * millisecond timestamps, model/provider identity, and 16-hex salted
	 * `session_ref` values — no raw session IDs, paths, queries, prompts, or
	 * content — matching the observability contract's no-content rule. Live
	 * readers: the `/swarm status` Learning Health section and the
	 * `/swarm diagnose` learning-health check.
	 */
	learningHealthAlarm(data: {
		alarm: string;
		transition: 'raised' | 'sustained' | 'recovered';
		severity: 'warning' | 'critical';
		scope_class: 'session' | 'identity' | 'project';
		session_ref?: string;
		model?: string;
		provider?: string;
		window_ms: number;
		coverage_facts: number;
		raise_facts: number;
		age_ms: number;
		limit_source?: string;
		denominator_fallback?: boolean;
		pressure_pct?: number;
		band?: string;
		share_pct?: number;
		field_count?: number;
		non_field_count?: number;
		store?: string;
		dropped?: number;
		corrupt?: number;
		retained?: number;
		accepted?: number;
		gap_type?: 'membership_to_terminal' | 'terminal_to_application';
		role?: string;
		phase?: number;
		reason?: string;
	}): void {
		_internals.emit('learning_health_alarm', data);
	},

	/**
	 * Issue #2063 C2 — the PRM hard-stop DENIAL was actually delivered to the
	 * agent (thrown by the guardrails `toolBefore` consumer). `prm_hard_stop`
	 * above records the TRIGGER and is emitted solely by
	 * `src/prm/escalation.ts`; a trigger without a matching delivery means the
	 * containment armed but never reached the model.
	 */
	prmHardStopDelivered(
		sessionId: string,
		pattern: string,
		level: number,
		occurrenceCount: number,
	): void {
		_internals.emit('prm_hard_stop_delivered', {
			sessionId,
			pattern,
			level,
			occurrenceCount,
		});
	},

	retrievalRouted(
		sessionId: string,
		data: {
			mode: 'graph' | 'lexical' | 'semantic' | 'security' | 'test' | 'hybrid';
			graph_hit: boolean;
			fallback_reason: string | null;
			token_budget_requested: number;
			token_budget_used: number;
			omitted_context_count: number;
		},
	): void {
		_internals.emit('retrieval_routed', { sessionId, ...data });
	},

	/**
	 * Issue #2794 — plan-recovery supersession count, emitted exactly once per
	 * snapshot-coordination initialization attempt that settles superseded
	 * (settlement chokepoint in src/session/snapshot-coordination-init.ts).
	 * Counts ONLY — a within-process cumulative `count` and the closed
	 * two-value `trigger` vocabulary (`plan_recovery` = the typed
	 * PlanRecoverySupersededError path; `coordination_fence` = any
	 * generation-fence outcome) — no paths, no session or project identity,
	 * matching the observability contract's no-content-in-metrics rule.
	 */
	planRecoverySuperseded(data: {
		count: number;
		trigger: 'plan_recovery' | 'coordination_fence';
	}): void {
		_internals.emit('plan_recovery_superseded', data);
	},
};

/**
 * Test-only dependency-injection seam. Production code calls
 * `_internals.telemetry` and `_internals.emit` so tests can replace the
 * underlying implementations without using `mock.module` — `mock.module` from
 * `bun:test` leaks across files in Bun's shared test-runner process, which
 * would corrupt unrelated test suites. Mutating this local object is
 * file-scoped and trivially restorable via `afterEach`.
 */
export const _internals: {
	telemetry: typeof telemetry;
	emit: typeof emit;
	rotateTelemetryIfNeeded: typeof rotateTelemetryIfNeeded;
	flushAndDrainTelemetry: typeof flushAndDrainTelemetry;
	heartbeatListenerCount: () => number;
	listenerCount: () => number;
	streamForRoot: (root: string) => ReturnType<typeof createWriteStream> | null;
	createObservation: typeof createObservation;
	toLegacyTelemetryLine: typeof toLegacyTelemetryLine;
	canonicalLineContent: typeof canonicalLineContent;
} = {
	telemetry,
	emit,
	rotateTelemetryIfNeeded,
	flushAndDrainTelemetry,
	heartbeatListenerCount: () => (_heartbeatListener !== null ? 1 : 0),
	listenerCount: () => _listeners.length,
	streamForRoot: (root) =>
		_projectStreams.get(canonicalRootKey(root))?.stream ?? null,
	createObservation,
	toLegacyTelemetryLine,
	canonicalLineContent,
};
