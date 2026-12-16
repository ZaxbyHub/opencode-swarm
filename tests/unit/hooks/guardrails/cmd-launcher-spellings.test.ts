/**
 * PR #4160 Stage B round 4 (P-1/P-2): cmd.exe launcher spellings the guard
 * used to leave unwrapped. Each one was run on cmd.exe or from Git Bash; the
 * delete forms removed a real directory.
 *
 * - P-1: a switch run after a blank, spaced or glued (`cmd /d/c`, `cmd /s/c
 *   "…"`, `/e:on/f:off/v:on/c`), `/r` as `/c`, and the command glued to
 *   `/c` (`cmd /c"rd …"`, `cmd /crd …`).
 * - P-2 (Git Bash): `$COMSPEC` and `${COMSPEC}`, quoted or not, like
 *   `%COMSPEC%`; Git's start script (`/usr/bin/start`, any path ending in
 *   `usr/bin/start`) like bare `start` (round 5, F6: no other path); and the
 *   MSYS argument rewrite that turns a `//s` word into `/s` before cmd.exe
 *   starts.
 *
 * Four-cell verdicts (gate architect, gate coder on `src/`, explain, explain
 * `--scope src`) are BBBB at this head for every refused row below. At main
 * (fcf939bdd) they were AAAA, except the rd form behind the six spaced
 * switch runs at the top of P1_HEADS (already BBBB) and the `/e:on /c IF`,
 * `/f:off /c IF`, `/e:on/c`, `/v:on/c`, `/e:on/f:off/v:on/c` and `/t:0a /c`
 * rows (ABAA: the coder cell was refused by the sandbox wrapper, not by the
 * destructive rules).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { dcCmdStatementPrefixAnalysis } from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { DC_PREFIX_UNREAD_REASON } from '../../../../src/hooks/guardrails/destructive-command';
import {
	hostShellGrammarFamily,
	hostShellIsCmd,
	recordObservedHostShell,
	resetObservedHostShell,
} from '../../../../src/hooks/shell-executor-context';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-spellings-');

afterAll(() => {
	resetObservedHostShell();
	matrix.dispose();
});
afterEach(() => {
	resetObservedHostShell();
});

const RD = 'rd /s /q ..\\outside-x';
/** Git Bash spelling: MSYS rewrites each `//x` word to `/x`. */
const RD_MSYS = 'rd //s //q ..\\outside-x';
/** An `if` whose rd is the eleventh token: past every candidate. */
const UNREAD_IF = 'IF zz a b c d e f g h i rd /s /q ..\\outside-x';
const RD_REASON = /^BLOCKED: Recursive delete target "\.\.\\outside-x"/;

/** Launcher heads; `{}` is the payload. */
const P1_HEADS = [
	// spaced switch runs: the rd form was already read at main, the unread
	// head behind them was not
	'cmd /k {}',
	'CMD /D /C {}',
	'cmd /q /c {}',
	'cmd /a /c {}',
	'cmd /e:on /c {}',
	'cmd /f:off /c {}',
	'cmd /d/c {}',
	'cmd /s/c "{}"',
	'cmd /r {}',
	'cmd /c"{}"',
	'cmd /d /r {}',
	'cmd //d//c {}',
	'cmd.exe /d/c {}',
	'cmd /q/c {}',
	'cmd /u/c {}',
	'cmd /x/c {}',
	'cmd /e:on/c {}',
	'cmd /v:on/c {}',
	'cmd /e:on/f:off/v:on/c {}',
	'cmd /t:0a /c {}',
	'%COMSPEC% /d/c {}',
	'C:\\Windows\\System32\\cmd.exe /d/c {}',
	'C:/Windows/System32/cmd.exe /s/c "{}"',
	'C:/Program\\ Files/Git/bin/cmd.exe //c {}',
];
const P2_HEADS = [
	'"$COMSPEC" //c {}',
	'$COMSPEC //c {}',
	'${COMSPEC} //c {}',
	'"${COMSPEC}" //c {}',
	'/usr/bin/start //wait {}',
	'/usr/bin/start //b {}',
	'"/usr/bin/start" //b {}',
	'"C:\\Program Files\\Git\\usr\\bin\\start" //b {}',
	'C:/Program\\ Files/Git/usr/bin/start //b {}',
	'/c/Program\\ Files/Git/usr/bin/start //b {}',
];

