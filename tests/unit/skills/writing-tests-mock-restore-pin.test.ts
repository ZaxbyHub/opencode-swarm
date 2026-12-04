/**
 * Text pin for the Bun `mock.module` restore-semantics guidance.
 *
 * The guidance added to `.opencode/skills/writing-tests/SKILL.md` and to
 * `AGENTS.md` invariant 7 is BINDING prose: it names the required restore
 * shape for `node:*` mocks (capture the original exports BEFORE registering
 * the mock, delegate to those captures) and the mechanism that makes the
 * opposite shape poisonous. The progressive-disclosure ratchet only caps the
 * skill's line count and pins no content, so without this file the prose could
 * be deleted silently and the guidance would keep pointing at the pattern that
 * caused the defect it documents.
 *
 * The pin is PARAGRAPH-SCOPED, not whole-file. Each assertion is made against
 * the ONE paragraph that carries the statement, located by its marker. A
 * whole-file `toContain` would let a copy of the same words somewhere else in
 * the file satisfy the assertion, and would let a statement be dropped from
 * one guidance surface while surviving in the other. Scoping fixes both: each
 * load-bearing fragment must survive on EACH surface that states it, and the
 * marker must resolve to exactly one paragraph (so the paragraph cannot be
 * silently split or duplicated either).
 *
 * Paragraphs are identified as Markdown paragraphs, not as source lines: a
 * paragraph is a run of consecutive prose lines, broken at a blank line, a
 * heading, a list item, or a code fence, and a list item is its own paragraph
 * so a bullet is never merged with the bullet after it. That is what makes the
 * pin tolerant of an ordinary rewrap of the surrounding prose — the whole
 * paragraph is read, not just the line the marker happens to sit on — while
 * still refusing a paragraph that has been split in two.
 *
 * The pin is whitespace-normalized so a rewrap does not break it.
 *
 * The statement must live in OPERATIVE PROSE. The splitter hands a Markdown
 * HEADING its own paragraph, so a heading that carried the marker and every
 * fragment would otherwise satisfy the assertions with the load-bearing
 * guidance removed from the prose. A block quotation is quoted material, and
 * an HTML comment is invisible to a reader altogether — the guidance could be
 * commented out and every assertion would still pass. A LIST ITEM is allowed:
 * `AGENTS.md` states this rule as a bullet.
 *
 * Every CUSTOM assertion message below starts with `swarm-guidance-pin:`. bun
 * prints a custom message INSTEAD of its default `expect(received).toBe(...)`
 * form, so the mutation battery's kill criterion needs a stable way to
 * recognise a pin assertion failure whichever matcher rejected it.
 *
 * The behaviour the prose asserts was executed against this Bun and every
 * claim holds — see the probe receipt referenced by the PR's closure ledger.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fragmentTextOrArchive } from '../../helpers/mock-restore-kill-criterion';

const ROOT = process.cwd();

const CANONICAL_SKILL = '.opencode/skills/writing-tests/SKILL.md';
const AGENTS = 'AGENTS.md';
const FRAGMENT =
	'docs/releases/pending/3958-writing-tests-mock-restore-shape.md';

/** The load-bearing fragments, each named for the statement it protects. */
const RESTORE_SEMANTICS_AGENTS =
	'`mock.restore()` does NOT undo a `mock.module` registration';
const RESTORE_SEMANTICS_SKILL =
	'`mock.restore()` does NOT reliably restore `mock.module` mocks';
const MECHANISM =
	'a namespace read at call time or restore time returns the MOCK, not the original module';
const CONSEQUENCE_POISON =
	'spreading the live namespace at restore time re-registers the poisoned export';
const CONSEQUENCE_RECURSION =
	'a mock that delegates through the live namespace re-enters itself';
const CAPTURE_SHAPE =
	'Capture the original exports BEFORE `mock.module` and delegate to those captures';
/**
 * The instruction that makes the capture shape correct: the live namespace
 * must NOT be re-read from inside the replacement or from the restore path.
 * It is a clause of its own, so it is pinned separately.
 */
const NO_LIVE_REREAD =
	'never re-read the namespace from inside the replacement or from the restore path';
/**
 * The release fragment states the same instruction in its OWN wording, so it
 * is pinned with the fragment's wording rather than the surfaces' phrasing.
 */
const FRAGMENT_NO_LIVE_REREAD =
	'never re-reading the live namespace from inside the replacement or from the restore path';
const CAPTURE_EXAMPLE = 'const realRm = realFs.rm;';
/**
 * The mechanism as the RELEASE FRAGMENT states it. The fragment is a separate
 * surface with its own wording, so it carries its own constant rather than
 * reusing the surfaces' phrasing. The pin normalizes whitespace, so the
 * constant is the NORMALIZED form of the fragment's sentence - which wraps
 * across three lines in the source.
 */
const FRAGMENT_MECHANISM =
	'namespace read at call time or restore time returns the MOCK rather than the original module';
/**
 * The fragment's own RESTORE claim. The mechanism above and this clause live
 * in the same sentence, so pinning the mechanism alone leaves the clause
 * free to be reversed without any assertion noticing.
 */
const FRAGMENT_RESTORE_SEMANTICS =
	'`mock.restore()` does not undo a `mock.module` registration';
const RULE1_CAPTURE_SHAPE =
	'Capture the real exports before registering the mock and delegate to those captures';
const RULE1_SPREAD_ROLE = 'the spread above is for the OTHER exports';
const RULE1_CAPTURE_ROLE = 'the capture is for the ones you override';

