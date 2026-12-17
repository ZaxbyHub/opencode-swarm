/**
 * PR #4160 round 10: a literal `for` loop's variable is resolvable only when
 * nothing in the loop body can set it to another value.
 *
 * Rounds 7b to 9 resolved any loop name, so `run $NAME` read as the loop
 * word. Bash sets some names by itself: `$_` is the last argument of the
 * previous command, `[[ =~ ]]` sets `BASH_REMATCH`, `cd` sets `OLDPWD`. So
 * `for _ in build; do : acknowledge-spec-drift; bunx opencode-swarm run $_;
 * done` ran a human-only command the gate allowed. A lowercase name can also
 * be set by a builtin the body's word check did not see: `pr'i'ntf -vc …`,
 * `$p -vc …` and the glob `pri??f -vc …` all run `printf -v c`, and `wait
 * -pc` sets `c`. Now the name must hold a lowercase letter (bash sets only
 * names that hold none), and the body, read with its quotes removed, must
 * hold no rebinding builtin (`wait` and `compgen` added), no other `$`
 * expansion, no glob, and no option word that ends in the name.
 *
 * The words that decide the human-only check refuse an unresolved `$` the
 * way `run $c` does, whether or not a loop around them was read: a `$`
 * after `opencode-swarm` before its `run` word (`bunx opencode-swarm $c
 * acknowledge-spec-drift`), in the word after the subcommand (`run memory
 * $x`; `memory import` is human-only), and in the package word of a runner
 * whose subcommand is human-only (`bunx $p run acknowledge-spec-drift`).
 * Main allowed all of these; a loop the reading leaves unread (`""#x` with a
 * real comment, a backtick) allowed them through round 9.
 *
 * Every refused row below that does not reach a human-only copy is BBAA|B,
 * the same as main. Explain has never run
 * the gate's unresolvable-runner check (`bunx opencode-swarm run $x` is
 * BBAA|B at main), so a refusal reached only through that check leaves the
 * explain cells allowed.
 *
 * Each row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { dcCollectSegmentOccurrences } from '../../../../src/hooks/guardrails/destructive-command';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-r10-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const UNRESOLVABLE = /unresolvable shell variable/;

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

const RUN = 'bunx opencode-swarm run';
const A = 'acknowledge-spec-drift';

/** [command, cells, reason]; main / round 9 (45119cf9b) in comments. */
const ROWS: [string, string, RegExp?][] = [
	// names bash sets by itself: main BBAA|B, round 9 AAAA|A (Git Bash runs
	// `bunx opencode-swarm run acknowledge-spec-drift` for each)
	[`for _ in build; do : ${A}; ${RUN} $_; done`, 'BBAA|B', UNRESOLVABLE],
	[`for _ in build; do : ${A}; ${RUN} \${_}; done`, 'BBAA|B', UNRESOLVABLE],
	[
		`for BASH_REMATCH in build; do [[ ${A} =~ ${A} ]]; ${RUN} $BASH_REMATCH; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for _ in build; do true ${A} && ${RUN} $_; done # x`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for OLDPWD in build; do cd /; ${RUN} $OLDPWD; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	// main AAAA|A, round 9 AAAA|A: any name without a lowercase letter
	[`for MAPFILE in build; do ${RUN} $MAPFILE; done`, 'BBAA|B', UNRESOLVABLE],
	[`for HOME in build; do ${RUN} $HOME; done`, 'BBAA|B', UNRESOLVABLE],
	// refused before round 10 by other rules: main and round 9 as head
	[
		`for PWD in build; do cd /tmp/${A} 2>/dev/null; ${RUN} $PWD; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[`for REPLY in build; do read; ${RUN} $REPLY; done`, 'BBAA|B', UNRESOLVABLE],
	[
		`for OPTARG in build; do getopts a: o -a ${A}; ${RUN} $OPTARG; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	['for _ in tmpdir; do : /etc; rm -rf $_; done', 'BBBB|B'],
	['for PWD in tmpdir; do cd /; rm -rf $PWD; done', 'BBBB|B'],

	// a lowercase name set by a builtin the body names: main and round 9 as head
	[`for c in build; do read c; ${RUN} $c; done`, 'BBAA|B', UNRESOLVABLE],
	[
		`for c in build; do printf -v c %s ${A}; ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[`for c in build; do mapfile c; ${RUN} $c; done`, 'BBAA|B', UNRESOLVABLE],
	[`for c in build; do getopts a: c; ${RUN} $c; done`, 'BBAA|B', UNRESOLVABLE],
	[
		`for c in build; do select c in ${A}; do break; done; ${RUN} $c; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		`for c in build; do printf -vc %s ${A}; ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in build; do compgen -V c -W ${A}; ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	// ... or by a builtin spelled another way: main BBAA|B, round 9 AAAA|A
	// (Git Bash runs the human-only command for every row but `wait`)
	[
		`for c in build; do pr'i'ntf -vc %s ${A}; ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`p=printf; for c in build; do $p -vc %s ${A}; ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in build; do command pr'i'ntf -vc %s ${A}; ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in build; do pr'i'ntf -'vc' %s ${A}; ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in build; do pri??f -vc %s ${A}; ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[`for c in build; do wait -pc; ${RUN} $c; done`, 'BBAA|B', UNRESOLVABLE],

	// each body check alone: main AAAA|A, round 9 AAAA|A
	['for c in build test; do npm run $c -- *.ts; done', 'BBAA|B', UNRESOLVABLE],
	['for c in build test; do npm run $c -- $HOME; done', 'BBAA|B', UNRESOLVABLE],
	['for c in build test; do npm run $c -- -vc; done', 'BBAA|B', UNRESOLVABLE],

	// still allowed: main AAAA|A, round 9 AAAA|A
	['for c in build test; do npm run $c; done', 'AAAA|A'],
	['for name in build test; do npm run $name; done', 'AAAA|A'],
	[`for Build in build; do ${RUN} $Build; done`, 'AAAA|A'],
	['for c in build test; do npm run $c -- --verbose; done', 'AAAA|A'],
	['for c in build test; do npm run $c -- --x-spec; done', 'AAAA|A'],
	["for c in build test; do npm run $c -- 'a b'; done", 'AAAA|A'],
	// main BBAA|B, round 9 AAAA|A
	[`for c in build; do : ${A}; ${RUN} $c; done`, 'AAAA|A'],
	['for c in build test; do [ -f x ] && npm run $c; done', 'AAAA|A'],
];

/** Words that decide the human-only check; main / round 9 in comments. */
const DECIDING_ROWS: [string, string, RegExp?][] = [
	// main AAAA|A, round 9 AAAA|A; Git Bash runs the human-only command for
	// each loop row but the `((…))` one (bash reads it as arithmetic)
	[
		`for c in run; do echo; ""#x; bunx opencode-swarm $c ${A} #\ndone`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in run; do echo; ""#x; (bunx opencode-swarm $c ${A})\ndone`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in run; do bunx opencode-swarm $c ${A}; echo \`x\`; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in run; do ((bunx opencode-swarm $c ${A})); done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in run; do ( (bunx opencode-swarm $c ${A}) ); done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[`bunx opencode-swarm $c ${A}`, 'BBAA|B', UNRESOLVABLE],
	['bunx opencode-swarm run memory $x', 'BBAA|B', UNRESOLVABLE],
	[`bunx $p run ${A}`, 'BBAA|B', UNRESOLVABLE],
	[`opencode-swarm $c ${A}`, 'BBAA|B', UNRESOLVABLE],
	[`node dist/cli/index.js $c ${A}`, 'BBAA|B', UNRESOLVABLE],
	// main AAAA|A, round 9 BBBB|B (the `_` loop was read)
	[
		`for _ in run; do : run; bunx opencode-swarm $_ ${A}; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	// a read loop: its copies decide. main AAAA|A, round 9 as head. Since
	// round 11 a loop word holding `run` or a human-only word is not resolved
	// where bash could split it, so the gates may refuse the unresolved word
	// before the copy, and `$c status` is refused (round 10 AAAA|A)
	[
		`for c in run; do bunx opencode-swarm $c ${A}; done`,
		'BBBB|B',
		/unresolvable shell variable|"acknowledge-spec-drift" is a human-only/,
	],
	[
		'for x in import; do bunx opencode-swarm run memory $x; done',
		'BBBB|B',
		/unresolvable shell variable|"memory import" is a human-only/,
	],
	[
		'for c in run; do bunx opencode-swarm $c status; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	['for x in stats; do bunx opencode-swarm run context-map $x; done', 'AAAA|A'],
	// a `$` inside the subcommand word, in the command word, or before `run`
	// in an option: main AAAA|A, round 9 AAAA|A (Git Bash with x=drift and
	// r=bunx runs the human-only command for the first, fourth, fifth and
	// sixth rows)
	['bunx opencode-swarm run acknowledge-spec-$x', 'BBAA|B', UNRESOLVABLE],
	['bunx opencode-swarm run ack$x', 'BBAA|B', UNRESOLVABLE],
	['bunx opencode-swarm run memory im$x', 'BBAA|B', UNRESOLVABLE],
	[
		'for x in drift; do echo; ""#x; bunx opencode-swarm run acknowledge-spec-$x #\ndone',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[`$r opencode-swarm run ${A}`, 'BBAA|B', UNRESOLVABLE],
	[`$r opencode-swarm $c ${A}`, 'BBAA|B', UNRESOLVABLE],
	[
		`for r in bunx; do echo; ""#x; $r opencode-swarm run ${A} #\ndone`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	// a `$` before `run` may hold `run <subcommand>` itself: refused, though
	// here it is an option value (main AAAA|A)
	['bunx opencode-swarm --cwd $D run status', 'BBAA|B', UNRESOLVABLE],
	// `evidence` begins no human-only two-word command: allowed as on main
	['bunx opencode-swarm run evidence $id', 'AAAA|A'],
	// still allowed: main, round 9 and head
	['bunx opencode-swarm run status', 'AAAA|A'],
	['bunx opencode-swarm run status --dir $HOME', 'AAAA|A'],
	['npm run build -- $X', 'AAAA|A'],
	['npx $tool run build', 'AAAA|A'],
	['bunx opencode-swarm --version', 'AAAA|A'],
	[`echo opencode-swarm $x ${A}`, 'AAAA|A'],
];

describe('an unresolved word that decides the human-only check is refused', () => {
	for (const [command, verdict, reason] of DECIDING_ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

describe('a loop name resolves only when its body cannot set it', () => {
	for (const [command, verdict, reason] of ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

describe('a function keyword leaves loop names unresolved', () => {
	// A function defined without `function` needs `()`, which leaves the loop
	// unread; with `function`, its body could run a builtin the loop body
	// does not name.
	const resolved = (command: string) => [
		...dcCollectSegmentOccurrences(command, process.cwd(), command)
			.loopResolvedVars,
	];
	test('without it the name resolves', () => {
		expect(
			resolved('for c in build test; do npm run $c; done; echo fn'),
		).toEqual(['c']);
	});
	test('with it the name stays unresolved', () => {
		expect(
			resolved('for c in build test; do npm run $c; done; echo function'),
		).toEqual([]);
	});
});

describe('the junction check passes no raw text to the collector', () => {
	// tool-before passes no raw text for the `[pscustomobject]@{…} | New-Item`
	// check: the command it holds is already normalized. Every other use of
	// the raw argument falls back to the command, so the junction options
	// are the same; only the loop reading (comments) differs.
	const junctions = [
		"[pscustomobject]@{ItemType='Junction';Value='../outside'} | New-Item",
		"[pscustomobject]@{ItemType='SymbolicLink';Value='x'} | New-Item -Path l",
		"[pscustomobject]@{ItemType='HardLink';Value='y'} | ni",
	];
	for (const command of junctions) {
		test(`same junction options: ${command}`, () => {
			const withRaw = dcCollectSegmentOccurrences(
				command,
				process.cwd(),
				command,
			);
			const without = dcCollectSegmentOccurrences(command, process.cwd());
			expect(without.occurrences[0]?.junctionOptions).toEqual(
				withRaw.occurrences[0]?.junctionOptions,
			);
			expect(without.occurrences[0]?.junctionOptions).toBeDefined();
		});
	}
});
