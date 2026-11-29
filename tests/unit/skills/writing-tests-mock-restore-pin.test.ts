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
const RULE1_CAPTURE_SHAPE =
	'Capture the real exports before registering the mock and delegate to those captures';
const RULE1_SPREAD_ROLE = 'the spread above is for the OTHER exports';
const RULE1_CAPTURE_ROLE = 'the capture is for the ones you override';

/** Paragraph markers — each must resolve to exactly ONE paragraph. */
const AGENTS_MARKER = 'Bun `mock.module` restore semantics';
const SKILL_LIMITATION_MARKER = 'Additional critical limitation (Bun v1.3.11)';
const SKILL_RULE1_MARKER =
	'Capture the real exports before registering the mock';

/** Collapse all whitespace runs so a rewrap does not break the pin. */
function normalize(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

/** A Markdown heading — `#` through `######`. */
function isHeading(paragraph: string): boolean {
	return /^#{1,6}\s/.test(paragraph.trim());
}

/**
 * The paragraph must be OPERATIVE guidance: prose a reader sees as guidance.
 *
 * Rejecting ATX headings is not enough. A SETEXT heading (`text` underlined
 * with `===`) is a heading too, and the splitter merges its underline into the
 * paragraph — so the underline is what identifies it. A BLOCK QUOTATION is
 * quoted material, not the guidance. And a paragraph inside an HTML COMMENT is
 * invisible to a reader entirely: the guidance could be commented out and every
 * assertion would still pass. That case is NOT decidable from the paragraph
 * alone — a comment may open on one line and close two paragraphs later — so
 * the splitter tracks the comment state and marks the paragraphs inside it.
 *
 * A LIST ITEM is operative — `AGENTS.md` states this rule as a bullet — so it
 * is deliberately allowed.
 */
function isOperativeGuidance(paragraph: string): boolean {
	const p = paragraph.trim();
	if (isHeading(p)) return false;
	// A Setext heading's underline, merged into the paragraph by the splitter.
	if (/[=-]{3,}$/.test(p)) return false;
	// A block quotation.
	if (p.startsWith('>')) return false;
	// An HTML comment opened or closed inside this paragraph.
	if (p.includes('<!--') || p.includes('-->')) return false;
	return true;
}

/** One paragraph of the Markdown, and whether it is hidden from a reader. */
type Paragraph = {
	text: string;
	/** True when any part of this paragraph is inside an HTML comment. */
	hidden: boolean;
};

/**
 * Split Markdown into paragraphs: runs of consecutive prose lines, broken at a
 * blank line, a heading, a list item, or a code fence. A list item starts its
 * own paragraph, so consecutive bullets are never merged.
 *
 * The HTML-comment state is tracked ACROSS paragraph boundaries: a comment may
 * open on one line, span a blank line, and close several paragraphs later, and
 * every paragraph inside it is hidden from a reader.
 */
function paragraphs(text: string): Paragraph[] {
	const out: Paragraph[] = [];
	let current: string[] = [];
	let currentHidden = false;
	let inFence = false;
	let inComment = false;

	const flush = (): void => {
		if (current.length > 0) {
			out.push({ text: current.join(' '), hidden: currentHidden });
			current = [];
			currentHidden = false;
		}
	};

	for (const raw of text.split(/\r?\n/)) {
		const trimmed = raw.trim();
		if (inFence) {
			if (trimmed.startsWith('```')) inFence = false;
			continue;
		}
		if (trimmed.startsWith('```')) {
			flush();
			inFence = true;
			continue;
		}
		// Track the HTML-comment state BEFORE deciding what the line is, so a
		// paragraph that opens or closes a comment is marked either way. The
		// delimiters on a line are processed IN ORDER, because a line can close
		// one comment and open another - `-->` followed by `<!--` - and the
		// text after the second delimiter is inside the SECOND comment.
		let lineHidden = inComment;
		if (trimmed.includes('<!--') || trimmed.includes('-->')) {
			lineHidden = true;
		}
		let pos = 0;
		for (;;) {
			const open = trimmed.indexOf('<!--', pos);
			const close = trimmed.indexOf('-->', pos);
			if (open === -1 && close === -1) break;
			if (open !== -1 && (close === -1 || open < close)) {
				inComment = true;
				pos = open + 4;
			} else {
				inComment = false;
				pos = close + 3;
			}
		}
		if (trimmed.length === 0) {
			flush();
			continue;
		}
		// A heading is its OWN paragraph: it must not be merged with the prose
		// that follows it, or a marker in that prose would resolve to a
		// paragraph that also carries the heading.
		if (/^#{1,6}\s/.test(trimmed)) {
			flush();
			out.push({ text: trimmed, hidden: lineHidden });
			continue;
		}
		// A list item starts its own paragraph, so consecutive bullets are never
		// merged.
		if (/^([-*+]|\d+[.)])\s/.test(trimmed)) {
			flush();
		}
		currentHidden = currentHidden || lineHidden;
		current.push(trimmed);
	}
	flush();
	return out;
}

/**
 * The single paragraph that contains `marker`. Asserts the marker is
 * unambiguous — exactly one paragraph may carry it — and that the paragraph is
 * operative PROSE a reader can see.
 */
