/**
 * PR #4200 round 8: the delegation gate reclaims a stale coder claim before
 * the Task call that triggers it is registered as in flight. index.ts runs
 * the delegation gate's toolBefore before agent-activity's toolBefore, so a
 * dispatching session with coder history cannot veto its own reclaim through
 * that call (the in-flight history arm counts any agent the call records).
 *
 * Pinned twice: the order in index.ts's tool.execute.before handler, and the
 * behaviour through the real gate and agent-activity hooks in both orders.
 * The behaviour cases age the session's stamps past the quiet bound to
 * isolate the in-flight arm; guardrails is left out because it does not
 * touch an architect session (it returns before ensureAgentSession). The
 * last case pins the residual: a history session active within the quiet
 * period still vetoes through the recency arm, whatever the hook order.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { createAgentActivityHooks } from '../../../src/hooks/agent-activity';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import { _internals as settlementInternals } from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const MIN = 60_000;
const TTL_MS = 2 * 60 * MIN;
const realNow = settlementInternals.now;
const realResolveTtl = settlementInternals.resolveDispatchStaleTtlMs;
const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;
const CODER_ARGS = {
	subagent_type: 'coder',
	task_id: '1.1',
	prompt:
		'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
};

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 10_000,
		windowsHide: true,
	});
	if (result.status !== 0)
		throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
}

describe('index.ts tool.execute.before order (#4200 round 8)', () => {
	const source = fs.readFileSync(
		path.resolve(__dirname, '..', '..', '..', 'src', 'index.ts'),
		'utf-8',
	);
	const start = source.indexOf("'tool.execute.before':");
	const block = source.slice(
		start,
		source.indexOf("'tool.execute.after':", start),
	);

	test('the activeAgent seed precedes every hook, and the delegation gate runs before agent-activity', () => {
		const seed = block.search(
			/swarmState\.activeAgent\.set\(\s*input\.sessionID,\s*hostProvidedAgent \|\| ORCHESTRATOR_NAME,?\s*\)/,
		);
		const guardrails = block.indexOf(
			'await guardrailsHooks.toolBefore(input, output)',
		);
		const gate = block.indexOf(
			'await delegationGateHooks.toolBefore(input, output)',
		);
		const activity = block.indexOf(
			'await safeHook(activityHooks.toolBefore)(input, output)',
		);
		expect(start).toBeGreaterThan(-1);
		expect(seed).toBeGreaterThan(-1);
		expect(guardrails).toBeGreaterThan(seed);
		expect(gate).toBeGreaterThan(guardrails);
		expect(activity).toBeGreaterThan(gate);
	});
});

describe('in-flight arm: a quiet dispatching session with coder history reclaims through its own Task call (#4200 round 8)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let gate: ReturnType<typeof createDelegationGateHook>;
	let activity: ReturnType<typeof createAgentActivityHooks>;
	let nowMs = 0;

	const walJson = (): Record<string, unknown> =>
		JSON.parse(
			fs.readFileSync(
				path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
				'utf8',
			),
		) as Record<string, unknown>;

	const again = { tool: 'Task', sessionID: 'parent', callID: 'again' };

	/**
	 * agent-activity registers the call with the real clock; restate its start
	 * on the injected settlement clock, so the call counts as just started.
	 */
	async function registerCall(): Promise<void> {
		await activity.toolBefore(again, { args: { ...CODER_ARGS } });
		const entry = swarmState.activeToolCalls.get('again');
		expect(entry?.agentRole).toBe('architect');
		if (entry) entry.startTime = nowMs;
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
		({ dir: directory, cleanup } = createSafeTestDir('hook-order-4200-'));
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
			'\n.swarm/\n',
		);
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['src/feature.ts'] },
		]);
		const parent = ensureAgentSession('parent', 'architect', directory);
		parent.currentTaskId = '1.1';
		swarmState.activeAgent.set('parent', 'architect');
		gate = createDelegationGateHook(config, directory);
		activity = createAgentActivityHooks(config, directory);
		await gate.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'first' },
			{ args: { ...CODER_ARGS } },
		);
		// The first dispatch's claim is now stale, and the dispatching session
		// carries coder history with activity stamps hours old.
		nowMs = Date.parse(String(walJson().recordedAt)) + TTL_MS + MIN;
		settlementInternals.now = () => nowMs;
		parent.lastInvocationIdByAgent = { coder: 1 };
		parent.lastToolCallTime = nowMs - 3 * 60 * MIN;
		parent.lastAgentEventTime = nowMs - 3 * 60 * MIN;
	});

	afterEach(() => {
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	test('in the production order the gate reclaims the stale claim and the new dispatch takes the WAL', async () => {
		await gate.toolBefore(again, { args: { ...CODER_ARGS } });
		await registerCall();
		expect(walJson()).toMatchObject({
			transitionId: 'coder:again',
			state: 'DISPATCHED',
		});
	});

	test('control: registering the call first makes the session veto its own reclaim', async () => {
		await registerCall();
		await expect(
			gate.toolBefore(again, { args: { ...CODER_ARGS } }),
		).rejects.toThrow(
			"coder session parent (not necessarily this task's coder) has a tool call in flight",
		);
		expect(walJson()).toMatchObject({
			transitionId: 'coder:first',
			state: 'DISPATCHED',
		});
	});

	test('residual: the same session active within the quiet period vetoes through the recency arm in the production order', async () => {
		ensureAgentSession('parent', 'architect', directory).lastAgentEventTime =
			nowMs - MIN;
		await expect(
			gate.toolBefore(again, { args: { ...CODER_ARGS } }),
		).rejects.toThrow(
			"coder session parent (not necessarily this task's coder) was active 1 min ago",
		);
		expect(swarmState.activeToolCalls.has('again')).toBe(false);
	});
});
