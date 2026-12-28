/**
 * AC9 (issue #4156) — rebind-identities must rebind the live identity pair
 * under `## Reviewed SHA / diff hash`, leave every earlier identity line
 * unchanged, and exit 0.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven against a throwaway repository whose HEAD tree
 * equals the reviewed tree (two commits, the second one empty). The three
 * gate artifacts carry the live pair plus an earlier review round, and the
 * earlier round is placed BEFORE the live section in one artifact and AFTER it
 * in the others, so a rebind that is not scoped to the live section cannot
 * pass.
 *
 * The refusal boundary is pinned too: a live section that holds NO identity
 * line has nothing to rebind, so the rebind must be refused and the artifact
 * left byte-for-byte unchanged.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/rebind-identities.mjs',
);
// The .mjs runs under node when the host has one and under bun otherwise;
// either way the file under test is the one in this tree.
const RUNNER = Bun.which('node') ?? process.execPath;

const SLUG = 't1';
const ARTIFACTS = [
	'06-critic-review.md',
	'08b-implementation-review.md',
	'09-final-critic.md',
];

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
	if (p.exitCode === null) throw new Error(`git ${args.join(' ')} was killed`);
	if (p.exitCode !== 0) throw new Error(p.stderr.toString());
	return p.stdout.toString().trim();
}

interface Fixture {
	repo: string;
	dir: string;
	old: string;
	oldTree: string;
	reviewed: string;
	head: string;
	tree: string;
}

/**
 * Build the repository and the trace:
 *   commit 0  the earlier review round (its own tree)
 *   commit 1  the reviewed commit (its tree is the tree under review)
 *   commit 2  an empty commit, so HEAD moves while the tree stays the same
 */
function fixture(earlierFirst: boolean): Fixture {
	const repo = canonicalMkdtemp('p4156-ac9-repo-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'ac9@example.invalid');
	git(repo, 'config', 'user.name', 'AC9');
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'one');
	const old = git(repo, 'rev-parse', 'HEAD');
	const oldTree = git(repo, 'rev-parse', 'HEAD^{tree}');
	fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'two');
	const reviewed = git(repo, 'rev-parse', 'HEAD');
	const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
	git(repo, 'commit', '-q', '--allow-empty', '-m', 'three');
	const head = git(repo, 'rev-parse', 'HEAD');

	const dir = path.join(repo, '.agents', 'issue-traces', SLUG);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, 'state.md'),
		[
			`# Trace State: ${SLUG}`,
			'protocol: 3.1.0',
			'phase: 5',
			'',
			'## Gates',
			'| gate | verdict | reviewed-commit | tree-id | artifact |',
			'|---|---|---|---|---|',
			`| plan-critic | APPROVE | ${reviewed} | ${tree} | 06-critic-review.md |`,
			`| implementation-review | APPROVE | ${reviewed} | ${tree} | 08b-implementation-review.md |`,
			`| final-critic | APPROVE | ${reviewed} | ${tree} | 09-final-critic.md |`,
			'',
		].join('\n'),
	);
	const earlier = [
		'## Round 1 (record only)',
		`reviewed-commit: ${old}`,
		`tree-id: ${oldTree}`,
	];
	const live = [
		'## Reviewed SHA / diff hash',
		`reviewed-commit: ${reviewed}`,
		`tree-id: ${tree}`,
	];
	for (const [index, file] of ARTIFACTS.entries()) {
		const body =
			index === 0 ? [...earlier, '', ...live] : [...live, '', ...earlier];
		fs.writeFileSync(path.join(dir, file), `${body.join('\n')}\n`);
	}
	fs.writeFileSync(
		path.join(dir, '10-pr-body.md'),
		`# PR\n\n## Merge status\nPR head: ${reviewed}\n`,
	);
	return { repo, dir, old, oldTree, reviewed, head, tree };
}

