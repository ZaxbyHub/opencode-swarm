import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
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
 * which repro-check.sh already invokes at checkpoint time. This spec drives
 * that real generator end-to-end against a synthetic DISCRIMINATING check and
 * proves the rejection invariant in both directions:
 *
 *   - a title-only oracle (the `(fail) <test title>` form) is REJECTED,
 *   - a non-title oracle anchored on the premise's own Expected payload is
 *     REJECTED,
 *   - a target-specific oracle is ADMITTED (the target-failure control: the
 *     premise-only probe never carries the target payload, so only the target
 *     diagnostic survives).
 */
const GENERATOR = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs',
);
const SLUG = 'freeze-gate-probe';

/**
 * A synthetic DISCRIMINATING test: the premise assertion fails first, the
 * target assertion sits below it. The gate's premise-only probe carries the
 * title line and the premise's Expected payload, never the target's.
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
 * second premise uses a different matcher (.toEqual). The gate's premise probe
 * must carry both pre-target diagnostics, so an oracle satisfied by the second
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
 * (.toBe(true)). The string premise above it must still be probed: an oracle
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
 * A synthetic DISCRIMINATING test whose premise argument is a bare variable,
 * which the probe cannot represent. The gate must fail closed rather than
 * silently admitting.
 */
const AMBIGUOUS_TEST = `import { expect, test } from 'bun:test';

test('GT: ambiguous premise', () => {
	const observed = 'broken';
	expect(observed).toBe(someValue);
	expect(observed).toBe('target');
});
`;

/**
 * A synthetic DISCRIMINATING test whose premise is a negated assertion
 * (.not.toBe). The probe cannot model a negated diagnostic, so the gate must
 * fail closed rather than silently admitting.
 */
const NEGATED_PREMISE_TEST = `import { expect, test } from 'bun:test';

test('GT: negated premise', () => {
	const observed = 'broken';
	expect(observed).not.toBe('other');
	expect(observed).toBe('target');
});
`;

/**
 * A synthetic DISCRIMINATING test whose premise target is a reassigned let binding.
 * The probe cannot trust the first literal for a mutable binding, so the gate must
 * fail closed rather than model the wrong Received value.
 */
const REASSIGN_TEST = `import { expect, test } from 'bun:test';

test('GT: reassigned premise', () => {
	let observed = 'initial';
	observed = 'broken';
	expect(observed).toBe('fixed');
	expect(observed).toBe('target');
});
`;

/**
 * A synthetic DISCRIMINATING test whose premise target is a concatenated const
 * initializer. The probe cannot treat a literal prefix as the whole value, so the
 * gate must fail closed.
 */
const CONCAT_TEST = `import { expect, test } from 'bun:test';

test('GT: concatenated premise', () => {
	const observed = 'bro' + 'ken';
	expect(observed).toBe('fixed');
	expect(observed).toBe('target');
});
`;

/**
 * A synthetic DISCRIMINATING test whose premise target is an interpolated template
 * literal. The probe cannot treat source text as the runtime value, so the gate must
 * fail closed.
 */
const INTERP_TEST = `import { expect, test } from 'bun:test';

test('GT: interpolated premise', () => {
	const suffix = 'ken';
	const observed = \`bro\${suffix}\`;
	expect(observed).toBe('fixed');
	expect(observed).toBe('target');
});
`;

/**
 * A synthetic DISCRIMINATING test whose premise target is shadowed by an inner let.
 * The probe cannot resolve which binding the assertion uses, so the gate must fail
 * closed.
 */
const SHADOW_TEST = `import { expect, test } from 'bun:test';

const observed = 'other';
function check() {
	let observed = 'broken';
	expect(observed).toBe('fixed');
}

test('GT: shadowed premise', () => {
	expect(observed).toBe('target');
});
`;

/**
 * A synthetic DISCRIMINATING test whose premise target is shadowed by an inner let with
 * a nonliteral initializer. The declaration counter must see the shadow even though its
 * initializer is not a quoted literal, so the gate must fail closed.
 */
const NONLIT_SHADOW_TEST = `import { expect, test } from 'bun:test';

const observed = 'other';
function check() {
	let observed = getValue();
	expect(observed).toBe('fixed');
}

test('GT: nonliteral shadow', () => {
	expect(observed).toBe('target');
});
`;

/**
 * A synthetic DISCRIMINATING test whose premise target is shadowed by a comma-separated
 * declarator. The binding counter must see the shadow even though it is not the first
 * declarator after the keyword, so the gate must fail closed.
 */
