/**
 * Shared fixtures for the release-amendment suites (issue #3966): a consumed
 * release whose notes block is one fragment, the manifest its cleanup wrote,
 * and helpers that put a manifest and its history copy into a temporary
 * repository. Not a test file.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	auditAmendmentHistory as auditAmendmentHistoryScript,
	buildAmendedReleaseManifest,
	MARKER_END,
	MARKER_START,
	serializeReleaseManifest,
} from '../../../scripts/release-notes-fragments.mjs';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const NOTES = '- original';

/** The consumed fragment's bytes; the published block carries them trimmed. */
export const FRAGMENT = `${NOTES}\n`;

function releaseBody(notes: string) {
	return [
		'# Release',
		'',
		MARKER_START,
		notes,
		MARKER_END,
		'',
		'Generated changelog.',
	].join('\n');
}

export const ORIGINAL_BODY = releaseBody(NOTES);
export const CORRECTED_BODY = releaseBody(
	NOTES.replace('original', 'corrected'),
);
export const AMENDED_AT = '2026-12-01T06:00:00Z';
export const TAG_COMMIT = '0123456789abcdef0123456789abcdef01234567';

export function sha256(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A manifest as `reconcileTaggedRelease` writes it for a consumed release. */
export function publishedManifest(body = ORIGINAL_BODY) {
	return {
		schemaVersion: 1,
		tag: 'v1.2.3',
		tagCommit: TAG_COMMIT,
		targetCommitish: TAG_COMMIT,
		releaseBodySha256: sha256(body),
		fragments: [
			{
				prNumber: 7,
				order: 0,
				path: 'docs/releases/pending/one.md',
				sha256: sha256(FRAGMENT),
			},
		],
	};
}

export function amendment(body = CORRECTED_BODY) {
	return {
		reason: 'Removes a name the release notes should not carry',
		actor: 'zaxbysauce',
		amendedAt: AMENDED_AT,
		body,
	};
}

/** Write a manifest, and beside it its history copy when a body is given. */
export function writeRelease(
	root: string,
	manifest: unknown,
	body?: string,
	fileName = 'v1.2.3.json',
) {
	const manifests = path.join(root, 'docs/releases/manifests');
	mkdirSync(manifests, { recursive: true });
	writeFileSync(
		path.join(manifests, fileName),
		serializeReleaseManifest(manifest),
	);
	if (body !== undefined) {
		const historyName = `${fileName.slice(0, -'.json'.length)}.md`;
		writeFileSync(path.join(root, 'docs/releases', historyName), body);
	}
}

const roots: string[] = [];

export function newRoot(prefix = 'swarm-release-amendments-') {
	const root = canonicalMkdtemp(prefix);
	roots.push(root);
	return root;
}

/** A temporary repository holding one amended release in a consistent state. */
export function fixture(
	manifest = buildAmendedReleaseManifest(publishedManifest(), amendment()),
	body = CORRECTED_BODY,
	fileName = 'v1.2.3.json',
) {
	const root = newRoot();
	writeRelease(root, manifest, body, fileName);
	return root;
}

export function cleanupRoots() {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
}

/** Run one git command in a fixture repository and return its trimmed output. */
export function gitIn(root: string, args: string[]) {
	return execFileSync('git', args, {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 30_000,
	}).trim();
}

/** Stage everything and commit; returns the commit's hash. */
export function commitAll(root: string, message: string) {
	gitIn(root, ['add', '-A']);
	gitIn(root, ['commit', '-qm', message]);
	return gitIn(root, ['rev-parse', 'HEAD']);
}

/** A fresh git repository configured for commits without signing. */
export function gitRepository() {
	const root = newRoot('swarm-release-history-');
	// The initial branch is named: a suite creates a branch called `main`, which
	// fails on a runner whose git already starts repositories on `main`.
	gitIn(root, ['init', '-q', '-b', 'master']);
	gitIn(root, ['config', 'user.email', 'test@example.invalid']);
	gitIn(root, ['config', 'user.name', 'Fixture']);
	gitIn(root, ['config', 'commit.gpgsign', 'false']);
	gitIn(root, ['config', 'core.autocrlf', 'false']);
	return root;
}

/** A published release committed first, then the first amendment on top. */
export function publishedThenAmended() {
	const root = gitRepository();
	writeRelease(root, publishedManifest(), ORIGINAL_BODY);
	const base = commitAll(root, 'published');
	writeRelease(
		root,
		buildAmendedReleaseManifest(publishedManifest(), amendment()),
		CORRECTED_BODY,
	);
	const first = commitAll(root, 'amended');
	return { root, base, first };
}

/**
 * The history comparison for a fixture repository. CI would otherwise require
 * the protected branch in every repository, these included; a fixture states
 * its own policy and opts out unless a test passes `requireMain` itself.
 */
export function auditAmendmentHistory(
	root: string,
	options: Record<string, unknown> = {},
) {
	return auditAmendmentHistoryScript(root, { requireMain: false, ...options });
}
