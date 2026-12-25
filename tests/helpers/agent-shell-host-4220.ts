/**
 * Boots the real plugin `server()` in a temporary project and drives the hooks
 * that decide the agent shell mark (#4220). Callers sit under tests/integration.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import OpenCodeSwarmPlugin from '../../src/index';
import { resetSwarmState } from '../../src/state';
import { resetTelemetryForTesting } from '../../src/telemetry';
import { canonicalMkdtemp, removeTreeWithRetry } from './tmpdir';

type Hook = (input: unknown, output: unknown) => Promise<void>;

/** What a host sends to a hook. A pty has neither id. */
interface HostCall {
	sessionID?: string;
	callID?: string;
}

const UNTOUCHED = { UNRELATED: 'kept' };
const MARKED = {
	...UNTOUCHED,
	SWARM_AGENT_SHELL: '1',
	SWARM_ALLOW_HUMAN_ONLY_CLI: '',
};

export type AgentShellHost = Awaited<ReturnType<typeof bootAgentShellHost>>;

export async function bootAgentShellHost(guardrails: boolean) {
	const directory = canonicalMkdtemp('swarm-shell-host-');
	const configHome = canonicalMkdtemp('swarm-shell-host-xdg-');
	const previousXdg = process.env.XDG_CONFIG_HOME;
	const reset = () => {
		resetSwarmState();
		resetTelemetryForTesting();
	};
	const dispose = () => {
		if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = previousXdg;
		reset();
		for (const dir of [directory, configHome]) {
			try {
				removeTreeWithRetry(dir);
			} catch {
				/* held handles on Windows; disposable */
			}
		}
	};
	try {
		process.env.XDG_CONFIG_HOME = configHome;
		reset();
		fs.mkdirSync(path.join(directory, '.opencode'));
		fs.writeFileSync(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({
				version_check: false,
				knowledge: { enabled: false, hive_enabled: false },
				guardrails: { enabled: guardrails },
				repo_graph: { enabled: false },
			}),
		);
		const plugin = OpenCodeSwarmPlugin as unknown as {
			server: (c: unknown) => Promise<Record<string, Hook>>;
		};
		const hooks = await plugin.server({
			client: {},
			project: {},
			directory,
			worktree: directory,
			serverUrl: new URL('http://localhost:3000'),
			$: {},
		});
		return {
			dispose,
			/** `ran`, or the refusal message. */
			async before(call: HostCall, command = 'echo hello'): Promise<string> {
				try {
					await hooks['tool.execute.before'](
						{ tool: 'bash', ...call },
						{ args: { command } },
					);
					return 'ran';
				} catch (error) {
					return (error as Error).message;
				}
			},
			after(call: HostCall): Promise<void> {
				return hooks['tool.execute.after'](
					{ tool: 'bash', ...call, args: {} },
					{ title: '', output: 'ok', metadata: {} },
				);
			},
			/** What `shell.env` left behind, as one word. */
			async env(call: HostCall): Promise<string> {
				const output = { env: { ...UNTOUCHED } };
				await hooks['shell.env']({ cwd: directory, ...call }, output);
				if (Bun.deepEquals(output.env, MARKED)) return 'marked';
				if (Bun.deepEquals(output.env, UNTOUCHED)) return 'untouched';
				return `env ${JSON.stringify(output.env)}`;
			},
		};
	} catch (error) {
		dispose();
		throw error;
	}
}
