import { describe, expect, test } from 'bun:test';
import {
	AGGREGATE_CASCADE_STEPS,
	acceptRunnerEvidence,
	baseJobName,
	classifyMergeGroupFailure,
	isRoutedJob,
	isSwitchConditionalPoolCell,
	main,
	runCli,
	STALE_RUNNER_SIGNATURE,
} from '../../../../scripts/ci/merge-group-stale-runner-classifier';

/*
 * Stale-runner classifier positive contract (issue #3487 AC1, frozen check
 * C4). The fixture reproduces merge-group run 40542293866 (the 2026-10-27
 * incident) verbatim: the three failing routed jobs (quality, coverage,
 * memory-recall-regression ubuntu) each died at their
 * `Run actions/checkout@…` step with every later step skipped, the hosted
 * aggregate unit-passed failed only at its whitelisted report-verification
 * steps, the GitHub-hosted legs succeeded, and seven downstream jobs were
 * skipped. Step names are exact literals from the live payload — any future
 * ci.yml rename that would invalidate the evidence model must fail here.
 */

const CHECKOUT_STEP =
	'Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const NOT_OUR_REF_LINE =
	'fatal: git upload-pack: not our ref 67fda011e4611d2824fc4363ae1da1564da1fcb0';

interface FixtureStep {
	name: string;
	conclusion: string;
}

interface FixtureJob {
	name: string;
	databaseId: number;
	status: string;
	conclusion: string;
	steps: FixtureStep[];
}

function checkoutDeathJob(name: string, databaseId: number): FixtureJob {
	return {
		name,
		databaseId,
		status: 'completed',
		conclusion: 'failure',
		steps: [
			{ name: 'Set up job', conclusion: 'success' },
			{
				name: 'Isolate temp dir on self-hosted runners',
				conclusion: 'success',
			},
			{ name: CHECKOUT_STEP, conclusion: 'failure' },
			{ name: 'Install dependencies', conclusion: 'skipped' },
			{ name: 'Complete job', conclusion: 'success' },
		],
	};
}

function greenJob(name: string, databaseId: number): FixtureJob {
	return {
		name,
		databaseId,
		status: 'completed',
		conclusion: 'success',
		steps: [
			{ name: 'Set up job', conclusion: 'success' },
			{ name: CHECKOUT_STEP, conclusion: 'success' },
			{ name: 'Complete job', conclusion: 'success' },
		],
	};
}

function skippedJob(name: string, databaseId: number): FixtureJob {
	return {
		name,
		databaseId,
		status: 'completed',
		conclusion: 'skipped',
		steps: [],
	};
}

/** The 17-job incident shape (run 40542293866). */
function incidentJobs(): FixtureJob[] {
	return [
		greenJob('detect-release', 1),
		greenJob('detect-paths', 2),
		greenJob('memory-recall-regression (macos-latest)', 3),
		greenJob('release-owner-guard', 4),
		greenJob('memory-recall-regression (ubuntu-latest)', 5),
		greenJob('rust-sandbox-runner', 6),
		greenJob('memory-recall-regression (windows-latest)', 7),
		checkoutDeathJob('coverage-shard (2)', 8),
		{
			name: 'unit-passed',
			databaseId: 9,
			status: 'completed',
			conclusion: 'failure',
			steps: [
				{ name: 'Set up job', conclusion: 'success' },
				{ name: CHECKOUT_STEP, conclusion: 'success' },
				{
					name: 'Install dependencies for the report verifier',
					conclusion: 'success',
				},
				{ name: 'Check unit job result', conclusion: 'failure' },
				{ name: 'Download unit validation reports', conclusion: 'success' },
				{
					name: 'Verify unit validation matrix completeness',
					conclusion: 'failure',
				},
				{ name: 'Complete job', conclusion: 'success' },
			],
		},
		checkoutDeathJob('coverage-shard (5)', 10),
		skippedJob('php-validation', 11),
		skippedJob('package-check', 12),
		skippedJob('unit', 13),
		skippedJob('integration', 14),
		skippedJob('security', 15),
		skippedJob('coverage-shard', 16),
		skippedJob('smoke', 17),
	];
}

const INCIDENT_RUN = '40542293866';

/** The REST job record of a coverage shard that ran on the self-hosted pool. */
const poolRecord = (jobId: number) => ({
	id: jobId,
	run_id: Number(INCIDENT_RUN),
	labels: ['self-hosted', 'Linux', 'X64'],
});

