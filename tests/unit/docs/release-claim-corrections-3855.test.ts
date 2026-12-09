import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
// @ts-expect-error JavaScript release tooling has no declaration file.
import {
	combineRenderedFragments,
	MARKER_END,
	MARKER_START,
	reconcileTaggedRelease,
	resolveArchivedClaim,
} from '../../../scripts/release-notes-fragments.mjs';
import { readProviderMessageError } from '../../../src/failures/provider-message-error';
import { TRANSIENT_STATUS_CODES } from '../../../src/utils/provider-error-classification';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const root = resolve(import.meta.dir, '../../..');
const provider =
	'docs/releases/pending/v7-192-3-provider-error-evidence-correction.md';
const checkout =
	'docs/releases/pending/v7-195-0-checkout-line-endings-correction.md';
const read = (file: string) => readFileSync(file, 'utf8');
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

function correction(dir: string, file: string): string | null {
	const pending = join(dir, file);
	if (existsSync(pending)) return read(pending);
	const claim = resolveArchivedClaim(dir, file);
	if (!claim) return null;
	const manifests = join(dir, 'docs/releases/manifests');
	const manifest = JSON.parse(read(join(manifests, claim.manifest)));
	const archive = read(
		join(dir, 'docs/releases', manifest.tag + '.md'),
	).replaceAll('\r\n', '\n');
	expect(digest(archive)).toBe(manifest.releaseBodySha256);
	const start = archive.indexOf(MARKER_START);
	const end = archive.indexOf(MARKER_END, start + MARKER_START.length);
	expect(start).toBeGreaterThanOrEqual(0);
	expect(end).toBeGreaterThan(start);
	const parts = archive
		.slice(start + MARKER_START.length, end)
		.trim()
		.split('\n\n---\n\n');
	for (const part of parts) {
		for (const raw of [part, part + '\n']) {
			if (digest(raw) === claim.sha256) return raw;
		}
	}
	return null;
}

test('AC8 capture runbook distinguishes local workflow hashes from the release fragment checks', () => {
	const doc = read(join(root, 'docs/ci/required-check-evidence-capture.md'));
	const evidence = JSON.parse(
		read(join(root, 'docs/ci/required-check-evidence.json')),
	);
	const paths = Object.keys(evidence.localWorkflowHashes).sort();
	expect(paths).toEqual(
		['ci.yml', 'drift-check.yml', 'pr-standards.yml'].map(
			(name) => '.github/workflows/' + name,
		),
	);
	const section =
		doc
			.split(/^## /m)
			.find(
				(part) =>
					part.includes('localWorkflowHashes') &&
					part.includes('release-and-publish.yml'),
			) ?? '';
	for (const file of paths)
		expect(section).toContain(file.split('/').at(-1) ?? file);
	expect(section).toMatch(
		/fragment[- ]path[\s\S]{0,80}parity|parity[\s\S]{0,80}fragment[- ]path/i,
	);
	expect(section).toMatch(
		/\bruntime\b|behavioral checks?|executable (?:checks?|tests?)/i,
	);
});

test('AC9 the linked v7.192.3 correction identifies output-limit metadata, callers and structured transient statuses', () => {
	const updated = correction(root, provider);
	const doc = updated ?? read(join(root, 'docs/releases/v7.192.3.md'));
	expect(doc).toMatch(/\]\([^)\n]*v7\.192\.3[^)\n]*\)/);
	expect(doc).toContain('info.error');
	expect(doc).toMatch(/finish[\s\S]{0,40}length/i);
	expect(doc).toContain(
		readProviderMessageError({ finish: 'length' })?.name ??
			'missing length error',
	);
	expect(doc).toMatch(/content-filter/i);
	expect(doc).toMatch(/Lean[\s-]+(?:Turbo[\s-]+)?lane/i);
	expect(doc).toMatch(/dispatch-lanes/);
	expect(doc).toMatch(/\basynchronous\b|\basync\b/i);
	expect(doc).toMatch(/\bblocking\b|\brunLane\b/i);
	const expected = [408, 429, 500, 502, 503, 504, 529];
	expect([...TRANSIENT_STATUS_CODES].sort()).toEqual(expected);
	const statusLists =
		doc.match(
			/\b[45]\d\d(?:[\x60\s,;/]+(?:(?:and|or)\s+)?[\x60]?[45]\d\d){2,}/g,
		) ?? [];
	expect(
		statusLists.some(
			(v) =>
				(v.match(/\d{3}/g) ?? []).map(Number).sort().join() === expected.join(),
		),
	).toBe(true);
	expect(updated).not.toBeNull();
});

test('AC11 the v7.195.0 checkout correction survives consumption under its own digest', async () => {
	const updated = correction(root, checkout);
	const oldErratum = join(
		root,
		'docs/releases/pending/3289-crlf-root-cause-erratum.md',
	);
	const doc =
		updated ??
		read(
			existsSync(oldErratum)
				? oldErratum
				: join(root, 'docs/releases/v7.195.0.md'),
		);
	expect(doc).toMatch(/^# [^\n]*v7\.195\.0/im);
	for (const term of [
		'.gitattributes',
		'cb49c455b',
		'748751413^',
		'748751413',
		'8b497e61f^',
		'core.autocrlf',
		'ci.yml',
		'drift-check.yml',
		'pr-standards.yml',
	]) {
		expect(doc).toContain(term);
	}
	expect(doc).toMatch(/UTF-8 BOM|UTF-8 byte.order mark/i);
	expect(doc).toMatch(/clone/i);
	expect(doc).toMatch(/CRLF/i);
	expect(doc).toMatch(/retain|remain|persist|preserv|leave|left|kept/i);
	expect(doc).toMatch(
		/0\s*[/,]\s*0\s*[/,]\s*227|ci\.yml.{0,25}\b0\b[\s\S]{0,100}drift-check\.yml.{0,25}\b0\b[\s\S]{0,100}pr-standards\.yml.{0,25}\b227\b/i,
	);
	expect(doc).toMatch(/clean[\s\S]{0,45}status|status[\s\S]{0,45}clean/i);
	expect(doc).not.toMatch(/(?:cannot|can.t) (?:be )?reconstruct/i);
	expect(updated).not.toBeNull();
	const frozen = read(join(root, 'docs/releases/v7.195.0.md')).replaceAll(
		'\r\n',
		'\n',
	);
	expect(digest(frozen)).toBe(
		'55ce22a9d3a8081f5bd5542a15614f0c775749b77da5b940a41dc93e8c92e767',
	);

	const temp = canonicalMkdtemp('swarm-3855-checkout-correction-');
	try {
		mkdirSync(join(temp, 'docs/releases/pending'), { recursive: true });
		writeFileSync(join(temp, checkout), doc);
		const entries = [{ prNumber: 1, filePath: checkout, content: doc }];
		const body =
			[MARKER_START, combineRenderedFragments(entries), MARKER_END].join('\n') +
			'\n';
		const tagName = 'v9.1.3';
		const result = await reconcileTaggedRelease({
			repoRoot: temp,
			tagName,
			tagCommit: 'a'.repeat(40),
			release: { tagName, targetCommitish: 'main', body },
			entries,
			dryRun: false,
		});
		expect(result.deleted).toEqual([checkout]);
		expect(existsSync(join(temp, checkout))).toBe(false);
		expect(resolveArchivedClaim(temp, checkout)).toEqual({
			manifest: tagName + '.json',
			sha256: digest(doc),
		});
		expect(correction(temp, checkout)).toBe(doc);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
