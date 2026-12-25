/**
 * #4220 AC8: the registered `shell.env` hook marks every agent shell call and
 * never a human `!cmd` or a pty.
 *
 * Boots the real plugin `server()` (the reason this file is under
 * tests/integration) and drives its hook map. An agent call is one whose
 * callID `tool.execute.before` saw for the `bash` or `shell` tool; a host
 * sends a human `!cmd` to `shell.env` alone and a pty without ids.
 * Red at base (no `shell.env` hook), green after the fix.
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

describe('#4220 AC8 shell.env marks agent shell calls only', () => {
	for (const tool of ['bash', 'shell']) {
		test(`an agent ${tool} call gets the mark and loses the override`, async () => {
			const host = await boot();
			await host.before(tool, 'call-x', ECHO);
			expect(await host.env(agentCall('call-x'))).toBe('marked');
		}, 120_000);
	}

	for (const [id, input] of [
		['a human !cmd (unknown callID)', agentCall('call-human')],
		['no callID', { sessionID: SESSION }],
		['a pty (no sessionID, no callID)', {}],
	] as [string, { sessionID?: string; callID?: string }][]) {
		test(`${id} is left unchanged`, async () => {
			const host = await boot();
			await host.before('bash', 'call-agent', ECHO);
			const seen = [
				`other: ${await host.env(input)}`,
				`agent: ${await host.env(agentCall('call-agent'))}`,
			];
			expect(seen.join('; ')).toBe('other: untouched; agent: marked');
		}, 120_000);
	}

	test('two parallel calls each match their own id', async () => {
		const host = await boot();
		await Promise.all([
			host.before('bash', 'call-a', ECHO),
			host.before('bash', 'call-b', ECHO),
		]);
		const seen = [
			`b: ${await host.env(agentCall('call-b'))}`,
			`a: ${await host.env(agentCall('call-a'))}`,
		];
		expect(seen.join('; ')).toBe('b: marked; a: marked');
	}, 120_000);

	test('a non-shell tool does not mark its callID', async () => {
		const host = await boot();
		await host.before('read', 'call-read', { filePath: 'x.txt' });
		await host.before('bash', 'call-bash', ECHO);
		const seen = [
			`read: ${await host.env(agentCall('call-read'))}`,
			`bash: ${await host.env(agentCall('call-bash'))}`,
		];
		expect(seen.join('; ')).toBe('read: untouched; bash: marked');
	}, 120_000);

	test('the mark is applied with guardrails disabled', async () => {
		const host = await boot(false);
		await host.before('bash', 'call-off', ECHO);
		expect(await host.env(agentCall('call-off'))).toBe('marked');
	}, 120_000);

	test('tool.execute.after forgets the id', async () => {
		const host = await boot();
		await host.before('bash', 'call-done', ECHO);
		await host.before('bash', 'call-open', ECHO);
		const seen = [`before: ${await host.env(agentCall('call-done'))}`];
		await host.after('bash', 'call-done');
		seen.push(`after: ${await host.env(agentCall('call-done'))}`);
		seen.push(`open: ${await host.env(agentCall('call-open'))}`);
		expect(seen.join('; ')).toBe(
			'before: marked; after: untouched; open: marked',
		);
	}, 120_000);

	test('a refused command does not make a later shell.env throw', async () => {
		const host = await boot();
		await expect(
			host.before('bash', 'call-refused', { command: 'git push --force' }),
		).rejects.toThrow(/Force push detected/);
		// Marked or not, the hook only has to answer.
		const state = await host.env(agentCall('call-refused'));
		const answered = state === 'marked' || state === 'untouched';
		expect(answered ? 'answered' : state).toBe('answered');
	}, 120_000);
});
