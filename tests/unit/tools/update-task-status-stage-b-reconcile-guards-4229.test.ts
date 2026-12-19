/**
 * Issue #4229 (plan B.4), guard branches of `reconcileStageBRouteResidue`
 * (the happy path and the no-op basics live in
 * update-task-status-stage-b-reconcile-4229.test.ts).
 *
 * Pins, each against durable bytes (a refusal writes nothing):
 *  - a review_route_router_error receipt never reconciles;
 *  - a residue without a recorded gates.pre_check never reconciles;
 *  - a durably test-engineer-exempt task drops unbound TE slots and reconciles;
 *  - a workflow generation rotated between the unlocked read and the locked
 *    transition is refused (stale expectedGeneration);
 *  - the under-lock receipt re-read refuses when the receipt is replaced or
 *    removed after the unlocked check.
 *
 * The receipt reader is not in the module's `_internals` seam, so the
 * between-check race is driven for real: the test holds the task's evidence
 * lock, starts the reconcile (its unlocked checks run synchronously up to the
 * lock wait), mutates the files, then releases the lock.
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
import { withTaskEvidenceLock } from '../../../src/evidence/task-file';
import {
	readTaskEvidence,
	recordGateEvidence,
} from '../../../src/gate-evidence';
import {
	buildReviewRouteRouterError,
	persistReviewRouteReceipt,
	routeReceiptPathForTask,
} from '../../../src/review/routing-enforcement';
import { reconcileStageBRouteResidue } from '../../../src/tools/update-task-status';
import * as logger from '../../../src/utils/logger';
import {
	durableState4229,
	type Fixture4229,
	HEAD,
	persistReceipt4229,
	routeBinding4229,
	setupFixture4229,
	TASK,
} from '../background/_stage-b-te-first-4229-helpers';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';

let fixture: Fixture4229 | undefined;

beforeEach(async () => {
	fixture = await setupFixture4229('stage-b-reconcile-guards-4229-');
});

afterEach(() => {
	mock.restore();
	fixture?.cleanup();
	fixture = undefined;
});

function evidenceFile(directory: string): string {
	return path.join(directory, '.swarm', 'evidence', `${TASK}.json`);
}

function patchEvidence(
	directory: string,
	patch: (raw: Record<string, any>) => void,
): void {
	const raw = JSON.parse(fs.readFileSync(evidenceFile(directory), 'utf8'));
	patch(raw);
	fs.writeFileSync(evidenceFile(directory), JSON.stringify(raw));
}

/** Both verdicts durable at reviewer_run; the route has `testEngineers` TE slots. */
async function seedResidue(
	directory: string,
	testEngineers = 1,
	boundRoles: readonly ('reviewer' | 'test_engineer')[] = [
		'test_engineer',
		'reviewer',
	],
): Promise<void> {
	await persistReceipt4229(directory, testEngineers);
	for (const role of ['test_engineer', 'reviewer'] as const) {
		await recordGateEvidence(directory, TASK, role, HEAD, undefined, {
			expectedGeneration: 1,
			...(boundRoles.includes(role)
				? { routeBinding: routeBinding4229(role, `rc-${role}`) }
				: {}),
			routeComplete: false,
		});
	}
	expect(await durableState4229(directory)).toBe('reviewer_run');
	await ensureSessionDrained(HEAD, directory);
}

async function persistRouterError(directory: string): Promise<void> {
	await persistReviewRouteReceipt({
		projectRoot: directory,
		receipt: buildReviewRouteRouterError({
			code: 'ROUTER_FAILED',
			sessionId: HEAD,
			taskId: TASK,
		}),
	});
}

/**
 * Run the reconcile with the evidence lock held: its unlocked checks complete
 * first, `mutate` then changes the world, and only then is the lock released
 * so the locked transition runs against the mutated state.
 */
async function reconcileAcrossMutation(
	directory: string,
	mutate: () => void | Promise<void>,
): Promise<boolean> {
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let locked!: () => void;
	const lockTaken = new Promise<void>((resolve) => {
		locked = resolve;
	});
	const holder = withTaskEvidenceLock(
		directory,
		TASK,
		'test-hold',
		async () => {
			locked();
			await held;
		},
	);
	await lockTaken;
	const pending = reconcileStageBRouteResidue(directory, TASK, HEAD);
	await mutate();
	release();
	await holder;
	return pending;
}

