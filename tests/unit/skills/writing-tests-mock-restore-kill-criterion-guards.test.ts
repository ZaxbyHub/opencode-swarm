/**
 * The kill criterion's REJECTION GUARDS, graded directly.
 *
 * A criterion is a set of guards, and every one of them must be pinned by a
 * control: removing a guard that no control covers leaves the suite green
 * while the criterion accepts something it must not.
 *
 * This file grades the guards over SYNTHETIC runs - the shape of the child's
 * output is constructed directly, so a guard can be exercised without
 * arranging a real child process to produce that shape. The live-child
 * probes, which run the pin for real, live in
 * `writing-tests-mock-restore-kill-criterion.test.ts`; the criterion and the
 * harness it runs on live in `tests/helpers/mock-restore-kill-criterion.ts`.
 */

import { describe, expect, test } from 'bun:test';
import {
	DUPLICATE_RESULT_OUTPUT,
	EARLIER_PASSING_TEST_OUTPUT,
	EXACT_MATCHER_OUTPUT,
	expectAKill,
	expectNotAKill,
	GENUINE_OUTPUT,
	INDENTED_ERROR_OUTPUT,
	INNOCUOUS_OUTPUT,
	INTERVENING_RECORD_OUTPUT,
	LATE_UNHANDLED_OUTPUT,
	PAIR_AFTER_STACK_OUTPUT,
	PAIR_BEFORE_STACK_OUTPUT,
	PIN_PREFIXED_HEADER_OUTPUT,
	QUOTED_PROCESS_FAILURE_OUTPUT,
	RECORDS_OUTPUT,
	SECOND_ASSERTION_HEADER_OUTPUT,
	SECOND_ERROR_HEADER_OUTPUT,
	STARTUP_MARKER_OUTPUT,
	STARTUP_TEXT_AFTER_A_PASSING_RESULT_OUTPUT,
	STARTUP_TEXT_AFTER_A_RESULT_OUTPUT,
	TIMEOUT_MARKER_OUTPUT,
	WITH_RECORD_OUTPUT,
	WITHOUT_RECORD_OUTPUT,
} from '../../helpers/mock-kill-verdicts';
import {
	_internals,
	AGENTS_TEST,
	changedFiles,
	failureBlock,
	isScopedKill,
	type PinRun,
	resultLineFor,
	runPin,
} from '../../helpers/mock-restore-kill-criterion';
import {
	EXPECTED_REJECTION_STIMULI,
	REJECTIONS as REJECTION_ROWS,
} from '../../helpers/mock-restore-rejections';

