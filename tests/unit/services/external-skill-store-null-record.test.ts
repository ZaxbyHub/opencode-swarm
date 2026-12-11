import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createExternalSkillStore } from '../../../src/services/external-skill-store.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

describe('external skill store malformed records', () => {
	let directory = '';
	let store: ReturnType<typeof createExternalSkillStore>;

	beforeEach(() => {
		directory = canonicalMkdtemp('external-skill-null-record-');
		store = createExternalSkillStore(directory, { max_candidates: 5 });
	});

	afterEach(async () => {
		if (directory) await removeTreeWithRetry(directory);
		directory = '';
	});

	test('skips a parsed null record while listing valid candidates', async () => {
		const valid = await store.add({
			source_url: 'https://example.com/valid.md',
			source_type: 'github',
			publisher: 'example',
			sha256: 'a'.repeat(64),
			fetched_at: '2026-12-10T12:00:00.000Z',
			skill_body: '# Safe skill',
			risk_flags: [],
			evaluation_verdict: 'promoted',
			evaluation_history: [],
		});
		const candidatesPath = path.join(
			directory,
			'.swarm',
			'skills',
			'candidates',
		);
		await fs.writeFile(
			path.join(candidatesPath, '11111111-1111-4111-8111-111111111111.json'),
			'null',
		);

		const candidates = await store.list({ verdict: 'promoted' });

		expect(candidates.map((candidate) => candidate.id)).toEqual([valid.id]);
	});
});
