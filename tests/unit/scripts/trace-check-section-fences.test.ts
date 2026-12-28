/**
 * trace-check.sh section boundaries (#4156). Every "## " line ends a section, in
 * a code fence too, except a git status line with a remote upstream. No fence shape can carry a
 * section into a later one or hide its heading.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/trace-check.sh',
);

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function git(cwd: string, ...args: string[]): string {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	if (p.exitCode !== 0)
		throw new Error(`git ${args.join(' ')}: ${p.exitCode} ${p.stderr}`);
	return p.stdout.toString().trim();
}

/** A trace whose summary ends with `tail` and whose evidence is `evidence`. */
function traceWith(tail: string[], evidence: string[] = []): string {
	const repo = canonicalMkdtemp('p4156-fence-repo-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'fence@example.invalid');
	git(repo, 'config', 'user.name', 'Fence');
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	fs.appendFileSync(
		path.join(repo, '.git', 'info', 'exclude'),
		'.agents/issue-traces/\n',
	);
	const dir = path.join(repo, '.agents', 'issue-traces', 'issue-1');
	fs.mkdirSync(path.join(dir, 'repro'), { recursive: true });
	const head = git(repo, 'rev-parse', 'HEAD');
	const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
	fs.writeFileSync(
		path.join(dir, 'state.md'),
		`# Trace State: issue-1\nprotocol: 3.0.0\nphase: 4.6\ntier: S\nclassification: VALID\nbase-ref: main\nbase-sha: ${head}\nfreshness: synced\nphase0-tree-id: ${tree}\ncheckpoint-tree-id: ${tree}\nhandshake: MATCH\ntools: none\nmerge: AWAITING_USER_APPROVAL\nnext-action: test\n\n## Gates\n| gate | verdict | reviewed-commit | tree-id | artifact |\n|---|---|---|---|---|\n| final-critic | APPROVE | ${head} | ${tree} | 09-final-critic.md |\n`,
	);
	fs.writeFileSync(
		path.join(dir, '01-issue-summary.md'),
		[
			'## Source',
			'x',
			'## Observed Behavior',
			'x',
			'## Expected Behavior',
			'x',
			'## Acceptance Criteria',
			'- [ ] AC1: works',
			...tail,
			'',
		].join('\n'),
	);
	fs.writeFileSync(
		path.join(dir, '09-final-critic.md'),
		[
			'## Reviewed SHA / diff hash',
			`reviewed-commit: ${head}`,
			`tree-id: ${tree}`,
			'## Verdict',
			'APPROVE',
			'## Acceptance criteria evidence',
			...evidence,
			'',
		].join('\n'),
	);
	return repo;
}

function ruleLine(repo: string, phase: string, rule: string): string {
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, 'phase', phase, '--slug', 'issue-1'),
		cwd: repo,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 45_000,
	});
	if (p.exitCode === null) throw new Error('trace-check.sh was killed');
	const line = p.stdout
		.toString()
		.split('\n')
		.find((l) => l === `OK ${rule}` || l.startsWith(`FAIL ${rule}:`));
	if (!line) throw new Error(`no ${rule} line:\n${p.stdout}\n${p.stderr}`);
	return line;
}

const PASS = 'OK classification';
const FAIL = 'FAIL classification: artifact does not match state';
const section = (...lines: string[]) => ['## Classification', ...lines];
const thenLater = (...lines: string[]) => [
	...section(...lines),
	'## Notes',
	'VALID',
];

const CASES: [string, string[], string][] = [
	['unclosed fence', thenLater('```', 'INVALID'), FAIL],
	['value in an unclosed fence', section('```', 'VALID'), PASS],
	['shorter closing fence', thenLater('````', 'INVALID', '```'), FAIL],
	['one-line fence', thenLater('```INVALID```'), FAIL],
	['two one-line fences', thenLater('```INVALID```', '```x```'), FAIL],
	[
		'fenced status line',
		section('```', '## main...origin/main', '```', 'VALID'),
		PASS,
	],
	[
		'tilde fence with a backtick in the info',
		section('~~~ `x`', '## a', '~~~', 'VALID'),
		FAIL,
	],
	['value after a fenced "## a"', section('```', '## a', 'VALID', '```'), FAIL],
	['inline code before the value', section('```x```', 'VALID'), PASS],
	['heading inside a fence', ['```', ...section('VALID'), '```'], PASS],
	['value only in a later section', thenLater('INVALID'), FAIL],
	[
		'two closed fences',
		thenLater('```', 'a', '```', '```', '## b', '```', 'INVALID'),
		FAIL,
	],
	[
		'second section of the same name',
		[...section('INVALID'), '## Notes', ...section('VALID')],
		FAIL,
	],
	[
		'second section of the same name directly after the first',
		[...section('INVALID'), ...section('VALID')],
		FAIL,
	],
	['longer token with an underscore', section('X_VALID'), FAIL],
	[
		'fence in a list item, and a later fence',
		[...thenLater('- ```', '  INVALID', '  ```'), '```', 'x', '```'],
		FAIL,
	],
	[
		'unclosed fence, and a later fenced block',
		[...thenLater('```', 'INVALID'), '```', 'x', '```'],
		FAIL,
	],
	[
		'fence in a list item before the heading',
		['- ```', '  x', '  ```', ...section('VALID')],
		PASS,
	],
	[
		'unclosed fence before the heading',
		['```', 'x', '## Notes', ...section('VALID')],
		PASS,
	],
	[
		'fence run with text inside a fence',
		[...thenLater('```', 'INVALID', '``` js', '```'), '```'],
		FAIL,
	],
	[
		'status line with counts',
		section('## main...origin/main [ahead 1, behind 2]', 'VALID'),
		PASS,
	],
	['value only in a status line', section('## VALID...origin/VALID'), FAIL],
	[
		'heading with three dots and more words',
		section('INVALID', '## Wait...what now', 'VALID'),
		FAIL,
	],
	[
		'heading that is one dotted word',
		section('INVALID', '## See...below', 'VALID'),
		FAIL,
	],
	[
		'dotted heading with a tab',
		section('INVALID', '## a...b/c\td', 'VALID'),
		FAIL,
	],
	[
		'one-line fence before a later bare fence',
		[...thenLater('```INVALID```'), '```'],
		FAIL,
	],
	[
		'four spaces do not open a fence',
		[...thenLater('    ```', 'INVALID'), '```'],
		FAIL,
	],
];

describe('trace-check.sh section fences', () => {
	for (const [name, tail, want] of CASES) {
		test(name, () => {
			expect(ruleLine(traceWith(tail), '1', 'classification')).toBe(want);
		}, 60_000);
	}

	test('a git status line does not hide later criterion evidence', () => {
		const repo = traceWith(section('VALID'), [
			'```',
			'## main...origin/main',
			'```',
			'AC1 - evidence.',
		]);
		expect(ruleLine(repo, '4.6', 'final-AC1')).toBe('OK final-AC1');
	}, 60_000);

	test('AC1_old is not evidence for AC1', () => {
		const repo = traceWith(section('VALID'), ['AC1_old - stale evidence.']);
		expect(ruleLine(repo, '4.6', 'final-AC1')).toBe(
			'FAIL final-AC1: missing evidence',
		);
	}, 60_000);
});