function paragraphContaining(text: string, marker: string): string {
	// Normalize BOTH sides before matching. A rewrap can introduce indentation
	// or multiple spaces INSIDE a marker, so matching the raw paragraph against
	// the raw marker would make an otherwise unchanged paragraph unfindable.
	const needle = normalize(marker);
	const hits = paragraphs(text).filter((p) =>
		normalize(p.text).includes(needle),
	);
	expect(
		hits.length,
		`swarm-guidance-pin: expected exactly one paragraph containing ${JSON.stringify(marker)}, found ${hits.length}`,
	).toBe(1);
	const hit = hits[0] as Paragraph;
	// The statement must live in OPERATIVE prose. The splitter gives a heading
	// its own paragraph, so a heading carrying the marker AND every fragment
	// would satisfy the assertions with the guidance reduced to a title; a
	// block quotation is quoted material; and a paragraph inside an HTML
	// comment is invisible to a reader, so the guidance could be commented out
	// and still pass.
	expect(
		isOperativeGuidance(hit.text),
		`swarm-guidance-pin: the paragraph carrying ${JSON.stringify(marker)} is not operative prose: ${hit.text.slice(0, 120)}`,
	).toBe(true);
	expect(
		!hit.hidden,
		`swarm-guidance-pin: the paragraph carrying ${JSON.stringify(marker)} is inside an HTML comment: ${hit.text.slice(0, 120)}`,
	).toBe(true);
	return hit.text;
}

function read(relative: string): string {
	return readFileSync(join(ROOT, relative), 'utf-8');
}

describe('the Markdown paragraph splitter', () => {
	test('a heading is its own paragraph and is not merged with the prose after it', () => {
		const md = [
			'## A heading',
			'The prose right after the heading carries the marker.',
			'',
			'- a bullet',
			'the bullet body',
		].join('\n');

		const paras = paragraphs(md).map((p) => p.text);

		// The heading stands alone.
		expect(paras).toContain('## A heading');
		// The prose that follows it is a SEPARATE paragraph.
		const prose = paras.find((p) => p.includes('carries the marker'));
		expect(prose).toBeDefined();
		expect(prose).not.toContain('## A heading');
	});

	test('two consecutive list items are never merged into one paragraph', () => {
		const md = ['- first bullet', '- second bullet', ''].join('\n');
		const paras = paragraphs(md).map((p) => p.text);

		expect(paras).toContain('- first bullet');
		expect(paras).toContain('- second bullet');
		expect(paras).toHaveLength(2);
	});

	test("an unindented line after a list item is that item's lazy continuation", () => {
		// CommonMark: a non-blank line that directly follows a list item
		// continues that item's paragraph. The splitter follows that rule, so
		// the continuation stays WITH the item rather than becoming a separate
		// paragraph. The guidance files write each bullet as a single line, so
		// this never merges two distinct bullets.
		const md = ['- a bullet', 'the bullet body'].join('\n');
		const paras = paragraphs(md).map((p) => p.text);

		expect(paras).toHaveLength(1);
		expect(paras[0]).toContain('- a bullet');
		expect(paras[0]).toContain('the bullet body');
	});

	test('a marker present in two paragraphs is rejected by the exactly-one guard', () => {
		const md = [
			'## One',
			'the marker text',
			'',
			'## Two',
			'the marker text',
		].join('\n');
		expect(() => paragraphContaining(md, 'the marker text')).toThrow();
	});

	test('a marker that appears only in a HEADING is not accepted as prose', () => {
		// The splitter gives a heading its own paragraph, so a heading that
		// carries the marker would otherwise be accepted as the paragraph that
		// carries the statement — and the guidance could be reduced to a title.
		const md = [
			'## The heading carries the marker and every fragment',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a marker that appears only in a SETEXT heading is not accepted', () => {
		// A Setext heading is `text` underlined with `===`. The splitter merges
		// the underline into the paragraph, so the underline is what identifies
		// it — an ATX-only check would accept it.
		const md = [
			'The heading carries the marker and every fragment',
			'===',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a marker that appears only in a BLOCK QUOTATION is not accepted', () => {
		const md = [
			'> The quotation carries the marker and every fragment',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a marker inside a MULTI-PARAGRAPH HTML comment is not accepted', () => {
		// A comment may open on one line, span a blank line, and close several
		// paragraphs later. The guidance paragraph then carries NEITHER
		// delimiter, so the paragraph alone cannot decide it is hidden — the
		// splitter has to track the comment state across the boundary.
		const md = [
			'<!--',
			'',
			'The comment carries the marker and every fragment',
			'',
			'-->',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a marker inside a comment OPENED AGAIN on a closing line is not accepted', () => {
		// A single line can close one comment and open another: the `-->` ends
		// the first and the `<!--` starts the second, so everything after it is
		// inside the SECOND comment. The delimiters have to be processed in
		// order, not one per line.
		const md = [
			'<!--',
			'',
			'--> <!--',
			'',
			'The second comment carries the marker and every fragment',
			'',
			'-->',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a marker inside an HTML COMMENT is not accepted', () => {
		// A comment is invisible to a reader: the guidance could be commented
		// out entirely and every assertion would still pass.
		const md = [
			'<!-- The comment carries the marker and every fragment -->',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a LIST ITEM is operative guidance and is accepted', () => {
		// `AGENTS.md` states this rule as a bullet, so a bullet must count.
		const md = [
			'- The bullet carries the marker and every fragment',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('bullet');
	});
});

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
		const fragment = normalize(read(FRAGMENT));

		// The fragment must state the mechanism and both consequences.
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
