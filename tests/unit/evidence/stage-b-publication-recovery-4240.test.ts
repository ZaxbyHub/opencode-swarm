import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	readAuthenticatedFiles,
	taskEvidenceBinding,
	taskEvidencePairPaths,
	writeAuthenticatedFiles,
	writeAuthenticatedRecordSync,
	writeTaskEvidencePair,
} from '../../../src/evidence/authenticated-file.js';
import {
	repairTaskGateEvidence,
	TASK_GATE_REQUIREMENTS_RECONSTRUCTION_SENTINEL,
} from '../../../src/evidence/task-gate-repair.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import {
	drainFixtureCleanups,
	makeProject,
	writeFlatEvidence,
	writeHeadlessChain,
	writeRepairPlan,
	writeValidChain,
} from '../../helpers/stage-b-forgery-fixtures.js';

const TASK_ID = '1.1';
const RECORD_PATH = '.swarm/evidence/recovery-record.json';
const cleanups: Array<() => void> = [];

function isolatedProject(prefix: string): string {
	const env = createIsolatedTestEnv();
	cleanups.push(env.cleanup);
	return makeProject(prefix);
}

function findEntry(root: string, name: string): string | null {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const entry of entries) {
		const candidate = path.join(root, entry.name);
		if (entry.name === name) return candidate;
		if (entry.isDirectory()) {
			const found = findEntry(candidate, name);
			if (found) return found;
		}
	}
	return null;
}

function headPath(configDir: string): string {
	const directory = findEntry(configDir, 'stage-b-evidence-heads');
	if (!directory)
		throw new Error('authenticated head directory was not created');
	const head = fs
		.readdirSync(directory)
		.find((entry) => entry.endsWith('.json'));
	if (!head) throw new Error('authenticated head was not created');
	return path.join(directory, head);
}

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
	drainFixtureCleanups();
});

describe('#4240 Stage-B publication and recovery', () => {
	test('R3: missing key refuses repair and preserves an existing head', async () => {
		const env = createIsolatedTestEnv();
		cleanups.push(env.cleanup);
		const directory = makeProject('stage-b-r3-auth-failed-');
		const taskId = '1.1';
		writeRepairPlan(directory, taskId);
		const paths = taskEvidencePairPaths(taskId);
		await writeTaskEvidencePair(
			directory,
			taskId,
			Buffer.from(
				JSON.stringify({ taskId, required_gates: ['reviewer'], gates: {} }),
			),
			Buffer.from('[]\n'),
		);
		const existingHead = headPath(env.configDir);
		const keyFile = findEntry(env.configDir, 'stage-b-evidence-auth.key');
		if (!keyFile) throw new Error('authenticated key was not created');
		fs.unlinkSync(keyFile);

		expect(() =>
			readAuthenticatedFiles(taskEvidenceBinding(directory, taskId), paths),
		).toThrow(/AUTHENTICATION_FAILED/);
		const result = await repairTaskGateEvidence(
			{ task_id: taskId, reason: 'recover authenticated evidence safely' },
			directory,
		);

		expect(result.success).toBe(false);
		expect(result.message).toMatch(/AUTH_FAILED/);
		expect(fs.existsSync(existingHead)).toBe(true);
	});

	test('R3: truly headless legacy pair is quarantined, not authenticated', async () => {
		const env = createIsolatedTestEnv();
		cleanups.push(env.cleanup);
		const directory = makeProject('stage-b-r3-legacy-');
		const taskId = '1.1';
		writeRepairPlan(directory, taskId);
		writeFlatEvidence(directory, taskId, {
			taskId,
			required_gates: ['reviewer'],
			gates: {},
		});
		writeHeadlessChain(directory, taskId);

		const result = await repairTaskGateEvidence(
			{ task_id: taskId, reason: 'quarantine unsigned legacy evidence' },
			directory,
		);

		expect(result.success).toBe(false);
		expect(result.quarantine_path).toBeTruthy();
		expect(findEntry(env.configDir, 'stage-b-evidence-heads')).toBeNull();
	});

	test('R5: synchronous authenticated publication fsyncs file data', () => {
		const directory = isolatedProject('stage-b-r5-fsync-');
		const fsync = spyOn(fs, 'fsyncSync');
		try {
			writeAuthenticatedRecordSync(
				{
					projectRoot: directory,
					taskId: 'sync-record',
					phase: '1',
					recordFamily: 'test-record',
					relativePath: RECORD_PATH,
				},
				RECORD_PATH,
				Buffer.from('durable bytes'),
			);
			expect(fsync).toHaveBeenCalled();
		} finally {
			fsync.mockRestore();
		}
	});

	test('R1: successful authenticated rewrite advances the head and round-trips', async () => {
		const env = createIsolatedTestEnv();
		cleanups.push(env.cleanup);
		const directory = makeProject('stage-b-r1-counter-');
		const binding = taskEvidenceBinding(directory, TASK_ID);
		const paths = taskEvidencePairPaths(TASK_ID);
		await writeAuthenticatedFiles(binding, [
			{ path: paths[0]!, bytes: Buffer.from('old flat bytes') },
			{ path: paths[1]!, bytes: Buffer.from('old chain bytes') },
		]);
		const file = headPath(env.configDir);
		const counterBefore = (
			JSON.parse(fs.readFileSync(file, 'utf8')) as { counter: number }
		).counter;

		await writeAuthenticatedFiles(binding, [
			{ path: paths[0]!, bytes: Buffer.from('new flat bytes') },
			{ path: paths[1]!, bytes: Buffer.from('new chain bytes') },
		]);

		const counterAfter = (
			JSON.parse(fs.readFileSync(file, 'utf8')) as { counter: number }
		).counter;
		expect(counterAfter).toBe(counterBefore + 1);
		expect(
			readAuthenticatedFiles(binding, paths).map((member) =>
				member.bytes?.toString(),
			),
		).toEqual(['new flat bytes', 'new chain bytes']);
	});

	test('R2: repaired flat evidence is covered by the newly committed head', async () => {
		const directory = isolatedProject('stage-b-r2-repair-publication-');
		const taskId = '1.1';
		writeRepairPlan(directory, taskId);
		await writeValidChain(directory, taskId);
		const paths = taskEvidencePairPaths(taskId);
		const legacy = {
			taskId,
			required_gates: [
				TASK_GATE_REQUIREMENTS_RECONSTRUCTION_SENTINEL,
				'reviewer',
			],
			gates: {},
		};
		await writeTaskEvidencePair(
			directory,
			taskId,
			Buffer.from(JSON.stringify(legacy)),
			fs.readFileSync(path.join(directory, ...paths[1]!.split('/'))),
		);

		const result = await repairTaskGateEvidence(
			{ task_id: taskId, reason: 'rebuild marked task gate evidence' },
			directory,
		);

		expect(result.success).toBe(true);
		expect(result.repaired).toBe(true);
		const members = readAuthenticatedFiles(
			taskEvidenceBinding(directory, taskId),
			paths,
		);
		expect(members[0]?.bytes).not.toBeNull();
		const repairedGates = JSON.parse(members[0]!.bytes!.toString())
			.required_gates as string[];
		expect(repairedGates).not.toContain(
			TASK_GATE_REQUIREMENTS_RECONSTRUCTION_SENTINEL,
		);
		expect(repairedGates).toContain('reviewer');
	});
});
