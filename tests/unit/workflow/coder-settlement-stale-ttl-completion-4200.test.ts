/**
 * PR #4200 round 13: the liveness guard's recency arm measures a coder's
 * activity from the same moment guardrails measures its idle time.
 *
 * Guardrails' idle timeout reads the active invocation window's
 * `lastSuccessTimeMs`, stamped by guardrails toolAfter when a tool call
 * completes successfully. The session's `lastToolCallTime` is stamped when a
 * call STARTS, and agent-activity's toolAfter only clears the in-flight
 * entry. Without the window stamp, a coder whose 70-minute call has just
 * returned is invisible to both arms while guardrails still treats it as
 * live, and its claim is reclaimed under it.
 *
 * The coder's tool call runs through the real guardrails and agent-activity
 * hooks, each step under a frozen clock (sequential freeze/restore cycles);
 * the settlement clock is injected; a real delegation-gate dispatch makes the
 * claim and its root is registered as plugin init does.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handleRecoverCommand } from '../../../src/commands/recover';
import type { PluginConfig } from '../../../src/config';
import { GuardrailsConfigSchema } from '../../../src/config/schema';
import { createAgentActivityHooks } from '../../../src/hooks/agent-activity';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { createGuardrailsHooks } from '../../../src/hooks/guardrails';
import { flushScopeBindingMaintenance } from '../../../src/scope/scope-persistence';
import {
	ensureAgentSession,
	getActiveWindow,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	CODER_COMPLETION_BRIDGE_MS,
	listCoderSettlementWalStates,
	recoverCoderSettlement,
	registerCoderDispatchStaleTtl,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import {
	createSafeTestDir,
	safeRmRecursive,
} from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock';

const MIN = 60_000;
const TIMEOUT_MS = 60_000;
const realNow = settlementInternals.now;
const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;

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

async function atClock<T>(ms: number, fn: () => Promise<T> | T): Promise<T> {
	const restore = freezeClock({ fixedNow: ms });
	try {
		return await fn();
	} finally {
		restore();
	}
}

describe('liveness recency arm measures from the last successful tool completion (#4200 round 13)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let recordedMs = 0;
	let nowMs = 0;

	const walState = (): unknown =>
		(
			JSON.parse(
				fs.readFileSync(
					path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
					'utf8',
				),
			) as { state: unknown }
		).state;
	const listed = async () =>
		(await listCoderSettlementWalStates(directory)).states.find(
			(s) => s.taskId === '1.1',
		);

	/** Takes the claim through a real delegation-gate dispatch. */
	async function claim(): Promise<void> {
		ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
		await createDelegationGateHook(config, directory).toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'round-13' },
			{
				args: {
					subagent_type: 'coder',
					task_id: '1.1',
					prompt:
						'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
				},
			},
		);
		recordedMs = Date.parse(
			JSON.parse(
				fs.readFileSync(
					path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
					'utf8',
				),
			).recordedAt as string,
		);
		nowMs = recordedMs;
		settlementInternals.now = () => nowMs;
	}

	/**
	 * A coder session runs one tool call through the real guardrails and
	 * agent-activity hooks: it starts at `startMs` and completes at `endMs`.
	 * The after-hooks run in production order (src/index.ts
	 * tool.execute.after): agent-activity clears the in-flight entry first,
	 * guardrails stamps the window later; `inGap` runs between the two.
	 */
	async function coderCall(
		startMs: number,
		endMs: number,
		output: { title: string; output: string; metadata: unknown },
		inGap?: () => Promise<void>,
	): Promise<void> {
		const guardrails = createGuardrailsHooks(
			directory,
			undefined,
			GuardrailsConfigSchema.parse({}),
		);
		const activity = createAgentActivityHooks(config, directory);
		const input = { tool: 'read', sessionID: 'coder-1', callID: 'call-1' };
		await atClock(startMs, async () => {
			ensureAgentSession('coder-1', 'coder', directory);
			swarmState.activeAgent.set('coder-1', 'coder');
			await guardrails.toolBefore(input, {
				args: { filePath: path.join(directory, 'src', 'feature.ts') },
			});
			await activity.toolBefore(input, { args: {} });
		});
		expect(swarmState.activeToolCalls.has('call-1')).toBe(true);
		await atClock(endMs, () => activity.toolAfter(input, output));
		expect(swarmState.activeToolCalls.has('call-1')).toBe(false);
		if (inGap) await inGap();
		await atClock(endMs, () => guardrails.toolAfter(input, output));
	}

	/** Another session's tool call at `ms`: ensureAgentSession runs the idle sweep. */
	const otherSessionCallAt = (ms: number): Promise<unknown> =>
		atClock(ms, () => ensureAgentSession('other', 'architect', directory));

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.staleTtlByRoot.clear();
		({ dir: directory, cleanup } = createSafeTestDir('completion-4200-'));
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
		registerCoderDispatchStaleTtl(directory, GuardrailsConfigSchema.parse({}), {
			toolCallsTracked: true,
		});
	}, TIMEOUT_MS);

	afterEach(async () => {
		settlementInternals.now = realNow;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.staleTtlByRoot.clear();
		await flushScopeBindingMaintenance(directory);
		cleanup();
		safeRmRecursive(directory);
	});

	test(
		'a 70-minute call that completes successfully keeps the claim for the 60-minute quiet period after it returns',
		async () => {
			await claim();
			expect(settlementInternals.resolveDispatchStaleTtlMs(directory)).toBe(
				120 * MIN,
			);
			await coderCall(recordedMs, recordedMs + 70 * MIN, {
				title: 'Result',
				output: 'success',
				metadata: {},
			});
			// Guardrails' own idle clock is the completion, not the start.
			expect(getActiveWindow('coder-1')?.lastSuccessTimeMs).toBe(
				recordedMs + 70 * MIN,
			);
			expect(swarmState.agentSessions.get('coder-1')?.lastToolCallTime).toBe(
				recordedMs,
			);

			// Past the 2 h TTL, 59 min after the completion: vetoed.
			nowMs = recordedMs + 129 * MIN;
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				"coder session coder-1 (not necessarily this task's coder) was active 59 min ago",
			);
			expect(walState()).toBe('DISPATCHED');
			const entry = await listed();
			expect(entry?.staleInProcessClaim).toBe(false);
			expect(entry?.staleReclaimVeto).toContain(
				"coder session coder-1 (not necessarily this task's coder) was active 59 min ago",
			);

			// 60 min after the completion: reclaimed.
			nowMs = recordedMs + 130 * MIN;
			expect((await listed())?.staleInProcessClaim).toBe(true);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);

	test(
		'a call that completes with a failure does not refresh activity, as it does not refresh guardrails idle time',
		async () => {
			await claim();
			await coderCall(recordedMs, recordedMs + 70 * MIN, {
				title: 'Result',
				output: null as unknown as string,
				metadata: {},
			});
			expect(getActiveWindow('coder-1')?.lastSuccessTimeMs).toBe(recordedMs);
			nowMs = recordedMs + 129 * MIN;
			expect((await listed())?.staleInProcessClaim).toBe(true);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);

	test(
		'the idle-session sweep keeps a coder whose call completed within 2 h, though the call started more than 2 h ago (#4200 round 14)',
		async () => {
			await claim();
			await coderCall(recordedMs, recordedMs + 70 * MIN, {
				title: 'Result',
				output: 'success',
				metadata: {},
			});
			// Another session's call at +121 runs the sweep: the coder's call
			// STARTED 121 min ago but completed 51 min ago.
			await otherSessionCallAt(recordedMs + 121 * MIN);
			expect(swarmState.agentSessions.has('coder-1')).toBe(true);
			expect(swarmState.agentSessions.has('other')).toBe(true);

			nowMs = recordedMs + 129 * MIN;
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				"coder session coder-1 (not necessarily this task's coder) was active 59 min ago",
			);
			expect(walState()).toBe('DISPATCHED');

			// +130: the coder has been quiet for the whole 60-minute quiet
			// period, so the claim is reclaimable. The listing neither sweeps
			// nor recovers, so the session is still there.
			nowMs = recordedMs + 130 * MIN;
			expect((await listed())?.staleInProcessClaim).toBe(true);
			expect(swarmState.agentSessions.has('coder-1')).toBe(true);

			// 2 h after the completion the session itself is swept, as before.
			await otherSessionCallAt(recordedMs + 191 * MIN);
			expect(swarmState.agentSessions.has('coder-1')).toBe(false);
			nowMs = recordedMs + 191 * MIN;
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);

	test(
		'a recovery between agent-activity and guardrails tool.execute.after still sees the coder that just completed (#4200 round 14)',
		async () => {
			await claim();
			// Started 61 min before it completes, so without a completion
			// stamp the gap shows only stamps older than the 60 min quiet period.
			await coderCall(
				recordedMs + 64 * MIN,
				recordedMs + 125 * MIN,
				{ title: 'Result', output: 'success', metadata: {} },
				async () => {
					nowMs = recordedMs + 125 * MIN;
					await expect(
						recoverCoderSettlement(directory, '1.1'),
					).rejects.toThrow(
						"coder session coder-1 (not necessarily this task's coder) was active 0 min ago",
					);
					expect(walState()).toBe('DISPATCHED');
				},
			);
			expect(getActiveWindow('coder-1')?.lastSuccessTimeMs).toBe(
				recordedMs + 125 * MIN,
			);
		},
		TIMEOUT_MS,
	);

	test(
		'a completion guardrails counts as a failure keeps the claim for the 5-minute bridge only (#4200 round 15)',
		async () => {
			expect(CODER_COMPLETION_BRIDGE_MS).toBe(5 * MIN);
			await claim();
			// Started 61 min before it completes, and a failure outcome does not
			// stamp the window: only the completion stamp is recent.
			await coderCall(recordedMs + 64 * MIN, recordedMs + 125 * MIN, {
				title: 'Result',
				output: null as unknown as string,
				metadata: {},
			});
			expect(getActiveWindow('coder-1')?.lastSuccessTimeMs).toBe(
				recordedMs + 64 * MIN,
			);
			// 4 min after the completion: inside the bridge, vetoed.
			nowMs = recordedMs + 129 * MIN;
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				"coder session coder-1 (not necessarily this task's coder) was active 4 min ago",
			);
			expect(walState()).toBe('DISPATCHED');
			// 6 min after the completion: past the bridge, reclaimed.
			nowMs = recordedMs + 131 * MIN;
			expect((await listed())?.staleInProcessClaim).toBe(true);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);

	test(
		'with idle_timeout_minutes 240 automatic reclaim is off: the 2 h idle-session sweep would cut the quiet period short, so only --force releases the claim (#4200 round 15)',
		async () => {
			settlementInternals.staleTtlByRoot.clear();
			expect(
				registerCoderDispatchStaleTtl(
					directory,
					GuardrailsConfigSchema.parse({
						profiles: { coder: { idle_timeout_minutes: 240 } },
					}),
					{ toolCallsTracked: true },
				),
			).toBeNull();
			await claim();
			expect(settlementInternals.resolveDispatchStaleTtlMs(directory)).toBe(
				null,
			);
			await coderCall(recordedMs, recordedMs + 10 * MIN, {
				title: 'Result',
				output: 'success',
				metadata: {},
			});
			// The sweep drops the coder's session 2 h after its completion...
			await otherSessionCallAt(recordedMs + 131 * MIN);
			expect(swarmState.agentSessions.has('coder-1')).toBe(false);
			// ...and the claim is still never reclaimed automatically, at any age.
			for (const ageMinutes of [150, 600]) {
				nowMs = recordedMs + ageMinutes * MIN;
				const entry = await listed();
				expect(entry?.staleInProcessClaim).toBe(false);
				expect(entry?.inProcessClaimTtlMs).toBeNull();
				await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
					'CODER_DISPATCH_IN_PROGRESS',
				);
				expect(walState()).toBe('DISPATCHED');
			}
			const safe = await handleRecoverCommand(directory, []);
			expect(safe).toContain(
				'Stale reclaim is disabled for this project in this process',
			);
			expect(walState()).toBe('DISPATCHED');
			const forced = await handleRecoverCommand(directory, ['--force']);
			expect(forced).toContain('in-process ownership released by --force');
			expect(walState()).not.toBe('DISPATCHED');
		},
		TIMEOUT_MS,
	);
});
