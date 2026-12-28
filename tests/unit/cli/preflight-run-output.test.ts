/**
 * Installed CLI readiness output (OpenSpec change: clarify-preflight-readiness,
 * task 3.1).
 *
 * `opencode-swarm run preflight` (the built CLI bundle — the artifact an
 * installed user actually runs, `dist/cli/index.js`) must render the same
 * readiness contract as the command-tool surface
 * (`handlePreflightCommand`, the `/swarm preflight` / registry handler):
 *
 * - pre-plan (effective spec, no Swarm plan): overall FAIL with the exact
 *   pinned summary `Execution not ready: no Swarm plan found` — never a
 *   false execution success on either surface;
 * - planned-but-uncovered: the phase coverage gate failure is visible;
 * - covered: the requirement-coverage check passes and no readiness
 *   failure is reported;
 * - on every fixture the surfaces agree on the rendered Overall verdict
 *   (CLI parity with the host tool), and controlled secret-scan findings
 *   are redacted: raw fake values never appear in any output.
 *
 * Requires `bun run build` (CI builds before unit tests; locally, build
 * first). The CLI is spawned with the fixture as cwd because `run` resolves
 * its working directory from process.cwd().
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handlePreflightCommand } from '../../../src/services/preflight-service';
import { cliChildEnv } from '../../helpers/cli-child-env';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const ROOT = path.resolve(import.meta.dir, '..', '..', '..');
const CLI_JS = path.join(ROOT, 'dist', 'cli', 'index.js');

const PIN_NO_PLAN = 'Execution not ready: no Swarm plan found';
const COVERAGE_MISSING =
	'Requirement coverage report missing but effective spec exists';
// 16 chars: matches the api_key shape detector ({16,64}) but can never
// trip the high_entropy detector (value length >= 20).
const FAKE_KEY = 'fakekey012345678';

let prePlanDir: string;
let uncoveredDir: string;
let coveredDir: string;
/** Directories actually created by beforeAll (it may throw part-way). */
const createdDirs: string[] = [];

function createFixtureDir(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	createdDirs.push(dir);
	return dir;
}

beforeAll(() => {
	if (!fs.existsSync(CLI_JS)) {
		throw new Error(
			'dist/cli/index.js missing — run `bun run build` before this suite (CI builds before unit tests)',
		);
	}
	prePlanDir = createFixtureDir('preflight-installed-preplan-');
	uncoveredDir = createFixtureDir('preflight-installed-uncovered-');
	coveredDir = createFixtureDir('preflight-installed-covered-');
	buildFixtures();
});

afterAll(() => {
	// beforeAll may throw before (or between) the fixture creations; only
	// remove directories that were actually created.
	for (const dir of createdDirs.splice(0)) removeTreeWithRetry(dir);
});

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

/** Build the three isolated fixtures with independently controlled scans. */
function buildFixtures(): void {
	// Pre-plan: effective spec, no plan artifact, one controlled finding.
	writeNativeSpec(prePlanDir);
	fs.writeFileSync(
		path.join(prePlanDir, 'creds.txt'),
		`api_key = ${FAKE_KEY}\n`,
	);

	// Planned but uncovered: valid plan, no coverage report, one finding.
	writeNativeSpec(uncoveredDir);
	writeValidPlan(uncoveredDir);
	fs.writeFileSync(
		path.join(uncoveredDir, 'creds.txt'),
		`api_key = ${FAKE_KEY}\n`,
	);

	// Covered: valid plan + complete coverage report, clean scan.
	writeNativeSpec(coveredDir);
	writeValidPlan(coveredDir);
	writeCompleteCoverageReport(coveredDir);
	fs.writeFileSync(path.join(coveredDir, 'clean.txt'), 'clean\n');
}

/** Run the installed CLI (`opencode-swarm run preflight`) in a fixture. */
function runCli(fixtureDir: string): {
	stdout: string;
	stderr: string;
	status: number;
} {
	const proc = spawnSync('bun', [CLI_JS, 'run', 'preflight'], {
		cwd: fixtureDir,
		env: cliChildEnv(),
		stdio: ['ignore', 'pipe', 'pipe'],
		encoding: 'utf8',
		timeout: 60_000,
		maxBuffer: 10 * 1024 * 1024,
	});
	if (proc.error) {
		throw new Error(`CLI spawn failed: ${proc.error.message}`);
	}
	return {
		stdout: proc.stdout ?? '',
		stderr: proc.stderr ?? '',
		status: proc.status ?? -1,
	};
}

function overallLine(text: string): string {
	return (
		text.split('\n').find((line) => line.startsWith('**Overall**:')) ??
		'<no overall line>'
	);
}

describe('installed CLI vs command-tool preflight output', () => {
	test('pre-plan: both surfaces fail with the exact pinned summary and no execution success', async () => {
		const cli = runCli(prePlanDir);
		const tool = await handlePreflightCommand(prePlanDir, []);

		// The command executed and rendered a report; the verdict is content.
		expect(cli.status).toBe(0);
		expect(cli.stdout).toContain('## Preflight Report');
		expect(cli.stdout).toContain('**Overall**: ❌ FAIL');
		expect(cli.stdout).toContain(PIN_NO_PLAN);
		// No false execution success: the pass marker is absent.
		expect(cli.stdout).not.toContain('**Overall**: ✅ PASS');
		// Redaction: the controlled finding never leaks its raw value.
		expect(cli.stdout).not.toContain(FAKE_KEY);
		expect(cli.stderr).not.toContain(FAKE_KEY);

		// Command-tool surface renders the same contract.
		expect(tool).toContain('## Preflight Report');
		expect(tool).toContain('**Overall**: ❌ FAIL');
		expect(tool).toContain(PIN_NO_PLAN);
		expect(tool).not.toContain('**Overall**: ✅ PASS');
		expect(tool).not.toContain(FAKE_KEY);

		// Surface parity: identical Overall verdict rendering.
		expect(overallLine(cli.stdout)).toBe(overallLine(tool));
	});

	test('planned-but-uncovered: both surfaces show the coverage gate failure, not a readiness state', async () => {
		const cli = runCli(uncoveredDir);
		const tool = await handlePreflightCommand(uncoveredDir, []);

		expect(cli.status).toBe(0);
		expect(overallLine(cli.stdout)).toBe('**Overall**: ❌ FAIL');
		expect(cli.stdout).toContain(`**req_coverage**: ${COVERAGE_MISSING}`);
		// A planned-phase coverage failure is a check failure, not a
		// pre-plan readiness state.
		expect(cli.stdout).not.toContain('Execution not ready');
		expect(cli.stdout).not.toContain(FAKE_KEY);

		expect(tool).toContain(`**req_coverage**: ${COVERAGE_MISSING}`);
		expect(tool).not.toContain('Execution not ready');
		expect(tool).not.toContain(FAKE_KEY);

		expect(overallLine(cli.stdout)).toBe(overallLine(tool));
	});

	test('covered: both surfaces pass the coverage gate with no readiness failure', async () => {
		const cli = runCli(coveredDir);
		const tool = await handlePreflightCommand(coveredDir, []);

		expect(cli.status).toBe(0);
		expect(cli.stdout).toContain('✅ **req_coverage**');
		expect(cli.stdout).not.toContain('Execution not ready');
		expect(tool).toContain('✅ **req_coverage**');
		expect(tool).not.toContain('Execution not ready');
		expect(cli.stdout).not.toContain(FAKE_KEY);
		expect(tool).not.toContain(FAKE_KEY);

		// Surface parity: identical Overall verdict rendering.
		expect(overallLine(cli.stdout)).toBe(overallLine(tool));
	});
});
