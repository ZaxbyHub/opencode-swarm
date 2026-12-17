/**
 * PR #4200 review NF2 / NF3 (#4199): the stale in-process coder-claim TTL is
 * taken from the guardrails config plugin init parsed — the same object the
 * coder duration limit is enforced with — never from a later re-read of the
 * config file.
 *
 * - NF2: a mid-session config edit (coder 0 -> 45, or 240 -> 45) must not
 *   change the TTL recovery uses, or recovery could reclaim a coder the
 *   running guardrails hooks still allow. Pinned through a REAL plugin boot
 *   (src/index.ts default export's server(), the
 *   index-bootstrap-root-ownership-2679 harness shape) plus the registration
 *   semantics: an unregistered root is disabled, a re-registration merges
 *   conservatively, the registry is bounded.
 * - NF3: resolving the TTL runs on per-tool-call paths, so it must not emit
 *   config diagnostics. With a malformed config file the full loader adds a
 *   deferred warning per call (positive control); the resolver adds none.
 *
 * Env isolation is XDG-only (plus APPDATA/LOCALAPPDATA), as in the 2679
 * harness; OPENCODE_SWARM_DEBUG is pinned off for the suite. No clock reads:
 * the post-boot drain is a fixed sleep.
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
import * as fs from 'node:fs';
import path from 'node:path';
import { loadPluginConfig } from '../../src/config/loader';
import { GuardrailsConfigSchema } from '../../src/config/schema';
import { closeAllProjectDbs } from '../../src/db/project-db';
import OpenCodeSwarm from '../../src/index';
import {
	clearDeferredWarnings,
	getDeferredWarnings,
} from '../../src/services/warning-buffer';
import { resetSwarmState } from '../../src/state';
import { resetTelemetryForTesting } from '../../src/telemetry';
import {
	registerCoderDispatchStaleTtl,
	_internals as settlementInternals,
} from '../../src/workflow/coder-settlement';
import { safeRmRecursive } from '../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../helpers/tmpdir';

const MIN = 60_000;
/** Fixed drain (ms) after server() resolves, for the post-resolution writer queue. */
const SETTLE_MS = 3500;
const ISOLATED_ENV_KEYS = [
	'XDG_CONFIG_HOME',
	'XDG_DATA_HOME',
	'XDG_CACHE_HOME',
	'APPDATA',
	'LOCALAPPDATA',
] as const;
const MANAGED_ENV_KEYS = ['OPENCODE_SWARM_DEBUG'] as const;

const resolve = settlementInternals.resolveDispatchStaleTtlMs;
const fixtureRoots: string[] = [];
const savedEnv = new Map<string, string | undefined>();
let isolatedEnvRoot = '';

beforeAll(() => {
	isolatedEnvRoot = canonicalMkdtemp('swarm4200-ttl-env-');
	for (const key of ISOLATED_ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
		process.env[key] = isolatedEnvRoot;
	}
	for (const key of MANAGED_ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}
});

beforeEach(() => {
	settlementInternals.staleTtlByRoot.clear();
	clearDeferredWarnings();
});

afterEach(async () => {
	settlementInternals.staleTtlByRoot.clear();
	clearDeferredWarnings();
	resetTelemetryForTesting();
	await closeAllProjectDbs();
	resetSwarmState();
	for (const dir of fixtureRoots.splice(0)) {
		try {
			safeRmRecursive(dir);
		} catch {
			// best-effort: a lingering detached writer handle must not fail the suite
		}
	}
});

afterAll(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	if (isolatedEnvRoot) {
		try {
			safeRmRecursive(isolatedEnvRoot);
		} catch {
			// best-effort
		}
	}
});

function fixtureRoot(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	fixtureRoots.push(dir);
	return dir;
}

function writeProjectConfig(directory: string, value: unknown): void {
	const file = path.join(directory, '.opencode', 'opencode-swarm.json');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(
		file,
		typeof value === 'string' ? value : JSON.stringify(value),
	);
}

const coderLimit = (minutes: number) => ({
	guardrails: { profiles: { coder: { max_duration_minutes: minutes } } },
});

function parsed(minutes: number) {
	return GuardrailsConfigSchema.parse(coderLimit(minutes).guardrails);
}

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

