/**
 * Group-commit writer for `.swarm/swarm.db` low-risk stores (issue #2480
 * obligation 8: "queue -> one txn per flush").
 *
 * Design:
 * - One writer per canonical project root, created lazily on first use and
 *   closed with the DB handle (`closeGroupCommitWriter`). Nothing here runs at
 *   plugin init.
 * - `enqueue(op)` queues a write op. A flush applies EVERY queued op inside
 *   ONE `BEGIN IMMEDIATE` transaction (the qa-gate-profile lock precedent —
 *   plain `db.transaction()` issues a deferred BEGIN that lets two writers
 *   deadlock-escalate to SQLITE_BUSY under two-windows contention).
 * - Durability escalation: if any op in the batch is `full`-class, the whole
 *   transaction runs with `PRAGMA synchronous = FULL` (authoritative state
 *   never inherits the rebuildable-index setting); otherwise NORMAL.
 * - Backpressure: the queue is bounded; overflow forces a synchronous flush
 *   attempt BEFORE accepting more work (a failed attempt throws without
 *   enqueuing the incoming op).
 * - Failure handling (#3772 truthful rejection): a failed flush — busy,
 *   disk-full, read-only, or permanent — DROPS its batch, fires every op's
 *   `onDrop` exactly once, and throws a typed `DbWriteError` (`db-errors.ts`).
 *   Nothing is retained for automatic reapplication, so an honest caller
 *   retry can never duplicate a commit; in-tree stores do not re-queue a
 *   dropped batch (their fail-open arms log the loss). Degradation coalesces
 *   to ONE advisory/telemetry signal per episode (cooldown). Ops themselves
 *   throwing roll the transaction back (the enqueuing store decides
 *   fail-open).
 */

import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { warn } from '../utils/logger.js';
import { isBlankDirectory } from '../utils/path-security.js';
import { canonicalProjectKey } from './canonical-project.js';
import {
	classifyDbWriteError,
	DbWriteError,
	type DbWriteErrorCategory,
} from './db-errors.js';
import {
	applySynchronousForClass,
	batchDurabilityClass,
} from './durability.js';
import {
	assertProjectDbRoot,
	getProjectDb,
	_internals as projectDbInternals,
} from './project-db.js';

/** A single durable write, applied inside a flush transaction. */
export interface GroupCommitOp {
	/** Durability class of the target table/stream (escalation input). */
	durability: 'full' | 'normal';
	/** Apply the write. Must only touch `.swarm/swarm.db` via the given handle. */
	run: (db: Database) => void;
	/**
	 * Observable failure channel for ACCEPTED-then-dropped operations
	 * (#3772 AC6). Invoked exactly once when the op's batch is dropped
	 * (permanent failures AND retryable ones — both arms drop). A throwing
	 * callback never masks the original flush failure. This is the AC's
	 * "expose its own observable failure" arm: acceptance (`enqueue`)
	 * otherwise returns void, so a dropped earlier op would be silently
	 * lost to its originator (the frozen AC6 probe: 0 rows, outcome none).
	 */
	onDrop?: (failure: { category: DbWriteErrorCategory; error: string }) => void;
}

/**
 * Detect "the underlying handle was closed" failures across BOTH drivers:
 * bun:sqlite says "database has closed"; node:sqlite raises
 * ERR_INVALID_STATE "database is not open".
 */
function isClosedHandleError(err: unknown): boolean {
	const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
	return (
		msg.includes('database has closed') ||
		msg.includes('database is closed') ||
		// bun's query()-path raises this variant (run/pragma say "Database
		// has closed"); verified on Bun 1.3.
		msg.includes('cannot use a closed database') ||
		// node:sqlite raises ERR_INVALID_STATE "database is not open" (verified
		// on Node 24 — the Desktop sidecar runtime the adapter exists for).
		msg.includes('database is not open')
	);
}

/** Queue bound — overflow forces a synchronous flush (never a silent drop). */
export const MAX_QUEUED_OPS = 1024;

/** Ops at or above this count trigger an immediate synchronous flush. */
export const FLUSH_THRESHOLD_OPS = 64;

/** Cooldown between repeated degradation advisories (session-scoped bound). */
const DEGRADED_COOLDOWN_MS = 60_000;

const _writers: Map<string, GroupCommitWriter> = new Map();

/**
 * Test seam (repo `_internals` convention): the self-heal rebind's handle
 * acquisition, injectable so tests can deterministically exercise the
 * eviction-on-double-closed-handle path (a rebind that returns an ALREADY
 * closed handle).
 */
export const _internals: {
	getProjectDb: typeof getProjectDb;
	isClosedHandleError: typeof isClosedHandleError;
} = {
	getProjectDb,
	isClosedHandleError,
};

export class GroupCommitWriter {
	private db: Database;
	private queue: GroupCommitOp[] = [];
	private flushing = false;
	private degraded: { category: DbWriteErrorCategory; until: number } | null =
		null;
	private lastAdvisoryAt = 0;
	private closed = false;

