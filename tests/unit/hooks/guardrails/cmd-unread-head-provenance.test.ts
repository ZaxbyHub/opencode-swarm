/**
 * PR #4160 round 2, Stage B: the unread-head refusal
 * (DC_PREFIX_UNREAD_REASON) applies only to text that cmd.exe runs.
 *
 * The `bash` tool runs a top-level segment on bash. There a cmd-style
 * `if … body` with no `then` is a syntax error and `IF`/`FOR` is a command
 * that is not found, so an unread head is inert and a long bash condition
 * (`if [ -n "$x" -a -f "$y" -a -d "$z" ]; then`) keeps its main verdict.
 * cmd.exe runs:
 * - the payload of a cmd launcher at any wrapper depth: `cmd /c`, `cmd //c`,
 *   `cmd/c` (in cmd.exe text only: Git Bash finds no program `cmd/c`; PR
 *   #4160 round 7), `%COMSPEC% /c`, a quoted cmd.exe path, and one behind `env`,
 *   `sudo`, `bash -c` or `powershell -Command`;
 * - the text after a `start` head, even from bash: Git Bash's
 *   `/usr/bin/start` is `"$COMSPEC" //c start "$@"`, and cmd.exe's start
 *   runs a built-in as `cmd /K` (verified: `start //b //wait if a==a echo
 *   HIT5` from Git Bash printed HIT5);
 * - every top-level segment of the `shell` tool on a host that reported
 *   cmd.exe as its shell (the report alone decides: no report reads bash).
 *
 * Each group comments its four-cell verdict (gate architect, gate coder on
 * `src/`, explain, explain `--scope src`; A = allowed) at main (fcf939bdd)
 * and at this head.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { dcCmdStatementPrefixAnalysis } from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { DC_PREFIX_UNREAD_REASON } from '../../../../src/hooks/guardrails/destructive-command';
import {
	hostShellIsCmd,
	recordObservedHostShell,
	resetObservedHostShell,
} from '../../../../src/hooks/shell-executor-context';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-unread-provenance-');

afterAll(() => {
	resetObservedHostShell();
	matrix.dispose();
});

/** An `if` whose rd is the eleventh token: past every candidate. */
const UNREAD_IF = 'IF zz a b c d e f g h i rd /s /q ..\\outside-x';

async function expectUnread(command: string): Promise<void> {
	const row = await matrix.run(command);
	expect(row.architect).toBe(DC_PREFIX_UNREAD_REASON);
	expect(row.coder).toBe(DC_PREFIX_UNREAD_REASON);
	expect(row.explain.decision).toBe('block');
	expect(row.explain.text).toContain(DC_PREFIX_UNREAD_REASON);
	expect(row.explainScoped.decision).toBe('block');
	expect(row.explainScoped.text).toContain(DC_PREFIX_UNREAD_REASON);
}

describe('cmd-executed text keeps the unread-head refusal', () => {
	// main: AABB for the plain cmd /c and //c launchers and for powershell
	// -Command; AAAA for every other row. Head: BBBB with the unread reason.
	for (const command of [
		`cmd /c ${UNREAD_IF}`,
		`cmd //c ${UNREAD_IF}`,
		`cmd /c @${UNREAD_IF}`,
		`%COMSPEC% /c ${UNREAD_IF}`,
		`"C:\\Windows\\System32\\cmd.exe" /c ${UNREAD_IF}`,
		`env cmd //c "${UNREAD_IF}"`,
		// a payload in one single-quoted span, read without its quotes
		`cmd //c '${UNREAD_IF}'`,
		`{ cmd //c '${UNREAD_IF}'; }`,
		`sudo cmd /c ${UNREAD_IF}`,
		`bash -c 'cmd //c "${UNREAD_IF}"'`,
		`powershell -Command "cmd /c ${UNREAD_IF}"`,
		`start //b //wait ${UNREAD_IF}`,
		`start ${UNREAD_IF}`,
		`start "" ${UNREAD_IF}`,
		// a later statement of a body behind `start`
		`start //b cmd /c "echo a & ${UNREAD_IF}"`,
		// The same text as bash text first, then as cmd text: the closure's
		// dedup must not treat the second as already checked.
		`${UNREAD_IF}; cmd /c ${UNREAD_IF}`,
	]) {
		test(`refuses: ${command}`, async () => {
			await expectUnread(command);
		});
	}
	test('a glued `cmd/c` is a launcher in cmd.exe text only (round 7)', async () => {
		const command = `cmd/c ${UNREAD_IF}`;
		expect(await gateOnCmdHost(matrix.workspace, command)).toBe(
			DC_PREFIX_UNREAD_REASON,
		);
		const row = await matrix.run(command);
		expect([row.architect, row.coder]).toEqual([null, null]);
		expect(row.explain.decision).toBe('allow');
		expect(row.explainScoped.decision).toBe('allow');
	});
});

