/** Acceptance coverage for issue #2490 / AC13. */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { checkReleaseClaim } from '../../helpers/release-claim-checks';
import { matchesRecallRelease } from '../../helpers/release-claim-reader';

const repositoryRoot = path.resolve(import.meta.dir, '../../..');
const documentation = ['docs/memory.md', 'docs/commands.md']
	.map((relativePath) =>
		readFileSync(path.join(repositoryRoot, relativePath), 'utf8'),
	)
	.join('\n')
	.toLowerCase();

describe('issue #2490 AC13 — evaluator documentation and release evidence', () => {
	test('documents the profiles and auditable measurement contract', () => {
		for (const profile of ['lexical', 'hybrid', 'hybrid+rerank']) {
			expect(
				documentation,
				`missing profile documentation: ${profile}`,
			).toContain(profile);
		}
		for (const term of [
			'manifest',
			'corpus',
			'version',
			'limitation',
			'degrad',
			'fallback',
			'precision',
			'recall',
			'latency',
			'cost',
			'resource',
		]) {
			expect(
				documentation,
				`missing evaluator documentation term: ${term}`,
			).toContain(term);
		}
		for (const contractAnchor of [
			'--profiles lexical,hybrid,hybrid+rerank',
			'returned_token_estimate',
			'linux/macos/windows gate ids',
			'no model downloads or network access',
			'bun run check:retrieval-quality',
		]) {
			expect(
				documentation,
				`missing evaluator contract anchor: ${contractAnchor}`,
			).toContain(contractAnchor);
		}
	});

	test('has release evidence naming both issues (pending or materialized)', () => {
		expect(matchesRecallRelease(repositoryRoot)).toBe(true);
	});
});

checkReleaseClaim(2490, matchesRecallRelease);
