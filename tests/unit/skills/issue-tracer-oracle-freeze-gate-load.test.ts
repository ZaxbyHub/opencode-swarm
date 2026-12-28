import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitOut, initFreezeRepo } from '../../helpers/freeze-gate-repo';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp, canonicalTmpDir } from '../../helpers/tmpdir';

/**
 * Non-frozen sibling of issue-tracer-oracle-freeze-gate.test.ts. These witnesses
 * pin three freeze-gate branches that the frozen C6 spec does not reach, so they
 * live here and C6 needs no further AMEND:
 *
 * - FC-11: the base-worktree probe must not leak its worktree. On win32 the
 *   node_modules junction survives `git worktree remove --force` with exit 0,
 *   so the witness asserts no new freeze-gate-base-* directory remains under
 *   the shared tmpdir.
 * - FC-12: the load-failure fail-closed branch. When the base worktree cannot
 *   resolve the frozen test's dependency, the gate must reject with
 *   "failed to load in the base environment" instead of admitting a
 *   premise-satisfiable oracle (the original Critical fail-open).
 * - FC-13: the unchanged-skip comparisons. An AMEND that keeps the frozen blob
 *   but changes --expect or --base must still run the gate (mutants that drop
 *   the expect=== or base=== comparison would skip it and let a title-only
 *   oracle through).
 */
const GENERATOR = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs',
);
const SLUG = 'freeze-gate-probe';
const TEST_REL = 'tests/unit/skills/gt-freeze-gate.test.ts';
const BLOB = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const BASE2 = 'c'.repeat(40);

const TARGET_TEST = `import { expect, test } from 'bun:test';

test('GT: freeze gate premise and target', () => {
	const observed = 'broken';
	expect(observed).toBe('fixed');
	expect(observed).toBe('fixed-and-verified');
});
`;

const DEP_SRC = `import { value } from 'fakedep';\nexport const get = () => value;\n`;
const DEP_BASE_TEST = `import { expect, test } from 'bun:test';\n\ntest('GT: base green', () => {\n\texpect(1).toBe(1); // vacuous-ok: fixture green placeholder (always-pass base test source)\n});\n`;
const DEP_HEAD_TEST = `import { expect, test } from 'bun:test';\nimport { get } from '../../../src/lib';\n\ntest('GT: dep premise and target', () => {\n\texpect(get()).toBe(2);\n\texpect(get()).toBe(1);\n});\n`;

