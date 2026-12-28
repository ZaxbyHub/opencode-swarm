/**
 * `scan-deferred.sh` (issue #4156): untracked entries that are not plain files,
 * the scan's own temporary folder and the trace folder.
 *
 * The real script runs against throwaway repositories. The marker is assembled
 * from two halves so this file never carries it.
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

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function run(cmd: string[], cwd?: string, env = process.env) {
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

function write(dir: string, name: string, content: string): void {
	fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
	fs.writeFileSync(path.join(dir, name), content);
}

function repo(untracked: Record<string, string> = {}): string {
	const dir = temp('p4156-entry-repo-');
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'entry@example.invalid');
	git(dir, 'config', 'user.name', 'Entry');
	git(dir, 'config', 'core.autocrlf', 'false');
	write(dir, 'README.md', 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	for (const [name, content] of Object.entries(untracked))
		write(dir, name, content);
	return dir;
}

/** The spelling of a native path inside the shell under test. */
function toShellPath(native: string): string {
	if (process.platform !== 'win32') return native;
	const cygpath = '/usr/bin/cygpath -u "$1"';
	const p = run([resolveBash(), '-c', cygpath, 'bash', native]);
	if (p.code !== 0) throw new Error(`cygpath failed for ${native}`);
	return p.out.trim();
}

/** Scan `dir`; `tools` are scripts that come first on the script's PATH. */
function scan(
	dir: string,
	tools: Record<string, string> = {},
	env: Record<string, string> = {},
) {
	const shim = temp('p4156-entry-tool-');
	for (const [name, body] of Object.entries(tools))
		fs.writeFileSync(path.join(shim, name), `#!/usr/bin/env bash\n${body}\n`, {
			mode: 0o755,
		});
	const launch = 'export PATH="$1:/usr/bin:/bin:$PATH"; shift; exec bash "$@"';
	return run(
		[
			resolveBash(),
			'-c',
			launch,
			'bash',
			toShellPath(shim),
			toShellPath(SCRIPT),
			'main',
		],
		dir,
		{ ...process.env, ...env },
	);
}

/** Where Windows refuses a native link, Git Bash still makes and reads its own. */
function link(target: string, at: string, type: 'file' | 'dir' = 'file'): void {
	try {
		fs.symlinkSync(target, at, type);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
		const ln = 'MSYS=winsymlinks:sys /usr/bin/ln -s -- "$1" "$2"';
		const made = run(
			[resolveBash(), '-c', ln, 'bash', target, path.basename(at)],
			path.dirname(at),
		);
		if (made.code !== 0) throw new Error(`ln failed: ${made.err}`);
	}
}

describe('untracked symbolic links', () => {
	test('a marker in the link text names the link: dangling and dash-named', () => {
		const dir = repo();
		link(`gone ${MARK} a`, path.join(dir, 'dangling'));
		link(`gone ${MARK} b`, path.join(dir, '-n'));

		const result = scan(dir);

		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain(`dangling:1:gone ${MARK} a`);
		expect(result.err).toContain(`-n:1:gone ${MARK} b`);
	}, 30_000);

	test('a link to a file or a folder outside is not followed', () => {
		const outside = temp('p4156-entry-outside-');
		write(outside, 'file.txt', `// ${MARK}: outside\n`);
		write(outside, 'folder/inner.txt', `// ${MARK}: outside\n`);
		const dir = repo();
		const to = (name: string) =>
			path.relative(dir, path.join(outside, name)).replaceAll('\\', '/');
		link(to('file.txt'), path.join(dir, 'to-file'));
		link(to('folder'), path.join(dir, 'to-folder'), 'dir');

		const result = scan(dir);

		expect(result.code, result.err).toBe(0);
		expect(result.out).toContain(CLEAN_LINE);
	}, 30_000);

	test('a link that cannot be read is refused', () => {
		const dir = repo();
		link('gone', path.join(dir, 'dangling'));

		const result = scan(dir, { readlink: 'exit 1' });

		expect(result.code, result.err).toBe(2);
		expect(result.err).toContain('scan-deferred: could not read link');
		expect(result.out).not.toContain(CLEAN_LINE);
	}, 30_000);

	test('a link whose text cannot be searched is refused', () => {
		const dir = repo();
		link(`gone ${MARK}`, path.join(dir, 'dangling'));
		// Fails only the search that reads the link text. The other search with
		// these two arguments reads the empty tracked diff.
		const grep = [
			'PATH=/usr/bin:/bin',
			'[ "$#" -eq 2 ] || exec grep "$@"',
			'text="$(cat)"',
			'case "$text" in gone*) exit 2;; esac',
			'[ -n "$text" ] || exit 1',
			'printf \'%s\\n\' "$text" | grep "$@"',
		].join('\n');

		const result = scan(dir, { grep });

		expect(result.code, result.err).toBe(2);
		expect(result.err).toContain('scan-deferred: could not read dangling');
		expect(result.out).not.toContain(CLEAN_LINE);
	}, 30_000);
});

