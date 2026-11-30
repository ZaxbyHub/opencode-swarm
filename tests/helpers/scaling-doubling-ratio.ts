/**
 * Doubling ratio of one deterministic computation, from paired calls.
 *
 * Times `run` at a size and at its double, in pairs (size, then double), after
 * one untimed call per size, and returns the median over the pairs of the
 * time at the double divided by the time at the size. A linear computation
 * doubles, so the median is near 2.
 *
 * Why per pair, and the median. One call here takes one to four milliseconds.
 * A call is sometimes stretched several-fold, and a single call is sometimes
 * faster than the rest of its own series. The two calls of a pair run back to
 * back and so tend to meet the same machine state; the median over the pairs
 * then ignores the pairs in which either call was stretched or unusually
 * quick. In the readings reported with the test that uses this helper, that
 * kept the ratio near 2 for a linear walk and near 4 for a quadratic one.
 *
 * What the older estimators did: the ratio of the fastest calls, a first
 * revision of this helper, read 3.14 for the linear walk in 1 of 40 readings
 * on one Windows development host, through one quick call at the smaller size
 * (the pull request carries the call times). The mean of a few pairs can be
 * carried by two stretched calls; it read 3.12 to 3.53 for the same walk in
 * windows-latest on 2026-11-29 (issue #3852), and that measurement printed no
 * call times, so what carried it is not known.
 *
 * Sampling stops once `budgetMs` has been spent, but never before `minPairs`
 * pairs, so a computation that is slow at these sizes is timed by fewer pairs
 * rather than running past the deadline of the test that uses it, and is
 * still judged on enough pairs for two odd pairs not to hide it. A fast
 * computation completes every pair.
 */
export interface DoublingRatioSample {
	/** Median over the pairs of (time at the double) / (time at the size). */
	ratio: number;
	pairs: number;
	halfMs: number[];
	fullMs: number[];
}

export interface DoublingRatioInput {
	run: (size: number) => void;
	/** The smaller size; the larger one is its double. */
	half: number;
	/** Timed pairs at most. Default 15. */
	pairs?: number;
	/** Stop sampling once this long has been spent. Default 6000 ms. */
	budgetMs?: number;
	/** Timed pairs at least, whatever the budget. Default 5. */
	minPairs?: number;
}

function timed(run: (size: number) => void, size: number): number {
	const startedAt = performance.now();
	run(size);
	return performance.now() - startedAt;
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? sorted[middle]
		: (sorted[middle - 1] + sorted[middle]) / 2;
}

export function pairedDoublingRatio(
	input: DoublingRatioInput,
): DoublingRatioSample {
	const { run, half } = input;
	const full = half * 2;
	const maxPairs = input.pairs ?? 15;
	const minPairs = Math.min(input.minPairs ?? 5, maxPairs);
	const budgetMs = input.budgetMs ?? 6000;
	run(half); // one untimed call per size before anything is timed
	run(full);
	const halfMs: number[] = [];
	const fullMs: number[] = [];
	const startedAt = performance.now();
	while (halfMs.length < maxPairs) {
		halfMs.push(timed(run, half));
		fullMs.push(timed(run, full));
		if (
			halfMs.length >= minPairs &&
			performance.now() - startedAt >= budgetMs
		) {
			break;
		}
	}
	const ratio = median(
		halfMs.map((ms, i) => (ms > 0 ? fullMs[i] / ms : Number.POSITIVE_INFINITY)),
	);
	return { ratio, pairs: halfMs.length, halfMs, fullMs };
}
