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
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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

/**
 * The release fragment's text, whichever of its two homes currently holds it
 * (issue #3745: a test must not depend on a pending fragment staying
 * pending). While it is pending it is the SOLE authority; once a release has
 * consumed it, the pull request that materializes that release deletes it and
 * the release's manifest claims it by path, naming the archived body that
 * carries the same text; the custom-release-notes block of that body is used,
 * without the release tool's own comment markers. Neither present: this
 * throws, so the pin can never pass on nothing.
 *
 * When several releases claim the fragment, the NEWEST tag wins — the rule
 * the repository's own consumption-aware resolver uses
 * (tests/unit/docs/ci-2552-fragments-closed-state.test.ts).
 *
 * This copy is PIN-LOCAL on purpose: issue #3855 charters the repository-wide
 * consumption-aware resolver, and extracting one here would collide with
 * that work. The mutation batteries read the same fragment through their own
 * copy in tests/helpers/mock-restore-kill-criterion.ts, and both copies carry
 * the same rule.
 */
function fragmentTextOrArchive(relative: string): string {
	const pending = join(ROOT, relative);
	if (existsSync(pending)) return readFileSync(pending, 'utf-8');
	const manifests = join(ROOT, 'docs/releases', 'manifests');
	if (existsSync(manifests)) {
		// The manifests are walked in DESCENDING TAG order and the scan
		// STOPS at the first claim, so the common case — the newest release
		// claims the fragment — costs one file read. The order is computed
		// NUMERICALLY, so `v1.10.0` is newer than `v1.9.0`.
		const entries = readdirSync(manifests)
			.filter((entry) => entry.endsWith('.json'))
			.map((entry) => ({ entry, order: tagOrder(entry) }))
			.sort((a, b) => b.order - a.order);
		for (const { entry } of entries) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(readFileSync(join(manifests, entry), 'utf-8'));
			} catch {
				continue;
			}
			const manifest = parsed as {
				tag?: unknown;
				fragments?: Array<{ path?: unknown }>;
			};
			if (typeof manifest.tag !== 'string') continue;
			const claimed = (manifest.fragments ?? []).some(
				(fragment) => fragment.path === relative,
			);
			if (!claimed) continue;
			// This is the NEWEST claiming release, and it is the only one
			// consulted: if its materialized body is missing the resolution
			// FAILS CLOSED rather than falling back to an older release,
			// whose body may no longer carry the fragment's text.
			const archived = join(ROOT, 'docs/releases', `${manifest.tag}.md`);
			if (!existsSync(archived)) break;
			return customReleaseNotes(readFileSync(archived, 'utf-8'));
		}
	}
	throw new Error(
		`${relative} is neither pending nor claimed by a release manifest`,
	);
}

/**
 * Parse `v?X.Y.Z` into a comparable number; an unparseable tag sorts lowest.
 *
 * The manifest FILE is named for its tag (`v7.205.19.json`), so the same
 * order works for a file name and for a tag.
 */
function tagOrder(tag: string): number {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\.json)?$/.exec(tag);
	if (!match) return -1;
	return (
		Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3])
	);
}

const NOTES_START = '<!-- custom-release-notes:start -->';
const NOTES_END = '<!-- custom-release-notes:end -->';

/** The custom-release-notes block of a release body, or the body if unmarked. */
function customReleaseNotes(body: string): string {
	const start = body.indexOf(NOTES_START);
	if (start === -1) return body;
	const end = body.indexOf(NOTES_END, start + NOTES_START.length);
	if (end === -1) return body;
	return body
		.slice(start + NOTES_START.length, end)
		.replace(/^\n+/, '')
		.replace(/\n+$/, '');
}

describe('writing-tests: Bun mock.module restore-semantics guidance (FB-108)', () => {
	test('AGENTS.md invariant 7 keeps every load-bearing fragment', () => {
		const agents = paragraphContaining(read(AGENTS), AGENTS_MARKER);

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
	});

	test('the canonical skill keeps every load-bearing fragment', () => {
		const limitation = paragraphContaining(
			read(CANONICAL_SKILL),
			SKILL_LIMITATION_MARKER,
		);

		expect(limitation).toContain(RESTORE_SEMANTICS_SKILL);
		expect(limitation).toContain(MECHANISM);
		expect(limitation).toContain(CONSEQUENCE_POISON);
		expect(limitation).toContain(CONSEQUENCE_RECURSION);
		expect(limitation).toContain(CAPTURE_SHAPE);
		expect(limitation).toContain(CAPTURE_EXAMPLE);
	});

	test('Rule 1 keeps the spread-versus-capture distinction', () => {
		const rule1 = paragraphContaining(
			read(CANONICAL_SKILL),
			SKILL_RULE1_MARKER,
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
		const agents = paragraphContaining(read(AGENTS), AGENTS_MARKER);
		const limitation = paragraphContaining(
			read(CANONICAL_SKILL),
			SKILL_LIMITATION_MARKER,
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
		const fragment = normalize(operativeText(fragmentTextOrArchive(FRAGMENT)));

		// The fragment must state the mechanism and both consequences. The
		// mechanism has its OWN wording in the fragment, so it is pinned by
		// that wording rather than by the surfaces' phrasing.
		expect(fragment).toContain(FRAGMENT_MECHANISM);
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
