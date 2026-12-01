/**
 * The Markdown machinery behind the guidance text pin, in its HTML-container
 * cases.
 *
 * A container whose attributes hide its contents renders the Markdown inside
 * it as a prose paragraph while a reader sees nothing - so guidance inside
 * one would satisfy the pin while being invisible. The cases here pin the
 * rules that decide that: WHICH attributes hide (by name, not by the words
 * that happen to appear in a value), HOW a close tag matches its own open,
 * and that a container inside a comment never existed.
 *
 * The Markdown-block cases live in
 * `writing-tests-mock-restore-pin-splitter.test.ts`; the machinery itself is
 * `tests/helpers/markdown-guidance-paragraphs.ts`.
 */

import { describe, expect, test } from 'bun:test';
import {
	paragraphContaining,
	paragraphs,
} from '../../helpers/markdown-guidance-paragraphs';

describe('the Markdown paragraph splitter, in its HTML-container cases', () => {
	test('text in an HTML attribute is not the paragraph a reader sees', () => {
		// A guidance paragraph moved verbatim into an ATTRIBUTE is invisible to
		// a reader - the span's body is what renders - while a text search
		// over the raw markup still finds it.
		const limitation =
			'**Additional critical limitation (Bun v1.3.11):** `mock.restore()` does NOT reliably restore `mock.module` mocks.';
		const md = [
			`<span data-note="${limitation}">No test-authoring rule here.</span>`,
			'',
		].join('\n');
		const paras = paragraphs(md).map((p) => p.text);

		// The attribute's bytes are gone, and the span's body is what is left.
		expect(paras).toHaveLength(1);
		expect(paras[0]).not.toContain('mock.restore()');
		expect(paras[0]).toContain('No test-authoring rule here.');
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

	test('text in a MULTI-LINE HTML attribute is not the paragraph a reader sees', () => {
		// The attribute's opening tag SPANS two lines, so no single
		// line carries a complete tag - and a scanner that stripped
		// tags per LINE left the whole paragraph searchable.
		const md = [
			'<span data-note="**Additional critical limitation (Bun v1.3.11):**',
			'`mock.restore()` does NOT reliably restore `mock.module` mocks.">',
			'No test-authoring rule here.</span>',
		].join('\n');
		const paras = paragraphs(md).map((p) => p.text);

		// The attribute's bytes are gone, and the span's body is what is left.
		expect(paras).toHaveLength(1);
		expect(paras[0]).not.toContain('mock.restore()');
		expect(paras[0]).toContain('No test-authoring rule here.');
	});

	test('a SPLIT tag that hides nothing keeps the prose around it', () => {
		// The join that recognises a split tag must not eat the prose
		// around it: a tag that opens on one line and closes on the
		// next, and hides nothing, leaves the text either side of it
		// readable.
		const md = ['before', '<span', ' data-note="x">', 'after', ''].join('\n');
		const text = paragraphs(md)
			.map((p) => p.text)
			.join(' ');

		expect(text).toContain('before');
		expect(text).toContain('after');
		// And the prose is OPERATIVE: a scanner that hid it would make the
		// marker unfindable, and the substring checks above would still
		// pass.
		expect(() => paragraphContaining(md, 'before')).not.toThrow();
		expect(() => paragraphContaining(md, 'after')).not.toThrow();
	});

	test('a tag that spans THREE lines is joined whole', () => {
		// A tag whose opening spans three lines completes only when
		// the whole tag is joined: the join that recognises a
		// two-line tag must recognise this one too, or the
		// attribute's bytes stay in the prose.
		const md = [
			'before',
			'<span',
			' data-note="x"',
			' id="y">',
			'after',
			'',
		].join('\n');
		const text = paragraphs(md)
			.map((p) => p.text)
			.join(' ');

		expect(text).toContain('before');
		expect(text).toContain('after');
		// The tag's ATTRIBUTES are gone: they are markup, not prose.
		expect(text).not.toContain('data-note');
		expect(text).not.toContain('id="y"');
	});

	test('a marker inside a SAME-LINE hidden container is not accepted', () => {
		// A container opened and closed on ONE line hides the text between its
		// tags just as a multi-line one does - but the container stack is
		// popped before the line ends, so the stack alone cannot say the text
		// was hidden. The scanner therefore classifies the TEXT on the line,
		// not only the container it leaves open.
		for (const tag of ['span', 'div']) {
			const md = `<${tag} hidden>The hidden text carries the marker and every fragment</${tag}>`;
			expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
		}
	});

	test('a marker inside an ORDINARY same-line container is accepted', () => {
		// The other side of the same rule: a container that does NOT hide its
		// contents leaves the text visible, so the paragraph is ordinary prose.
		const md =
			'<span>The visible text carries the marker and every fragment</span>';

		expect(paragraphContaining(md, 'carries the marker')).toContain(
			'carries the marker',
		);
	});

	test('a marker inside a HIDDEN HTML container is not accepted', () => {
		// A `<div hidden>` renders its contents invisible to a reader, while
		// CommonMark still renders the Markdown inside it as a prose paragraph -
		// so the guidance would satisfy the pin while being invisible.
		const md = [
			'<div hidden>',
			'',
			'The hidden text carries the marker and every fragment',
			'',
			'</div>',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('prose after a SAME-LINE raw HTML block is operative', () => {
		// CommonMark's HTML block END condition is "the line contains the
		// closing tag" - so `<pre></pre>` is a COMPLETE one-line block, and the
		// prose after it is ordinary prose. The opener branch never checked the
		// opening line for the closer, so the block stayed open and swallowed
		// every later line - including the guidance.
		const md = [
			'<pre></pre>',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('prose after a SAME-LINE script block is operative', () => {
		const md = [
			'<script>x</script>',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a fence inside a COMMENT does not swallow the prose after it', () => {
		// The comment's content is not rendered at all, so a fence token inside
		// it opens nothing - and the prose after the comment is ordinary prose.
		const md = [
			'<!-- ``` -->',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a hidden container inside a COMMENT does not hide the prose after it', () => {
		// The same rule for the container stack: a `<div hidden>` inside a
		// comment never opened, so it hides nothing.
		const md = [
			'<!-- <div hidden> -->',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a MISMATCHED close tag does not close a hidden container', () => {
		// A close must match its OWN open. `</div>` closes a `<div>`, so it
		// must not close a `<section hidden>` - and the guidance that follows
		// the mismatched close is still inside the section. The marker is in
		// that PROSE, so a close that wrongly popped the section would expose
		// it and the case would fail.
		const md = [
			'<section hidden>',
			'',
			'</div>',
			'',
			'The hidden text carries the marker and every fragment',
			'',
			'</section>',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a hidden container with a MIXED-CASE hidden attribute hides', () => {
		// HTML attribute names are case-insensitive, so `<DIV HIDDEN>` hides
		// its contents exactly as `<div hidden>` does.
		const md = [
			'<DIV HIDDEN>',
			'',
			'The hidden text carries the marker and every fragment',
			'',
			'</DIV>',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a hidden container with a display:none STYLE hides', () => {
		const md = [
			'<div style="display: none">',
			'',
			'The hidden text carries the marker and every fragment',
			'',
			'</div>',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('a TITLE attribute mentioning display:none does NOT hide', () => {
		// `display:none` is only meaningful inside a `style` attribute. A
		// `title` that happens to quote the words hides nothing, so the prose
		// stays visible.
		const md = [
			'<div title="display:none">',
			'',
			'The prose carries the marker and every fragment',
			'',
			'</div>',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a TITLE attribute mentioning hidden does NOT hide', () => {
		const md = [
			'<div title="keep hidden text">',
			'',
			'The prose carries the marker and every fragment',
			'',
			'</div>',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a non-void self-closing tag still OPENS its container', () => {
		// HTML ignores the trailing slash on an element it does not treat as
		// void, so `<div hidden />` opens a hidden `<div>` and the guidance
		// after it is still inside it.
		const md = [
			'<div hidden />',
			'',
			'The hidden text carries the marker and every fragment',
			'',
			'</div>',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('the prose after a hidden container CLOSES is visible again', () => {
		// The positive control for the close rule: a close that matches its own
		// open ENDS the hiding, so the prose after it is ordinary prose. A
		// scanner that never popped the frame would keep the guidance hidden
		// forever - and a test that only ever looks for a hidden marker cannot
		// tell that from the correct behaviour.
		const md = [
			'<div hidden>',
			'',
			'The hidden text carries the first fragment',
			'',
			'</div>',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('the prose after an ordinary container inside a hidden one is visible again', () => {
		// The same control one level down: the inner ORDINARY container closes,
		// the outer HIDING one closes, and the prose after is visible.
		const md = [
			'<div hidden>',
			'',
			'<div>',
			'',
			'</div>',
			'',
			'</div>',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a real hidden tag on a line that also carries a comment still hides', () => {
		// The comment masks the COMMENT's content, not the rest of the line: a
		// `<div hidden>` beside a comment still opens its container. Skipping
		// the whole scan for such a line left the guidance after it visible.
		const md = [
			'<div hidden><!-- a note -->',
			'',
			'The hidden text carries the marker and every fragment',
			'',
			'</div>',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});

	test('the prose after a same-line hidden tag and a comment is visible', () => {
		// The complement: the container the comment's line opened is closed by
		// the matching close, so the prose after it is ordinary prose.
		const md = [
			'<div hidden><!-- a note -->',
			'',
			'</div>',
			'',
			'The prose carries the marker and every fragment',
		].join('\n');

		expect(paragraphContaining(md, 'carries the marker')).toContain('prose');
	});

	test('a marker inside a NESTED hidden container is not accepted', () => {
		// An ordinary container of the SAME NAME can sit inside a hiding one.
		// The `<div hidden>` opens a HIDING container; the inner `<div>` opens an
		// ORDINARY one. When the inner `</div>` closes, it must close the
		// container it opened - not the hiding one - or the guidance that
		// follows would be treated as visible while it is still inside the
		// hidden container.
		const md = [
			'<div hidden>',
			'',
			'<div>',
			'',
			'</div>',
			'',
			'The hidden text carries the marker and every fragment',
			'',
			'</div>',
			'',
			'The prose after it does not.',
		].join('\n');

		expect(() => paragraphContaining(md, 'carries the marker')).toThrow();
	});
});
