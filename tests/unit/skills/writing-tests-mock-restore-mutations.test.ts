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
	buildScratch,
	FRAGMENT_REL,
	isScopedKill,
	PIN_REL,
	readSurfaces,
	runPin,
	SKILL_REL,
} from '../../helpers/mock-restore-kill-criterion';
import { removeTreeWithRetry } from '../../helpers/tmpdir';

const REPO = process.cwd();

/** The pin test each load-bearing mutation must break. */
const AGENTS_TEST = 'AGENTS.md invariant 7 keeps every load-bearing fragment';
const SKILL_TEST = 'the canonical skill keeps every load-bearing fragment';
const RULE1_TEST = 'Rule 1 keeps the spread-versus-capture distinction';
const FRAGMENT_TEST = 'the release fragment does not misstate the change';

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
		label:
			'AGENTS.md: DUPLICATE the marker paragraph (the exactly-one guard must bite)',
		expected: 'caught',
		expectFail: AGENTS_TEST,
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
		// This spaces the MARKER itself - the AGENTS.md bullet heading, which
		// is what the pin locates a paragraph by. The pin normalizes both
		// the paragraph and the marker, so the paragraph still resolves and
		// the pin still passes: that is the rewrap tolerance being claimed.
		label:
			'AGENTS.md: put DOUBLE SPACES inside the MARKER (the bullet heading)',
		expected: 'survives',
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
		// The pin requires the statement to live in PROSE. Turning the whole
		// limitation paragraph into a HEADING keeps every fragment present in
		// the file but reduces the guidance to a title - and the pin must
		// catch that, or the guidance could be replaced by a heading that
		// merely quotes it.
		label: 'skill: turn the limitation paragraph into a HEADING',
		expected: 'caught',
		expectFail: SKILL_TEST,
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					'**Additional critical limitation (Bun v1.3.11):**',
					'## Additional critical limitation (Bun v1.3.11):',
				),
			),
	},
	{
		// CommonMark renders FOUR-SPACE-indented code as a code block. The
		// indentation was discarded, so a guidance paragraph indented under a
		// blank line arrived as prose while rendering as CODE.
		label: 'skill: hide the limitation paragraph in an INDENTED code block',
		expected: 'caught',
		expectFail: SKILL_TEST,
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '', `    ${lines[i] ?? ''}`);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A block quote may INTERRUPT a preceding paragraph. The quotation was
		// merged into the preceding prose, so the paragraph started with the
		// prose rather than `>`, and the quotation check accepted it.
		label: 'skill: quote the limitation paragraph after a prose line',
		expected: 'caught',
		expectFail: SKILL_TEST,
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, 'An ordinary prose line.', `> ${lines[i] ?? ''}`);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A block quote's paragraph may continue WITHOUT the `>`, so an
		// unmarked line right after a quotation is still part of it. Treating
		// that line as fresh prose would accept guidance that is quoted
		// material.
		label: 'skill: quote the limitation paragraph as a lazy continuation',
		expected: 'caught',
		expectFail: SKILL_TEST,
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '> An introductory quotation.', lines[i] ?? '');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A RAW HTML BLOCK's content is not rendered as Markdown, so guidance
		// inside one is not guidance - but the helper tracked HTML COMMENTS
		// only, so the block's contents looked like ordinary prose.
		label: 'skill: hide the limitation paragraph in a RAW HTML BLOCK',
		expected: 'caught',
		expectFail: SKILL_TEST,
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '<script>', '', lines[i] ?? '', '', '</script>');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A TILDE fence is a valid Markdown code fence, and only the backtick
		// form was recognised - so a guidance paragraph wrapped in `~~~` read
		// as prose while rendering as example code.
		label: 'skill: hide the limitation paragraph in a TILDE-FENCED code block',
		expected: 'caught',
		expectFail: SKILL_TEST,
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '~~~', lines[i] ?? '', '~~~');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// An HTML COMMENT is invisible to a reader. Commenting the guidance
		// out keeps every fragment present in the file and would satisfy the
		// pin if it only checked that the fragments are somewhere - so the
		// pin must reject a hidden placement.
		label: 'skill: hide the limitation paragraph in an HTML COMMENT',
		expected: 'caught',
		expectFail: SKILL_TEST,
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					'**Additional critical limitation (Bun v1.3.11):**',
					'<!-- **Additional critical limitation (Bun v1.3.11):**',
				),
			),
	},
	{
		// A comment may open on one line, span a blank line, and close several
		// paragraphs later. The guidance paragraph then carries NEITHER
		// delimiter, so the pin has to track the comment state across the
		// boundary rather than deciding from the paragraph alone.
		label:
			'skill: hide the limitation paragraph in a MULTI-PARAGRAPH HTML comment',
		expected: 'caught',
		expectFail: SKILL_TEST,
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '<!--', '', lines[i] ?? '', '', '-->');
			f.set(SKILL_REL, lines.join('\n'));
		},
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
			} else {
				expect(run.status).toBe(0);
				expect(run.signal).toBeNull();
				expect(run.error).toBeNull();
			}
		}, 180_000);
	}
});
