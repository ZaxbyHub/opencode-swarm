/** Direct tool and store guards found during PR #4138 review. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ExternalSkillsConfig } from '../../../src/config/schema.js';
import {
	CandidatePromotionHistoryError,
	createExternalSkillStore,
} from '../../../src/services/external-skill-store.js';
import {
	_internals as deleteInternals,
	external_skill_delete,
} from '../../../src/tools/external-skill-delete.js';
import {
	external_skill_reject,
	_internals as rejectInternals,
} from '../../../src/tools/external-skill-reject.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

type Tool = {
	execute: (args: unknown, ctx: { directory: string }) => Promise<string>;
};
type ToolResult = { success: boolean; error?: string };

const activeConfig = {
	curation_enabled: true,
	max_candidates: 1,
	max_bytes_per_candidate: 1_048_576,
	eviction_policy: 'fifo',
	ttl_days: 90,
	evaluation_enabled: true,
	sources: [],
	max_candidates_per_discovery: 50,
	max_concurrent_fetches: 5,
	fetch_timeout_ms: 30_000,
} as ExternalSkillsConfig;

const realDeleteConfig = deleteInternals.loadConfig;
const realRejectConfig = rejectInternals.loadConfig;
let directory = '';

async function call(tool: unknown, args: unknown): Promise<ToolResult> {
	return JSON.parse(
		await (tool as Tool).execute(args, { directory }),
	) as ToolResult;
}

async function seed(
	store: ReturnType<typeof createExternalSkillStore>,
	verdict: 'pending' | 'revoked' | 'rejected',
	evaluation_history: Array<{
		verdict: string;
		timestamp: string;
		actor: string;
		reason?: string;
	}>,
) {
	return store.add({
		source_url: 'https://example.com/skill.md',
		source_type: 'github',
		publisher: 'review-test',
		sha256: 'a'.repeat(64),
		fetched_at: '2026-12-10T12:00:00.000Z',
		skill_name: 'review-test',
		skill_body: 'A harmless skill body.',
		risk_flags: [],
		evaluation_verdict: verdict,
		evaluation_history,
	});
}

describe('issue #3967 review guards', () => {
	beforeEach(() => {
		directory = canonicalMkdtemp('issue-3967-review-guards-');
		deleteInternals.loadConfig = () => activeConfig;
		rejectInternals.loadConfig = () => activeConfig;
	});

	afterEach(() => {
		deleteInternals.loadConfig = realDeleteConfig;
		rejectInternals.loadConfig = realRejectConfig;
		if (directory) removeTreeWithRetry(directory);
		directory = '';
	});

	test('delete tool maps promotion history to a revoke-first refusal', async () => {
		const store = createExternalSkillStore(directory, { max_candidates: 1 });
		const candidate = await seed(store, 'rejected', [
			{
				verdict: 'promoted',
				timestamp: '2026-12-10T12:00:00.000Z',
				actor: 'system',
			},
		]);

		const result = await call(external_skill_delete, {
			candidate_id: candidate.id,
		});

		expect(result.success).toBe(false);
		expect(result.error).toContain('Run external_skill_revoke');
		expect(result.error).toContain(
			`.swarm/skills/candidates/${candidate.id}.json`,
		);
		expect(result.error).toContain('.opencode/skills/generated/');
		expect(await store.get(candidate.id)).not.toBeNull();
	});

	test('reject refuses a revoked candidate without changing its audit state', async () => {
		const store = createExternalSkillStore(directory, { max_candidates: 1 });
		const candidate = await seed(store, 'revoked', [
			{
				verdict: 'revoked',
				timestamp: '2026-12-10T12:00:00.000Z',
				actor: 'system',
				reason: 'artifact removed',
			},
		]);

		const result = await call(external_skill_reject, {
			candidate_id: candidate.id,
			reason: 'late reject must not rewrite revoke',
		});

		expect(result.success).toBe(false);
		expect((await store.get(candidate.id))?.evaluation_verdict).toBe('revoked');
	});

	test('unknown history is retained during delete and FIFO eviction', async () => {
		const store = createExternalSkillStore(directory, { max_candidates: 1 });
		const candidate = await seed(store, 'rejected', []);
		const recordPath = path.join(
			directory,
			'.swarm',
			'skills',
			'candidates',
			`${candidate.id}.json`,
		);
		const raw = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<
			string,
			unknown
		>;
		raw.evaluation_history = null;
		await fs.writeFile(recordPath, JSON.stringify(raw));
		const overflowCandidate = await seed(store, 'rejected', []);

		expect(await store.list()).toHaveLength(2);

		await expect(store.delete(candidate.id)).rejects.toBeInstanceOf(
			CandidatePromotionHistoryError,
		);
		expect(await store.evictIfNeeded()).toBe(1);
		expect(await store.get(candidate.id)).not.toBeNull();
		expect(await store.get(overflowCandidate.id)).toBeNull();
		expect(await fs.access(recordPath).then(() => true)).toBe(true);
	});

	test('promoted record without history refuses deletion', async () => {
		const store = createExternalSkillStore(directory, { max_candidates: 1 });
		const candidate = await seed(store, 'rejected', []);
		const recordPath = path.join(
			directory,
			'.swarm',
			'skills',
			'candidates',
			`${candidate.id}.json`,
		);
		const raw = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<
			string,
			unknown
		>;
		raw.evaluation_verdict = 'promoted';
		raw.evaluation_history = [];
		await fs.writeFile(recordPath, JSON.stringify(raw));
		await expect(store.delete(candidate.id)).rejects.toBeInstanceOf(
			CandidatePromotionHistoryError,
		);
		expect((await store.get(candidate.id))?.evaluation_verdict).toBe(
			'promoted',
		);
		expect(await fs.access(recordPath).then(() => true)).toBe(true);
	});

	test('unparseable candidate JSON is retained during deletion', async () => {
		const store = createExternalSkillStore(directory, { max_candidates: 1 });
		const candidate = await seed(store, 'rejected', []);
		const recordPath = path.join(
			directory,
			'.swarm',
			'skills',
			'candidates',
			`${candidate.id}.json`,
		);
		await fs.writeFile(recordPath, '{');

		await expect(store.delete(candidate.id)).rejects.toThrow(
			'Candidate record is malformed and was kept',
		);
		expect(await fs.readFile(recordPath, 'utf8')).toBe('{');
	});

	test('junk history entries retain the candidate through delete and eviction', async () => {
		const store = createExternalSkillStore(directory, { max_candidates: 1 });
		const candidate = await seed(store, 'rejected', []);
		const recordPath = path.join(
			directory,
			'.swarm',
			'skills',
			'candidates',
			`${candidate.id}.json`,
		);
		const raw = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<
			string,
			unknown
		>;
		raw.evaluation_history = [null, 1];
		await fs.writeFile(recordPath, JSON.stringify(raw));
		const overflowCandidate = await seed(store, 'rejected', []);

		await expect(store.delete(candidate.id)).rejects.toBeInstanceOf(
			CandidatePromotionHistoryError,
		);
		expect(await store.evictIfNeeded()).toBe(1);
		expect(await store.get(candidate.id)).not.toBeNull();
		expect(await store.get(overflowCandidate.id)).toBeNull();
	});

	test('unknown history verdict retains the candidate through delete and eviction', async () => {
		const store = createExternalSkillStore(directory, { max_candidates: 1 });
		const candidate = await seed(store, 'rejected', []);
		const recordPath = path.join(
			directory,
			'.swarm',
			'skills',
			'candidates',
			`${candidate.id}.json`,
		);
		const raw = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<
			string,
			unknown
		>;
		raw.evaluation_history = [{ verdict: 'junk' }];
		await fs.writeFile(recordPath, JSON.stringify(raw));
		const overflowCandidate = await seed(store, 'rejected', []);

		await expect(store.delete(candidate.id)).rejects.toBeInstanceOf(
			CandidatePromotionHistoryError,
		);
		expect(await store.evictIfNeeded()).toBe(1);
		expect(await store.get(candidate.id)).not.toBeNull();
		expect(await store.get(overflowCandidate.id)).toBeNull();
	});
});
