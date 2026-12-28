/**
 * The agent shell mark: how a process learns that an agent, not the human
 * operator, started it. The CLI refuses human-only commands from a marked
 * process.
 *
 * Leaf module, imported by the CLI, the plugin hooks and every spawn site, so
 * that the names that are set and the names that are read cannot drift apart.
 */

/** Set by the plugin on agent shell calls and on the children it starts. */
export const AGENT_SHELL_ENV = 'SWARM_AGENT_SHELL';

/** Set by an OpenCode 2 host on agent shell calls only. */
export const HOST_SESSION_ENV = 'OPENCODE_SESSION_ID';

/** The operator's opt-in for human-only commands without a terminal. */
export const HUMAN_ONLY_OVERRIDE_ENV = 'SWARM_ALLOW_HUMAN_ONLY_CLI';

/**
 * True when `env` belongs to a process an agent started. The plugin's own mark
 * counts by presence, so blanking it does not remove it; the host's session id
 * counts only when it holds a value.
 */
export function isAgentShell(env: Record<string, string | undefined>): boolean {
	return env[AGENT_SHELL_ENV] !== undefined || Boolean(env[HOST_SESSION_ENV]);
}

/** The fields of a host tool call that identify it. */
export interface AgentShellCall {
	tool?: unknown;
	callID?: unknown;
	sessionID?: unknown;
}

/**
 * Key of one pending call. It holds the session, because two sessions can hold
 * the same callID. JSON keeps ids that hold a separator apart.
 */
export function agentShellCallKey(call: AgentShellCall): string {
	return JSON.stringify([call.callID, call.sessionID ?? '']);
}

/**
 * Environment changes for a child that can run project code: set the mark and
 * drop the override (`null` deletes, see `mergeEnvForChild`). Spread it last,
 * so that no other override can undo it.
 */
export function agentChildEnvOverrides(): Record<string, string | null> {
	return { [AGENT_SHELL_ENV]: '1', [HUMAN_ONLY_OVERRIDE_ENV]: null };
}