function gitRun(cwd: string, args: string[]): string {
	const r = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		env: envWithoutGitRedirects(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	if (r.exitCode !== 0) {
		throw new Error(
			`git ${args.join(' ')} exited ${r.exitCode}: ${r.stderr.toString()}`,
		);
	}
	return r.stdout.toString().trim();
}

interface RunResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

/** Build a fresh throwaway repo and run the real generator for one expect. */
function runGenerator(
	expectPattern: string,
	source: string = TARGET_TEST,
	writeTestFile: boolean = true,
	mode: string = '--publish',
	publishedFromPrimary: boolean = false,
	extraRows: string[] = [],
): RunResult {
	const root = canonicalMkdtemp('oracle-freeze-gate-');
	try {
		const { base, base2 } = initFreezeRepo(root);
		fs.mkdirSync(path.join(root, path.dirname(TEST_REL)), { recursive: true });
		if (writeTestFile) fs.writeFileSync(path.join(root, TEST_REL), source);
		const blobOf = (text: string) =>
			gitOut(root, ['hash-object', '-w', '--stdin'], text);
		const blob = blobOf(source);
		const real = (row: string) =>
			row
				.replaceAll(BLOB, blob)
				.replaceAll(BASE, base)
				.replaceAll(BASE2, base2);
		const traceDir = path.join(root, '.agents', 'issue-traces', SLUG);
		fs.mkdirSync(path.join(traceDir, 'repro'), { recursive: true });

		const argv = `bun --smol test ./${TEST_REL} --timeout 120000`;
		const candidate = path.join(root, 'candidate.manifest');
		const primaryRow = `1\tCHECKPOINT\t${TEST_REL}\t${BLOB}\t100644\tC1\t${argv}\t${expectPattern}\t${BASE}\t-`;
		const allRows = [primaryRow, ...extraRows].map(real);
		fs.writeFileSync(
			candidate,
			`# issue-tracer checkpoint manifest v2 rows=${allRows.length}\n` +
				allRows.join('\n') +
				'\n',
		);

		let publishedHash = '';
		if (publishedFromPrimary) {
			const published =
				`# issue-tracer checkpoint manifest v2 rows=1\n` +
				real(primaryRow) +
				'\n';
			fs.writeFileSync(
				path.join(traceDir, 'repro', 'checkpoint.manifest'),
				published,
			);
			publishedHash = createHash('sha1')
				.update(`blob ${Buffer.byteLength(published)}\0`)
				.update(published)
				.digest('hex');
		}

		const result = Bun.spawnSync({
			cmd: [
				process.execPath,
				GENERATOR,
				candidate,
				traceDir,
				SLUG,
				mode,
				publishedHash,
			],
			cwd: root,
			env: envWithoutGitRedirects(),
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 60_000,
		});
		return {
			exitCode: result.exitCode,
			stdout: result.stdout.toString(),
			stderr: result.stderr.toString(),
		};
	} finally {
		safeRmRecursive(root);
	}
}

// FC-12: the base worktree cannot resolve the dependency, so the probe fails to
// load. The gate must reject with the load-failure diagnostic, not admit the
// premise-satisfiable oracle.
test('AC6: the freeze gate fails closed when the base probe cannot load its dependency (FC-12)', () => {
	const root = canonicalMkdtemp('oracle-freeze-gate-load-');
	try {
		gitRun(root, ['init', '-q']);
		gitRun(root, ['config', 'user.email', 'gate@test']);
		gitRun(root, ['config', 'maintenance.auto', 'false']);
		gitRun(root, ['config', 'user.name', 'gate']);
		// No node_modules: the generator cannot link the dependency, so the probe
		// fails on module resolution.
		fs.mkdirSync(path.join(root, 'src'), { recursive: true });
		fs.writeFileSync(path.join(root, 'src', 'lib.ts'), DEP_SRC);
		fs.mkdirSync(path.join(root, path.dirname(TEST_REL)), { recursive: true });
		fs.writeFileSync(path.join(root, TEST_REL), DEP_BASE_TEST);
		gitRun(root, ['add', 'src/lib.ts', TEST_REL]);
		gitRun(root, ['commit', '-q', '-m', 'base']);
		const baseSha = gitRun(root, ['rev-parse', 'HEAD']);
		fs.writeFileSync(path.join(root, TEST_REL), DEP_HEAD_TEST);
		gitRun(root, ['add', TEST_REL]);
		gitRun(root, ['commit', '-q', '-m', 'head']);
		const headBlob = gitRun(root, ['rev-parse', `HEAD:${TEST_REL}`]);

		const traceDir = path.join(root, '.agents', 'issue-traces', SLUG);
		fs.mkdirSync(path.join(traceDir, 'repro'), { recursive: true });
		const argv = `bun --smol test ./${TEST_REL} --timeout 120000`;
		const candidate = path.join(root, 'candidate.manifest');
		const row = `1\tCHECKPOINT\t${TEST_REL}\t${headBlob}\t100644\tC1\t${argv}\t\\(fail\\) GT\t${baseSha}\t-`;
		fs.writeFileSync(
			candidate,
			`# issue-tracer checkpoint manifest v2 rows=1\n` + row + '\n',
		);

		const result = Bun.spawnSync({
			cmd: [
				process.execPath,
				GENERATOR,
				candidate,
				traceDir,
				SLUG,
				'--publish',
				'',
			],
			cwd: root,
			env: envWithoutGitRedirects(),
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 120_000,
		});
		expect(result.exitCode, result.stderr.toString()).toBe(1);
		expect(result.stderr.toString()).toContain(
			'failed to load in the base environment',
		);
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

// FC-13 (mutant E): an AMEND that keeps the frozen blob and base but changes
// --expect to a title-only oracle must still run the gate and reject. A mutant
// that drops the expect=== comparison would treat it as unchanged and skip.
test('AC6: --publish gates an AMEND that changes only --expect (FC-13 mutant E)', () => {
	const amendRows = [
		`2\tAMEND\t${TEST_REL}\t${BLOB}\t100644\tC1\tbun --smol test ./${TEST_REL} --timeout 120000\t\\(fail\\) GT\t${BASE}\tCHECK_WRONG`,
	];
	const result = runGenerator(
		'fixed-and-verified',
		TARGET_TEST,
		true,
		'--publish',
		true,
		amendRows,
	);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

// FC-13 (mutant F): an AMEND that keeps the frozen blob and expect but changes
// --base must still run the gate and reject. A mutant that drops the base===
// comparison would treat it as unchanged and skip.
test('AC6: --publish gates an AMEND that changes only --base (FC-13 mutant F)', () => {
	const amendRows = [
		`2\tAMEND\t${TEST_REL}\t${BLOB}\t100644\tC1\tbun --smol test ./${TEST_REL} --timeout 120000\t\\(fail\\) GT\t${BASE2}\tCHECK_WRONG`,
	];
	const result = runGenerator(
		'\\(fail\\) GT',
		TARGET_TEST,
		true,
		'--publish',
		true,
		amendRows,
	);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

// FC-11: the base-worktree probe must not leak its worktree. On win32 the
// node_modules junction survives `git worktree remove --force` with exit 0, so
// assert no new freeze-gate-base-* directory remains under the shared tmpdir.
test('AC6: the base-worktree probe does not leak its worktree (FC-11)', () => {
	const root = canonicalMkdtemp('oracle-freeze-gate-leak-');
	try {
		gitRun(root, ['init', '-q']);
		gitRun(root, ['config', 'user.email', 'gate@test']);
		gitRun(root, ['config', 'maintenance.auto', 'false']);
		gitRun(root, ['config', 'user.name', 'gate']);
		fs.mkdirSync(path.join(root, 'node_modules', 'fakedep'), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(root, 'node_modules', 'fakedep', 'package.json'),
			JSON.stringify({ name: 'fakedep', main: 'index.js' }),
		);
		fs.writeFileSync(
			path.join(root, 'node_modules', 'fakedep', 'index.js'),
			'module.exports = { value: 1 };\n',
		);
		fs.mkdirSync(path.join(root, 'src'), { recursive: true });
		fs.writeFileSync(path.join(root, 'src', 'lib.ts'), DEP_SRC);
		fs.mkdirSync(path.join(root, path.dirname(TEST_REL)), { recursive: true });
		fs.writeFileSync(path.join(root, TEST_REL), DEP_BASE_TEST);
		gitRun(root, ['add', 'src/lib.ts', TEST_REL]);
		gitRun(root, ['commit', '-q', '-m', 'base']);
		const baseSha = gitRun(root, ['rev-parse', 'HEAD']);
		fs.writeFileSync(path.join(root, TEST_REL), DEP_HEAD_TEST);
		gitRun(root, ['add', TEST_REL]);
		gitRun(root, ['commit', '-q', '-m', 'head']);
		const headBlob = gitRun(root, ['rev-parse', `HEAD:${TEST_REL}`]);

		const traceDir = path.join(root, '.agents', 'issue-traces', SLUG);
		fs.mkdirSync(path.join(traceDir, 'repro'), { recursive: true });
		const argv = `bun --smol test ./${TEST_REL} --timeout 120000`;
		const candidate = path.join(root, 'candidate.manifest');
		const row = `1\tCHECKPOINT\t${TEST_REL}\t${headBlob}\t100644\tC1\t${argv}\t\\(fail\\) GT\t${baseSha}\t-`;
		fs.writeFileSync(
			candidate,
			`# issue-tracer checkpoint manifest v2 rows=1\n` + row + '\n',
		);

		const beforeWorktrees = new Set(
			fs
				.readdirSync(canonicalTmpDir())
				.filter((d) => d.startsWith('freeze-gate-base-')),
		);
		const result = Bun.spawnSync({
			cmd: [
				process.execPath,
				GENERATOR,
				candidate,
				traceDir,
				SLUG,
				'--publish',
				'',
			],
			cwd: root,
			env: envWithoutGitRedirects(),
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 120_000,
		});
		expect(result.exitCode, result.stderr.toString()).toBe(1);
		const leaked = fs
			.readdirSync(canonicalTmpDir())
			.filter(
				(d) => d.startsWith('freeze-gate-base-') && !beforeWorktrees.has(d),
			);
		expect(leaked).toEqual([]);
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);
