/**
 * The tracked-diff filter stage of `scan-deferred.sh` (issue #4156): when the
 * `awk` header filter fails while a tracked added line carries a
 * deferred-work marker, the script must exit non-zero with a failure message
 * and must not report a clean scan.
 *
 * RED at base, GREEN after the fix. The issue's AC1-AC13 do not cover this
 * stage — AC12 covers a failing `git diff`, AC13 an external diff driver —
 * and the trace records that a new acceptance criterion is owed for it; the
 * stable assertion tag for this check is `AC14-DEFECT`.
 *
 * The real script is driven against throwaway git repositories. A stand-in
 * `awk` placed first on the PATH of the scan forwards every call to the real
 * awk unless SCAN_FIXTURE_FAIL_AWK=1, so only the filter stage fails while
 * the repository still resolves. The marker literal is assembled from two
 * halves so this file's own added lines never carry a contiguous marker token
 * (the scanner scans its maintainer's diffs too).
 *
 * The controls pin the stand-in's transparency (a staged marker is reported
 * exactly as without the stand-in, and a clean repository stays clean), so
 * the defect case cannot pass for the wrong reason.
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

// Line the stand-in appends to SCAN_FIXTURE_LOG so a test can prove it ran.
const STANDIN_LOG = 'awk-standin';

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
	if (p.exitCode === null) throw new Error(`git ${args.join(' ')} was killed`);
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
	const dir = canonicalMkdtemp('p4156-ac14-repo-');
	roots.push(dir);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'ac14@example.invalid');
	git(dir, 'config', 'user.name', 'AC14');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	fs.writeFileSync(path.join(dir, 'new-module.ts'), `${MARKER_LINE}\n`);
	git(dir, 'add', '-A');
	return dir;
}

/** A repository with one base commit and nothing pending. */
function cleanRepo(): string {
	const dir = canonicalMkdtemp('p4156-ac14-clean-');
	roots.push(dir);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'ac14@example.invalid');
	git(dir, 'config', 'user.name', 'AC14');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	return dir;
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
 * A stand-in for `awk` on the PATH of the scan: every call is forwarded to
 * the real awk, and the filter stage alone fails when SCAN_FIXTURE_FAIL_AWK=1
 * (exit 2 with no output, before the real awk ever sees the diff).
 */
function writeAwkShim(dir: string): void {
	const lines = [
		'#!/usr/bin/env bash',
		'# A stand-in for awk: the filter stage can be made to fail.',
		'if [ -n "${SCAN_FIXTURE_LOG:-}" ]; then',
		`  echo ${STANDIN_LOG} >> "$SCAN_FIXTURE_LOG"`,
		'fi',
		'if [ "${SCAN_FIXTURE_FAIL_AWK:-0}" = 1 ]; then',
		'  echo "scan fixture: awk filter stage failed" >&2',
		'  exit 2',
		'fi',
		'exec /usr/bin/awk "$@"',
		'',
	];
	const file = path.join(dir, 'awk');
	fs.writeFileSync(file, lines.join('\n'));
	fs.chmodSync(file, 0o755);
}

/**
 * Run `awk "BEGIN { print 1 }"` with the stand-in directory first on PATH.
 * Unarmed the real awk must print 1 (the stand-in forwards); armed the
 * stand-in must exit 2 with no output — the failure injected into the scan.
 */
