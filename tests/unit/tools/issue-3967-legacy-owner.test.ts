/** Regression checks for legacy external skill ownership on revoke (#3967). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ExternalSkillCandidate } from '../../../src/config/schema.js';
import { createExternalSkillStore } from '../../../src/services/external-skill-store.js';
import { external_skill_revoke } from '../../../src/tools/external-skill-revoke.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const BODY = 'This is a safe skill body with no dangerous patterns.';
const FIXED_NOW = '2026-09-06T12:00:00.000Z';

type Tool = {
	execute: (args: unknown, ctx: { directory: string }) => Promise<string>;
};
type Result = { success: boolean; error?: string };

async function call(args: unknown, directory: string): Promise<Result> {
	return JSON.parse(
		await (external_skill_revoke as unknown as Tool).execute(args, {
			directory,
		}),
	) as Result;
}

function target(directory: string, slug: string): string {
	return path.join(
		directory,
		'.opencode',
		'skills',
		'generated',
		slug,
		'SKILL.md',
	);
}

function artifact(candidateId: string): string {
	return [
		'---',
		'promoted_from: external-skill-candidate',
		'slug: legacy-owner-skill',
		`candidate_id: ${candidateId}`,
		'---',
		'',
		BODY,
	].join('\n');
}

async function seed(
	directory: string,
	verdict: 'promoted' | 'rejected',
): Promise<ExternalSkillCandidate> {
	return createExternalSkillStore(directory, { max_candidates: 500 }).add({
		source_url: 'https://example.com/skill.md',
		source_type: 'github',
		publisher: 'fixture-publisher',
		sha256: 'a'.repeat(64),
		fetched_at: '2026-09-06T11:59:00.000Z',
		skill_name: 'fixture-skill',
		skill_body: BODY,
		risk_flags: [],
		evaluation_verdict: verdict,
		evaluation_history: [
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason:
					'Promoted to .opencode/skills/generated/legacy-owner-skill/SKILL.md',
			},
		],
	});
}

async function exists(file: string): Promise<boolean> {
	try {
		await fs.access(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

describe('legacy external skill revoke ownership (#3967)', () => {
	let directory = '';

	beforeEach(async () => {
		directory = canonicalMkdtemp('skill-legacy-owner-3967-');
		await fs.mkdir(path.join(directory, '.opencode'), { recursive: true });
		await fs.writeFile(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({
				external_skills: {
					curation_enabled: true,
					max_candidates: 500,
					max_bytes_per_candidate: 1_048_576,
					eviction_policy: 'fifo',
					ttl_days: 90,
					evaluation_enabled: true,
					sources: [],
					max_candidates_per_discovery: 50,
					max_concurrent_fetches: 5,
					fetch_timeout_ms: 30_000,
				},
			}),
		);
	});

	afterEach(async () => {
		if (directory) await removeTreeWithRetry(directory);
		directory = '';
	});

	for (const verdict of ['promoted', 'rejected'] as const) {
		test(`legacy ${verdict} candidate requires matching artifact owner`, async () => {
			const file = target(directory, 'legacy-owner-skill');
			await fs.mkdir(path.dirname(file), { recursive: true });
			const candidate = await seed(directory, verdict);
			const store = createExternalSkillStore(directory, {
				max_candidates: 500,
			});
			const before = await store.get(candidate.id);

			await fs.writeFile(file, artifact('another-candidate-id'));
			const refused = await call(
				{ candidate_id: candidate.id, reason: 'operator requested removal' },
				directory,
			);
			expect(refused.success).toBe(false);
			expect(await fs.readFile(file, 'utf8')).toBe(
				artifact('another-candidate-id'),
			);
			expect(await store.get(candidate.id)).toEqual(before);

			await fs.writeFile(file, artifact(candidate.id));
			const removed = await call(
				{ candidate_id: candidate.id, reason: 'operator requested removal' },
				directory,
			);
			expect(removed.success, removed.error).toBe(true);
			expect(await exists(file)).toBe(false);
			expect((await store.get(candidate.id))?.evaluation_verdict).toBe(
				'revoked',
			);
		});
	}
});
