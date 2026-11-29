import { describe, expect, test } from 'bun:test';
import {
	acceptRunnerEvidence,
	classifyMergeGroupFailure,
	type JobSummary,
	normalizeJobEntry,
	runCli,
	runnerProvenance,
} from '../../../../scripts/ci/merge-group-stale-runner-classifier';

const RUN = '777';

/*
 * A job id that more than one row of the run carries gets no request, and
 * accepted runner evidence counts for neither row (PR #3969): a
 * switch-conditional cell with a shared id is left unverified, while a job
 * that is unconditionally pool-routed keeps its routing-table provenance.
 * The rule is only as good as the normalized copies it reads, so a row
 * must not be able to hide its id: not by degrading, not by keeping it
 * where object spread would not copy it, and not by being a function. And
 * a copy holds what validation read, because every field is read once. The
 * classifier ships with the switch off, so these hold the moment it merges.
 */

const CHECKOUT_STEP =
	'Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const CELL = 'unit (macos-latest, 1)';

/**
 * A successful ubuntu row whose id is 21: a function carrying the id as an
 * ordinary property, or an object whose id is non-enumerable.
 */
function hiddenRow(
	kind: 'non-enumerable' | 'callable',
): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		name: 'unit (ubuntu-latest, 2)',
		databaseId: 21,
		status: 'completed',
		conclusion: 'success',
		steps: [],
	};
	if (kind === 'callable') {
		// A function's own `name` is read-only, so its properties are defined
		// rather than assigned.
		return Object.defineProperties(
			() => undefined,
			Object.fromEntries(
				Object.entries(properties).map(([key, value]) => [
					key,
					{ value, enumerable: true, writable: true, configurable: true },
				]),
			),
		) as unknown as Record<string, unknown>;
	}
	const { databaseId, ...rest } = properties;
	const row = rest as Record<string, unknown>;
	Object.defineProperty(row, 'databaseId', { value: databaseId });
	return row;
}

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

