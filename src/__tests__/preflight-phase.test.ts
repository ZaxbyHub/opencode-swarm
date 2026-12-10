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
import { canonicalMkdtemp } from '../../tests/helpers/tmpdir';
import type { Plan } from '../config/plan-schema';

function makePlan(phaseIds: number[], currentPhase?: number): Plan {
	return {
		schema_version: '1.0.0',
		title: 'Preflight Phase Test',
		swarm: 'test',
		current_phase: currentPhase,
		phases: phaseIds.map((id) => ({
			id,
			name: `Phase ${id}`,
			status: 'pending',
			tasks: [],
		})),
	} as Plan;
}

// Mock loadPlan. handlePreflightCommand imports `loadPlan` directly (there is no
// _internals seam for it), so a module mock is the only way to control it.
// #2532: preflight resolves the phase via getCurrentPhase(plan), which requires
// a full Plan shape (phases included) — the mock must return realistic plans.
const mockLoadPlan = mock<() => Promise<Plan | null>>();

// Mock the plan manager module BEFORE importing preflight-service so the direct
// `loadPlan` import inside handlePreflightCommand resolves to our mock.
mock.module('../plan/manager', () => ({
	loadPlan: mockLoadPlan,
}));

// Import after mocking. We intercept runPreflight through the `_internals` DI
// seam (see below) rather than mock.module: handlePreflightCommand invokes
// `_internals.runPreflight(...)`, so replacing the module-level export would NOT
// intercept the call — the real runPreflight would run and call loadPlan a
// second time via its evidence check, which is exactly the drift this test hit.
import {
	_internals,
	handlePreflightCommand,
	type PreflightReport,
} from '../services/preflight-service';

function makeReport(phase: number): PreflightReport {
	return {
		id: 'test-report',
		timestamp: Date.now(),
		phase,
		overall: 'pass',
		checks: [],
		totalDurationMs: 10,
		message: 'test',
	};
}

describe('handlePreflightCommand phase derivation', () => {
	let tempDir: string;
	let runPreflightSpy: ReturnType<
		typeof spyOn<typeof _internals, 'runPreflight'>
	>;

	beforeEach(async () => {
		tempDir = canonicalMkdtemp('preflight-phase-test-');
		// Create .swarm directory to pass validateDirectoryPath check in runPreflight
		await fs.promises.mkdir(path.join(tempDir, '.swarm'), { recursive: true });

		// Reset the loadPlan mock and install a fresh runPreflight spy per test.
		mockLoadPlan.mockReset();
		runPreflightSpy = spyOn(_internals, 'runPreflight');
	});

	afterEach(async () => {
		runPreflightSpy.mockRestore();
		try {
			await fs.promises.rm(tempDir, { force: true, recursive: true });
		} catch {
			// Ignore cleanup errors
		}
	});

	test('runPreflight is called with phase 3 when loadPlan returns plan with current_phase = 3', async () => {
		const plan = makePlan([1, 2, 3], 3);
		mockLoadPlan.mockResolvedValueOnce(plan);
		runPreflightSpy.mockResolvedValueOnce(makeReport(3));

		await handlePreflightCommand(tempDir, []);

		expect(mockLoadPlan).toHaveBeenCalledTimes(1);
		expect(runPreflightSpy).toHaveBeenCalledTimes(1);
		// The single loadPlan outcome is threaded through (no second load).
		expect(runPreflightSpy).toHaveBeenCalledWith(tempDir, 3, undefined, {
			plan,
		});
	});

	test('runPreflight is called with phase 1 when loadPlan returns null', async () => {
		mockLoadPlan.mockResolvedValueOnce(null);
		runPreflightSpy.mockResolvedValueOnce(makeReport(1));

		await handlePreflightCommand(tempDir, []);

		expect(mockLoadPlan).toHaveBeenCalledTimes(1);
		expect(runPreflightSpy).toHaveBeenCalledTimes(1);
		expect(runPreflightSpy).toHaveBeenCalledWith(tempDir, 1, undefined, {
			plan: null,
		});
	});

	test('runPreflight is called with phase 1 when loadPlan returns plan with current_phase = undefined', async () => {
		const plan = makePlan([1]);
		mockLoadPlan.mockResolvedValueOnce(plan);
		runPreflightSpy.mockResolvedValueOnce(makeReport(1));

		await handlePreflightCommand(tempDir, []);

		expect(mockLoadPlan).toHaveBeenCalledTimes(1);
		expect(runPreflightSpy).toHaveBeenCalledTimes(1);
		expect(runPreflightSpy).toHaveBeenCalledWith(tempDir, 1, undefined, {
			plan,
		});
	});
});

describe('handlePreflightCommand pre-plan readiness (clarify-preflight-readiness)', () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = canonicalMkdtemp('preflight-phase-preplan-');
		// Real .swarm directory with an effective native spec but NO plan
		// artifact: a genuine pre-plan state.
		fs.mkdirSync(path.join(tempDir, '.swarm'), { recursive: true });
		fs.writeFileSync(
			path.join(tempDir, '.swarm', 'spec.md'),
			'# Test Spec\n\nFR-001 MUST be covered by implementation evidence.\n',
		);
		mockLoadPlan.mockReset();
		mockLoadPlan.mockResolvedValue(null);
	});

	afterEach(async () => {
		try {
			await fs.promises.rm(tempDir, { force: true, recursive: true });
		} catch {
			// Ignore cleanup errors
		}
	});

	test('pre-plan command output fails with the exact pinned summary', async () => {
		// The real (unspied) runPreflight runs here: the command surface must
		// expose the pre-plan readiness failure, not an execution verdict.
		const markdown = await handlePreflightCommand(tempDir, []);

		expect(markdown).toContain('## Preflight Report');
		expect(markdown).toContain('❌ FAIL');
		expect(markdown).toContain('Execution not ready: no Swarm plan found');
		expect(markdown).not.toContain('Preflight passed');
		// One plan load for the whole command (phase derivation + readiness +
		// evidence share it).
		expect(mockLoadPlan).toHaveBeenCalledTimes(1);
	});

	test('a loadPlan throw reports an invalid plan store instead of rejecting', async () => {
		mockLoadPlan.mockReset();
		mockLoadPlan.mockRejectedValueOnce(new Error('plan store exploded'));

		const markdown = await handlePreflightCommand(tempDir, []);

		expect(markdown).toContain('❌ FAIL');
		expect(markdown).toContain(
			'Execution not ready: Swarm plan is unreadable or invalid',
		);
		expect(mockLoadPlan).toHaveBeenCalledTimes(1);
	});
});
