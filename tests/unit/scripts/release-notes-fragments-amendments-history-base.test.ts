/**
 * Amendment history: discovery, base selection, and the documented command
 * (issue #3966). Sibling of release-notes-fragments-amendments-history.test.ts.
 * Real git repositories in a temporary directory; no mocks.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	auditFragmentRetention,
	buildAmendedReleaseManifest,
	serializeReleaseManifest,
} from '../../../scripts/release-notes-fragments.mjs';
import {
	amendment,
	auditAmendmentHistory,
	CORRECTED_BODY,
	cleanupRoots,
	commitAll,
	gitIn,
	gitRepository,
	newRoot,
	ORIGINAL_BODY,
	publishedManifest,
	publishedThenAmended,
	sha256,
	writeRelease,
} from './_release-amendments-helpers';

afterEach(cleanupRoots);

// The fixture's own CI policy: no Actions environment.
const fixtureEnv = { ...process.env };
delete fixtureEnv.GITHUB_ACTIONS;
let savedEvent: string | undefined;
function restoreEvent() {
	if (savedEvent === undefined) delete process.env.GITHUB_EVENT_NAME;
	else process.env.GITHUB_EVENT_NAME = savedEvent;
}

const git = gitIn;
const commit = commitAll;
const repository = gitRepository;
const gitText = (args: string[], cwd: string) => gitIn(cwd, args);
const gitBlob = (spec: string, cwd: string) =>
	execFileSync('git', ['show', spec], {
		cwd,
		encoding: 'buffer',
		stdio: 'ignore',
	});

describe('auditAmendmentHistory: discovery and base', () => {
	test('finds a record however the key is spelled', () => {
		// JSON lets a key be written with escapes; discovery is by parsed
		// manifest, not by searching the text for "amendments".
		const root = repository();
		writeRelease(root, publishedManifest(), ORIGINAL_BODY);
		commit(root, 'published');
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		const escaped = serializeReleaseManifest(amended).replace(
			'"amendments"',
			'"\\u0061mendments"',
		);
		expect(escaped).toContain('\\u0061mendments');
		writeFileSync(
			path.join(root, 'docs/releases/manifests/v1.2.3.json'),
			escaped,
		);
		writeFileSync(path.join(root, 'docs/releases/v1.2.3.md'), CORRECTED_BODY);
		const first = commit(root, 'amended, key escaped');
		expect(auditAmendmentHistory(root)).toEqual({
			skipped: null,
			checked: 1,
			base: git(root, ['rev-parse', `${first}~1`]),
		});
		git(root, ['update-ref', 'refs/remotes/origin/main', first]);
		const { amendments: _removed, ...stripped } = amended;
		writeRelease(root, stripped, CORRECTED_BODY);
		commit(root, 'record removed');
		expect(() => auditAmendmentHistory(root)).toThrow(
			new RegExp(
				`amendment records removed or rewritten relative to commit ${first}`,
			),
		);
	});

	test('is not diverted by a ref named like the remote branch', () => {
		// git resolves the short name origin/main to a tag first; the fully
		// qualified remote ref is what names the protected branch.
		const { root, base, first } = publishedThenAmended();
		git(root, ['update-ref', 'refs/remotes/origin/main', first]);
		git(root, ['tag', 'origin/main', base]);
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		const { amendments: _removed, ...stripped } = amended;
		writeRelease(root, stripped, CORRECTED_BODY);
		commit(root, 'record removed');
		expect(() => auditAmendmentHistory(root)).toThrow(
			new RegExp(
				`amendment records removed or rewritten relative to commit ${first}`,
			),
		);
	});

	test('fails closed when a revision cannot be listed', () => {
		const { root, base } = publishedThenAmended();
		const gitText = (args: string[], cwd: string) => git(cwd, args);
		const failing = (args: string[], cwd: string) => {
			if (args[0] === 'ls-tree' && args[2] === base)
				throw new Error('timed out');
			return gitText(args, cwd);
		};
		expect(() => auditAmendmentHistory(root, { gitText: failing })).toThrow(
			/could not list the manifests of/,
		);
	});

	test('skips a genuinely shallow clone', () => {
		const { root } = publishedThenAmended();
		const clone = path.join(newRoot(), 'clone');
		git(root, [
			'clone',
			'-q',
			'--depth',
			'1',
			'--no-local',
			pathToFileURL(root).href,
			clone,
		]);
		expect(git(clone, ['rev-parse', '--is-shallow-repository'])).toBe('true');
		expect(auditAmendmentHistory(clone)).toEqual({
			skipped: 'HEAD has no parent commit in this checkout',
			checked: 0,
		});
	});

	test('a nested file of the same name is not a manifest', () => {
		// The retention audit reads the entries directly inside the directory;
		// the listing must see the same entries and no others.
		const root = repository();
		writeRelease(root, publishedManifest(), ORIGINAL_BODY);
		commit(root, 'published');
		const before = git(root, ['rev-parse', 'HEAD']);
		mkdirSync(path.join(root, 'docs/releases/manifests/zz'), {
			recursive: true,
		});
		copyFileSync(
			path.join(root, 'docs/releases/manifests/v1.2.3.json'),
			path.join(root, 'docs/releases/manifests/zz/v1.2.3.json'),
		);
		commit(root, 'a nested lookalike');
		const nested = git(root, ['rev-parse', 'HEAD']);
		writeRelease(
			root,
			buildAmendedReleaseManifest(publishedManifest(), amendment()),
			CORRECTED_BODY,
		);
		const first = commit(root, 'amended');
		expect(auditAmendmentHistory(root)).toEqual({
			skipped: null,
			checked: 1,
			base: nested,
		});
		expect(before).not.toBe(nested);
		git(root, ['update-ref', 'refs/remotes/origin/main', first]);
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		const { amendments: _removed, ...stripped } = amended;
		writeRelease(root, stripped, CORRECTED_BODY);
		commit(root, 'record removed');
		expect(() => auditAmendmentHistory(root)).toThrow(
			new RegExp(
				`amendment records removed or rewritten relative to commit ${first}`,
			),
		);
	});

	test('a failed read of a listed manifest is an error, not an absence', () => {
		const { root, base } = publishedThenAmended();
		const failing = (spec: string, cwd: string) =>
			spec.startsWith(`${base}:docs/releases/manifests/`)
				? null
				: gitBlob(spec, cwd);
		expect(() => auditAmendmentHistory(root, { gitBlob: failing })).toThrow(
			/could not read docs\/releases\/manifests\/v1\.2\.3\.json at/,
		);
	});

	test('a failed lookup of main or of the merge-base is an error', () => {
		const { root, first } = publishedThenAmended();
		git(root, ['update-ref', 'refs/remotes/origin/main', first]);
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		const { amendments: _removed, ...stripped } = amended;
		writeRelease(root, stripped, CORRECTED_BODY);
		commit(root, 'record removed');
		// Without main to compare with, the first parent already lacks the
		// record; a silent fallback would pass this removal.
		const withoutMain = (args: string[], cwd: string) => {
			if (args[0] === 'for-each-ref') throw new Error('timed out');
			return gitText(args, cwd);
		};
		expect(() => auditAmendmentHistory(root, { gitText: withoutMain })).toThrow(
			/could not read refs\/remotes\/origin\/main/,
		);
		const withoutMergeBase = (args: string[], cwd: string) => {
			if (args[0] === 'merge-base') throw new Error('timed out');
			return gitText(args, cwd);
		};
		expect(() =>
			auditAmendmentHistory(root, { gitText: withoutMergeBase }),
		).toThrow(/could not find the merge-base with refs\/remotes\/origin\/main/);
	});

	test('refuses an ambiguous merge-base instead of choosing one', () => {
		// Two lines that each merged the other's earlier state have two best
		// common ancestors; either could be picked, so neither is.
		const root = repository();
		git(root, ['commit', '-q', '--allow-empty', '-m', 'root']);
		const rootCommit = git(root, ['rev-parse', 'HEAD']);
		git(root, ['checkout', '-q', '-b', 'y', rootCommit]);
		git(root, ['commit', '-q', '--allow-empty', '-m', 'y1']);
		const y1 = git(root, ['rev-parse', 'HEAD']);
		git(root, ['checkout', '-q', '-b', 'x', rootCommit]);
		git(root, ['commit', '-q', '--allow-empty', '-m', 'x1']);
		const x1 = git(root, ['rev-parse', 'HEAD']);
		git(root, ['checkout', '-q', 'y']);
		git(root, ['merge', '-q', '--no-ff', x1, '-m', 'y merges x1']);
		git(root, ['checkout', '-q', 'x']);
		git(root, ['merge', '-q', '--no-ff', y1, '-m', 'x merges y1']);
		git(root, ['update-ref', 'refs/remotes/origin/main', 'y']);
		expect(
			git(root, [
				'merge-base',
				'--all',
				'HEAD',
				'refs/remotes/origin/main',
			]).split('\n'),
		).toHaveLength(2);
		expect(() => auditAmendmentHistory(root)).toThrow(
			/ambiguous merge-base with refs\/remotes\/origin\/main/,
		);
	});

	test('refuses a sibling whose name ends in a space, listed last', () => {
		// Linux git tracks that name and prints it unquoted; a Windows checkout
		// cannot hold it, so the listing is injected in the NUL-terminated form
		// the script reads.
		const { root } = publishedThenAmended();
		const padded = (args: string[], cwd: string) =>
			args[0] === 'ls-tree'
				? `${gitText(args, cwd)}100644 blob ${'a'.repeat(40)}\tdocs/releases/manifests/v1.2.3.json \0`
				: gitText(args, cwd);
		expect(() => auditAmendmentHistory(root, { gitText: padded })).toThrow(
			/unreadable manifest listing/,
		);
		// A quoted name is refused for the same reason.
		const quoted = (args: string[], cwd: string) =>
			args[0] === 'ls-tree'
				? `${gitText(args, cwd)}100644 blob ${'a'.repeat(40)}\t"docs/releases/manifests/v1.2.3.json\0`
				: gitText(args, cwd);
		expect(() => auditAmendmentHistory(root, { gitText: quoted })).toThrow(
			/unreadable manifest listing/,
		);
	});

	test('requires the protected branch where CI runs', () => {
		const { root, base } = publishedThenAmended();
		expect(() => auditAmendmentHistory(root, { requireMain: true })).toThrow(
			/refs\/remotes\/origin\/main was not found in this checkout/,
		);
		git(root, ['update-ref', 'refs/remotes/origin/main', base]);
		expect(() =>
			auditAmendmentHistory(root, { requireMain: true }),
		).not.toThrow();
		// A protected branch that already contains the candidate gives no base
		// for an admission event: refused, not compared with the first parent.
		git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
		savedEvent = process.env.GITHUB_EVENT_NAME;
		process.env.GITHUB_EVENT_NAME = 'pull_request';
		try {
			expect(() => auditAmendmentHistory(root, { requireMain: true })).toThrow(
				/already contains HEAD/,
			);
			process.env.GITHUB_EVENT_NAME = 'push';
			expect(() =>
				auditAmendmentHistory(root, { requireMain: true }),
			).not.toThrow();
		} finally {
			restoreEvent();
		}
	});

	test('a longer ref the pattern catches is not the protected branch', () => {
		const { root, base, first } = publishedThenAmended();
		git(root, ['update-ref', 'refs/remotes/origin/main/extra', base]);
		git(root, ['tag', 'refs/remotes/origin/main', base]);
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		const { amendments: _removed, ...stripped } = amended;
		writeRelease(root, stripped, CORRECTED_BODY);
		commit(root, 'record removed');
		expect(() => auditAmendmentHistory(root)).toThrow(
			new RegExp(
				`amendment records removed or rewritten relative to commit ${first}`,
			),
		);
	});

	test.skipIf(process.platform !== 'win32')(
		'refuses a manifests directory spelled with another case',
		() => {
			// The filesystem finds docs/releases/Manifests; git lists none under
			// the literal name, so the two audits would see different manifests.
			const root = repository();
			writeRelease(root, publishedManifest(), ORIGINAL_BODY);
			commit(root, 'published');
			const canonical = path.join(root, 'docs/releases/manifests');
			const aliased = path.join(root, 'docs/releases/Manifests');
			renameSync(canonical, aliased);
			writeRelease(
				root,
				buildAmendedReleaseManifest(publishedManifest(), amendment()),
				CORRECTED_BODY,
			);
			commit(root, 'amended, directory respelled');
			expect(existsSync(aliased)).toBe(true);
			expect(() => auditFragmentRetention(root)).toThrow(
				/not spelled exactly docs\/releases\/manifests/,
			);
			// An ancestor spelled with another case is the same divergence.
			const ancestor = repository();
			writeRelease(ancestor, publishedManifest(), ORIGINAL_BODY);
			commit(ancestor, 'published');
			renameSync(
				path.join(ancestor, 'docs/releases'),
				path.join(ancestor, 'docs/Releases'),
			);
			writeRelease(
				ancestor,
				buildAmendedReleaseManifest(publishedManifest(), amendment()),
				CORRECTED_BODY,
			);
			commit(ancestor, 'amended, ancestor respelled');
			expect(() => auditFragmentRetention(ancestor)).toThrow(
				/not spelled exactly docs\/releases\/manifests/,
			);
			// The body file itself must carry its exact committed name.
			const body = repository();
			writeRelease(body, publishedManifest(), ORIGINAL_BODY);
			commit(body, 'published');
			writeRelease(
				body,
				buildAmendedReleaseManifest(publishedManifest(), amendment()),
				CORRECTED_BODY,
			);
			renameSync(
				path.join(body, 'docs/releases/v1.2.3.md'),
				path.join(body, 'docs/releases/V1.2.3.MD'),
			);
			commit(body, 'amended, body respelled');
			expect(() => auditFragmentRetention(body)).toThrow(
				/not spelled exactly docs\/releases\/v1\.2\.3\.md/,
			);
		},
	);

	test('falls back to the first parent when the exact ref is missing, whatever tags say', () => {
		const { root, base } = publishedThenAmended();
		git(root, ['tag', 'refs/remotes/origin/main', base]);
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		const { amendments: _removed, ...stripped } = amended;
		writeRelease(root, stripped, CORRECTED_BODY);
		commit(root, 'record removed');
		expect(() => auditAmendmentHistory(root)).toThrow(
			/amendment records removed or rewritten relative to commit/,
		);
	});
});
