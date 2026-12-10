import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { safeRmRecursive } from './safe-test-dir';
import { canonicalMkdtemp } from './tmpdir';

const originals = {
	3475: {
		name: 'shell-write-scope-bare-rmdir.md',
		tag: 'v7.200.10',
		digest: '040af72ea22af323587e4042ab54e70187f42c9507c744d193e95d8df9b48da6',
	},
	2500: {
		name: '2500-authorized-mcp-writes.md',
		tag: 'v7.178.0',
		digest: '53c493ef22180ca17e3c1d350c2587f1335454ffdff0dab4b1bc69fdc42e70ad',
	},
	2490: {
		name: 'issue-2489-2490-retrieval-quality.md',
		tag: 'v7.169.0',
		digest: 'c146b4bf98907ed0ddd1c4932f60368a29d0eb825d0ce226df32e71cc01f5e18',
	},
} as const;

const repo = resolve(import.meta.dir, '../../docs/releases');
const decoy = '2899-release-archive-backfill-b1.md';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const start = '<!-- custom-release-notes:start -->';
const end = '<!-- custom-release-notes:end -->';

function publish(
	root: string,
	tag: string,
	name: string,
	text: string,
	digest = hash(text),
) {
	const body = start + '\n' + text.trim() + '\n' + end + '\n';
	writeFileSync(join(root, 'docs/releases', tag + '.md'), body);
	writeFileSync(
		join(root, 'docs/releases/manifests', tag + '.json'),
		JSON.stringify({
			schemaVersion: 1,
			tag,
			tagCommit: 'a'.repeat(40),
			targetCommitish: 'main',
			releaseBodySha256: hash(body),
			fragments: [
				{
					prNumber: 1,
					order: 0,
					path: 'docs/releases/pending/' + name,
					sha256: digest,
				},
			],
		}),
	);
}

/** Run each original reader against intact evidence and one isolated fault at a time. */
export function checkReleaseClaim(
	id: keyof typeof originals,
	matches: (root: string) => boolean,
) {
	const { name, tag, digest } = originals[id];
	for (const scenario of [
		'claimed',
		'pending',
		'unrelated',
		'wrong-digest',
		'changed-archive-body',
		'wrong-tag',
		'stale-pending',
	] as const) {
		test('release claim #' + id + ' ' + scenario, () => {
			const root = canonicalMkdtemp('swarm-release-pin-');
			try {
				for (const dir of ['pending', 'manifests']) {
					mkdirSync(join(root, 'docs/releases', dir), { recursive: true });
				}

				// The published sections for these three exact historical fragments each
				// reconstruct their recorded raw bytes with one terminal LF.
				const archive = readFileSync(
					join(repo, tag + '.md'),
					'utf8',
				).replaceAll('\r\n', '\n');
				const section = archive
					.slice(archive.indexOf(start) + start.length, archive.indexOf(end))
					.trim()
					.split('\n\n---\n\n')
					.map((s) => s + '\n')
					.find((s) => hash(s) === digest);
				if (!section)
					throw new Error(
						'missing recorded fragment in ' + tag + ': ' + digest,
					);

				const other = '# Separate release maintenance\n';
				publish(root, 'v99.1.0', decoy, section);
				if (id === 3475) publish(root, 'v7.200.5', name, other);
				if (id === 2490 && scenario === 'unrelated')
					writeFileSync(join(root, 'docs/releases/pending', decoy), section);
				switch (scenario) {
					case 'claimed':
						publish(root, tag, name, section);
						break;
					case 'pending':
						writeFileSync(join(root, 'docs/releases/pending', name), section);
						break;
					case 'unrelated':
						publish(root, tag, name, other);
						break;
					case 'wrong-digest':
						publish(root, tag, name, section, hash(other));
						break;
					case 'changed-archive-body':
						publish(root, tag, name, section);
						appendFileSync(join(root, 'docs/releases', tag + '.md'), other);
						break;
					case 'wrong-tag':
						publish(root, 'v99.2.0', name, section);
						break;
					case 'stale-pending':
						publish(root, tag, name, section);
						writeFileSync(join(root, 'docs/releases/pending', name), other);
						break;
				}
				expect(matches(root), 'release claim #' + id + ' ' + scenario).toBe(
					scenario === 'claimed' || scenario === 'pending',
				);
			} finally {
				safeRmRecursive(root);
			}
		});
	}
}
