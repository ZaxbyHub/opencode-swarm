/**
 * The Markdown machinery behind the guidance text pin, in its
 * thematic-break cases.
 *
 * A line of three or more `*` (or `_`) is a THEMATIC BREAK: a
 * horizontal rule, which CommonMark renders as no prose at all. It ends
 * the paragraph above it and starts a new one below it - so a break
 * inserted between a marker paragraph and the claims it carries would
 * leave those claims in a paragraph of their own, and a paragraph-scoped
 * search would no longer find them beside the marker.
 *
 * Four spaces of indentation make the line CODE instead, and code
 * cannot interrupt a paragraph: the line is a lazy continuation. The
 * negative control for that is here too, because a scanner that
 * applied the break rule everywhere would split the paragraph and hide
 * the claims that follow it.
 *
 * The machinery itself is
 * `tests/helpers/markdown-guidance-paragraphs.ts`.
 */

import { describe, expect, test } from 'bun:test';
import { paragraphs } from '../../helpers/markdown-guidance-paragraphs';

describe('the Markdown paragraph splitter, in its thematic-break cases', () => {
	test('a thematic break ends the paragraph above it', () => {
		// CommonMark: a line of three or more `*` is a THEMATIC BREAK — a
		// horizontal rule — so it is not prose and it ends the paragraph
		// above it. Without this, a break inserted between a marker
		// paragraph and the claims it carries leaves the claims in the
		// marker's paragraph, and a paragraph-scoped search still finds them.
		const body =
			'`mock.restore()` does NOT reliably restore `mock.module` mocks.';
		for (const breakLine of ['***', '___', '* * *', '_ _ _']) {
			const md = [
				'**Additional critical limitation (Bun v1.3.11):**',
				breakLine,
				body,
				'',
			].join('\n');
			// The EXACT paragraphs: a scanner that appended the break to the
			// next paragraph, or that recognised only one of the two rules,
			// changes this array.
			expect(paragraphs(md).map((p) => p.text)).toEqual([
				'**Additional critical limitation (Bun v1.3.11):**',
				body,
			]);
		}
	});
	test('an INDENTED break cannot interrupt a paragraph', () => {
		// Four spaces of indentation make the line CODE, and CommonMark's code
		// block cannot INTERRUPT a paragraph: the line is a lazy continuation
		// of the paragraph above it. A scanner that applied the thematic-break
		// rule there would split the paragraph - and hide the claims that
		// follow it.
		const md = [
			'**Additional critical limitation (Bun v1.3.11):**',
			'    ***',
			'`mock.restore()` does NOT reliably restore `mock.module` mocks.',
			'',
		].join('\n');

		expect(paragraphs(md).map((p) => p.text)).toEqual([
			'**Additional critical limitation (Bun v1.3.11):** *** `mock.restore()` does NOT reliably restore `mock.module` mocks.',
		]);
	});
});
