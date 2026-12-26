/**
 * #4220 recheck: the segment collector stops at a verb that it cannot read
 * (`trap 'rm x' EXIT`, #4072) and gives back no segments. The gate refuses such
 * a command when the text as it was written shows the verb. The human-only
 * check also collects other forms of the command (lines joined, redirections
 * removed, the script of a carrier), and there the stop hid every other
 * statement, so the call beside it was allowed.
 *
 * The command strings are only ever passed to the guard as text.
 */
import {
	afterAll,
	afterEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	allowedVerdict,
	cellsFor,
	disposeCells,
	refusedVerdict,
} from '../../../helpers/human-only-cells-4220';

// Five gate calls for each row; the first one loads the parser.
setDefaultTimeout(30_000);
afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const SPLIT_CALL = 'bunx opencode-swarm run ack\\\nnowledge-spec-drift';
const REDIRECTED_CALL = 'bunx opencode-swarm run < <(true;true) reset';

const REFUSED: [id: string, command: string][] = [
	['verb split over lines', `trap 'r\\\nm x' EXIT; ${SPLIT_CALL}`],
	['trap split over lines', `tra\\\np 'rm x' EXIT; ${SPLIT_CALL}`],
	[
		'CLI name split over lines',
		"trap 'r\\\nm x' EXIT; bunx opencode-sw\\\narm run reset",
	],
	[
		'call in a script',
		`trap 'r\\\nm x' EXIT; bash -c 'bunx opencode-swarm run ack\\\nnowledge-spec-drift'`,
	],
	[
		'call in a substitution of the statement',
		"trap 'r\\\nm x' EXIT $(bunx opencode-swarm run ack\\\nnowledge-spec-drift)",
	],
	[
		'call in a process substitution of the statement',
		"trap 'r\\\nm x' EXIT < <(bunx opencode-swarm run ack\\\nnowledge-spec-drift)",
	],
	[
		'redirection before the trap',
		">f trap 'rm x' EXIT; bunx opencode-swarm run < <(true;true) reset",
	],
	[
		'call in backticks, split over lines',
		"trap 'r\\\nm x' EXIT; echo `bunx opencode-swarm run re\\\nset`",
	],
	[
		'call in backticks with a redirection',
		">f trap 'rm x' EXIT; echo `bunx opencode-swarm run < <(true;true) reset`",
	],
	[
		'call in backticks behind a split cmd launcher',
		'c\\m\\\nd //c m{k,}link /J l ../x; echo `opencode-swarm run re\\\nset`',
	],
	[
		'call behind a split cmd launcher and an apostrophe',
		`c\\m\\\nd //c m{k,}link /J l ../x # it's\n${REDIRECTED_CALL}`,
	],
	[
		'call behind a split cmd launcher with if',
		`c\\\nmd //c if exist a "rd /s /q b" # it's\n${REDIRECTED_CALL}`,
	],
	[
		'call beside a cmd if head that the collector cannot read',
		`c\\\nmd /c IF zz a b c d e f g h i rd /s /q ..\\x; ${SPLIT_CALL}`,
	],
	[
		'script of a carrier',
		`winpty eval "trap 'rm x' EXIT; opencode-swarm run rese?"`,
	],
];

const ALLOWED: [id: string, command: string][] = [
	[
		'no such verb',
		"trap 'ech\\\no x' EXIT; bunx opencode-swarm run sta\\\ntus",
	],
	[
		'call that is not human-only',
		"trap 'r\\\nm x' EXIT; bunx opencode-swarm run sta\\\ntus",
	],
];

describe('cmd in quotes or with a backslash, before a brace-list verb', () => {
	const REST = '//c m{k,}link /J lnk ../x';
	for (const head of ['cmd', 'c\\md', 'c"m"d', "'cmd'"]) {
		test(`${head} is refused in all cells`, async () => {
			const { cells } = await cellsFor(`${head} ${REST}`);
			expect(cells).toBe('BBBB|B');
		});
		test(`${head} with a harmless verb stays allowed`, async () => {
			const { cells } = await cellsFor(`${head} //c e{ch,}o a`);
			expect(cells).toBe('AAAA|A');
		});
	}
});

describe('a verb that the collector cannot read hides no call beside it', () => {
	for (const [id, command] of REFUSED) {
		test(`${id} is refused`, async () => {
			expect(await refusedVerdict('recollect', id, command)).toBe(
				`recollect REFUSED ${id}`,
			);
		});
	}
	for (const [id, command] of ALLOWED) {
		test(`${id} stays allowed`, async () => {
			expect(await allowedVerdict('recollect', id, command)).toBe(
				`recollect ALLOWED ${id}`,
			);
		});
	}
});
