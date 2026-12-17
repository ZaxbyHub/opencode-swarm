/**
 * Stage B pins for the #4082 follow-up (redirect strip before the human-only
 * swarm CLI check). Each row names the four bash-tool cells (architect gate,
 * coder gate, explain, explain --scope src) and the `shell` tool gate on a
 * cmd.exe host, as in human-only-redirect-strip.test.ts. Cells at main
 * (160dc2b77) are in the comments where main differs.
 *
 * What each group fails under (a mutant of the production code):
 * - quoted launcher rows: a strip that reads only the top-level probe;
 * - body rows: dropping `then`, `{`, `!`, `while` from dcBashPrefixPeel;
 * - reach rows: swarmHumanOnlyReachable without its `cli/index` arm.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('human-only-redirect-pins-');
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

const A = 'acknowledge-spec-drift';
const RUN = 'bunx opencode-swarm run';

/** [command, cells, reason]; every row is AAAA|A at main unless noted. */
const REFUSED_ROWS: [string, string, RegExp][] = [
	// a redirection inside a shell launcher's quoted payload
	[`bash -c '${RUN} 2>&1 ${A}'`, 'BBAA|B', HUMAN_ONLY],
	[`sh -c "${RUN} 2>&1 ${A}"`, 'BBAA|B', HUMAN_ONLY],
	[`bash -c "${RUN} >/dev/null ${A}"`, 'BBAA|B', HUMAN_ONLY],
	// a two-word human-only command with the redirection before both words
	[`${RUN} 2>&1 memory import`, 'BBAA|B', HUMAN_ONLY],
	[`${RUN} 2>&1 knowledge hive-quarantine`, 'BBAA|B', HUMAN_ONLY],
	// a handle other than 2
	[`${RUN} 1>&2 ${A}`, 'BBAA|B', HUMAN_ONLY],
	// tab-separated words and redirections (main refused these as "unsafe
	// text"; the reason is now the human-only command itself)
	[
		`bunx\topencode-swarm\trun\t2>&1\t${A}`,
		'BBBB|B',
		HUMAN_ONLY,
	],
	[`${RUN}\t>/dev/null\t${A}`, 'BBBB|B', HUMAN_ONLY],
	// the redirected call is the body of a compound command
	[`if true; then ${RUN} 2>&1 ${A}; fi`, 'BBAA|B', HUMAN_ONLY],
	[`{ ${RUN} 2>&1 ${A}; }`, 'BBAA|B', HUMAN_ONLY],
	[`! ${RUN} 2>&1 ${A}`, 'BBAA|B', HUMAN_ONLY],
	[`while ${RUN} 2>&1 ${A}; do :; done`, 'BBAA|B', HUMAN_ONLY],
	[`for c in x; do ${RUN} 2>&1 ${A}; done`, 'BBAA|B', HUMAN_ONLY],
	// The strip reads `$'it\'s>'` (bash: one ANSI-C word) as a word, a `>` and
	// an unterminated quote, and drops the rest of the text, the CLI call
	// with it. The text as written must still reach the human-only check:
	// without it only the write detector's parse-failure refusal is left,
	// the same cells with the wrong reason.
	[`FOO=$'it\\'s>' ${RUN} ${A}`, 'BBBB|B', HUMAN_ONLY],
	[`echo ok >/dev/null; FOO=$'it\\'s>' ${RUN} ${A}`, 'BBBB|B', HUMAN_ONLY],
	[`FOO=$'it\\'s>' env ${RUN} ${A}`, 'BBBB|B', HUMAN_ONLY],
	// the CLI named by its dist path
	[`node dist/cli/index.js run >/dev/null ${A}`, 'BBAA|B', HUMAN_ONLY],
	// a variable word behind a redirection
	[`$r opencode-swarm run 2>&1 ${A}`, 'BBAA|B', UNRESOLVABLE],
	[`bunx $p run 2>&1 ${A}`, 'BBAA|B', UNRESOLVABLE],
	[`sh -c "${RUN} 2>&1 $x"`, 'BBAA|B', UNRESOLVABLE],
	// a `$` command word that IFS can split into the CLI call: the CLI is
	// named only by its dist path, with no `opencode-swarm` in the command
	[
		`for c in nodeydist/cli/index.jsyrunyacknowledge-spec-drift; do $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
	[
		`for c in nodeycli/index.jsyrunyacknowledge-spec-drift; do $c; done`,
		'BBAA|B',
		UNRESOLVABLE,
	],
];

describe('a redirection in these shapes does not hide a human-only call', () => {
	for (const [command, verdict, reason] of REFUSED_ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

/** Controls: allowed at main and at head. */
const CONTROL_ROWS: [string, string][] = [
	// `run` has no `--cwd` option: the CLI reads `--cwd` as the command name
	[`${RUN} --cwd /x 2>&1 ${A}`, 'AAAA|A'],
	[`${RUN} --cwd /x ${A}`, 'AAAA|A'],
	[`${RUN} 2>&1 status`, 'AAAA|A'],
	[`${RUN} 2>&1 memory status`, 'AAAA|A'],
	// a `$` command word is refused only when the command can reach a
	// human-only call: the command holds the CLI, `run` and a human-only name
	[`for c in bunxyopencode-swarmyrunystatus; do $c; done`, 'AAAA|A'],
	[`for c in nodeydist/cli/index.jsyrunystatus; do $c; done`, 'AAAA|A'],
	[`for c in bunxyopencode-swarm; do $c run status; done`, 'AAAA|A'],
	[
		`for c in bunxyopencode-swarmyknowledgeyhive-quarantine; do $c; done`,
		'AAAA|A',
	],
	['echo opencode-swarm; $c', 'AAAA|A'],
];

describe('commands that cannot reach a human-only call keep their cells', () => {
	for (const [command, verdict] of CONTROL_ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict);
		});
	}
});

/**
 * The package word of a runner (the first word after `bunx`/`npx` that is
 * not an option) is a `$` here: bash can expand it to `opencode-swarm run
 * acknowledge-spec-drift` held in an earlier shell call's variable. Refused
 * only when the command names the CLI, `run` and a human-only command
 * (swarmHumanOnlyReachable); fails under dropping that `$` arm
 * (T6f) or the option skip (T6h).
 */
const PACKAGE_WORD_ROWS: [string, string][] = [
	[`echo opencode-swarm run ${A}; bunx $p`, 'BBAA|B'],
	[`echo opencode-swarm run ${A}; bunx -y $p`, 'BBAA|B'],
	[`echo opencode-swarm run ${A}; bunx --bun $p`, 'BBAA|B'],
	[`echo opencode-swarm run ${A}; npx -y $p`, 'BBAA|B'],
	['echo hi; bunx $p', 'AAAA|A'],
	['echo hi; bunx -y $p', 'AAAA|A'],
	['echo opencode-swarm run status; bunx -y $p', 'AAAA|A'],
	[`echo opencode-swarm ${A}; bunx -y $p`, 'AAAA|A'],
];

describe('a `$` package word is refused only where a human-only call is reachable', () => {
	for (const [command, verdict] of PACKAGE_WORD_ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(
				command,
				verdict,
				verdict === 'AAAA|A' ? undefined : UNRESOLVABLE,
			);
		});
	}
});

/**
 * A heredoc body is data. At main the escaped backticks of a commit message
 * made the substitution scanner refuse the command as an un-analysable
 * "nested substitution" (BBBB|B). The scanner now skips the body of a
 * heredoc, so the same command is allowed (AABA|A), while a command that
 * follows the heredoc terminator inside the substitution is still read.
 */
describe('a heredoc body inside a command substitution', () => {
	const message = (open: string, body: string, tail = '') =>
		`git commit -m "$(cat <<${open}\n${body}\nEOF\n${tail})"`;

	for (const open of ["'EOF'", 'EOF']) {
		test(`allowed with escaped backticks (${open}): AABA|A`, async () => {
			await expectCells(message(open, 'fix \\`x\\` thing'), 'AABA|A');
		});
	}

	test('a command after the terminator is still refused', async () => {
		await expectCells(
			message("'EOF'", 'fix \\`x\\` thing', 'rm -rf ../outside-x\n'),
			'BBBB|B',
		);
	});

	test('a terminator-only body does not hide a following command', async () => {
		const command = `git commit -m "$(cat <<'EOF'\nEOF\nrm -rf ../outside-x\n)"`;
		await expectCells(command, 'BBBB|B');
	});
});
