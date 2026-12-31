/**
 * Timing decision of scripts/repro-2910-v2.mjs (issue #4374).
 *
 * A short slow period of a CI machine can make two setup() tries slow. A real
 * slowdown makes every try slow. So there are always at least TIMING_MIN_TRIES
 * tries (a second setup() in the same process can hang when the first did not),
 * and more, up to a small fixed maximum, only while none is within the limit.
 * The limit is not relaxed.
 *
 * No side effects at import.
 */

export const TIMING_MIN_TRIES = 2;
export const TIMING_MAX_TRIES = 5;

/**
 * Run `runTry(n)` (n from 1) at least `minTries` times, then until one result so
 * far has `elapsedMs <= limitMs`, at most `maxTries` times. A rejected try (the
 * hang guard) propagates at once and no further try starts.
 *
 * @template {{ elapsedMs: number }} T
 * @param {{ runTry: (n: number) => Promise<T>, limitMs: number, maxTries: number, minTries?: number }} options
 * @returns {Promise<{ passed: boolean, tries: T[], times: number[] }>}
 */
export async function decideTiming({
	runTry,
	limitMs,
	maxTries,
	minTries = TIMING_MIN_TRIES,
}) {
	const tries = [];
	let passed = false;
	while (tries.length < maxTries && (!passed || tries.length < minTries)) {
		const result = await runTry(tries.length + 1);
		tries.push(result);
		passed ||= result.elapsedMs <= limitMs;
	}
	return { passed, tries, times: tries.map((t) => t.elapsedMs) };
}

/** The line printed for a pass and for a failure: verdict inputs and every time. */
export function describeTiming({ times }, limitMs, maxTries) {
	const all = times.map((ms, i) => `rep${i + 1}=${ms.toFixed(1)}`).join(' ');
	return (
		`v2-setup: min=${Math.min(...times).toFixed(1)} ms (deadline=${limitMs}ms) ` +
		`tries=${times.length}/${maxTries} per-rep ms: ${all}`
	);
}
