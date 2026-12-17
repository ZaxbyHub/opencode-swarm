/**
 * #4082 follow-up: a bash redirection between the words of a human-only
 * swarm CLI call no longer hides the subcommand.
 *
 * The human-only check reads the words after `run` with patterns that stop
 * at `&`, `|` and `;`, and takes the first word after `run` as the
 * subcommand. Main allowed `bunx opencode-swarm run 2>&1
 * acknowledge-spec-drift` (the subcommand read as `2`) and `bunx
 * opencode-swarm run >/dev/null acknowledge-spec-drift` (no subcommand), and
 * bash runs the human-only command for both. The check now also reads each
 * probe with its bash redirections and their target words removed
 * (stripBashRedirects), and the segment splitter no longer splits at the `&`
 * of a `<&` handle redirect (`0<&-`).
 *
 * Each gate row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host,
 * with the cells at main (160dc2b77) in comments.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { stripBashRedirects } from '../../../../src/hooks/guardrails/shell-redirect-strip';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';
import {
	LINEAR_RATIO_LIMIT,
	measureLinearRatio,
} from '../../../helpers/linear-time-ratio';

const matrix = createDestructiveGateMatrix('human-only-redirect-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const HUMAN_ONLY = /is a human-only swarm command/;
const UNRESOLVABLE = /unresolvable shell variable/;

/** `AAAA|A`: architect, coder, explain, explain --scope src | cmd.exe shell. */
async function expectCells(
	command: string,
	verdict: string,
	reason?: RegExp,
): Promise<void> {
	const row = await matrix.run(command);
	const shell = await gateOnCmdHost(matrix.workspace, command);
	const gate = (m: string | null) => (m === null ? 'A' : 'B');
	const explain = (d: string) => (d === 'block' ? 'B' : 'A');
	const got = `${gate(row.architect)}${gate(row.coder)}${explain(row.explain.decision)}${explain(row.explainScoped.decision)}|${gate(shell)}`;
	expect({ command, verdict: got }).toEqual({ command, verdict });
	if (reason) {
		for (const message of [row.architect, row.coder, shell]) {
			if (message !== null) expect(message).toMatch(reason);
		}
	}
}

/** Words of a text, blanks collapsed. */
const words = (text: string) => text.trim().split(/\s+/);

