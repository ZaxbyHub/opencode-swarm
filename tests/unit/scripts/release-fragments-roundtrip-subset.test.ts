/**
 * Issue #4278 AC4 — when the candidate fallback of `resolveReleaseEntries`
 * matches only a subset of the candidate entries, it must return that subset.
 *
 * The fallback is reached through a real workspace-scan failure: an unrelated
 * pending fragment duplicates published content, so the scan is ambiguous while
 * the candidate set stays unique. No gh or network access.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	combineRenderedFragments,
	reconcileTaggedRelease,
	resolveReleaseEntries,
	upsertReleaseNotesBlock,
} from '../../../scripts/release-notes-fragments.mjs';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function fragment(prNumber: number, name: string, content: string) {
	return { prNumber, filePath: `docs/releases/pending/${name}.md`, content };
}

type Fragment = ReturnType<typeof fragment>;

const ALPHA = fragment(101, 'a-alpha', '## Alpha\n\nAlpha body.');
const BRAVO = fragment(102, 'b-bravo', '## Bravo\n\nBravo body.');
const CHARLIE = fragment(103, 'c-charlie', '## Charlie\n\nCharlie body.');
/** Not in any candidate PR; only makes the workspace scan ambiguous. */
const TWIN = fragment(999, 'z-alpha-twin', ALPHA.content);
const SCAN_FAILED = 'bounded workspace provenance scan did not resolve exactly';

const SUBSETS: Array<[string, Fragment[]]> = [
	['leading two of three', [ALPHA, BRAVO]],
	['non-adjacent two of three', [ALPHA, CHARLIE]],
	['one of three', [ALPHA]],
];

function exact(entries: Array<{ filePath: string; content?: string | null }>) {
	return entries.map(({ filePath, content }) => ({
		filePath,
		content: content ?? null,
	}));
}

/** Published block plus a changelog that references the candidate PRs. */
function releaseBody(published: Fragment[], candidates: Fragment[]): string {
	const changelog = candidates
		.map((item) => `* change (#${item.prNumber})`)
		.join('\n');
	return upsertReleaseNotesBlock(
		changelog,
		combineRenderedFragments(published),
	);
}

async function resolve(options: {
	body: string;
	candidates: Fragment[];
	pending?: Fragment[];
	missing?: string[];
	root?: string;
}) {
	const { body, candidates, missing = [] } = options;
	const pending = (options.pending ?? [...candidates, TWIN]).filter(
		(item) => !missing.includes(item.filePath),
	);
	const logs: string[] = [];
	const verified: number[] = [];
	const changelogCalls: string[] = [];
	let entries: Array<{ filePath: string; content?: string }> | null = null;
	let error = '';
	try {
		entries = await resolveReleaseEntries(
			'v1.2.3',
			body,
			options.root ?? '/unused',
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
				verifyCandidate: (num: number) => {
					verified.push(num);
					return {
						files: candidates
							.filter((item) => item.prNumber === num)
							.map((item) => item.filePath),
					};
				},
				statChangelog: (filePath: string) => {
					changelogCalls.push(`stat ${filePath}`);
					return { size: 0 };
				},
				readChangelog: (filePath: string) => {
					changelogCalls.push(`read ${filePath}`);
					return '';
				},
			},
		);
	} catch (caught) {
		error = caught instanceof Error ? caught.message : String(caught);
	}
	// Every body here cites PRs, so CHANGELOG.md must not be consulted.
	expect(changelogCalls, 'AC4-PREMISE: no CHANGELOG fallback').toEqual([]);
	return {
		result: entries === null ? `threw: ${error}` : exact(entries),
		error,
		verified,
		scanFailed: logs.some((line) => line.includes(SCAN_FAILED)),
	};
}

function workspaceRoot(files: Fragment[]): string {
	const root = canonicalMkdtemp('swarm-release-subset-');
	roots.push(root);
	mkdirSync(path.join(root, 'docs/releases/pending'), { recursive: true });
	mkdirSync(path.join(root, 'docs/releases/manifests'), { recursive: true });
	for (const item of files) {
		writeFileSync(path.join(root, item.filePath), item.content, 'utf8');
	}
	return root;
}

/** Records an earlier release as having consumed (archived) a fragment. */
function archive(root: string, item: Fragment) {
	writeFileSync(
		path.join(root, 'docs/releases/manifests/v1.0.0.json'),
		JSON.stringify({
			schemaVersion: 1,
			tag: 'v1.0.0',
			fragments: [
				{
					path: item.filePath,
					sha256: createHash('sha256').update(item.content).digest('hex'),
				},
			],
		}),
		'utf8',
	);
}

