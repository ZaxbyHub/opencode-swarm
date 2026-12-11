/**
 * Preflight pre-plan readiness (OpenSpec change: clarify-preflight-readiness,
 * task 1.1 / requirement "Preflight separates planning and execution
 * readiness").
 *
 * An effective spec (native .swarm/spec.md OR an OpenSpec projection) without
 * a Swarm plan must NOT be reported as execution-ready and must NEVER
 * aggregate to a pass: the preflight summary carries the exact pre-plan
 * readiness message and overall is 'fail'. An unreadable/invalid plan is not
 * a clean pre-plan state either — it fails with its own exact message.
 *
 * The planned-phase coverage gate (missing/malformed/incomplete coverage with
 * a loaded plan) and the no-spec control are preserved.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resetGlobalEventBus } from '../../../src/background/event-bus';
import { getSharedAutomationStatusArtifact } from '../../../src/background/status-artifact';
import { createPreflightIntegration } from '../../../src/services/preflight-integration';
import {
	formatPreflightMarkdown,
	handlePreflightCommand,
	runPreflight,
} from '../../../src/services/preflight-service';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

/** Pinned pre-plan readiness summaries (contract strings). */
const PIN_NO_PLAN = 'Execution not ready: no Swarm plan found';
const PIN_INVALID_PLAN =
	'Execution not ready: Swarm plan is unreadable or invalid';
/** Pinned req-coverage prerequisite diagnostics (full strings). */
const PIN_SKIP_NO_PLAN =
	'Requirement coverage not evaluable before a plan exists: no Swarm plan found';
const PIN_SKIP_INVALID_PLAN =
	'Requirement coverage not evaluable: Swarm plan is unreadable or invalid';

/** Focused config: the readiness contract is about plan-dependent checks,
 * so the non-plan checks are skipped to keep the fixtures deterministic.
 * Lint cannot be skipped and may pass/fail/error in a temp dir; none of the
 * assertions below depend on the lint outcome. */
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

/** Minimal effective OpenSpec projection: one capability spec with one
 * SHALL requirement (no native .swarm/spec.md). */
function writeOpenSpecProjection(dir: string): void {
	const specsDir = path.join(dir, 'openspec', 'specs', 'preflight-readiness');
	fs.mkdirSync(specsDir, { recursive: true });
	fs.writeFileSync(
		path.join(specsDir, 'spec.md'),
		[
			'## ADDED Requirements',
			'',
			'### Requirement: Preflight separates planning and execution readiness',
			'',
			'Preflight SHALL identify plan-dependent checks before a plan exists.',
			'',
		].join('\n'),
	);
}

/** A plan that loadPlan accepts (mirrors the shape used by the existing
 * preflight service fixtures). */
function writeValidPlan(dir: string): void {
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(dir, '.swarm', 'plan.json'),
		JSON.stringify({
			schema_version: '1.0.0',
			title: 'Test Plan',
			swarm: 'test-swarm',
			current_phase: 1,
			phases: [
				{
					id: 1,
					name: 'Phase 1',
					status: 'in_progress',
					tasks: [
						{
							id: '1.1',
							phase: 1,
							status: 'pending',
							size: 'small',
							description: 'Task 1.1',
							depends: [],
							files_touched: [],
						},
					],
				},
			],
		}),
	);
}

/** A plan.json on disk that loadPlan cannot load or migrate. */
function writeInvalidPlan(dir: string): void {
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(dir, '.swarm', 'plan.json'),
		'{ not valid json !!!',
	);
}

function writeCompleteCoverageReport(dir: string): void {
	fs.mkdirSync(path.join(dir, '.swarm', 'evidence'), { recursive: true });
	fs.writeFileSync(
		path.join(dir, '.swarm', 'evidence', 'req-coverage-phase-1.json'),
		JSON.stringify({
			success: true,
			phase: 1,
			totalRequirements: 1,
			coveredCount: 1,
			missingCount: 0,
			requirements: [{ id: 'FR-001', status: 'covered' }],
		}),
	);
}

function findCheck(
	report: Awaited<ReturnType<typeof runPreflight>>,
	type: string,
) {
	return report.checks.find((c) => c.type === type);
}

