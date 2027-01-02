/** #4396: the shared retry for a synchronous spawn that times out at once. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { retryFalseTimeout } from '../../../src/utils/retry-false-timeout';

let now = 0;
let clock: ReturnType<typeof spyOn>;

beforeEach(() => {
	now = 1000;
	clock = spyOn(performance, 'now').mockImplementation(() => now);
});

afterEach(() => {
	clock.mockRestore();
});

type Outcome = { value?: unknown; thrown?: unknown; takes?: number };

/** A spawn that gives one outcome per call and keeps the limit of each call. */
function fakeSpawn(...outcomes: Outcome[]) {
	const limits: number[] = [];
	const spawn = (limit: number) => {
		limits.push(limit);
		const outcome = outcomes[limits.length - 1];
		now += outcome.takes ?? 5;
		if (outcome.thrown) throw outcome.thrown;
		return outcome.value;
	};
	return { spawn, limits };
}

const etimedout = () =>
	Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });

describe('retryFalseTimeout', () => {
	test.each([
		['a returned spawnSync error', { error: etimedout(), status: null }],
		['a Bun.spawnSync result', { exitedDueToTimeout: true, exitCode: null }],
	])('runs again after %s, with the rest of the limit', (_name, early) => {
		const { spawn, limits } = fakeSpawn({ value: early }, { value: 'ok' });

		expect(retryFalseTimeout(300, spawn)).toBe('ok');
		expect(limits).toEqual([300, 295]);
	});

	test('runs again after a thrown timeout (execFileSync)', () => {
		const { spawn, limits } = fakeSpawn(
			{ thrown: etimedout() },
			{ value: 'ok' },
		);

		expect(retryFalseTimeout(300, spawn)).toBe('ok');
		expect(limits).toEqual([300, 295]);
	});

	test('runs at most twice and gives the second failure', () => {
		const second = etimedout();
		const { spawn, limits } = fakeSpawn(
			{ thrown: etimedout() },
			{ thrown: second },
		);

		expect(() => retryFalseTimeout(300, spawn)).toThrow(second);
		expect(limits).toHaveLength(2);
	});

	test('runs at most twice when a returned timeout is then thrown', () => {
		const { spawn, limits } = fakeSpawn(
			{ value: { error: etimedout() } },
			{ thrown: etimedout() },
		);

		expect(() => retryFalseTimeout(300, spawn)).toThrow('ETIMEDOUT');
		expect(limits).toHaveLength(2);
	});

	test.each([
		[149, 2],
		[150, 1],
		[300, 1],
	])('a timeout after %i ms of 300 gives %i call(s)', (takes, calls) => {
		const result = { error: etimedout() };
		const returned = fakeSpawn({ value: result, takes }, { value: 'ok' });
		retryFalseTimeout(300, returned.spawn);
		expect(returned.limits).toHaveLength(calls);

		const thrown = fakeSpawn({ thrown: etimedout(), takes }, { value: 'ok' });
		if (calls === 1) {
			expect(() => retryFalseTimeout(300, thrown.spawn)).toThrow('ETIMEDOUT');
		} else {
			retryFalseTimeout(300, thrown.spawn);
		}
		expect(thrown.limits).toHaveLength(calls);
	});

	test('does not run again after a success or another failure', () => {
		const ok = fakeSpawn({ value: { status: 1 } });
		expect(retryFalseTimeout(300, ok.spawn)).toEqual({ status: 1 });
		expect(ok.limits).toHaveLength(1);

		const missing = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		const failed = fakeSpawn({ thrown: missing });
		expect(() => retryFalseTimeout(300, failed.spawn)).toThrow(missing);
		expect(failed.limits).toHaveLength(1);
	});
});
