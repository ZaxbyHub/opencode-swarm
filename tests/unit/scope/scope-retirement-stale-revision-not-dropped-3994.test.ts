/**
 * AC6 (#3994 criterion 3) — the stale-revision retirement must never be
 * silently dropped.
 *
 * RED at base, GREEN after the fix.
 *
 * `tombstoneScopeBinding` compare-and-swaps on the revision it was handed.
 * When another process advanced the durable row between the renewal's CAS and
 * the retirement, that compare-and-swap sees a stale revision and the branch
 * returns `SCOPE_BINDING_STALE` with NOTHING recorded: no durable
 * deny-ledger entry, no in-memory overlay, the row left live with an
 * extended lease. The deny is silently dropped and the ended launch keeps a
 * live authorization.
 *
 * The issue allows two acceptable outcomes, and this check accepts either:
 *
 *   (i)  the generation is retired at its CURRENT revision (no live
 *        authoritative row remains for it), or
 *   (ii) a terminal deny-ledger entry exists for the generation.
 *
 * The same-process consequence is asserted as well: the ended launch's
 * binding must not resolve `found` afterwards, in the very process that
 * requested the retirement. Finally, the returned refusal must not claim the
 * generation "was retired" unless it really was — a refusal that reports a
 * retirement that did not happen is exactly the silent drop this criterion
 * forbids.
 *
 * Real stores only (no mock.module).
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
	refreshScopeBindingLease,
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

describe('scope-binding retirement at a stale revision — the deny is never dropped (AC6)', () => {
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

	/** Drain the microtask queue so the queued revision bump has committed. */
	async function flushMicrotasks(times = 8): Promise<void> {
		for (let index = 0; index < times; index += 1) await Promise.resolve();
	}

	test(
		'AC6: a stale-revision retirement leaves durable evidence (a retirement at the current revision, or a terminal deny) and never authorizes the ended launch',
		async () => {
			const claimed = await seedClaimedGeneration();
			let bump: { ok: boolean; revision?: number } | null = null;

			// The pre-CAS consult: the launch is still live here, and the
			// "other process" commits its terminal right after the consult
			// answers. The thenable queues the other process's committed
			// renewal so it lands after the caller's continuation (the CAS).
			_scopePersistenceInternals.consultLaunch = (async (input: unknown) => {
				expect(
					await realConsult(input as never),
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
				return {
					then(resolve: (value: null) => void) {
						resolve(null);
						queueMicrotask(() => {
							void refreshScopeBindingLease({
								directory: dir,
								bindingId: claimed.bindingId,
								generationId: claimed.generationId,
								expectedRevision: claimed.revision + 1,
								activeSessionId: CHILD,
								taskId: TASK,
							}).then((result) => {
								bump = result.ok
									? { ok: true, revision: result.value.revision }
									: { ok: false };
							});
						});
					},
				};
			}) as unknown as typeof realConsult;

			const renewal = await renewClaimedScopeBindingForDelegation({
				directory: dir,
				childSessionId: CHILD,
				taskId: TASK,
				dispatchCallId: CALL,
			});
			await flushMicrotasks();

			const rowAfter = authoritativeRow(dir, claimed.generationId);
			expect(
				bump?.ok,
				"premise: the other process's queued revision bump must commit successfully",
			).toBe(true);
			expect(
				rowAfter?.lifecycleState,
				'premise: the revision bump must leave a live authoritative row',
			).toBe('live');
			expect(
				rowAfter?.revision,
				'premise: the committed revision bump must advance the durable revision',
			).toBe(claimed.revision + 2);
			expect(
				renewal?.ok,
				'AC6: the renewal must be refused once the launch terminal has committed',
			).toBe(false);

			const denyEntry = readDenyEntry(dir, claimed.generationId);
			const noLiveRow = rowAfter === null || rowAfter.lifecycleState !== 'live';
			const terminalDeny = denyEntry?.kind === 'terminal';
			expect(
				noLiveRow || terminalDeny,
				'AC6: a retirement that hit a stale revision must leave durable evidence — either the generation is retired at its current revision, or a terminal deny-ledger entry exists for it',
			).toBe(true);

			// The same process that requested the retirement.
			const sameProcess = resolveAuthorizedScopeBindingDetailed({
				directory: dir,
				taskId: TASK,
				activeSessionId: CHILD,
			});
			expect(
				sameProcess.status,
				"AC6: the ended launch's binding must not resolve as found in the same process after the stale-revision retirement",
			).not.toBe('found');

			const message = renewal && !renewal.ok ? renewal.message : '';
			const claimsRetired = /was retired/i.test(message);
			expect(
				claimsRetired ? noLiveRow || terminalDeny : true,
				'AC6: the refusal must not claim the generation was retired unless it really was',
			).toBe(true);
		},
		TEST_TIMEOUT_MS,
	);
});
