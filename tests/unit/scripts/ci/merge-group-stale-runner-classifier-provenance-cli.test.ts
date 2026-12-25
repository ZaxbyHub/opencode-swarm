import { describe, expect, test } from 'bun:test';
import {
	acceptRunnerEvidence,
	isRunnerEvidenceFor,
	type JobSummary,
	type RunnerProvenance,
	runCli,
	runnerProvenance,
} from '../../../../scripts/ci/merge-group-stale-runner-classifier';

/** Evidence in this file is accepted for RUN; the classifier is told which run it is classifying. */
const classify = (jobs: unknown, logs?: ReadonlyMap<number, string>) =>
	classifyMergeGroupFailure(jobs as JobSummary[], logs, RUN);
const provenance = (job: JobSummary): RunnerProvenance =>
	runnerProvenance(job, RUN);

/*
 * How the classifier CLI establishes runner provenance for a switch-conditional
 * cell (PR #3969). `unit (macos-latest, 1..3)` are on the self-hosted pool only
 * while UNIT_MAC_POOL is 'on'; where a failing one of them ran has to come from
 * the run itself. `gh run view --json jobs` carries no runner fields, so the
 * CLI requests the job from the REST job endpoint. That response is evidence
 * only when it is bound to the exact job of the exact run and carries a usable
 * list of labels, and it reaches the job only through `acceptRunnerEvidence`.
 * Everything else leaves the cell unverified.
 */

const CHECKOUT_STEP =
	'Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const SIGNATURE =
	'fatal: git upload-pack: not our ref 67fda011e4611d2824fc4363ae1da1564da1fcb0';
const SWITCH = 'UNIT_MAC_POOL';
const CELL = 'unit (macos-latest, 1)';
const CELL_ID = 25;
const RUN = '777';
const RUN_VIEW = ['run', 'view', RUN, '--json', 'jobs'];
const LOOKUP = ['api', `repos/{owner}/{repo}/actions/jobs/${CELL_ID}`];
const LOG_FETCH = ['api', `repos/{owner}/{repo}/actions/jobs/${CELL_ID}/logs`];
const POOL = ['self-hosted', 'macOS', 'ARM64'];

function checkoutDeath(name: string, databaseId: number): JobSummary {
	return {
		name,
		databaseId,
		status: 'completed',
		conclusion: 'failure',
		steps: [
			{ name: 'Set up job', conclusion: 'success' },
			{ name: CHECKOUT_STEP, conclusion: 'failure' },
			{ name: 'Install dependencies', conclusion: 'skipped' },
		],
	};
}

function green(name: string, databaseId: number): JobSummary {
	return {
		name,
		databaseId,
		status: 'completed',
		conclusion: 'success',
		steps: [
			{ name: 'Set up job', conclusion: 'success' },
			{ name: CHECKOUT_STEP, conclusion: 'success' },
		],
	};
}

interface Options {
	/** What the REST job endpoint returns; a function so it can inspect the args. */
	rest?: unknown | ((args: string[]) => unknown);
	/** What the REST job logs endpoint returns. */
	log?: string;
	payloadJobs?: unknown;
}

/**
 * The CLI's exit code. A throw from the CLI is reported as a failed assertion
 * (it must degrade on any input), never left to crash the test.
 */
function run(io: ReturnType<typeof harness>['io'], runId = RUN): number {
	let threw: unknown;
	let code = -1;
	try {
		code = runCli(['--run', runId], io);
	} catch (error) {
		threw = error;
	}
	expect(threw, 'the CLI threw').toBeUndefined();
	return code;
}

function harness(options: Options = {}) {
	const calls: string[][] = [];
	const out: string[] = [];
	const io = {
		ghJson(args: string[]): unknown {
			calls.push(args);
			if (args[0] === 'run') return { jobs: options.payloadJobs ?? jobs() };
			if (args[0] === 'api') {
				return typeof options.rest === 'function'
					? (options.rest as (a: string[]) => unknown)(args)
					: options.rest;
			}
			throw new Error(`unexpected gh json call: ${args.join(' ')}`);
		},
		ghText(args: string[]): string {
			calls.push(args);
			if (args[0] === 'api') return options.log ?? '';
			throw new Error(`unexpected gh text call: ${args.join(' ')}`);
		},
		log(line: string) {
			out.push(line);
		},
		err() {},
	};
	return { calls, out, io };
}

const jobs = () => [checkoutDeath(CELL, CELL_ID), green('detect-release', 1)];
const bound = (labels: unknown): unknown => ({
	id: CELL_ID,
	run_id: Number(RUN),
	labels,
});

