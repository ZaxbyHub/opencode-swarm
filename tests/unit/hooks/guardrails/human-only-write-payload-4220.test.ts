/**
 * #4220 AC7: the write and patch checks refuse a script payload that holds a
 * human-only call written with a backslash or a redirection inside it.
 *
 * Every row goes through the live `toolBefore` hook in an architect session.
 * The `status` controls use the same tool, argument key and path, so a
 * refusal can only come from the payload check. Backslash and redirection rows
 * are red at base and green after the fix, as is the literal `newString` row;
 * the other literal rows and the allowed rows are green both ways. No payload is executed or written.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const workspace = canonicalMkdtemp('human-only-write-4220-');
afterAll(() => removeTreeWithRetry(workspace));
afterEach(() => resetSwarmState());

const REFUSAL = /script invoking a human-only swarm CLI subcommand/;
const TARGET = 'scripts/approve.sh';
const R = 'bunx opencode-swarm run';

const patchOf = (line: string): string =>
	`*** Begin Patch\n*** Add File: ${TARGET}\n+${line}\n*** End Patch\n`;

interface Surface {
	id: string;
	tool: string;
	args(line: string): Record<string, unknown>;
}

const SURFACES: Surface[] = [
	{
		id: 'write.content',
		tool: 'write',
		args: (line) => ({ filePath: TARGET, content: `${line}\n` }),
	},
	...['content', 'text', 'new_string', 'newText'].map((key) => ({
		id: `edit.${key}`,
		tool: 'edit',
		args: (line: string) => ({ filePath: TARGET, [key]: `${line}\n` }),
	})),
	{
		// The key OpenCode's own `edit` tool sends.
		id: 'edit.newString',
		tool: 'edit',
		args: (line) => ({
			filePath: TARGET,
			oldString: 'x',
			newString: `${line}\n`,
		}),
	},
	{
		id: 'apply_patch',
		tool: 'apply_patch',
		args: (line) => ({ patchText: patchOf(line) }),
	},
	{
		id: 'swarm_apply_patch',
		tool: 'swarm_apply_patch',
		args: (line) => ({ patch: patchOf(line), files: [TARGET] }),
	},
];

const REFUSED: [string, string][] = [
	['literal', `${R} acknowledge-spec-drift`],
	[
		'backslash-dash',
		String.raw`bunx opencode-swarm run acknowledge\-spec-drift`,
	],
	[
		'backslash-letter',
		String.raw`bunx opencode-swarm run a\cknowledge-spec-drift`,
	],
	['stderr-dup', `${R} 2>&1 acknowledge-spec-drift`],
	['stdout-null', `${R} >/dev/null acknowledge-spec-drift`],
	['both-null', `${R} &>/dev/null acknowledge-spec-drift`],
	['memory-backslash', String.raw`bunx opencode-swarm run memory imp\ort`],
];

const ALLOWED: [string, string][] = [
	['status', `${R} status`],
	['status-redirect', `${R} 2>&1 status`],
	['prose', 'The opencode-swarm operator handles acknowledge-spec-drift.'],
	[
		'windows-path',
		String.raw`set LOG=C:\work\opencode-swarm\run-logs\acknowledge-spec-drift.txt`,
	],
	[
		'regex-source',
		String.raw`const re = /opencode-swarm\s+run\s+(acknowledge-spec-drift)/;`,
	],
];

let calls = 0;

async function refusal(surface: Surface, line: string): Promise<string | null> {
	calls += 1;
	const sessionID = `human-only-write-4220-${calls}`;
	resetSwarmState();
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
	try {
		await hooks.toolBefore(
			{ tool: surface.tool, sessionID, callID: `call-${calls}` },
			{ args: surface.args(line) },
		);
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

describe('#4220 AC7 write and patch payloads', () => {
	for (const surface of SURFACES) {
		for (const [name, line] of REFUSED) {
			test(`${surface.id} ${name} is refused`, async () => {
				const message = await refusal(surface, line);
				const row = `${surface.id}/${name}`;
				const result =
					message !== null && REFUSAL.test(message)
						? `AC7 REFUSED ${row}`
						: `AC7 NOT REFUSED ${row}: got ${message ?? 'allow'}`;
				expect(result).toBe(`AC7 REFUSED ${row}`);
			});
		}
		for (const [name, line] of ALLOWED) {
			test(`${surface.id} ${name} is allowed`, async () => {
				const message = await refusal(surface, line);
				const row = `${surface.id}/${name}`;
				const result =
					message === null
						? `AC7 ALLOWED ${row}`
						: `AC7 OVER-REFUSED ${row}: got ${message}`;
				expect(result).toBe(`AC7 ALLOWED ${row}`);
			});
		}
	}
});
