/**
 * Per-table durability classes for `.swarm/swarm.db` (issue #2480 obligation 4).
 *
 * SQLite's `synchronous` pragma is connection-scoped and takes effect at the next
 * commit, so "per-table durability classes" are implemented by escalating the
 * pragma around write transactions whose target table demands it:
 *
 * - `full`  — terminal-state streams (authoritative rows whose loss changes an
 *   outcome): `synchronous = FULL` for the wrapping transaction. Authoritative
 *   state must never inherit the rebuildable-index durability setting.
 * - `normal` — telemetry/operational/diagnostic rows: `synchronous = NORMAL`
 *   (WAL + NORMAL is durable across application crashes; only an OS/power
 *   failure can lose the tail — acceptable for rebuildable streams).
 *
 * A batch that contains ANY `full`-class write runs the WHOLE transaction at
 * FULL (escalation rule, group-commit writer consults `batchDurabilityClass`).
 */

import type { Database } from 'bun:sqlite';
import { warn } from '../utils/logger.js';

/** The durability class of every table in `.swarm/swarm.db`. */
export const DURABILITY_CLASSES: Readonly<Record<string, 'full' | 'normal'>> = {
	// Terminal-state streams — FULL.
	qa_gate_profile: 'full',
	qa_gate_profile_identity: 'full',
	// #2668: session-level ratchet-tighter overrides are durable runtime
	// policy that must survive restart — same full-durability class as the
	// spec-level profile they tighten.
	qa_gate_session_override: 'full',
	task_checkpoint_receipt: 'full',
	coordination_event: 'full',
	coordination_state: 'full',
	coordination_lease: 'full',
	coordination_import: 'full',
	// Plan-ledger event bytes, terminal projection state, and import markers are
	// authoritative and must commit together at synchronous=FULL (#2484).
	plan_ledger_event: 'full',
	plan_ledger_state: 'full',
	plan_ledger_import: 'full',
	// Operational / diagnostic — NORMAL.
	insight_candidate: 'normal',
	phase_report: 'normal',
	project_constraints: 'normal',
	migration_failures: 'normal',
	schema_migrations: 'normal',
	// D3 observability sink (#2482) — rebuildable query authority; the
	// bounded `.swarm/telemetry.jsonl` stream remains the operational record.
	observability_event: 'normal',
	observability_sink_health: 'normal',
	observability_import: 'normal',
};

/** Escalation rule: any full-class op makes the whole batch full-class. */
export function batchDurabilityClass(
	classes: Iterable<'full' | 'normal'>,
): 'full' | 'normal' {
	for (const cls of classes) {
		if (cls === 'full') return 'full';
	}
	return 'normal';
}

/** Apply the `synchronous` pragma for a durability class. Cheap and idempotent. */
export function applySynchronousForClass(
	db: Database,
	cls: 'full' | 'normal',
): void {
	db.run(
		cls === 'full'
			? 'PRAGMA synchronous = FULL;'
			: 'PRAGMA synchronous = NORMAL;',
	);
}

/**
 * Run `fn` with the connection's `synchronous` pragma set for `cls`, restoring
 * NORMAL afterwards. `fn` is expected to complete its own transaction (or be
 * composed inside one); the pragma takes effect at commit time.
 *
 * The connection default is NORMAL (telemetry class), so restoring NORMAL — not
 * "the previous value" — is the correct post-condition: nothing outside the
 * foundation ever sets a different value on this connection.
 *
 * This low-level pragma helper does not own a transaction and therefore must
 * not be nested. Transactional callers use `withImmediateTransaction`, whose
 * owner tracking prevents a nested helper from lowering the outer commit's
 * durability.
 */
export function withDurabilityClass<T>(
	db: Database,
	cls: 'full' | 'normal',
	fn: () => T,
): T {
	applySynchronousForClass(db, cls);
	try {
		return fn();
	} finally {
		// Restore the telemetry-class default even on the throw path.
		applySynchronousForClass(db, 'normal');
	}
}

type TransactionOwner = {
	readonly durability: 'full' | 'normal';
	depth: number;
};

const transactionOwners = new WeakMap<Database, TransactionOwner>();

export type PostCommitErrorStep = 'restore_synchronous' | 'after_outer_commit';

export interface PostCommitFailure {
	readonly step: PostCommitErrorStep;
	readonly error: unknown;
}

export interface ImmediateTransactionHooks {
	beforeBegin?: (db: Database) => void;
	beforeOuterCommit?: (db: Database) => void;
	afterOuterCommit?: (db: Database) => void;
	/**
	 * Invoked for each failure that occurs AFTER a durable outer COMMIT
	 * (`restore_synchronous` or `after_outer_commit`). Post-commit errors are
	 * isolated so `withImmediateTransaction` never surfaces a durable commit as
	 * a thrown failure (issue #3932 F-b).
	 */
	onPostCommitError?: (failure: PostCommitFailure) => void;
}

