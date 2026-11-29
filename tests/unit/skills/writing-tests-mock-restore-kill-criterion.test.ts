/**
 * The kill criterion's own probes.
 *
 * The mutation battery (`writing-tests-mock-restore-mutations.test.ts`) grades
 * the pin's mutations with a kill criterion: a mutation counts as killed only
 * when the pin FAILS WITH AN ASSERTION in the EXPECTED named test. A criterion
 * that is too loose turns the whole battery into theatre - a mutation could
 * "kill" the pin for a reason that has nothing to do with the guidance.
 *
 * These probes grade the criterion directly. They mutate the PIN file in a
 * scratch tree so the named test fails in a chosen way, and then assert what
 * the criterion concludes:
 *
 *  - an unexpected EXCEPTION in the named test is not a kill;
 *  - an EARLIER test's diagnostic-looking output is not this test's evidence;
 *  - the pin still carries the message prefix the criterion keys on.
 *
 * The criterion and the harness that runs it live in
 * `tests/helpers/mock-restore-kill-criterion.ts`.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	buildScratch,
	isScopedKill,
	MARKDOWN_HELPER_REL,
	PIN_ASSERTION_PREFIX,
	PIN_REL,
	readSurfaces,
	runPin,
} from '../../helpers/mock-restore-kill-criterion';
import { removeTreeWithRetry } from '../../helpers/tmpdir';

const REPO = process.cwd();

/** The pin test the probes make fail. */
const AGENTS_TEST = 'AGENTS.md invariant 7 keeps every load-bearing fragment';
/** The assertion the probes replace with a thrown error. */
const TARGET = 'expect(agents).toContain(RESTORE_SEMANTICS_AGENTS);';

let scratch = '';

afterEach(() => {
	if (scratch) {
		removeTreeWithRetry(scratch);
		scratch = '';
	}
});

/** The pin file with the named test's first assertion replaced by a throw. */
function pinThatThrows(): Map<string, string> {
	const files = readSurfaces(REPO);
	const pin = files.get(PIN_REL) ?? '';
	if (!pin.includes(TARGET)) {
		throw new Error('the pin no longer contains the target assertion');
	}
	files.set(
		PIN_REL,
		pin.replace(
			TARGET,
			"throw new Error('simulated unexpected exception in the named test');",
		),
	);
	return files;
}

describe('the kill criterion rejects a failure that is not a scoped assertion', () => {
	test('the pin source still carries the message prefix the criterion keys on', () => {
		// The criterion recognises a pin assertion failure by bun's default
		// error form OR by the pin's own message prefix. That prefix must
		// still exist in the sources it grades: if the messages were reworded,
		// this leg would fail rather than silently turning every
		// custom-message kill into a non-kill.
		const pin = readFileSync(join(REPO, PIN_REL), 'utf-8');
		const helper = readFileSync(join(REPO, MARKDOWN_HELPER_REL), 'utf-8');
		expect(pin + helper).toContain(PIN_ASSERTION_PREFIX);
	});

	test('an unexpected EXCEPTION in the named test is NOT a kill', () => {
		// The child still prints `(fail) <the named test>`, but the failure is
		// an exception, not an assertion - so the criterion must REJECT it.
		// Without this probe the battery would count ANY failure of the named
		// test as a kill, which is the gap this closes.
		scratch = buildScratch(pinThatThrows());
		const run = runPin(scratch);

		// The child really did fail the named test...
		expect(run.status).not.toBe(0);
		expect(run.output).toContain('(fail)');
		expect(run.output).toContain(AGENTS_TEST);
		// ...but that failure is not an assertion failure, so it is not a kill.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test("an EARLIER test's output is not this test's evidence", () => {
		// A preceding PASSING test prints something that looks exactly like an
		// assertion diagnostic, and the named test then throws. The criterion
		// must attribute the diagnostic to the test that produced it: bun
		// prints a failing test's diagnostic between the previous result line
		// and its own, so the preceding test's output is not the named test's
		// evidence. Without a per-test boundary this would count as a kill.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		const ANCHOR =
			"\ttest('AGENTS.md invariant 7 keeps every load-bearing fragment', () => {";
		if (!pin.includes(TARGET) || !pin.includes(ANCHOR)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		const PRECEDING = [
			"\ttest('a preceding test that prints a diagnostic-looking line', () => {",
			"\t\tconsole.log('error: swarm-guidance-pin: printed by an earlier test');",
			'\t});',
			'',
			ANCHOR,
		].join('\n');
		files.set(
			PIN_REL,
			pin
				.replace(
					TARGET,
					"throw new Error('simulated unexpected exception in the named test');",
				)
				.replace(ANCHOR, PRECEDING),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		// The earlier line really was printed, and the named test really did
		// fail...
		expect(run.output).toContain('printed by an earlier test');
		expect(run.output).toContain('(fail)');
		expect(run.output).toContain(AGENTS_TEST);
		// ...but the diagnostic is not this test's, so it is not a kill.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);
});
