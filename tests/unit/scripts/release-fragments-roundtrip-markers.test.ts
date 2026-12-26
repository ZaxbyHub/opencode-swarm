/**
 * Issue #4278 AC1 — a published block that contains a fragment with a literal
 * marker string must reconstruct the exact fragment set.
 *
 * The publisher (`upsertReleaseNotesBlock`) neutralizes literal markers, so the
 * published text differs from the fragment bytes. Every published body below is
 * produced by the real publisher; nothing is hand-written.
 */
import { describe, expect, test } from 'bun:test';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	combineFragments,
	combineRenderedFragments,
	MARKER_END,
	MARKER_START,
	reconstructPublishedBlockFromWorkspace,
	resolveReleaseEntries,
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

function payloadOf(body: string): string {
	return body.split(MARKER_START)[1].split(MARKER_END)[0].trim();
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

const MARKED = entry(
	101,
	'a-marked',
	`## Marker docs\n\nThe block opens with ${MARKER_START} in the body.`,
);
const PLAIN = entry(102, 'b-plain', '## Plain fragment\n\nBravo body.');

const DEFECT_SETS: Array<[string, Entry[]]> = [
	['start marker, first position', [MARKED, PLAIN]],
	[
		'end marker, non-first position',
		[PLAIN, entry(103, 'c-end', `Closes with ${MARKER_END} here.`)],
	],
	[
		'both markers twice in one fragment',
		[
			entry(
				101,
				'a-both',
				`${MARKER_START} x ${MARKER_END}\n${MARKER_START} y ${MARKER_END}`,
			),
			PLAIN,
		],
	],
	[
		'frontmatter fragment with a marker',
		[
			entry(101, 'a-fm', `---\nissue: 1\n---\n\nSee ${MARKER_END} docs.`),
			PLAIN,
		],
	],
];

describe('issue #4278 AC1 — literal marker strings round-trip', () => {
	for (const [label, set] of DEFECT_SETS) {
		test(`rendered publication: ${label}`, () => {
			const body = publish(set);
			expect(body.split(MARKER_START).length, 'AC1-PREMISE: one block').toBe(2);
			expect(body.split(MARKER_END).length, 'AC1-PREMISE: one closer').toBe(2);

			expect(
				oracles(set, body),
				`AC1-DEFECT: ${label} was not reconstructed`,
			).toEqual(both(exact(set)));
		});
	}

	test('raw (pre-frontmatter-render) publication with a marker', () => {
		const set = [MARKED, PLAIN];
		const body = publish(set, combineFragments);

		expect(
			oracles(set, body),
			'AC1-DEFECT: raw publication was not reconstructed',
		).toEqual(both(exact(set)));
	});

	test('resolveReleaseEntries returns the marker fragment set', async () => {
		const set = [MARKED, PLAIN];
		const body = publish(set);
		let outcome: unknown;
		try {
			outcome = exact(
				await resolveReleaseEntries('v1.2.3', body, '/unused', () => {}, {
					...workspace(set),
					readChangelog: () => '',
					statChangelog: () => ({ size: 0 }),
					verifyCandidate: () => {
						throw new Error('AC1-PREMISE: no candidate lookup expected');
					},
				}),
			);
		} catch (error) {
			if (!/incomplete release provenance/.test(String(error))) throw error;
			outcome = REFUSED;
		}

		expect(
			outcome,
			'AC1-DEFECT: resolveReleaseEntries did not return the set',
		).toEqual(exact(set));
	});

	test('marker fragment whose neutralized text already exists as another fragment', () => {
		const literal = entry(101, 'a-literal', `Docs ${MARKER_START} end.`);
		const published = publish([literal]);
		const neutralized = entry(102, 'b-neutralized', payloadOf(published));
		// Identical publications must refuse; distinct ones must name the source.
		const expected =
			publish([neutralized]) === published ? REFUSED : exact([literal]);

		expect(
			oracles([literal, neutralized], published),
			'AC1-DEFECT: colliding publication was attributed to one fragment',
		).toEqual(both(expected));
	});
});

describe('issue #4278 AC1 — fail-closed controls', () => {
	test('control: two fragments that only collide after neutralization', () => {
		const neutral = (marker: string) =>
			payloadOf(publish([entry(1, 'probe', `x ${marker} x`)])).slice(2, -2);
		const left = entry(
			101,
			'a-left',
			`${MARKER_START} and ${neutral(MARKER_END)}`,
		);
		const right = entry(
			102,
			'b-right',
			`${neutral(MARKER_START)} and ${MARKER_END}`,
		);
		const body = publish([left]);
		const expected = publish([right]) === body ? REFUSED : exact([left]);

		expect(oracles([left, right], body)).toEqual(both(expected));
	});

	test('control: tampered marker block is refused', () => {
		const body = publish([MARKED, PLAIN]);
		const tampered = body.replace('in the body', 'in the bodY');
		expect(tampered, 'AC1-PREMISE: tamper applied').not.toBe(body);

		expect(oracles([MARKED, PLAIN], tampered)).toEqual(both(REFUSED));
	});

	test('control: a fragment already holding neutralized text resolves alone', () => {
		const set = [
			entry(
				101,
				'a-neutral',
				'Docs <!-- custom-release-notes-end (literal) -->',
			),
			PLAIN,
		];

		expect(oracles(set, publish(set))).toEqual(both(exact(set)));
	});
});
