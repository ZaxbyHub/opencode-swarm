/**
 * Issue #4156: `rebind-identities.sh` and `trace-check.sh merge-identity` must
 * compare the whole work tree and the real bytes, from any directory in it,
 * whatever Git is configured to show. Every run starts in a subdirectory with
 * `diff.relative` set.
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
const IN = `${SUB}/in.txt`;
const LINK = 'link';
const SLUG = 'issue-1';
const ARTIFACTS = [
	'06-critic-review.md',
	'08b-implementation-review.md',
	'09-final-critic.md',
];
const LINES = Array.from({ length: 12 }, (_, i) => `${i + 1}\n`);

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function run(cmd: string[], cwd: string, env: Record<string, string> = {}) {
	const p = Bun.spawnSync({
		cmd,
		cwd,
		env: { ...process.env, ...env },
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

/** Point the gitlink at a commit id made of one repeated digit; no clone. */
const link = (dir: string, digit: string) =>
	git(
		dir,
		'update-index',
		'--add',
		'--cacheinfo',
		`160000,${digit.repeat(40)},${LINK}`,
	);

interface Change {
	files?: Record<string, string>;
	gitlink?: string;
}

function commit(dir: string, { files = {}, gitlink }: Change): string {
	for (const [name, content] of Object.entries(files))
		fs.writeFileSync(path.join(dir, name), content);
	git(dir, 'add', '-A');
	if (gitlink) link(dir, gitlink);
	git(dir, 'commit', '-q', '--allow-empty', '-m', 'change');
	return git(dir, 'rev-parse', 'HEAD');
}

/** A repository with one committed subdirectory and one gitlink. */
function repo() {
	const dir = canonicalMkdtemp('p4156 root repo-');
	roots.push(dir);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'root@example.invalid');
	git(dir, 'config', 'user.name', 'Root');
	git(dir, 'config', 'core.autocrlf', 'false');
	git(dir, 'config', 'diff.relative', 'true');
	fs.mkdirSync(path.join(dir, SUB));
	fs.mkdirSync(path.join(dir, LINK));
	const base = commit(dir, {
		files: { 'root.txt': 'base\n', 'lines.txt': LINES.join(''), [IN]: 'a\n' },
		gitlink: '1',
	});
	return { dir, sub: path.join(dir, SUB), base };
}

const config = (dir: string, values: Record<string, string>) => {
	for (const [key, value] of Object.entries(values))
		git(dir, 'config', key, value);
};

/** A textconv driver that prints the same text for any content of root.txt. */
function textconv(dir: string) {
	config(dir, { 'diff.same.textconv': 'echo same #' });
	fs.writeFileSync(
		path.join(dir, '.git/info/attributes'),
		'root.txt diff=same\n',
	);
}

