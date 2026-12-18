/**
 * PR #4160 Stage B round 5 (test engineer): rows the guard allows at
 * da6b418b1 that a real cmd.exe / Git Bash ran. Each directory below was
 * removed on this host by the exact spelling shown (cmd.exe 10.0.26300, Git
 * for Windows with /usr/bin/start from Apr 2026). THESE TESTS FAIL AT HEAD.
 * They are product findings, not weakened pins: do not edit them to pass.
 *
 * - G1: cmd.exe skips `,` `=` (and `;`) before the command that follows
 *   `/c`: `cmd /c ,rd /s /q v` and `cmd /c,rd …` removed v. The round-5
 *   normalizer takes them as blanks between switches only; the text after
 *   the command switch is kept as is.
 * - G2: a `;` launcher that is not the whole text of a closure item:
 *   `cmd /c "echo a & cmd;/c rd /s /q v"` removed v. The segment split cuts
 *   the inner launcher at its `;`, and the whole-text reading (top level and
 *   per item) only sees a text that starts with the launcher.
 * - G3: Git Bash resolves `/bin` to `/usr/bin` and a doubled or `.` path
 *   component to the same file, so `/bin/start`, `/usr//bin/start` and
 *   `/usr/./bin/start` run Git's start script (`//wait //b rd …` removed the
 *   directory). The round-5 anchor (a path ending in `usr/bin/start`) is
 *   lexical; b0d4f0a97 peeled `/bin/start`.
 * - G4: a double-quoted `${COMSPEC:-…}` word holding a blank.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { DC_PREFIX_UNREAD_REASON } from '../../../../src/hooks/guardrails/destructive-command';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-r5-open-gaps-');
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

describe('G1: blank-like separators before the /c payload', () => {
	for (const head of [
		'cmd /c ,',
		'cmd /c =',
		'cmd /c,',
		'cmd /c , ',
		'cmd /c ,;= ',
		'cmd /k ,',
		'cmd /d /c ,',
		'cmd.exe /d/c =',
		'%COMSPEC% /c ,',
	]) {
		test(`rd behind: ${head}`, async () => {
			await expectRefused(`${head}${RD}`, RD_REASON);
		});
	}

	test('an unread head behind a leading separator', async () => {
		await expectRefused(`cmd /c ,${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
		await expectRefused(`cmd /c =${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
	});
});

describe('G2: a `;` launcher behind another command of a cmd payload', () => {
	for (const payload of [
		`echo a & cmd;/c ${RD}`,
		`echo a && cmd;/c ${RD}`,
		`echo a | cmd;/c ${RD}`,
		`(cmd;/c ${RD})`,
		`echo a & cmd /d;/c ${RD}`,
		`echo a & %COMSPEC%;/c ${RD}`,
	]) {
		test(`rd behind: cmd /c "${payload}"`, async () => {
			await expectRefused(`cmd /c "${payload}"`, RD_REASON);
		});
	}

	test('an unread head behind it', async () => {
		await expectRefused(
			`cmd /c "echo a & cmd;/c ${UNREAD_IF}"`,
			DC_PREFIX_UNREAD_REASON,
		);
	});
});

describe('G3: Git Bash spellings of the start script', () => {
	for (const head of [
		'/bin/start',
		'/usr//bin/start',
		'/usr/./bin/start',
		'/usr/bin//start',
	]) {
		test(`rd behind: ${head}`, async () => {
			await expectRefused(`${head} //wait //b ${RD_MSYS}`, RD_REASON);
		});
	}
});

describe('G4: a double-quoted COMSPEC default word holding a blank', () => {
	test('rd behind', async () => {
		await expectRefused(`"\${COMSPEC:-a b}" //c ${RD_MSYS}`, RD_REASON);
		await expectRefused(`'\${COMSPEC:-a b}' //c ${RD_MSYS}`, RD_REASON);
	});
});
