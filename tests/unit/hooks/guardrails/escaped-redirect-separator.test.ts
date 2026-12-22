/**
 * #4082 follow-up, Stage B: an escaped `<` or `>` is a literal argument,
 * not a redirection operator, so the `&` or `|` after it still ends the
 * command.
 *
 * - bash: `echo \<& echo HIT` runs `echo '<'` in the background and then
 *   `echo HIT` (checked with Git Bash). A `&` after `<` was kept in its
 *   segment for `0<&-` (the redirect fix of this branch), which hid
 *   `echo \<& rm -rf ../x` (main refused it). `\>&` and `\>|` were already
 *   allowed by the architect gate at main. `\\<&0` is an escaped backslash
 *   and then a real `<&0` redirect, so its `&` is no operator.
 * - cmd.exe: `^` escapes the next character, so `echo ^>& echo HIT` and
 *   `echo ^<& echo HIT` print `>` or `<` and run `echo HIT` (checked on
 *   cmd.exe); `echo a ^^>&2 x` is a literal `^` and a `>&2` redirect. Both
 *   cmd.exe splitters read a `&` after `^>` as a handle redirect, so
 *   `cmd //c 'echo ^>& rd /s /q ..\x'` was allowed at main.
 *
 * Each gate row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host,
 * with the cells at main (160dc2b77) in comments.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { dcSplitSegments } from '../../../../src/hooks/guardrails/destructive-command';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('escaped-redirect-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const RM = /Recursive delete target/;
const LINK = /Junction\/symlink creation/;
const HUMAN_ONLY = /is a human-only swarm command/;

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

describe('dcSplitSegments ends a command at the & or | after an escaped < or >', () => {
	const CASES: [string, string[]][] = [
		['echo \\<& rm -rf ../x', ['echo \\<', 'rm -rf ../x']],
		['echo \\<&rm -rf ../x', ['echo \\<', 'rm -rf ../x']],
		['echo \\>& rm -rf ../x', ['echo \\>', 'rm -rf ../x']],
		['echo \\>| rm -rf ../x', ['echo \\>', 'rm -rf ../x']],
		// an escaped backslash, then a real redirect: one command
		['echo \\\\<&0 rm -rf ../x', ['echo \\\\<&0 rm -rf ../x']],
		['echo \\\\>| out', ['echo \\\\>| out']],
		// unescaped handle redirects stay in their command
		['cmd 0<&- x', ['cmd 0<&- x']],
		['cmd 2>&1 x', ['cmd 2>&1 x']],
		['cmd >| out', ['cmd >| out']],
		['cmd &> out', ['cmd &> out']],
	];
	for (const [command, expected] of CASES) {
		test(JSON.stringify(command), () => {
			expect(dcSplitSegments(command)).toEqual(expected);
		});
	}
});

/** [command, cells, reason]; main cells in comments. */
const ROWS: [string, string, RegExp?][] = [
	// main BBBB|B; 1c928f795 AAAA|A (the `0<&-` split change)
	['echo \\<& rm -rf ../outside-x', 'BBBB|B', RM],
	['echo \\<&rm -rf ../outside-x', 'BBBB|B', RM],
	['echo \\<& rm -rf ~', 'BBBB|B', RM],
	['true \\<&rm -rf ~', 'BBBB|B', RM],
	[
		'echo \\<& bunx opencode-swarm run acknowledge-spec-drift',
		'BBBB|B',
		HUMAN_ONLY,
	],
	// main AABB|B
	['echo \\>& rm -rf ../outside-x', 'BBBB|B', RM],
	['echo \\>&rm -rf ../outside-x', 'BBBB|B', RM],
	[
		'echo \\>& bunx opencode-swarm run acknowledge-spec-drift',
		'BBBB|B',
		HUMAN_ONLY,
	],
	['echo \\>| rm -rf ../outside-x', 'BBBB|B', RM],
	[
		'echo \\>| bunx opencode-swarm run acknowledge-spec-drift',
		'BBBB|B',
		HUMAN_ONLY,
	],
	// an escaped backslash and a real redirect: echo prints the words
	// (main AAAA|A)
	['echo \\\\<&0 rm -rf ../outside-x', 'AAAA|A'],
	['echo \\\\<&0 bunx opencode-swarm run acknowledge-spec-drift', 'AAAA|A'],
	['echo \\< x', 'AAAA|A'],
	// cmd.exe: main AAAA|A
	["cmd //c 'echo ^>& rd /s /q ..\\outside-x'", 'BBBB|B', RM],
	["cmd //c 'echo ^>&rd /s /q ..\\outside-x'", 'BBBB|B', RM],
	["cmd //c 'echo ^>& mklink /J lnk ..\\outside-x'", 'BBBB|B', LINK],
	// main BBBB|B
	["cmd //c 'echo ^<& rd /s /q ..\\outside-x'", 'BBBB|B', RM],
	["cmd //c 'echo a 2>&1 & rd /s /q ..\\outside-x'", 'BBBB|B', RM],
	// `^^` is a literal caret, then a real `>&2` redirect (main AAAA|A)
	["cmd //c 'echo a ^^>&2 rd /s /q ..\\outside-x'", 'AAAA|A'],
	// the rd runs as the statement after `cmd foo ^>` (main AAAA|A) and
	// after `cmd /c echo ^>` (main ABBB|A)
	["cmd //c 'cmd foo ^>& rd /s /q ..\\outside-x'", 'BBBB|B', RM],
	['cmd /c echo ^>& rd /s /q ..\\outside-x', 'BBBB|B', RM],
	// the launcher's statement ends at that `&`, so its `/c` is the next
	// statement's command word: cmd.exe prints "'/c' is not recognized" and
	// runs nothing (checked with `/c echo HIT`). Reading the `&` as part of
	// a `>&` redirect gave BBBB|B; main AAAA|A.
	["cmd //c 'cmd x ^>& /c rd /s /q ..\\outside-x'", 'AAAA|A'],
	// top level on a cmd.exe host: main ABBB|A (bash reads `>& rd` as a
	// redirect to a file named `rd`, so only the write rules refuse there)
	['echo ^>& rd /s /q ..\\outside-x', 'ABBB|B'],
];

describe('an escaped redirect character does not glue the next command', () => {
	for (const [command, verdict, reason] of ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});
