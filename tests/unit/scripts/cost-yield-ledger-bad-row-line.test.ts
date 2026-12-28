/**
 * AC8 (issue #4156) — the cost ledger must name the input-file line number
 * when it refuses a malformed data row.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven with tables whose malformed row sits on a known
 * file line. The refusal message keeps its `... violates ...` wording, but the
 * number it names must be the line in the INPUT FILE, not the row's position
 * among the data rows: a malformed row on file line 3 is data row 2, and the
 * message must not say 2.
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

const GOOD = 'lane-a\t10\t5\t2\t1000\t0\t0\t100\t4';
// Eight fields: the actionable-findings cell is missing.
const BAD = 'lane-b\t10\t5\t2\t1000\t0\t0\t100';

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
} {
	const dir = canonicalMkdtemp('p4156-ac8-');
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
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

describe('cost-yield-ledger.sh malformed-row line number (AC8)', () => {
	test('a malformed row on file line 3 is named by its file line', () => {
		const result = run([GOOD, BAD]);
		expect(result.code, 'AC8-CONTRACT: the ledger accepted the bad row').toBe(
			1,
		);
		expect(result.err, 'AC8-CONTRACT: no refusal was issued').toContain(
			'LEDGER-REFUSED',
		);
		expect(result.err, 'AC8-CONTRACT: the refusal lost its wording').toContain(
			'violates',
		);
		// File line 3 is data row 2: the message must name 3, not 2.
		expect(result.err, 'AC8-DEFECT: the data-row index was printed').toMatch(
			/(?:row|line)\D{0,3}3\b/,
		);
	}, 20_000);

	test('a malformed row on file line 5 is named by its file line', () => {
		const result = run([GOOD, GOOD, GOOD, BAD]);
		expect(result.code, 'AC8-CONTRACT: the ledger accepted the bad row').toBe(
			1,
		);
		expect(result.err, 'AC8-CONTRACT: no refusal was issued').toContain(
			'LEDGER-REFUSED',
		);
		expect(result.err, 'AC8-CONTRACT: the refusal lost its wording').toContain(
			'violates',
		);
		// File line 5 is data row 4: the message must name 5, not 4.
		expect(result.err, 'AC8-DEFECT: the data-row index was printed').toMatch(
			/(?:row|line)\D{0,3}5\b/,
		);
	}, 20_000);

	test('a malformed first data row is named by its file line', () => {
		const result = run([BAD]);
		expect(result.code, 'AC8-CONTRACT: the ledger accepted the bad row').toBe(
			1,
		);
		expect(result.err, 'AC8-CONTRACT: no refusal was issued').toContain(
			'LEDGER-REFUSED',
		);
		expect(result.err, 'AC8-CONTRACT: the refusal lost its wording').toContain(
			'violates',
		);
		// File line 2 is data row 1: the message must name 2, not 1.
		expect(result.err, 'AC8-DEFECT: the data-row index was printed').toMatch(
			/(?:row|line)\D{0,3}2\b/,
		);
	}, 20_000);

	test('a blank line between data rows is named by its file line', () => {
		const result = run([GOOD, '', GOOD]);
		expect(result.code, 'AC8-CONTRACT: the ledger accepted the bad row').toBe(
			1,
		);
		expect(result.err, 'AC8-CONTRACT: no refusal was issued').toContain(
			'LEDGER-REFUSED',
		);
		expect(result.err, 'AC8-CONTRACT: the refusal lost its wording').toContain(
			'violates',
		);
		// The blank sits on file line 3 (header, GOOD, blank): the message
		// must name 3, not the blank's data-row index 2.
		expect(result.err, 'AC8-DEFECT: the data-row index was printed').toMatch(
			/(?:row|line)\D{0,3}3\b/,
		);
	}, 20_000);
});