/**
 * The incident with the runner labels of its two coverage-shard deaths
 * accepted. Those cells are switch-conditional (COVERAGE_HOSTED), so without
 * labels nothing places them on the pool.
 */
function incidentJobsOnPool(): FixtureJob[] {
	const jobs = incidentJobs();
	for (const job of jobs) {
		if (!job.name.startsWith('coverage-shard (')) continue;
		const detail = poolRecord(job.databaseId);
		expect(acceptRunnerEvidence(job, detail, INCIDENT_RUN)).toBe(true);
	}
	return jobs;
}

describe('merge-group stale-runner classifier positive (C4, issue #3487 AC1)', () => {
	test('incident shape + not-our-ref log → runner-stale-clone, never test-failure', () => {
		const result = classifyMergeGroupFailure(
			incidentJobsOnPool(),
			new Map([
				[
					8,
					`...\n${NOT_OUR_REF_LINE}\nThe process '/usr/bin/git' failed with exit code 128`,
				],
			]),
			INCIDENT_RUN,
		);
		expect(result.verdict).toBe('runner-stale-clone');
		expect(result.verdict).not.toBe('test-failure');
		expect(result.reason).toContain(NOT_OUR_REF_LINE);
		expect(result.reason).toContain('coverage-shard');
		expect(result.reason).toContain('7 downstream jobs skipped');
	});

	test('same shape with NO logs at all stays runner-stale-clone (step evidence is primary)', () => {
		const result = classifyMergeGroupFailure(
			incidentJobsOnPool(),
			undefined,
			INCIDENT_RUN,
		);
		expect(result.verdict).toBe('runner-stale-clone');
		expect(result.reason).toContain('no log signature fetched');
	});

	test('same shape with no runner labels is unknown: coverage may have run on hosted runners', () => {
		const result = classifyMergeGroupFailure(incidentJobs());
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toContain(
			'checkout death with unknown runner in coverage-shard (2), coverage-shard (5)',
		);
		expect(result.reason).toContain('COVERAGE_HOSTED');
	});

	test('signature regex accepts exactly 40 lowercase hex digits', () => {
		expect(STALE_RUNNER_SIGNATURE.test(NOT_OUR_REF_LINE)).toBe(true);
		expect(
			STALE_RUNNER_SIGNATURE.test(
				'fatal: git upload-pack: not our ref 67fda011e4611d2824fc4363ae1da1564da1fcb',
			),
		).toBe(false); // 39 hex
		expect(
			STALE_RUNNER_SIGNATURE.test(
				'fatal: git upload-pack: not our ref 67FDA011E4611D2824FC4363AE1DA1564DA1FCB0',
			),
		).toBe(false); // uppercase
		expect(
			STALE_RUNNER_SIGNATURE.test('fatal: git upload-pack: not our ref main'),
		).toBe(false);
	});

	test('routing table: unconditional pool jobs, and the switch-conditional cells', () => {
		expect(isRoutedJob('memory-recall-regression (ubuntu-latest)')).toBe(false);
		expect(isRoutedJob('memory-recall-regression (macos-latest)')).toBe(true);
		expect(isRoutedJob('memory-recall-regression (windows-latest)')).toBe(
			false,
		);
		// Every coverage shard is switch-conditional: COVERAGE_HOSTED decides.
		for (const shard of [1, 2, 3, 4, 5, 6]) {
			expect(isRoutedJob(`coverage-shard (${shard})`)).toBe(false);
			expect(isSwitchConditionalPoolCell(`coverage-shard (${shard})`)).toBe(
				true,
			);
		}
		expect(isSwitchConditionalPoolCell('coverage')).toBe(false);
		// The routing split moved these to GitHub-hosted runners: a checkout
		// death in one of them is never pool evidence.
		expect(isRoutedJob('quality')).toBe(false);
		// Sharded matrix cells read `(os, shard)`. Unit macOS cells up to the
		// bounded shard are switch-conditional: never unconditionally routed,
		// because where they ran depends on a variable this classifier cannot
		// see for a past run. Cells above the bound, and the ubuntu and
		// windows cells, are always GitHub-hosted: neither category claims them.
		for (const shard of [1, 2, 3]) {
			expect(isRoutedJob(`unit (macos-latest, ${shard})`)).toBe(false);
			expect(isSwitchConditionalPoolCell(`unit (macos-latest, ${shard})`)).toBe(
				true,
			);
		}
		for (const shard of [4, 5, 6]) {
			expect(isRoutedJob(`unit (macos-latest, ${shard})`)).toBe(false);
			expect(isSwitchConditionalPoolCell(`unit (macos-latest, ${shard})`)).toBe(
				false,
			);
		}
		expect(isRoutedJob('unit (ubuntu-latest, 3)')).toBe(false);
		expect(isRoutedJob('unit (windows-latest, 3)')).toBe(false);
		expect(isSwitchConditionalPoolCell('unit (ubuntu-latest, 1)')).toBe(false);
		expect(
			isSwitchConditionalPoolCell('memory-recall-regression (macos-latest)'),
		).toBe(false);
		expect(isRoutedJob('unit-passed')).toBe(false);
		expect(baseJobName('unit (windows-latest, 3)')).toBe('unit');
	});

	test('macos routed leg succeeding does not block the verdict (routed ≠ all-failing)', () => {
		// Already asserted structurally by the incident fixture (macos leg is
		// green there); pin the predicate composition explicitly too.
		const jobs = incidentJobsOnPool();
		const routed = jobs.filter((job) => isRoutedJob(job.name));
		expect(routed.some((job) => job.conclusion === 'success')).toBe(true);
		const result = classifyMergeGroupFailure(jobs, undefined, INCIDENT_RUN);
		expect(result.verdict).toBe('runner-stale-clone');
	});

	test('aggregate whitelist carries the exact ci.yml step literals', () => {
		expect(AGGREGATE_CASCADE_STEPS).toEqual([
			'Check unit job result',
			'Verify unit validation matrix completeness',
		]);
	});

	test('CLI: prints the verdict line and fetches runner labels and logs for EVERY failing pool job by databaseId', () => {
		const jsonCalls: string[][] = [];
		const textCalls: string[][] = [];
		const out: string[] = [];
		const io = {
			ghJson(args: string[]) {
				jsonCalls.push(args);
				if (args.join(' ') === 'run view 40542293866 --json jobs') {
					return { jobs: incidentJobs() };
				}
				const lookup = /\/actions\/jobs\/(\d+)$/.exec(args[1] ?? '');
				if (args[0] === 'api' && lookup) return poolRecord(Number(lookup[1]));
				throw new Error(`unexpected ghJson args: ${args.join(' ')}`);
			},
			ghText(args: string[]) {
				textCalls.push(args);
				return `...\n${NOT_OUR_REF_LINE}\n...`;
			},
			log(line: string) {
				out.push(line);
			},
			err(line: string) {
				out.push(`ERR: ${line}`);
			},
		};
		const code = runCli(['--run', '40542293866'], io);
		expect(code).toBe(0);
		expect(jsonCalls).toEqual([
			['run', 'view', '40542293866', '--json', 'jobs'],
			['api', 'repos/{owner}/{repo}/actions/jobs/8'],
			['api', 'repos/{owner}/{repo}/actions/jobs/10'],
		]);
		// Failing pool jobs: coverage-shard (2) (8), coverage-shard (5) (10).
		// The macos memory-recall leg (3) is routed and green — no fetch. unit-passed (9)
		// is hosted — no log fetch for it either.
		expect(textCalls).toEqual([
			['api', 'repos/{owner}/{repo}/actions/jobs/8/logs'],
			['api', 'repos/{owner}/{repo}/actions/jobs/10/logs'],
		]);
		expect(out[0]).toBe('runner-stale-clone run=40542293866');
		expect(out.some((line) => line.includes('reason:'))).toBe(true);
	});

	test('CLI: a cancelled coverage shard is named with the runner it was given, and gets no log request', () => {
		const calls: string[][] = [];
		const out: string[] = [];
		const cancelled = {
			...greenJob('coverage-shard (3)', 12),
			conclusion: 'cancelled',
		};
		// Not ended yet: no lookup may be made for it.
		const running = { ...greenJob('coverage-shard (4)', 13), conclusion: '' };
		const io = {
			ghJson(args: string[]) {
				calls.push(args);
				return args[0] === 'run'
					? { jobs: [greenJob('detect-release', 1), cancelled, running] }
					: poolRecord(12);
			},
			ghText(): string {
				throw new Error('no log may be requested');
			},
			log: (line: string) => out.push(line),
			err: (line: string) => out.push(`ERR: ${line}`),
		};
		expect(runCli(['--run', '40542293866'], io)).toBe(0);
		expect(calls).toEqual([
			['run', 'view', '40542293866', '--json', 'jobs'],
			['api', 'repos/{owner}/{repo}/actions/jobs/12'],
		]);
		expect(out.slice(0, 2)).toEqual([
			'unknown run=40542293866',
			'reason: no failures to classify; runner unknown, not green: coverage-shard (4) (); pool legs not green: coverage-shard (3) (cancelled)',
		]);
	});

	test('CLI: a runner lookup that gives no evidence says so on stderr, on one line', () => {
		const lookups: Array<[() => unknown, string]> = [
			[
				() => {
					throw new Error('HTTP 502\nforged line');
				},
				'runner lookup failed for coverage-shard (2): HTTP 502 forged line',
			],
			[() => null, 'no usable runner labels for coverage-shard (2)'],
		];
		for (const [lookup, message] of lookups) {
			const out: string[] = [];
			const errors: string[] = [];
			const io = {
				ghJson: (args: string[]) =>
					args[0] === 'run'
						? { jobs: [checkoutDeathJob('coverage-shard (2)', 8)] }
						: lookup(),
				ghText: () => '',
				log: (line: string) => out.push(line),
				err: (line: string) => errors.push(line),
			};
			expect(runCli(['--run', '40542293866'], io)).toBe(0);
			expect(errors).toEqual([message]);
			expect(out[0]).toBe('unknown run=40542293866');
		}
	});

	test('main(io, argv) propagates exit code 0 through process.exitCode', () => {
		const previous = process.exitCode;
		process.exitCode = 1;
		try {
			const io = {
				ghJson: () => ({ jobs: incidentJobs() }),
				ghText: () => NOT_OUR_REF_LINE,
				log: () => {},
				err: () => {},
			};
			main(io, ['--run', '40542293866']);
			expect(process.exitCode).toBe(0);
		} finally {
			process.exitCode = previous;
		}
	});

	test('usage: missing or non-numeric --run is an error (exit 1)', () => {
		const errors: string[] = [];
		const io = {
			ghJson: () => {
				throw new Error('must not be called');
			},
			ghText: () => '',
			log: () => {},
			err: (line: string) => errors.push(line),
		};
		expect(runCli([], io)).toBe(1);
		expect(runCli(['--run', 'abc'], io)).toBe(1);
		expect(errors.every((line) => line.includes('usage:'))).toBe(true);
	});
});

