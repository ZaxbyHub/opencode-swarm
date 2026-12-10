/** Revoke race and partial-removal regressions for external skills (#3967). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ExternalSkillCandidate } from '../../../src/config/schema.js';
import { computeArtifactDigest } from '../../../src/services/external-skill-identity.js';
import { createExternalSkillStore } from '../../../src/services/external-skill-store.js';
import {
	external_skill_revoke,
	_internals as revokeInternals,
} from '../../../src/tools/external-skill-revoke.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const BODY = 'This is a safe skill body with no dangerous patterns.';
const FIXED_NOW = '2026-12-10T12:00:00.000Z';
const realRetireSkillFile = revokeInternals.retireSkillFile;

type Tool = {
	execute: (args: unknown, ctx: { directory: string }) => Promise<string>;
};
type Result = {
	success: boolean;
	error?: string;
	skill_file_removed?: boolean;
	removed_count?: number;
	removed_paths?: string[];
};

async function call(candidateId: string, directory: string): Promise<Result> {
	return JSON.parse(
		await (external_skill_revoke as unknown as Tool).execute(
			{ candidate_id: candidateId, reason: 'operator requested removal' },
			{ directory },
		),
	) as Result;
}

async function seed(
	directory: string,
	history: ExternalSkillCandidate['evaluation_history'],
): Promise<ExternalSkillCandidate> {
	return createExternalSkillStore(directory, { max_candidates: 500 }).add({
		source_url: 'https://example.com/skill.md',
		source_type: 'github',
		publisher: 'fixture-publisher',
		sha256: createHash('sha256').update(BODY).digest('hex'),
		fetched_at: '2026-12-10T11:59:00.000Z',
		skill_name: 'fixture-skill',
		skill_body: BODY,
		risk_flags: [],
		evaluation_verdict: 'rejected',
		evaluation_history: history,
	});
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

function legacyArtifact(candidateId: string): string {
	return [
		'---',
		'promoted_from: external-skill-candidate',
		'slug: legacy-race-skill',
		`candidate_id: ${candidateId}`,
		'---',
		'',
		BODY,
	].join('\n');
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

describe('external skill revoke race recovery (#3967)', () => {
	let directory = '';

	beforeEach(async () => {
		directory = canonicalMkdtemp('skill-revoke-race-3967-');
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
		revokeInternals.retireSkillFile = realRetireSkillFile;
		if (directory) await removeTreeWithRetry(directory);
		directory = '';
	});

	test('partial multi-target removal reports removed paths and leaves record retryable', async () => {
		const firstFile = target(directory, 'first-skill');
		const secondFile = target(directory, 'second-skill');
		await fs.mkdir(path.dirname(firstFile), { recursive: true });
		await fs.mkdir(path.dirname(secondFile), { recursive: true });
		const firstContent = '# First approved skill\n';
		const secondContent = '# Second approved skill\n';
		await fs.writeFile(firstFile, firstContent);
		await fs.writeFile(secondFile, secondContent);
		const candidate = await seed(directory, [
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason: 'Promoted to .opencode/skills/generated/first-skill/SKILL.md',
				target_path: firstFile,
				promoted_content_hash: computeArtifactDigest(firstContent),
			},
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason: 'Promoted to .opencode/skills/generated/second-skill/SKILL.md',
				target_path: secondFile,
				promoted_content_hash: computeArtifactDigest(secondContent),
			},
		]);
		revokeInternals.retireSkillFile = async (filePath, options) => {
			if (filePath === firstFile) throw new Error('simulated unlink failure');
			return realRetireSkillFile(filePath, options);
		};

		const response = await call(candidate.id, directory);
		const stored = await createExternalSkillStore(directory, {
			max_candidates: 500,
		}).get(candidate.id);
		expect(response.success).toBe(false);
		expect(response.error).toContain('after removing 1 skill file');
		expect(response.skill_file_removed).toBe(true);
		expect(response.removed_count).toBe(1);
		expect(response.removed_paths).toEqual([secondFile]);
		expect(await fs.readFile(firstFile, 'utf8')).toBe(firstContent);
		expect(await exists(secondFile)).toBe(false);
		expect(stored?.evaluation_verdict).toBe('rejected');
		revokeInternals.retireSkillFile = realRetireSkillFile;
		const retry = await call(candidate.id, directory);
		expect(retry.success, retry.error).toBe(true);
		expect(await exists(firstFile)).toBe(false);
		expect(await exists(secondFile)).toBe(false);
		expect(
			(
				await createExternalSkillStore(directory, { max_candidates: 500 }).get(
					candidate.id,
				)
			)?.evaluation_verdict,
		).toBe('revoked');
	});

	test('legacy owner replacement between preflight and unlink is refused', async () => {
		const file = target(directory, 'legacy-race-skill');
		await fs.mkdir(path.dirname(file), { recursive: true });
		const candidate = await seed(directory, [
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason:
					'Promoted to .opencode/skills/generated/legacy-race-skill/SKILL.md',
			},
		]);
		const competitorArtifact = legacyArtifact('another-candidate-id');
		await fs.writeFile(file, legacyArtifact(candidate.id));
		const store = createExternalSkillStore(directory, { max_candidates: 500 });
		const before = await store.get(candidate.id);
		revokeInternals.retireSkillFile = async (filePath, options) => {
			await fs.writeFile(filePath, competitorArtifact);
			return realRetireSkillFile(filePath, options);
		};

		const response = await call(candidate.id, directory);
		expect(response.success).toBe(false);
		expect(response.error).toContain('does not identify candidate');
		expect(response.error).toContain('removing 0 skill file');
		expect(await fs.readFile(file, 'utf8')).toBe(competitorArtifact);
		expect(await store.get(candidate.id)).toEqual(before);
	});

	test('a concurrent revoke verdict is reported without an incorrect retry instruction', async () => {
		const file = target(directory, 'concurrent-revoke-skill');
		const content = '# Concurrent revoke skill\n';
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, content);
		const candidate = await seed(directory, [
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason:
					'Promoted to .opencode/skills/generated/concurrent-revoke-skill/SKILL.md',
				target_path: file,
				promoted_content_hash: computeArtifactDigest(content),
			},
		]);
		const store = createExternalSkillStore(directory, { max_candidates: 500 });
		revokeInternals.retireSkillFile = async (filePath, options) => {
			const removed = await realRetireSkillFile(filePath, options);
			await store.update(
				candidate.id,
				{ evaluation_verdict: 'revoked' },
				{ expectedVerdict: 'rejected' },
			);
			return removed;
		};

		const response = await call(candidate.id, directory);
		expect(response.success).toBe(false);
		expect(response.error).toContain("verdict changed to 'revoked'");
		expect(response.error).not.toContain('Re-run revoke');
		expect(response.skill_file_removed).toBe(true);
		expect(await exists(file)).toBe(false);
		expect((await store.get(candidate.id))?.evaluation_verdict).toBe('revoked');
	});
});
