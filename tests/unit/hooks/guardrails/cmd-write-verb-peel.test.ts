/**
 * PR #4160 F-3 / W-01: a body peeled from a cmd.exe statement prefix is
 * analysed like the bare body, and the peel never turns base's incidental
 * fail-closed into an allow.
 *
 * - `for … do powershell -c "Copy-Item a.md ../outside.md"`: the peeled
 *   `powershell -c` declares its own executor, exactly like the bare form
 *   (the authority used to be judged on the unpeeled text only).
 * - cmd write verbs the POSIX detector does not model (rename, mkdir,
 *   robocopy, attrib, …): bare they parse cleanly and are allowed (a
 *   pre-existing gap, NOT changed here); behind `if`/`for` base refused them
 *   on a parse failure, and the write analysis now hands such a command back
 *   unpeeled so that refusal is kept.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { dcCmdWriteAnalysisCommand } from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-write-verb-peel-');

afterAll(() => {
	matrix.dispose();
});

const PARSE_REFUSAL = /bash write detection failed to parse command/;

describe('a peeled powershell -c body keeps its declared executor', () => {
	for (const command of [
		'for %i in (a) do powershell -c "Copy-Item a.md ../outside.md"',
		'if exist f powershell -c "Copy-Item a.md ../outside.md"',
		'powershell -c "Copy-Item a.md ../outside.md"',
	]) {
		test(`blocks in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.coder).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}
});

const UNMODELED: ReadonlyArray<string> = [
	'rename a.md ..\\o',
	'ren a.md ..\\o',
	'mkdir ..\\o',
	'md ..\\o',
	'robocopy . ..\\o',
	'replace a ..\\o',
	'attrib +h ..\\o',
	'expand a.cab ..\\o',
	'makecab a ..\\o',
	'mklink /H ..\\o a',
	'call copy a ..\\o',
	'echo hi && copy a ..\\o',
	'set X=1 & copy a ..\\o',
	'copy a ..\\o',
	'del ..\\o',
];

describe('a prefixed unmodeled cmd write verb keeps the parse refusal', () => {
	for (const verb of UNMODELED) {
		for (const prefix of ['if exist x ', 'for %i in (a) do ']) {
			const command = `${prefix}${verb}`;
			test(`the scoped coder is refused: ${command}`, async () => {
				expect(await matrix.gate(command, 'coder')).toMatch(PARSE_REFUSAL);
				expect((await matrix.explain(command, true)).decision).toBe('block');
			});
		}
	}

	test('the bare unprefixed forms are not newly blocked', async () => {
		for (const command of [
			'rename a.md ..\\o',
			'mkdir ..\\o',
			'robocopy . ..\\o',
		]) {
			expect(await matrix.gate(command, 'coder')).toBeNull();
		}
	});
});

describe('dcCmdWriteAnalysisCommand (direct)', () => {
	test('hands back the original command for an unmodeled verb', () => {
		for (const command of [
			'if exist x robocopy . ..\\o',
			'if exist x echo hi && copy a ..\\o',
			'for %i in (a) do set X=1 & copy a ..\\o',
			`${'if exist a '.repeat(12)}rename a ..\\o`,
		]) {
			expect(dcCmdWriteAnalysisCommand(command)).toBe(command);
		}
	});

	test('peels to the fixed point past eight prefix steps', () => {
		expect(
			dcCmdWriteAnalysisCommand(`${'if exist a '.repeat(12)}echo ok`),
		).toBe('echo ok');
		expect(dcCmdWriteAnalysisCommand('for %i in (a) do echo %i')).toBe(
			'echo %i',
		);
	});

	test('leaves an unprefixed command untouched', () => {
		expect(dcCmdWriteAnalysisCommand('copy a ..\\o')).toBe('copy a ..\\o');
	});
});
