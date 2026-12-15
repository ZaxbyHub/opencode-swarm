/**
 * PR #4160 C-1 and FP-01: the substitution scanners follow how bash ends a
 * substitution body.
 *
 * - A backtick body ends at the FIRST unescaped backtick; quotes and
 *   parentheses inside it do not nest. Counting `(` or `'` inside an inner
 *   double quote made the scanner miss that backtick and drop the body:
 *   `` echo "`echo "("; rm -rf ../x`" `` was allowed.
 * - A `$(` body tracks quotes, but a double quote does not count `(`/`)` and
 *   a `$(` inside it opens a new context: `echo "$(echo "("; rm -rf ../x)"`
 *   was allowed at base and before this fix.
 * - A `'` inside a double-quoted string is literal: `echo "it's $(rm …)"`
 *   hid the substitution at base.
 * - Inside `$(…)` an escaped backtick is a literal character; only a backtick
 *   body is de-escaped one level (bash does so before re-parsing it). The
 *   previous blanket refusal of escaped backticks blocked ordinary
 *   `git commit -m "$(cat <<'EOF' … \`foo\` … EOF)"` commands (FP-01).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { dcCollectSegmentOccurrences } from '../../../../src/hooks/guardrails/destructive-command';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('dc-subst-scanner-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKS: ReadonlyArray<string> = [
	'echo "`echo "("; rm -rf ../outside-x`"',
	'echo "`echo "\'"; rm -rf ../outside-x`"',
	'echo "$(echo "("; rm -rf ../outside-x)"',
	'echo "$(echo ")"; rm -rf ../outside-x)"',
	'echo "$(printf %s ")"; rm -rf ../outside-x)"',
	'echo "$(echo "\'"; rm -rf ../outside-x)"',
	'echo $(echo "$(echo ")")"; rm -rf ../outside-x)',
	'echo "`echo ")"; rm -rf ../outside-x`"',
	'echo "it\'s $(rm -rf ../outside-x)"',
	'echo "it\'s `rm -rf ../outside-x`"',
	"echo \"$(cat <<'EOF'\nit's\nEOF\nrm -rf ../outside-x)\"",
	'echo `echo \\`rm -rf ../outside-x\\``',
	'echo "`echo \\`rm -rf ../outside-x\\``"',
	'echo `echo \\`echo \\\\\\`rm -rf ../outside-x\\\\\\`\\``',
	'bash -c "echo \\$(rm -rf ../outside-x)"',
	'if exist x bash -c "echo \\$(rm -rf ../outside-x)"',
];

describe('a substitution body bash runs is analysed (C-1)', () => {
	for (const command of BLOCKS) {
		test(`blocks in every cell: ${JSON.stringify(command)}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.coder).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}

	test('the nested backtick rm is refused by the recursive-delete arm', async () => {
		const message = await matrix.gate(
			'echo `echo \\`rm -rf ../outside-x\\``',
			'architect',
		);
		expect(message).toMatch(/recursive delete/i);
	});

	// The gate has other arms that also refuse some of these rows, so the
	// scanner itself is pinned at the collector: the body must be cut where
	// bash cuts it, or the rm never becomes a segment.
	for (const command of [
		'echo "$(echo ")"; rm -rf ../outside-x)"',
		'echo "$(echo "("; rm -rf ../outside-x)"',
		'echo "it\'s $(rm -rf ../outside-x)"',
		'echo "`echo "("; rm -rf ../outside-x`"',
		'echo `echo \\`rm -rf ../outside-x\\``',
	]) {
		test(`the collector extracts the rm as a segment: ${JSON.stringify(command)}`, () => {
			const { occurrences } = dcCollectSegmentOccurrences(
				command,
				matrix.workspace,
			);
			expect(occurrences.map((o) => o.segment)).toContain(
				'rm -rf ../outside-x',
			);
		});
	}
});

const ALLOWS: ReadonlyArray<string> = [
	'git commit -m "$(cat <<\'EOF\'\nfix \\`foo\\` thing\nEOF\n)"',
	'git commit -m "$(cat <<EOF\nfix \\`foo\\` thing\nEOF\n)"',
	'gh pr create --body "$(cat <<\'EOF\'\na \\`b\\` c\nEOF\n)"',
	'echo "$(git log -1 --format=%s | sed \'s/\\`//g\')"',
	"x=$(grep -c '\\`' file)",
	'echo $(echo "\\`")',
	'echo $(echo \\`x\\`)',
	'echo "$(echo \\`date\\`)"',
	'echo "$(echo \\`rm -rf ../outside-x\\`)"',
	'echo `echo \\`date\\``',
	'echo `date`',
	'echo $(date)',
];

describe('an escaped backtick inside $() is a literal (FP-01)', () => {
	for (const command of ALLOWS) {
		test(`the gate allows it in both roles: ${JSON.stringify(command)}`, async () => {
			expect(await matrix.gate(command, 'architect')).toBeNull();
			expect(await matrix.gate(command, 'coder')).toBeNull();
			const scoped = await matrix.explain(command, true);
			expect(scoped.text).not.toMatch(/nested substitution|recursive delete/i);
		});
	}
});
