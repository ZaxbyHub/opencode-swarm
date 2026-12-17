/**
 * PR #4160 round 2, addendum B: a statement-prefix peel must never drop a
 * write-bearing part of the command.
 *
 * - B1: the write peel used to pick the redirect-stripped candidate, so
 *   `if exist x >../outside.md echo a` was analysed as `echo a`.
 * - B2: it used to pick the else-branch, so the then-branch write in
 *   `if exist x cp a.md ../outside.md else echo b` was dropped.
 * - A `for /f` set runs a command, and `start /d` moves the working
 *   directory; neither survives in the peeled body, so those keep the
 *   original command.
 * - B3: an apostrophe in a bash comment opened a quote in the segment
 *   splitter and hid the next line.
 *
 * Every row was blocked at main (5c1492163) and allowed before this fix.
 * Each block row is judged in four cells: gate as architect, gate as a
 * coder scoped to `src/`, explain unscoped and explain `--scope src`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	dcCmdStatementPrefixAnalysis,
	dcCmdWriteAnalysisCommand,
} from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-write-peel-keeps-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKED = /^(?:WRITE )?BLOCKED:/;

const BLOCKS: ReadonlyArray<string> = [
	// B1: a leading redirect behind a prefix applies to the whole statement
	'if exist x >../outside.md echo a',
	'if exist x 2>../outside.md echo a',
	'for %i in (a) do >../outside.md echo a',
	'@>../outside.md echo a',
	'@if exist x >../outside.md echo a',
	'start /b >../outside.md echo a',
	// a redirect inside the condition (cmd.exe applies it to the statement)
	'if exist x>../outside.md echo a',
	// B1 with the cmd.exe backslash separator (Stage B F-C)
	'if exist x>..\\outside.md echo a',
	// B1 with an absolute forward-slash path
	'if exist x >/tmp/outside.md echo a',
	'@>/tmp/outside.md echo a',
	// B2: the then-branch stays with the else-branch
	'if exist x cp a.md ../outside.md else echo b',
	'if exist x (echo a > ../outside.md) else echo b',
	'if exist x (cp a.md ../outside.md) else (echo b)',
	// every later branch of an else chain is read too
	'if exist x echo a else echo b else rd /s /q ..\\outside-x',
	'if exist x echo a else echo b else cp a.md ../outside.md',
	// a `for /f` set runs a command
	"for /f %i in ('cp a ../outside.md') do echo %i",
	"for /f %i in ('rd /s /q ..\\outside-x') do echo %i",
	"for /f %i in ('copy a ..\\o') do echo %i",
	'for /f "tokens=1" %i in (\'rm -rf ../outside-x\') do echo %i',
	// `start /d` moves the directory the write resolves against
	'if exist x start /d ..\\x echo a > o.md',
	// B3: an apostrophe in a comment does not open a quote
	'echo "$(echo x # \'\nrm -rf ../outside-x)"',
	"echo a # it's\nrm -rf ../outside-x",
];

describe('a peel never drops a write-bearing part (addendum B)', () => {
	for (const command of BLOCKS) {
		test(`blocks in every cell: ${JSON.stringify(command)}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(BLOCKED);
			expect(row.coder).toMatch(BLOCKED);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}
});

describe('the write peel keeps redirects and both branches', () => {
	test('a stripped leading redirect is put back in front of the body', () => {
		expect(dcCmdWriteAnalysisCommand('if exist x >../o echo a')).toBe(
			'>../o echo a',
		);
		expect(dcCmdWriteAnalysisCommand('@>../o echo a')).toBe('>../o echo a');
		expect(dcCmdWriteAnalysisCommand('for %i in (a) do 2>../o echo a')).toBe(
			'2>../o echo a',
		);
	});

	test('the then-branch and the else-branch are both analysed', () => {
		expect(dcCmdWriteAnalysisCommand('if exist x cp a ../o else echo b')).toBe(
			'cp a ../o; echo b',
		);
		expect(
			dcCmdWriteAnalysisCommand('if exist x echo a else echo b else cp a ../o'),
		).toBe('echo a; echo b; cp a ../o');
	});

	test('heads the peeled text cannot carry keep the original command', () => {
		for (const command of [
			'if exist x>../o echo a',
			"for /f %i in ('echo a') do echo %i",
			'if exist x start /d .. echo a > o',
			'start /dsrc echo a > o',
		]) {
			expect(dcCmdWriteAnalysisCommand(command)).toBe(command);
		}
	});
});

describe('the destructive rules read the command a for /f set runs', () => {
	test('the set command is a candidate body', () => {
		const bodies = dcCmdStatementPrefixAnalysis(
			"for /f %i in ('rd /s /q ..\\outside-x') do echo %i",
		).bodies.map((entry) => entry.body);
		expect(bodies).toContain('rd /s /q ..\\outside-x');
	});

	test('the refusal names the delete, not only the parse failure', async () => {
		// Without the set read, the row is still refused, but only by the write
		// parse check; explain must name the recursive delete.
		const row = await matrix.run(
			"for /f %i in ('rd /s /q ..\\outside-x') do echo %i",
		);
		expect(row.explain.text).toMatch(/Recursive delete/);
		expect(row.explainScoped.text).toMatch(/Recursive delete/);
	});
});

describe('a backslash B1 target gets the bare redirect verdict (Stage B F-C)', () => {
	// Under the bash tool, `>..\\outside.md` writes `..outside.md` in the
	// working directory (bash drops the backslash), so the bare form is
	// allowed for the architect and refused for the scoped coder. A peeled
	// prefix gives exactly that verdict. At main the prefixed rows were
	// refused in every cell on the parse failure (`@` and `start /b` rows:
	// the bare verdict at main too).
	const bare = '>..\\outside.md echo a';
	for (const prefixed of [
		'if exist x >..\\outside.md echo a',
		'if exist x 2>..\\outside.md echo a',
		'for %i in (a) do >..\\outside.md echo a',
		'@>..\\outside.md echo a',
		'@if exist x >..\\outside.md echo a',
		'start /b >..\\outside.md echo a',
	]) {
		test(`${prefixed} matches ${bare}`, async () => {
			const bareRow = await matrix.run(bare);
			// the scope check names `..outside.md`: the bash reading
			expect(bareRow.coder).toMatch(/SCOPE_VIOLATION: .*\.\.outside\.md/);
			const row = await matrix.run(prefixed);
			expect(row.architect).toBe(bareRow.architect);
			expect(row.coder).toBe(bareRow.coder);
			expect(row.explain.decision).toBe(bareRow.explain.decision);
			expect(row.explainScoped.decision).toBe('block');
		});
	}
});

describe('in-workspace writes behind a prefix keep the bare verdict', () => {
	const pairs: ReadonlyArray<[string, string]> = [
		['if exist x >src/in.md echo a', '>src/in.md echo a'],
		['for %i in (a) do >src/in.md echo a', '>src/in.md echo a'],
		['@>src/in.md echo a', '>src/in.md echo a'],
		['if exist x cp a.md src/b.md else echo b', 'cp a.md src/b.md'],
		['if exist x (echo a > src/in.md) else echo b', '(echo a > src/in.md)'],
	];
	for (const [prefixed, bare] of pairs) {
		test(`${prefixed} matches ${bare}`, async () => {
			const bareRow = await matrix.run(bare);
			expect(bareRow.coder).toBeNull();
			const row = await matrix.run(prefixed);
			expect(row.architect).toBe(bareRow.architect);
			expect(row.coder).toBe(bareRow.coder);
			expect(row.explainScoped.decision).toBe(bareRow.explainScoped.decision);
		});
	}
});
