/**
 * Issue #4278 — which leading `---` block with a list is frontmatter.
 *
 * A list may follow only a quoted key or an unquoted key without spaces. A label
 * with spaces is prose between two rules, and its list must stay in the notes.
 */
import { describe, expect, test } from 'bun:test';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import { renderFragmentBody } from '../../../scripts/release-notes-fragments.mjs';

const doc = (header: string) => `---\n${header}\n---\n\nDetails.\n`;

describe('renderFragmentBody — a list below a key (F-001)', () => {
	// The list rule first reused the plain key pattern, which allows spaces, so
	// it removed these labels and their lists from the notes without a message.
	test.each([
		['a two-word label', 'Breaking changes:\n  - The --foo flag is removed.'],
		[
			'a full-sentence label',
			'This release changes the following things:\n  - item one\n  - item two',
		],
		['a spaced label after a real key', 'issue: 1\nKnown caveats:\n  - item'],
	])('keeps %s byte for byte', (_name, header) => {
		const content = doc(header);

		expect(renderFragmentBody(content)).toBe(content);
	});

	test.each([
		['a one-word key', 'Highlights:\n  - item'],
		['a one-word key with punctuation', 'release_notes.v2-draft:\n  - item'],
		['a scoped key', 'feat(diff)!:\n  - item'],
		// The shape that v7.204.5 published.
		['a quoted key', "'opencode-swarm':\n  - issue: 3648\n  - issue: 3652"],
		['a quoted key with a space', '"Breaking changes":\n  - item'],
		['a bare dash item', 'Highlights:\n  -\n  - item'],
	])('strips %s with its list', (_name, header) => {
		expect(renderFragmentBody(doc(header))).toBe('Details.\n');
	});

	// Only a list makes a label with spaces prose.
	test.each([
		['with a value', 'Release title: a value'],
		['without a value or a list', 'Breaking changes:'],
		['without a value, after a real key', 'issue: 1\nRelease title:'],
	])('still strips a spaced key %s', (_name, header) => {
		expect(renderFragmentBody(doc(header))).toBe('Details.\n');
	});
});
