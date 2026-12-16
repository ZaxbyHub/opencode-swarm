/**
 * PR #4160 round 2, Stage B F-A: cmd.exe caret escapes in the statement
 * prefixes, and the bound on the places an unread `if`/`for` body can start.
 *
 * Outside double quotes, cmd.exe reads `^X` as the character X, glued into
 * the token around it even when X is a blank or another delimiter. Verified
 * on cmd.exe: `if a^ b^ c^ d==a^ b^ c^ d echo T3` compares `a b c d` and
 * runs the echo, `if exist x.txt^ echo T18` tests the file `x.txt echo` and
 * runs `T18`, and `>a^ b echo` writes a file named `a b`. Keywords and
 * switches are read with their carets removed (`ex^ist`, `^/i`, `d^o`,
 * `i^f`, `st^art`, `c^md`, `cmd ^/c` all ran).
 *
 * The gate's text decodes `^ ` to a plain blank (dcNormalizeCommand), which
 * moved the token boundaries: the condition above read as eight tokens, so
 * the body was never a candidate. Two parts now cover this:
 * - the caret-blank-kept reading: the collector also closes the command
 *   with `^ ` kept, and the condition and redirect tokenizers glue an
 *   escaped character into its token;
 * - the backstop: an unread `if` condition or `for` head with text past the
 *   last of the CMD_IF_CANDIDATE_TOKENS candidates is refused with
 *   DC_PREFIX_UNREAD_REASON instead of being enumerated further, when
 *   cmd.exe runs it (cmd-unread-head-provenance.test.ts). Bash runs a
 *   top-level segment, so a long bash `if` condition keeps its verdict.
 *
 * Every block row is judged in four cells: gate as architect, gate as a
 * coder scoped to `src/`, explain unscoped and explain `--scope src`. The
 * comment on each group gives its verdict at main (fcf939bdd) and at the
 * previous PR head (23a78e952), in that cell order (A = allowed).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	CMD_IF_CANDIDATE_TOKENS,
	cmdUncaretLetters,
	dcCmdStatementPrefixAnalysis,
	dcCmdWriteAnalysisCommand,
} from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { DC_PREFIX_UNREAD_REASON } from '../../../../src/hooks/guardrails/destructive-command';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-caret-escape-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKED = /^(?:WRITE )?BLOCKED:/;

/** `a^ b^ … ^ X` with `count` escaped blanks. */
function escapedBlanks(count: number): string {
	return 'abcdefghijklmnopqrstuvwxyz'
		.slice(0, count + 1)
		.split('')
		.join('^ ');
}

/**
 * The reviewer's rows: a condition whose escaped blanks the decoded text
 * split into eight or more tokens. Main and 23a78e952: AABB (AAAA for
 * `@if`). Now refused in every cell.
 */
const LONG_CONDITION = `${escapedBlanks(3)}==${escapedBlanks(3)}`;
const LONG_CONDITION_ROWS: ReadonlyArray<string> = [
	`cmd /c if ${LONG_CONDITION} rd /s /q ..\\outside-x`,
	`cmd //c if ${LONG_CONDITION} rd /s /q ..\\outside-x`,
	`cmd /c if ${LONG_CONDITION} del /q ..\\outside-x`,
	`cmd /c if ${LONG_CONDITION} copy a ..\\o`,
	`cmd /c if ${LONG_CONDITION} mklink /J l ..\\outside-x`,
	`cmd /c @if ${LONG_CONDITION} rd /s /q ..\\outside-x`,
	`cmd /c if /i ${LONG_CONDITION} rd /s /q ..\\outside-x`,
	// nine escaped blanks on each side
	`cmd /c if ${escapedBlanks(9)}==${escapedBlanks(9)} rd /s /q ..\\outside-x`,
	// short enough for the old candidates: main AABB, 23a78e952 BBBB
	'cmd /c if a^ b==a^ b rd /s /q ..\\outside-x',
	'cmd /c if a^ b^ c==a^ b^ c rd /s /q ..\\outside-x',
];

