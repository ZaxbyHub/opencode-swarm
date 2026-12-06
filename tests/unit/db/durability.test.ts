/**
 * Per-table durability classes (issue #2480 obligation 4): the class map is
 * total, FULL escalates over NORMAL in a batch, and the connection's
 * synchronous pragma is restored to NORMAL after a wrapped call.
 */

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	_transactionInternals,
	applySynchronousForClass,
	batchDurabilityClass,
	DURABILITY_CLASSES,
	withDurabilityClass,
	withImmediateTransaction,
} from '../../../src/db/durability.js';
import { closeProjectDb, getProjectDb } from '../../../src/db/project-db.js';
import {
	_internals as gateInternals,
	getOrCreateProfile,
	getOrCreateProfileForIdentity,
	lockProfile,
	setGates,
	setGatesForIdentity,
} from '../../../src/db/qa-gate-profile.js';
import {
	ensureTaskCheckpointReceipt,
	updateTaskCheckpointReceipt,
} from '../../../src/db/task-checkpoint-receipt.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

describe('DURABILITY_CLASSES', () => {
	test('covers every swarm.db table with a known class', () => {
		for (const cls of Object.values(DURABILITY_CLASSES)) {
			expect(cls === 'full' || cls === 'normal').toBe(true);
		}
		// Terminal-state streams are FULL — authoritative state never inherits
		// the rebuildable-index durability setting.
		expect(DURABILITY_CLASSES.task_checkpoint_receipt).toBe('full');
		expect(DURABILITY_CLASSES.qa_gate_profile).toBe('full');
		// Telemetry/operational stores are NORMAL.
		expect(DURABILITY_CLASSES.insight_candidate).toBe('normal');
		expect(DURABILITY_CLASSES.phase_report).toBe('normal');
	});
});

describe('batchDurabilityClass', () => {
	test('any full-class op escalates the whole batch', () => {
		expect(batchDurabilityClass(['normal', 'normal'])).toBe('normal');
		expect(batchDurabilityClass(['normal', 'full'])).toBe('full');
		expect(batchDurabilityClass(['full'])).toBe('full');
		expect(batchDurabilityClass([])).toBe('normal');
	});
});

describe('withDurabilityClass', () => {
	test('sets FULL during the wrapped call and restores NORMAL after', () => {
		const db = new Database(':memory:');
		db.run('PRAGMA synchronous = NORMAL;'); // normalize (memory DBs default FULL)
		const read = (): number =>
			db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()
				?.synchronous ?? -1;
		expect(read()).toBe(1);
		let inside = -1;
		withDurabilityClass(db, 'full', () => {
			inside = read();
		});
		expect(inside).toBe(2); // FULL
		expect(read()).toBe(1); // restored
		db.close();
	});

	test('restores NORMAL even when the wrapped call throws', () => {
		const db = new Database(':memory:');
		db.run('PRAGMA synchronous = NORMAL;');
		expect(() =>
			withDurabilityClass(db, 'full', () => {
				throw new Error('boom');
			}),
		).toThrow('boom');
		expect(
			db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()
				?.synchronous,
		).toBe(1);
		db.close();
	});

	test('applySynchronousForClass toggles the pragma directly', () => {
		const db = new Database(':memory:');
		applySynchronousForClass(db, 'full');
		expect(
			db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()
				?.synchronous,
		).toBe(2);
		applySynchronousForClass(db, 'normal');
		expect(
			db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()
				?.synchronous,
		).toBe(1);
		db.close();
	});
});

