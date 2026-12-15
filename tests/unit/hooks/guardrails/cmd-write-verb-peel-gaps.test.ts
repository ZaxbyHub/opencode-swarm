/**
 * PR #4160 F-3 / W-01 mutation follow-up: branches of dcCmdWriteAnalysisCommand,
 * cmdCommandPositionVerbs and the gate/explain executor authority that no
 * sibling row discriminated. Each row fails under the named mutant.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { dcCmdWriteAnalysisCommand } from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-write-verb-peel-gaps-');

afterAll(() => {
	matrix.dispose();
});

const PARSE_REFUSAL = /bash write detection failed to parse command/;

async function expectRefusedEverywhere(command: string): Promise<void> {
	expect(await matrix.gate(command, 'architect')).toMatch(PARSE_REFUSAL);
	expect(await matrix.gate(command, 'coder')).toMatch(PARSE_REFUSAL);
	expect((await matrix.explain(command, false)).decision).toBe('block');
	expect((await matrix.explain(command, true)).decision).toBe('block');
}

describe('unmodeled cmd verbs missing from the sibling rows keep the refusal', () => {
	// Mutant: drop the verb from CMD_UNMODELED_WRITE_VERBS.
	for (const verb of [
		'erase a ..\\o',
		'deltree a ..\\o',
		'rmdir ..\\o',
		'sort /o ..\\o a',
		'move a ..\\o',
		'xcopy a ..\\o',
	]) {
		test(`refused behind a prefix: if exist x ${verb}`, async () => {
			await expectRefusedEverywhere(`if exist x ${verb}`);
		});
	}
	test('a piped sort is refused (the `/o` switch writes a file)', async () => {
		await expectRefusedEverywhere('if exist x echo hi | sort /o ..\\o');
	});
});

describe('the command-position scan reads every cmd.exe spelling of a verb', () => {
	// The verb sits behind a single `&` (cmd's separator, which the segment
	// splitter does not cut) so only cmdCommandPositionVerbs can see it.
	for (const command of [
		'if exist x echo a & robocopy . ..\\o', // baseline spelling
		'if exist x echo a & @robocopy . ..\\o', // drop the `@` run strip
		'if exist x echo a & robocopy.exe . ..\\o', // drop the extension strip
		'if exist x echo a & ROBOCOPY . ..\\o', // drop the lower-casing
		'if exist x echo a & C:\\Windows\\System32\\robocopy . ..\\o', // dir strip
		'if exist x echo a & .\\robocopy . ..\\o', // dir strip
		'if exist x echo a & copy,a ..\\o', // `,` ends the verb token
		'if exist x echo a & copy=a ..\\o', // `=` ends the verb token
		'if exist x robocopy.exe . ..\\o',
		'if exist x ROBOCOPY . ..\\o',
		'if exist x C:\\Windows\\System32\\robocopy.exe . ..\\o',
		'if exist x copy,a ..\\o',
		// drop `(` / `&` from the piece separators
		'if exist x echo hi && (copy a ..\\o)',
		'if exist x (echo hi)&copy a ..\\o',
		'for %i in (a) do (echo a & robocopy . ..\\o)',
	]) {
		test(`refused: ${command}`, async () => {
			await expectRefusedEverywhere(command);
		});
	}

	test('a quoted separator does not split the piece (FP guard)', async () => {
		// Mutant: drop the quote toggle. `echo "a & robocopy b"` then reads a
		// `robocopy` command position and the harmless echo is refused.
		for (const command of [
			'if exist x echo "a & robocopy b"',
			'if exist x echo "a | sort b"',
		]) {
			expect(await matrix.gate(command, 'architect')).toBeNull();
			expect(await matrix.gate(command, 'coder')).toBeNull();
			expect((await matrix.explain(command, true)).decision).toBe('allow');
			expect(dcCmdWriteAnalysisCommand(command)).not.toBe(command);
		}
	});
});

describe('the peel reaches a write verb through every nesting order', () => {
	for (const command of [
		// W10: a `cmd /c` head handed down by the peel is stripped before the
		// next round, otherwise the `if` behind it is never peeled again
		'if exist x cmd /c if exist y rename a ..\\o',
		'for %i in (a) do cmd /c if exist y mkdir ..\\o',
	]) {
		test(`refused: ${command}`, async () => {
			await expectRefusedEverywhere(command);
		});
	}

	test('the chain body wins: start /b + powershell -c', async () => {
		// Mutant: take the FIRST candidate body. `start /b powershell …`
		// enumerates `/b powershell …` first, which never declared PowerShell.
		for (const command of [
			'start /b powershell -c "cp a.md ../outside.md"',
			'@powershell -c "cp a.md ../outside.md"',
		]) {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/^WRITE BLOCKED:/);
			expect(row.coder).toMatch(/^WRITE BLOCKED:/);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		}
	});
});

describe('a peeled wrapper declaration keeps the Windows reading authoritative', () => {
	// `echo a > src\OUT.txt` inside `powershell -c`: PowerShell writes
	// src\OUT.txt (in scope); POSIX would write the file `srcOUT.txt` at the
	// workspace root (out of the coder's scope). The explicit wrapper declares
	// the executor, and the bare form is the oracle for the verdict. Mutant:
	// ignore the peeled declaration in the gate (coder refused) or in explain
	// (scoped explain refuses while the gate allows).
	const bare = 'powershell -c "echo a > src\\OUT.txt"';
	for (const command of [
		'for %i in (a) do powershell -c "echo a > src\\OUT.txt"',
		'if exist f powershell -c "echo a > src\\OUT.txt"',
	]) {
		test(`${command} matches the bare form in every cell`, async () => {
			const bareRow = await matrix.run(bare);
			expect(bareRow.coder).toBeNull();
			expect(bareRow.explainScoped.decision).toBe('allow');
			const row = await matrix.run(command);
			expect(row.architect).toBe(bareRow.architect);
			expect(row.coder).toBe(bareRow.coder);
			expect(row.explain.decision).toBe(bareRow.explain.decision);
			expect(row.explainScoped.decision).toBe(bareRow.explainScoped.decision);
		});
	}
});

describe('dcCmdWriteAnalysisCommand (direct, bounds and identity)', () => {
	test('past the peel round bound the ORIGINAL text is returned', () => {
		// 600 prefixes is more than 64 rounds x 8 steps can peel. The result
		// must be the untouched command (so the caller's parse gate judges it),
		// not a partially peeled prefix-led string.
		const command = `${'if exist a '.repeat(600)}echo ok`;
		expect(dcCmdWriteAnalysisCommand(command)).toBe(command);
	});

	test('a command with no prefix-led segment is returned byte for byte', () => {
		// Mutant: drop the early return. The segments were re-joined with
		// newlines, so a compound command changed shape.
		for (const command of [
			'echo a && copy b ..\\o',
			'echo a | echo b',
			'echo a; echo b',
			'cp a.md b.md && echo ok',
		]) {
			expect(dcCmdWriteAnalysisCommand(command)).toBe(command);
		}
	});
});