describe('#4229 reconcileStageBRouteResidue guards', () => {
	test('control: the unmutated residue reconciles (the guards below are the only reason for refusal)', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		expect(await reconcileAcrossMutation(directory, () => {})).toBe(true);
		expect(await durableState4229(directory)).toBe('tests_run');
	});

	test('a review_route_router_error receipt never reconciles', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		await persistRouterError(directory);
		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');

		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
			false,
		);

		expect(await durableState4229(directory)).toBe('reviewer_run');
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
	});

	test('a residue without a recorded gates.pre_check never reconciles', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		patchEvidence(directory, (raw) => {
			expect(raw.gates.pre_check).toBeDefined();
			delete raw.gates.pre_check;
		});
		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');
		expect(
			(await readTaskEvidence(directory, TASK))?.gates.pre_check,
		).toBeUndefined();

		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
			false,
		);

		expect(await durableState4229(directory)).toBe('reviewer_run');
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
	});

	test('a test-engineer-exempt task reconciles although its route lists unbound TE slots', async () => {
		const directory = fixture!.directory;
		// Two TE slots, only the reviewer bound: incomplete unless TE is exempt.
		await seedResidue(directory, 2, ['reviewer']);
		patchEvidence(directory, (raw) => {
			raw.test_engineer_exempt = true;
			raw.required_gates = raw.required_gates.filter(
				(gate: string) => gate !== 'test_engineer',
			);
		});
		expect((await readTaskEvidence(directory, TASK))?.required_gates).toContain(
			'reviewer',
		);

		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(true);

		expect(await durableState4229(directory)).toBe('tests_run');
	});

	test('control: the same unbound-slot route is refused without the exemption', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory, 2, ['reviewer']);
		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');

		expect(await reconcileStageBRouteResidue(directory, TASK, HEAD)).toBe(
			false,
		);
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
	});

	test('a generation rotated between the unlocked read and the locked transition is refused', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		let rotated = '';
		const warn = spyOn(logger, 'warn');
		const result = await reconcileAcrossMutation(directory, () => {
			patchEvidence(directory, (raw) => {
				raw.workflow.generation = raw.workflow.generation + 1;
			});
			rotated = fs.readFileSync(evidenceFile(directory), 'utf8');
		});

		expect(result).toBe(false);
		expect(await durableState4229(directory)).toBe('reviewer_run');
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(rotated);
		// Only the expectedGeneration guard produces this refusal reason.
		expect(
			warn.mock.calls.some((call) =>
				String(call[0]).includes(
					`Stage-B route reconciliation skipped for ${TASK}: TASK_WORKFLOW_GENERATION_MISMATCH: expected 1, current 2`,
				),
			),
		).toBe(true);
	});

	test('the under-lock re-read refuses a receipt replaced after the unlocked check', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');
		const warn = spyOn(logger, 'warn');

		const result = await reconcileAcrossMutation(directory, async () => {
			await persistRouterError(directory);
		});

		expect(result).toBe(false);
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
		expect(
			warn.mock.calls.some((call) =>
				String(call[0]).includes(
					'STAGE_B_RECONCILE_ABORTED: no authenticated review route receipt under the evidence lock',
				),
			),
		).toBe(true);
	});

	test('the under-lock re-read refuses a receipt removed after the unlocked check', async () => {
		const directory = fixture!.directory;
		await seedResidue(directory);
		const bytes = fs.readFileSync(evidenceFile(directory), 'utf8');
		const warn = spyOn(logger, 'warn');

		const result = await reconcileAcrossMutation(directory, () => {
			fs.rmSync(routeReceiptPathForTask(directory, HEAD, TASK));
		});

		expect(result).toBe(false);
		expect(await durableState4229(directory)).toBe('reviewer_run');
		expect(fs.readFileSync(evidenceFile(directory), 'utf8')).toBe(bytes);
		expect(
			warn.mock.calls.some((call) =>
				String(call[0]).includes('no authenticated review route receipt'),
			),
		).toBe(true);
	});
});