describe('withImmediateTransaction post-commit behavior — regression: durable commit never misreported as thrown failure (F-b)', () => {
	const runOutcome = _transactionInternals.withImmediateTransactionOutcome;
	let warnSpy: ReturnType<typeof spyOn>;

	beforeEach(() => {
		warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		warnSpy.mockRestore();
	});

	function warnings(): string[] {
		return warnSpy.mock.calls.map((call) => String(call[0]));
	}

	function probeCount(db: Database): number | undefined {
		return db
			.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM probe')
			.get()?.count;
	}

	function faultPragmaRestore(db: Database, message: string) {
		const realRun = db.run.bind(db);
		const state = { enabled: true, hits: 0 };
		db.run = ((sql: string, ...bindings: unknown[]) => {
			if (state.enabled && sql.includes('PRAGMA synchronous = NORMAL')) {
				state.hits += 1;
				throw new Error(message);
			}
			return realRun(sql, ...(bindings as []));
		}) as typeof db.run;
		return state;
	}

	test('isolates a throwing post-commit observer without throwing or rolling back', () => {
		// Previous code let hooks.afterOuterCommit throw after COMMIT succeeded,
		// surfacing a durable commit to the caller identically to a rollback.
		const db = new Database(':memory:');
		db.run('CREATE TABLE probe (value TEXT NOT NULL)');

		const result = withImmediateTransaction(
			db,
			'full',
			() => {
				db.run("INSERT INTO probe (value) VALUES ('committed')");
				return 'committed-ok';
			},
			{
				afterOuterCommit: () => {
					throw new Error('observer failed');
				},
			},
		);

		expect(result).toBe('committed-ok');
		expect(probeCount(db)).toBe(1);
		expect(
			db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()
				?.synchronous,
		).toBe(1);
		expect(_transactionInternals.transactionOwners.has(db)).toBe(false);
		// The isolated failure stays visible outside debug runs.
		expect(
			warnings().filter(
				(w) =>
					w.includes('CRITICAL-WARN') &&
					w.includes('post-commit after_outer_commit failed') &&
					w.includes('observer failed'),
			),
		).toHaveLength(1);
		db.close();
	});

	test('mutation-killed: faults post-commit PRAGMA synchronous restore at the real site without misreporting durable commit', () => {
		// Previous code called `applySynchronousForClass(db, 'normal')` unguarded
		// in `finally`, so a throw from the real pragma restore overrode the
		// returned result and surfaced a durable COMMIT as a thrown failure.
		const db = new Database(':memory:');
		db.run('CREATE TABLE probe (value TEXT NOT NULL)');
		const fault = faultPragmaRestore(
			db,
			'simulated post-commit pragma restore failure',
		);

		const result = withImmediateTransaction(db, 'full', () => {
			db.run("INSERT INTO probe (value) VALUES ('durable')");
			return 'durable-return';
		});

		expect(fault.hits).toBe(1);
		expect(result).toBe('durable-return');
		expect(probeCount(db)).toBe(1);
		expect(_transactionInternals.transactionOwners.has(db)).toBe(false);
		expect(
			warnings().filter(
				(w) =>
					w.includes('CRITICAL-WARN') &&
					w.includes('post-commit restore_synchronous failed') &&
					w.includes('simulated post-commit pragma restore failure'),
			),
		).toHaveLength(1);
		db.close();
	});

	test('a post-commit failure whose value cannot be stringified still never throws after COMMIT', () => {
		const db = new Database(':memory:');
		db.run('CREATE TABLE probe (value TEXT NOT NULL)');
		const unprintable = {
			toString(): string {
				throw new Error('toString exploded');
			},
		};

		const result = withImmediateTransaction(
			db,
			'full',
			() => {
				db.run("INSERT INTO probe (value) VALUES ('durable')");
				return 'still-committed';
			},
			{
				afterOuterCommit: () => {
					throw unprintable;
				},
			},
		);

		expect(result).toBe('still-committed');
		expect(probeCount(db)).toBe(1);
		expect(warnings().some((w) => w.includes('<unprintable error>'))).toBe(
			true,
		);
		db.close();
	});

	test('typed outcome distinguishes committed, committed_with_post_commit_error, and rolled_back', () => {
		const db = new Database(':memory:');
		db.run('CREATE TABLE probe (value TEXT NOT NULL)');

		// 1. Clean commit
		const clean = runOutcome(db, 'full', () => {
			db.run("INSERT INTO probe (value) VALUES ('clean')");
			return 1;
		});
		expect(clean).toEqual({ status: 'committed', value: 1 });

		// 2. Durable commit with both pragma restore and observer faulting
		const fault = faultPragmaRestore(db, 'restore fault');
		const partial = runOutcome(
			db,
			'full',
			() => {
				db.run("INSERT INTO probe (value) VALUES ('with-post-err')");
				return 2;
			},
			{
				afterOuterCommit: () => {
					throw new Error('observer fault');
				},
			},
		);

		expect(fault.hits).toBe(1);
		expect(partial.status).toBe('committed_with_post_commit_error');
		if (partial.status === 'committed_with_post_commit_error') {
			expect(partial.value).toBe(2);
			expect(partial.postCommitErrors.map((e) => e.step)).toEqual([
				'restore_synchronous',
				'after_outer_commit',
			]);
			expect((partial.postCommitErrors[0]?.error as Error).message).toBe(
				'restore fault',
			);
			expect((partial.postCommitErrors[1]?.error as Error).message).toBe(
				'observer fault',
			);
		}
		expect(probeCount(db)).toBe(2);

		// 3. Pre-commit throw rolls back and preserves the original error even if
		//    pragma restore also throws during rollback cleanup.
		const rolledBack = runOutcome(db, 'full', () => {
			db.run("INSERT INTO probe (value) VALUES ('rolled-back')");
			throw new Error('pre-commit failure');
		});

		expect(rolledBack.status).toBe('rolled_back');
		if (rolledBack.status === 'rolled_back') {
			expect((rolledBack.error as Error).message).toBe('pre-commit failure');
			expect((rolledBack.pragmaRestoreError as Error).message).toBe(
				'restore fault',
			);
		}
		expect(probeCount(db)).toBe(2);

		// 4. Through withImmediateTransaction, the same rollback throws the
		//    original error and reports the restore failure instead of dropping it.
		warnSpy.mockClear();
		expect(() =>
			withImmediateTransaction(db, 'full', () => {
				db.run("INSERT INTO probe (value) VALUES ('rolled-back-again')");
				throw new Error('rollback with restore fault');
			}),
		).toThrow('rollback with restore fault');
		expect(
			warnings().filter(
				(w) =>
					w.includes('CRITICAL-WARN') &&
					w.includes('PRAGMA synchronous restore failed after rollback') &&
					w.includes('restore fault'),
			),
		).toHaveLength(1);

		// 5. Clean rollback restores NORMAL and throws the original error.
		fault.enabled = false;
		expect(() =>
			withImmediateTransaction(db, 'full', () => {
				db.run("INSERT INTO probe (value) VALUES ('never-committed')");
				throw new Error('rollback me');
			}),
		).toThrow('rollback me');
		expect(probeCount(db)).toBe(2);
		expect(
			db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()
				?.synchronous,
		).toBe(1);
		expect(_transactionInternals.transactionOwners.has(db)).toBe(false);
		db.close();
	});

	test('nested calls report savepoint outcomes that the outer rollback can still undo', () => {
		const db = new Database(':memory:');
		db.run('CREATE TABLE probe (value TEXT NOT NULL)');
		const nested: Array<ReturnType<typeof runOutcome<unknown>>> = [];

		const outer = runOutcome(db, 'normal', () => {
			nested.push(runOutcome(db, 'full', () => 'refused'));
			nested.push(
				runOutcome(db, 'normal', () => {
					db.run("INSERT INTO probe (value) VALUES ('nested-ok')");
					return 'inner';
				}),
			);
			nested.push(
				runOutcome(db, 'normal', () => {
					db.run("INSERT INTO probe (value) VALUES ('nested-fail')");
					throw new Error('inner failure');
				}),
			);
			throw new Error('outer abort');
		});

		const [refused, innerOk, innerFail] = nested;
		expect(refused?.status).toBe('rolled_back');
		if (refused?.status === 'rolled_back') {
			expect((refused.error as Error).message).toBe(
				'Cannot nest a FULL coordination transaction inside a NORMAL owner',
			);
		}
		// A nested `committed` only released the savepoint ...
		expect(innerOk).toEqual({ status: 'committed', value: 'inner' });
		expect(innerFail?.status).toBe('rolled_back');
		if (innerFail?.status === 'rolled_back') {
			expect((innerFail.error as Error).message).toBe('inner failure');
		}
		// ... so the outer rollback still removes the nested write.
		expect(outer.status).toBe('rolled_back');
		expect(probeCount(db)).toBe(0);
		expect(_transactionInternals.transactionOwners.has(db)).toBe(false);
		db.close();
	});
});

