import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Frozen acceptance check for the frozen-`--expect` authoring rule
 * (issue #4153, AC6). RED at base, GREEN after the fix.
 *
 * AC6: when a check author freezes a DISCRIMINATING check whose target
 *      assertion is preceded by a premise assertion in the same test, the
 *      check must be rejected when a premise failure alone satisfies the
 *      frozen `--expect`.
 *
 * The check is proven twice: against the acceptance-check reference, which
 * must state the authoring rule, and mechanically against bun's own output
 * format, which shows that a title-only oracle cannot tell a premise
 * failure from the target assertion while an oracle anchored on the target
 * assertion's own diagnostic can.
 */
const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const REFERENCE = path.join(
	REPO_ROOT,
	'.opencode/skills/issue-tracer/references/acceptance-checks.md',
);
/**
 * Marker of the rule section the implementer adds. The lead line of the
 * section (its heading or bolded title) carries this exact wording.
 */
const RULE_MARKER = 'Frozen --expect authoring rule (DISCRIMINATING)';

/**
 * A test whose premise assertion fails before the target assertion. The
 * target assertion sits far below the premise so the runner's source echo
 * (five lines around the failure) cannot quote the target payload.
 */
const PREMISE_FIXTURE = `import { expect, test } from 'bun:test';

test('AC9: target assertion follows a premise assertion', () => {
	const observed = process.env.ORACLE_PROBE_VALUE ?? 'broken';
	expect(observed).toBe('fixed');
	// padding
	// padding
	// padding
	// padding
	// padding
	// padding
	// padding
	// padding
	// padding
	// padding
	expect(observed).toBe('fixed-and-verified');
});
`;

/**
 * The rule section: the lines between the nearest `## ` heading before the
 * marker and the next `## ` heading after it.
 */
function ruleSection(text: string): string | null {
	const lines = text.split(/\r?\n/);
	const markerLine = lines.findIndex((line) => line.includes(RULE_MARKER));
	if (markerLine === -1) return null;
	let start = markerLine;
	while (start > 0 && !lines[start].startsWith('## ')) start -= 1;
	let end = markerLine + 1;
	while (end < lines.length && !lines[end].startsWith('## ')) end += 1;
	return lines.slice(start, end).join('\n');
}

test('AC6: the acceptance-check reference states the frozen --expect authoring rule', () => {
	const reference = fs.readFileSync(REFERENCE, 'utf8');
	const section = ruleSection(reference);
	expect(
		section,
		`the reference must contain a rule section marked "${RULE_MARKER}"`,
	).not.toBeNull();
	expect(section ?? '', 'rule section').toContain('--expect');
	expect(section ?? '', 'rule section').toMatch(/error:/i);
	expect(section ?? '', 'rule section').toMatch(/premise/i);
}, 30_000);

test('AC6: a premise failure satisfies a title-only oracle but not a target-diagnostic oracle', () => {
	const root = canonicalMkdtemp('oracle-authoring-');
	try {
		fs.writeFileSync(
			path.join(root, 'oracle-premise.test.ts'),
			PREMISE_FIXTURE,
		);
		const result = Bun.spawnSync({
			cmd: [
				process.execPath,
				'--smol',
				'test',
				'./oracle-premise.test.ts',
				'--timeout',
				'120000',
			],
			cwd: root,
			env: { ...process.env, ORACLE_PROBE_VALUE: 'broken' },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 120_000,
		});
		const log = (result.stdout.toString() + result.stderr.toString()).replace(
			/\r\n/g,
			'\n',
		);
		expect(result.exitCode, log).not.toBe(0);

		// The runner reports the failing test by title, so a title-only
		// oracle matches this log even though only the premise failed.
		expect(log, log).toMatch(/\(fail\).*AC9:/);
		// The premise assertion's own diagnostic is what failed.
		expect(log, log).toMatch(/error:/i);
		expect(log, log).toMatch(/Expected:\s*"?fixed"?\s*$/m);
		expect(log, log).toMatch(/Received:\s*"?broken"?\s*$/m);
		// The target assertion never ran, so its payload is absent.
		expect(log, log).not.toContain('fixed-and-verified');

		// The trap, stated both ways: a title-only oracle IS satisfied by
		// the premise failure, while an oracle anchored on the target
		// assertion's own payload is NOT.
		expect(/\(fail\).*AC9:/.test(log), log).toBe(true);
		expect(/fixed-and-verified/.test(log), log).toBe(false);
	} finally {
		safeRmRecursive(root);
	}
}, 180_000);
