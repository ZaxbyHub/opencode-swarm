/**
 * AC4 (issue #4156) — `repro-check.sh run` that receives INT, TERM or HUP
 * after it has created its disposable worktree must remove the worktree,
 * print an INTERRUPTED line on stderr and exit non-zero.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven for real: a throwaway git repository is the
 * replay's root, the check command is a long-running step that starts inside
 * the disposable worktree, and the signal is delivered by a SIBLING bash
 * process (a Windows `process.kill` would terminate the process without
 * running any trap). The signal is only sent once the check command has
 * started, so the worktree provably exists when the interrupt arrives.
 *
 * The case is parameterised over INT, TERM and HUP: AC4 names all three, so
 * each signal must remove the worktree, print INTERRUPTED on stderr, print
 * nothing on stdout, not continue, and leave no scratch resource behind.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBash } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/repro-check.sh',
);

// Records the shell's own pid, then execs the script under test, so the
// signal can be delivered to that exact process.
const WRAPPER =
	'export PATH=/usr/bin:/bin:$PATH; echo $$ > "$1"; shift; exec "$1" "${@:2}"';
// A sibling bash delivers the signal; only an MSYS-aware sender can address
// the shell's pid. The signal name is the first argument.
const KILLER = 'export PATH="/usr/bin:/bin:$PATH"; kill -"$1" "$(cat "$2")"';
// AC4 names INT, TERM and HUP: every one of them must end the run.
const SIGNALS = ['INT', 'TERM', 'HUP'];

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

/** Translate a shell path back into a native path. */
function toNativePath(shellPath: string): string {
	if (process.platform !== 'win32') return shellPath;
	const p = Bun.spawnSync({
		cmd: [resolveBash(), '-c', 'cygpath -w "$1"', 'cygpath', shellPath],
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	if (p.exitCode !== 0) return shellPath;
	return p.stdout.toString().trim();
}

/** True once the file holds a whole line: it exists before it has content. */
function hasLine(file: string): boolean {
	return fs.existsSync(file) && fs.readFileSync(file, 'utf8').endsWith('\n');
}

function waitForFile(file: string, deadlineMs: number): boolean {
	const deadline = performance.now() + deadlineMs;
	while (performance.now() < deadline) {
		if (hasLine(file)) return true;
		Bun.sleepSync(50);
	}
	return hasLine(file);
}

/** A throwaway repository with one base commit, and a scratch TMPDIR. */
function fixtureRepo(): { repo: string; scratch: string; base: string } {
	const repo = canonicalMkdtemp('p4156-ac4-repo-');
	roots.push(repo);
	const scratch = canonicalMkdtemp('p4156-ac4-scratch-');
	roots.push(scratch);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'ac4@example.invalid');
	git(repo, 'config', 'user.name', 'AC4');
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const base = git(repo, 'rev-parse', 'HEAD');
	return { repo, scratch, base };
}

describe('repro-check.sh run interrupt handling (AC4)', () => {
	for (const signal of SIGNALS) {
		test(`a ${signal} interrupt after the worktree exists exits non-zero`, async () => {
			const { repo, scratch, base } = fixtureRepo();
			const marker = path.join(scratch, 'check-cwd.txt');
			const pidFile = `interrupt-${signal}.pid`;
			const bash = resolveBash();

			const proc = Bun.spawn({
				cmd: [
					bash,
					'-c',
					WRAPPER,
					'p4156-ac4',
					pidFile,
					toShellPath(bash),
					toShellPath(SCRIPT),
					'run',
					'--base',
					base,
					'--class',
					'PRESERVING',
					'--id',
					'C1',
					'--slug',
					'issue-1',
					'--deps',
					'none',
					'--base-only',
					'--',
					'bash',
					'-c',
					'pwd > "$1"; sleep 2',
					'p4156ac4probe',
					toShellPath(marker),
				],
				cwd: repo,
				env: { ...process.env, TMPDIR: toShellPath(scratch) },
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 30_000,
				killSignal: 'SIGKILL',
			});

			try {
				// The check command runs inside the disposable worktree, so its
				// marker proves the worktree existed before the signal is sent.
				if (!waitForFile(marker, 15_000)) {
					proc.kill();
					const failed = await new Response(proc.stderr).text();
					throw new Error(
						`the check command never started inside the disposable worktree: ${failed}`,
					);
				}
				const worktree = fs.readFileSync(marker, 'utf8').trim();
				expect(worktree, 'fixture: the check ran in the worktree').toContain(
					'issue-tracer-repro.',
				);

				const killer = Bun.spawnSync({
					cmd: [bash, '-c', KILLER, 'p4156-ac4-kill', signal, pidFile],
					cwd: repo,
					env: process.env,
					stdin: 'ignore',
					stdout: 'pipe',
					stderr: 'pipe',
					timeout: 20_000,
				});
				expect(killer.exitCode, 'fixture: the signal was not delivered').toBe(
					0,
				);

				const exitCode = await proc.exited;
				// Death by the delivered signal is the defect asserted below; any
				// other kill is a broken run.
				if (proc.exitCode === null && proc.signalCode !== `SIG${signal}`)
					throw new Error(`the run was killed by ${proc.signalCode}`);
				const stdout = await new Response(proc.stdout).text();
				const stderr = await new Response(proc.stderr).text();

				expect(
					stdout,
					'AC4-CONTRACT: the run printed no INTERRUPTED',
				).not.toMatch(/INTERRUPTED/i);
				// The disposable worktree is gone.
				expect(
					fs.existsSync(toNativePath(worktree)),
					'AC4-CONTRACT: the worktree was left behind',
				).toBe(false);
				expect(
					fs
						.readdirSync(scratch)
						.filter((entry) => entry.startsWith('issue-tracer-repro.')),
					'AC4-CONTRACT: the worktree was left behind',
				).toHaveLength(0);
				expect(
					git(repo, 'worktree', 'list')
						.split('\n')
						.filter((line) => line.includes('issue-tracer-repro.')),
					'AC4-CONTRACT: the worktree was left behind',
				).toHaveLength(0);
				// The interrupted run must end as interrupted and must not continue
				// into the result report.
				expect(
					{
						exitedNonZero: exitCode !== 0,
						interruptedOnStderr: stderr.includes(`INTERRUPTED (${signal})`),
						baseReportOnStdout: stdout.includes('base C1:'),
					},
					'AC4-DEFECT: the interrupted run did not end as interrupted',
				).toEqual({
					exitedNonZero: true,
					interruptedOnStderr: true,
					baseReportOnStdout: false,
				});
			} finally {
				proc.kill();
			}
		}, 45_000);
	}
});

describe('repro-check.sh checkpoint control-byte check (AC4)', () => {
	// --- C4 (CHECK_WRONG): `has_bad_control` must propagate a real grep
	// failure (exit >= 2) instead of `|| true`-swallowing it and reading it
	// as "no control bytes". RED at base, GREEN after the fix. The scenario
	// is signal-independent, so it has its own test.
	test('a grep failure in the control-byte check fails the checkpoint', () => {
		const { repo, scratch, base } = fixtureRepo();
		const bash = resolveBash();

		const shimDir = canonicalMkdtemp('p4156-c4-grep-shim-');
		roots.push(shimDir);
		const shimGrep = path.join(shimDir, 'grep');
		// Executable grep shim: when its arguments carry the
		// `[[:cntrl:]]` pattern it fails like a broken binary (stderr +
		// exit 2); otherwise it execs the real grep found by walking
		// PATH while skipping this shim itself.
		fs.writeFileSync(
			shimGrep,
			[
				'#!/usr/bin/env bash',
				'case "$*" in',
				"  *'[[:cntrl:]]'*) printf '%s\\n' 'shim: grep failed' >&2; exit 2 ;;",
				'esac',
				'self="$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")"',
				'old_ifs="$IFS"',
				'IFS=:',
				'found=""',
				'for d in $PATH; do',
				'  [ -n "$d" ] || d=.',
				'  [ -f "$d/grep" ] || continue',
				'  cand="$(cd "$(dirname "$d/grep")" && pwd -P)/grep"',
				'  [ "$cand" = "$self" ] && continue',
				'  found="$cand"',
				'  break',
				'done',
				'IFS="$old_ifs"',
				"[ -n \"$found\" ] || { printf '%s\\n' 'shim: real grep not found' >&2; exit 127; }",
				'exec "$found" "$@"',
				'',
			].join('\n'),
		);
		fs.chmodSync(shimGrep, 0o755);
		/** Run `checkpoint` in the throwaway repo, optionally behind the shim. */
		const checkpoint = (slug: string, expectField: string, shim: boolean) => {
			const args = [
				'checkpoint',
				'--slug',
				slug,
				'--id',
				'C1',
				'--argv',
				'bash -c true',
				'--expect',
				expectField,
				'--base',
				base,
				'subject.txt',
			];
			const script = toShellPath(SCRIPT);
			// PATH is exported only inside this child shell, so the
			// parent's PATH is untouched even if an assertion throws.
			let cmd: string[];
			if (shim) {
				cmd = [
					bash,
					'-c',
					'export PATH="$1:$PATH"; shift; exec bash "$@"',
					'p4156-c4-shim',
					toShellPath(shimDir),
					script,
					...args,
				];
			} else {
				cmd = [bash, script, ...args];
			}
			const p = Bun.spawnSync({
				cmd,
				cwd: repo,
				env: { ...process.env, TMPDIR: toShellPath(scratch) },
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 20_000,
			});
			if (p.exitCode === null) throw new Error(`checkpoint ${slug} was killed`);
			return {
				code: p.exitCode,
				out: p.stdout.toString(),
				err: p.stderr.toString(),
			};
		};
		// (1) Control: a clean-field invocation run WITHOUT the
		// shim (real grep on PATH) is accepted with exit 0 and the same
		// output at the unfixed and the fixed script. It kills a wrong
		// implementation that exits 2 whenever grep -c returns its
		// normal exit 1 for a zero match.
		const cleanPlain = checkpoint('issue-c4a', '-', false);
		expect(
			cleanPlain.code,
			'C4-CONTRACT: a clean field no longer checkpoints',
		).toBe(0);
		expect(
			cleanPlain.out,
			'C4-CONTRACT: a clean run lost its success line',
		).toContain('checkpoint: CHECKPOINT subject.txt');
		expect(
			cleanPlain.err,
			'C4-CONTRACT: a clean run reported an uncheckable field',
		).not.toContain('could not check manifest field for control bytes');
		expect(
			fs.existsSync(
				path.join(
					repo,
					'.agents/issue-traces/issue-c4a/repro/checkpoint.manifest',
				),
			),
			'C4-CONTRACT: a clean run wrote no manifest row',
		).toBe(true);
		// (2) A manifest field that really contains a control byte, with
		// grep hard-failing underneath. ESC (0x1b) rather than a tab:
		// has_bad_control's shell pre-check rejects tab/LF/CR before
		// grep is ever consulted, so only a byte from the class the
		// grep scan exists for can reach the failing binary.
		const control = checkpoint('issue-1', String.fromCharCode(0x1b), true);
		expect(
			{
				exitCode: control.code,
				grepDiagnosticOnStderr: control.err.includes(
					'could not check manifest field for control bytes',
				),
				manifestWritten: fs.existsSync(
					path.join(
						repo,
						'.agents/issue-traces/issue-1/repro/checkpoint.manifest',
					),
				),
				successLineOnStdout: control.out.includes('checkpoint: CHECKPOINT'),
			},
			'AC4-DEFECT: the swallowed grep failure read as "no control bytes"',
		).toEqual({
			exitCode: 2,
			grepDiagnosticOnStderr: true,
			manifestWritten: false,
			successLineOnStdout: false,
		});
	}, 45_000);
});