describe('every verdict reason carries the legs that are not green and the unverified deaths', () => {
	/** A job that ran past checkout; its last step and its conclusion are given. */
	const ran = (
		name: string,
		databaseId: number,
		last: string,
		conclusion = 'failure',
	): FixtureJob => ({
		name,
		databaseId,
		status: 'completed',
		conclusion,
		steps: [
			{ name: 'Set up job', conclusion: 'success' },
			{ name: CHECKOUT_STEP, conclusion: 'success' },
			{ name: 'Run tests', conclusion: last },
		],
	});

	test('the test-failure reason names a leg that ended cancelled', () => {
		const result = classifyMergeGroupFailure([
			checkoutDeathJob('coverage-shard (2)', 8),
			ran('memory-recall-regression (macos-latest)', 24, 'failure'),
			ran('smoke (macos-latest)', 41, 'cancelled', 'cancelled'),
		]);
		expect(result.verdict).toBe('test-failure');
		expect(result.reason).toContain(
			'hosted legs not green: smoke (macos-latest) (cancelled)',
		);
	});

	test('the evidence-gap reason names an unverified conditional checkout death', () => {
		const gap: FixtureJob = {
			name: 'coverage',
			databaseId: 30,
			status: 'completed',
			conclusion: 'failure',
			steps: [],
		};
		const result = classifyMergeGroupFailure([
			checkoutDeathJob('unit (macos-latest, 1)', 21),
			gap,
			greenJob('detect-release', 1),
		]);
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toContain('evidence gap: coverage');
		expect(result.reason).toContain(
			'checkout death with unknown runner in unit (macos-latest, 1)',
		);
		expect(result.reason).toContain('UNIT_MAC_POOL');
	});

	test('a run with no failing job still names the leg that did not end green', () => {
		const result = classifyMergeGroupFailure([
			greenJob('detect-release', 1),
			ran('smoke (macos-latest)', 41, 'cancelled', 'cancelled'),
		]);
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toBe(
			'no failures to classify; hosted legs not green: smoke (macos-latest) (cancelled)',
		);
	});
});
