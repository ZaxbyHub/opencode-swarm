import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitSpawnBounded } from '../../helpers/git-spawn-bounded';
import {
	safeRmAllRecursive,
	safeRmRecursive,
} from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import { runCli, SCRIPT } from './_check-pending-fragment-cli-helpers';

/**
 * CLI-surface coverage for the `--print-requirement` mode (issue #2955,
 * review round 1 finding MI-TEST-001 / A4).
 *
 * Everything else in the fragment-gate suite calls the exported
 * `printRequirement()` directly, which leaves the four lines that three
 * merge-blocking required checks actually depend on untested: the
 * `import.meta.main` argv dispatch, the stdin read, the CRLF strip, and the
 * no-flags fallback to `main()`. Mutating the dispatch flag string
 * (`--print-requirement` -> `--print-req`) kept every in-corpus suite green
 * while breaking all three workflow call sites at once; the first subprocess
 * case below is the named falsifier for exactly that.
 *
 * Separate file from check-pending-fragment.test.ts because it spawns a
 * process (AGENTS.md invariant 7: subprocess helpers want their own
 * isolation), and because that file is already 265 lines against the FR-006
 * 500-line cap.
 */

/** Merge-queue CI sets merge_group, and its base_sha is not in a fixture. */
const OUTSIDE_QUEUE = { GITHUB_EVENT_NAME: '' };

async function git(dir: string, ...args: string[]): Promise<void> {
	const result = await gitSpawnBounded(args, dir, 30_000);
	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
	}
}

/** Scratch repo: one base commit on main, `files` committed on a PR branch. */
async function createPrRepo(files: Record<string, string>): Promise<string> {
	const dir = canonicalMkdtemp('cpf-cli-');
	try {
		await git(dir, 'init', '-b', 'main');
		await git(dir, 'config', 'user.email', 't@t');
		await git(dir, 'config', 'user.name', 't');
		fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"1.0.0"}\n');
		await git(dir, 'add', '.');
		await git(dir, 'commit', '-m', 'base');
		await git(dir, 'checkout', '-b', 'pr-branch');
		for (const [name, content] of Object.entries(files)) {
			const target = path.join(dir, name);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, content);
		}
		await git(dir, 'add', '.');
		await git(dir, 'commit', '-m', 'pr change');
		return dir;
	} catch (error) {
		safeRmRecursive(dir);
		throw error;
	}
}

