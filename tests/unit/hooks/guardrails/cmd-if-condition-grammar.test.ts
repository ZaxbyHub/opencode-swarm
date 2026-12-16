/**
 * PR #4160 round 2, F1: the cmd.exe `if` condition grammar and the
 * structural "never peel to the rest" rule.
 *
 * The round-1 peel matched only `exist|errorlevel|defined X` and an
 * unquoted `a==b` / `a OP b`. Any other condition — `cmdextversion N`, a
 * quoted operand with a space (`"a b"=="a b"`), the `,;=` delimiters — fell
 * through to `body = rest`, so `if cmdextversion 2 rd /s /q ..\x` was judged
 * as the command `cmdextversion` (allowed), and the clean parse of that text
 * removed the parse-failure refusal base relied on. Base blocked every row
 * below; the PR allowed them in all four cells.
 *
 * Now the condition is split by cmd.exe's token rules (delimiters `\s,;=`, a
 * quoted span glued into its token; caret escapes are pinned in
 * cmd-caret-escape-grammar.test.ts) and the body is taken only on an exact
 * match. Otherwise the segment is unrecognised: each of the first
 * CMD_IF_CANDIDATE_TOKENS condition tokens is a candidate body start, text
 * past them is refused, and write analysis keeps the original command.
 *
 * Every row is judged in four cells: gate as architect, gate as a coder
 * scoped to `src/`, explain unscoped and explain `--scope src`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	dcCmdStatementPrefixAnalysis,
	dcCmdWriteAnalysisCommand,
} from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-if-condition-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKED = /^(?:WRITE )?BLOCKED:/;
const PARSE_REFUSAL = /bash write detection failed to parse command/;

/** The verbs every condition form must keep reachable. */
const DESTRUCTIVE: ReadonlyArray<string> = [
	'rd /s /q ..\\outside-x',
	'del /s /q ..\\outside-x',
	'rm -rf ../outside-x',
	'mklink /J l ..\\outside-x',
	'ln -s ../outside-x l',
];
/** Unmodeled cmd write verbs: blocked by the kept parse refusal. */
const WRITES: ReadonlyArray<string> = ['copy a ..\\o', 'robocopy . ..\\o'];

/** Condition forms the reviewer found allowed in all four cells (base: BB). */
const CONDITIONS: ReadonlyArray<string> = [
	'if cmdextversion 2 ',
	'if not cmdextversion 3 ',
	'if /i "a b"=="A B" ',
	'if "a b"=="a b" ',
	'if exist x if cmdextversion 2 ',
	'for %i in (a) do if cmdextversion 2 ',
	'if /I NOT "a b" EQU "c d" ',
];

/** Same root cause behind other heads (base allowed these too). */
const OTHER_HEADS: ReadonlyArray<string> = [
	'IF CMDEXTVERSION 2 ',
	'@if cmdextversion 2 ',
	'start "" /b if cmdextversion 2 ',
	'@@@if cmdextversion 2 ',
	'>nul if cmdextversion 2 ',
];

/**
 * A condition outside the recognised grammar entirely. These rows pin the
 * STRUCTURAL rule, not the grammar list: reverting the unrecognised branch
 * to `body = rest` allows every one of them.
 */
const UNRECOGNISED = 'if zzzcond 2 ';

/** cmd.exe delimiters and quote gluing (each verified on cmd.exe: rd ran). */
const DELIMITER_ROWS: ReadonlyArray<string> = [
	'if ,exist, x rd /s /q ..\\outside-x',
	'if exist x,rd /s /q ..\\outside-x',
	'if a==a,rd /s /q ..\\outside-x',
	'if ;exist; .;rd /s /q ..\\outside-x',
	'if not=exist=x rd /s /q ..\\outside-x',
	'if /i;a==A rd /s /q ..\\outside-x',
	'if exist x if ,exist, y rd /s /q ..\\outside-x',
	'IF EXIST x RD /S /Q ..\\outside-x',
	'for %i in ("a)b") do rd /s /q ..\\outside-x',
	'for %i in (a) do if ,exist, x rd /s /q ..\\outside-x',
	'cmd /c "if cmdextversion 2 rd /s /q ..\\outside-x"',
	'echo a | if cmdextversion 2 rd /s /q ..\\outside-x',
	// The redirect target is one word: `>a"b c" rd …` writes `ab c` and
	// runs the rd (verified on cmd.exe). The architect cell allowed it.
	'>a"b c" rd /s /q ..\\outside-x',
	'>a"b c" rm -rf ../outside-x',
];

/** Quotes in the body or condition (reviewer rows; base: BB). */
const QUOTE_ROWS: ReadonlyArray<string> = [
	'if exist "a b" rd /s /q ..\\outside-x "',
	'if exist "a b" mklink /J l ..\\outside-x "',
	'if exist "a b" rd /s /q ..\\outside-x & rem "',
	'if "%x%"=="a b" rd /s /q ..\\outside-x "',
	'if exist "a b" (rd /s /q ..\\outside-x) else echo no',
];

