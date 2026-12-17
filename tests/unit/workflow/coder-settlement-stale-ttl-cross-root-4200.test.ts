/**
 * PR #4200 round 11 (closeout critic C-A): the stale-claim policy covers every
 * root registered in the process, not only the claim's root.
 *
 * The liveness guard looks at every coder session in the process, and a
 * worktree lane is its own plugin instance that registers its lane path with
 * the lane's own guardrails (src/index.ts registerCoderDispatchStaleTtl). So:
 * - the quiet period is the longest of every registered root: a lane coder
 *   running under the default 60-minute idle timeout is not reclaimed after
 *   30 minutes just because the claim's root configured 15;
 * - any disabled (or malformed) registration turns automatic reclaim off for
 *   every claim: a lane with hooks.agent_activity off makes the in-flight
 *   check blind for that lane's coders;
 * - registration order does not matter, and evicting a root at the 256-root
 *   cap keeps both rules (the evicted entry is folded into the newcomer).
 *
 * Every root is registered for real (registerCoderDispatchStaleTtl with
 * GuardrailsConfigSchema.parse, as plugin init does); only the settlement
 * clock is injected. A real delegation-gate dispatch makes the claim, and both
 * recovery and the listing are asserted, so they cannot disagree.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { GuardrailsConfigSchema } from '../../../src/config/schema';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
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
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const MIN = 60_000;
const TIMEOUT_MS = 60_000;
const realNow = settlementInternals.now;
const ttlOf = settlementInternals.resolveDispatchStaleTtlMs;
const quietOf = settlementInternals.resolveLivenessQuietMs;
const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;
const CLAIM_IDLE_15 = { profiles: { coder: { idle_timeout_minutes: 15 } } };
const ORDERS = ['lane registered first', 'lane registered last'] as const;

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

const register = (
	dir: string,
	guardrails: Record<string, unknown>,
	toolCallsTracked = true,
): number | null =>
	registerCoderDispatchStaleTtl(dir, GuardrailsConfigSchema.parse(guardrails), {
		toolCallsTracked,
	});

describe('stale-claim policy across every registered root (#4200 round 11, C-A)', () => {
	let directory = '';
	let laneRoot = '';
	let cleanup = (): void => {};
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

	/** A lane coder session, nothing in flight, last active `quietMs` ago. */
	function quietLaneCoder(quietMs: number): void {
		const s = ensureAgentSession('lane-coder', 'coder', laneRoot);
		s.lastToolCallTime = nowMs - quietMs;
		s.lastAgentEventTime = nowMs - quietMs;
		swarmState.activeAgent.set('lane-coder', 'coder');
	}

	/**
	 * Registers the claim root (idle 15: quiet 30 on its own, TTL 2 h) and runs
	 * `registerLane` before or after it, then makes the claim through a real
	 * delegation-gate dispatch and moves the clock past the claim root's TTL.
	 */
	async function dispatch(
		order: (typeof ORDERS)[number],
		registerLane: () => void,
	): Promise<void> {
		if (order === ORDERS[0]) registerLane();
		register(directory, CLAIM_IDLE_15);
		if (order === ORDERS[1]) registerLane();
		ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
		await createDelegationGateHook(config, directory).toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'cross-root' },
			{
				args: {
					subagent_type: 'coder',
					task_id: '1.1',
					prompt:
						'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
				},
			},
		);
		const recordedAt = JSON.parse(
			fs.readFileSync(
				path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
				'utf8',
			),
		).recordedAt as string;
		nowMs = Date.parse(recordedAt) + 2 * 60 * MIN + MIN;
		settlementInternals.now = () => nowMs;
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.staleTtlByRoot.clear();
		({ dir: directory, cleanup } = createSafeTestDir('cross-root-4200-'));
		laneRoot = canonicalMkdtemp('swarm4200-r11-lane-');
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
	}, TIMEOUT_MS);

	afterEach(() => {
		settlementInternals.now = realNow;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.staleTtlByRoot.clear();
		cleanup();
		safeRmRecursive(laneRoot);
	});

	for (const order of ORDERS) {
		test(
			`claim root idle 15, lane root default 60 (${order}): a lane coder quiet 45 min vetoes and the message names 60; at 60 the claim is reclaimed`,
			async () => {
				await dispatch(order, () => register(laneRoot, {}));
				// On its own the claim root would allow a reclaim after 30 minutes.
				expect(ttlOf(directory)).toBe(2 * 60 * MIN);
				expect(quietOf(directory)).toBe(60 * MIN);
				quietLaneCoder(45 * MIN);
				await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
					"coder session lane-coder (not necessarily this task's coder) was active 45 min ago (the veto lifts once no coder session in this process has been active for 60 minutes)",
				);
				expect(walState()).toBe('DISPATCHED');
				const entry = await listed();
				expect(entry?.ownedInProcess).toBe(true);
				expect(entry?.staleInProcessClaim).toBe(false);
				expect(entry?.inProcessClaimTtlMs).toBe(2 * 60 * MIN);
				expect(entry?.staleReclaimVeto).toContain(
					'has been active for 60 minutes',
				);
				quietLaneCoder(60 * MIN - 1);
				await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
					'CODER_DISPATCH_IN_PROGRESS',
				);
				quietLaneCoder(60 * MIN);
				expect((await listed())?.staleInProcessClaim).toBe(true);
				await recoverCoderSettlement(directory, '1.1');
				expect(walState()).toBe('COMMITTED');
			},
			TIMEOUT_MS,
		);

		for (const [label, registerLane] of [
			['hooks.agent_activity off', () => register(laneRoot, {}, false)],
			['guardrails disabled', () => register(laneRoot, { enabled: false })],
			[
				'an unlimited coder duration',
				() =>
					register(laneRoot, {
						profiles: { coder: { max_duration_minutes: 0 } },
					}),
			],
		] as const) {
			test(
				`a lane registered with ${label} (${order}) disables the claim root's reclaim, in recovery and in the listing`,
				async () => {
					await dispatch(order, registerLane);
					expect(ttlOf(laneRoot)).toBeNull();
					expect(ttlOf(directory)).toBeNull();
					// Every coder in the process is long quiet: only the policy holds the claim.
					quietLaneCoder(10 * 60 * MIN);
					// The not-yet-stale refusal, not a liveness veto.
					await expect(
						recoverCoderSettlement(directory, '1.1'),
					).rejects.toThrow(
						'Wait for that dispatch to settle or run /swarm recover 1.1',
					);
					expect(walState()).toBe('DISPATCHED');
					const entry = await listed();
					expect(entry?.ownedInProcess).toBe(true);
					expect(entry?.staleInProcessClaim).toBe(false);
					expect(entry?.inProcessClaimTtlMs).toBeNull();
					expect(entry?.staleReclaimVeto).toBeUndefined();
				},
				TIMEOUT_MS,
			);
		}
	}

	test(
		'an unrelated entry of unexpected shape (another loaded copy) disables the reclaim; removing it restores it',
		async () => {
			await dispatch(ORDERS[1], () => register(laneRoot, {}));
			const map = settlementInternals.staleTtlByRoot as Map<string, unknown>;
			quietLaneCoder(10 * 60 * MIN);
			for (const foreign of [
				7_200_000,
				{ ttlMs: 7_200_000, quietMs: Number.NaN },
				{ ttlMs: 'later', quietMs: 60 * MIN },
			]) {
				map.set('unrelated-root-key', foreign);
				expect(ttlOf(directory)).toBeNull();
				await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
					'CODER_DISPATCH_IN_PROGRESS',
				);
				expect((await listed())?.inProcessClaimTtlMs).toBeNull();
			}
			map.delete('unrelated-root-key');
			expect(ttlOf(directory)).toBe(2 * 60 * MIN);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);
});

