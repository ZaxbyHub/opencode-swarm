/**
 * AC1 (issue #4156) — the checkpoint generator must not hand the BASE leg a
 * frozen copy of a path that already exists in the check's base commit, must
 * never copy for a NEW-SURFACE check, must copy a path the trace DECLARES as
 * the check file, must leave a visible NOTE for an undeclared base path, and
 * must fail closed when the base or git cannot be resolved.
 *
 * RED at base, GREEN after the fix.
 *
 * The real generator is driven: a throwaway git repository holds the base
 * commit, the manifest and the trace directory, and the acceptance table is
 * piped on stdin exactly as the issue-tracer protocol does.
 *
 * The declaration file is the issue's Design form: `repro/checkpoint.copies`,
 * one `<check-id>\t<path>` line per file that must be copied although it
 * exists at base.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const ROOT = path.resolve(import.meta.dir, '..', '..', '..');
const SCRIPT = path.join(
	ROOT,
	'.opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs',
);
// The .mjs runs under node when the host has one and under bun otherwise;
// either way the file under test is the one in this tree.
const RUNNER = Bun.which('node') ?? process.execPath;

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
	if (p.exitCode === null)
		throw new Error(`git ${args.join(' ')} was killed (timeout)`);
	if (p.exitCode !== 0) throw new Error(p.stderr.toString());
	return p.stdout.toString().trim();
}

interface Fixture {
	repo: string;
	trace: string;
	base: string;
	blobs: { app: string; headOnly: string };
}

/**
 * Build the throwaway repository:
 *   base commit  -> src/app.ts and tests/base.test.ts exist
 *   head commit  -> tests/head-only.test.ts appears (absent from the base)
 * The trace directory sits inside the repository, as the protocol requires.
 */
