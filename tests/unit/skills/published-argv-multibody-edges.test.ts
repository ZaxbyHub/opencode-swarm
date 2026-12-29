import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Non-frozen regression coverage for the multi-issue published-argv rule
 * (issue #4152, plan rounds 2-3: PC-2, PC-3, PC-4). Complements the frozen
 * specs in trace-check-multi-issue-published-argv.test.ts with every
 * negative and compatibility branch of the design.
 *
 * The mjs-level cases invoke check-published-argv.mjs directly (network-free,
 * bodies via a file payload); the shell-level end-to-end cases live in the
 * sibling published-argv-multibody-edges-shell.test.ts.
 */
const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const CHECKER = path.join(
	REPO_ROOT,
	'.opencode/skills/issue-tracer/scripts/check-published-argv.mjs',
);
const MARKER = '<<<published-issue-body-separator>>>';

type TraceRow = { ac: string; argv: string; class?: string };

function run(cmd: string[], cwd: string, input?: string) {
	return Bun.spawnSync({
		cmd,
		cwd,
		input,
		env: envWithoutGitRedirects(),
		stdin: input === undefined ? 'ignore' : 'pipe',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 80_000,
	});
}

function body(
	ac: string,
	argv: string,
	classification = 'NEW-SURFACE',
): string {
	return [
		'## Acceptance criteria',
		`- [ ] ${ac}: Behavior.`,
		`  - class: ${classification}`,
		`  - argv: ${argv}`,
	].join('\n');
}

/** A NON-EXECUTABLE published criterion (class-only; no argv contract). */
function nonExecutableBody(ac: string): string {
	return [
		'## Acceptance criteria',
		`- [ ] ${ac}: Behavior.`,
		'  - class: NON-EXECUTABLE',
	].join('\n');
}

/** Run the checker directly with bodies joined by the marker (multi) or raw (single). */
function runChecker(options: {
	reproductionRows: TraceRow[];
	payload: string;
	searchedIssues?: string;
	acMap?: string;
}): { output: string; exitCode: number | null } {
	const root = canonicalMkdtemp('published-edges-');
	try {
		const repro = path.join(root, '02-reproduction.md');
		const table = options.reproductionRows
			.map(
				(row, index) =>
					`| ${row.ac} | ${row.class ?? 'NEW-SURFACE'} | C${index + 1} | ${row.argv} | missing | RED | GREEN | evidence |`,
			)
			.join('\n');
		fs.writeFileSync(
			repro,
			`## Acceptance checks\n| AC | class | check | argv | expect | pre-fix | post-fix | notes |\n${table}\n`,
		);
		// Bodies ride the checker's supported file-input path (stdin pipes are
		// unreliable for spawned sync processes on this host).
		const payloadFile = path.join(root, 'published-bodies.txt');
		fs.writeFileSync(payloadFile, `${options.payload}\n`);
		const args = [
			process.execPath,
			CHECKER,
			'--reproduction',
			repro,
			'--published-issue-body',
			payloadFile,
		];
		if (options.searchedIssues)
			args.push('--searched-issues', options.searchedIssues);
		if (options.acMap) args.push('--ac-map', options.acMap);
		const result = run(args, root);
		return {
			output: result.stdout.toString() + result.stderr.toString(),
			exitCode: result.exitCode,
		};
	} finally {
		safeRmRecursive(root);
	}
}

/** Shell-level fixture identical in shape to the frozen spec's helper. */

test('identical literal duplicates across two bodies are accepted', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC1', argv: 'bash a.sh' }],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC1', 'bash a.sh')}`,
		searchedIssues: '3,4',
	});
	expect(output, output).toContain('AC1 published argv matches trace');
	expect(exitCode, output).toBe(0);
}, 120_000);

test('differing literal duplicates across two bodies fail closed', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC1', argv: 'bash a.sh' }],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC1', 'bash b.sh')}`,
		searchedIssues: '3,4',
	});
	expect(output, output).toContain(
		'duplicate published AC1 across bound issues differ',
	);
	expect(exitCode, output).toBe(1);
}, 120_000);

test('marker collision inside a body fails the body-count check (PC-3)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC1', argv: 'bash a.sh' }],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC1', 'bash a.sh')}`,
		searchedIssues: '3,4,5',
	});
	expect(output, output).toContain(
		'expected 3 published issue bodies, found 2',
	);
	expect(exitCode, output).toBe(1);
}, 120_000);

