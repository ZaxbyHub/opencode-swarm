/**
 * Issue #4278 — what the cleanup log says when the workspace scan refuses.
 *
 * Pending files with the same published text stop the scan. A person may have to
 * act, so the log names the files, and it says when the changelog fallback
 * replaced a match that the prose had given. No gh or network access.
 */
import { describe, expect, test } from 'bun:test';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	combineRenderedFragments,
	resolveReleaseEntries,
	upsertReleaseNotesBlock,
} from '../../../scripts/release-notes-fragments.mjs';

type Fragment = { prNumber: number; filePath: string; content: string };

const SCAN = 'bounded workspace provenance scan did not resolve exactly: ';
const NO_MATCH = `${SCAN}incomplete release provenance: published block has no exact segmentation of workspace fragments`;
const AMBIGUOUS = `${SCAN}incomplete release provenance: published block has no unique exact segmentation of workspace fragments, because these pending files compete for the same text: `;
const DISCARDED =
	'::warning::marker-derived match discarded, the changelog fallback decides: ';

function fragment(prNumber: number, name: string, content: string): Fragment {
	return { prNumber, filePath: `docs/releases/pending/${name}.md`, content };
}

function publish(changelog: string, published: Fragment[]): string {
	return upsertReleaseNotesBlock(
		changelog,
		combineRenderedFragments(published),
	);
}

async function resolve(body: string, pending: Fragment[]) {
	const logs: string[] = [];
	let result: string[] | string;
	try {
		const entries: Fragment[] = await resolveReleaseEntries(
			'v1.2.3',
			body,
			'/unused',
			(message: string) => logs.push(message),
			{
				listFragments: () =>
					pending.map((item) => ({
						relativePath: item.filePath,
						regular: true,
						size: Buffer.byteLength(item.content, 'utf8'),
					})),
				readFragment: (_root: string, filePath: string) => {
					const found = pending.find((item) => item.filePath === filePath);
					return found ? { content: found.content } : null;
				},
				verifyCandidate: (num: number) => ({
					files: pending
						.filter((item) => item.prNumber === num)
						.map((item) => item.filePath),
				}),
				statChangelog: () => ({ size: 0 }),
				readChangelog: () => '',
			},
		);
		result = entries.map((entry) => entry.filePath);
	} catch (error) {
		result = error instanceof Error ? error.message : String(error);
	}
	return {
		result,
		scan: logs.filter((line) => line.startsWith(SCAN)),
		discarded: logs.filter((line) => line.includes('match discarded')),
	};
}

/** Byte-identical twins; the prose cites the PR of the published file. */
const OWNER = fragment(101, 'a-owner', 'Same (#101).');
const TWIN = fragment(102, 'b-twin', OWNER.content);
const OTHER = fragment(103, 'c-other', 'Other text.');

describe('the scan refusal tells its cause (F-002)', () => {
	// Before, both causes gave the same line, and no file was named.
	test.each([
		['one published file has an exact twin', [OWNER, OTHER]],
		['two published files have the same text', [OWNER, TWIN, OTHER]],
	])('names the competing files: %s', async (_name, published) => {
		const { scan } = await resolve(publish('none', published), [
			OWNER,
			TWIN,
			OTHER,
		]);

		expect(scan).toEqual([`${AMBIGUOUS}${OWNER.filePath}, ${TWIN.filePath}`]);
	});

	test('says that nothing matches when a published text is unknown', async () => {
		const body = publish('none', [OWNER]).replace('Same', 'Changed');

		const { scan } = await resolve(body, [OWNER, OTHER]);

		expect(scan).toEqual([NO_MATCH]);
	});

	// The joined file and the parts compete, so there is one name more than parts.
	test.each([
		['all of ten files', 9, ''],
		['ten of eleven files and counts the other', 10, ' and 1 more'],
		['ten of thirteen files and counts the others', 12, ' and 3 more'],
	])('names %s', async (_name, length, suffix) => {
		const parts = Array.from({ length }, (_, i) =>
			fragment(200 + i, `part-${String(i).padStart(2, '0')}`, `Part ${i}.`),
		);
		const joined = fragment(
			300,
			'a-joined',
			parts.map((item) => item.content).join('\n\n---\n\n'),
		);

		const { scan } = await resolve(publish('none', parts), [joined, ...parts]);

		const named = [joined, ...parts.slice(0, 9)].map((item) => item.filePath);
		expect(scan).toEqual([`${AMBIGUOUS}${named.join(', ')}${suffix}`]);
	});
});

describe('a marker match that the fallback replaces is reported (F-002)', () => {
	// Before, the twin was consumed and no line said that the match from the
	// prose, which named another file, had been dropped.
	test('names the discarded file when the changelog cites only the twin', async () => {
		const { result, scan, discarded } = await resolve(
			publish('* x (#102)', [OWNER]),
			[OWNER, TWIN],
		);

		expect(scan).toEqual([`${AMBIGUOUS}${OWNER.filePath}, ${TWIN.filePath}`]);
		expect(discarded).toEqual([`${DISCARDED}${OWNER.filePath}`]);
		expect(result).toEqual([TWIN.filePath]);
	});

	test('names every discarded file in published order', async () => {
		const other = fragment(103, 'c-other', 'Other (#103).');

		const { result, discarded } = await resolve(
			publish('* x (#102)\n* y (#103)', [OWNER, other]),
			[OWNER, TWIN, other],
		);

		expect(discarded).toEqual([
			`${DISCARDED}${OWNER.filePath}, ${other.filePath}`,
		]);
		expect(result).toEqual([TWIN.filePath, other.filePath]);
	});

	test('is silent when the scan confirms the marker match', async () => {
		const { result, scan, discarded } = await resolve(
			publish('* x (#101)', [OWNER]),
			[OWNER, OTHER],
		);

		expect(scan).toEqual([]);
		expect(discarded).toEqual([]);
		expect(result).toEqual([OWNER.filePath]);
	});

	test('is silent when the prose gave no match', async () => {
		const owner = fragment(101, 'a-owner', 'Same.');
		const twin = fragment(102, 'b-twin', owner.content);

		const { result, scan, discarded } = await resolve(
			publish('* x (#102)', [owner]),
			[owner, twin],
		);

		expect(scan).toHaveLength(1);
		expect(discarded).toEqual([]);
		expect(result).toEqual([twin.filePath]);
	});
});