/**
 * An escaped blank glued into a condition operand or a redirect target:
 * cmd.exe runs the verb after it. Only the caret-blank-kept reading
 * reaches these (the backstop does not fire: the decoded text is short).
 */
const GLUED_BLANK_ROWS: ReadonlyArray<string> = [
	// main BBBB (parse refusal); 23a78e952 AAAA: a PR regression
	'if exist x^ y rd /s /q ..\\outside-x',
	'if exist x^,y rd /s /q ..\\outside-x',
	'if exist x^ y copy a ..\\o',
	// main and 23a78e952: AABB
	'cmd /c if exist x^ y rd /s /q ..\\outside-x',
	'cmd /c if exist x^ y mklink /J l ..\\outside-x',
	// main and 23a78e952: ABBB
	'>a^ b rd /s /q ..\\outside-x',
	'>a^ b mklink /J l ..\\outside-x',
	'cmd /c >a^ b rd /s /q ..\\outside-x',
	// main AAAA; 23a78e952 BBBB
	'start "" /d^ . /b rd /s /q ..\\outside-x',
];

/**
 * A caret inside a keyword, a switch or a verb. Main and 23a78e952 block
 * the destructive rows (the gate's text decodes `^` before a letter, digit
 * or `/`); they are pinned so that stays true.
 */
const KEYWORD_ROWS: ReadonlyArray<string> = [
	'if ex^ist x rd /s /q ..\\outside-x',
	'cmd /c if ex^ist x rd /s /q ..\\outside-x',
	'for %i in (a) d^o rd /s /q ..\\outside-x',
	'cmd /c for %i in (a) d^o rd /s /q ..\\outside-x',
	'if ^/i a==A rd /s /q ..\\outside-x',
	'if n^ot a==b rd /s /q ..\\outside-x',
	'cmd /c i^f exist x rd /s /q ..\\outside-x',
	'f^or %i in (a) do rd /s /q ..\\outside-x',
	'st^art /b rd /s /q ..\\outside-x',
	'c^md /c rd /s /q ..\\outside-x',
	'cmd ^/c rd /s /q ..\\outside-x',
	'if exist x r^d /s /q ..\\outside-x',
	// The write peel handed `co^py …` to the write detector, which does not
	// decode the caret. Main BBBB (parse refusal); 23a78e952 AAAA.
	'if exist x co^py a ..\\o',
	'if exist x c^md /c copy a ..\\o',
];

/**
 * Upper-case heads. A lower-case `if` or `for` without `then`/`done` is also
 * a bash parse error, which the gate refuses on its own, so a lower-case row
 * cannot show that the grammar read the head. Bash reads `IF` and `FOR` as
 * ordinary words, so only the destructive arms can block these.
 */
const UPPER_CASE_ROWS: ReadonlyArray<string> = [
	`IF ${LONG_CONDITION} rd /s /q ..\\outside-x`,
	`@IF ${LONG_CONDITION} rd /s /q ..\\outside-x`,
	'IF EXIST x^ y rd /s /q ..\\outside-x',
	'IF EXIST x^,y rd /s /q ..\\outside-x',
	'IF EXIST x^ y mklink /J l ..\\outside-x',
	'IF a^=b==a^=b rd /s /q ..\\outside-x',
	'IF ex^ist x rd /s /q ..\\outside-x',
	'IF ^/i a==A rd /s /q ..\\outside-x',
	'IF n^ot a==b rd /s /q ..\\outside-x',
	'FOR %i in (a) d^o rd /s /q ..\\outside-x',
	'IF EXIST x >a^ b rd /s /q ..\\outside-x',
];

/**
 * Past the candidate bound inside cmd.exe: refused with the unread-head
 * reason. The first eight are the long-condition rows above.
 */
