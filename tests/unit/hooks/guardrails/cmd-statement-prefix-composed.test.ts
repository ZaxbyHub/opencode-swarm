/**
 * Issue #4082 - composed cmd.exe statement prefixes inside wrapper hops.
 *
 * RED at base, GREEN after the fix. The F-1 follow-through pins the
 * wrapper-hop product as a segment worth peeling: `cmd /c` (and nested
 * `cmd /c`) whose unwrapped form carries a cmd.exe statement prefix must
 * reach the destructive arms through the same peel-then-unwrap composition
 * as the seeded outer form, never as a bare unpeeled word.
 *
 * Every shape blocks at the gate AND the explain surface with the bare
 * command's own recursive-delete reason: a statement prefix or a `cmd /c`
 * hop does not move the working directory, so the peeled body keeps the
 * caller's cwd and the real target is judged (PR #4160, F-8-new; it used to
 * be refused as "working directory is uncertain"). The internal sentinel
 * never leaks into the message.
 *
 * The write-family block pins the F-3 write-analysis peel contract — scoped
 * honestly (PR #4160, R2) to the bare `for … do` / `if …` shapes: the
 * unpeeled segment must reach the caller's parse gate, so the block is the
 * fail-closed parse refusal. A plain simple-command form (e.g. bare
 * `start "" /b copy a.md b`) and every `cmd /c`-wrapper-led segment parse
 * cleanly and vacuously allow the write — those are follow-ups, not pinned
 * here; do not read this contract as covering them.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('cmd-statement-prefix-composed-');
const SESSION_ID = 'cmd-statement-prefix-composed-session';

/**
 * The wrapped-shape reason: the recursive-delete arm judging the real
 * `../outside-…` target (traversal), never the uncertain-cwd refusal.
 */
const WRAPPED_REASON = /Recursive delete target "\.\." .*traversal/i;

function defaultConfig(): GuardrailsConfig {
	return {
		enabled: true,
		max_tool_calls: 200,
		max_duration_minutes: 30,
		idle_timeout_minutes: 60,
		max_repetitions: 10,
		max_consecutive_errors: 5,
		warning_threshold: 0.75,
		profiles: undefined,
		block_destructive_commands: true,
	};
}

/**
 * Runs one command through the real gate. Returns the block message, or null
 * when the gate allows the command.
 */
async function gateVerdict(
	hooks: ReturnType<typeof createGuardrailsHooks>,
	command: string,
	callID: string,
): Promise<string | null> {
	try {
		await hooks.toolBefore(
			{ tool: 'bash', sessionID: SESSION_ID, callID },
			{ args: { command } },
		);
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

afterAll(() => {
	removeTreeWithRetry(CWD);
});

const COMPOSED_BLOCKS: ReadonlyArray<{ command: string; reason: RegExp }> = [
	{
		command: 'cmd /c @rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c "@rd /s /q ../outside-4082-x"',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c start "" /b rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c "start cmd /c rd /s /q ../outside-4082-x"',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c if exist x rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c >nul rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	// Multi-hop prefix depth: a destructive verb wrapped ahead of TWO cmd.exe
	// statement prefixes must still be reachable — the peel must compose with
	// the wrapper hop at every depth, not just the outermost.
	{
		command: 'cmd /c if exist x start "" /b rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c start "" /b if exist x rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c for %i in (1) do rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
];

describe('#4082 composed cmd.exe prefixes inside wrapper hops (F-1 follow-through)', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { command, reason } of COMPOSED_BLOCKS) {
		test(`the gate blocks a prefixed verb inside a wrapper hop: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4082-composed');
			expect(message).not.toBeNull();
			expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
			expect(message ?? '').toMatch(reason);
			// The internal sentinel marker value must never leak into the
			// user-facing message (asserting the identifier alone proves nothing).
			expect(message ?? '').not.toMatch(/__swarm_unresolved_chdir__/);
		});
	}
});

const COMPOSED_EXPLAIN_BLOCKS: ReadonlyArray<{
	command: string;
	reason: RegExp;
}> = [
	{
		command: 'cmd /c @rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c if exist x rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c >nul rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c start "" /b rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	// Multi-hop: a destructive verb ahead of two cmd.exe statement prefixes.
	{
		command: 'cmd /c if exist x start "" /b rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
	{
		command: 'cmd /c for %i in (1) do rd /s /q ../outside-4082-x',
		reason: WRAPPED_REASON,
	},
];

describe('#4082 composed prefixes explain parity', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { command, reason } of COMPOSED_EXPLAIN_BLOCKS) {
		test(`guardrail explain reports the same rule as the gate: ${command}`, async () => {
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(/\| *Decision *\| *block */i);
			expect(explained).toMatch(reason);
			expect(explained).not.toMatch(/scope_unevaluated/);
			// The internal sentinel marker value must never leak into the explain text.
			expect(explained).not.toMatch(/__swarm_unresolved_chdir__/);
		});
	}
});

describe('#4082 prefixed cmd write verbs fail closed (the F-3 write-analysis peel)', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	// The peel must NOT hand a peeled cmd write verb to the POSIX write detector
	// cleanly — the unpeeled segment must reach the caller's parse gate, so the
	// block is the fail-closed parse refusal, never a vacuous pass. Scoped to
	// the bare shapes: the start and `cmd /c`-wrapper-led write shapes do not
	// enter this peel and are tracked as follow-ups.
	for (const command of [
		'for %i in (a) do copy a.md b',
		'if exist f copy a.md b',
	]) {
		test(`the gate blocks it with the parse-failure refusal: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4082-write');
			expect(message).not.toBeNull();
			expect(message ?? '').toMatch(
				/bash write detection failed to parse command/,
			);
		});
	}
});
