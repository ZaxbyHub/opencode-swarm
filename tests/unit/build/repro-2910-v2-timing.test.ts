/**
 * Timing decision of scripts/repro-2910-v2.mjs (issue #4374). The tries are
 * fakes that report a time, so nothing here waits.
 */
import { describe, expect, test } from 'bun:test';
import {
	decideTiming,
	describeTiming,
	TIMING_MAX_TRIES,
	TIMING_MIN_TRIES,
} from '../../../scripts/repro-2910-v2-timing.mjs';

const LIMIT = 400;

/** One queued outcome per try: a time in ms, or an Error to reject with. */
function fakeTries(outcomes: Array<number | Error>) {
	const calls: number[] = [];
	const runTry = async (n: number) => {
		calls.push(n);
		const outcome = outcomes[n - 1];
		if (outcome === undefined) throw new Error(`no outcome for try ${n}`);
		if (outcome instanceof Error) throw outcome;
		return { elapsedMs: outcome };
	};
	return { calls, runTry };
}

const decide = (runTry: ReturnType<typeof fakeTries>['runTry']) =>
	decideTiming({ runTry, limitMs: LIMIT, maxTries: TIMING_MAX_TRIES });

describe('repro-2910-v2 timing decision', () => {
	test('the fixed minimum is 2 tries and the maximum is 5', () => {
		expect(TIMING_MIN_TRIES).toBe(2);
		expect(TIMING_MAX_TRIES).toBe(5);
	});

	test('AC1: two slow tries and a later good one pass, with every time printed', async () => {
		const { calls, runTry } = fakeTries([1365.9, 828.3, 315.7, 100]);

		const timing = await decide(runTry);

		expect(timing.passed).toBe(true);
		expect(calls).toEqual([1, 2, 3]);
		expect(timing.times).toEqual([1365.9, 828.3, 315.7]);
		expect(describeTiming(timing, LIMIT, TIMING_MAX_TRIES)).toBe(
			'v2-setup: min=315.7 ms (deadline=400ms) tries=3/5 per-rep ms: rep1=1365.9 rep2=828.3 rep3=315.7',
		);
	});

	test('AC1: a good try at the last allowed position passes', async () => {
		const { calls, runTry } = fakeTries([900, 900, 900, 900, 400]);

		const timing = await decide(runTry);

		expect(timing.passed).toBe(true);
		expect(calls).toHaveLength(TIMING_MAX_TRIES);
	});

	test('AC2: tries that are all slow fail after the maximum, naming the limit and every time', async () => {
		// The sixth outcome is good, and must stay out of reach.
		const { calls, runTry } = fakeTries([401, 502, 603, 704, 805, 100]);

		const timing = await decide(runTry);

		expect(timing.passed).toBe(false);
		expect(calls).toEqual([1, 2, 3, 4, 5]);
		expect(describeTiming(timing, LIMIT, TIMING_MAX_TRIES)).toBe(
			'v2-setup: min=401.0 ms (deadline=400ms) tries=5/5 per-rep ms: rep1=401.0 rep2=502.0 rep3=603.0 rep4=704.0 rep5=805.0',
		);
	});

	test.each([
		['first', [new Error('hung'), 100], [1]],
		['second', [900, new Error('hung'), 100], [1, 2]],
		['second (after a good first)', [100, new Error('hung'), 100], [1, 2]],
	])('AC3: a hang on the %s try fails at once and starts no further try', async (_name, outcomes, expectedCalls) => {
		const { calls, runTry } = fakeTries(outcomes);

		await expect(decide(runTry)).rejects.toThrow('hung');
		expect(calls).toEqual(expectedCalls);
	});

	test('a first good try, at the limit, is still followed by a second', async () => {
		const { calls, runTry } = fakeTries([LIMIT, 100, 100]);

		const timing = await decide(runTry);

		expect(timing.passed).toBe(true);
		expect(calls).toEqual([1, 2]);
	});

	test('a first good try and a slow second pass without a third', async () => {
		const { calls, runTry } = fakeTries([100, 900, 100]);

		const timing = await decide(runTry);

		expect(timing.passed).toBe(true);
		expect(calls).toEqual([1, 2]);
		expect(timing.times).toEqual([100, 900]);
	});
});
