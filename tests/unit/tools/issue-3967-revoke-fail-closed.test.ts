/** Fail-closed guards and identity bounds for external skill revoke (#3967). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
	createExternalSkillStore,
	_internals as storeInternals,
} from '../../../src/services/external-skill-store.js';
import { external_skill_delete } from '../../../src/tools/external-skill-delete.js';
import { external_skill_reject } from '../../../src/tools/external-skill-reject.js';
import {
	external_skill_revoke,
	_internals as revokeInternals,
	SkillFileDigestMismatchError,
} from '../../../src/tools/external-skill-revoke.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const BODY = 'Safe skill body for fail-closed revoke checks.';
const NOW = '2026-12-10T12:00:00.000Z';
const SLUG = 'fail-closed-skill';
const ONE_MIB = 1_048_576;

type Tool = {
	execute: (args: unknown, ctx: { directory: string }) => Promise<string>;
};
type Result = { success: boolean; error?: string };
type History = Array<Record<string, unknown>>;

const realLstat = revokeInternals.lstatTarget;
const realReadFile = storeInternals.fs.readFile;

function target(directory: string, slug = SLUG, file = 'SKILL.md'): string {
	return path.join(directory, '.opencode', 'skills', 'generated', slug, file);
}

function recordPath(directory: string, id: string): string {
	return path.join(directory, '.swarm', 'skills', 'candidates', `${id}.json`);
}

function artifact(
	candidateId: string,
	opts: { origin?: string | null; pad?: number; body?: string } = {},
): string {
	const origin =
		opts.origin === undefined
			? 'promoted_from: external-skill-candidate'
			: opts.origin;
	return [
		'---',
		...(origin === null ? [] : [origin]),
		...(opts.pad ? [`note: ${'x'.repeat(opts.pad)}`] : []),
		`candidate_id: ${candidateId}`,
		'---',
		'',
		opts.body ?? BODY,
	].join('\n');
}

async function run(
	tool: unknown,
	args: unknown,
	directory: string,
): Promise<Result> {
	return JSON.parse(
		await (tool as Tool).execute(args, { directory }),
	) as Result;
}

const revoke = (directory: string, id: string) =>
	run(
		external_skill_revoke,
		{ candidate_id: id, reason: 'operator requested removal' },
		directory,
	);

async function seed(
	directory: string,
	verdict: 'promoted' | 'rejected' | 'pending',
	history: History,
) {
	return createExternalSkillStore(directory, { max_candidates: 500 }).add({
		source_url: 'https://example.com/skill.md',
		source_type: 'github',
		publisher: 'fixture-publisher',
		sha256: 'a'.repeat(64),
		fetched_at: NOW,
		skill_name: 'fixture-skill',
		skill_body: BODY,
		risk_flags: [],
		evaluation_verdict: verdict,
		evaluation_history: history as never,
	});
}

const legacyEntry = (slug = SLUG): Record<string, unknown> => ({
	verdict: 'promoted',
	timestamp: NOW,
	actor: 'user',
	reason: `Promoted to .opencode/skills/generated/${slug}/SKILL.md`,
});

async function writeFileAt(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

async function exists(file: string): Promise<boolean> {
	return fs.access(file).then(
		() => true,
		() => false,
	);
}

describe('external skill revoke fail-closed guards (#3967)', () => {
	let directory = '';

	beforeEach(async () => {
		directory = canonicalMkdtemp('skill-fail-closed-3967-');
		await fs.mkdir(path.join(directory, '.opencode'), { recursive: true });
		await fs.writeFile(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({
				external_skills: {
					curation_enabled: true,
					max_candidates: 500,
					max_bytes_per_candidate: ONE_MIB,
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
		revokeInternals.lstatTarget = realLstat;
		storeInternals.fs.readFile = realReadFile;
		if (directory) await removeTreeWithRetry(directory);
		directory = '';
	});

	describe('malformed records give clean refusals', () => {
		test('promoted record with null history refuses without a TypeError', async () => {
			const candidate = await seed(directory, 'promoted', [legacyEntry()]);
			const file = recordPath(directory, candidate.id);
			const raw = JSON.parse(await fs.readFile(file, 'utf8'));
			raw.evaluation_history = null;
			await fs.writeFile(file, JSON.stringify(raw));
			const before = await fs.readFile(file, 'utf8');

			const result = await revoke(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toContain('promotion history is not a list');
			expect(result.error).toContain(`${candidate.id}.json`);
			expect(result.error).not.toMatch(/TypeError|null|undefined/);
			expect(await fs.readFile(file, 'utf8')).toBe(before);
		});

		test('rejected record with null history refuses without a TypeError', async () => {
			const candidate = await seed(directory, 'rejected', []);
			const file = recordPath(directory, candidate.id);
			const raw = JSON.parse(await fs.readFile(file, 'utf8'));
			raw.evaluation_history = null;
			await fs.writeFile(file, JSON.stringify(raw));

			const result = await revoke(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toBe('Only promoted candidates can be revoked');
		});

		test('delete of unparseable JSON names the record and keeps it', async () => {
			const candidate = await seed(directory, 'pending', []);
			const file = recordPath(directory, candidate.id);
			await fs.writeFile(file, '{');

			const result = await run(
				external_skill_delete,
				{ candidate_id: candidate.id },
				directory,
			);
			expect(result.success).toBe(false);
			expect(result.error).toContain(`${candidate.id}.json`);
			expect(result.error).toContain('was kept');
			expect(await fs.readFile(file, 'utf8')).toBe('{');
		});
	});

	describe('hash-less structured targets', () => {
		test('a hash-less SKILL.md target is a legitimate legacy identity', async () => {
			const file = target(directory);
			const candidate = await seed(directory, 'promoted', [
				{ ...legacyEntry(), target_path: file },
			]);
			await writeFileAt(file, artifact(candidate.id));

			const result = await revoke(directory, candidate.id);
			expect(result.success, result.error).toBe(true);
			expect(await exists(file)).toBe(false);
		});

		test('a hash-less target that is not SKILL.md is refused', async () => {
			const file = target(directory, SLUG, 'notes.md');
			const candidate = await seed(directory, 'promoted', [
				{ ...legacyEntry(), target_path: file },
			]);
			await writeFileAt(file, artifact(candidate.id));

			const result = await revoke(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toContain('incomplete structured artifact identity');
			expect(await fs.readFile(file, 'utf8')).toBe(artifact(candidate.id));
			expect(
				(await createExternalSkillStore(directory).get(candidate.id))
					?.evaluation_verdict,
			).toBe('promoted');
		});

		test('a hash-less target in an unsafe slug directory is refused', async () => {
			const file = target(directory, 'Bad_Slug');
			const candidate = await seed(directory, 'promoted', [
				{ ...legacyEntry(), target_path: file },
			]);
			await writeFileAt(file, artifact(candidate.id));

			const result = await revoke(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toContain('incomplete structured artifact identity');
			expect(await exists(file)).toBe(true);
		});
	});

	describe('legacy owner frontmatter', () => {
		for (const [label, origin] of [
			['missing', null],
			['foreign', 'promoted_from: something-else'],
		] as const) {
			test(`${label} promoted_from line is not an owner`, async () => {
				const candidate = await seed(directory, 'promoted', [legacyEntry()]);
				const file = target(directory);
				const bytes = artifact(candidate.id, { origin });
				await writeFileAt(file, bytes);

				const result = await revoke(directory, candidate.id);
				expect(result.success).toBe(false);
				expect(await fs.readFile(file, 'utf8')).toBe(bytes);
			});
		}

		test('frontmatter up to the promote bound still identifies the owner', async () => {
			const candidate = await seed(directory, 'promoted', [legacyEntry()]);
			const file = target(directory);
			// Past the old 8192-character window, inside the 16 KiB promote bound.
			await writeFileAt(file, artifact(candidate.id, { pad: 12_000 }));

			const result = await revoke(directory, candidate.id);
			expect(result.success, result.error).toBe(true);
			expect(await exists(file)).toBe(false);
		});

		test('an oversize legacy target cannot be verified and is kept', async () => {
			const candidate = await seed(directory, 'promoted', [legacyEntry()]);
			const file = target(directory);
			const bytes = artifact(candidate.id, { body: 'y'.repeat(ONE_MIB + 1) });
			await writeFileAt(file, bytes);

			const result = await revoke(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toContain('does not identify this candidate');
			expect(await exists(file)).toBe(true);
		});
	});

	describe('structured target read failures', () => {
		test('an oversize hashed target is refused at the verification bound', async () => {
			const file = target(directory);
			const candidate = await seed(directory, 'promoted', [
				{
					...legacyEntry(),
					target_path: file,
					promoted_content_hash: 'b'.repeat(64),
				},
			]);
			await writeFileAt(file, 'z'.repeat(ONE_MIB + 1));

			const result = await revoke(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toContain('verification bound');
			expect(await exists(file)).toBe(true);
		});

		test('an unreadable hashed target is refused', async () => {
			const file = target(directory);
			const candidate = await seed(directory, 'promoted', [
				{
					...legacyEntry(),
					target_path: file,
					promoted_content_hash: 'b'.repeat(64),
				},
			]);
			// A directory at the target path cannot be read as a file; the probe
			// stub makes it look like a regular file so the read step is reached.
			await fs.mkdir(file, { recursive: true });
			revokeInternals.lstatTarget = async () => ({ kind: 'file' });

			const result = await revoke(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toContain('promotion target is unreadable');
			expect((await fs.stat(file)).isDirectory()).toBe(true);
		});
	});

	describe('identity guard at the destructive step', () => {
		test('an oversize file cannot pass the digest pre-check', async () => {
			const file = target(directory);
			await writeFileAt(file, 'z'.repeat(ONE_MIB + 1));

			const error = await revokeInternals
				.retireSkillFile(file, { expectedDigest: 'c'.repeat(64) })
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(SkillFileDigestMismatchError);
			expect((error as SkillFileDigestMismatchError).observedDigest).toBe(
				'<oversize>',
			);
			expect(await exists(file)).toBe(true);
		});

		test('a non-file cannot pass the digest pre-check', async () => {
			const dir = target(directory);
			await fs.mkdir(dir, { recursive: true });

			const error = await revokeInternals
				.retireSkillFile(dir, { expectedDigest: 'c'.repeat(64) })
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(SkillFileDigestMismatchError);
			expect((error as SkillFileDigestMismatchError).observedDigest).toBe(
				'<other>',
			);
			expect((await fs.stat(dir)).isDirectory()).toBe(true);
		});

		test('a non-file cannot pass the legacy owner pre-check', async () => {
			const dir = target(directory);
			await fs.mkdir(dir, { recursive: true });

			const error = await revokeInternals
				.retireSkillFile(dir, { expectedCandidateId: 'some-candidate' })
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(SkillFileDigestMismatchError);
			expect((error as SkillFileDigestMismatchError).observedDigest).toBe(
				'<other>',
			);
			expect((await fs.stat(dir)).isDirectory()).toBe(true);
		});
	});

	describe('unreadable promotion targets keep the record promoted', () => {
		const hashed = (file: string) => [
			{
				...legacyEntry(),
				target_path: file,
				promoted_content_hash: 'b'.repeat(64),
			},
		];

		test('a non-regular target refuses the revoke and leaves the verdict', async () => {
			const file = target(directory);
			const candidate = await seed(directory, 'promoted', hashed(file));
			revokeInternals.lstatTarget = async () => ({ kind: 'other' });

			const result = await revoke(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toContain('promotion target is not a regular file');
			const stored = await createExternalSkillStore(directory, {
				max_candidates: 500,
			}).get(candidate.id);
			expect(stored?.evaluation_verdict).toBe('promoted');
		});

		test('an inspection error refuses the revoke and names the code', async () => {
			const file = target(directory);
			const candidate = await seed(directory, 'promoted', hashed(file));
			revokeInternals.lstatTarget = async () => ({
				kind: 'error',
				code: 'EACCES',
			});

			const result = await revoke(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toContain(
				'promotion target could not be inspected (EACCES)',
			);
			const stored = await createExternalSkillStore(directory, {
				max_candidates: 500,
			}).get(candidate.id);
			expect(stored?.evaluation_verdict).toBe('promoted');
		});
	});

	describe('reject refusal messages name the terminal state', () => {
		const rejectOf = (directory: string, id: string) =>
			run(
				external_skill_reject,
				{ candidate_id: id, reason: 'operator decision' },
				directory,
			);

		test('a revoked candidate is refused with the revoked message', async () => {
			const candidate = await seed(directory, 'pending', []);
			const file = recordPath(directory, candidate.id);
			const raw = JSON.parse(await fs.readFile(file, 'utf8'));
			raw.evaluation_verdict = 'revoked';
			await fs.writeFile(file, JSON.stringify(raw));

			const result = await rejectOf(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toBe(
				'A revoked candidate cannot be rejected; its skill file was already removed and the revoke audit record is kept.',
			);
		});

		test('a promoted candidate is refused with the promoted message', async () => {
			const candidate = await seed(directory, 'promoted', [legacyEntry()]);

			const result = await rejectOf(directory, candidate.id);
			expect(result.success).toBe(false);
			expect(result.error).toBe(
				'A promoted candidate cannot be rejected; revoke it to remove its skill file.',
			);
		});
	});

	test('reject reports a record that vanished before its locked update', async () => {
		const candidate = await seed(directory, 'pending', []);
		const file = recordPath(directory, candidate.id);
		let reads = 0;
		storeInternals.fs.readFile = async (...args) => {
			if (typeof args[0] === 'string' && path.resolve(args[0]) === file) {
				reads += 1;
				// Read 1 is the tool's snapshot; read 2 is the locked re-read.
				if (reads === 2) {
					throw Object.assign(new Error('gone'), { code: 'ENOENT' });
				}
			}
			return realReadFile(...args);
		};

		const result = await run(
			external_skill_reject,
			{ candidate_id: candidate.id, reason: 'operator decision' },
			directory,
		);
		expect(reads).toBe(2);
		expect(result.success).toBe(false);
		expect(result.error).toBe('Candidate not found');
	});
});
