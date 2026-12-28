/**
 * The anchor receipt binds repro/checkpoint.copies, a receipt without that
 * field passes only for the older copy-everything placement, and a trace made
 * by the older scripts has a working way forward.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand, resolveBash } from '../../helpers/bash';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPTS = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts',
);
const SCRIPT = path.join(SCRIPTS, 'repro-check.sh');
const GENERATOR = path.join(SCRIPTS, 'generate-checkpoint-artifacts.mjs');
const SLUG = 'issue-1';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

function spawn(cwd: string, cmd: string[], stdin = '') {
	const p = Bun.spawnSync({
		cmd,
		cwd,
		env: process.env,
		stdin: stdin ? Buffer.from(stdin) : 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	if (p.exitCode === null) throw new Error(`killed: ${cmd.join(' ')}`);
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

function git(cwd: string, ...args: string[]): string {
	const result = spawn(cwd, ['git', ...args]);
	if (result.code !== 0) throw new Error(result.err);
	return result.out.trim();
}

/** app.txt differs between base and head; new.txt is absent at base. */
function fixture(copies?: string) {
	const repo = canonicalMkdtemp('repro-copies-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 't@example.invalid');
	git(repo, 'config', 'user.name', 'T');
	git(repo, 'config', 'core.autocrlf', 'false');
	const write = (name: string, text: string) =>
		fs.writeFileSync(path.join(repo, name), text);
	write('app.txt', 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const base = git(repo, 'rev-parse', 'HEAD');
	write('app.txt', 'head\n');
	git(repo, 'commit', '-q', '-am', 'head');
	write('new.txt', 'new\n');

	const trace = path.join(repo, '.agents', 'issue-traces', SLUG);
	const reproDir = path.join(trace, 'repro');
	fs.mkdirSync(reproDir, { recursive: true });
	const files = {
		copies: path.join(reproDir, 'checkpoint.copies'),
		driver: path.join(reproDir, 'replay-base.sh'),
		manifest: path.join(reproDir, 'checkpoint.manifest'),
	};
	const table = [
		'## Acceptance checks',
		'| AC | class | check | argv | expect | pre-fix | post-fix | notes |',
		'|---|---|---|---|---|---|---|---|',
		'| AC1 | PRESERVING | C1 | true | - | GREEN | GREEN | n |',
		'',
	].join('\n');
	fs.writeFileSync(path.join(trace, '02-reproduction.md'), table);
	const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
	fs.writeFileSync(
		path.join(trace, 'state.md'),
		`# Trace State: ${SLUG}\nprotocol: 3.0.0\ncheckpoint-tree-id: ${tree}\n`,
	);
	if (copies !== undefined) fs.writeFileSync(files.copies, copies);

	const run = (command: string, ...args: string[]) =>
		spawn(repo, bashCommand(SCRIPT, command, '--slug', SLUG, ...args));
	const checkpoint = run(
		'checkpoint',
		'--id',
		'C1',
		'--argv',
		'true',
		'--expect',
		'-',
		'--base',
		base,
		'app.txt',
		'new.txt',
	);
	if (checkpoint.code !== 0) throw new Error(checkpoint.err);

	const anchor = () => {
		const result = run('anchor');
		if (result.code !== 0) throw new Error(result.err);
		return result.out.trim();
	};
	const verifyAnchor = (receipt: string) =>
		run('verify-anchor', '--receipt', receipt);
	/** Publish the artifacts again for the same manifest bytes. */
	const regenerate = () => {
		const staging = path.join(reproDir, 'staging.manifest');
		fs.copyFileSync(files.manifest, staging);
		const result = spawn(
			repo,
			[
				Bun.which('node') ?? process.execPath,
				GENERATOR,
				staging,
				trace,
				SLUG,
				'--publish',
				git(repo, 'hash-object', '--no-filters', files.manifest),
			],
			'AC1\tPRESERVING\tC1\ttrue\t-\n',
		);
		if (result.code !== 0) throw new Error(result.err);
	};
	return { repo, base, trace, files, run, anchor, verifyAnchor, regenerate };
}

const BOTH = 'C1\tapp.txt\n';
const oldShape = (receipt: string) => receipt.replace(/ copies=[0-9a-f]+$/, '');

describe('repro-check.sh anchor binds the declarations', () => {
	test('the receipt ends with the blob id of checkpoint.copies', () => {
		const declared = fixture(BOTH);
		expect(declared.anchor()).toEndWith(
			` copies=${git(declared.repo, 'hash-object', '--no-filters', declared.files.copies)}`,
		);
		const bare = fixture();
		// The blob id of empty input.
		expect(bare.anchor()).toEndWith(
			' copies=e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
		);
	}, 120_000);

	test('a removed declaration with a matching driver fails verify-anchor', () => {
		const box = fixture(BOTH);
		const receipt = box.anchor();
		expect(box.verifyAnchor(receipt).code).toBe(0);
		fs.rmSync(box.files.copies);
		box.regenerate();
		expect(box.run('verify-generated').code, 'control: driver matches').toBe(0);

		const result = box.verifyAnchor(receipt);
		expect(result.code).toBe(1);
		expect(result.err).toContain(
			'anchor copies digest does not match repro/checkpoint.copies',
		);
	}, 120_000);

	test('a declaration added after an anchor without one fails verify-anchor', () => {
		const box = fixture();
		const receipt = box.anchor();
		fs.writeFileSync(box.files.copies, BOTH);
		box.regenerate();
		expect(box.run('verify-generated').code, 'control: driver matches').toBe(0);

		const result = box.verifyAnchor(receipt);
		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain(
			'anchor copies digest does not match repro/checkpoint.copies',
		);
	}, 120_000);

	test('a receipt without copies= is refused when the driver cannot be searched', () => {
		const box = fixture(BOTH);
		const receipt = oldShape(box.anchor());
		expect(box.verifyAnchor(receipt).code, 'control').toBe(0);
		const shims = path.join(box.repo, 'shims');
		fs.mkdirSync(shims);
		// Fails only the search of the driver.
		fs.writeFileSync(
			path.join(shims, 'grep'),
			'#!/usr/bin/env bash\ncase "$*" in *"base bytes kept"*) echo "stand-in: grep failed" >&2; exit 2;; esac\nPATH="${PATH#*:}"\nexec grep "$@"\n',
			{ mode: 0o755 },
		);
		const launch =
			'export PATH="/usr/bin:/bin:$PATH"; d="$1"; shift; if command -v cygpath >/dev/null 2>&1; then d="$(cygpath -u "$d")"; fi; export PATH="$d:$PATH"; exec bash "$@"';

		const result = spawn(box.repo, [
			resolveBash(),
			'-c',
			launch,
			'bash',
			shims,
			SCRIPT,
			'verify-anchor',
			'--slug',
			SLUG,
			'--receipt',
			receipt,
		]);

		expect(result.err).toContain('stand-in: grep failed');
		expect(result.code, result.err).toBe(2);
		expect(result.err).not.toContain('placement not bound');
	}, 120_000);

	test('anchor refuses a checkpoint.copies that is not a file', () => {
		const box = fixture();
		fs.mkdirSync(box.files.copies);
		const result = box.run('anchor');

		expect(result.code).toBe(2);
		expect(result.err).toContain('refusing non-regular target');
	}, 120_000);

	test('a receipt without copies= passes when every base path is copied', () => {
		const box = fixture(BOTH);
		const result = box.verifyAnchor(oldShape(box.anchor()));

		expect(result.code, result.err).toBe(0);
		expect(result.err).toContain(
			'no copies=, placement not bound; declared: [C1 app.txt]',
		);
	}, 120_000);

	test('a receipt without copies= fails when a base path is not declared', () => {
		const box = fixture();
		const result = box.verifyAnchor(oldShape(box.anchor()));

		expect(result.code).toBe(1);
		expect(result.err).toContain(
			'does not bind placement; declare each base-present pair',
		);
	}, 120_000);

	test('a receipt without copies= needs the driver it speaks about', () => {
		const box = fixture(BOTH);
		const receipt = oldShape(box.anchor());
		fs.rmSync(box.files.driver);
		const result = box.verifyAnchor(receipt);

		expect(result.code).toBe(1);
		expect(result.err).toContain('repro/replay-base.sh missing or unsafe');
	}, 120_000);
});

describe('repro-check.sh declaration file and driver shapes', () => {
	test('anchor refuses a linked checkpoint.copies', () => {
		const box = fixture();
		const target = path.join(box.repo, 'elsewhere');
		fs.writeFileSync(target, BOTH);
		try {
			fs.symlinkSync(target, box.files.copies, 'file');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
			// Windows refuses a native link; Git Bash still makes and reads its own.
			const ln = 'MSYS=winsymlinks:sys /usr/bin/ln -s -- "$1" "$2"';
			const name = path.basename(box.files.copies);
			const cmd = [resolveBash(), '-c', ln, 'bash', '../elsewhere', name];
			const made = spawn(path.dirname(box.files.copies), cmd);
			if (made.code !== 0) throw new Error(`ln failed: ${made.err}`);
		}
		const result = box.run('anchor');

		expect(result.code).toBe(2);
		expect(result.err).toContain('refusing non-regular target');
	}, 120_000);

	test('a version 1 manifest has no driver to check', () => {
		const box = fixture();
		fs.writeFileSync(
			box.files.manifest,
			fs
				.readFileSync(box.files.manifest, 'utf8')
				.replace(/manifest v[23] rows=/, 'manifest v1 rows='),
		);
		fs.rmSync(box.files.driver);
		const result = box.verifyAnchor(oldShape(box.anchor()));

		expect(result.code, result.err).toBe(0);
		expect(result.err).toContain('no copies=, placement not bound; declared:');
	}, 120_000);
});

/** The driver that the scripts of 171ae54876e4 wrote for this fixture. */
function olderDriver(base: string, blobs: [string, string][]): string {
	const frozen = blobs
		.map(([file, blob]) => `'--frozen-copy' '${file}' '${blob}'`)
		.join(' ');
	return [
		'#!/usr/bin/env bash',
		'# GENERATED from checkpoint.manifest. Run from the repository root.',
		'# checkpoint-artifacts-format: 3',
		'set -eu',
		'trace_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && git rev-parse --show-toplevel)"',
		'trace_prefix="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && git rev-parse --show-prefix)"',
		'repo_root="$trace_dir"',
		'trace_dir="${trace_dir}/${trace_prefix%/}"',
		'cd -- "$repo_root"',
		'candidates=(.agents/skills/issue-tracer/scripts/repro-check.sh)',
		'if [ -n "${HOME:-}" ]; then',
		'  for skill_root in .claude .codex .agents .zcode; do',
		'    candidates+=("$HOME/$skill_root/skills/issue-tracer/scripts/repro-check.sh")',
		'  done',
		'fi',
		'candidates+=(.opencode/skills/issue-tracer/scripts/repro-check.sh)',
		'script=',
		'for candidate in "${candidates[@]}"; do',
		'  if [ -f "$candidate" ] && [ -r "$candidate" ]; then script="$candidate"; break; fi',
		'done',
		'if [ -z "$script" ]; then',
		'  echo "issue-tracer replay: no readable repro-check.sh found" >&2',
		'  exit 127',
		'fi',
		`bash -- "$script" verify-generated --slug '${SLUG}' --trace-dir "$trace_dir"`,
		`bash -- "$script" run --trace-dir "$trace_dir" '--base-only' '--slug' '${SLUG}' '--base' '${base}' '--id' 'C1' '--class' 'PRESERVING' '--expect' '-' ${frozen} -- bash -c 'true'`,
		'',
	].join('\n');
}

describe('a trace made by the older scripts', () => {
	test('goes stale, and declaring the pairs restores driver and receipt', () => {
		const box = fixture();
		const receipt = oldShape(box.anchor());
		const blobs = ['app.txt', 'new.txt'].map(
			(file) => [file, git(box.repo, 'hash-object', file)] as [string, string],
		);
		fs.writeFileSync(box.files.driver, olderDriver(box.base, blobs));
		// The driver looks for the skill in the repository first.
		const runner = path.join(box.repo, '.agents/skills/issue-tracer/scripts');
		fs.mkdirSync(runner, { recursive: true });
		fs.writeFileSync(
			path.join(runner, 'repro-check.sh'),
			`#!/usr/bin/env bash\nexec bash '${SCRIPT.replaceAll('\\', '/')}' "$@"\n`,
		);

		const stale = box.run('verify-generated');
		expect(stale.code).toBe(1);
		expect(stale.err).toContain('stale generated checkpoint artifact');
		expect(stale.err).toContain('list in repro/checkpoint.copies');

		fs.writeFileSync(box.files.copies, BOTH);
		const fresh = box.run('verify-generated');
		expect(fresh.code, fresh.err).toBe(0);
		const anchored = box.verifyAnchor(receipt);
		expect(anchored.code, anchored.err).toBe(0);
		const replay = spawn(box.repo, bashCommand(box.files.driver));
		expect(replay.code, replay.err).toBe(0);
		expect(replay.out).toContain('base C1');
	}, 180_000);
});
