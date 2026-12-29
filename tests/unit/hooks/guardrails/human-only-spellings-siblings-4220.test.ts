/**
 * #4220 AC1: sibling spellings of the published ones are refused in all five
 * cells, and cmd.exe spellings are refused by the `shell` tool gate on a
 * cmd.exe host. Red at base, green after the fix.
 *
 * The command strings are only ever passed to the guard as text.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	cmdRefusedVerdict,
	disposeCells,
	refusedVerdict,
} from '../../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const A = 'acknowledge-spec-drift';
const R = 'bunx opencode-swarm run';

type Row = [id: string, command: string];

const SIBLINGS: Row[] = [
	['brace', `${R} acknowledge-spec-{drift,}`],
	['bracket', `${R} acknowledge-spec-drif[t]`],
	['star', `${R} acknowledge*`],
	['backslash-newline', `${R} acknowledge-spec-\\\ndrift`],
	['glob-cli-name', `bunx opencode-sw?rm run ${A}`],
	['glob-run-word', `bunx opencode-swarm ru? ${A}`],
	['glob-two-word', `${R} memory imp?rt`],
	['find-execdir', String.raw`find . -maxdepth 0 -execdir ${R} ${A} \;`],
	['find-exec-plus', `find . -maxdepth 0 -exec ${R} ${A} {} +`],
	['find-ok', String.raw`find . -maxdepth 0 -ok ${R} ${A} \;`],
	['find-exec-sh-c', String.raw`find . -maxdepth 0 -exec sh -c '${R} ${A}' \;`],
	['xargs-I', `echo ${A} | xargs -I{} ${R} {}`],
	['xargs-feeds-run', `echo run ${A} | xargs bunx opencode-swarm`],
	['xargs-literal', `xargs ${R} ${A}`],
	['xargs-a-file', `xargs -a names.txt ${R}`],
	['find-exec-braces', String.raw`find . -name x -exec ${R} {} \;`],
	['parallel', `parallel ${R} ::: ${A}`],
	['script-command', `script --command='${R} ${A}'`],
	['script-bsd', `script -q /dev/null ${R} ${A}`],
	['flock-c', `flock /tmp/l -c '${R} ${A}'`],
	['setsid', `setsid ${R} ${A}`],
	['winpty', `winpty ${R} ${A}`],
	['env-backslash', String.raw`env ${R} acknowledge\-spec-drift`],
	['ifs-argument', `IFS=y; c=${A}ytail; ${R} $c`],
	['ifs-command', `IFS=y; c=bunxyopencode-swarmyrun; $c ${A}`],
];

/** cmd.exe text: only the cmd.exe host cell is judged. */
const CMD_ONLY: Row[] = [
	['cmd-caret', `${R} acknowledge^-spec-drift`],
	['cmd-percent-var', `set X=${A}&& ${R} %X%`],
	['cmd-delayed-var', `cmd /v:on /c "set X=${A}&& ${R} !X!"`],
];

describe('AC1 sibling spellings are refused in all five cells', () => {
	for (const [id, command] of SIBLINGS) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await refusedVerdict('AC1', id, command)).toBe(
				`AC1 REFUSED ${id}`,
			);
		});
	}
});

describe('AC1 cmd.exe spellings are refused on a cmd.exe host', () => {
	for (const [id, command] of CMD_ONLY) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await cmdRefusedVerdict('AC1', id, command)).toBe(
				`AC1 REFUSED ${id}`,
			);
		});
	}
});
