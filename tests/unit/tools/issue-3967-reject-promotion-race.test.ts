/** Regression coverage for reject racing a successful promotion (#3967). */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ExternalSkillCandidate } from '../../../src/config/schema.js';
import {
	createExternalSkillStore,
	_internals as storeInternals,
} from '../../../src/services/external-skill-store.js';
import { _internals as validatorInternals } from '../../../src/services/external-skill-validator.js';
import { external_skill_promote } from '../../../src/tools/external-skill-promote.js';
import { external_skill_reject } from '../../../src/tools/external-skill-reject.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const BODY = 'This is a safe skill body with no dangerous patterns.';
const realReadFile = storeInternals.fs.readFile;
const FIXED_NOW = '2026-12-10T12:00:00.000Z';
const realValidatorClock = validatorInternals.getTimestamp;

type Tool = {
	execute: (args: unknown, ctx: { directory: string }) => Promise<string>;
};
type Result = {
	success: boolean;
	error?: string;
	candidate_id?: string;
	evaluation_verdict?: string;
	target_path?: string;
};

async function call(
	tool: unknown,
	args: unknown,
	directory: string,
): Promise<Result> {
	return JSON.parse(
		await (tool as Tool).execute(args, { directory }),
	) as Result;
}

async function seed(directory: string): Promise<ExternalSkillCandidate> {
	return createExternalSkillStore(directory, { max_candidates: 500 }).add({
		source_url: 'https://example.com/skill.md',
		source_type: 'github',
		publisher: 'fixture-publisher',
		sha256: createHash('sha256').update(BODY).digest('hex'),
		fetched_at: '2026-12-10T11:59:00.000Z',
		skill_name: 'fixture-skill',
		skill_body: BODY,
		risk_flags: [],
		evaluation_verdict: 'passed',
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

describe('external skill reject/promotion race - regression: F1', () => {
	let directory = '';

	beforeEach(async () => {
		directory = canonicalMkdtemp('skill-reject-promotion-race-3967-');
		// Freeze the validator clock so the fixed fetched_at never ages past
		// ttl_days and promote's revalidation stays deterministic.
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
		storeInternals.fs.readFile = realReadFile;
		validatorInternals.getTimestamp = realValidatorClock;
		if (directory) await removeTreeWithRetry(directory);
		directory = '';
	});

	test('reject refuses its passed snapshot when promotion commits first', async () => {
		// Without the locked verdict check, this stale reject changed the promoted
		// record to rejected while leaving its generated skill file in place.
		const candidate = await seed(directory);
		const candidateFile = path.join(
			directory,
			'.swarm',
			'skills',
			'candidates',
			`${candidate.id}.json`,
		);
		let releaseReject!: () => void;
		const rejectMayContinue = new Promise<void>((resolve) => {
			releaseReject = resolve;
		});
		let signalSnapshotRead!: () => void;
		const snapshotRead = new Promise<void>((resolve) => {
			signalSnapshotRead = resolve;
		});
		let paused = false;
		let snapshotVerdict: string | undefined;

		storeInternals.fs.readFile = async (...args) => {
			const contents = await realReadFile(...args);
			if (
				!paused &&
				typeof args[0] === 'string' &&
				path.resolve(args[0]) === candidateFile
			) {
				paused = true;
				snapshotVerdict = JSON.parse(String(contents)).evaluation_verdict;
				signalSnapshotRead();
				await rejectMayContinue;
			}
			return contents;
		};

		const rejection = call(
			external_skill_reject,
			{ candidate_id: candidate.id, reason: 'operator decision' },
			directory,
		);
		let snapshotTimeout: ReturnType<typeof setTimeout> | undefined;
		let promotion: Result | undefined;
		try {
			await Promise.race([
				snapshotRead,
				new Promise<void>((_resolve, reject) => {
					snapshotTimeout = setTimeout(
						() =>
							reject(
								new Error('Reject did not read its candidate snapshot in time'),
							),
						5_000,
					);
				}),
			]);
			// The read hook has captured the exact `passed` bytes reject will use.
			expect(snapshotVerdict).toBe('passed');
			promotion = await call(
				external_skill_promote,
				{ candidate_id: candidate.id, slug: 'race-skill', approver: 'user' },
				directory,
			);
		} finally {
			if (snapshotTimeout !== undefined) clearTimeout(snapshotTimeout);
			// Release and settle reject even if the snapshot wait/assertion/promote
			// fails, so the controlled read cannot strand an invocation.
			releaseReject();
			await Promise.allSettled([rejection]);
		}

		const rejectionResult = await rejection;
		const store = createExternalSkillStore(directory, { max_candidates: 500 });
		const stored = await store.get(candidate.id);
		const skillFile = target(directory, 'race-skill');

		expect(promotion?.success, promotion?.error).toBe(true);
		expect(rejectionResult.success).toBe(false);
		expect(rejectionResult.error).toContain(
			'Candidate verdict changed during rejection',
		);
		expect(stored?.evaluation_verdict).toBe('promoted');
		expect(stored?.evaluation_history.at(-1)?.verdict).toBe('promoted');
		expect(stored?.evaluation_history.at(-1)?.target_path).toBe(skillFile);
		expect(await fs.readFile(skillFile, 'utf8')).toContain(
			`candidate_id: ${candidate.id}`,
		);
	});
});
