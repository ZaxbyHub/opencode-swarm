/**
 * PR #4200 round 12: the stale-claim TTL, the registry's eviction order and a
 * failed registration, across every root registered in the process.
 *
 * - The TTL is the longest one registered by any root, and it is both the age
 *   a WAL must reach and the in-flight window of the liveness guard: a lane
 *   coder whose own guardrails allow 240 minutes keeps a claim made under a
 *   project with the default 45 for the lane's 4.5 h TTL, not the project's 2 h.
 * - Each lane dispatch registers its own lane path, so the 256-root cap must
 *   not evict the project that holds the claims: a root with a live claim is
 *   never the eviction victim while another root is not, and taking a claim
 *   makes its root the newest entry.
 * - A registration that throws leaves a process-wide marker that disables
 *   every claim, and the eviction fold keeps it disabled.
 *
 * Every root is registered for real (registerCoderDispatchStaleTtl with
 * GuardrailsConfigSchema.parse, as plugin init does); only the settlement
 * clock is injected. A real delegation-gate dispatch makes the claim.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { GuardrailsConfigSchema } from '../../../src/config/schema';
import type { InFlightToolCallEntry } from '../../../src/hooks/agent-activity';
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
const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;
const ORDERS = ['lane registered first', 'lane registered last'] as const;
const NOT_STALE = 'Wait for that dispatch to settle or run /swarm recover 1.1';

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
	guardrails: Record<string, unknown> = {},
	toolCallsTracked = true,
): number | null =>
	registerCoderDispatchStaleTtl(dir, GuardrailsConfigSchema.parse(guardrails), {
		toolCallsTracked,
	});
const duration = (minutes: number) => ({
	profiles: { coder: { max_duration_minutes: minutes } },
});

describe('stale-claim TTL, eviction order and failed registration across roots (#4200 round 12)', () => {
	let directory = '';
	let base = '';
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
	const at = (ageMs: number): void => {
		nowMs = recordedMs + ageMs;
	};

	/** A lane coder whose last activity, and one call still in flight, began `startedAgoMs` ago. */
	function laneCoderInFlight(startedAgoMs: number): void {
		const s = ensureAgentSession(
			'lane-coder',
			'coder',
			path.join(base, 'lane'),
		);
		s.lastToolCallTime = nowMs - startedAgoMs;
		s.lastAgentEventTime = nowMs - startedAgoMs;
		swarmState.activeAgent.set('lane-coder', 'coder');
		const entry: InFlightToolCallEntry = {
			tool: 'bash',
			sessionID: 'lane-coder',
			callID: 'call-lane-coder',
			startTime: nowMs - startedAgoMs,
			agentRole: 'coder',
		};
		swarmState.activeToolCalls.set(entry.callID, entry);
	}

	/** Takes the claim through a real delegation-gate dispatch; the clock starts at its recordedAt. */
	async function claim(): Promise<void> {
		ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
		await createDelegationGateHook(config, directory).toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'round-12' },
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

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.staleTtlByRoot.clear();
		({ dir: directory, cleanup } = createSafeTestDir('cross-root-ttl-4200-'));
		base = canonicalMkdtemp('swarm4200-r12-');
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
		safeRmRecursive(base);
	});

	for (const order of ORDERS) {
		test(
			`claim root TTL 2 h, lane max_duration_minutes 240 (TTL 4.5 h) (${order}): the age threshold and the in-flight window are 4.5 h`,
			async () => {
				const lane = path.join(base, 'lane');
				if (order === ORDERS[0]) register(lane, duration(240));
				register(directory);
				if (order === ORDERS[1]) register(lane, duration(240));
				await claim();
				expect(ttlOf(directory)).toBe(270 * MIN);

				// Past the claim root's own 2 h, nothing active: not stale yet.
				at(150 * MIN);
				await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
					NOT_STALE,
				);
				let entry = await listed();
				expect(entry?.ownedInProcess).toBe(true);
				expect(entry?.staleInProcessClaim).toBe(false);
				expect(entry?.inProcessClaimTtlMs).toBe(270 * MIN);

				// Past 4.5 h, a lane coder call in flight for 2.5 h vetoes.
				at(300 * MIN);
				laneCoderInFlight(150 * MIN);
				await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
					"coder session lane-coder (not necessarily this task's coder) has a tool call in flight (started 150 min ago)",
				);
				expect(walState()).toBe('DISPATCHED');
				entry = await listed();
				expect(entry?.ownedInProcess).toBe(true);
				expect(entry?.staleInProcessClaim).toBe(false);
				expect(entry?.staleReclaimVeto).toContain('has a tool call in flight');

				// A call that has run for the whole 4.5 h is presumed dead.
				laneCoderInFlight(270 * MIN);
				expect((await listed())?.staleInProcessClaim).toBe(true);
				await recoverCoderSettlement(directory, '1.1');
				expect(walState()).toBe('COMMITTED');
			},
			TIMEOUT_MS,
		);
	}

	test(
		'a claimed project keeps its registration while 300 lane roots register after it, and its claim is still reclaimed',
		async () => {
			register(directory);
			await claim();
			for (let i = 0; i < 300; i++) register(path.join(base, `lane-${i}`));
			expect(settlementInternals.staleTtlByRoot.size).toBe(256);
			expect(ttlOf(directory)).toBe(2 * 60 * MIN);
			expect(ttlOf(path.join(base, 'lane-0'))).toBeNull();
			at(2 * 60 * MIN);
			expect((await listed())?.staleInProcessClaim).toBe(true);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);

	test(
		'taking a claim makes its root the newest entry: after the claim is released, the next eviction takes the oldest other root',
		async () => {
			register(directory);
			for (let i = 0; i < 254; i++) register(path.join(base, `other-${i}`));
			await claim();
			settlementInternals.liveDispatches.clear();
			register(path.join(base, 'late-0'));
			register(path.join(base, 'late-1'));
			expect(settlementInternals.staleTtlByRoot.size).toBe(256);
			expect(ttlOf(path.join(base, 'other-0'))).toBeNull();
			expect(ttlOf(directory)).toBe(2 * 60 * MIN);
		},
		TIMEOUT_MS,
	);

	test(
		'evicting the root with the longest TTL keeps that TTL for the remaining claims',
		async () => {
			register(path.join(base, 'lane'), duration(240));
			register(directory);
			for (let i = 0; i < 254; i++) register(path.join(base, `f-${i}`));
			register(path.join(base, 'newcomer'));
			expect(ttlOf(path.join(base, 'lane'))).toBeNull();
			expect(ttlOf(directory)).toBe(270 * MIN);
		},
		TIMEOUT_MS,
	);

	test(
		'a registration that throws disables every claim, in recovery and the listing, and stays disabled through evictions',
		async () => {
			register(directory);
			register(path.join(base, 'lane'));
			await claim();
			expect(
				registerCoderDispatchStaleTtl(
					undefined as never,
					GuardrailsConfigSchema.parse({}),
				),
			).toBeNull();
			expect(ttlOf(directory)).toBeNull();
			at(10 * 60 * MIN);
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				NOT_STALE,
			);
			const entry = await listed();
			expect(entry?.ownedInProcess).toBe(true);
			expect(entry?.inProcessClaimTtlMs).toBeNull();
			for (let i = 0; i < 300; i++) register(path.join(base, `f-${i}`));
			expect(
				settlementInternals.staleTtlByRoot.has('\u0000registration-failed'),
			).toBe(false);
			expect(ttlOf(directory)).toBeNull();
			expect(walState()).toBe('DISPATCHED');
		},
		TIMEOUT_MS,
	);

	test(
		'when every registered root holds a live claim, the oldest one is still evicted so the registry stays bounded',
		async () => {
			const roots: string[] = [];
			for (let i = 0; i < 256; i++) {
				const root = path.join(base, `claimed-${i}`);
				roots.push(root);
				register(root);
				settlementInternals.liveDispatches.add(
					settlementInternals.dispatchKey(root, 't', 'x'),
				);
			}
			register(path.join(base, 'newcomer'));
			expect(settlementInternals.staleTtlByRoot.size).toBe(256);
			expect(ttlOf(roots[0])).toBeNull();
			expect(ttlOf(roots[1])).toBe(2 * 60 * MIN);
			expect(ttlOf(path.join(base, 'newcomer'))).toBe(2 * 60 * MIN);
		},
		TIMEOUT_MS,
	);

	test(
		'taking a claim under an unregistered root creates no registry entry, so the claim stays disabled',
		async () => {
			await claim();
			expect(settlementInternals.staleTtlByRoot.size).toBe(0);
			expect(ttlOf(directory)).toBeNull();
			at(10 * 60 * MIN);
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				NOT_STALE,
			);
			expect(walState()).toBe('DISPATCHED');
		},
		TIMEOUT_MS,
	);
});