describe('stripBashRedirects', () => {
	const CASES: [string, string[]][] = [
		['a 2>&1 b', ['a', 'b']],
		['a >/dev/null b', ['a', 'b']],
		['a 2> /dev/null b', ['a', 'b']],
		['a &>/dev/null b', ['a', 'b']],
		['a &>> log b', ['a', 'b']],
		['a >&2 b', ['a', 'b']],
		['a 0<&- b', ['a', 'b']],
		['a 2>&- b', ['a', 'b']],
		['a <in.txt b', ['a', 'b']],
		['a 2>>err.log b', ['a', 'b']],
		['a >|out b', ['a', 'b']],
		['a <>rw b', ['a', 'b']],
		["a <<<'x y' b", ['a', 'b']],
		['a <<EOF b', ['a', 'b']],
		["a <<-'EOF' b", ['a', 'b']],
		['2>&1 a b', ['a', 'b']],
		['a >"o u t" b', ['a', 'b']],
		// a handle number counts only at the start of a word: `a2` stays
		['a2>f b', ['a2', 'b']],
		// quoted and escaped operators are text
		['a "2>&1" b', ['a', '"2>&1"', 'b']],
		["a '>x' b", ['a', "'>x'", 'b']],
		['a \\>x b', ['a', '\\>x', 'b']],
		// a named handle counts like a number; `a{x}` is a word
		['a {fd}>f b', ['a', 'b']],
		['a {fd}<&- b', ['a', 'b']],
		['{x}>&2 a b', ['a', 'b']],
		['a {fd} b', ['a', '{fd}', 'b']],
		['a{x}>f b', ['a{x}', 'b']],
		// a process substitution that a redirection reads goes with it
		['a > >(cat) b', ['a', 'b']],
		["a > >(echo ')'; (x)) b", ['a', 'b']],
		// ANSI-C quoting: an escaped quote does not end the span, so the `>`
		// inside it is text
		["a $'it\\'s>' b", ['a', "$'it\\'s>'", 'b']],
		["a $'x' 2>&1 b", ['a', "$'x'", 'b']],
		// `$$` is the process id: the quote after it is a plain single quote,
		// so `'x\'` closes there and the redirect after it is stripped; after
		// an odd `$` run the span is ANSI-C and runs to the text's end
		["a $$'x\\' 2>&1 b", ['a', "$$'x\\'", 'b']],
		["a $$$'x\\' 2>&1 b", ['a', "$$$'x\\'", '2>&1', 'b']],
		// process substitutions and command separators stay
		['a >(cat) b', ['a', '>(cat)', 'b']],
		['a <(ls) b', ['a', '<(ls)', 'b']],
		['a && b', ['a', '&&', 'b']],
		['a & b', ['a', '&', 'b']],
		['a | b', ['a', '|', 'b']],
	];
	for (const [input, expected] of CASES) {
		test(JSON.stringify(input), () => {
			expect(words(stripBashRedirects(input))).toEqual(expected);
		});
	}

	test('a text with no redirection is returned unchanged', () => {
		const text = 'bunx opencode-swarm run "status" --x \'a b\' $y';
		expect(stripBashRedirects(text)).toBe(text);
	});

	test('takes time linear in the length of the text', async () => {
		const shapes = [
			(n: number) => '2>&1 '.repeat(n),
			(n: number) => '>'.repeat(n),
			(n: number) => `a ${'"x'.repeat(n)}`,
			(n: number) => `<<<${"'".repeat(n)}`,
			(n: number) => '1'.repeat(n),
		];
		for (const shape of shapes) {
			const { ratio } = await measureLinearRatio(
				(n) => stripBashRedirects(shape(n)),
				{ start: 2_000, max: 512_000 },
			);
			expect(ratio).toBeLessThan(LINEAR_RATIO_LIMIT);
		}
	}, 240_000);
});

const A = 'acknowledge-spec-drift';
const RUN = 'bunx opencode-swarm run';

