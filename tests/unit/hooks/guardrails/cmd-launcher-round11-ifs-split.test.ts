/**
 * PR #4160 round 11 pins: a loop word bash splits at `IFS`.
 *
 * Bash splits an unquoted `$c` at the characters of `IFS`, so after `n=IF;
 * printf -v ${n}S x` (or an `IFS` an earlier shell call left) `for c in
 * acknowledge-spec-driftxz; do bunx opencode-swarm run $c; done` runs `run
 * acknowledge-spec-drift z`. Main allowed these rows: its runner check never
 * read a statement that starts with `do`.
 *
 * Loop-variable resolution was removed after PR #4160 merged (#4082
 * follow-up): the gate reads no `$NAME` as its loop word, so every row whose
 * subcommand is a loop variable is refused as unresolvable, quoted or not.
 * Rows that pinned an allow of a resolved loop now pin that refusal.
 *
 * The rows whose pieces build the runner head itself (`for c in
 * bunxyopencode-swarmyrun; do $c acknowledge-spec-drift; done`) are refused
 * by a rule that reads no loop: a `$` command word, or a `$` package word
 * after a runner, in a command that holds `opencode-swarm` or `cli/index`,
 * `run` and the name of a human-only command anywhere, inside longer words
 * included (swarmHumanOnlyReachable in tool-before.ts).
 *
 * Explain must give the gate's unresolvable-runner verdict (#4220: red at
 * base, green after the fix), so those rows are BBBB|B too.
 *
 * Each row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { HUMAN_ONLY_SWARM_COMMANDS } from '../../../../src/commands/tool-policy';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-r11-');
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

/** [command, cells, reason]; main and round 10 (beed199ed) in comments. */
const ROWS: [string, string, RegExp?][] = [
	// a computed IFS name: main AAAA|A, round 10 AAAA|A (Git Bash runs `bunx
	// opencode-swarm run acknowledge-spec-drift z` / `run memory import`)
	[
		`n=IF; printf -v \${n}S x; for c in ${A}xz; do ${RUN} $c; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		`n=IF; export \${n}S=x; for c in ${A}xz; do ${RUN} $c; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		`n=IF; read \${n}S < f; for c in ${A}xz; do ${RUN} $c; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		'n=IF; printf -v ${n}S x; for c in memoryximport; do bunx opencode-swarm run $c; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	// IFS left by an earlier call, nothing here sets it: main AAAA|A, round
	// 10 AAAA|A (Git Bash with IFS=x / IFS=y set first runs the human-only
	// command for each)
	[`for c in ${A}xz; do ${RUN} $c; done`, 'BBBB|B', UNRESOLVABLE],
	[`for c in ${A}xz; do ${RUN} \${c}; done`, 'BBBB|B', UNRESOLVABLE],
	[
		'for c in memoryximport; do bunx opencode-swarm run $c; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		'for x in importxz; do bunx opencode-swarm run memory $x; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	// the pieces build the runner head
	[
		`for c in bunxyopencode-swarmyrun; do $c ${A}; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		`for c in bunxyopencode-swarmyrunyacknowledge-spec-drift; do $c; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		`for c in opencode-swarmyrun; do bunx $c ${A}; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[`for c in qcli/index.js; do node $c run ${A}; done`, 'BBBB|B', UNRESOLVABLE],
	// a wrapper the probe does not peel: `nicex` splits to `nice`
	[
		'for c in nicex; do $c bunx opencode-swarm run reset; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		'for c in timeoutx5; do $c bunx opencode-swarm run reset; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	// a loop word that globs: main AAAA|A, round 10 BBAA|B (the list must be
	// plain literal words; Git Bash with a file `acknowledge-spec-drift` in
	// the directory runs the human-only command)
	[
		`for c in acknowledge-spec-drif?; do ${RUN} $c; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		`for c in acknowledge-spec-drif*; do ${RUN} $c; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		`for c in acknowledge-spec-dri[f]t; do ${RUN} $c; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	// a literal IFS or a computed `declare`: round 10 already BBAA|B (main AAAA|A)
	[`IFS=x; for c in ${A}xz; do ${RUN} $c; done`, 'BBBB|B', UNRESOLVABLE],
	[
		`n=IF; declare \${n}S=x; for c in ${A}xz; do ${RUN} $c; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	// a computed name leaves the loop unread whatever the quoting, as a
	// literal `IFS=x;` does (round 10 AAAA|A)
	[
		`n=IF; printf -v \${n}S x; for c in ${A}xz; do ${RUN} "$c"; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
	// over-refusal: `preview` holds `review` (main and round 10 AAAA|A)
	['for c in build preview; do npm run $c; done', 'BBBB|B', UNRESOLVABLE],

	// a quoted loop variable before `run` is not rewritten in the reading
	// that keeps quotes, so the gates refuse it as unresolved (round 10
	// BBAA|B too; bash runs `bunx opencode-swarm run status`)
	[
		'for c in bunx; do "$c" opencode-swarm run status; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	// a loop variable in the subcommand is never resolved, quoted or not
	// (round 11 allowed these four: AAAA|A)
	[`for c in ${A}xz; do ${RUN} "$c"; done`, 'BBBB|B', UNRESOLVABLE],
	[`for c in ${A}xz; do ${RUN} "\${c}"; done`, 'BBBB|B', UNRESOLVABLE],
	[
		'for c in build; do bunx opencode-swarm run "$c"; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	['for c in build test; do npm run $c; done', 'BBBB|B', UNRESOLVABLE],
	[
		'for c in acknowledgment status; do bunx opencode-swarm run $c; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		'for c in rest; do bunx opencode-swarm run $c; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		'for c in build; do echo; bunx opencode-swarm run $c; done',
		'BBBB|B',
		UNRESOLVABLE,
	],
	// still allowed: the variable decides no word the check reads
	[
		'for c in build lint typecheck; do bunx opencode-swarm run status --x $c; done',
		'AAAA|A',
	],
	['for c in build test; do echo $c; done', 'AAAA|A'],
	['for c in nodes; do echo $c; done', 'AAAA|A'],
	// a command word from a loop whose words name no runner or CLI
	[`for c in build; do $c ${A}; done`, 'AAAA|A'],
];

describe('a loop word resolves only where splitting it is harmless', () => {
	for (const [command, verdict, reason] of ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

describe('the words a loop word may not hold come from the human-only set', () => {
	// Every human-only command, and each word of a two-word one, inside a
	// longer loop word: the gate refuses (its copy is not human-only).
	for (const entry of HUMAN_ONLY_SWARM_COMMANDS) {
		const [first, second] = entry.split(' ') as [string, string?];
		const command =
			second === undefined
				? `for c in q${first}xz; do ${RUN} $c; done`
				: `for c in q${second}xz; do ${RUN} ${first} $c; done`;
		test(`refused: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect ?? '').toMatch(UNRESOLVABLE);
		});
	}
});

/**
 * The variable command-word rule reads no loop, so it needs the command to
 * hold the CLI, `run` and a human-only command name before it refuses
 * (#4082 follow-up). 4263dfb6a refused any command that named the CLI.
 */
const COMMAND_WORD_ROWS: [string, string, RegExp?][] = [
	// no `run` and no human-only name: 4263dfb6a BBAA|B, main AAAA|A
	['cd opencode-swarm && $EDITOR notes.md', 'AAAA|A'],
	// with IFS=y this runs `bunx opencode-swarm run status`, not human-only
	['for c in bunxyopencode-swarmyrun; do $c status; done', 'AAAA|A'],
	// an over-block: the words sit inside `opencode-swarm-runner` and
	// `review-notes.md` (main AAAA|A)
	[
		'cd opencode-swarm-runner && $EDITOR review-notes.md',
		'BBBB|B',
		UNRESOLVABLE,
	],
	[
		`for c in bunxyopencode-swarmyrun; do $c ${A}; done`,
		'BBBB|B',
		UNRESOLVABLE,
	],
];

describe('a variable command word is refused only where it can reach a human-only call', () => {
	for (const [command, verdict, reason] of COMMAND_WORD_ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});
