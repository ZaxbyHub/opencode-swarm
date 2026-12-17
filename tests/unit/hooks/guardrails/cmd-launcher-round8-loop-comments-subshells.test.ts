/**
 * PR #4160 round 8: the literal `for` loop reading (round 7b) reads a
 * comment and one outer subshell pair, and its expansion bound counts the
 * copies after substitution.
 *
 * - A comment is an unquoted `#` that starts a word, up to the line end. It
 *   is read as blanks, so `for c in build test; do npm run $c; done # all`
 *   is allowed again (main allowed it; round 7b refused it). A `#` inside
 *   quotes or a word (`"#123"`, `a#b`) is a plain character. The name and
 *   rebinding checks still read the comment text: a `$c` in a comment after
 *   `done` leaves `c` unresolved.
 * - One `( … )` pair whose `(` starts a statement and whose `)` ends one,
 *   wrapping each loop whole or not at all, is read as blanks:
 *   `(cd web && for c in build test; do npm run $c; done)` is allowed again.
 *   Any other parenthesis (`((`, `$(`, `do (…)`, `f() (…)`, a second pair, a
 *   quoted one) leaves the loop unread.
 * - The bound on the copies' characters counts each copy after
 *   substitution, before any copy is built: counting the template let a
 *   3,000-character word and 3,000 references build a 9,000,005-character
 *   segment.
 *
 * Round 9 reads comments and the subshell pair only in the raw command
 * bash runs, unchanged by normalization (cmd-launcher-round9-normalized-
 * comments.test.ts).
 *
 * Each row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
	DC_FOR_LOOP_EXPANSION_MAX_CHARS,
	dcCollectSegmentOccurrences,
} from '../../../../src/hooks/guardrails/destructive-command';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';
import {
	LINEAR_RATIO_LIMIT,
	measureLinearRatio,
} from '../../../helpers/linear-time-ratio';

const matrix = createDestructiveGateMatrix('cmd-launcher-r8-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const UNRESOLVABLE = /unresolvable shell variable/;
const HUMAN_ONLY = /"acknowledge-spec-drift" is a human-only swarm command/;
/**
 * The gates refuse on the human-only copy, or (since round 11) first on the
 * unresolved word: a loop word holding a human-only command is not resolved
 * where bash could split it.
 */
const REFUSED =
	/unresolvable shell variable|"acknowledge-spec-drift" is a human-only swarm command/;
const UNEXPANDED = /unexpanded variable "\$d"/;
const NOT_ALLOWLISTED = /is not an allowlisted build\/cache artifact/;

/** `AAAA|A`: architect, coder, explain, explain --scope src | cmd.exe shell. */
async function cells(command: string) {
	const row = await matrix.run(command);
	const shell = await gateOnCmdHost(matrix.workspace, command);
	const gate = (m: string | null) => (m === null ? 'A' : 'B');
	const explain = (d: string) => (d === 'block' ? 'B' : 'A');
	return {
		verdict: `${gate(row.architect)}${gate(row.coder)}${explain(row.explain.decision)}${explain(row.explainScoped.decision)}|${gate(shell)}`,
		messages: [row.architect, row.coder, shell].filter(
			(m): m is string => m !== null,
		),
	};
}

async function expectCells(
	command: string,
	verdict: string,
	reason?: RegExp,
): Promise<void> {
	const got = await cells(command);
	expect({ command, verdict: got.verdict }).toEqual({ command, verdict });
	if (reason)
		for (const message of got.messages) expect(message).toMatch(reason);
}

