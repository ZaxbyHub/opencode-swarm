/**
 * PR #4160 round 2, F2: spellings that hid a destructive verb from every
 * arm at base and at the round-1 head (all allowed in all four cells):
 *
 * - bash compound heads the split leaves in front of a command:
 *   `while`/`until` conditions, `case W in pat)` clauses, `f() {` and
 *   `function f {` bodies;
 * - an assignment whose value holds a blank inside `$( … )`, backticks or
 *   `${ … }`, and a substitution holding `;` (the segment split does not
 *   know substitutions: `X=$(echo a; echo b) rm …` split inside the `$(`);
 * - cmd.exe launchers the unwrap did not spell: `start/b`, `start/b/wait`,
 *   `cmd/c`, `cmd/d/c`, `CMD.EXE/C`, `%COMSPEC%`, a quoted `cmd.exe` path
 *   (each verified to run the payload on cmd.exe);
 * - a quoted command word behind a peel (`@"rm" …`, `start "" /b "rm" …`):
 *   the top-level normalization dequotes it, peel products were not.
 *
 * Every row is judged in four cells: gate as architect, gate as a coder
 * scoped to `src/`, explain unscoped and explain `--scope src`.
 *
 * Round 7: a glued launcher (`cmd/c`, `cmd,/c`, `cmd;/c`, `cmd.exe=/c`) is
 * cmd.exe text only. Git Bash finds no program `cmd/c` or `cmd,/c`, and
 * `cmd;/c` runs a bare cmd and then `/c` (probed with an `echo` payload;
 * `cmd //c echo` ran as the control). Those rows are refused on a cmd.exe
 * host (`gateOnCmdHost`) and allowed in the four bash cells.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { dcCollectSegmentOccurrences } from '../../../../src/hooks/guardrails/destructive-command';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('bash-compound-peel-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKED = /^(?:WRITE )?BLOCKED:/;

const BLOCKS: ReadonlyArray<string> = [
	// bash compound heads
	'while true; do rm -rf ../outside-x; done',
	'until false; do rm -rf ../outside-x; done',
	'while rm -rf ../outside-x; do :; done',
	'if rm -rf ../outside-x; then echo; fi',
	'case a in a) rm -rf ../outside-x;; esac',
	'case "$x" in *.txt|*.md) rm -rf ../outside-x;; esac',
	'f() { rm -rf ../outside-x; }; f',
	'f () { rm -rf ../outside-x; }',
	'function f() { rm -rf ../outside-x; }',
	// assignment values with blanks inside a substitution or expansion
	'X=$(echo a) mklink /J l ../outside-x',
	'X=$(echo a) rm -rf ../outside-x',
	'X=`echo a b` mklink /J l ../outside-x',
	'X="$(echo a b)" rm -rf ../outside-x',
	'X=${a:-b c} rm -rf ../outside-x',
	'x=1 y="a b" z=$(date) rm -rf ../outside-x',
	'X=$(echo a; echo b) rm -rf ../outside-x',
	'X=$(echo a; echo b) mklink /J l ../outside-x',
	'X=`echo a; echo b` rm -rf ../outside-x',
	// Inside a single-quoted payload the blanked split sees no substitution,
	// so only the assignment scan reaches the verb.
	"bash -c 'X=$(echo a) rm -rf ../outside-x'",
	"bash -c 'X=$(echo a b) mklink /J l ../outside-x'",
	// cmd.exe launcher spellings
	'start/b rd /s /q ..\\outside-x',
	'start/b/wait rd /s /q ..\\outside-x',
	'start/b cmd /c rd /s /q ..\\outside-x',
	'start/d..\\x rd /s /q build',
	'%COMSPEC% /c rd /s /q ..\\outside-x',
	'%comspec% /d /s /c "rd /s /q ..\\outside-x"',
	'"C:\\Windows\\System32\\cmd.exe" /c rd /s /q ..\\outside-x',
	// quoted command word behind a peel
	'start "" /b "rm" -rf ../outside-x',
	'@"rm" -rf ../outside-x',
	'X=1 "rm" -rf ../outside-x',
	'bash -c \'X=1 "rm" -rf ../outside-x\'',
	'if exist x "rm" -rf ../outside-x',
	// A launcher payload in one quoted span is the whole command line
	"{ cmd //c 'rd /s /q ..\\outside-x'; }",
	"@cmd //c 'rd /s /q ..\\outside-x'",
	"f() { cmd //c 'rd /s /q ..\\outside-x'; }",
	"f () { cmd //c 'mklink /J lnk ../x'; }",
	// A quoted external program name behind a prefix
	'@"rmdir" /s /q ..\\outside-x',
	'if exist x "rmdir" /s /q ..\\outside-x',
	// A quoted directory glued to `start /d` is one switch word
	'start /d"C:\\x y" rd /s /q build',
	'start /d"..\\x y" rd /s /q ..\\outside-x',
	'start "t" /d"a b" rd /s /q ../outside-x',
];

/** Glued launchers: refused on a cmd.exe host, allowed in bash text. */
const CMD_TEXT_BLOCKS: ReadonlyArray<string> = [
	'cmd/c rd /s /q ..\\outside-x',
	'cmd/c "rd /s /q ..\\outside-x"',
	'cmd/d/c rd /s /q ..\\outside-x',
	'cmd/c mklink /J l ..\\outside-x',
	'CMD.EXE/C rd /s /q ..\\outside-x',
];

