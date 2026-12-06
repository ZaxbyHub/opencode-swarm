/**
 * Release-body amendment records in the retention audit (issue #3966).
 *
 * The retention audit is the only provenance check that runs on every pull
 * request, and it cannot reach the cleanup modes (they require the checkout
 * to be the tag's own commit). So this is where an amended release is
 * accepted: while its history copy still hashes to the amended body and its
 * manifest is the one file named after its tag. Real filesystem fixtures, no
 * mocks; the last test runs the documented local command as a subprocess.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	auditFragmentRetention,
	buildAmendedReleaseManifest,
	reconcileTaggedRelease,
	validateReleaseAmendments,
} from '../../../scripts/release-notes-fragments.mjs';
import {
	amendment,
	CORRECTED_BODY,
	cleanupRoots,
	FRAGMENT,
	fixture,
	newRoot,
	ORIGINAL_BODY,
	publishedManifest,
	TAG_COMMIT,
	writeRelease,
} from './_release-amendments-helpers';

const AMENDMENT_LINE =
	'release amendment: 1 amended release manifest(s) match their history copy';

afterEach(cleanupRoots);

// The fixture's own CI policy: no Actions environment.
const fixtureEnv = { ...process.env };
delete fixtureEnv.GITHUB_ACTIONS;

describe('auditFragmentRetention with amended releases', () => {
	test('accepts an amended release whose history copy matches the record', () => {
		const result = auditFragmentRetention(fixture());
		expect(result.violation).toBe(false);
		expect(result.diagnostics).toContain(AMENDMENT_LINE);
	});

	test('fails closed once the history copy no longer matches', () => {
		const root = fixture();
		writeFileSync(
			path.join(root, 'docs/releases/v1.2.3.md'),
			CORRECTED_BODY.replace('corrected', 'edited without a record'),
		);
		expect(() => auditFragmentRetention(root)).toThrow(
			/amended release history does not match its manifest: docs\/releases\/v1\.2\.3\.md/,
		);
	});

	test('fails closed when the amended history copy is missing', () => {
		const root = fixture();
		unlinkSync(path.join(root, 'docs/releases/v1.2.3.md'));
		expect(() => auditFragmentRetention(root)).toThrow(
			/amended release history is missing: docs\/releases\/v1\.2\.3\.md/,
		);
	});

	test('fails closed on a malformed record before reading any history', () => {
		const root = fixture();
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		writeRelease(
			root,
			{ ...amended, amendments: [{ reason: 'r' }] },
			CORRECTED_BODY,
		);
		expect(() => auditFragmentRetention(root)).toThrow(
			/malformed release amendment record: v1\.2\.3\.json/,
		);
	});

	test('a record that disagrees with the published twin is refused', () => {
		// The chain is well formed and ends at releaseBodySha256, but that hash is
		// not the body in the history copy: the copy was edited alongside the record.
		const root = fixture(undefined, `${CORRECTED_BODY}\n`);
		expect(() => auditFragmentRetention(root)).toThrow(
			/amended release history does not match its manifest/,
		);
	});

	test('leaves unamended manifests on the shape-only audit', () => {
		// One historical copy (v7.188.3) does not hash to its manifest; the
		// check is scoped to amended releases so that history is not re-litigated.
		const root = fixture(
			publishedManifest(),
			ORIGINAL_BODY.replace('original', 'drifted'),
		);
		expect(auditFragmentRetention(root).violation).toBe(false);
	});

	test('binds an amended release to one manifest named after its tag', () => {
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		// A second file claiming the same tag: only v1.2.3.json may carry tag
		// v1.2.3, so this is refused however its own history copy reads — the
		// amended copy above, or an ordinary one that merely names the tag.
		const root = fixture();
		writeRelease(root, amended, CORRECTED_BODY, 'v9.9.9.json');
		expect(() => auditFragmentRetention(root)).toThrow(
			/release manifest is not named after its tag: v9\.9\.9\.json \(tag v1\.2\.3\)/,
		);
		const alias = fixture();
		writeRelease(alias, publishedManifest(), undefined, 'v9.9.9.json');
		expect(() => auditFragmentRetention(alias)).toThrow(
			/release manifest is not named after its tag: v9\.9\.9\.json \(tag v1\.2\.3\)/,
		);
		// The only amended manifest, under a name that is not its tag's.
		const misnamed = fixture();
		unlinkSync(path.join(misnamed, 'docs/releases/manifests/v1.2.3.json'));
		writeRelease(misnamed, amended, CORRECTED_BODY, 'v9.9.9.json');
		expect(() => auditFragmentRetention(misnamed)).toThrow(
			/release manifest is not named after its tag: v9\.9\.9\.json \(tag v1\.2\.3\)/,
		);
	});

	test('leaves manifests that name no tag alone', () => {
		// Shape-only records, as the bounds suite writes them, carry no tag and
		// are not held to the one-manifest-per-tag rule.
		const root = fixture();
		writeFileSync(
			path.join(root, 'docs/releases/manifests/shape-only.json'),
			JSON.stringify({ schemaVersion: 1, fragments: [] }),
		);
		expect(auditFragmentRetention(root).violation).toBe(false);
	});

	test('finds a prerelease history copy beside its prerelease manifest', () => {
		const prerelease = buildAmendedReleaseManifest(
			{ ...publishedManifest(), tag: 'v1.2.3-rc.1' },
			amendment(),
		);
		const root = newRoot();
		writeRelease(root, prerelease, CORRECTED_BODY, 'v1.2.3-rc.1.json');
		expect(auditFragmentRetention(root).violation).toBe(false);
		writeFileSync(
			path.join(root, 'docs/releases/v1.2.3-rc.1.md'),
			ORIGINAL_BODY,
		);
		expect(() => auditFragmentRetention(root)).toThrow(
			/amended release history does not match its manifest: docs\/releases\/v1\.2\.3-rc\.1\.md/,
		);
	});
});

describe('materialize, amend, audit', () => {
	test('a manifest from the real writer amends cleanly and passes the audit', async () => {
		const root = newRoot();
		mkdirSync(path.join(root, 'docs/releases/pending'), { recursive: true });
		const pending = path.join(root, 'docs/releases/pending/one.md');
		writeFileSync(pending, FRAGMENT);
		const reconciled = await reconcileTaggedRelease({
			repoRoot: root,
			tagName: 'v1.2.3',
			tagCommit: TAG_COMMIT,
			release: {
				tagName: 'v1.2.3',
				targetCommitish: TAG_COMMIT,
				body: ORIGINAL_BODY,
			},
			entries: [
				{
					prNumber: 7,
					order: 0,
					filePath: 'docs/releases/pending/one.md',
					content: FRAGMENT,
				},
			],
			dryRun: false,
		});
		expect(reconciled.deleted).toEqual(['docs/releases/pending/one.md']);
		expect(existsSync(pending)).toBe(false);
		const readText = (relativePath: string) =>
			readFileSync(path.join(root, relativePath), 'utf8');
		expect(readText(reconciled.historyPath)).toBe(ORIGINAL_BODY);
		const written = JSON.parse(readText('docs/releases/manifests/v1.2.3.json'));
		expect(written).toEqual(publishedManifest());
		expect(validateReleaseAmendments(written)).toEqual([]);
		expect('amendments' in written).toBe(false);
		expect(auditFragmentRetention(root).violation).toBe(false);

		// The correction: edit the history copy, rebuild the manifest from it.
		writeFileSync(path.join(root, reconciled.historyPath), CORRECTED_BODY);
		writeRelease(root, buildAmendedReleaseManifest(written, amendment()));
		const amended = JSON.parse(readText('docs/releases/manifests/v1.2.3.json'));
		expect(amended.fragments).toEqual(written.fragments);
		expect(amended.amendments[0].previousBodySha256).toBe(
			written.releaseBodySha256,
		);
		const result = auditFragmentRetention(root);
		expect(result.violation).toBe(false);
		expect(result.diagnostics.at(-1)).toBe(AMENDMENT_LINE);
	});
});

describe('the documented local command', () => {
	test('verify-retention exits 1 on a drifted amended release and 0 once it matches', () => {
		const root = newRoot('swarm-release-retention-cli-');
		// The script resolves its repository from its own location, so a copy
		// of it inside the fixture makes the fixture that repository. The
		// retention trend reads git history, so the fixture is a git repository.
		mkdirSync(path.join(root, 'scripts'), { recursive: true });
		copyFileSync(
			path.resolve(
				import.meta.dir,
				'../../../scripts/release-notes-fragments.mjs',
			),
			path.join(root, 'scripts/release-notes-fragments.mjs'),
		);
		const git = (args: string[]) =>
			execFileSync('git', args, {
				cwd: root,
				encoding: 'utf8',
				stdio: 'ignore',
				timeout: 20_000,
			});
		// Initial branch named: independent of the runner's git configuration.
		git(['init', '-q', '-b', 'master']);
		git(['config', 'user.email', 'test@example.invalid']);
		git(['config', 'user.name', 'Fixture']);
		git(['config', 'commit.gpgsign', 'false']);
		git(['config', 'core.autocrlf', 'false']);
		writeRelease(
			root,
			buildAmendedReleaseManifest(publishedManifest(), amendment()),
			CORRECTED_BODY,
		);
		git(['add', '-A']);
		git(['commit', '-qm', 'fixture']);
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
		expect(good.stderr).toBe('');
		expect(good.status).toBe(0);
		// Diagnostics are logged ahead of the JSON report, both on stdout.
		expect(good.stdout).toContain(AMENDMENT_LINE);
		expect(
			JSON.parse(good.stdout.slice(good.stdout.indexOf('{'))).violation,
		).toBe(false);

		writeFileSync(path.join(root, 'docs/releases/v1.2.3.md'), ORIGINAL_BODY);
		const bad = run();
		expect(bad.status).toBe(1);
		expect(bad.stderr).toContain(
			'amended release history does not match its manifest: docs/releases/v1.2.3.md',
		);
	});
});