const COMMA_SHADOW_TEST = `import { expect, test } from 'bun:test';

const observed = 'other';
function check() {
	let x = 0, observed = getValue();
	expect(observed).toBe('fixed');
}

test('GT: comma shadow', () => {
	expect(observed).toBe('target');
});
`;

/**
 * A synthetic DISCRIMINATING test whose premise target is shadowed by a function
 * parameter. The reference counter must see the parameter shadow even though it has no
 * `=`, so the gate must fail closed.
 */
const PARAM_SHADOW_TEST = `import { expect, test } from 'bun:test';

const observed = 'other';
function check(observed) {
	expect(observed).toBe('fixed');
}

test('GT: parameter shadow', () => {
	check('broken');
	expect(observed).toBe('target');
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
): RunResult {
	const root = canonicalMkdtemp('oracle-freeze-gate-');
	try {
		fs.mkdirSync(path.join(root, '.git'), { recursive: true });
		fs.mkdirSync(path.join(root, path.dirname(TEST_REL)), { recursive: true });
		fs.writeFileSync(path.join(root, TEST_REL), source);
		const traceDir = path.join(root, '.agents', 'issue-traces', SLUG);
		fs.mkdirSync(path.join(traceDir, 'repro'), { recursive: true });

		const argv = `bun --smol test ./${TEST_REL} --timeout 120000`;
		const candidate = path.join(root, 'candidate.manifest');
		fs.writeFileSync(
			candidate,
			`# issue-tracer checkpoint manifest v2 rows=1\n` +
				`1\tCHECKPOINT\t${TEST_REL}\t${BLOB}\t100644\tC1\t${argv}\t${expectPattern}\t${BASE}\t-\n`,
		);

		// Empty stdin: the generator infers DISCRIMINATING for a non-'-' expect,
		// exactly the classification the gate guards.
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

test('AC6: the freeze gate rejects an oracle satisfied by a later premise with a different matcher', () => {
	const result = runGenerator('Expected:.*beta', MULTI_PREMISE_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate admits a target-specific oracle with multiple premises', () => {
	const result = runGenerator('gamma', MULTI_PREMISE_TEST);
	expect(result.exitCode, result.stderr).toBe(0);
}, 90_000);

test('AC6: the freeze gate keeps a string premise when the target is non-string', () => {
	const result = runGenerator('Expected: "fixed"', NONSTRING_TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate fails closed on an unrepresentable premise', () => {
	const result = runGenerator('target', AMBIGUOUS_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('cannot represent');
}, 90_000);

test('AC6: the freeze gate fails closed on a negated premise assertion', () => {
	const result = runGenerator('target', NEGATED_PREMISE_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('cannot represent');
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

test('AC6: the freeze gate fails closed on a reassigned premise binding', () => {
	const result = runGenerator('target', REASSIGN_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('cannot represent');
}, 90_000);

test('AC6: the freeze gate fails closed on a non-portable expect pattern', () => {
	const result = runGenerator('[[:space:]]fixed', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('interpretations differ');
}, 90_000);

test('AC6: the freeze gate fails closed on a concatenated premise initializer', () => {
	const result = runGenerator('target', CONCAT_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('cannot represent');
}, 90_000);

test('AC6: the freeze gate fails closed on an interpolated template initializer', () => {
	const result = runGenerator('target', INTERP_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('cannot represent');
}, 90_000);

test('AC6: the freeze gate fails closed on a shadowed premise binding', () => {
	const result = runGenerator('target', SHADOW_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('cannot represent');
}, 90_000);

test('AC6: the freeze gate fails closed on a nonliteral shadow declaration', () => {
	const result = runGenerator('target', NONLIT_SHADOW_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('cannot represent');
}, 90_000);

test('AC6: the freeze gate fails closed on a comma-separated shadow declaration', () => {
	const result = runGenerator('target', COMMA_SHADOW_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('cannot represent');
}, 90_000);

test('AC6: the freeze gate fails closed on a parameter shadow', () => {
	const result = runGenerator('target', PARAM_SHADOW_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('cannot represent');
}, 90_000);

test('AC6: the freeze gate rejects a matcher-text oracle', () => {
	// The real Bun premise diagnostic is "error: expect(received).toBe(expected)",
	// so an oracle anchored on the matcher text must be rejected too. The probe now
	// emits that full matcher line, not a bare "error:".
	const result = runGenerator('toBe', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);

test('AC6: the freeze gate rejects a stack-location oracle', () => {
	// The real Bun premise diagnostic also carries a stack-location line
	// "at <anonymous> (<file>:<line>:<col>)"; an oracle matching it must be rejected.
	// The probe now emits that stack line for each premise.
	const result = runGenerator('at <anonymous>', TARGET_TEST);
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain('satisfied by a premise failure');
}, 90_000);
