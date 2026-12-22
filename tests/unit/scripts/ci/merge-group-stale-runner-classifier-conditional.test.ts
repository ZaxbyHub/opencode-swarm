import { describe, expect, test } from 'bun:test';
import {
	acceptRunnerEvidence,
	classifyMergeGroupFailure,
	type JobSummary,
	type RunnerProvenance,
	runnerProvenance,
} from '../../../../scripts/ci/merge-group-stale-runner-classifier';

/** Evidence in this file is accepted for RUN; the classifier is told which run it is classifying. */
const classify = (jobs: unknown, logs?: ReadonlyMap<number, string>) =>
	classifyMergeGroupFailure(jobs as JobSummary[], logs, RUN);
const provenance = (job: JobSummary): RunnerProvenance =>
	runnerProvenance(job, RUN);

/*
 * Switch-conditional cells and runner provenance (PR #3969). `unit (macos-latest,
 * 1..3)` run on the self-hosted pool only while UNIT_MAC_POOL is 'on'. The
 * variable's current value says nothing about where a past run executed, so
 * where a failing job ran has to come from the run itself: runner labels
 * accepted for that job by `acceptRunnerEvidence`. None of the inputs an
 * independent review used may become a pool repair instruction without them.
 */

const CHECKOUT_STEP =
	'Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const SIGNATURE =
	'fatal: git upload-pack: not our ref 67fda011e4611d2824fc4363ae1da1564da1fcb0';
const POOL_LABELS = ['self-hosted', 'macOS', 'ARM64'];
const HOSTED_LABELS = ['macos-latest'];
const SWITCH = 'UNIT_MAC_POOL';
const CELL = 'unit (macos-latest, 1)';
const RUN = '777';
const SET_UP = { name: 'Set up job', conclusion: 'success' };
const step = (name: string, conclusion: string) => ({ name, conclusion });

function job(
	name: string,
	databaseId: number,
	steps: Array<{ name: string; conclusion: string }>,
	extra: Partial<JobSummary> = {},
): JobSummary {
	return {
		name,
		databaseId,
		status: 'completed',
		conclusion: 'failure',
		steps,
		...extra,
	};
}

/** Offer `labels` as the job's runner evidence; they are kept only if they validate. */
function withEvidence(subject: JobSummary, labels: unknown): JobSummary {
	acceptRunnerEvidence(
		subject,
		{ id: subject.databaseId, run_id: Number(RUN), labels },
		RUN,
	);
	return subject;
}

function checkoutDeath(
	name: string,
	databaseId: number,
	labels?: unknown,
): JobSummary {
	const death = job(name, databaseId, [
		SET_UP,
		step(CHECKOUT_STEP, 'failure'),
		step('Install dependencies', 'skipped'),
	]);
	return labels === undefined ? death : withEvidence(death, labels);
}

function green(name: string, databaseId: number): JobSummary {
	return job(name, databaseId, [SET_UP, step(CHECKOUT_STEP, 'success')], {
		conclusion: 'success',
	});
}

function workFailure(name: string, databaseId: number): JobSummary {
	return job(name, databaseId, [
		SET_UP,
		step(CHECKOUT_STEP, 'success'),
		step('Run tests', 'failure'),
	]);
}

/** A leg that ran past checkout and ended on the given conclusion. */
function ended(
	name: string,
	databaseId: number,
	conclusion: string,
): JobSummary {
	return job(
		name,
		databaseId,
		[SET_UP, step(CHECKOUT_STEP, 'success'), step('Complete job', conclusion)],
		{ conclusion },
	);
}

const logsOf = (...entries: Array<[number, string]>): Map<number, string> =>
	new Map(entries);

function sparseList(): string[] {
	const labels = ['self-hosted'];
	labels.length = 2;
	return labels;
}

