/**
 * Mutation battery: the HIDDEN PLACEMENTS of the guidance.
 *
 * The guidance must be PROSE A READER CAN SEE. This battery puts the guidance
 * everywhere a reader would NOT see it - a heading, a block quotation
 * (including one that interrupts the preceding paragraph and one the guidance
 * lazily continues), an HTML comment (single-line, multi-paragraph, and one
 * re-opened on a closing line), a code fence (backtick and tilde), a fence line
 * carrying trailing text, a raw HTML block, a container with the `hidden`
 * attribute, and a four-space indented block - and requires the pin to reject
 * each one.
 *
 * The legs that delete or reword a load-bearing FRAGMENT, and the cosmetic legs
 * that must survive, live in `writing-tests-mock-restore-mutations.test.ts`. Both
 * files share the harness in `tests/helpers/mock-restore-kill-criterion.ts`.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { assertLegDiagnostic } from '../../helpers/mock-restore-content-legs';
import { assertFileBindingIsLoadBearing } from '../../helpers/mock-restore-file-binding';
import { MUTATIONS } from '../../helpers/mock-restore-hidden-legs';
import {
	assertEveryLegRan,
	isScopedKill,
	type PinRun,
	runMutationLeg,
	SKILL_REL,
	SKILL_TEST,
} from '../../helpers/mock-restore-kill-criterion';
import { removeTreeWithRetry } from '../../helpers/tmpdir';

const REPO = process.cwd();

/**
 * The legs this battery MUST register, named LITERALLY.
 *
 * The count alone is not enough: a leg DELETED from the table would shrink
 * the table and the count together, and the two checks would still agree.
 */
const EXPECTED_LABELS = [
	'skill: move the limitation paragraph into an HTML attribute',
	'skill: move the limitation paragraph into a MULTI-LINE HTML attribute',
	'skill: hide the limitation paragraph in a fence with INDENTED closers',
	'skill: hide the limitation paragraph in a SPLIT-TAG hidden container',
	'skill: hide the limitation paragraph in a LIST-CONTAINED raw HTML block',
	'skill: turn the limitation paragraph into a HEADING',
	'skill: hide the limitation paragraph in an INDENTED code block',
	'skill: quote the limitation paragraph after a prose line',
	'skill: quote the limitation paragraph as a lazy continuation',
	'skill: hide the limitation paragraph in a HIDDEN HTML container',
	'skill: hide the limitation paragraph in a RAW HTML BLOCK',
	'skill: hide the limitation paragraph in a TILDE-FENCED code block',
	'skill: hide the limitation paragraph in an HTML COMMENT',
	'skill: hide the limitation paragraph in a MULTI-PARAGRAPH HTML comment',
	'skill: hide the limitation paragraph in a comment RE-OPENED on a closing line',
	'skill: hide the limitation paragraph in a BACKTICK-FENCED code block',
	'skill: hide the limitation paragraph in a SAME-LINE hidden container',
	'skill: hide the limitation paragraph in a hidden container whose tag shares a line with a comment',
	'skill: hide the limitation paragraph in a fence closed by a line with TRAILING TEXT',
	'skill: hide the limitation paragraph in a NESTED hidden HTML container',
];

let scratch = '';

afterEach(() => {
	if (scratch) {
		removeTreeWithRetry(scratch);
		scratch = '';
	}
});

describe('the guidance pin rejects guidance a reader cannot see', () => {
	/** The legs whose body RAN, by label. */
	const EXECUTED_LEGS = new Set<string>();

	test('the diagnostic must be the ASSERTION own evidence', () => {
		// A LOG line in the named test own block must not be credited:
		// the named test failed on a DIFFERENT assertion, and the
		// phrase the leg expects appears only in what the test
		// printed.
		const logged = [
			'Expected to contain: "the phrase"',
			'error: expect(received).toBe(expected)',
			'',
			'Expected: 1',
			'Received: 0',
			'',
			`(fail) ${SKILL_TEST} [0.50ms]`,
		].join('\n');
		expect(() =>
			assertLegDiagnostic({ output: logged }, SKILL_TEST, 'the phrase'),
		).toThrow();
	});

	test('the hidden battery registers every declared leg', () => {
		expect([...MUTATIONS.map((mutation) => mutation.label)].sort()).toEqual(
			[...EXPECTED_LABELS].sort(),
		);
		expect(EXPECTED_LABELS.length).toBe(MUTATIONS.length);
	});

	for (const mutation of MUTATIONS) {
		test(`${mutation.label} -> the pin fails in "${mutation.expectFail}"`, () => {
			// The leg must have ACTUALLY edited what it claims, and ONLY what
			// it claims: a no-op leg would otherwise be credited, and an edit
			// to a file the leg does not claim would slip by unremarked. The
			// check lives in the shared runner, and the control below pins it.
			const outcome = runMutationLeg(mutation, REPO);
			scratch = outcome.scratch;
			expect(outcome.rejected).toBeNull();
			// The SAME scoped kill invariant the content battery applies: an
			// ASSERTION failure in the EXPECTED named test, with normal
			// nonzero termination. Checking the status, a `(fail)` line and the
			// test name independently would let an unrelated failure - or an
			// exception in the named test - pass as a kill.
			const run = outcome.run as PinRun;
			expect(run.status).not.toBe(0);
			expect(isScopedKill(run, mutation.expectFail as string)).toBe(true);
			// The failure's OWN diagnostic must name the placement this leg
			// exercised - so a leg that mutated the wrong thing is not
			// credited with catching the right one.
			// The diagnostic must be the ASSERTION's OWN evidence, read by the
			// SHARED check: a whole-block search would accept a log line in
			// the same test's output.
			assertLegDiagnostic(
				run,
				mutation.expectFail as string,
				mutation.expectDiagnostic as string,
			);
			// The body completed.
			EXECUTED_LEGS.add(mutation.label);
		}, 180_000);
	}

	test('a leg that edits a file it does NOT declare is rejected before the pin runs', () => {
		// The battery's file-binding check must be LOAD-BEARING. The control
		// itself is shared, so both battery files exercise the SAME four cases
		// — see tests/helpers/mock-restore-file-binding.ts for what each one is
		// and why each is there.
		assertFileBindingIsLoadBearing({
			applySkillEdit: (files) => {
				const lines = (files.get(SKILL_REL) ?? '').split('\n');
				const i = lines.findIndex((l) =>
					l.includes('**Additional critical limitation (Bun v1.3.11):**'),
				);
				if (i < 0) throw new Error('limitation paragraph not found');
				lines.splice(i, 1, `<span hidden>${lines[i] ?? ''}</span>`);
				files.set(SKILL_REL, lines.join('\n'));
			},
			repo: REPO,
		});
	}, 180_000);

	test('every hidden-placement leg RAN', () => {
		// Every declared leg RAN, and no other leg did. The check
		// is a NAMED test declared after the loop, so it runs after
		// every leg - and a failure in it has a name.
		assertEveryLegRan(
			EXECUTED_LEGS,
			MUTATIONS.map((mutation) => mutation.label),
		);
	});
});
