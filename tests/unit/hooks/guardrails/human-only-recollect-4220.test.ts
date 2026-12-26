/**
 * #4220 recheck: the segment collector stops at a statement that it cannot read
 * (`trap 'rm x' EXIT`, #4072) and gives back no more. The gate refuses such
 * a command when the text as it was written shows that. The human-only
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
const MANY_SUBSTITUTIONS = Array.from(
	{ length: 70 },
	(_, i) => `echo $(echo ${i})`,
).join('; ');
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
		'call in $() beside a cmd argument that the collector cannot read',
		"script -qc 'cm\\\nd foo rd' /dev/null; echo $(bunx opencode-swarm run re\\\nset)",
	],
	[
		'call in <() beside a cmd argument that the collector cannot read',
		"script -qc 'cm\\\nd foo rd' /dev/null; cat <(bunx opencode-swarm run re\\\nset)",
	],
	[
		'call in backticks beside a cmd argument in tcsh',
		"tcsh -c 'cm\\\nd foo rd'; echo `bunx opencode-swarm run re\\\nset`",
	],
	[
		'call beside more cmd layers than the collector reads',
		`c\\\nmd /c IF exist x ${'cmd /c IF exist x '.repeat(40)}echo a; echo $(bunx opencode-swarm run re\\\nset)`,
	],
	[
		'call beside more wrappers in a process substitution',
		`cat <(s\\\nudo ${'sudo '.repeat(70)}echo a); cat <(bunx opencode-swarm run re\\\nset)`,
	],
	[
		'call beside more substitutions than the collector reads',
		`sc\\\nript -qc '${MANY_SUBSTITUTIONS}'; cat <(bunx opencode-swarm run re\\\nset)`,
	],
	[
		'call in $() behind a comment with an apostrophe',
		"cm\\\nd foo rd # it's\necho $(bunx opencode-swarm run reset)",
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

describe('cmd with a backslash or quotes in it, before a brace-list verb', () => {
	for (const head of ['c\\md', 'c"m"d']) {
		test(`${head} is refused in all cells`, async () => {
			const { cells } = await cellsFor(`${head} //c m{k,}link /J lnk ../x`);
			expect(cells).toBe('BBBB|B');
		});
	}
});

describe('a value that a nested shell sets does not hide the outer one', () => {
	for (const shell of ['bash -c', 'tcsh -c', 'csh -c', 'script -qc']) {
		test(`${shell} is refused`, async () => {
			const command = `x=reset; ${shell} 'x=status'; bunx opencode-swarm run $x`;
			expect(await refusedVerdict('nested value', shell, command)).toBe(
				`nested value REFUSED ${shell}`,
			);
		});
	}
	test('a later assignment in the script is refused', async () => {
		const command =
			"x=reset; bash -c 'cd a; x=status'; bunx opencode-swarm run $x";
		expect(await refusedVerdict('nested value', 'later', command)).toBe(
			'nested value REFUSED later',
		);
	});
	for (const command of [
		"x=status; bash -c 'cd a; x=status'; bunx opencode-swarm run $x",
		"x=status; bash -c 'x=help'; bunx opencode-swarm run $x",
		"x=build; bash -c 'x=test'; bunx opencode-swarm run $x",
		'x=build; echo "x=$x"; bunx opencode-swarm run $x',
	]) {
		test(`stays allowed: ${command}`, async () => {
			expect(await allowedVerdict('nested value', 'row', command)).toBe(
				'nested value ALLOWED row',
			);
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
