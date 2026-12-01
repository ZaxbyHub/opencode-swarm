/**
 * The Markdown machinery behind the guidance text pin, in its own tests.
 *
 * The pin itself asserts that the GUIDANCE survives; this file asserts that
 * the machinery it uses behaves as the pin's contract claims - so a defect in
 * the machinery cannot be mistaken for a defect in the guidance, or the other
 * way round.
 */

import { describe, expect, test } from 'bun:test';
import {
	isOperativeGuidance,
	operativeText,
	paragraphContaining,
	paragraphs,
} from '../../helpers/markdown-guidance-paragraphs';

describe('the Markdown paragraph splitter', () => {
	test('two consecutive list items are never merged into one paragraph', () => {
		const md = ['- first bullet', '- second bullet', ''].join('\n');
		const paras = paragraphs(md).map((p) => p.text);

		expect(paras).toContain('- first bullet');
		expect(paras).toContain('- second bullet');
		expect(paras).toHaveLength(2);
	});

	test('a thematic break ends the paragraph above it', () => {
		// CommonMark: a line of three or more `*` is a THEMATIC BREAK — a
		// horizontal rule — so it is not prose and it ends the paragraph
		// above it. Without this, a break inserted between a marker
		// paragraph and the claims it carries leaves the claims in the
		// marker's paragraph, and a paragraph-scoped search still finds them.
		const md = [
			'**Additional critical limitation (Bun v1.3.11):**',
			'***',
			'`mock.restore()` does NOT reliably restore `mock.module` mocks.',
			'',
		].join('\n');
		const paras = paragraphs(md).map((p) => p.text);

		expect(paras).toHaveLength(2);
		expect(paras[0]).toContain('Additional critical limitation');
		expect(paras[0]).not.toContain('mock.restore()');
		expect(paras[1]).toContain('mock.restore()');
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
		// A Setext heading is `text` underlined with `===`. The underline is
		// what makes the paragraph a heading, so the splitter recognises the
		// underline and turns the paragraph it underlines into a heading — an
		// ATX-only check would accept it.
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

	test('a marker inside a TILDE-FENCED code block is not accepted', () => {
		// CommonMark accepts `~~~` fences as well as backtick fences, and only
		// the backtick form was recognised - so a guidance paragraph wrapped in
		// a tilde fence read as prose while rendering as example code.
		const md = [
			'~~~',
			'The fence carries the marker and every fragment',
			'~~~',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a marker under a ONE-CHARACTER Setext underline is not accepted', () => {
		// CommonMark allows a setext underline of ANY length, so a single `=`
		// makes the line above it a heading. A three-character minimum let it
		// through as prose.
		const md = [
			'The heading carries the marker and every fragment',
			'=',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a BLOCK QUOTATION that INTERRUPTS a preceding paragraph is not accepted', () => {
		// A block quote may interrupt a paragraph. The quotation line was
		// merged into the preceding prose, so the paragraph started with the
		// prose rather than `>`, and the quotation check accepted it.
		const md = [
			'An ordinary prose line.',
			'> The quotation carries the marker and every fragment',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a SETEXT heading is recognised by the UNDERLINE that follows it', () => {
		// The underline is what makes the paragraph a heading, so the splitter
		// recognises the underline and turns the paragraph it underlines into a
		// heading - it does not merge the underline into the paragraph.
		const md = ['The heading text', '==='].join('\n');
		const paras = paragraphs(md);
		expect(paras).toHaveLength(1);
		expect(paras[0]?.kind).toBe('heading');
		expect(paras[0]?.text).not.toContain('===');
	});

	test('a marker inside an INDENTED code block is not accepted', () => {
		// CommonMark renders four-space-indented code as a code block. The
		// indentation was discarded, so a guidance paragraph indented under a
		// blank line arrived as ordinary prose while rendering as CODE.
		const md = [
			'',
			'    The code block carries the marker and every fragment',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('the VISIBLE prose keeps the SOURCE ORDER and the list items', () => {
		// The accessor returns what a reader sees, in the order the source
		// states it: a sorted list of paragraphs would not be the document.
		expect(operativeText('Zeta.\n\nAlpha.')).toBe('Zeta.\nAlpha.');
		// A REPEATED paragraph is still two paragraphs.
		expect(operativeText('Zeta.\n\nAlpha.\n\nZeta.')).toBe(
			'Zeta.\nAlpha.\nZeta.',
		);
		// A list item is prose, and the release fragment states its
		// statements as bullets.
		expect(operativeText('- a bullet\n\nVisible.')).toContain('- a bullet');
		// THREE columns are prose: the indented-code threshold is four.
		expect(operativeText('   Visible.')).toBe('Visible.');
	});

	test('the VISIBLE prose excludes a hidden container and a heading', () => {
		// The accessor the release pin uses must return only what a reader
		// can SEE: a hidden container's text and a heading's text are not
		// operative prose, so a fragment reduced to either would satisfy it.
		expect(operativeText('Visible.\n\n<div hidden>Secret.</div>\n')).toBe(
			'Visible.',
		);
		expect(operativeText('# Heading.\n\n> Quoted.\n\nVisible.\n')).toBe(
			'Visible.',
		);
	});

	test('a marker inside a code block indented by a space and a tab is not accepted', () => {
		// The width is counted in COLUMNS, so a tab counts as four wherever
		// it appears — not only at the start of the line.
		const md = [
			'',
			' \tThe code block carries the marker and every fragment',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a marker inside a TAB-indented code block is not accepted', () => {
		// CommonMark counts a TAB as FOUR columns of indentation, so a tab
		// opens a code block exactly as four spaces do. The width is counted
		// in columns, not in characters: a counter that counted a tab as one
		// would read a tab-indented block as ordinary prose, and a guidance
		// paragraph indented with a tab would render as CODE while arriving
		// at the assertions as prose.
		const md = [
			'',
			'\tThe code block carries the marker and every fragment',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('an INDENTED line that CONTINUES a paragraph is not a code block', () => {
		// CommonMark: an indented code block cannot INTERRUPT a paragraph, so
		// an indented line that continues an open paragraph is a lazy
		// continuation of it, not code.
		const md = [
			'- a bullet',
			'    the continuation carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain(
			'continuation',
		);
	});

	test('a marker inside a BACKTICK-FENCED code block is not accepted', () => {
		// The tilde form had a test and the backtick form did not, so removing
		// backtick recognition from the splitter left every suite green.
		const md = [
			'```',
			'The fence carries the marker and every fragment',
			'```',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a fence line with TRAILING TEXT does not close the block', () => {
		// CommonMark: a closing fence may carry only whitespace after it, so
		// "``` not a closing fence" leaves the block OPEN - and treating it as a
		// closer would expose whatever the fence was hiding.
		const md = [
			'```',
			'``` not a closing fence',
			'The fence carries the marker and every fragment',
			'```',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a marker under a Setext underline of ANY length is not accepted', () => {
		// CommonMark allows a setext underline of ANY length, so the guard
		// cannot use a minimum. Each length is checked, because a guard that
		// only pins the lengths its own tests happen to use is not a guard.
		for (const underline of ['=', '==', '===', '=====', '==========']) {
			const md = [
				'The heading carries the marker and every fragment',
				underline,
				'',
				'The prose after it does not.',
			].join('\n');

			expect(
				() => paragraphContaining(md, 'carries the marker'),
				`an underline of ${underline.length} character(s) must be rejected`,
			).toThrow();
		}
	});

	test('prose AFTER a quotation, separated by a blank line, is operative', () => {
		// The negative control for the lazy-continuation rule: a quotation ends
		// at a blank line, so the paragraph after it is ordinary prose and must
		// be accepted. A guard that kept the quotation's kind across the blank
		// would reject legitimate guidance.
		const md = [
			'> An introductory quotation.',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a LAZY quotation continuation is not accepted as prose', () => {
		// CommonMark allows a paragraph's continuation inside a block quote to
		// omit the `>`, so an unmarked line right after a quotation is still
		// part of it.
		const md = [
			'> Introductory quotation.',
			'The continuation carries the marker and every fragment',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a backtick fence whose INFO STRING holds a backtick is not a fence', () => {
		// CommonMark: the info string of a BACKTICK fence may not contain a
		// backtick, so "```code```" is an inline code span and not a fence
		// opener - the prose after it is ordinary prose.
		const md = [
			'```code```',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a tilde fence whose INFO STRING holds a backtick IS a fence', () => {
		// The restriction is on BACKTICK fences only: a tilde fence's info
		// string may contain backticks, so "~~~code```" opens a real fence and
		// the prose after it is inside it.
		const md = [
			'~~~code```',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a marker under a HYPHEN setext underline is not accepted', () => {
		// CommonMark allows a setext underline of `-` as well as `=`, and the
		// underline may be ONE character long.
		const md = [
			'The heading carries the marker and every fragment',
			'-',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a MIXED setext underline leaves the paragraph prose', () => {
		// The underline must be a run of ONE character, so "=-" is not an
		// underline at all - the paragraph stays prose and its marker is
		// operative. The opposite reading would reject ordinary prose.
		const md = [
			'The prose carries the marker and every fragment',
			'=-',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a SHORTER fence closer does not close the block', () => {
		// CommonMark: the closing fence must be AT LEAST as long as the one
		// that opened it, so a three-tick closer cannot close a four-tick
		// block - and the prose after it is still inside the fence. The marker
		// is in that PROSE, so a closer that wrongly closed the block would
		// expose it and the case would fail.
		const md = [
			'````',
			'The fence content',
			'```',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a LONGER fence closer DOES close the block', () => {
		const md = [
			'```',
			'The fence carries the marker and every fragment',
			'````',
			'',
			'The prose carries the marker and every fragment too',
		].join('\n');

		expect(paragraphContaining(md, 'every fragment too')).toContain('prose');
	});

	test('an ORDERED list item that cannot interrupt a paragraph stays quoted', () => {
		// CommonMark: an ordered list item can interrupt a paragraph only if
		// it starts at 1. So "2. text" after an open paragraph CONTINUES that
		// paragraph - and inside a quotation it stays quoted material, which
		// is not operative prose.
		const md = [
			'> Introductory quotation.',
			'2. The continuation carries the marker and every fragment',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('an ORDERED list item that CAN interrupt a paragraph starts a list', () => {
		// The positive control for the rule above: "1. text" may interrupt, so
		// it starts its own list item - and a list item is operative guidance.
		const md = [
			'> Introductory quotation.',
			'1. The item carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('item');
	});

	test('a marker inside a RAW HTML BLOCK is not accepted', () => {
		// A `<script>` block's content is not rendered as Markdown, so guidance
		// inside one is not guidance - but the helper tracked HTML COMMENTS
		// only, so the block's contents looked like ordinary prose.
		const md = [
			'<script>',
			'',
			'The script carries the marker and every fragment',
			'',
			'</script>',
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
