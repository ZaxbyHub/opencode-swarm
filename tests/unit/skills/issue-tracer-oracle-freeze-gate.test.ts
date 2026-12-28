import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitOut, initFreezeRepo } from '../../helpers/freeze-gate-repo';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Freeze-time rejection gate for the frozen `--expect` authoring rule
 * (issue #4208 AC6). RED at base, GREEN after the fix.
 *
 * AC6: when a check author freezes a DISCRIMINATING check whose target
 * assertion is preceded by a premise assertion in the same test, THE SYSTEM
 * SHALL reject the check when a premise failure alone satisfies the frozen
 * `--expect`. The enforcement lives in the freeze path
 * (.opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs),
 * which repro-check.sh already invokes at checkpoint time. At freeze time the
 * gate runs the frozen test once and rejects the check when the expect matches
 * the REAL failure output — so every deterministic component of Bun's
 * diagnostic (banner, file header, code frame, matcher labels, Expected /
 * Received, stack location, summary lines) and every target shape are covered
 * without hand-modelling any of them.
 */
const GENERATOR = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs',
);
const SLUG = 'freeze-gate-probe';

/**
 * A synthetic DISCRIMINATING test: the premise assertion fails first, the
 * target assertion sits below it. Running the test once yields the real
 * premise-failure output, which the gate matches the frozen --expect against.
 */
const TARGET_TEST = `import { expect, test } from 'bun:test';

test('GT: freeze gate premise and target', () => {
	const observed = 'broken';
	expect(observed).toBe('fixed');
	expect(observed).toBe('fixed-and-verified');
});
`;

/**
 * A synthetic DISCRIMINATING test with TWO premises before the target: the
 * second premise uses a different matcher (.toEqual). The real failure output
 * carries both pre-target diagnostics, so an oracle satisfied by the second
 * premise (or by a non-.toBe matcher) is still rejected.
 */
const MULTI_PREMISE_TEST = `import { expect, test } from 'bun:test';

test('GT: multi premise and matcher', () => {
	const observed = 'broken';
	expect(observed).toBe('alpha');
	expect(observed).toEqual('beta');
	expect(observed).toBe('gamma');
});
`;

/**
 * A synthetic DISCRIMINATING test whose TARGET is a non-string literal
 * (.toBe(true)). The string premise above it still fails first, so an oracle
 * matching the premise's real quoted diagnostic is rejected.
 */
const NONSTRING_TARGET_TEST = `import { expect, test } from 'bun:test';

test('GT: nonstring target', () => {
	const observed = 'broken';
	expect(observed).toBe('fixed');
	expect(observed).toBe(true);
});
`;

/**
 * A synthetic DISCRIMINATING test whose premise uses .toContain. Bun's
 * toContain diagnostic carries its own matcher label, which an oracle anchored
 * on that label must be rejected against.
 */
const TOCONTAIN_TEST = `import { expect, test } from 'bun:test';

test('GT: tocontain premise', () => {
	const observed = 'broken';
	expect(observed).toContain('fixed');
	expect(observed).toContain('fixed-and-verified');
});
`;

/**
 * FC-2: a realistic DISCRIMINATING test whose target is a MEMBER expression
 * (closeArgv.length). The old hand-built probe could not represent this target
 * and threw for ANY --expect; the run-once gate must admit it.
 */
const MEMBER_TARGET_TEST = `import { expect, test } from 'bun:test';

test('GT: member target', () => {
	const closeArgv = ['a', 'b'];
	expect(closeArgv.length).toBe(2);
	expect(closeArgv.length).toBe(3);
});
`;

/**
 * FC-2: a realistic DISCRIMINATING test whose target is a CALL expression
 * (fn()). The run-once gate must admit it.
 */
const CALL_TARGET_TEST = `import { expect, test } from 'bun:test';

function value() {
	return 'broken';
}

test('GT: call target', () => {
	expect(value()).toBe('broken');
	expect(value()).toBe('fixed');
});
`;

/**
 * FC-2: a realistic DISCRIMINATING test whose target uses .not. The run-once
 * gate must admit it.
 */
const NOT_TARGET_TEST = `import { expect, test } from 'bun:test';

test('GT: not target', () => {
	const observed = 'broken';
	expect(observed).not.toBe('other');
	expect(observed).not.toBe('broken');
});
`;

/**
 * FC-7: a DISCRIMINATING test whose probe is GREEN (the assertion passes). At
 * freeze time the gate's fail-closed throw would fire on it, so --verify must
 * skip the gate entirely. Used by the FC-7 regression test below.
 */
const GREEN_TEST = `import { expect, test } from 'bun:test';

test('GT: green target', () => {
	const observed = 'fixed';
	expect(observed).toBe('fixed');
});
`;

const TEST_REL = 'tests/unit/skills/gt-freeze-gate.test.ts';
const BLOB = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