test('multi-issue missing-row diagnostic names the row and the issues searched', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [
			{ ac: 'AC1', argv: 'bash a.sh' },
			{ ac: 'AC9', argv: 'bash gone.sh' },
		],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC2', 'bash b.sh')}`,
		searchedIssues: '3,4',
	});
	expect(output, output).toContain('AC9 published argv: (missing)');
	expect(output, output).toContain('searched issues: 3,4');
	expect(exitCode, output).toBe(1);
}, 120_000);

test('legacy single-issue missing-row diagnostic stays byte-identical (PC-4)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC9', argv: 'bash gone.sh' }],
		payload: body('AC1', 'bash a.sh'),
	});
	expect(output, output).toContain(
		'AC9 published argv: (missing) | trace argv: bash gone.sh',
	);
	expect(output, output).not.toContain('searched issues');
	expect(exitCode, output).toBe(1);
}, 120_000);

test('single-issue mode treats a marker line as ordinary body text (PC-2 compatibility)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC1', argv: 'bash a.sh' }],
		payload: `${body('AC1', 'bash a.sh')}\nsome prose mentioning ${MARKER} inline`,
	});
	expect(output, output).toContain('AC1 published argv matches trace');
	expect(exitCode, output).toBe(0);
}, 120_000);

test('one-entry --searched-issues is a usage error (PC-2)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC1', argv: 'bash a.sh' }],
		payload: body('AC1', 'bash a.sh'),
		searchedIssues: '3',
	});
	expect(output, output).toContain(
		'--searched-issues requires at least two bound issues',
	);
	expect(exitCode, output).toBe(1);
}, 120_000);

test('source-AC-renumbered mapping resolves the actual collated shape (PC-1)', () => {
	const body1 = [
		'## Acceptance criteria',
		'- [ ] AC1: rows split across two published issues report OK published-argv.',
		'  - class: NEW-SURFACE',
		'  - argv: bun --smol test ./tests/unit/skills/trace-check-multi-issue-published-argv.test.ts --timeout 120000',
		'- [ ] AC4: docs state the several-issue binding.',
		'  - class: NON-EXECUTABLE',
	].join('\n');
	const body2 = [
		'## Acceptance criteria',
		'- [ ] AC1: the reference states the frozen --expect authoring rule.',
		'  - class: NEW-SURFACE',
		'  - argv: bun --smol test ./tests/unit/skills/issue-tracer-oracle-authoring.test.ts --timeout 120000',
	].join('\n');
	const { output, exitCode } = runChecker({
		reproductionRows: [
			{
				ac: 'AC1',
				argv: 'bun --smol test ./tests/unit/skills/trace-check-multi-issue-published-argv.test.ts --timeout 120000',
			},
			{ ac: 'AC4', argv: '-', class: 'NON-EXECUTABLE' },
			{
				ac: 'AC5',
				argv: 'bun --smol test ./tests/unit/skills/issue-tracer-oracle-authoring.test.ts --timeout 120000',
			},
		],
		payload: `${body1}\n${MARKER}\n${body2}`,
		searchedIssues: '3,4',
		acMap: 'AC5=4#AC1',
	});
	expect(output, output).toContain('AC1 published argv matches trace');
	expect(output, output).toContain('AC5 published argv matches trace');
	expect(exitCode, output).toBe(0);
}, 120_000);

test('mapped source missing from its body fails closed (PC-1)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC5', argv: 'bash a.sh' }],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC2', 'bash b.sh')}`,
		searchedIssues: '3,4',
		acMap: 'AC5=4#AC9',
	});
	expect(output, output).toContain('mapped source 4#AC9 not found');
	expect(exitCode, output).toBe(1);
}, 120_000);

test('map referencing an unbound issue fails closed (PC-1)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC5', argv: 'bash a.sh' }],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC2', 'bash b.sh')}`,
		searchedIssues: '3,4',
		acMap: 'AC5=9#AC1',
	});
	expect(output, output).toContain('mapped issue 9 is not a bound issue');
	expect(exitCode, output).toBe(1);
}, 120_000);

test('legacy single-issue mode preserves published body order in diagnostics (R3)', () => {
	// The pre-multi-issue checker iterated criteria in body insertion order.
	// A body publishing AC20 before AC2 must still diagnose in that order
	// when no new flags are supplied.
	const payload = [
		'## Acceptance criteria',
		'- [ ] AC20: Behavior twenty.',
		'  - class: NEW-SURFACE',
		'  - argv: bash c.sh',
		'- [ ] AC2: Behavior two.',
		'  - class: NEW-SURFACE',
		'  - argv: bash b.sh',
	].join('\n');
	const { output, exitCode } = runChecker({
		reproductionRows: [
			{ ac: 'AC2', argv: 'bash b.sh' },
			{ ac: 'AC20', argv: 'bash c.sh' },
		],
		payload,
	});
	expect(exitCode, output).toBe(0);
	const first = output.indexOf('AC20 published argv matches trace');
	const second = output.indexOf('AC2 published argv matches trace');
	expect(first, output).toBeGreaterThanOrEqual(0);
	expect(second, output).toBeGreaterThan(first);
}, 120_000);