describe('cross-root policy: re-init and eviction keep the longest quiet period and any disabled registration (#4200 round 11)', () => {
	const roots: string[] = [];
	const fixture = (prefix: string): string => {
		const dir = canonicalMkdtemp(prefix);
		roots.push(dir);
		return dir;
	};
	const idle = (minutes: number) => ({
		profiles: { coder: { idle_timeout_minutes: minutes } },
	});
	beforeEach(() => settlementInternals.staleTtlByRoot.clear());
	afterEach(() => {
		settlementInternals.staleTtlByRoot.clear();
		for (const dir of roots.splice(0)) safeRmRecursive(dir);
	});

	test('the claim root unregistered stays disabled whatever the other roots register', () => {
		const claim = fixture('swarm4200-r11-unreg-');
		register(fixture('swarm4200-r11-other-'), idle(120));
		expect(ttlOf(claim)).toBeNull();
	});

	test('a lane re-initialised with a shorter idle timeout keeps the longer quiet period for every claim, in either order', () => {
		for (const [first, second] of [
			[120, 15],
			[15, 120],
		] as const) {
			settlementInternals.staleTtlByRoot.clear();
			const claim = fixture('swarm4200-r11-reinit-claim-');
			const lane = fixture('swarm4200-r11-reinit-lane-');
			register(claim, idle(15));
			register(lane, idle(first));
			register(lane, idle(second));
			expect(quietOf(claim)).toBe(120 * MIN);
			expect(ttlOf(claim)).toBe(2 * 60 * MIN);
		}
	});

	test('evicting the root with the longest idle timeout at the 256-root cap keeps its quiet period for the remaining claims', () => {
		const base = fixture('swarm4200-r11-evict-quiet-');
		const lane = path.join(base, 'lane');
		const claim = path.join(base, 'claim');
		// 120 minutes: the longest quiet period that keeps reclaim on (#4200
		// round 15: a longer one turns it off).
		register(lane, idle(120));
		register(claim, idle(15));
		for (let i = 0; i < 254; i++) register(path.join(base, `f-${i}`), idle(15));
		expect(settlementInternals.staleTtlByRoot.size).toBe(256);
		register(path.join(base, 'newcomer'), idle(15));
		expect(settlementInternals.staleTtlByRoot.size).toBe(256);
		// The lane itself is evicted (unregistered: disabled) ...
		expect(ttlOf(lane)).toBeNull();
		// ... but its 120-minute quiet period still guards every other claim.
		expect(quietOf(claim)).toBe(120 * MIN);
		expect(ttlOf(claim)).toBe(2 * 60 * MIN);
	});

	test('evicting a disabled root keeps every claim disabled, through any number of later evictions', () => {
		const base = fixture('swarm4200-r11-evict-off-');
		register(path.join(base, 'lane-off'), idle(60), false);
		for (let i = 0; i < 600; i++) register(path.join(base, `f-${i}`), idle(15));
		expect(settlementInternals.staleTtlByRoot.size).toBe(256);
		const claim = path.join(base, 'claim');
		register(claim, idle(15));
		expect(ttlOf(claim)).toBeNull();
		expect(quietOf(claim)).toBe(60 * MIN);
	});

	test('evicting an entry of unexpected shape keeps every claim disabled', () => {
		const base = fixture('swarm4200-r11-evict-shape-');
		const map = settlementInternals.staleTtlByRoot as Map<string, unknown>;
		map.set('foreign-key', { ttlMs: 7_200_000, quietMs: Number.NaN });
		for (let i = 0; i < 300; i++) register(path.join(base, `f-${i}`), idle(15));
		expect(map.has('foreign-key')).toBe(false);
		const claim = path.join(base, 'claim');
		register(claim, idle(15));
		expect(ttlOf(claim)).toBeNull();
	});
});
