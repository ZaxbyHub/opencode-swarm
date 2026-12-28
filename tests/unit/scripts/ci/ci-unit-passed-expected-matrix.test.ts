import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';
import {
	loadCiJobs,
	runStepScript,
	type StepRun,
	stepNamed,
} from '../../../helpers/workflow-step';

/*
 * unit-passed decides which unit cells must have reported. It takes that from
 * the detector values the `unit` job relays, never from the artifacts that
 * arrived: a cell that died before its upload must be missing, not unexpected.
 *
 * The real step script runs against a fixture download directory. The report
 * verifier itself is replaced by a recorder; its own rules (a missing or an
 * unexpected artifact fails) are pinned in
 * repository-validation-report-verifier-artifact-2675.test.ts.
 */

const jobs = loadCiJobs();
const RELAY = 'Publish the expected unit matrix';
const VERIFY = 'Verify unit validation matrix completeness';
const UBUNTU = 'ubuntu-latest';
const FULL = 'ubuntu-latest,macos-latest,windows-latest';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

function fixtureRoot(): string {
	const root = canonicalMkdtemp('unit-passed-');
	roots.push(root);
	return root;
}

interface Case {
	event: string;
	/** `needs.unit.outputs.touches-platform-paths`. */
	touches: string;
	/** `needs.unit.outputs.is-release`. */
	release?: string;
	result?: string;
	/** The runner labels whose ten artifacts arrived. */
	arrived: string[];
	/** The exit code of the report verifier. */
	verifierExit?: number;
}

function verify(input: Case): StepRun & { expectedOs: string | null } {
	const root = fixtureRoot();
	const cwd = path.join(root, 'work');
	const stubDir = path.join(root, 'stub');
	fs.mkdirSync(cwd);
	fs.mkdirSync(stubDir);
	fs.writeFileSync(
		path.join(stubDir, 'bun'),
		`#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "$RUNNER_TEMP/verifier-args"\nexit ${input.verifierExit ?? 0}\n`,
		{ mode: 0o755 },
	);
	for (const os of input.arrived) {
		for (let shard = 1; shard <= 10; shard += 1) {
			const dir = path.join(
				cwd,
				`unit-reports/repository-validation-unit-${os}-${shard}`,
			);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, `unit-shard-${shard}-0.json`), '{}');
		}
	}
	const step = stepNamed(jobs['unit-passed'], VERIFY);
	const run = runStepScript(step.run ?? '', {
		cwd,
		scratch: root,
		stubDir,
		env: {
			EVENT: input.event,
			UNIT_RESULT: input.result ?? 'success',
			TOUCHES_PLATFORM_PATHS: input.touches,
			IS_RELEASE: input.release ?? 'false',
		},
	});
	const argsFile = path.join(root, 'verifier-args');
	const args = fs.existsSync(argsFile)
		? fs.readFileSync(argsFile, 'utf8').split('\n')
		: [];
	const at = args.indexOf('--expected-os');
	return { ...run, expectedOs: at === -1 ? null : args[at + 1] };
}

describe('unit relays the detector values to unit-passed', () => {
	test('the relay is an unconditional step ahead of every step that can fail', () => {
		const steps = jobs.unit.steps;
		const at = steps.findIndex((step) => step.name === RELAY);
		expect(at).toBeGreaterThan(-1);
		expect(steps[at].if).toBeUndefined();
		// Only the self-hosted temp isolation may come first.
		expect(at).toBeLessThanOrEqual(1);
		expect(steps[at].env).toEqual({
			TOUCHES_PLATFORM_PATHS:
				'${{ needs.detect-paths.outputs.touches-platform-paths }}',
			IS_RELEASE: '${{ needs.detect-release.outputs.is-release }}',
		});
		// docs-only is not relayed: such a group still owes the full matrix.
		expect(jobs.unit.outputs).toEqual({
			'touches-platform-paths': `\${{ steps.${steps[at].id}.outputs.touches-platform-paths }}`,
			'is-release': `\${{ steps.${steps[at].id}.outputs.is-release }}`,
		});
	});

	test('the relay writes both values as they are', () => {
		const step = stepNamed(jobs.unit, RELAY);
		for (const [touches, release] of [
			['true', 'false'],
			['false', 'true'],
			['', ''],
		]) {
			const root = fixtureRoot();
			const run = runStepScript(step.run ?? '', {
				cwd: root,
				scratch: root,
				env: { TOUCHES_PLATFORM_PATHS: touches, IS_RELEASE: release },
			});
			expect(run.status).toBe(0);
			expect(run.outputs).toEqual([
				`touches-platform-paths=${touches}`,
				`is-release=${release}`,
			]);
		}
	});

	test('unit-passed reads the relayed values and nothing it does not declare', () => {
		expect(jobs['unit-passed'].needs).toEqual(['unit']);
		expect(stepNamed(jobs['unit-passed'], VERIFY).env).toEqual({
			EVENT: '${{ github.event_name }}',
			UNIT_RESULT: '${{ needs.unit.result }}',
			TOUCHES_PLATFORM_PATHS:
				'${{ needs.unit.outputs.touches-platform-paths }}',
			IS_RELEASE: '${{ needs.unit.outputs.is-release }}',
		});
	});
});

