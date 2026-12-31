/**
 * Timing decision of scripts/repro-2910-v2.mjs (issue #4374).
 *
 * A short slow period of a CI machine can make two setup() tries slow. A real
 * slowdown makes every try slow. So a slow try is repeated, up to a small fixed
 * maximum, and the first try within the limit passes. The limit is not relaxed.
 *
 * No side effects at import.
 */

export const TIMING_MAX_TRIES = 5;

/**
 * Run `runTry(n)` (n from 1) until one result has `elapsedMs <= limitMs`, at
 * most `maxTries` times. A rejected try (the hang guard) propagates at once and
 * no further try starts.
 *
 * @template {{ elapsedMs: number }} T
 * @param {{ runTry: (n: number) => Promise<T>, limitMs: number, maxTries: number }} options
 * @returns {Promise<{ passed: boolean, tries: T[], times: number[] }>}
 */
export async function decideTiming({ runTry, limitMs, maxTries }) {
	const tries = [];
	let passed = false;
	while (!passed && tries.length < maxTries) {
		const result = await runTry(tries.length + 1);
		tries.push(result);
		passed = result.elapsedMs <= limitMs;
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