describe('real plugin boot registers the stale-claim TTL it enforces (#4200 NF2)', () => {
	test('the init limit wins over the config file edited mid-session, and a re-init merges conservatively', async () => {
		const dir = fixtureRoot('swarm4200-ttl-boot-');
		writeProjectConfig(dir, coderLimit(240));
		expect(resolve(dir)).toBeNull();

		await boot(dir);
		expect(resolve(dir)).toBe(270 * MIN);
		// The running hooks still enforce 240 min; an edit to 45 (which would
		// give the 2 h floor) must not shorten the reclaim horizon.
		writeProjectConfig(dir, coderLimit(45));
		expect(resolve(dir)).toBe(270 * MIN);

		// A second init in the same process with an unlimited coder: either
		// set of hooks may be enforcing, so reclaim turns off and an edit
		// back to a bounded limit does not turn it on again.
		writeProjectConfig(dir, coderLimit(0));
		await boot(dir);
		expect(resolve(dir)).toBeNull();
		writeProjectConfig(dir, coderLimit(45));
		expect(resolve(dir)).toBeNull();
	}, 60_000);

	test('#4200 review R1: hooks.agent_activity off at boot registers "disabled" (no in-flight visibility), not the TTL', async () => {
		const dir = fixtureRoot('swarm4200-ttl-noactivity-');
		writeProjectConfig(dir, {
			...coderLimit(240),
			hooks: { agent_activity: false },
		});
		await boot(dir);
		expect(settlementInternals.staleTtlByRoot.size).toBe(1);
		expect(resolve(dir)).toBeNull();
	}, 60_000);
});

describe('a config file that cannot be loaded (#4200 NF1)', () => {
	// The user-level config lives under the suite's isolated XDG_CONFIG_HOME.
	const userConfigFile = () =>
		path.join(isolatedEnvRoot, 'opencode', 'opencode-swarm.json');
	afterEach(() => {
		fs.rmSync(userConfigFile(), { force: true });
	});
	function writeUserConfig(value: unknown): void {
		fs.mkdirSync(path.dirname(userConfigFile()), { recursive: true });
		fs.writeFileSync(userConfigFile(), JSON.stringify(value));
	}

	test('boot falls back to the defaults for the TTL too (2 h), not to disabled', async () => {
		const dir = fixtureRoot('swarm4200-ttl-broken-');
		writeProjectConfig(dir, '{ "guardrails": { "profiles": ');
		await boot(dir);
		expect(resolve(dir)).toBe(120 * MIN);
	}, 60_000);

	test('control: a valid user-level coder limit of 240 alone gives 270 min', async () => {
		const dir = fixtureRoot('swarm4200-ttl-user-');
		writeUserConfig(coderLimit(240));
		await boot(dir);
		expect(resolve(dir)).toBe(270 * MIN);
	}, 60_000);

	test('a broken project config resets guardrails to the defaults: the valid user-level 240 is ignored, 2 h', async () => {
		const dir = fixtureRoot('swarm4200-ttl-user-broken-');
		writeUserConfig(coderLimit(240));
		writeProjectConfig(dir, '{ "guardrails": { "profiles": ');
		await boot(dir);
		expect(resolve(dir)).toBe(120 * MIN);
	}, 60_000);

	test('a project config that is valid JSON but fails the schema keeps the user-level 240: 270 min', async () => {
		const dir = fixtureRoot('swarm4200-ttl-user-invalid-');
		writeUserConfig(coderLimit(240));
		writeProjectConfig(dir, {
			guardrails: { profiles: { coder: { max_duration_minutes: 'soon' } } },
		});
		await boot(dir);
		expect(resolve(dir)).toBe(270 * MIN);
	}, 60_000);

	test('a broken user-level config resets guardrails to the defaults: the valid project 240 is ignored, 2 h', async () => {
		const dir = fixtureRoot('swarm4200-ttl-user-corrupt-');
		fs.mkdirSync(path.dirname(userConfigFile()), { recursive: true });
		fs.writeFileSync(userConfigFile(), '{ "guardrails": { "profiles": ');
		writeProjectConfig(dir, coderLimit(240));
		await boot(dir);
		expect(resolve(dir)).toBe(120 * MIN);
	}, 60_000);

	test('a project config with one malformed value and no user config recovers with guardrails enabled: 2 h, not disabled', async () => {
		const dir = fixtureRoot('swarm4200-ttl-7b-');
		writeProjectConfig(dir, {
			guardrails: { profiles: { coder: { max_duration_minutes: 'soon' } } },
		});
		await boot(dir);
		expect(resolve(dir)).toBe(120 * MIN);
	}, 60_000);
});

