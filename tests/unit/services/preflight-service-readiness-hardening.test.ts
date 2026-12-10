/**
 * Preflight readiness hardening (clarify-preflight-readiness, PR #4135
 * review findings F-6, F-7, F-8).
 *
 * - F-6: the plan-artifact probe is lstat-based and fail-closed — a dangling
 *   symlink or any probe error other than ENOENT/ENOTDIR counts as a present
 *   artifact (so an unloadable store is 'invalid', never 'absent').
 * - F-7: a loadPlan throw is 'invalid' unconditionally, even with no plan
 *   artifact visible on disk.
 * - F-8: runPreflight calls loadPlan at most once, not at all when nothing
 *   consumes the plan, reuses a caller-supplied outcome, and turns an
 *   unexpected throw from the readiness probes into a fail-closed readiness
 *   error row instead of rejecting.
 *
 * All seams are `_internals` properties of preflight-service (AGENTS.md
 * invariant 7: DI over mock.module) and are restored after every test.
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
import { resetGlobalEventBus } from '../../../src/background/event-bus';
import {
	_internals,
	runPreflight,
} from '../../../src/services/preflight-service';
import { canCreateFileSymlink } from '../../helpers/file-symlink-capability';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const PIN_NO_PLAN = 'Execution not ready: no Swarm plan found';
const PIN_INVALID_PLAN =
	'Execution not ready: Swarm plan is unreadable or invalid';
const PIN_UNRESOLVED =
	'Execution not ready: plan/spec readiness could not be resolved';

const FILE_SYMLINKS_SUPPORTED = canCreateFileSymlink();

/** Non-plan checks skipped; the evidence check (a plan consumer) runs. */
const FOCUSED_CONFIG = {
	skipTests: true,
	skipSecrets: true,
	skipVersion: true,
};

function writeNativeSpec(dir: string): void {
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(dir, '.swarm', 'spec.md'),
		'# Test Spec\n\nFR-001 MUST be covered by implementation evidence.\n',
	);
}

function writeValidPlan(dir: string): void {
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(dir, '.swarm', 'plan.json'),
		JSON.stringify({
			schema_version: '1.0.0',
			title: 'Test Plan',
			swarm: 'test-swarm',
			current_phase: 1,
			phases: [{ id: 1, name: 'Phase 1', status: 'in_progress', tasks: [] }],
		}),
	);
}

function errnoError(code: string): NodeJS.ErrnoException {
	const error: NodeJS.ErrnoException = new Error(`${code}: probe`);
	error.code = code;
	return error;
}

let testDir: string;

beforeEach(() => {
	resetGlobalEventBus();
	testDir = canonicalMkdtemp('preflight-readiness-hardening-');
});

afterEach(() => {
	mock.restore();
	removeTreeWithRetry(testDir);
	resetGlobalEventBus();
});

describe('F-7: a loadPlan throw is invalid unconditionally', () => {
	test('throw with NO plan artifact and NO spec still fails as invalid', async () => {
		spyOn(_internals, 'loadPlan').mockRejectedValue(new Error('boom'));

		const readiness = await _internals.resolvePlanReadiness(testDir, {
			loadRequired: true,
		});
		expect(readiness).toEqual({ plan: null, state: 'invalid' });

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);
		expect(report.overall).toBe('fail');
		expect(report.message).toBe(PIN_INVALID_PLAN);
	});

	test('a caller-supplied throw outcome is invalid without another load', async () => {
		const loadSpy = spyOn(_internals, 'loadPlan');

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG, {
			error: new Error('loaded by caller and threw'),
		});

		expect(loadSpy).toHaveBeenCalledTimes(0);
		expect(report.overall).toBe('fail');
		expect(report.message).toBe(PIN_INVALID_PLAN);
	});
});

