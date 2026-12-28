import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Shell-level regression coverage for the multi-issue published-argv rule
 * (issue #4152, plan rounds 2-3: PC-2). Split from
 * published-argv-multibody-edges.test.ts to honor the FR-006 500-line cap:
 * this file drives trace-check.sh phase 4 end-to-end with the gh-shim
 * fixture; the sibling file exercises the checker union/mapping semantics
 * directly against the published-body parser.
 */
const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const VALIDATOR = path.join(
	REPO_ROOT,
	'.opencode/skills/issue-tracer/scripts/trace-check.sh',
);

type TraceRow = { ac: string; argv: string; class?: string };

function run(cmd: string[], cwd: string, input?: string) {
	return Bun.spawnSync({
		cmd,
		cwd,
		env: envWithoutGitRedirects(),
		input,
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

type BodySpec = string[] | { lines: string[]; exitCode: number };

function ghShim(bodies: Record<string, BodySpec>): string {
	const cases = Object.entries(bodies).map(([number, spec]) => {
		const lines = Array.isArray(spec) ? spec : spec.lines;
		const exit = Array.isArray(spec) ? '' : `\n    exit ${spec.exitCode}`;
		return `  ${number})\n    printf '%s\\n' ${lines
			.map((line) => `'${line.replace(/'/g, "'\\''")}'`)
			.join(' ')}${exit}\n    ;;`;
	});
	return [
		'#!/usr/bin/env bash',
		'number=""',
		'for arg in "$@"; do case "$arg" in *issues/[0-9]*) number="${arg##*/}" ;; esac; done',
		'case "$number" in',
		...cases,
		'  *) exit 2 ;;',
		'esac',
		'',
	].join('\n');
}

function createFixture(
	slug: string,
	options: {
		publishedOn?: string[];
		publishedAcMap?: string;
		rows: TraceRow[];
		bodies: Record<string, BodySpec>;
	},
): string {
	const root = canonicalMkdtemp('published-edges-fx-');
	try {
		for (const cmd of [
			['git', 'init', '-q'],
			['git', 'config', 'user.name', 'Trace fixture'],
			['git', 'config', 'user.email', 'trace@example.invalid'],
			['git', 'config', 'maintenance.auto', 'false'],
			['git', 'commit', '--allow-empty', '-qm', 'base'],
			[
				'git',
				'remote',
				'add',
				'origin',
				'https://github.com/example/fixture.git',
			],
		]) {
			const result = run(cmd, root);
			expect(result.exitCode, result.stderr.toString()).toBe(0);
		}
		const trace = path.join(root, `.agents/issue-traces/${slug}`);
		fs.mkdirSync(trace, { recursive: true });
		const state = [
			'protocol: 3.0.0',
			'published-issue: https://github.com/example/fixture/issues/3',
		];
		if (options.publishedOn?.length) {
			state.push(`published-on: ${options.publishedOn.join(', ')}`);
		}
		if (options.publishedAcMap) {
			state.push(`published-ac-map: ${options.publishedAcMap}`);
		}
		fs.writeFileSync(path.join(trace, 'state.md'), `${state.join('\n')}\n`);
		const table = options.rows
			.map(
				(row, index) =>
					`| ${row.ac} | NEW-SURFACE | C${index + 1} | ${row.argv} | missing | RED | GREEN | evidence |`,
			)
			.join('\n');
		fs.writeFileSync(
			path.join(trace, '02-reproduction.md'),
			`## Acceptance checks\n| AC | class | check | argv | expect | pre-fix | post-fix | notes |\n${table}\n`,
		);
		fs.writeFileSync(path.join(root, 'gh'), ghShim(options.bodies), {
			mode: 0o755,
		});
	} catch (error) {
		safeRmRecursive(root);
		throw error;
	}
	return root;
}

function runPhase4(root: string, slug: string) {
	const result = run(
		[
			bashCommand(VALIDATOR)[0],
			'-c',
			'export PATH="$PWD:/usr/bin:/bin:$PATH"; [ "$(command -v gh)" = "$PWD/gh" ] || exit 19; exec bash "$@"',
			'bash',
			VALIDATOR,
			'phase',
			'4',
			'--slug',
			slug,
		],
		root,
	);
	return {
		output: result.stdout.toString() + result.stderr.toString(),
		exitCode: result.exitCode,
	};
}

test('invalid published-on URL fails the shell rule (PC-2)', () => {
	const slug = 'edges-invalid-published-on';
	const root = createFixture(slug, {
		publishedOn: ['https://github.com/example/other/issues/4'],
		rows: [{ ac: 'AC1', argv: 'bash a.sh' }],
		bodies: { '3': body('AC1', 'bash a.sh').split('\n') },
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('FAIL published-argv');
		expect(output, output).toContain(
			'published-on issue repository differs from origin',
		);
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('malformed published-on URL fails the shell rule (PC-2)', () => {
	const slug = 'edges-malformed-published-on';
	const root = createFixture(slug, {
		publishedOn: ['not-a-url'],
		rows: [{ ac: 'AC1', argv: 'bash a.sh' }],
		bodies: { '3': body('AC1', 'bash a.sh').split('\n') },
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('FAIL published-argv');
		expect(output, output).toContain('invalid published-on URL');
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('blank published-on entries are skipped alongside valid URLs (PC-2)', () => {
	const slug = 'edges-blank-published-on';
	const root = createFixture(slug, {
		publishedOn: [' ', 'https://github.com/example/fixture/issues/4'],
		rows: [
			{ ac: 'AC1', argv: 'bash a.sh' },
			{ ac: 'AC2', argv: 'bash b.sh' },
		],
		bodies: {
			'3': body('AC1', 'bash a.sh').split('\n'),
			'4': body('AC2', 'bash b.sh').split('\n'),
		},
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('OK published-argv');
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('empty-only published-on list fails the shell rule (PC-2)', () => {
	const slug = 'edges-empty-published-on';
	const root = createFixture(slug, {
		publishedOn: [' ', ','],
		rows: [{ ac: 'AC1', argv: 'bash a.sh' }],
		bodies: { '3': body('AC1', 'bash a.sh').split('\n') },
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('FAIL published-argv');
		expect(output, output).toContain('published-on lists no valid issue URLs');
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('fetch failure for a bound issue fails the shell rule (PC-2)', () => {
	const slug = 'edges-fetch-failure';
	const root = createFixture(slug, {
		publishedOn: ['https://github.com/example/fixture/issues/4'],
		rows: [
			{ ac: 'AC1', argv: 'bash a.sh' },
			{ ac: 'AC2', argv: 'bash b.sh' },
		],
		bodies: {
			'3': body('AC1', 'bash a.sh').split('\n'),
			// issue 4 deliberately absent from the shim -> gh exits 2
		},
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('FAIL published-argv');
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('complete-looking body from a failing fetch aborts the rule (R1)', () => {
	// The intermediate fetch prints a fully parseable body and THEN exits
	// nonzero. Without the per-iteration abort the loop's exit status is the
	// trailing assignment (0), pipefail sees no failing element, the checker
	// resolves every row from the printed bytes, and the rule falsely passes.
	const slug = 'edges-failing-fetch-after-output';
	const root = createFixture(slug, {
		publishedOn: ['https://github.com/example/fixture/issues/4'],
		rows: [
			{ ac: 'AC1', argv: 'bash a.sh' },
			{ ac: 'AC2', argv: 'bash b.sh' },
		],
		bodies: {
			'3': body('AC1', 'bash a.sh').split('\n'),
			'4': { lines: body('AC2', 'bash b.sh').split('\n'), exitCode: 1 },
		},
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('FAIL published-argv');
		expect(output, output).toContain('fetch failed for issue 4');
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('published-ac-map with a single bound issue fails closed (R2)', () => {
	const slug = 'edges-single-issue-map';
	const root = createFixture(slug, {
		rows: [{ ac: 'AC1', argv: 'bash a.sh' }],
		publishedAcMap: 'AC1=3#AC2',
		bodies: { '3': body('AC1', 'bash a.sh').split('\n') },
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('FAIL published-argv');
		expect(output, output).toContain(
			'published-ac-map requires at least two bound issues',
		);
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);
