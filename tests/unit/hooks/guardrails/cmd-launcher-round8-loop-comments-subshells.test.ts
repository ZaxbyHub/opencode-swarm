/**
 * PR #4160 round 8 pins: comments and one outer subshell pair around a bash
 * `for` loop.
 *
 * Loop-variable resolution was removed after PR #4160 merged (#4082
 * follow-up): the gate reads no `$NAME` as its loop word, so a `for` loop
 * whose subcommand is its variable is refused with the "use a literal
 * subcommand" message, like `npm run $x`. Rows that pinned an allow of a
 * resolved loop now pin that refusal. Explain has never run the gate's
 * unresolvable-runner check, so such a row is BBAA|B; rows that were BBBB|B
 * only because a resolved copy reached a human-only command are BBAA|B now
 * (the gates still refuse).
 *
 * Round 8 had read a comment and one outer `( … )` pair as blanks when
 * resolving a loop. The rows stay as pins: the comment and subshell forms
 * of a variable subcommand are refused, the human-only and destructive
 * bodies are refused, and the subshell keeps its `cd` context.
 *
 * Each row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { dcCollectSegmentOccurrences } from '../../../../src/hooks/guardrails/destructive-command';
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
/** The gates refuse on the unresolved `$` word or on a literal human-only command. */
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
	// a variable subcommand: main AAAA|A, r6 BBAA|B, 7b BBAA|B, 8 to 11 AAAA|A
	['for c in build test; do npm run $c; done # all', 'BBAA|B', UNRESOLVABLE],
	[
		'(cd web && for c in build test; do npm run $c; done)',
		'BBAA|B',
		UNRESOLVABLE,
	],
	['(for c in build test; do npm run $c; done)', 'BBAA|B', UNRESOLVABLE],
	[
		'npm ci && (for c in build test; do npm run $c; done) # ci',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'for c in build test # targets\ndo npm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	['(for c in build test; do npm run $c; done) | cat', 'BBAA|B', UNRESOLVABLE],
	// a quote in a comment is comment text
	['for c in build test; do npm run $c; done # "', 'BBAA|B', UNRESOLVABLE],
	// a `#` in quotes or inside a word is not a comment
	[
		'for c in build test; do npm run $c -- "#123"; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		"for c in build test; do npm run $c -- 'x #y'; done",
		'BBAA|B',
		UNRESOLVABLE,
	],
	['for c in build test; do npm run $c a#b; done', 'BBAA|B', UNRESOLVABLE],

	// the name in a comment after `done`: main AAAA|A, r6 BBAA|B
	['for c in build test; do npm run $c; done # run $c', 'BBAA|B', UNRESOLVABLE],

	// human-only through a comment or a subshell: main AAAA|A, r6 BBAA|B
	[
		'(for c in acknowledge-spec-drift; do bunx opencode-swarm run $c; done)',
		'BBAA|B',
		REFUSED,
	],
	[
		'(cd web && for c in acknowledge-spec-drift; do bunx opencode-swarm run $c; done)',
		'BBAA|B',
		REFUSED,
	],
	[
		'for c in acknowledge-spec-drift; do bunx opencode-swarm run $c; done # x',
		'BBAA|B',
		REFUSED,
	],
	[
		'for c in acknowledge-spec-drift; do bunx opencode-swarm run $c "#1"; done',
		'BBAA|B',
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
		REFUSED,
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
const TE8_ROWS: [string, string, RegExp?, string?][] = [
	[`#(x)\n${L}`, 'BBAA|B', UNRESOLVABLE],
	[`echo a\n#(x)\n${L}`, 'BBAA|B', UNRESOLVABLE],
	[`${L};#(x)`, 'BBAA|B', UNRESOLVABLE],
	[`${L} &#(x)`, 'BBAA|B', UNRESOLVABLE],
	[`${L} |#(x)\ncat`, 'BBAA|B', UNRESOLVABLE],
	[`${L}; echo a=#"b`, 'BBBB|B'],
	[
		'for c in build test; do npm run $c -- "x #y"; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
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
	[`${L}; x=1 #(y`, 'BBAA|B', UNRESOLVABLE],
	[`${L} # eval`, 'BBAA|B', UNRESOLVABLE],
	['for c in build test; do npm run $c # read\ndone', 'BBAA|B', UNRESOLVABLE],
	[`${L} # {x}`, 'BBAA|B', UNRESOLVABLE],
	[exact(14), 'BBAA|B', UNRESOLVABLE, 'exact 14'],
	[exact(15), 'BBAA|B', UNRESOLVABLE, 'exact 15'],
	[`${big('c')}; ${big('d')}`, 'BBAA|B', UNRESOLVABLE, 'paired loops'],
];

describe('round-8 test-engineer pins', () => {
	for (const [command, verdict, reason, label] of TE8_ROWS) {
		test(`${verdict}: ${label ?? JSON.stringify(command.slice(0, 90))}`, async () => {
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
