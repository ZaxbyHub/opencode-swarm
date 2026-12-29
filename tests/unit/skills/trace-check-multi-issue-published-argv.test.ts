import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Frozen acceptance checks for the multi-issue published-argv rule
 * (issue #4152). RED at base, GREEN after the fix.
 *
 * AC1: a trace that binds TWO published issues and splits its acceptance
 *      rows between them reports `OK published-argv`.
 * AC2: a row published in NEITHER bound body fails the rule, naming the row
 *      and the issues that were searched.
 * AC3: a trace that binds exactly ONE published issue keeps verifying its
 *      rows against that body (existing behavior preserved).
 *
 * The binding design is the one prescribed by the published issue: state.md
 * keeps `published-issue:` for the anchor-bearing issue and may add an
 * optional `published-on:` entry holding further issue URLs (comma
 * separated); the rule fetches and unions every bound body.
 */
const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const VALIDATOR = path.join(
	REPO_ROOT,
	'.opencode/skills/issue-tracer/scripts/trace-check.sh',
);
const ANCHOR_ISSUE = 3;
const SECOND_ISSUE = 4;

type TraceRow = { ac: string; argv: string };

/** Run a command inside the fixture repository, bounded and pipe-captured. */
function run(cmd: string[], cwd: string) {
	return Bun.spawnSync({
		cmd,
		cwd,
		env: envWithoutGitRedirects(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 80_000,
	});
}

/** The published-body lines one bound issue contributes to the union. */
function body(ac: string, argv: string): string[] {
	return [
		'## Acceptance criteria',
		`- [ ] ${ac}: Behavior.`,
		'  - class: NEW-SURFACE',
		`  - argv: ${argv}`,
	];
}

/**
 * A `gh` shim that answers both invocation shapes the validator may use:
 * `gh api repos/<owner>/<repo>/issues/<n>` and `gh issue view <n>`. The
 * response body is the raw issue body, so the published-argv parser sees
 * exactly the criteria the trace claims were published.
 */
function ghShim(bodies: Record<string, string[]>): string {
	const cases = Object.entries(bodies).map(
		([number, lines]) =>
			`  ${number})\n    printf '%s\\n' ${lines
				.map((line) => `'${line.replace(/'/g, "'\\''")}'`)
				.join(' ')}\n    ;;`,
	);
	return [
		'#!/usr/bin/env bash',
		'number=""',
		'for arg in "$@"; do case "$arg" in *issues/[0-9]*) number="${arg##*/}" ;; esac; done',
		'if [ -z "$number" ] && [ "$1" = "issue" ] && [ "$2" = "view" ]; then number="$3"; fi',
		'case "$number" in',
		...cases,
		'  *) exit 2 ;;',
		'esac',
		'',
	].join('\n');
}

/**
 * Build a fixture repository holding one trace whose acceptance rows are
 * split across the bound issues, plus the `gh` shim that serves their bodies.
 */
function createFixture(
	slug: string,
	options: {
		publishedOn?: number[];
		rows: TraceRow[];
		bodies: Record<string, string[]>;
	},
): string {
	const root = canonicalMkdtemp('published-multi-');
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
			`published-issue: https://github.com/example/fixture/issues/${ANCHOR_ISSUE}`,
		];
		if (options.publishedOn?.length) {
			state.push(
				`published-on: ${options.publishedOn
					.map(
						(number) => `https://github.com/example/fixture/issues/${number}`,
					)
					.join(', ')}`,
			);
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

/** Run `trace-check.sh phase 4` against the fixture, with the shim on PATH. */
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

/**
 * True when the output names the given published issue number. The accepted
 * spellings are the ones a diagnostic may legitimately use: the issue URL,
 * `#3`, `issue 3` / `issues: 3`, and a `searched ... 3` phrase.
 */
function mentionsIssue(output: string, number: number): boolean {
	const value = String(number);
	const patterns = [
		new RegExp(`issues/${value}\\b`, 'i'),
		new RegExp(`#${value}\\b`),
		new RegExp(`issue[s]?\\s*[:=#/]?\\s*${value}\\b`, 'i'),
		new RegExp(`searched[^\\n]*\\b${value}\\b`, 'i'),
	];
	return patterns.some((pattern) => pattern.test(output));
}

test('AC1: rows split across two bound published issues report OK published-argv', () => {
	const slug = 'multi-issue-published-argv';
	const root = createFixture(slug, {
		publishedOn: [SECOND_ISSUE],
		rows: [
			{ ac: 'AC1', argv: 'bash traced.sh' },
			{ ac: 'AC2', argv: 'bash other.sh' },
		],
		bodies: {
			[String(ANCHOR_ISSUE)]: body('AC1', 'bash traced.sh'),
			[String(SECOND_ISSUE)]: body('AC2', 'bash other.sh'),
		},
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('OK published-argv');
		expect(output, output).not.toContain('FAIL published-argv');
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('AC2: a row in neither bound body fails naming the row and the issues searched', () => {
	const slug = 'multi-issue-missing-row';
	const root = createFixture(slug, {
		publishedOn: [SECOND_ISSUE],
		rows: [
			{ ac: 'AC1', argv: 'bash traced.sh' },
			{ ac: 'AC2', argv: 'bash other.sh' },
			{ ac: 'AC3', argv: 'bash third.sh' },
		],
		bodies: {
			[String(ANCHOR_ISSUE)]: body('AC1', 'bash traced.sh'),
			[String(SECOND_ISSUE)]: body('AC3', 'bash third.sh'),
		},
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('FAIL published-argv');
		expect(output, output).toContain('AC2');
		expect(mentionsIssue(output, ANCHOR_ISSUE), output).toBe(true);
		expect(mentionsIssue(output, SECOND_ISSUE), output).toBe(true);
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('AC3: a trace bound to one published issue still verifies its rows', () => {
	const slug = 'single-issue-published-argv';
	const root = createFixture(slug, {
		rows: [{ ac: 'AC1', argv: 'bash traced.sh' }],
		bodies: {
			[String(ANCHOR_ISSUE)]: body('AC1', 'bash traced.sh'),
		},
	});
	try {
		const { output, exitCode } = runPhase4(root, slug);
		expect(exitCode, output).toBe(1);
		expect(output, output).toContain('OK published-argv');
		expect(output, output).not.toContain('FAIL published-argv');
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);