describe('runner evidence is accepted only when bound to the exact job and run', () => {
	test('a bound response with a usable list of string labels is evidence', () => {
		expect(isRunnerEvidenceFor(bound(POOL), CELL_ID, RUN)).toBe(true);
		expect(isRunnerEvidenceFor(bound(['macos-latest']), CELL_ID, RUN)).toBe(
			true,
		);
		// The run id arrives as a JSON number and may also be spelled as text.
		expect(
			isRunnerEvidenceFor(
				{ id: CELL_ID, run_id: RUN, labels: ['self-hosted'] },
				CELL_ID,
				RUN,
			),
		).toBe(true);
	});

	test('null, a non-object, another job, another run, or a missing id is not evidence', () => {
		for (const detail of [
			null,
			'self-hosted',
			42,
			{ id: CELL_ID + 1, run_id: 777, labels: ['self-hosted'] },
			{ id: CELL_ID, run_id: 778, labels: ['self-hosted'] },
			{ run_id: 777, labels: ['self-hosted'] },
			{ id: CELL_ID, labels: ['self-hosted'] },
			{ id: String(CELL_ID), run_id: 777, labels: ['self-hosted'] },
		]) {
			expect(
				isRunnerEvidenceFor(detail, CELL_ID, RUN),
				JSON.stringify(detail),
			).toBe(false);
		}
	});

	test('a record is evidence for no job whose id is not usable', () => {
		for (const jobId of [0, -1, 25.5, 2 ** 53, Number.NaN]) {
			const detail = { id: jobId, run_id: 777, labels: ['self-hosted'] };
			expect(isRunnerEvidenceFor(detail, jobId, RUN), String(jobId)).toBe(
				false,
			);
		}
	});

	test('a numeric run id is evidence only as an exact safe integer', () => {
		// A JSON number above the safe-integer range has already lost which run
		// it was: 2**53 prints back to itself, but so would a neighbouring id
		// after rounding. Such a record denotes no run exactly.
		const labels = ['self-hosted'];
		for (const [response, invoked] of [
			[9007199254740992, '9007199254740992'],
			[9007199254740992, '9007199254740993'],
			[777, '0777'],
			[777.5, '777.5'],
			[Number.NaN, 'NaN'],
			[undefined, 'undefined'],
		] as const) {
			expect(
				isRunnerEvidenceFor(
					{ id: CELL_ID, run_id: response, labels },
					CELL_ID,
					invoked,
				),
				`${response} vs ${invoked}`,
			).toBe(false);
		}
	});

	test('an absent, empty, sparse, nested, mixed or non-string label list is not evidence', () => {
		// `['self-hosted', , 'macOS']` has a hole; `every` steps over holes.
		const sparse = ['self-hosted', , 'macOS'];
		for (const labels of [
			undefined,
			null,
			'self-hosted',
			[],
			sparse,
			[['self-hosted'], null],
			['self-hosted', null],
			['self-hosted', 1],
			['self-hosted', ''],
			[{}],
		]) {
			expect(
				isRunnerEvidenceFor(bound(labels), CELL_ID, RUN),
				JSON.stringify(labels),
			).toBe(false);
		}
	});
});

describe('runner evidence reaches a job only through acceptRunnerEvidence', () => {
	test('attaches bound evidence to that job object, and to no copy of it', () => {
		const death = checkoutDeath(CELL, CELL_ID);
		expect(provenance(death)).toBe('unknown');
		expect(acceptRunnerEvidence(death, bound(POOL), RUN)).toBe(true);
		expect(provenance(death)).toBe('pool');
		// Nothing on the job carries the evidence to a copy, even a spread copy
		// under the same id; only the classifier's own normalized copy keeps it.
		expect(provenance({ ...death })).toBe('unknown');
		expect(Object.getOwnPropertySymbols(death)).toEqual([]);
	});

	test.each([
		[
			'a response for another job',
			{ id: CELL_ID + 1, run_id: 777, labels: POOL },
		],
		['a response for another run', { id: CELL_ID, run_id: 778, labels: POOL }],
		['a sparse list', bound(sparseList())],
		['an empty list', bound([])],
		['null', null],
	])('attaches nothing on %s', (_label, detail) => {
		const death = checkoutDeath(CELL, CELL_ID);
		expect(acceptRunnerEvidence(death, detail, RUN), _label).toBe(false);
		expect(provenance(death), _label).toBe('unknown');
	});

	test('attaches nothing to a job whose id is not usable', () => {
		for (const databaseId of [0, 2 ** 53]) {
			const death = checkoutDeath('memory-recall-regression', databaseId);
			expect(
				acceptRunnerEvidence(
					death,
					{ id: databaseId, run_id: 777, labels: POOL },
					RUN,
				),
			).toBe(false);
			// Unconditionally pool-routed by name, so the routing table decides.
			expect(provenance(death)).toBe('pool');
			expect(provenance({ ...death, name: CELL }), String(databaseId)).toBe(
				'unknown',
			);
		}
	});

	test('a serialized job carries no evidence, and no public property supplies it', () => {
		const death = checkoutDeath(CELL, CELL_ID);
		expect(acceptRunnerEvidence(death, bound(POOL), RUN)).toBe(true);
		expect(provenance(JSON.parse(JSON.stringify(death)))).toBe('unknown');
		const forged = {
			...checkoutDeath(CELL, CELL_ID),
			runnerLabels: POOL,
		};
		expect(provenance(forged)).toBe('unknown');
	});
});

