import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
	EvidenceBundleRecoveryError,
	loadEvidence,
	_internals as managerInternals,
	saveEvidence,
} from '../../../src/evidence/manager';
import { _internals as hookInternals } from '../../../src/hooks/utils';
import { _internals as artifactCacheInternals } from '../../../src/utils/swarm-artifact-cache';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const originalRead = hookInternals.readCachedTextFile;
const originalEvidenceRead = managerInternals.readEvidenceFile;
const originalStat = artifactCacheInternals.stat;
const note = {
	type: 'note',
	task_id: '1.1',
	timestamp: '2026-11-19T12:00:00Z',
	agent: 'test',
	verdict: 'info',
	summary: 'new note',
} as const;
let directory: string;
let evidencePath: string;

beforeEach(async () => {
	directory = canonicalMkdtemp('evidence-manager-recovery-');
	mkdirSync(join(directory, '.opencode'));
	evidencePath = join(directory, '.swarm', 'evidence', '1.1', 'evidence.json');
	await saveEvidence(directory, '1.1', {
		...note,
		type: 'review',
		verdict: 'approved',
		summary: 'original approval',
		risk: 'low',
		issues: [],
	});
});

afterEach(() => {
	hookInternals.readCachedTextFile = originalRead;
	managerInternals.readEvidenceFile = originalEvidenceRead;
	artifactCacheInternals.stat = originalStat;
	rmSync(directory, { recursive: true, force: true });
});

test('an unsupported entry leaves the whole bundle available through recoveryPath', async () => {
	const bundle = JSON.parse(readFileSync(evidencePath, 'utf8'));
	bundle.entries.push({ type: 'future_entry' });
	const original = JSON.stringify(bundle, null, 2);
	writeFileSync(evidencePath, original);
	const refusal = await saveEvidence(directory, '1.1', note).catch(
		(error: unknown) => error,
	);
	expect(refusal).toBeInstanceOf(EvidenceBundleRecoveryError);
	if (!(refusal instanceof EvidenceBundleRecoveryError))
		throw new Error('Expected typed refusal');
	expect(refusal.recoveryPath).toBe(evidencePath);
	expect(readFileSync(refusal.recoveryPath, 'utf8')).toBe(original);
});

test('a stale valid cache entry cannot hide unsupported bytes at save time', async () => {
	const original = readFileSync(evidencePath, 'utf8');
	const incompatible = original.replace('"type":"review"', '"type":"future"');
	expect(incompatible).not.toBe(original);
	expect(Buffer.byteLength(incompatible)).toBe(Buffer.byteLength(original));
	const stamp = statSync(evidencePath);
	artifactCacheInternals.stat = async (file) =>
		file === evidencePath ? stamp : originalStat(file);
	expect((await loadEvidence(directory, '1.1')).status).toBe('found');
	writeFileSync(evidencePath, incompatible);
	// Prove the cache is serving the earlier, compatible contents.
	expect((await loadEvidence(directory, '1.1')).status).toBe('found');
	await expect(saveEvidence(directory, '1.1', note)).rejects.toBeInstanceOf(
		EvidenceBundleRecoveryError,
	);
	expect(readFileSync(evidencePath, 'utf8')).toBe(incompatible);
});

test.each(
	[
		Object.assign(new Error('fixture I/O failure'), { code: 'EIO' }),
		new Error('fixture decoder failure'),
	].map((failure) => [failure.message, failure] as const),
)('a read failure cannot turn an existing bundle into a new one: %s', async (_label, failure) => {
	const original = readFileSync(evidencePath, 'utf8');
	managerInternals.readEvidenceFile = async (file) => {
		if (file === evidencePath) throw failure;
		return originalEvidenceRead(file);
	};
	await expect(saveEvidence(directory, '1.1', note)).rejects.toBeInstanceOf(
		EvidenceBundleRecoveryError,
	);
	expect(readFileSync(evidencePath, 'utf8')).toBe(original);
});

test('compatible evidence appends without dropping or repeating an entry', async () => {
	await saveEvidence(directory, '1.1', note);
	const loaded = await loadEvidence(directory, '1.1');
	expect(loaded.status).toBe('found');
	expect(
		loaded.status === 'found' &&
			loaded.bundle.entries.map(({ type, summary }) => ({ type, summary })),
	).toEqual([
		{ type: 'review', summary: 'original approval' },
		{ type: 'note', summary: 'new note' },
	]);
});

function writeLegacyRetrospective() {
	writeFileSync(
		evidencePath,
		JSON.stringify({
			...note,
			type: 'retrospective',
			summary: 'legacy flat retrospective',
			phase_number: 1,
			total_tool_calls: 100,
			coder_revisions: 5,
			reviewer_rejections: 2,
			test_failures: 1,
			security_findings: 0,
			integration_issues: 0,
			task_count: 10,
			task_complexity: 'moderate',
			top_rejection_reasons: [],
			lessons_learned: [],
		}),
	);
}

test('append preserves a compatible flat retrospective', async () => {
	writeLegacyRetrospective();
	const updated = await saveEvidence(directory, '1.1', note);
	expect(updated.entries.map((entry) => entry.type)).toEqual([
		'retrospective',
		'note',
	]);
	const loaded = await loadEvidence(directory, '1.1', { migrate: false });
	expect(loaded).toEqual({ status: 'found', bundle: updated });
});

test('appends to a BOM-prefixed compatible bundle', async () => {
	const original = readFileSync(evidencePath, 'utf8');
	writeFileSync(evidencePath, '\uFEFF' + original);
	expect((await loadEvidence(directory, '1.1')).status).toBe('found');
	const updated = await saveEvidence(directory, '1.1', note);
	expect(updated.entries.map((entry) => entry.type)).toEqual([
		'review',
		'note',
	]);
});

test('migrates a BOM-prefixed flat retrospective', async () => {
	writeLegacyRetrospective();
	const legacy = readFileSync(evidencePath, 'utf8');
	writeFileSync(evidencePath, '\uFEFF' + legacy);
	const loaded = await loadEvidence(directory, '1.1');
	expect(loaded.status).toBe('found');
	expect(JSON.parse(readFileSync(evidencePath, 'utf8')).entries).toHaveLength(
		1,
	);
});

test('a delayed legacy read does not overwrite a concurrent append', async () => {
	writeLegacyRetrospective();
	const legacyBytes = readFileSync(evidencePath, 'utf8');
	const readStarted = Promise.withResolvers<void>();
	const resumeRead = Promise.withResolvers<void>();
	let delayNextRead = true;
	hookInternals.readCachedTextFile = async (file, directRead) => {
		if (file === evidencePath && delayNextRead) {
			delayNextRead = false;
			readStarted.resolve();
			await resumeRead.promise;
			return legacyBytes;
		}
		return originalRead(file, directRead);
	};
	const staleLoad = loadEvidence(directory, '1.1');
	await readStarted.promise;
	try {
		await saveEvidence(directory, '1.1', note);
	} finally {
		resumeRead.resolve();
		await staleLoad;
	}
	const loaded = await loadEvidence(directory, '1.1', { migrate: false });
	expect(
		loaded.status === 'found' &&
			loaded.bundle.entries.map((entry) => entry.type),
	).toEqual(['retrospective', 'note']);
});