	/**
	 * Canonical cache key this writer was registered under (set by
	 * getGroupCommitWriter). A flush against a CLOSED underlying handle —
	 * possible when a close site evicted the DB handle without closing the
	 * writer — evicts the writer from the registry so the next store call
	 * rebinds to the fresh handle instead of failing forever.
	 */
	private registryKey: string | null = null;

	constructor(db: Database) {
		this.db = db;
	}

	get queuedOpCount(): number {
		return this.queue.length;
	}

	/** #2480: record the registry key for self-healing eviction. */
	bindRegistryKey(key: string): void {
		this.registryKey = key;
	}

	/**
	 * Queue a write op. A synchronous flush runs immediately when the queue
	 * reaches the flush threshold (backpressure), and again at the hard
	 * `MAX_QUEUED_OPS` bound. Throws `DbWriteError` from an inline flush
	 * (threshold or hard bound) when the flush fails. The two arms differ:
	 * at the HARD bound the incoming op was never pushed (the error carries
	 * no `droppedAcceptedOp`); at the THRESHOLD the op WAS pushed and the
	 * dropped batch includes it (its `onDrop` fired and the error is flagged
	 * `droppedAcceptedOp: true`). Either way the caller's fail-open handling
	 * owns the loss — nothing is requeued automatically.
	 */
	enqueue(op: GroupCommitOp): void {
		if (this.closed) {
			throw new DbWriteError('unknown', 'group-commit writer is closed');
		}
		// Hard bound FIRST (#2480 review F-01): at/over the cap, force a
		// flush attempt BEFORE accepting more work. If that flush fails, this
		// throws WITHOUT pushing (the incoming op is NOT accepted and its
		// onDrop never ran — the error carries no droppedAcceptedOp flag), so
		// the caller's fail-open handling owns the loss.
		if (this.queue.length >= MAX_QUEUED_OPS) {
			this.flushSync();
		}
		this.queue.push(op);
		if (this.queue.length >= FLUSH_THRESHOLD_OPS) {
			try {
				this.flushSync();
			} catch (err) {
				// Truthful acceptance contract (#3772): the threshold flush
				// runs AFTER the push, so a dropped batch includes THIS op —
				// its onDrop already fired. Mark the error so exactly-once
				// accounting (e.g. the observability sink) does not count it
				// twice, then rethrow: the op is NOT accepted.
				if (err instanceof DbWriteError) err.droppedAcceptedOp = true;
				throw err;
			}
		}
	}

