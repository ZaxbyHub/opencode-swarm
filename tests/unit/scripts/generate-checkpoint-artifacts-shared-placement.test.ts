import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import {
	DATA,
	type Fixture,
	fixture,
	head,
	lib,
	RED,
	type Result,
	removeFixtures,
	S,
	T,
	target,
} from '../../helpers/shared-placement-fixture';

/**
 * One placement decision for the freeze gate and the generated replay (#4156
 * AC1): a frozen path is copied onto the base tree only when it is absent at the
 * base or declared in repro/checkpoint.copies. Both real scripts run end to end.
 * The re-gate and load-failure cases are in
 * generate-checkpoint-artifacts-regate.test.ts.
 */
// vacuous-ok: source text of a fixture test that must pass, not an assertion of this file
const GREEN = `${head}test('t', () => {\n\texpect(1).toBe(1);\n});\n`;
const OTHER_RED = `${head}test('t', () => {\n\texpect(1, 'OLD-DEFECT').toBe(2);\n});\n`;
const DATA_RED = target(
	"import { readFileSync } from 'node:fs';\n",
	`readFileSync('${DATA}', 'utf8').trim()`,
);

afterEach(removeFixtures);

function expectDeclarationRefusal(gate: Result) {
	expect(
		gate.code,
		`gate must refuse an undeclared changed base test; output:\n${gate.output}`,
	).not.toBe(0);
	const line = gate.output
		.split('\n')
		.find((l) => l.startsWith('generate-checkpoint-artifacts:'));
	expect(line, gate.output).toContain(T);
	expect(line, gate.output).toContain('checkpoint.copies');
	expect(line, gate.output).toMatch(/\bC1\b/);
}

function expectReplayRed(f: Fixture, gate: Result, copied: string[]) {
	expect(gate.code, `gate must accept; output:\n${gate.output}`).toBe(0);
	expect(f.copied()).toEqual(copied);
	const replay = f.replay();
	expect(replay.code, `replay must pass; output:\n${replay.output}`).toBe(0);
	expect(f.baseLog()).toMatch(/^error: TARGET-DEFECT/m);
}

for (const [name, baseTest] of [
	['S1: green at base', GREEN],
	['S5: red at base for another reason', OTHER_RED],
] as const) {
	test(`${name}, undeclared changed test is refused and nothing is published`, () => {
		const f = fixture({ [T]: baseTest });
		f.write(T, RED);
		expectDeclarationRefusal(f.checkpoint([T]));
		expect(fs.existsSync(f.manifest)).toBe(false);
		expect(fs.existsSync(f.driver)).toBe(false);
	}, 90_000);
}

test('S4b: removing the declaration refuses the next checkpoint and keeps the manifest', () => {
	const f = fixture({ [T]: GREEN });
	f.write(T, RED);
	f.declare(T);
	const first = f.checkpoint([T]);
	expect(first.code, first.output).toBe(0);
	const before = fs.readFileSync(f.manifest);

	f.undeclare();
	const second = f.checkpoint(['.gitignore'], {
		id: 'C2',
		cls: 'PRESERVING',
		argv: 'echo kept',
		expected: 'kept',
	});
	expectDeclarationRefusal(second);
	expect(fs.readFileSync(f.manifest).equals(before)).toBe(true);
}, 90_000);

test('S3: an undeclared fixed product file keeps base bytes in gate and replay', () => {
	const f = fixture();
	f.write(T, RED);
	f.write(S, lib('fixed'));
	expectReplayRed(f, f.checkpoint([T, S]), [T]);
}, 90_000);

test('S3 declared: a declared fixed product file makes the probe pass and is refused', () => {
	const f = fixture();
	f.write(T, RED);
	f.write(S, lib('fixed'));
	f.declare(S);
	const gate = f.checkpoint([T, S]);
	expect(gate.code, gate.output).not.toBe(0);
	expect(gate.output).toContain('produced no failure to compare');
	expect(fs.existsSync(f.manifest)).toBe(false);
}, 90_000);

test('control: a head-only test is copied and replays RED for the frozen reason', () => {
	const f = fixture();
	f.write(T, RED);
	expectReplayRed(f, f.checkpoint([T]), [T]);
}, 90_000);

test('control: a declared base-present test is copied and replays RED', () => {
	const f = fixture({ [T]: GREEN });
	f.write(T, RED);
	f.declare(T);
	expectReplayRed(f, f.checkpoint([T]), [T]);
}, 90_000);

test('control: a base-present test with equal bytes needs no declaration', () => {
	const f = fixture({ [T]: RED });
	expectReplayRed(f, f.checkpoint([T]), []);
}, 90_000);

test('an undeclared base-present data file keeps base bytes in gate and replay', () => {
	// The frozen data would turn the probe green, so a gate that places it
	// disagrees with the replay, which keeps the base data.
	const f = fixture({ [DATA]: 'broken\n' });
	f.write(T, DATA_RED);
	f.write(DATA, 'fixed\n');
	expectReplayRed(f, f.checkpoint([T, DATA]), [T]);
	expect(f.baseLog()).toContain('Received: "broken"');
}, 90_000);
