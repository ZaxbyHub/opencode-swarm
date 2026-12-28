/**
 * A holder that lost its lock must not commit to the harness ledger. Its record
 * continues a chain that the new owner of the lock may have continued already.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	computeHarnessCandidateManifestHash,
	computePromptArtifactHash,
	deriveHarnessCandidateRiskTier,
} from '../../../src/harness/contracts.js';
import { createAgentFactory } from '../../../src/harness/factory.js';
import { sha256 } from '../../../src/harness/hash.js';
import {
	activateHarnessCandidate,
	auditHarnessLedger,
	buildHarnessActivationApprovalRequest,
	buildHarnessRollbackApprovalRequest,
	loadHarnessCandidate,
	loadHarnessCurrent,
	recordHarnessCandidate,
	rollbackHarnessVersion,
	type StoredHarnessCandidateV1,
} from '../../../src/harness/store.js';
import {
	computeWriteApprovalHash,
	issueWriteApprovalFact,
} from '../../../src/security/write-authority.js';
import { losingAtWrite, withLosableLocks } from '../../helpers/losable-locks';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const LOST = { code: 'ECOMPROMISED' };
const SESSION = 'session-a';

let base: string;
let root: string;
let consoleWarn: ReturnType<typeof spyOn>;

beforeEach(() => {
	base = canonicalMkdtemp('harness-lock-loss-');
	root = path.join(base, 'root');
	fs.mkdirSync(root);
	consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	consoleWarn.mockRestore();
	removeTreeWithRetry(base);
});

function promptFor(candidateId: string) {
	const content = 'Prompt';
	const artifact = {
		v: 1 as const,
		promptId: 'architect.prompt',
		candidateId,
		bytes: content.length,
		mediaType: 'text/plain; charset=utf-8' as const,
		content,
		provenance: { source: 'candidate' as const, origin: 'test' },
	};
	return { ...artifact, sha256: computePromptArtifactHash(artifact) };
}

function candidate(
	id: string,
	origin = 'test',
	promptArtifacts: Array<ReturnType<typeof promptFor>> = [],
): StoredHarnessCandidateV1 {
	const manifest = {
		v: 1 as const,
		candidateId: id,
		baseSha: 'b'.repeat(40),
		origin,
		patchSha256: sha256(id),
		approvedPaths: ['src/agents/demo.ts'],
		promptArtifactHashes: promptArtifacts.map((prompt) => prompt.sha256),
		files: [
			{
				relativePath: 'src/agents/demo.ts',
				trackedMode: '100644',
				beforeSha256: 'd'.repeat(64),
				afterSha256: 'e'.repeat(64),
				bytesBefore: 20,
				bytesAfter: 20,
				addedLines: 1,
				removedLines: 1,
				changedLines: 2,
			},
		],
	};
	const config = {
		mode: 'primary' as const,
		temperature: 0.1,
		prompt: 'Static',
		tools: {},
	};
	const blueprint = createAgentFactory({
		runtimeDefinitions: [{ name: 'architect', config }],
		registeredToolIds: [],
	}).projectBlueprint({ blueprintId: `blueprint-${id}` });
	return {
		v: 1,
		baseBlueprint: blueprint,
		targetBlueprint: blueprint,
		blueprintPatch: {
			v: 1,
			patchId: `patch-${id}`,
			expectedBaseHash: blueprint.contentHash,
			expectedResultHash: blueprint.contentHash,
			operations: [],
		},
		candidate: {
			...manifest,
			manifestHash: computeHarnessCandidateManifestHash(manifest),
			riskTier: deriveHarnessCandidateRiskTier(manifest),
		},
		...(promptArtifacts.length > 0 ? { promptArtifacts } : {}),
		recordedAt: '2026-08-27T12:00:00.000Z',
	};
}

const storeDir = (directory: string): string =>
	path.join(directory, '.swarm', 'evolution', 'harness');

const record = (stored: StoredHarnessCandidateV1, directory = root) =>
	recordHarnessCandidate({ directory, candidate: stored });

const bindingOf = (
	stored: StoredHarnessCandidateV1,
	expectedCurrentGeneration: number,
) => ({
	expectedCurrentGeneration,
	targetContentHash: stored.candidate.manifestHash,
	allowedPathDigest: computeWriteApprovalHash({
		allowedPaths: stored.candidate.approvedPaths,
	}),
});

/** Issues the human approval and returns the approved operation. */
async function approvedActivation(
	stored: StoredHarnessCandidateV1,
	limits: { maxReplayRecords?: number } = {},
) {
	const current = await loadHarnessCurrent(root);
	const binding = {
		...bindingOf(stored, current.generation),
		expectedCurrentHash: current.currentVersionId && current.currentHash,
	};
	await issueWriteApprovalFact({
		directory: root,
		request: buildHarnessActivationApprovalRequest({
			targetSessionId: SESSION,
			candidate: stored,
			...binding,
		}),
		issuingSessionId: 'human-session',
	});
	return () =>
		activateHarnessCandidate({
			directory: root,
			candidateId: stored.candidate.candidateId,
			consumerSessionId: SESSION,
			...binding,
			...limits,
		});
}