/** [command, cells, reason of every refusing gate]; main / r6 / 7b in comments. */
const ROWS: [string, string, RegExp?][] = [
	// allowed again: main AAAA|A, r6 BBAA|B, 7b BBAA|B
	['for c in build test; do npm run $c; done # all', 'AAAA|A'],
	['(cd web && for c in build test; do npm run $c; done)', 'AAAA|A'],
	['(for c in build test; do npm run $c; done)', 'AAAA|A'],
	['npm ci && (for c in build test; do npm run $c; done) # ci', 'AAAA|A'],
	['for c in build test # targets\ndo npm run $c; done', 'AAAA|A'],
	['(for c in build test; do npm run $c; done) | cat', 'AAAA|A'],
	// a quote in a comment is comment text
	['for c in build test; do npm run $c; done # "', 'AAAA|A'],
	// a `#` in quotes or inside a word is not a comment
	['for c in build test; do npm run $c -- "#123"; done', 'AAAA|A'],
	["for c in build test; do npm run $c -- 'x #y'; done", 'AAAA|A'],
	['for c in build test; do npm run $c a#b; done', 'AAAA|A'],

	// the name in a comment after `done`: main AAAA|A, r6 BBAA|B
	['for c in build test; do npm run $c; done # run $c', 'BBAA|B', UNRESOLVABLE],

	// human-only through a comment or a subshell: main AAAA|A, r6 BBAA|B
	[
		'(for c in acknowledge-spec-drift; do bunx opencode-swarm run $c; done)',
		'BBBB|B',
		REFUSED,
	],
	[
		'(cd web && for c in acknowledge-spec-drift; do bunx opencode-swarm run $c; done)',
		'BBBB|B',
		REFUSED,
	],
	[
		'for c in acknowledge-spec-drift; do bunx opencode-swarm run $c; done # x',
		'BBBB|B',
		REFUSED,
	],
	[
		'for c in acknowledge-spec-drift; do bunx opencode-swarm run $c "#1"; done',
		'BBBB|B',
		REFUSED,
	],
	// main AAAA|A, r6 BBBB|B
	[
		'for c in x; do bunx opencode-swarm run acknowledge-spec-drift; done # y',
		'BBBB|B',
		HUMAN_ONLY,
	],
	// a comment ends at the line end: main BBBB|B, r6 BBBB|B
	[
		'for c in build; do npm run $c; done #\nbunx opencode-swarm run acknowledge-spec-drift',
		'BBBB|B',
		HUMAN_ONLY,
	],

	// destructive commands in a subshell keep the `cd` context
	// main AAAA|A, r6 AAAA|A
	['(cd web && rm -rf dist)', 'AAAA|A'],
	// main BBBB|B, r6 BBBB|B
	['(cd .. && rm -rf src)', 'BBBB|B', NOT_ALLOWLISTED],
	['(cd / && rm -rf etc) # x', 'BBBB|B', NOT_ALLOWLISTED],
	// main AAAA|A, r6 BBBB|B
	['(cd .. && for d in src; do rm -rf $d; done)', 'BBBB|B', UNEXPANDED],
	['(for d in dist; do rm -rf $d; done)', 'BBBB|B', UNEXPANDED],

	// parentheses the reading does not follow: main AAAA|A, r6 BBAA|B
	['for c in build test; do (npm run $c); done', 'BBAA|B', UNRESOLVABLE],
	['((x=1)); for c in build test; do npm run $c; done', 'BBAA|B', UNRESOLVABLE],
	[
		'(for c in build test; do npm run $c; done); (echo x)',
		'BBAA|B',
		UNRESOLVABLE,
	],
	['for c in build test; do npm run $c "(x)"; done', 'BBAA|B', UNRESOLVABLE],
	[
		'f() (npm run x); for c in build test; do npm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// bash refuses these as syntax errors; the gate refuses them on the
	// runner check (a pair that splits a loop, a `#` after a redirect, an
	// unbalanced pair): main BBBB|B, r6 BBBB|B
	['for c in build test; do npm run $c; (done)', 'BBBB|B', UNRESOLVABLE],
	['for c in build test; do npm run $c <#x; done', 'BBBB|B', UNRESOLVABLE],
	['for c in build test; do npm run $c; done)', 'BBBB|B', UNRESOLVABLE],
	['(for c in build test; do npm run $c; done', 'BBBB|B', UNRESOLVABLE],
	// substitutions and escapes anywhere, comments included
	[
		'for c in build test; do npm run $c; done; echo $(date)',
		'BBAA|B',
		UNRESOLVABLE,
	],
	['for c in build test; do npm run $c; done # a\\b', 'BBAA|B', UNRESOLVABLE],
	// the bash write reading refuses the array: main BBBB|B, r6 BBBB|B
	['for c in build test; do npm run $c; done; arr=(a b)', 'BBBB|B'],
];

/**
 * Round-8 Stage B test-engineer pins: comment and subshell edges the round-8
 * mutants survived, and the expansion bound at its exact edge.
 */
const L = 'for c in build test; do npm run $c; done';
const WORD = 'w'.repeat(100);
/** A body of exactly 16,384 characters after substitution at `exact(14)`. */
const exact = (lit: number) =>
	`for c in ${WORD}; do npm run ${Array(162).fill('$c').join(' ')}${lit ? ` ${'a'.repeat(lit)}` : ''}; done`;
const big = (n: string) =>
	`for ${n} in ${WORD}; do npm run ${Array(88).fill(`$${n}`).join(' ')}; done`;
const TE8_ROWS: [string, string, RegExp?][] = [
	[`#(x)\n${L}`, 'AAAA|A'],
	[`echo a\n#(x)\n${L}`, 'AAAA|A'],
	[`${L};#(x)`, 'AAAA|A'],
	[`${L} &#(x)`, 'AAAA|A'],
	[`${L} |#(x)\ncat`, 'AAAA|A'],
	[`${L}; echo a=#"b`, 'BBBB|B'],
	['for c in build test; do npm run $c -- "x #y"; done', 'AAAA|A'],
	[`(#x\n${L})`, 'BBAA|B', UNRESOLVABLE],
	[`if true; then (${L}); fi`, 'BBAA|B'],
	[`(${L}) > out.log`, 'BBBB|B'],
	[`(${L}) echo x`, 'BBBB|B'],
	[`(echo x); (${L})`, 'BBAA|B', UNRESOLVABLE],
	[`(${L}); (echo x)`, 'BBAA|B', UNRESOLVABLE],
	[`x; (${L}`, 'BBBB|B'],
	[`${L}; x=#(y)`, 'BBBB|B'],
	[`${L}; echo a=#"(b)"`, 'BBAA|B', UNRESOLVABLE],
	[`${L}; echo a=#'(b)'`, 'BBAA|B', UNRESOLVABLE],
	[`${L}; (echo x`, 'BBBB|B'],
	[`${L}; x=1 #(y`, 'AAAA|A'],
	[`${L} # eval`, 'BBAA|B', UNRESOLVABLE],
	['for c in build test; do npm run $c # read\ndone', 'BBAA|B', UNRESOLVABLE],
	[`${L} # {x}`, 'BBAA|B', UNRESOLVABLE],
	[exact(14), 'AAAA|A'],
	[exact(15), 'BBAA|B', UNRESOLVABLE],
	[`${big('c')}; ${big('d')}`, 'BBAA|B', UNRESOLVABLE],
];

describe('round-8 test-engineer pins', () => {
	for (const [command, verdict, reason] of TE8_ROWS) {
		test(`${verdict}: ${JSON.stringify(command.slice(0, 90))}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

describe('a literal for loop reads comments and one outer subshell', () => {
	for (const [command, verdict, reason] of ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

describe('the character bound counts the copies after substitution', () => {
	// one 100-character word and r references: the copy is
	// `npm run W W … W`; main AAAA|A and r6 BBAA|B for each row
	const WORD = 'w'.repeat(100);
	const loop = (r: number) =>
		`for c in ${WORD}; do npm run ${Array(r).fill('$c').join(' ')}; done`;
	const copy = (r: number) => `npm run ${Array(r).fill(WORD).join(' ')}`.length;
	test(`a copy of ${DC_FOR_LOOP_EXPANSION_MAX_CHARS} characters is read, a longer one is not`, async () => {
		const r = Math.floor((DC_FOR_LOOP_EXPANSION_MAX_CHARS - copy(0)) / 101);
		expect(copy(r)).toBeLessThanOrEqual(DC_FOR_LOOP_EXPANSION_MAX_CHARS);
		expect(copy(r + 1)).toBeGreaterThan(DC_FOR_LOOP_EXPANSION_MAX_CHARS);
		// the template is far shorter than the bound: only the substituted
		// length refuses this one
		expect(loop(r + 1).length).toBeLessThan(DC_FOR_LOOP_EXPANSION_MAX_CHARS);
		await expectCells(loop(r), 'AAAA|A');
		await expectCells(loop(r + 1), 'BBAA|B', UNRESOLVABLE);
	});
	test('a 3,000-character word and 3,000 references are not expanded', async () => {
		const command = `for c in ${'w'.repeat(3_000)}; do npm run ${Array(3_000).fill('$c').join(' ')}; done`;
		const { occurrences } = dcCollectSegmentOccurrences(command, process.cwd());
		const longest = Math.max(...occurrences.map((o) => o.segment.length));
		expect(longest).toBeLessThanOrEqual(command.length);
		await expectCells(command, 'BBAA|B', UNRESOLVABLE);
	}, 120_000);
});

describe('the loop reading stays linear for a long word with many references', () => {
	test('collecting segments takes time linear in the command length', async () => {
		// size n: an n-character word and n references (n * n characters of
		// copies if the bound counted the template)
		const shape = (n: number) =>
			`for c in ${'w'.repeat(n)}; do echo ${'$c '.repeat(n)}; done`;
		const result = await measureLinearRatio(
			(n) => dcCollectSegmentOccurrences(shape(n), process.cwd()),
			{ start: 125, max: 500 },
		);
		expect(result.ratio).toBeLessThan(LINEAR_RATIO_LIMIT);
	}, 240_000);
});