describe('a nested repository', () => {
	test('is refused with a remedy, after the hits already found', () => {
		const dir = repo({ 'a.ts': `// ${MARK}: untracked\n` });
		write(dir, 'staged.ts', `// ${MARK}: staged\n`);
		git(dir, 'add', 'staged.ts');
		fs.mkdirSync(path.join(dir, 'inner'));
		git(path.join(dir, 'inner'), 'init', '-q');
		write(dir, 'inner/x.txt', 'x\n');

		const result = scan(dir);

		expect(result.code, result.err).toBe(2);
		expect(result.err).toContain(`+// ${MARK}: staged`);
		expect(result.err).toContain(`a.ts:1:// ${MARK}: untracked`);
		expect(result.err).toContain(
			'scan-deferred: untracked entry is not a regular file: inner/ (ignore or remove it)',
		);
		expect(result.out).not.toContain(CLEAN_LINE);
	}, 30_000);
});

describe("the scan's own temporary folder", () => {
	test('is not scanned when TMPDIR is inside the work tree', () => {
		const clean = repo();
		fs.mkdirSync(path.join(clean, 'scratch'));
		const dirty = repo();
		fs.mkdirSync(path.join(dirty, 'scratch'));
		write(dirty, 'staged.ts', `// ${MARK}: staged\n`);
		git(dirty, 'add', 'staged.ts');
		const inTree = (dir: string) => ({
			TMPDIR: toShellPath(path.join(dir, 'scratch')),
		});

		const quiet = scan(clean, {}, inTree(clean));
		const found = scan(dirty, {}, inTree(dirty));

		expect(quiet.code, quiet.err).toBe(0);
		expect(found.code, found.err).toBe(1);
		expect(found.err, 'the scan listed its own files').not.toContain(
			'scan-deferred.',
		);
	}, 60_000);

	test('a scan that cannot set it up is refused', () => {
		const made = temp('p4156-entry-made-');
		fs.mkdirSync(path.join(made, '.gitignore'));

		const result = scan(repo(), { mktemp: `echo '${toShellPath(made)}'` });

		expect(result.code, result.err).toBe(2);
		expect(result.err).toContain('scan-deferred: could not write in');
		expect(result.out).not.toContain(CLEAN_LINE);
	}, 30_000);
});

describe('the trace folder', () => {
	test('is left out, but a plain file of that name is not', () => {
		const traced = repo({
			'.agents/issue-traces/1/note.md': `// ${MARK}: trace\n`,
		});
		const plain = repo({ '.agents/issue-traces': `// ${MARK}: plain\n` });

		const left = scan(traced);
		const seen = scan(plain);

		expect(left.code, left.err).toBe(0);
		expect(seen.code, seen.err).toBe(1);
		expect(seen.err).toContain(`.agents/issue-traces:1:// ${MARK}: plain`);
	}, 60_000);
});
