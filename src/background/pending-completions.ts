/**
 * Durable parking for native-subagent completions whose live application can
 * be lost (issue #4094 + the 2026-12-08 field variant, task 3.10 Teil-2b).
 *
 * The live application path is one-shot: the v2 event pump maps and awaits
 * each completion event exactly once with no retry, and the completion
 * observer drops a completion whose pending delegation row does not exist
 * yet (drop point A), whose child is not yet registered as verified (drop
 * point B — the mapping returns undefined before the observer ever runs), or
 * whose in-flight claim fails once (field variant C: a row existed and the
 * child was verified, yet the row stayed `pending` with no terminal result,
 * no closeout, and no advisory while the settlement WAL stayed DISPATCHED
 * until a human ran `/swarm recover --force`).
 *
 * This module parks the completion envelope durably BEFORE any of those drop
 * points can lose it, and a maintenance-phase reconcile applies every parked
 * envelope to its row. A pass that overlaps an in-flight reconcile for the
 * same project joins it and never re-applies or re-audits that pass's
 * entries. Outside a join — across processes, after a pass presumed hung, or
 * when removing an applied entry fails so a later pass retires it as
 * `applied-elsewhere` — the same completion can be applied or audited again,
 * but claimTerminalResult admits a single terminal per row, so the closeout
 * still lands exactly once:
 *
 *  - capture is idempotent (first write wins), capacity-bounded, and written
 *    atomically (same-directory temp + rename); a refused capture is audited
 *    as `capture-refused` with a static reason;
 *  - application goes through the SAME completion-observer pipeline as a live
 *    event (claim + settlement landing + closeout + advisory), so the
 *    observer's identity checks re-validate child and parent against the
 *    durable row — a fabricated or foreign notice has no matching row and is
 *    discarded with an audit event, never applied;
 *  - a parked envelope with no row expires after a bounded window (the
 *    dispatch after-hook writes the row within seconds of the running
 *    report; anything older never materialized);
 *  - an unreadable row store is NOT evidence of anything: the entry is
 *    retained unconsumed and no attempt is counted (the #2511 precedent);
 *  - repeated application failures against a still-live row are counted up
 *    to a bound and audited ONCE as `exhausted`, but the entry is RETAINED —
 *    it is the only replay copy — until the row terminalizes (retired as
 *    `applied-elsewhere` / `superseded`) or a later pass applies it;
 *  - while a live (non-exhausted, recent) entry waits, the automatic stale
 *    sweep skips its row (hasLiveParkedCompletionSync), so a maintenance
 *    point that sweeps without reconciling cannot burn the real result; a
 *    row carrying a synthetic stale terminal (the sweep or an idle/liveness
 *    flip) retires the entry as `superseded`, while a row carrying a real
 *    terminal — even one later flipped to `stale` post-claim — retires it as
 *    `applied-elsewhere`;
 *  - an unparseable or schema-invalid entry file can never be applied; it is
 *    reaped (unlinked under the module lock and audited as
 *    `corrupt-discarded`) so it cannot hold a capacity slot or block a re-park;
 *  - only when the store is FULL, an entry parked more than 24 h away from
 *    the capture instant is reaped and audited as `stale-reaped` (#4199), so
 *    a wave of never-reconciled entries cannot refuse every later capture.
 *
 * Lock-ordering: entries are mutated only under the pending-completions
 * directory lock, and NEVER while the delegations store lock or any observer
 * claim lock is held by this code path (the reconcile releases before it
 * calls the injected `applyCompletion`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { appendCoreEventSync } from '../events/core-events.js';
import {
	EvidenceLockTimeoutError,
	withEvidenceLock,
} from '../evidence/lock.js';
import { validateSwarmPath } from '../hooks/utils.js';
import { atomicWriteSwarmFile } from '../utils/atomic-write.js';
import {
	canonicalRootKey,
	canonicalRootKeyFresh,
} from '../utils/canonical-root.js';
import * as logger from '../utils/logger.js';
import { getNativeCompletionProviderError } from './native-completion-provenance.js';

const SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{1,252}$/;

/** Mirrors the v2 mapping's own bound on the notice text. */
const MAX_PENDING_COMPLETION_TEXT_CHARS = 131_072;
/** Bounded reason for the attempts ledger (same cap class as lastReason). */
const MAX_PENDING_COMPLETION_REASON_CHARS = 256;
/** Capacity bound: parked envelopes are rare (one per dropped completion). */
const MAX_PENDING_COMPLETIONS = 64;
/** Hard bound on entry files read per scan (capacity keeps it ≤64 normally). */
const MAX_PENDING_COMPLETION_SCAN = 256;
/** Attempts bound before the one-shot `exhausted` audit (F-002 precedent). */
const MAX_PENDING_COMPLETION_ATTEMPTS = 5;
/**
 * A completion parked with no delegation row is only useful while the row can
 * still appear (the dispatch after-hook writes it within seconds). The sweep
 * horizon is 30 minutes; this window is deliberately far below it so the
 * reconcile heals long before the stale sweep would burn the row.
 */
