/**
 * PR #4160 round 2, Stage B mutation gaps: pins on the `if` / `for` / redirect
 * grammar that the gate-level files cannot reach.
 *
 * Every row of the gate-level files that starts with a lowercase `if` or
 * `for` is also refused by the bash side (`if` without `then` is a parse
 * error), and the harness accepts either refusal as BLOCKED. That hid every
 * mutation of the condition keywords, the comparison operators, the delimiter
 * set, the quoted-redirect reading and the `for` scan: dropping one only moves
 * a row from "read" to "unrecognised", and unrecognised is refused too. These
 * tests call the grammar directly, so a head read wrongly shows up as
 * `unrecognised` or as a wrong body.
 */
import { describe, expect, test } from 'bun:test';
import {
	dcCmdStatementPrefixAnalysis,
	dcCmdWriteAnalysisCommand,
} from '../../../../src/hooks/guardrails/cmd-delete-grammar';

const VERB = 'rd /s /q x';

function bodiesOf(command: string): string[] {
	return dcCmdStatementPrefixAnalysis(command).bodies.map(
		(entry) => entry.body,
	);
}

describe('every recognised `if` condition form yields exactly its body', () => {
	const CONDITIONS: ReadonlyArray<string> = [
		'if exist x ',
		'if errorlevel 1 ',
		'if defined v ',
		'if cmdextversion 2 ',
		'if not exist x ',
		'if not errorlevel 1 ',
		'if not defined v ',
		'if /i a==b ',
		'if /i not a==b ',
		'if a EQU b ',
		'if a NEQ b ',
		'if a LSS b ',
		'if a LEQ b ',
		'if a GTR b ',
		'if a GEQ b ',
		'if a neq b ',
		'if not a GEQ b ',
		'if /i not a LSS b ',
		// delimiters other than the blank, around operands and around `==`
		'if a,==,b ',
		'if a;==;b ',
		'if a , == ; b ',
		'if a,NEQ,b ',
		'if a;GEQ;b ',
		'if a ,NEQ; b ',
		'if ,exist, x, ',
		'if ;errorlevel; 1; ',
		'if not=exist=x ',
		'if /i;a==A ',
		'if "a b"=="a b" ',
		'if "a>b"=="a>b" ',
	];
	for (const condition of CONDITIONS) {
		test(`reads ${JSON.stringify(condition)}`, () => {
			const command = `${condition}${VERB}`;
			const analysis = dcCmdStatementPrefixAnalysis(command);
			expect(analysis.unrecognised).toBe(false);
			expect(analysis.chainBody).toBe(VERB);
			expect(bodiesOf(command)).toContain(VERB);
		});
	}

	test('the `;` delimiter is read when the splitter has not consumed it', () => {
		const analysis = dcCmdStatementPrefixAnalysis(`if exist x;${VERB}`);
		expect(analysis.unrecognised).toBe(false);
		expect(analysis.chainBody).toBe(VERB);
	});

	test('a head with no space after `if` still reads its condition', () => {
		for (const head of ['if,exist,x,', 'if=exist=x=', 'IF,EXIST,x,']) {
			const analysis = dcCmdStatementPrefixAnalysis(`${head}${VERB}`);
			expect(analysis.unrecognised).toBe(false);
			expect(analysis.chainBody).toBe(VERB);
		}
	});

	test('a condition with no operand or no operator is unrecognised', () => {
		for (const command of [
			'if exist',
			'if not',
			'if /i',
			'if not exist',
			'if a',
			'if a b',
		]) {
			expect(dcCmdStatementPrefixAnalysis(command).unrecognised).toBe(true);
		}
	});
});

