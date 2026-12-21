/**
 * Issue #4202 / #4234 PC-14 lane leg, FOREGROUND settlement path and the
 * lane-collision codes (R10-4, R12-1, R13-5).
 *
 * Harness: the real delegation gate dispatches coder A into a REAL standard
 * worktree lane (parallel execution profile, stubbed OpenCode session client,
 * a provisionWorktree stub that runs a real `git worktree add`), as the 4200
 * liveness-lanes suite does. A foreground-argument round B then owns the coder
 * WAL (real `beginCoderSettlement`), which supersedes A in the workflow.
 *
 * Foreground path: A's toolAfter settles through the lane merge-back
 * (`finishStandardWorktreeDispatch` -> `settleCoderDispatch`), which is refused
 * with CODER_SETTLEMENT_WAL_REPLACED at the lane's pre-merge provenance persist.
 * Asserted: the workflow is unchanged (nothing applied, nothing charged), round
 * B's WAL is untouched, the lane is preserved and the merge-failure advisory
 * names the WAL_REPLACED fence. A positive-control twin (no round B) proves the
 * same fixture settles A.
 *
 * Collision codes: while A's lane is registered, a same-task lane for round B is
 * refused with PREPROVISION_COLLISION_ACTIVE (tracked) or
 * PREPROVISION_COLLISION_AWAITING_MERGE (awaiting merge-back) in the same
 * process. After a simulated restart (in-memory maps empty) the REAL ownership
 * inspection finds A's durable owner and refuses with
 * STANDARD_WORKTREE_OWNER_PROTECTED; it is never mocked here.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import type { PluginConfig } from '../../../src/config';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	awaitingMergeByCallID,
	_internals as isolationInternals,
	precreateStandardWorktreeSession,
	resetStandardWorktreeIsolationState,
	standardWorktreeByCallID,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import {
	deleteStoredInputArgs,
	setStoredInputArgs,
} from '../../../src/hooks/guardrails/stored-input-args';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	beginCoderSettlement,
	_internals as settlementInternals,
	transferCoderSettlementToBackground,
} from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const TASK = '1.1';
const LANE_CHILD = 'lane-child-4202';
const LANE_BRANCH = 'swarm/lane/parent/1.1';
const CALL_A = 'lane-call-a';
const CALL_B = 'round-b-call';
const CASE_TIMEOUT_MS = 90_000;
const realProvision = isolationInternals.provisionWorktree;
const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'auto', merge_strategy: 'merge', deps_strategy: 'skip' },
} as PluginConfig;

function git(directory: string, args: string[]): string {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 20_000,
		maxBuffer: 1024 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0)
		throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
	return result.stdout.trim();
}

describe('superseded worktree-lane coder, foreground path and collisions (#4202 PC-14)', () => {
	let directory = '';
	let lane = '';
	let cleanup = (): void => {};
	let hook: ReturnType<typeof createDelegationGateHook>;
	let laneArgs: Record<string, unknown> = {};

	beforeEach(async () => {
		resetSwarmState();
		resetStandardWorktreeIsolationState();
		settlementInternals.liveDispatches.clear();
		({ dir: directory, cleanup } = createSafeTestDir('superseded-gate-4202-'));
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		git(directory, ['config', 'commit.gpgsign', 'false']);
		git(directory, ['config', 'core.autocrlf', 'false']);
		fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = 1;\n',
		);
		git(directory, ['add', '.']);
		git(directory, ['commit', '-m', 'seed']);
		fs.appendFileSync(
			path.join(directory, '.git', 'info', 'exclude'),
			'\n.swarm/\n.swarm-worktrees/\n',
		);
		await writeApprovedPlan(
			directory,
			[{ id: TASK, files: ['src/feature.ts'] }],
			{
				executionProfile: {
					parallelization_enabled: true,
					max_concurrent_tasks: 2,
					locked: true,
				},
			},
		);
		lane = path.join(directory, '.swarm-worktrees', 'lane-1');
		isolationInternals.provisionWorktree = async () => {
			git(directory, ['worktree', 'add', '-b', LANE_BRANCH, lane]);
			return {
				worktreePath: lane,
				branchName: LANE_BRANCH,
				purpose: 'lane',
				id: TASK,
				sessionId: 'parent',
			};
		};
		swarmState.opencodeClient = {
			session: { create: async () => ({ data: { id: LANE_CHILD } }) },
		} as unknown as typeof swarmState.opencodeClient;
		ensureAgentSession('parent', 'architect', directory).currentTaskId = TASK;
		const output = {
			args: {
				subagent_type: 'coder',
				task_id: TASK,
				prompt:
					'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
			} as Record<string, unknown>,
		};
		hook = createDelegationGateHook(config, directory);
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: CALL_A },
			output,
		);
		laneArgs = output.args;
		// The dispatch really went into the lane, which git knows.
		expect(output.args.task_id).toBe(LANE_CHILD);
		expect(git(directory, ['branch', '--list', LANE_BRANCH])).not.toBe('');
		expect(standardWorktreeByCallID.has(CALL_A)).toBe(true);
	}, CASE_TIMEOUT_MS);

	afterEach(() => {
		deleteStoredInputArgs(CALL_A);
		isolationInternals.provisionWorktree = realProvision;
		swarmState.opencodeClient = null;
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	const walFile = () =>
		path.join(directory, '.swarm', 'coder-settlements', `${TASK}.json`);

	async function workflow() {
		return getTaskWorkflowSnapshot(await readTaskEvidence(directory, TASK));
	}

	/** A's WAL is retired, then round B owns the WAL (supersedes coder A). */
	async function supersedeAByForegroundWal(): Promise<void> {
		await transferCoderSettlementToBackground({
			directory,
			taskId: TASK,
			transitionId: `coder:${CALL_A}`,
		});
		await beginCoderSettlement({
			directory,
			taskId: TASK,
			transitionId: `coder:${CALL_B}`,
			actor: 'parent',
			expectedGeneration: 0,
			context: {
				declaredFiles: ['src/feature.ts'],
				baseline: captureWorkspaceSnapshot(directory),
				workflowGeneration: 0,
			},
		});
	}

	async function completeA(): Promise<string> {
		fs.writeFileSync(
			path.join(lane, 'src', 'feature.ts'),
			'export const feature = 2;\n',
		);
		setStoredInputArgs(CALL_A, { ...laneArgs });
		try {
			await hook.toolAfter(
				{ tool: 'Task', sessionID: 'parent', callID: CALL_A },
				{ state: 'completed', output: 'implemented feature' },
			);
			return '';
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	function advisories(): string[] {
		return (
			ensureAgentSession('parent', 'architect', directory)
				.pendingAdvisoryMessages ?? []
		);
	}

	describe('foreground settlement path', () => {
		test(
			'positive control (no round B): A settles through the lane, so the fixture can settle',
			async () => {
				const before = await workflow();
				expect(before.openCoderDispatchId).toBe(`coder:${CALL_A}`);

				await completeA();

				const after = await workflow();
				expect(after.generation).toBe(before.generation + 1);
				expect(after.lastTransitionId).toBe(`coder:${CALL_A}`);
				expect(after.openCoderDispatchId).toBeUndefined();
				expect(JSON.parse(fs.readFileSync(walFile(), 'utf8'))).toMatchObject({
					state: 'COMMITTED',
					transitionId: `coder:${CALL_A}`,
				});
			},
			CASE_TIMEOUT_MS,
		);

		test(
			'WAL_REPLACED: round B owns the WAL; A is not settled, nothing is charged, B untouched, the lane is preserved',
			async () => {
				await supersedeAByForegroundWal();
				const before = await workflow();
				expect(before.openCoderDispatchId).toBe(`coder:${CALL_B}`);
				expect(before.supersededCoderDispatchIds).toContain(`coder:${CALL_A}`);
				const walBefore = fs.readFileSync(walFile(), 'utf8');

				const thrown = await completeA();

				// The refusal is the WAL_REPLACED fence, reached at the lane's pre-merge
				// provenance persist: nothing landed and the lane is preserved.
				expect(thrown).not.toBe('');
				expect(
					advisories().some(
						(m) =>
							m.startsWith(
								'STANDARD_WORKTREE_MERGE_FAILED: task 1.1 preserved at',
							) && m.includes('CODER_SETTLEMENT_WAL_REPLACED'),
					),
				).toBe(true);
				expect(fs.existsSync(lane)).toBe(true);
				expect(git(directory, ['branch', '--list', LANE_BRANCH])).not.toBe('');
				expect(
					fs.readFileSync(path.join(directory, 'src', 'feature.ts'), 'utf8'),
				).toBe('export const feature = 1;\n');

				// Not settled and not charged: the workflow is untouched.
				const after = await workflow();
				expect(after).toEqual(before);
				expect(after.retryCount).toBe(before.retryCount);
				expect(after.retryProvenance).toEqual(before.retryProvenance);
				expect(after.settledTransitionKeys).toEqual(
					before.settledTransitionKeys,
				);
				expect(after.lastTransitionId).toBe(before.lastTransitionId);
				expect(after.generation).toBe(before.generation);
				expect(after.openCoderDispatchId).toBe(`coder:${CALL_B}`);
				// Round B's WAL is byte-for-byte untouched.
				expect(fs.readFileSync(walFile(), 'utf8')).toBe(walBefore);
			},
			CASE_TIMEOUT_MS,
		);
	});

	describe('lane collision codes while round A holds the lane', () => {
		const precreateB = () =>
			precreateStandardWorktreeSession({
				config,
				directory,
				parentSessionID: 'parent',
				callID: CALL_B,
				taskId: TASK,
				outputArgs: {},
			});

		test(
			'same process, A tracked: PREPROVISION_COLLISION_ACTIVE and A survives',
			async () => {
				await expect(precreateB()).rejects.toThrow(
					'PREPROVISION_COLLISION_ACTIVE',
				);
				expect(fs.existsSync(lane)).toBe(true);
				expect(git(directory, ['branch', '--list', LANE_BRANCH])).not.toBe('');
				expect(standardWorktreeByCallID.has(CALL_A)).toBe(true);
			},
			CASE_TIMEOUT_MS,
		);

		test(
			'same process, A awaiting merge-back: PREPROVISION_COLLISION_AWAITING_MERGE and A survives',
			async () => {
				const tracked = standardWorktreeByCallID.get(CALL_A);
				expect(tracked).toBeDefined();
				standardWorktreeByCallID.delete(CALL_A);
				awaitingMergeByCallID.set(CALL_A, {
					callID: CALL_A,
					parentSessionID: 'parent',
					taskId: tracked?.taskId ?? TASK,
					branch: LANE_BRANCH,
					worktreePath: lane,
					mergeStrategy: 'merge',
					queuedAt: 1_700_000_000_000,
				});
				await expect(precreateB()).rejects.toThrow(
					'PREPROVISION_COLLISION_AWAITING_MERGE',
				);
				expect(fs.existsSync(lane)).toBe(true);
				expect(git(directory, ['branch', '--list', LANE_BRANCH])).not.toBe('');
			},
			CASE_TIMEOUT_MS,
		);

		test(
			'after a simulated restart (empty in-memory maps): STANDARD_WORKTREE_OWNER_PROTECTED from the real durable ownership inspection, lane untouched',
			async () => {
				// Restart: every in-memory registry is empty; only the durable owner
				// written by A's real precreate remains.
				resetStandardWorktreeIsolationState();
				expect(standardWorktreeByCallID.size).toBe(0);
				expect(awaitingMergeByCallID.size).toBe(0);
				swarmState.opencodeClient = {
					session: { create: async () => ({ data: { id: 'child-after' } }) },
				} as unknown as typeof swarmState.opencodeClient;

				await expect(precreateB()).rejects.toThrow(
					'STANDARD_WORKTREE_OWNER_PROTECTED',
				);
				// No destructive cleanup and no re-provisioning happened.
				expect(fs.existsSync(path.join(lane, '.git'))).toBe(true);
				expect(git(directory, ['branch', '--list', LANE_BRANCH])).not.toBe('');
				expect(
					git(directory, ['worktree', 'list', '--porcelain'])
						.split('\n')
						.filter((line) => line.startsWith('worktree ')).length,
				).toBe(2);
			},
			CASE_TIMEOUT_MS,
		);
	});
});
