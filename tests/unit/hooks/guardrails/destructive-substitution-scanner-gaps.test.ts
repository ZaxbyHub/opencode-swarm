/**
 * PR #4160 C-1 / FP-01 mutation follow-up: scanner arms of dcDollarParenBodyEnd
 * and dcSubstitutionBodies that no sibling row discriminated.
 *
 * Every block row hides the `rm` behind a construct whose `)` bash does NOT
 * treat as the substitution closer, inside a double quote so the top-level
 * splitter cannot see the `rm` on its own. Each fails under the named mutant.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('dc-subst-scanner-gaps-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKED = /^(?:WRITE )?BLOCKED:/;

const BLOCKS: ReadonlyArray<string> = [
	// drop the here-document arm (quoted, unquoted, and two pending openers):
	// the `)` on the heredoc body line was taken as the closer.
	'echo "$(cat <<\'EOF\'\n)\nEOF\nrm -rf ../outside-x)"',
	'echo "$(cat <<A\n)\nA\nrm -rf ../outside-x)"',
	'echo "$(cat <<A <<B\n)\nA\n)\nB\nrm -rf ../outside-x)"',
	// drop the `#` comment arm: the `)` in the comment was taken as the closer
	'echo "$(echo a # )\nrm -rf ../outside-x)"',
	// drop the backslash skip inside `$(`: the escaped `)` was taken as the closer
	'echo "$(echo \\) ; rm -rf ../outside-x)"',
	// drop the `$` from the de-escape set: `\$(` inside a backtick body is a
	// live substitution once bash removes one escape level
	'echo `echo \\$(rm -rf ../outside-x)`',
	// drop the unterminated `$(` fallback: a comment swallows the `)`, no
	// closer exists, and the rest of the command must still be analysed
	'echo "$(echo x # )\n echo y" ; echo "$(rm -rf ../outside-x)"',
];

describe('a substitution closer bash does not honour is not honoured', () => {
	for (const command of BLOCKS) {
		test(`blocks in every cell: ${JSON.stringify(command)}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(BLOCKED);
			expect(row.coder).toMatch(BLOCKED);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}
});

describe('a `#` that does not start a word is not a comment (FP guard)', () => {
	// Mutant: treat every `#` as a comment opener. The scanner then swallowed
	// the closing `)` of `$(echo a#b )`, analysed the rest of the command as the
	// body, and refused a command whose `rm` is only literal text in a string.
	for (const command of [
		'echo "$(echo a#b ); rm -rf ../outside-x"',
		'echo "$(echo a#b)" "rm -rf ../outside-x"',
	]) {
		test(`the gate allows it in both roles: ${JSON.stringify(command)}`, async () => {
			expect(await matrix.gate(command, 'architect')).toBeNull();
			expect(await matrix.gate(command, 'coder')).toBeNull();
			expect((await matrix.explain(command, true)).decision).toBe('allow');
		});
	}
});