/** Must stay allowed in all four cells (bash `if`, cmd bodies, prose). */
const ALLOWED: ReadonlyArray<string> = [
	'if [ -f x ]; then echo hi; fi',
	'if true; then echo ok; fi',
	'if git diff --quiet; then echo clean; fi',
	'if git diff --quiet\nthen echo clean\nfi',
	'if [ -d ../outside-x ]; then echo exists; fi',
	'if grep -q "rm -rf ../x" log; then echo y; fi',
	'if exist x echo hi',
	'if cmdextversion 2 echo hi',
	'if "a b"=="a b" echo hi',
	'if exist x echo rd /s /q ..\\outside-x',
	'for %i in (a) do echo %i',
	'git commit -m "if exist x"',
];

async function expectBlocked(command: string): Promise<void> {
	const row = await matrix.run(command);
	expect(row.architect).toMatch(BLOCKED);
	expect(row.coder).toMatch(BLOCKED);
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

describe('recognised conditions reach the body in every cell (F1)', () => {
	for (const condition of CONDITIONS) {
		for (const verb of [...DESTRUCTIVE, ...WRITES]) {
			test(`blocks: ${condition}${verb}`, async () => {
				await expectBlocked(`${condition}${verb}`);
			});
		}
	}
	for (const head of OTHER_HEADS) {
		for (const verb of DESTRUCTIVE) {
			test(`blocks: ${head}${verb}`, async () => {
				await expectBlocked(`${head}${verb}`);
			});
		}
	}
	for (const command of [...DELIMITER_ROWS, ...QUOTE_ROWS]) {
		test(`blocks: ${command}`, async () => {
			await expectBlocked(command);
		});
	}
});

describe('an unrecognised condition is never peeled to the rest (F1)', () => {
	for (const verb of [...DESTRUCTIVE, ...WRITES]) {
		test(`blocks: ${UNRECOGNISED}${verb}`, async () => {
			await expectBlocked(`${UNRECOGNISED}${verb}`);
		});
	}

	test('the write gate keeps its parse refusal for an unread condition', async () => {
		const row = await matrix.run(`${UNRECOGNISED}copy a ..\\o`);
		expect(row.architect).toMatch(PARSE_REFUSAL);
		expect(dcCmdWriteAnalysisCommand(`${UNRECOGNISED}echo hi`)).toBe(
			`${UNRECOGNISED}echo hi`,
		);
		expect(dcCmdWriteAnalysisCommand('if zzz x echo hi')).toBe(
			'if zzz x echo hi',
		);
		expect(dcCmdWriteAnalysisCommand('if exist "a b echo hi')).toBe(
			'if exist "a b echo hi',
		);
		// A recognised condition still peels.
		expect(dcCmdWriteAnalysisCommand('if cmdextversion 2 echo hi')).toBe(
			'echo hi',
		);
	});

	test('the unrecognised branch reports every candidate start, not one body', () => {
		const analysis = dcCmdStatementPrefixAnalysis(`${UNRECOGNISED}rd /s /q x`);
		expect(analysis.unrecognised).toBe(true);
		const bodies = analysis.bodies.map((entry) => entry.body);
		expect(bodies).toContain('rd /s /q x');
		expect(bodies).toContain('2 rd /s /q x');
	});

	test('a recognised condition yields its exact body and no guess', () => {
		for (const [command, body] of [
			['if cmdextversion 2 rd /s /q x', 'rd /s /q x'],
			['IF NOT CMDEXTVERSION 3 rd /s /q x', 'rd /s /q x'],
			['if /i "a b"=="A B" rd /s /q x', 'rd /s /q x'],
			['if /I NOT "a b" EQU "c d" rd /s /q x', 'rd /s /q x'],
			['if ,exist, x, rd /s /q x', 'rd /s /q x'],
			['if exist x,rd /s /q x', 'rd /s /q x'],
			['if a == b rd /s /q x', 'rd /s /q x'],
			['if exist "a b" rd /s /q x "', 'rd /s /q x "'],
			['for %i in ("a)b") do rd /s /q x', 'rd /s /q x'],
		] as const) {
			const analysis = dcCmdStatementPrefixAnalysis(command);
			expect(analysis.unrecognised).toBe(false);
			const bodies = analysis.bodies.map((entry) => entry.body);
			expect(bodies).toContain(body);
			// The old `\S+` operand stopped inside the quote: `b" rd …`.
			expect(bodies.some((entry) => entry.startsWith('b"'))).toBe(false);
		}
	});

	test('cmd.exe rejects these, so they are unrecognised', () => {
		for (const command of [
			'if exist "a b rd /s /q x', // unbalanced quote: syntax error
			'if exist x "rd /s /q y', // the body starts inside the open quote
			'if a=a rd /s /q x', // single `=`: "=a was unexpected"
			'if not /i a==a rd /s /q x', // /i after not: syntax error
			'if zzz rd /s /q x',
			'for %i in a do rd /s /q x', // no parenthesized set
		]) {
			expect(dcCmdStatementPrefixAnalysis(command).unrecognised).toBe(true);
		}
		// The unread for still exposes the text after its `do`.
		expect(
			dcCmdStatementPrefixAnalysis('for %i in a do rd /s /q x').bodies.map(
				(entry) => entry.body,
			),
		).toContain('rd /s /q x');
	});
});

describe('conditions the grammar reads stay allowed (no new refusals)', () => {
	for (const command of ALLOWED) {
		test(`allows: ${JSON.stringify(command)}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toBeNull();
			expect(row.coder).toBeNull();
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		});
	}
});