async function expectRefused(command: string, reason: string | RegExp) {
	const row = await matrix.run(command);
	if (typeof reason === 'string') {
		expect(row.architect).toBe(reason);
		expect(row.coder).toBe(reason);
	} else {
		expect(row.architect).toMatch(reason);
		expect(row.coder).toMatch(reason);
	}
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

describe('P-1: a cmd.exe switch run the unwrap did not read', () => {
	for (const head of P1_HEADS) {
		test(`rd behind: ${head}`, async () => {
			await expectRefused(head.replace('{}', RD), RD_REASON);
		});
		test(`unread head behind: ${head}`, async () => {
			await expectRefused(
				head.replace('{}', UNREAD_IF),
				DC_PREFIX_UNREAD_REASON,
			);
		});
	}

	test('a command glued to /c', async () => {
		await expectRefused(`cmd /c${RD}`, RD_REASON);
		await expectRefused(`cmd /c${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
	});
});

describe('P-2: Git Bash launchers', () => {
	for (const head of P2_HEADS) {
		test(`MSYS rd behind: ${head}`, async () => {
			await expectRefused(head.replace('{}', RD_MSYS), RD_REASON);
		});
		test(`unread head behind: ${head}`, async () => {
			await expectRefused(
				head.replace('{}', UNREAD_IF),
				DC_PREFIX_UNREAD_REASON,
			);
		});
	}

	test('MSYS rewrites a quoted `//s` word too', async () => {
		// bash removes the quotes first, so cmd.exe receives /s (verified:
		// the directory was removed)
		await expectRefused('"$COMSPEC" //c rd "//s" //q ..\\outside-x', RD_REASON);
		await expectRefused(
			"\"$COMSPEC\" //c rd '//s' '//q' ..\\outside-x",
			RD_REASON,
		);
		await expectRefused('cmd //c rd //s //q ..\\outside-x', RD_REASON);
		await expectRefused(`start //b ${RD_MSYS}`, RD_REASON);
	});

	test('a quoted COMSPEC behind a wrapper or prefix', async () => {
		// unwrap and peel products are not re-normalized; the closure's
		// quoted command-word step removes the quotes
		await expectRefused(`env "$COMSPEC" //c ${RD_MSYS}`, RD_REASON);
		await expectRefused(`{ "$COMSPEC" //c ${RD_MSYS}; }`, RD_REASON);
		await expectRefused(`@"$COMSPEC" //c ${RD_MSYS}`, RD_REASON);
		await expectRefused(
			`sudo "\${COMSPEC}" //c ${UNREAD_IF}`,
			DC_PREFIX_UNREAD_REASON,
		);
	});
});

describe('spellings that run no cmd.exe payload stay allowed', () => {
	for (const command of [
		// a letter glued to a switch is no switch run: cmd.exe opens an
		// interactive shell (verified). With a delete word in the arguments
		// the guard refuses it instead (round 6, cmd-launcher-round6.test.ts).
		'cmd /dc echo hi',
		// bash has no rd; the MSYS reading needs a cmd.exe layer
		RD_MSYS,
		'echo //s //q',
		'cmd //c echo //s',
		// a leaf that merely ends in `start` or `cmd` is another program
		'./scripts/restart //b rd /s /q ..\\outside-x',
		'npm run start -- --port 3000',
		'/opt/xcmd //c rd /s /q ..\\outside-x',
		'$COMSPECX //c rd /s /q ..\\outside-x',
		// a quoted binary is a launcher only when it names cmd.exe
		'"/opt/tool" /c rd /s /q ..\\outside-x',
	]) {
		test(`allowed in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toBeNull();
			expect(row.coder).toBeNull();
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		});
	}
});

describe("the prefix analysis peels Git's start script", () => {
	test('a path ending in usr/bin/start', () => {
		for (const head of [
			'/usr/bin/start',
			'"/usr/bin/start"',
			"'/usr/bin/start'",
			'C:\\Git\\usr\\bin\\start',
			'C:/Program\\ Files/Git/usr/bin/start',
		]) {
			const analysis = dcCmdStatementPrefixAnalysis(`${head} //b ${RD}`);
			expect(analysis.startPeeled).toBe(true);
			expect(analysis.bodies.map((b) => b.body)).toContain(RD);
		}
		for (const head of [
			'/usr/bin/restart',
			'./scripts/start',
			'bin/start',
			'/opt/usr/bin2/start',
			'"./scripts/start"',
		]) {
			expect(
				dcCmdStatementPrefixAnalysis(`${head} //b ${RD}`).startPeeled,
			).toBe(false);
		}
	});
});

describe('the `shell` tool and the host report', () => {
	const CMD_EXE = 'C:\\Windows\\system32\\cmd.exe';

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
		const sessionID = `cmd-launcher-host-${counter}`;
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

	test('launcher rows refuse on both tools on a cmd.exe host', async () => {
		recordObservedHostShell(CMD_EXE);
		for (const command of [
			`cmd /d/c ${RD}`,
			`cmd /r ${UNREAD_IF}`,
			`"$COMSPEC" //c ${RD_MSYS}`,
			`/usr/bin/start //wait ${UNREAD_IF}`,
		]) {
			for (const tool of ['bash', 'shell'] as const) {
				expect(await gate(tool, command)).not.toBeNull();
			}
		}
	});

	test('bare copy/del outside the workspace: shell tool on cmd.exe only', async () => {
		recordObservedHostShell(CMD_EXE);
		for (const command of ['copy a.md ..\\o.md', 'del /q ..\\o.md']) {
			expect(await gate('bash', command)).toBeNull();
			expect(await gate('shell', command)).toMatch(/^WRITE BLOCKED/);
		}
	});

	// Round 5 (R-1 revert): before any host report, the host report alone
	// decides, on every platform. A win32 default refused these bash
	// conditions on the shell tool, which main allowed. The platform is set
	// for the test, so a default keyed on it fails on every CI host (round 6).
	test('no report: the shell tool keeps bash conditions and an IF word', async () => {
		const real = Object.getOwnPropertyDescriptor(process, 'platform');
		try {
			for (const platform of ['win32', 'linux', 'darwin']) {
				Object.defineProperty(process, 'platform', {
					value: platform,
					configurable: true,
				});
				for (const command of [
					'if [ -n "$x" -a -f "$y" -a -d "$z" ]; then echo ok; fi',
					'if test -f a -a -f b -a -f c; then echo y; fi',
					UNREAD_IF,
				]) {
					expect({
						platform,
						command,
						verdict: await gate('shell', command),
					}).toEqual({ platform, command, verdict: null });
					expect(await gate('bash', command)).toBeNull();
					const explained = await handleGuardrailExplain(matrix.workspace, [
						command,
					]);
					expect(explained).not.toContain(DC_PREFIX_UNREAD_REASON);
				}
			}
		} finally {
			if (real) Object.defineProperty(process, 'platform', real);
		}
	});

	test('a cmd.exe report makes the shell tool read cmd.exe', async () => {
		recordObservedHostShell(CMD_EXE);
		expect(await gate('shell', UNREAD_IF)).toBe(DC_PREFIX_UNREAD_REASON);
		expect(await gate('bash', UNREAD_IF)).toBeNull();
	});
});

describe('a quoted host report (R-2)', () => {
	test('hostShellIsCmd strips surrounding quotes', () => {
		expect(hostShellIsCmd('"C:\\Windows\\System32\\cmd.exe"')).toBe(true);
		expect(hostShellIsCmd("'cmd'")).toBe(true);
		expect(hostShellIsCmd(' "cmd.exe" ')).toBe(true);
		expect(hostShellIsCmd('"C:\\Program Files\\Git\\bin\\bash.exe"')).toBe(
			false,
		);
		// one quote is part of the name, not a pair
		expect(hostShellIsCmd('"cmd')).toBe(false);
	});

	test('hostShellGrammarFamily strips them too', () => {
		expect(
			hostShellGrammarFamily('"C:\\Program Files\\PowerShell\\7\\pwsh.exe"'),
		).toBe('windows');
		expect(hostShellGrammarFamily('"C:\\Windows\\System32\\cmd.exe"')).toBe(
			'windows',
		);
		expect(
			hostShellGrammarFamily('"C:\\Program Files\\Git\\bin\\bash.exe"'),
		).toBe('posix');
	});
});