async function approvedRollback(first: StoredHarnessCandidateV1) {
	const current = await loadHarnessCurrent(root);
	const targetVersionId = current.versionIds[0] as string;
	const binding = {
		...bindingOf(first, current.generation),
		expectedCurrentHash: current.currentHash,
	};
	await issueWriteApprovalFact({
		directory: root,
		request: buildHarnessRollbackApprovalRequest({
			targetSessionId: SESSION,
			currentVersionId: current.currentVersionId as string,
			targetVersionId,
			...binding,
		}),
		issuingSessionId: 'human-session',
	});
	return () =>
		rollbackHarnessVersion({
			directory: root,
			targetVersionId,
			consumerSessionId: SESSION,
			...binding,
		});
}

/**
 * Prepares what the new owner of the lock commits: it starts from the ledger
 * head that the holder has now. The returned function makes it visible.
 */
async function peerCommit(
	...commits: Array<string | StoredHarnessCandidateV1>
): Promise<() => void> {
	const other = path.join(base, 'peer');
	fs.cpSync(root, other, { recursive: true });
	for (const commit of commits) {
		await record(
			typeof commit === 'string' ? candidate(commit) : commit,
			other,
		);
	}
	return () => fs.cpSync(storeDir(other), storeDir(root), { recursive: true });
}

/** Replays the whole ledger; a gap or a broken chain throws. */
async function ledger(): Promise<string[]> {
	const audit = await auditHarnessLedger(root, { maxSegments: 10 });
	if (audit.outcome !== 'ok') throw new Error(audit.outcome);
	return audit.records.map((entry) => `${entry.kind}:${entry.candidateId}`);
}

const notApplied = (action: string): string =>
	`The harness ${action} was not applied, because the lock on the harness store was lost. Its approval is used up: approve it again before you retry.`;

const savesVersion = (target: string): boolean =>
	path.basename(path.dirname(target)) === 'versions';

describe('the lock is lost before the ledger commit, and a peer commits', () => {
	test('an activation stops, and works again with a new approval', async () => {
		const first = candidate('first');
		await record(first);
		const activate = await approvedActivation(first);
		let outcome: unknown;
		await losingAtWrite(
			savesVersion,
			async () => {
				outcome = await activate().catch((error) => error);
			},
			await peerCommit('peer'),
		);

		expect(await ledger()).toEqual([
			'candidate_recorded:first',
			'candidate_recorded:peer',
		]);
		expect(outcome).toMatchObject({
			...LOST,
			message: notApplied('activation'),
		});
		expect((await activate()).status).toBe('approval_required');
		const again = await (await approvedActivation(first))();
		expect(again.status).toBe('activated');
		expect((await ledger()).at(-1)).toBe('activated:first');
	});

	test('a rollback stops, and works again with a new approval', async () => {
		const first = candidate('first');
		for (const stored of [first, candidate('second')]) {
			await record(stored);
			const activated = await (await approvedActivation(stored))();
			expect(activated.status).toBe('activated');
		}
		const rollback = await approvedRollback(first);
		let outcome: unknown;
		await losingAtWrite(
			savesVersion,
			async () => {
				outcome = await rollback().catch((error) => error);
			},
			await peerCommit('peer'),
		);

		expect(await ledger()).toEqual([
			'candidate_recorded:first',
			'activated:first',
			'candidate_recorded:second',
			'activated:second',
			'candidate_recorded:peer',
		]);
		expect(outcome).toMatchObject({ ...LOST, message: notApplied('rollback') });
		expect((await rollback()).status).toBe('approval_required');
		const again = await (await approvedRollback(first))();
		expect(again.status).toBe('rolled_back');
		expect((await ledger()).at(-1)).toBe('rolled_back:first');
	});

	test('a recording stops, keeps its candidate, and works again', async () => {
		await record(candidate('first'));
		const mine = candidate('mine');
		let outcome: unknown;
		await losingAtWrite(
			(target) => target.includes('mine'),
			async () => {
				outcome = await record(mine).catch((error) => error);
			},
			await peerCommit('peer'),
		);

		const kept = ['candidate_recorded:first', 'candidate_recorded:peer'];
		expect(await ledger()).toEqual(kept);
		expect(outcome).toMatchObject(LOST);
		expect(
			fs.existsSync(path.join(storeDir(root), 'orphaned-candidates')),
		).toBe(false);
		expect((await record(mine)).status).toBe('recorded');
		expect(await ledger()).toEqual([...kept, 'candidate_recorded:mine']);
	});

	test('a recording does not replace a candidate of the peer with its ID', async () => {
		await record(candidate('first'));
		const mine = candidate('same-id', 'mine', [promptFor('same-id')]);
		let outcome: unknown;
		await losingAtWrite(
			(target) => path.basename(path.dirname(target)) === 'prompts',
			async () => {
				outcome = await record(mine).catch((error) => error);
			},
			await peerCommit(candidate('same-id', 'peer')),
		);

		const stored = await loadHarnessCandidate(root, 'same-id');
		expect(stored?.candidate.origin).toBe('peer');
		expect(outcome).toMatchObject(LOST);
		expect((await record(mine)).status).toBe('conflict');
	});
});