describe('runner provenance', () => {
	test('accepted runner labels decide, in either casing convention', () => {
		expect(provenance(checkoutDeath(CELL, 1, POOL_LABELS))).toBe('pool');
		expect(provenance(checkoutDeath(CELL, 1, ['Self-Hosted', 'X64']))).toBe(
			'pool',
		);
		expect(provenance(checkoutDeath(CELL, 1, HOSTED_LABELS))).toBe('hosted');
		// An empty list is the absence of evidence, not evidence of a hosted runner.
		expect(provenance(checkoutDeath(CELL, 1, []))).toBe('unknown');
	});

	test('without accepted labels the routing tables decide, and a conditional cell is unknown', () => {
		expect(
			provenance(checkoutDeath('memory-recall-regression (macos-latest)', 1)),
		).toBe('pool');
		expect(provenance(checkoutDeath('quality', 1))).toBe('hosted');
		for (const name of 'unit (macos-latest, 1)|unit (macos-latest, 3)|coverage-shard (1)|coverage-shard (6)'.split(
			'|',
		)) {
			expect(provenance(checkoutDeath(name, 1)), name).toBe('unknown');
		}
		const hosted = [
			'unit (macos-latest, 4)',
			'unit (macos-latest, 6)',
			'unit (ubuntu-latest, 1)',
			'unit (windows-latest, 1)',
			'unit-passed',
			'smoke (macos-latest)',
			'memory-recall-regression (windows-latest)',
			'memory-recall-regression (ubuntu-latest)',
			'quality',
		];
		for (const name of hosted) {
			expect(provenance(checkoutDeath(name, 1)), name).toBe('hosted');
		}
	});

	test.each([
		['empty', []],
		['sparse', sparseList()],
		['nested', [['self-hosted']]],
		['mixed with a non-string', ['self-hosted', 1]],
		['mixed with null', ['self-hosted', null]],
		['carrying an empty label', ['self-hosted', '']],
	])('a %s label list is the absence of evidence, whatever else it holds', (_label, labels) => {
		const death = checkoutDeath(CELL, 1);
		expect(
			acceptRunnerEvidence(death, { id: 1, run_id: Number(RUN), labels }, RUN),
			_label,
		).toBe(false);
		// Never a throw: an unusable list is the absence of evidence.
		expect(provenance(death), _label).toBe('unknown');
		const result = classify(
			[death, green('detect-release', 1)],
			logsOf([1, SIGNATURE]),
		);
		expect(result.verdict, _label).toBe('unknown');
	});
});

describe('a checkout death in a switch-conditional cell', () => {
	test('alone, with no runner evidence, is unknown and names the switch', () => {
		const result = classify([
			checkoutDeath(CELL, 21),
			green('detect-release', 1),
		]);
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toContain(
			'unexplained failure in unit (macos-latest, 1)',
		);
		expect(result.reason).toContain(SWITCH);
		expect(result.reason).not.toContain('routed jobs failed at checkout');
		expect(result.reason).not.toContain('hosted legs green');
	});

	test('is not cleared by a pool job dying at checkout beside it', () => {
		const result = classify([
			checkoutDeath('memory-recall-regression (macos-latest)', 8),
			checkoutDeath(CELL, 21),
			green('detect-release', 1),
		]);
		// A GitHub-hosted failure here would be `unknown` on the pre-PR base too.
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toContain(
			'unexplained failure in unit (macos-latest, 1)',
		);
		expect(result.reason).toContain('unknown runner');
		expect(result.reason).toContain(SWITCH);
		expect(result.reason).not.toContain('hosted legs green');
	});

	test('is not attributed by the stale-clone text in a log fetched for it', () => {
		const result = classify(
			[checkoutDeath(CELL, 21), green('detect-release', 1)],
			logsOf([21, SIGNATURE]),
		);
		// Log text is checkout error text, not runner identity.
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toContain(SWITCH);
	});

	test('is not attributed by a runnerLabels property on the job object', () => {
		const forged = { ...checkoutDeath(CELL, 21), runnerLabels: POOL_LABELS };
		const result = classify(
			[forged, green('detect-release', 1)],
			logsOf([21, SIGNATURE]),
		);
		// No public property is evidence; only acceptRunnerEvidence attaches it.
		expect(result.verdict).toBe('unknown');
		expect(result.reason).not.toContain('runner-side');
	});

	test('is a pool incident once its runner labels are accepted', () => {
		const result = classify([
			checkoutDeath(CELL, 21, POOL_LABELS),
			green('detect-release', 1),
		]);
		expect(result.verdict).toBe('runner-stale-clone');
		expect(result.reason).toContain(
			'routed jobs failed at checkout (unit (macos-latest, 1))',
		);
	});

	test('with pool labels, the signature in its own log is quoted as confirmation', () => {
		const result = classify(
			[checkoutDeath(CELL, 21, POOL_LABELS), green('detect-release', 1)],
			logsOf([21, `...\n${SIGNATURE}\n`]),
		);
		expect(result.verdict).toBe('runner-stale-clone');
		expect(result.reason).toContain(
			`confirmed by unit (macos-latest, 1): ${SIGNATURE}`,
		);
	});

	test('with hosted labels is a known-hosted death: unexplained, no pool hint', () => {
		const result = classify(
			[
				checkoutDeath('memory-recall-regression (macos-latest)', 8),
				checkoutDeath(CELL, 21, HOSTED_LABELS),
				green('detect-release', 1),
			],
			logsOf([21, SIGNATURE]),
		);
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toContain(
			'unexplained failure in unit (macos-latest, 1)',
		);
		expect(result.reason).not.toContain(SWITCH);
	});

	test('does not mask a work-phase failure, and is not called routed there', () => {
		const result = classify(
			[checkoutDeath(CELL, 21), workFailure('security', 24)],
			logsOf([21, SIGNATURE]),
		);
		expect(result.verdict).toBe('test-failure');
		expect(result.reason).toContain(
			'routed checkout deaths also present: none; other checkout deaths: unit (macos-latest, 1)',
		);
	});

	test('with hosted labels is not read as a pool death beside a real failure', () => {
		const result = classify([
			checkoutDeath(CELL, 21, HOSTED_LABELS),
			workFailure('security', 24),
		]);
		expect(result.verdict).toBe('test-failure');
		expect(result.reason).toContain(
			'other checkout deaths: unit (macos-latest, 1)',
		);
	});

	test('a work failure in a conditional cell takes its labels, and is never a pool incident', () => {
		// Labels set provenance whatever the cell failed at. A work failure
		// decides the verdict first, so the signature in its log is not read.
		const base = [green('detect-release', 1)];
		const onPool = classify(
			[withEvidence(workFailure(CELL, 22), POOL_LABELS), ...base],
			logsOf([22, SIGNATURE]),
		);
		const onHosted = classify(
			[withEvidence(workFailure(CELL, 22), HOSTED_LABELS), ...base],
			logsOf([22, SIGNATURE]),
		);
		const unverified = classify([workFailure(CELL, 22), ...base]);
		expect(onPool.verdict).toBe('test-failure');
		expect(onPool.reason).toBe(
			`real work-phase failure in ${CELL}; pool legs not green: ${CELL} (failure)`,
		);
		expect(onHosted.verdict).toBe('test-failure');
		expect(onHosted.reason).toBe(
			`real work-phase failure in ${CELL}; hosted legs not green: ${CELL} (failure)`,
		);
		expect(unverified.verdict).toBe('test-failure');
		expect(unverified.reason).toBe(
			`real work-phase failure in ${CELL}; runner unknown, not green: ${CELL} (failure)`,
		);
	});

	test('with pool labels but no failed step recorded, is an evidence gap, not a work failure', () => {
		const failed = job(CELL, 22, [SET_UP, step(CHECKOUT_STEP, 'success')]);
		const result = classify([
			withEvidence(failed, POOL_LABELS),
			green('detect-release', 1),
		]);
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toBe(
			`evidence gap: ${CELL} failed without attributable step evidence; fetched logs, if any, were not consulted; pool legs not green: ${CELL} (failure)`,
		);
	});
});