const PENDING_COMPLETION_NO_ROW_TTL_MS = 15 * 60_000;
/**
 * Capacity-pressure retention cap for a parked entry file (#4199). Only when
 * the store is FULL, an entry parked longer ago than this (either direction:
 * a future-dated `receivedAt` from clock skew counts by its absolute
 * distance, like the sweep probe) is reaped as `stale-reaped`. Rationale: at
 * this age the entry no longer exempts its row from the automatic delegation
 * stale sweep (PENDING_COMPLETION_SWEEP_EXEMPTION_MAX_AGE_MS, same 24 h), and
 * an entry the reconcile has not applied in a day is far more likely dead
 * weight (its row store uncertain for a day, or no reconcile running at all)
 * than a pending replay. This is a deliberate trade-off, not a proof: the
 * entry may still be the only replay copy for a row that is technically
 * live, but keeping it would refuse every NEWER completion with `capacity`
 * instead — 2026-12-15 field incident: 64 entries from one subagent wave
 * held every slot for days. Entries are never reaped by age below capacity,
 * and attempt-exhausted entries are retained like any other (the reconcile
 * still re-applies them while their row is live).
 */
const PENDING_COMPLETION_MAX_ENTRY_AGE_MS = 24 * 60 * 60_000;
/**
 * The capture runs inline in the serial v2 event pump, so it must never wait
 * out the evidence lock's 60 s default behind a wedged holder; the lock's
 * critical sections here are short, so a 2 s bound only refuses (audited)
 * under real contention.
 */
const PENDING_COMPLETION_CAPTURE_LOCK_TIMEOUT_MS = 2_000;

/**
 * An overlapping reconcile joins an in-flight pass only while that pass is
 * younger than this bound. An older in-flight pass is presumed hung (e.g. an
 * apply callback that never settles) and a fresh pass runs instead, so one
 * hung pass can never wedge every later reconcile for the root until restart.
 */
const PENDING_COMPLETION_MAX_INFLIGHT_JOIN_MS = 5 * 60_000;

/**
 * How long a live (non-exhausted) parked completion exempts its row from the
 * delegation stale sweep. The reconcile normally applies it within one
 * maintenance pass; this bound only matters when no reconcile runs at all
 * (for example background subagents disabled), so a never-attempted entry
 * cannot keep its row `pending` forever.
 */
const PENDING_COMPLETION_SWEEP_EXEMPTION_MAX_AGE_MS = 24 * 60 * 60_000;
/** Largest entry file the sync sweep probe will read (schema bound + slack). */
const MAX_PENDING_COMPLETION_PROBE_BYTES = 1024 * 1024;

const PENDING_COMPLETIONS_LOCK_DIR = 'pending-completions';
const PENDING_COMPLETIONS_LOCK_AGENT = 'background';
const PENDING_COMPLETIONS_LOCK_TASK = 'background-pending-completion';

export interface PendingCompletionEntry {
	schemaVersion: 1;
	childSessionId: string;
	parentSessionId: string;
	state: 'completed' | 'error' | 'cancelled';
	/** The full rendered v1 task envelope text (replayable through the observer). */
	text: string;
	/** Native v2 host-error classification captured by the verified parser. */
	providerTransient?: boolean;
	receivedAt: number;
	source: 'pump' | 'observer';
	attempts: number;
	lastAttemptAt?: number;
	lastReason?: string;
}

export interface RecordPendingCompletionInput {
	childSessionId: string;
	parentSessionId: string;
	state: 'completed' | 'error' | 'cancelled';
	text: string;
	/** Native v2 host-error classification captured by the verified parser. */
	providerTransient?: boolean;
	source: 'pump' | 'observer';
	now?: number;
}

const PendingCompletionSchema = z.object({
	schemaVersion: z.literal(1),
	childSessionId: z.string().regex(SESSION_ID_RE),
	parentSessionId: z.string().regex(SESSION_ID_RE),
	state: z.enum(['completed', 'error', 'cancelled']),
	text: z.string().max(MAX_PENDING_COMPLETION_TEXT_CHARS),
	providerTransient: z.boolean().optional(),
	receivedAt: z.number().int().nonnegative(),
	source: z.enum(['pump', 'observer']),
	attempts: z.number().int().nonnegative(),
	lastAttemptAt: z.number().int().nonnegative().optional(),
	lastReason: z.string().max(MAX_PENDING_COMPLETION_REASON_CHARS).optional(),
});

/** Structural row view the reconcile needs (decoupled from the record type). */
export interface PendingCompletionRowView {
	status: string;
	/**
	 * Status of the row's typed terminal result, or null when it has none.
	 * `'stale'` is a SYNTHETIC liveness terminal (stale sweep, idle flip):
	 * no real completion was applied. Any other value is a real terminal,
	 * even on a row whose status was flipped to `stale` after the claim.
	 */
	terminalStatus: string | null;
}

export interface ReconcilePendingCompletionsOptions {
	/** Durable row lookup by child session id ('uncertain' = store unreadable). */
	findRow: (
		childSessionId: string,
	) => Promise<PendingCompletionRowView | null | 'uncertain'>;
	/**
	 * Apply one parked completion through the completion-observer pipeline.
	 * Resolves true only when the row now carries the terminal result.
	 * Called with NO pending-completions lock held.
	 */
	applyCompletion: (entry: PendingCompletionEntry) => Promise<boolean>;
	now?: number;
}

