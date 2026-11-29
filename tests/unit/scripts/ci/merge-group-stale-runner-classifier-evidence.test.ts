import { describe, expect, test } from 'bun:test';
import {
	acceptRunnerEvidence,
	classifyMergeGroupFailure,
	isRunnerEvidenceFor,
	type JobSummary,
	type RunnerProvenance,
	runCli,
	runnerProvenance,
} from '../../../../scripts/ci/merge-group-stale-runner-classifier';

const RUN = '777';

/** Evidence in this file is accepted for RUN; the classifier is told which run it is classifying. */
const classify = (jobs: unknown, logs?: ReadonlyMap<number, string>) =>
	classifyMergeGroupFailure(jobs as JobSummary[], logs, RUN);
const provenance = (job: JobSummary): RunnerProvenance =>
	runnerProvenance(job, RUN);

/*
 * Accepted runner evidence is bound to one job at the point of use
 * (PR #3969). The classifier ships with the switch off, so these properties
 * hold the moment it merges: the labels kept are the ones validation read, the
 * job id validated is the one stored, nothing on a job carries the evidence
 * to a copy, no caller-controlled collection method is handed an
 * evidence-bearing object, each job slot is read once, evidence is bound to
 * the run it was accepted for, and the CLI's own copies of the payload start
 * with none of it.
 */

const CHECKOUT_STEP =
	'Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';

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

