/**
 * A linear-time check that a slow or loaded host does not decide (PR #4160
 * round 7). Fixed sizes made the round-6 checks flaky: a small size that ran
 * in a few milliseconds let one scheduler stall move the ratio past its
 * limit (3 of 6 loaded runs failed at 25 to 42 against 24).
 *
 * `measureLinearRatio` grows the small size by doubling, from `start`, until
 * the size-dependent part of its fastest run takes at least `floorMs` (or the
 * next size would pass `max`), then times `factor` times that size. Each size
 * is timed `runs` times and the fastest run counts. With `overhead`, the
 * fastest run at that size is taken off both timings first: a whole gate
 * call spends a fixed 100 ms or more that does not grow with the input, and
 * left in, it hides a quadratic step (the ratio stays near 1). Pick an
 * overhead size whose input takes the same path as the measured ones (a
 * size-0 input may be refused early, or allowed, where the others are not).
 * Linear time gives a ratio near `factor`; a quadratic step gives its
 * square. Callers assert the ratio is under `limit`, five times `factor`
 * (40 for the default 8). A gate call also has size-dependent work that is
 * linear, which dilutes a quadratic step: at 8 the round-6 quadratic gave
 * 22 to 47 there, so gate-level checks use 16 (limit 80).
 */

/** The ratio a default (`factor` 8) check asserts against. */
export const LINEAR_RATIO_LIMIT = 40;

/** The default ratio of the large size to the small one. */
export const LINEAR_RATIO_FACTOR = 8;

export interface LinearRatio {
	/** The small size the doubling settled on. */
	size: number;
	/** Fastest run at the `overhead` size when set, else 0, in milliseconds. */
	overhead: number;
	/** Fastest run at `size`, less `overhead`, in milliseconds. */
	small: number;
	/** Fastest run at `size * factor`, less `overhead`. */
	large: number;
	/** `large / small` (`small` at least 1 ms). */
	ratio: number;
	/** Five times `factor`: the ratio the caller asserts against. */
	limit: number;
}

async function fastest(
	run: (size: number) => unknown,
	size: number,
	runs: number,
): Promise<number> {
	let best = Number.POSITIVE_INFINITY;
	for (let i = 0; i < runs; i += 1) {
		const started = performance.now();
		await run(size);
		best = Math.min(best, performance.now() - started);
	}
	return best;
}

export async function measureLinearRatio(
	run: (size: number) => unknown,
	options: {
		start: number;
		max: number;
		floorMs?: number;
		runs?: number;
		/** A small size whose fastest run is the fixed cost. */
		overhead?: number;
		/** How much larger the large size is (default 8). */
		factor?: number;
	},
): Promise<LinearRatio> {
	const floorMs = options.floorMs ?? 50;
	const runs = options.runs ?? 5;
	const factor = options.factor ?? LINEAR_RATIO_FACTOR;
	// warm the code paths before anything is timed
	await fastest(run, options.start, 3);
	const overhead =
		options.overhead === undefined
			? 0
			: await fastest(run, options.overhead, runs);
	let size = options.start;
	let small = (await fastest(run, size, runs)) - overhead;
	while (small < floorMs && size * 2 <= options.max) {
		size *= 2;
		small = (await fastest(run, size, runs)) - overhead;
	}
	const large = (await fastest(run, size * factor, runs)) - overhead;
	return {
		size,
		overhead,
		small,
		large,
		ratio: large / Math.max(small, 1),
		limit: 5 * factor,
	};
}
