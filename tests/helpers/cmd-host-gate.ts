/**
 * The destructive gate on the `shell` tool of a host that reported cmd.exe
 * (PR #4160 round 7). There the command is cmd.exe text, so a glued launcher
 * such as `cmd/c`, `cmd,/c` or `cmd;/c` runs cmd.exe, while the `bash` tool
 * runs the same text through bash, which finds no such program (Git Bash:
 * `cmd/c: No such file or directory`).
 *
 * `gateOnCmdHost` runs the gate as the architect in `workspace` and returns
 * the refusal message, or null when the command is allowed. It resets the
 * swarm state before and after, and clears the host-shell report afterwards,
 * so a later test sees no cmd.exe host.
 */
import type { GuardrailsConfig } from '../../src/config/schema';
import { createGuardrailsHooks } from '../../src/hooks/guardrails';
import {
	recordObservedHostShell,
	resetObservedHostShell,
} from '../../src/hooks/shell-executor-context';
import { resetSwarmState, startAgentSession } from '../../src/state';

/** The shell a cmd.exe host reports. */
export const CMD_EXE_HOST_SHELL = 'C:\\Windows\\system32\\cmd.exe';

let calls = 0;

export async function gateOnCmdHost(
	workspace: string,
	command: string,
): Promise<string | null> {
	calls += 1;
	const sessionID = `cmd-host-gate-${calls}`;
	resetSwarmState();
	recordObservedHostShell(CMD_EXE_HOST_SHELL);
	try {
		startAgentSession(sessionID, 'architect', workspace);
		const hooks = createGuardrailsHooks(workspace, undefined, {
			enabled: true,
			max_tool_calls: 100_000,
			max_duration_minutes: 300,
			idle_timeout_minutes: 600,
			max_repetitions: 100_000,
			max_consecutive_errors: 100_000,
			warning_threshold: 0.99,
			profiles: undefined,
			block_destructive_commands: true,
		} as GuardrailsConfig);
		await hooks.toolBefore(
			{ tool: 'shell', sessionID, callID: `call-${calls}` },
			{ args: { command } },
		);
		return null;
	} catch (error) {
		return (error as Error).message;
	} finally {
		resetSwarmState();
		resetObservedHostShell();
	}
}