export interface ReconcilePendingCompletionsSummary {
	applied: number;
	appliedElsewhere: number;
	superseded: number;
	/** no-row-expired entries plus reaped corrupt entry files. */
	discarded: number;
	/** Entries kept for a later pass (row not ready, store unreadable, or apply failed). */
	retained: number;
}

/** Static capture-refusal reasons (never completion text). */
export type PendingCompletionCaptureRefusal =
	| 'invalid-session-id'
	| 'schema-invalid'
	| 'capacity'
	| 'lock-unavailable'
	| 'io-failure';

const _internals = {
	noRowTtlMs: PENDING_COMPLETION_NO_ROW_TTL_MS,
	maxAttempts: MAX_PENDING_COMPLETION_ATTEMPTS,
	maxEntries: MAX_PENDING_COMPLETIONS,
	maxEntryAgeMs: PENDING_COMPLETION_MAX_ENTRY_AGE_MS,
	maxScan: MAX_PENDING_COMPLETION_SCAN,
	captureLockTimeoutMs: PENDING_COMPLETION_CAPTURE_LOCK_TIMEOUT_MS,
	maxInFlightJoinMs: PENDING_COMPLETION_MAX_INFLIGHT_JOIN_MS,
	sweepExemptionMaxAgeMs: PENDING_COMPLETION_SWEEP_EXEMPTION_MAX_AGE_MS,
	/** Park→apply reconcile delay (communication latency bound). */
	parkReconcileDelayMs: 10_000,
	/** One bounded follow-up past the no-row TTL horizon (expiry visibility). */
	parkReconcileFollowUpMs: PENDING_COMPLETION_NO_ROW_TTL_MS + 60_000,
	maxScheduledReconciles: 32,
	/** #4331: just above the 60 s floor between two charged closeout replays. */
	settlementRetryDelayMs: 65_000,
	/** Twice the closeout replay budget, for passes that the floor skips. */
	maxSettlementRetryPasses: 10,
};

/**
 * #4121-class communication latency bound: a durably parked completion used to
 * wait for the next maintenance trigger (post-init, trusted-terminal, or the
 * v1 session-close path — which OpenCode 2.4 hosts never emit for a regular
 * session, so in the field an entry sat 41 minutes with ZERO reconcile
 * attempts while its parent idled). Scheduling a short delayed reconcile at
 * PARK time bounds the park→apply latency to ~`parkReconcileDelayMs` when the
 * row exists (the common drop-point-A race: the dispatch creates the row
 * seconds after the early capture) and gives a no-row entry its first
 * audited attempt instead of silence. One bounded follow-up at the TTL
 * horizon covers expiry; the standing maintenance triggers remain backstops.
 */
const parkedReconcileRunners = new Map<string, () => Promise<unknown>>();
/**
 * Two SEPARATE slots per root: the short park→apply timer and the single
 * bounded follow-up. A pending ~16 min follow-up must never swallow the ~10 s
 * pass a NEW park is owed (#4121 F-1). Both maps are bounded by
 * `maxScheduledReconciles` (combined) and evicted on fire, disposer, or test
 * reset.
 */
const parkedReconcileShortTimers = new Map<
	string,
	ReturnType<typeof setTimeout>
>();
const parkedReconcileFollowUpTimers = new Map<
	string,
	ReturnType<typeof setTimeout>
>();
/**
 * #4331: one timer per root that replays a coder settlement whose git call
 * timed out. A quiet session has no other maintenance trigger. `passesLeft`
 * bounds the passes since the last real attempt.
 */
const settlementRetries = new Map<string, SettlementRetry>();
interface SettlementRetry {
	timer?: ReturnType<typeof setTimeout>;
	passesLeft: number;
}
let parkedReconcileCapRefusalLogged = false;

function scheduledReconcileCount(): number {
	let count =
		parkedReconcileShortTimers.size + parkedReconcileFollowUpTimers.size;
	for (const retry of settlementRetries.values()) {
		if (retry.timer !== undefined) count += 1;
	}
	return count;
}

function clearParkedReconcileTimersFor(directory: string): void {
	for (const slots of [
		parkedReconcileShortTimers,
		parkedReconcileFollowUpTimers,
	]) {
		const timer = slots.get(directory);
		if (timer !== undefined) clearTimeout(timer);
		slots.delete(directory);
	}
	const retryKey = canonicalRootKey(directory);
	clearTimeout(settlementRetries.get(retryKey)?.timer);
	settlementRetries.delete(retryKey);
}

/** Register the production reconcile runner for a project root (wired by
 * src/index.ts where the parked-completion applier lives). Map-set only, no
 * I/O — safe on the init path. Returns a disposer that evicts the runner and
 * clears this root's pending timers (invariant 8); a stale disposer from a
 * replaced registration is a no-op. */
export function setParkedCompletionReconcileRunner(
	directory: string,
	runner: () => Promise<unknown>,
): () => void {
	parkedReconcileRunners.set(directory, runner);
	return () => {
		if (parkedReconcileRunners.get(directory) !== runner) return;
		parkedReconcileRunners.delete(directory);
		clearParkedReconcileTimersFor(directory);
	};
}