/** A trace whose three approvals bind the commit before an empty HEAD commit. */
function traced() {
	const box = repo();
	fs.appendFileSync(path.join(box.dir, '.git/info/exclude'), '.agents/\n');
	const reviewed = commit(box.dir, { files: { 'root.txt': 'reviewed\n' } });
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

const editRoot = (dir: string) =>
	fs.writeFileSync(path.join(dir, 'root.txt'), 'uncommitted\n');

interface RebindCase {
	name: string;
	hide?: (dir: string) => void;
	change?: (dir: string) => void;
	/** Whether a plain `git diff --quiet HEAD` misses the change on this Git. */
	plainMisses?: boolean;
	/** Text that the non-quiet patch must not show while the change is hidden. */
	patchHides?: string;
}

/** Git 2.46 and later trust the exit code of an external diff driver. */
function trustsDriverExitCode(): boolean {
	const found = /(\d+)\.(\d+)/.exec(git(SCRIPTS, '--version'));
	if (!found) throw new Error('unreadable git version');
	const [major, minor] = [Number(found[1]), Number(found[2])];
	return major > 2 || (major === 2 && minor >= 46);
}

/** Older Git, for example 2.43, ignores textconv under --quiet. */
function quietDiffUsesTextconv(): boolean {
	const { dir } = repo();
	textconv(dir);
	editRoot(dir);
	const { code } = run(['git', 'diff', '--quiet', 'HEAD', '--'], dir);
	if (code !== 0 && code !== 1)
		throw new Error(`git diff --quiet exited with ${code}`);
	return code === 0;
}

const rebindCases: RebindCase[] = [
	{ name: 'diff.relative' },
	{
		name: 'a textconv driver',
		hide: textconv,
		plainMisses: quietDiffUsesTextconv(),
		patchHides: 'uncommitted',
	},
	{
		name: 'a trusted external diff driver',
		hide: (dir) =>
			config(dir, {
				'diff.external': 'true',
				'diff.trustExitCode': 'true',
			}),
		plainMisses: trustsDriverExitCode(),
	},
	{
		name: 'diff.ignoreSubmodules=all',
		hide: (dir) => config(dir, { 'diff.ignoreSubmodules': 'all' }),
		change: (dir) => link(dir, '2'),
	},
	{
		name: 'an fsmonitor hook that reports no change',
		hide: (dir) => {
			fs.writeFileSync(
				path.join(dir, '.git/quiet.sh'),
				"#!/bin/sh\nprintf 'token\\0'\n",
				{ mode: 0o755 },
			);
			config(dir, {
				'core.fsmonitor': '.git/quiet.sh',
				'core.fsmonitorHookVersion': '2',
			});
			git(dir, 'update-index', '--fsmonitor');
			git(dir, 'status', '--porcelain');
		},
	},
	{
		name: 'a replace ref on the HEAD tree',
		hide: (dir) => {
			const tree = git(dir, 'rev-parse', 'HEAD^{tree}');
			editRoot(dir);
			git(dir, 'add', 'root.txt');
			git(dir, 'replace', tree, git(dir, 'write-tree'));
			fs.writeFileSync(path.join(dir, 'root.txt'), 'reviewed\n');
			git(dir, '--no-replace-objects', 'reset', '-q', 'HEAD');
		},
	},
];

describe('rebind-identities.sh refuses a change that Git could hide', () => {
	for (const item of rebindCases) {
		const { name, hide, change = editRoot, plainMisses = true } = item;
		const { patchHides } = item;

		test(`refuses a change behind ${name}`, () => {
			const box = traced();
			hide?.(box.dir);
			const before = fs.readFileSync(box.state, 'utf8');
			change(box.dir);
			if (patchHides)
				expect(
					git(box.dir, 'diff', 'HEAD', '--', 'root.txt'),
					'fixture: the textconv driver is not active',
				).not.toContain(patchHides);
			if (plainMisses && hide)
				expect(
					run(['git', 'diff', '--quiet', 'HEAD', '--'], box.dir).code,
					'fixture: plain git diff saw the change',
				).toBe(0);

			const result = rebind(box.sub);

			expect(result.code, 'the uncommitted change was accepted').toBe(1);
			expect(result.err).toContain(REFUSED);
			expect(fs.readFileSync(box.state, 'utf8')).toBe(before);
		}, 60_000);

		test(`rebinds a clean work tree with ${name}`, () => {
			const box = traced();
			hide?.(box.dir);

			const result = rebind(box.sub);

			expect({ code: result.code, err: result.err }).toEqual({
				code: 0,
				err: '',
			});
			expect(fs.readFileSync(box.state, 'utf8')).toContain(box.head);
		}, 60_000);
	}
});

const inserted = (after: number) =>
	[...LINES.slice(0, after), 'new\n', ...LINES.slice(after)].join('');

interface MergeCase {
	name: string;
	hide?: (dir: string) => void;
	env?: Record<string, string>;
	head?: Change;
	/** A squash that is not the reviewed change. */
	other?: Change;
	/** Stand the reviewed squash in for the other one with a replace ref. */
	replaced?: boolean;
}

const plainHead: Change = { files: { [IN]: 'b\n' } };
const extraRoot: Change = { files: { [IN]: 'b\n', 'root.txt': 'x\n' } };
const extraLink: Change = { files: { [IN]: 'b\n' }, gitlink: '2' };

const mergeCases: MergeCase[] = [
	{ name: 'diff.relative' },
	{
		name: 'a textconv driver',
		hide: textconv,
		head: { files: { [IN]: 'b\n', 'root.txt': 'reviewed\n' } },
		other: { files: { [IN]: 'b\n', 'root.txt': 'other\n' } },
	},
	{
		name: 'diff.ignoreSubmodules=all',
		hide: (dir) => config(dir, { 'diff.ignoreSubmodules': 'all' }),
		other: extraLink,
	},
	{
		name: 'diff.submodule=log',
		hide: (dir) => config(dir, { 'diff.submodule': 'log' }),
		other: extraLink,
	},
	{
		name: 'diff.context=0',
		hide: (dir) => config(dir, { 'diff.context': '0' }),
		head: { files: { 'lines.txt': inserted(2) } },
		other: { files: { 'lines.txt': inserted(8) } },
	},
	{
		name: 'GIT_DIFF_OPTS',
		env: { GIT_DIFF_OPTS: '--unified=0' },
		head: { files: { 'lines.txt': inserted(2) } },
		other: { files: { 'lines.txt': inserted(8) } },
	},
	{ name: 'a replace ref on the squash', replaced: true },
	{
		name: 'color.ui=always',
		hide: (dir) => config(dir, { 'color.ui': 'always' }),
	},
];

/** `head` is reviewed on a branch; `squash` is what `main` gets from the base. */
function identity(item: MergeCase, same: boolean) {
	const { hide, env, head = plainHead, other = extraRoot, replaced } = item;
	const box = repo();
	git(box.dir, 'checkout', '-q', '-b', 'feature');
	const reviewed = commit(box.dir, head);
	git(box.dir, 'checkout', '-q', 'main');
	const squash = commit(box.dir, same ? head : other);
	if (replaced && !same) {
		git(box.dir, 'checkout', '-q', '-b', 'twin', box.base);
		git(box.dir, 'replace', squash, commit(box.dir, head));
	}
	hide?.(box.dir);
	return run(
		bashCommand(
			path.join(SCRIPTS, 'trace-check.sh'),
			'merge-identity',
			box.base,
			reviewed,
			squash,
		),
		box.sub,
		env,
	);
}

describe('trace-check.sh merge-identity compares the real changes', () => {
	for (const item of mergeCases) {
		test(`refuses another change behind ${item.name}`, () => {
			const result = identity(item, false);

			expect(result.code, 'the difference was not seen').toBe(1);
			expect(result.err).toContain('stable patch IDs differ');
		}, 60_000);

		test(`accepts an identical squash with ${item.name}`, () => {
			const result = identity(item, true);

			expect({ code: result.code, err: result.err }).toEqual({
				code: 0,
				err: '',
			});
			expect(result.out).toContain('merge-identity-v1 ');
		}, 60_000);
	}
});
