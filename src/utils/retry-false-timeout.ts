/**
 * Bun 1.3.14 on Windows counts the time limit of a synchronous child process
 * from the previous synchronous spawn. When that spawn is older than the limit,
 * the next call reports a timeout after a few milliseconds. The call after it
 * works (#4396).
 *
 * Use only for commands that change nothing. The child of a false timeout is
 * created and then killed, so it is not proven that it did not run.
 */

/**
 * A timeout cannot be real before the limit has passed. False ones arrive after
 * milliseconds, so half of the limit leaves room for slow process creation and
 * stays well away from a real timeout.
 */
function isEarly(elapsedMs: number, limitMs: number): boolean {
	return elapsedMs < limitMs / 2;
}

/** The timeout shapes of `node:child_process` and `Bun.spawnSync`. */
function isTimeout(outcome: unknown): boolean {
	const value = outcome as
		| {
				code?: string;
				error?: { code?: string };
				exitedDueToTimeout?: boolean;
		  }
		| null
		| undefined;
	return (
		value?.code === 'ETIMEDOUT' ||
		value?.error?.code === 'ETIMEDOUT' ||
		value?.exitedDueToTimeout === true
	);
}

/**
 * Run a synchronous spawn and run it once more if it reports a timeout long
 * before its limit. `attempt` receives the limit to use; the second call gets the
 * rest of the first limit, so both stay within it. Works for calls that return
 * the timeout (`spawnSync`) and calls that throw it (`execFileSync`).
 */
export function retryFalseTimeout<T>(
	limitMs: number,
	attempt: (limitMs: number) => T,
): T {
	const start = performance.now();
	const restOfLimit = (): number | null => {
		const elapsed = performance.now() - start;
		return isEarly(elapsed, limitMs) ? Math.floor(limitMs - elapsed) : null;
	};
	let first: T;
	try {
		first = attempt(limitMs);
	} catch (error) {
		const rest = isTimeout(error) ? restOfLimit() : null;
		if (!rest) throw error;
		return attempt(rest);
	}
	const rest = isTimeout(first) ? restOfLimit() : null;
	return rest ? attempt(rest) : first;
}