// One real-handle spot check (the terminal-writer behaviors are pinned in
// src/db/project-db.test.ts + qa-gate-profile tests; here we only pin that
// a connection defaults back to NORMAL after foundation use).
describe('project connection default', () => {
	test('a connection sits at NORMAL after foundation writes', () => {
		const db = new Database(':memory:');
		db.run('PRAGMA synchronous = NORMAL;');
		withDurabilityClass(db, 'full', () => {
			db.run('CREATE TABLE IF NOT EXISTS probe (k TEXT)');
		});
		expect(
			db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()
				?.synchronous,
		).toBe(1);
		db.close();
	});
});

// #2480 implementation-review pin: the PUBLIC qa-gate-profile write paths
// (previously four of them bypassed the shared helper) must each escalate to
// synchronous=FULL during the write and restore NORMAL afterwards. The probe
// is `_internals.lastTxnSynchronous`, recorded inside withImmediateTransaction.
describe('qa-gate-profile public write paths escalate to FULL', () => {
	let dir: string;

	beforeEach(() => {
		dir = canonicalMkdtemp('durability-wiring-');
	});

	afterEach(() => {
		closeProjectDb(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	function assertEscalated(label: string): void {
		expect(gateInternals.lastTxnSynchronous, label).toBe(2);
		expect(
			getProjectDb(dir)
				.query<{ synchronous: number }, []>('PRAGMA synchronous')
				.get()?.synchronous,
			`${label} restores NORMAL`,
		).toBe(1);
	}

	test('getOrCreateProfile writes at FULL', () => {
		getOrCreateProfile(dir, 'plan-a', 'ts');
		assertEscalated('getOrCreateProfile');
	});

	test('setGates writes at FULL', () => {
		getOrCreateProfile(dir, 'plan-b');
		setGates(dir, 'plan-b', { reviewer: true });
		assertEscalated('setGates');
	});

	test('setGatesForIdentity writes at FULL', () => {
		getOrCreateProfileForIdentity(dir, { swarm: 's', title: 't' });
		setGatesForIdentity(dir, { swarm: 's', title: 't' }, { reviewer: true });
		assertEscalated('setGatesForIdentity');
	});

	test('lockProfile (the terminal transition) writes at FULL', () => {
		getOrCreateProfile(dir, 'plan-c');
		lockProfile(dir, 'plan-c', 7);
		assertEscalated('lockProfile');
	});

	test('task-checkpoint-receipt terminal update writes at FULL', () => {
		const receipt = ensureTaskCheckpointReceipt(dir, 'hash-x', 'task-1', 3);
		const descriptor = {
			planIdentityHash: receipt.plan_identity_hash,
			taskId: receipt.task_id,
			generation: receipt.generation,
			label: receipt.label,
			subject: 'test',
		};
		updateTaskCheckpointReceipt(dir, descriptor, 'committed', 'sha');
		// The receipt writers use withDurabilityClass directly; observe via the
		// connection's post-state (restored NORMAL) + the durable row itself.
		expect(
			getProjectDb(dir)
				.query<{ synchronous: number }, []>('PRAGMA synchronous')
				.get()?.synchronous,
		).toBe(1);
		const row = getProjectDb(dir)
			.query<{ state: string }, [string, string]>(
				'SELECT state FROM task_checkpoint_receipt WHERE plan_identity_hash = ? AND task_id = ?',
			)
			.get('hash-x', 'task-1');
		expect(row?.state).toBe('committed');
	});
});