export function clearParkedCompletionReconcileStateForTests(): void {
	for (const timer of parkedReconcileShortTimers.values()) clearTimeout(timer);
	for (const timer of parkedReconcileFollowUpTimers.values())
		clearTimeout(timer);
	for (const retry of settlementRetries.values()) clearTimeout(retry.timer);
	parkedReconcileShortTimers.clear();
	parkedReconcileFollowUpTimers.clear();
	settlementRetries.clear();
	parkedReconcileRunners.clear();
	parkedReconcileCapRefusalLogged = false;
}

/** Test-only: number of armed (short, follow-up and settlement) timers. */
export function parkedCompletionReconcileTimerCountForTests(): number {
	return scheduledReconcileCount();
}

function reconcileTimerCapReached(): boolean {
	if (scheduledReconcileCount() < _internals.maxScheduledReconciles) {
		return false;
	}
	if (!parkedReconcileCapRefusalLogged) {
		parkedReconcileCapRefusalLogged = true;
		logger.warn(
			`[pending-completions] parked reconcile scheduling refused: ${_internals.maxScheduledReconciles} timers already armed (standing maintenance triggers remain backstops)`,
		);
	}
	return true;
}

function armParkedCompletionReconcile(
	directory: string,
	delayMs: number,
	followUp: boolean,
): void {
	const slots = followUp
		? parkedReconcileFollowUpTimers
		: parkedReconcileShortTimers;
	if (slots.has(directory)) return;
	if (reconcileTimerCapReached()) return;
	const timer = setTimeout(() => {
		slots.delete(directory);
		void (async () => {
			try {
				await parkedReconcileRunners.get(directory)?.();
			} catch (err) {
				logger.warn(
					`[pending-completions] parked reconcile runner failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			// A follow-up pass never arms another one: only a short pass (which
			// exists only because a NEW park scheduled it) may arm the single
			// bounded follow-up, and only when none is already pending.
			if (followUp) return;
			try {
				if (parkedReconcileFollowUpTimers.has(directory)) return;
				const remaining = await listPendingCompletions(directory);
				if (remaining.length > 0 && parkedReconcileRunners.has(directory)) {
					armParkedCompletionReconcile(
						directory,
						_internals.parkReconcileFollowUpMs,
						true,
					);
				}
			} catch {
				// Best-effort: the standing maintenance triggers remain backstops.
			}
		})();
	}, delayMs);
	timer.unref?.();
	slots.set(directory, timer);
}

/** Schedule the delayed park→apply reconcile (single-flight per directory). */
export function scheduleParkedCompletionReconcile(directory: string): void {
	const runner = parkedReconcileRunners.get(directory);
	if (runner === undefined) return;
	armParkedCompletionReconcile(
		directory,
		_internals.parkReconcileDelayMs,
		false,
	);
}

/**
 * Schedule the maintenance pass that replays a timed-out coder settlement
 * (#4331). Single-flight per directory. Called after each attempt that timed
 * out, so it gives back all passes: the closeout budget bounds the attempts, and
 * the passes bound only a run of passes that attempt nothing. After a pass the
 * next one is armed while `hasRetryable` reports an open settlement. When the
 * passes are spent, the other maintenance triggers remain.
 */
export function scheduleSettlementRetry(
	directory: string,
	hasRetryable: () => boolean,
): void {
	if (!parkedReconcileRunners.has(directory)) return;
	const key = canonicalRootKey(directory);
	const retry: SettlementRetry = settlementRetries.get(key) ?? {
		passesLeft: 0,
	};
	retry.passesLeft = _internals.maxSettlementRetryPasses;
	settlementRetries.set(key, retry);
	armSettlementRetry(directory, retry, hasRetryable);
}

function armSettlementRetry(
	directory: string,
	retry: SettlementRetry,
	hasRetryable: () => boolean,
): void {
	if (retry.timer !== undefined) return;
	const key = canonicalRootKey(directory);
	if (retry.passesLeft <= 0 || reconcileTimerCapReached()) {
		settlementRetries.delete(key);
		return;
	}
	retry.passesLeft -= 1;
	retry.timer = setTimeout(() => {
		retry.timer = undefined;
		void (async () => {
			try {
				await parkedReconcileRunners.get(directory)?.();
				// A disposer or a test reset during the pass dropped this entry.
				if (settlementRetries.get(key) !== retry) return;
				if (hasRetryable()) armSettlementRetry(directory, retry, hasRetryable);
				else if (retry.timer === undefined) settlementRetries.delete(key);
			} catch (err) {
				logger.warn(
					`[pending-completions] settlement retry pass failed: ${err instanceof Error ? err.message : String(err)}`,
				);
				if (settlementRetries.get(key) === retry) {
					armSettlementRetry(directory, retry, hasRetryable);
				}
			}
		})();
	}, _internals.settlementRetryDelayMs);
	retry.timer.unref?.();
}

/** Relative to `.swarm/` (validateSwarmPath roots it there). */
function entryRelativePath(childSessionId: string): string {
	return path.join('pending-completions', `${childSessionId}.json`);
}

function entryPath(directory: string, childSessionId: string): string {
	return validateSwarmPath(directory, entryRelativePath(childSessionId));
}

function pendingCompletionsDir(directory: string): string {
	return path.dirname(entryPath(directory, 'ses_placeholder'));
}

function parseEntry(raw: string): PendingCompletionEntry | null {
	try {
		const parsed = PendingCompletionSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

type EntryFileRead =
	| { kind: 'ok'; entry: PendingCompletionEntry }
	| { kind: 'corrupt' }
	| { kind: 'missing' }
	| { kind: 'unreadable' };

/**
 * Classify one entry file. Only a file that was READ successfully but does
 * not parse is `corrupt` (reapable); a transient read error is `unreadable`
 * and must never be treated as evidence to delete.
 */
async function readEntryFile(file: string): Promise<EntryFileRead> {
	let raw: string;
	try {
		raw = await fs.promises.readFile(file, 'utf-8');
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'ENOENT'
			? { kind: 'missing' }
			: { kind: 'unreadable' };
	}
	const entry = parseEntry(raw);
	return entry ? { kind: 'ok', entry } : { kind: 'corrupt' };
}

function listEntryFileNames(directory: string): string[] {
	try {
		return fs
			.readdirSync(pendingCompletionsDir(directory))
			.filter((name) => name.endsWith('.json'))
			.sort();
	} catch {
		return [];
	}
}

/**
 * Unlink every unparseable/schema-invalid entry file and audit each one as
 * `corrupt-discarded`. MUST run under the pending-completions lock: every
 * writer publishes atomically under that lock, so a file that fails to parse
 * here is genuinely corrupt (e.g. a pre-atomic truncated write), never an
 * in-flight write. Returns the number of files reaped.
 */
async function reapCorruptEntriesLocked(directory: string): Promise<number> {
	const dir = pendingCompletionsDir(directory);
	let reaped = 0;
	for (const name of listEntryFileNames(directory).slice(
		0,
		_internals.maxScan,
	)) {
		const file = path.join(dir, name);
		if ((await readEntryFile(file)).kind !== 'corrupt') continue;
		try {
			await fs.promises.unlink(file);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') continue;
		}
		reaped++;
		const stem = name.slice(0, -'.json'.length);
		appendPendingCompletionEvent(
			directory,
			'corrupt-discarded',
			SESSION_ID_RE.test(stem) ? { childSessionId: stem } : {},
			{ reason: 'unparseable-or-schema-invalid' },
		);
	}
	return reaped;
}

/**
 * Capacity-pressure reap (#4199): ONE scan that frees slots held by entries
 * dead by entry-local evidence alone — no row lookups, so the pass stays safe
 * when the delegation store is uncertain (the #2511 fail-closed state, where
 * the row-driven reconcile retains everything). Two classes:
 *  - corrupt (reads fine, does not parse) — audited `corrupt-discarded`,
 *    exactly as reapCorruptEntriesLocked does;
 *  - older than the capacity retention cap (PENDING_COMPLETION_MAX_ENTRY_AGE_MS,
 *    absolute distance) — audited `stale-reaped` with reason `max-age` and the
 *    entry's identity, receivedAt and attempts.
 * Attempt-exhausted entries are NOT a class: the reconcile still re-applies
 * them while their row is live, and each may be the only replay copy.
 * MUST run under the pending-completions lock. Returns the files reaped.
 */
async function reapStaleEntriesLocked(
	directory: string,
	now: number,
): Promise<number> {
	const dir = pendingCompletionsDir(directory);
	let reaped = 0;
	for (const name of listEntryFileNames(directory).slice(
		0,
		_internals.maxScan,
	)) {
		const file = path.join(dir, name);
		const read = await readEntryFile(file);
		const expired =
			read.kind === 'ok' &&
			Math.abs(now - read.entry.receivedAt) > _internals.maxEntryAgeMs;
		if (read.kind !== 'corrupt' && !expired) continue;
		try {
			await fs.promises.unlink(file);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') continue;
		}
		reaped++;
		if (read.kind === 'ok') {
			appendPendingCompletionEvent(directory, 'stale-reaped', read.entry, {
				reason: 'max-age',
				receivedAt: new Date(read.entry.receivedAt).toISOString(),
				attempts: read.entry.attempts,
			});
			continue;
		}
		const stem = name.slice(0, -'.json'.length);
		appendPendingCompletionEvent(
			directory,
			'corrupt-discarded',
			SESSION_ID_RE.test(stem) ? { childSessionId: stem } : {},
			{ reason: 'unparseable-or-schema-invalid' },
		);
	}
	return reaped;
}

/**
 * Park one completion envelope durably. Idempotent: an existing valid entry
 * for the child wins (the earliest observation is kept); a corrupt one is
 * reaped and replaced. Capacity overflow, schema failure, and lock/IO failure
 * are refused with a `capture-refused` audit event. Every failure is
 * best-effort — the capture sink must never break the live event path.
 */
export async function recordPendingCompletion(
	directory: string,
	input: RecordPendingCompletionInput,
): Promise<boolean> {
	if (
		!SESSION_ID_RE.test(input.childSessionId) ||
		!SESSION_ID_RE.test(input.parentSessionId)
	) {
		// The ids themselves are untrusted here: never echo them.
		auditCaptureRefused(directory, {}, 'invalid-session-id');
		return false;
	}
	const ids = {
		childSessionId: input.childSessionId,
		parentSessionId: input.parentSessionId,
	};
	const entry: PendingCompletionEntry = {
		schemaVersion: 1,
		...ids,
		state: input.state,
		text: input.text,
		...(input.providerTransient !== undefined
			? { providerTransient: input.providerTransient }
			: {}),
		receivedAt: input.now ?? Date.now(),
		source: input.source,
		attempts: 0,
	};
	const parsed = PendingCompletionSchema.safeParse(entry);
	if (!parsed.success) {
		auditCaptureRefused(directory, ids, 'schema-invalid');
		return false;
	}
	let outcome: 'parked' | 'exists' | 'unreadable' | 'capacity';
	try {
		outcome = await withEvidenceLock(
			directory,
			PENDING_COMPLETIONS_LOCK_DIR,
			PENDING_COMPLETIONS_LOCK_AGENT,
			PENDING_COMPLETIONS_LOCK_TASK,
			async () => {
				const target = entryPath(directory, input.childSessionId);
				const existing = await readEntryFile(target);
				if (existing.kind === 'ok') return 'exists' as const;
				// Never clobber an entry we could not read (transient IO).
				if (existing.kind === 'unreadable') return 'unreadable' as const;
				if (existing.kind === 'corrupt') {
					// A corrupt entry can never be applied; replacing it is the only
					// way this child's completion can still land.
					await reapCorruptEntriesLocked(directory);
				}
				let count = listEntryFileNames(directory).length;
				if (count >= _internals.maxEntries) {
					// Entry-locally dead files (corrupt, or past the capacity
					// retention cap) must not hold capacity slots forever: the
					// row-driven reconcile never expires an entry whose row
					// lookup stays uncertain (#4199, 2026-12-15 field incident).
					await reapStaleEntriesLocked(directory, input.now ?? Date.now());
					count = listEntryFileNames(directory).length;
				}
				if (count >= _internals.maxEntries) return 'capacity' as const;
				await atomicWriteSwarmFile(target, `${JSON.stringify(parsed.data)}\n`);
				return 'parked' as const;
			},
			_internals.captureLockTimeoutMs,
		);
	} catch (err) {
		logger.warn(
			`[pending-completions] capture failed for ${input.childSessionId}: ${err instanceof Error ? err.message : String(err)}`,
		);
		auditCaptureRefused(
			directory,
			ids,
			err instanceof EvidenceLockTimeoutError
				? 'lock-unavailable'
				: 'io-failure',
		);
		return false;
	}
	if (outcome === 'unreadable') {
		auditCaptureRefused(directory, ids, 'io-failure');
		return false;
	}
	if (outcome === 'capacity') {
		logger.warn(
			`[pending-completions] capacity bound reached (${_internals.maxEntries}); completion for ${input.childSessionId} not parked`,
		);
		auditCaptureRefused(directory, ids, 'capacity');
		return false;
	}
	return outcome === 'parked';
}

/**
 * Pump-side capture sink (#4094 drop point B): parks a parsed native-subagent
 * completion notice. Wired by the v2 setup into `startDeferredEventPump`'s
 * `onNativeSubagentCompletion`; refusals are audited by
 * `recordPendingCompletion` itself.
 */
export function createPumpCompletionCapture(
	directory: string,
): (completion: {
	child: string;
	parent: string;
	state: 'completed' | 'error' | 'cancelled';
	normalized: string;
}) => Promise<void> {
	return async (completion) => {
		const nativeProviderError = getNativeCompletionProviderError(completion);
		const parked = await recordPendingCompletion(directory, {
			childSessionId: completion.child,
			parentSessionId: completion.parent,
			state: completion.state,
			text: completion.normalized,
			...(nativeProviderError
				? { providerTransient: nativeProviderError.transient }
				: {}),
			source: 'pump',
		});
		if (parked) scheduleParkedCompletionReconcile(directory);
	};
}

/**
 * Enumerate parked completions, oldest (receivedAt) first, at most
 * `maxEntries`. Reads at most `maxScan` files. Unparseable files are skipped
 * here and reaped by the reconcile / capacity check under the module lock.
 */
export async function listPendingCompletions(
	directory: string,
): Promise<PendingCompletionEntry[]> {
	const dir = pendingCompletionsDir(directory);
	const entries: PendingCompletionEntry[] = [];
	for (const name of listEntryFileNames(directory).slice(
		0,
		_internals.maxScan,
	)) {
		const read = await readEntryFile(path.join(dir, name));
		if (read.kind === 'ok') entries.push(read.entry);
	}
	entries.sort(
		(a, b) =>
			a.receivedAt - b.receivedAt ||
			a.childSessionId.localeCompare(b.childSessionId),
	);
	return entries.slice(0, _internals.maxEntries);
}

/** Remove one parked completion (idempotent; ENOENT counts as removed). */
export async function removePendingCompletion(
	directory: string,
	childSessionId: string,
): Promise<boolean> {
	if (!SESSION_ID_RE.test(childSessionId)) return false;
	try {
		return await withEvidenceLock(
			directory,
			PENDING_COMPLETIONS_LOCK_DIR,
			PENDING_COMPLETIONS_LOCK_AGENT,
			PENDING_COMPLETIONS_LOCK_TASK,
			async () => {
				try {
					await fs.promises.unlink(entryPath(directory, childSessionId));
					return true;
				} catch (err) {
					return (err as NodeJS.ErrnoException).code === 'ENOENT';
				}
			},
		);
	} catch {
		return false;
	}
}

/**
 * Record one failed application attempt on the parked entry, saturating at
 * `maxAttempts`. Returns `exhaustedNow: true` only on the single transition
 * that first reaches the bound (decided under the lock, so the `exhausted`
 * audit fires once). Returns null when the entry is gone or unreadable.
 */
async function markPendingCompletionAttempt(
	directory: string,
	childSessionId: string,
	reason: string,
	at: number,
): Promise<{ attempts: number; exhaustedNow: boolean } | null> {
	try {
		return await withEvidenceLock(
			directory,
			PENDING_COMPLETIONS_LOCK_DIR,
			PENDING_COMPLETIONS_LOCK_AGENT,
			PENDING_COMPLETIONS_LOCK_TASK,
			async () => {
				const target = entryPath(directory, childSessionId);
				const read = await readEntryFile(target);
				if (read.kind !== 'ok') return null;
				const current = read.entry;
				const attempts = Math.min(current.attempts + 1, _internals.maxAttempts);
				const next: PendingCompletionEntry = {
					...current,
					attempts,
					lastAttemptAt: at,
					lastReason: sanitizeReason(reason) ?? current.lastReason,
				};
				await atomicWriteSwarmFile(target, `${JSON.stringify(next)}\n`);
				return {
					attempts,
					exhaustedNow:
						current.attempts < _internals.maxAttempts &&
						attempts >= _internals.maxAttempts,
				};
			},
		);
	} catch {
		return null;
	}
}

function sanitizeReason(reason: string): string | undefined {
	const flat = reason.replace(/[\r\n\t]+/g, ' ').trim();
	if (!flat) return undefined;
	return flat.slice(0, MAX_PENDING_COMPLETION_REASON_CHARS);
}

type PendingCompletionAction =
	| 'applied'
	| 'applied-elsewhere'
	| 'superseded'
	| 'no-row-expired'
	| 'exhausted'
	| 'corrupt-discarded'
	| 'stale-reaped'
	| 'capture-refused';

/** Durable operator-visible outcome of a capture or reconcile decision. */
function appendPendingCompletionEvent(
	directory: string,
	action: PendingCompletionAction,
	ids: { childSessionId?: string; parentSessionId?: string },
	extra?: Record<string, unknown>,
): void {
	try {
		appendCoreEventSync(directory, {
			type: 'pending_completion',
			action,
			timestamp: new Date().toISOString(),
			...(ids.childSessionId ? { childSessionId: ids.childSessionId } : {}),
			...(ids.parentSessionId ? { parentSessionId: ids.parentSessionId } : {}),
			...(extra ?? {}),
		});
	} catch {
		// Observation only — never break the capture or the reconcile.
	}
}

function auditCaptureRefused(
	directory: string,
	ids: { childSessionId?: string; parentSessionId?: string },
	reason: PendingCompletionCaptureRefusal,
): void {
	appendPendingCompletionEvent(directory, 'capture-refused', ids, { reason });
}

/**
 * Single-flight per project root: overlapping maintenance passes (post-init
 * and session-close) join the in-flight reconcile instead of re-applying and
 * re-auditing the same entries. Entries are removed in `finally`, so the map
 * holds at most one promise per root that is actively reconciling.
 */
const inFlightReconciles = new Map<
	string,
	{
		run: Promise<ReconcilePendingCompletionsSummary>;
		startedAt: number;
	}
>();

/**
 * Reconcile pass: apply every parked completion whose row is ready, expire
 * the ones whose row never materialized, reap corrupt entry files, and bound
 * repeated failures. Runs with no lock held across the apply callback (see
 * the module header). A call that overlaps an in-flight pass for the same
 * project root returns that pass's summary (its options are not used).
 */
export function reconcilePendingCompletions(
	directory: string,
	options: ReconcilePendingCompletionsOptions,
): Promise<ReconcilePendingCompletionsSummary> {
	const key = canonicalRootKeyFresh(directory);
	const startedAt = Date.now();
	const inFlight = inFlightReconciles.get(key);
	if (
		inFlight &&
		startedAt - inFlight.startedAt < _internals.maxInFlightJoinMs
	) {
		return inFlight.run;
	}
	// No in-flight pass, or it is presumed hung: run a fresh pass. The hung
	// pass's `finally` only clears the slot while it still owns it.
	const run = reconcilePendingCompletionsOnce(directory, options).finally(
		() => {
			if (inFlightReconciles.get(key)?.run === run) {
				inFlightReconciles.delete(key);
			}
		},
	);
	inFlightReconciles.set(key, { run, startedAt });
	return run;
}

async function reconcilePendingCompletionsOnce(
	directory: string,
	options: ReconcilePendingCompletionsOptions,
): Promise<ReconcilePendingCompletionsSummary> {
	const now = options.now ?? Date.now();
	const summary: ReconcilePendingCompletionsSummary = {
		applied: 0,
		appliedElsewhere: 0,
		superseded: 0,
		discarded: 0,
		retained: 0,
	};
	try {
		summary.discarded += await withEvidenceLock(
			directory,
			PENDING_COMPLETIONS_LOCK_DIR,
			PENDING_COMPLETIONS_LOCK_AGENT,
			PENDING_COMPLETIONS_LOCK_TASK,
			() => reapCorruptEntriesLocked(directory),
		);
	} catch (err) {
		// Contention or IO: the next pass reaps; parseable entries still run.
		logger.warn(
			`[pending-completions] corrupt-entry reap skipped: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const entries = await listPendingCompletions(directory);
	for (const entry of entries) {
		let row: PendingCompletionRowView | null | 'uncertain';
		try {
			row = await options.findRow(entry.childSessionId);
		} catch {
			row = 'uncertain';
		}
		if (row === 'uncertain') {
			// An unreadable store is not proof of anything (#2511 precedent):
			// leave the entry UNCONSUMED and count no attempt. It retires only
			// through a row decision on a later healthy pass.
			summary.retained++;
			continue;
		}
		if (row === null) {
			if (now - entry.receivedAt > _internals.noRowTtlMs) {
				await removePendingCompletion(directory, entry.childSessionId);
				appendPendingCompletionEvent(directory, 'no-row-expired', entry, {
					receivedAt: new Date(entry.receivedAt).toISOString(),
				});
				summary.discarded++;
			} else {
				summary.retained++;
			}
			continue;
		}
		if (row.terminalStatus === 'stale') {
			// A SYNTHETIC liveness terminal (stale sweep, idle flip) — decided on
			// the terminal itself, not the row status, because a post-claim
			// stale flip keeps the REAL terminal. The real completion was never
			// applied and can no longer be: claimTerminalResult refuses a
			// non-pending/running row.
			await removePendingCompletion(directory, entry.childSessionId);
			appendPendingCompletionEvent(directory, 'superseded', entry, {
				status: row.status,
			});
			summary.superseded++;
			continue;
		}
		if (row.terminalStatus !== null) {
			// The live path (or an earlier pass) already applied it.
			await removePendingCompletion(directory, entry.childSessionId);
			appendPendingCompletionEvent(directory, 'applied-elsewhere', entry);
			summary.appliedElsewhere++;
			continue;
		}
		if (row.status !== 'pending' && row.status !== 'running') {
			// Terminal without our terminal result (e.g. cancelled) — the
			// completion is superseded and must never resurrect the row.
			await removePendingCompletion(directory, entry.childSessionId);
			appendPendingCompletionEvent(directory, 'superseded', entry, {
				status: row.status,
			});
			summary.superseded++;
			continue;
		}
		let applied = false;
		try {
			applied = await options.applyCompletion(entry);
		} catch (err) {
			logger.warn(
				`[pending-completions] apply failed for ${entry.childSessionId}: ${err instanceof Error ? err.message : String(err)}`,
			);
			applied = false;
		}
		if (applied) {
			await removePendingCompletion(directory, entry.childSessionId);
			appendPendingCompletionEvent(directory, 'applied', entry, {
				attempts: Math.min(entry.attempts + 1, _internals.maxAttempts),
				source: entry.source,
			});
			summary.applied++;
			continue;
		}
		// The row is still live: this entry is the ONLY replay copy, so it is
		// retained whatever the attempt count. Attempts saturate at the bound
		// and the bound is audited exactly once (`exhausted`).
		summary.retained++;
		if (entry.attempts >= _internals.maxAttempts) continue;
		const marked = await markPendingCompletionAttempt(
			directory,
			entry.childSessionId,
			'apply did not reach a terminal result',
			now,
		);
		if (marked?.exhaustedNow) {
			appendPendingCompletionEvent(directory, 'exhausted', entry, {
				reason: 'apply did not reach a terminal result',
				attempts: marked.attempts,
			});
		}
	}
	return summary;
}

/**
 * Sync probe for the delegation stale sweep (PR #4114 review, F-03 second
 * half): true only when a readable, schema-valid parked completion exists for
 * this child and parent, is not exhausted, and was parked within
 * `sweepExemptionMaxAgeMs`. While true, the automatic sweep must not write a
 * synthetic stale terminal over a row whose REAL completion is waiting for
 * the next reconcile — maintenance points that run the sweep without a
 * reconcile (delegation admission, the completion observer) would otherwise
 * burn it.
 *
 * Runs under the delegations STORE lock, so it takes NO lock of its own (the
 * pending-completions lock is never acquired while the store lock is held).
 * The read is safe without it: every writer publishes atomically. It reads
 * one file of bounded size; missing, oversized, unreadable, corrupt,
 * exhausted, expired, or mismatched entries do not exempt.
 */
export function hasLiveParkedCompletionSync(
	directory: string,
	childSessionId: string,
	parentSessionId: string,
	now: number,
): boolean {
	if (!SESSION_ID_RE.test(childSessionId)) return false;
	try {
		const target = entryPath(directory, childSessionId);
		const stat = fs.statSync(target, { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.size > MAX_PENDING_COMPLETION_PROBE_BYTES) {
			return false;
		}
		const entry = parseEntry(fs.readFileSync(target, 'utf-8'));
		return (
			entry !== null &&
			entry.childSessionId === childSessionId &&
			entry.parentSessionId === parentSessionId &&
			entry.attempts < _internals.maxAttempts &&
			// abs(): a future-dated receivedAt cannot extend the exemption either.
			Math.abs(now - entry.receivedAt) <= _internals.sweepExemptionMaxAgeMs
		);
	} catch {
		return false;
	}
}

export { _internals as pendingCompletionsInternals };
