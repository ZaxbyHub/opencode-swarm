/**
 * #4204 — a record with pending closeout steps that an older version already
 * reduced to a summary (its bodies are gone): a pass of this version keeps it,
 * and the recovery still cleans the retained lane without a second merge.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	type BackgroundDelegationRecord,
	claimDelegationIngestion,
	clearLegacyCoderSettlementTransferPending,
	compactBackgroundDelegations,
	findByCorrelationId,
	_internals as pdInternals,
	recordDelegationIngestionResult,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import {
	resetStandardWorktreeIsolationState,
	_internals as worktreeInternals,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import {
	beginCoderSettlement,
	releaseCoderDispatchOwnership,
} from '../../../src/workflow/coder-settlement';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import {
	NOW,
	putRows,
	restoreNow,
	setNow,
} from './_compaction-over-budget-4204-helpers';
import { raiseSnapshotGitLimit } from './_git-snapshot-limit';

const TASK_ID = '4.2';
const CALL_ID = 'old-summary-call';
const ID = 'old-summary-coder';
const TRANSITION_ID = `coder:${CALL_ID}`;
const BRANCH = 'swarm/lane/old-summary';
const FILE = 'src/old-summary-feature.ts';
const realRemove = worktreeInternals.removeLandedWorktree;
const realMerge = worktreeInternals.attemptMergeBackFromDirty;

function git(directory: string, ...args: string[]): string {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdio: ['ignore', 'pipe', 'pipe'],
		encoding: 'utf8',
		timeout: 30_000,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(result.stderr || 'git failed');
	return result.stdout.trim();
}

describe('#4204 a summary of an older version with pending steps', () => {
	let directory = '';
	let lane = '';
	let cleanup = (): void => {};
	let restoreGitLimit = (): void => {};

	beforeEach(() => {
		setNow(NOW);
		restoreGitLimit = raiseSnapshotGitLimit();
		resetSwarmState();
		const safe = createSafeTestDir('bg-old-summary-4204-');
		directory = safe.dir;
		cleanup = safe.cleanup;
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		git(directory, 'init', '--initial-branch=main');
		git(directory, 'config', 'user.email', 'tests@example.invalid');
		git(directory, 'config', 'user.name', 'Tests');
		git(directory, 'config', 'core.autocrlf', 'false');
		git(directory, 'config', 'commit.gpgsign', 'false');
		fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
		git(directory, 'add', 'base.txt');
		git(directory, 'commit', '-m', 'test: seed repository');
		fs.appendFileSync(
			path.join(directory, '.git', 'info', 'exclude'),
			'\n.swarm/\n.swarm-worktrees/\n',
		);
		lane = path.join(directory, '.swarm-worktrees', 'lane-1');
		fs.mkdirSync(path.dirname(lane), { recursive: true });
		git(directory, 'worktree', 'add', '-b', BRANCH, lane, 'HEAD');
	});

	afterEach(() => {
		restoreNow();
		restoreGitLimit();
		worktreeInternals.removeLandedWorktree = realRemove;
		worktreeInternals.attemptMergeBackFromDirty = realMerge;
		releaseCoderDispatchOwnership(directory, TASK_ID, TRANSITION_ID);
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		cleanup();
	});

	const observer = () =>
		createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});

	/** A merged and consumed coder delegation whose lane could not be removed. */
	async function consumedWithRetainedLane(): Promise<void> {
		const session = ensureAgentSession('parent', 'architect', directory);
		session.currentTaskId = TASK_ID;
		session.lastCoderDelegationTaskId = TASK_ID;
		const baseline = captureWorkspaceSnapshot(lane);
		const worktree = {
			callID: CALL_ID,
			parentSessionId: 'parent',
			taskId: TASK_ID,
			planTaskId: TASK_ID,
			worktreePath: lane,
			branchName: BRANCH,
			worktreeId: 'lane-1',
			worktreeSessionId: ID,
			mergeStrategy: 'merge' as const,
			laneIndex: 0,
			worktreeDir: null,
		};
		await beginCoderSettlement({
			directory,
			taskId: TASK_ID,
			transitionId: TRANSITION_ID,
			actor: 'parent',
			expectedGeneration: 0,
			context: { declaredFiles: [FILE], baseline, workflowGeneration: 0 },
			worktree,
		});
		await recordPendingDelegation(directory, {
			correlationId: ID,
			jobId: 'old-summary-job',
			subagentSessionId: ID,
			parentSessionId: 'parent',
			callID: CALL_ID,
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			planTaskId: TASK_ID,
			evidenceTaskId: TASK_ID,
			workspace: baseline,
			taskChangeContext: { declaredFiles: [FILE], baseline },
			worktree,
		});
		fs.mkdirSync(path.join(lane, 'src'), { recursive: true });
		fs.writeFileSync(path.join(lane, FILE), 'export const x = 1;\n');
		worktreeInternals.removeLandedWorktree = async () => ({
			error: 'injected cleanup refusal',
		});
		await observer().event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'parent',
						text: `<task id="${ID}" state="completed"><task_result>done</task_result></task>`,
					},
				},
			},
		});
		await clearLegacyCoderSettlementTransferPending(directory, ID);
		const claim = await claimDelegationIngestion(directory, ID, {
			claimantId: 'recovery-fixture',
		});
		await recordDelegationIngestionResult(
			directory,
			ID,
			claim!.record.ingestion!.claimToken,
			true,
		);
		const cleanupObserver = observer();
		const prepared = await cleanupObserver.prepareAdvisories('parent');
		if (prepared) {
			await cleanupObserver.ackObservedAdvisories('parent', prepared.messages);
		}
	}

	test('is kept, and its retained lane is cleaned', async () => {
		await consumedWithRetainedLane();
		const full = findByCorrelationId(directory, ID)!;
		expect(full.status).toBe('consumed');
		expect(full.coderSettlement?.state).toBe('settled');
		expect(fs.existsSync(lane)).toBe(true);
		expect(pdInternals.closedRetentionClass(full, NOW)).toBe('step-held');

		// What the closed summary of an older version left of this record.
		const { taskChangeContext, prompt: _prompt, ...summary } = full;
		expect(taskChangeContext).toBeDefined();
		const strip = (result: BackgroundDelegationRecord['result']) => {
			const { text: _text, error: _error, ...rest } = result!;
			return rest;
		};
		summary.result = strip(full.result);
		summary.terminalResult = {
			...full.terminalResult!,
			result: strip(full.terminalResult!.result),
		};
		putRows(directory, [summary]);
		const pass = await compactBackgroundDelegations(directory, { force: true });
		expect(pass.status).toBe('compacted');
		const stored = findByCorrelationId(directory, ID)!;
		expect(stored).toEqual(summary);

		worktreeInternals.removeLandedWorktree = realRemove;
		let merges = 0;
		worktreeInternals.attemptMergeBackFromDirty = async (...args) => {
			merges += 1;
			return realMerge(...args);
		};
		const head = git(directory, 'rev-parse', 'HEAD');
		expect(await observer().reconcilePending(stored)).toBe(true);
		expect(fs.existsSync(lane)).toBe(false);
		expect(merges).toBe(0);
		expect(git(directory, 'rev-parse', 'HEAD')).toBe(head);
		expect(fs.readFileSync(path.join(directory, FILE), 'utf8')).toBe(
			'export const x = 1;\n',
		);
	}, 60_000);
});