/** [command, cells, reason]; main cells in comments. */
const REFUSED_ROWS: [string, string, RegExp][] = [
	// main AAAA|A for each row below unless noted
	[`${RUN} 2>&1 ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} >/dev/null ${A}`, 'BBAA|B', HUMAN_ONLY],
	[
		`sh -c "SWARM_ALLOW_HUMAN_ONLY_CLI=1 ${RUN} 2>&1 ${A}"`,
		'BBAA|B',
		HUMAN_ONLY,
	],
	[`for c in x; do ${RUN} 2>&1 ${A}; done`, 'BBAA|B', HUMAN_ONLY],
	// a redirection between the runner and the CLI, and before `run`
	[`bunx 2>&1 opencode-swarm run ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`bunx opencode-swarm 2>&1 run ${A}`, 'BBAA|B', HUMAN_ONLY],
	// the operators, spaced and glued
	[`${RUN} 2> /dev/null ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} &>/dev/null ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} >&2 ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} 0<&- ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} 0<&3 ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} <in.txt ${A}`, 'BBAA|B', HUMAN_ONLY],
	// main ABBB|A (the coder and explain cells refused the write to `log`)
	[`${RUN} &>>log ${A}`, 'BBBB|B', HUMAN_ONLY],
	[`${RUN} 2>>err.log ${A}`, 'BBBB|B', HUMAN_ONLY],
	[`${RUN} >|out ${A}`, 'BBBB|B', HUMAN_ONLY],
	// main BBBB|B (explain read the here-string already)
	[`${RUN} <<<x ${A}`, 'BBBB|B', HUMAN_ONLY],
	// main AABA|A
	[`${RUN} <<EOF ${A}\nEOF`, 'BBBA|B', HUMAN_ONLY],
	// two-word human-only commands and the other CLI spellings
	[`${RUN} memory 2>&1 import`, 'BBAA|B', HUMAN_ONLY],
	[
		'npx opencode-swarm run 2>&1 knowledge hive-quarantine',
		'BBAA|B',
		HUMAN_ONLY,
	],
	[`node dist/cli/index.js run 2>&1 ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`opencode-swarm run 2>&1 ${A}`, 'BBAA|B', HUMAN_ONLY],
	// a variable subcommand behind a redirection
	[`${RUN} 2>&1 $x`, 'BBAA|B', UNRESOLVABLE],
	// a named handle and a process-substitution target (main AAAA|A)
	[`${RUN} {fd}>/dev/null ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} {fd}<&- ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} > >(cat) ${A}`, 'BBAA|B', HUMAN_ONLY],
	// a process substitution whose body holds `;`, `|`, `&&`, a line end or
	// another substitution: the segment split cut inside it before the strip
	// ran (main AAAA|A; 0f040658d AAAA|B)
	[`${RUN} < <(true;true) ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} > >(true;true) ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} 2> >(true;true) ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} > >(cat | cat) ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} > >(cat\ncat) ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} > >(true && true) ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} < <(cat <(true;true)) ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`for c in x; do ${RUN} < <(true;true) ${A}; done`, 'BBAA|B', HUMAN_ONLY],
	[`sh -c "${RUN} < <(true;true) ${A}"`, 'BBAA|B', HUMAN_ONLY],
	[`bash -c '${RUN} > >(true;true) ${A}'`, 'BBAA|B', HUMAN_ONLY],
	// main AABB|B (the cmd.exe host cell refuses first, on the unread
	// `if` head, so the reason is not pinned). Both live gates refuse on
	// every platform; explain reads the `if` head as cmd.exe text only on
	// a win32 host (refused there), so its cells are AA elsewhere, the
	// same split as the other compound rows above.
	[
		`if true; then ${RUN} > >(true;true) ${A}; fi`,
		process.platform === 'win32' ? 'BBBB|B' : 'BBAA|B',
		/human-only swarm command|8 places/,
	],
	// a human-only call inside the body (main BBBB|B)
	[`${RUN} status > >(true; ${RUN} ${A})`, 'BBBB|B', HUMAN_ONLY],
	[`${RUN} status > >(true | ${RUN} ${A})`, 'BBBB|B', HUMAN_ONLY],
	// the substitution body is read as its own command (main BBBB|B)
	[`${RUN} status > >(${RUN} ${A})`, 'BBBB|B', HUMAN_ONLY],
	// a leading redirection: main BBBB|B
	[`2>&1 ${RUN} ${A}`, 'BBBB|B', HUMAN_ONLY],
	[`>/dev/null ${RUN} ${A}`, 'BBBB|B', HUMAN_ONLY],
];

describe('a redirection does not hide a human-only subcommand', () => {
	for (const [command, verdict, reason] of REFUSED_ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

/** Controls: the same cells as main. */
const CONTROL_ROWS: [string, string][] = [
	[`${RUN} status 2>&1`, 'AAAA|A'],
	[`${RUN} "2>&1" status`, 'AAAA|A'],
	[`${RUN} status {fd}>&2`, 'AAAA|A'],
	[`${RUN} status > >(cat)`, 'AAAA|A'],
	[`${RUN} status < <(true;true)`, 'AAAA|A'],
	[`${RUN} status $$'it' 2>&1`, 'AAAA|A'],
	// the coder and explain cells refuse the write outside the `src/` scope
	['npm run build 2>&1 | tee log', 'ABBB|A'],
	['echo hi > out.txt', 'ABBB|A'],
	[`${RUN} status > ${A}.txt`, 'ABBB|A'],
	[`echo 'run 2>&1 ${A}' > notes.txt`, 'ABBB|A'],
];

describe('commands without a hidden human-only subcommand keep their cells', () => {
	for (const [command, verdict] of CONTROL_ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict);
		});
	}
});
