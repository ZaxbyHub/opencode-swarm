/**
 * #4220 follow-up rows, each judged in all five cells:
 *
 * - removing a redirection must not let an older value of a variable replace
 *   the last one;
 * - an IFS loop with no swarm CLI in the command stays allowed, while IFS
 *   splitting that builds a human-only call stays refused;
 * - a backslash, or a cmd caret, in the name is dropped for the loose patterns too;
 * - `declare +x` / `typeset +x` must not take the export off an agent mark.
 *
 * The command strings are only ever passed to the guard as text.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	allowedVerdict,
	cellsFor,
	disposeCells,
	oneLine,
	refusedVerdict,
} from '../../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const A = 'acknowledge-spec-drift';
const R = 'bunx opencode-swarm run';

type Row = [id: string, command: string];
type MarkRow = [id: string, command: string, names: RegExp];

const LOST_REFUSED: Row[] = [
	['redirect-devnull', `c=status >/dev/null; c=${A}; ${R} < <(true;true) $c`],
	['redirect-dup', `c=status 2>&1; c=${A}; ${R} < <(true;true) $c`],
];

const LOST_ALLOWED: Row[] = [
	[
		'last-value-harmless',
		`c=${A} >/dev/null; c=status; ${R} < <(true;true) $c`,
	],
];

const IFS_ALLOWED: Row[] = [
	['loop', 't=build; while IFS= read -r f; do npm run $t; done'],
	[
		'loop-input-file',
		't=build; while IFS= read -r f; do npm run $t; done < list.txt',
	],
	['ifs-comma', 't=build; IFS=,; npm run $t'],
	['ifs-colon', 't=test; IFS=:; bun run $t'],
	['loop-git-add', 'while IFS= read -r f; do git add "$f"; done < files.txt'],
	// names the CLI, `run` and `reset`, but calls no CLI and nothing can split
	[
		'emptied-only',
		'cd opencode-swarm; t=build; while IFS= read -r f; do npm run $t; done < reset.txt',
	],
];

const IFS_REFUSED: Row[] = [
	['split-whole-call', `IFS=y; c=bunxyopencode-swarmyruny${A}; $c`],
	['split-argument', `IFS=y; c=${A}ytail; ${R} $c`],
	['split-space', `IFS=' '; c="${A} x"; ${R} $c`],
	['emptied-then-set', `IFS=; IFS=y; c=${A}ytail; ${R} $c`],
	// the human-only name is only whole after bash drops quotes or joins lines
	['split-quoted-name', `IFS=y; c=ack"now"ledge-spec-driftytail; ${R} $c`],
	['split-joined-name', `IFS=y; c=ack\\\nnowledge-spec-driftytail; ${R} $c`],
	['quoted-ifs-name', `declare "IFS"=y; c=${A}ytail; ${R} $c`],
];

/** Calls whose command words only the loose patterns read. */
const N = String.raw`ack\nowledge-spec-drift`;
const LOOSE_REFUSED: Row[] = [
	['yarn-workspace', `yarn workspace a opencode-swarm run ${N}`],
	['deno-npm', `deno run -A npm:opencode-swarm run ${N}`],
	['cli-option-value', `bunx opencode-swarm --foo bar run ${N}`],
	['caret-hyphen', `cmd /c yarn workspace a opencode^-swarm run ${A}`],
	['other-interpreter', `python cli/index.js run ${N}`],
];

const MARK = /SWARM_AGENT_SHELL/;
const SESSION = /OPENCODE_SESSION_ID/;

const UNEXPORT_REFUSED: MarkRow[] = [
	['declare-plus-x', 'declare +x SWARM_AGENT_SHELL', MARK],
	['typeset-plus-x', 'typeset +x SWARM_AGENT_SHELL', MARK],
	[
		'declare-plus-x-then-call',
		`declare +x OPENCODE_SESSION_ID; ${R} status`,
		SESSION,
	],
	['declare-plus-rx', 'declare +rx SWARM_AGENT_SHELL', MARK],
];

const UNEXPORT_ALLOWED: Row[] = [
	['declare-minus-x-other', 'declare -x OTHER=1'],
	['declare-plus-x-other', 'declare +x OTHER'],
	['declare-print-mark', 'declare -p SWARM_AGENT_SHELL'],
];

/**
 * All five cells refused and every reason names the variable. The echoed
 * command is removed first, so an echo of it does not count as naming.
 */
async function markVerdict(
	id: string,
	command: string,
	names: RegExp,
): Promise<string> {
	const got = await cellsFor(command);
	if (got.cells !== 'BBBB|B') {
		return `NOT REFUSED ${id}: got ${got.cells} want BBBB|B`;
	}
	for (const { cell, reason } of got.reasons) {
		if (!names.test(reason.split(command).join(''))) {
			return `WRONG REFUSAL ${id}: ${cell} does not name ${names.source}: ${oneLine(reason)}`;
		}
	}
	return `REFUSED ${id}`;
}

test('row counts: every row of each table is judged', () => {
	expect([
		LOST_REFUSED.length,
		LOST_ALLOWED.length,
		IFS_ALLOWED.length,
		IFS_REFUSED.length,
		LOOSE_REFUSED.length,
		UNEXPORT_REFUSED.length,
		UNEXPORT_ALLOWED.length,
	]).toEqual([2, 1, 6, 7, 5, 4, 3]);
});

function allowedRows(group: string, rows: Row[]): void {
	describe(`${group}: allowed`, () => {
		for (const [id, command] of rows) {
			test(`${id}: ${JSON.stringify(command)}`, async () => {
				expect(await allowedVerdict(group, id, command)).toBe(
					`${group} ALLOWED ${id}`,
				);
			});
		}
	});
}

function refusedRows(group: string, rows: Row[]): void {
	describe(`${group}: refused by the human-only check`, () => {
		for (const [id, command] of rows) {
			test(`${id}: ${JSON.stringify(command)}`, async () => {
				expect(await refusedVerdict(group, id, command)).toBe(
					`${group} REFUSED ${id}`,
				);
			});
		}
	});
}

refusedRows('lost-refusal', LOST_REFUSED);
allowedRows('lost-refusal', LOST_ALLOWED);
allowedRows('ifs', IFS_ALLOWED);
refusedRows('ifs', IFS_REFUSED);
refusedRows('loose', LOOSE_REFUSED);
allowedRows('unexport', UNEXPORT_ALLOWED);

describe('unexport: taking the export off a mark is refused', () => {
	for (const [id, command, names] of UNEXPORT_REFUSED) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await markVerdict(id, command, names)).toBe(`REFUSED ${id}`);
		});
	}
});