describe('F-8: loadPlan runs at most once and only when needed', () => {
	test('not called when nothing consumes the plan (evidence skipped, no spec, no artifact)', async () => {
		const loadSpy = spyOn(_internals, 'loadPlan');

		const report = await runPreflight(testDir, 1, {
			...FOCUSED_CONFIG,
			skipEvidence: true,
		});

		expect(loadSpy).toHaveBeenCalledTimes(0);
		expect(report.message).not.toContain('Execution not ready');
	});

	test('called once even with evidence skipped when a plan artifact exists', async () => {
		fs.mkdirSync(path.join(testDir, '.swarm', 'plan.json'), {
			recursive: true,
		});
		const loadSpy = spyOn(_internals, 'loadPlan');

		const report = await runPreflight(testDir, 1, {
			...FOCUSED_CONFIG,
			skipEvidence: true,
		});

		expect(loadSpy).toHaveBeenCalledTimes(1);
		expect(report.message).toBe(PIN_INVALID_PLAN);
	});

	test('called exactly once per run with the evidence check enabled', async () => {
		writeValidPlan(testDir);
		const loadSpy = spyOn(_internals, 'loadPlan');

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(loadSpy).toHaveBeenCalledTimes(1);
		const evidence = report.checks.find((c) => c.type === 'evidence');
		// The evidence check saw the threaded plan (not "No plan found").
		expect(evidence?.message).not.toContain('No plan found');
	});

	test('a caller-supplied outcome is reused: zero loads in runPreflight', async () => {
		writeNativeSpec(testDir);
		const loadSpy = spyOn(_internals, 'loadPlan');

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG, {
			plan: null,
		});

		expect(loadSpy).toHaveBeenCalledTimes(0);
		expect(report.message).toBe(PIN_NO_PLAN);
	});

	for (const seam of [
		'readEffectiveSpecSync',
		'resolvePlanReadiness',
	] as const) {
		test(`an unexpected ${seam} throw yields a fail-closed readiness error row`, async () => {
			writeNativeSpec(testDir);
			if (seam === 'readEffectiveSpecSync') {
				spyOn(_internals, seam).mockImplementation(() => {
					throw errnoError('EIO');
				});
			} else {
				spyOn(_internals, seam).mockRejectedValue(errnoError('EIO'));
			}

			// Must resolve, not reject.
			const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

			expect(report.overall).toBe('fail');
			expect(report.message).toBe(PIN_UNRESOLVED);
			const coverage = report.checks.find((c) => c.type === 'req_coverage');
			expect(coverage?.status).toBe('error');
			expect(coverage?.message).toBe(
				'Requirement coverage not evaluable: readiness could not be resolved (EIO: probe)',
			);
			expect(coverage?.details).toEqual({ reason: 'readiness_error' });
		});
	}
});

describe('F-6: lstat-based, fail-closed plan-artifact probe', () => {
	test('a non-ENOENT probe error counts as a present artifact (invalid)', async () => {
		writeNativeSpec(testDir);
		spyOn(_internals, 'loadPlan').mockResolvedValue(null);
		const realLstat = fs.lstatSync;
		spyOn(_internals, 'lstatSync').mockImplementation(((
			target: fs.PathLike,
		) => {
			if (String(target).endsWith('plan.json')) throw errnoError('EACCES');
			return realLstat(target);
		}) as typeof fs.lstatSync);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(report.message).toBe(PIN_INVALID_PLAN);
	});

	test('ENOENT/ENOTDIR for every artifact is a genuine absence', async () => {
		writeNativeSpec(testDir);
		spyOn(_internals, 'loadPlan').mockResolvedValue(null);
		let calls = 0;
		spyOn(_internals, 'lstatSync').mockImplementation((() => {
			calls++;
			throw errnoError(calls % 2 === 0 ? 'ENOTDIR' : 'ENOENT');
		}) as typeof fs.lstatSync);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(calls).toBe(3);
		expect(report.message).toBe(PIN_NO_PLAN);
	});

	test.skipIf(!FILE_SYMLINKS_SUPPORTED)(
		'a dangling plan.json symlink counts as a present artifact (invalid)',
		async () => {
			writeNativeSpec(testDir);
			fs.symlinkSync(
				path.join(testDir, 'missing-target.json'),
				path.join(testDir, '.swarm', 'plan.json'),
				'file',
			);

			const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

			expect(report.overall).toBe('fail');
			expect(report.message).toBe(PIN_INVALID_PLAN);
		},
	);
});
