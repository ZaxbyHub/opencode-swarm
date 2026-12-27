/**
 * Issue #4278 — a release body that contains CR must not be archived.
 *
 * Git commits CRLF in `docs/releases/v<version>.md` as LF, so the hash that the
 * manifest records for such a body does not match the committed file. A lone CR
 * is refused by the same rule that release amendments use.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	combineRenderedFragments,
	reconcileTaggedRelease,
	upsertReleaseNotesBlock,
} from '../../../scripts/release-notes-fragments.mjs';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const FRAGMENT = {
	prNumber: 101,
	filePath: 'docs/releases/pending/a.md',
	content: '## Alpha\n\nBody.\n',
};
const HISTORY = 'docs/releases/v1.2.3.md';
const MANIFEST = 'docs/releases/manifests/v1.2.3.json';
const REFUSED =
	'release body must use LF line endings, but the body of v1.2.3 contains a CR character';

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function workspace(): string {
	const root = canonicalMkdtemp('swarm-release-line-endings-');
	roots.push(root);
	mkdirSync(path.join(root, 'docs/releases/pending'), { recursive: true });
	writeFileSync(path.join(root, FRAGMENT.filePath), FRAGMENT.content, 'utf8');
	return root;
}

/** Every file below the root with its content. */
function tree(root: string): Record<string, string> {
	const files: Record<string, string> = {};
	const names = readdirSync(root, { recursive: true, withFileTypes: true });
	for (const item of names) {
		if (!item.isFile()) continue;
		const absolute = path.join(item.parentPath, item.name);
		const relative = path.relative(root, absolute).replaceAll('\\', '/');
		files[relative] = readFileSync(absolute, 'utf8');
	}
	return files;
}

type Entries = Array<typeof FRAGMENT>;

function reconcile(
	root: string,
	body: string,
	entries: Entries,
	dryRun: boolean,
) {
	return reconcileTaggedRelease({
		repoRoot: root,
		tagName: 'v1.2.3',
		tagCommit: 'a'.repeat(40),
		release: { tagName: 'v1.2.3', targetCommitish: 'main', body },
		entries,
		dryRun,
	});
}

const publish = (changelog: string, entry = FRAGMENT) =>
	upsertReleaseNotesBlock(changelog, combineRenderedFragments([entry]));

const CRLF_FRAGMENT = { ...FRAGMENT, content: '## Alpha\r\n\r\nBody.\r\n' };

describe('reconcileTaggedRelease — CR in the release body (F-003)', () => {
	// Before, each of these was archived. For the CRLF bodies, the manifest then
	// held a hash that the committed LF copy does not have.
	const bodies: Array<[string, string, Entries]> = [
		[
			'CR only outside the custom block',
			publish('Generated changelog.\r\n\r\n* x (#101)\r\n'),
			[FRAGMENT],
		],
		[
			'CR only inside the custom block',
			publish('Generated changelog.\n\n* x (#101)\n', CRLF_FRAGMENT),
			[CRLF_FRAGMENT],
		],
		['CRLF without a custom block', 'Line one.\r\nLine two.\r\n', []],
		['a blank body with CR', ' \t\r\n ', []],
		['a lone CR', 'Line one.\rLine two.\n', []],
	];

	test.each(
		bodies,
	)('refuses %s and writes nothing', async (_name, body, entries) => {
		for (const dryRun of [true, false]) {
			const root = workspace();
			const before = tree(root);

			const outcome = await reconcile(root, body, entries, dryRun).then(
				() => 'archived',
				(error: Error) => error.message,
			);

			expect(outcome).toBe(REFUSED);
			expect(tree(root)).toEqual(before);
		}
	});

	test('control: an LF body is archived with its own hash', async () => {
		const root = workspace();
		const body = publish('Generated changelog.\n\n* x (#101)\n');

		const result = await reconcile(root, body, [FRAGMENT], false);

		expect(result.deleted).toEqual([FRAGMENT.filePath]);
		const files = tree(root);
		expect(Object.keys(files).sort()).toEqual([MANIFEST, HISTORY].sort());
		expect(files[HISTORY]).toBe(body);
		expect(JSON.parse(files[MANIFEST]).releaseBodySha256).toBe(
			createHash('sha256').update(files[HISTORY], 'utf8').digest('hex'),
		);
	});
});
