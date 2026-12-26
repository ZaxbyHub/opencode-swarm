/**
 * Issue #4278 AC3 — a fragment that ends in a horizontal rule and precedes
 * another fragment must reconstruct the exact fragment set.
 *
 * `...\n\n---` plus the separator yields `---\n\n---\n\n`; a left-to-right split
 * gives the rule to the following part. Published bodies come from the real
 * publisher.
 */
import { describe, expect, test } from 'bun:test';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	combineFragments,
	combineRenderedFragments,
	reconstructPublishedBlockFromWorkspace,
	selectEntriesForPublishedBlock,
	upsertReleaseNotesBlock,
} from '../../../scripts/release-notes-fragments.mjs';

type Entry = { prNumber: number; filePath: string; content: string };

const REFUSED = 'refused';
const BASE_BODY = '# Release\n\nGenerated changelog.';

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

/** Runs both provenance oracles; only a provenance refusal becomes REFUSED. */
function oracles(available: Entry[], body: string) {
	const selected = selectEntriesForPublishedBlock(available, body);
	let reconstructed: unknown;
	try {
		reconstructed = exact(
			reconstructPublishedBlockFromWorkspace(
				'/unused',
				body,
				workspace(available),
			),
		);
	} catch (error) {
		if (!/incomplete release provenance/.test(String(error))) throw error;
		reconstructed = REFUSED;
	}
	return {
		select: selected === null ? REFUSED : exact(selected),
		reconstruct: reconstructed,
	};
}

function both(expected: unknown) {
	return { select: expected, reconstruct: expected };
}

const RULED = entry(101, 'a-ruled', '## Alpha\n\nBody.\n\n---');
const NEXT = entry(102, 'b-next', '## Bravo\n\nBody.');

const DEFECT_SETS: Array<[string, Entry[]]> = [
	['rule then plain fragment', [RULED, NEXT]],
	[
		'rule with trailing newlines',
		[entry(101, 'a-ruled', 'Alpha.\n\n---\n\n\n'), NEXT],
	],
	[
		'ruled fragment in the middle of three',
		[entry(100, 'z-head', 'Head.'), RULED, NEXT],
	],
	[
		'two consecutive ruled fragments',
		[RULED, entry(102, 'b-ruled', 'Bravo.\n\n---'), entry(103, 'c', 'C.')],
	],
	[
		'fragment with an inner rule and a trailing rule',
		[entry(101, 'a-inner', 'One.\n\n---\n\nTwo.\n\n---'), NEXT],
	],
];

const CONTROL_SETS: Array<[string, Entry[]]> = [
	['ruled fragment alone', [RULED]],
	['ruled fragment last', [NEXT, entry(103, 'c-ruled', 'C.\n\n---')]],
	[
		'trailing --- without a blank line (setext heading)',
		[entry(101, 'a-setext', 'Alpha\n---'), NEXT],
	],
	[
		'follower that starts with a rule',
		[entry(101, 'a', 'Alpha.'), entry(102, 'b', '---\n\nBravo prose.')],
	],
	['CRLF rule', [entry(101, 'a-crlf', 'Alpha.\r\n\r\n---\r\n'), NEXT]],
];

describe('issue #4278 AC3 — trailing horizontal rule before another fragment', () => {
	for (const [label, set] of DEFECT_SETS) {
		test(`rendered publication: ${label}`, () => {
			const body = publish(set);

			expect(
				oracles(set, body),
				`AC3-DEFECT: ${label} was not reconstructed`,
			).toEqual(both(exact(set)));
		});
	}

	test('raw publication: rule then plain fragment', () => {
		const set = [RULED, NEXT];
		const body = publish(set, combineFragments);

		expect(
			oracles(set, body),
			'AC3-DEFECT: raw publication was not reconstructed',
		).toEqual(both(exact(set)));
	});

	test('two fragment pairs that publish identical bytes', () => {
		// {"Alpha\n\n---", "Bravo"} and {"Alpha", "---\n\nBravo"} join identically.
		const ruledPair = [
			entry(101, 'a-ruled', 'Alpha.\n\n---'),
			entry(102, 'b-bare', 'Bravo.'),
		];
		const otherPair = [
			entry(101, 'c-bare', 'Alpha.'),
			entry(102, 'd-leading-rule', '---\n\nBravo.'),
		];
		const body = publish(ruledPair);
		const expected = publish(otherPair) === body ? REFUSED : exact(ruledPair);

		expect(
			oracles([...ruledPair, ...otherPair], body),
			'AC3-DEFECT: ambiguous publication was attributed to one pair',
		).toEqual(both(expected));
	});
});

describe('issue #4278 AC3 — controls', () => {
	for (const [label, set] of CONTROL_SETS) {
		test(`control: ${label} resolves`, () => {
			expect(oracles(set, publish(set))).toEqual(both(exact(set)));
		});
	}

	test('control: duplicate ruled fragments are refused', () => {
		const twin = entry(103, 'c-twin', RULED.content);
		const body = publish([RULED, NEXT]);

		expect(oracles([RULED, NEXT, twin], body)).toEqual(both(REFUSED));
	});

	test('control: tampered ruled block is refused', () => {
		const body = publish([RULED, NEXT]);
		const tampered = body.replace('## Alpha', '## Alphb');
		expect(tampered, 'AC3-PREMISE: tamper applied').not.toBe(body);

		expect(oracles([RULED, NEXT], tampered)).toEqual(both(REFUSED));
	});

	test('control: a removed rule is refused', () => {
		const body = publish([RULED, NEXT]);
		const tampered = body.replace(/\n---\n/, '\n');
		expect(tampered, 'AC3-PREMISE: tamper applied').not.toBe(body);

		expect(oracles([RULED, NEXT], tampered)).toEqual(both(REFUSED));
	});
});
