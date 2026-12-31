/** Issue #2402 — exact-identity legacy WAL transfer to background ownership. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import {
	beginCoderSettlement,
	releaseCoderDispatchOwnership,
	transferCoderSettlementToBackground,
} from '../../../src/workflow/coder-settlement';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { git } from '../../helpers/stale-worktree-2236';

describe('coder settlement background ownership transfer', () => {
	let directory = '';
	let cleanup = (): void => {};
	const taskId = '1.1';
	const transitionId = 'coder:call-1';

	beforeEach(() => {
		const safe = createSafeTestDir('coder-background-transfer-');
		directory = safe.dir;
		cleanup = safe.cleanup;
	});

	afterEach(() => {
		releaseCoderDispatchOwnership(directory, taskId, transitionId);
		cleanup();
	});

	async function begin(worktreePath?: string): Promise<void> {
		await beginCoderSettlement({
			directory,
			taskId,
			transitionId,
			actor: 'test',
			expectedGeneration: 0,
			context: {
				declaredFiles: ['src/feature.ts'],
				workflowGeneration: 0,
				baseline: worktreePath
					? captureWorkspaceSnapshot(worktreePath)
					: {
							directory,
							gitHead: 'a'.repeat(40),
							dirtyHash: null,
							prHeadSha: null,
							scope: null,
							changedFiles: [],
						},
			},
			...(worktreePath
				? {
						worktree: {
							callID: 'call-1',
							parentSessionId: 'parent',
							taskId,
							planTaskId: taskId,
							worktreePath,
							branchName: 'swarm/lane/1.1',
							worktreeId: 'lane-1',
							worktreeSessionId: 'child',
							mergeStrategy: 'merge' as const,
							laneIndex: 0,
							worktreeDir: null,
						},
					}
				: {}),
		});
	}

	function readWal(): Record<string, unknown> {
		return JSON.parse(
			fs.readFileSync(
				path.join(directory, '.swarm', 'coder-settlements', `${taskId}.json`),
				'utf8',
			),
		) as Record<string, unknown>;
	}

	test('is exact-identity and idempotent', async () => {
		await begin();
		await expect(
			transferCoderSettlementToBackground({
				directory,
				taskId,
				transitionId: 'coder:foreign-call',
			}),
		).rejects.toThrow('CODER_SETTLEMENT_WAL_REPLACED');
		expect(readWal().state).toBe('DISPATCHED');

		expect(
			await transferCoderSettlementToBackground({
				directory,
				taskId,
				transitionId,
			}),
		).toBe('transferred');
		expect(
			await transferCoderSettlementToBackground({
				directory,
				taskId,
				transitionId,
			}),
		).toBe('already-terminal');
	});

	test('opens the coder round on the durable workflow and keeps it open across the background transfer (#4170)', async () => {
		// The real dispatch producer is the only writer of openCoderDispatchId:
		// background completion admission (stage-b-gates) answers the current
		// round only when this field names `coder:<callID>`.
		await begin();
		const readWorkflow = (): Record<string, unknown> =>
			(
				JSON.parse(
					fs.readFileSync(
						path.join(directory, '.swarm', 'evidence', `${taskId}.json`),
						'utf8',
					),
				) as { workflow: Record<string, unknown> }
			).workflow;
		expect(readWorkflow().lastOutcome).toBe('dispatch_attempted');
		expect(readWorkflow().openCoderDispatchId).toBe(transitionId);

		expect(
			await transferCoderSettlementToBackground({
				directory,
				taskId,
				transitionId,
			}),
		).toBe('transferred');
		// The transfer aborts the WAL without a workflow transition, so the
		// background settlement still finds its round open.
		expect(readWorkflow().openCoderDispatchId).toBe(transitionId);
	});

	test('does not physically clean a background-owned worktree', async () => {
		git(directory, ['init', '--initial-branch=main']);
		git(directory, ['config', 'user.email', 'tests@example.invalid']);
		git(directory, ['config', 'user.name', 'Tests']);
		git(directory, ['config', 'core.autocrlf', 'false']);
		git(directory, ['config', 'commit.gpgsign', 'false']);
		fs.writeFileSync(path.join(directory, 'baseline.txt'), 'base\n');
		git(directory, ['add', 'baseline.txt']);
		git(directory, ['commit', '-m', 'background worktree baseline']);
		const worktreePath = path.join(directory, 'background-worktree');
		git(directory, ['worktree', 'add', '-b', 'swarm/lane/1.1', worktreePath]);
		fs.writeFileSync(path.join(worktreePath, 'preserved.txt'), 'owned\n');
		await begin(worktreePath);

		await transferCoderSettlementToBackground({
			directory,
			taskId,
			transitionId,
		});

		expect(
			fs.readFileSync(path.join(worktreePath, 'preserved.txt'), 'utf8'),
		).toBe('owned\n');
		expect(readWal()).toMatchObject({
			state: 'ABORTED',
			cleanupComplete: true,
		});
	});

	test('fails closed without mutating a PREPARED settlement', async () => {
		await begin();
		const walPath = path.join(
			directory,
			'.swarm',
			'coder-settlements',
			`${taskId}.json`,
		);
		const serialized = JSON.stringify({
			...readWal(),
			state: 'PREPARED',
			observedFiles: [],
			accepted: false,
			testEngineerExempt: false,
			settlementFailed: false,
		});
		fs.writeFileSync(walPath, serialized);
		// #4240: re-seal the head over the patched WAL bytes.
		commitWorkflowWalHead(
			'coder-settlement',
			walPath,
			taskId,
			Buffer.from(serialized),
		);

		await expect(
			transferCoderSettlementToBackground({
				directory,
				taskId,
				transitionId,
			}),
		).rejects.toThrow('CODER_SETTLEMENT_IN_PROGRESS');
		expect(readWal().state).toBe('PREPARED');
	});
});
