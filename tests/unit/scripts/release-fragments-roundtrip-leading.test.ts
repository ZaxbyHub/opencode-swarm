/**
 * Issue #4278 AC2 — a published block whose first fragment starts with a BOM or
 * blank lines must reconstruct the exact fragment set, with the original bytes.
 *
 * The publisher trims the marker payload, so the first fragment loses leading
 * whitespace (U+FEFF included). Published bodies come from the real publisher.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	combineFragments,
	combineRenderedFragments,
	MARKER_START,
	reconstructPublishedBlockFromWorkspace,
	selectEntriesForPublishedBlock,
	upsertReleaseNotesBlock,
} from '../../../scripts/release-notes-fragments.mjs';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

type Entry = { prNumber: number; filePath: string; content: string };

const REFUSED = 'refused';
const BASE_BODY = '# Release\n\nGenerated changelog.';
const BOM = '\uFEFF';
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function entry(prNumber: number, name: string, content: string): Entry {
	return { prNumber, filePath: `docs/releases/pending/${name}.md`, content };
}

function publish(entries: Entry[], combine = combineRenderedFragments): string {
	return upsertReleaseNotesBlock(BASE_BODY, combine(entries));
}

function exact(entries: Array<{ filePath: string; content: string }>) {
	return entries.map(({ filePath, content }) => ({ filePath, content }));
}

function workspace(entries: Entry[]) {
	return {
		listFragments: () =>
			entries.map((item) => ({
				relativePath: item.filePath,
				regular: true,
				size: Buffer.byteLength(item.content, 'utf8'),
			})),
		readFragment: (_root: string, filePath: string) => {
			const found = entries.find((item) => item.filePath === filePath);
			return found ? { content: found.content } : null;
		},
	};
}

/** Only a provenance refusal becomes REFUSED; anything else is rethrown. */
function reconstruct(root: string, body: string, options = {}) {
	try {
		return exact(reconstructPublishedBlockFromWorkspace(root, body, options));
	} catch (error) {
		if (!/incomplete release provenance/.test(String(error))) throw error;
		return REFUSED;
	}
}

function oracles(available: Entry[], body: string) {
	const selected = selectEntriesForPublishedBlock(available, body);
	return {
		select: selected === null ? REFUSED : exact(selected),
		reconstruct: reconstruct('/unused', body, workspace(available)),
	};
}

function both(expected: unknown) {
	return { select: expected, reconstruct: expected };
}

const PLAIN = entry(102, 'b-plain', '## Plain fragment\n\nBravo body.');

const LEADING_FORMS: Array<[string, string]> = [
	['BOM', `${BOM}## Alpha\n\nBody.`],
	['LF blank lines', '\n\n## Alpha\n\nBody.'],
	['CRLF blank lines', '\r\n\r\n## Alpha\r\n\r\nBody.'],
	['whitespace-only first line', '   \n## Alpha\n\nBody.'],
	['BOM then blank lines', `${BOM}\n\n## Alpha\n\nBody.`],
	['BOM then frontmatter', `${BOM}---\nissue: 1\n---\n\n## Alpha`],
	['blank line then frontmatter', '\n---\nissue: 1\n---\n\n## Alpha'],
	[
		'frontmatter then an indented first line',
		'---\nissue: 1\n---\n\n    indented\n\nBody.',
	],
	['BOM plus literal marker', `${BOM}\n## Alpha ${MARKER_START} end`],
];

describe('issue #4278 AC2 — leading BOM or blank lines round-trip', () => {
	for (const [label, content] of LEADING_FORMS) {
		test(`rendered publication, first fragment: ${label}`, () => {
			const set = [entry(101, 'a-leading', content), PLAIN];
			const body = publish(set);

			expect(
				oracles(set, body),
				`AC2-DEFECT: ${label} was not reconstructed`,
			).toEqual(both(exact(set)));
		});
	}

	test('raw publication, first fragment starts with a BOM', () => {
		const set = [entry(101, 'a-leading', `${BOM}## Alpha`), PLAIN];
		const body = publish(set, combineFragments);

		expect(
			oracles(set, body),
			'AC2-DEFECT: raw BOM publication was not reconstructed',
		).toEqual(both(exact(set)));
	});

	test('real workspace files keep the BOM and blank-line bytes', () => {
		const root = canonicalMkdtemp('swarm-release-leading-');
		roots.push(root);
		mkdirSync(path.join(root, 'docs/releases/pending'), { recursive: true });
		const set = [entry(101, 'a-leading', `${BOM}\n\n## Alpha`), PLAIN];
		for (const item of set) {
			writeFileSync(path.join(root, item.filePath), item.content, 'utf8');
		}

		expect(
			reconstruct(root, publish(set)),
			'AC2-DEFECT: on-disk BOM fragment was not reconstructed',
		).toEqual(exact(set));
	});

	test('BOM fragment published first while its BOM-less twin is pending', () => {
		const marked = entry(101, 'a-bom', `${BOM}## Twin`);
		const bare = entry(103, 'c-bare', '## Twin');
		const body = publish([marked]);
		const expected = publish([bare]) === body ? REFUSED : exact([marked]);

		expect(
			oracles([marked, bare], body),
			'AC2-DEFECT: colliding publication was attributed to one fragment',
		).toEqual(both(expected));
	});
});

describe('issue #4278 AC2 — controls', () => {
	test('control: BOM and blank-line twins in first position are refused', () => {
		const marked = entry(101, 'a-bom', `${BOM}## Twin`);
		const blank = entry(103, 'c-blank', '\n\n## Twin');
		const body = publish([marked]);
		const expected = publish([blank]) === body ? REFUSED : exact([marked]);

		expect(oracles([marked, blank], body)).toEqual(both(expected));
	});

	test('control: leading BOM and blank lines in non-first position resolve', () => {
		const set = [
			PLAIN,
			entry(103, 'c-bom', `${BOM}## Charlie`),
			entry(104, 'd-blank', '\n\n## Delta'),
		];

		expect(oracles(set, publish(set))).toEqual(both(exact(set)));
	});

	test('control: non-first position still distinguishes blank-line twins', () => {
		const bare = entry(103, 'c-bare', '## Twin');
		const blank = entry(104, 'd-blank', '\n\n## Twin');
		const body = publish([PLAIN, bare]);
		const expected =
			publish([PLAIN, blank]) === body ? REFUSED : exact([PLAIN, bare]);

		expect(oracles([PLAIN, bare, blank], body)).toEqual(both(expected));
	});

	test('control: tampered BOM block is refused', () => {
		const set = [entry(101, 'a-bom', `${BOM}## Alpha`), PLAIN];
		const body = publish(set);
		const tampered = body.replace('## Alpha', '## Alphb');
		expect(tampered, 'AC2-PREMISE: tamper applied').not.toBe(body);

		expect(oracles(set, tampered)).toEqual(both(REFUSED));
	});
});
