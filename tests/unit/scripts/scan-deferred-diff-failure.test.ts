/**
 * AC12 (issue #4156) — when `git diff` fails while `scan-deferred.sh` is
 * scanning, the script must exit non-zero without printing the clean line.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven against throwaway git repositories. The marker
 * literal is assembled from two halves so this file's own added lines never
 * carry a contiguous marker token (the scanner scans its maintainer's diffs
 * too).
 *
 * The failing diff is produced by removing the base commit's tree object:
 * `git diff` then fails with `bad tree object` under any flag set, so the
 * failure still reaches a scanner that runs the diff with `--no-ext-diff`
 * and `--no-color`. The issue's own trigger — an external diff driver that
 * cannot start — is bypassed by `--no-ext-diff`, so a correct fix would no
 * longer fail on it. The fixture self-checks prove the diff really fails
 * both plain and under those flags, so a RED is the scanner swallowing the
 * failure and not a fixture that failed to break the diff.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/scan-deferred.sh',
);

// Assembled from halves: this file must not carry a contiguous marker token.
const MARK = 'TO' + 'DO';
const MARKER_LINE = `// ${MARK}: not implemented`;

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function gitRaw(cwd: string, ...args: string[]) {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

function git(cwd: string, ...args: string[]): string {
	const result = gitRaw(cwd, ...args);
	if (result.code !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${result.err}`);
	return result.out.trim();
}

/** A repository with one base commit and a staged file holding the marker. */
function repoWithStagedMarker(): string {
	const dir = canonicalMkdtemp('p4156-ac12-repo-');
	roots.push(dir);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'ac12@example.invalid');
	git(dir, 'config', 'user.name', 'AC12');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	fs.writeFileSync(path.join(dir, 'new-module.ts'), `${MARKER_LINE}\n`);
	git(dir, 'add', '-A');
	return dir;
}

/**
 * Remove the base commit's tree object, so every `git diff` against it fails
 * with `bad tree object` under any flag set, external diff drivers and
 * forced colour included.
 */
function breakBaseDiff(dir: string): void {
	const tree = git(dir, 'rev-parse', 'main^{tree}');
	const objects = path.join(dir, '.git', 'objects');
	fs.rmSync(path.join(objects, tree.slice(0, 2), tree.slice(2)));
}

function scan(dir: string): {
	code: number;
	out: string;
	err: string;
	all: string;
} {
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, 'main'),
		cwd: dir,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	const out = p.stdout.toString();
	const err = p.stderr.toString();
	return { code: p.exitCode, out, err, all: `${out}\n${err}` };
}

describe('scan-deferred.sh failed diff (AC12)', () => {
	test('control: the same fixture with a working diff', () => {
		const dir = repoWithStagedMarker();
		const diff = gitRaw(dir, 'diff', 'main');
		expect(diff.code, 'fixture: the diff did not run').toBe(0);
		const result = scan(dir);
		expect(result.code, 'control: a staged marker was not reported').not.toBe(
			0,
		);
		expect(result.all, 'control: a staged marker was not reported').toContain(
			`${MARK}: not implemented`,
		);
		expect(result.out, 'control: the scan reported clean').not.toContain(
			'clean',
		);
	}, 20_000);

	test('a failed git diff is not reported as clean', () => {
		const dir = repoWithStagedMarker();
		breakBaseDiff(dir);
		// Fixture self-check: the diff really fails, plain and with the
		// external-diff and colour neutralisation a correct fix adds.
		const plain = gitRaw(dir, 'diff', 'main');
		expect(plain.code, 'fixture: the diff did not fail').not.toBe(0);
		const neutral = gitRaw(
			dir,
			'-c',
			'color.ui=false',
			'diff',
			'--no-ext-diff',
			'--no-color',
			'main',
			'--',
		);
		expect(neutral.code, 'fixture: the neutralised diff did not fail').not.toBe(
			0,
		);
		const result = scan(dir);
		expect(result.code, 'AC12-DEFECT: the failed diff read as clean').not.toBe(
			0,
		);
		expect(result.out, 'AC12-DEFECT: the clean line was printed').not.toContain(
			'clean',
		);
		expect(result.err, 'AC12-DEFECT: no scanner failure diagnostic').toMatch(
			/^scan-deferred: /m,
		);
	}, 20_000);
});
