/**
 * PR #4160 Stage B round 4: mutation-test gap pins for the cmd.exe launcher
 * normalization (DC_CMD_LAUNCHER_BINARY, dcCmdLauncherNormalize), the MSYS
 * `//x` word reading (dcMsysSwitchWords), the `start` head (bare, or Git's
 * `usr/bin/start` script since round 5) and the host-shell leaf name. Each group names the mutant it kills. Four-cell
 * verdicts through the shared gate matrix and direct calls; no mocks, no
 * clocks.
 *
 * Round 7: a glued launcher (`cmd/c`, `cmd,/c`, `cmd;/c`, `cmd.exe=/c`) is
 * cmd.exe text only. Git Bash finds no program `cmd/c` or `cmd,/c`, and
 * `cmd;/c` runs a bare cmd and then `/c` (probed with an `echo` payload;
 * `cmd //c echo` ran as the control). Those rows are refused on a cmd.exe
 * host (`gateOnCmdHost`) and allowed in the four bash cells.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { dcCmdStatementPrefixAnalysis } from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { DC_PREFIX_UNREAD_REASON } from '../../../../src/hooks/guardrails/destructive-command';
import {
	hostShellGrammarFamily,
	hostShellIsCmd,
} from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-gaps-');
afterAll(() => matrix.dispose());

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

describe('a long glued switch run reaches /c', () => {
	// Kills: the step bound lowered to 4 (D26b). Five and six glued switches
	// were refused only by the architect cell; the coder cell (and the
	// sandbox-independent destructive rule) let them through.
	for (const head of [
		'cmd /e:on/f:off/v:on/q/a/c',
		'cmd /e:on/f:off/v:on/q/a/u/c',
		'cmd /d/q/a/u/x/y/e:on/f:off/v:on/c',
	]) {
		test(`rd behind: ${head}`, async () => {
			await expectRefused(`${head} ${RD}`, RD_REASON);
		});
		test(`unread head behind: ${head}`, async () => {
			await expectRefused(`${head} ${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
		});
	}
});

describe('switch values are read in either case', () => {
	// Kills: the value pattern losing its `i` flag (D20c). cmd.exe takes
	// `/E:ON` and `/V:OFF` like `/e:on` (the value is case-insensitive).
	for (const head of [
		'cmd /e:ON/c',
		'cmd /V:OFF/c',
		'cmd /E:ON /C',
		'cmd /F:On/e:Off/c',
	]) {
		test(`rd behind: ${head}`, async () => {
			await expectRefused(`${head} ${RD}`, RD_REASON);
		});
	}
	test('unread head behind an upper-case value', async () => {
		await expectRefused(`cmd /e:ON/c ${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
	});
});

describe('/k is read like /c behind a glued or variable launcher', () => {
	// Kills: `/k` dropped from the command-switch letters (D15b). The spaced
	// `cmd /k` form is read by the older unwrap; these spellings are read
	// only by the normalizer.
	// A switch glued to the binary: cmd.exe text only (round 7).
	for (const head of ['cmd/k', 'cmd.exe/k']) {
		test(`rd and unread head behind, on a cmd.exe host: ${head}`, async () => {
			expect(await gateOnCmdHost(matrix.workspace, `${head} ${RD}`)).toMatch(
				RD_REASON,
			);
			expect(
				await gateOnCmdHost(matrix.workspace, `${head} ${UNREAD_IF}`),
			).toBe(DC_PREFIX_UNREAD_REASON);
		});
		test(`no launcher in bash text: ${head}`, async () => {
			await expectAllowed(`${head} ${RD}`);
			await expectAllowed(`${head} ${UNREAD_IF}`);
		});
	}
	for (const head of [
		'cmd /d/k',
		'%COMSPEC% /k',
		'"$COMSPEC" //k',
		'$COMSPEC //k',
	]) {
		test(`rd behind: ${head}`, async () => {
			const payload = head.includes('//') ? RD_MSYS : RD;
			await expectRefused(`${head} ${payload}`, RD_REASON);
		});
		test(`unread head behind: ${head}`, async () => {
			await expectRefused(`${head} ${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
		});
	}
});

describe('a quoted binary path with padding', () => {
	// Kills: the quoted path not trimmed before its leaf is read (D8).
	// Windows drops trailing blanks of a file name, so `"cmd.exe "` runs.
	for (const head of ['" cmd " /d/c', "' cmd ' /c", '"cmd.exe " /c']) {
		test(`rd behind: ${head}`, async () => {
			await expectRefused(`${head} ${RD}`, RD_REASON);
		});
	}
	// A quoted path with `/c` glued after its closing quote: Git Bash runs
	// one word, `C:\\…\\cmd.exe /c`, and finds no such program (round 7).
	for (const head of ['"C:\\Windows\\System32\\cmd.exe "/c', '" cmd "/c']) {
		test(`rd behind, on a cmd.exe host: ${head}`, async () => {
			expect(await gateOnCmdHost(matrix.workspace, `${head} ${RD}`)).toMatch(
				RD_REASON,
			);
		});
		test(`no launcher in bash text: ${head}`, async () => {
			await expectAllowed(`${head} ${RD}`);
		});
	}
});

describe('a binary that only starts like cmd', () => {
	// Kills: an optional trailing letter after `cmd` / `cmd.exe` (D9b) and
	// the `.exe` strip left unanchored in the quoted-leaf reading (D11c).
	for (const command of [
		`cmdx /c ${RD}`,
		`cmdx /d/c ${RD}`,
		`cmd.exex /c ${RD}`,
		`cmd.exex /d/c ${RD}`,
		`cmdx /c ${UNREAD_IF}`,
		`/opt/cmdx //c ${RD_MSYS}`,
		`"/opt/.execmd" /c ${RD}`,
		`"/opt/.execmd" /d/c ${RD}`,
	]) {
		test(`allowed in every cell: ${command}`, async () => {
			await expectAllowed(command);
		});
	}
});

describe('MSYS `//x` words are exact, case-blind, and quote-aware', () => {
	// Kills: the `i` flag dropped (M3), single-letter words only (M1), the
	// start anchor dropped (M5) or any non-blank word accepted (M6b), and the
	// quoted-span alternative dropped from the word split (M11).
	test('an upper-case switch word is rewritten', async () => {
		await expectRefused('cmd //c rd //S //Q ..\\outside-x', RD_REASON);
		await expectRefused('cmd //c rd //Q //S ..\\outside-x', RD_REASON);
		await expectRefused('"$COMSPEC" //c rd //S //Q ..\\outside-x', RD_REASON);
	});

	test('a multi-letter word is rewritten', async () => {
		await expectRefused('cmd //c rd //sq ..\\outside-x', RD_REASON);
	});

	test('three slashes are not a `//x` word', async () => {
		await expectAllowed('cmd //c rd ///s //q ..\\outside-x');
	});

	test('a blank inside a quoted word does not split it', async () => {
		// `"x //s"` is one word; the real `//s //q` after it still count.
		await expectRefused('cmd //c rd "x //s" //s //q ..\\outside-x', RD_REASON);
	});
});

describe('a path-qualified start head', () => {
	// Kills: the `i` flag dropped (S1), the separator lookahead dropped (S2),
	// and a quoted head with no required separator (S7, S7b).
	test('START in any case', async () => {
		await expectRefused(`START /B ${RD}`, RD_REASON);
		await expectRefused(`Start /b ${RD}`, RD_REASON);
		await expectRefused(`cmd /c START /B ${RD}`, RD_REASON);
		await expectRefused(`/usr/bin/START //b ${RD_MSYS}`, RD_REASON);
		await expectRefused(`C:\\Git\\usr\\bin\\START //b ${RD_MSYS}`, RD_REASON);
	});

	test('a word that merely begins with start is another program', async () => {
		await expectAllowed(`cmd /c startrd /s /q ..\\outside-x`);
		await expectAllowed(`cmd /c /usr/bin/startrd /s /q ..\\outside-x`);
		await expectAllowed('/usr/bin/startrd //s //q ..\\outside-x');
	});

	test('a quoted leaf that merely ends in start is another program', async () => {
		await expectAllowed(`"restart" /b ${RD}`);
		await expectAllowed(`"/opt/restart" //b ${RD_MSYS}`);
		await expectAllowed(`'restart' //b ${RD_MSYS}`);
		await expectAllowed(`'/opt/restart' //b ${RD_MSYS}`);
	});

	test('the prefix analysis agrees', () => {
		for (const head of ['START', 'C:\\Git\\usr\\bin\\Start']) {
			const analysis = dcCmdStatementPrefixAnalysis(`${head} /b ${RD}`);
			expect(analysis.startPeeled).toBe(true);
			expect(analysis.bodies.map((b) => b.body)).toContain(RD);
		}
		for (const head of [
			'"restart"',
			"'restart'",
			'"/opt/restart"',
			'startrd',
		]) {
			expect(dcCmdStatementPrefixAnalysis(`${head} /b ${RD}`).startPeeled).toBe(
				false,
			);
		}
	});
});

describe('the host-shell leaf name', () => {
	// Kills: the quote pair matched by any quote character (H3), the empty
	// trailing segment kept (H8) and `powershell` dropped from the Windows
	// family (H11b).
	test('quotes must pair', () => {
		expect(hostShellIsCmd('"cmd.exe\'')).toBe(false);
		expect(hostShellIsCmd('\'cmd.exe"')).toBe(false);
		expect(hostShellGrammarFamily('"pwsh.exe\'')).toBe('posix');
	});

	test('a trailing separator does not hide the leaf', () => {
		expect(hostShellIsCmd('C:\\Windows\\System32\\cmd.exe\\')).toBe(true);
		expect(hostShellIsCmd('C:/Windows/System32/cmd.exe/')).toBe(true);
	});

	test('Windows PowerShell is a Windows grammar', () => {
		expect(hostShellGrammarFamily('powershell.exe')).toBe('windows');
		expect(
			hostShellGrammarFamily(
				'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\POWERSHELL.EXE',
			),
		).toBe('windows');
		expect(hostShellGrammarFamily('"C:\\x\\powershell"')).toBe('windows');
	});
});