describe('a job id that two rows carry gets no request, and accepted evidence counts for neither', () => {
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

	test('an id that object spread would not copy, or that a function carries, is still captured', () => {
		// A well-formed row whose id is a stable, non-enumerable property…
		const hidden = hiddenRow('non-enumerable');
		// …one that is a function, which carries properties like any object…
		const callable = hiddenRow('callable');
		expect(typeof callable).toBe('function');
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
		expect({ ...callable }.databaseId).toBe(21);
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
			['callable', callable],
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
		for (const kind of ['non-enumerable', 'callable'] as const) {
			const shared = classifyMergeGroupFailure(
				[death, hiddenRow(kind)],
				new Map(),
				RUN,
			);
			expect(shared.verdict, kind).toBe('unknown');
			expect(shared.reason, kind).toContain(
				'checkout death with unknown runner in unit (macos-latest, 1)',
			);
		}
		// Without the other row, the same evidence places the cell.
		expect(classifyMergeGroupFailure([death], new Map(), RUN).verdict).toBe(
			'runner-stale-clone',
		);
	});
	test('every field of a row is read once, so the copy holds what validation read', () => {
		const reads: string[] = [];
		// Records the read and answers the given value the first time, 10 after.
		const flapping = (key: string, first: unknown): unknown => {
			reads.push(key);
			return reads.filter((read) => read === key).length === 1 ? first : 10;
		};
		const step: Record<string, unknown> = {};
		Object.defineProperty(step, 'name', {
			enumerable: true,
			get: () => flapping('step.name', CHECKOUT_STEP),
		});
		Object.defineProperty(step, 'conclusion', {
			enumerable: true,
			get: () => flapping('step.conclusion', 'success'),
		});
		const row: Record<string, unknown> = {};
		for (const [key, first] of [
			['name', 'unit (ubuntu-latest, 6)'],
			['databaseId', 21],
			['status', 'completed'],
			['conclusion', 'success'],
			['steps', [step]],
		] as const) {
			Object.defineProperty(row, key, {
				enumerable: true,
				get: () => flapping(key, first),
			});
		}
		const copy = normalizeJobEntry(row);
		// The copy holds the first read of every field: the one validation saw.
		expect(copy).toEqual({
			name: 'unit (ubuntu-latest, 6)',
			databaseId: 21,
			status: 'completed',
			conclusion: 'success',
			steps: [{ name: CHECKOUT_STEP, conclusion: 'success' }],
		});
		// And each field was read exactly once.
		expect([...reads].sort()).toEqual(
			[
				'conclusion',
				'databaseId',
				'name',
				'status',
				'step.conclusion',
				'step.name',
				'steps',
			].sort(),
		);
	});

	test('a list whose reported length is not a plain integer is not read at all', () => {
		const death = checkoutDeath(CELL, 21);
		expect(
			acceptRunnerEvidence(
				death,
				{ id: 21, run_id: Number(RUN), labels: ['self-hosted'] },
				RUN,
			),
		).toBe(true);
		for (const [kind, reported] of [
			// An object that coerces to 2 on the first comparison and 1 on the next.
			[
				'an object that coerces to 2, then 1',
				(): object => {
					let comparisons = 0;
					return { valueOf: () => (++comparisons === 1 ? 2 : 1) };
				},
			],
			['a string', (): string => '2'],
			// Just over the bound, with every index answering, so a loop that
			// ran would finish; then one that would run four billion times.
			['a number just over the bound', (): number => 4097],
			['a number far over the bound', (): number => 2 ** 32 - 1],
		] as const) {
			const reads: string[] = [];
			const list = new Proxy([death, hiddenRow('non-enumerable')], {
				get(target, key) {
					if (key === 'length') return reported();
					reads.push(String(key));
					return target[key as keyof unknown[]];
				},
			});
			expect(
				classifyMergeGroupFailure(list, new Map(), RUN).verdict,
				kind,
			).toBe('unknown');
			expect(reads, kind).toHaveLength(0);
			const { requested, lines } = invoke(list);
			expect(
				lines.find((line) => line.includes(' run=')),
				kind,
			).toBe('unknown run=101');
			expect(requested, kind).toHaveLength(0);
			expect(reads, kind).toHaveLength(0);
		}
	});

	test("steps are copied by index, never through the row's own map", () => {
		// A conditional cell that really failed in its work phase…
		const cell: Record<string, unknown> = {
			name: CELL,
			databaseId: 21,
			status: 'completed',
			conclusion: 'failure',
			steps: [
				{ name: CHECKOUT_STEP, conclusion: 'success' },
				{ name: 'Run tests', conclusion: 'failure' },
			],
		};
		// …whose steps array claims, through its own map and its own iterator,
		// that the cell died at checkout.
		const steps = cell.steps as unknown as Record<PropertyKey, unknown>;
		Object.defineProperty(steps, 'map', {
			value: () => [{ name: CHECKOUT_STEP, conclusion: 'failure' }],
		});
		Object.defineProperty(steps, Symbol.iterator, {
			value: function* () {
				yield { name: CHECKOUT_STEP, conclusion: 'failure' };
			},
		});
		expect(normalizeJobEntry(cell).steps).toEqual([
			{ name: CHECKOUT_STEP, conclusion: 'success' },
			{ name: 'Run tests', conclusion: 'failure' },
		]);
		// So the verdict stays a real work failure, through either door. (The
		// CLI asks any failing conditional cell for its runner, whatever its
		// steps say; the verdict does not depend on that.)
		expect(classifyMergeGroupFailure([cell], new Map(), RUN).verdict).toBe(
			'test-failure',
		);
		const { lines } = invoke([cell]);
		expect(lines.find((line) => line.includes(' run='))).toBe(
			'test-failure run=101',
		);
		expect(lines.find((line) => line.startsWith('reason:'))).toContain(
			'real work-phase failure in unit (macos-latest, 1)',
		);
		// And a steps list whose reported length is not a plain integer is not
		// read: the job carries no steps, which is an evidence gap.
		const reads: string[] = [];
		const odd = new Proxy([{ name: CHECKOUT_STEP, conclusion: 'success' }], {
			get(target, key) {
				if (key === 'length') return { valueOf: () => 1 };
				reads.push(String(key));
				return target[key as keyof unknown[]];
			},
		});
		expect(normalizeJobEntry({ ...workFailure(), steps: odd }).steps).toEqual(
			[],
		);
		expect(reads).toHaveLength(0);
	});
});
