/**
 * Mutation check for the guidance text pin
 * (`tests/unit/skills/writing-tests-mock-restore-pin.test.ts`).
 *
 * A pin is only worth its bytes if it FAILS when the statement it claims to
 * protect is removed. This file proves that direction by executing the pin
 * against MUTATED COPIES of the guidance surfaces: every leg here removes or
 * corrupts a LOAD-BEARING statement, so the pin must FAIL, and it must fail
 * in the EXPECTED test.
 *
 * Each mutation is applied to a copy of the four files in a scratch tree that
 * mirrors the repository's relative layout; the REAL pin file is then run
 * there, with the scratch tree as its working directory (the pin resolves the
 * surfaces relative to `process.cwd()`).
 *
 * The other direction - that an ORDINARY edit to the guidance must NOT trip
 * the pin - lives in `writing-tests-mock-restore-mutations-survives.test.ts`,
 * and the HIDDEN-PLACEMENT legs live in
 * `writing-tests-mock-restore-mutations-hidden.test.ts`.
 *
 * A kill must be a scoped assertion failure in the named test. A bare "(fail)"
 * is not enough — an unrelated failing test would satisfy it, and so would an
 * unexpected EXCEPTION inside the named test, which prints "(fail) <name>" too
 * without the pin's own assertion ever having rejected the mutation. A
 * timeout, an import error or a startup failure is never a kill.
 *
 * Every leg is bound to the files it edits: the changed-file set is asserted
 * before the pin runs, so a leg that edits nothing is not credited with a
 * catch, and an edit to a file the leg does not claim is caught rather than
 * slipping by.
 *
 * The criterion and the scratch-tree harness live in
 * `tests/helpers/mock-restore-kill-criterion.ts`, and the criterion's own
 * probes live in `writing-tests-mock-restore-kill-criterion.test.ts`.
 */

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
	assertLegDiagnostic,
	MECHANISM,
	MUTATIONS,
	REPO,
} from '../../helpers/mock-restore-content-legs';
import { assertFileBindingIsLoadBearing } from '../../helpers/mock-restore-file-binding';
import {
	_internals,
	AGENTS_REL,
	AGENTS_TEST,
	assertEveryLegRan,
	buildScratch,
	FRAGMENT_REL,
	FRAGMENT_TEST,
	failureBlock,
	isScopedKill,
	markLegRan,
	type PinRun,
	RULE1_TEST,
	readSurfaces,
	runMutationLeg,
	runPin,
	SKILL_REL,
	SKILL_TEST,
} from '../../helpers/mock-restore-kill-criterion';
import { removeTreeWithRetry } from '../../helpers/tmpdir';

/** The pin test each load-bearing mutation must break. */

let scratch = '';

afterEach(() => {
	if (scratch) {
		removeTreeWithRetry(scratch);
		scratch = '';
	}
});