function fixture(): Fixture {
	const repo = canonicalMkdtemp('p4156-ac1-repo-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'ac1@example.invalid');
	git(repo, 'config', 'user.name', 'AC1');
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const x = 1;\n');
	fs.writeFileSync(path.join(repo, 'tests', 'base.test.ts'), '// base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const base = git(repo, 'rev-parse', 'HEAD');
	fs.writeFileSync(
		path.join(repo, 'tests', 'head-only.test.ts'),
		[
			"import { expect, test } from 'bun:test';",
			"test('head only', () => {",
			"\texpect(1, 'RED: head only').toBe(2);",
			'});',
			'',
		].join('\n'),
	);
	// The code under test differs between base and head, so copying the head
	// bytes onto the base leg would really replace the base bytes.
	fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const x = 2;\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'head');
	const trace = path.join(repo, '.agents', 'issue-traces', 'issue-1');
	fs.mkdirSync(path.join(trace, 'repro'), { recursive: true });
	return {
		repo,
		trace,
		base,
		blobs: {
			app: git(repo, 'rev-parse', 'HEAD:src/app.ts'),
			headOnly: git(repo, 'rev-parse', 'HEAD:tests/head-only.test.ts'),
		},
	};
}

interface PublishOptions {
	/** Content of `repro/checkpoint.copies` (absent when undefined). */
	copies?: string;
	/** The base commit named by every manifest row. */
	base?: string;
	/** The environment the generator runs with. */
	env?: Record<string, string>;
	/** `--verify` re-generates and compares; it must not rewrite the manifest. */
	mode?: '--publish' | '--verify';
	/** An explicit manifest path (the published one, in `--verify` mode). */
	manifestPath?: string;
}

/**
 * Publish the checkpoint artifacts for three checks:
 *   C1  DISCRIMINATING  frozen path src/app.ts          (exists at base)
 *   C2  NEW-SURFACE     frozen path tests/head-only.test.ts (absent at base)
 *   C3  DISCRIMINATING  frozen path tests/head-only.test.ts (absent at base)
 */
function publish(
	box: Fixture,
	options: PublishOptions = {},
): { code: number; out: string; err: string } {
	const manifest =
		options.manifestPath ?? path.join(box.trace, 'repro', 'staging.manifest');
	const base = options.base ?? box.base;
	if (options.mode !== '--verify') {
		const rows = [
			`1\tCHECKPOINT\tsrc/app.ts\t${box.blobs.app}\t100644\tC1\tbun --smol test c1.test.ts\tRED\t${base}\t-`,
			`2\tCHECKPOINT\ttests/head-only.test.ts\t${box.blobs.headOnly}\t100644\tC2\tbun --smol test c2.test.ts\tRED\t${base}\t-`,
			`3\tCHECKPOINT\ttests/head-only.test.ts\t${box.blobs.headOnly}\t100644\tC3\tbun --smol test c3.test.ts\tRED\t${base}\t-`,
		];
		fs.writeFileSync(
			manifest,
			`# issue-tracer checkpoint manifest v2 rows=${rows.length}\n${rows.join('\n')}\n`,
		);
	}
	if (options.copies !== undefined) {
		fs.writeFileSync(
			path.join(box.trace, 'repro', 'checkpoint.copies'),
			options.copies,
		);
	}
	const table = [
		'AC1\tDISCRIMINATING\tC1\tbun --smol test c1.test.ts\tRED',
		'AC2\tNEW-SURFACE\tC2\tbun --smol test c2.test.ts\tRED',
		'AC3\tDISCRIMINATING\tC3\tbun --smol test c3.test.ts\tRED',
	].join('\n');
	// Run from a sub-directory: the base lookup must resolve the repository
	// root, not the caller's working directory.
	const cwd = path.join(box.repo, 'src');
	const p = Bun.spawnSync({
		cmd: [
			RUNNER,
			SCRIPT,
			manifest,
			box.trace,
			'issue-1',
			options.mode ?? '--publish',
			'',
		],
		cwd,
		env: options.env ?? process.env,
		stdin: Buffer.from(`${table}\n`, 'utf8'),
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	return {
		code: p.exitCode ?? 1,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

function driverLine(content: string, id: string): string {
	return (
		content.split('\n').find((line) => line.includes(`'--id' '${id}'`)) ?? ''
	);
}

function driverPath(box: Fixture): string {
	return path.join(box.trace, 'repro', 'replay-base.sh');
}

function driver(box: Fixture): string {
	return fs.readFileSync(driverPath(box), 'utf8');
}

/** An environment in which no `git` can be found at all. */
function envWithoutGit(emptyDir: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		// Windows spells the variable `Path` in some environments; drop both.
		if (key.toLowerCase() === 'path') continue;
		env[key] = value;
	}
	env.PATH = emptyDir;
	return env;
}

describe('generate-checkpoint-artifacts.mjs base-leg copy rule (AC1)', () => {
	test('a frozen path that exists at base is not copied', () => {
		const box = fixture();
		const result = publish(box);
		expect(result.code, 'fixture: generator refused to publish').toBe(0);
		const line = driverLine(driver(box), 'C1');
		expect(line, 'fixture: no driver line for C1').not.toBe('');
		expect(
			{
				frozenCopyFlag: line.includes('--frozen-copy'),
				appPath: line.includes('src/app.ts'),
			},
			'AC1-DEFECT: base path copied to the base leg',
		).toEqual({ frozenCopyFlag: false, appPath: false });
	}, 20_000);

	test('a NEW-SURFACE check is never given a frozen copy', () => {
		const box = fixture();
		const result = publish(box);
		expect(result.code, 'fixture: generator refused to publish').toBe(0);
		const line = driverLine(driver(box), 'C2');
		expect(line, 'fixture: no driver line for C2').not.toBe('');
		expect(
			{
				frozenCopyFlag: line.includes('--frozen-copy'),
				headOnlyPath: line.includes('tests/head-only.test.ts'),
			},
			'AC1-DEFECT: NEW-SURFACE check was copied',
		).toEqual({ frozenCopyFlag: false, headOnlyPath: false });
	}, 20_000);

	test('a head-only path is still copied for a DISCRIMINATING check', () => {
		const box = fixture();
		const result = publish(box);
		expect(result.code, 'fixture: generator refused to publish').toBe(0);
		const line = driverLine(driver(box), 'C3');
		expect(line, 'fixture: no driver line for C3').not.toBe('');
		expect(line, 'AC1-CONTRACT: a head-only path was not copied').toContain(
			'--frozen-copy',
		);
		expect(line, 'AC1-CONTRACT: a head-only path was not copied').toContain(
			`'tests/head-only.test.ts'`,
		);
	}, 20_000);

	test('a declared path that exists at base IS copied', () => {
		const box = fixture();
		// C1's frozen path exists at base; the trace declares it as a file that
		// must be copied anyway.
		const result = publish(box, { copies: 'C1\tsrc/app.ts\n' });
		expect(result.code, 'fixture: generator refused to publish').toBe(0);
		const line = driverLine(driver(box), 'C1');
		expect(line, 'fixture: no driver line for C1').not.toBe('');
		expect(
			line,
			'AC1-CONTRACT: the declared base path was not copied',
		).toContain('--frozen-copy');
		expect(
			line,
			'AC1-CONTRACT: the declared base path was not copied',
		).toContain(`'src/app.ts'`);
	}, 20_000);

	test('a declaration naming a pair outside the manifest fails generation', () => {
		const box = fixture();
		// tests/head-only.test.ts is in the manifest, but under C2/C3 - not
		// under C1 - so this (check-id, path) pair is outside the manifest.
		const result = publish(box, { copies: 'C1\ttests/head-only.test.ts\n' });
		expect(
			{
				exitedZero: result.code === 0,
				driverLeft: fs.existsSync(driverPath(box)),
			},
			'AC1-DEFECT: the declaration outside the manifest was accepted or left a driver behind',
		).toEqual({ exitedZero: false, driverLeft: false });
	}, 20_000);

	test('an undeclared base path is noted in the driver', () => {
		const box = fixture();
		const result = publish(box);
		expect(result.code, 'fixture: generator refused to publish').toBe(0);
		const note = driver(box)
			.split('\n')
			.find((line) => /^\s*#\s*NOTE/.test(line) && line.includes('src/app.ts'));
		expect(
			note ?? '',
			'AC1-DEFECT: the driver carries no NOTE line naming the undeclared base path',
		).not.toBe('');
	}, 20_000);

	test('a base commit that does not resolve fails generation closed', () => {
		const box = fixture();
		// A well-formed 40-hex commit that is not in this repository.
		const result = publish(box, { base: '1'.repeat(40) });
		expect(
			{
				exitedZero: result.code === 0,
				driverLeft: fs.existsSync(driverPath(box)),
			},
			'AC1-DEFECT: the unresolvable base commit was accepted or left a driver behind',
		).toEqual({ exitedZero: false, driverLeft: false });
	}, 20_000);

	test('a git that cannot run fails generation closed', () => {
		const box = fixture();
		const empty = path.join(box.repo, 'no-git-here');
		fs.mkdirSync(empty, { recursive: true });
		const result = publish(box, { env: envWithoutGit(empty) });
		expect(
			{
				exitedZero: result.code === 0,
				driverLeft: fs.existsSync(driverPath(box)),
			},
			'AC1-DEFECT: the missing git was accepted or left a driver behind',
		).toEqual({ exitedZero: false, driverLeft: false });
	}, 20_000);

	test('verify reports a declared driver stale when the declaration is removed', () => {
		const box = fixture();
		const published = publish(box, { copies: 'C1\tsrc/app.ts\n' });
		expect(published.code, 'fixture: generator refused to publish').toBe(0);
		expect(
			driverLine(driver(box), 'C1'),
			'AC1-CONTRACT: the declared base path was not copied',
		).toContain('--frozen-copy');
		// Removing the declaration changes the decision for the same manifest,
		// so the driver on disk is stale.
		fs.rmSync(path.join(box.trace, 'repro', 'checkpoint.copies'));
		const verified = publish(box, {
			mode: '--verify',
			manifestPath: path.join(box.trace, 'repro', 'checkpoint.manifest'),
		});
		expect(verified.code, 'AC1-DEFECT: the stale driver was accepted').not.toBe(
			0,
		);
	}, 20_000);
});
