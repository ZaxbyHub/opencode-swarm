/**
 * The kill criterion for the guidance-mutation battery
 * (`tests/unit/skills/writing-tests-mock-restore-mutations.test.ts`).
 *
 * A mutation "kills" the pin when the pin FAILS. A failing test is not
 * enough, for two separate reasons:
 *
 *  - an UNRELATED failing test would satisfy a bare `(fail)` check, so the
 *    criterion must name the EXPECTED test;
 *  - an unexpected EXCEPTION inside the named test prints `(fail) <name>` too,
 *    without the pin's own assertion ever having rejected the mutation. The
 *    criterion therefore requires an ASSERTION failure.
 *
 * bun prints the error and its assertion signature ABOVE the `(fail)` line, so
 * the block of output that precedes a `(fail)` line is that test's own output.
 * This module holds that criterion on its own so it can be graded directly,
 * rather than only through the mutations that happen to trip it.
 */

/** The result of one run of the pin in a child process. */
export type PinRun = {
	status: number | null;
	output: string;
	/** The termination signal, if the child was KILLED (e.g. by the spawn timeout). */
	signal: NodeJS.Signals | null;
	/** A spawn/timeout error, if the child never ran or was cut short. */
	error: string | null;
};

/**
 * bun's DEFAULT assertion-error prefix: `expect(x).toContain(y)` prints
 * `error: expect(received).toContain(expected)`.
 */
export const BUN_ASSERTION_ERROR = 'error: expect(';

/**
 * The prefix every CUSTOM assertion message in the pin carries. bun prints the
 * custom message INSTEAD of its default form, so a criterion that only knew
 * the default form would miss a pin assertion that carries a message. The pin
 * inlines this literal in its messages; the battery checks the pin source for
 * it, so neither side can drift from the other.
 */
export const PIN_ASSERTION_PREFIX = 'swarm-guidance-pin:';

/**
 * The output bun printed for the failing test named `testName`: the block of
 * lines that PRECEDES its `(fail)` line, where bun prints the error and its
 * assertion signature. `null` when that test did not fail.
 */
export function failureBlock(output: string, testName: string): string | null {
	let block: string[] = [];
	for (const line of output.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed.startsWith('(fail)')) {
			block.push(line);
			continue;
		}
		if (trimmed.includes(testName)) {
			return block.join('\n');
		}
		block = [];
	}
	return null;
}

/**
 * A kill must be a scoped ASSERTION failure IN THE EXPECTED TEST. A bare
 * "(fail)" is not enough: an unrelated failing test would satisfy it, and so
 * would an unexpected exception inside the named test. A timeout, an import
 * error, a startup failure or a broken program is never a kill.
 */
export function isScopedKill(run: PinRun, expectedTest: string): boolean {
	// The failure marker and the expected test name must appear on the SAME
	// line. Checking them independently would count a kill whenever the
	// expected test passed and some OTHER test failed.
	const failedLines = run.output
		.split('\n')
		.filter((line) => line.includes('(fail)'));
	const namesExpectedTest = failedLines.some((line) =>
		line.includes(expectedTest),
	);
	// The child must have TERMINATED NORMALLY. A child that printed the
	// expected failure and then hung until the spawn timeout killed it is
	// NOT a kill: `spawnSync` reports that as a signal (and/or an error),
	// not as a normal exit. Rejecting timeout TEXT alone is not enough.
	const terminatedNormally =
		run.signal === null && run.error === null && run.status !== null;
	const notATimeout = !/timed out|timeout of/i.test(run.output);
	const notAStartupFailure =
		!run.output.includes('Cannot find module') &&
		!run.output.includes('Cannot find package') &&
		!run.output.includes('did not match any test files') &&
		!run.output.includes('ENOENT');
	// The program must not have broken: a parse error or an unhandled error
	// between tests is not a kill either.
	const notABrokenProgram =
		!run.output.includes('Unhandled error between tests') &&
		!run.output.includes('error: Unexpected') &&
		!run.output.includes('SyntaxError');
	// The failure must be an ASSERTION failure in the named test. An
	// unexpected exception inside that test prints `(fail) <name>` as well, so
	// the checks above would pass without the pin's assertion ever having
	// rejected the mutation. An assertion failure is recognised either by
	// bun's DEFAULT error form or by the pin's own message prefix.
	const block = failureBlock(run.output, expectedTest);
	const isAssertionFailure =
		block !== null &&
		(block.includes(BUN_ASSERTION_ERROR) ||
			block.includes(PIN_ASSERTION_PREFIX));
	return (
		failedLines.length > 0 &&
		namesExpectedTest &&
		isAssertionFailure &&
		terminatedNormally &&
		notATimeout &&
		notAStartupFailure &&
		notABrokenProgram
	);
}
