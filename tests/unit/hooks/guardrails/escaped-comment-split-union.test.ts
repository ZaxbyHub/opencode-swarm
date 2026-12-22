/**
 * PR #4160 round 4: a `#` after an escaped character is mid-word, not a
 * comment, and the comment-aware split can only add segments.
 *
 * - bash: `echo a\ #"⏎" ; rm -rf ../x` runs the rm. `a\ ` is one word with
 *   an escaped blank, so the `#` continues it and `"⏎"` is a quoted newline
 *   (checked with Git Bash); `\|#` is the same with an escaped `|`.
 * - The comment-aware split started a comment at any `#` whose raw previous
 *   character was a blank, `;`, `&`, `|`, `(` or `)`, escaped or not. The
 *   fake comment ended at the newline and the closing `"` then opened a
 *   quote, so the `;` or `&` before the rm was not split.
 * - dcSplitSegments now returns the comment-aware split, then every segment
 *   of the comment-blind split it lacks. A segment the comment-blind split
 *   finds is never lost, whatever the comment reading gets wrong.
 *
 * Gate cells: architect gate, coder gate, explain, explain --scope src |
 * the `shell` tool gate on a cmd.exe host. Comments give the cells at main
 * (679d335d2) and at c76325a1a (round 3, before this fix).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { dcSplitSegments } from '../../../../src/hooks/guardrails/destructive-command';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('escaped-comment-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const RM = /Recursive delete target/;
const HUMAN_ONLY = /is a human-only swarm command/;

async function expectCells(
	command: string,
	verdict: string,
	reason: RegExp,
): Promise<void> {
	const row = await matrix.run(command);
	const shell = await gateOnCmdHost(matrix.workspace, command);
	const gate = (m: string | null) => (m === null ? 'A' : 'B');
	const explain = (d: string) => (d === 'block' ? 'B' : 'A');
	const got = `${gate(row.architect)}${gate(row.coder)}${explain(row.explain.decision)}${explain(row.explainScoped.decision)}|${gate(shell)}`;
	expect({ command, verdict: got }).toEqual({ command, verdict });
	for (const message of [row.architect, row.coder, shell]) {
		if (message !== null) expect(message).toMatch(reason);
	}
}

const GATE_ROWS: [string, string, RegExp][] = [
	// main BBBB|B, c76325a1a AAAA|A
	[
		'echo a\\ #"\n" ; bunx opencode-swarm run acknowledge-spec-drift',
		'BBBB|B',
		HUMAN_ONLY,
	],
	// main BBBB|B, c76325a1a AAAA|A
	['echo a\\ #"\n" ; rm -rf ../x', 'BBBB|B', RM],
	// main BBBB|B, c76325a1a AAAA|A
	['bash -c \'echo a\\ #"\n" ; rm -rf ../x\'', 'BBBB|B', RM],
	// main BBBB|B, c76325a1a AAAA|B
	['echo a\\ #"\n" & rm -rf ../x', 'BBBB|B', RM],
	// main BBBB|B, c76325a1a AABB|B
	["echo a\\ #'\n' ; rm -rf ../x", 'BBBB|B', RM],
	// main BBBB|B, c76325a1a AABB|B
	["echo \\|#'\n' ; rm -rf ../x", 'BBBB|B', RM],
	// main AABB|B (the apostrophe in the comment), c76325a1a AABB|B (the
	// fake comment)
	['echo a\\ #"\n" ; echo b # it\'s\nrm -rf ../x', 'BBBB|B', RM],
];

describe('a # after an escaped character does not hide the next command', () => {
	for (const [command, verdict, reason] of GATE_ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

describe('dcSplitSegments: the comment-aware split plus the comment-blind one', () => {
	// Each mechanism alone. The gate rows above stay refused with either one
	// removed (the collector re-splits each segment), so these rows pin them
	// one at a time.
	test('the escape guard: the escaped blank starts no comment', () => {
		// Without the guard both splits lose the rm: the comment-blind one to
		// the apostrophe in the real comment, the comment-aware one to the
		// quote the fake comment reopens.
		expect(
			dcSplitSegments('echo a\\ #"\n" ; echo b # it\'s\nrm -rf ../x'),
		).toContain('rm -rf ../x');
	});

	test('the union: a segment only the comment-blind split finds is kept', () => {
		// After `$(…)` the `#` is mid-word in bash, but the comment-aware
		// split reads a comment there (its previous character is `)`).
		const segments = dcSplitSegments('echo $(echo a)#"\n" ; rm -rf ../x');
		expect(segments).toContain('rm -rf ../x');
	});

	test('the comment-aware segments come first, the comment-blind extras after', () => {
		expect(dcSplitSegments("cd .. # it's\necho x > f")).toEqual([
			"cd .. # it's",
			'echo x > f',
			"cd .. # it's\necho x > f",
		]);
	});

	test('repeated statements stay repeated (the write walk counts each cd)', () => {
		expect(dcSplitSegments("cd ..; cd ..; echo x > f # it's")).toEqual([
			'cd ..',
			'cd ..',
			"echo x > f # it's",
		]);
	});

	test('without a # the result is the one split', () => {
		expect(dcSplitSegments('cd ..; cd ..; echo x > f')).toEqual([
			'cd ..',
			'cd ..',
			'echo x > f',
		]);
	});
});
