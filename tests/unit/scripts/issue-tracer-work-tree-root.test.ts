/**
 * Issue #4156: with `diff.relative` set, `git diff` run in a subdirectory omits
 * every change outside it. `rebind-identities.sh` and `trace-check.sh
 * merge-identity` must compare the whole work tree from any directory in it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPTS = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts',
);
const REFUSED = 'rebind-identities: tracked changes must be committed';
const SUB = 'sub dir';
const SLUG = 'issue-1';
const ARTIFACTS = [
	'06-critic-review.md',
	'08b-implementation-review.md',
	'09-final-critic.md',
];

const roots: string[] = [];
afterAll(() => {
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
		timeout: 35_000,
	});
	if (p.exitCode === null) throw new Error(`${cmd.join(' ')} was killed`);
	const [out, err] = [p.stdout.toString(), p.stderr.toString()];
	return { code: p.exitCode, out, err };
}

function git(cwd: string, ...args: string[]): string {
	const result = run(['git', ...args], cwd);
	if (result.code !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${result.err}`);
	return result.out.trim();
}

function commit(dir: string, files: Record<string, string>): string {
	for (const [name, content] of Object.entries(files))
		fs.writeFileSync(path.join(dir, name), content);
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '--allow-empty', '-m', 'change');
	return git(dir, 'rev-parse', 'HEAD');
}

/** A repository with `diff.relative` set and one committed subdirectory. */
function repo() {
	const dir = canonicalMkdtemp('p4156 root repo-');
	roots.push(dir);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'root@example.invalid');
	git(dir, 'config', 'user.name', 'Root');
	git(dir, 'config', 'core.autocrlf', 'false');
	git(dir, 'config', 'diff.relative', 'true');
	fs.mkdirSync(path.join(dir, SUB));
	const base = commit(dir, { 'root.txt': 'base\n', [`${SUB}/in.txt`]: 'a\n' });
	return { dir, sub: path.join(dir, SUB), base };
}

/** A trace whose three approvals bind the commit before an empty HEAD commit. */
function traced() {
	const box = repo();
	fs.mkdirSync(path.join(box.dir, '.git/info'), { recursive: true });
	fs.appendFileSync(path.join(box.dir, '.git/info/exclude'), '.agents/\n');
	const reviewed = commit(box.dir, { 'root.txt': 'reviewed\n' });
	const tree = git(box.dir, 'rev-parse', 'HEAD^{tree}');
	const head = commit(box.dir, {});
	const trace = path.join(box.dir, '.agents/issue-traces', SLUG);
	fs.mkdirSync(trace, { recursive: true });
	const rows = ['plan-critic', 'implementation-review', 'final-critic'].map(
		(gate, i) =>
			`| ${gate} | APPROVE | ${reviewed} | ${tree} | ${ARTIFACTS[i]} |`,
	);
	fs.writeFileSync(
		path.join(trace, 'state.md'),
		`## Gates\n| gate | verdict | reviewed-commit | tree-id | artifact |\n|---|---|---|---|---|\n${rows.join('\n')}\n`,
	);
	for (const file of ARTIFACTS)
		fs.writeFileSync(
			path.join(trace, file),
			`## Reviewed SHA / diff hash\nreviewed-commit: ${reviewed}\ntree-id: ${tree}\n`,
		);
	fs.writeFileSync(path.join(trace, '10-pr-body.md'), `PR head: ${reviewed}\n`);
	return { ...box, head, state: path.join(trace, 'state.md') };
}

const rebind = (cwd: string) =>
	run(
		bashCommand(
			path.join(SCRIPTS, 'rebind-identities.sh'),
			'--slug',
			SLUG,
			'--reason',
			'probe',
		),
		cwd,
	);

describe('rebind-identities.sh from a subdirectory', () => {
	test('refuses an uncommitted change at the root', () => {
		const box = traced();
		const before = fs.readFileSync(box.state, 'utf8');
		fs.writeFileSync(path.join(box.dir, 'root.txt'), 'uncommitted\n');

		const result = rebind(box.sub);

		expect(result.code, 'the uncommitted change was accepted').toBe(1);
		expect(result.err).toContain(REFUSED);
		expect(fs.readFileSync(box.state, 'utf8')).toBe(before);
	}, 60_000);

	test('rebinds a clean work tree', () => {
		const box = traced();

		const result = rebind(box.sub);

		expect({ code: result.code, err: result.err }).toEqual({
			code: 0,
			err: '',
		});
		expect(fs.readFileSync(box.state, 'utf8')).toContain(box.head);
	}, 60_000);
});

/** `head` changes the subdirectory; `squash` applies `files` to the same base. */
function identity(files: Record<string, string>) {
	const box = repo();
	git(box.dir, 'checkout', '-q', '-b', 'feature');
	const head = commit(box.dir, { [`${SUB}/in.txt`]: 'b\n' });
	git(box.dir, 'checkout', '-q', 'main');
	const squash = commit(box.dir, files);
	return run(
		bashCommand(
			path.join(SCRIPTS, 'trace-check.sh'),
			'merge-identity',
			box.base,
			head,
			squash,
		),
		box.sub,
	);
}

describe('trace-check.sh merge-identity from a subdirectory', () => {
	test('refuses a squash that also changes the root', () => {
		const result = identity({ [`${SUB}/in.txt`]: 'b\n', 'root.txt': 'x\n' });

		expect(result.code, 'the extra root change was not seen').toBe(1);
		expect(result.err).toContain('stable patch IDs differ');
	}, 60_000);

	test('accepts an identical squash', () => {
		const result = identity({ [`${SUB}/in.txt`]: 'b\n' });

		expect(result.code).toBe(0);
		expect(result.out).toContain('merge-identity-v1 ');
	}, 60_000);
});
