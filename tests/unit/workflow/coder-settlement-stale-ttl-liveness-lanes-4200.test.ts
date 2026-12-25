/**
 * PR #4200 round 5 (#4199): the stale-ttl liveness veto must see a coder
 * running in a worktree lane. The lane child session is created by
 * precreateStandardWorktreeSession with the LANE path as its directory, so
 * its `owningProjectKey` names the lane, not the project; a project filter
 * on that key dropped every lane coder from the guard.
 *
 * A real delegation-gate coder dispatch into a standard worktree lane (a
 * parallel execution profile, a stubbed OpenCode session client, and a
 * provisionWorktree stub that runs a real `git worktree add`) creates the
 * in-process claim and the lane child session. The settlement clock and the
 * TTL come from the coder-settlement `_internals` seams.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	_internals as isolationInternals,
	resetStandardWorktreeIsolationState,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import {
	deleteStoredInputArgs,
	setStoredInputArgs,
} from '../../../src/hooks/guardrails/stored-input-args';
import { hydrationProjectKey } from '../../../src/session/hydration-ownership';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	CODER_LIVENESS_QUIET_MS,
	recoverCoderSettlement,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const MIN = 60_000;
const TTL_MS = 2 * 60 * MIN;
const LANE_CHILD = 'lane-child';
/**
 * Explicit per-test (and setup) budget: these tests run real git worktree
 * commands, and recovery cleanup runs the production 5 s probeBranchExists
 * spawn. One loaded-host run took 16.7 s for a single test, so the budget
 * leaves room above that instead of relying on the runner's default.
 */
const LANE_TEST_TIMEOUT_MS = 60_000;
const realNow = settlementInternals.now;
const realResolveTtl = settlementInternals.resolveDispatchStaleTtlMs;
const realProvision = isolationInternals.provisionWorktree;
const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'auto', merge_strategy: 'merge', deps_strategy: 'skip' },
} as PluginConfig;

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 10_000,
		maxBuffer: 1024 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0)
		throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
}

function walJson(directory: string): Record<string, unknown> {
	return JSON.parse(
		fs.readFileSync(
			path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
			'utf8',
		),
	) as Record<string, unknown>;
}

