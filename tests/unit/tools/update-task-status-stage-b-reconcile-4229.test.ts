/**
 * Issue #4229 (plan B.4): `reconcileStageBRouteResidue`, the completion path's
 * reconciliation of a durable reviewer_run that already holds every required
 * gate.
 *
 * Pins:
 *  - success: reviewer_run -> tests_run, persisted outcome stage_b_completed,
 *    transitionId `stage-b-route-reconcile:<taskId>:<generation>:<ms>`, live
 *    view advanced, idempotent (a second call does nothing);
 *  - unique transitionIds: two reconciliations under one frozen millisecond
 *    get consecutive, distinct stamps;
 *  - the lock-scoped abort: an incomplete route reaches beforeCommit and is
 *    aborted there (STAGE_B_RECONCILE_ABORTED), nothing is written;
 *  - no-ops: no receipt, enforcement disabled, no calling session;
 *  - placement (PC-7): external_git tasks and phases that do not require a
 *    reviewer are never reconciled by update_task_status(completed), although
 *    a direct call shows the same residue is reconcilable.
 * The council-mode placement leg is not exercised here (see the report).
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	readTaskEvidence,
	recordGateEvidence,
} from '../../../src/gate-evidence';
import { swarmState } from '../../../src/state';
import {
	executeUpdateTaskStatus,
	reconcileStageBRouteResidue,
} from '../../../src/tools/update-task-status';
import * as logger from '../../../src/utils/logger';
import { freezeClock } from '../../helpers/test-clock.js';
import {
	durableState4229,
	type Fixture4229,
	HEAD,
	liveState4229,
	persistReceipt4229,
	routeBinding4229,
	setupFixture4229,
	TASK,
} from '../background/_stage-b-te-first-4229-helpers';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';

const RECONCILE_ID = /^stage-b-route-reconcile:1\.1:1:(\d+)$/;
let fixture: Fixture4229 | undefined;

beforeEach(async () => {
	fixture = await setupFixture4229('stage-b-reconcile-4229-');
});

afterEach(() => {
	mock.restore();
	fixture?.cleanup();
	fixture = undefined;
});

function evidenceFile(directory: string): string {
	return path.join(directory, '.swarm', 'evidence', `${TASK}.json`);
}

/** The wedged residue: both verdicts durable at reviewer_run, route rows bound. */
async function seedResidue(
	directory: string,
	testEngineers = 1,
): Promise<void> {
	await persistReceipt4229(directory, testEngineers);
	for (const role of ['test_engineer', 'reviewer'] as const) {
		await recordGateEvidence(directory, TASK, role, HEAD, undefined, {
			expectedGeneration: 1,
			routeBinding: routeBinding4229(role, `rc-${role}`),
			routeComplete: false,
		});
	}
	expect(await durableState4229(directory)).toBe('reviewer_run');
	await ensureSessionDrained(HEAD, directory);
}

function rewritePlanTask(
	directory: string,
	patch: { task?: Record<string, unknown>; phase?: Record<string, unknown> },
): void {
	const planPath = path.join(directory, '.swarm', 'plan.json');
	const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
	Object.assign(plan.phases[0], patch.phase ?? {});
	Object.assign(plan.phases[0].tasks[0], patch.task ?? {});
	fs.writeFileSync(planPath, JSON.stringify(plan));
}

async function completeTask(directory: string): Promise<{ success?: boolean }> {
	return (await executeUpdateTaskStatus(
		{ task_id: TASK, status: 'completed', working_directory: directory },
		undefined,
		{ sessionID: HEAD } as never,
	)) as { success?: boolean };
}