describe('else branches', () => {
	test('the first else branch is a candidate body of its own', () => {
		const bodies = bodiesOf('if exist x echo a else rd /s /q v');
		expect(bodies).toContain('rd /s /q v');
		expect(bodies).toContain('echo a else rd /s /q v');
	});

	test('every later branch of a chain is a candidate too', () => {
		const bodies = bodiesOf('if exist x echo a else echo b else rd /s /q v');
		expect(bodies).toContain('echo b else rd /s /q v');
		expect(bodies).toContain('rd /s /q v');
	});

	test('the write peel keeps the then-branch and turns every else into `;`', () => {
		expect(
			dcCmdWriteAnalysisCommand('if exist x echo a else echo b else echo c'),
		).toBe('echo a; echo b; echo c');
	});
});

describe('quotes and redirects in the peeled text', () => {
	test('a `>` inside quotes does not count as a redirect the peel lost', () => {
		// The condition is dropped with its quoted `>`; counting that one as a
		// lost redirect handed the whole command back for no reason.
		expect(dcCmdWriteAnalysisCommand('if exist ">" echo hi')).toBe('echo hi');
		expect(dcCmdWriteAnalysisCommand('if "a>b"=="a>b" echo hi')).toBe(
			'echo hi',
		);
		expect(dcCmdWriteAnalysisCommand('if exist x echo ">" hi')).toBe(
			'echo ">" hi',
		);
	});

	test('an unquoted `>` in the condition keeps the original command', () => {
		const command = 'if exist x>../o echo a';
		expect(dcCmdWriteAnalysisCommand(command)).toBe(command);
	});

	test('a quote glues into the redirect target and the verb stays reachable', () => {
		const strict = dcCmdStatementPrefixAnalysis(`>a"b c" ${VERB}`);
		expect(strict.chainRedirects).toEqual(['>a"b c"']);
		expect(strict.chainBody).toBe(VERB);
		const behindIf = dcCmdStatementPrefixAnalysis(`if exist x >a"b c" ${VERB}`);
		expect(behindIf.chainRedirects).toEqual(['>a"b c"']);
		expect(behindIf.chainBody).toBe(VERB);
	});

	test('the `\\S+` reading of an unbalanced quote stays a candidate', () => {
		// `>a"b rd …`: cmd.exe may read the target as `a"b`, so the text after
		// it must still be offered as a body.
		expect(bodiesOf(`>a"b ${VERB}`)).toContain(VERB);
	});
});