function runStandInProbe(
	shimDir: string,
	armed: boolean,
): { code: number | null; out: string } {
	const env: Record<string, string> = { ...process.env };
	if (armed) env.SCAN_FIXTURE_FAIL_AWK = '1';
	const p = Bun.spawnSync({
		cmd: [
			resolveBash(),
			'-c',
			'export PATH="$1:/usr/bin:/bin:$PATH"; exec awk "BEGIN { print 1 }"',
			'bash',
			toShellPath(shimDir),
		],
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	if (p.exitCode === null) throw new Error('the awk probe was killed');
	return { code: p.exitCode, out: p.stdout.toString().trim() };
}

function scan(
	cmd: string[],
	cwd: string,
	env: Record<string, string>,
): {
	code: number | null;
	out: string;
	err: string;
	all: string;
} {
	const p = Bun.spawnSync({
		cmd,
		cwd,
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

/** The scan with no stand-in on PATH. */
function scanPlain(dir: string) {
	return scan(bashCommand(SCRIPT, 'main'), dir, { ...process.env });
}

/**
 * Run the scan with a PATH whose first entry is the awk stand-in.
 * `armed` makes the stand-in fail the filter stage instead of forwarding.
 */
function scanWithAwkShim(
	dir: string,
	shimDir: string,
	logFile: string,
	armed: boolean,
) {
	const env: Record<string, string> = { ...process.env };
	env.SCAN_FIXTURE_LOG = toShellPath(logFile);
	if (armed) env.SCAN_FIXTURE_FAIL_AWK = '1';
	return scan(
		[
			resolveBash(),
			'-c',
			'export PATH="$1:/usr/bin:/bin:$PATH"; shift; exec bash "$@"',
			'bash',
			toShellPath(shimDir),
			toShellPath(SCRIPT),
			'main',
		],
		dir,
		env,
	);
}

describe('scan-deferred.sh awk filter stage failure (AC14)', () => {
	test('control: the transparent awk stand-in changes nothing', () => {
		const dir = repoWithStagedMarker();
		const shim = path.join(dir, 'shim');
		fs.mkdirSync(shim, { recursive: true });
		writeAwkShim(shim);
		const log = path.join(dir, 'awk-calls.log');

		// Unarmed, the stand-in forwards to the real awk.
		const forwarded = runStandInProbe(shim, false);
		expect(
			forwarded.code,
			'fixture: the transparent stand-in did not run awk',
		).toBe(0);
		expect(
			forwarded.out,
			'fixture: the transparent stand-in did not run awk',
		).toBe('1');

		const plain = scanPlain(dir);
		expect(plain.code, 'control: a staged marker was not reported').not.toBe(0);
		expect(plain.all, 'control: a staged marker was not reported').toContain(
			`${MARK}: not implemented`,
		);

		const withShim = scanWithAwkShim(dir, shim, log, false);
		expect(
			withShim.all,
			'control: the transparent awk stand-in changed the scan',
		).toBe(plain.all);
		expect(
			withShim.all,
			'control: a staged marker was not reported under the stand-in',
		).toContain(`${MARK}: not implemented`);
		expect(withShim.out, 'control: the scan reported clean').not.toContain(
			'scan-deferred: clean',
		);
		expect(fs.existsSync(log), 'control: the awk stand-in never ran').toBe(
			true,
		);
	}, 30_000);

	test('control: a clean repository with the stand-in stays clean', () => {
		const dir = cleanRepo();
		const shim = path.join(dir, 'shim');
		fs.mkdirSync(shim, { recursive: true });
		writeAwkShim(shim);
		const result = scanWithAwkShim(
			dir,
			shim,
			path.join(dir, 'awk-calls.log'),
			false,
		);
		expect(result.code, 'control: a clean repository failed the gate').toBe(0);
		expect(result.out, 'control: a clean repository failed the gate').toContain(
			'scan-deferred: clean',
		);
	}, 30_000);

	test('a failing awk filter stage is not reported as clean', () => {
		const dir = repoWithStagedMarker();
		const shim = path.join(dir, 'shim');
		fs.mkdirSync(shim, { recursive: true });
		writeAwkShim(shim);
		const log = path.join(dir, 'awk-calls.log');

		// Fixture: the diff really carries a tracked added marker line.
		const diff = gitRaw(dir, 'diff', 'main');
		expect(diff.code, 'fixture: the diff did not run').toBe(0);
		expect(diff.out, 'fixture: the diff carried no marker').toContain(
			`${MARK}: not implemented`,
		);

		// Fixture: the armed stand-in really fails the filter stage.
		const armed = runStandInProbe(shim, true);
		expect(armed.code, 'fixture: the armed stand-in did not fail').toBe(2);
		expect(armed.out, 'fixture: the armed stand-in produced output').toBe('');

		const result = scanWithAwkShim(dir, shim, log, true);

		// Fixture: the scan itself reached the stand-in (the injection landed).
		const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
		expect(calls, 'fixture: the scan never ran the awk stand-in').toContain(
			STANDIN_LOG,
		);
		// Contract: the repository still resolves; the failure is the filter
		// stage, not an earlier base lookup.
		expect(
			result.err,
			'AC14-CONTRACT: the scan failed before the filter stage',
		).not.toContain('does not resolve to a commit');

		// RED at base, GREEN after the fix: the filter stage's failure must
		// fail the gate with the scanner's own diagnostic instead of falling
		// through to the clean result.
		expect(
			{
				exitedNonZero: result.code !== 0,
				cleanLineOnStdout: result.out.includes('scan-deferred: clean'),
				scannerDiagnosticOnStderr: /^scan-deferred: /m.test(result.err),
			},
			'AC14-DEFECT: the failed filter stage did not fail the gate',
		).toEqual({
			exitedNonZero: true,
			cleanLineOnStdout: false,
			scannerDiagnosticOnStderr: true,
		});
	}, 30_000);
});
