/**
 * Issue #4202 / #4234 PC-14 lane leg, OBSERVER settlement path.
 *
 * A worktree-lane coder (round A, tracked, 2.4+ legacy-dialect record shape:
 * the lane's pending delegation row + an open `coder:<A>` round) is superseded
 * by a newer coder round B. A's completion then arrives at the real background
 * completion observer. The observer's `settleCoder` tries to merge the lane
 * BEFORE ingestion (R4-5 ordering), so the lane's changes may land; the
 * invariant under test is only the "not ingested" core (R13-5, R14-4):
 *   no coder evidence applied, no workflow transition from A, nothing charged
 *   (retryCount / retryProvenance / settledTransitionKeys / lastTransitionId /
 *   generation / openCoderDispatchId all unchanged). The ingestion-row state is
 *   deliberately never asserted.
 *
 * "2.4+ legacy dialect" is represented here by the record shape (a lane row
 * with a `coder:<call>` round), not by host setup.
 *
 * A positive-control twin (same fixture, no round B) proves the fixture can
 * ingest: without it the not-ingested assertions could pass for an unrelated
 * early exit (cleanup debt, identity mismatch, handoff failure).
 *
 * Revert checks: removing the `supersededCoderDispatchIds` refusal in
 * stage-b-gates.ts makes the superseded control case ingest (generation +1,
 * lastTransitionId `background-coder:*`); removing the WAL_REPLACED throw in
 * transferCoderSettlementToBackground makes the WAL_REPLACED case clobber
 * round B's WAL. The overlap case is PRESERVING (its early return exists at
 * base).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	findByCorrelationId,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { resetStandardWorktreeIsolationState } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import {
	beginCoderSettlement,
	releaseCoderDispatchOwnership,
	transferCoderSettlementToBackground,
} from '../../../src/workflow/coder-settlement';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const TASK_ID = '4.2';
const CALL_A = 'lane-call-a';
const CALL_B = 'round-b-call';
const CORRELATION_ID = 'lane-coder-a';
const TRANSITION_A = `coder:${CALL_A}`;
const TRANSITION_B = `coder:${CALL_B}`;
const BRANCH = 'swarm/lane/superseded-a';
const LANE_FILE = 'src/lane-feature.ts';
const LANE_BYTES = 'export const laneFeature = true;\n';
const CASE_TIMEOUT_MS = 90_000;

function git(directory: string, args: string[]): string {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 30_000,
		maxBuffer: 256 * 1024,
		windowsHide: true,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(
			result.stderr || result.stdout || `git exited ${result.status}`,
		);
	}
	return result.stdout.trim();
}

describe('superseded worktree-lane coder is never ingested (#4202 PC-14, observer path)', () => {
	let directory = '';
	let worktreePath = '';
	let cleanup = (): void => {};

	beforeEach(() => {
		resetSwarmState();
		const safe = createSafeTestDir('superseded-lane-4202-');
		directory = safe.dir;
		cleanup = safe.cleanup;
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		git(directory, ['init', '--initial-branch=main']);
		git(directory, ['config', 'user.email', 'tests@example.invalid']);
		git(directory, ['config', 'user.name', 'Tests']);
		git(directory, ['config', 'core.autocrlf', 'false']);
		git(directory, ['config', 'commit.gpgsign', 'false']);
		fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
		fs.writeFileSync(path.join(directory, 'shared.txt'), 'shared\n');
		fs.writeFileSync(path.join(directory, 'other.txt'), 'other\n');
		git(directory, ['add', '.']);
		git(directory, ['commit', '-m', 'test: seed repository']);
		fs.appendFileSync(
			path.join(directory, '.git', 'info', 'exclude'),
			'\n.swarm/\n.swarm-worktrees/\n',
		);
		worktreePath = path.join(directory, '.swarm-worktrees', 'lane-1');
		fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
		git(directory, ['worktree', 'add', '-b', BRANCH, worktreePath, 'HEAD']);
	});

	afterEach(() => {
		releaseCoderDispatchOwnership(directory, TASK_ID, TRANSITION_A);
		releaseCoderDispatchOwnership(directory, TASK_ID, TRANSITION_B);
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		cleanup();
	});

	/** Round A: a tracked lane coder that has edited `files` in its lane. */
	async function startLaneRoundA(extraLaneFiles: string[] = []): Promise<void> {
		const session = ensureAgentSession('parent', 'architect', directory);
		session.currentTaskId = TASK_ID;
		session.lastCoderDelegationTaskId = TASK_ID;
		const baseline = captureWorkspaceSnapshot(worktreePath);
		const declaredFiles = [LANE_FILE, ...extraLaneFiles];
		const descriptor = {
			callID: CALL_A,
			parentSessionId: 'parent',
			taskId: TASK_ID,
			planTaskId: TASK_ID,
			worktreePath,
			branchName: BRANCH,
			worktreeId: 'lane-1',
			worktreeSessionId: CORRELATION_ID,
			mergeStrategy: 'merge' as const,
			laneIndex: 0,
			worktreeDir: null,
		};
		await beginCoderSettlement({
			directory,
			taskId: TASK_ID,
			transitionId: TRANSITION_A,
			actor: 'parent',
			expectedGeneration: 0,
			context: { declaredFiles, baseline, workflowGeneration: 0 },
			worktree: descriptor,
		});
		await recordPendingDelegation(directory, {
			correlationId: CORRELATION_ID,
			jobId: 'lane-job-a',
			subagentSessionId: CORRELATION_ID,
			parentSessionId: 'parent',
			callID: CALL_A,
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			planTaskId: TASK_ID,
			evidenceTaskId: TASK_ID,
			workspace: baseline,
			taskChangeContext: {
				declaredFiles,
				baseline,
				workflowGeneration: 0,
			},
			worktree: descriptor,
		});
		fs.mkdirSync(path.join(worktreePath, 'src'), { recursive: true });
		fs.writeFileSync(path.join(worktreePath, LANE_FILE), LANE_BYTES);
		for (const file of extraLaneFiles) {
			fs.writeFileSync(path.join(worktreePath, file), `lane edit of ${file}\n`);
		}
	}

	/** Round B supersedes A without owning the WAL (the D.4 shape). */
	async function supersedeByTransition(): Promise<void> {
		// A's WAL is retired first (its ownership moved to the durable row).
		await transferCoderSettlementToBackground({
			directory,
			taskId: TASK_ID,
			transitionId: TRANSITION_A,
		});
		await transitionTaskWorkflowEvidence(directory, TASK_ID, {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: TRANSITION_B,
		});
	}

	/** Round B owns the coder WAL through the real begin API. */
	async function supersedeByForegroundWal(): Promise<void> {
		await transferCoderSettlementToBackground({
			directory,
			taskId: TASK_ID,
			transitionId: TRANSITION_A,
		});
		await beginCoderSettlement({
			directory,
			taskId: TASK_ID,
			transitionId: TRANSITION_B,
			actor: 'parent',
			expectedGeneration: 0,
			context: {
				declaredFiles: [LANE_FILE],
				baseline: captureWorkspaceSnapshot(directory),
				workflowGeneration: 0,
			},
		});
	}

	async function workflow() {
		return getTaskWorkflowSnapshot(await readTaskEvidence(directory, TASK_ID));
	}

	function walFile(): string {
		return path.join(
			directory,
			'.swarm',
			'coder-settlements',
			`${TASK_ID}.json`,
		);
	}

	function observer() {
		return createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
	}

	async function deliverCompletionOfA(): Promise<void> {
		await observer().event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'parent',
						text:
							`<task id="${CORRELATION_ID}" state="completed">` +
							'<task_result>done</task_result></task>',
					},
				},
			},
		});
	}

	/** The not-ingested / not-charged core, against the pre-completion snapshot. */
	function expectNothingFromA(
		before: Awaited<ReturnType<typeof workflow>>,
		after: Awaited<ReturnType<typeof workflow>>,
	): void {
		expect(after.retryCount).toBe(before.retryCount);
		expect(after.retryProvenance).toEqual(before.retryProvenance);
		expect(after.settledTransitionKeys).toEqual(before.settledTransitionKeys);
		expect(after.supersededCoderDispatchIds).toEqual(
			before.supersededCoderDispatchIds,
		);
		expect(after.generation).toBe(before.generation);
		expect(after.openCoderDispatchId).toBe(before.openCoderDispatchId);
		expect(after.lastTransitionId).toBe(before.lastTransitionId);
		expect(after.lastOutcome).toBe(before.lastOutcome);
		expect(after.state).toBe(before.state);
		expect(after.lastTransitionId ?? '').not.toContain('background-coder:');
		// Nothing about A at all landed in the workflow (full-snapshot equality).
		expect(after).toEqual(before);
	}

	test(
		'positive control (no round B): A lands and IS ingested, so the fixture can ingest',
		async () => {
			await startLaneRoundA();
			const headBefore = git(directory, ['rev-parse', 'HEAD']);
			const before = await workflow();
			expect(before.openCoderDispatchId).toBe(TRANSITION_A);

			await deliverCompletionOfA();

			expect(fs.readFileSync(path.join(directory, LANE_FILE), 'utf8')).toBe(
				LANE_BYTES,
			);
			expect(git(directory, ['rev-parse', 'HEAD'])).toBe(headBefore);
			const after = await workflow();
			expect(after.lastTransitionId).toBe(`background-coder:${CORRELATION_ID}`);
			expect(after.generation).toBe(before.generation + 1);
			expect(after.openCoderDispatchId).toBeUndefined();
			expect(after.settledTransitionKeys).toContain(
				`background-coder:${CORRELATION_ID}#accepted_mutation`,
			);
		},
		CASE_TIMEOUT_MS,
	);

	test(
		'superseded A, clean primary: the lane may land but A is not ingested and nothing is charged',
		async () => {
			await startLaneRoundA();
			await supersedeByTransition();
			const before = await workflow();
			expect(before.openCoderDispatchId).toBe(TRANSITION_B);
			expect(before.supersededCoderDispatchIds).toContain(TRANSITION_A);

			await deliverCompletionOfA();

			// Execution got past the lane merge (R4-5 ordering): the lane's file is
			// in the primary tree, yet the completion was refused at ingestion.
			expect(fs.readFileSync(path.join(directory, LANE_FILE), 'utf8')).toBe(
				LANE_BYTES,
			);
			expectNothingFromA(before, await workflow());
		},
		CASE_TIMEOUT_MS,
	);

	test(
		'control: an unstaged primary change on a path A did not change; HEAD is at the fork point; A lands, is not ingested and not charged',
		async () => {
			await startLaneRoundA();
			await supersedeByTransition();
			const forkPoint = git(directory, ['rev-parse', 'HEAD']);
			expect(git(directory, ['rev-parse', `${BRANCH}~0`])).toBe(forkPoint);
			fs.writeFileSync(path.join(directory, 'other.txt'), 'user edit\n');
			const before = await workflow();

			await deliverCompletionOfA();

			// Lane A's changes are present in the primary working tree.
			expect(fs.readFileSync(path.join(directory, LANE_FILE), 'utf8')).toBe(
				LANE_BYTES,
			);
			// The user's unrelated unstaged edit survives, HEAD did not move.
			expect(fs.readFileSync(path.join(directory, 'other.txt'), 'utf8')).toBe(
				'user edit\n',
			);
			expect(git(directory, ['rev-parse', 'HEAD'])).toBe(forkPoint);
			expectNothingFromA(before, await workflow());
		},
		CASE_TIMEOUT_MS,
	);

	test(
		'overlap (preserving): a dirty primary path that lane A also changed blocks the landing; lane preserved, not ingested, no charge',
		async () => {
			await startLaneRoundA(['shared.txt']);
			await supersedeByTransition();
			fs.writeFileSync(path.join(directory, 'shared.txt'), 'user edit\n');
			const before = await workflow();

			await deliverCompletionOfA();

			// Nothing landed: the lane is preserved with its commit-able content and
			// the user's dirty path is untouched.
			expect(fs.existsSync(worktreePath)).toBe(true);
			expect(git(directory, ['branch', '--list', BRANCH])).not.toBe('');
			expect(fs.existsSync(path.join(directory, LANE_FILE))).toBe(false);
			expect(fs.readFileSync(path.join(directory, 'shared.txt'), 'utf8')).toBe(
				'user edit\n',
			);
			expect(
				findByCorrelationId(directory, CORRELATION_ID)?.coderSettlement?.state,
			).toBe('preserved');
			expectNothingFromA(before, await workflow());
		},
		CASE_TIMEOUT_MS,
	);

	test(
		'WAL_REPLACED: a foreground-argument round B owns the coder WAL; A is not ingested, not charged, B untouched, and the outcome names /swarm recover',
		async () => {
			await startLaneRoundA();
			await supersedeByForegroundWal();
			const before = await workflow();
			expect(before.openCoderDispatchId).toBe(TRANSITION_B);
			const walBefore = fs.readFileSync(walFile(), 'utf8');
			expect(JSON.parse(walBefore)).toMatchObject({
				state: 'DISPATCHED',
				transitionId: TRANSITION_B,
			});

			const obs = observer();
			await obs.event({
				event: {
					type: 'message.part.updated',
					properties: {
						part: {
							type: 'text',
							synthetic: true,
							sessionID: 'parent',
							text:
								`<task id="${CORRELATION_ID}" state="completed">` +
								'<task_result>done</task_result></task>',
						},
					},
				},
			});

			// Round B still owns its WAL, byte for byte.
			expect(fs.readFileSync(walFile(), 'utf8')).toBe(walBefore);
			expectNothingFromA(before, await workflow());
			// The recorded manual_recovery outcome reaches the parent and names the
			// recovery command.
			const prepared = await obs.prepareAdvisories('parent');
			expect(prepared).not.toBeNull();
			const text = (prepared?.messages ?? []).join('\n');
			expect(text).toContain('/swarm recover');
			expect(text).toContain('requires manual recovery');
		},
		CASE_TIMEOUT_MS,
	);
});