describe('the guidance text pin bites, and only bites', () => {
	test("the harness CALLS a leg's own check on what its edit did", () => {
		// The harness runs a leg's edit check, so a driver that stopped
		// calling it would leave every leg passing — and a leg that hid a
		// surface by DELETING it would satisfy its own check.
		let calls = 0;
		const outcome = runMutationLeg(
			{
				expectChangedFiles: [SKILL_REL],
				apply: (f) => {
					f.set(SKILL_REL, `${f.get(SKILL_REL) ?? ''} `);
				},
				expectApplied: () => {
					calls += 1;
				},
			},
			REPO,
		);
		// The leg built a scratch tree, so the suite owns its removal.
		scratch = outcome.scratch;
		expect(calls).toBe(1);
	}, 180_000);

	test('a leg that returned early is NOT counted as a leg that ran', () => {
		// The completion marker is set AFTER the leg's body, so a body
		// that throws leaves the set untouched - and the afterAll's
		// comparison rejects a set that is short. A marker set BEFORE
		// the body would count such a leg, and this control would not
		// notice.
		const executed = new Set<string>();
		expect(() =>
			markLegRan(executed, 'a leg that threw', () => {
				throw new Error('the leg threw');
			}),
		).toThrow();
		expect(executed.size).toBe(0);
		// And a body that RETURNS EARLY - without throwing - is not counted
		// either: the body reports whether it completed.
		markLegRan(executed, 'a leg that returned early', () => false);
		expect(executed.size).toBe(0);
		// And a set that carries every label is accepted, while a set
		// that is missing one is rejected.
		const labels = MUTATIONS.map((mutation) => mutation.label);
		expect(() => assertEveryLegRan(new Set(labels), labels)).not.toThrow();
		expect(() =>
			assertEveryLegRan(new Set(labels.slice(0, -1)), labels),
		).toThrow();
	});

	test('the diagnostic is read from the NAMED test own block', () => {
		// The battery's own grading is exercised here with synthetic output
		// in which the WHOLE output carries a diagnostic and the named
		// test's own block does not: a check that searched the whole output
		// would accept it, and the battery would credit a leg it never
		// caught.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Expected: true',
			'Received: false',
			'',
			'      at <anonymous>',
			`(fail) an earlier test [0.50ms]`,
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expect(() =>
			assertLegDiagnostic({ output }, AGENTS_TEST, 'Expected: true'),
		).toThrow();
		// The whole output DOES carry that diagnostic — so a whole-output
		// search would have accepted it.
		expect(output).toContain('Expected: true');
	});

	test('the diagnostic must be the ASSERTION own evidence', () => {
		// A LOG line in the SAME test's own block must not be credited: the
		// named test failed on a DIFFERENT assertion, and the phrase the leg
		// expects appears only in what the test printed. A check that accepted
		// any line mentioning the phrase would credit the leg.
		const logged = [
			'Expected to contain: "the phrase"',
			'error: expect(received).toBe(expected)',
			'',
			'Expected: 1',
			'Received: 0',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expect(() =>
			assertLegDiagnostic({ output: logged }, AGENTS_TEST, 'the phrase'),
		).toThrow();

		// Nor may the `Received:` half of the pair: it carries the phrase as
		// a VALUE, not as the assertion's expectation.
		const received = [
			'error: expect(received).toBe(expected)',
			'',
			'Expected: 1',
			'Received: "the phrase"',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expect(() =>
			assertLegDiagnostic({ output: received }, AGENTS_TEST, 'the phrase'),
		).toThrow();

		// Nor may the `Received:` half come FIRST: the line after the header
		// would then be a received value, and a check that reads it without
		// asking whether it is an EXPECTED record would credit it.
		const receivedFirst = [
			'error: expect(received).toBe(expected)',
			'',
			'Received: "the phrase"',
			'Expected: 1',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expect(() =>
			assertLegDiagnostic({ output: receivedFirst }, AGENTS_TEST, 'the phrase'),
		).toThrow();

		// And the assertion's OWN expected-value line IS credited.
		const genuine = [
			'error: expect(received).toContain(expected)',
			'',
			'Expected to contain: "the phrase"',
			'Received: "something else"',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expect(() =>
			assertLegDiagnostic({ output: genuine }, AGENTS_TEST, 'the phrase'),
		).not.toThrow();
	});

	test('the shared control restores the spawn seam it replaced', () => {
		// The control replaces the spawn seam for the length of a leg, so a
		// control that did not put it back would leave every later test in
		// the run with a stubbed seam.
		const before = _internals.spawn;
		assertFileBindingIsLoadBearing({
			applySkillEdit: (files) => {
				files.set(SKILL_REL, `${files.get(SKILL_REL) ?? ''} `);
			},
			repo: REPO,
		});
		expect(_internals.spawn).toBe(before);
	});

	test("the comment leg's own check refuses a fragment it did not wrap", () => {
		// The check reads the MUTATED file, so it catches a leg that DELETED
		// the fragment instead of wrapping it. A check that compared the file
		// with itself would satisfy every leg — so it is exercised here
		// against a map whose fragment carries no content at all.
		const leg = MUTATIONS.find(
			(m) =>
				m.label === 'release fragment: hide every statement in an HTML comment',
		);
		expect(leg).toBeDefined();
		expect(leg?.expectApplied).toBeDefined();
		const emptied = new Map<string, string>([[FRAGMENT_REL, '<!-- -->']]);
		expect(() => leg?.expectApplied?.(emptied)).toThrow();
	});

	/**
	 * The number of legs the battery registers. A leg that was DELETED from
	 * the table would simply register one fewer test, and a leg that was
	 * SKIPPED by the registration loop would too — so the count that is
	 * pinned is the number of REGISTRATIONS, not the length of the table.
	 */
	/**
	 * The legs the battery MUST register, named LITERALLY.
	 *
	 * The count alone is not enough: a leg DELETED from the table shrinks the
	 * table and the count together, and the two checks still agree. The names
	 * are therefore pinned independently of the table, so a deleted leg - or a
	 * leg replaced by a duplicate of another one - is visible.
	 */
	const EXPECTED_LABELS = [
		'skill: delete the namespace-read mechanism',
		'release fragment: hide every statement in an HTML comment',
		'release fragment: reverse ONLY the mock.restore() claim',
		'release fragment: delete ONLY the re-enters-itself consequence',
		'AGENTS.md: move ONLY the capture sentence out of the invariant-7 paragraph',
		'the canonical skill: reverse ONLY the no-live-reread instruction',
		'release fragment: reverse ONLY the no-live-reread clause',
		'AGENTS.md: reverse ONLY the no-live-reread instruction',
		'AGENTS.md: delete ONLY the re-registers-poison consequence',
		'skill: delete ONLY the re-enters-itself consequence',
		'AGENTS.md: replace the capture example in the invariant-7 paragraph',
		'skill: reword the Rule 1 capture shape',
		'skill: reword the Rule 1 capture role',
		'skill: replace the capture example in the Rule 1 paragraph',
		'fragment: delete ONLY the re-registers-poison consequence',
		'fragment: delete ONLY the re-enters-itself consequence',
		'fragment: reword the required capture shape',
		'AGENTS.md: delete ONLY the re-enters-itself consequence',
		'AGENTS.md: delete the namespace-read mechanism',
		'AGENTS.md: delete the explicit mock.restore() semantics',
		'skill: delete the explicit mock.restore() semantics',
		'skill: reword the capture shape (keeps the word mock.module)',
		'skill: replace the capture example in ONE paragraph only',
		'skill: delete the Rule 1 spread-versus-capture distinction',
		'fragment: drop the scoped no-change claim',
		'fragment: drop the namespace-read mechanism',
		'AGENTS.md: DUPLICATE the marker paragraph (the exactly-one guard must bite)',
		'skill: delete ONLY the re-registers-poison consequence',
	];
	const LEG_COUNT = 28;
	let REGISTERED_LEGS = 0;
	/** The legs whose BODY RAN, by label. */
	const EXECUTED_LEGS = new Set<string>();

	test('the battery registers every declared leg', () => {
		// A leg that was DELETED from the table would simply register one
		// fewer test, so the table itself is pinned: the named leg is there,
		// and the count is the count.
		const labels = MUTATIONS.map((mutation) => mutation.label);
		expect(labels).toContain(
			'release fragment: reverse ONLY the mock.restore() claim',
		);
		expect(labels).toContain(
			'AGENTS.md: reverse ONLY the no-live-reread instruction',
		);
		expect(labels).toContain(
			'release fragment: hide every statement in an HTML comment',
		);
		expect(MUTATIONS.length).toBe(LEG_COUNT);
		// And the NAMES are pinned independently of the table, so a leg deleted
		// from the table - which would shrink the table and the count together
		// - is still visible.
		expect([...MUTATIONS.map((mutation) => mutation.label)].sort()).toEqual(
			[...EXPECTED_LABELS].sort(),
		);
		expect(EXPECTED_LABELS.length).toBe(LEG_COUNT);
		// And the number of tests REGISTERED from that table: a leg the
		// registration loop skipped leaves the table intact and the count
		// short.
		expect(REGISTERED_LEGS).toBe(LEG_COUNT);
	});

	test('the unmutated pin passes (the control)', () => {
		scratch = buildScratch(readSurfaces(REPO));
		const run = runPin(scratch);
		expect(run.status).toBe(0);
		expect(run.output).not.toContain('(fail)');
	}, 180_000);

	for (const mutation of MUTATIONS) {
		REGISTERED_LEGS += 1;
		test(`${mutation.label} -> the pin fails in "${mutation.expectFail}"`, () => {
			// The whole body runs INSIDE `markLegRan`, so the completion
			// marker is set only when the body ran to the end: a body that
			// threw or returned early is not counted as a leg that proved
			// anything, and the afterAll's comparison rejects the set.
			markLegRan(EXECUTED_LEGS, mutation.label, () => {
				// The leg must have ACTUALLY edited what it claims, and ONLY
				// what it claims: a no-op leg would otherwise be credited with
				// a catch, and an edit to a file the leg does not claim would
				// slip by. The check lives in the shared runner, and the
				// control below pins it.
				const outcome = runMutationLeg(mutation, REPO);
				scratch = outcome.scratch;
				expect(outcome.rejected).toBeNull();
				const run = outcome.run as PinRun;
				expect(run.status).not.toBe(0);
				expect(isScopedKill(run, mutation.expectFail as string)).toBe(true);
				// The failure's OWN diagnostic must name the FRAGMENT this leg
				// removed. Two legs can fail the SAME test - one that drops the
				// poison consequence and one that drops the recursion
				// consequence both fail the AGENTS test - so the test name
				// alone does not say which one was caught.
				assertLegDiagnostic(
					run,
					mutation.expectFail as string,
					mutation.expectDiagnostic as string,
				);
				// The body completed.
				return true;
			});
		}, 180_000);
	}

	afterAll(() => {
		// Every declared leg RAN, and no other leg did: a body that was
		// skipped, or a leg that was replaced by a duplicate of another one,
		// leaves this set short or wrong.
		assertEveryLegRan(
			EXECUTED_LEGS,
			MUTATIONS.map((mutation) => mutation.label),
		);
	});

	test('a leg that edits a file it does NOT declare is rejected before the pin runs', () => {
		// The battery's file-binding check must be LOAD-BEARING. The control
		// itself is shared, so both battery files exercise the SAME four cases
		// — see tests/helpers/mock-restore-file-binding.ts for what each one is
		// and why each is there.
		assertFileBindingIsLoadBearing({
			applySkillEdit: (files) => {
				const skill = files.get(SKILL_REL) ?? '';
				files.set(
					SKILL_REL,
					skill.replace(
						MECHANISM,
						'the semantics of reading a namespace are subtle',
					),
				);
			},
			repo: REPO,
		});
	}, 180_000);
});
