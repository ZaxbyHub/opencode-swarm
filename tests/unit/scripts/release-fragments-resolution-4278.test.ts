/**
 * Issue #4278 — the release script decides which pending fragments a published
 * release consumed, and consumed files are then deleted. These tests pin which
 * files it picks, when it refuses, and that it logs each file it drops. Every body
 * is published with the real writer. No gh or network access.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
// Namespace imports: a missing new export fails its own tests, not the file.
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import * as release from '../../../scripts/release-notes-fragments.mjs';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import * as reader from '../../helpers/release-claim-reader';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const REFUSED =
	'incomplete release provenance: published block could not be reconstructed exactly';
const DROPPED = 'candidate fragment not in the published block, not consumed: ';
const BOM = '\uFEFF';
const START = '<!-- custom-release-notes:start -->';
const END = '<!-- custom-release-notes:end -->';
const NEUTRAL = '<!-- custom-release-notes-start (literal) -->';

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

const sha = (text: string) =>
	createHash('sha256').update(text, 'utf8').digest('hex');

function publish(
	changelog: string,
	published: Fragment[],
	form: 'raw' | 'rendered' = 'rendered',
): string {
	const combine =
		form === 'raw'
			? release.combineFragments
			: release.combineRenderedFragments;
	return release.upsertReleaseNotesBlock(changelog, combine(published));
}

function tempRoot(): string {
	const root = canonicalMkdtemp('swarm-release-resolution-');
	roots.push(root);
	return root;
}

async function resolve(
	body: string,
	all: Fragment[],
	options: { missing?: string[]; root?: string } = {},
) {
	const present = all.filter(
		(item) => !(options.missing ?? []).includes(item.filePath),
	);
	const logs: string[] = [];
	let result: Array<[string, number | null]> | string;
	try {
		const entries = await release.resolveReleaseEntries(
			'v1.2.3',
			body,
			options.root ?? '/unused',
			(message: string) => logs.push(message),
			{
				listFragments: () =>
					present.map((item) => ({
						relativePath: item.filePath,
						regular: true,
						size: Buffer.byteLength(item.content, 'utf8'),
					})),
				readFragment: (_root: string, filePath: string) => {
					const found = present.find((item) => item.filePath === filePath);
					return found ? { content: found.content } : null;
				},
				verifyCandidate: (num: number) => ({
					files: all
						.filter((item) => item.prNumber === num)
						.map((item) => item.filePath),
				}),
				statChangelog: () => ({ size: 0 }),
				readChangelog: () => '',
			},
		);
		result = entries.map((e: { filePath: string; prNumber?: number }) => [
			e.filePath,
			e.prNumber ?? null,
		]);
	} catch (error) {
		result = error instanceof Error ? error.message : String(error);
	}
	return { result, logs };
}

const picked = (item: Fragment, prNumber: number | null = item.prNumber) => [
	item.filePath,
	prNumber,
];

// --- F1..F6: a pending twin must not be taken for the published file ---------

const a = (content: string) => fragment(101, 'a', content);
const b = (content: string) => fragment(102, 'b', content);
const c = (content: string) => fragment(103, 'c', content);
const d = (content: string) => fragment(104, 'd', content);

type Case = {
	name: string;
	published: Fragment[];
	unpublished?: Fragment[];
	changelog: string;
	form?: 'raw' | 'rendered';
	expected: unknown;
};

const ALL_CITED = '(#101) (#102) (#103)';
const ONE = a('One (#101).');
const TWO = b('Two (#102).');

const CASES: Case[] = [
	{
		name: 'F1 BOM twin cited in prose',
		published: [a('## Twin\n\nFollows (#102).')],
		unpublished: [b(`${BOM}## Twin\n\nFollows (#102).`)],
		changelog: '* x (#101)',
		expected: [picked(a(''))],
	},
	{
		name: 'F2 literal-marker twin cited in prose',
		published: [a(`See (#102) ${NEUTRAL}`)],
		unpublished: [b(`See (#102) ${START}`)],
		changelog: '* x (#101)',
		expected: [picked(a(''))],
	},
	{
		name: 'F3 exact twin cited in prose',
		published: [a('Same (#102).')],
		unpublished: [b('Same (#102).')],
		changelog: '* x (#101)',
		expected: [picked(a(''))],
	},
	{
		name: 'F4 exact twin, changelog cites both',
		published: [a('Same (#102).')],
		unpublished: [b('Same (#102).')],
		changelog: '* x (#101)\n* y (#102)',
		expected: REFUSED,
	},
	{
		name: 'F5 self-citing twin, changelog cites none',
		published: [a('Same (#101).')],
		unpublished: [b('Same (#101).')],
		changelog: 'none',
		expected: REFUSED,
	},
	{
		name: 'F6 no twin keeps the cited PR numbers',
		published: [ONE, TWO],
		changelog: 'none',
		expected: [picked(ONE), picked(TWO)],
	},
	{
		name: 'E1 whitespace-only middle fragment, raw publication',
		published: [a('A.'), b('  \n'), c('B.')],
		changelog: ALL_CITED,
		form: 'raw',
		expected: [picked(a(''), null), picked(b(''), null), picked(c(''), null)],
	},
	{
		name: 'E2 two whitespace-only files, one published, raw',
		published: [a('A.'), b('  \n'), c('B.')],
		unpublished: [d('\n')],
		changelog: ALL_CITED,
		form: 'raw',
		expected: [picked(a('')), picked(b('')), picked(c(''))],
	},
	{
		name: 'E3 whitespace-only first fragment, raw publication refuses',
		published: [a(' \n'), b('A.')],
		changelog: '(#101) (#102)',
		form: 'raw',
		expected: REFUSED,
	},
	{
		name: 'E4 whitespace-only middle fragment, rendered publication',
		published: [a('A.'), b('  \n'), c('B.')],
		changelog: ALL_CITED,
		expected: [picked(a(''), null), picked(c(''), null)],
	},
	{
		name: 'E5 frontmatter-only pending file is not taken for an empty fragment',
		published: [a('A.'), b('  \n'), c('B.')],
		unpublished: [d('---\nk: v\n---\n')],
		changelog: 'none',
		form: 'raw',
		expected: [picked(a(''), null), picked(b(''), null), picked(c(''), null)],
	},
];

describe('issue #4278 — which files a published block consumed', () => {
	test.each(CASES)('$name', async (item) => {
		const body = publish(item.changelog, item.published, item.form);

		const { result } = await resolve(body, [
			...item.published,
			...(item.unpublished ?? []),
		]);

		expect(result).toEqual(item.expected as never);
	});
});

// --- real BEL byte -----------------------------------------------------------

describe('issue #4278 — a fragment with a real BEL byte', () => {
	const bell = 'Ring \x07 the bell.';
	// The changelog cites no PR, so only the workspace matcher can resolve.
	const positions: Array<[string, Fragment[]]> = [
		['first position', [a(bell), b('Plain.')]],
		['inner position', [a('Plain.'), b(bell)]],
		['with a literal marker', [a(`${bell} ${START}`), b('Plain.')]],
	];

	test.each(positions)('published verbatim resolves: %s', async (_n, files) => {
		const body = publish('none', files);
		expect(body).toContain('\x07');

		const { result } = await resolve(body, files);

		expect(result).toEqual(files.map((item) => picked(item, null)) as never);
	});

	test.each(positions)('published as ^G resolves: %s', async (_n, files) => {
		const body = publish('none', files).replaceAll('\x07', '^G');

		const { result } = await resolve(body, files);

		expect(result).toEqual(files.map((item) => picked(item, null)) as never);
	});
});

// --- drop message of the candidate fallback ----------------------------------

describe('issue #4278 — the candidate fallback reports every dropped entry', () => {
	const alpha = a('Alpha body.');
	const bravo = b('Bravo body.');
	const charlie = c('Charlie body.');
	/** Cited by no PR; only makes the workspace scan ambiguous. */
	const twin = fragment(999, 'z-twin', alpha.content);
	const candidates = [alpha, bravo, charlie];
	const pendingLine = (item: Fragment) =>
		`::warning::${DROPPED}${item.filePath}`;
	const archivedLine = (item: Fragment) =>
		`${DROPPED}${item.filePath} (archived)`;

	const table = [
		{
			name: 'two pending entries dropped',
			published: [alpha],
			archived: [] as Fragment[],
			lines: [pendingLine(bravo), pendingLine(charlie)],
		},
		{
			name: 'one archived and one pending entry dropped',
			published: [alpha],
			archived: [bravo],
			lines: [archivedLine(bravo), pendingLine(charlie)],
		},
		{
			name: 'nothing dropped',
			published: candidates,
			archived: [] as Fragment[],
			lines: [] as string[],
		},
	];

	test.each(table)('$name', async (item) => {
		const root = tempRoot();
		mkdirSync(path.join(root, 'docs/releases/manifests'), { recursive: true });
		writeFileSync(
			path.join(root, 'docs/releases/manifests/v1.0.0.json'),
			JSON.stringify({
				schemaVersion: 1,
				tag: 'v1.0.0',
				fragments: item.archived.map((f) => ({
					path: f.filePath,
					sha256: sha(f.content),
				})),
			}),
			'utf8',
		);
		const body = publish(ALL_CITED, item.published);

		const { result, logs } = await resolve(body, [...candidates, twin], {
			missing: item.archived.map((f) => f.filePath),
			root,
		});

		// Premise: the scan failed, so the candidate fallback answered.
		expect(
			logs.filter((line) =>
				line.startsWith('bounded workspace provenance scan did not resolve'),
			),
		).toHaveLength(1);
		expect(logs.filter((line) => line.includes(DROPPED))).toEqual(item.lines);
		expect(result).toEqual(item.published.map((f) => picked(f)) as never);
	});
});