/** Must stay allowed in all four cells. */
const ALLOWED: ReadonlyArray<string> = [
	'case a in a) echo hi;; esac',
	'case $1 in start) npm start;; stop) npm stop;; esac',
	'f() { echo hi; }; f',
	'f () { echo hi; }',
	'while read l; do echo "$l"; done < f',
	'until false; do echo hi; break; done',
	'for f in *.txt; do echo "$f"; done',
	'x=1 y="a b" z=$(date) echo ok',
	'X=`echo a b` echo hi',
	'OUT=$(cd src; ls) && echo $OUT',
	'start "title" echo hi',
	'git log --format=%H | while read c; do echo $c; done',
];

describe('bash compound heads, assignments and launchers reach the verb (F2)', () => {
	for (const command of BLOCKS) {
		test(`blocks in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(BLOCKED);
			expect(row.coder).toMatch(BLOCKED);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}

	for (const command of CMD_TEXT_BLOCKS) {
		test(`blocks on a cmd.exe host: ${command}`, async () => {
			expect(await gateOnCmdHost(matrix.workspace, command)).toMatch(BLOCKED);
		});
		test(`no launcher in bash text: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toBeNull();
			expect(row.coder).toBeNull();
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		});
	}

	for (const command of ALLOWED) {
		test(`allows in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toBeNull();
			expect(row.coder).toBeNull();
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		});
	}

	test('the collector exposes the command behind a blanked substitution', () => {
		const segments = dcCollectSegmentOccurrences(
			'X=$(echo a; echo b) rm -rf ../outside-x',
			process.cwd(),
		).occurrences.map((entry) => entry.segment);
		// The raw split leaves `echo b) rm …`; only the blanked split and the
		// assignment peel reach the rm.
		expect(segments).toContain('X=_ rm -rf ../outside-x');
		expect(segments).toContain('rm -rf ../outside-x');
	});

	test('function heads expose the function body to the collector', () => {
		// Other layers also refuse these rows, so the collector is pinned
		// directly: without the `function` arm it stops at the head.
		for (const command of [
			'function f { rm -rf ../outside-x; }',
			'function f() { rm -rf ../outside-x; }',
			'f() { rm -rf ../outside-x; }',
		]) {
			const segments = dcCollectSegmentOccurrences(
				command,
				process.cwd(),
			).occurrences.map((entry) => entry.segment);
			expect(segments).toContain('rm -rf ../outside-x');
		}
	});

	test('launcher spellings are rewritten to the unwrapped payload', () => {
		for (const command of [
			'cmd /d/c rd /s /q ../o',
			'%COMSPEC% /c rd /s /q ../o',
			'"C:\\Windows\\System32\\cmd.exe" /c rd /s /q ../o',
		]) {
			const segments = dcCollectSegmentOccurrences(
				command,
				process.cwd(),
			).occurrences.map((entry) => entry.segment);
			expect(segments).toContain('rd /s /q ../o');
		}
		// A glued launcher is read in cmd.exe text only (round 7).
		const cmdText = (command: string, topLevelCmd: boolean) =>
			dcCollectSegmentOccurrences(command, process.cwd(), undefined, {
				topLevelCmd,
			}).occurrences.map((entry) => entry.segment);
		expect(cmdText('cmd/d/c rd /s /q ../o', true)).toContain('rd /s /q ../o');
		expect(cmdText('cmd/d/c rd /s /q ../o', false)).not.toContain(
			'rd /s /q ../o',
		);
	});
});
