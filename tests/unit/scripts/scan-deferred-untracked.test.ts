/**
 * AC6 (issue #4156) — `scan-deferred.sh` must report a deferred-work marker in
 * an untracked file and exit non-zero.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven against throwaway git repositories. The marker
 * literal is assembled from two halves so this file's own added lines never
 * carry a contiguous marker token (the scanner scans its maintainer's diffs
 * too).
 *
 * The fixture also pins the boundaries of the rule:
 *   - a committed marker is still reported (the existing behaviour)
 *   - an untracked file WITHOUT a marker stays clean
 *   - an IGNORED file is not scanned
 *   - the scan must not change the caller's index (no intent-to-add staging)
 *   - a failed diff is not reported as clean
 *   - a failed ENUMERATION of the untracked files is not reported as clean
 *     either: the enumeration is run through a stand-in `git` that forwards
 *     every call except the enumeration ones, so only the enumeration fails
 *   - a NUL byte does not hide a marker in an untracked file (RED at base,
 *     which never reads untracked files; a read with grep -I would skip it as
 *     binary), and a NUL byte with no marker stays clean
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand, resolveBash } from '../../helpers/bash';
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

function repo(): string {
	const dir = canonicalMkdtemp('p4156-ac6-repo-');
	roots.push(dir);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'ac6@example.invalid');
	git(dir, 'config', 'user.name', 'AC6');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	return dir;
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
	if (p.exitCode === null) throw new Error('the scan was killed');
	const out = p.stdout.toString();
	const err = p.stderr.toString();
	return { code: p.exitCode, out, err, all: `${out}\n${err}` };
}

/** Translate a native path into the spelling the shell under test expects. */
function toShellPath(native: string): string {
	if (process.platform !== 'win32') return native;
	const p = Bun.spawnSync({
		cmd: [resolveBash(), '-c', 'cygpath -u "$1"', 'cygpath', native],
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	if (p.exitCode !== 0) return native;
	return p.stdout.toString().trim();
}

/**
 * A stand-in for `git` on the PATH of the scan.
 *
 * Every call is forwarded to the real git, so the repository still resolves
 * and the scan still diffs. The ENUMERATION of the untracked files
 * (`git ls-files --others ...`, or a `git status` enumeration) can be made to
 * fail with SCAN_FIXTURE_FAIL_ENUM=1; every call is logged to
 * SCAN_FIXTURE_LOG so a test can prove the stand-in really ran.
 */
function writeGitShim(dir: string): void {
	const realGit = (Bun.which('git') ?? '').replaceAll('\\', '/');
	const lines = [
		'#!/usr/bin/env bash',
		'# A stand-in for git: the enumeration of untracked files can fail.',
		'others=0',
		'lsfiles=0',
		'status=0',
		'for arg in "$@"; do',
		'  case "$arg" in',
		'    --others) others=1 ;;',
		'    ls-files) lsfiles=1 ;;',
		'    status) status=1 ;;',
		'  esac',
		'done',
		'if [ -n "${SCAN_FIXTURE_LOG:-}" ]; then',
		'  printf "git %s\\n" "$*" >> "$SCAN_FIXTURE_LOG"',
		'fi',
		'fail=0',
		'if [ "${SCAN_FIXTURE_FAIL_ENUM:-0}" = 1 ]; then',
		'  if [ "$lsfiles" = 1 ] && [ "$others" = 1 ]; then fail=1; fi',
		'  if [ "$status" = 1 ]; then fail=1; fi',
		'fi',
		'if [ "$fail" = 1 ]; then',
		'  echo "scan fixture: enumeration failed" >&2',
		'  exit 128',
		'fi',
		`exec "${realGit}" "$@"`,
		'',
	];
	const file = path.join(dir, 'git');
	fs.writeFileSync(file, lines.join('\n'));
	fs.chmodSync(file, 0o755);
}

/**
 * Run the scan with a PATH whose first entry is the git stand-in.
 * `failEnumeration` makes the enumeration of untracked files fail.
 */
function scanWithGitShim(
	dir: string,
	shimDir: string,
	logFile: string,
	failEnumeration: boolean,
): {
	code: number;
	out: string;
	err: string;
	all: string;
} {
	const bash = resolveBash();
	const env: Record<string, string> = { ...process.env };
	env.SCAN_FIXTURE_LOG = toShellPath(logFile);
	if (failEnumeration) env.SCAN_FIXTURE_FAIL_ENUM = '1';
	const p = Bun.spawnSync({
		cmd: [
			bash,
			'-c',
			'export PATH="$1:/usr/bin:/bin:$PATH"; shift; exec bash "$@"',
			'bash',
			toShellPath(shimDir),
			toShellPath(SCRIPT),
			'main',
		],
		cwd: dir,
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	if (p.exitCode === null) throw new Error('the scan was killed');
	const out = p.stdout.toString();
	const err = p.stderr.toString();
	return { code: p.exitCode, out, err, all: `${out}\n${err}` };
}

describe('scan-deferred.sh untracked-file coverage (AC6)', () => {
	test('an untracked file with a marker is reported', () => {
		const dir = repo();
		fs.writeFileSync(path.join(dir, 'new-module.ts'), `${MARKER_LINE}\n`);
		const result = scan(dir);
		// The scan must not stage the file to make the diff see it.
		const listed = Bun.spawnSync({
			cmd: ['git', 'ls-files', '--error-unmatch', '--', 'new-module.ts'],
			cwd: dir,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 20_000,
		});
		if (listed.exitCode === null) throw new Error('git ls-files was killed');
		expect(listed.exitCode, 'AC6-CONTRACT: the scan staged the file').not.toBe(
			0,
		);
		// One last assertion: the marker is found, named, and not called clean.
		expect(
			{
				exitedNonZero: result.code !== 0,
				markerReported: result.all.includes(`${MARK}: not implemented`),
				cleanReported: result.out.includes('clean'),
			},
			'AC6-DEFECT: the untracked marker was missed',
		).toEqual({
			exitedNonZero: true,
			markerReported: true,
			cleanReported: false,
		});
	}, 30_000);

	test('a NUL byte does not hide a marker in an untracked file', () => {
		// RED at base, which never reads untracked files. A read with
		// `grep -nIEH` would also fail this case: a NUL byte makes grep treat
		// the file as binary and report no match, so a marker-bearing file is
		// reported clean. The exact hit condition pins the as-text read
		// (`file:line:text` at line 2, because line 1 is the NUL byte), so a
		// script that merely refuses the NUL file (exit 2, no hit line) cannot
		// satisfy this case.
		const nulDir = repo();
		fs.writeFileSync(
			path.join(nulDir, 'nul-module.ts'),
			Buffer.concat([
				Buffer.from([0x00, 0x0a]),
				Buffer.from(`${MARKER_LINE}\n`, 'utf8'),
			]),
		);
		const nulResult = scan(nulDir);
		expect(
			{
				exitedNonZero: nulResult.code !== 0,
				cleanLinePrinted: nulResult.out.includes('scan-deferred: clean'),
				markersFoundBlock: nulResult.all.includes(
					'deferred-work markers found on added lines',
				),
				fileLineHit: nulResult.all.includes(`nul-module.ts:2:${MARKER_LINE}`),
			},
			'AC6-DEFECT: a NUL-containing untracked file hid its deferred-work marker',
		).toEqual({
			exitedNonZero: true,
			cleanLinePrinted: false,
			markersFoundBlock: true,
			fileLineHit: true,
		});
	}, 30_000);

	test('control: a NUL byte with no marker stays clean', () => {
		// A NUL byte with no marker must stay clean, so the fix cannot pass by
		// failing on every NUL-containing file.
		const nulCtlDir = repo();
		fs.writeFileSync(
			path.join(nulCtlDir, 'nul-clean.ts'),
			Buffer.from([0x00, 0x0a]),
		);
		const nulCtl = scan(nulCtlDir);
		expect(
			nulCtl.code,
			'control: a NUL-containing clean file failed the gate',
		).toBe(0);
		expect(
			nulCtl.out,
			'control: a NUL-containing clean file failed the gate',
		).toContain('scan-deferred: clean');
	}, 30_000);

	test('a staged marker is still reported', () => {
		const dir = repo();
		fs.writeFileSync(path.join(dir, 'new-module.ts'), `${MARKER_LINE}\n`);
		git(dir, 'add', '-A');
		const result = scan(dir);
		expect(result.code, 'control: a staged marker was not reported').not.toBe(
			0,
		);
		expect(result.all, 'control: a staged marker was not reported').toContain(
			`${MARK}: not implemented`,
		);
	}, 20_000);

	test('an untracked file without a marker stays clean', () => {
		const dir = repo();
		fs.writeFileSync(
			path.join(dir, 'new-module.ts'),
			'export const value = 1;\n',
		);
		const result = scan(dir);
		expect(result.code, 'control: a clean file failed the gate').toBe(0);
		expect(result.out, 'control: a clean file failed the gate').toContain(
			'clean',
		);
	}, 20_000);

	test('an ignored file is not scanned', () => {
		const dir = repo();
		fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored-module.ts\n');
		fs.writeFileSync(path.join(dir, 'ignored-module.ts'), `${MARKER_LINE}\n`);
		const result = scan(dir);
		expect(result.code, 'control: an ignored file was scanned').toBe(0);
		expect(result.out, 'control: an ignored file was scanned').toContain(
			'clean',
		);
	}, 20_000);

	test('control: a transparent git stand-in changes nothing', () => {
		// The stand-in forwards every call, so the scan must say exactly what
		// it says without the stand-in, and the stand-in must have run.
		const dir = repo();
		fs.writeFileSync(path.join(dir, 'new-module.ts'), `${MARKER_LINE}\n`);
		const shim = path.join(dir, 'shim');
		fs.mkdirSync(shim, { recursive: true });
		writeGitShim(shim);
		const log = path.join(dir, 'git-calls.log');
		const plain = scan(dir);
		const withShim = scanWithGitShim(dir, shim, log, false);
		expect(
			withShim.all,
			'control: the transparent git stand-in changed the scan',
		).toBe(plain.all);
		expect(fs.existsSync(log), 'control: the git stand-in never ran').toBe(
			true,
		);
	}, 20_000);

	test('a failing untracked-file enumeration exits non-zero', () => {
		const dir = repo();
		// An untracked marker the scan would report if the enumeration worked.
		fs.writeFileSync(path.join(dir, 'new-module.ts'), `${MARKER_LINE}\n`);
		const shim = path.join(dir, 'shim');
		fs.mkdirSync(shim, { recursive: true });
		writeGitShim(shim);
		const log = path.join(dir, 'git-calls.log');
		const result = scanWithGitShim(dir, shim, log, true);
		expect(fs.existsSync(log), 'fixture: the git stand-in never ran').toBe(
			true,
		);
		// The repository itself still resolves: the scan must not have failed
		// at the base lookup instead of at the enumeration.
		expect(
			result.err,
			'AC6-CONTRACT: the scan failed at the base lookup, not at the enumeration',
		).not.toContain('does not resolve to a commit');
		const calls = fs.readFileSync(log, 'utf8');
		// `enumerationAttempted` is part of this assertion, not a premise: a scan
		// that never enumerates the untracked files (the base script) is the
		// defect itself.
		expect(
			{
				exitedNonZero: result.code !== 0,
				cleanLinePrinted: result.out.includes('scan-deferred: clean'),
				enumerationAttempted: /ls-files|status/.test(calls),
			},
			'AC6-DEFECT: the failed enumeration was reported as a clean scan',
		).toEqual({
			exitedNonZero: true,
			cleanLinePrinted: false,
			enumerationAttempted: true,
		});
	}, 20_000);
});
