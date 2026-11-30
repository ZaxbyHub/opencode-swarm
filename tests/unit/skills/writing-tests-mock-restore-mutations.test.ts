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

import { afterEach, describe, expect, test } from 'bun:test';
import { assertFileBindingIsLoadBearing } from '../../helpers/mock-restore-file-binding';
import {
	AGENTS_REL,
	AGENTS_TEST,
	buildScratch,
	FRAGMENT_REL,
	FRAGMENT_TEST,
	failureBlock,
	isScopedKill,
	type PinRun,
	RULE1_TEST,
	readSurfaces,
	runMutationLeg,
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
	/** The pin test that MUST fail. */
	expectFail: string;
	/**
	 * A phrase the failure's own diagnostic MUST carry, so the leg proves
	 * WHICH fragment it removed. Two legs can fail the SAME test - one that
	 * drops the poison consequence and one that drops the recursion
	 * consequence both fail the AGENTS test - so the test name alone does not
	 * say which one was caught.
	 */
	expectDiagnostic: string;
	/**
	 * The files this leg MUST edit - and ONLY these. The leg's changed-file
	 * set is compared against this declaration before the pin is run, so a leg
	 * that edits nothing is not credited with a catch, and an edit to a file
	 * the leg does not claim cannot slip by unremarked.
	 */
	expectChangedFiles: string[];
	apply: (files: Map<string, string>) => void;
	/**
	 * An OPTIONAL assertion about what the leg's edit DID, beyond the pin
	 * failing. A leg that HIDES a surface must leave the surface's content
	 * in place: a leg that DELETED it fails the pin the same way, and the
	 * pin's failure would not say which the leg did.
	 *
	 * It receives the MUTATED files, so it reads the actual content rather
	 * than a value the leg captured.
	 */
	expectApplied?: (files: Map<string, string>) => void;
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
		label: 'release fragment: hide every statement in an HTML comment',
		expectFail: FRAGMENT_TEST,
		expectChangedFiles: [FRAGMENT_REL],
		expectDiagnostic: 'Expected to contain:',
		apply: (f) => {
			const original = f.get(FRAGMENT_REL) ?? '';
			f.set(FRAGMENT_REL, `<!--\n${original}\n-->`);
		},
		expectApplied: (f) => {
			// The leg WRAPS the fragment: the content is still inside it, so
			// a reader who unwraps it finds the original. A leg that DELETED
			// the content would fail the pin the same way, and the pin's
			// failure would not say which the leg did. The check reads the
			// MUTATED file, so a leg that reconstructed the expected value
			// cannot satisfy it.
			const original = readSurfaces(REPO).get(FRAGMENT_REL) ?? '';
			expect(f.get(FRAGMENT_REL)).toBe(`<!--\n${original}\n-->`);
		},
	},
	{
		label: 'release fragment: delete ONLY the re-enters-itself consequence',
		expectFail: FRAGMENT_TEST,
		expectChangedFiles: [FRAGMENT_REL],
		expectDiagnostic:
			'Expected to contain: "a mock that delegates through the live namespace re-enters itself"',
		apply: (f) =>
			f.set(
				FRAGMENT_REL,
				replaceOnce(
					f.get(FRAGMENT_REL) ?? '',
					'delegates through the live namespace\n  re-enters itself',
					'delegates through the live namespace\n  misbehaves',
				),
			),
	},
	{
		label: 'AGENTS.md: delete ONLY the re-registers-poison consequence',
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
		// The pin asserts the poison consequence on BOTH surfaces. The AGENTS
		// side has a leg; the SKILL side did not, so removing the skill-side
		// assertion left the battery green. This leg deletes the consequence
		// from the SKILL file alone.
		label: 'skill: delete ONLY the re-registers-poison consequence',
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

	test('the unmutated pin passes (the control)', () => {
		scratch = buildScratch(readSurfaces(REPO));
		const run = runPin(scratch);
		expect(run.status).toBe(0);
		expect(run.output).not.toContain('(fail)');
	}, 180_000);

	for (const mutation of MUTATIONS) {
		test(`${mutation.label} -> the pin fails in "${mutation.expectFail}"`, () => {
			// The leg must have ACTUALLY edited what it claims, and ONLY what
			// it claims: a no-op leg would otherwise be credited with a catch,
			// and an edit to a file the leg does not claim would slip by. The
			// check lives in the shared runner, and the control below pins it.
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
			const block = failureBlock(run.output, mutation.expectFail as string);
			expect(block).not.toBeNull();
			expect(block).toContain(mutation.expectDiagnostic as string);
		}, 180_000);
	}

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