interface RunResult {
	exitCode: number;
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
		const { base } = initFreezeRepo(root);
		fs.mkdirSync(path.join(root, path.dirname(TEST_REL)), { recursive: true });
		if (writeTestFile) fs.writeFileSync(path.join(root, TEST_REL), source);
		const blobOf = (text: string) =>
			gitOut(root, ['hash-object', '-w', '--stdin'], text);
		const [blob, otherBlob] = [blobOf(source), blobOf(`${source}// amended\n`)];
		const real = (row: string) =>
			row
				.replaceAll(BLOB, blob)
				.replaceAll('c'.repeat(40), otherBlob)
				.replaceAll(BASE, base);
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

		// FC-6: freeze the primary row as the already-published manifest so the
		// generator sees C1 as unchanged and must skip the freeze gate for it.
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

		// Empty stdin: the generator infers DISCRIMINATING for a non-'-' expect,
		// exactly the classification the gate guards.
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

test('AC6: the freeze gate rejects a title-only oracle', () => {
	const result = runGenerator('\\(fail\\) GT');
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate rejects a non-title oracle on the premise diagnostic', () => {
	const result = runGenerator('Expected:.*fixed');
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate admits a target-specific oracle', () => {
	const result = runGenerator('fixed-and-verified');
	expect(result.exitCode, result.stderr).toBe(0);
}, 90_000);

test('AC6: the freeze gate admits a target-specific oracle with multiple premises', () => {
	const result = runGenerator('gamma', MULTI_PREMISE_TEST);
	expect(result.exitCode, result.stderr).toBe(0);
}, 90_000);

// R14 masked-premise evidence: the first premise ('alpha') fails and masks the second
// ('beta'). An oracle anchored on the masked second premise's own value must still be
// rejected, so the gate unmasks rather than stopping at the first reached failure.
test('AC6: the freeze gate rejects a diagnostic unique to a masked second premise', () => {
	const result = runGenerator('beta', MULTI_PREMISE_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

// R29: the probe runs in a temporary file, but the diagnostic is normalized back to the
// frozen path, so a header-anchored oracle matches the frozen identity (the probe header
// carries .freeze-probe-<uuid> before .test.ts:) and cannot bypass the gate.
test('AC6: the freeze gate matches a header-anchored oracle against the frozen path', () => {
	const result = runGenerator('gt-freeze-gate\\.test\\.ts:$', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

// FC-7 regression: the FC-1 mode guard must keep the freeze gate out of --verify.
// A DISCRIMINATING check whose probe is GREEN would trip the gate's fail-closed
// throw at freeze time; --verify must skip the gate, so the gate error never
// appears. If the `mode !== '--verify'` guard were removed, --verify would run
// the gate, the green probe would produce no failure, and the gate would throw
// "cannot establish the premise-rejection invariant" — failing this test.
test('AC6: --verify skips the freeze gate on a green DISCRIMINATING check', () => {
	const result = runGenerator('fixed', GREEN_TEST, true, '--verify');
	// The run must get past the gate and stop at the artifact comparison.
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('stale generated checkpoint artifact');
	expect(result.stderr).not.toContain('premise-rejection invariant');
	expect(result.stderr).not.toContain('cannot run the frozen test');
}, 90_000);

test('AC6: the freeze gate keeps a string premise when the target is non-string', () => {
	const result = runGenerator('Expected: "fixed"', NONSTRING_TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate rejects a Received-based oracle', () => {
	const result = runGenerator('Received:.*broken', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate rejects an equivalent-spelling Received oracle', () => {
	const result = runGenerator('Receiv[e]d:.*broken', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate fails closed on a non-portable expect pattern', () => {
	const result = runGenerator('[[:space:]]fixed', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('interpretations differ');
}, 90_000);

test('AC6: the freeze gate rejects a matcher-text oracle', () => {
	const result = runGenerator('toBe', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate rejects a stack-location oracle', () => {
	const result = runGenerator('at <anonymous>', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

// FC-1: summary-line, code-frame and matcher-label oracles are satisfied by the
// REAL premise failure, so the run-once gate must reject them.
test('AC6: the freeze gate rejects a summary-line oracle', () => {
	const result = runGenerator(' 1 fail', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate rejects a matcher-label oracle for toContain', () => {
	const result = runGenerator('to contain', TOCONTAIN_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

// FC-2: realistic member / call / .not targets must be freezable. Each expect
// pattern is the target assertion's REAL diagnostic (probed from Bun's output),
// so the gate must admit it: the premise passes, the target fails, and the
// diagnostic belongs to the target, not a premise. A premise-satisfiable oracle
// on the same shape is rejected by the premise-failure controls above.
test('AC6: the freeze gate admits a member-expression target diagnostic', () => {
	const result = runGenerator('Expected: 3', MEMBER_TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(0);
}, 90_000);

test('AC6: the freeze gate admits a call-expression target diagnostic', () => {
	const result = runGenerator('Expected: "fixed"', CALL_TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(0);
}, 90_000);

test('AC6: the freeze gate admits a negated target diagnostic', () => {
	const result = runGenerator('Expected: not "broken"', NOT_TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(0);
}, 90_000);

test('AC6: the freeze gate fails closed when the frozen test file is missing', () => {
	const result = runGenerator('fixed-and-verified', TARGET_TEST, false);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('is missing');
}, 90_000);

test('AC6: --publish skips the freeze gate for an unchanged DISCRIMINATING row (FC-6)', () => {
	// A green (passing) test simulates the post-fix state of a DISCRIMINATING check:
	// its probe now exits 0, so re-gating it would trip the fail-closed throw. The
	// published manifest freezes C1 unchanged; the candidate appends a new PRESERVING
	// row (C2). The gate must skip C1 (already frozen) and admit C2, exiting 0.
	const greenSource = `import { expect, test } from 'bun:test';\n\ntest('GT: green post-fix', () => {\n\texpect(1).toBe(1); // vacuous-ok: fixture green placeholder (always-pass post-fix test source)\n});\n`;
	const extraRows = [
		`2\tCHECKPOINT\t${TEST_REL}\t${BLOB}\t100644\tC2\tbun --smol test ./${TEST_REL} --timeout 120000\t-\t${BASE}\t-`,
	];
	const result = runGenerator(
		'fixed-and-verified',
		greenSource,
		true,
		'--publish',
		true,
		extraRows,
	);
	expect(result.exitCode, result.stderr).toBe(0);
}, 90_000);

test('AC6: --publish gates a changed DISCRIMINATING row while a published manifest is present (FC-6)', () => {
	// The published manifest freezes C1. The candidate AMENDs C1 to a different
	// blob, so the check is changed and the gate must run, not skip. A title-only
	// oracle is premise-satisfiable, so the gate must reject it.
	const amendRows = [
		`2\tAMEND\t${TEST_REL}\t${'c'.repeat(40)}\t100644\tC1\tbun --smol test ./${TEST_REL} --timeout 120000\t\\(fail\\) GT\t${BASE}\tCHECK_WRONG`,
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

/**
 * FC-1/FC-3: the base-worktree probe path with a REAL git repository, a real
 * base commit, and a dependency-importing test. The throwaway fixtures above
 * use an empty .git and a fake base, so they never reach the base-worktree
 * path. This witness does: the gate must link node_modules into the base
 * worktree (so the probe loads instead of failing on module resolution), probe
 * the FROZEN blob (not the base revision's copy), and reject a
 * premise-satisfiable title-only oracle.
 */
const DEP_SRC = `import { value } from 'fakedep';\nexport const get = () => value;\n`;
const DEP_BASE_TEST = `import { expect, test } from 'bun:test';\n\ntest('GT: base green', () => {\n\texpect(1).toBe(1); // vacuous-ok: fixture green placeholder (always-pass base test source)\n});\n`;
const DEP_HEAD_TEST = `import { expect, test } from 'bun:test';\nimport { get } from '../../../src/lib';\n\ntest('GT: dep premise and target', () => {\n\texpect(get()).toBe(2);\n\texpect(get()).toBe(1);\n});\n`;

test('AC6: the freeze gate exercises the base-worktree path with a dependency-importing test (FC-1/FC-3)', () => {
	const root = canonicalMkdtemp('oracle-freeze-gate-base-');
	try {
		gitOut(root, ['init', '-q']);
		gitOut(root, ['config', 'user.email', 'gate@test']);
		gitOut(root, ['config', 'maintenance.auto', 'false']);
		gitOut(root, ['config', 'user.name', 'gate']);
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
		// Base revision: a GREEN test and the dependency-importing source.
		fs.writeFileSync(path.join(root, TEST_REL), DEP_BASE_TEST);
		gitOut(root, ['add', 'src/lib.ts', TEST_REL]);
		gitOut(root, ['commit', '-q', '-m', 'base']);
		const baseSha = gitOut(root, ['rev-parse', 'HEAD']);
		// Head revision: the frozen blob is a RED-at-base test importing the source.
		fs.writeFileSync(path.join(root, TEST_REL), DEP_HEAD_TEST);
		gitOut(root, ['add', TEST_REL]);
		gitOut(root, ['commit', '-q', '-m', 'head']);
		const headBlob = gitOut(root, ['rev-parse', `HEAD:${TEST_REL}`]);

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
		// The base worktree links node_modules, the probe loads, and the title-only
		// oracle is premise-satisfiable, so the gate must reject.
		expect(result.exitCode, result.stderr.toString()).toBe(1);
		expect(result.stderr.toString()).toContain(
			'satisfied by a premise failure',
		);
	} finally {
		safeRmRecursive(root);
	}
}, 120_000);