describe('#4229 reconcileStageBRouteResidue', () => {
	test('reconciles a complete-route residue once, persisting the existing outcome', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		const before = await readTaskEvidence(directory, TASK);

		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(true);

		const after = await readTaskEvidence(directory, TASK);
		expect(after?.workflow?.state).toBe('tests_run');
		expect(after?.workflow?.lastOutcome).toBe('stage_b_completed');
		expect(after?.workflow?.lastTransitionId ?? '').toMatch(RECONCILE_ID);
		expect(after?.gates).toEqual(before!.gates);
		if (liveState4229() !== 'no-session') {
			expect(liveState4229()).toBe('tests_run');
		}

		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');
		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
			false,
		);
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
	});

	test('two reconciliations in one frozen millisecond get distinct, consecutive transitionIds', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		const restore = freezeClock({ fixedNow: 4_000_000_000_000 });
		let firstId = '';
		let secondId = '';
		try {
			expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
				true,
			);
			firstId =
				(await readTaskEvidence(directory, TASK))?.workflow?.lastTransitionId ??
				'';
			// Re-open the residue for a second reconciliation in the same ms.
			const raw = JSON.parse(fs.readFileSync(evidenceFile(directory), 'utf8'));
			raw.workflow.state = 'reviewer_run';
			fs.writeFileSync(evidenceFile(directory), JSON.stringify(raw));
			expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
				true,
			);
			secondId =
				(await readTaskEvidence(directory, TASK))?.workflow?.lastTransitionId ??
				'';
		} finally {
			restore();
		}
		const first = Number(RECONCILE_ID.exec(firstId)?.[1]);
		const second = Number(RECONCILE_ID.exec(secondId)?.[1]);
		expect(first).toBe(4_000_000_000_000);
		expect(second).toBe(first + 1);
	});

	test('an incomplete route is aborted under the evidence lock and writes nothing', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory, 2);
		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');
		const warn = spyOn(logger, 'warn');

		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
			false,
		);

		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
		const messages = warn.mock.calls.map((call) => String(call[0]));
		expect(
			messages.some(
				(message) =>
					message.includes('Stage-B route reconciliation skipped for 1.1') &&
					message.includes(
						'STAGE_B_RECONCILE_ABORTED: route is not complete under the evidence lock',
					) &&
					message.includes('ROUTE_RECEIPT_INCOMPLETE'),
			),
		).toBe(true);
	});

	test('no route receipt: no-op', async () => {
		const directory = fixture!.directory;
		for (const role of ['test_engineer', 'reviewer'] as const) {
			await recordGateEvidence(directory, TASK, role, HEAD, undefined, {
				expectedGeneration: 1,
				routeComplete: false,
			});
		}
		expect(await durableState4229(directory)).toBe('reviewer_run');
		await ensureSessionDrained(HEAD, directory);
		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');

		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
			false,
		);
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
	});

	test('route enforcement disabled: no-op even with a complete route', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		fs.writeFileSync(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({ review_routing: { enforce_receipts: false } }),
		);
		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');

		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
			false,
		);
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
	});

	test('no calling session, or a foreign session without a receipt: no-op', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');

		expect(await reconcileStageBRouteResidue(directory, TASK, undefined)).toBe(
			false,
		);
		expect(
			await reconcileStageBRouteResidue(directory, TASK, 'rotated-head-4229'),
		).toBe(false);
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
		expect(swarmState.agentSessions.has(HEAD)).toBe(true);
	});
});

describe('#4229 reconcile placement on update_task_status(completed) (PC-7)', () => {
	test('an external_git task is never reconciled', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		rewritePlanTask(directory, {
			task: {
				evidence_class: 'external_git',
				evidence_anchors: [
					{ command: 'git rev-parse HEAD', expect_prefix: 'a' },
				],
			},
		});

		await completeTask(directory);

		expect(await durableState4229(directory)).toBe('reviewer_run');
		// Control: the residue itself is reconcilable, so placement is the reason.
		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(true);
	});

	test('a phase that does not require a reviewer never enters the reconcile', async () => {
		// Such a phase completes through the existing QA-exempt path
		// (forcedCompletion) whatever the workflow state, so the durable end
		// state cannot show whether the reconcile ran. Observable instead: with
		// an INCOMPLETE route, entering the reconcile always logs its lock-scoped
		// abort; the completion call must not produce that line.
		const directory = fixture!.directory;
		await seedResidue(directory, 2);
		rewritePlanTask(directory, {
			phase: { required_agents: ['coder', 'test_engineer'] },
		});
		const warn = spyOn(logger, 'warn');
		const entered = () =>
			warn.mock.calls.some((call) =>
				String(call[0]).includes(
					'Stage-B route reconciliation skipped for 1.1',
				),
			);

		// Control first (the abort writes nothing, so the residue is unchanged):
		// a direct call on this residue does enter and abort.
		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
			false,
		);
		expect(entered()).toBe(true);
		expect(await durableState4229(directory)).toBe('reviewer_run');
		warn.mockClear();

		await completeTask(directory);
		expect(entered()).toBe(false);
	});

	test('a reviewer-gated task is reconciled and completes (AC5 path)', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);

		const result = await completeTask(directory);

		expect(result.success).toBe(true);
		expect(await durableState4229(directory)).toBe('complete');
	});
});