function rebind(box: Fixture): { code: number; out: string; err: string } {
	const p = Bun.spawnSync({
		cmd: [
			RUNNER,
			SCRIPT,
			box.repo,
			box.head,
			box.tree,
			'--slug',
			SLUG,
			'--reason',
			'probe',
		],
		cwd: box.repo,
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

describe('rebind-identities live-section rebinding (AC9)', () => {
	test('the live pair is rebound and the earlier round kept', () => {
		const box = fixture(true);
		const result = rebind(box);
		expect(result.code, 'AC9-DEFECT: the rebind was refused').toBe(0);
		for (const file of ARTIFACTS) {
			const content = fs.readFileSync(path.join(box.dir, file), 'utf8');
			const commits = content
				.split('\n')
				.filter((line) => line.startsWith('reviewed-commit: '));
			const trees = content
				.split('\n')
				.filter((line) => line.startsWith('tree-id: '));
			// Exactly two identity lines per artifact: the earlier round keeps
			// its own values and the live pair is rebound.
			expect(
				commits,
				`AC9-CONTRACT: ${file} lost an identity line`,
			).toHaveLength(2);
			expect(commits, `AC9-CONTRACT: ${file} lost the earlier round`).toContain(
				`reviewed-commit: ${box.old}`,
			);
			expect(
				commits,
				`AC9-DEFECT: ${file} did not get the live pair`,
			).toContain(`reviewed-commit: ${box.head}`);
			expect(trees, `AC9-CONTRACT: ${file} lost an identity line`).toHaveLength(
				2,
			);
			expect(trees, `AC9-CONTRACT: ${file} lost the earlier round`).toContain(
				`tree-id: ${box.oldTree}`,
			);
			expect(trees, `AC9-DEFECT: ${file} did not get the live tree`).toContain(
				`tree-id: ${box.tree}`,
			);
		}
		const body = fs.readFileSync(path.join(box.dir, '10-pr-body.md'), 'utf8');
		expect(body, 'AC9-DEFECT: the PR head was not rebound').toContain(
			`PR head: ${box.head}`,
		);
		const state = fs.readFileSync(path.join(box.dir, 'state.md'), 'utf8');
		expect(state, 'AC9-DEFECT: no rebind row was appended').toContain(
			`| plan-critic | APPROVE | ${box.head} | ${box.tree} | 06-critic-review.md rebind(probe) |`,
		);
	}, 20_000);

	test('a live section with two identity lines is refused', () => {
		const box = fixture(true);
		const target = path.join(box.dir, '06-critic-review.md');
		const before = fs.readFileSync(target, 'utf8');
		fs.writeFileSync(
			target,
			before.replace(
				`reviewed-commit: ${box.reviewed}`,
				`reviewed-commit: ${box.reviewed}\nreviewed-commit: ${box.reviewed}`,
			),
		);
		const broken = fs.readFileSync(target, 'utf8');
		expect(broken, 'fixture: the live section was not duplicated').not.toBe(
			before,
		);
		const result = rebind(box);
		expect(result.code, 'AC9-CONTRACT: the broken artifact was taken').not.toBe(
			0,
		);
		expect(
			fs.readFileSync(target, 'utf8'),
			'AC9-CONTRACT: the artifact was left unchanged',
		).toBe(broken);
	}, 20_000);

	test('a live section with no identity line is refused', () => {
		const box = fixture(true);
		const target = path.join(box.dir, '06-critic-review.md');
		const before = fs.readFileSync(target, 'utf8');
		// The live section is there, but it holds no identity line: there is
		// nothing to rebind, so the artifact must be refused untouched.
		fs.writeFileSync(
			target,
			before.replace(
				`reviewed-commit: ${box.reviewed}\ntree-id: ${box.tree}\n`,
				'',
			),
		);
		const broken = fs.readFileSync(target, 'utf8');
		expect(
			broken,
			'fixture: the live identity lines were not removed',
		).not.toBe(before);
		expect(
			broken,
			'fixture: the live section was removed with its identity lines',
		).toContain('## Reviewed SHA / diff hash');
		const result = rebind(box);
		expect(
			result.code,
			'AC9-CONTRACT: the artifact with no live identity was taken',
		).not.toBe(0);
		expect(
			fs.readFileSync(target, 'utf8'),
			'AC9-CONTRACT: the artifact was left unchanged',
		).toBe(broken);
	}, 20_000);

	test('an artifact with only the live pair is rebound', () => {
		const box = fixture(true);
		for (const file of ARTIFACTS) {
			const target = path.join(box.dir, file);
			const content = fs.readFileSync(target, 'utf8');
			fs.writeFileSync(
				target,
				content
					.replace(
						`## Round 1 (record only)\nreviewed-commit: ${box.old}\ntree-id: ${box.oldTree}\n`,
						'',
					)
					.replace(/\n\n+/g, '\n'),
			);
		}
		const result = rebind(box);
		expect(result.code, 'control: the ordinary rebind was refused').toBe(0);
		for (const file of ARTIFACTS) {
			const content = fs.readFileSync(path.join(box.dir, file), 'utf8');
			expect(content, 'control: the live pair was not rebound').toContain(
				`reviewed-commit: ${box.head}`,
			);
			expect(content, 'control: an earlier round was left').not.toContain(
				`reviewed-commit: ${box.old}`,
			);
		}
	}, 20_000);
});
