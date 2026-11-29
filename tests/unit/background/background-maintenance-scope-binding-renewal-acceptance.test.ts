/**
 * Acceptance tests for PR #3971 review round 2 at head a85892b8f: the three
 * executed falsifiers (tmp-falsifier/, PR review findings F-03, New-1,
 * New-2) converted to RED-until-fixed acceptance tests.
 *
 * Each test below pins the DESIRED behaviour the PR author committed to
 * deliver ("you defined the acceptance, we'll deliver the three fixes on
 * top"). All three FAIL at the PR head — each on its named acceptance
 * assertion (never on setup) — and may pass only once the matching fix
 * lands:
 *   F-03  a terminal that commits between Phase C's owner re-read
 *         (`_internals.readScopeRenewalOwner`) and the binding CAS
 *         (`_internals.renewClaimedScopeBinding`) must stop the renewal;
 *   New-1 with `maxRecords: 1`, an overdue untracked owner whose store
 *         record the bounded sweep never reached must not be renewed,
 *         whatever the sweep reached;
 *   New-2 (review round 4) once a failed teardown has requested
 *         exact-generation retirement, another process's renewal must not
 *         advance the row, and the revoked generation must not authorize
 *         again after the process that requested it restarts.
 *
 * Review round 4: the F-03 test drives the terminal commit before the
 * renewal starts, so the fresh launch consult the fix added sees it. A
 * terminal committed by another process after that consult returns and
 * before the binding CAS is still an open case; it needs a seam between
 * the two to be driven from a test.
 *
 * The "second process" is simulated exactly as in the falsifiers: the
 * `_internals` seams of `pending-delegations` (restored in afterEach), the
 * coordination store's entity-key row ordering, and the durable CAS entry
 * point (`refreshScopeBindingLease`). Shared fixtures are imported from
 * `scope-binding-renewal-fixtures.ts`, not forked.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
	_noteChildSessionEventAtForTesting,
	_resetChildActivityForTesting,
} from '../../../src/background/child-activity';
import {
	_internals,
	buildBackgroundCompletionEventId,
	claimTerminalResult,
	maintainBackgroundDelegations,
} from '../../../src/background/pending-delegations';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs, getProjectDb } from '../../../src/db/project-db';
import { clearScopeBindings } from '../../../src/scope/scope-binding';
import {
	_scopePersistenceInternals,
	clearScopeBindingFromDisk,
	refreshScopeBindingLease,
	resolveAuthorizedScopeBindingDetailed,
} from '../../../src/scope/scope-persistence';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import {
	authoritativeRow,
	CHILD,
	createClock,
	MINUTE,
	makeProject,
	NOW,
	renewalReasons,
	seedClaimedBinding,
	seedLiveRound,
	seedPendingRecord,
	TASK,
} from './scope-binding-renewal-fixtures';

const STALE_TIMEOUT_MS = 30 * MINUTE;
/** A committed renewal through the durable CAS extends the lease by this. */
const LEASE_TTL_MS = 60 * MINUTE;
/**
 * Process A's renewal-side deny (FB-001, already fixed): a deliberate
 * revocation/retirement overlay refuses at ANY revision.
 */
const OVERLAY_REFUSAL =
	'renewal refused: SCOPE_BINDING_STALE (Renewal refused: the generation carries a local revocation or retirement overlay.)';
/** The DEFECTIVE outcome every test below must stop. */
const REARMED = 'claimed binding lease re-armed';

