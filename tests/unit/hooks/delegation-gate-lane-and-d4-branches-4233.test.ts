/**
 * Issues #4233 / #4234 / #4202: three delegation-gate branches that no other
 * suite pinned.
 *
 *  1. Foreground infra exemption vs a standard worktree LANE (`!standardDispatch`
 *     conjunct next to `isForegroundHostInfraTaskError`). A lane coder that ends
 *     in the genuine v1 host `<task_error>` envelope still consumes the content
 *     retry budget; the same envelope on the shared root is exempt (control).
 *     A lane error reaches the shared settle site (the `else` of
 *     `standardDispatch && !isStandardWorktreeFailure`), so the conjunct is the
 *     only thing keeping `infraFailure` off a lane settle.
 *  2. ackOnly advisory through the worktree `onMerged` path (R6-1, second leg).
 *     A stale-ttl reclaim lands the lane while its completion sits between the
 *     git merge and `onMerged`; the reclaim commits the WAL accepted and the
 *     workflow tail moves. The completion's own settle then acks the already
 *     committed transition.
 *  3. D.4 skip when a settlement was begun for the call
 *     (`!begunCoderSettlementsByCallID.has(callID)`): a begun foreground coder
 *     whose result is a running placeholder opens no second coder round.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import * as gateEvidence from '../../../src/gate-evidence';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	_internals as isolationInternals,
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
	recoverCoderSettlement,
	releaseCoderDispatchOwnership,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const TASK = '1.1';
const CASE_TIMEOUT_MS = 90_000;
const MIN = 60_000;
const TTL_MS = 2 * 60 * MIN;
const LANE_CHILD = 'lane-child-4233';
const LANE_BRANCH = 'swarm/lane/parent/1.1';
const PROMPT =
	'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified';
const INFRA_ERROR =
	'ECONNREFUSED: Unable to connect. Is the computer able to access the url?';
// The exact envelope the frozen C4 test builds for a v1 host error result.
const infraEnvelope = () => ({
	state: 'error',
	output: `<task id="coder-session" state="error">\n<task_error>${INFRA_ERROR}</task_error>\n</task>`,
	metadata: {},
});
const realProvision = isolationInternals.provisionWorktree;
const realAttemptMerge = isolationInternals.attemptMergeBackFromDirty;
const realNow = settlementInternals.now;
const realResolveTtl = settlementInternals.resolveDispatchStaleTtlMs;

function makeConfig(
	worktree: Record<string, unknown>,
	background?: boolean,
): PluginConfig {
	return {
		max_iterations: 5,
		qa_retry_limit: 3,
		inject_phase_reminders: true,
		hooks: {
			delegation_gate: true,
			...(background === undefined
				? {}
				: {
						background_subagents: background,
						background_pending_timeout_minutes: 30,
					}),
		},
		worktree,
	} as PluginConfig;
}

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

function seedRepo(directory: string): void {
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
}

const walFile = (directory: string) =>
	path.join(directory, '.swarm', 'coder-settlements', `${TASK}.json`);
const readWal = (directory: string): Record<string, unknown> =>
	JSON.parse(fs.readFileSync(walFile(directory), 'utf8'));
const snapshot = async (directory: string) =>
	getTaskWorkflowSnapshot(await readTaskEvidence(directory, TASK));
const advisories = (directory: string): string[] => [
	...(ensureAgentSession('parent', 'architect', directory)
		.pendingAdvisoryMessages ?? []),
];

describe('standard worktree lane dispatch and the #4233 coder settlement branches', () => {
	let directory = '';
	let lane = '';
	let cleanup = (): void => {};
	let hook: ReturnType<typeof createDelegationGateHook>;
	let laneArgs: Record<string, unknown> = {};
	let nowMs = 0;

	beforeEach(async () => {
		resetSwarmState();
		resetStandardWorktreeIsolationState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
		({ dir: directory, cleanup } = createSafeTestDir('lane-d4-4233-'));
		seedRepo(directory);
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
				prompt: PROMPT,
			} as Record<string, unknown>,
		};
		hook = createDelegationGateHook(
			makeConfig({
				policy: 'auto',
				merge_strategy: 'merge',
				deps_strategy: 'skip',
			}),
			directory,
		);
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'lane-call' },
			output,
		);
		laneArgs = output.args;
		// The dispatch really went into a registered lane.
		expect(output.args.task_id).toBe(LANE_CHILD);
		expect(standardWorktreeByCallID.has('lane-call')).toBe(true);
		expect(readWal(directory)).toMatchObject({
			state: 'DISPATCHED',
			transitionId: 'coder:lane-call',
			worktree: { worktreePath: lane },
		});
		nowMs = Date.parse(String(readWal(directory).recordedAt)) + TTL_MS + MIN;
	}, CASE_TIMEOUT_MS);

	afterEach(() => {
		deleteStoredInputArgs('lane-call');
		isolationInternals.provisionWorktree = realProvision;
		isolationInternals.attemptMergeBackFromDirty = realAttemptMerge;
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		swarmState.opencodeClient = null;
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	test(
		'leg 1: the v1 host infra <task_error> on a LANE coder is not exempt (retryCount 1, no infra streak)',
		async () => {
			const before = await snapshot(directory);
			expect(before.openCoderDispatchId).toBe('coder:lane-call');
			expect(before.retryCount).toBe(0);
			setStoredInputArgs('lane-call', { ...laneArgs });

			await hook.toolAfter(
				{ tool: 'Task', sessionID: 'parent', callID: 'lane-call' },
				infraEnvelope(),
			);

			// The error reached the shared settle site and settled the round...
			const after = await snapshot(directory);
			expect(after.openCoderDispatchId).toBeUndefined();
			expect(after.lastTransitionId).toBe('coder:lane-call');
			expect(readWal(directory)).toMatchObject({
				state: 'COMMITTED',
				accepted: false,
			});
			// ...and the `!standardDispatch` conjunct kept infraFailure off it.
			expect(readWal(directory).infraFailure).toBeUndefined();
			expect(after.retryCount).toBe(1);
			expect(after.infraExemptStreak).toBeUndefined();
		},
		CASE_TIMEOUT_MS,
	);

	test(
		'leg 2: a stale reclaim lands the lane between merge and onMerged; the late settle is ackOnly with exactly one advisory',
		async () => {
			fs.writeFileSync(
				path.join(lane, 'src', 'feature.ts'),
				'export const feature = 2;\n',
			);
			setStoredInputArgs('lane-call', { ...laneArgs });
			settlementInternals.now = () => nowMs;
			ensureAgentSession('parent', 'architect', directory).lastToolCallTime =
				nowMs;
			let reclaimed = false;
			let tail = '';
			isolationInternals.attemptMergeBackFromDirty = async (...mergeArgs) => {
				const merged = await realAttemptMerge(...mergeArgs);
				// While the completion is between the git merge and onMerged, the
				// stale-ttl reclaim settles the WAL accepted and the tail moves on.
				await recoverCoderSettlement(directory, TASK);
				const accepted = await snapshot(directory);
				await transitionTaskWorkflowEvidence(directory, TASK, {
					type: 'stage_a_passed',
					expectedGeneration: accepted.generation,
					transitionId: 'stage-a:1.1',
				});
				tail = (await snapshot(directory)).lastTransitionId ?? '';
				reclaimed = true;
				return merged;
			};

			await hook.toolAfter(
				{ tool: 'Task', sessionID: 'parent', callID: 'lane-call' },
				{ state: 'completed', output: 'implemented feature' },
			);

			// Fixture proof: the reclaim committed the WAL accepted before onMerged.
			expect(reclaimed).toBe(true);
			expect(tail).toBe('stage-a:1.1');
			expect(readWal(directory)).toMatchObject({
				state: 'COMMITTED',
				accepted: true,
				settlementFailed: false,
			});
			const after = await snapshot(directory);
			expect(after.lastTransitionId).toBe('stage-a:1.1');
			expect(after.retryCount).toBe(0);
			expect(after.retryProvenance).toBeUndefined();
			const all = advisories(directory);
			const already = all.filter((m) =>
				m.startsWith('CODER_SETTLEMENT_ALREADY_SETTLED:'),
			);
			expect(already).toHaveLength(1);
			expect(already[0]).toContain(
				'completed after its settlement was already committed',
			);
			expect(already[0]).toContain('(its settlement WAL is already COMMITTED)');
			expect(all.join('\n')).not.toContain('failed to settle');
			expect(all.join('\n')).not.toContain(
				'CODER_SETTLEMENT_DURABILITY_FAILURE',
			);
		},
		CASE_TIMEOUT_MS,
	);
});

describe('shared-root control for the foreground infra exemption (#4233 B2)', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('fg-infra-control-4233-'));
		seedRepo(directory);
		await writeApprovedPlan(directory, [
			{ id: TASK, files: ['src/feature.ts'] },
		]);
		const session = ensureAgentSession('parent', 'architect', directory);
		session.currentTaskId = TASK;
		session.lastCoderDelegationTaskId = TASK;
	});

	afterEach(() => {
		releaseCoderDispatchOwnership(directory, TASK, 'coder:coder-call');
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		cleanup();
	});

	test('the same envelope on the shared root is exempt (retryCount 0, infra streak 1)', async () => {
		const hook = createDelegationGateHook(
			makeConfig({ policy: 'disabled' }),
			directory,
		);
		const args = { subagent_type: 'coder', task_id: TASK, prompt: PROMPT };
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
			infraEnvelope(),
		);
		const after = await snapshot(directory);
		expect(after.openCoderDispatchId).toBeUndefined();
		expect(after.retryCount).toBe(0);
		expect(after.infraExemptStreak).toBe(1);
		expect(readWal(directory).infraFailure).toBe(true);
	});
});

describe('#4202 D.4: a begun foreground coder settlement opens no second round', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		({ dir: directory, cleanup } = createSafeTestDir('d4-begun-4233-'));
		seedRepo(directory);
		await writeApprovedPlan(directory, [
			{ id: TASK, files: ['src/feature.ts'] },
		]);
		const session = ensureAgentSession('parent', 'architect', directory);
		session.currentTaskId = TASK;
		session.lastCoderDelegationTaskId = TASK;
	});

	afterEach(() => {
		releaseCoderDispatchOwnership(directory, TASK, 'coder:coder-call');
		deleteStoredInputArgs('coder-call');
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	const legacyTrackingHook = () =>
		createDelegationGateHook(
			makeConfig({ policy: 'disabled' }, true),
			directory,
			undefined,
			{ subagentDialect: 'legacy' },
		);
	const runningResult = () => ({
		state: 'running',
		output:
			'<task id="coder-session" state="running">Background task started</task>',
		metadata: { background: true, jobId: 'coder-job' },
	});
	const backgroundRows = () =>
		fs.existsSync(path.join(directory, '.swarm'))
			? fs
					.readdirSync(path.join(directory, '.swarm'), { recursive: true })
					.map(String)
					.filter((p) => p.includes('background-delegations'))
			: [];

	async function launch(extra: Record<string, unknown>) {
		const hook = legacyTrackingHook();
		const args = {
			subagent_type: 'coder',
			task_id: TASK,
			prompt: PROMPT,
			...extra,
		};
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		const before = await snapshot(directory);
		const spy = spyOn(gateEvidence, 'transitionTaskWorkflowEvidence');
		let roundOpens: unknown[][] = [];
		try {
			setStoredInputArgs('coder-call', { ...args });
			await hook.toolAfter(
				{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
				runningResult(),
			);
			// Read before mockRestore, which clears the recorded calls.
			roundOpens = spy.mock.calls.filter((call) => {
				const event = call[2] as { type?: string; transitionId?: string };
				return (
					event.type === 'dispatch_attempted' &&
					event.transitionId === 'coder:coder-call'
				);
			});
		} finally {
			spy.mockRestore();
		}
		return { before, roundOpens, after: await snapshot(directory) };
	}

	test('begun foreground settlement + running placeholder: no dispatch_attempted for coder:<callID>', async () => {
		const { before, roundOpens, after } = await launch({});
		expect(before.openCoderDispatchId).toBe('coder:coder-call');
		expect(readWal(directory)).toMatchObject({
			state: 'DISPATCHED',
			transitionId: 'coder:coder-call',
		});
		// The durable background row was written, so the D.4 block's outer
		// branch was reached and only the begun-settlement conjunct stopped it.
		expect(backgroundRows().length).toBeGreaterThan(0);
		expect(roundOpens).toHaveLength(0);
		expect(after.generation).toBe(before.generation);
		expect(after.openCoderDispatchId).toBe('coder:coder-call');
		expect(after.supersededCoderDispatchIds).toBeUndefined();
		expect(
			advisories(directory).some((m) =>
				m.includes('BACKGROUND CODER ROUND UNRECORDED'),
			),
		).toBe(false);
	});

	test('control: a true background coder (no begun settlement) opens its round exactly once', async () => {
		const { before, roundOpens, after } = await launch({ background: true });
		expect(before.openCoderDispatchId).toBeUndefined();
		expect(roundOpens).toHaveLength(1);
		expect(roundOpens[0]?.[1]).toBe(TASK);
		expect(after.openCoderDispatchId).toBe('coder:coder-call');
		expect(after.lastTransitionId).toBe('coder:coder-call');
	});
});