describe('issue #4278 AC4 — candidate fallback returns only the matched subset', () => {
	for (const [label, published] of SUBSETS) {
		test(`returns the published subset: ${label}`, async () => {
			const candidates = [ALPHA, BRAVO, CHARLIE];

			const outcome = await resolve({
				body: releaseBody(published, candidates),
				candidates,
			});

			expect(outcome.verified, 'AC4-PREMISE: fallback candidates').toEqual([
				101, 102, 103,
			]);
			expect(outcome.scanFailed, 'AC4-PREMISE: scan failed').toBe(true);
			expect(
				outcome.result,
				`AC4-DEFECT: unpublished candidates returned (${label})`,
			).toEqual(exact(published));
		});
	}

	test('excludes an archived candidate that the published block does not hold', async () => {
		const candidates = [ALPHA, BRAVO];
		const root = workspaceRoot([ALPHA, TWIN]);
		archive(root, BRAVO);

		const outcome = await resolve({
			body: releaseBody([ALPHA], candidates),
			candidates,
			missing: [BRAVO.filePath],
			root,
		});

		expect(outcome.scanFailed, 'AC4-PREMISE: scan failed').toBe(true);
		expect(
			outcome.result,
			'AC4-DEFECT: unpublished archived claim returned',
		).toEqual(exact([ALPHA]));
	});

	test('the resolved subset is accepted by tagged-release reconciliation', async () => {
		const root = workspaceRoot([ALPHA, BRAVO, TWIN]);
		const body = releaseBody([ALPHA], [ALPHA, BRAVO]);
		const logs: string[] = [];
		// Real workspace listing and reader: no filesystem dependency injected.
		const entries = await resolveReleaseEntries(
			'v1.2.3',
			body,
			root,
			(message: string) => logs.push(message),
			{
				verifyCandidate: (num: number) => ({
					files: [num === 101 ? ALPHA.filePath : BRAVO.filePath],
				}),
			},
		);
		expect(
			logs.some((line) => line.includes(SCAN_FAILED)),
			'AC4-PREMISE: scan failed',
		).toBe(true);

		let consumed: unknown;
		try {
			const plan = await reconcileTaggedRelease({
				repoRoot: root,
				tagName: 'v1.2.3',
				release: { tagName: 'v1.2.3', body },
				tagCommit: 'a'.repeat(40),
				entries,
			});
			consumed = plan.consumedFragments;
		} catch (error) {
			if (!/does not match consumed fragments/.test(String(error))) throw error;
			consumed = String(error);
		}

		expect(
			consumed,
			'AC4-DEFECT: reconciliation rejected the fallback entries',
		).toEqual([ALPHA.filePath]);
	});
});

describe('issue #4278 AC4 — controls', () => {
	test('control: a full-set match returns every candidate entry', async () => {
		const candidates = [ALPHA, BRAVO];

		const outcome = await resolve({
			body: releaseBody(candidates, candidates),
			candidates,
		});

		expect(outcome.scanFailed, 'AC4-PREMISE: scan failed').toBe(true);
		expect(outcome.result).toEqual(exact(candidates));
	});

	test('control: a body without a marker block returns every candidate', async () => {
		const candidates = [ALPHA, BRAVO];

		const outcome = await resolve({
			body: '* change (#101)\n* change (#102)',
			candidates,
		});

		expect(outcome.result).toEqual(exact(candidates));
	});

	test('control: a tampered block that no subset matches still throws', async () => {
		const candidates = [ALPHA, BRAVO];
		const body = releaseBody(candidates, candidates);
		const tampered = body.replace('Bravo body.', 'Bravo bodY.');
		expect(tampered, 'AC4-PREMISE: tamper applied').not.toBe(body);

		const outcome = await resolve({ body: tampered, candidates });

		expect(outcome.error).toBe(
			'incomplete release provenance: published block could not be reconstructed exactly',
		);
	});

	test('control: identical candidate fragments are refused, not guessed', async () => {
		const candidates = [ALPHA, fragment(102, 'b-copy', ALPHA.content)];

		const outcome = await resolve({
			body: releaseBody([ALPHA], candidates),
			candidates,
			pending: candidates,
		});

		expect(outcome.error).toContain('could not be reconstructed exactly');
	});

	test('control: the archived-claim hazard message survives', async () => {
		const candidates = [ALPHA, BRAVO];
		const root = workspaceRoot([ALPHA]);
		archive(root, BRAVO);

		const outcome = await resolve({
			body: releaseBody(candidates, candidates),
			candidates,
			missing: [BRAVO.filePath],
			root,
		});

		expect(outcome.error).toBe(
			`incomplete release provenance: published block could not be reconstructed exactly (published block references already-archived fragment: ${BRAVO.filePath} — duplicate-consumption hazard)`,
		);
	});
});
