/**
 * The mutation battery's SURVIVING legs: the changes that must NOT trip the
 * pin.
 *
 * The guidance is prose, so an ORDINARY edit to it - a rewrap across two
 * source lines, a paragraph placed directly under a heading, a double space
 * inside the marker phrase - must leave the pin green. A pin that rejects
 * those is not protecting the guidance; it is refusing to be edited, and every
 * future edit to the skill would have to be a defeat of it.
 *
 * The load-bearing legs - the ones that must be CAUGHT - live in
 * `writing-tests-mock-restore-mutations.test.ts`. The HIDDEN-PLACEMENT legs
 * live in `writing-tests-mock-restore-mutations-hidden.test.ts`. All three
 * files share the harness in `tests/helpers/mock-restore-kill-criterion.ts`.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	AGENTS_REL,
	assertEveryLegRan,
	buildScratch,
	changedFiles,
	readSurfaces,
	runPin,
	SKILL_REL,
} from '../../helpers/mock-restore-kill-criterion';
import { removeTreeWithRetry } from '../../helpers/tmpdir';

const REPO = process.cwd();

type Mutation = {
	label: string;
	/**
	 * The files this leg MUST edit - and ONLY these. The leg's changed-file
	 * set is compared against this declaration before the pin is run, so a leg
	 * that edits nothing is not credited, and an edit to a file the leg does
	 * not claim would slip by unremarked.
	 */
	expectChangedFiles: string[];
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
		label: 'AGENTS.md: REWRAP the bullet across two source lines',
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
		// A double space INSIDE a required phrase: the pin normalizes the
		// paragraph it reads, so the phrase still matches. A pin that read
		// the paragraph raw would refuse an ordinary rewrap.
		label: 'AGENTS.md: put DOUBLE SPACES inside a REQUIRED PHRASE',
		expectChangedFiles: [AGENTS_REL],
		apply: (f) =>
			f.set(
				AGENTS_REL,
				replaceOnce(
					f.get(AGENTS_REL) ?? '',
					'does NOT undo a `mock.module` registration',
					'does  NOT undo a `mock.module` registration',
				),
			),
	},
	{
		// This spaces the MARKER itself - the AGENTS.md bullet heading, which
		// is what the pin locates a paragraph by. The pin normalizes both
		// the paragraph and the marker, so the paragraph still resolves and
		// the pin still passes: that is the rewrap tolerance being claimed.
		label:
			'AGENTS.md: put DOUBLE SPACES inside the MARKER (the bullet heading)',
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
];

/**
 * The legs this battery MUST register, named LITERALLY.
 *
 * A leg DELETED from the table would shrink the table and the count
 * together, so the names are pinned independently of it.
 */
const EXPECTED_LABELS = [
	'AGENTS.md: REWRAP the bullet across two source lines',
	'skill: REWRAP the limitation paragraph across two lines',
	'skill: place the limitation paragraph directly under a heading',
	'skill: put a one-line RAW HTML block before the limitation paragraph',
	'AGENTS.md: put DOUBLE SPACES inside a REQUIRED PHRASE',
	'AGENTS.md: put DOUBLE SPACES inside the MARKER (the bullet heading)',
];

let scratch = '';

afterEach(() => {
	if (scratch) {
		removeTreeWithRetry(scratch);
		scratch = '';
	}
});

describe('the guidance text pin does NOT trip on an ordinary edit', () => {
	test('the unmutated pin passes (the control)', () => {
		scratch = buildScratch(readSurfaces(REPO));
		const run = runPin(scratch);
		expect(run.status).toBe(0);
		expect(run.output).not.toContain('(fail)');
	}, 180_000);

	test('the ordinary-edit battery registers every declared leg', () => {
		expect([...MUTATIONS.map((mutation) => mutation.label)].sort()).toEqual(
			[...EXPECTED_LABELS].sort(),
		);
		expect(EXPECTED_LABELS.length).toBe(MUTATIONS.length);
	});

	/** The legs whose body RAN, by label. */
	const EXECUTED_LEGS = new Set<string>();

	for (const mutation of MUTATIONS) {
		test(`${mutation.label} -> the pin still passes`, () => {
			const files = readSurfaces(REPO);
			const before = new Map(files);
			mutation.apply(files);
			scratch = buildScratch(files);
			// The leg must have ACTUALLY edited what it claims, and ONLY what
			// it claims: a no-op leg would otherwise be credited, and an edit
			// to a file the leg does not claim would slip by unremarked.
			// And the bytes the CHILD will read are the MUTATED ones: a
			// battery that built the child's tree from the unmutated files
			// would run the clean guidance and still count the leg.
			expect(changedFiles(before, files)).toEqual(
				mutation.expectChangedFiles ?? [],
			);
			// The bytes at the child's launch root are the MUTATED ones, for
			// EVERY path the leg declares: reading back only one of them
			// would let a leg that edited the other run the clean guidance.
			for (const rel of mutation.expectChangedFiles ?? []) {
				expect(readFileSync(join(scratch, rel), 'utf-8')).toBe(
					files.get(rel) ?? '',
				);
			}
			const run = runPin(scratch);
			expect(run.status).toBe(0);
			expect(run.signal).toBeNull();
			expect(run.error).toBeNull();
			expect(run.output).not.toContain('(fail)');
			// The body completed.
			EXECUTED_LEGS.add(mutation.label);
		}, 180_000);
	}

	test('every ordinary-edit leg RAN', () => {
		// Every declared leg RAN, and no other leg did. The check
		// is a NAMED test declared after the loop, so it runs after
		// every leg - and a failure in it has a name.
		assertEveryLegRan(
			EXECUTED_LEGS,
			MUTATIONS.map((mutation) => mutation.label),
		);
	});
});
