/**
 * te9 FINDING (failed at 45119cf9b; passes since round 10): a loop made unread by
 * normalization is allowed when `$c` is the swarm SUBCOMMAND. `""#x` makes the
 * normalized text unread, and a genuine trailing ` #` comment then makes the
 * raw reading unread too (blankUnrun is false for it), so no copy is built and
 * an unresolved `$c` in subcommand position is not refused. Bash runs
 * `bunx opencode-swarm run acknowledge-spec-drift`. Without the `""#x` the same
 * loop is refused (the comment is blanked).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-r9-te9f-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const ROWS = [
	// ""#x makes the normalized text unread, the real ` #` the raw text
	'for c in run; do echo; ""#x; bunx opencode-swarm $c acknowledge-spec-drift #\ndone',
	// a genuine subshell pair in the raw text does the same
	'for c in run; do echo; ""#x; (bunx opencode-swarm $c acknowledge-spec-drift)\ndone',
	// control (not round 9): any unread loop, here a backtick
	'for c in run; do bunx opencode-swarm $c acknowledge-spec-drift; echo `x`; done',
];
describe('an unread loop with a variable subcommand is refused', () => {
	for (const command of ROWS) {
		test(JSON.stringify(command), async () => {
			const row = await matrix.run(command);
			const shell = await gateOnCmdHost(matrix.workspace, command);
			for (const message of [row.architect, row.coder, shell]) {
				expect(message).not.toBeNull();
			}
		});
	}
});
