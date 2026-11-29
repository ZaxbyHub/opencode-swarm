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
	type PinRun,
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
		expect(run.output).toContain('(fail)');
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
		expect(run.output).toContain('(fail)');
		expect(run.output).toContain(AGENTS_TEST);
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
		expect(run.output).toContain('(fail)');
		expect(run.output).toContain(AGENTS_TEST);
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
		expect(run.output).toContain('(fail)');
		expect(run.output).toContain(AGENTS_TEST);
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
		expect(run.output).toContain('(fail)');
		expect(run.output).toContain(AGENTS_TEST);
		// The earlier failure's diagnostic is not the named test's evidence.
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

		// The earlier line really was printed, and the named test really did
		// fail...
		expect(run.output).toContain('printed by an earlier test');
		expect(run.output).toContain('(pass)');
		expect(run.output).toContain('(fail)');
		expect(run.output).toContain(AGENTS_TEST);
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
		const NOISE = ["\t\tconsole.error('Expected: misleading telemetry');"].join(
			'\n',
		);
		files.set(
			PIN_REL,
			pin
				.replace(
					TARGET,
					"throw new Error('swarm-guidance-pin: ordinary exception, not an assertion');",
				)
				.replace(
					'const agents = paragraphContaining(read(AGENTS), AGENTS_MARKER);',
					'const agents = paragraphContaining(read(AGENTS), AGENTS_MARKER);\n' +
						NOISE,
				),
		);
		scratch = buildScratch(files);
		const run = runPin(scratch);

		expect(run.status).not.toBe(0);
		expect(run.output).toContain('misleading telemetry');
		expect(run.output).toContain('(fail)');
		expect(run.output).toContain(AGENTS_TEST);
		// The diagnostic belongs to something else, so this is not a kill.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);

	test('each rejection guard is load-bearing, and the genuine assertion is a kill', () => {
		// Every guard in the criterion must be pinned by a control, or removing
		// it would leave the suite green.
		const GENUINE = [
			'error: expect(received).toBe(expected)',
			'',
			'Expected: true',
			'Received: false',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');

		const base = { status: 1, signal: null, error: null };

		// The positive control: a genuine assertion failure in the expected test.
		expect(isScopedKill({ ...base, output: GENUINE }, AGENTS_TEST)).toBe(true);

		const REJECTIONS: [string, Partial<PinRun>][] = [
			['a timeout', { output: `timed out after 120000ms\n${GENUINE}` }],
			['a per-test timeout', { output: `timeout of 5000ms\n${GENUINE}` }],
			['a termination signal', { signal: 'SIGTERM', output: GENUINE }],
			['a spawn error', { error: 'spawnSync ETIMEDOUT', output: GENUINE }],
			['a null status', { status: null, output: GENUINE }],
			['a zero status', { status: 0, output: GENUINE }],
			[
				'an import failure',
				{ output: `Cannot find module '../../helpers/x'\n${GENUINE}` },
			],
			[
				'a missing package',
				{ output: `Cannot find package 'proper-lockfile'\n${GENUINE}` },
			],
			[
				'no matching test files',
				{ output: `did not match any test files\n${GENUINE}` },
			],
			['a missing file', { output: `ENOENT\n${GENUINE}` }],
			[
				'a broken program',
				{ output: `Unhandled error between tests\n${GENUINE}` },
			],
			[
				'an unexpected error',
				{ output: `error: Unexpected token\n${GENUINE}` },
			],
			['a syntax error', { output: `SyntaxError\n${GENUINE}` }],
		];

		for (const [label, patch] of REJECTIONS) {
			expect(
				isScopedKill({ ...base, ...patch } as PinRun, AGENTS_TEST),
				`${label} must not be a kill`,
			).toBe(false);
		}
	});
});
