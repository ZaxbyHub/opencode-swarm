import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Acceptance checks for the strength of three issue-tracer test files
 * (issue #4266). RED at base, GREEN after the fix.
 *
 * Each check runs the real test file in a scratch tree whose documents,
 * validator or environment carry one known defect, and requires that file to
 * notice it. `git` and `trace-check.sh` are stubs there, so no real repository
 * is touched. Residual: the stubs do not prove anything about the validator.
 */
const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const TESTS = 'tests/unit/skills';
const SKILL = '.opencode/skills/issue-tracer';
const REFERENCE = `${SKILL}/references/acceptance-checks.md`;
const STRENGTH = 'issue-tracer-oracle-rule-strength.test.ts';
const SHELL_FILES = [
	'trace-check-multi-issue-published-argv.test.ts',
	'published-argv-multibody-edges-shell.test.ts',
];

/**
 * Sourced through BASH_ENV by every bash child. `bin/git` is a link to bash, so
 * the stub needs no executable file: the temp directory can be mounted noexec.
 */
const STUB_HOOK = `case "$BASH" in */git) who=git ;; *) who=validator ;; esac
for name in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; do
  if [ -n "\${!name+x}" ]; then echo "$who:$name" >> "$STUB_LOG"; fi
done
echo "$who" >> "$STUB_CALLS"
if [ "$who" = git ]; then exit 0; fi
`;

/** Prints what every caller looks for, then exits with STUB_EXIT. */
const STUB_VALIDATOR = `case "$4" in
  multi-issue-published-argv|single-issue-published-argv|edges-blank-published-on)
    echo 'OK published-argv' ;;
  *)
    echo 'FAIL published-argv: AC2 searched issues/3 issues/4'
    echo 'published-on issue repository differs from origin'
    echo 'invalid published-on URL'
    echo 'published-on lists no valid issue URLs'
    echo 'fetch failed for issue 4'
    echo 'published-ac-map requires at least two bound issues' ;;
esac
exit "$STUB_EXIT"
`;

/** Scratch tree: real copies of the test files, links to what they import. */
function scratchTree(): string {
	const root = canonicalMkdtemp('fixture-guards-');
	for (const dir of [TESTS, `${SKILL}/references`, `${SKILL}/scripts`, 'bin']) {
		fs.mkdirSync(path.join(root, dir), { recursive: true });
	}
	for (const file of [STRENGTH, ...SHELL_FILES]) {
		fs.copyFileSync(
			path.join(REPO_ROOT, TESTS, file),
			path.join(root, TESTS, file),
		);
	}
	for (const file of [REFERENCE, `${SKILL}/SKILL.md`]) {
		fs.copyFileSync(path.join(REPO_ROOT, file), path.join(root, file));
	}
	fs.symlinkSync(
		path.join(REPO_ROOT, 'tests/helpers'),
		path.join(root, 'tests/helpers'),
		'junction',
	);
	if (process.platform !== 'win32') {
		const bash = Bun.which('bash');
		if (!bash) throw new Error('bash is required');
		fs.symlinkSync(fs.realpathSync(bash), path.join(root, 'bin/git'));
	}
	fs.writeFileSync(path.join(root, 'hook.sh'), STUB_HOOK);
	fs.writeFileSync(
		path.join(root, `${SKILL}/scripts/trace-check.sh`),
		STUB_VALIDATOR,
	);
	fs.writeFileSync(path.join(root, 'stub.log'), '');
	fs.writeFileSync(path.join(root, 'stub.calls'), '');
	return root;
}

function runTestFile(root: string, file: string, env: NodeJS.ProcessEnv = {}) {
	const result = Bun.spawnSync({
		cmd: [process.execPath, 'test', `./${TESTS}/${file}`],
		cwd: root,
		env: {
			...envWithoutGitRedirects(),
			PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
			BASH_ENV: path.join(root, 'hook.sh'),
			STUB_LOG: path.join(root, 'stub.log'),
			STUB_CALLS: path.join(root, 'stub.calls'),
			STUB_EXIT: '1',
			...env,
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	const output = result.stdout.toString() + result.stderr.toString();
	const count = (word: string) =>
		Number(new RegExp(`^\\s*(\\d+) ${word}$`, 'm').exec(output)?.[1] ?? -1);
	return { output, pass: count('pass'), fail: count('fail') };
}

test('AC1: the oracle-rule guard rejects paraphrased title-only permissions', () => {
	const weakened = [
		'You may use a title-only oracle when the test has no premise assertion.',
		'A title-only oracle suffices for a single-assertion test.',
		'A title-only oracle works when the test has one assertion.',
		'Title-only patterns are acceptable for short tests.',
		'An `--expect` that matches only the test title is acceptable.',
		'It is acceptable to freeze a title-only oracle.',
		'Matching the `(fail) <test title>` line is enough.',
		'A title-only oracle is forbidden unless the test has no premise assertion.',
	];
	const strong = [
		'A title-only oracle is not permitted.',
		'Never freeze a title-only oracle.',
	];
	const root = scratchTree();
	try {
		expect(runTestFile(root, STRENGTH).fail, 'shipped text must pass').toBe(0);
		// One document at a time, so a guard that reads only one of them fails.
		const wrong = [REFERENCE, `${SKILL}/SKILL.md`].flatMap((document) => {
			const file = path.join(root, document);
			const shipped = fs.readFileSync(file, 'utf8');
			const failuresWith = (sentence: string) => {
				fs.writeFileSync(file, `${shipped}\n${sentence}\n`);
				return runTestFile(root, STRENGTH).fail;
			};
			const misjudged = [
				...weakened.filter((sentence) => failuresWith(sentence) < 1),
				...strong.filter((sentence) => failuresWith(sentence) !== 0),
			];
			fs.writeFileSync(file, shipped);
			return misjudged.map(
				(sentence) => `${sentence} [${path.basename(document)}]`,
			);
		});
		expect(`AC1 misjudged: ${wrong.join(' / ') || 'none'}`).toBe(
			'AC1 misjudged: none',
		);
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('AC2: every phase 4 caller asserts the validator exit status', () => {
	// The stub `git` is a shell script, which Windows cannot spawn by name.
	if (process.platform === 'win32') return;
	const root = scratchTree();
	try {
		const run = (status: string) =>
			SHELL_FILES.map((file) => runTestFile(root, file, { STUB_EXIT: status }));
		const control = run('1');
		expect(
			control.map((result) => result.fail),
			control.map((result) => result.output).join('\n'),
		).toEqual([0, 0]);
		const ignoring = run('7').map((result) => result.pass);
		expect(`AC2 callers ignoring exit 7: ${ignoring.join('+')}`).toBe(
			'AC2 callers ignoring exit 7: 0+0',
		);
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);

test('AC3: shell fixtures do not pass inherited git redirects to children', () => {
	if (process.platform === 'win32') return;
	const root = scratchTree();
	try {
		const elsewhere = path.join(root, 'elsewhere');
		const results = SHELL_FILES.map((file) =>
			runTestFile(root, file, {
				GIT_DIR: elsewhere,
				GIT_WORK_TREE: elsewhere,
				GIT_INDEX_FILE: elsewhere,
			}),
		);
		expect(
			results.map((result) => result.fail),
			results.map((result) => result.output).join('\n'),
		).toEqual([0, 0]);
		const calls = fs.readFileSync(path.join(root, 'stub.calls'), 'utf8');
		expect(calls, 'the stub git must have run').toContain('git\n');
		expect(calls, 'the stub validator must have run').toContain('validator\n');
		const log = fs.readFileSync(path.join(root, 'stub.log'), 'utf8');
		const leaked = [...new Set(log.split('\n').filter(Boolean))].sort();
		expect(`AC3 leaked: ${leaked.join(' ') || 'none'}`).toBe(
			'AC3 leaked: none',
		);
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);
