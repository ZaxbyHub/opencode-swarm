/**
 * The Markdown paragraph splitter, in its fence cases.
 *
 * A fence delimiter indented by four or more spaces is CODE in
 * CommonMark, not a delimiter: a closing fence may be indented by at
 * most three spaces. A scanner that trimmed the line before deciding
 * would close a fence CommonMark keeps open, and expose the guidance
 * inside it as prose.
 */
import { describe, expect, test } from 'bun:test';
import { paragraphs } from '../../helpers/markdown-guidance-paragraphs';

describe('the Markdown paragraph splitter, in its fence cases', () => {
	test('a LIST-CONTAINED <pre> opens a raw HTML block', () => {
		// Inside a list item the four spaces are the item content
		// indentation, so a `<pre>` there is a raw HTML BLOCK - and its
		// content is not prose a reader sees. Measuring the opener against
		// the container is what makes that so: the absolute indentation
		// would have read it as an indented code block and left the
		// guidance after it operative.
		const md = ['-   Example', '    <pre>', '', 'the marker text', ''].join(
			'\n',
		);
		const paras = paragraphs(md).map((p) => p.text);

		expect(paras.join(' ')).not.toContain('the marker text');
	});

	test('a LIST-CONTAINED fence closes and the guidance after it stays visible', () => {
		// Inside a list item the four spaces are the item content, so
		// the fence OPENS and CLOSES there - and the prose after the
		// list is prose a reader sees.
		const md = [
			'-   Example',
			'    ```',
			'    fenced text',
			'    ```',
			'',
			'the marker text',
			'',
		].join('\n');
		const paras = paragraphs(md).map((p) => p.text);

		expect(paras.join(' ')).toContain('the marker text');
		expect(paras.join(' ')).not.toContain('fenced text');
	});

	test('an INDENTED raw-HTML tag is code, and the guidance after it stays visible', () => {
		// Four spaces of indentation make the line CODE, so it opens
		// no block - and the prose after it is prose a reader sees.
		const md = ['    <pre>', '', 'the marker text', ''].join('\n');
		const paras = paragraphs(md).map((p) => p.text);
		expect(paras.join(' ')).toContain('the marker text');
	});

	test('an INDENTED fence delimiter does not close the fence', () => {
		// CommonMark: a closing fence may be indented by at most three
		// spaces, so a four-space-indented delimiter does NOT close the
		// fence - the guidance stays inside it. A scanner that trimmed the
		// line first would close it there and expose the guidance.
		const md = [
			'```',
			'    ```',
			'`mock.restore()` does NOT reliably restore `mock.module` mocks.',
			'    ```',
			'```',
			'',
		].join('\n');
		const paras = paragraphs(md).map((p) => p.text);

		// The guidance is inside the fence, so it is not prose at all.
		expect(paras.join(' ')).not.toContain('mock.restore()');
	});
});
