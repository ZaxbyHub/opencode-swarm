/**
 * Amendment history: the committed body, listing names, and the documented command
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

describe('auditAmendmentHistory: the committed body and listing names', () => {
	test('requires the committed body to hash to the record', () => {
		// The manifest says the amended body; the committed file holds other bytes.
		const { root, base } = publishedThenAmended();
		git(root, ['update-ref', 'refs/remotes/origin/main', base]);
		writeFileSync(path.join(root, 'docs/releases/v1.2.3.md'), ORIGINAL_BODY);
		commit(root, 'committed body replaced');
		expect(() => auditAmendmentHistory(root)).toThrow(
			/committed body is not the recorded amended body/,
		);
	});

	test('holds an unchanged manifest to its committed body', () => {
		// The manifest did not change since main; only the body did, and the
		// working tree was put back so the filesystem audit sees nothing.
		const { root, first } = publishedThenAmended();
		git(root, ['update-ref', 'refs/remotes/origin/main', first]);
		writeFileSync(path.join(root, 'docs/releases/v1.2.3.md'), ORIGINAL_BODY);
		commit(root, 'body replaced, manifest untouched');
		writeFileSync(path.join(root, 'docs/releases/v1.2.3.md'), CORRECTED_BODY);
		expect(() => auditFragmentRetention(root)).not.toThrow();
		expect(() => auditAmendmentHistory(root)).toThrow(
			/committed body is not the recorded amended body/,
		);
	});

	test('refuses a committed body that is not UTF-8 text', () => {
		// Built through the index; a checkout cannot hold these bytes as the
		// recorded body. The record names the raw bytes, which could never be
		// read back as the Release's text.
		const { root } = publishedThenAmended();
		const raw = Buffer.concat([
			Buffer.from(CORRECTED_BODY),
			Buffer.from([0xff]),
		]);
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		amended.releaseBodySha256 = sha256(raw.toString('latin1'));
		amended.amendments[0].bodySha256 = amended.releaseBodySha256;
		const bodyBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
			cwd: root,
			input: raw,
		})
			.toString('utf8')
			.trim();
		const manifestBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
			cwd: root,
			input: serializeReleaseManifest(amended),
		})
			.toString('utf8')
			.trim();
		git(root, [
			'update-index',
			'--add',
			'--cacheinfo',
			`100644,${bodyBlob},docs/releases/v1.2.3.md`,
		]);
		git(root, [
			'update-index',
			'--add',
			'--cacheinfo',
			`100644,${manifestBlob},docs/releases/manifests/v1.2.3.json`,
		]);
		git(root, ['commit', '-qm', 'a body that is not text']);
		expect(() => auditAmendmentHistory(root)).toThrow(
			/committed body is not the recorded amended body/,
		);
	});

	test('holds the committed manifest to its tag, not only the one on disk', () => {
		// The committed file carries another tag; the working tree is put back.
		const { root } = publishedThenAmended();
		const retagged = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		retagged.tag = 'v9.9.9';
		const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
			cwd: root,
			input: serializeReleaseManifest(retagged),
		})
			.toString('utf8')
			.trim();
		git(root, [
			'update-index',
			'--add',
			'--cacheinfo',
			`100644,${blob},docs/releases/manifests/v1.2.3.json`,
		]);
		git(root, ['commit', '-qm', 'committed under another tag']);
		expect(() => auditFragmentRetention(root)).not.toThrow();
		expect(() => auditAmendmentHistory(root)).toThrow(
			/release manifest is not named after its tag at HEAD: v1\.2\.3\.json/,
		);
	});

	test('refuses a release path spelled with another case beside the canonical one', () => {
		// Two index entries whose paths differ only in case: git holds both,
		// a case-insensitive checkout cannot. The committed tree is what counts.
		const { root } = publishedThenAmended();
		const manifestBlob = git(root, [
			'rev-parse',
			'HEAD:docs/releases/manifests/v1.2.3.json',
		]);
		for (const directory of ['Manifests', 'manifests']) {
			git(root, [
				'update-index',
				'--add',
				'--cacheinfo',
				`100644,${manifestBlob},docs/releases/${directory}/v1.2.3.json`,
			]);
		}
		git(root, ['commit', '-qm', 'a directory spelled with another case']);
		expect(() => auditAmendmentHistory(root)).toThrow(
			/release path is spelled with another case at HEAD: docs\/releases\/Manifests/,
		);
	});

	test('refuses a listing name that is not plain ASCII, and an unsupported entry', () => {
		const { root, base } = publishedThenAmended();
		const baseId = git(root, [
			'rev-parse',
			`${base}:docs/releases/manifests/v1.2.3.json`,
		]);
		const inject = (extra: string) => (args: string[], cwd: string) =>
			args[0] === 'ls-tree' && args[1] === '-z' && args[2] === 'HEAD'
				? `${gitText(args, cwd)}${extra}`
				: gitText(args, cwd);
		// Two raw names that differ only in bytes that are not UTF-8 decode
		// alike; neither may be read as a manifest name.
		expect(() =>
			auditAmendmentHistory(root, {
				gitText: inject(
					`100644 blob ${baseId}\tdocs/releases/manifests/v\u00ff.json\0`,
				),
			}),
		).toThrow(/unreadable manifest listing/);
		expect(() =>
			auditAmendmentHistory(root, {
				gitText: inject(
					`100644 commit ${baseId}\tdocs/releases/manifests/zz.json\0`,
				),
			}),
		).toThrow(/unreadable manifest listing: 100644 commit/);
	});

	test('refuses a sibling whose name holds a backslash', () => {
		// Windows git prints separators as backslashes, so a name holding one is
		// ambiguous there; it is refused rather than read as a plain name.
		const { root, base } = publishedThenAmended();
		const baseId = git(root, [
			'rev-parse',
			`${base}:docs/releases/manifests/v1.2.3.json`,
		]);
		const listed = (args: string[], cwd: string) =>
			args[0] === 'ls-tree' && args[1] === '-z' && args[2] === 'HEAD'
				? `${gitText(args, cwd)}100644 blob ${baseId}\tdocs/releases/manifests/zz\\v1.2.3.json\0`
				: gitText(args, cwd);
		expect(() => auditAmendmentHistory(root, { gitText: listed })).toThrow(
			/unreadable manifest listing/,
		);
	});
});

describe('the documented local command with history', () => {
	test('verify-retention reports the comparison and fails on a removed record', () => {
		// The script first, so that the amendment is the change being compared.
		const root = repository();
		mkdirSync(path.join(root, 'scripts'), { recursive: true });
		copyFileSync(
			path.resolve(
				import.meta.dir,
				'../../../scripts/release-notes-fragments.mjs',
			),
			path.join(root, 'scripts/release-notes-fragments.mjs'),
		);
		commit(root, 'script');
		writeRelease(root, publishedManifest(), ORIGINAL_BODY);
		commit(root, 'published');
		writeRelease(
			root,
			buildAmendedReleaseManifest(publishedManifest(), amendment()),
			CORRECTED_BODY,
		);
		commit(root, 'amended');
		const run = () =>
			spawnSync(
				process.execPath,
				[
					path.join(root, 'scripts/release-notes-fragments.mjs'),
					'verify-retention',
				],
				{
					cwd: root,
					encoding: 'utf8',
					env: fixtureEnv,
					timeout: 30_000,
					stdio: ['ignore', 'pipe', 'pipe'],
				},
			);

		const good = run();
		expect(good.status).toBe(0);
		expect(good.stdout).toContain(
			`release amendment history: 1 amended manifest(s) compared with commit ${git(root, ['rev-parse', 'HEAD~1'])}`,
		);

		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		const { amendments: _removed, ...stripped } = amended;
		writeRelease(root, stripped, CORRECTED_BODY);
		commit(root, 'record removed');
		const bad = run();
		expect(bad.status).toBe(1);
		expect(bad.stderr).toContain(
			'release amendment history: v1.2.3.json: amendment records removed or rewritten relative to commit',
		);
	});
});
