/**
 * The two verdicts the kill criterion's guard fixtures grade.
 *
 * Every synthetic fixture in
 * `tests/unit/skills/writing-tests-mock-restore-kill-criterion-guards.test.ts`
 * builds the SHAPE of a child's output and asks whether the criterion calls
 * it a scoped kill. The assertion is written ONCE here rather than eighteen
 * times in the suite: the criterion is called the same way, with the same
 * run, and the same expectation — only the OUTPUT varies.
 *
 * The graders live here, and not in the suite, because the suite is under
 * FR-006's 500-line cap and the repetition was what pushed it over. A helper
 * is exempt from that cap, and the cap is a real gate — so the repetition is
 * removed rather than the evidence.
 *
 * THE CONTRACT the guards grade: the criterion TRIMS before it counts an
 * error header, so an error-shaped line counts wherever it is indented. That
 * is deliberate — an assertion's own expected value can be a multi-line
 * string whose lines begin with `error: `, and a block carrying two
 * error-shaped lines cannot say which test produced which diagnostic. Such a
 * block is AMBIGUOUS, and an ambiguous attribution is not evidence: no kill
 * is credited. The refusal is fail-closed, and the suite's sibling fixture —
 * a block whose ONLY error-shaped line is the header — is the positive
 * control for the other side of the same rule.
 */
import { expect } from 'bun:test';
import { AGENTS_TEST, isScopedKill } from './mock-restore-kill-criterion';

/** The synthetic output is NOT a scoped kill. */
export function expectNotAKill(output: string, message?: string): void {
	expect(
		isScopedKill({ status: 1, signal: null, error: null, output }, AGENTS_TEST),
		message,
	).toBe(false);
}

/** The synthetic output IS a scoped kill. */
export function expectAKill(output: string, message?: string): void {
	expect(
		isScopedKill({ status: 1, signal: null, error: null, output }, AGENTS_TEST),
		message,
	).toBe(true);
}