export type ImmediateTransactionOutcome<T> =
	| {
			readonly status: 'committed';
			readonly value: T;
	  }
	| {
			readonly status: 'committed_with_post_commit_error';
			readonly value: T;
			readonly postCommitErrors: readonly PostCommitFailure[];
	  }
	| {
			readonly status: 'rolled_back';
			readonly error: unknown;
			readonly pragmaRestoreError?: unknown;
	  };

/**
 * Run a synchronous immediate transaction and return a typed outcome that
 * distinguishes a clean commit, a durable commit whose post-commit work
 * (`PRAGMA synchronous = NORMAL` restore or `afterOuterCommit`) failed, and a
 * rolled-back pre-commit failure (issue #3932 F-b).
 */
export function withImmediateTransactionOutcome<T>(
	db: Database,
	cls: 'full' | 'normal',
	fn: () => T,
	hooks: ImmediateTransactionHooks = {},
): ImmediateTransactionOutcome<T> {
	const owner = transactionOwners.get(db);
	if (owner) {
		if (cls === 'full' && owner.durability !== 'full') {
			return {
				status: 'rolled_back',
				error: new Error(
					'Cannot nest a FULL coordination transaction inside a NORMAL owner',
				),
			};
		}
		owner.depth += 1;
		try {
			const value = db.transaction(fn)();
			return { status: 'committed', value };
		} catch (error) {
			return { status: 'rolled_back', error };
		} finally {
			owner.depth -= 1;
		}
	}
	if (db.inTransaction) {
		return {
			status: 'rolled_back',
			error: new Error(
				'Refusing to nest inside an unknown non-coordination-owned transaction',
			),
		};
	}

	let syncEscalated = false;
	let ownerRegistered = false;
	let began = false;
	let committed = false;
	let value!: T;

	try {
		hooks.beforeBegin?.(db);
		applySynchronousForClass(db, cls);
		syncEscalated = true;
		transactionOwners.set(db, { durability: cls, depth: 1 });
		ownerRegistered = true;
		db.run('BEGIN IMMEDIATE');
		began = true;
		value = fn();
		hooks.beforeOuterCommit?.(db);
		db.run('COMMIT');
		committed = true;
	} catch (error) {
		if (began && !committed) {
			try {
				db.run('ROLLBACK');
			} catch {
				// Preserve the original transaction failure.
			}
		}
		if (ownerRegistered) {
			transactionOwners.delete(db);
		}
		let pragmaRestoreError: unknown;
		if (syncEscalated) {
			try {
				applySynchronousForClass(db, 'normal');
			} catch (restoreErr) {
				pragmaRestoreError = restoreErr;
			}
		}
		return pragmaRestoreError === undefined
			? { status: 'rolled_back', error }
			: { status: 'rolled_back', error, pragmaRestoreError };
	}

	// Durable commit succeeded (`committed === true`). Release transaction
	// ownership immediately and isolate every post-commit step so a failure
	// after COMMIT can never surface a durable commit as a thrown failure.
	transactionOwners.delete(db);

	const postCommitErrors: PostCommitFailure[] = [];

	try {
		applySynchronousForClass(db, 'normal');
	} catch (error) {
		postCommitErrors.push({ step: 'restore_synchronous', error });
	}

	if (hooks.afterOuterCommit) {
		try {
			hooks.afterOuterCommit(db);
		} catch (error) {
			postCommitErrors.push({ step: 'after_outer_commit', error });
		}
	}

	if (postCommitErrors.length > 0) {
		for (const failure of postCommitErrors) {
			warn(
				`[durability] post-commit ${failure.step} failed after durable COMMIT: ${
					failure.error instanceof Error
						? failure.error.message
						: String(failure.error)
				}`,
			);
			try {
				hooks.onPostCommitError?.(failure);
			} catch {
				// Never let a post-commit error observer turn a durable commit into a throw.
			}
		}
		return {
			status: 'committed_with_post_commit_error',
			value,
			postCommitErrors,
		};
	}

	return { status: 'committed', value };
}

/**
 * Run a synchronous immediate transaction without allowing a nested call to
 * lower the connection durability before the real outer commit (#2481).
 *
 * Pre-commit failures roll back and throw. Once `COMMIT` succeeds durably,
 * post-commit failures (`PRAGMA synchronous = NORMAL` restore or
 * `afterOuterCommit`) are isolated and reported via `hooks.onPostCommitError`
 * rather than thrown (issue #3932 F-b); callers that need the full
 * discriminated outcome directly can use `withImmediateTransactionOutcome`.
 */
export function withImmediateTransaction<T>(
	db: Database,
	cls: 'full' | 'normal',
	fn: () => T,
	hooks: ImmediateTransactionHooks = {},
): T {
	const outcome = withImmediateTransactionOutcome(db, cls, fn, hooks);
	if (outcome.status === 'rolled_back') {
		throw outcome.error;
	}
	return outcome.value;
}

export const _transactionInternals = {
	transactionOwners,
};
