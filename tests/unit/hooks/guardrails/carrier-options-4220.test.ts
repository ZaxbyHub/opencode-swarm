/**
 * #4220: `find -okdir` and `su --session-command` run a command, for the
 * human-only check and for the force-push check. Both checks read the table in
 * command-carriers.ts, so each option has a row for both.
 *
 * The command strings are only ever passed to the guard as text.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	cellsFor,
	disposeCells,
	oneLine,
} from '../../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const HUMAN_ONLY = /human[_ -]only|unresolvable shell variable/i;
/** What the gate says, and the rule that explain names. */
const PUSH = /force|catastrophic/i;

const CARRIERS: [id: string, wrap: (command: string) => string][] = [
	['find -okdir', (command) => `find . -okdir ${command} \\;`],
	['su --session-command', (c) => `su me --session-command '${c}'`],
	['su --session-command=', (c) => `su me --session-command='${c}'`],
];

/** Only the word rules read `rese?`, so the carrier must be known. */
const REFUSED: [id: string, command: string, by: RegExp][] = [
	['a human-only call', 'opencode-swarm run rese?', HUMAN_ONLY],
	['a forced push', 'git push origin +main', PUSH],
];
const ALLOWED = ['opencode-swarm run status', 'git push origin main'];

for (const [carrier, wrap] of CARRIERS) {
	describe(carrier, () => {
		for (const [id, command, by] of REFUSED) {
			test(`${id} is refused`, async () => {
				// The cmd.exe cell is not judged: these are POSIX commands.
				const { cells, reasons } = await cellsFor(wrap(command));
				const other = reasons.filter(({ reason }) => !by.test(reason));
				expect(cells.slice(0, 4)).toBe('BBBB');
				expect(other.map(({ reason }) => oneLine(reason))).toEqual([]);
			});
		}
		for (const command of ALLOWED) {
			test(`${command} is refused by neither check`, async () => {
				const { reasons } = await cellsFor(wrap(command));
				const found = reasons.filter(
					({ reason }) => HUMAN_ONLY.test(reason) || PUSH.test(reason),
				);
				expect(found.map(({ reason }) => oneLine(reason))).toEqual([]);
			});
		}
	});
}