function sparseList(): string[] {
	const labels = ['self-hosted'];
	labels.length = 2;
	return labels;
}

describe('the CLI attributes a conditional cell only on accepted runner evidence', () => {
	test('requests the cell from the REST job endpoint, then, for a pool cell, its log by id', () => {
		const { calls, out, io } = harness({ rest: bound(POOL), log: SIGNATURE });
		expect(run(io)).toBe(0);
		expect(calls).toEqual([RUN_VIEW, LOOKUP, LOG_FETCH]);
		expect(out[0]).toBe('runner-stale-clone run=777');
		expect(out[1]).toContain(
			`confirmed by unit (macos-latest, 1): ${SIGNATURE}`,
		);
	});

	test('does not fetch logs for a cell whose labels turn out hosted', () => {
		const { calls, out, io } = harness({
			rest: bound(['macos-latest']),
			log: SIGNATURE,
		});
		expect(run(io)).toBe(0);
		expect(calls).toEqual([RUN_VIEW, LOOKUP]);
		expect(out[0]).toBe('unknown run=777');
	});

	test('still requests a log for a conditional cell that failed after checkout, once pool labels are accepted', () => {
		const afterCheckout: JobSummary = {
			...checkoutDeath(CELL, CELL_ID),
			steps: [
				{ name: 'Set up job', conclusion: 'success' },
				{ name: CHECKOUT_STEP, conclusion: 'success' },
				{ name: 'Run tests', conclusion: 'failure' },
			],
		};
		const { calls, out, io } = harness({
			payloadJobs: [afterCheckout, green('detect-release', 1)],
			rest: bound(POOL),
			log: SIGNATURE,
		});
		expect(run(io)).toBe(0);
		expect(calls).toEqual([RUN_VIEW, LOOKUP, LOG_FETCH]);
		expect(out[0]).toBe('test-failure run=777');
		expect(out[1]).toBe(
			`reason: real work-phase failure in ${CELL}; pool legs not green: ${CELL} (failure)`,
		);
	});

	test('leaves the cell unverified when the request throws', () => {
		const { calls, out, io } = harness({
			rest: () => {
				throw new Error('unable to expand placeholder in path');
			},
			log: SIGNATURE,
		});
		expect(run(io)).toBe(0);
		expect(calls).toEqual([RUN_VIEW, LOOKUP]);
		expect(out[0]).toBe('unknown run=777');
		expect(out[1]).toContain(SWITCH);
		expect(out.join('\n')).not.toContain('runner-side');
	});

	test.each([
		[
			'a nested list that merely contains "self-hosted"',
			[['self-hosted'], null],
		],
		['an empty list', []],
		['a sparse list', sparseList()],
		['a mixed list', ['self-hosted', null]],
		['a missing list', undefined],
		['a non-array', 'self-hosted'],
	])('leaves the cell unverified on %s', (_label, labels) => {
		const { calls, out, io } = harness({ rest: bound(labels), log: SIGNATURE });
		expect(run(io)).toBe(0);
		// No log fetch: nothing places this cell on the pool.
		expect(calls).toEqual([RUN_VIEW, LOOKUP]);
		expect(out[0]).toBe('unknown run=777');
		expect(out[1]).toContain(SWITCH);
	});

	test.each([
		['another job', { id: CELL_ID + 1, run_id: 777, labels: ['self-hosted'] }],
		['another run', { id: CELL_ID, run_id: 778, labels: ['self-hosted'] }],
		['a record with no job id', { run_id: 777, labels: ['self-hosted'] }],
		['a non-object', 'self-hosted'],
		['null', null],
	])('leaves the cell unverified on a response for %s', (_label, detail) => {
		const { out, io } = harness({ rest: detail, log: SIGNATURE });
		expect(run(io)).toBe(0);
		expect(out[0]).toBe('unknown run=777');
	});

	test.each([
		['zero', 0],
		['negative', -1],
		['fractional', 25.5],
		['not a safe integer', 2 ** 53],
		['not a number', Number.NaN],
	])('makes no request for a job whose id is %s', (_label, databaseId) => {
		const { calls, out, io } = harness({
			payloadJobs: [
				checkoutDeath(CELL, databaseId),
				green('detect-release', 1),
			],
		});
		expect(run(io)).toBe(0);
		expect(calls).toEqual([RUN_VIEW]);
		expect(out[0]).toBe('unknown run=777');
	});

	test.each([
		[
			'a run id a JSON number has rounded from its neighbour',
			'9007199254740993',
			9007199254740992,
		],
		[
			'a run id at the safe-integer boundary',
			'9007199254740992',
			9007199254740992,
		],
	])('leaves the cell unverified on %s', (_label, invoked, responseRunId) => {
		const { out, io } = harness({
			rest: { id: CELL_ID, run_id: responseRunId, labels: ['self-hosted'] },
			log: SIGNATURE,
		});
		expect(run(io, invoked)).toBe(0);
		expect(out[0]).toBe(`unknown run=${invoked}`);
		expect(out[1]).toContain(SWITCH);
	});

	test('ignores runner labels that arrive in the run-view payload', () => {
		const injected = {
			...checkoutDeath(CELL, CELL_ID),
			runnerLabels: POOL,
		};
		const { calls, out, io } = harness({
			payloadJobs: [injected, green('detect-release', 1)],
			rest: bound(['macos-latest']),
			log: SIGNATURE,
		});
		expect(run(io)).toBe(0);
		// The payload's labels did not settle it: the request was still made,
		// and its hosted answer is what the verdict rests on.
		expect(calls).toEqual([RUN_VIEW, LOOKUP]);
		expect(out[0]).toBe('unknown run=777');
	});

	test('needs no runner request when only unconditionally pool-routed jobs fail', () => {
		const { calls, out, io } = harness({
			payloadJobs: [
				checkoutDeath('memory-recall-regression (macos-latest)', 8),
				green('detect-release', 1),
			],
			log: SIGNATURE,
		});
		expect(run(io)).toBe(0);
		expect(calls).toEqual([
			RUN_VIEW,
			['api', 'repos/{owner}/{repo}/actions/jobs/8/logs'],
		]);
		expect(out[0]).toBe('runner-stale-clone run=777');
	});
});

