/**
 * The content battery's MUTATION LEGS.
 *
 * A leg removes or corrupts one load-bearing statement of a guidance
 * surface, so the pin must FAIL — in the EXPECTED test, with a diagnostic
 * that names the fragment the leg broke.
 *
 * The legs live here, and not in the battery, because the battery is under
 * FR-006's 500-line cap and the legs are its bulk. A helper is exempt from
 * that cap, and the legs are DATA: the battery keeps the loop that runs
 * them and the assertions that grade them.
 */
import { expect } from 'bun:test';
import {
	AGENTS_REL,
	AGENTS_TEST,
	ASSERTION_SIGNATURES,
	FRAGMENT_REL,
	FRAGMENT_TEST,
	failureBlock,
	RULE1_TEST,
	readSurfaces,
	SKILL_REL,
	SKILL_TEST,
} from './mock-restore-kill-criterion';

/** The repository the legs read the real surfaces from. */
export const REPO = process.cwd();

export const MECHANISM =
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

export const MUTATIONS: Mutation[] = [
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
		label: 'release fragment: reverse ONLY the mock.restore() claim',
		expectFail: FRAGMENT_TEST,
		expectChangedFiles: [FRAGMENT_REL],
		expectDiagnostic:
			'Expected to contain: "`mock.restore()` does not undo a `mock.module` registration"',
		apply: (f) =>
			f.set(
				FRAGMENT_REL,
				replaceOnce(
					f.get(FRAGMENT_REL) ?? '',
					'`mock.restore()` does not undo a `mock.module` registration',
					'`mock.restore()` undoes a `mock.module` registration',
				),
			),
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
		label:
			'AGENTS.md: move ONLY the capture sentence out of the invariant-7 paragraph',
		expectFail: AGENTS_TEST,
		expectChangedFiles: [AGENTS_REL],
		expectDiagnostic:
			'Expected to contain: "Capture the original exports BEFORE `mock.module` and delegate to those captures"',
		apply: (f) => {
			// The sentence MOVES to a paragraph of its own: it is still in
			// AGENTS.md, but no longer in the invariant-7 paragraph. A
			// paragraph-scoped search misses it; a whole-file search finds
			// it. That is the difference the mutant erases.
			const SENTENCE =
				'**Capture the original exports BEFORE `mock.module` and delegate to those captures**';
			const original = f.get(AGENTS_REL) ?? '';
			f.set(
				AGENTS_REL,
				`${replaceOnce(original, SENTENCE, '')}

${SENTENCE}
`,
			);
		},
	},
	{
		label: 'the canonical skill: reverse ONLY the no-live-reread instruction',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'Expected to contain: "never re-read the namespace from inside the replacement or from the restore path"',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					'never re-read the namespace from inside the replacement or from the restore path',
					'always re-read the namespace from inside the replacement or from the restore path',
				),
			),
	},
	{
		label: 'release fragment: reverse ONLY the no-live-reread clause',
		expectFail: FRAGMENT_TEST,
		expectChangedFiles: [FRAGMENT_REL],
		expectDiagnostic:
			'Expected to contain: "never re-reading the live namespace from inside the replacement or from the restore path"',
		apply: (f) =>
			f.set(
				FRAGMENT_REL,
				replaceOnce(
					f.get(FRAGMENT_REL) ?? '',
					'never re-reading the live',
					'always re-reading the live',
				),
			),
	},
	{
		label: 'AGENTS.md: reverse ONLY the no-live-reread instruction',
		expectFail: AGENTS_TEST,
		expectChangedFiles: [AGENTS_REL],
		expectDiagnostic:
			'Expected to contain: "never re-read the namespace from inside the replacement or from the restore path"',
		apply: (f) =>
			f.set(
				AGENTS_REL,
				replaceOnce(
					f.get(AGENTS_REL) ?? '',
					'never re-read the namespace from inside the replacement or from the restore path',
					'always re-read the namespace from inside the replacement or from the restore path',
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
		// The pin asserts the re-enters-itself consequence on the SKILL too,
		// and no leg deleted it from that surface alone.
		label: 'skill: delete ONLY the re-enters-itself consequence',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'Expected to contain: "a mock that delegates through the live namespace re-enters itself"',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					RECURSION,
					'a delegating mock can behave badly',
				),
			),
	},
	{
		// The AGENTS.md copy of the example: the skill's own example leg
		// cannot see it, so removing this one left every leg green.
		label:
			'AGENTS.md: replace the capture example in the invariant-7 paragraph',
		expectFail: AGENTS_TEST,
		expectChangedFiles: [AGENTS_REL],
		expectDiagnostic: 'Expected to contain: "const realRm = realFs.rm;"',
		apply: (f) =>
			f.set(
				AGENTS_REL,
				replaceOnce(
					f.get(AGENTS_REL) ?? '',
					EXAMPLE,
					'const realRm = fsReal.rm;',
				),
			),
	},
	{
		// The Rule 1 paragraph's own capture shape. The leg keeps the
		// paragraph's LOCATOR intact, so the locator cannot mask the
		// assertion it is meant to prove.
		label: 'skill: reword the Rule 1 capture shape',
		expectFail: RULE1_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'Expected to contain: "Capture the real exports before registering the mock and delegate to those captures"',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					'Capture the real exports before registering the mock and delegate to those captures',
					'Capture the real exports before registering the mock and delegate to those snapshots',
				),
			),
	},
	{
		label: 'skill: reword the Rule 1 capture role',
		expectFail: RULE1_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'Expected to contain: "the capture is for the ones you override"',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					'the capture is for the ones you override',
					'the capture is for the others',
				),
			),
	},
	{
		// The Rule 1 paragraph's own copy of the example: the limitation
		// paragraph's example leg cannot see it.
		label: 'skill: replace the capture example in the Rule 1 paragraph',
		expectFail: RULE1_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'Expected to contain: "const realRm = realFs.rm;"',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((line) =>
				line.includes('Capture the real exports before registering the mock'),
			);
			if (i < 0) throw new Error('the Rule 1 paragraph not found');
			lines[i] = lines[i]?.replace(EXAMPLE, 'const realRm = fsReal.rm;') ?? '';
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// The fragment's own poison consequence: the AGENTS.md leg cannot
		// see it.
		label: 'fragment: delete ONLY the re-registers-poison consequence',
		expectFail: FRAGMENT_TEST,
		expectChangedFiles: [FRAGMENT_REL],
		expectDiagnostic:
			'Expected to contain: "spreading the live namespace at restore time re-registers the poisoned export"',
		apply: (f) =>
			f.set(
				FRAGMENT_REL,
				replaceOnce(
					f.get(FRAGMENT_REL) ?? '',
					're-registers the poisoned export',
					'is troublesome',
				),
			),
	},
	{
		// The fragment's own recursion consequence.
		label: 'fragment: delete ONLY the re-enters-itself consequence',
		expectFail: FRAGMENT_TEST,
		expectChangedFiles: [FRAGMENT_REL],
		expectDiagnostic:
			'Expected to contain: "a mock that delegates through the live namespace re-enters itself"',
		apply: (f) =>
			f.set(
				FRAGMENT_REL,
				replaceOnce(
					f.get(FRAGMENT_REL) ?? '',
					're-enters itself',
					'misbehaves',
				),
			),
	},
	{
		// The fragment's own capture shape: the phrase wraps across lines
		// in the archived body, so the leg rewrites the part that does not.
		label: 'fragment: reword the required capture shape',
		expectFail: FRAGMENT_TEST,
		expectChangedFiles: [FRAGMENT_REL],
		expectDiagnostic:
			'Expected to contain: "capture the original exports BEFORE `mock.module` and delegate to those captures"',
		apply: (f) =>
			f.set(
				FRAGMENT_REL,
				replaceOnce(
					f.get(FRAGMENT_REL) ?? '',
					'delegate to those captures',
					'delegate to those snapshots',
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

/**
 * The battery's per-leg grading, as a function the battery's OWN tests can
 * reach.
 *
 * The diagnostic a leg expects must be read from the NAMED test's block: a
 * search over the whole output would accept a diagnostic from another test's
 * block, and the battery would then credit a leg it never caught.
 */
export function assertLegDiagnostic(
	run: { output: string },
	expectFail: string,
	expectDiagnostic: string,
): void {
	const block = failureBlock(run.output, expectFail);
	expect(block).not.toBeNull();
	// The diagnostic must be the ASSERTION'S OWN evidence: bun prints the
	// `error:` header, then a BLANK line, then the diagnostic. So the phrase
	// must be on the header itself - which is where a custom message lives -
	// or on the expected-value line that follows the blank. A line that
	// merely MENTIONS the phrase - a log line in the SAME test's output, or
	// the `Received:` half of the pair - is not the assertion's evidence, and
	// crediting it would let a leg that broke something ELSE be counted as
	// the one that proved this diagnostic.
	const lines = (block ?? '').split('\n');
	const header = lines.findIndex((line) =>
		ASSERTION_SIGNATURES.some((signature) => line.trim().startsWith(signature)),
	);
	expect(header).toBeGreaterThanOrEqual(0);
	let index = header + 1;
	while (index < lines.length && (lines[index] ?? '').trim() === '') index += 1;
	const carries = (line: string | undefined): boolean =>
		(line ?? '').includes(expectDiagnostic);
	// The line after the blank must be an EXPECTED record: a pair whose
	// `Received:` half comes first is not the assertion's expectation, and a
	// pair without an expectation at all is not a diagnostic.
	const isExpectedRecord = (line: string | undefined): boolean =>
		/^(Expected\b|Error name:|Error message:)/.test((line ?? '').trim());
	expect(
		carries(lines[header]) ||
			(isExpectedRecord(lines[index]) && carries(lines[index])),
	).toBe(true);
}