describe('the lock is lost before the approval is used', () => {
	test.each([
		['activation', 'activated'],
		['rollback', 'rolled_back'],
	])('the approval of the %s can still be used', async (action, status) => {
		const first = candidate('first');
		await record(first);
		if (action === 'rollback') {
			await (await approvedActivation(first))();
			await record(candidate('second'));
			await (await approvedActivation(candidate('second')))();
		}
		const run =
			action === 'rollback'
				? await approvedRollback(first)
				: await approvedActivation(first);
		await withLosableLocks(
			async () => {
				const error = await run().catch((reason) => reason);
				expect(error).toMatchObject(LOST);
				expect(error.message).not.toContain('used up');
			},
			(target) => target === storeDir(root),
		);
		expect((await run()).status).toBe(status);
	});
});

describe('the lock is lost during a ledger compaction', () => {
	let result: Awaited<ReturnType<typeof record>>;
	const recordAndCompact = async (): Promise<void> => {
		result = await recordHarnessCandidate({
			directory: root,
			candidate: candidate('mine'),
			maxReplayRecords: 1,
			maxInactiveCandidates: 1,
		});
	};
	/** The last write of a compaction, before the prune. */
	const savesCompactedCurrent = (target: string): boolean =>
		path.basename(target) === 'current.json' &&
		fs.existsSync(path.join(storeDir(root), 'ledger/active-generation.json'));
	const expectFailure = (failure: string): void => {
		if (result.status !== 'recorded') throw new Error(result.status);
		expect(result.retentionFailures).toEqual([failure]);
	};

	test('the snapshot does not replace the ledger of the peer', async () => {
		await record(candidate('first'));
		await losingAtWrite(
			(target) => path.basename(target) === '000001.jsonl',
			recordAndCompact,
			await peerCommit('mine', 'peer'),
		);
		expect(await ledger()).toEqual([
			'candidate_recorded:first',
			'candidate_recorded:mine',
			'candidate_recorded:peer',
		]);
		expect(await loadHarnessCandidate(root, 'peer')).not.toBeNull();
		expectFailure('ledger_compaction');
	});

	test('no file of the peer is pruned', async () => {
		await record(candidate('first'));
		const store = storeDir(root);
		const peerFiles = [
			path.join(store, 'candidates', 'peer', 'record.json'),
			// A compaction of the peer that has not switched to it yet.
			path.join(store, 'ledger', `generation-${'a'.repeat(32)}`, 'segment'),
		];
		await losingAtWrite(savesCompactedCurrent, recordAndCompact, () => {
			for (const file of peerFiles) {
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, '');
			}
		});
		expect(peerFiles.filter((file) => !fs.existsSync(file))).toEqual([]);
		expectFailure('ledger_prune');
	});

	test('an activation names the ledger head of the complete compaction', async () => {
		const first = candidate('first');
		await record(first);
		const activate = await approvedActivation(first, { maxReplayRecords: 1 });
		await losingAtWrite(savesCompactedCurrent, async () => {
			const activated = await activate();
			expect(activated).toMatchObject({
				status: 'activated',
				retentionFailures: ['ledger_prune'],
				current: await loadHarnessCurrent(root),
			});
		});
	});
});