// --- workflow command formatting ---------------------------------------------

describe('issue #4278 — formatLogLine', () => {
	test.each([
		['::warning::x', '::warning::x'],
		['::error::x', '::error::x'],
		['x', '[release-notes-fragments] x'],
	])('formats %p', (message, expected) => {
		expect(release.formatLogLine(message)).toBe(expected);
	});

	test('the CLI starts a warning line with the workflow command', () => {
		// The script takes its repository root from its own location.
		const root = tempRoot();
		mkdirSync(path.join(root, 'scripts'), { recursive: true });
		copyFileSync(
			path.resolve(
				import.meta.dir,
				'../../../scripts/release-notes-fragments.mjs',
			),
			path.join(root, 'scripts/release-notes-fragments.mjs'),
		);
		// 675 of 750 pending with no recorded adds raises the retention warning.
		const pending = path.join(root, 'docs/releases/pending');
		mkdirSync(pending, { recursive: true });
		for (let i = 0; i < 675; i += 1) {
			writeFileSync(path.join(pending, `f${i}.md`), 'x', 'utf8');
		}
		// A one-commit repository written directly: no parent, dated 1970.
		const object = (type: string, body: string): string => {
			const raw = Buffer.from(
				`${type} ${Buffer.byteLength(body)}\0${body}`,
				'utf8',
			);
			const id = createHash('sha1').update(raw).digest('hex');
			const dir = path.join(root, '.git/objects', id.slice(0, 2));
			mkdirSync(dir, { recursive: true });
			writeFileSync(path.join(dir, id.slice(2)), deflateSync(raw));
			return id;
		};
		const tree = object('tree', '');
		const who = 'fixture <fixture@example.invalid> 0 +0000';
		const commit = object(
			'commit',
			`tree ${tree}\nauthor ${who}\ncommitter ${who}\n\nfixture\n`,
		);
		mkdirSync(path.join(root, '.git/refs/heads'), { recursive: true });
		writeFileSync(path.join(root, '.git/refs/heads/main'), `${commit}\n`);
		writeFileSync(path.join(root, '.git/HEAD'), 'ref: refs/heads/main\n');

		const run = Bun.spawnSync({
			cmd: ['node', 'scripts/release-notes-fragments.mjs', 'verify-retention'],
			cwd: root,
			env: envWithoutGitRedirects(),
			stdio: ['ignore', 'pipe', 'pipe'],
			timeout: 60_000,
		});

		expect(run.stderr.toString()).toBe('');
		expect(run.exitCode).toBe(0);
		const lines = run.stdout.toString().split('\n');
		expect(lines).toContain(
			'[release-notes-fragments] retention: 675 pending fragment(s), limit 750',
		);
		expect(lines.filter((line) => line.includes('::warning::'))).toEqual([
			'::warning::pending fragments within 10% of the limit with no adds recorded in the last 14-day window (pending 675, limit 750)',
		]);
	}, 90_000);
});

// --- archive reader ----------------------------------------------------------

describe('issue #4278 — recoverArchivedFragment', () => {
	const markers = `Markers: ${START} and ${END} here.`;
	const stripped = '---\nk: v\n---\nBody after frontmatter.';
	const archiveOf = (target: string) =>
		publish('* x (#101)', [a('Before.'), b(target), c('After.')]);

	test.each([
		['a plain fragment', '## Plain\n\nText.'],
		['a fragment with a final newline', '## Newline\n\nText.\n'],
		['a fragment with both literal markers', markers],
		['literal markers and a final newline', `${markers}\n`],
	])('returns the exact original of %s', (_name, original) => {
		expect(
			reader.recoverArchivedFragment(archiveOf(original), sha(original)),
		).toBe(original);
	});

	test.each([
		['a hash that matches nothing', '## Plain\n\nText.', sha('other')],
		['stripped frontmatter', stripped, sha(stripped)],
		[
			'stripped frontmatter plus newline',
			`${stripped}\n`,
			sha(`${stripped}\n`),
		],
	])('returns null for %s', (_name, published, claimed) => {
		expect(reader.recoverArchivedFragment(archiveOf(published), claimed)).toBe(
			null,
		);
	});
});
