/**
 * Regression coverage for the bounded rejection diagnostics emitted by the
 * receipts-enabled Stage B handoff (#4346 TF-002).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ingestBackgroundStageBCompletion } from '../../../src/background/stage-b-gates';
import { canonicalWorkspaceIdentity } from '../../../src/scope/scope-binding';
import {
	recordReviewerScopeGenerationFile,
	startReviewerScopeGeneration,
} from '../../../src/state';
import { freezeClock } from '../../helpers/test-clock.js';
import {
	createDirectoryScopeFixture,
	type DirectoryScopeFixture,
	FROZEN_NOW,
	PARENT_SESSION_ID,
} from './stage-b-directory-scope-fixtures';

let fixture: DirectoryScopeFixture;
let restoreClock: () => void;

beforeEach(() => {
	restoreClock = freezeClock({ fixedNow: FROZEN_NOW });
	fixture = createDirectoryScopeFixture();
});

afterEach(() => {
	fixture.teardown();
	restoreClock();
});

function seedWorkspace(taskId: string, declaredFiles = ['src/a.ts']) {
	const baseline = fixture.baseline(['src/a.ts']);
	fixture.writeFile('src/a.ts', 'export const a = 2;\n');
	return fixture.coderRecord({
		taskId,
		callID: `coder-${taskId}`,
		baseline,
		declaredFiles,
	});
}

async function ingest(record: ReturnType<typeof seedWorkspace>) {
	return ingestBackgroundStageBCompletion({
		directory: fixture.directory,
		record,
		result: fixture.terminalResult,
		reviewerReceiptOptions: fixture.receiptsOptions(),
	});
}

function startGeneration(input: {
	taskId: string;
	callID: string;
	declaredFiles?: string[];
	background?: boolean;
}) {
	return startReviewerScopeGeneration({
		parentSessionID: PARENT_SESSION_ID,
		taskId: input.taskId,
		coderCallID: input.callID,
		background: input.background ?? true,
		declaredFiles: input.declaredFiles ?? ['src/a.ts'],
		captureDirectory: fixture.directory,
		workspaceIdentity:
			canonicalWorkspaceIdentity(fixture.directory) ?? 'ws:test',
		createdAt: FROZEN_NOW - 2_000,
	});
}

describe('receipts-enabled Stage B handoff diagnostics (#4346 TF-002)', () => {
	test('reports a missing generation', async () => {
		const record = seedWorkspace('1.40');

		const result = await ingest(record);

		expect(result.ok).toBe(false);
		expect(result.reason).toContain('generation missing or status invalid');
	});

	test('reports a generation that is not marked background', async () => {
		const taskId = '1.41';
		const callID = `coder-${taskId}`;
		const record = seedWorkspace(taskId);
		expect(
			startGeneration({ taskId, callID, background: false }),
		).not.toBeNull();

		const result = await ingest(record);

		expect(result.ok).toBe(false);
		expect(result.reason).toContain('generation is not background');
	});

	test('reports missing routed evidence when a valid generation has no routes', async () => {
		const taskId = '1.42';
		const callID = `coder-${taskId}`;
		const record = seedWorkspace(taskId);
		expect(startGeneration({ taskId, callID })).not.toBeNull();

		const result = await ingest(record);

		expect(result.ok).toBe(false);
		expect(result.reason).toContain('scope or routed evidence missing');
	});

	test('reports a declaration that differs from the generation scope', async () => {
		const taskId = '1.43';
		const callID = `coder-${taskId}`;
		const record = seedWorkspace(taskId, ['src/a.ts', 'src/other.ts']);
		expect(
			startGeneration({ taskId, callID, declaredFiles: ['src/a.ts'] }),
		).not.toBeNull();
		expect(
			recordReviewerScopeGenerationFile({
				parentSessionID: PARENT_SESSION_ID,
				taskId,
				coderCallID: callID,
				file: 'src/a.ts',
			}),
		).toBe(true);
		fixture.fingerprintRoutedFiles(taskId, callID, ['src/a.ts']);

		const result = await ingest(record);

		expect(result.ok).toBe(false);
		expect(result.reason).toContain(
			'declared scope differs from generation scope',
		);
	});

	test('reports a routed fingerprint that no longer matches the file', async () => {
		const taskId = '1.44';
		const callID = `coder-${taskId}`;
		const record = seedWorkspace(taskId);
		expect(startGeneration({ taskId, callID })).not.toBeNull();
		expect(
			recordReviewerScopeGenerationFile({
				parentSessionID: PARENT_SESSION_ID,
				taskId,
				coderCallID: callID,
				file: 'src/a.ts',
			}),
		).toBe(true);
		fixture.fingerprintRoutedFiles(taskId, callID, ['src/a.ts']);
		fixture.writeFile('src/a.ts', 'export const a = 3;\n');

		const result = await ingest(record);

		expect(result.ok).toBe(false);
		expect(result.reason).toContain('fingerprint content changed');
	});

	test('reports a routed file without a captured fingerprint', async () => {
		const taskId = '1.45';
		const callID = `coder-${taskId}`;
		const record = seedWorkspace(taskId);
		expect(startGeneration({ taskId, callID })).not.toBeNull();
		expect(
			recordReviewerScopeGenerationFile({
				parentSessionID: PARENT_SESSION_ID,
				taskId,
				coderCallID: callID,
				file: 'src/a.ts',
			}),
		).toBe(true);
		expect(await ingest(record)).toMatchObject({
			ok: false,
			consumed: false,
			reason: expect.stringContaining(
				'routed fingerprint identity could not be matched',
			),
		});
	});
});
