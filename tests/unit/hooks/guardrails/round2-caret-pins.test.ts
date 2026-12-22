/**
 * Stage B round-2 pins for the #4082 follow-up: cmd.exe `^^` before a
 * handle redirect, read by dcCmdStatementEnd (the launcher's statement end).
 *
 * `cmd x ^^>&2 /c rd ...`: `^^` is a literal caret and `>&2` a real handle
 * redirect, so the launcher's statement continues and its `/c` runs the
 * `rd`. A statement end that reads every `^` as an escape (including the
 * escaped one) takes the `>` for a literal and the `&` for an operator,
 * ends the statement before `/c`, and reads the launcher as switchless:
 * the rd is allowed.
 *
 * Cells: architect, coder, explain, explain --scope src | cmd.exe shell.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('round2-caret-pins-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const RM = /Recursive delete target/;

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

const ROWS: [string, string, RegExp?][] = [
	["cmd //c 'cmd x ^^>&2 /c rd /s /q ..\\outside-x'", 'BBBB|B', RM],
	["cmd //c 'cmd x ^^>&/c rd /s /q ..\\outside-x'", 'BBBB|B', RM],
	["cmd //c 'cmd x ^^<&2 /c rd /s /q ..\\outside-x'", 'BBBB|B', RM],
	["cmd //c 'cmd x ^^^>& /c rd /s /q ..\\outside-x'", 'AAAA|A'],
	['cmd /c cmd x ^^>&2 /c rd /s /q ..\\outside-x', 'BBBB|B', RM],
];

describe('a doubled caret does not escape the redirect after it (launcher statement end)', () => {
	for (const [command, verdict, reason] of ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});
