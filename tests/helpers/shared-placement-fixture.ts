import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from './bash';
import { safeRmRecursive } from './safe-test-dir';
import { canonicalMkdtemp } from './tmpdir';

/**
 * Throwaway repository that drives the real issue-tracer checkpoint and replay
 * scripts. Shared by the generate-checkpoint-artifacts placement and re-gate
 * suites; call removeFixtures() in afterEach.
 */
const scripts = '.opencode/skills/issue-tracer/scripts';
const sourceScripts = path.resolve(import.meta.dir, '../..', scripts);
const slug = 'placement';
const trace = `.agents/issue-traces/${slug}`;
export const T = 'tests/t.test.ts';
export const S = 'src/lib.ts';
export const DATA = 'tests/data.txt';
const ARGV = `bun test ./${T}`;
const EXPECT = '^error: TARGET-DEFECT';

export const lib = (value: string) => `export const get = () => '${value}';\n`;
export const head = "import { expect, test } from 'bun:test';\n";
export const target = (imports: string, read: string) =>
	`${head}${imports}test('t', () => {\n\texpect(${read}.length, 'premise').toBeGreaterThan(0);\n\texpect(${read}, 'TARGET-DEFECT').toBe('fixed');\n});\n`;
export const RED = target("import { get } from '../src/lib';\n", 'get()');
const roots: string[] = [];

export function removeFixtures() {
	for (const root of roots.splice(0)) safeRmRecursive(root);
}

export function fixture(baseFiles: Record<string, string> = {}) {
	const container = canonicalMkdtemp('shared-placement-');
	roots.push(container);
	const root = path.join(container, 'repo');
	const home = path.join(container, 'home');
	const tmp = path.join(container, 'tmp');
	for (const dir of [root, home, tmp]) fs.mkdirSync(dir);
	// An isolated HOME keeps the replay driver from picking a user-installed
	// repro-check.sh; an isolated temp dir keeps worktrees inside the container.
	const env = {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		TEMP: tmp,
		TMP: tmp,
		TMPDIR: tmp.replaceAll('\\', '/'),
		BASH_ENV: undefined,
	};

	const at = (file: string) => path.join(root, file);
	const write = (file: string, body: string) => {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), body);
	};

	function execute(cmd: string[], timeout: number) {
		const result = Bun.spawnSync({
			cmd,
			cwd: root,
			env,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout,
		});
		return {
			code: result.exitCode,
			output: result.stdout.toString() + result.stderr.toString(),
		};
	}

	function git(...args: string[]) {
		const result = execute(['git', ...args], 10_000);
		if (result.code !== 0) throw new Error(result.output);
		return result.output.trim();
	}

	git('init', '-q', '-b', 'main');
	// One write instead of three `git config` spawns.
	fs.appendFileSync(
		at('.git/config'),
		'[user]\n\tname = Placement fixture\n\temail = placement@example.invalid\n[core]\n\tautocrlf = false\n',
	);
	write('.gitignore', '.agents/issue-traces/\n');
	write(S, lib('broken'));
	for (const [file, body] of Object.entries(baseFiles)) write(file, body);
	fs.cpSync(sourceScripts, at(scripts), { recursive: true });
	git('add', '.');
	git('commit', '-qm', 'base');
	const base = git('rev-parse', 'HEAD');

	const rows = new Map<string, string>();
	function checkpoint(
		files: string[],
		{ id = 'C1', cls = 'DISCRIMINATING', argv = ARGV, expected = EXPECT } = {},
	) {
		rows.set(
			id,
			`| AC${id.slice(1)} | ${cls} | ${id} | ${argv} | ${expected} | - | - | - |`,
		);
		write(
			`${trace}/02-reproduction.md`,
			[
				'## Acceptance checks',
				'| AC | class | check | argv | expect | pre-fix | post-fix | notes |',
				'|---|---|---|---|---|---|---|---|',
				...rows.values(),
				'',
			].join('\n'),
		);
		const args = ['checkpoint', '--slug', slug, '--base', base, '--id', id];
		args.push('--argv', argv, '--expect', expected, '--', ...files);
		return execute(
			bashCommand(at(`${scripts}/repro-check.sh`), ...args),
			45_000,
		);
	}

	const manifest = at(`${trace}/repro/checkpoint.manifest`);
	const driver = at(`${trace}/repro/replay-base.sh`);
	const declarations = at(`${trace}/repro/checkpoint.copies`);
	return {
		write,
		checkpoint,
		manifest,
		driver,
		declare: (...files: string[]) =>
			write(
				`${trace}/repro/checkpoint.copies`,
				files.map((file) => `C1\t${file}\n`).join(''),
			),
		/** Appends a PRESERVING C2 check; C1's manifest row stays unchanged. */
		appendCheck: () =>
			checkpoint(['.gitignore'], {
				id: 'C2',
				cls: 'PRESERVING',
				argv: 'echo kept',
				expected: 'kept',
			}),
		published: () =>
			[manifest, driver].map((file) => fs.readFileSync(file, 'base64')),
		absent: () => [manifest, driver].filter((file) => !fs.existsSync(file)),
		externalPath: (name: string) => path.join(container, name),
		undeclare: () => fs.rmSync(declarations),
		replay: () => execute(bashCommand(driver), 30_000),
		baseLog: () => fs.readFileSync(at(`${trace}/repro/C1.base.log`), 'utf8'),
		/** Paths the generated driver copies onto the base tree. */
		copied: () =>
			[
				...fs
					.readFileSync(driver, 'utf8')
					.matchAll(/'--frozen-copy' '([^']+)'/g),
			].map((match) => match[1]),
	};
}

export type Fixture = ReturnType<typeof fixture>;
export type Result = ReturnType<Fixture['checkpoint']>;
