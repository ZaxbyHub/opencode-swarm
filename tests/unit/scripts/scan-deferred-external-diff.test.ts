/**
 * AC13 (issue #4156) — when an external diff driver (`diff.external` or
 * `GIT_EXTERNAL_DIFF`) succeeds with empty output while a staged deferred-work
 * marker exists, `scan-deferred.sh` must report the marker and exit non-zero.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven against throwaway git repositories. Both variables
 * are covered: the repository setting `diff.external` and the environment
 * variable `GIT_EXTERNAL_DIFF`. The marker literal is assembled from two
 * halves so this file's own added lines never carry a contiguous marker token
 * (the scanner scans its maintainer's diffs too).
 *
 * The fixture self-check proves the driver really succeeds with empty output
 * (`git diff` exits 0 and prints nothing), so a RED is the scanner reading an
 * empty diff as clean and not a fixture whose driver misbehaved.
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

// A driver that succeeds and prints nothing: the diff it produces is empty.
const DRIVER = 'true';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function gitRaw(cwd: string, args: string[], env: Record<string, string> = {}) {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		env: { ...process.env, ...env },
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
	const result = gitRaw(cwd, args);
	if (result.code !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${result.err}`);
	return result.out.trim();
}

/** A repository with one base commit and a staged file holding the marker. */
function repoWithStagedMarker(): string {
	const dir = canonicalMkdtemp('p4156-ac13-repo-');
	roots.push(dir);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'ac13@example.invalid');
	git(dir, 'config', 'user.name', 'AC13');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	fs.writeFileSync(path.join(dir, 'new-module.ts'), `${MARKER_LINE}\n`);
	git(dir, 'add', '-A');
	return dir;
}

function scan(
	dir: string,
	env: Record<string, string> = {},
): {
	code: number;
	out: string;
	err: string;
	all: string;
} {
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, 'main'),
		cwd: dir,
		env: { ...process.env, ...env },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	const out = p.stdout.toString();
	const err = p.stderr.toString();
	return { code: p.exitCode, out, err, all: `${out}\n${err}` };
}

describe('scan-deferred.sh external diff driver (AC13)', () => {
	test('control: a staged marker is reported', () => {
		const dir = repoWithStagedMarker();
		const diff = gitRaw(dir, ['diff', 'main']);
		expect(diff.code, 'fixture: the diff did not run').toBe(0);
		expect(diff.out, 'fixture: the diff was empty').not.toBe('');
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

	test('diff.external: an empty driver hides the marker', () => {
		const dir = repoWithStagedMarker();
		git(dir, 'config', 'diff.external', DRIVER);
		// Fixture self-check: the driver succeeds and the diff is empty.
		const diff = gitRaw(dir, ['diff', 'main']);
		expect(diff.code, 'fixture: the driver did not succeed').toBe(0);
		expect(diff.out, 'fixture: the driver printed output').toBe('');
		const result = scan(dir);
		expect(result.code, 'AC13-DEFECT: the marker was not reported').not.toBe(0);
		expect(result.all, 'AC13-DEFECT: the marker was not reported').toContain(
			`${MARK}: not implemented`,
		);
		expect(result.out, 'AC13-DEFECT: the scan reported clean').not.toContain(
			'clean',
		);
	}, 20_000);

	test('GIT_EXTERNAL_DIFF: an empty driver hides the marker', () => {
		const dir = repoWithStagedMarker();
		const env = { GIT_EXTERNAL_DIFF: DRIVER };
		// Fixture self-check: the driver succeeds and the diff is empty.
		const diff = gitRaw(dir, ['diff', 'main'], env);
		expect(diff.code, 'fixture: the driver did not succeed').toBe(0);
		expect(diff.out, 'fixture: the driver printed output').toBe('');
		const result = scan(dir, env);
		expect(result.code, 'AC13-DEFECT: the marker was not reported').not.toBe(0);
		expect(result.all, 'AC13-DEFECT: the marker was not reported').toContain(
			`${MARK}: not implemented`,
		);
		expect(result.out, 'AC13-DEFECT: the scan reported clean').not.toContain(
			'clean',
		);
	}, 20_000);
});
