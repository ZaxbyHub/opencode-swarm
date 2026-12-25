/**
 * `scan-deferred.sh` (issue #4156): the scan covers the whole work tree from any
 * directory in it. `git ls-files --others` lists only the current directory, and
 * `diff.relative` narrows the diff to it.
 *
 * The marker is assembled from two halves so this file never carries it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBash } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/scan-deferred.sh',
);
const MARK = 'TO' + 'DO';
const CLEAN_LINE = 'scan-deferred: clean';
const SUB = 'sub dir';

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function run(cmd: string[], cwd: string, env = process.env) {
	const p = Bun.spawnSync({
		cmd,
		cwd,
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	if (p.exitCode === null) throw new Error(`${cmd.join(' ')} was killed`);
	const [out, err] = [p.stdout.toString(), p.stderr.toString()];
	return { code: p.exitCode, out, err };
}

function git(cwd: string, ...args: string[]): string {
	const result = run(['git', ...args], cwd);
	if (result.code !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${result.err}`);
	return result.out;
}

function temp(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	roots.push(dir);
	return dir;
}

/** A repository, with a space in its path, holding one committed subdirectory. */
function repo(): string {
	const dir = temp('p4156 wd repo-');
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'wd@example.invalid');
	git(dir, 'config', 'user.name', 'Wd');
	git(dir, 'config', 'core.autocrlf', 'false');
	fs.mkdirSync(path.join(dir, SUB));
	fs.writeFileSync(path.join(dir, SUB, 'kept.txt'), 'base\n');
	fs.writeFileSync(path.join(dir, 'root.txt'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	return dir;
}

/** Scan from `cwd`; `stub` is a `git` that comes first on the script's PATH. */
function scan(cwd: string, stub?: string) {
	// The real git is resolved before the stand-in directory goes on PATH.
	const launch = [
		'export PATH="/usr/bin:/bin:$PATH"',
		'WD_REAL_GIT="$(command -v git)"; export WD_REAL_GIT',
		'if [ -n "$1" ]; then d="$1"; command -v cygpath >/dev/null && d="$(cygpath -u "$d")"; PATH="$d:$PATH"; fi',
		'shift; exec bash "$@"',
	].join('; ');
	const shim = stub === undefined ? '' : temp('p4156-wd-tool-');
	if (stub !== undefined)
		fs.writeFileSync(path.join(shim, 'git'), stub, { mode: 0o755 });
	return run([resolveBash(), '-c', launch, 'bash', shim, SCRIPT, 'main'], cwd);
}

const outcome = (result: ReturnType<typeof scan>) => ({
	code: result.code,
	clean: result.out.includes(CLEAN_LINE),
});

describe('a scan started below the top of the work tree', () => {
	test('reports an untracked marker at the root', () => {
		const dir = repo();
		fs.writeFileSync(path.join(dir, 'new file.ts'), `// ${MARK}: outside\n`);

		const result = scan(path.join(dir, SUB));

		expect(outcome(result), 'the untracked marker was missed').toEqual({
			code: 1,
			clean: false,
		});
		expect(result.err).toContain(`new file.ts:1:// ${MARK}: outside`);
	}, 30_000);

	test('reports a tracked marker outside it with diff.relative set', () => {
		const dir = repo();
		git(dir, 'config', 'diff.relative', 'true');
		fs.writeFileSync(path.join(dir, 'root.txt'), `base\n// ${MARK}: tracked\n`);
		expect(
			git(path.join(dir, SUB), 'diff', 'main'),
			'fixture: diff.relative did not narrow the diff',
		).toBe('');

		const result = scan(path.join(dir, SUB));

		expect(outcome(result), 'the tracked marker was missed').toEqual({
			code: 1,
			clean: false,
		});
		expect(result.err).toContain(`+// ${MARK}: tracked`);
	}, 30_000);

	test('keeps a clean repository clean', () => {
		const dir = repo();
		fs.writeFileSync(path.join(dir, 'new file.ts'), 'ordinary\n');

		expect(outcome(scan(path.join(dir, SUB)))).toEqual({
			code: 0,
			clean: true,
		});
	}, 30_000);

	// What the stand-in does for the lookup, and the refusal that must follow.
	for (const [name, answer, message] of [
		['cannot be found', 'exit 128', 'could not find the top'],
		[
			'cannot be entered',
			'echo /p4156-no-such-directory; exit 0',
			'could not enter the top',
		],
	]) {
		test(`refuses when the top of the work tree ${name}`, () => {
			const dir = repo();
			const fired = path.join(temp('p4156-wd-state-'), 'fired');
			const stub = [
				'#!/usr/bin/env bash',
				'if [ "$*" = "rev-parse --show-toplevel" ]; then',
				`  echo x > '${fired.replaceAll('\\', '/')}'`,
				`  ${answer}`,
				'fi',
				'exec "$WD_REAL_GIT" "$@"',
				'',
			].join('\n');

			const result = scan(path.join(dir, SUB), stub);

			expect(outcome(result), 'the failed step was not refused').toEqual({
				code: 2,
				clean: false,
			});
			expect(result.err).toContain(`scan-deferred: ${message}`);
			expect(fs.existsSync(fired), 'fixture: the lookup was not reached').toBe(
				true,
			);
		}, 30_000);
	}
});
