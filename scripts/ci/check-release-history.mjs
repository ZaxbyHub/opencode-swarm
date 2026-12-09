#!/usr/bin/env node
// A conservative merge-group fast-path qualification. This file is read from
// the protected group base, never imported from the candidate checkout.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_BLOB_BYTES = 8 * 1024 * 1024;
const MAX_CHANGES = 2000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FRAGMENTS = 5000;
const OID = /^[0-9a-f]{40}$/;
const VERSION = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const DIGEST = /^[0-9a-f]{64}$/;

function fail(message) {
	throw new Error(message);
}

function git(args, maxBuffer = MAX_DIFF_BYTES) {
	const result = spawnSync('git', args, {
		cwd: process.cwd(),
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 5000,
		maxBuffer,
		windowsHide: true,
	});
	if (result.error || result.status !== 0) fail('git operation failed');
	return result.stdout;
}

function utf8(bytes) {
	return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function nulRecords(bytes) {
	if (bytes.length === 0 || bytes.at(-1) !== 0) fail('missing NUL framing');
	return utf8(bytes.subarray(0, -1)).split('\0');
}

function objectAt(tree, file, maxBytes) {
	// Match the entire literal tree-entry record, including its mode, so a
	// symlink, submodule, prefix match, or absent path cannot qualify.
	const records = nulRecords(git(['ls-tree', '-z', '--full-tree', tree, '--', file]));
	if (records.length !== 1) fail('path is absent or ambiguous');
	const match = /^(100644|100755) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(records[0]);
	if (!match || match[3] !== file) fail('path is not a regular file');
	const sizeText = utf8(git(['cat-file', '-s', match[2]], 256)).trim();
	if (!/^(0|[1-9]\d*)$/.test(sizeText) || Number(sizeText) > maxBytes) {
		fail('object exceeds size limit');
	}
	return git(['cat-file', 'blob', match[2]], maxBytes + 1);
}

function digest(bytes) {
	return createHash('sha256').update(bytes).digest('hex');
}

function qualify(base, head) {
	if (!OID.test(base) || !OID.test(head) || base === head) fail('invalid revision');
	git(['merge-base', '--is-ancestor', base, head]);
	const records = nulRecords(git(['diff', '--name-status', '--no-renames', '-z', base, head]));
	if (records.length % 2 !== 0 || records.length / 2 > MAX_CHANGES) fail('invalid diff');
	const archives = new Map();
	const manifests = new Map();
	const deleted = new Set();

	for (let i = 0; i < records.length; i += 2) {
		const [status, file] = records.slice(i, i + 2);
		const archive = /^docs\/releases\/(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.md$/.exec(file);
		const manifest = /^docs\/releases\/manifests\/(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.json$/.exec(file);
		if (status === 'A' && archive) {
			archives.set(archive[1], file);
		} else if (status === 'A' && manifest) {
			manifests.set(manifest[1], file);
		} else if (status === 'D' && /^docs\/releases\/pending\/[^/]+\.md$/.test(file)) {
			deleted.add(file);
		} else {
			fail('change is outside the release history contract');
		}
	}

	if (!archives.size || archives.size !== manifests.size || !deleted.size) {
		fail('incomplete release history');
	}
	const claimed = new Set();
	for (const [version, archive] of archives) {
		const manifestPath = manifests.get(version);
		if (!manifestPath || !VERSION.test(version)) fail('missing paired manifest');
		// This proves archive/manifest consistency; it does not independently
		// establish that the publisher's live release body had these bytes.
		const body = objectAt(head, archive, MAX_BLOB_BYTES);
		const bodyText = utf8(body);
		const data = JSON.parse(utf8(objectAt(head, manifestPath, MAX_MANIFEST_BYTES)));
		if (
			!data || data.schemaVersion !== 1 || data.tag !== version ||
			typeof data.tagCommit !== 'string' || !OID.test(data.tagCommit) ||
			typeof data.releaseBodySha256 !== 'string' || !DIGEST.test(data.releaseBodySha256) ||
			data.releaseBodySha256 !== digest(body) ||
			!Array.isArray(data.fragments) || data.fragments.length === 0 ||
			data.fragments.length > MAX_FRAGMENTS
		) fail('invalid release manifest');

		// Annotated and lightweight tags both resolve to their commit. A missing,
		// changed, non-commit, or unmerged tag cannot authorize the fast path.
		const tagCommit = utf8(git(['rev-parse', '--verify', 'refs/tags/' + version + '^{commit}'], 256)).trim();
		if (tagCommit !== data.tagCommit) fail('tag commit does not match');
		git(['merge-base', '--is-ancestor', tagCommit, base]);
		for (const fragment of data.fragments) {
			if (
				!fragment || typeof fragment.path !== 'string' ||
				typeof fragment.sha256 !== 'string' || !DIGEST.test(fragment.sha256) ||
				!deleted.has(fragment.path) || claimed.has(fragment.path)
			) fail('fragment claim is absent, repeated, or ambiguous');
			const bytes = objectAt(base, fragment.path, MAX_BLOB_BYTES);
			if (digest(bytes) !== fragment.sha256) fail('fragment digest mismatch');
			const taggedBytes = objectAt(tagCommit, fragment.path, MAX_BLOB_BYTES);
			if (!bytes.equals(taggedBytes)) fail('fragment differs from tagged tree');
			// Qualify only when the archived body still contains the exact raw
			// fragment prose. Rendered frontmatter and escaped markers can take
			// the ordinary full path until separately proven.
			const text = utf8(bytes).trimEnd();
			if (!text || !bodyText.includes(text)) fail('fragment absent from release body');
			claimed.add(fragment.path);
		}
	}
	if (claimed.size !== deleted.size) fail('unclaimed deletion');
}

try {
	if (process.argv.length !== 4) fail('expected base and head');
	qualify(process.argv[2], process.argv[3]);
} catch (error) {
	console.error('Release history qualification declined:', error.message);
	process.exitCode = 1;
}