	/**
	 * Apply every queued op in ONE immediate transaction. On op failure the
	 * transaction rolls back and the error rethrows; on ANY classified
	 * failure the batch is DROPPED (never retained for automatic
	 * reapplication — a rejection must be truthful, #3772), each op's
	 * `onDrop` fires, and a typed `DbWriteError` throws so the caller owns
	 * the retry.
	 *
	 * Self-healing (#2480): if the underlying handle was CLOSED underneath
	 * this writer (a close site evicted the DB handle without closing the
	 * writer — the pre-fix /swarm close shape), the flush rebinds to a fresh
	 * handle ONCE and re-applies the batch, so post-close writes complete
	 * transparently instead of failing until restart.
	 */
	flushSync(): void {
		if (this.closed || this.flushing || this.queue.length === 0) return;
		this.flushing = true;
		const batch = this.queue;
		this.queue = [];
		try {
			try {
				this.applyBatch(batch);
			} catch (err) {
				if (!isClosedHandleError(err) || this.registryKey === null) throw err;
				// Rebind to the (re-created) canonical handle and retry the SAME
				// batch exactly once. registryKey is the canonical path, so it is
				// a valid getProjectDb input.
				this.db = _internals.getProjectDb(this.registryKey);
				this.applyBatch(batch);
			}
		} catch (err) {
			const category = classifyDbWriteError(err);
			if (isClosedHandleError(err)) {
				// The retry also hit a closed handle — genuinely unusable now.
				// Evict the writer so the next store call rebinds; the callers'
				// fail-open semantics already cover this write.
				this.close();
				if (this.registryKey !== null) _writers.delete(this.registryKey);
			}
			// Truthful rejection (#3772): a rejection must mean the operations
			// are NOT queued and will NOT be reapplied — a retained batch that
			// later commits makes the caller's retry a duplicate commit (the
			// frozen AC7 probe: 2 rows for a logically-once insert). Both the
			// retryable and the permanent arms DROP the batch and notify each
			// op's onDrop; only the advisory text differs.
			this.notifyDropped(batch, category, err);
			this.noteDegraded(category);
			throw new DbWriteError(
				category,
				`swarm.db group-commit flush failed (${category})${
					category === 'busy' ||
					category === 'disk_full' ||
					category === 'read_only'
						? ' — batch dropped and reported; in-tree callers do not re-queue'
						: ''
				}: ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			this.flushing = false;
		}
	}

	/** Async facade over the synchronous flush (callers `await` durability). */
	async flush(): Promise<void> {
		this.flushSync();
	}

	/** Close the writer and drop any unflushed queue. */
	close(): void {
		this.closed = true;
		this.queue = [];
	}

	/**
	 * Invoke each dropped op's onDrop (#3772 AC6) with the classified
	 * failure. Per-op try/catch: a callback failure is swallowed (the
	 * original flush error must win) — observability callbacks must never
	 * turn a data-path failure into a different one.
	 */
	private notifyDropped(
		batch: GroupCommitOp[],
		category: DbWriteErrorCategory,
		cause: unknown,
	): void {
		const error = cause instanceof Error ? cause.message : String(cause);
		for (const op of batch) {
			if (typeof op.onDrop !== 'function') continue;
			try {
				op.onDrop({ category, error });
			} catch {
				// Swallow: the original flush failure is the signal.
			}
		}
	}

	private applyBatch(batch: GroupCommitOp[]): void {
		const cls = batchDurabilityClass(batch.map((op) => op.durability));
		// The escalation pragma is deliberately OUTSIDE the try below: if IT
		// throws (e.g. the handle was closed), no transaction was opened, so
		// there is nothing to roll back or restore — the raw error propagates
		// to flushSync (which may self-heal and retry this whole batch).
		applySynchronousForClass(this.db, cls);
		try {
			this.db.run('BEGIN IMMEDIATE');
		} catch (err) {
			applySynchronousForClass(this.db, 'normal');
			throw err;
		}
		try {
			for (const op of batch) {
				op.run(this.db);
			}
			this.db.run('COMMIT');
		} catch (err) {
			try {
				this.db.run('ROLLBACK');
			} catch {
				// The connection may already be out of the transaction
				// (post-COMMIT failure, closed handle). Surface the original.
			}
			throw err;
		} finally {
			applySynchronousForClass(this.db, 'normal');
		}
	}

	private noteDegraded(category: DbWriteErrorCategory): void {
		const now = Date.now();
		this.degraded = { category, until: now + DEGRADED_COOLDOWN_MS };
		if (now - this.lastAdvisoryAt < DEGRADED_COOLDOWN_MS) return;
		this.lastAdvisoryAt = now;
		// Bounded advisory — no SQL text, no paths, no payloads. #3772: the
		// text states the truthful contract — a failed flush DROPS its batch
		// (every op's onDrop fires) and reports the typed error; no in-tree
		// caller re-queues the dropped rows. The pre-#3772 text ("queued
		// writes retry on the next flush") described the retain-and-reject
		// conflation this fix removed.
		warn(
			`[swarm.db] durable-state writer degraded (category=${category}); failed-flush batches are dropped and reported — in-tree callers do not re-queue`,
		);
	}

	/** Test/observability access to the degradation state. */
	get degradation(): { category: DbWriteErrorCategory; until: number } | null {
		if (!this.degraded) return null;
		if (Date.now() > this.degraded.until) return null;
		return this.degraded;
	}
}

/**
 * Return the group-commit writer for a project root, creating it (and the DB
 * handle) lazily on first use. Never runs at plugin init.
 *
 * A blank root throws `ProjectDbError` (`invalid_root`) before the lookup:
 * `canonicalProjectKey('')` is the cwd, so it would otherwise return (and
 * write through) the cwd project's cached writer (#3165 B).
 *
 * A cache hit whose `.swarm/swarm.db` is missing replaces the stale DB handle
 * and keeps the writer and its queue (#4295). It throws `ProjectDbError`
 * (`open_failed`) if the stale handle is inside an open transaction.
 */
export function getGroupCommitWriter(directory: string): GroupCommitWriter {
	assertProjectDbRoot(directory);
	const key = canonicalProjectKey(directory);
	let writer = _writers.get(key);
	if (!writer) {
		writer = new GroupCommitWriter(getProjectDb(directory));
		writer.bindRegistryKey(key);
		_writers.set(key, writer);
	} else if (
		!projectDbInternals.dbFileExists(join(key, '.swarm', 'swarm.db'))
	) {
		// An unlinked handle still accepts commits on POSIX, so the flush
		// self-heal never fires and rows are lost (#4295). getProjectDb closes
		// the stale handle and reopens; the next flush rebinds, queue intact.
		_internals.getProjectDb(directory);
	}
	return writer;
}

/**
 * Flush + close the writer for a root (dispose/exit/close paths). A blank root
 * is a no-op: it names no writer, and its canonical key is the cwd project's.
 */
export function closeGroupCommitWriter(directory: string): void {
	if (isBlankDirectory(directory)) return;
	const key = canonicalProjectKey(directory);
	const writer = _writers.get(key);
	if (writer) {
		try {
			writer.flushSync();
		} catch {
			// Best-effort: dispose/close paths never throw.
		}
		writer.close();
		_writers.delete(key);
	}
}

/** Flush + close every writer, then close every DB handle. Test/close use. */
export function closeAllGroupCommitWriters(): void {
	for (const writer of _writers.values()) {
		try {
			writer.flushSync();
		} catch {
			// best-effort
		}
		writer.close();
	}
	_writers.clear();
}

/** Number of open writers (tests/observability). */
export function getOpenGroupCommitWriterCount(): number {
	return _writers.size;
}
