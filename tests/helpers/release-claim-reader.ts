import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
// @ts-expect-error JavaScript release tooling has no declaration file.
import {
	MARKER_END,
	MARKER_START,
	resolveArchivedClaim,
} from '../../scripts/release-notes-fragments.mjs';

const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const hash = (value: string) =>
	createHash('sha256').update(value, 'utf8').digest('hex');

function readBounded(file: string, cap: number): string | null {
	try {
		const stat = lstatSync(file);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > cap) return null;
		return readFileSync(file, 'utf8');
	} catch {
		return null;
	}
}

/**
 * Recover the original text of one fragment from a release archive. This undoes
 * only two changes of the publisher: neutralized literal markers and one removed
 * final newline. Any other change returns null: removed frontmatter, a BEL shown
 * as `^G`, more trimmed whitespace, or a rule between blank lines inside the
 * fragment. Only a text with the claimed hash is returned.
 */
export function recoverArchivedFragment(
	archive: string,
	sha256: string,
): string | null {
	const start = archive.indexOf(MARKER_START);
	const end = archive.indexOf(MARKER_END, start + MARKER_START.length);
	if (start < 0 || end <= start) return null;

	const parts = archive
		.slice(start + MARKER_START.length, end)
		.trim()
		.split('\n\n---\n\n');
	for (const part of parts) {
		const restored = part
			.replaceAll('<!-- custom-release-notes-start (literal) -->', MARKER_START)
			.replaceAll('<!-- custom-release-notes-end (literal) -->', MARKER_END);
		for (const raw of [part, part + '\n', restored, restored + '\n']) {
			if (hash(raw) === sha256) return raw;
		}
	}
	return null;
}

/** Pending bytes are authoritative; consumed notes require an exact manifest claim. */
export function readReleaseClaim(
	repoRoot: string,
	fileName: string,
	expectedTag?: string,
): string | null {
	if (
		typeof repoRoot !== 'string' ||
		typeof fileName !== 'string' ||
		fileName.includes('/') ||
		fileName.includes('\\') ||
		fileName === '.' ||
		fileName === '..'
	)
		return null;

	const pending = resolve(repoRoot, 'docs/releases/pending', fileName);
	const pendingText = readBounded(pending, MAX_ARCHIVE_BYTES);
	if (pendingText !== null) return pendingText;

	const relativePath = 'docs/releases/pending/' + fileName;
	let claim: { manifest: string; sha256: string } | null;
	try {
		claim = resolveArchivedClaim(repoRoot, relativePath);
	} catch {
		return null;
	}
	if (!claim || !/^[0-9a-f]{64}$/.test(claim.sha256)) return null;

	const manifestsRoot = resolve(repoRoot, 'docs/releases/manifests');
	const manifestPath = resolve(manifestsRoot, claim.manifest);
	const manifestRelative = relative(manifestsRoot, manifestPath);
	if (
		manifestRelative === '..' ||
		manifestRelative.startsWith('..' + sep) ||
		manifestRelative.includes(sep)
	)
		return null;
	const manifestText = readBounded(manifestPath, MAX_MANIFEST_BYTES);
	if (manifestText === null) return null;

	let manifest: {
		schemaVersion?: unknown;
		tag?: unknown;
		releaseBodySha256?: unknown;
		fragments?: Array<{ path?: unknown; sha256?: unknown }>;
	};
	try {
		manifest = JSON.parse(manifestText);
	} catch {
		return null;
	}
	if (
		manifest.schemaVersion !== 1 ||
		typeof manifest.tag !== 'string' ||
		(expectedTag !== undefined && manifest.tag !== expectedTag) ||
		!/^[0-9a-f]{64}$/.test(String(manifest.releaseBodySha256 ?? ''))
	)
		return null;
	const fragment = manifest.fragments?.find(
		(entry) => entry.path === relativePath && entry.sha256 === claim.sha256,
	);
	if (!fragment) return null;

	if (!/^[A-Za-z0-9._-]+$/.test(manifest.tag)) return null;
	const archivePath = resolve(repoRoot, 'docs/releases', manifest.tag + '.md');
	const archive = readBounded(archivePath, MAX_ARCHIVE_BYTES);
	if (archive === null || hash(archive) !== manifest.releaseBodySha256)
		return null;
	return recoverArchivedFragment(archive, claim.sha256);
}

export function matchesRmdirRelease(repoRoot: string, phrase: string): boolean {
	return (
		readReleaseClaim(
			repoRoot,
			'shell-write-scope-bare-rmdir.md',
			'v7.200.10',
		)?.includes(phrase) ?? false
	);
}

export function matchesMcpRelease(repoRoot: string): boolean {
	const text = readReleaseClaim(
		repoRoot,
		'2500-authorized-mcp-writes.md',
		'v7.178.0',
	);
	if (text === null) return false;
	return (
		text.includes('Explicitly authorized MCP knowledge writes') &&
		text.includes('IN_DOUBT')
	);
}

export function matchesRecallRelease(repoRoot: string): boolean {
	const text = readReleaseClaim(
		repoRoot,
		'issue-2489-2490-retrieval-quality.md',
		'v7.169.0',
	);
	if (text === null) return false;
	return /#?2489/.test(text) && /#?2490/.test(text);
}
