/**
 * Timing decision of scripts/repro-2910-v2.mjs (issue #4374).
 *
 * A short slow period of a CI machine can make two setup() tries slow. So there
 * are always at least TIMING_MIN_TRIES tries (a second setup() in the same
 * process can hang when the first did not), and more, up to
 * TIMING_MAX_TRIES, only while none is within the limit. The limit value is
 * unchanged, but more tries are more chances to meet it, and later tries run
 * warm: a large slowdown still fails, a moderate one can pass more often than
 * with two tries. That is why the maximum is small.
 *
 * A try that took longer than the hang limit ends the check as a failure. The
 * caller's timer alone cannot see this when setup() blocks the event loop,
 * because the timer starts only after the synchronous part has run.
 *
 * No side effects at import.
 */

export const TIMING_MIN_TRIES = 2;
export const TIMING_MAX_TRIES = 3;

/**
 * Run `runTry(n)` (n from 1) at least `minTries` times, then until one result so
 * far has `elapsedMs <= limitMs`, at most `maxTries` times. A try with
 * `elapsedMs > hangMs` sets `hung` and fails, also after a good try. A rejected
 * try propagates. In both cases no further try starts.
 *
 * @template {{ elapsedMs: number }} T
 * @param {{ runTry: (n: number) => Promise<T>, limitMs: number, maxTries: number, hangMs: number, minTries?: number }} options
 * @returns {Promise<{ passed: boolean, hung: boolean, tries: T[], times: number[] }>}
 */
export async function decideTiming({
	runTry,
	limitMs,
	maxTries,
	hangMs,
	minTries = TIMING_MIN_TRIES,
}) {
	const tries = [];
	let passed = false;
	let hung = false;
	while (
		!hung &&
		tries.length < maxTries &&
		(!passed || tries.length < minTries)
	) {
		const result = await runTry(tries.length + 1);
		tries.push(result);
		passed ||= result.elapsedMs <= limitMs;
		hung = result.elapsedMs > hangMs;
	}
	const times = tries.map((t) => t.elapsedMs);
	return { passed: passed && !hung, hung, tries, times };
}

/** The line printed for a pass and for a failure: verdict inputs and every time. */
export function describeTiming({ times }, limitMs, maxTries) {
	const all = times.map((ms, i) => `rep${i + 1}=${ms.toFixed(1)}`).join(' ');
	return (
		`v2-setup: min=${Math.min(...times).toFixed(1)} ms (deadline=${limitMs}ms) ` +
		`tries=${times.length}/${maxTries} per-rep ms: ${all}`
	);
}

/** Why a failed decision failed, with the limit that applied and every time. */
export function describeFailure(timing, { limitMs, maxTries, hangMs }) {
	const reason = timing.hung
		? `setup() rep ${timing.times.length} took longer than the ` +
			`SETUP_RACE_MS=${hangMs}ms hang guard (issue #704 class)`
		: `every setup() try exceeds TIMING_DEADLINE_MS=${limitMs}ms ` +
			'(the repro-704 deadline)';
	return `${reason}; ${describeTiming(timing, limitMs, maxTries)}`;
}
