/**
 * cost-yield-ledger.sh (#4156): an input path that awk would take for a variable
 * assignment is still validated, and each blank context cell alone makes the
 * cost of its row unknown.
 */
import { afterEach, describe, expect, test } from 'bun:test';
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

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Run the ledger on a relative operand: an absolute one is never assigned. */
function ledger(operand: string, rows: string[]) {
	const dir = canonicalMkdtemp('p4156-ledger-');
	roots.push(dir);
	fs.mkdirSync(path.dirname(path.join(dir, operand)), { recursive: true });
	fs.writeFileSync(path.join(dir, operand), [HEADER, ...rows, ''].join('\n'));
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, operand),
		cwd: dir,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	if (p.exitCode === null) throw new Error('the ledger was killed');
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

describe('cost-yield-ledger.sh input path and blank cells', () => {
	for (const operand of ['run=1.tsv', 'run=1/lanes.tsv']) {
		test(`a bad row in ${operand} is refused`, () => {
			const result = ledger(operand, ['lane\t1\t2']);
			expect(result.err).toContain('data row 1 violates the 9-column contract');
			expect(result.code).toBe(1);
		}, 40_000);
	}

	test('one blank context cell makes the row cost unknown', () => {
		const result = ledger('lanes.tsv', [
			'no-input\t1\t2\t3\t\t5\t6\t7\t1',
			'no-read\t1\t2\t3\t4\t\t6\t7\t1',
			'no-creation\t1\t2\t3\t4\t5\t\t7\t1',
		]);
		for (const id of ['no-input', 'no-read', 'no-creation'])
			expect(result.out).toContain(`${id}  cost: unknown`);
		expect(result.out).toContain('cost rows excluded: 3');
		expect(result.code).toBe(0);
	}, 40_000);
});
