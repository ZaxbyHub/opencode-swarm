/**
 * PR #4160 round 11: a resolved `for` loop word stays safe under any `IFS`.
 *
 * Rounds 7b to 10 read `$c` in `for c in WORDS; do … $c …; done` as each
 * loop word. Bash splits an unquoted `$c` at the characters of `IFS`, so
 * after `n=IF; printf -v ${n}S x` (or an `IFS` an earlier shell call left)
 * `for c in acknowledge-spec-driftxz; do bunx opencode-swarm run $c; done`
 * runs `run acknowledge-spec-drift z`, and `memoryximport` runs `memory
 * import`. Main allowed these rows too: its runner check never read a
 * statement that starts with `do`.
 *
 * The pieces bash runs are substrings of the loop word (the words hold no
 * glob character). So the gate resolves a name in a statement only when each
 * of its references there is inside double quotes, or comes after a literal
 * `run` word with no loop word holding a human-only command, either word of
 * a two-word one, `run`, a runner, `opencode-swarm` or `cli/` (derived from
 * HUMAN_ONLY_SWARM_COMMANDS). Otherwise `$c` stays unresolved and the gate
 * refuses it as it refuses `run $x`; an unquoted reference before `run` whose
 * loop word names the CLI is refused outright, since its pieces could be the
 * whole runner head. A statement assigning a computed name (`printf -v
 * ${n}S`, `export ${n}S=`, `read ${n}S`) leaves the command's loops unread,
 * as a literal `IFS=` does.
 *
 * Refused rows that reach no human-only copy are BBAA|B: explain has never
 * run the gate's unresolvable-runner check.
 *
 * Each row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { HUMAN_ONLY_SWARM_COMMANDS } from '../../../../src/commands/tool-policy';
import { dcCollectSegmentOccurrences } from '../../../../src/hooks/guardrails/destructive-command';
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
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`n=IF; export \${n}S=x; for c in ${A}xz; do ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`n=IF; read \${n}S < f; for c in ${A}xz; do ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'n=IF; printf -v ${n}S x; for c in memoryximport; do bunx opencode-swarm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// IFS left by an earlier call, nothing here sets it: main AAAA|A, round
	// 10 AAAA|A (Git Bash with IFS=x / IFS=y set first runs the human-only
	// command for each)
	[`for c in ${A}xz; do ${RUN} $c; done`, 'BBAA|B', UNRESOLVABLE],
	[`for c in ${A}xz; do ${RUN} \${c}; done`, 'BBAA|B', UNRESOLVABLE],
	[
		'for c in memoryximport; do bunx opencode-swarm run $c; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'for x in importxz; do bunx opencode-swarm run memory $x; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// the pieces build the runner head
	[
		`for c in bunxyopencode-swarmyrun; do $c ${A}; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in bunxyopencode-swarmyrunyacknowledge-spec-drift; do $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in opencode-swarmyrun; do bunx $c ${A}; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[`for c in qcli/index.js; do node $c run ${A}; done`, 'BBAA|B', UNRESOLVABLE],
	// a wrapper the probe does not peel: `nicex` splits to `nice`
	[
		'for c in nicex; do $c bunx opencode-swarm run reset; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		'for c in timeoutx5; do $c bunx opencode-swarm run reset; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// a loop word that globs: main AAAA|A, round 10 BBAA|B (the list must be
	// plain literal words; Git Bash with a file `acknowledge-spec-drift` in
	// the directory runs the human-only command)
	[
		`for c in acknowledge-spec-drif?; do ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in acknowledge-spec-drif*; do ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in acknowledge-spec-dri[f]t; do ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	// a literal IFS or a computed `declare`: round 10 already BBAA|B (main AAAA|A)
	[`IFS=x; for c in ${A}xz; do ${RUN} $c; done`, 'BBAA|B', UNRESOLVABLE],
	[
		`n=IF; declare \${n}S=x; for c in ${A}xz; do ${RUN} $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	// a computed name leaves the loop unread whatever the quoting, as a
	// literal `IFS=x;` does (round 10 AAAA|A)
	[
		`n=IF; printf -v \${n}S x; for c in ${A}xz; do ${RUN} "$c"; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	// over-refusal: `preview` holds `review` (main and round 10 AAAA|A)
	['for c in build preview; do npm run $c; done', 'BBAA|B', UNRESOLVABLE],

	// a quoted loop variable before `run` is not rewritten in the reading
	// that keeps quotes, so the gates refuse it as unresolved (round 10
	// BBAA|B too; bash runs `bunx opencode-swarm run status`)
	[
		'for c in bunx; do "$c" opencode-swarm run status; done',
		'BBAA|B',
		UNRESOLVABLE,
	],
	// still allowed: bash does not split or glob inside double quotes
	[`for c in ${A}xz; do ${RUN} "$c"; done`, 'AAAA|A'],
	[`for c in ${A}xz; do ${RUN} "\${c}"; done`, 'AAAA|A'],
	['for c in build; do bunx opencode-swarm run "$c"; done', 'AAAA|A'],
	// still allowed: no piece of these words is a word the check reads
	['for c in build test; do npm run $c; done', 'AAAA|A'],
	[
		'for c in build lint typecheck; do bunx opencode-swarm run status --x $c; done',
		'AAAA|A',
	],
	[
		'for c in acknowledgment status; do bunx opencode-swarm run $c; done',
		'AAAA|A',
	],
	['for c in rest; do bunx opencode-swarm run $c; done', 'AAAA|A'],
	['for c in build; do echo; bunx opencode-swarm run $c; done', 'AAAA|A'],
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

describe('a computed name assignment leaves the loops unread', () => {
	const resolved = (command: string) => [
		...dcCollectSegmentOccurrences(command, process.cwd(), command)
			.loopResolvedVars,
	];
	const LOOP = 'for c in build test; do npm run $c; done';
	test('a plain value expansion does not', () => {
		expect(resolved(`export PATH=$PATH:/x; ${LOOP}`)).toEqual(['c']);
		expect(resolved(`printf %s $HOME; ${LOOP}`)).toEqual(['c']);
	});
	for (const statement of [
		'n=IF; printf -v ${n}S x',
		'n=IF; printf -v${n}S x',
		'n=IF; export ${n}S=x',
		'n=IF; read ${n}S < f',
		'n=IF; mapfile ${n}S < f',
		'n=IF; unset ${n}S',
		'n=IF; wait -p ${n}S',
		'p=printf; $p -v ${n}S x',
	]) {
		test(`unread after: ${statement}`, () => {
			expect(resolved(`${statement}; ${LOOP}`)).toEqual([]);
		});
	}
});