describe('Preflight pre-plan readiness', () => {
	let testDir: string;

	beforeEach(() => {
		resetGlobalEventBus();
		testDir = canonicalMkdtemp('preflight-preplan-');
	});

	afterEach(() => {
		removeTreeWithRetry(testDir);
		resetGlobalEventBus();
	});

	test('native spec + absent plan: overall fail with the exact pre-plan summary', async () => {
		writeNativeSpec(testDir);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(report.overall).toBe('fail');
		expect(report.message).toBe(PIN_NO_PLAN);
		const coverage = findCheck(report, 'req_coverage');
		// The coverage row is a prerequisite diagnostic, not a coverage result.
		expect(coverage?.status).toBe('skip');
		expect(coverage?.message).toBe(PIN_SKIP_NO_PLAN);
		expect(coverage?.details).toEqual({ reason: 'absent' });
		const evidence = findCheck(report, 'evidence');
		expect(evidence?.status).toBe('skip');
		expect(evidence?.message).toContain('No plan found');
		const markdown = formatPreflightMarkdown(report);
		expect(markdown).toContain(PIN_NO_PLAN);
		expect(markdown).toContain('❌ FAIL');
	});

	test('OpenSpec projection + absent plan: overall fail with the exact pre-plan summary', async () => {
		writeOpenSpecProjection(testDir);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(report.overall).toBe('fail');
		expect(report.message).toBe(PIN_NO_PLAN);
		expect(findCheck(report, 'req_coverage')?.status).toBe('skip');
		expect(findCheck(report, 'req_coverage')?.message).toBe(PIN_SKIP_NO_PLAN);
		expect(formatPreflightMarkdown(report)).toContain(PIN_NO_PLAN);
	});

	test('unreadable plan (malformed plan.json) + spec: overall fail with the invalid-plan summary', async () => {
		writeNativeSpec(testDir);
		writeInvalidPlan(testDir);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(report.overall).toBe('fail');
		expect(report.message).toBe(PIN_INVALID_PLAN);
		const coverage = findCheck(report, 'req_coverage');
		// Plan-dependent, so not evaluated — a diagnostic, not a coverage result.
		expect(coverage?.status).toBe('skip');
		expect(coverage?.message).toBe(PIN_SKIP_INVALID_PLAN);
		expect(coverage?.details).toEqual({ reason: 'invalid' });
		expect(formatPreflightMarkdown(report)).toContain(PIN_INVALID_PLAN);
	});

	test('unreadable plan without any spec is NOT a clean pre-plan state', async () => {
		// No spec at all: with the old aggregation this fixture could reach
		// overall 'pass' (every plan-dependent check skipped) even though the
		// plan store on disk is corrupt. It must fail closed.
		writeInvalidPlan(testDir);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(report.overall).toBe('fail');
		expect(report.message).toBe(PIN_INVALID_PLAN);
	});

	// Every plan-store artifact on its own marks an attempted plan: an
	// unloadable plan.md-only or plan-ledger.jsonl-only store is invalid,
	// never a clean pre-plan state. (A directory at plan.md is unreadable;
	// a READABLE plan.md is migrated by loadPlan — see the next test.)
	test('plan.md-only unreadable store + spec: invalid-plan summary', async () => {
		writeNativeSpec(testDir);
		fs.mkdirSync(path.join(testDir, '.swarm', 'plan.md'));

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(report.overall).toBe('fail');
		expect(report.message).toBe(PIN_INVALID_PLAN);
		expect(findCheck(report, 'req_coverage')?.message).toBe(
			PIN_SKIP_INVALID_PLAN,
		);
	});

	test('plan-ledger.jsonl-only unloadable store + spec: invalid-plan summary', async () => {
		writeNativeSpec(testDir);
		fs.writeFileSync(
			path.join(testDir, '.swarm', 'plan-ledger.jsonl'),
			'{ not json\n',
		);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(report.overall).toBe('fail');
		expect(report.message).toBe(PIN_INVALID_PLAN);
		expect(findCheck(report, 'req_coverage')?.message).toBe(
			PIN_SKIP_INVALID_PLAN,
		);
	});

	test('readable legacy plan.md-only store is migrated by loadPlan: not a readiness state', async () => {
		writeNativeSpec(testDir);
		fs.writeFileSync(
			path.join(testDir, '.swarm', 'plan.md'),
			'# Plan\n\nlegacy\n',
		);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		// loadPlan's legacy migration yields a loaded plan, so the readiness
		// branch does not fire; plan-dependent checks run normally.
		expect(report.message).not.toContain('Execution not ready');
		expect(findCheck(report, 'req_coverage')?.details?.reason).toBeUndefined();
	});

	test('valid plan + spec + complete coverage: no readiness failure (control)', async () => {
		writeNativeSpec(testDir);
		writeValidPlan(testDir);
		writeCompleteCoverageReport(testDir);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		expect(findCheck(report, 'req_coverage')?.status).toBe('pass');
		expect(report.message).not.toContain('Execution not ready');
	});

	test('valid plan + spec + missing coverage still fails the phase gate', async () => {
		writeNativeSpec(testDir);
		writeValidPlan(testDir);

		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		const coverage = findCheck(report, 'req_coverage');
		expect(coverage?.status).toBe('fail');
		expect(coverage?.message).toContain('missing but effective spec exists');
		expect(report.overall).toBe('fail');
		// A planned-phase coverage failure is reported as a check failure,
		// not as a pre-plan readiness state.
		expect(report.message).not.toContain('Execution not ready');
	});

	test('no spec + absent plan: existing no-spec control is preserved', async () => {
		const report = await runPreflight(testDir, 1, FOCUSED_CONFIG);

		const coverage = findCheck(report, 'req_coverage');
		expect(coverage?.status).toBe('skip');
		expect(coverage?.message).toContain('No effective spec found');
		expect(report.message).not.toContain('Execution not ready');
	});

	test('automated phase-trigger path records the pre-plan failure, not a success', async () => {
		// The phase-boundary automation handler derives its status-artifact
		// outcome from report.overall/message. Marking only the coverage row
		// skipped would let the aggregate pass — the pinned summary and the
		// forced 'fail' are what the trigger path must preserve.
		writeNativeSpec(testDir);
		const swarmDir = path.join(testDir, '.swarm');
		const { manager, cleanup } = createPreflightIntegration({
			automationConfig: {
				mode: 'hybrid',
				capabilities: {
					phase_preflight: true,
					plan_sync: false,
					config_doctor_on_startup: false,
					evidence_auto_summaries: false,
					decision_drift_detection: false,
				},
			},
			directory: testDir,
			swarmDir,
		});

		try {
			// Phase transition 0 -> 1 with one completed task crosses the
			// boundary (default threshold 1) and publishes preflight.requested.
			await manager.checkAndTrigger(1, 1, 1);

			const outcome =
				getSharedAutomationStatusArtifact(swarmDir).getSnapshot().lastOutcome;
			expect(outcome?.state).toBe('failure');
			expect(outcome?.message).toBe(PIN_NO_PLAN);
		} finally {
			cleanup();
		}
	});
});

describe('handlePreflightCommand pre-plan readiness', () => {
	let testDir: string;

	beforeEach(() => {
		resetGlobalEventBus();
		testDir = canonicalMkdtemp('preflight-preplan-cmd-');
	});

	afterEach(() => {
		removeTreeWithRetry(testDir);
		resetGlobalEventBus();
	});

	test('command output exposes the pre-plan readiness failure for a spec without a plan', async () => {
		// The command-tool surface (swarm_command 'preflight' / CLI 'run preflight')
		// renders formatPreflightMarkdown of the same report; the pinned summary
		// must be visible there and must not read as an execution success.
		writeNativeSpec(testDir);

		const markdown = await handlePreflightCommand(testDir, []);

		expect(markdown).toContain('## Preflight Report');
		expect(markdown).toContain('❌ FAIL');
		expect(markdown).toContain(PIN_NO_PLAN);
		expect(markdown).not.toContain('Preflight passed');
	});
});
