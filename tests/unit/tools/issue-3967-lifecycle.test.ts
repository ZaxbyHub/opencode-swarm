/** Regression checks for promoted external skill lifecycle recovery (#3967). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ExternalSkillCandidate } from '../../../src/config/schema.js';
import { computeArtifactDigest } from '../../../src/services/external-skill-identity.js';
import { createExternalSkillStore } from '../../../src/services/external-skill-store.js';
import { _internals as validatorInternals } from '../../../src/services/external-skill-validator.js';
import {
	external_skill_promote,
	_internals as promoteInternals,
} from '../../../src/tools/external-skill-promote.js';
import { external_skill_reject } from '../../../src/tools/external-skill-reject.js';
import { external_skill_revoke } from '../../../src/tools/external-skill-revoke.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const BODY = 'This is a safe skill body with no dangerous patterns.';
const FIXED_NOW = '2026-09-06T12:00:00.000Z';
const realWriteSkillFile = promoteInternals.writeSkillFile;
const realPromoteClock = promoteInternals.getTimestamp;
const realValidatorClock = validatorInternals.getTimestamp;

type Tool = {
	execute: (args: unknown, ctx: { directory: string }) => Promise<string>;
};
type Result = { success: boolean; error?: string; target_path?: string };

async function call(
	tool: unknown,
	args: unknown,
	directory: string,
): Promise<Result> {
	return JSON.parse(
		await (tool as Tool).execute(args, { directory }),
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

async function exists(file: string): Promise<boolean> {
	try {
		await fs.access(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

async function seed(
	directory: string,
	verdict: ExternalSkillCandidate['evaluation_verdict'],
	history: ExternalSkillCandidate['evaluation_history'] = [],
	fetchedAt = '2026-09-06T11:59:00.000Z',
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
		evaluation_verdict: verdict,
		evaluation_history: history,
	});
}

async function promote(
	directory: string,
	id: string,
	slug: string,
): Promise<Result> {
	return call(
		external_skill_promote,
		{ candidate_id: id, slug, approver: 'user' },
		directory,
	);
}

async function revoke(directory: string, id: string): Promise<Result> {
	return call(
		external_skill_revoke,
		{ candidate_id: id, reason: 'operator requested removal' },
		directory,
	);
}

describe('external skill lifecycle recovery (#3967)', () => {
	let directory = '';

	beforeEach(async () => {
		directory = canonicalMkdtemp('skill-lifecycle-3967-');
		await fs.mkdir(path.join(directory, '.opencode'), { recursive: true });
		await fs.writeFile(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({
				external_skills: {
					curation_enabled: true,
					max_candidates: 500,
					max_bytes_per_candidate: 1048576,
					eviction_policy: 'fifo',
					ttl_days: 90,
					evaluation_enabled: true,
					sources: [],
					max_candidates_per_discovery: 50,
					max_concurrent_fetches: 5,
					fetch_timeout_ms: 30000,
				},
			}),
		);
		promoteInternals.getTimestamp = () => FIXED_NOW;
		validatorInternals.getTimestamp = () => FIXED_NOW;
	});

	afterEach(() => {
		promoteInternals.writeSkillFile = realWriteSkillFile;
		promoteInternals.getTimestamp = realPromoteClock;
		validatorInternals.getTimestamp = realValidatorClock;
		if (directory) removeTreeWithRetry(directory);
		directory = '';
	});

	test('a pending candidate can still be rejected with an audit reason', async () => {
		const candidate = await seed(directory, 'pending');
		const response = await call(
			external_skill_reject,
			{ candidate_id: candidate.id, reason: 'operator decision' },
			directory,
		);
		expect(response.success).toBe(true);
		const updated = await createExternalSkillStore(directory, {
			max_candidates: 500,
		}).get(candidate.id);
		expect(updated?.evaluation_verdict).toBe('rejected');
		expect(updated?.evaluation_history.at(-1)?.reason).toBe(
			'operator decision',
		);
	});

	test('rejecting a promoted candidate leaves the record and file unchanged', async () => {
		const candidate = await seed(directory, 'passed');
		const promoted = await promote(directory, candidate.id, 'one-skill');
		expect(promoted.success, promoted.error).toBe(true);
		const file = target(directory, 'one-skill');
		const beforeBytes = await fs.readFile(file);
		const store = createExternalSkillStore(directory, { max_candidates: 500 });
		const beforeRecord = await store.get(candidate.id);
		const response = await call(
			external_skill_reject,
			{ candidate_id: candidate.id, reason: 'operator decision' },
			directory,
		);
		expect(response.success).toBe(false);
		expect(await store.get(candidate.id)).toEqual(beforeRecord);
		expect(await fs.readFile(file)).toEqual(beforeBytes);
	});

	test('an already rejected candidate has a path to remove its owned artifact', async () => {
		const file = target(directory, 'rejected-skill');
		const content = '# Previously promoted skill\n';
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, content);
		const candidate = await seed(directory, 'rejected', [
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason:
					'Promoted to .opencode/skills/generated/rejected-skill/SKILL.md',
				target_path: file,
				promoted_content_hash: computeArtifactDigest(content),
			},
		]);
		const response = await revoke(directory, candidate.id);
		expect(response.success, response.error).toBe(true);
		expect(await exists(file)).toBe(false);
	});

	test('a modified artifact for an already rejected candidate is retained', async () => {
		const file = target(directory, 'modified-skill');
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, '# Changed by user\n');
		const candidate = await seed(directory, 'rejected', [
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason:
					'Promoted to .opencode/skills/generated/modified-skill/SKILL.md',
				target_path: file,
				promoted_content_hash: computeArtifactDigest('# Approved\n'),
			},
		]);
		const store = createExternalSkillStore(directory, { max_candidates: 500 });
		const before = await store.get(candidate.id);
		const response = await revoke(directory, candidate.id);
		expect(response.success).toBe(false);
		expect(response.error).toContain('does not match the recorded');
		expect(await fs.readFile(file, 'utf8')).toBe('# Changed by user\n');
		expect(await store.get(candidate.id)).toEqual(before);
	});

	test('malformed promotion history refuses revocation before deleting any target', async () => {
		const validFile = target(directory, 'valid-history-skill');
		const malformedFile = target(directory, 'malformed-history-skill');
		await fs.mkdir(path.dirname(validFile), { recursive: true });
		await fs.mkdir(path.dirname(malformedFile), { recursive: true });
		const validContent = '# Valid\n';
		const malformedContent = '# Malformed\n';
		await fs.writeFile(validFile, validContent);
		await fs.writeFile(malformedFile, malformedContent);
		const candidate = await seed(directory, 'rejected', [
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason:
					'Promoted to .opencode/skills/generated/valid-history-skill/SKILL.md',
				target_path: validFile,
				promoted_content_hash: computeArtifactDigest(validContent),
			},
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason:
					'Promoted to .opencode/skills/generated/malformed-history-skill/SKILL.md',
				target_path: malformedFile,
				promoted_content_hash: 'not-a-digest',
			},
		]);
		const store = createExternalSkillStore(directory, { max_candidates: 500 });
		const before = await store.get(candidate.id);

		const response = await revoke(directory, candidate.id);
		expect(response.success).toBe(false);
		expect(await exists(validFile)).toBe(true);
		expect(await exists(malformedFile)).toBe(true);
		expect(await store.get(candidate.id)).toEqual(before);
	});

	test('a modified artifact among multiple promotion targets remains unrevoked and intact', async () => {
		const validFile = target(directory, 'multi-valid-skill');
		const modifiedFile = target(directory, 'multi-modified-skill');
		await fs.mkdir(path.dirname(validFile), { recursive: true });
		await fs.mkdir(path.dirname(modifiedFile), { recursive: true });
		const validContent = '# Valid\n';
		const approvedModifiedContent = '# Originally approved\n';
		const changedContent = '# Changed by user\n';
		await fs.writeFile(validFile, validContent);
		await fs.writeFile(modifiedFile, changedContent);
		const candidate = await seed(directory, 'rejected', [
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason:
					'Promoted to .opencode/skills/generated/multi-valid-skill/SKILL.md',
				target_path: validFile,
				promoted_content_hash: computeArtifactDigest(validContent),
			},
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason:
					'Promoted to .opencode/skills/generated/multi-modified-skill/SKILL.md',
				target_path: modifiedFile,
				promoted_content_hash: computeArtifactDigest(approvedModifiedContent),
			},
		]);
		const store = createExternalSkillStore(directory, { max_candidates: 500 });
		const before = await store.get(candidate.id);

		const response = await revoke(directory, candidate.id);
		expect(response.success).toBe(false);
		expect(await exists(validFile)).toBe(true);
		expect(await fs.readFile(modifiedFile, 'utf8')).toBe(changedContent);
		expect((await store.get(candidate.id))?.evaluation_verdict).toBe(
			'rejected',
		);
		expect(await store.get(candidate.id)).toEqual(before);
	});

	test('a recorded promotion path outside the project is never removed', async () => {
		const outsideDir = path.join(
			path.dirname(directory),
			`${path.basename(directory)}-escape`,
		);
		const outsideFile = path.join(outsideDir, 'SKILL.md');
		await fs.mkdir(outsideDir, { recursive: true });
		await fs.writeFile(outsideFile, '# Approved\n');
		const candidate = await seed(directory, 'rejected', [
			{
				verdict: 'promoted',
				timestamp: FIXED_NOW,
				actor: 'user',
				reason: 'Promoted to an external path',
				target_path: outsideFile,
				promoted_content_hash: computeArtifactDigest('# Approved\n'),
			},
		]);
		const store = createExternalSkillStore(directory, { max_candidates: 500 });
		const before = await store.get(candidate.id);

		try {
			const response = await revoke(directory, candidate.id);
			expect(response.success).toBe(false);
			expect(await fs.readFile(outsideFile, 'utf8')).toBe('# Approved\n');
			expect(await store.get(candidate.id)).toEqual(before);
		} finally {
			await removeTreeWithRetry(outsideDir);
		}
	});

	test('reject racing promotion cannot leave an artifact on a rejected candidate', async () => {
		const candidate = await seed(directory, 'passed');
		let signalWriteStarted!: () => void;
		let releaseWrite!: () => void;
		const writeStarted = new Promise<void>((resolve) => {
			signalWriteStarted = resolve;
		});
		const writeGate = new Promise<void>((resolve) => {
			releaseWrite = resolve;
		});
		promoteInternals.writeSkillFile = async (filePath, content) => {
			await realWriteSkillFile(filePath, content);
			signalWriteStarted();
			await writeGate;
		};

		const promotion = promote(directory, candidate.id, 'reject-race-skill');
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const reachedWrite = await Promise.race([
				writeStarted.then(() => true),
				new Promise<boolean>((resolve) => {
					timer = setTimeout(() => resolve(false), 5_000);
				}),
			]);
			expect(reachedWrite).toBe(true);
			const rejection = await call(
				external_skill_reject,
				{
					candidate_id: candidate.id,
					reason: 'operator decision during promotion',
				},
				directory,
			);
			releaseWrite();
			const promoted = await promotion;
			expect(rejection.success).toBe(true);
			expect(promoted.success).toBe(false);
			expect(
				(
					await createExternalSkillStore(directory, {
						max_candidates: 500,
					}).get(candidate.id)
				)?.evaluation_verdict,
			).toBe('rejected');
			expect(await exists(target(directory, 'reject-race-skill'))).toBe(false);
		} finally {
			if (timer) clearTimeout(timer);
			releaseWrite();
			await promotion;
		}
	});

	test('rejected promotion history stays stored through delete and FIFO eviction until revoked', async () => {
		const file = target(directory, 'retained-skill');
		await fs.mkdir(path.dirname(file), { recursive: true });
		const content = '# Approved\n';
		await fs.writeFile(file, content);
		const retained = await seed(
			directory,
			'rejected',
			[
				{
					verdict: 'promoted',
					timestamp: FIXED_NOW,
					actor: 'user',
					reason:
						'Promoted to .opencode/skills/generated/retained-skill/SKILL.md',
					target_path: file,
					promoted_content_hash: computeArtifactDigest(content),
				},
			],
			'2026-09-06T11:58:00.000Z',
		);
		const fifoLoser = await seed(
			directory,
			'pending',
			[],
			'2026-09-06T11:59:00.000Z',
		);
		const store = createExternalSkillStore(directory, { max_candidates: 1 });

		await expect(store.delete(retained.id)).rejects.toThrow(
			'promoted skill history',
		);
		expect(await store.evictIfNeeded()).toBe(1);
		expect(await store.get(retained.id)).not.toBeNull();
		expect(await store.get(fifoLoser.id)).toBeNull();

		const response = await revoke(directory, retained.id);
		expect(response.success, response.error).toBe(true);
		expect(await exists(file)).toBe(false);
		expect(await store.delete(retained.id)).toBe(true);
		expect(await store.get(retained.id)).toBeNull();
	});

	test('overlapping promotions leave no successful artifact without a removal path', async () => {
		const candidate = await seed(directory, 'passed');
		let releaseFirst!: () => void;
		let firstReached!: () => void;
		let secondReached!: () => void;
		const firstEntered = new Promise<void>((resolve) => {
			firstReached = resolve;
		});
		const secondEntered = new Promise<void>((resolve) => {
			secondReached = resolve;
		});
		const firstMayWrite = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let writes = 0;
		promoteInternals.writeSkillFile = async (...args) => {
			writes += 1;
			if (writes === 1) {
				firstReached();
				await firstMayWrite;
			} else {
				secondReached();
			}
			return realWriteSkillFile(...args);
		};
		const first = promote(directory, candidate.id, 'first-skill');
		const initial = await Promise.race([
			firstEntered.then(() => ({ reachedWrite: true as const })),
			first.then((result) => ({ reachedWrite: false as const, result })),
		]);
		if (!initial.reachedWrite) {
			throw new Error(
				`First promotion failed before the write: ${initial.result.error ?? 'unknown error'}`,
			);
		}
		const second = promote(directory, candidate.id, 'second-skill');
		// A corrected implementation may serialize or refuse the second promotion.
		// Bound the wait for its write so such an implementation can progress.
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				secondEntered,
				second.then(() => undefined),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, 1000);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
			releaseFirst();
		}
		const results = await Promise.all([first, second]);
		expect(results.some((result) => result.success)).toBe(true);
		const files = [
			target(directory, 'first-skill'),
			target(directory, 'second-skill'),
		];
		for (let index = 0; index < results.length; index += 1) {
			if (results[index]?.success)
				expect(await exists(files[index]!)).toBe(true);
		}
		for (let attempt = 0; attempt < files.length; attempt += 1) {
			if (!(await Promise.all(files.map(exists))).some(Boolean)) break;
			const result = await revoke(directory, candidate.id);
			expect(result.success, result.error).toBe(true);
		}
		expect(await Promise.all(files.map(exists))).toEqual([false, false]);
	});
});
