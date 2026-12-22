/**
 * PR #4160 round 6: the launcher spellings the round-5 reviewer and test
 * engineer ran on cmd.exe and from Git Bash (each removed a real directory),
 * fixed as a class rather than one spelling at a time.
 *
 * - The launcher reader now reads a command line the way cmd.exe does: it
 *   runs the text after the FIRST `/c`, `/k` or `/r` behind the binary,
 *   wherever that is: past any other switch (`/foo`, `/-`, `/`, `/dx`,
 *   `/e:o-n`, `/t:`), past a word that is no switch (`cmd foo /c …`), glued
 *   to a word (`foo/c`, `/x/c`), and with `,` `;` `=` skipped before the
 *   command. Verified on cmd.exe with `echo` payloads.
 * - With no command switch cmd.exe runs nothing from its arguments (`cmd x
 *   /dc rd …` opens an interactive shell). The guard does not allow on that
 *   reading when the arguments hold a delete, link or launcher word: it
 *   refuses with DC_CMD_LAUNCHER_UNREAD_REASON, a deliberate over-block.
 * - Text cmd.exe runs is also split at cmd.exe's own operators only (`&`,
 *   `&&`, `|`, `||`, line ends), never at `;`, and read once more with `,`
 *   `;` `=` as blanks, so `echo a & cmd;/c rd …` and `rd;/s;/q …` are read.
 *   bash text still splits at `;` and honours single quotes.
 * - Git Bash's start script is found after resolving `//`, `.` and `..`
 *   path components, and at `/bin/start` (Git Bash mounts /bin on /usr/bin).
 *
 * Four-cell verdicts (gate architect, gate coder on `src/`, explain, explain
 * `--scope src`) run the `bash` tool. Rows cmd.exe runs only on a cmd.exe
 * host are checked with the `shell` tool after a cmd.exe host report.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import {
	DC_CMD_LAUNCHER_UNREAD_REASON,
	DC_PREFIX_UNREAD_REASON,
} from '../../../../src/hooks/guardrails/destructive-command';
import {
	recordObservedHostShell,
	resetObservedHostShell,
} from '../../../../src/hooks/shell-executor-context';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-round6-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const RD = 'rd /s /q ..\\outside-x';
const RD_MSYS = 'rd //s //q ..\\outside-x';
const UNREAD_IF = 'IF zz a b c d e f g h i rd /s /q ..\\outside-x';
const RD_REASON = /^BLOCKED: Recursive delete target "\.\.\\outside-x"/;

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

async function expectAllowed(command: string) {
	const row = await matrix.run(command);
	expect(row.architect).toBeNull();
	expect(row.coder).toBeNull();
	expect(row.explain.decision).toBe('allow');
	expect(row.explainScoped.decision).toBe('allow');
}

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
	} as GuardrailsConfig;
}

let counter = 0;
async function gate(tool: 'bash' | 'shell', command: string) {
	counter += 1;
	const sessionID = `cmd-launcher-round6-${counter}`;
	resetSwarmState();
	try {
		startAgentSession(sessionID, 'architect', matrix.workspace);
		const hooks = createGuardrailsHooks(matrix.workspace, undefined, config());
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

const CMD_EXE = 'C:\\Windows\\system32\\cmd.exe';

describe('the command switch is found where cmd.exe finds it', () => {
	for (const head of [
		'cmd /foo /c',
		'cmd /- /c',
		'cmd / /c',
		'cmd /dx /c',
		'cmd /e:o-n /c',
		'cmd /t: /c',
		'cmd foo /c',
		'cmd --help /c',
		'cmd /x/c',
		'cmd foo/c',
		'cmd.exe /e:o-n /r',
		'%COMSPEC% /foo /k',
		// words cmd.exe skips on its way to the command switch (verified)
		'cmd "a b" /c',
		'cmd a,/c',
		'cmd -/c',
		'cmd a/b/c',
		'cmd abc/k',
		'%COMSPEC% foo /c',
		'cmd.exe x /c',
	]) {
		test(`rd behind: ${head}`, async () => {
			await expectRefused(`${head} ${RD}`, RD_REASON);
		});
	}

	test('MSYS switches and an unread head behind an unknown switch', async () => {
		await expectRefused(`cmd //foo //c ${RD_MSYS}`, RD_REASON);
		await expectRefused(`cmd /foo /c ${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
		await expectRefused(`cmd foo /c ${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
	});

	// cmd.exe runs nothing here, but the guard refuses rather than allow on
	// that reading when a delete, link or launcher word is in the arguments.
	for (const command of [
		`cmd x /dc ${RD}`,
		`cmd foo ${RD}`,
		`cmd /dc ${RD}`,
		`echo hi & cmd x /dc ${RD}`,
		`bash -c "cmd x /dc ${RD}"`,
		`%COMSPEC% foo ${RD}`,
		`"C:\\Windows\\System32\\cmd.exe" foo ${RD}`,
		'cmd x /dc mklink /J l ..\\outside-x',
		'cmd x /dc if a==a rd /s /q ..\\outside-x',
		'cmd x /dc start rd /s /q ..\\outside-x',
	]) {
		test(`no command switch, a delete word: ${command}`, async () => {
			await expectRefused(command, DC_CMD_LAUNCHER_UNREAD_REASON);
		});
	}

	test('no command switch, a delete word, on a cmd.exe host', async () => {
		recordObservedHostShell(CMD_EXE);
		for (const command of [`cmd x /dc ${RD}`, `echo a & cmd foo ${RD}`]) {
			expect(await gate('shell', command)).toBe(DC_CMD_LAUNCHER_UNREAD_REASON);
		}
	});

	for (const command of [
		'cmd',
		'cmd --version',
		'bin/cmd --help',
		'cmd x /dc echo hi',
		'cmd /? & echo ok',
		'cmd foo; rm-helper --dry-run',
		// in bash text a `;` ends the launcher's arguments
		'cmd /dc echo hi; echo rd',
		'cmd --version; echo mklink',
		'cmd x; echo start',
		'cmd /?; echo del',
		'cmd; for f in a b; do echo $f; done',
	]) {
		test(`no command switch and no delete word, allowed: ${command}`, async () => {
			await expectAllowed(command);
		});
	}

	test('no command switch and no delete word, on a cmd.exe host', async () => {
		recordObservedHostShell(CMD_EXE);
		for (const command of ['cmd', 'cmd --version', 'cmd x /dc echo hi']) {
			expect(await gate('shell', command)).toBeNull();
		}
	});
});

describe('separators inside a cmd.exe payload', () => {
	for (const command of [
		`cmd //c 'rd;/s;/q ..\\outside-x'`,
		`cmd /c "rd;/s;/q ..\\outside-x"`,
		'cmd /c rd,/s,/q ..\\outside-x',
		'cmd /c rd=/s=/q ..\\outside-x',
		`cmd /d /c "echo hi & cmd;/c ${RD}"`,
	]) {
		test(`refused: ${command}`, async () => {
			await expectRefused(command, RD_REASON);
		});
	}
});

describe('cmd.exe text on a cmd.exe host', () => {
	// bash splits these at `;` or keeps the quote, and runs no rd
	const cmdHostOnly = [
		`echo hi && cmd /d;/c ${RD}`,
		`(cmd;/c ${RD})`,
		`echo hi & cmd;/c ${RD}`,
		`echo a | cmd;/c ${RD}`,
		`echo a & %COMSPEC%;/c ${RD}`,
		'cmd /c rd;/s;/q ..\\outside-x',
		`echo 'a & ${RD}'`,
	];

	for (const command of [
		...cmdHostOnly,
		`echo a || cmd,/c ${RD}`,
		`dir & cmd =/c ${RD}`,
	]) {
		test(`refused by the shell tool on a cmd.exe host: ${command}`, async () => {
			recordObservedHostShell(CMD_EXE);
			expect(await gate('shell', command)).toMatch(RD_REASON);
		});
	}

	for (const command of cmdHostOnly) {
		test(`allowed by the bash tool on a cmd.exe host: ${command}`, async () => {
			recordObservedHostShell(CMD_EXE);
			expect(await gate('bash', command)).toBeNull();
		});
	}

	test('bash still splits at `;`', async () => {
		await expectRefused('echo hi; rm -rf ../outside-x', /^BLOCKED: /);
	});
});

describe('a quoted COMSPEC names cmd.exe', () => {
	for (const command of [
		`"\${COMSPEC:-a b}" //c ${RD_MSYS}`,
		`"\${COMSPEC:=a b}" //c ${RD_MSYS}`,
		`"\${COMSPEC?x y}" //c ${RD_MSYS}`,
		`"%COMSPEC%" /c ${RD}`,
		`"%comspec%" /d /c ${RD}`,
	]) {
		test(`refused: ${command}`, async () => {
			await expectRefused(command, RD_REASON);
		});
	}
});

describe("Git Bash's start script by any path that resolves to it", () => {
	for (const head of [
		'/bin/start',
		'"/bin/start"',
		'/usr/lib/../bin/start',
		'/usr/./bin//start',
		'/./usr/bin/start',
		'/usr/bin/./start',
		'/bin/./start',
		'"/usr/./bin/start"',
		'/usr/x/y/../../bin/start',
		'/opt/../usr/bin/start',
	]) {
		test(`rd behind: ${head}`, async () => {
			await expectRefused(`${head} //wait //b ${RD_MSYS}`, RD_REASON);
		});
	}

	for (const head of [
		'./bin/start',
		'bin/start',
		'usrx/bin/start',
		'/usr/bin/../start',
		'/usr/bin/x/../../start',
	]) {
		test(`another program: ${head}`, async () => {
			await expectAllowed(`${head} //wait //b ${RD_MSYS}`);
		});
	}
});

describe('ordinary commands stay allowed', () => {
	const ordinary = [
		'git commit -m "cmd;/c fix"',
		'grep -rn "cmd /c" src',
		'echo cmd;/c',
		'./scripts/start --port 3000',
		'npm start',
		'bin/cmd --help',
		'./tools/mycmd /c foo',
		`cmd /c "${Array.from({ length: 20 }, (_, i) => `echo ${i}`).join(' && ')}"`,
		'cmd /d /c npm run build',
		'cmd /c dir /s /b src',
		'cmd /c "set x=1 & echo %x%"',
		'cmd --version',
		'start /b npm run dev',
	];

	test('on the bash tool, in every cell', async () => {
		for (const command of [
			...ordinary,
			'cmd=/c/x; ls -la',
			'if [ -n "$x" -a -f "$y" -a -d "$z" ]; then echo ok; fi',
			'if test -f a -a -f b -a -f c; then echo y; fi',
		]) {
			const row = await matrix.run(command);
			expect({ command, row: [row.architect, row.coder] }).toEqual({
				command,
				row: [null, null],
			});
			expect(row.explainScoped.decision).toBe('allow');
		}
	});

	// `,` `;` `=` are blanks only to cmd.exe built-ins, so a statement with no
	// delete, link or launcher word adds no reading and a long chain stays
	// under the form cap, as at round 5
	test('a long `set k=v` chain inside cmd /c', async () => {
		const chain = Array.from({ length: 200 }, (_, i) => `set k${i}=v`).join(
			' & ',
		);
		await expectAllowed(`cmd /c "${chain}"`);
	});

	test('on the shell tool on a cmd.exe host', async () => {
		recordObservedHostShell(CMD_EXE);
		for (const command of ordinary) {
			expect({ command, verdict: await gate('shell', command) }).toEqual({
				command,
				verdict: null,
			});
		}
	});
});