describe('background maintenance scope-binding renewal — acceptance (PR #3971 round 2)', () => {
	let dir = '';
	let plan: Plan;
	const clock = createClock();
	const realRenew = _internals.renewClaimedScopeBinding;
	const realConsult = _scopePersistenceInternals.consultLaunch;

	async function seedLiveDispatch(): Promise<{
		claimed: Awaited<ReturnType<typeof seedClaimedBinding>>;
		reservationId: string;
	}> {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		return { claimed, reservationId };
	}

	beforeEach(() => {
		clock.set(NOW);
		_resetChildActivityForTesting();
		({ dir, plan } = makeProject());
	});

	afterEach(() => {
		_internals.renewClaimedScopeBinding = realRenew;
		_scopePersistenceInternals.consultLaunch = realConsult;
		clearScopeBindings();
		_resetChildActivityForTesting();
		clock.restore();
		closeAllProjectDbs();
		safeRmRecursive(dir);
	});

	it('a terminal that commits between the owner read and the CAS stops the renewal', async () => {
		// F-03: Phase C re-reads the owner record lock-free and then CAS-renews
		// the binding row. Inject "another process": the exact owner's terminal
		// transition commits through the production terminalizer
		// (`claimTerminalResult`, under the real store lock) after Phase C's
		// owner re-read and right before the CAS runs. Desired: the renewal
		// must not advance the binding once the owner's terminal has committed.
		const { claimed, reservationId } = await seedLiveDispatch();
		_internals.renewClaimedScopeBinding = async (input) => {
			const terminal = await claimTerminalResult(dir, CHILD, {
				eventId: buildBackgroundCompletionEventId({
					correlationId: CHILD,
					jobId: 'job_a',
					status: 'completed',
					resultDigest: 'digest',
				}),
				status: 'completed',
				recordedAt: NOW + 20 * MINUTE,
				result: { chars: 0, truncated: false, digest: 'digest' },
			});
			const terminalStatusAtCas = terminal?.record.status ?? null;
			// Premise guard: the interleaved terminal really committed before
			// the CAS ran.
			expect(
				terminalStatusAtCas,
				'premise: the owner terminal must have committed through claimTerminalResult between the owner read and the CAS',
			).toBe('completed');
			return realRenew(input);
		};

		clock.set(NOW + 20 * MINUTE);
		await maintainBackgroundDelegations(dir, {
			staleTimeoutMs: STALE_TIMEOUT_MS,
		});
		const reasons = renewalReasons(dir, reservationId);
		const row = authoritativeRow(dir, claimed.generationId);

		expect(
			reasons,
			'F-03: the renewal must be refused once the owner terminal has committed between the owner read and the CAS — the lease must not be re-armed for an ended launch',
		).not.toContain(REARMED);
		expect(
			row?.revision,
			'F-03: the binding revision must not advance once the owner terminal has committed',
		).toBe(claimed.revision);
		expect(
			row?.expiresAt,
			'F-03: the binding deadline must not move past the original deadline for an ended launch',
		).toBe(claimed.expiresAt);
	});

	it('a terminal that commits after the launch consult and before the CAS leaves no live re-armed authorization', async () => {
		// F-03 (review rounds 2-6): the test above commits the terminal before
		// the renewal starts, so the launch consult already sees it. This one
		// lets the consult answer "live" first, then commits the exact owner's
		// terminal through the production terminalizer, and only then lets the
		// CAS run. Desired: the ended launch's binding must not remain a live
		// authorization with an extended lease — whether the renewal is refused
		// outright or its effect is retired durably afterwards.
		const { claimed } = await seedLiveDispatch();
		_scopePersistenceInternals.consultLaunch = async (input) => {
			const refusal = await realConsult(input);
			// Premise guard: the launch was still live when the consult answered.
			expect(
				refusal,
				'premise: the launch consult must answer "live" before the interleaved terminal commits',
			).toBeNull();
			const terminal = await claimTerminalResult(dir, CHILD, {
				eventId: buildBackgroundCompletionEventId({
					correlationId: CHILD,
					jobId: 'job_a',
					status: 'completed',
					resultDigest: 'digest',
				}),
				status: 'completed',
				recordedAt: NOW + 20 * MINUTE,
				result: { chars: 0, truncated: false, digest: 'digest' },
			});
			expect(
				terminal?.record.status ?? null,
				'premise: the owner terminal must have committed after the consult and before the CAS',
			).toBe('completed');
			return refusal;
		};

		clock.set(NOW + 20 * MINUTE);
		await maintainBackgroundDelegations(dir, {
			staleTimeoutMs: STALE_TIMEOUT_MS,
		});
		const row = authoritativeRow(dir, claimed.generationId);
		expect(
			row !== null &&
				row.lifecycleState === 'live' &&
				row.expiresAt > claimed.expiresAt,
			"F-03: a terminal that committed after the launch consult must not leave the ended launch's binding live with an extended lease",
		).toBe(false);
		// A fresh process: no in-memory state, only what is durable.
		clearScopeBindings();
		closeAllProjectDbs();
		const authorization = resolveAuthorizedScopeBindingDetailed({
			directory: dir,
			taskId: TASK,
			activeSessionId: CHILD,
		}).status;
		expect(
			authorization,
			"F-03: after the owner terminal committed, no process may authorize the ended launch's generation",
		).not.toBe('found');
	});

	it('an overdue untracked owner is not renewed when the sweep slot was taken', async () => {
		// New-1: with maxRecords: 1, an unrelated stale record whose key sorts
		// first takes Phase A's sweep slot; the coder's own record (31 minutes
		// old against a 30-minute cutoff, child untracked) survives unswept,
		// is reserved in Phase B and re-arms the binding. Desired: an overdue
		// untracked owner is not renewed, whatever the sweep reached.
		const { claimed, reservationId } = await seedLiveDispatch();
		// The unrelated stale record lands FIRST in the coordination store
		// (rows are listed ORDER BY entity_key, and 'ses_0_unrelated' sorts
		// before CHILD's 'ses_a'), so the bounded sweep
		// (maxSweep = maxRecords = 1) spends its slot on it. Its reservation
		// id matches no reservation row, so it cannot influence Phase B.
		await seedPendingRecord(dir, 'res_unrelated', {
			correlationId: 'ses_0_unrelated',
			subagentSessionId: 'ses_0_unrelated',
			jobId: 'job_unrelated',
			callID: 'call_unrelated',
		});
		await seedPendingRecord(dir, reservationId);

		// T: the reservation lease is long expired and BOTH records are
		// 31 minutes old — past the stale cutoff. Only the sweep cap saves
		// the coder at this head.
		const at = NOW + 31 * MINUTE;
		clock.set(at);
		const result = await maintainBackgroundDelegations(dir, {
			staleTimeoutMs: STALE_TIMEOUT_MS,
			maxRecords: 1,
		});

		// Premise guard: exactly the unrelated record was swept; the coder's
		// overdue record survived the sweep only because the slot was consumed.
		expect(
			result.sweptStale,
			'premise: the unrelated stale record must have consumed the single sweep slot (maxRecords: 1)',
		).toBe(1);
		const reasons = renewalReasons(dir, reservationId);
		const row = authoritativeRow(dir, claimed.generationId);

		expect(
			reasons,
			'New-1: an overdue untracked owner (store record older than the stale cutoff) must not be renewed, whatever the sweep reached',
		).not.toContain(REARMED);
		expect(
			row?.revision,
			'New-1: the binding must not be re-armed for an owner whose record is past the stale cutoff',
		).toBe(claimed.revision);
		expect(
			row?.expiresAt,
			'New-1: the binding deadline must not be extended for an owner past the stale cutoff',
		).toBe(claimed.expiresAt);
	});

	it("a failed teardown's revoked generation is not revived by another process, nor after a restart", async () => {
		// New-2 (review round 4): after a failed teardown in process A (SQLite
		// DELETE-trigger fault), the row write failed but other durable writes
		// still succeed. Desired: once exact-generation retirement is requested,
		// another process's renewal cannot advance the row past it — the durable
		// CAS consults the requested retirement — and the request outlives the
		// process that made it: after a restart the revoked generation does not
		// authorize again. (The round-3 version of this test let the other
		// process's renewals commit and only asked that A's authorization deny
		// survive them; that accepted less than the finding required.)
		const { claimed } = await seedLiveDispatch();

		// Process A: teardown fails durably.
		const db = getProjectDb(dir);
		db.run(
			`CREATE TRIGGER fail_scope_retirement BEFORE DELETE ON coordination_state
			 WHEN OLD.namespace = 'scope-binding'
			 BEGIN SELECT RAISE(ABORT, 'injected retirement fault'); END`,
		);
		const teardown = clearScopeBindingFromDisk({
			directory: dir,
			binding: claimed,
		});
		expect(
			teardown.ok,
			'premise: the injected retirement fault must fail the durable teardown',
		).toBe(false);
		db.run('DROP TRIGGER fail_scope_retirement');
		// Premise guard: the durable row is still live at the old revision.
		expect(
			authoritativeRow(dir, claimed.generationId),
			'premise: the failed teardown must leave the durable row live at the original revision',
		).toMatchObject({
			lifecycleState: 'live',
			revision: claimed.revision,
		});

		// Process B: a renewal through the durable CAS, with no in-memory state.
		const renewal = await refreshScopeBindingLease({
			directory: dir,
			bindingId: claimed.bindingId,
			generationId: claimed.generationId,
			expectedRevision: claimed.revision,
			activeSessionId: CHILD,
			taskId: TASK,
		});
		expect(
			renewal.ok,
			'New-2: once exact-generation retirement is requested, another process renewal must not commit through the durable CAS',
		).toBe(false);
		expect(
			authoritativeRow(dir, claimed.generationId)?.revision,
			'New-2: the refused renewal must leave the row at the revision the retirement was requested against',
		).toBe(claimed.revision);

		// Process A restarts: its in-memory tombstone is gone; only durable
		// state remains.
		clearScopeBindings();
		closeAllProjectDbs();
		const authorization = resolveAuthorizedScopeBindingDetailed({
			directory: dir,
			taskId: TASK,
			activeSessionId: CHILD,
		}).status;
		expect(
			authorization,
			'New-2: a requested exact-generation retirement must outlive the process that requested it — the revoked generation must not authorize again after a restart',
		).not.toBe('found');
	});
});
