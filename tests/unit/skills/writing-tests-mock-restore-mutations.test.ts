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
 * The criterion itself lives in `tests/helpers/mock-restore-kill-criterion.ts`
 * so it can be graded directly, and the last leg in this file grades it: it
 * makes the named test THROW, and proves the criterion rejects that.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
	isScopedKill,
	PIN_ASSERTION_PREFIX,
	type PinRun,
} from '../../helpers/mock-restore-kill-criterion';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const REPO = process.cwd();

const PIN_REL = 'tests/unit/skills/writing-tests-mock-restore-pin.test.ts';
const SKILL_REL = '.opencode/skills/writing-tests/SKILL.md';
const AGENTS_REL = 'AGENTS.md';
const FRAGMENT_REL =
	'docs/releases/pending/3958-writing-tests-mock-restore-shape.md';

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
];

const RELATIVES = [PIN_REL, SKILL_REL, AGENTS_REL, FRAGMENT_REL];

let scratch = '';

afterEach(() => {
	if (scratch) {
		removeTreeWithRetry(scratch);
		scratch = '';
	}
});

function buildScratch(files: Map<string, string>): string {
	const root = canonicalMkdtemp('pin-mutation-');
	for (const rel of RELATIVES) {
		const dest = join(root, rel);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, files.get(rel) ?? '', 'utf-8');
	}
	return root;
}

function readSurfaces(): Map<string, string> {
	const files = new Map<string, string>();
	for (const rel of RELATIVES) {
		files.set(rel, readFileSync(join(REPO, rel), 'utf-8'));
	}
	return files;
}

function runPin(root: string): PinRun {
	const child = spawnSync(
		'bun',
		['test', './tests/unit/skills/writing-tests-mock-restore-pin.test.ts'],
		{
			cwd: root,
			encoding: 'utf-8',
			stdio: ['ignore', 'pipe', 'pipe'],
			timeout: 120000,
		},
	);
	return {
		status: child.status,
		output: `${child.stdout ?? ''}\n${child.stderr ?? ''}`,
		signal: child.signal,
		error: child.error ? String(child.error.message ?? child.error) : null,
	};
}

describe('the guidance text pin bites, and only bites', () => {
	test('the unmutated pin passes (the control)', () => {
		scratch = buildScratch(readSurfaces());
		const run = runPin(scratch);
		expect(run.status).toBe(0);
		expect(run.output).not.toContain('(fail)');
	}, 180_000);

	for (const mutation of MUTATIONS) {
		test(`${mutation.label} -> the pin ${mutation.expected === 'caught' ? `fails in "${mutation.expectFail}"` : 'still passes'}`, () => {
			const files = readSurfaces();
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

describe('the kill criterion itself', () => {
	test('the pin source still carries the message prefix the criterion keys on', () => {
		// The criterion recognises a pin assertion failure by bun's default
		// error form OR by the pin's own message prefix. That prefix must
		// still exist in the pin it grades: if the pin's messages were
		// reworded, this leg would fail rather than silently turning every
		// custom-message kill into a non-kill.
		const pin = readFileSync(join(REPO, PIN_REL), 'utf-8');
		expect(pin).toContain(PIN_ASSERTION_PREFIX);
	});

	test('an unexpected EXCEPTION in the named test is NOT a kill', () => {
		// Replace the named test's first assertion with a thrown error. The
		// child still prints `(fail) <the named test>`, but the failure is an
		// exception, not an assertion - so the criterion must REJECT it.
		// Without this leg the battery would count ANY failure of the named
		// test as a kill, which is the gap this leg closes.
		const files = readSurfaces();
		const pin = files.get(PIN_REL) ?? '';
		const TARGET = 'expect(agents).toContain(RESTORE_SEMANTICS_AGENTS);';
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
		scratch = buildScratch(files);
		const run = runPin(scratch);

		// The child really did fail the named test...
		expect(run.status).not.toBe(0);
		expect(run.output).toContain('(fail)');
		expect(run.output).toContain(AGENTS_TEST);
		// ...but that failure is not an assertion failure, so it is not a kill.
		expect(isScopedKill(run, AGENTS_TEST)).toBe(false);
	}, 180_000);
});