/** Paragraph markers — each must resolve to exactly ONE paragraph. */
const AGENTS_MARKER = 'Bun `mock.module` restore semantics';
const SKILL_LIMITATION_MARKER = 'Additional critical limitation (Bun v1.3.11)';
const SKILL_RULE1_MARKER =
	'Capture the real exports before registering the mock';

import {
	normalize,
	operativeText,
	paragraphContaining,
} from '../../helpers/markdown-guidance-paragraphs';

function read(relative: string): string {
	return readFileSync(join(ROOT, relative), 'utf-8');
}

describe('writing-tests: Bun mock.module restore-semantics guidance (FB-108)', () => {
	test('AGENTS.md invariant 7 keeps every load-bearing fragment', () => {
		// The paragraph is NORMALIZED before the claim matchers: the pin claims
		// whitespace normalization, so an ordinary rewrap - including a double
		// space inside a required phrase - must not fail it.
		const agents = normalize(paragraphContaining(read(AGENTS), AGENTS_MARKER));

		// The explicit restore semantics.
		expect(agents).toContain(RESTORE_SEMANTICS_AGENTS);
		// The mechanism.
		expect(agents).toContain(MECHANISM);
		// BOTH live consequences — a statement dropped from AGENTS.md alone must fail.
		expect(agents).toContain(CONSEQUENCE_POISON);
		expect(agents).toContain(CONSEQUENCE_RECURSION);
		// The required restore shape, and the code example that names it.
		expect(agents).toContain(CAPTURE_SHAPE);
		expect(agents).toContain(CAPTURE_EXAMPLE);
		// And the instruction that forbids re-reading the live namespace.
		expect(agents).toContain(NO_LIVE_REREAD);
	});

	test('the canonical skill keeps every load-bearing fragment', () => {
		const limitation = normalize(
			paragraphContaining(read(CANONICAL_SKILL), SKILL_LIMITATION_MARKER),
		);

		expect(limitation).toContain(RESTORE_SEMANTICS_SKILL);
		expect(limitation).toContain(MECHANISM);
		expect(limitation).toContain(CONSEQUENCE_POISON);
		expect(limitation).toContain(CONSEQUENCE_RECURSION);
		expect(limitation).toContain(CAPTURE_SHAPE);
		expect(limitation).toContain(CAPTURE_EXAMPLE);
		// And the instruction that forbids re-reading the live namespace.
		expect(limitation).toContain(NO_LIVE_REREAD);
	});

	test('Rule 1 keeps the spread-versus-capture distinction', () => {
		const rule1 = normalize(
			paragraphContaining(read(CANONICAL_SKILL), SKILL_RULE1_MARKER),
		);

		expect(rule1).toContain(RULE1_CAPTURE_SHAPE);
		// The two roles must both survive: the spread covers the OTHER exports,
		// the capture covers the ones you override.
		expect(rule1).toContain(RULE1_SPREAD_ROLE);
		expect(rule1).toContain(RULE1_CAPTURE_ROLE);
		// The example must survive HERE too, not only in the limitation paragraph —
		// so replacing the example in either paragraph is caught.
		expect(rule1).toContain(CAPTURE_EXAMPLE);
	});

	test('the two guidance surfaces state the same restore shape', () => {
		// The paragraph is NORMALIZED before the claim matchers: the pin claims
		// whitespace normalization, so an ordinary rewrap - including a double
		// space inside a required phrase - must not fail it.
		const agents = normalize(paragraphContaining(read(AGENTS), AGENTS_MARKER));
		const limitation = normalize(
			paragraphContaining(read(CANONICAL_SKILL), SKILL_LIMITATION_MARKER),
		);

		// The same required shape, verbatim, on both surfaces.
		expect(agents).toContain(CAPTURE_SHAPE);
		expect(limitation).toContain(CAPTURE_SHAPE);
		// And the same example.
		expect(agents).toContain(CAPTURE_EXAMPLE);
		expect(limitation).toContain(CAPTURE_EXAMPLE);
	});

	test('the release fragment does not misstate the change', () => {
		// The fragment's statements must be in the PROSE a reader sees. A
		// plain text search would accept a fragment wrapped in an HTML
		// comment: the literals would all be present, and a reader would see
		// nothing at all.
		//
		// The fragment is read CONSUMPTION-AWARE: while it is pending it is
		// the sole authority, and once a release has consumed it the
		// resolution follows the release's manifest claim to the archived
		// body. A pin that read the pending file directly died with ENOENT
		// the day release 7.205.19 was materialized (PR #4003).
		const fragment = normalize(
			operativeText(fragmentTextOrArchive(ROOT, FRAGMENT)),
		);

		// The fragment must state the mechanism and both consequences. The
		// mechanism has its OWN wording in the fragment, so it is pinned by
		// that wording rather than by the surfaces' phrasing.
		expect(fragment).toContain(FRAGMENT_MECHANISM);
		// The restore claim is a clause of its own in the same sentence as the
		// mechanism, so it is pinned separately.
		expect(fragment).toContain(FRAGMENT_RESTORE_SEMANTICS);
		// And the fragment's own wording of the no-live-reread clause.
		expect(fragment).toContain(FRAGMENT_NO_LIVE_REREAD);
		expect(fragment).toContain(CONSEQUENCE_POISON);
		expect(fragment).toContain(CONSEQUENCE_RECURSION);
		// It must state the required shape.
		expect(fragment).toContain(
			'capture the original exports BEFORE `mock.module` and delegate to those captures',
		);
		// And it must scope its own "no change" claim honestly: this PR adds a
		// test file, so the claim is about production behaviour, not about the
		// diff containing only prose.
		expect(fragment).toContain(
			'No `src/` change and no production-behaviour change',
		);
	});
});
