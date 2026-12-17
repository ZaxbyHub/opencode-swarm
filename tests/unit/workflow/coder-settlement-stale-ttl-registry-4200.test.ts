/**
 * PR #4200 round-2 test-engineer pins (#4199). Mutation survivors of the
 * stale-claim TTL registry and its plugin-init wiring that the shipped suites
 * leave unobserved:
 *
 * - re-registration refreshes recency (the delete-then-set in the registry),
 * - the registry is shared across loaded module copies (Symbol.for + guard),
 * - a registration failure is logged (never thrown),
 * - a REAL boot with guardrails disabled registers "disabled", and a REAL boot
 *   whose directory is redirected to an owning root registers the OWNING root
 *   (the root the delegation gate claims dispatches under),
 * - the full sentences recovery and diagnose print when reclaim is disabled or
 *   a claim was already released (the shipped tests pin only prefixes).
 * Every clock is injected; the post-boot drain is a fixed sleep like the
 * sibling real-boot suite.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { handleRecoverCommand } from '../../../src/commands/recover';
import type { PluginConfig } from '../../../src/config';
import { GuardrailsConfigSchema } from '../../../src/config/schema';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import OpenCodeSwarm from '../../../src/index';
import {
	ensureAgentSession,
	resetSwarmState,
	STALE_SESSION_TTL_MS,
} from '../../../src/state';
import { resetTelemetryForTesting } from '../../../src/telemetry';
import {
	registerCoderDispatchStaleTtl,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { classifySettlementWalState } from '../../../src/workflow/task-recovery-status';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import {
	createSafeTestDir,
	safeRmRecursive,
} from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const MIN = 60_000;
const SETTLE_MS = 3500;
const REGISTRY_SYMBOL = Symbol.for(
	'opencode-swarm.workflow.coder-settlement.stale-ttl-by-root',
);
const resolve = settlementInternals.resolveDispatchStaleTtlMs;
const parsed = (minutes: number) =>
	GuardrailsConfigSchema.parse({
		profiles: { coder: { max_duration_minutes: minutes } },
	});

const fixtureRoots: string[] = [];
const fixtureRoot = (prefix: string): string => {
	const dir = canonicalMkdtemp(prefix);
	fixtureRoots.push(dir);
	return dir;
};

describe('stale-claim TTL registry: recency, module copies, failure log (#4200 te2)', () => {
	beforeEach(() => settlementInternals.staleTtlByRoot.clear());
	afterEach(() => {
		settlementInternals.staleTtlByRoot.clear();
		for (const dir of fixtureRoots.splice(0)) safeRmRecursive(dir);
	});

	test('re-registering a root makes it the newest: at capacity the next new root evicts the OLDEST other root', () => {
		const base = fixtureRoot('swarm4200-te2-lru-');
		const roots = Array.from({ length: 257 }, (_, i) =>
			path.join(base, `root-${i}`),
		);
		for (const root of roots.slice(0, 256))
			registerCoderDispatchStaleTtl(root, parsed(240));
		// root-0 is the oldest; registering it again refreshes it.
		registerCoderDispatchStaleTtl(roots[0] as string, parsed(240));
		registerCoderDispatchStaleTtl(roots[256] as string, parsed(240));
		expect(settlementInternals.staleTtlByRoot.size).toBe(256);
		expect(resolve(roots[0] as string)).toBe(270 * MIN);
		expect(resolve(roots[1] as string)).toBeNull();
		expect(resolve(roots[2] as string)).toBe(270 * MIN);
	});

	test('the registry lives on globalThis under the shared symbol, and a second loaded copy of the module reads and writes the SAME map', async () => {
		const shared = (globalThis as Record<symbol, unknown>)[REGISTRY_SYMBOL];
		expect(shared).toBe(settlementInternals.staleTtlByRoot);
		const copy = (await import(
			'../../../src/workflow/coder-settlement.ts?te2-second-copy'
		)) as typeof import('../../../src/workflow/coder-settlement');
		expect(copy._internals).not.toBe(settlementInternals);
		const dir = fixtureRoot('swarm4200-te2-copy-');
		expect(copy.registerCoderDispatchStaleTtl(dir, parsed(240))).toBe(
			270 * MIN,
		);
		// A claim made through one copy is judged by the TTL the other registered.
		expect(resolve(dir)).toBe(270 * MIN);
		expect(copy._internals.staleTtlByRoot).toBe(
			settlementInternals.staleTtlByRoot,
		);
		expect(settlementInternals.staleTtlByRoot.size).toBe(1);
	});

	test('a registration failure is reported through the logger, never thrown, and records only the process-wide failure marker (#4200 round 12)', () => {
		const savedDebug = process.env.OPENCODE_SWARM_DEBUG;
		const realWarn = console.warn;
		const lines: string[] = [];
		process.env.OPENCODE_SWARM_DEBUG = '1';
		console.warn = (...args: unknown[]) => {
			lines.push(args.map(String).join(' '));
		};
		const dir = fixtureRoot('swarm4200-r13-failed-');
		try {
			expect(
				registerCoderDispatchStaleTtl(undefined as never, parsed(240)),
			).toBeNull();
			// A string directory whose guardrails cannot be read: the log names it.
			expect(registerCoderDispatchStaleTtl(dir, null as never)).toBeNull();
		} finally {
			console.warn = realWarn;
			if (savedDebug === undefined) delete process.env.OPENCODE_SWARM_DEBUG;
			else process.env.OPENCODE_SWARM_DEBUG = savedDebug;
		}
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain(
			'[coder-settlement] stale-claim TTL not registered for an invalid (undefined) directory; automatic reclaim disabled for every claim in this process:',
		);
		expect(lines[1]).toContain(
			`[coder-settlement] stale-claim TTL not registered for ${JSON.stringify(dir)}; automatic reclaim disabled for every claim in this process:`,
		);
		expect([...settlementInternals.staleTtlByRoot.keys()]).toEqual([
			'\u0000registration-failed',
		]);
	});
});

describe('real plugin boot: disabled guardrails and a redirected root (#4200 te2)', () => {
	const ENV_KEYS = [
		'XDG_CONFIG_HOME',
		'XDG_DATA_HOME',
		'XDG_CACHE_HOME',
		'APPDATA',
		'LOCALAPPDATA',
	] as const;
	const saved = new Map<string, string | undefined>();
	let envRoot = '';

	beforeAll(() => {
		envRoot = canonicalMkdtemp('swarm4200-te2-env-');
		for (const key of [...ENV_KEYS, 'OPENCODE_SWARM_DEBUG']) {
			saved.set(key, process.env[key]);
		}
		for (const key of ENV_KEYS) process.env[key] = envRoot;
		delete process.env.OPENCODE_SWARM_DEBUG;
	});
	beforeEach(() => settlementInternals.staleTtlByRoot.clear());
	afterEach(async () => {
		settlementInternals.staleTtlByRoot.clear();
		resetTelemetryForTesting();
		await closeAllProjectDbs();
		resetSwarmState();
		for (const dir of fixtureRoots.splice(0)) {
			try {
				safeRmRecursive(dir);
			} catch {
				// a lingering detached writer handle must not fail the suite
			}
		}
	});
	afterAll(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			safeRmRecursive(envRoot);
		} catch {
			// best-effort
		}
	});

	async function boot(directory: string): Promise<void> {
		const ctx = {
			client: {},
			project: {} as unknown,
			directory,
			worktree: directory,
			serverUrl: new URL('http://localhost:3000'),
			$: {} as unknown,
		};
		const originals = {
			warn: console.warn,
			error: console.error,
			log: console.log,
		};
		console.warn = () => {};
		console.error = () => {};
		console.log = () => {};
		try {
			await OpenCodeSwarm.server(ctx as never);
			await Bun.sleep(SETTLE_MS);
		} finally {
			console.warn = originals.warn;
			console.error = originals.error;
			console.log = originals.log;
		}
	}

	test('guardrails.enabled=false at boot registers "disabled": nothing bounds the coder, so no automatic reclaim', async () => {
		const dir = fixtureRoot('swarm4200-te2-off-');
		fs.mkdirSync(path.join(dir, '.opencode'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({ guardrails: { enabled: false } }),
		);
		await boot(dir);
		// Registered as disabled (size 1), not merely unregistered.
		expect(settlementInternals.staleTtlByRoot.size).toBe(1);
		expect(resolve(dir)).toBeNull();
	}, 60_000);

	test('a directory redirected to its owning root registers the OWNING root (where the delegation gate claims), not the opened subdirectory', async () => {
		const root = fixtureRoot('swarm4200-te2-redirect-');
		// `.swarm/` plus a project indicator makes an ancestor claim its children.
		fs.mkdirSync(path.join(root, '.swarm'), { recursive: true });
		fs.writeFileSync(path.join(root, 'package.json'), '{}');
		const child = path.join(root, 'packages', 'app');
		fs.mkdirSync(child, { recursive: true });
		await boot(child);
		expect(resolve(root)).toBe(120 * MIN);
		expect(resolve(child)).toBeNull();
		expect(settlementInternals.staleTtlByRoot.size).toBe(1);
	}, 60_000);
});

describe('full sentences for a disabled reclaim and a released claim (#4200 te2)', () => {
	const base = {
		taskId: '1.1',
		state: 'DISPATCHED' as const,
		ownedByLiveForeignPid: false,
	};

	test('diagnose: an in-process claim with no TTL says why reclaim is off, naming all four causes', () => {
		for (const ttl of [null, undefined]) {
			const s = classifySettlementWalState(
				{ ...base, ownedInProcess: true, inProcessClaimTtlMs: ttl } as never,
				null,
			);
			expect(s.explanation).toContain(
				'(stale reclaim is disabled: coder max_duration_minutes is 0, a coder idle_timeout_minutes is above 120, guardrails are off or hooks.agent_activity is off, in this project or in any other project or worktree lane loaded in this process, a plugin registration in this process failed, or the plugin registered no stale-claim TTL for this project)',
			);
			expect(s.explanation).not.toContain('reclaims it without --force');
		}
	});

	test('diagnose: this process owns the WAL but the claim was released -> names the release paths and that recovery is unfinished', () => {
		const s = classifySettlementWalState(
			{ ...base, processId: process.pid, ownedInProcess: false } as never,
			null,
		);
		expect(s.explanation).toContain(
			'settlement whose owner is this process but whose in-process claim was already released (by --force, a stale-ttl reclaim, or a completion that did not settle it), so it is no longer tracked as in flight and recovery has not finished',
		);
		expect(s.suggestedNextCommand).toBe('/swarm recover 1.1');
	});

	describe('/swarm recover with a claimed WAL and no registered TTL', () => {
		let directory = '';
		let cleanup = (): void => {};
		const realResolve = settlementInternals.resolveDispatchStaleTtlMs;
		const config = {
			max_iterations: 5,
			qa_retry_limit: 3,
			inject_phase_reminders: true,
			hooks: { delegation_gate: true },
			worktree: { policy: 'disabled' },
		} as PluginConfig;
		const git = (args: string[]) => {
			const r = spawnSync('git', ['-C', directory, ...args], {
				cwd: directory,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				encoding: 'utf8',
				timeout: 10_000,
				windowsHide: true,
			});
			if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
		};
		beforeEach(async () => {
			resetSwarmState();
			settlementInternals.liveDispatches.clear();
			({ dir: directory, cleanup } = createSafeTestDir('te2-recover-'));
			git(['init']);
			git(['config', 'user.email', 't@example.com']);
			git(['config', 'user.name', 'T']);
			fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
			fs.writeFileSync(
				path.join(directory, 'src', 'f.ts'),
				'export const f = 1;\n',
			);
			git(['add', '.']);
			git(['commit', '-m', 'seed']);
			fs.appendFileSync(
				path.join(directory, '.git', 'info', 'exclude'),
				'\n.swarm/\n',
			);
			await writeApprovedPlan(directory, [{ id: '1.1', files: ['src/f.ts'] }]);
			ensureAgentSession('parent', 'architect', directory).currentTaskId =
				'1.1';
			await createDelegationGateHook(config, directory).toolBefore(
				{ tool: 'Task', sessionID: 'parent', callID: 'te2' },
				{
					args: {
						subagent_type: 'coder',
						task_id: '1.1',
						prompt:
							'TASK: 1.1\nFILE: src/f.ts\nACCEPTANCE: feature is implemented and verified',
					},
				},
			);
		});
		afterEach(() => {
			settlementInternals.resolveDispatchStaleTtlMs = realResolve;
			resetSwarmState();
			settlementInternals.liveDispatches.clear();
			cleanup();
		});

		test('the refusal states the disabled reclaim in full, including the no-registered-TTL cause', async () => {
			settlementInternals.resolveDispatchStaleTtlMs = () => null;
			const out = await handleRecoverCommand(directory, []);
			expect(out).toContain(
				'Stale reclaim is disabled for this project in this process (coder max_duration_minutes is 0, a coder idle_timeout_minutes is above 120, guardrails are off or hooks.agent_activity is off, here or in any other project or worktree lane loaded in this process, a plugin registration in this process failed, or the plugin registered no stale-claim TTL here), so only --force releases it.',
			);
			expect(out).not.toContain('reclaims it once its WAL is older than');
		});
	});
});

describe('liveness quiet period registry (#4200 round 10)', () => {
	const quietOf = (minutes: number) =>
		GuardrailsConfigSchema.parse({
			profiles: { coder: { idle_timeout_minutes: minutes } },
		});
	const quiet = settlementInternals.resolveLivenessQuietMs;
	beforeEach(() => settlementInternals.staleTtlByRoot.clear());
	afterEach(() => {
		settlementInternals.staleTtlByRoot.clear();
		for (const dir of fixtureRoots.splice(0)) safeRmRecursive(dir);
	});

	test('a registered root resolves its own quiet period; an unregistered root the 30-minute floor', () => {
		const dir = fixtureRoot('swarm4200-r10-quiet-');
		expect(quiet(dir)).toBe(30 * MIN);
		registerCoderDispatchStaleTtl(dir, GuardrailsConfigSchema.parse({}));
		expect(quiet(dir)).toBe(60 * MIN);
	});

	test('a re-init keeps the longer quiet period, in either order', () => {
		const up = fixtureRoot('swarm4200-r10-up-');
		registerCoderDispatchStaleTtl(up, quietOf(60));
		registerCoderDispatchStaleTtl(up, quietOf(120));
		expect(quiet(up)).toBe(120 * MIN);
		const down = fixtureRoot('swarm4200-r10-down-');
		registerCoderDispatchStaleTtl(down, quietOf(120));
		registerCoderDispatchStaleTtl(down, quietOf(60));
		expect(quiet(down)).toBe(120 * MIN);
	});

	test('an entry of unexpected shape (another loaded copy) reads as disabled, and a later registration stays disabled', () => {
		const map = settlementInternals.staleTtlByRoot as Map<string, unknown>;
		for (const foreign of [
			7_200_000,
			{ ttlMs: 7_200_000, quietMs: Number.NaN },
			{ ttlMs: Number.NaN, quietMs: 60 * MIN },
		]) {
			map.clear();
			const dir = fixtureRoot('swarm4200-r10-shape-');
			registerCoderDispatchStaleTtl(dir, GuardrailsConfigSchema.parse({}));
			expect(map.size).toBe(1);
			const [key] = [...map.keys()];
			map.set(key as string, foreign);
			expect(resolve(dir)).toBeNull();
			expect(quiet(dir)).toBe(30 * MIN);
			expect(
				registerCoderDispatchStaleTtl(dir, GuardrailsConfigSchema.parse({})),
			).toBeNull();
			expect(resolve(dir)).toBeNull();
			expect(quiet(dir)).toBe(60 * MIN);
		}
	});

	test('a quiet period above the 2 h idle-session sweep TTL turns reclaim off for every claim; exactly 120 minutes does not (#4200 round 15)', () => {
		expect(STALE_SESSION_TTL_MS).toBe(120 * MIN);
		const at120 = fixtureRoot('swarm4200-r15-120-');
		expect(registerCoderDispatchStaleTtl(at120, quietOf(120))).toBe(120 * MIN);
		expect(resolve(at120)).toBe(120 * MIN);
		expect(quiet(at120)).toBe(120 * MIN);
		const at121 = fixtureRoot('swarm4200-r15-121-');
		expect(registerCoderDispatchStaleTtl(at121, quietOf(121))).toBeNull();
		expect(resolve(at121)).toBeNull();
		expect(quiet(at121)).toBe(121 * MIN);
		// The any-disabled rule: the 120-minute root is now off too.
		expect(resolve(at120)).toBeNull();
		// A coder-role profile variant counts like the canonical coder.
		settlementInternals.staleTtlByRoot.clear();
		const mega = fixtureRoot('swarm4200-r15-mega-');
		expect(
			registerCoderDispatchStaleTtl(
				mega,
				GuardrailsConfigSchema.parse({
					profiles: { mega_coder: { idle_timeout_minutes: 150 } },
				}),
			),
		).toBeNull();
	});

	test('a disabled registration still keeps the longer quiet period for a later one', () => {
		const dir = fixtureRoot('swarm4200-r10-off-');
		registerCoderDispatchStaleTtl(dir, quietOf(200), {
			toolCallsTracked: false,
		});
		expect(registerCoderDispatchStaleTtl(dir, quietOf(60))).toBeNull();
		expect(quiet(dir)).toBe(200 * MIN);
	});
});
