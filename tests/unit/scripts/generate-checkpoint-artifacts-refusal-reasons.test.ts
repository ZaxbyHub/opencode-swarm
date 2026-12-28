/**
 * Issue #4156: each refusal of the checkpoint generator must say why it
 * refused. A non-zero exit and a missing driver are also what a crash leaves,
 * so every case asserts the stderr reason, and starts from a published trace
 * that `--verify` accepts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs',
);
const RUNNER = Bun.which('node') ?? process.execPath;
// One PRESERVING check, so no case depends on the freeze gate.
const ARGV = 'bun --smol test c1.test.ts';
const TABLE = `AC1\tPRESERVING\tC1\t${ARGV}\t-\n`;

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function run(cmd: string[], cwd: string, env = process.env, input = '') {
	const p = Bun.spawnSync({
		cmd,
		cwd,
		env,
		stdin: Buffer.from(input, 'utf8'),
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	if (p.exitCode === null) throw new Error(`${cmd.join(' ')} was killed`);
	return { code: p.exitCode, err: p.stderr.toString(), out: p.stdout };
}

function git(cwd: string, ...args: string[]): string {
	const result = run(['git', ...args], cwd);
	if (result.code !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${result.err}`);
	return result.out.toString().trim();
}

/** A trace published with its one base-present file declared. */
function published() {
	const repo = canonicalMkdtemp('p4156-refusal-repo-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'refusal@example.invalid');
	git(repo, 'config', 'user.name', 'Refusal');
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 1;\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const base = git(repo, 'rev-parse', 'HEAD');
	const blob = git(repo, 'rev-parse', 'HEAD:app.ts');
	const dir = path.join(repo, '.agents/issue-traces/issue-1/repro');
	fs.mkdirSync(dir, { recursive: true });
	const trace = path.dirname(dir);
	const files = {
		staging: path.join(dir, 'staging.manifest'),
		manifest: path.join(dir, 'checkpoint.manifest'),
		copies: path.join(dir, 'checkpoint.copies'),
		driver: path.join(dir, 'replay-base.sh'),
	};
	const writeStaging = (rowBase: string) =>
		fs.writeFileSync(
			files.staging,
			`# issue-tracer checkpoint manifest v2 rows=1\n1\tCHECKPOINT\tapp.ts\t${blob}\t100644\tC1\t${ARGV}\t-\t${rowBase}\t-\n`,
		);
	const generate = (mode: '--publish' | '--verify', env = process.env) =>
		run(
			[
				RUNNER,
				SCRIPT,
				mode === '--verify' ? files.manifest : files.staging,
				trace,
				'issue-1',
				mode,
				'',
			],
			repo,
			env,
			TABLE,
		);

	writeStaging(base);
	fs.writeFileSync(files.copies, 'C1\tapp.ts\n');
	const first = generate('--publish');
	if (first.code !== 0) throw new Error(`fixture publish: ${first.err}`);
	const control = generate('--verify');
	expect(control, 'control: the intact trace was not accepted').toMatchObject({
		code: 0,
		err: '',
	});
	return { repo, base, files, generate, writeStaging };
}

/** A publish of the same trace again: the reason, and no driver. */
function refusedPublish(
	box: ReturnType<typeof published>,
	reason: string | RegExp,
	{ rowBase = box.base, env = process.env } = {},
) {
	// A publish moves the staging manifest into place; start a fresh one.
	box.writeStaging(rowBase);
	fs.rmSync(box.files.manifest);
	fs.rmSync(box.files.driver);
	const result = box.generate('--publish', env);
	expect(result.code, 'the refusal did not happen').not.toBe(0);
	expect(result.err).toMatch(reason);
	expect(fs.existsSync(box.files.driver), 'a driver was left').toBe(false);
	return result;
}

/** The environment with no `git` to be found. */
function withoutGit(emptyDir: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env))
		if (value !== undefined && key.toLowerCase() !== 'path') env[key] = value;
	env.PATH = emptyDir;
	return env;
}

describe('generate-checkpoint-artifacts.mjs says why it refuses', () => {
	test('a declaration naming a pair outside the manifest', () => {
		const box = published();
		fs.writeFileSync(box.files.copies, 'C2\tapp.ts\n');

		refusedPublish(box, 'checkpoint.copies names a pair outside the manifest');
	}, 60_000);

	test('a base commit that is not in the repository', () => {
		const box = published();
		refusedPublish(box, 'does not resolve to a commit', {
			rowBase: '1'.repeat(40),
		});
	}, 60_000);

	test('a git that cannot run', () => {
		const box = published();
		const empty = path.join(box.repo, 'no-git-here');
		fs.mkdirSync(empty);

		// The start failure itself, not only the message a missing base gets.
		// Node says ENOENT, Bun says "not found in $PATH".
		refusedPublish(box, /base [\s\S]*(ENOENT|not found in \$PATH)/, {
			env: withoutGit(empty),
		});
	}, 60_000);

	test('a driver that is stale after its declaration was removed', () => {
		const box = published();
		fs.rmSync(box.files.copies);
		const before = fs.readFileSync(box.files.driver, 'utf8');

		const result = box.generate('--verify');

		expect(result.code, 'the stale driver was accepted').not.toBe(0);
		expect(result.err).toContain('stale generated checkpoint artifact');
		expect(fs.readFileSync(box.files.driver, 'utf8')).toBe(before);
	}, 60_000);
});
