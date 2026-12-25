/**
 * AC5 (issue #4156) — `generate-recurrence-table.sh` that receives INT, TERM
 * or HUP after it has created its temporary table must remove the temporary
 * table, print an INTERRUPTED line on stderr and exit non-zero.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven for real. Its argument contract (hits.tsv,
 * dispositions.tsv, outdir) is honoured, and the hit count is large enough
 * that the render step is still running when the signal arrives. The signal
 * is delivered by a SIBLING bash process (a Windows `process.kill` would
 * terminate the process without running any trap) and is sent only after the
 * temporary table exists, so the interrupted step is provably the one that
 * follows the table's creation.
 *
 * The first case is a control: the same fixture, run to completion, proves
 * that the inputs the script reads are the ones this test builds and that the
 * generator renders a real table on this host. It is green at base and must
 * stay green after the fix.
 *
 * The interrupt case is parameterised over INT, TERM and HUP: AC5 names all
 * three, so each signal must remove the temporary table, print INTERRUPTED on
 * stderr, print nothing on stdout, not continue, and leave no scratch
 * resource behind.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand, resolveBash } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/generate-recurrence-table.sh',
);
// One rendered row per hit: a large count keeps the render step running
// while the signal is delivered.
const HITS = 200_000;
// A predicate name that only this fixture can produce, so the control proves
// the script read THESE inputs.
const PREDICATE = 'p4156-ac5-predicate';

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

interface Fixture {
	dir: string;
	hits: string;
	dispositions: string;
	outdir: string;
}

/** The generator's documented inputs: two digest-headed TSVs and an outdir. */
function fixture(): Fixture {
	const dir = canonicalMkdtemp('p4156-ac5-');
	roots.push(dir);
	const hits = path.join(dir, 'hits.tsv');
	const dispositions = path.join(dir, 'dispositions.tsv');
	const outdir = path.join(dir, 'out');
	fs.writeFileSync(
		hits,
		`tree-digest: p4156ac5digest\n${PREDICATE}\t${HITS}\tsrc/a.ts\n`,
	);
	fs.writeFileSync(
		dispositions,
		`tree-digest: p4156ac5digest\n${PREDICATE}\tFIX\tfixed at src/a.ts\n`,
	);
	fs.mkdirSync(outdir, { recursive: true });
	return { dir, hits, dispositions, outdir };
}

function generatorArgs(box: Fixture): string[] {
	return [
		toShellPath(SCRIPT),
		toShellPath(box.hits),
		toShellPath(box.dispositions),
		toShellPath(box.outdir),
	];
}

function temporaryTables(outdir: string): string[] {
	return fs
		.readdirSync(outdir)
		.filter((name) => name.startsWith('.recurrence-table.tmp-'));
}

function waitForTemporaryTable(
	outdir: string,
	deadlineMs: number,
): string | undefined {
	const deadline = performance.now() + deadlineMs;
	while (performance.now() < deadline) {
		const found = temporaryTables(outdir)[0];
		if (found) return found;
		Bun.sleepSync(10);
	}
	return undefined;
}

/** Wait until the temporary table has content (the render has started). */
function waitForContent(file: string, deadlineMs: number): number {
	const deadline = performance.now() + deadlineMs;
	let size = 0;
	while (performance.now() < deadline) {
		size = fs.statSync(file).size;
		if (size > 0) return size;
		Bun.sleepSync(10);
	}
	return size;
}

describe('generate-recurrence-table.sh interrupt handling (AC5)', () => {
	test('control: the same inputs render the table', () => {
		const box = fixture();
		const p = Bun.spawnSync({
			cmd: bashCommand(...generatorArgs(box)),
			cwd: box.dir,
			env: process.env,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 30_000,
		});
		const stdout = p.stdout.toString();
		const stderr = p.stderr.toString();
		expect(p.exitCode, 'control: the generator refused the fixture').toBe(0);
		expect(stdout, 'control: the generator refused the fixture').toContain(
			`RECURRENCE-TABLE: ok rows=${HITS}`,
		);
		const table = fs.readFileSync(
			path.join(box.outdir, 'recurrence-table.md'),
			'utf8',
		);
		expect(table, 'control: the table lost the fixture predicate').toContain(
			PREDICATE,
		);
		expect(table, 'control: the table lost the fixture rows').toContain(
			`rows: ${HITS} fixed: ${HITS}`,
		);
		// The generator renames its temporary table over the target, so no
		// temporary table is left behind on a clean run.
		const left = temporaryTables(box.outdir);
		expect(left, 'control: a temporary table was left behind').toHaveLength(0);
	}, 20_000);

	for (const signal of ['INT', 'TERM', 'HUP']) {
		test(`a ${signal} interrupt removes the table and exits non-zero`, async () => {
			const box = fixture();
			const proc = Bun.spawn({
				cmd: bashCommand(...generatorArgs(box)),
				cwd: box.dir,
				env: process.env,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
			});

			// The temporary table exists from the moment the render starts, and
			// its name carries the generating shell's pid.
			const entry = waitForTemporaryTable(box.outdir, 15_000);
			if (!entry) {
				proc.kill();
				const failed = await new Response(proc.stderr).text();
				throw new Error(
					`the temporary table was never created in ${box.outdir}: ${failed}`,
				);
			}
			const tmpPath = path.join(box.outdir, entry);
			// The scratch resource is really there (and the render has started)
			// at the moment the signal is delivered.
			const size = waitForContent(tmpPath, 10_000);
			expect(size, 'fixture: the temporary table is empty').toBeGreaterThan(0);
			const pid = entry.slice('.recurrence-table.tmp-'.length);
			expect(pid, 'fixture: the temporary table name carries no pid').toMatch(
				/^[0-9]+$/,
			);

			const killer = Bun.spawnSync({
				cmd: [
					resolveBash(),
					'-c',
					'export PATH="/usr/bin:/bin:$PATH"; kill -"$1" "$2"',
					'p4156-ac5-kill',
					signal,
					pid,
				],
				cwd: box.dir,
				env: process.env,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 20_000,
			});
			expect(killer.exitCode, 'fixture: the signal was not delivered').toBe(0);

			const exitCode = await proc.exited;
			const stdout = await new Response(proc.stdout).text();
			const stderr = await new Response(proc.stderr).text();

			expect(
				stdout,
				'AC5-CONTRACT: the run printed no INTERRUPTED',
			).not.toMatch(/INTERRUPTED/i);
			expect(
				fs.existsSync(path.join(box.outdir, 'recurrence-table.md')),
				'AC5-CONTRACT: a table was rendered after the interrupt',
			).toBe(false);
			// The temporary table is gone.
			const left = temporaryTables(box.outdir);
			expect(left, 'AC5-CONTRACT: the table was left behind').toHaveLength(0);
			expect(fs.existsSync(tmpPath), 'AC5-CONTRACT: the table was left').toBe(
				false,
			);
			// The interrupted run must end as interrupted and must not continue
			// into the rendered table.
			expect(
				{
					exitedNonZero: exitCode !== 0,
					interruptedOnStderr: /INTERRUPTED/i.test(stderr),
					countDriftOnStderr: stderr.includes('count-drift'),
				},
				'AC5-DEFECT: the interrupted run did not end as interrupted',
			).toEqual({
				exitedNonZero: true,
				interruptedOnStderr: true,
				countDriftOnStderr: false,
			});
		}, 20_000);
	}
});
