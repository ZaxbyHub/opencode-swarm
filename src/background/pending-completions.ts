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
 * envelope to its row exactly once:
 *
 *  - capture is idempotent (first write wins) and capacity-bounded;
 *  - application goes through the SAME completion-observer pipeline as a live
 *    event (claim + settlement landing + closeout + advisory), so the
 *    observer's identity checks re-validate child and parent against the
 *    durable row — a fabricated or foreign notice has no matching row and is
 *    discarded with an audit event, never applied;
 *  - a parked envelope with no row expires after a bounded window (the
 *    dispatch after-hook writes the row within seconds of the running
 *    report; anything older never materialized);
 *  - repeated application failures are bounded (attempts + visible reason,
 *    then discard + audit event) — no zombie re-drive.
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
import { withEvidenceLock } from '../evidence/lock.js';
import { validateSwarmPath } from '../hooks/utils.js';
import { bunWrite } from '../utils/bun-compat.js';
import * as logger from '../utils/logger.js';

const SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{1,252}$/;

/** Mirrors the v2 mapping's own bound on the notice text. */
const MAX_PENDING_COMPLETION_TEXT_CHARS = 131_072;
/** Bounded reason for the attempts ledger (same cap class as lastReason). */
const MAX_PENDING_COMPLETION_REASON_CHARS = 256;
/** Capacity bound: parked envelopes are rare (one per dropped completion). */
const MAX_PENDING_COMPLETIONS = 64;
/** Attempts bound before a discard (matches the F-002 re-drive precedent). */
const MAX_PENDING_COMPLETION_ATTEMPTS = 5;
/**
 * A completion parked with no delegation row is only useful while the row can
 * still appear (the dispatch after-hook writes it within seconds). The sweep
 * horizon is 30 minutes; this window is deliberately far below it so the
 * reconcile heals long before the stale sweep would burn the row.
 */
const PENDING_COMPLETION_NO_ROW_TTL_MS = 15 * 60_000;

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
	source: 'pump' | 'observer';
	now?: number;
}

const PendingCompletionSchema = z.object({
	schemaVersion: z.literal(1),
	childSessionId: z.string().regex(SESSION_ID_RE),
	parentSessionId: z.string().regex(SESSION_ID_RE),
	state: z.enum(['completed', 'error', 'cancelled']),
	text: z.string().max(MAX_PENDING_COMPLETION_TEXT_CHARS),
	receivedAt: z.number().int().nonnegative(),
	source: z.enum(['pump', 'observer']),
	attempts: z.number().int().nonnegative(),
	lastAttemptAt: z.number().int().nonnegative().optional(),
	lastReason: z.string().max(MAX_PENDING_COMPLETION_REASON_CHARS).optional(),
});

/** Structural row view the reconcile needs (decoupled from the record type). */
export interface PendingCompletionRowView {
	status: string;
	hasTerminalResult: boolean;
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
	discarded: number;
	retained: number;
}

const _internals = {
	noRowTtlMs: PENDING_COMPLETION_NO_ROW_TTL_MS,
	maxAttempts: MAX_PENDING_COMPLETION_ATTEMPTS,
	maxEntries: MAX_PENDING_COMPLETIONS,
};

