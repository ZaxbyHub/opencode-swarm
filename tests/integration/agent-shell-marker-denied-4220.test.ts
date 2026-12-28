/**
 * #4220 AC8, extra pin: a shell call that `tool.execute.before` refused is not
 * marked by a later `shell.env` with its callID.
 *
 * Boots the real plugin `server()` (the reason this file is under
 * tests/integration). Each test first checks that an allowed call is marked,
 * so a plugin without the hook cannot pass. Red at base, green after the fix.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import OpenCodeSwarmPlugin from '../../src/index';
import { resetSwarmState } from '../../src/state';
import { resetTelemetryForTesting } from '../../src/telemetry';
import { canonicalMkdtemp, removeTreeWithRetry } from '../helpers/tmpdir';

type Hook = (input: unknown, output: unknown) => Promise<void>;
type Env = Record<string, string>;

const MARKED = {
	UNRELATED: 'kept',
	SWARM_AGENT_SHELL: '1',
	SWARM_ALLOW_HUMAN_ONLY_CLI: '',
};
const UNTOUCHED = { UNRELATED: 'kept' };
const SESSION = 'agent-shell-marker-denied-4220';
const NO_HOOK = 'no shell.env hook in the plugin hook map';

let directory = '';
let configHome = '';
let previousXdg: string | undefined;

beforeEach(() => {
	directory = canonicalMkdtemp('swarm-shell-denied-');
	configHome = canonicalMkdtemp('swarm-shell-denied-xdg-');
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
			removeTreeWithRetry(dir);
		} catch {
			/* held handles on Windows; disposable */
		}
	}
});

async function boot() {
	const opencodeDir = path.join(directory, '.opencode');
	fs.mkdirSync(opencodeDir, { recursive: true });
	fs.writeFileSync(
		path.join(opencodeDir, 'opencode-swarm.json'),
		JSON.stringify({
			version_check: false,
			knowledge: { enabled: false, hive_enabled: false },
			guardrails: { enabled: true },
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
	const shellEnvHook = hooks['shell.env'] as Hook | undefined;

	return {
		/** `ran`, or the refusal message. */
		async before(
			tool: string,
			callID: string,
			command: string,
		): Promise<string> {
			try {
				await before(
					{ tool, sessionID: SESSION, callID },
					{ args: { command } },
				);
				return 'ran';
			} catch (error) {
				return (error as Error).message;
			}
		},
		/** What `shell.env` left behind for one call, as one word. */
		async env(callID: string): Promise<string> {
			if (typeof shellEnvHook !== 'function') return NO_HOOK;
			const output = { env: { ...UNTOUCHED } as Env };
			await shellEnvHook(
				{ cwd: directory, sessionID: SESSION, callID },
				output,
			);
			if (Bun.deepEquals(output.env, MARKED)) return 'marked';
			if (Bun.deepEquals(output.env, UNTOUCHED)) return 'untouched';
			return `env ${JSON.stringify(output.env)}`;
		},
	};
}

describe('#4220 AC8 a refused call is not marked (red pins)', () => {
	for (const tool of ['bash', 'shell']) {
		test(`${tool}: the refused callID stays unmarked`, async () => {
			const host = await boot();
			expect(await host.before(tool, 'call-ok', 'echo hello')).toBe('ran');
			expect(await host.before(tool, 'call-no', 'git push --force')).toMatch(
				/Force push detected/,
			);
			expect(`AC8 ${tool} allowed: ${await host.env('call-ok')}`).toBe(
				`AC8 ${tool} allowed: marked`,
			);
			expect(`AC8 ${tool} refused: ${await host.env('call-no')}`).toBe(
				`AC8 ${tool} refused: untouched`,
			);
		}, 120_000);
	}
});