describe('stale-ttl liveness veto sees worktree-lane coders (#4200 round 5)', () => {
	let directory = '';
	let lane = '';
	let cleanup = (): void => {};
	/** The injected settlement clock: the claim is just past the TTL. */
	let nowMs = 0;
	let hook: ReturnType<typeof createDelegationGateHook>;
	let laneArgs: Record<string, unknown> = {};

	const claimHeld = (): boolean =>
		settlementInternals.liveDispatches.has(
			settlementInternals.dispatchKey(
				directory,
				'1.1',
				String(walJson(directory).transitionId),
			),
		);

	/** The lane child, last active `idleMs` ago on the settlement clock. */
	function laneCoder(idleMs: number) {
		const s = swarmState.agentSessions.get(LANE_CHILD);
		if (s === undefined) throw new Error('lane child session missing');
		s.lastToolCallTime = nowMs - idleMs;
		s.lastAgentEventTime = nowMs - idleMs;
		s.lastToolCompletionTime = nowMs - idleMs;
		return s;
	}

	async function expectVetoed(fragment: string): Promise<void> {
		let message = '';
		try {
			await recoverCoderSettlement(directory, '1.1');
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(message).toContain(fragment);
		expect(claimHeld()).toBe(true);
		expect(walJson(directory).state).toBe('DISPATCHED');
	}

	beforeEach(async () => {
		resetSwarmState();
		resetStandardWorktreeIsolationState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
		({ dir: directory, cleanup } = createSafeTestDir('liveness-lanes-4200-'));
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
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
			[{ id: '1.1', files: ['src/feature.ts'] }],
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
			git(directory, ['worktree', 'add', '-b', 'swarm/lane/parent/1.1', lane]);
			return {
				worktreePath: lane,
				branchName: 'swarm/lane/parent/1.1',
				purpose: 'lane',
				id: '1.1',
				sessionId: 'parent',
			};
		};
		swarmState.opencodeClient = {
			session: { create: async () => ({ data: { id: LANE_CHILD } }) },
		} as unknown as typeof swarmState.opencodeClient;
		ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
		const output = {
			args: {
				subagent_type: 'coder',
				task_id: '1.1',
				prompt:
					'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
			} as Record<string, unknown>,
		};
		hook = createDelegationGateHook(config, directory);
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'lane-call' },
			output,
		);
		laneArgs = output.args;
		// The dispatch really went into the lane.
		expect(output.args.task_id).toBe(LANE_CHILD);
		nowMs = Date.parse(String(walJson(directory).recordedAt)) + TTL_MS + MIN;
		settlementInternals.now = () => nowMs;
		// The dispatching architect itself is always active; it never vetoes.
		ensureAgentSession('parent', 'architect', directory).lastToolCallTime =
			nowMs;
		expect(claimHeld()).toBe(true);
	}, LANE_TEST_TIMEOUT_MS);

	afterEach(() => {
		deleteStoredInputArgs('lane-call');
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		isolationInternals.provisionWorktree = realProvision;
		swarmState.opencodeClient = null;
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	test(
		'precondition: the lane coder session is keyed to the lane, not to the project',
		() => {
			const child = swarmState.agentSessions.get(LANE_CHILD);
			expect(child?.agentName).toBe('coder');
			expect(swarmState.activeAgent.get(LANE_CHILD)).toBe('coder');
			expect(child?.owningProjectKey).toBeDefined();
			expect(child?.owningProjectKey).toBe(hydrationProjectKey(lane));
			expect(child?.owningProjectKey).not.toBe(hydrationProjectKey(directory));
		},
		LANE_TEST_TIMEOUT_MS,
	);

	test(
		'an active lane coder vetoes the reclaim',
		async () => {
			laneCoder(10 * MIN);
			await expectVetoed(
				`coder session ${LANE_CHILD} (not necessarily this task's coder) was active 10 min ago`,
			);
		},
		LANE_TEST_TIMEOUT_MS,
	);

	test(
		'a lane coder with a tool call in flight vetoes the reclaim, even when it looks idle',
		async () => {
			laneCoder(3 * 60 * MIN);
			swarmState.activeToolCalls.set('lane-bash', {
				tool: 'bash',
				sessionID: LANE_CHILD,
				callID: 'lane-bash',
				startTime: nowMs - 45 * MIN,
			});
			await expectVetoed(
				`coder session ${LANE_CHILD} (not necessarily this task's coder) has a tool call in flight (started 45 min ago)`,
			);
		},
		LANE_TEST_TIMEOUT_MS,
	);

	test(
		'an idle lane coder with nothing in flight is reclaimed, and a second recovery settles the empty lane',
		async () => {
			laneCoder(CODER_LIVENESS_QUIET_MS);
			// Pass 1: the reclaim releases the claim and audits it. The WAL then
			// takes the normal lane recovery: the lane has no commits, so the
			// merge-back fails, the merge provenance is persisted, and recovery
			// asks to be run again (MERGE_RECOVERY_REQUIRED). That is a different
			// refusal from the veto's CODER_DISPATCH_IN_PROGRESS.
			let message = '';
			try {
				await recoverCoderSettlement(directory, '1.1');
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message).toContain('CODER_SETTLEMENT_MERGE_RECOVERY_REQUIRED');
			expect(claimHeld()).toBe(false);
			expect(walJson(directory).state).toBe('DISPATCHED');
			const events = fs
				.readFileSync(path.join(directory, '.swarm', 'events.jsonl'), 'utf8')
				.split('\n')
				.filter((line) => line.includes('"stale-ttl"'));
			expect(events).toHaveLength(1);
			// Pass 2: the persisted provenance reconciles by ancestry (the empty
			// lane branch is already an ancestor of the target), and the WAL is
			// committed as a no-mutation settlement; no second reclaim is audited.
			await recoverCoderSettlement(directory, '1.1');
			expect(walJson(directory)).toMatchObject({
				state: 'COMMITTED',
				accepted: false,
			});
			const cleanupPendingAdvisory = (
				ensureAgentSession('parent', 'architect', directory)
					.pendingAdvisoryMessages ?? []
			).find((advisory) =>
				advisory.startsWith('STANDARD_WORKTREE_LANDED_CLEANUP_PENDING:'),
			);
			expect(cleanupPendingAdvisory?.slice(0, 1000)).toBeUndefined();
			expect(fs.existsSync(lane)).toBe(false);
			expect(
				fs
					.readFileSync(path.join(directory, '.swarm', 'events.jsonl'), 'utf8')
					.split('\n')
					.filter((line) => line.includes('"stale-ttl"')),
			).toHaveLength(1);
			// The lane coder was still running after all and now completes.
			setStoredInputArgs('lane-call', { ...laneArgs });
			let late = '';
			try {
				await hook.toolAfter(
					{ tool: 'Task', sessionID: 'parent', callID: 'lane-call' },
					{ state: 'completed', output: 'implemented feature' },
				);
			} catch (error) {
				late = error instanceof Error ? error.message : String(error);
			}
			const advisories =
				ensureAgentSession('parent', 'architect', directory)
					.pendingAdvisoryMessages ?? [];
			// Recovery already merged and removed the lane, so the completion
			// cannot attribute its changes; it records nothing and says so.
			expect(late).toStartWith('CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN:');
			expect(walJson(directory)).toMatchObject({
				state: 'COMMITTED',
				accepted: false,
			});
			expect(
				advisories.filter((message) =>
					message.startsWith(
						'CODER_SETTLEMENT_ALREADY_SETTLED: task 1.1 dispatch lane-call failed to settle (CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN:',
					),
				),
			).toHaveLength(1);
			expect(
				advisories.some((message) =>
					message.includes('CODER_SETTLEMENT_DURABILITY_FAILURE'),
				),
			).toBe(false);
		},
		LANE_TEST_TIMEOUT_MS,
	);
});
