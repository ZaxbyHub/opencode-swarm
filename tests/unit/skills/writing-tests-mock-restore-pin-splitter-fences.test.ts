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