describe('a job id must denote exactly one job in the run', () => {
	test('two differently named rows sharing an id are both left unverified', () => {
		const { calls, out, io } = harness({
			payloadJobs: [
				checkoutDeath(CELL, CELL_ID),
				checkoutDeath('unit (macos-latest, 2)', CELL_ID),
				green('detect-release', 1),
			],
			rest: bound(POOL),
			log: SIGNATURE,
		});
		expect(run(io)).toBe(0);
		// One record cannot be both cells' evidence, so neither is requested.
		expect(calls).toEqual([RUN_VIEW]);
		expect(out[0]).toBe('unknown run=777');
		expect(out[1]).toContain(
			'checkout death with unknown runner in unit (macos-latest, 1), unit (macos-latest, 2)',
		);
	});

	test('no log is read for a pool job whose id another job shares', () => {
		const { calls, out, io } = harness({
			payloadJobs: [
				checkoutDeath('memory-recall-regression (macos-latest)', 8),
				checkoutDeath('memory-recall-regression', 8),
				green('detect-release', 1),
			],
			log: SIGNATURE,
		});
		expect(run(io)).toBe(0);
		expect(calls).toEqual([RUN_VIEW]);
		expect(out[0]).toBe('runner-stale-clone run=777');
		expect(out[1]).toContain(
			'log identity ambiguous for memory-recall-regression (macos-latest), memory-recall-regression (more than one job shares the id) — step evidence only',
		);
		expect(out[1]).not.toContain('confirmed by');
	});

	test('two jobs sharing only a display name each get their own log', () => {
		const { calls, out, io } = harness({
			payloadJobs: [
				checkoutDeath('memory-recall-regression (macos-latest)', 8),
				checkoutDeath('memory-recall-regression (macos-latest)', 9),
				green('detect-release', 1),
			],
			log: SIGNATURE,
		});
		expect(run(io)).toBe(0);
		expect(calls).toEqual([
			RUN_VIEW,
			['api', 'repos/{owner}/{repo}/actions/jobs/8/logs'],
			['api', 'repos/{owner}/{repo}/actions/jobs/9/logs'],
		]);
		expect(out[0]).toBe('runner-stale-clone run=777');
		expect(out[1]).toContain(
			'confirmed by memory-recall-regression (macos-latest): ' + SIGNATURE,
		);
	});
});
