/**
 * AC5 (#3994 criterion 2) — a failed retirement still leaves a durable deny.
 *
 * PRESERVING: GREEN at base and GREEN after the fix.
 *
 * When the post-CAS retirement cannot delete the durable row (here: an
 * injected SQLite DELETE-trigger fault on the coordination store), the
 * retirement must still leave durable deny evidence for the exact generation:
 * the existing deny-ledger, written in its own transaction so the failed
 * delete cannot roll it back. The binding read path must honor that entry in
 * a fresh process — the ended launch's generation must not authorize again
 * once the requesting process is gone.
 *
 * This is the branch the issue's summary got wrong ("the deny is only an
 * overlay in the same process"): the durable deny already exists at base, so
 * this check pins the behavior the fix must not regress while the stale-
 * revision branch (AC4 / AC6) is repaired.
 *
 * Real stores only (no mock.module): the fault is injected with a real
 * SQLite trigger on the real coordination store.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	buildBackgroundCompletionEventId,
	claimTerminalResult,
} from '../../../src/background/pending-delegations';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs, getProjectDb } from '../../../src/db/project-db';
import { clearScopeBindings } from '../../../src/scope/scope-binding';
import {
	_scopePersistenceInternals,
	renewClaimedScopeBindingForDelegation,
	resolveAuthorizedScopeBindingDetailed,
} from '../../../src/scope/scope-persistence';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import {
	authoritativeRow,
	CALL,
	CHILD,
	createClock,
	MINUTE,
	makeProject,
	NOW,
	seedClaimedBinding,
	seedLiveRound,
	seedPendingRecord,
	TASK,
} from '../background/scope-binding-renewal-fixtures';

const TEST_TIMEOUT_MS = 20_000;

interface DenyLedgerEntry {
	bindingId: string;
	kind: string;
	revision: number;
	at: number;
	rowExpiresAt: number;
}

/** The durable deny-ledger entry for one generation (null when absent). */
function readDenyEntry(
	dir: string,
	generationId: string,
): DenyLedgerEntry | null {
	const row = getProjectDb(dir)
		.query(
			`SELECT payload FROM coordination_state
			 WHERE namespace = 'scope-binding-deny' AND entity_key = 'deny-ledger'`,
		)
		.get() as { payload: string } | undefined;
	if (!row) return null;
	const ledger = JSON.parse(row.payload) as {
		entries: Record<string, DenyLedgerEntry>;
	};
	return ledger.entries[generationId] ?? null;
}

describe('scope-binding retirement with a failed durable sink — durable deny (AC5)', () => {
	let dir = '';
	let plan: Plan;
	const clock = createClock();
	const realConsult = _scopePersistenceInternals.consultLaunch;

	beforeEach(() => {
		clock.set(NOW);
		({ dir, plan } = makeProject());
	});

	afterEach(() => {
		_scopePersistenceInternals.consultLaunch = realConsult;
		clearScopeBindings();
		clock.restore();
		closeAllProjectDbs();
		safeRmRecursive(dir);
	});

	async function seedClaimedGeneration() {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		return claimed;
	}

	function terminalInput(recordedAt: number) {
		return {
			eventId: buildBackgroundCompletionEventId({
				correlationId: CHILD,
				jobId: 'job_a',
				status: 'completed',
				resultDigest: 'digest',
			}),
			status: 'completed' as const,
			recordedAt,
			result: { chars: 0, truncated: false, digest: 'digest' },
		};
	}

	test(
		'AC5: a failed row delete still leaves a durable deny-ledger entry that a fresh process honors',
		async () => {
			const claimed = await seedClaimedGeneration();

			// The durable sink cannot complete: every DELETE of a scope-binding
			// coordination row aborts.
			const db = getProjectDb(dir);
			db.run(
				`CREATE TRIGGER fail_scope_retirement BEFORE DELETE ON coordination_state
				 WHEN OLD.namespace = 'scope-binding'
				 BEGIN SELECT RAISE(ABORT, 'injected retirement fault'); END`,
			);
			// The launch's terminal commits between the pre-CAS consult and the
			// CAS, so the renewal re-arms the lease and then retires it.
			_scopePersistenceInternals.consultLaunch = async (input) => {
				expect(
					await realConsult(input),
					'premise: the launch must still be live when the pre-CAS consult answers',
				).toBeNull();
				const terminal = await claimTerminalResult(
					dir,
					CHILD,
					terminalInput(NOW + 5 * MINUTE),
				);
				expect(
					terminal?.record.status,
					'premise: the launch terminal must have committed through the production terminalizer',
				).toBe('completed');
				return null;
			};

			const renewal = await renewClaimedScopeBindingForDelegation({
				directory: dir,
				childSessionId: CHILD,
				taskId: TASK,
				dispatchCallId: CALL,
			});
			db.run('DROP TRIGGER fail_scope_retirement');

			expect(
				renewal?.ok,
				'AC5: the renewal must be refused once the launch terminal has committed',
			).toBe(false);

			const entry = readDenyEntry(dir, claimed.generationId);
			expect(
				entry,
				'AC5: a failed durable retirement must still record a deny-ledger entry for the exact generation',
			).not.toBeNull();
			expect(
				entry?.kind,
				'AC5: the durable deny entry must be a terminal entry',
			).toBe('terminal');
			expect(
				entry?.bindingId,
				'AC5: the durable deny entry must belong to the retired generation',
			).toBe(claimed.bindingId);
			expect(
				entry?.at,
				'AC5: the durable deny entry must be written now, inside the deny-ledger TTL',
			).toBe(NOW);

			// A fresh process: no in-memory overlay, only the durable ledger.
			clearScopeBindings();
			closeAllProjectDbs();
			const resolution = resolveAuthorizedScopeBindingDetailed({
				directory: dir,
				taskId: TASK,
				activeSessionId: CHILD,
			});

			expect(
				resolution.status,
				'AC5: the durable deny entry must keep the retired generation unauthorized in a fresh process',
			).not.toBe('found');
		},
		TEST_TIMEOUT_MS,
	);
});