describe('registration semantics (#4200 NF2)', () => {
	test('an unregistered root resolves to null (disabled) whatever its config file says', () => {
		const dir = fixtureRoot('swarm4200-ttl-unreg-');
		writeProjectConfig(dir, coderLimit(45));
		expect(resolve(dir)).toBeNull();
		expect(resolve(path.join(dir, 'missing-child'))).toBeNull();
	});

	test('re-registration merges conservatively: the longer TTL wins, and disabled is sticky', () => {
		const dir = fixtureRoot('swarm4200-ttl-merge-');
		expect(registerCoderDispatchStaleTtl(dir, parsed(240))).toBe(270 * MIN);
		expect(registerCoderDispatchStaleTtl(dir, parsed(60))).toBe(270 * MIN);
		expect(resolve(dir)).toBe(270 * MIN);
		expect(registerCoderDispatchStaleTtl(dir, parsed(300))).toBe(330 * MIN);
		expect(registerCoderDispatchStaleTtl(dir, parsed(0))).toBeNull();
		expect(registerCoderDispatchStaleTtl(dir, parsed(45))).toBeNull();
		expect(resolve(dir)).toBeNull();
	});

	test('a disabled first registration stays disabled', () => {
		const dir = fixtureRoot('swarm4200-ttl-first-null-');
		expect(
			registerCoderDispatchStaleTtl(
				dir,
				GuardrailsConfigSchema.parse({ enabled: false }),
			),
		).toBeNull();
		expect(registerCoderDispatchStaleTtl(dir, parsed(240))).toBeNull();
		expect(resolve(dir)).toBeNull();
	});

	test('the registry is bounded: the oldest root is evicted (and then resolves disabled)', () => {
		const base = fixtureRoot('swarm4200-ttl-cap-');
		const roots = Array.from({ length: 257 }, (_, i) =>
			path.join(base, `root-${i}`),
		);
		for (const root of roots) registerCoderDispatchStaleTtl(root, parsed(240));
		expect(settlementInternals.staleTtlByRoot.size).toBe(256);
		expect(resolve(roots[0] as string)).toBeNull();
		expect(resolve(roots[1] as string)).toBe(270 * MIN);
		expect(resolve(roots[256] as string)).toBe(270 * MIN);
	});

	test('registration never throws: a bad directory records only the failure marker, which disables every claim (#4200 round 12)', () => {
		expect(registerCoderDispatchStaleTtl(undefined as never, parsed(240))).toBe(
			null,
		);
		expect([...settlementInternals.staleTtlByRoot.keys()]).toEqual([
			'\u0000registration-failed',
		]);
		const dir = fixtureRoot('swarm4200-ttl-after-failure-');
		expect(registerCoderDispatchStaleTtl(dir, parsed(240))).toBe(270 * MIN);
		expect(resolve(dir)).toBeNull();
	});
});

describe('resolving the TTL emits no config diagnostics (#4200 NF3)', () => {
	test('a malformed config file: the loader buffers a warning per call, the resolver none', () => {
		const dir = fixtureRoot('swarm4200-ttl-nf3-');
		writeProjectConfig(dir, '{ "guardrails": ');
		registerCoderDispatchStaleTtl(dir, parsed(240));

		// Positive control: the full loader re-emits its diagnostic per call.
		loadPluginConfig(dir);
		const afterOneLoad = getDeferredWarnings().length;
		expect(afterOneLoad).toBeGreaterThan(0);
		clearDeferredWarnings();

		for (let i = 0; i < 60; i += 1) {
			expect(resolve(dir)).toBe(270 * MIN);
		}
		expect(getDeferredWarnings()).toEqual([]);
	});
});