test('multi-issue mode canonicalizes numeric order in diagnostics (R3)', () => {
	const body3 = [
		'## Acceptance criteria',
		'- [ ] AC20: Behavior twenty.',
		'  - class: NEW-SURFACE',
		'  - argv: bash c.sh',
		'- [ ] AC2: Behavior two.',
		'  - class: NEW-SURFACE',
		'  - argv: bash b.sh',
	].join('\n');
	const body4 = body('AC10', 'bash a.sh');
	const { output, exitCode } = runChecker({
		reproductionRows: [
			{ ac: 'AC2', argv: 'bash b.sh' },
			{ ac: 'AC10', argv: 'bash a.sh' },
			{ ac: 'AC20', argv: 'bash c.sh' },
		],
		payload: `${body3}\n${MARKER}\n${body4}`,
		searchedIssues: '3,4',
	});
	expect(exitCode, output).toBe(0);
	const i2 = output.indexOf('AC2 published argv matches trace');
	const i10 = output.indexOf('AC10 published argv matches trace');
	const i20 = output.indexOf('AC20 published argv matches trace');
	expect(i2, output).toBeGreaterThanOrEqual(0);
	expect(i2).toBeLessThan(i10);
	expect(i10).toBeLessThan(i20);
}, 120_000);

test('mapped trace id that also exists literally fails closed (PC-1)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC5', argv: 'bash a.sh' }],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC2', 'bash b.sh')}\n${MARKER}\n${body('AC5', 'bash c.sh')}`,
		searchedIssues: '3,4,5',
		acMap: 'AC5=4#AC1',
	});
	expect(output, output).toContain(
		'trace AC5 is both mapped and literally present',
	);
	expect(exitCode, output).toBe(1);
}, 120_000);

test('malformed published-ac-map grammar fails closed (PC-2)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC5', argv: 'bash a.sh' }],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC2', 'bash b.sh')}`,
		searchedIssues: '3,4',
		acMap: 'AC5=4',
	});
	expect(output, output).toContain('malformed published-ac-map pair: AC5=4');
	expect(exitCode, output).toBe(1);
}, 120_000);

test('duplicate trace-id mapping fails closed (PC-1)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [{ ac: 'AC5', argv: 'bash a.sh' }],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC2', 'bash b.sh')}`,
		searchedIssues: '3,4',
		acMap: 'AC5=4#AC1, AC5=4#AC2',
	});
	expect(output, output).toContain('trace AC5 mapped more than once');
	expect(exitCode, output).toBe(1);
}, 120_000);

test('double-consumed source fails closed (PC-1)', () => {
	const { output, exitCode } = runChecker({
		reproductionRows: [
			{ ac: 'AC5', argv: 'bash a.sh' },
			{ ac: 'AC6', argv: 'bash b.sh' },
		],
		payload: `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC2', 'bash b.sh')}`,
		searchedIssues: '3,4',
		acMap: 'AC5=4#AC1, AC6=4#AC1',
	});
	expect(output, output).toContain(
		'source 4#AC1 consumed by more than one mapping',
	);
	expect(exitCode, output).toBe(1);
}, 120_000);

test('mapping order independence: reversed pair order yields the same result (PC-1)', () => {
	const payload = `${body('AC1', 'bash a.sh')}\n${MARKER}\n${body('AC2', 'bash b.sh')}`;
	const forward = runChecker({
		reproductionRows: [
			{ ac: 'AC5', argv: 'bash a.sh' },
			{ ac: 'AC6', argv: 'bash b.sh' },
		],
		payload,
		searchedIssues: '3,4',
		acMap: 'AC5=4#AC2, AC6=3#AC1',
	});
	const reversed = runChecker({
		reproductionRows: [
			{ ac: 'AC5', argv: 'bash a.sh' },
			{ ac: 'AC6', argv: 'bash b.sh' },
		],
		payload,
		searchedIssues: '3,4',
		acMap: 'AC6=3#AC1, AC5=4#AC2',
	});
	expect(forward.exitCode, forward.output).toBe(reversed.exitCode);
	expect(forward.output, `${forward.output}\n---\n${reversed.output}`).toBe(
		reversed.output,
	);
}, 120_000);
