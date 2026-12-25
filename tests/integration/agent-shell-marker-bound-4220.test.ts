/**
 * #4220 AC8: `shell.env` remembers at most 1024 pending ids and evicts the
 * oldest first. With 256 pending the first id is still marked; after 1100 the
 * first ids are forgotten and the newest is marked.
 *
 * Kept apart from agent-shell-marker-4220.test.ts because 1100 calls through
 * the whole hook chain take tens of seconds. Red at base (no `shell.env`
 * hook), green after the fix.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import OpenCodeSwarmPlugin from '../../src/index';
import { resetSwarmState } from '../../src/state';
import { resetTelemetryForTesting } from '../../src/telemetry';
import { canonicalMkdtemp } from '../helpers/tmpdir';

type Hook = (input: unknown, output: unknown) => Promise<void>;
type Env = Record<string, string>;

const MARKED = {
	UNRELATED: 'kept',
	SWARM_AGENT_SHELL: '1',
	SWARM_ALLOW_HUMAN_ONLY_CLI: '',
};
const UNTOUCHED = { UNRELATED: 'kept' };
const SESSION = 'agent-shell-marker-4220';
const NO_HOOK = 'AC8 NO shell.env HOOK in the plugin hook map';

let directory = '';
let configHome = '';
let previousXdg: string | undefined;

beforeEach(() => {
	directory = canonicalMkdtemp('swarm-shell-env-');
	configHome = canonicalMkdtemp('swarm-shell-env-xdg-');
	previousXdg = process.env.XDG_CONFIG_HOME;
	process.env.XDG_CONFIG_HOME = configHome;
	resetSwarmState();
	resetTelemetryForTesting();
});

afterEach(() => {
	if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = previousXdg;
	resetSwarmState();
	resetTelemetryForTesting();
	for (const dir of [directory, configHome]) {
		try {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		} catch {
			/* held handles on Windows; disposable */
		}
	}
});

async function boot(guardrailsEnabled = true) {
	const opencodeDir = path.join(directory, '.opencode');
	fs.mkdirSync(opencodeDir, { recursive: true });
	fs.writeFileSync(
		path.join(opencodeDir, 'opencode-swarm.json'),
		JSON.stringify({
			version_check: false,
			knowledge: { enabled: false, hive_enabled: false },
			guardrails: { enabled: guardrailsEnabled },
		}),
	);
	const hooks = (await (
		OpenCodeSwarmPlugin as unknown as {
			server: (c: unknown) => Promise<Record<string, unknown>>;
		}
	).server({
		client: {},
		project: {},
		directory,
		worktree: directory,
		serverUrl: new URL('http://localhost:3000'),
		$: {},
	})) as Record<string, unknown>;

	const before = hooks['tool.execute.before'] as Hook;
	const after = hooks['tool.execute.after'] as Hook;
	const shellEnvHook = hooks['shell.env'] as Hook | undefined;

	return {
		before(tool: string, callID: string, args: Record<string, unknown>) {
			return before({ tool, sessionID: SESSION, callID }, { args });
		},
		after(tool: string, callID: string) {
			return after(
				{ tool, sessionID: SESSION, callID, args: {} },
				{ title: '', output: 'ok', metadata: {} },
			);
		},
		/**
		 * What `shell.env` left behind for one host call, as one word. It never
		 * throws, so that the test's one final `expect` carries the reason.
		 */
		async env(input: { sessionID?: string; callID?: string }): Promise<string> {
			if (typeof shellEnvHook !== 'function') return NO_HOOK;
			const output = { env: { ...UNTOUCHED } as Env };
			try {
				await shellEnvHook({ cwd: directory, ...input }, output);
			} catch (error) {
				return `shell.env threw: ${(error as Error).message}`;
			}
			if (Bun.deepEquals(output.env, MARKED)) return 'marked';
			if (Bun.deepEquals(output.env, UNTOUCHED)) return 'untouched';
			return `env ${JSON.stringify(output.env)}`;
		},
	};
}

const agentCall = (callID: string) => ({ sessionID: SESSION, callID });
const ECHO = { command: 'echo hello' };

describe('#4220 AC8 shell.env remembers a bounded set of ids', () => {
	// Guardrails off: cheaper per call, and no call limit or breaker decides.
	test('at most 1024 pending ids, oldest evicted first', async () => {
		const host = await boot(false);
		// Without the hook there is nothing to bound: stop before the calls.
		const seen = [`no ids: ${await host.env({})}`];
		if (!seen[0].includes(NO_HOOK)) {
			/** Record `bulk-<from>` to `bulk-<to - 1>`, in batches to save time. */
			const record = async (from: number, to: number) => {
				for (let i = from; i < to; i += 100) {
					await Promise.all(
						Array.from({ length: Math.min(100, to - i) }, (_, j) =>
							host.before('bash', `bulk-${i + j}`, ECHO),
						),
					);
				}
			};
			const ask = async (label: string, id: string) =>
				seen.push(`${label}${id}: ${await host.env(agentCall(id))}`);
			// The two oldest ids are recorded alone, so their order is certain.
			await host.before('bash', 'bulk-0', ECHO);
			await host.before('bash', 'bulk-1', ECHO);
			await record(2, 256);
			await ask('at 256 ', 'bulk-0');
			await record(256, 1099);
			await host.before('bash', 'bulk-1099', ECHO);
			await ask('', 'bulk-1099');
			await ask('', 'bulk-0');
			// Never asked for before, so only eviction can have dropped it.
			await ask('', 'bulk-1');
		}
		expect(seen.join('; ')).toBe(
			'no ids: untouched; at 256 bulk-0: marked; bulk-1099: marked; bulk-0: untouched; bulk-1: untouched',
		);
	}, 120_000);
});