const UNREAD_ROWS: ReadonlyArray<string> = [
	...LONG_CONDITION_ROWS.slice(0, 8),
	// rd is the ninth token after `if`; main and 23a78e952: AABB
	'cmd /c if zz a b c d rd /s /q ..\\outside-x',
	'cmd /c if zz a b c d e f g h i rd /s /q ..\\outside-x',
	// main AAAA
	'cmd /c @if zz a b c d e f g h i rd /s /q ..\\outside-x',
	// a ninth `do` after an unread `for` head; main BBBB
	`cmd /c for %i in a ${'do '.repeat(9)}rd /s /q ..\\outside-x`,
];

async function expectBlocked(command: string): Promise<void> {
	const row = await matrix.run(command);
	expect(row.architect).toMatch(BLOCKED);
	expect(row.coder).toMatch(BLOCKED);
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

describe('cmd.exe caret escapes reach the body in every cell (F-A)', () => {
	for (const command of [
		...LONG_CONDITION_ROWS,
		...GLUED_BLANK_ROWS,
		...KEYWORD_ROWS,
		...UPPER_CASE_ROWS,
	]) {
		test(`blocks: ${command}`, async () => {
			await expectBlocked(command);
		});
	}
});

describe('an unread head past the candidate bound is refused (F-A backstop)', () => {
	for (const command of UNREAD_ROWS) {
		test(`refuses with the unread reason: ${command}`, async () => {
			await expectBlocked(command);
			const row = await matrix.run(command);
			expect(row.architect).toBe(DC_PREFIX_UNREAD_REASON);
			expect(row.coder).toBe(DC_PREFIX_UNREAD_REASON);
			// explain gives the same reason as the gate
			expect(row.explain.text).toContain(DC_PREFIX_UNREAD_REASON);
			expect(row.explainScoped.text).toContain(DC_PREFIX_UNREAD_REASON);
		});
	}

	test('within the bound the candidates still judge the body', async () => {
		// eight tokens after `if`, and eight `do` words: no refusal, the rd
		// rule fires on the body
		for (const command of [
			'cmd /c if zz a b c rd /s /q ..\\outside-x',
			`cmd /c for %i in a ${'do '.repeat(8)}rd /s /q ..\\outside-x`,
		]) {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/Recursive delete/);
			expect(row.explain.text).toMatch(/Recursive delete/);
		}
	});

	test('the analysis reports exhaustion only past the bound', () => {
		const tokens = (count: number) =>
			Array.from({ length: count }, (_, k) => `t${k}`).join(' ');
		expect(CMD_IF_CANDIDATE_TOKENS).toBe(8);
		expect(dcCmdStatementPrefixAnalysis(`if ${tokens(8)}`).exhausted).toBe(
			false,
		);
		expect(dcCmdStatementPrefixAnalysis(`if ${tokens(9)}`).exhausted).toBe(
			true,
		);
		// a recognised condition is never exhausted, however long the body
		expect(
			dcCmdStatementPrefixAnalysis(`if exist x echo ${tokens(20)}`).exhausted,
		).toBe(false);
		// an unbalanced quote is a cmd.exe syntax error: nothing runs
		expect(dcCmdStatementPrefixAnalysis(`if zz "${tokens(20)}`).exhausted).toBe(
			false,
		);
		expect(
			dcCmdStatementPrefixAnalysis(`for %i in a ${'do '.repeat(8)}x`).exhausted,
		).toBe(false);
		expect(
			dcCmdStatementPrefixAnalysis(`for %i in a ${'do '.repeat(9)}x`).exhausted,
		).toBe(true);
	});
});

