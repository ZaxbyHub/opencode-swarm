/**
 * `cost-yield-ledger.sh` (issue #4156): the aggregate line when rows with an
 * unknown cost are left out of the pool and no figure can be printed.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/swarm-pr-review/scripts/cost-yield-ledger.sh',
);
const HEADER =
	'id\telapsed_min\ttool_uses\trequests\tinput_tokens\tcache_read_input_tokens\tcache_creation_input_tokens\toutput_tokens\tactionable_findings';
const UNKNOWN =
	'per-finding cost: n/a (every actionable finding is in a row with unknown cost)';
const NONE = 'per-finding cost: n/a (zero actionable findings)';

const dir = canonicalMkdtemp('p4156-ledger-excluded-');
afterAll(() => {
	fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** The aggregate line the ledger prints for `rows`. */
function aggregate(rows: string[]): string | undefined {
	const input = path.join(dir, 'lanes.tsv');
	fs.writeFileSync(input, [HEADER, ...rows].join('\n') + '\n');
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, input),
		cwd: dir,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	if (p.exitCode !== 0) throw new Error(p.stderr.toString());
	return p.stdout
		.toString()
		.split(/\r?\n/)
		.find((line) => line.startsWith('per-finding cost:'));
}

describe('the aggregate line with no pooled finding', () => {
	test('every row has findings and an unknown cost', () => {
		expect(aggregate(['lane-a\t10\t5\t2\t\t\t\t\t4'])).toBe(UNKNOWN);
	}, 30_000);

	test('the only findings are in the unknown-cost row', () => {
		expect(
			aggregate([
				'lane-a\t10\t5\t2\t1000\t0\t0\t100\t0',
				'lane-b\t10\t5\t2\t\t\t\t\t3',
			]),
		).toBe(UNKNOWN);
	}, 30_000);

	test('the excluded row has no findings either', () => {
		expect(aggregate(['lane-a\t10\t5\t2\t\t\t\t\t0'])).toBe(NONE);
	}, 30_000);
});

describe('the aggregate line with pooled findings and no pooled request', () => {
	test('the only rows with requests have unknown cost', () => {
		expect(
			aggregate(['lane-a\t5\t3\t0\t\t\t\t\t4', 'lane-b\t10\t5\t2\t\t\t\t\t1']),
		).toBe(
			'per-finding cost: n/a (every row with requests has unknown cost, so no cost denominator exists)',
		);
	}, 30_000);
});
