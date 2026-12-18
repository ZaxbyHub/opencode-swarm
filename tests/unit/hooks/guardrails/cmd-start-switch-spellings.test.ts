/**
 * PR #4160 F-2 / F-8-new mutation follow-up: the `start` peel accepts the
 * Git Bash `//` and the `-` spelling for the argument-taking switches and
 * the glued `/dDIR` form, and only the directory switch moves the cwd.
 *
 * Mutants killed here: dropping `//` or `-` from START_ARG_SWITCH or
 * START_GLUED_DIR_SWITCH (the payload stayed unpeeled and was ALLOWED), and
 * marking every argument switch (`/node`, `/affinity`, `/machine`) as a
 * directory change (an in-workspace delete became "working directory is
 * uncertain").
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { dcCmdStatementPrefixPeel } from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-start-spellings-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKED = /^(?:WRITE )?BLOCKED:/;
const UNCERTAIN = /working directory is uncertain/i;

describe('argument switches in every spelling reach the payload', () => {
	for (const command of [
		'start //affinity 3 rd /s /q ../outside-x',
		'start -affinity 3 cmd /c "rd /s ../outside-x"',
		'start //node 0 rd /s /q ../outside-x',
		'start -machine x rd /s /q ../outside-x',
	]) {
		test(`blocks in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(BLOCKED);
			expect(row.coder).toMatch(BLOCKED);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}
});

describe('every spelling of the directory switch moves the cwd', () => {
	for (const command of [
		'start //d C:\\p rd /s /q build',
		'start -d C:\\p rd /s /q build',
		'start //dC:\\p rd /s /q build',
		'start -dC:\\p rd /s /q build',
		'start /dC:\\p rd /s /q build',
	]) {
		test(`the target is uncertain in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(UNCERTAIN);
			expect(row.coder).toMatch(UNCERTAIN);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}

	test('the peel marks the body as moved for each spelling', () => {
		for (const head of [
			'start //d C:\\p',
			'start -d C:\\p',
			'start //dC:\\p',
			'start -dC:\\p',
			'start /D C:\\p',
		]) {
			expect(dcCmdStatementPrefixPeel(`${head} rd /s /q build`)).toContainEqual(
				{ body: 'rd /s /q build', chdir: true },
			);
		}
	});
});

describe('the other argument switches keep the caller cwd', () => {
	for (const command of [
		'start /node 0 rd /s /q build',
		'start /affinity 3 rd /s /q build',
		'start /machine x rd /s /q build',
		'start //affinity 3 rd /s /q build',
		'start /node 0 /affinity 3 rd /s /q build',
	]) {
		test(`an in-workspace delete stays allowed: ${command}`, async () => {
			expect(await matrix.gate(command, 'architect')).toBeNull();
			expect(await matrix.gate(command, 'coder')).toBeNull();
			expect((await matrix.explain(command, true)).decision).toBe('allow');
		});
	}

	test('the peel does not mark the body as moved', () => {
		for (const head of [
			'start /node 0',
			'start /affinity 3',
			'start /machine x',
			'start //affinity 3',
			'start /node 0 /affinity 3',
		]) {
			const peeled = dcCmdStatementPrefixPeel(`${head} rd /s /q build`);
			expect(peeled).toContainEqual({ body: 'rd /s /q build', chdir: false });
			expect(peeled).not.toContainEqual({
				body: 'rd /s /q build',
				chdir: true,
			});
		}
	});
});
