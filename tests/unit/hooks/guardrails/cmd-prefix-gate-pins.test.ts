/**
 * PR #4160 round 2, Stage B mutation gaps (cmd.exe side): gate rows that no
 * earlier file pinned.
 *
 * The block rows use an uppercase `IF` / `FOR` head where the lowercase
 * spelling is also a bash parse error: the harness accepts either refusal as
 * BLOCKED, and the bash refusal hid every mutation of the candidate list
 * behind it (`IF` is an ordinary word to bash, so only the destructive arms
 * can block the row). The allow rows use the lowercase spelling for the
 * opposite reason: an unrecognised condition keeps the original command and
 * bash's parse refusal turns that into a false block, so an allow row proves
 * the condition was read.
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
import { DC_PREFIX_UNREAD_REASON } from '../../../../src/hooks/guardrails/destructive-command';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-prefix-gate-pins-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKED = /^(?:WRITE )?BLOCKED:/;

async function expectBlocked(command: string): Promise<void> {
	const row = await matrix.run(command);
	expect(row.architect).toMatch(BLOCKED);
	expect(row.coder).toMatch(BLOCKED);
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

async function expectAllowed(command: string): Promise<void> {
	const row = await matrix.run(command);
	expect(row.architect).toBeNull();
	expect(row.coder).toBeNull();
	expect(row.explain.decision).toBe('allow');
	expect(row.explainScoped.decision).toBe('allow');
}

const RD = 'rd /s /q ..\\outside-x';

/** Candidate bodies of an unread `if` / `for` head, and else branches. */
const CANDIDATE_BLOCKS: ReadonlyArray<string> = [
	// the first else branch is a candidate of its own (rm is not an unmodeled
	// cmd write verb, so only the candidate list can block these)
	'IF EXIST x echo a ELSE rm -rf ../outside-x',
	'IF EXIST x echo a ELSE mklink /J l ..\\outside-x',
	'if exist x echo a else rm -rf ../outside-x',
	// the eighth condition token starts a body (the candidate itself is
	// pinned in cmd-prefix-grammar-unit-pins.test.ts)
	`IF a b c d e f g ${RD}`,
	// a body within the bound is reached by the candidates alone
	`IF a b c d ${RD}`,
	// every `do` word of an unread for head, behind any delimiter
	`FOR %i in a do echo x do ${RD}`,
	`FOR %i in a do,${RD}`,
	`FOR %i in a do=${RD}`,
	`FOR,%i in a do ${RD}`,
	// quoted and embedded `do` words do not spend the candidate budget
	`FOR %i in a ${'"do x" '.repeat(8)}do ${RD}`,
	`FOR %i in a ${'undo x '.repeat(8)}do ${RD}`,
	// `if` needs no space after it, only a cmd delimiter
	`if,exist,x,${RD}`,
	`if=exist=x=${RD}`,
];

/** Wrapper spellings behind a peel (`@`), where only the closure sees them. */
/** Glued launcher spellings: cmd.exe text only (round 7). */
const CMD_TEXT_LAUNCHER_BLOCKS: ReadonlyArray<string> = [
	`cmd/v:on/c ${RD}`,
	`@cmd/v:on/c ${RD}`,
	`cmd//c ${RD}`,
	`@cmd//c ${RD}`,
];

const LAUNCHER_BLOCKS: ReadonlyArray<string> = [
	`@"C:\\my tools\\cmd.exe" /c ${RD}`,
	`@"C:/my tools/cmd.exe" /c ${RD}`,
];

/** An unreadable-to-write-analysis head must keep the original command. */
const WRITE_BLOCKS: ReadonlyArray<string> = [
	// `/d..\x` is glued and not letters-only: the write lands in ..\x\src
	'if exist x start /d..\\x echo a > src\\o.md',
	// a plain `for /f` set is refused exactly as at main (`for` is a parse
	// error to bash); only a literal-set `for` is read
	'for /f %i in (a) do echo %i',
	'for /f "tokens=1" %i in (a) do echo hi > src\\o.txt',
];

/** Conditions the grammar reads: must stay allowed (no new refusal). */
const READ_ALLOWED: ReadonlyArray<string> = [
	'if errorlevel 1 echo hi',
	'if defined v echo hi',
	'if a NEQ b echo hi',
	'if a LSS b echo hi',
	'if a LEQ b echo hi',
	'if a GTR b echo hi',
	'if a GEQ b echo hi',
	'if a,==,b echo hi',
	'if a,NEQ,b echo hi',
	'if "a>b"=="a>b" echo hi',
	'if exist ">" echo hi',
	"for %i in ('a') do echo %i",
	'for %i in (`a`) do echo %i',
];

/**
 * Past the candidate bound, run by cmd.exe: text past the last candidate
 * could hold the body, so Stage B F-A refuses it. Main AABB.
 */
const UNREAD_REFUSED: ReadonlyArray<string> = [
	`cmd /c IF a b c d e f g h ${RD}`,
	`cmd //c IF a b c d e f g h ${RD}`,
];

/**
 * The same head at top level, run by bash: bash finds no command `IF`, so
 * nothing runs and the row keeps main's verdict (AAAA). The test engineer
 * pinned it as allowed; the refusal is scoped to cmd.exe text
 * (cmd-unread-head-provenance.test.ts).
 */
const PAST_BOUND_BASH: ReadonlyArray<string> = [`IF a b c d e f g h ${RD}`];

describe('unread head candidates reach the destructive arms', () => {
	for (const command of CANDIDATE_BLOCKS) {
		test(`blocks: ${command}`, async () => {
			await expectBlocked(command);
		});
	}
});

describe('launcher spellings behind a peel unwrap to the payload', () => {
	for (const command of LAUNCHER_BLOCKS) {
		test(`blocks: ${command}`, async () => {
			await expectBlocked(command);
		});
	}
	for (const command of CMD_TEXT_LAUNCHER_BLOCKS) {
		test(`blocks on a cmd.exe host: ${command}`, async () => {
			expect(await gateOnCmdHost(matrix.workspace, command)).toMatch(BLOCKED);
		});
		// Main's verdict: the architect and explain cells allow it. The coder
		// cell's sandbox wrapper refuses a `/v:on` command at main too (even
		// `cmd/v:on/c echo hi`); the delete rule refuses none of these.
		test(`no launcher in bash text: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toBeNull();
			if (row.coder !== null) {
				expect(row.coder).toContain('sandbox_wrapper_failure');
			}
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		});
	}
});

describe('a head the write peel cannot read keeps the original command', () => {
	for (const command of WRITE_BLOCKS) {
		test(`blocks: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
			expect(row.coder).toMatch(BLOCKED);
			if (command.startsWith('for')) expect(row.architect).toMatch(BLOCKED);
		});
	}
});

describe('a head past the candidate bound is refused (F-A)', () => {
	for (const command of UNREAD_REFUSED) {
		test(`refuses: ${command}`, async () => {
			await expectBlocked(command);
			const row = await matrix.run(command);
			expect(row.architect).toBe(DC_PREFIX_UNREAD_REASON);
			expect(row.explain.text).toContain(DC_PREFIX_UNREAD_REASON);
		});
	}
	for (const command of PAST_BOUND_BASH) {
		test(`bash text keeps main's verdict: ${command}`, async () => {
			await expectAllowed(command);
		});
	}
});

describe('conditions the grammar reads stay allowed', () => {
	for (const command of READ_ALLOWED) {
		test(`allows: ${command}`, async () => {
			await expectAllowed(command);
		});
	}
});