describe('accepted runner evidence is bound to one job at the point of use', () => {
	const CELL = 'unit (macos-latest, 1)';
	const record = (labels: unknown): unknown => ({
		id: 21,
		run_id: 777,
		labels,
	});
	const poolRecord = (): unknown => ({
		id: 21,
		run_id: 777,
		labels: ['self-hosted', 'macOS', 'ARM64'],
	});

	test('a later change to the source labels does not change the evidence', () => {
		const labels = ['macos-latest'];
		const death = checkoutDeath(CELL, 21);
		expect(acceptRunnerEvidence(death, record(labels), '777')).toBe(true);
		labels.push('self-hosted');
		expect(provenance(death)).toBe('hosted');
	});

	test('a copy of the job under another id carries no evidence', () => {
		const death = checkoutDeath(CELL, 21);
		expect(acceptRunnerEvidence(death, poolRecord(), '777')).toBe(true);
		expect(provenance(death)).toBe('pool');
		expect(provenance({ ...death, databaseId: 99 })).toBe('unknown');
		// Nor does the job itself once it no longer carries the accepted id.
		death.databaseId = 99;
		expect(provenance(death)).toBe('unknown');
	});

	test('two differently named jobs sharing an accepted id are both left unverified', () => {
		const first = checkoutDeath(CELL, 21);
		expect(acceptRunnerEvidence(first, poolRecord(), '777')).toBe(true);
		// A spread copy starts without evidence, so the second job takes its own.
		const second = { ...checkoutDeath('unit (macos-latest, 2)', 21) };
		expect(acceptRunnerEvidence(second, poolRecord(), '777')).toBe(true);
		expect(provenance(second)).toBe('pool');
		const result = classify([first, second, green('detect-release', 1)]);
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toContain(
			'checkout death with unknown runner in unit (macos-latest, 1), unit (macos-latest, 2)',
		);
	});

	test('a label inherited from a prototype is not a label', () => {
		const labels = ['self-hosted'];
		labels.length = 2;
		Object.setPrototypeOf(labels, { 1: 'macOS' });
		// Never a throw: an array without an iterator is still just a list.
		expect(() => isRunnerEvidenceFor(record(labels), 21, '777')).not.toThrow();
		expect(isRunnerEvidenceFor(record(labels), 21, '777')).toBe(false);
	});

	test('the labels kept are the ones validation read, whatever the array yields elsewhere', () => {
		// An array whose iterator yields pool labels while its index reads hosted.
		const iterated = ['macos-latest'];
		Object.defineProperty(iterated, Symbol.iterator, {
			value: function* () {
				yield 'self-hosted';
			},
		});
		// An array whose only index answers differently on a second read.
		let reads = 0;
		const accessed: string[] = [];
		Object.defineProperty(accessed, 0, {
			enumerable: true,
			get: () => {
				reads += 1;
				return reads === 1 ? 'macos-latest' : 'self-hosted';
			},
		});
		for (const [name, labels] of [
			['an iterator', iterated],
			['an accessor', accessed],
		] as const) {
			const death = checkoutDeath(CELL, 21);
			expect(acceptRunnerEvidence(death, record(labels), '777'), name).toBe(
				true,
			);
			expect(provenance(death), name).toBe('hosted');
		}
		expect(reads).toBe(1);
	});

	test('the job id validated is the job id stored, read once', () => {
		let idReads = 0;
		const death = { ...checkoutDeath(CELL, 41) };
		Object.defineProperty(death, 'databaseId', {
			enumerable: true,
			get: () => {
				idReads += 1;
				return idReads === 1 ? 41 : 42;
			},
		});
		// Accepted against the id validation saw (41); the job now reports 42,
		// so the evidence no longer counts for it.
		expect(
			acceptRunnerEvidence(
				death,
				{ id: 41, run_id: 777, labels: ['self-hosted'] },
				'777',
			),
		).toBe(true);
		expect(provenance(death)).toBe('unknown');
	});

	test('normalizing the job list never hands an evidence-bearing copy to the caller', () => {
		// A caller whose array overrides its own map, or its iterator, to catch
		// whatever the classifier hands those methods.
		for (const method of ['map', 'iterator'] as const) {
			const first = checkoutDeath(CELL, 21);
			expect(acceptRunnerEvidence(first, poolRecord(), '777'), method).toBe(
				true,
			);
			const captured: unknown[] = [];
			const jobs = [first, green('detect-release', 1)];
			const intercept = (job: JobSummary): JobSummary => {
				const copy = { ...job };
				captured.push(copy);
				return copy;
			};
			if (method === 'map') {
				Object.defineProperty(jobs, 'map', {
					value: (callback: (job: JobSummary) => JobSummary) =>
						Array.from({ length: jobs.length }, (_, index) =>
							callback(intercept(jobs[index] as JobSummary)),
						),
				});
			} else {
				Object.defineProperty(jobs, Symbol.iterator, {
					value: function* (this: unknown[]) {
						for (let index = 0; index < this.length; index++) {
							yield intercept(this[index] as JobSummary);
						}
					},
				});
			}
			const result = classify(jobs as unknown as JobSummary[]);
			expect(result.verdict, method).toBe('runner-stale-clone');
			// Neither method was consulted.
			expect(captured, method).toHaveLength(0);
		}
	});

	test('an empty list, or an index that reads as an empty string, is not evidence', () => {
		const emptyReads = new Proxy(['macos-latest'], {
			get(target, key) {
				return key === '0' ? '' : target[key as keyof string[]];
			},
		});
		for (const [name, labels] of [
			['an empty list', []],
			['an empty read', emptyReads],
		] as const) {
			const death = checkoutDeath(CELL, 21);
			expect(acceptRunnerEvidence(death, record(labels), '777'), name).toBe(
				false,
			);
			expect(provenance(death), name).toBe('unknown');
		}
	});

	test('a reported length that is not an array’s is refused, whatever the list holds', () => {
		// A fractional length would end the read early and leave the tail unseen.
		for (const reported of [0.5, 1.5, -1, Number.NaN, '2']) {
			const odd = new Proxy(['self-hosted', 'macOS'], {
				get(target, key) {
					return key === 'length' ? reported : target[key as keyof string[]];
				},
			});
			const death = checkoutDeath(CELL, 21);
			expect(
				acceptRunnerEvidence(death, record(odd), '777'),
				String(reported),
			).toBe(false);
			expect(provenance(death), String(reported)).toBe('unknown');
		}
	});

	test('each job slot is read once, so a substituted object cannot lend its evidence', () => {
		const accepted = checkoutDeath(CELL, 21);
		expect(acceptRunnerEvidence(accepted, poolRecord(), '777')).toBe(true);
		// The slot's first read is an unverified cell; a second read would return
		// the accepted job, which carries the same id.
		let reads = 0;
		const jobs = [green('detect-release', 1)];
		Object.defineProperty(jobs, 0, {
			enumerable: true,
			get: () => {
				reads += 1;
				return reads === 1 ? checkoutDeath(CELL, 21) : accepted;
			},
		});
		const result = classify(jobs as unknown as JobSummary[]);
		expect(reads).toBe(1);
		expect(result.verdict).toBe('unknown');
		expect(result.reason).toContain(
			'checkout death with unknown runner in unit (macos-latest, 1)',
		);
	});

	test('the CLI reads the payload into its own copies, which carry no evidence from outside', () => {
		const death = checkoutDeath(CELL, 21);
		// The job record names run 100 only.
		const record = {
			id: 21,
			run_id: 100,
			labels: ['self-hosted', 'macOS', 'ARM64'],
		};
		const lines: string[] = [];
		const io = {
			ghJson: (args: string[]): unknown =>
				args[0] === 'run' ? { jobs: [death] } : record,
			ghText: (): string => '',
			log: (line: string): void => {
				lines.push(line);
			},
			err: (): void => {},
		};
		// Evidence accepted for run 100 on the very object the CLI is later
		// handed does not count when the CLI is invoked for run 101.
		expect(acceptRunnerEvidence(death, record, '100')).toBe(true);
		expect(
			() => runCli(['--run', '101'], io),
			'after a direct acceptance',
		).not.toThrow();
		// An invocation that accepted evidence for its own run does not hand
		// it to the next one either.
		expect(() => runCli(['--run', '100'], io), 'its own run').not.toThrow();
		expect(
			() => runCli(['--run', '101'], io),
			'the next invocation',
		).not.toThrow();
		expect(lines.filter((line) => line.includes(' run='))).toEqual([
			'unknown run=101',
			'runner-stale-clone run=100',
			'unknown run=101',
		]);
	});

	test('evidence attached to a raw job while the CLI reads it does not reach the cell', () => {
		// Accepted for another run, and for the very run being classified.
		for (const acceptedFor of ['100', '101']) {
			const death = checkoutDeath(CELL, 21);
			let reads = 0;
			const jobs: JobSummary[] = [];
			Object.defineProperty(jobs, 0, {
				enumerable: true,
				get: () => {
					reads += 1;
					// The payload attaches evidence to its own job as it is
					// handed over.
					acceptRunnerEvidence(
						death,
						{ id: 21, run_id: Number(acceptedFor), labels: ['self-hosted'] },
						acceptedFor,
					);
					return death;
				},
			});
			const requested: string[] = [];
			const lines: string[] = [];
			const io = {
				ghJson: (args: string[]): unknown => {
					if (args[0] === 'run') return { jobs };
					requested.push(args[1]);
					// The job record names run 100 only.
					return {
						id: 21,
						run_id: 100,
						labels: ['self-hosted', 'macOS', 'ARM64'],
					};
				},
				ghText: (args: string[]): string => {
					requested.push(args[1]);
					return '';
				},
				log: (line: string): void => {
					lines.push(line);
				},
				err: (): void => {},
			};
			expect(() => runCli(['--run', '101'], io), acceptedFor).not.toThrow();
			expect(
				lines.filter((line) => line.includes(' run=')),
				acceptedFor,
			).toEqual(['unknown run=101']);
			// The cell's own detail was asked for; no log was.
			expect(requested, acceptedFor).toEqual([
				'repos/{owner}/{repo}/actions/jobs/21',
			]);
			expect(reads, acceptedFor).toBe(1);
		}
	});

	test('a pool-labelled cell that failed with no failed step recorded still gets its log, and is an evidence gap', () => {
		const failed: JobSummary = {
			...checkoutDeath(CELL, 21),
			steps: [
				{ name: 'Set up job', conclusion: 'success' },
				{ name: CHECKOUT_STEP, conclusion: 'success' },
			],
		};
		const requested: string[] = [];
		const lines: string[] = [];
		const io = {
			ghJson: (args: string[]): unknown => {
				requested.push(args[0] === 'run' ? 'run view' : args[1]);
				if (args[0] === 'run')
					return { jobs: [failed, green('detect-release', 1)] };
				return poolRecord();
			},
			ghText: (args: string[]): string => {
				requested.push(args[1]);
				return '';
			},
			log: (line: string): void => {
				lines.push(line);
			},
			err: (): void => {},
		};
		expect(() => runCli(['--run', RUN], io)).not.toThrow();
		// The run view, the detail, then the log: the log request depends on
		// conclusion, provenance and id, not on what the steps recorded.
		expect(requested).toEqual([
			'run view',
			'repos/{owner}/{repo}/actions/jobs/21',
			'repos/{owner}/{repo}/actions/jobs/21/logs',
		]);
		expect(lines[0]).toBe(`unknown run=${RUN}`);
		expect(lines[1]).toBe(
			`reason: evidence gap: ${CELL} failed without attributable step evidence; fetched logs, if any, were not consulted; pool legs not green: ${CELL} (failure)`,
		);
	});

	test('evidence counts only for the run it was accepted for', () => {
		const death = checkoutDeath(CELL, 21);
		expect(acceptRunnerEvidence(death, poolRecord(), RUN)).toBe(true);
		expect(runnerProvenance(death, RUN)).toBe('pool');
		// Another run, and no run named at all: the same record places nothing.
		for (const other of ['778', undefined]) {
			expect(runnerProvenance(death, other), String(other)).toBe('unknown');
			const result = classifyMergeGroupFailure([death], new Map(), other);
			expect(result.verdict, String(other)).toBe('unknown');
		}
		expect(classifyMergeGroupFailure([death], new Map(), RUN).verdict).toBe(
			'runner-stale-clone',
		);
	});

	test('a reported length beyond the bound is refused before any index is read', () => {
		for (const reported of [65, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
			const touched: string[] = [];
			const oversized = new Proxy(['self-hosted'], {
				get(target, key) {
					if (key !== 'length') touched.push(String(key));
					return key === 'length' ? reported : target[key as keyof string[]];
				},
			});
			const death = checkoutDeath(CELL, 21);
			expect(
				acceptRunnerEvidence(death, record(oversized), RUN),
				String(reported),
			).toBe(false);
			expect(touched, String(reported)).toHaveLength(0);
			expect(provenance(death), String(reported)).toBe('unknown');
		}
		// The bound itself is admitted.
		const full = Array.from({ length: 64 }, (_, index) => `label-${index}`);
		const death = checkoutDeath(CELL, 21);
		expect(acceptRunnerEvidence(death, record(full), RUN)).toBe(true);
		expect(provenance(death)).toBe('hosted');
	});
});
