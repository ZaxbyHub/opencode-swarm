/**
 * rebind-identities (#4156): the live identity section is found with the fence
 * rule of trace-check.sh, a refused artifact leaves every file unchanged, and an
 * untracked file in a submodule does not count as a tracked change.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPTS = path
	.resolve(import.meta.dir, '../../../.opencode/skills/issue-tracer/scripts')
	.replaceAll('\\', '/');
const NODE = Bun.which('node') ?? process.execPath;
const HEADING = '## Reviewed SHA / diff hash';
const LAST = '09-final-critic.md';
const ARTIFACTS = ['06-critic-review.md', '08b-implementation-review.md', LAST];
const FILES = [...ARTIFACTS, '10-pr-body.md', 'state.md'];

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function run(cmd: string[], cwd: string) {
	const p = Bun.spawnSync({
		cmd,
		cwd,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	if (p.exitCode === null) throw new Error(`${cmd.join(' ')} was killed`);
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

function git(cwd: string, ...args: string[]): string {
	const result = run(['git', ...args], cwd);
	if (result.code !== 0) throw new Error(result.err);
	return result.out.trim();
}

function init(dir: string): void {
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'rebind@example.invalid');
	git(dir, 'config', 'user.name', 'Rebind');
	git(dir, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'one');
}

/** A reviewed commit, then an empty commit: HEAD moves, the tree does not. */
function fixture(submodule = false) {
	const repo = canonicalMkdtemp('p4156-rebind-');
	roots.push(repo);
	init(repo);
	if (submodule) {
		const sub = path.join(repo, 'sub');
		fs.mkdirSync(sub);
		init(sub);
		git(repo, 'add', 'sub');
		git(repo, 'commit', '-q', '-m', 'gitlink');
	}
	const reviewed = git(repo, 'rev-parse', 'HEAD');
	const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
	git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
	const head = git(repo, 'rev-parse', 'HEAD');
	const dir = path.join(repo, '.agents', 'issue-traces', 't1');
	fs.mkdirSync(dir, { recursive: true });
	const write = (file: string, lines: string[]) =>
		fs.writeFileSync(path.join(dir, file), `${lines.join('\n')}\n`);
	const read = (file: string) => fs.readFileSync(path.join(dir, file), 'utf8');
	write('state.md', [
		'## Gates',
		'| gate | verdict | reviewed-commit | tree-id | artifact |',
		'|---|---|---|---|---|',
		`| plan-critic | APPROVE | ${reviewed} | ${tree} | 06-critic-review.md |`,
		`| implementation-review | APPROVE | ${reviewed} | ${tree} | 08b-implementation-review.md |`,
		`| final-critic | APPROVE | ${reviewed} | ${tree} | ${LAST} |`,
	]);
	const pair = [`reviewed-commit: ${reviewed}`, `tree-id: ${tree}`];
	for (const file of ARTIFACTS) write(file, [HEADING, ...pair]);
	write('10-pr-body.md', [`PR head: ${reviewed}`]);
	const args = ['--slug', 't1', '--reason', 'probe'];
	const script = `${SCRIPTS}/rebind-identities.mjs`;
	const rebind = () => run([NODE, script, repo, head, tree, ...args], repo);
	const wrapper = () =>
		run(bashCommand(`${SCRIPTS}/rebind-identities.sh`, ...args), repo);
	return {
		repo,
		dir,
		reviewed,
		head,
		tree,
		pair,
		write,
		read,
		rebind,
		wrapper,
	};
}

function expectRefused(box: ReturnType<typeof fixture>, message: string): void {
	const before = FILES.map(box.read);
	const result = box.rebind();
	expect(result.err).toContain(`rebind-identities: ${LAST}: ${message}`);
	expect(result.code).toBe(1);
	expect(FILES.map(box.read)).toEqual(before);
	expect(fs.readdirSync(box.dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
}

describe('rebind-identities live section and fences', () => {
	test('a fenced copy of the section is left unchanged', () => {
		const box = fixture();
		const copy = ['~~~', HEADING, ...box.pair, '~~~'];
		box.write(LAST, [...copy, HEADING, ...box.pair]);
		expect(box.rebind().code).toBe(0);
		const rebound = [
			...copy,
			HEADING,
			`reviewed-commit: ${box.head}`,
			`tree-id: ${box.tree}`,
		];
		expect(box.read(LAST)).toBe(`${rebound.join('\n')}\n`);
	}, 40_000);

	test('a fenced "## " line before the identity lines does not end the section', () => {
		const box = fixture();
		const fenced = ['```', '## main...origin/main', '```'];
		box.write(LAST, [HEADING, ...fenced, ...box.pair]);
		expect(box.rebind().code).toBe(0);
		expect(box.read(LAST)).toContain(`reviewed-commit: ${box.head}`);
	}, 40_000);

	test('two live sections are refused', () => {
		const box = fixture();
		box.write(LAST, [HEADING, ...box.pair, HEADING, ...box.pair]);
		expectRefused(box, `more than one ${HEADING}`);
	}, 40_000);

	test('a file with no section is refused', () => {
		const box = fixture();
		box.write(LAST, box.pair);
		expectRefused(box, `missing ${HEADING}`);
	}, 40_000);

	test('a section that is only inside a fence is refused', () => {
		const box = fixture();
		box.write(LAST, ['````', HEADING, ...box.pair, '```', '````']);
		expectRefused(box, `missing ${HEADING}`);
		// A run shorter than the opening one does not close the fence.
		box.write(LAST, ['````', '```', HEADING, ...box.pair, '```', '````']);
		expectRefused(box, `missing ${HEADING}`);
	}, 40_000);

	test('the PR head line is read in the whole body, fenced or not', () => {
		const box = fixture();
		box.write('10-pr-body.md', ['```', `PR head: ${box.reviewed}`, '```']);
		expect(box.rebind().code).toBe(0);
		expect(box.read('10-pr-body.md')).toContain(`PR head: ${box.head}`);
	}, 40_000);
});

// The wrapper starts `node` itself.
describe.skipIf(!Bun.which('node'))('rebind-identities.sh submodules', () => {
	test('an untracked file in a submodule is accepted', () => {
		const box = fixture(true);
		fs.writeFileSync(path.join(box.repo, 'sub', 'scratch.txt'), 'x\n');
		const result = box.wrapper();
		expect(result.err).toBe('');
		expect(result.code).toBe(0);
		expect(box.read(LAST)).toContain(`reviewed-commit: ${box.head}`);
	}, 40_000);

	test('a tracked edit in a submodule is refused', () => {
		const box = fixture(true);
		fs.writeFileSync(path.join(box.repo, 'sub', 'a.txt'), 'edited\n');
		const result = box.wrapper();
		expect(result.err).toContain('tracked changes must be committed');
		expect(result.code).toBe(1);
		expect(box.read(LAST)).toContain(`reviewed-commit: ${box.reviewed}`);
	}, 40_000);
});
