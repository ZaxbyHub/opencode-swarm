/**
 * AC7 (issue #4156) — the cost ledger must print `cost: unknown` for a row
 * that has requests but blank token cells, leave that row out of the pooled
 * cost, and print the number of excluded rows.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven with a two-row table. Row A carries token counts
 * (its figures must stay exactly as they are); row B has two requests and
 * blank token cells, so its cost is unknown rather than zero.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand, resolveBash } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/swarm-pr-review/scripts/cost-yield-ledger.sh',
);
const ROOT = path.resolve(import.meta.dir, '..', '..', '..');

const HEADER =
	'id\telapsed_min\ttool_uses\trequests\tinput_tokens\tcache_read_input_tokens\tcache_creation_input_tokens\toutput_tokens\tactionable_findings';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Translate a native path into the spelling the shell under test expects. */
function toShellPath(native: string): string {
	if (process.platform !== 'win32') return native;
	const p = Bun.spawnSync({
		cmd: [resolveBash(), '-c', 'cygpath -u "$1"', 'cygpath', native],
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	if (p.exitCode !== 0) return native;
	return p.stdout.toString().trim();
}

function run(rows: string[]): {
	code: number;
	out: string;
	err: string;
	all: string;
} {
	const dir = canonicalMkdtemp('p4156-ac7-');
	roots.push(dir);
	const input = path.join(dir, 'lanes.tsv');
	fs.writeFileSync(input, [HEADER, ...rows].join('\n') + '\n');
	const p = Bun.spawnSync({
		cmd: bashCommand(toShellPath(SCRIPT), toShellPath(input)),
		cwd: ROOT,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	const out = p.stdout.toString();
	const err = p.stderr.toString();
	return { code: p.exitCode, out, err, all: `${out}\n${err}` };
}

function laneLine(out: string, id: string): string {
	return out.split('\n').find((line) => line.startsWith(`${id}  `)) ?? '';
}

describe('cost-yield-ledger.sh unknown cost rows (AC7)', () => {
	test('a row with blank token cells prints cost: unknown', () => {
		const result = run([
			// lane A: (1000 + 0 + 0) / 2 requests = 500.0 ctx/req
			'lane-a\t10\t5\t2\t1000\t0\t0\t100\t4',
			// lane B: two requests, no token counts at all, four findings
			'lane-b\t10\t5\t2\t\t\t\t\t4',
		]);
		expect(result.code, 'AC7-CONTRACT: the ledger refused the table').toBe(0);

		const b = laneLine(result.out, 'lane-b');
		expect(b, 'fixture: the ledger printed no lane-b row').not.toBe('');
		expect(b, 'AC7-DEFECT: the row printed no unknown cost').toContain(
			'cost: unknown',
		);
		expect(b, 'AC7-DEFECT: the row still printed cost: 0.0').not.toContain(
			'cost: 0.0',
		);

		// The known row keeps its exact derived figure.
		const a = laneLine(result.out, 'lane-a');
		expect(a, 'AC7-CONTRACT: the known row lost its figure').toContain(
			'cost: 500.0 ctx/req',
		);

		// The excluded row contributes neither tokens nor findings to the
		// pooled figure: 1000 / 4 findings = 250.0 (not 1000 / 8 = 125.0).
		const pooled = result.out.match(/per-finding cost:\s*([0-9.]+)/);
		expect(pooled, 'fixture: no pooled figure in the output').not.toBeNull();
		expect(
			Number(pooled?.[1]),
			'AC7-DEFECT: the pool included the row',
		).toBeCloseTo(250, 1);

		// The number of excluded rows is printed.
		const excluded = result.all
			.split('\n')
			.filter((line) => /exclud/i.test(line));
		expect(
			excluded.length,
			'AC7-DEFECT: no excluded count was printed',
		).toBeGreaterThan(0);
		expect(
			excluded.some((line) => /\b1\b/.test(line)),
			'AC7-DEFECT: the excluded count was wrong',
		).toBe(true);
	}, 20_000);

	test('a row with a blank output_tokens cell prints cost: unknown', () => {
		const result = run([
			// lane A: (1000 + 0 + 0) / 2 requests = 500.0 ctx/req
			'lane-a\t10\t5\t2\t1000\t0\t0\t100\t4',
			// lane C: the three context cells are populated, output_tokens is blank
			'lane-c\t10\t5\t2\t1000\t200\t300\t\t4',
		]);
		expect(result.code, 'AC7-CONTRACT: the ledger refused the table').toBe(0);

		const c = laneLine(result.out, 'lane-c');
		expect(c, 'fixture: the ledger printed no lane-c row').not.toBe('');
		expect(c, 'AC7-DEFECT: the row printed no unknown cost').toContain(
			'cost: unknown',
		);
		expect(c, 'AC7-DEFECT: the row still printed a numeric cost').not.toMatch(
			/cost: \d/,
		);

		// The excluded row contributes neither tokens nor findings to the
		// pooled figure: 1000 / 4 findings = 250.0 (not 2500 / 8 = 312.5).
		const pooled = result.out.match(/per-finding cost:\s*([0-9.]+)/);
		expect(pooled, 'fixture: no pooled figure in the output').not.toBeNull();
		expect(
			Number(pooled?.[1]),
			'AC7-DEFECT: the pool included the row',
		).toBeCloseTo(250, 1);

		// The number of excluded rows is printed.
		const excluded = result.all
			.split('\n')
			.filter((line) => /exclud/i.test(line));
		expect(
			excluded.length,
			'AC7-DEFECT: no excluded count was printed',
		).toBeGreaterThan(0);
		expect(
			excluded.some((line) => /\b1\b/.test(line)),
			'AC7-DEFECT: the excluded count was wrong',
		).toBe(true);
	}, 20_000);

	test('a table whose data rows are all unknown is excluded as a whole', () => {
		const result = run([
			'lane-a\t10\t5\t2\t\t\t\t\t4',
			'lane-b\t10\t5\t3\t\t\t\t\t2',
		]);
		expect(result.code, 'AC7-CONTRACT: the ledger refused the table').toBe(0);

		for (const id of ['lane-a', 'lane-b']) {
			const line = laneLine(result.out, id);
			expect(line, `fixture: the ledger printed no ${id} row`).not.toBe('');
			expect(line, 'AC7-DEFECT: the row printed no unknown cost').toContain(
				'cost: unknown',
			);
			expect(
				line,
				'AC7-DEFECT: the row still printed a numeric cost',
			).not.toMatch(/cost: \d/);
		}

		// Both rows are excluded, and the count says so.
		const excluded = result.all
			.split('\n')
			.filter((line) => /exclud/i.test(line));
		expect(
			excluded.length,
			'AC7-DEFECT: no excluded count was printed',
		).toBeGreaterThan(0);
		expect(
			excluded.some((line) => /\b2\b/.test(line)),
			'AC7-DEFECT: the excluded count was wrong',
		).toBe(true);

		// No row carries a known cost, so no positive per-finding figure can be
		// pooled from this table.
		expect(result.out, 'fixture: no pooled figure was printed').toMatch(
			/per-finding cost:/,
		);
		expect(
			result.out,
			'AC7-DEFECT: the pool produced a figure from unknown rows',
		).not.toMatch(/per-finding cost:\s*[1-9]/);
	}, 20_000);

	test('a table whose rows all carry token counts keeps its figures', () => {
		const result = run([
			'lane-a\t10\t5\t2\t1000\t0\t0\t100\t4',
			'lane-b\t10\t5\t2\t400\t0\t0\t50\t2',
		]);
		expect(result.code, 'control: the ledger refused the table').toBe(0);
		const a = laneLine(result.out, 'lane-a');
		const b = laneLine(result.out, 'lane-b');
		expect(a, 'control: lane-a lost its figure').toContain(
			'cost: 500.0 ctx/req',
		);
		expect(b, 'control: lane-b lost its figure').toContain(
			'cost: 200.0 ctx/req',
		);
		expect(result.out, 'control: a known row printed unknown').not.toContain(
			'cost: unknown',
		);
		// (1000 + 400) / (4 + 2) findings = 233.3
		const pooled = result.out.match(/per-finding cost:\s*([0-9.]+)/);
		expect(pooled, 'control: no pooled figure was printed').not.toBeNull();
		expect(
			Number(pooled?.[1]),
			'control: the pooled figure changed',
		).toBeCloseTo(233.3, 1);
	}, 20_000);
});