describe('every rejection guard of the kill criterion is load-bearing', () => {
	test('the exact-result matcher matches a name EXACTLY and nothing else', () => {
		// The matcher must find a result line by the test's name and by
		// nothing looser. A substring lookup would return a DIFFERENT test's
		// line, so the negative cases are as load-bearing as the positive
		// ones.
		const output = EXACT_MATCHER_OUTPUT;

		// The exact name is found.
		expect(resultLineFor(output, '(pass)', AGENTS_TEST)).toContain('(pass)');
		expect(resultLineFor(output, '(fail)', AGENTS_TEST)).toContain('(fail)');

		// A name that merely CONTAINS the expected one is NOT found: the
		// decoy's own line names a different test.
		expect(
			resultLineFor(output, '(fail)', `not ${AGENTS_TEST} (decoy)`),
		).toContain('decoy');
		// And a name that is a PREFIX of another test's name is not found
		// under the shorter name.
		expect(resultLineFor(output, '(fail)', 'AGENTS.md invariant 7')).toBeNull();
		// A name that no result line carries at all is not found.
		expect(resultLineFor(output, '(fail)', 'a test that never ran')).toBeNull();
		// A marker that appears only in the DIAGNOSTIC text is not a result
		// line, so it is not found either.
		expect(
			resultLineFor(
				`error: expect(received).toBe(expected)\n${AGENTS_TEST}`,
				'(fail)',
				AGENTS_TEST,
			),
		).toBeNull();
	});

	test('an AMBIGUOUS duplicate result line is not a kill', () => {
		// Two result lines naming the same test are ambiguous: which of them
		// the diagnostic belongs to is not decidable, so the output is not
		// credited.
		const output = DUPLICATE_RESULT_OUTPUT;

		expectNotAKill(output);
	});

	test('a SECOND error header in the block is not a kill', () => {
		// bun prints a failing test's diagnostic between the previous RESULT
		// line and its own, so the boundary says whose output it is. bun
		// stopped printing the result line of a PASSING test in 1.3.14, and
		// the repository's engines allow that version: an earlier test's
		// diagnostic and the named test's own error then land in the SAME
		// block, and the earlier one's assertion-shaped PAIR would be
		// credited to the named test — a FALSE KILL. Two error headers in one
		// block mean the output cannot say which test produced which
		// diagnostic, so no kill is credited: an ambiguous attribution is
		// not evidence.
		const output = SECOND_ERROR_HEADER_OUTPUT;

		expectNotAKill(output);
	});

	test("a SECOND ASSERTION header is not credited as the named test's evidence", () => {
		// The ambiguity rule refuses ANY block carrying more than one error
		// header. The case that matters is a second ASSERTION header: the
		// criterion must not pick the second one and credit ITS pair to the
		// named test. The sibling guard above ends with an EXCEPTION's header,
		// which is a different shape.
		const output = SECOND_ASSERTION_HEADER_OUTPUT;

		expectNotAKill(output);
	});

	test("a second PIN-PREFIXED header is not credited as the named test's evidence", () => {
		// The pin's own message carries its own prefix, so a block can hold
		// the pin's header AND another header with the SAME prefix. The rule
		// refuses every block that carries more than one error header, and
		// this is the shape where a "second header with a custom prefix" rule
		// would be tempted to credit the second one.
		const output = PIN_PREFIXED_HEADER_OUTPUT;

		expectNotAKill(output);
	});

	test('an INTERVENING child record does not become the assertion evidence', () => {
		// The child's OWN record may sit between the assertion's header and
		// its diagnostic pair. The pair is what an assertion carries, so the
		// record does not make the block a diagnostic — and a rule that
		// stopped at the record would credit the wrong text.
		const output = INTERVENING_RECORD_OUTPUT;

		expectNotAKill(output);
	});

	test('the ALTERNATE pair grammar with no expected value is not a kill', () => {
		// The criterion accepts bun's ALTERNATE diagnostic form - `Error name:`
		// and `Error message:` - but only as a PAIR: the two lines together
		// carry the exception's name and message. A block that carries only
		// one of them is not the diagnostic, so it is not a kill.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Error name: "TypeError"',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expectNotAKill(output);
	});

	test('the ALTERNATE pair grammar with no expected value is not a kill', () => {
		// The criterion accepts bun's ALTERNATE diagnostic form - `Error name:`
		// and `Error message:` - but only as a PAIR: the two lines together
		// carry the exception's name and message. A block that carries only
		// one of them is not the diagnostic, so it is not a kill.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Error name: "TypeError"',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expectNotAKill(output);
	});

	test('the ALTERNATE pair grammar with no expected value is not a kill', () => {
		// The criterion accepts bun's ALTERNATE diagnostic form - `Error name:`
		// and `Error message:` - but only as a PAIR: the two lines together
		// carry the exception's name and message. A block that carries only
		// one of them is not the diagnostic, so it is not a kill.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Error name: "TypeError"',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expectNotAKill(output);
	});

	test('the ALTERNATE pair grammar needs BOTH of its halves', () => {
		// The criterion accepts bun's ALTERNATE diagnostic form - `Error name:`
		// and `Error message:` - but only as a PAIR. A block that carries
		// only the message is not the diagnostic either.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Error message: "the message"',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expectNotAKill(output);
	});

	test('an INDENTED error line after a legitimate pair is STILL a second header', () => {
		// An error-shaped line counts wherever it sits — the criterion
		// TRIMS before it counts — so this block carries TWO headers and is
		// AMBIGUOUS. The contract is stated with the graders.
		const output = INDENTED_ERROR_OUTPUT;

		expectNotAKill(output);
	});

	test('a startup marker quoted by an ASSERTION does not reject the kill', () => {
		// The words "Cannot find module" and "ENOENT" are only a STARTUP
		// failure when the child printed them BEFORE any test ran. An
		// assertion whose expected value quotes them is a genuine kill.
		for (const marker of ['Cannot find module', 'ENOENT']) {
			const output = STARTUP_MARKER_OUTPUT(marker);

			expectAKill(
				output,
				`an assertion quoting ${marker} must still be a kill`,
			);
		}
	});

	test('a TIMEOUT quoted by an ASSERTION does not reject the kill', () => {
		// The same rule for the timeout markers: "timed out" in the CHILD's own
		// records means the child timed out, but the same words inside an
		// assertion's expected value are just the assertion's text.
		const output = TIMEOUT_MARKER_OUTPUT;

		expectAKill(
			output,
			'an assertion quoting "timed out" must still be a kill',
		);
	});

	test('a diagnostic pair AFTER the stack frame is not the diagnostic', () => {
		// The lines after the diagnostic block are the stack trace. A COMPLETE
		// pair printed there - each token on its OWN line, so the anchored
		// patterns would match it - is still not this test's diagnostic. The
		// earlier fixture quoted the tokens INSIDE a frame, where they never
		// began a line and so could not be matched at all; it proved nothing
		// about where the scan stops.
		const output = PAIR_AFTER_STACK_OUTPUT;

		expectNotAKill(output);
	});

	test('a diagnostic pair BEFORE the stack frame IS the diagnostic', () => {
		// The positive control for the same rule: the pair in its proper place
		// - right after the header and its blank line - counts.
		const output = PAIR_BEFORE_STACK_OUTPUT;

		expectAKill(output);
	});

	test('a LATE unhandled error between tests is not a kill', () => {
		// The child's own records - not the expected test's diagnostic - carry
		// the process-failure phrases. A record printed AFTER the failing test
		// still means the program broke, so it must be read from the child's
		// records rather than from the startup region alone.
		const output = LATE_UNHANDLED_OUTPUT;

		expectNotAKill(output);
	});

	test('a process-failure record INSIDE the diagnostic interval is not a kill', () => {
		// The child's own RECORDS must not be erased just because they follow an
		// assertion's header. An earlier version of the criterion removed
		// everything from the header to the end of the block, so a record in this
		// interval was erased along with the diagnostic - and the phrase was
		// never seen, so a child that broke was credited with a kill.
		const WITH_RECORD = WITH_RECORD_OUTPUT;

		expectNotAKill(WITH_RECORD);

		// The positive control: the SAME output without the record is a kill, so
		// the record is what decides it - the diagnostic alone does not.
		const WITHOUT_RECORD = WITHOUT_RECORD_OUTPUT;
		expectAKill(WITHOUT_RECORD);
	});

	test('an assertion that QUOTES a process-failure phrase is still a kill', () => {
		// The other side of the same rule: the phrase in the assertion's own
		// DIAGNOSTIC is the assertion's text, not a record of a broken child. So
		// the diagnostic text must still be removed before the records are
		// searched - otherwise an assertion whose expected value happens to say
		// "timed out" would be refused.
		const output = QUOTED_PROCESS_FAILURE_OUTPUT;

		expectAKill(output);
	});

	test('the changed-file comparison detects a no-op and a wrong-file edit', () => {
		// The battery binds each leg to the files it edits. The comparison must
		// actually discriminate: a leg that edits nothing must report nothing
		// changed, and a leg that edits a file it does not claim must name that
		// file. A comparison that always returned an empty list would let both
		// through.
		const before = new Map([
			['AGENTS.md', 'a'],
			['SKILL.md', 'b'],
		]);

		expect(changedFiles(before, new Map(before))).toEqual([]);

		const noOp = new Map(before);
		noOp.set('AGENTS.md', 'a');
		expect(changedFiles(before, noOp)).toEqual([]);

		const wrongFile = new Map(before);
		wrongFile.set('SKILL.md', 'changed');
		expect(changedFiles(before, wrongFile)).toEqual(['SKILL.md']);

		const both = new Map(before);
		both.set('AGENTS.md', 'changed');
		both.set('SKILL.md', 'changed too');
		expect(changedFiles(before, both)).toEqual(['AGENTS.md', 'SKILL.md']);
	});

	test('a child record that looks like bun output is still seen', () => {
		// The child's own records are removed from the search ONLY where the
		// assertion's own text is: the header and the run of PAIR lines that
		// follows it. A record that happens to begin with a character bun also
		// uses - "- ", "+ " - is the child's, and a broken child must not be
		// credited with a kill because its record was discarded.
		const RECORDS = RECORDS_OUTPUT;
		for (const record of RECORDS) {
			const output = [
				'error: expect(received).toBe(expected)',
				'',
				'Expected: true',
				'Received: false',
				'',
				'      at <anonymous>',
				record,
				`      at ${AGENTS_TEST}`,
				`(fail) ${AGENTS_TEST} [0.50ms]`,
			].join('\n');

			expectNotAKill(output);
		}

		// The other side of the same rule: an innocuous record that merely
		// LOOKS like bun output carries no failure phrase, so it does not
		// disqualify the kill. The record is kept - it is the phrase, not the
		// record's shape, that decides.
		const innocuous = INNOCUOUS_OUTPUT;
		expectAKill(innocuous);
	});

	test('the changed-file comparison detects a DELETED file', () => {
		// A leg that removes an entry from the map leaves no trace in the
		// after-image, and the scratch tree then writes the missing entry as an
		// empty file. The comparison must run over the union of the two key
		// sets, so the deletion is reported.
		const before = new Map([
			['AGENTS.md', 'a'],
			['SKILL.md', 'b'],
		]);

		const deleted = new Map(before);
		deleted.delete('SKILL.md');
		expect(changedFiles(before, deleted)).toEqual(['SKILL.md']);

		const added = new Map(before);
		added.set('AGENTS.md', 'changed');
		added.set('FRAGMENT.md', 'new');
		expect(changedFiles(before, added)).toEqual(['AGENTS.md', 'FRAGMENT.md']);
	});

	test('each rejection row carries ITS OWN stimulus', () => {
		// A row that carried another row's payload would still be rejected -
		// by the same guard, and for the wrong reason. Each row is bound to
		// the text that distinguishes its own stimulus.
		for (const [label, patch] of REJECTION_ROWS) {
			const stimulus = EXPECTED_REJECTION_STIMULI[label];
			expect(stimulus, `no stimulus is bound to ${label}`).toBeDefined();
			expect(
				JSON.stringify(patch),
				`the row ${label} does not carry its own stimulus`,
			).toContain(stimulus);
		}
	});

	test('each rejection guard is load-bearing, and the genuine assertion is a kill', () => {
		// Every guard in the criterion must be pinned by a control, or removing
		// it would leave the suite green.
		const GENUINE = GENUINE_OUTPUT;

		const base = { status: 1, signal: null, error: null };

		const REJECTIONS = REJECTION_ROWS;

		// The positive control: a genuine assertion failure in the expected test.
		expect(isScopedKill({ ...base, output: GENUINE }, AGENTS_TEST)).toBe(true);

		for (const [label, patch] of REJECTIONS) {
			expect(
				isScopedKill({ ...base, ...patch } as PinRun, AGENTS_TEST),
				`${label} must not be a kill`,
			).toBe(false);
		}
	});
	// The fifteenth test engineer's survivors, as fixtures.

	test("the launch adapter carries the child's TERMINATION SIGNAL through", () => {
		// The criterion refuses a kill whose child was killed by a SIGNAL: the
		// child never finished, so its output cannot say what it saw. The
		// adapter that launches the child must therefore carry the signal
		// through — an adapter that drops it would report a child that died
		// as one that exited normally.
		const realSpawn = _internals.spawn;
		_internals.spawn = () => ({
			status: null,
			signal: 'SIGTERM',
			stdout: null,
			stderr: null,
		});
		try {
			expect(runPin('unused-root').signal).toBe('SIGTERM');
		} finally {
			_internals.spawn = realSpawn;
		}
	});

	test("the launch adapter carries the child's EXIT STATUS through", () => {
		// The status is the child's own, not a normalised one: a runner
		// that squashed every nonzero status to 1 would report a child that
		// exited 7 as one that exited 1.
		const realSpawn = _internals.spawn;
		_internals.spawn = () => ({
			status: 7,
			signal: null,
			stdout: null,
			stderr: null,
		});
		try {
			expect(runPin('unused-root').status).toBe(7);
		} finally {
			_internals.spawn = realSpawn;
		}
	});

	test("the launch adapter carries the child's SPAWN ERROR through", () => {
		// A child that could not be started has no output to judge, so the
		// criterion refuses it — which depends on the adapter.
		const realSpawn = _internals.spawn;
		_internals.spawn = () => ({
			status: null,
			signal: null,
			stdout: null,
			stderr: null,
			error: new Error('test spawn error'),
		});
		try {
			expect(runPin('unused-root').error).toBe('test spawn error');
		} finally {
			_internals.spawn = realSpawn;
		}
	});

	test('an EMPTY file that was added, and one that was deleted, are changes', () => {
		// The comparison reads the two maps by KEY, and an absent key is not
		// the same thing as an empty value: a file that was added with no
		// content is still a file that is now there, and a file that was
		// deleted is still a file that is gone. A comparison that reads an
		// absent key as an empty string reports NEITHER.
		const empty = new Map([['empty.md', '']]);
		expect(changedFiles(new Map(), empty)).toEqual(['empty.md']);
		expect(changedFiles(empty, new Map())).toEqual(['empty.md']);
		// An UNCHANGED empty file is not a change.
		const before = new Map([['empty.md', '']]);
		const after = new Map([
			['empty.md', ''],
			['changed.md', 'now'],
		]);
		expect(changedFiles(before, after)).toEqual(['changed.md']);
		// A CRLF line is not an LF line: the comparison reads the bytes.
		expect(
			changedFiles(new Map([['foo', 'a\n']]), new Map([['foo', 'a\r\n']])),
		).toEqual(['foo']);
	});

	test("a PASSING test's result cuts the block before it", () => {
		// A passing test's diagnostic belongs to THAT test. Its result line
		// ends the block, so the diagnostic is not carried into the next
		// test's evidence — and the named test, which failed without a
		// diagnostic of its own, is not a kill.
		expectNotAKill(EARLIER_PASSING_TEST_OUTPUT);
	});

	test('startup-looking text after a prior result is not a startup failure', () => {
		// The startup markers are read from the child's own STARTUP records:
		// what it printed BEFORE any test ran. A record that reads like a
		// startup failure but was printed AFTER a result line is the child's
		// own record, and it must not refuse the genuine assertion beside it.
		expectAKill(STARTUP_TEXT_AFTER_A_RESULT_OUTPUT);
	});
	// The fifteenth and sixteenth test engineers' survivors, as fixtures.

	test('each grader REFUSES the other verdict', () => {
		// A grader that asserted nothing would satisfy every fixture that
		// uses it, so each grader is fed the OTHER verdict and must refuse.
		expect(() => expectNotAKill(STARTUP_TEXT_AFTER_A_RESULT_OUTPUT)).toThrow(
			/Expected/,
		);
		expect(() => expectAKill(EARLIER_PASSING_TEST_OUTPUT)).toThrow(/Expected/);
		// And a grader that refused ONE exact output — the very output the
		// fixture above uses — and passed everything else would satisfy that
		// fixture too. So each grader is fed the other verdict with a
		// banner in front of it, and must still refuse.
		expect(() =>
			expectNotAKill(`bun banner\n${STARTUP_TEXT_AFTER_A_RESULT_OUTPUT}`),
		).toThrow();
		expect(() =>
			expectAKill(`bun banner\n${EARLIER_PASSING_TEST_OUTPUT}`),
		).toThrow();
	});

	test('startup-looking text after a PASSING result is not a startup failure', () => {
		// The boundary is any RESULT line — a passing one as much as a
		// failing one.
		expectAKill(STARTUP_TEXT_AFTER_A_PASSING_RESULT_OUTPUT);
	});

	test('a diagnostic line whose word merely STARTS with Expected is not a pair', () => {
		// The PAIR is `Expected:` and `Received:`. A line that merely
		// starts with the same letters — `Expectedness:` — is not the
		// diagnostic's first half, and a scan that matched it would credit
		// a block with no diagnostic at all.
		expectNotAKill(
			[
				'error: expect(received).toBe(expected)',
				'',
				'Expectedness: true',
				'Received: false',
				'',
				'      at <anonymous>',
				`(fail) ${AGENTS_TEST} [0.50ms]`,
			].join('\n'),
		);
	});
});