describe('check-pending-fragment CLI surface', () => {
	test('argv dispatch: --print-requirement prints the verdict line and exits 1 on a violation', () => {
		const result = runCli({
			args: ['--print-requirement'],
			stdin: 'src/index.ts\ndocs/releases/pending/other-pr.md\n',
		});
		expect(result.stdout.trim()).toBe('required=true satisfied=false');
		expect(result.exitCode).toBe(1);
	});

	test('argv dispatch: a mutated flag string falls through to main() and is caught here', () => {
		// Named falsifier: change scripts/check-pending-fragment.ts's
		// `args[0] === '--print-requirement'` to any other spelling and this
		// test fails, because the CLI stops printing the verdict line.
		const result = runCli({
			args: ['--print-requirement'],
			stdin: 'src/index.ts\n',
		});
		expect(result.stdout).toContain('required=true satisfied=false');
	});

	test('argv dispatch: satisfied verdict exits 0', () => {
		const result = runCli({
			args: ['--print-requirement', '--added', 'docs/releases/pending/mine.md'],
			stdin: 'src/index.ts\n',
		});
		expect(result.stdout.trim()).toBe('required=true satisfied=true');
		expect(result.exitCode).toBe(0);
	});

	test('stdin read: CRLF-terminated paths are accepted, not C-quoted noise', () => {
		const result = runCli({
			args: ['--print-requirement'],
			stdin: 'src/index.ts\r\ndocs/releases/pending/mine.md\r\n',
		});
		expect(result.stdout.trim()).toBe('required=true satisfied=false');
		expect(result.exitCode).toBe(1);
	});

	test('stdin read: blank lines and a trailing newline are ignored', () => {
		const result = runCli({
			args: ['--print-requirement'],
			stdin: '\nsrc/index.ts\n\n',
		});
		expect(result.stdout.trim()).toBe('required=true satisfied=false');
	});

	test('usage: an unknown flag exits 2 with a message on stderr', () => {
		const result = runCli({
			args: ['--print-requirement', '--bogus'],
			stdin: '',
		});
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain('unknown argument: --bogus');
	});

	test('usage: --added with no value exits 2 instead of classifying undefined', () => {
		// MI-TEST-008 / A2: this branch returned `error` before anything was
		// pushed into `added`; without a test, widening the bound from >=
		// to > would push `undefined` into isPendingFragment and throw.
		const result = runCli({
			args: ['--print-requirement', '--added'],
			stdin: '',
		});
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain('--added requires a value');
	});

	// The no-flag path diffs HEAD against main, so these cases build their own
	// repository. Running them against this checkout made the result depend on
	// the PR under test: every release PR changes package.json with no fragment,
	// which is a correct violation there.
	test('no-flag invocation runs the repository gate and passes a satisfied PR', async () => {
		const dir = await createPrRepo({
			'package.json': '{"version":"1.0.1"}\n',
			'docs/releases/pending/my-change.md': '# my change\n',
		});
		try {
			const result = runCli({
				args: [],
				stdin: '',
				cwd: dir,
				env: OUTSIDE_QUEUE,
			});
			expect(result.stdout).toContain('pending fragment present');
			expect(result.stdout).not.toContain('required=');
			expect(result.exitCode).toBe(0);
		} finally {
			safeRmRecursive(dir);
		}
	});

	test('no-flag invocation exits 1 on a release-shaped diff with no fragment', async () => {
		const dir = await createPrRepo({
			'package.json': '{"version":"1.0.1"}\n',
			'CHANGELOG.md': '# 1.0.1\n',
		});
		try {
			const result = runCli({
				args: [],
				stdin: '',
				cwd: dir,
				env: { ...OUTSIDE_QUEUE, FRAGMENT_CHECK_ENFORCE: '1' },
			});
			expect(result.stderr).toContain('[check-pending-fragment] VIOLATION');
			expect(result.stderr).toContain('package.json');
			expect(result.stdout).not.toContain('required=');
			expect(result.exitCode).toBe(1);
		} finally {
			safeRmRecursive(dir);
		}
	});

	test('an inherited GIT_DIR redirects neither the fixture nor the gate', async () => {
		const bystander = await createPrRepo({ 'src/index.ts': 'export {};\n' });
		const snapshot = (): string[] =>
			['HEAD', 'config', 'refs/heads/main', 'refs/heads/pr-branch'].map(
				(name) => fs.readFileSync(path.join(bystander, '.git', name), 'utf8'),
			);
		const previous = process.env.GIT_DIR;
		let dir: string | undefined;
		try {
			const before = snapshot();
			process.env.GIT_DIR = path.join(bystander, '.git');
			dir = await createPrRepo({
				'package.json': '{"version":"1.0.1"}\n',
				'docs/releases/pending/my-change.md': '# my change\n',
			});
			const result = runCli({
				args: [],
				stdin: '',
				cwd: dir,
				env: OUTSIDE_QUEUE,
			});
			expect(snapshot()).toEqual(before);
			expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
			// The bystander has no fragment, so judging it would be a violation.
			expect(result.stdout).toContain('pending fragment present');
			expect(result.exitCode).toBe(0);
		} finally {
			if (previous === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = previous;
			safeRmAllRecursive(dir ? [dir, bystander] : [bystander]);
		}
	});

	test('the script under test exists where the workflows invoke it', () => {
		// The workflows run `bun scripts/check-pending-fragment.ts` from the
		// repo root; if the file moved, every call site 404s.
		expect(SCRIPT.replace(/\\/g, '/')).toContain(
			'scripts/check-pending-fragment.ts',
		);
		expect(path.isAbsolute(SCRIPT)).toBe(true);
	});
});
