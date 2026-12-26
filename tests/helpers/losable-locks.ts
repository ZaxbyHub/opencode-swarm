import { expect, spyOn } from 'bun:test';
import properLockfile from 'proper-lockfile';
import { _internals as atomicWrite } from '../../src/utils/atomic-write';

/** Every lock is granted; `lose()` then reports it lost, as the timer would. */
export async function withLosableLocks(
	run: (lose: () => void) => Promise<void>,
	losesAtOnce: (target: string) => boolean = () => true,
): Promise<void> {
	const reports: Array<() => void> = [];
	const lose = (): void => {
		for (const report of reports) report();
	};
	const lock = spyOn(properLockfile, 'lock').mockImplementation(
		async (target, options) => {
			reports.push(() => options?.onCompromised?.(new Error('taken over')));
			if (losesAtOnce(target)) lose();
			return async () => {};
		},
	);
	try {
		await run(lose);
		expect(reports.length).toBeGreaterThan(0);
	} finally {
		lock.mockRestore();
	}
}

/**
 * Run `operation`. Directly after the first atomic write whose target matches,
 * run `peer` (what the new owner of the lock does) and report the locks lost.
 */
export async function losingAtWrite(
	matches: (target: string) => boolean,
	operation: () => Promise<unknown>,
	peer: () => void = () => {},
): Promise<void> {
	const rename = atomicWrite.renameSync;
	let lost = false;
	try {
		await withLosableLocks(
			async (lose) => {
				atomicWrite.renameSync = (from, to) => {
					rename(from, to);
					// Also asked after the loss: `losingAfterWrite` counts here.
					if (!matches(to) || lost) return;
					lost = true;
					peer();
					lose();
				};
				await operation();
				// Without this, a matcher that never matches tests nothing.
				expect(lost).toBe(true);
			},
			() => false,
		);
	} finally {
		atomicWrite.renameSync = rename;
	}
}

/**
 * Run `operation` and report its locks lost directly after the atomic write
 * number `count`, which must exist. Returns the number of atomic writes that
 * it made.
 */
export async function losingAfterWrite(
	count: number,
	operation: () => Promise<unknown>,
): Promise<number> {
	let writes = 0;
	await losingAtWrite(() => ++writes === count, operation);
	return writes;
}
