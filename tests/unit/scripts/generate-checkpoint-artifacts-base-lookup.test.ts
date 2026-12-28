/**
 * How the checkpoint generator asks git about a frozen path, what it says when
 * it refuses, and what it says when the replay will not run the frozen bytes.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs',
);
const NODE = Bun.which('node');
const RUNNER = NODE ?? process.execPath;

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
	if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr}`);
	return p.stdout.toString().trim();
}

interface Row {
	id: string;
	file: string;
}

/**
 * app.ts and a.test.ts differ between base and head, same.txt is equal at both,
 * new.txt is absent at base.
 */
function fixture(rows: Row[]) {
	const repo = canonicalMkdtemp('ckpt-lookup-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 't@example.invalid');
	git(repo, 'config', 'user.name', 'T');
	git(repo, 'config', 'core.autocrlf', 'false');
	const write = (name: string, text: string) =>
		fs.writeFileSync(path.join(repo, name), text);
	write('app.ts', 'base\n');
	write('a.test.ts', '// base\n');
	write('same.txt', 'same\n');
	write('-dash.txt', 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const base = git(repo, 'rev-parse', 'HEAD');
	write('app.ts', 'head\n');
	write('a.test.ts', '// head\n');
	write('new.txt', 'new\n');
	write('-dash.txt', 'head\n');
	const trace = path.join(repo, '.agents', 'issue-traces', 'issue-1');
	const reproDir = path.join(trace, 'repro');
	fs.mkdirSync(reproDir, { recursive: true });
	const manifest = path.join(reproDir, 'checkpoint.manifest');
	const copies = path.join(reproDir, 'checkpoint.copies');
	const driver = path.join(reproDir, 'replay-base.sh');

	function publish({
		classification = 'PRESERVING',
		mode = '--publish',
		rowBase = base,
		env = process.env as Record<string, string | undefined>,
		preload = '',
	} = {}) {
		let target = manifest;
		if (mode === '--publish') {
			target = path.join(reproDir, 'staging.manifest');
			const lines = rows.map(({ id, file }, index) => {
				const blob = git(repo, 'hash-object', '--', file);
				return `${index + 1}\tCHECKPOINT\t${file}\t${blob}\t100644\t${id}\ttrue\tRED\t${rowBase}\t-`;
			});
			fs.writeFileSync(
				target,
				`# issue-tracer checkpoint manifest v2 rows=${lines.length}\n${lines.join('\n')}\n`,
			);
			fs.rmSync(manifest, { force: true });
		}
		const ids = [...new Set(rows.map((row) => row.id))];
		const table = ids
			.map((id, i) => `AC${i + 1}\t${classification}\t${id}\ttrue\tRED`)
			.join('\n');
		const hook = preload ? [NODE ? '--require' : '--preload', preload] : [];
		const p = Bun.spawnSync({
			cmd: [RUNNER, ...hook, SCRIPT, target, trace, 'issue-1', mode, ''],
			cwd: repo,
			env,
			stdin: Buffer.from(`${table}\n`),
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 90_000,
		});
		if (p.exitCode === null) throw new Error('the generator was killed');
		return { code: p.exitCode, err: p.stderr.toString() };
	}

	const notes = () =>
		fs
			.readFileSync(driver, 'utf8')
			.split('\n')
			.filter((line) => line.startsWith('# NOTE: '));
	return { repo, base, trace, copies, driver, publish, notes };
}

const ALL: Row[] = [
	{ id: 'C1', file: 'app.ts' },
	{ id: 'C1', file: 'same.txt' },
	{ id: 'C1', file: 'new.txt' },
];

/** A preload that runs `body` before each git call of the generator. */
function gitHook(dir: string, body: string[]): string {
	const preload = path.join(dir, 'git-hook.cjs');
	fs.writeFileSync(
		preload,
		[
			"const cp = require('node:child_process');",
			"const fs = require('node:fs');",
			'const real = cp.spawnSync;',
			'cp.spawnSync = (cmd, args, options) => {',
			"  if (cmd === 'git') {",
			...body,
			'  }',
			'  return real(cmd, args, options);',
			'};',
			"require('node:module').syncBuiltinESMExports();",
			'',
		].join('\n'),
	);
	return preload;
}

/** A git that answers `cat-file -e <base>:<path>` as some older releases do. */
const oldGit = (dir: string, log: string) =>
	gitHook(dir, [
		`    fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');`,
		"    if (args[0] === 'cat-file' && args[1] === '-e' && !args[2].endsWith('^{commit}'))",
		"      return { status: 128, signal: null, stdout: '', stderr: 'fatal: Not a valid object name ' + args[2] + '\\n' };",
	]);

describe('generate-checkpoint-artifacts.mjs asks git once per path', () => {
	test('an older git wording for an absent path does not stop generation', () => {
		const box = fixture(ALL);
		const log = path.join(box.repo, 'git-calls.log');
		const result = box.publish({ preload: oldGit(box.repo, log) });

		expect(result.code, result.err).toBe(0);
		expect(box.notes().map((line) => line.split(' ')[2])).toEqual([
			'app.ts',
			'same.txt',
		]);
		// The stand-in was in the call path.
		expect(fs.readFileSync(log, 'utf8')).toContain('ls-tree');
	}, 60_000);

	test('git trace output on stderr does not stop generation', () => {
		const box = fixture(ALL);
		const result = box.publish({ env: { ...process.env, GIT_TRACE: '1' } });

		expect(result.code, result.err).toBe(0);
		expect(box.notes()).toHaveLength(2);
	}, 60_000);

	test('a base commit that is absent is named with a fetch hint', () => {
		const box = fixture(ALL);
		const missing = '1'.repeat(40);
		const result = box.publish({ rowBase: missing });

		expect(result.code).toBe(1);
		expect(result.err).toContain('could not check app.ts at base');
		expect(result.err).toContain(
			`does not resolve to a commit: git fetch origin ${missing}`,
		);
	}, 60_000);

	test('a tree id as the base is refused', () => {
		const box = fixture(ALL);
		const tree = git(box.repo, 'rev-parse', `${box.base}^{tree}`);
		const result = box.publish({ rowBase: tree });

		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain(`could not check app.ts at base ${tree}`);
		expect(fs.existsSync(box.driver)).toBe(false);
	}, 60_000);

	test('an ls-tree answer that cannot be parsed is refused', () => {
		const box = fixture(ALL);
		const preload = gitHook(box.repo, [
			"    if (args.includes('ls-tree'))",
			"      return { status: 0, signal: null, stdout: 'garbage', stderr: '' };",
		]);
		const result = box.publish({ preload });

		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain(
			`could not read app.ts at base ${box.base}: unexpected ls-tree output`,
		);
		expect(fs.existsSync(box.driver)).toBe(false);
	}, 60_000);

	test('each base lookup has a limit of 30000 ms', () => {
		const box = fixture(ALL);
		const log = path.join(box.repo, 'timeouts.log');
		const preload = gitHook(box.repo, [
			"    if (args.includes('ls-tree'))",
			`      fs.appendFileSync(${JSON.stringify(log)}, options.timeout + '\\n');`,
		]);
		const result = box.publish({ preload });

		expect(result.code, result.err).toBe(0);
		// One lookup for each of the three paths.
		expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toEqual([
			'30000',
			'30000',
			'30000',
		]);
	}, 60_000);
});

describe('generate-checkpoint-artifacts.mjs says what the replay runs', () => {
	test('differing frozen bytes are named in the driver and on stderr', () => {
		const box = fixture(ALL);
		const result = box.publish();
		expect(result.code, result.err).toBe(0);

		expect(box.notes()).toEqual([
			`# NOTE: app.ts exists at base ${box.base}; base bytes kept, frozen bytes differ`,
			`# NOTE: same.txt exists at base ${box.base}; base bytes kept`,
		]);
		expect(result.err.trim().split('\n')).toEqual([
			'generate-checkpoint-artifacts: C1 uses the base bytes of app.ts, not the frozen ones',
		]);
	}, 60_000);

	test('--verify does not repeat the base bytes line', () => {
		const box = fixture(ALL);
		const published = box.publish();
		expect(published.err, 'control').toContain('uses the base bytes of app.ts');
		const result = box.publish({ mode: '--verify' });

		expect(result.code, result.err).toBe(0);
		expect(result.err).not.toContain('uses the base bytes');
	}, 60_000);

	test('a stale driver names the remedy for an older trace', () => {
		const box = fixture(ALL);
		expect(box.publish().code).toBe(0);
		fs.appendFileSync(box.driver, '# edited\n');
		const result = box.publish({ mode: '--verify' });

		expect(result.code).toBe(1);
		expect(result.err).toContain('stale generated checkpoint artifact: ');
		expect(result.err).toContain('(older skill version, or edited');
		expect(result.err).toContain('repro/checkpoint.copies (id, tab, path)');
	}, 60_000);

	test('a declared file whose name starts with a dash is copied', () => {
		const box = fixture([{ id: 'C1', file: '-dash.txt' }]);
		fs.writeFileSync(box.copies, 'C1\t-dash.txt\n');
		const result = box.publish();

		expect(result.code, result.err).toBe(0);
		expect(box.notes()).toEqual([]);
		expect(fs.readFileSync(box.driver, 'utf8')).toContain(
			"'--frozen-copy' '-dash.txt'",
		);
	}, 60_000);

	test('--verify refuses an undeclared DISCRIMINATING test that differs', () => {
		const box = fixture([{ id: 'C1', file: 'a.test.ts' }]);
		expect(box.publish().code).toBe(0);
		// The driver a hand edit would leave for the DISCRIMINATING class.
		const driver = fs.readFileSync(box.driver, 'utf8');
		fs.writeFileSync(
			box.driver,
			driver.replace("'PRESERVING'", "'DISCRIMINATING'"),
		);
		const result = box.publish({
			mode: '--verify',
			classification: 'DISCRIMINATING',
		});

		expect(result.code).toBe(1);
		expect(result.err).toContain(
			'declare it in repro/checkpoint.copies (check id C1, a tab, the path) (older skill version',
		);
	}, 60_000);
});

describe('generate-checkpoint-artifacts.mjs refuses a bad declaration file', () => {
	const format = '(expected a check id, a tab, a path)';
	const cases: [string, string, string][] = [
		['a space in place of the tab', 'C1 app.ts\n', `line 1 ${format}`],
		['three fields', 'C1\tapp.ts\tx\n', `line 1 ${format}`],
		[
			'a pair twice',
			'C1\tapp.ts\nC1\tapp.ts\n',
			'duplicate checkpoint.copies pair: C1 app.ts',
		],
		[
			'a path with ..',
			'C1\t../app.ts\n',
			'unsafe checkpoint.copies path on line 1 (want a repository path)',
		],
	];
	for (const [name, content, message] of cases) {
		test(name, () => {
			const box = fixture(ALL);
			fs.writeFileSync(box.copies, content);
			const result = box.publish();

			expect(result.code).toBe(1);
			expect(result.err).toContain(message);
			expect(fs.existsSync(box.driver)).toBe(false);
		}, 60_000);
	}

	test('a directory', () => {
		const box = fixture(ALL);
		fs.mkdirSync(box.copies);
		const result = box.publish();

		expect(result.code).toBe(1);
		expect(result.err).toContain('checkpoint.copies (not a file under 2 MiB)');
	}, 60_000);

	test('a change while the freeze gate runs stops the publish', () => {
		const box = fixture([
			{ id: 'C1', file: 'late.test.ts' },
			{ id: 'C1', file: 'app.ts' },
		]);
		fs.writeFileSync(
			path.join(box.repo, 'late.test.ts'),
			[
				"import { expect, test } from 'bun:test';",
				"import { writeFileSync } from 'node:fs';",
				"test('late', () => {",
				`\twriteFileSync(${JSON.stringify(box.copies)}, 'C1\\tapp.ts\\n');`,
				// vacuous-ok: source text of a fixture test that must fail, not an assertion of this file
				"\texpect(1, 'RED').toBe(2);",
				'});',
				'',
			].join('\n'),
		);
		const result = box.publish({ classification: 'DISCRIMINATING' });

		expect(fs.existsSync(box.copies), 'the gate did not run').toBe(true);
		expect(result.code).toBe(1);
		expect(result.err).toContain('checkpoint.copies changed during generation');
		expect(fs.existsSync(box.driver)).toBe(false);
	}, 120_000);
});
