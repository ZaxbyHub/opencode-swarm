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
	_internals,
	buildScratch,
	failureBlock,
	isScopedKill,
	MARKDOWN_HELPER_REL,
	outputWithoutBlock,
	PIN_ASSERTION_PREFIX,
	PIN_REL,
	readSurfaces,
	resultLineFor,
	runPin,
} from '../../helpers/mock-restore-kill-criterion';
import { removeTreeWithRetry } from '../../helpers/tmpdir';

const REPO = process.cwd();

/** The pin test the probes make fail. */
const AGENTS_TEST = 'AGENTS.md invariant 7 keeps every load-bearing fragment';
/** The DECOY test whose name merely CONTAINS the expected one. */
const DECOY_TEST =
	'not AGENTS.md invariant 7 keeps every load-bearing fragment (decoy)';
/** The EARLIER test that prints a diagnostic-looking line and then passes. */
const EARLIER_TEST = 'a preceding test that prints a diagnostic-looking line';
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
	test('the launch adapter bounds the child with a TIMEOUT', () => {
		// A child with no timeout would hang the suite, and a child with a
		// short one would be killed before it could finish — so the bound is
		// asserted, not assumed.
		const realSpawn = _internals.spawn;
		let seen: number | undefined;
		_internals.spawn = (_command, _args, options) => {
			seen = options.timeout;
			return { status: 0, signal: null, stdout: null, stderr: null };
		};
		try {
			runPin('unused-root');
			expect(seen).toBe(120000);
		} finally {
			_internals.spawn = realSpawn;
		}
	});

	test('the failure block keeps the RAW lines between the result boundaries', () => {
		// The block is the child's own output, with its spacing intact: a
		// block that TRIMMED its lines would lose the difference between a
		// line and the same line indented.
		const block = failureBlock(
			'(pass) prior\n  child record  \n(fail) wanted',
			'wanted',
		);
		expect(block).toBe('  child record  ');
	});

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
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();
		// ...but that failure is not an assertion failure, so it is not a kill.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test('a DIFFERENT test whose name merely CONTAINS the expected name is not a kill', () => {
		// A substring test accepted a decoy test whose name contained the
		// expected one. The decoy really fails with an assertion, and the
		// expected test really passes - so the criterion must not count it.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		const ANCHOR =
			"\ttest('AGENTS.md invariant 7 keeps every load-bearing fragment', () => {";
		const TARGET = 'expect(agents).toContain(RESTORE_SEMANTICS_AGENTS);';
		if (!pin.includes(ANCHOR) || !pin.includes(TARGET)) {
			throw new Error('the pin no longer contains the expected test');
		}
		// The decoy really FAILS, with an assertion, and its name merely
		// CONTAINS the expected one.
		files.set(
			PIN_REL,
			pin
				.replace(
					ANCHOR,
					"\ttest('not AGENTS.md invariant 7 keeps every load-bearing fragment (decoy)', () => {",
				)
				.replace(TARGET, "expect('decoy').toBe('a different value');"),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		// The decoy really failed with an assertion...
		expect(run.status).not.toBe(0);
		expect(resultLineFor(run.output, '(fail)', DECOY_TEST)).not.toBeNull();
		// ...but it is NOT the expected test.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test("a thrown error whose message imitates the pin's prefix is not a kill", () => {
		// The criterion recognised an assertion by its `error:` header, so a
		// thrown Error whose message imitated the pin's own custom prefix
		// counted as an assertion failure. An assertion also prints a
		// diagnostic; a thrown error prints its stack and nothing else.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		const TARGET = 'expect(agents).toContain(RESTORE_SEMANTICS_AGENTS);';
		if (!pin.includes(TARGET)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		files.set(
			PIN_REL,
			pin.replace(
				TARGET,
				"throw new Error('swarm-guidance-pin: this is a thrown exception, not an assertion');",
			),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		// The named test really failed...
		expect(run.status).not.toBe(0);
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();
		// ...but it is an exception, not an assertion failure.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test('an ordinary MULTILINE exception is not a kill', () => {
		// bun prints an exception's whole message under ONE `error:` header, so
		// an exception whose message contains a line beginning with `Expected:`
		// was read as an assertion diagnostic. bun separates a real assertion's
		// diagnostic from its header with a BLANK LINE, and the criterion now
		// requires that separation.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		if (!pin.includes(TARGET)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		files.set(
			PIN_REL,
			pin.replace(
				TARGET,
				"throw new Error('swarm-guidance-pin: ordinary exception, not an assertion\\nExpected: this is exception text');",
			),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		expect(run.status).not.toBe(0);
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();
		expect(run.output).toContain('Expected: this is exception text');
		// The message text is not an assertion diagnostic.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test('an ordinary exception whose message carries a DIAGNOSTIC LINE is not a kill', () => {
		// The criterion used to recognise a diagnostic by its LAYOUT - a line
		// beginning with `Expected:` after a blank line - so an ordinary
		// exception whose message carried that line satisfied it. The rule now
		// requires a PAIR of diagnostic lines, which an ordinary message does
		// not carry.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		if (!pin.includes(TARGET)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		files.set(
			PIN_REL,
			pin.replace(
				TARGET,
				"throw new Error('swarm-guidance-pin: ordinary exception, not an assertion\\n\\nExpected: this is exception text');",
			),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		expect(run.status).not.toBe(0);
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();
		expect(run.output).toContain('Expected: this is exception text');
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test("an EARLIER FAILING test's diagnostic is not this test's evidence", () => {
		// The same boundary as the earlier PASSING test, but the earlier test
		// FAILS with an assertion. Clearing the buffer only at `(pass)` lines
		// would leave the earlier failure's diagnostic in place, and the named
		// test's own exception would then be read as an assertion.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		const ANCHOR =
			"\ttest('AGENTS.md invariant 7 keeps every load-bearing fragment', () => {";
		if (!pin.includes(TARGET) || !pin.includes(ANCHOR)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		const PRECEDING = [
			"\ttest('an earlier test that fails with an assertion', () => {",
			"\t\texpect('decoy').toBe('a different value');",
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

		expect(run.status).not.toBe(0);
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();
		// The earlier failure's diagnostic is not the named test's evidence.
		// The named test's OWN block carries no diagnostic pair: a check
		// that merged the two blocks would carry the earlier test pair, and
		// the ambiguity guard would reject the merged block for a
		// DIFFERENT reason - so this assertion, not the verdict, is what
		// the failed-result reset has to satisfy.
		expect(failureBlock(run.output, AGENTS_TEST)).not.toContain('Expected:');
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test("an EARLIER test's output is not this test's evidence", () => {
		// A preceding PASSING test prints a COMPLETE assertion-shaped
		// diagnostic - the `error:` header AND the `Expected:` / `Received:`
		// lines - and the named test then throws. The criterion must attribute
		// the diagnostic to the test that produced it: bun prints a failing
		// test's diagnostic between the previous result line and its own, so the
		// preceding test's output is not the named test's evidence. Without a
		// per-test boundary this would count as a kill.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		const ANCHOR =
			"\ttest('AGENTS.md invariant 7 keeps every load-bearing fragment', () => {";
		if (!pin.includes(TARGET) || !pin.includes(ANCHOR)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		const PRECEDING = [
			// The diagnostic is printed to STDERR, where bun's own result lines
			// live: the helper concatenates stdout BEFORE stderr, so a
			// diagnostic on stdout would not sit where the boundary logic
			// expects it, and removing the `(pass)` reset would leave the
			// suite green.
			"\ttest('a preceding test that prints a diagnostic-looking line', () => {",
			"\t\tconsole.error('error: expect(received).toBe(expected) (printed by an earlier test)');",
			"\t\tconsole.error('');",
			"\t\tconsole.error('Expected: true');",
			"\t\tconsole.error('Received: false');",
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

		// The earlier line really was printed...
		expect(run.output).toContain('printed by an earlier test');
		// ...and the earlier test really PASSED, so its diagnostic is not a
		// failure of its own. The premise is checked by the ABSENCE of a
		// failure line naming it: bun stopped printing the result line of a
		// PASSING test in 1.3.14, and the repository's engines allow that
		// version, so requiring the '(pass)' line would fail on a runner
		// the criterion itself handles correctly. The criterion's own
		// boundary mechanism is still exercised wherever the runner prints
		// result lines at all.
		expect(resultLineFor(run.output, '(fail)', EARLIER_TEST)).toBeNull();
		// ...and the named test really FAILED - likewise bound to its own
		// result line rather than to a name appearing anywhere in the output.
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();
		// ...but the diagnostic is not this test's, so it is not a kill.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test("a diagnostic printed BEFORE the error header is not this error's evidence", () => {
		// The criterion recognises an assertion by its `error:` header AND a
		// diagnostic line. Scanned INDEPENDENTLY, a named exception preceded by
		// a diagnostic-shaped line satisfied both - so the evidence has to be
		// tied to the reported error. bun prints the header and THEN the
		// diagnostic, so a diagnostic BEFORE the header belongs to something
		// else.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		if (!pin.includes(TARGET)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		// The pair is printed BEFORE the header the named test reports, so it
		// belongs to something else. A COMPLETE pair is used here - a single
		// `Expected:` line would be rejected by the pair requirement, which
		// would MASK the ordering rule this probe exists to pin. No `error:`
		// header is printed with it: a fake header would move the criterion's
		// header index onto the noise and change what the probe measures.
		const NOISE = [
			"\t\tconsole.error('');",
			"\t\tconsole.error('Expected: misleading telemetry');",
			"\t\tconsole.error('Received: also misleading');",
		].join('\n');
		files.set(
			PIN_REL,
			pin
				.replace(
					TARGET,
					"throw new Error('swarm-guidance-pin: ordinary exception, not an assertion');",
				)
				.replace(
					'const agents = normalize(paragraphContaining(read(AGENTS), AGENTS_MARKER));',
					'const agents = normalize(paragraphContaining(read(AGENTS), AGENTS_MARKER));\n' +
						NOISE,
				),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		expect(run.status).not.toBe(0);
		expect(run.output).toContain('misleading telemetry');
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();
		// The diagnostic belongs to something else, so this is not a kill.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test('an ordinary exception whose message carries a DIAGNOSTIC PAIR is not a kill', () => {
		// The pair requirement rejects an ordinary message that carries BOTH
		// diagnostic lines - and that message may put them anywhere, including
		// before the header it belongs to. The evidence must be tied to the
		// REPORTED error: bun prints the header and THEN the diagnostic, so a
		// pair that precedes the header belongs to something else.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		if (!pin.includes(TARGET)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		files.set(
			PIN_REL,
			pin.replace(
				TARGET,
				"throw new Error('swarm-guidance-pin: ordinary exception, not an assertion\\nExpected: true\\nReceived: false');",
			),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		expect(run.status).not.toBe(0);
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();
		// The message text is not an assertion diagnostic.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test('a genuine `not.toThrow` assertion failure IS a kill', () => {
		// bun prints an ALTERNATE diagnostic form for a failing
		// `not.toThrow`: `Error name:` and `Error message:` instead of
		// `Expected:` and `Received:`. The criterion accepts that form, so it
		// must be proven against a REAL child - a synthetic fixture would
		// prove only that the helper accepts a string.
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		if (!pin.includes(TARGET)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		files.set(
			PIN_REL,
			pin.replace(
				TARGET,
				"expect(() => { throw new Error('swarm-guidance-pin: the marker is absent'); }).not.toThrow();",
			),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		// The child really failed in the named test...
		expect(run.status).not.toBe(0);
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();
		// ...and bun really printed the ALTERNATE diagnostic form.
		expect(run.output).toContain('Error name:');
		expect(run.output).toContain('Error message:');
		// So the criterion must count it as a kill.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(true);
	}, 180_000);

	test("a REAL child's own record is seen, and it cannot land inside a diagnostic", () => {
		// The criterion reads the child's RECORDS for the process-failure
		// phrases. This probe establishes, against a REAL child, that such a
		// record is reachable and that it survives the removal of the
		// assertion's diagnostic.
		//
		// The child prints the record on its STDOUT and bun prints the test
		// results on its STDERR, and the harness concatenates the two - stdout
		// first. So the child's own record is a separate SECTION of the output
		// and can never sit inside a diagnostic region. The criterion must
		// not DEPEND on that: a record that DID land inside one must still be
		// read, which is what the synthetic guard in the guards suite pins.
		const RECORD = 'Unhandled error between tests';
		const files = readSurfaces(REPO);
		const pin = files.get(PIN_REL) ?? '';
		if (!pin.includes(TARGET)) {
			throw new Error('the pin no longer contains the target assertion');
		}
		files.set(
			PIN_REL,
			pin.replace(
				TARGET,
				`console.log(${JSON.stringify(RECORD)});\n\t\texpect(agents).toContain('a fragment the guidance does not carry');`,
			),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		// The child really printed the record, and really failed the named test.
		expect(run.output).toContain(RECORD);
		expect(run.status).not.toBe(0);
		expect(resultLineFor(run.output, '(fail)', AGENTS_TEST)).not.toBeNull();

		// The record is in the child's own section: it precedes bun's first
		// diagnostic header, so it is not part of any diagnostic.
		const recordAt = run.output.indexOf(RECORD);
		const headerAt = run.output.indexOf('error: expect(');
		expect(recordAt).toBeGreaterThan(-1);
		expect(headerAt).toBeGreaterThan(-1);
		expect(recordAt).toBeLessThan(headerAt);

		// And it survives the removal of the diagnostic text, so the criterion
		// sees it - a broken child is not credited with a kill.
		expect(outputWithoutBlock(run.output)).toContain(RECORD);
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);
});
