/**
 * Mutation check for the guidance text pin
 * (`tests/unit/skills/writing-tests-mock-restore-pin.test.ts`).
 *
 * A pin is only worth its bytes if it FAILS when the statement it claims to
 * protect is removed, and if it does NOT fail when the statement is merely
 * re-wrapped. This file proves both directions by executing the pin against
 * MUTATED COPIES of the guidance surfaces.
 *
 * Each mutation is applied to a copy of the four files in a scratch tree that
 * mirrors the repository's relative layout; the REAL pin file is then run
 * there, with the scratch tree as its working directory (the pin resolves the
 * surfaces relative to `process.cwd()`).
 *
 * Expected outcomes:
 *   'caught'   — the mutation removes or corrupts a load-bearing statement;
 *                the pin must FAIL, and it must fail in the EXPECTED test.
 *   'survives' — the mutation is cosmetic (a rewrap, a heading inserted above);
 *                the pin must still PASS.
 *
 * A kill must be a scoped assertion failure in the named test. A bare "(fail)"
 * is not enough — an unrelated failing test would satisfy it, and so would an
 * unexpected EXCEPTION inside the named test, which prints "(fail) <name>" too
 * without the pin's own assertion ever having rejected the mutation. A
 * timeout, an import error or a startup failure is never a kill.
 *
 * The criterion and the scratch-tree harness live in
 * `tests/helpers/mock-restore-kill-criterion.ts`, and the criterion's own
 * probes live in `writing-tests-mock-restore-kill-criterion.test.ts`.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import {
	AGENTS_REL,
	AGENTS_TEST,
	buildScratch,
	FRAGMENT_REL,
	FRAGMENT_TEST,
	failureBlock,
	isScopedKill,
	PIN_REL,
	RULE1_TEST,
	readSurfaces,
	runPin,
	SKILL_REL,
	SKILL_TEST,
} from '../../helpers/mock-restore-kill-criterion';
import { removeTreeWithRetry } from '../../helpers/tmpdir';

const REPO = process.cwd();

/** The pin test each load-bearing mutation must break. */

const MECHANISM =
	'a namespace read at call time or restore time returns the MOCK, not the original module';
const POISON =
	'spreading the live namespace at restore time re-registers the poisoned export';
const RECURSION =
	'a mock that delegates through the live namespace re-enters itself';
const EXAMPLE = 'const realRm = realFs.rm;';
const SPREAD_ROLE = 'the spread above is for the OTHER exports';
const RESTORE_AGENTS =
	'`mock.restore()` does NOT undo a `mock.module` registration';
const RESTORE_SKILL =
	'`mock.restore()` does NOT reliably restore `mock.module` mocks';
const CAPTURE_SHAPE =
	'Capture the original exports BEFORE `mock.module` and delegate to those captures';

type Mutation = {
	label: string;
	expected: 'caught' | 'survives';
	/** For 'caught': the pin test that MUST fail. */
	expectFail?: string;
	/**
	 * For 'caught': a phrase the failure's own diagnostic MUST carry, so the
	 * leg proves WHICH fragment it removed. Two legs can fail the SAME test -
	 * one that drops the poison consequence and one that drops the recursion
	 * consequence both fail the AGENTS test - so the test name alone does not
	 * say which one was caught.
	 */
	expectDiagnostic?: string;
	apply: (files: Map<string, string>) => void;
};

function replaceOnce(text: string, old: string, next: string): string {
	if (text.split(old).length - 1 !== 1) {
		throw new Error(`expected exactly one occurrence of ${old.slice(0, 40)}`);
	}
	return text.replace(old, next);
}

