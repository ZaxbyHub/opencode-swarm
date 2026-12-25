import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import {
	DATA,
	type Fixture,
	fixture,
	head,
	RED,
	type Result,
	removeFixtures,
	T,
} from '../../helpers/shared-placement-fixture';

/**
 * When the freeze gate runs again for a row the published manifest already froze
 * (#4156 AC1): a declaration change that moves a base-differing file between
 * frozen and base bytes (P1, P2), or no published driver line to compare with.
 * Unchanged placement does not run it. A helper that cannot satisfy an import at
 * its base bytes is a load failure, not a RED (P3).
 */
// A premise that reads data, then a target. The title-only oracle is satisfied
// by either failure, so only the data the gate places decides the verdict.
const PREMISE_RED = `${head}import { readFileSync } from 'node:fs';\nimport { get } from '../src/lib';\ntest('t', () => {\n\texpect(readFileSync('${DATA}', 'utf8').trim(), 'PREMISE').toBe('ok');\n\texpect(get(), 'TARGET-DEFECT').toBe('fixed');\n});\n`;
const TITLE_ONLY = '\\(fail\\) t';
const HELPER = 'tests/helper.ts';
const OLD_HELPER = 'export const other = 1;\n';
const NEW_HELPER = `${OLD_HELPER}export const make = () => 'broken';\n`;
const HELPER_RED = `${head}import { make } from './helper';\ntest('t', () => {\n\texpect(make(), 'TARGET-DEFECT').toBe('fixed');\n});\n`;

afterEach(removeFixtures);

function expectReplayRed(f: Fixture, gate: Result, copied: string[]) {
	expect(gate.code, `gate must accept; output:\n${gate.output}`).toBe(0);
	expect(f.copied()).toEqual(copied);
	const replay = f.replay();
	expect(replay.code, `replay must pass; output:\n${replay.output}`).toBe(0);
	expect(f.baseLog()).toMatch(/^error: TARGET-DEFECT/m);
}

function expectPremiseRefusal(gate: Result) {
	expect(
		gate.code,
		`gate must run again and refuse C1; output:\n${gate.output}`,
	).not.toBe(0);
	const line = gate.output
		.split('\n')
		.find((l) => l.startsWith('generate-checkpoint-artifacts:'));
	expect(line, gate.output).toMatch(/\bC1\b/);
	expect(line, gate.output).toContain('satisfied by a premise failure');
}

for (const { name, baseData, frozenData, before, after } of [
	{
		name: 'P1: declaring a data file after the freeze',
		baseData: 'ok\n',
		frozenData: 'bad\n',
		before: [],
		after: [DATA],
	},
	{
		name: 'P2: undeclaring a data file after the freeze',
		baseData: 'bad\n',
		frozenData: 'ok\n',
		before: [DATA],
		after: [],
	},
]) {
	test(`${name} gates the unchanged row again and publishes nothing`, () => {
		const f = fixture({ [DATA]: baseData });
		f.write(T, PREMISE_RED);
		f.write(DATA, frozenData);
		if (before.length) f.declare(...before);
		const first = f.checkpoint([T, DATA], { expected: TITLE_ONLY });
		expect(first.code, first.output).toBe(0);
		const published = f.published();

		if (after.length) f.declare(...after);
		else f.undeclare();
		expectPremiseRefusal(f.appendCheck());
		expect(f.published()).toEqual(published);
	}, 90_000);
}

test('P3: an undeclared helper lacking a new export is refused as a load failure', () => {
	const f = fixture({ [HELPER]: OLD_HELPER });
	f.write(T, HELPER_RED);
	f.write(HELPER, NEW_HELPER);
	const gate = f.checkpoint([T, HELPER]);
	expect(
		gate.code,
		`gate must refuse a test that cannot load; output:\n${gate.output}`,
	).not.toBe(0);
	expect(gate.output).toContain('failed to load in the base environment');
	expect(f.absent()).toHaveLength(2);
}, 90_000);

test('P3 declared: the declared helper is accepted and replays RED', () => {
	const f = fixture({ [HELPER]: OLD_HELPER });
	f.write(T, HELPER_RED);
	f.write(HELPER, NEW_HELPER);
	f.declare(HELPER);
	expectReplayRed(f, f.checkpoint([T, HELPER]), [T, HELPER]);
}, 90_000);

test('control: unchanged placement appends a check without running the gate again', () => {
	const extra = 'tests/extra.txt';
	const f = fixture({ [DATA]: 'old\n', [extra]: 'old\n' });
	// The frozen test logs each time it runs, and only the gate runs it here.
	const log = f.externalPath('probe-runs.log');
	f.write(
		T,
		`${RED}(await import('node:fs')).appendFileSync(${JSON.stringify(log)}, 'run\\n');\n`,
	);
	f.write(DATA, 'new\n');
	f.write(extra, 'new\n');
	f.declare(extra);
	const first = f.checkpoint([T, DATA, extra]);
	expect(first.code, first.output).toBe(0);
	expect(f.copied()).toEqual([T, extra]);
	const runs = fs.readFileSync(log, 'utf8');
	expect(runs).toContain('run');

	const second = f.appendCheck();
	expect(second.code, second.output).toBe(0);
	expect(fs.readFileSync(log, 'utf8')).toBe(runs);
}, 90_000);

test('a missing published driver gates the unchanged row again and accepts it', () => {
	const f = fixture({ [DATA]: 'old\n' });
	// The frozen test logs each time it runs, and only the gate runs it here.
	const log = f.externalPath('probe-runs.log');
	f.write(
		T,
		`${RED}(await import('node:fs')).appendFileSync(${JSON.stringify(log)}, 'run\\n');\n`,
	);
	f.write(DATA, 'new\n');
	const first = f.checkpoint([T, DATA]);
	expect(first.code, first.output).toBe(0);
	const runs = fs.readFileSync(log, 'utf8');
	expect(runs).toContain('run');

	fs.rmSync(f.driver);
	const second = f.appendCheck();
	expect(second.code, second.output).toBe(0);
	expect(fs.readFileSync(log, 'utf8').length).toBeGreaterThan(runs.length);
}, 90_000);