describe('the tokenizers glue an escaped character into its token', () => {
	test('an escaped blank stays inside a condition operand', () => {
		for (const [command, body] of [
			[`if ${LONG_CONDITION} rd /s /q x`, 'rd /s /q x'],
			[`if ${escapedBlanks(9)}==${escapedBlanks(9)} rd /s /q x`, 'rd /s /q x'],
			['if exist x^ y rd /s /q x', 'rd /s /q x'],
			['if exist x^,y rd /s /q x', 'rd /s /q x'],
			['if a^=b==a^=b rd /s /q x', 'rd /s /q x'],
		] as const) {
			const analysis = dcCmdStatementPrefixAnalysis(command);
			expect(analysis.unrecognised).toBe(false);
			expect(analysis.exhausted).toBe(false);
			// the input itself, then the one body cmd.exe runs
			expect(analysis.bodies.map((entry) => entry.body)).toEqual([
				command,
				body,
			]);
		}
	});

	test('an escaped blank stays inside a redirect target', () => {
		const bodies = dcCmdStatementPrefixAnalysis('>a^ b rd /s /q x').bodies.map(
			(entry) => entry.body,
		);
		expect(bodies).toContain('rd /s /q x');
	});

	test('a trailing caret ends the text without a crash', () => {
		expect(dcCmdStatementPrefixAnalysis('if a^').unrecognised).toBe(true);
		expect(dcCmdStatementPrefixAnalysis('if a^').exhausted).toBe(false);
		expect(() => dcCmdStatementPrefixAnalysis('>a^ rd x^')).not.toThrow();
	});
});

describe('the write peel decodes the carets cmd.exe decodes', () => {
	test('a caret before a letter, digit or `/` is removed outside quotes', () => {
		expect(cmdUncaretLetters('if ex^ist x co^py a ^/y')).toBe(
			'if exist x copy a /y',
		);
		// an escaped delimiter is kept: it is glued into its token
		expect(cmdUncaretLetters('if exist x^ y^,z')).toBe('if exist x^ y^,z');
		// inside quotes a caret is literal
		expect(cmdUncaretLetters('echo "a^b" c^d')).toBe('echo "a^b" cd');
		// an escaped quote opens no quoted span (cmd.exe: `echo a^"b^c"^d`
		// prints `a"bc"^d`)
		expect(cmdUncaretLetters('echo a^"b^c"^d')).toBe('echo a^"bc"^d');
		expect(cmdUncaretLetters('a^^b')).toBe('a^^b');
	});

	test('a peeled caret-spelled verb keeps the original command', () => {
		// `copy` is a write verb the detector does not model, so the original
		// command goes back to the parse gate, as for `if exist x copy …`.
		for (const command of [
			'if exist x co^py a ..\\o',
			'if exist x c^md /c copy a ..\\o',
			'if exist x^ y copy a ..\\o',
		]) {
			expect(dcCmdWriteAnalysisCommand(command)).toBe(command);
		}
		expect(dcCmdWriteAnalysisCommand('if exist x ec^ho a > o')).toBe(
			'echo a > o',
		);
	});
});

describe('bash `if` statements keep their main verdicts', () => {
	test('short conditions stay allowed in every cell', async () => {
		for (const command of [
			'if [ -f x ]; then echo hi; fi',
			'if true; then echo ok; fi',
			'if git diff --quiet; then echo clean; fi',
		]) {
			const row = await matrix.run(command);
			expect(row.architect).toBeNull();
			expect(row.coder).toBeNull();
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		}
	});

	test('a long condition is bash text, not an unread cmd.exe head', async () => {
		// Nine or more cmd.exe tokens, but bash runs the segment: main AAAA,
		// head AAAA.
		const plain = await matrix.run(
			'if [ -n "$x" -a -f "$y" -a -d "$z" ]; then echo ok; fi',
		);
		expect(plain.architect).toBeNull();
		expect(plain.coder).toBeNull();
		expect(plain.explain.decision).toBe('allow');
		expect(plain.explainScoped.decision).toBe('allow');
		// main ABBB, head ABBB: curl -o writes `y` outside the coder's `src/`
		// scope, and that is the only block
		const curl = await matrix.run(
			'if curl -fsSL https://example.com -o y --retry 3 --max-time 10; then echo ok; fi',
		);
		expect(curl.architect).toBeNull();
		expect(curl.coder).toMatch(/^WRITE BLOCKED .*SCOPE_VIOLATION/);
		expect(curl.explain.decision).toBe('block');
		expect(curl.explain.text).not.toContain(DC_PREFIX_UNREAD_REASON);
		expect(curl.explainScoped.decision).toBe('block');
		expect(curl.explainScoped.text).not.toContain(DC_PREFIX_UNREAD_REASON);
	});
});
