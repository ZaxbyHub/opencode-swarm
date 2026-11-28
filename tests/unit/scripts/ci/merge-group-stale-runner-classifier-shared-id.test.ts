import { describe, expect, test } from 'bun:test';
import {
	acceptRunnerEvidence,
	classifyMergeGroupFailure,
	type JobSummary,
	runCli,
	runnerProvenance,
} from '../../../../scripts/ci/merge-group-stale-runner-classifier';

const RUN = '777';

/*
 * A job id that more than one row of the run carries gets no request and no
 * attribution (PR #3969). The rule is only as good as the normalized copies
 * it reads, so a row must not be able to hide its id: not by degrading, and
 * not by keeping it where object spread would not copy it. The classifier
 * ships with the switch off, so these hold the moment it merges.
 */

const CHECKOUT_STEP =
	'Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const CELL = 'unit (macos-latest, 1)';

function checkoutDeath(name: string, databaseId: number): JobSummary {
	return {
		name,
		databaseId,
		status: 'completed',
		conclusion: 'failure',
		steps: [
			{ name: 'Set up job', conclusion: 'success' },
			{ name: CHECKOUT_STEP, conclusion: 'failure' },
		],
	};
}

function workFailure(): JobSummary {
	return {
		name: 'unit (ubuntu-latest, 1)',
		databaseId: 5,
		status: 'completed',
		conclusion: 'failure',
		steps: [
			{ name: CHECKOUT_STEP, conclusion: 'success' },
			{ name: 'Run tests', conclusion: 'failure' },
		],
	};
}

/**
 * Run the CLI over `jobs` for run 101. The job record it would get for the
 * cell carries pool labels bound to that run, so one request for it would
 * place the cell on the pool.
 */
function invoke(jobs: unknown[]): { requested: string[]; lines: string[] } {
	const requested: string[] = [];
	const lines: string[] = [];
	expect(() =>
		runCli(['--run', '101'], {
			ghJson: (args: string[]): unknown => {
				if (args[0] === 'run') return { jobs };
				requested.push(args[1]);
				return { id: 21, run_id: 101, labels: ['self-hosted'] };
			},
			ghText: (args: string[]): string => {
				requested.push(args[1]);
				return '';
			},
			log: (line: string): void => {
				lines.push(line);
			},
			err: (): void => {},
		}),
	).not.toThrow();
	return { requested, lines };
}

/** Nothing was asked about job 21, and the cell's death is named unverified. */
function assertUnverified(
	label: string,
	requested: string[],
	lines: string[],
	verdict: string,
): void {
	expect(requested, label).toHaveLength(0);
	expect(
		lines.find((line) => line.includes(' run=')),
		label,
	).toBe(verdict);
	const reason = lines.find((line) => line.startsWith('reason:')) ?? '';
	expect(reason, label).not.toContain(
		'routed checkout deaths also present: unit',
	);
	expect(reason, label).toContain(
		'checkout death with unknown runner in unit (macos-latest, 1)',
	);
}

describe('a job id that two rows carry gets no request and no attribution', () => {
	test('a degraded row keeps its id, so it cannot hide that an id is shared', () => {
		// A row whose name is not a string degrades, but it is still a job of
		// this run carrying the cell's id.
		for (const carried of [21, '21', '00021']) {
			for (const withWorkFailure of [false, true]) {
				const label = `${carried}/${withWorkFailure}`;
				const jobs: unknown[] = [
					checkoutDeath(CELL, 21),
					{ name: null, databaseId: carried },
				];
				if (withWorkFailure) jobs.push(workFailure());
				const { requested, lines } = invoke(jobs);
				assertUnverified(
					label,
					requested,
					lines,
					withWorkFailure ? 'test-failure run=101' : 'unknown run=101',
				);
			}
		}
	});

	test('an id that object spread would not copy is still captured', () => {
		// A well-formed row whose id is a stable, non-enumerable property…
		const hidden: Record<string, unknown> = {
			name: 'unit (ubuntu-latest, 2)',
			status: 'completed',
			conclusion: 'success',
			steps: [],
		};
		Object.defineProperty(hidden, 'databaseId', { value: 21 });
		// …and one whose id is inherited from its prototype.
		const inherited: Record<string, unknown> = Object.assign(
			Object.create({ databaseId: 21 }) as Record<string, unknown>,
			{
				name: 'unit (ubuntu-latest, 3)',
				status: 'completed',
				conclusion: 'success',
				steps: [],
			},
		);
		expect({ ...hidden }.databaseId).toBeUndefined();
		expect({ ...inherited }.databaseId).toBeUndefined();
		// …and one that also carries no steps array, which takes the other return.
		const unstepped: Record<string, unknown> = {
			name: 'unit (ubuntu-latest, 4)',
			status: 'completed',
			conclusion: 'success',
			steps: null,
		};
		Object.defineProperty(unstepped, 'databaseId', { value: 21 });
		expect({ ...unstepped }.databaseId).toBeUndefined();
		for (const [kind, row] of [
			['non-enumerable', hidden],
			['inherited', inherited],
			['non-enumerable, no steps array', unstepped],
		] as const) {
			for (const withWorkFailure of [false, true]) {
				const jobs: unknown[] = [checkoutDeath(CELL, 21), row];
				if (withWorkFailure) jobs.push(workFailure());
				const { requested, lines } = invoke(jobs);
				assertUnverified(
					`${kind}/${withWorkFailure}`,
					requested,
					lines,
					withWorkFailure ? 'test-failure run=101' : 'unknown run=101',
				);
			}
		}
	});

	test('evidence accepted for the cell does not count while another row carries its id', () => {
		const death = checkoutDeath(CELL, 21);
		expect(
			acceptRunnerEvidence(
				death,
				{ id: 21, run_id: Number(RUN), labels: ['self-hosted'] },
				RUN,
			),
		).toBe(true);
		expect(runnerProvenance(death, RUN)).toBe('pool');
		const hidden: Record<string, unknown> = {
			name: 'unit (ubuntu-latest, 2)',
			status: 'completed',
			conclusion: 'success',
			steps: [],
		};
		Object.defineProperty(hidden, 'databaseId', { value: 21 });
		const shared = classifyMergeGroupFailure([death, hidden], new Map(), RUN);
		expect(shared.verdict).toBe('unknown');
		expect(shared.reason).toContain(
			'checkout death with unknown runner in unit (macos-latest, 1)',
		);
		// Without the other row, the same evidence places the cell.
		expect(classifyMergeGroupFailure([death], new Map(), RUN).verdict).toBe(
			'runner-stale-clone',
		);
	});
});