describe('the runner-stale-clone reason says only what the evidence shows', () => {
	const poolDeath = () =>
		checkoutDeath('memory-recall-regression (macos-latest)', 8);

	test('asserts "hosted legs green" only when every leg is green', () => {
		const clean = classify([poolDeath(), green('detect-release', 1)]);
		expect(clean.reason).toContain('hosted legs green modulo cascade');
		for (const leg of [
			ended('unit (windows-latest, 3)', 13, 'timed_out'),
			ended('unit (macos-latest, 5)', 26, 'cancelled'),
			ended('unit (macos-latest, 1)', 21, 'timed_out'),
		]) {
			const result = classify([poolDeath(), leg, green('detect-release', 1)]);
			expect(result.verdict, leg.name).toBe('runner-stale-clone');
			expect(result.reason, leg.name).not.toContain('hosted legs green');
			expect(result.reason, leg.name).toContain(leg.name);
			expect(result.reason, leg.name).toContain(`(${leg.conclusion})`);
		}
	});

	test('claims no hosted leg green when none succeeded', () => {
		const result = classify([poolDeath()]);
		expect(result.verdict).toBe('runner-stale-clone');
		expect(result.reason).toContain('no hosted leg succeeded');
		expect(result.reason).not.toContain('hosted legs green');
	});

	test.each([
		['hosted', 'unit (macos-latest, 5)', undefined, 'hosted legs not green'],
		['unknown', CELL, undefined, 'runner unknown, not green'],
		['pool', 'coverage', POOL_LABELS, 'pool legs not green'],
	])('a cancelled leg of %s provenance is named as what it is', (_p, name, labels, clause) => {
		const cancelled = ended(name, 40, 'cancelled');
		if (labels) withEvidence(cancelled, labels);
		const result = classify([
			poolDeath(),
			cancelled,
			green('detect-release', 1),
		]);
		expect(result.verdict).toBe('runner-stale-clone');
		expect(result.reason).toContain(`; ${clause}: ${name} (cancelled)`);
		expect(result.reason).not.toContain('hosted legs green');
	});

	test('counts skipped jobs beside the green claim, and pluralises', () => {
		const skipped = (name: string, databaseId: number): JobSummary =>
			job(name, databaseId, [], { conclusion: 'skipped', status: 'completed' });
		const base = [poolDeath(), green('detect-release', 1)];
		const one = classify([...base, skipped('smoke (macos-latest)', 41)]);
		expect(one.reason).toContain(
			'hosted legs green modulo cascade and 1 skipped job;',
		);
		const two = classify([
			...base,
			skipped('smoke (macos-latest)', 41),
			skipped('smoke (ubuntu-latest)', 42),
		]);
		expect(two.reason).toContain(
			'hosted legs green modulo cascade and 2 skipped jobs;',
		);
		const none = classify(base);
		expect(none.reason).toContain('hosted legs green modulo cascade;');
		expect(none.reason).not.toContain('skipped job');
	});

	test('does not list the pool checkout deaths again as pool legs not green', () => {
		const result = classify([poolDeath(), green('detect-release', 1)]);
		expect(result.reason).toContain(
			'routed jobs failed at checkout (memory-recall-regression (macos-latest)), 0 downstream jobs skipped, hosted legs green modulo cascade;',
		);
		expect(result.reason).not.toContain('pool legs not green');
	});

	test('does not call a pool checkout death a confirmed stale clone when its log lacks the signature', () => {
		const result = classify(
			[poolDeath(), green('detect-release', 1)],
			logsOf([8, 'fatal: unable to access repository: network is unreachable']),
		);
		expect(result.verdict).toBe('runner-stale-clone');
		expect(result.reason).toContain(
			'log fetched for memory-recall-regression (macos-latest) without the stale-clone signature',
		);
		expect(result.reason).toContain('suspected pool checkout failure');
		expect(result.reason).not.toContain('no log signature fetched');
		expect(result.reason).not.toContain('confirmed by');
	});

	test('still says "no log signature fetched" when no log was had', () => {
		for (const log of ['', '   ']) {
			const result = classify(
				[poolDeath(), green('detect-release', 1)],
				logsOf([8, log]),
			);
			expect(result.reason, JSON.stringify(log)).toContain(
				'no log signature fetched',
			);
			expect(result.reason, JSON.stringify(log)).not.toContain(
				'suspected pool checkout failure',
			);
		}
	});

	test('two pool jobs sharing only a display name are confirmed by id', () => {
		const result = classify(
			[
				checkoutDeath('memory-recall-regression (macos-latest)', 8),
				checkoutDeath('memory-recall-regression (macos-latest)', 9),
				green('detect-release', 1),
			],
			logsOf([8, SIGNATURE]),
		);
		expect(result.verdict).toBe('runner-stale-clone');
		expect(result.reason).toContain(
			'confirmed by memory-recall-regression (macos-latest): ' + SIGNATURE,
		);
		expect(result.reason).toContain(
			'no log signature fetched for memory-recall-regression (macos-latest) — step evidence only',
		);
		expect(result.reason).not.toContain('log identity ambiguous');
	});

	test('a log for an id two jobs share confirms neither', () => {
		const result = classify(
			[
				checkoutDeath('memory-recall-regression (macos-latest)', 8),
				checkoutDeath('memory-recall-regression', 8),
				green('detect-release', 1),
			],
			logsOf([8, SIGNATURE]),
		);
		expect(result.verdict).toBe('runner-stale-clone');
		expect(result.reason).toContain(
			'log identity ambiguous for memory-recall-regression (macos-latest), memory-recall-regression (more than one job shares the id) — step evidence only',
		);
		expect(result.reason).not.toContain('confirmed by');
		expect(result.reason).not.toContain('no log signature fetched');
	});

	test('a unit-passed cascade needs a successful checkout', () => {
		const verify = { name: 'Check unit job result', conclusion: 'failure' };
		const setUp = { name: 'Set up job', conclusion: 'success' };
		const cascade = job('unit-passed', 30, [
			setUp,
			{ name: CHECKOUT_STEP, conclusion: 'success' },
			verify,
		]);
		const clean = classify([poolDeath(), cascade, green('detect-release', 1)]);
		expect(clean.verdict).toBe('runner-stale-clone');
		for (const steps of [
			[setUp, verify],
			[setUp, { name: CHECKOUT_STEP, conclusion: 'unknown' }, verify],
			[setUp, { name: CHECKOUT_STEP, conclusion: 'skipped' }, verify],
		]) {
			const result = classify([
				poolDeath(),
				job('unit-passed', 30, steps),
				green('detect-release', 1),
			]);
			expect(result.verdict, JSON.stringify(steps)).toBe('unknown');
			expect(result.reason, JSON.stringify(steps)).not.toContain(
				'hosted legs green',
			);
		}
	});

	test('a job whose checkout conclusion is unknown is placed in neither phase', () => {
		const odd = job('security', 24, [
			{ name: 'Set up job', conclusion: 'success' },
			{ name: CHECKOUT_STEP, conclusion: 'unknown' },
			{ name: 'Run tests', conclusion: 'failure' },
		]);
		const result = classify([poolDeath(), odd, green('detect-release', 1)]);
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toContain('unexplained failure in security');
	});
});
