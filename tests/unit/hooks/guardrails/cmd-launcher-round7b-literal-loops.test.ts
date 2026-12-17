/**
 * PR #4160 round 7b: a bash `for NAME in WORDS; do BODY; done` loop over
 * plain literal words is read once per word.
 *
 * Round 7 read a loop body as its own segment, so the runner check refused
 * `for cmd in build test lint; do npm run $cmd; done` (main allowed it). The
 * collector now checks one body copy per list word with `$NAME` / `${NAME}`
 * replaced, and the runner check reads a subcommand word that is exactly such
 * a variable as resolved. Each copy goes through every rule, so a list word
 * that names a human-only swarm command is refused.
 *
 * A variable stays unresolved (today's refusal) when its list holds anything
 * but plain words (`$X`, a glob, a brace, a quote, `~`, a substitution), when
 * the name is used outside its loop body or assigned (`c=…`, `read c`), when
 * the loop body holds a word that can assign it indirectly (`read`,
 * `printf -v`, `export`, …), when the command holds `eval`, `source`,
 * `declare`, `IFS`, an escape, substitution, group or heredoc, or a
 * parenthesis other than one outer subshell pair, when the body holds
 * another loop or a `case`, and past the expansion bound. Comments and that
 * subshell pair are read since round 8 (cmd-launcher-round8-loop-comments-
 * subshells.test.ts). Only a `$NAME` written in the subcommand position counts:
 * `x=$c; bunx opencode-swarm run $x` stays unresolved. `while` and `select`
 * loops take their values from input and are never read this way.
 *
 * Each row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
	DC_FOR_LOOP_EXPANSION_MAX_CHARS,
	DC_FOR_LOOP_EXPANSION_MAX_COPIES,
	dcCollectSegmentOccurrences,
} from '../../../../src/hooks/guardrails/destructive-command';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';
import {
	LINEAR_RATIO_LIMIT,
	measureLinearRatio,
} from '../../../helpers/linear-time-ratio';

const matrix = createDestructiveGateMatrix('cmd-launcher-r7b-');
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

/** [command, cells, reason of every refusing gate]; main / r6 in comments. */
const ROWS: [string, string, RegExp?][] = [
	// allowed: main AAAA|A, r6 BBAA|B
	['for c in build test; do npm run $c; done', 'AAAA|A'],
	['for cmd in build test lint; do npm run $cmd; done', 'AAAA|A'],
	['for cmd in build test lint; do npm run "$cmd"; done', 'AAAA|A'],
	['npm ci && for c in build test; do npm run $c; done', 'AAAA|A'],
	['cd web && for c in build test; do npm run $c; done', 'AAAA|A'],
	// a rebinding word before the loop: `for` assigns the variable again
	['export CI=true && for c in lint test; do npm run $c; done', 'AAAA|A'],
	['for s in a b; do bun run $s; done', 'AAAA|A'],
	// main BBAA|B (the newline split left `npm run $c` alone), r6 BBAA|B
	['for c in build test\ndo\n  npm run $c\ndone', 'AAAA|A'],
	// main AAAA|A, rounds 7b to 9 AAAA|A: a body that expands a variable
	// other than its own leaves the name unresolved since round 10
	// (`$p -vc x` runs a builtin the reading cannot name)
	[
		'for a in x; do for c in build; do npm run $c $a; done; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// main AAAA|A, r6 AAAA|A
	['for cmd in start stop; do echo $cmd; done', 'AAAA|A'],

	// human-only: main AAAA|A, r6 BBBB|B
	[
		'for c in x; do bunx opencode-swarm run acknowledge-spec-drift; done',
		'BBBB|B',
		HUMAN_ONLY,
	],
	// the expansion reaches the human-only check: main AAAA|A, r6 AAAA|A
	[
		'for c in run; do bunx opencode-swarm $c acknowledge-spec-drift; done',
		'BBBB|B',
		REFUSED,
	],
	// main AAAA|A, r6 BBAA|B (unresolvable)
	[
		'for c in acknowledge-spec-drift; do bunx opencode-swarm run $c; done',
		'BBBB|B',
		REFUSED,
	],
	[
		'for c in build acknowledge-spec-drift; do bunx opencode-swarm run ${c}; done',
		'BBBB|B',
		REFUSED,
	],

	// a list that is not plain literal words: main AAAA|A, r6 BBAA|B
	['for c in $X; do npm run $c; done', 'BBAA|B', UNRESOLVABLE],
	['for c in build*; do npm run $c; done', 'BBAA|B', UNRESOLVABLE],
	['for c in {build,test}; do npm run $c; done', 'BBAA|B', UNRESOLVABLE],
	['for c in "a b"; do npm run $c; done', 'BBAA|B', UNRESOLVABLE],
	['for c in "$X"; do npm run $c; done', 'BBAA|B', UNRESOLVABLE],
	['for c in $(cat list); do npm run $c; done', 'BBAA|B', UNRESOLVABLE],
	['for c in ~; do npm run $c; done', 'BBAA|B', UNRESOLVABLE],
	// a use the copies do not stand for: main AAAA|A, r6 BBAA|B
	["for c in build; do npm run '$c'; done", 'BBAA|B', UNRESOLVABLE],
	['for c in build; do npm run $c$X; done', 'BBAA|B', UNRESOLVABLE],
	// a top-level `$X` subcommand next to a resolved loop: main BBAA|B
	['for c in build; do npm run $c; done; npm run $X', 'BBAA|B', UNRESOLVABLE],
	// a command substitution anywhere: still refused where main allowed it
	// (main AAAA|A, r6 BBAA|B)
	['for c in build; do npm run $c; done; echo `date`', 'BBAA|B', UNRESOLVABLE],
	// the raw text must resolve the name too: NFKC folds a fullwidth `ｃ`
	// (not a bash name; bash refuses the loop) to `c`. Explain refuses the
	// fullwidth text on its own; the gates refuse on the runner check.
	// main BBBB|B, r6 BBBB|B
	['for ｃ in build; do npm run $ｃ; done', 'BBBB|B', UNRESOLVABLE],
	// the name used after the loop or rebound: main BBAA|B, r6 BBAA|B
	[
		'for c in build; do bunx opencode-swarm run $c; done; bunx opencode-swarm run $c',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'for c in build; do bunx opencode-swarm run $c; done; read c; bunx opencode-swarm run $c',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'for c in build; do c=$(echo acknowledge-spec-drift); bunx opencode-swarm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'v=c; for c in build; do printf -v $v acknowledge-spec-drift; bunx opencode-swarm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// no `c` word outside the loop: only the rebinding builtin in the body
	// stops it (main BBAA|B, r6 BBAA|B)
	[
		'for c in build; do read -r "$1"; bunx opencode-swarm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'for c in build; do export "$1=acknowledge-spec-drift"; bunx opencode-swarm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// an attribute set before the loop survives its assignment (`declare -l`
	// would lowercase the word): main AAAA|A, r6 BBAA|B
	[
		'declare -l "$1"; for c in ACKNOWLEDGE-SPEC-DRIFT; do bunx opencode-swarm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// the loop word laundered through an assignment: the runner check reads
	// only a `$NAME` written there (main BBAA|B, r6 BBAA|B)
	[
		'for c in acknowledge-spec-drift; do x=$c; bunx opencode-swarm run $x; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'for c in acknowledge-spec-drift; do x=$c; done; bunx opencode-swarm run $x',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'for c in acknowledge-spec-drift; do x="$c"; bunx opencode-swarm run "$x"; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// IFS would split the word: main AAAA|A, r6 BBAA|B
	[
		'IFS=X; for c in knowledgeXhive-quarantine; do bunx opencode-swarm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// a nested loop's outer variable: main AAAA|A, r6 BBAA|B
	[
		'for a in build; do for c in x; do npm run $a; done; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// values from input: main AAAA|A, r6 BBAA|B
	['while read cmd; do npm run $cmd; done < list.txt', 'BBAA|B', UNRESOLVABLE],
	// main BBBB|B, r6 BBBB|B (explain refuses these at main too)
	['select c in build test; do npm run $c; done', 'BBBB|B', UNRESOLVABLE],
	['for c; do npm run $c; done', 'BBBB|B', UNRESOLVABLE],

	// other rules still read the loop text: the body `rm -rf $d` keeps its
	// unexpanded-variable refusal (main AAAA|A, r6 BBBB|B)
	['for d in dist; do rm -rf $d; done', 'BBBB|B', UNEXPANDED],
	['for d in /; do rm -rf $d; done', 'BBBB|B'],
];

describe('a literal for loop is read once per list word', () => {
	for (const [command, verdict, reason] of ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

describe('the expansion bound', () => {
	// main AAAA|A and r6 BBAA|B for every row of this block
	const words = (n: number) =>
		Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
	test(`${DC_FOR_LOOP_EXPANSION_MAX_COPIES} copies are read, one more is not`, async () => {
		const at = DC_FOR_LOOP_EXPANSION_MAX_COPIES;
		await expectCells(`for c in ${words(at)}; do npm run $c; done`, 'AAAA|A');
		await expectCells(
			`for c in ${words(at + 1)}; do npm run $c; done`,
			'BBAA|B',
			UNRESOLVABLE,
		);
	});
	test('the bound counts body statements and every loop of the command', async () => {
		const half = DC_FOR_LOOP_EXPANSION_MAX_COPIES / 2;
		await expectCells(
			`for c in ${words(half)}; do npm run $c; echo $c; done`,
			'AAAA|A',
		);
		await expectCells(
			`for c in ${words(half + 1)}; do npm run $c; echo $c; done`,
			'BBAA|B',
			UNRESOLVABLE,
		);
		await expectCells(
			`for c in ${words(half)}; do echo $c; done; for d in ${words(half + 1)}; do npm run $d; done`,
			'BBAA|B',
			UNRESOLVABLE,
		);
	});
	test(`the copies add at most ${DC_FOR_LOOP_EXPANSION_MAX_CHARS} characters`, async () => {
		// the copies `npm run build a a …` and `npm run test a a …`, after
		// substitution (short arguments: a word over 4096 characters is
		// refused before any parsing)
		const body = (k: number) => `npm run $c${' a'.repeat(k)}`;
		const copies = (k: number) =>
			`npm run build${' a'.repeat(k)}`.length +
			`npm run test${' a'.repeat(k)}`.length;
		const k = Math.floor((DC_FOR_LOOP_EXPANSION_MAX_CHARS - copies(0)) / 4);
		expect(copies(k)).toBeLessThanOrEqual(DC_FOR_LOOP_EXPANSION_MAX_CHARS);
		expect(copies(k + 1)).toBeGreaterThan(DC_FOR_LOOP_EXPANSION_MAX_CHARS);
		await expectCells(`for c in build test; do ${body(k)}; done`, 'AAAA|A');
		await expectCells(
			`for c in build test; do ${body(k + 1)}; done`,
			'BBAA|B',
			UNRESOLVABLE,
		);
	});
});

describe('the loop reading takes time linear in the command length', () => {
	const collect = (command: string) =>
		dcCollectSegmentOccurrences(command, process.cwd());
	const SHAPES: [string, (n: number) => string][] = [
		[
			'sequential loops (past the bound)',
			(n) => 'for c in a; do echo $c; done; '.repeat(n),
		],
		[
			'a long word list',
			(n) => `for c in ${'w '.repeat(n)}; do npm run $c; done`,
		],
		['heads with no done', (n) => 'for c in a; do '.repeat(n)],
		['a long body', (n) => `for c in a b; do ${'echo $c; '.repeat(n)}done`],
	];
	for (const [name, shape] of SHAPES) {
		test(name, async () => {
			const { ratio } = await measureLinearRatio((n) => collect(shape(n)), {
				start: 200,
				max: 64_000,
			});
			expect(ratio).toBeLessThan(LINEAR_RATIO_LIMIT);
		}, 240_000);
	}
});