const MUTATIONS: Mutation[] = [
	{
		label: 'skill: delete the namespace-read mechanism',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'Expected to contain: "a namespace read at call time or restore time returns the MOCK, not the original module"',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					MECHANISM,
					'the semantics of reading a namespace are subtle',
				),
			),
	},
	{
		label: 'AGENTS.md: delete ONLY the re-registers-poison consequence',
		expected: 'caught',
		expectFail: AGENTS_TEST,
		expectChangedFiles: [AGENTS_REL],
		expectDiagnostic:
			'Expected to contain: "spreading the live namespace at restore time re-registers the poisoned export"',
		apply: (f) =>
			f.set(
				AGENTS_REL,
				replaceOnce(
					f.get(AGENTS_REL) ?? '',
					POISON,
					'spreading the live namespace can be troublesome',
				),
			),
	},
	{
		label: 'AGENTS.md: delete ONLY the re-enters-itself consequence',
		expected: 'caught',
		expectFail: AGENTS_TEST,
		expectChangedFiles: [AGENTS_REL],
		expectDiagnostic:
			'Expected to contain: "a mock that delegates through the live namespace re-enters itself"',
		apply: (f) =>
			f.set(
				AGENTS_REL,
				replaceOnce(
					f.get(AGENTS_REL) ?? '',
					RECURSION,
					'a delegating mock can behave badly',
				),
			),
	},
	{
		label: 'AGENTS.md: delete the namespace-read mechanism',
		expected: 'caught',
		expectFail: AGENTS_TEST,
		expectChangedFiles: [AGENTS_REL],
		expectDiagnostic:
			'Expected to contain: "a namespace read at call time or restore time returns the MOCK, not the original module"',
		apply: (f) =>
			f.set(
				AGENTS_REL,
				replaceOnce(
					f.get(AGENTS_REL) ?? '',
					MECHANISM,
					'reading a namespace has subtleties',
				),
			),
	},
	{
		label: 'AGENTS.md: delete the explicit mock.restore() semantics',
		expected: 'caught',
		expectFail: AGENTS_TEST,
		expectChangedFiles: [AGENTS_REL],
		expectDiagnostic:
			'Expected to contain: "`mock.restore()` does NOT undo a `mock.module` registration"',
		apply: (f) =>
			f.set(
				AGENTS_REL,
				replaceOnce(
					f.get(AGENTS_REL) ?? '',
					RESTORE_AGENTS,
					'the restore behaviour is subtle',
				),
			),
	},
	{
		label: 'skill: delete the explicit mock.restore() semantics',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'Expected to contain: "`mock.restore()` does NOT reliably restore `mock.module` mocks"',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					RESTORE_SKILL,
					'the restore behaviour is subtle',
				),
			),
	},
	{
		label: 'skill: reword the capture shape (keeps the word mock.module)',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'Expected to contain: "Capture the original exports BEFORE `mock.module` and delegate to those captures"',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					CAPTURE_SHAPE,
					'Capture the original exports before mocking, then delegate to them',
				),
			),
	},
	{
		label: 'skill: replace the capture example in ONE paragraph only',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'Expected to contain: "const realRm = realFs.rm;"',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('Additional critical limitation (Bun v1.3.11)'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines[i] = lines[i]?.replace(EXAMPLE, 'const realRm = fsReal.rm;') ?? '';
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		label: 'skill: delete the Rule 1 spread-versus-capture distinction',
		expected: 'caught',
		expectFail: RULE1_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'Expected to contain: "the spread above is for the OTHER exports"',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					SPREAD_ROLE,
					'the two approaches differ',
				),
			),
	},
	{
		label: 'fragment: drop the scoped no-change claim',
		expected: 'caught',
		expectFail: FRAGMENT_TEST,
		expectChangedFiles: [FRAGMENT_REL],
		expectDiagnostic:
			'Expected to contain: "No `src/` change and no production-behaviour change"',
		apply: (f) =>
			f.set(
				FRAGMENT_REL,
				replaceOnce(
					f.get(FRAGMENT_REL) ?? '',
					'No `src/` change and no production-behaviour change',
					'This changes some things',
				),
			),
	},
	{
		// The fragment states the MECHANISM in its OWN wording, and the pin
		// pins that wording - so a fragment that dropped the mechanism sentence
		// while keeping both consequences and the remedy must still be caught.
		label: 'fragment: drop the namespace-read mechanism',
		expected: 'caught',
		expectFail: FRAGMENT_TEST,
		expectChangedFiles: [FRAGMENT_REL],
		expectDiagnostic:
			'Expected to contain: "namespace read at call time or restore time returns the MOCK rather than the original module"',
		apply: (f) =>
			f.set(
				FRAGMENT_REL,
				replaceOnce(
					f.get(FRAGMENT_REL) ?? '',
					'namespace read at call time or restore time returns the MOCK rather than the original\n  module.',
					'namespace reads can be surprising.',
				),
			),
	},
	{
		label:
			'AGENTS.md: DUPLICATE the marker paragraph (the exactly-one guard must bite)',
		expected: 'caught',
		expectFail: AGENTS_TEST,
		expectChangedFiles: [AGENTS_REL],
		expectDiagnostic: 'expected exactly one paragraph containing',
		apply: (f) => {
			const text = f.get(AGENTS_REL) ?? '';
			const bullet = text
				.split('\n')
				.find((l) => l.includes('Bun `mock.module` restore semantics'));
			if (!bullet) throw new Error('AGENTS.md bullet not found');
			f.set(AGENTS_REL, `${text}\n\n${bullet}\n`);
		},
	},
	{
		label: 'AGENTS.md: REWRAP the bullet across two source lines',
		expected: 'survives',
		expectChangedFiles: [AGENTS_REL],
		apply: (f) => {
			const lines = (f.get(AGENTS_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('Bun `mock.module` restore semantics'),
			);
			if (i < 0) throw new Error('AGENTS.md bullet not found');
			const words = (lines[i] ?? '').split(' ');
			const cut = Math.floor(words.length / 2);
			lines.splice(
				i,
				1,
				words.slice(0, cut).join(' '),
				'  ' + words.slice(cut).join(' '),
			);
			f.set(AGENTS_REL, lines.join('\n'));
		},
	},
	{
		label: 'skill: REWRAP the limitation paragraph across two lines',
		expected: 'survives',
		expectChangedFiles: [SKILL_REL],
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('Additional critical limitation (Bun v1.3.11)'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			const words = (lines[i] ?? '').split(' ');
			const cut = Math.floor(words.length / 2);
			lines.splice(
				i,
				1,
				words.slice(0, cut).join(' '),
				words.slice(cut).join(' '),
			);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		label: 'skill: place the limitation paragraph directly under a heading',
		expected: 'survives',
		expectChangedFiles: [SKILL_REL],
		apply: (f) => {
			const text = f.get(SKILL_REL) ?? '';
			f.set(
				SKILL_REL,
				replaceOnce(
					text,
					'\n**Additional critical limitation (Bun v1.3.11):**',
					'\n## Injected Heading\n**Additional critical limitation (Bun v1.3.11):**',
				),
			);
		},
	},
	{
		// A RAW HTML BLOCK whose opener and closer share a line is a COMPLETE
		// one-line block: CommonMark's end condition is "the line contains the
		// closing tag", so the prose after it is prose again. The opener branch
		// never checked the opening line for the closer, so the block stayed
		// open and swallowed every later line - the guidance included.
		label:
			'skill: put a one-line RAW HTML block before the limitation paragraph',
		expected: 'survives',
		expectChangedFiles: [SKILL_REL],
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 0, '<pre></pre>');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A REAL hidden tag on a line that also carries a COMMENT still opens
		// its container: the comment masks the COMMENT's content, not the rest
		// of the line. The guidance INSIDE the container is still invisible, so
		// the pin must still reject it.
		label:
			'skill: hide the limitation paragraph in a hidden container whose tag shares a line with a comment',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is inside a hidden HTML container',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(
				i,
				1,
				'<div hidden><!-- a note -->',
				'',
				lines[i] ?? '',
				'',
				'</div>',
			);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// This spaces the MARKER itself - the AGENTS.md bullet heading, which
		// is what the pin locates a paragraph by. The pin normalizes both
		// the paragraph and the marker, so the paragraph still resolves and
		// the pin still passes: that is the rewrap tolerance being claimed.
		label:
			'AGENTS.md: put DOUBLE SPACES inside the MARKER (the bullet heading)',
		expected: 'survives',
		expectChangedFiles: [AGENTS_REL],
		apply: (f) =>
			f.set(
				AGENTS_REL,
				replaceOnce(
					f.get(AGENTS_REL) ?? '',
					'Bun `mock.module` restore semantics',
					'Bun  `mock.module`  restore semantics',
				),
			),
	},
	{
		// The pin asserts the poison consequence on BOTH surfaces. The AGENTS
		// side has a leg; the SKILL side did not, so removing the skill-side
		// assertion left the battery green. This leg deletes the consequence
		// from the SKILL file alone.
		label: 'skill: delete ONLY the re-registers-poison consequence',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'Expected to contain: "spreading the live namespace at restore time re-registers the poisoned export"',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					POISON,
					'spreading the live namespace at restore time is troublesome',
				),
			),
	},
];
let scratch = '';

