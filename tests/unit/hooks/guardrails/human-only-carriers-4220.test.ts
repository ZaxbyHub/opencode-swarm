/**
 * #4220 AC1/AC5, extra pins: a human-only call handed to another program
 * (`fd`, `strace`, `chroot`, `coproc`, `trap`), or built from a variable, is
 * refused by the human-only check in the architect, coder and both explain
 * cells. The cmd.exe cell is not judged: several rows are POSIX syntax only.
 * Red at base, green after the fix. No command is executed.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	cellsFor,
	disposeCells,
	HUMAN_ONLY_REFUSAL,
	HUMAN_ONLY_RULE,
	oneLine,
} from '../../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const A = 'acknowledge-spec-drift';
const CALL = `bunx opencode-swarm run ${A}`;

const REFUSED: [id: string, command: string][] = [
	['fd-x', `fd . -x ${CALL}`],
	['fd-exec', `fd . --exec ${CALL}`],
	['fd-X', `fd . -X ${CALL}`],
	['fd-exec-batch', `fd . --exec-batch ${CALL}`],
	['strace-f', `strace -f ${CALL}`],
	['strace-o', `strace -o out.txt ${CALL}`],
	['chroot', `chroot /srv ${CALL}`],
	['coproc', `coproc ${CALL}`],
	['trap-exit', `trap '${CALL}' EXIT`],
	['var-glued-name', `c=bunxyopencode-swarmyrun; $c ${A}`],
];

describe('#4220 carriers are refused (red pins)', () => {
	for (const [id, command] of REFUSED) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			const got = await cellsFor(command);
			const four = got.cells.slice(0, 4);
			const other = got.reasons.find(
				({ cell, reason }) =>
					cell !== 'cmd' &&
					!(
						cell.startsWith('explain') ? HUMAN_ONLY_RULE : HUMAN_ONLY_REFUSAL
					).test(reason),
			);
			let result = `AC1 REFUSED ${id}`;
			if (four !== 'BBBB') {
				result = `AC1 NOT REFUSED ${id}: got ${four} want BBBB`;
			} else if (other) {
				result = `AC1 WRONG REFUSAL ${id}: ${other.cell} said: ${oneLine(other.reason)}`;
			}
			expect(result).toBe(`AC1 REFUSED ${id}`);
		});
	}
});