function entryRelativePath(childSessionId: string): string {
	return path.join('.swarm', 'pending-completions', `${childSessionId}.json`);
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

function countEntries(directory: string): number {
	try {
		return fs
			.readdirSync(pendingCompletionsDir(directory))
			.filter((name) => name.endsWith('.json')).length;
	} catch {
		return 0;
	}
}

/**
 * Park one completion envelope durably. Idempotent: an existing entry for the
 * child wins (the earliest observation is kept), capacity overflow is skipped
 * with a warning, and every failure is best-effort — the capture sink must
 * never break the live event path.
 */
export async function recordPendingCompletion(
	directory: string,
	input: RecordPendingCompletionInput,
): Promise<boolean> {
	if (
		!SESSION_ID_RE.test(input.childSessionId) ||
		!SESSION_ID_RE.test(input.parentSessionId)
	) {
		return false;
	}
	const entry: PendingCompletionEntry = {
		schemaVersion: 1,
		childSessionId: input.childSessionId,
		parentSessionId: input.parentSessionId,
		state: input.state,
		text: input.text,
		receivedAt: input.now ?? Date.now(),
		source: input.source,
		attempts: 0,
	};
	const parsed = PendingCompletionSchema.safeParse(entry);
	if (!parsed.success) return false;
	try {
		return await withEvidenceLock(
			directory,
			PENDING_COMPLETIONS_LOCK_DIR,
			PENDING_COMPLETIONS_LOCK_AGENT,
			PENDING_COMPLETIONS_LOCK_TASK,
			async () => {
				const target = entryPath(directory, input.childSessionId);
				if (fs.existsSync(target)) return false;
				if (countEntries(directory) >= _internals.maxEntries) {
					logger.warn(
						`[pending-completions] capacity bound reached (${_internals.maxEntries}); completion for ${input.childSessionId} not parked`,
					);
					return false;
				}
				fs.mkdirSync(path.dirname(target), { recursive: true });
				await bunWrite(target, `${JSON.stringify(parsed.data)}\n`);
				return true;
			},
		);
	} catch (err) {
		logger.warn(
			`[pending-completions] capture failed for ${input.childSessionId}: ${err instanceof Error ? err.message : String(err)}`,
		);
		return false;
	}
}

/** Enumerate parked completions, oldest first, bounded by the capacity cap. */
export async function listPendingCompletions(
	directory: string,
): Promise<PendingCompletionEntry[]> {
	let names: string[];
	try {
		names = fs
			.readdirSync(pendingCompletionsDir(directory))
			.filter((name) => name.endsWith('.json'))
			.sort();
	} catch {
		return [];
	}
	const entries: PendingCompletionEntry[] = [];
	for (const name of names.slice(0, _internals.maxEntries)) {
		try {
			const parsed = parseEntry(
				await fs.promises.readFile(
					path.join(pendingCompletionsDir(directory), name),
					'utf-8',
				),
			);
			if (parsed) entries.push(parsed);
		} catch {
			// An unreadable entry cannot be applied; the reconcile's row checks
			// and TTL keep it from wedging (it counts toward the capacity bound).
		}
	}
	entries.sort((a, b) => a.receivedAt - b.receivedAt);
	return entries;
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
 * Record one application attempt on the parked entry. Returns the new attempt
 * count, or -1 when the entry is gone (already applied/removed elsewhere).
 */
export async function markPendingCompletionAttempt(
	directory: string,
	childSessionId: string,
	reason?: string,
	now?: number,
): Promise<number> {
	if (!SESSION_ID_RE.test(childSessionId)) return -1;
	const at = now ?? Date.now();
	try {
		return await withEvidenceLock(
			directory,
			PENDING_COMPLETIONS_LOCK_DIR,
			PENDING_COMPLETIONS_LOCK_AGENT,
			PENDING_COMPLETIONS_LOCK_TASK,
			async () => {
				const target = entryPath(directory, childSessionId);
				let raw: string;
				try {
					raw = await fs.promises.readFile(target, 'utf-8');
				} catch {
					return -1;
				}
				const current = parseEntry(raw);
				if (!current) return -1;
				const next: PendingCompletionEntry = {
					...current,
					attempts: current.attempts + 1,
					lastAttemptAt: at,
					lastReason:
						reason !== undefined
							? (sanitizeReason(reason) ?? current.lastReason)
							: current.lastReason,
				};
				await bunWrite(target, `${JSON.stringify(next)}\n`);
				return next.attempts;
			},
		);
	} catch {
		return -1;
	}
}

function sanitizeReason(reason: string): string | undefined {
	const flat = reason.replace(/[\r\n\t]+/g, ' ').trim();
	if (!flat) return undefined;
	return flat.slice(0, MAX_PENDING_COMPLETION_REASON_CHARS);
}

/** Durable operator-visible outcome of a reconcile decision. */
function appendPendingCompletionEvent(
	directory: string,
	action:
		| 'applied'
		| 'applied-elsewhere'
		| 'superseded'
		| 'no-row-expired'
		| 'exhausted',
	entry: Pick<PendingCompletionEntry, 'childSessionId' | 'parentSessionId'>,
	extra?: Record<string, unknown>,
): void {
	try {
		appendCoreEventSync(directory, {
			type: 'pending_completion',
			action,
			timestamp: new Date().toISOString(),
			childSessionId: entry.childSessionId,
			parentSessionId: entry.parentSessionId,
			...(extra ?? {}),
		});
	} catch {
		// Observation only — never break the reconcile.
	}
}

/**
 * Reconcile pass: apply every parked completion whose row is ready, expire
 * the ones whose row never materialized, and bound repeated failures. Runs
 * with no lock held across the apply callback (see the module header).
 */
export async function reconcilePendingCompletions(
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
	const entries = await listPendingCompletions(directory);
	for (const entry of entries) {
		let row: PendingCompletionRowView | null | 'uncertain';
		try {
			row = await options.findRow(entry.childSessionId);
		} catch {
			row = 'uncertain';
		}
		if (row === 'uncertain') {
			// Transient unreadable store: bounded patience, then discard.
			const attempts = await markPendingCompletionAttempt(
				directory,
				entry.childSessionId,
				'row store unreadable',
				now,
			);
			if (attempts >= _internals.maxAttempts) {
				await removePendingCompletion(directory, entry.childSessionId);
				appendPendingCompletionEvent(directory, 'exhausted', entry, {
					reason: 'row store unreadable',
				});
				summary.discarded++;
			} else {
				summary.retained++;
			}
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
		if (row.hasTerminalResult) {
			// The live path (or an earlier pass) already applied it.
			await removePendingCompletion(directory, entry.childSessionId);
			appendPendingCompletionEvent(directory, 'applied-elsewhere', entry);
			summary.appliedElsewhere++;
			continue;
		}
		if (row.status !== 'pending' && row.status !== 'running') {
			// Terminal without our terminal result (e.g. stale sweep) — the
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
				attempts: entry.attempts + 1,
				source: entry.source,
			});
			summary.applied++;
			continue;
		}
		const attempts = await markPendingCompletionAttempt(
			directory,
			entry.childSessionId,
			'apply did not reach a terminal result',
			now,
		);
		if (attempts >= _internals.maxAttempts) {
			await removePendingCompletion(directory, entry.childSessionId);
			appendPendingCompletionEvent(directory, 'exhausted', entry, {
				reason: 'apply did not reach a terminal result',
				attempts,
			});
			summary.discarded++;
		} else {
			summary.retained++;
		}
	}
	return summary;
}

export { _internals as pendingCompletionsInternals };
