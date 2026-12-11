/** A stale promoted record must not strand a later owner's generated skill. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
	computeArtifactDigest,
	verifyPromotedExternalSkillSync,
} from '../../../src/services/external-skill-identity.js';
import { createExternalSkillStore } from '../../../src/services/external-skill-store.js';
import {
	external_skill_revoke,
	_internals as revokeInternals,
} from '../../../src/tools/external-skill-revoke.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const BODY = 'Safe skill body for replacement ownership.';
const NOW = '2026-12-10T12:00:00.000Z';
const SLUG = 'replaced-owner-skill';

type Tool = {
	execute: (args: unknown, ctx: { directory: string }) => Promise<string>;
};
type Result = {
	success: boolean;
	error?: string;
	foreign_owned_files_retained?: number;
	skill_file_removed?: boolean;
};

function target(directory: string, slug = SLUG): string {
	return path.join(
		directory,
		'.opencode',
		'skills',
		'generated',
		slug,
		'SKILL.md',
	);
}

function candidateRecordPath(directory: string, candidateId: string): string {
	return path.join(
		directory,
		'.swarm',
		'skills',
		'candidates',
		`${candidateId}.json`,
	);
}

function artifact(candidateId: string, body = BODY): string {
	return [
		'---',
		'promoted_from: external-skill-candidate',
		`slug: ${SLUG}`,
		`candidate_id: ${candidateId}`,
		'---',
		'',
		body,
	].join('\n');
}

async function call(directory: string, candidateId: string): Promise<Result> {
	return JSON.parse(
		await (external_skill_revoke as unknown as Tool).execute(
			{ candidate_id: candidateId, reason: 'operator requested removal' },
			{ directory },
		),
	) as Result;
}

async function seed(
	directory: string,
	label: string,
	identity: 'legacy' | 'structured' | 'target-only',
	promotedSlug = SLUG,
) {
	const store = createExternalSkillStore(directory, { max_candidates: 500 });
	const candidate = await store.add({
		source_url: `https://example.com/${label}.md`,
		source_type: 'github',
		publisher: 'fixture-publisher',
		sha256: 'a'.repeat(64),
		fetched_at: NOW,
		skill_name: label,
		skill_body: BODY,
		risk_flags: [],
		evaluation_verdict: 'passed',
		evaluation_history: [],
	});
	const promotion = {
		verdict: 'promoted' as const,
		timestamp: NOW,
		actor: 'user' as const,
		reason: `Promoted to .opencode/skills/generated/${promotedSlug}/SKILL.md`,
		...(identity === 'structured'
			? {
					target_path: target(directory, promotedSlug),
					promoted_content_hash: computeArtifactDigest(artifact(candidate.id)),
				}
			: identity === 'target-only'
				? { target_path: target(directory, promotedSlug) }
				: {}),
	};
	await store.update(
		candidate.id,
		{ evaluation_verdict: 'promoted', evaluation_history: [promotion] },
		{ expectedVerdict: 'passed' },
	);
	return candidate.id;
}

describe('stale external skill promotion owner recovery (#3967)', () => {
	let directory = '';
	const retireSkillFile = revokeInternals.retireSkillFile;

	beforeEach(async () => {
		directory = canonicalMkdtemp('skill-replacement-3967-');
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
		revokeInternals.retireSkillFile = retireSkillFile;
		if (directory) await removeTreeWithRetry(directory);
		directory = '';
	});

	for (const oldIdentity of ['structured', 'legacy', 'target-only'] as const) {
		test(`revokes a stale ${oldIdentity} owner without removing the new owner's file`, async () => {
			const oldId = await seed(directory, 'old', oldIdentity);
			const newId = await seed(directory, 'new', 'structured');
			const file = target(directory);
			const newBytes = artifact(newId);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, newBytes);
			const store = createExternalSkillStore(directory, {
				max_candidates: 500,
			});

			const result = await call(directory, oldId);
			expect(result.success).toBe(true);
			expect(result.skill_file_removed).toBe(false);
			expect(result.foreign_owned_files_retained).toBe(1);
			expect((await store.get(oldId))?.evaluation_verdict).toBe('revoked');
			expect((await store.get(oldId))?.evaluation_history.at(-1)?.reason).toBe(
				'Revoked: operator requested removal. Replacement owner skill file retained.',
			);
			expect((await store.get(newId))?.evaluation_verdict).toBe('promoted');
			expect(await fs.readFile(file, 'utf8')).toBe(newBytes);
			expect(verifyPromotedExternalSkillSync(directory, file)).toEqual({
				ok: true,
			});
		});
	}

	test('refuses an unrecorded replacement claim', async () => {
		const oldId = await seed(directory, 'old', 'structured');
		const file = target(directory);
		const claimedBytes = artifact('unrecorded-candidate');
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, claimedBytes);

		const result = await call(directory, oldId);
		expect(result.success).toBe(false);
		expect(
			(
				await createExternalSkillStore(directory, { max_candidates: 500 }).get(
					oldId,
				)
			)?.evaluation_verdict,
		).toBe('promoted');
		expect(await fs.readFile(file, 'utf8')).toBe(claimedBytes);
	});

	test('refuses a replacement whose bytes do not match its promotion record', async () => {
		const oldId = await seed(directory, 'old', 'structured');
		const newId = await seed(directory, 'new', 'structured');
		const file = target(directory);
		const changedBytes = artifact(newId, `${BODY} changed`);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, changedBytes);

		const result = await call(directory, oldId);
		expect(result.success).toBe(false);
		expect(
			(
				await createExternalSkillStore(directory, { max_candidates: 500 }).get(
					oldId,
				)
			)?.evaluation_verdict,
		).toBe('promoted');
		expect(await fs.readFile(file, 'utf8')).toBe(changedBytes);
	});

	for (const newIdentity of ['legacy', 'target-only'] as const) {
		test(`accepts a verified ${newIdentity} replacement owner at the same slug`, async () => {
			const oldId = await seed(directory, 'old', 'structured');
			const newId = await seed(directory, 'new', newIdentity);
			const file = target(directory);
			const bytes = artifact(newId);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, bytes);

			const result = await call(directory, oldId);
			expect(result.success).toBe(true);
			expect(result.foreign_owned_files_retained).toBe(1);
			expect(await fs.readFile(file, 'utf8')).toBe(bytes);
			expect(
				(await createExternalSkillStore(directory).get(oldId))
					?.evaluation_verdict,
			).toBe('revoked');
		});
	}

	test('refuses a legacy replacement record for another slug', async () => {
		const oldId = await seed(directory, 'old', 'structured');
		const newId = await seed(directory, 'new', 'legacy', 'different-slug');
		const file = target(directory);
		const bytes = artifact(newId);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, bytes);

		const result = await call(directory, oldId);
		expect(result.success).toBe(false);
		expect(await fs.readFile(file, 'utf8')).toBe(bytes);
		expect(
			(await createExternalSkillStore(directory).get(oldId))
				?.evaluation_verdict,
		).toBe('promoted');
	});

	test('refuses changed foreign ownership after removing an old target', async () => {
		const oldId = await seed(directory, 'old', 'structured');
		const newId = await seed(directory, 'new', 'structured');
		const oldFile = target(directory, 'older-owned-skill');
		const foreignFile = target(directory);
		const oldBytes = artifact(oldId);
		await fs.mkdir(path.dirname(oldFile), { recursive: true });
		await fs.writeFile(oldFile, oldBytes);
		await fs.mkdir(path.dirname(foreignFile), { recursive: true });
		await fs.writeFile(foreignFile, artifact(newId));
		const store = createExternalSkillStore(directory);
		await store.update(
			oldId,
			{
				evaluation_history: [
					{
						verdict: 'promoted',
						timestamp: NOW,
						actor: 'user',
						reason:
							'Promoted to .opencode/skills/generated/older-owned-skill/SKILL.md',
						target_path: oldFile,
						promoted_content_hash: computeArtifactDigest(oldBytes),
					},
				],
			},
			{ expectedVerdict: 'promoted' },
		);
		revokeInternals.retireSkillFile = async (file, options) => {
			const removed = await retireSkillFile(file, options);
			if (removed && file === oldFile)
				await fs.writeFile(foreignFile, artifact(newId, `${BODY} changed`));
			return removed;
		};

		const result = await call(directory, oldId);
		expect(result.success).toBe(false);
		expect(result.error).toContain('Foreign-owned promotion target changed');
		expect(result.skill_file_removed).toBe(true);
		expect((await store.get(oldId))?.evaluation_verdict).toBe('promoted');
		await expect(fs.stat(oldFile)).rejects.toMatchObject({ code: 'ENOENT' });
	});

	test('audit reason records both a removed file and a retained replacement', async () => {
		const oldId = await seed(directory, 'old', 'structured');
		const newId = await seed(directory, 'new', 'structured');
		const oldFile = target(directory, 'older-owned-skill');
		const oldBytes = artifact(oldId);
		await fs.mkdir(path.dirname(oldFile), { recursive: true });
		await fs.writeFile(oldFile, oldBytes);
		const foreignFile = target(directory);
		await fs.mkdir(path.dirname(foreignFile), { recursive: true });
		await fs.writeFile(foreignFile, artifact(newId));
		const store = createExternalSkillStore(directory);
		await store.update(
			oldId,
			{
				evaluation_history: [
					{
						verdict: 'promoted',
						timestamp: NOW,
						actor: 'user',
						target_path: oldFile,
						promoted_content_hash: computeArtifactDigest(oldBytes),
					},
				],
			},
			{ expectedVerdict: 'promoted' },
		);

		const result = await call(directory, oldId);
		expect(result.success, result.error).toBe(true);
		expect(result.skill_file_removed).toBe(true);
		expect((await store.get(oldId))?.evaluation_history.at(-1)?.reason).toBe(
			'Revoked: operator requested removal. Skill file removed; replacement owner skill file retained.',
		);
	});

	test('a null history entry in a sibling record does not block revoke', async () => {
		const oldId = await seed(directory, 'old', 'structured');
		const newId = await seed(directory, 'new', 'legacy');
		const file = target(directory);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, artifact(newId));
		const siblingFile = path.join(
			directory,
			'.swarm',
			'skills',
			'candidates',
			`${newId}.json`,
		);
		const raw = JSON.parse(await fs.readFile(siblingFile, 'utf8'));
		raw.evaluation_history = [null, ...raw.evaluation_history];
		await fs.writeFile(siblingFile, JSON.stringify(raw));

		const result = await call(directory, oldId);
		expect(result.success, result.error).toBe(true);
		expect(result.foreign_owned_files_retained).toBe(1);
		expect(await fs.readFile(file, 'utf8')).toBe(artifact(newId));
	});

	test('fails closed with recovery guidance for rejected null history', async () => {
		const candidateId = await seed(
			directory,
			'rejected-null-history',
			'structured',
		);
		const recordPath = path.join(
			directory,
			'.swarm',
			'skills',
			'candidates',
			`${candidateId}.json`,
		);
		const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<
			string,
			unknown
		>;
		record.evaluation_verdict = 'rejected';
		record.evaluation_history = [null];
		await fs.writeFile(recordPath, JSON.stringify(record));
		const recordBytes = await fs.readFile(recordPath);

		const file = target(directory);
		const bytes = artifact(candidateId);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, bytes);
		const result = await call(directory, candidateId);
		expect(result.success).toBe(false);
		expect(result.error).toContain(
			'evaluation history contains malformed entries',
		);
		expect(result.error).toContain('manually inspect the candidate record');
		expect(result.error).not.toContain('Failed to revoke candidate');
		expect(await fs.readFile(file, 'utf8')).toBe(bytes);
		expect(await fs.readFile(recordPath)).toEqual(recordBytes);
		const unchanged = JSON.parse(
			await fs.readFile(recordPath, 'utf8'),
		) as Record<string, unknown>;
		expect(unchanged.evaluation_verdict).toBe('rejected');
	});

	for (const [kind, malformedEntry] of [
		['array', []],
		['number', 42],
		['string', 'x'],
	] as const) {
		test(`fails closed when rejected history contains a ${kind} entry`, async () => {
			const candidateId = await seed(
				directory,
				`rejected-${kind}-history-entry`,
				'structured',
			);
			const recordPath = candidateRecordPath(directory, candidateId);
			const record = JSON.parse(
				await fs.readFile(recordPath, 'utf8'),
			) as Record<string, unknown>;
			record.evaluation_verdict = 'rejected';
			record.evaluation_history = [
				malformedEntry,
				...(record.evaluation_history as object[]),
			];
			await fs.writeFile(recordPath, JSON.stringify(record));
			const recordBytes = await fs.readFile(recordPath);
			const file = target(directory);
			const bytes = artifact(candidateId);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, bytes);
			const result = await call(directory, candidateId);
			expect(result.success).toBe(false);
			expect(result.error).toContain(
				'evaluation history contains malformed entries',
			);
			expect(result.error).toContain('manually inspect the candidate record');
			expect(result.error).not.toContain('Failed to revoke candidate');
			expect(await fs.readFile(file, 'utf8')).toBe(bytes);
			expect(await fs.readFile(recordPath)).toEqual(recordBytes);
			const unchanged = JSON.parse(
				await fs.readFile(recordPath, 'utf8'),
			) as Record<string, unknown>;
			expect(unchanged.evaluation_verdict).toBe('rejected');
		});
	}
	test('refuses a legacy promotion with a non-string reason without mutation', async () => {
		const candidateId = await seed(directory, 'numeric-reason', 'legacy');
		const recordPath = candidateRecordPath(directory, candidateId);
		const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<
			string,
			unknown
		>;
		(record.evaluation_history as Record<string, unknown>[]).at(-1)!.reason =
			42;
		await fs.writeFile(recordPath, JSON.stringify(record));
		const recordBytes = await fs.readFile(recordPath);
		const result = await call(directory, candidateId);
		expect(result.success).toBe(false);
		expect(result.error).toContain('incomplete structured artifact identity');
		expect(result.error).not.toContain('Failed to revoke candidate');
		expect(await fs.readFile(recordPath)).toEqual(recordBytes);
	});
	test('uses neutral recovery guidance for rejected history without a promotion', async () => {
		const candidateId = await seed(
			directory,
			'rejected-without-promotion',
			'structured',
		);
		const recordPath = candidateRecordPath(directory, candidateId);
		const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<
			string,
			unknown
		>;
		record.evaluation_verdict = 'rejected';
		record.evaluation_history = [null];
		await fs.writeFile(recordPath, JSON.stringify(record));
		const result = await call(directory, candidateId);
		expect(result.error).toContain('any related generated files');
		expect(result.error).not.toContain('under .opencode/skills/generated/');
	});
	test('does not crash when a sibling legacy promotion has a non-string reason', async () => {
		const oldId = await seed(directory, 'old-numeric-sibling', 'structured');
		const newId = await seed(directory, 'new-numeric-sibling', 'legacy');
		const file = target(directory);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, artifact(newId));
		const recordPath = candidateRecordPath(directory, newId);
		const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<
			string,
			unknown
		>;
		(record.evaluation_history as Record<string, unknown>[]).at(-1)!.reason =
			42;
		await fs.writeFile(recordPath, JSON.stringify(record));
		const result = await call(directory, oldId);
		expect(result.success).toBe(false);
		expect(result.error).not.toContain('Failed to revoke candidate');
		expect(await fs.readFile(file, 'utf8')).toBe(artifact(newId));
		expect(
			(await createExternalSkillStore(directory).get(oldId))
				?.evaluation_verdict,
		).toBe('promoted');
	});
});