afterEach(() => {
	if (scratch) {
		removeTreeWithRetry(scratch);
		scratch = '';
	}
});

describe('the guidance text pin bites, and only bites', () => {
	test('the unmutated pin passes (the control)', () => {
		scratch = buildScratch(readSurfaces(REPO));
		const run = runPin(scratch);
		expect(run.status).toBe(0);
		expect(run.output).not.toContain('(fail)');
	}, 180_000);

	for (const mutation of MUTATIONS) {
		test(`${mutation.label} -> the pin ${mutation.expected === 'caught' ? `fails in "${mutation.expectFail}"` : 'still passes'}`, () => {
			const files = readSurfaces(REPO);
			mutation.apply(files);
			scratch = buildScratch(files);
			const run = runPin(scratch);
			if (mutation.expected === 'caught') {
				expect(run.status).not.toBe(0);
				expect(isScopedKill(run, mutation.expectFail as string)).toBe(true);
				// The failure's OWN diagnostic must name the FRAGMENT this leg
				// removed. Two legs can fail the SAME test - one that drops the
				// poison consequence and one that drops the recursion
				// consequence both fail the AGENTS test - so the test name
				// alone does not say which one was caught.
				const block = failureBlock(run.output, mutation.expectFail as string);
				expect(block).not.toBeNull();
				expect(block).toContain(mutation.expectDiagnostic as string);
			} else {
				expect(run.status).toBe(0);
				expect(run.signal).toBeNull();
				expect(run.error).toBeNull();
			}
		}, 180_000);
	}
});
