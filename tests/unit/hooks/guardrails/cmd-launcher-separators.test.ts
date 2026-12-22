/**
 * PR #4160 Stage B round 5: cmd.exe launcher spellings found after round 4.
 *
 * - F2: cmd.exe takes `,` `;` and `=` as blanks, after the binary and
 *   between switches (`cmd,/c`, `cmd /d;/c`, `cmd /e:on,/c`). Each ran an
 *   `echo` payload on cmd.exe. The segment split cuts `cmd;/c …` at the `;`,
 *   so the launcher is also read from the unsplit text, at top level and for
 *   every closure item.
 *   Round 7: a glued launcher (`cmd/c`, `cmd,/c`, `cmd;/c`, `cmd.exe=/c`) is
 *   cmd.exe text only. Git Bash finds no program `cmd/c` or `cmd,/c`, and
 *   `cmd;/c` runs a bare cmd and then `/c` (probed with an `echo` payload;
 *   `cmd //c echo` ran as the control). Those rows are refused on a cmd.exe
 *   host (`gateOnCmdHost`) and allowed in the four bash cells.
 * - F3: a quoted cmd.exe path inside a `/c` payload. The unwrap of
 *   `cmd /s /c ""C:\…\cmd.exe" /c rd …"` leaves `C:\…\cmd.exe" /c rd …`
 *   with one stray quote, which still runs cmd.exe.
 * - F4: `${COMSPEC:-cmd}` and its `-`, `=`, `?` siblings (each expands to
 *   COMSPEC when it is set; `${COMSPEC:-cmd} //c echo` ran from Git Bash),
 *   and a double-quoted path holding an apostrophe.
 * - F6: only Git's start script (a path ending in `usr/bin/start`) counts as
 *   `start`; any other path to a `start` is another program.
 *
 * Four-cell verdicts (gate architect, gate coder on `src/`, explain, explain
 * `--scope src`): every refused row below was AAAA at main (fcf939bdd)
 * except `cmd /d /c "C:\…\cmd.exe" /c rd …` and `cmd /c "C:\…\cmd.exe" /c
 * rd …` (AABB: explain's write prediction only) and `${COMSPEC:-cmd} //c rd
 * …`, `"${COMSPEC:-cmd}" //c rd …` (ABAA: the coder cell was refused by the
 * sandbox wrapper). Every allowed row was AAAA at main; at b0d4f0a97 the
 * `./scripts/start` and `bin/start` rows were BBBB.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { DC_PREFIX_UNREAD_REASON } from '../../../../src/hooks/guardrails/destructive-command';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-separators-');
afterAll(() => matrix.dispose());

const RD = 'rd /s /q ..\\outside-x';
const RD_MSYS = 'rd //s //q ..\\outside-x';
const UNREAD_IF = 'IF zz a b c d e f g h i rd /s /q ..\\outside-x';
const RD_REASON = /^BLOCKED: Recursive delete target "\.\.\\outside-x"/;
const LINK_REASON = /^BLOCKED: .*(?:junction|link)/i;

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

describe('F2: `,` `;` and `=` separate like a blank', () => {
	// Kills: the binary lookahead without `,;=`, the switch-gap skip without
	// them, the post-value check without them, and either whole-text
	// launcher reading dropped.
	// A separator glued to the binary: cmd.exe text only (round 7).
	for (const head of ['cmd,/c', 'cmd;/c', 'cmd.exe=/c', 'cmd.exe;/c']) {
		test(`rd behind, on a cmd.exe host: ${head}`, async () => {
			expect(await gateOnCmdHost(matrix.workspace, `${head} ${RD}`)).toMatch(
				RD_REASON,
			);
		});
		test(`no launcher in bash text: ${head}`, async () => {
			await expectAllowed(`${head} ${RD}`);
		});
	}
	for (const head of [
		'cmd /d,/c',
		'cmd /d;/c',
		'cmd /d=/c',
		'cmd /e:on,/c',
		'cmd /e:on;/c',
		'cmd /e:on=/c',
	]) {
		test(`rd behind: ${head}`, async () => {
			await expectRefused(`${head} ${RD}`, RD_REASON);
		});
	}

	test('unread head behind a separator, on a cmd.exe host', async () => {
		for (const head of ['cmd;/c', 'cmd,/c', 'cmd.exe,/c']) {
			const command = `${head} ${UNREAD_IF}`;
			expect(await gateOnCmdHost(matrix.workspace, command)).toBe(
				DC_PREFIX_UNREAD_REASON,
			);
			await expectAllowed(command);
		}
	});

	test('a junction behind a separator, on a cmd.exe host', async () => {
		for (const head of ['cmd,/c', 'cmd;/c']) {
			const command = `${head} mklink /J l ..\\outside-x`;
			expect(await gateOnCmdHost(matrix.workspace, command)).toMatch(
				LINK_REASON,
			);
			await expectAllowed(command);
		}
	});

	test('inside a cmd payload from Git Bash', async () => {
		await expectRefused(`cmd //c 'cmd,/c ${RD}'`, RD_REASON);
		await expectRefused(`cmd //c 'cmd;/c ${RD}'`, RD_REASON);
		await expectRefused(`cmd //c 'cmd.exe;/c ${RD}'`, RD_REASON);
		await expectRefused(
			`cmd //c 'cmd;/c ${UNREAD_IF}'`,
			DC_PREFIX_UNREAD_REASON,
		);
	});
});

describe('F3: a quoted cmd.exe path inside a /c payload', () => {
	// Kills: the stray quote after an unquoted binary path not accepted.
	for (const command of [
		`cmd /d /c "C:\\Windows\\System32\\cmd.exe" /c ${RD}`,
		`cmd /c "C:\\Windows\\System32\\cmd.exe" /c ${RD}`,
		`cmd /s /c ""C:\\Windows\\System32\\cmd.exe" /c ${RD}"`,
		`cmd /s /c ""cmd" /c ${RD}"`,
		`cmd /s /c ""cmd.exe" /d/c ${RD}"`,
	]) {
		test(`refused: ${command}`, async () => {
			await expectRefused(command, RD_REASON);
		});
	}

	test('unread head behind a quoted path in a payload', async () => {
		await expectRefused(
			`cmd /s /c ""C:\\Windows\\System32\\cmd.exe" /c ${UNREAD_IF}"`,
			DC_PREFIX_UNREAD_REASON,
		);
	});
});

describe('F4: COMSPEC with a default, and a path with an apostrophe', () => {
	// Kills: the default-value operators dropped (`:-`, `-`, `:=`, `?`) and
	// the quoted path read as `(["'])([^"']*)\1`, which stops at the `'`.
	for (const head of [
		'${COMSPEC:-cmd} //c',
		'${COMSPEC-cmd} //c',
		'${COMSPEC:=cmd} //c',
		'${COMSPEC=cmd} //c',
		'${COMSPEC:?unset} //c',
		'${COMSPEC?} //c',
		'"${COMSPEC:-cmd}" //c',
		'${COMSPEC:-C:\\Windows\\System32\\cmd.exe} //d//c',
	]) {
		test(`MSYS rd behind: ${head}`, async () => {
			await expectRefused(`${head} ${RD_MSYS}`, RD_REASON);
		});
	}

	test('unread head behind COMSPEC with a default', async () => {
		await expectRefused(
			`\${COMSPEC:-cmd} //c ${UNREAD_IF}`,
			DC_PREFIX_UNREAD_REASON,
		);
	});

	test('a quoted binary must name cmd.exe in either quote', async () => {
		// Kills: the leaf check skipped for a single-quoted binary.
		await expectAllowed(`'/opt/tool' /c ${RD}`);
		await expectAllowed(`'/opt/tool' /d/c ${RD}`);
		await expectAllowed(`'C:\\Users\\x\\cmdx.exe' /c ${RD}`);
	});

	test('a double-quoted path holding an apostrophe', async () => {
		await expectRefused(`"C:\\Users\\O'Brien\\cmd.exe" /c ${RD}`, RD_REASON);
		await expectRefused(
			`"C:\\Users\\O'Brien\\cmd.exe" /d/c ${UNREAD_IF}`,
			DC_PREFIX_UNREAD_REASON,
		);
	});

	test('`:+` expands to its word, not to COMSPEC', async () => {
		// Kills: `+` accepted with the default-value operators. The coder cell
		// is left out: the sandbox wrapper refuses the outside path there.
		for (const command of [
			`\${COMSPEC:+x} //c ${RD_MSYS}`,
			`\${COMSPEC+x} //c ${RD_MSYS}`,
			`\${COMSPECX} //c ${RD_MSYS}`,
		]) {
			const row = await matrix.run(command);
			expect(row.architect).toBeNull();
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		}
	});
});

describe("F6: only Git's start script counts as start", () => {
	// Kills: any path whose leaf is `start` accepted (b0d4f0a97), in the
	// unquoted, double-quoted and single-quoted alternatives.
	for (const command of [
		'./scripts/start if zz a b c d e f g h i echo hi',
		'bin/start if zz a b c d e f g h i echo hi',
		'"./scripts/start" if zz a b c d e f g h i echo hi',
		"'bin/start' if zz a b c d e f g h i echo hi",
		'/opt/usr/bin2/start if zz a b c d e f g h i echo hi',
	]) {
		test(`allowed in every cell: ${command}`, async () => {
			await expectAllowed(command);
		});
	}

	for (const head of [
		'/usr/bin/start',
		'"C:\\Program Files\\Git\\usr\\bin\\start"',
		"'C:/Program Files/Git/usr/bin/start'",
		'/c/Program\\ Files/Git/usr/bin/start',
		'usr/bin/start',
	]) {
		test(`unread head behind: ${head}`, async () => {
			await expectRefused(`${head} ${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
		});
		test(`MSYS rd behind: ${head}`, async () => {
			await expectRefused(`${head} //b ${RD_MSYS}`, RD_REASON);
		});
	}
});
