/** Regression check for quarantined promotion after fresh revalidation (#3967). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ExternalSkillCandidate } from '../../../src/config/schema.js';
import { createExternalSkillStore } from '../../../src/services/external-skill-store.js';
import { _internals as validatorInternals } from '../../../src/services/external-skill-validator.js';
import { external_skill_promote } from '../../../src/tools/external-skill-promote.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const BODY = 'This is a safe skill body with no dangerous patterns.';
const FIXED_NOW = '2026-12-10T12:00:00.000Z';
const realValidatorClock = validatorInternals.getTimestamp;

type Tool = {
	execute: (args: unknown, ctx: { directory: string }) => Promise<string>;
};
type Result = { success: boolean; error?: string };

async function promote(
	directory: string,
	candidateId: string,
	slug: string,
): Promise<Result> {
	return JSON.parse(
		await (external_skill_promote as unknown as Tool).execute(
			{ candidate_id: candidateId, slug, approver: 'user' },
			{ directory },
		),
	) as Result;
}

async function seed(
	directory: string,
	fetchedAt = '2026-12-10T11:59:00.000Z',
): Promise<ExternalSkillCandidate> {
	return createExternalSkillStore(directory, { max_candidates: 500 }).add({
		source_url: 'https://example.com/skill.md',
		source_type: 'github',
		publisher: 'fixture-publisher',
		sha256: createHash('sha256').update(BODY).digest('hex'),
		fetched_at: fetchedAt,
		skill_name: 'fixture-skill',
		skill_body: BODY,
		risk_flags: [],
		evaluation_verdict: 'quarantined',
		evaluation_history: [],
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

async function exists(file: string): Promise<boolean> {
	try {
		await fs.access(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

describe('quarantined external skill promotion after revalidation (#3967)', () => {
	let directory = '';

	beforeEach(async () => {
		directory = canonicalMkdtemp('skill-quarantine-promote-3967-');
		validatorInternals.getTimestamp = () => FIXED_NOW;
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
		validatorInternals.getTimestamp = realValidatorClock;
		if (directory) await removeTreeWithRetry(directory);
		directory = '';
	});

	test('quarantined candidate passes fresh revalidation and can be promoted', async () => {
		const candidate = await seed(directory);
		const result = await promote(
			directory,
			candidate.id,
			'revalidated-quarantine',
		);
		const file = target(directory, 'revalidated-quarantine');
		const updated = await createExternalSkillStore(directory, {
			max_candidates: 500,
		}).get(candidate.id);

		expect(result.success, result.error).toBe(true);
		expect(await exists(file)).toBe(true);
		expect(updated?.evaluation_verdict).toBe('promoted');
		expect(updated?.evaluation_history.at(-1)?.verdict).toBe('promoted');
		expect(updated?.evaluation_history.at(-1)?.original_verdict).toBe(
			'quarantined',
		);
	});

	test('quarantined candidate that fails fresh revalidation is refused', async () => {
		// 200 days before the frozen clock exceeds ttl_days (90), so the fresh
		// evaluation quarantines the candidate again. The quarantined starting
		// verdict must not bypass that gate.
		const candidate = await seed(directory, '2026-05-24T12:00:00.000Z');
		const result = await promote(directory, candidate.id, 'stale-quarantine');
		const store = createExternalSkillStore(directory, { max_candidates: 500 });

		expect(result.success).toBe(false);
		expect(result.error).toContain('Re-validation failed');
		expect(await exists(target(directory, 'stale-quarantine'))).toBe(false);
		const after = await store.get(candidate.id);
		expect(after?.evaluation_verdict).toBe('quarantined');
		expect(after?.evaluation_history).toEqual(candidate.evaluation_history);
	});
});