describe('for heads', () => {
	test('only a `for /f` set that runs a command is read as one', () => {
		expect(bodiesOf("for /f %i in ('rd /s /q x') do echo %i")).toContain(VERB);
		expect(
			bodiesOf('for /f "usebackq" %i in (`rd /s /q x`) do echo %i'),
		).toContain(VERB);
		// Without /f the quoted set is a literal string, never run.
		const plain = dcCmdStatementPrefixAnalysis(
			"for %i in ('rd /s /q x') do echo %i",
		);
		expect(plain.writeOpaque).toBe(false);
		expect(plain.bodies.map((entry) => entry.body)).not.toContain(VERB);
		const plainBacktick = dcCmdStatementPrefixAnalysis(
			'for %i in (`rd /s /q x`) do echo %i',
		);
		expect(plainBacktick.writeOpaque).toBe(false);
		expect(plainBacktick.bodies.map((entry) => entry.body)).not.toContain(VERB);
	});

	test('a closed command set is a candidate without the text after it', () => {
		expect(bodiesOf("for /f %i in ('rd /s /q x') do echo %i")).toContain(VERB);
		expect(bodiesOf("for /f %i in ('rd /s /q x') do echo %i")).toContain(
			"rd /s /q x') do echo %i",
		);
	});

	test('a for /f head keeps the original for write analysis', () => {
		for (const command of [
			'for /f %i in (a) do echo %i',
			'for /f "tokens=1" %i in (a) do echo hi',
			"for /f %i in ('echo a') do echo %i",
		]) {
			expect(dcCmdStatementPrefixAnalysis(command).writeOpaque).toBe(true);
			expect(dcCmdWriteAnalysisCommand(command)).toBe(command);
		}
		expect(dcCmdWriteAnalysisCommand('for %i in (a) do echo %i')).toBe(
			'echo %i',
		);
	});

	test('an unread for head offers the text after each unquoted `do` word', () => {
		const bodies = bodiesOf(`FOR %i in a do echo x do ${VERB}`);
		expect(bodies).toEqual([
			`FOR %i in a do echo x do ${VERB}`,
			`echo x do ${VERB}`,
			VERB,
		]);
	});

	test('`do` inside a word or inside quotes is not a `do` word', () => {
		expect(bodiesOf(`FOR %i in a undo x do ${VERB}`)).toEqual([
			`FOR %i in a undo x do ${VERB}`,
			VERB,
		]);
		expect(bodiesOf(`FOR %i in a "do x" do ${VERB}`)).toEqual([
			`FOR %i in a "do x" do ${VERB}`,
			VERB,
		]);
	});

	test('quoted or embedded `do` words cannot crowd out the real body', () => {
		const quoted = `FOR %i in a ${'"do x" '.repeat(9)}do ${VERB}`;
		expect(bodiesOf(quoted)).toContain(VERB);
		const embedded = `FOR %i in a ${'undo x '.repeat(9)}do ${VERB}`;
		expect(bodiesOf(embedded)).toContain(VERB);
	});

	test('`do` is followed by any cmd delimiter, and `for` by one too', () => {
		for (const command of [
			`FOR %i in a do,${VERB}`,
			`FOR %i in a do=${VERB}`,
			`FOR %i in a do;${VERB}`,
			`FOR %i in a do (${VERB})`,
			`FOR,%i in a do ${VERB}`,
			`FOR;%i in a do ${VERB}`,
			`FOR=%i in a do ${VERB}`,
		]) {
			const analysis = dcCmdStatementPrefixAnalysis(command);
			expect(analysis.unrecognised).toBe(true);
			expect(analysis.bodies.map((entry) => entry.body)).toContain(
				command.includes('(') ? `(${VERB})` : VERB,
			);
		}
	});
});

describe('the candidate bound of an unrecognised head', () => {
	test('the eighth condition token still starts a candidate body', () => {
		expect(bodiesOf(`IF a b c d e f g ${VERB}`)).toContain(VERB);
	});

	test('a long unrecognised head yields a bounded candidate list', () => {
		// One whole-segment entry plus at most eight token starts: the work is
		// linear in the command, not in the product of its tokens.
		const long = `IF ${Array.from({ length: 60 }, (_, i) => `t${i}`).join(' ')} ${VERB}`;
		const analysis = dcCmdStatementPrefixAnalysis(long);
		expect(analysis.unrecognised).toBe(true);
		expect(analysis.bodies.length).toBeLessThanOrEqual(9);
		expect(analysis.bodies.length).toBeGreaterThanOrEqual(2);
		const longFor = `FOR %i in a ${'do x '.repeat(40)}`;
		expect(
			dcCmdStatementPrefixAnalysis(longFor).bodies.length,
		).toBeLessThanOrEqual(9);
	});
});

describe('an unread head anywhere keeps the whole write-analysis command', () => {
	test('a sibling segment is not peeled when another one is unrecognised', () => {
		const command = 'IF zzz 2 echo hi && @echo a';
		expect(dcCmdWriteAnalysisCommand(command)).toBe(command);
		const flipped = '@echo a && IF zzz 2 echo hi';
		expect(dcCmdWriteAnalysisCommand(flipped)).toBe(flipped);
	});

	test('a start /d head keeps the original command, glued or not', () => {
		for (const command of [
			'if exist x start /d..\\x echo a > o.md',
			'if exist x start /d ..\\x echo a > o.md',
			'if exist x start /dsrc echo a > o.md',
		]) {
			expect(dcCmdStatementPrefixAnalysis(command).writeOpaque).toBe(true);
			expect(dcCmdWriteAnalysisCommand(command)).toBe(command);
		}
	});
});