describe('the expected cells never depend on what arrived', () => {
	const all = FULL.split(',');
	const expectations: Array<[string, Case, string]> = [
		[
			'a pull request on a platform path owes the full matrix',
			{ event: 'pull_request', touches: 'true', arrived: all },
			FULL,
		],
		[
			'an ordinary pull request owes the Ubuntu cells',
			{ event: 'pull_request', touches: 'false', arrived: [UBUNTU] },
			UBUNTU,
		],
		[
			'a dispatched run owes the Ubuntu cells',
			{ event: 'workflow_dispatch', touches: 'false', arrived: [UBUNTU] },
			UBUNTU,
		],
		[
			'a merge group owes the full matrix although detect-paths says false (docs-only groups too)',
			{ event: 'merge_group', touches: 'false', arrived: all },
			FULL,
		],
		[
			'both platform OSes missing on a platform pull request is not an Ubuntu-only run',
			{ event: 'pull_request', touches: 'true', arrived: [UBUNTU] },
			FULL,
		],
		[
			'one OS missing on a platform pull request still owes the full matrix',
			{
				event: 'pull_request',
				touches: 'true',
				arrived: [UBUNTU, 'windows-latest'],
			},
			FULL,
		],
		[
			'one OS missing on a merge group still owes the full matrix',
			{
				event: 'merge_group',
				touches: 'false',
				arrived: [UBUNTU, 'macos-latest'],
			},
			FULL,
		],
		[
			'an empty value means the full matrix',
			{ event: 'pull_request', touches: '', release: '', arrived: [UBUNTU] },
			FULL,
		],
	];
	for (const [title, input, expected] of expectations) {
		test(title, () => {
			const run = verify(input);
			expect(run.status).toBe(0);
			expect(run.expectedOs).toBe(expected);
		});
	}
});

test('a report set that the verifier rejects fails the step', () => {
	const arrived = FULL.split(',');
	for (const event of ['pull_request', 'merge_group']) {
		const run = verify({ event, touches: 'true', arrived, verifierExit: 1 });
		expect(run.expectedOs).toBe(FULL);
		expect(run.status).toBe(1);
		expect(run.stdout).toContain('::error::');
	}
});

describe('no reports at all', () => {
	test('a release run that skipped its cells is the only no-op', () => {
		for (const event of ['pull_request', 'merge_group']) {
			const run = verify({
				event,
				touches: 'false',
				release: 'true',
				arrived: [],
			});
			expect(run.status).toBe(0);
			expect(run.expectedOs).toBeNull();
			expect(run.stdout).toContain('release run');
		}
	});

	test('a successful run that is not a release fails', () => {
		for (const release of ['false', '']) {
			for (const event of ['pull_request', 'merge_group']) {
				const run = verify({ event, touches: 'false', release, arrived: [] });
				expect(run.status).toBe(1);
				expect(run.stdout).toContain('::error::');
			}
		}
	});

	test('dead or skipped cells fail, with empty outputs or on a release', () => {
		for (const result of ['failure', 'cancelled', 'skipped']) {
			for (const release of ['', 'true']) {
				const run = verify({
					event: 'merge_group',
					touches: '',
					release,
					result,
					arrived: [],
				});
				expect(run.status).toBe(1);
				expect(run.stdout).toContain(result);
			}
		}
	});

	test('a release run that did upload reports has them verified', () => {
		const run = verify({
			event: 'merge_group',
			touches: 'false',
			release: 'true',
			arrived: [UBUNTU],
		});
		expect(run.expectedOs).toBe(FULL);
	});
});