// The long bash `if` parity rows (main AAAA / ABBB) are pinned in
// cmd-caret-escape-grammar.test.ts, where the earlier refusal was pinned.
describe('text bash runs keeps its main verdict', () => {
	test('top-level unread `IF`/`FOR` heads are not refused as unread', async () => {
		// Bash finds no command `IF`/`FOR`. Main AAAA for all three. Head:
		// AAAA for the two `IF` rows; the `FOR` row is BBBB from the rd rule,
		// because the text after its eighth `do` is a candidate body.
		for (const command of [
			UNREAD_IF,
			'IF a b c d e f g h rd /s /q ..\\outside-x',
		]) {
			const row = await matrix.run(command);
			expect(row.architect).toBeNull();
			expect(row.coder).toBeNull();
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		}
		const forRow = await matrix.run(
			`FOR %i in a ${'do '.repeat(9)}rd /s /q ..\\outside-x`,
		);
		expect(forRow.architect).toMatch(/Recursive delete/);
		expect(forRow.explain.text).not.toContain(DC_PREFIX_UNREAD_REASON);
	});

	test('a bash `if` that runs a destructive condition still blocks', async () => {
		// main AAAA, head BBBB (the bash prefix peel reads the condition)
		for (const command of [
			'if rm -rf ../x a b c d e f g h; then echo; fi',
			'if [ -n "$x" -a -f "$y" -a -d "$z" ]; then rm -rf ../outside-x; fi',
		]) {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/Recursive delete/);
			expect(row.explain.text).toMatch(/Recursive delete/);
		}
	});
});

describe('the `shell` tool on a cmd.exe host', () => {
	const CMD_EXE = 'C:\\Windows\\system32\\cmd.exe';
	const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

	afterEach(() => {
		resetObservedHostShell();
	});

	function config(): GuardrailsConfig {
		return {
			enabled: true,
			max_tool_calls: 100_000,
			max_duration_minutes: 300,
			idle_timeout_minutes: 600,
			max_repetitions: 100_000,
			max_consecutive_errors: 100_000,
			warning_threshold: 0.99,
			profiles: undefined,
			block_destructive_commands: true,
		};
	}

	let counter = 0;
	async function gate(tool: 'bash' | 'shell', command: string) {
		counter += 1;
		const sessionID = `cmd-unread-host-${counter}`;
		resetSwarmState();
		try {
			startAgentSession(sessionID, 'architect', matrix.workspace);
			const hooks = createGuardrailsHooks(
				matrix.workspace,
				undefined,
				config(),
			);
			await hooks.toolBefore(
				{ tool, sessionID, callID: `call-${counter}` },
				{ args: { command } },
			);
			return null;
		} catch (error) {
			return (error as Error).message;
		} finally {
			resetSwarmState();
		}
	}

	test('a top-level unread head is refused only when cmd.exe runs it', async () => {
		recordObservedHostShell(CMD_EXE);
		expect(await gate('shell', UNREAD_IF)).toBe(DC_PREFIX_UNREAD_REASON);
		// the bash tool runs bash whatever the host reported
		expect(await gate('bash', UNREAD_IF)).toBeNull();
		// explain evaluates as the shell tool
		const explained = await handleGuardrailExplain(matrix.workspace, [
			UNREAD_IF,
		]);
		expect(explained).toContain(DC_PREFIX_UNREAD_REASON);
		// a long bash condition is still cmd text on a cmd.exe host
		expect(
			await gate(
				'shell',
				'if [ -n "$x" -a -f "$y" -a -d "$z" ]; then echo ok; fi',
			),
		).toBe(DC_PREFIX_UNREAD_REASON);

		recordObservedHostShell(GIT_BASH);
		expect(await gate('shell', UNREAD_IF)).toBeNull();
		// No report yet: nothing is read as cmd.exe on any platform (round 5
		// reverted round 4's win32 default, R-1).
		resetObservedHostShell();
		expect(await gate('shell', UNREAD_IF)).toBeNull();
		expect(
			await handleGuardrailExplain(matrix.workspace, [UNREAD_IF]),
		).not.toContain(DC_PREFIX_UNREAD_REASON);
	});

	test('hostShellIsCmd reads the basename on either separator', () => {
		expect(hostShellIsCmd(CMD_EXE)).toBe(true);
		expect(hostShellIsCmd('cmd')).toBe(true);
		expect(hostShellIsCmd('C:/Windows/System32/CMD.EXE')).toBe(true);
		expect(hostShellIsCmd(GIT_BASH)).toBe(false);
		expect(hostShellIsCmd('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe(
			false,
		);
		expect(hostShellIsCmd('/usr/bin/cmdx')).toBe(false);
		expect(hostShellIsCmd(undefined)).toBe(false);
	});
});

describe('the prefix analysis reports a `start` head', () => {
	test('startPeeled marks a chain that crossed `start`', () => {
		expect(
			dcCmdStatementPrefixAnalysis(`start //b ${UNREAD_IF}`),
		).toMatchObject({ startPeeled: true, exhausted: true });
		expect(dcCmdStatementPrefixAnalysis(UNREAD_IF)).toMatchObject({
			startPeeled: false,
			exhausted: true,
		});
		expect(
			dcCmdStatementPrefixAnalysis('if exist x start /b rd /s /q y'),
		).toMatchObject({ startPeeled: true, exhausted: false });
		expect(dcCmdStatementPrefixAnalysis('@rd /s /q y').startPeeled).toBe(false);
	});
});
