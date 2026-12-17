/**
 * #4199 / PR #4200 review F3: the stale in-process ownership TTL is derived
 * from the resolved coder guardrails `max_duration_minutes` — the only bound
 * on how long a live coder can run — not a fixed constant.
 *
 *   TTL = max(2 h, longest coder duration + 30 min)
 *   disabled (null) when any coder profile is unlimited (0) or guardrails are
 *   off: nothing bounds a live coder, so only an operator --force releases.
 *
 * The pure derivation is pinned directly; the wiring is pinned through the
 * plugin-init registration (registerCoderDispatchStaleTtl, #4200 NF2) and the
 * real per-project resolver, plus an end-to-end dispatch whose reclaim
 * decision follows the registered limit. The real plugin boot is pinned in
 * tests/unit/index-coder-dispatch-stale-ttl-init-4200.test.ts. The settlement
 * clock is pinned relative to the WAL's own recordedAt.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { GuardrailsConfigSchema } from '../../../src/config/schema';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import {
	CODER_DISPATCH_STALE_TTL_FLOOR_MS,
	CODER_DISPATCH_STALE_TTL_MARGIN_MS,
	computeCoderDispatchStaleTtlMs,
	registerCoderDispatchStaleTtl,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const MIN = 60_000;
const HOUR = 60 * MIN;

function guardrails(raw: Record<string, unknown>) {
	return GuardrailsConfigSchema.parse(raw);
}

describe('liveness quiet period (pure derivation, #4200 round 10)', () => {
	const quiet = (raw: Record<string, unknown>) =>
		settlementInternals.computeCoderLivenessQuietMs(guardrails(raw));

	test('schema defaults: the coder idle timeout (60 min)', () => {
		expect(guardrails({}).idle_timeout_minutes).toBe(60);
		expect(quiet({})).toBe(60 * MIN);
	});

	test('a coder idle timeout of 120 gives 120; of 10 gives the 30-minute floor', () => {
		expect(quiet({ profiles: { coder: { idle_timeout_minutes: 120 } } })).toBe(
			120 * MIN,
		);
		expect(quiet({ profiles: { coder: { idle_timeout_minutes: 10 } } })).toBe(
			30 * MIN,
		);
	});

	test('the coder profile wins over the base; the longest coder variant counts; other roles do not', () => {
		expect(
			quiet({
				idle_timeout_minutes: 90,
				profiles: { coder: { idle_timeout_minutes: 10 } },
			}),
		).toBe(30 * MIN);
		expect(
			quiet({ profiles: { mega_coder: { idle_timeout_minutes: 150 } } }),
		).toBe(150 * MIN);
		// The longest variant wins wherever it sits in the profile order.
		expect(
			quiet({
				profiles: {
					coder: { idle_timeout_minutes: 120 },
					mega_coder: { idle_timeout_minutes: 60 },
				},
			}),
		).toBe(120 * MIN);
		expect(
			quiet({ profiles: { reviewer: { idle_timeout_minutes: 200 } } }),
		).toBe(60 * MIN);
	});

	test('a non-positive or non-finite idle timeout (hand-built config only) turns automatic reclaim off', () => {
		const handBuilt = { ...guardrails({}), idle_timeout_minutes: Number.NaN };
		expect(
			settlementInternals.computeCoderLivenessQuietMs(handBuilt),
		).toBeNull();
		const directory = createSafeTestDir('quiet-invalid-4200-');
		try {
			expect(
				registerCoderDispatchStaleTtl(directory.dir, handBuilt),
			).toBeNull();
			expect(
				settlementInternals.resolveDispatchStaleTtlMs(directory.dir),
			).toBeNull();
		} finally {
			settlementInternals.staleTtlByRoot.clear();
			directory.cleanup();
		}
	});
});

describe('computeCoderDispatchStaleTtlMs (pure derivation)', () => {
	test('constants: 2 h floor, 30 min margin', () => {
		expect(CODER_DISPATCH_STALE_TTL_FLOOR_MS).toBe(2 * HOUR);
		expect(CODER_DISPATCH_STALE_TTL_MARGIN_MS).toBe(30 * MIN);
	});

	test('schema defaults (coder 45 min) keep the 2 h floor', () => {
		expect(computeCoderDispatchStaleTtlMs(guardrails({}))).toBe(2 * HOUR);
	});

	test('floor boundary: 90 min + margin is exactly the floor; 91 min is above it', () => {
		const at = (minutes: number) =>
			computeCoderDispatchStaleTtlMs(
				guardrails({ profiles: { coder: { max_duration_minutes: minutes } } }),
			);
		expect(at(90)).toBe(2 * HOUR);
		expect(at(91)).toBe(121 * MIN);
		expect(at(480)).toBe(510 * MIN);
	});

	test('an unlimited coder (0) or disabled guardrails disables automatic reclaim', () => {
		expect(
			computeCoderDispatchStaleTtlMs(
				guardrails({ profiles: { coder: { max_duration_minutes: 0 } } }),
			),
		).toBeNull();
		expect(computeCoderDispatchStaleTtlMs(guardrails({ enabled: false }))).toBe(
			null,
		);
	});

	test('a base max_duration_minutes does not override the built-in coder profile', () => {
		// resolveGuardrailsConfig layers base -> built-in coder (45) -> user
		// profile, so a base value of 0 is NOT the coder's effective limit.
		expect(
			computeCoderDispatchStaleTtlMs(guardrails({ max_duration_minutes: 0 })),
		).toBe(2 * HOUR);
	});

	test('multi-swarm coder profiles are covered: the longest wins, any 0 disables', () => {
		expect(
			computeCoderDispatchStaleTtlMs(
				guardrails({ profiles: { mega_coder: { max_duration_minutes: 200 } } }),
			),
		).toBe(230 * MIN);
		expect(
			computeCoderDispatchStaleTtlMs(
				guardrails({ profiles: { mega_coder: { max_duration_minutes: 0 } } }),
			),
		).toBeNull();
		// Non-coder profiles never influence the coder TTL.
		expect(
			computeCoderDispatchStaleTtlMs(
				guardrails({ profiles: { reviewer: { max_duration_minutes: 0 } } }),
			),
		).toBe(2 * HOUR);
	});
});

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
		maxBuffer: 1024 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0)
		throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
}

function writeProjectConfig(directory: string, value: unknown): void {
	const file = path.join(directory, '.opencode', 'opencode-swarm.json');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value));
}

function walJson(directory: string): Record<string, unknown> {
	return JSON.parse(
		fs.readFileSync(
			path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
			'utf8',
		),
	) as Record<string, unknown>;
}

describe('stale-claim TTL wiring through the plugin-init registration', () => {
	let directory = '';
	let cleanup = (): void => {};
	const realNow = settlementInternals.now;

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.staleTtlByRoot.clear();
		({ dir: directory, cleanup } = createSafeTestDir('coder-ttl-config-'));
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
			'\n.swarm/\n.opencode/\n',
		);
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['src/feature.ts'] },
		]);
		const session = ensureAgentSession('parent', 'architect', directory);
		session.currentTaskId = '1.1';
	});

	afterEach(() => {
		settlementInternals.now = realNow;
		settlementInternals.staleTtlByRoot.clear();
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	test('the resolver returns the registered limit and never re-reads the config file', () => {
		const resolve = settlementInternals.resolveDispatchStaleTtlMs;
		// Unregistered: disabled, even though the schema defaults would give 2 h.
		writeProjectConfig(directory, {
			guardrails: { profiles: { coder: { max_duration_minutes: 45 } } },
		});
		expect(resolve(directory)).toBeNull();
		expect(
			registerCoderDispatchStaleTtl(
				directory,
				guardrails({ profiles: { coder: { max_duration_minutes: 240 } } }),
			),
		).toBe(270 * MIN);
		expect(resolve(directory)).toBe(270 * MIN);
		// Mid-session edits to the file change nothing: enforcement still uses
		// the init config, and so does the reclaim.
		writeProjectConfig(directory, {
			guardrails: { profiles: { coder: { max_duration_minutes: 0 } } },
		});
		expect(resolve(directory)).toBe(270 * MIN);
		writeProjectConfig(directory, { guardrails: { enabled: false } });
		expect(resolve(directory)).toBe(270 * MIN);
		// The same root through a differently spelled path resolves the same key.
		expect(resolve(path.join(directory, '.', 'src', '..'))).toBe(270 * MIN);
	});

	test('end to end: a 3 h old claim is kept under a 4 h coder limit and reclaimed past 4.5 h', async () => {
		registerCoderDispatchStaleTtl(
			directory,
			guardrails({ profiles: { coder: { max_duration_minutes: 240 } } }),
		);
		const hook = createDelegationGateHook(config, directory);
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'ttl-config' },
			{
				args: {
					subagent_type: 'coder',
					task_id: '1.1',
					prompt:
						'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
				},
			},
		);
		const recordedAt = Date.parse(String(walJson(directory).recordedAt));

		// Past the old fixed 2 h TTL but inside duration + margin: refused.
		settlementInternals.now = () => recordedAt + 3 * HOUR;
		await expect(
			settlementInternals.recoverCoderSettlement(directory, '1.1'),
		).rejects.toThrow('CODER_DISPATCH_IN_PROGRESS');
		expect(walJson(directory).state).toBe('DISPATCHED');

		settlementInternals.now = () => recordedAt + 270 * MIN;
		await settlementInternals.recoverCoderSettlement(directory, '1.1');
		expect(walJson(directory).state).toBe('COMMITTED');
	});
});
