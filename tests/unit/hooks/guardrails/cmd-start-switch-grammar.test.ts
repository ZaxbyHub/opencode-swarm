/**
 * PR #4160 F-2: the `start` peel accepts the full start switch grammar —
 * any switch word in any order and number, before or after the quoted title,
 * case-insensitive, with `/`, the Git Bash `//` and the `-` spelling; `/d`,
 * `/affinity`, `/node` and `/machine` consume an argument. An unknown switch
 * used to stop the skip, leaving `start /realtime cmd /c "rd /s ../x"`
 * unpeeled and ALLOWED. `start /d DIR` (and the glued `/dDIR`) moves the
 * payload's working directory.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { dcCmdStatementPrefixPeel } from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-start-switch-');

/** The bodies a cmd.exe statement prefix peel exposes. */
const prefixBodies = (segment: string): string[] =>
	dcCmdStatementPrefixPeel(segment).map((entry) => entry.body);

afterAll(() => {
	matrix.dispose();
});

const SWITCHES: ReadonlyArray<string> = [
	'/realtime',
	'/normal',
	'/low',
	'/high',
	'/abovenormal',
	'/belownormal',
	'/i',
	'/shared',
	'/separate',
	'/min',
	'/max',
	'/affinity 1',
	'/node 0',
	'/machine x',
	'/REALTIME',
	'//realtime',
	'-realtime',
	'/b /realtime',
	'/node 0 /affinity 3',
];

describe('every start switch reaches the cmd /c payload at the gate', () => {
	for (const switches of SWITCHES) {
		const command = `start ${switches} cmd /c "rd /s ../outside-x"`;
		test(`blocks in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.coder).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}

	for (const command of [
		'start /i cmd /c mklink /J lnk ../x',
		'start /b /realtime cmd /c "mklink /J lnk ../x"',
		'start /realtime rd /s ../outside-x',
		'start "t" /node 0 /realtime cmd //c "rd /s ../outside-x"',
	]) {
		test(`blocks in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.coder).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}

	for (const command of [
		'start "t" /wait node a.js',
		'start /d C:\\proj node x.js',
		'start /realtime /b node a.js',
	]) {
		test(`stays allowed at the gate: ${command}`, async () => {
			expect(await matrix.gate(command, 'architect')).toBeNull();
			expect(await matrix.gate(command, 'coder')).toBeNull();
		});
	}
});

describe('the start peel grammar (direct)', () => {
	test('skips argument switches with their argument', () => {
		expect(prefixBodies('start /affinity 3 /node 0 rd /s x')).toContain(
			'rd /s x',
		);
		expect(prefixBodies('start /machine srv rd /s x')).toContain('rd /s x');
	});

	test('accepts the title after switches and switches after the title', () => {
		expect(prefixBodies('start /min "t" /realtime rd /s x')).toContain(
			'rd /s x',
		);
	});

	test('marks a body reached through start /d as moved', () => {
		const peeled = dcCmdStatementPrefixPeel('start /d ..\\x rd /s /q build');
		expect(peeled).toContainEqual({ body: 'rd /s /q build', chdir: true });
		const glued = dcCmdStatementPrefixPeel('start /dC:\\x rd /s /q build');
		expect(glued).toContainEqual({ body: 'rd /s /q build', chdir: true });
		const plain = dcCmdStatementPrefixPeel('start /b rd /s /q build');
		expect(plain).toContainEqual({ body: 'rd /s /q build', chdir: false });
	});

	test('a whole @ run is one peel step', () => {
		const bodies = prefixBodies(`${'@'.repeat(30)}rd /s x`);
		expect(bodies).toContain('rd /s x');
	});
});
