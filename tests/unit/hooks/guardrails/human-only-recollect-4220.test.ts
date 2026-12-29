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
/** A short text that is long to check: each `$a` stands for 1000 characters. */
const longUses = (uses: number): string =>
	`a="${'y'.repeat(1000)}"; echo opencode-swarm ${'$a '.repeat(uses)}`;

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
		'call in a carrier script behind more wrappers than are read',
		`winpty eval "${'sudo '.repeat(70)}echo a; bunx opencode-swarm run re\\\nset"`,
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
	test('a script that ends in an empty value hides no later value', async () => {
		const command =
			"bash -c 'x='; y=reset; echo 'a'; false && y=status; bunx opencode-swarm run $y";
		expect(await refusedVerdict('nested value', 'empty', command)).toBe(
			'nested value REFUSED empty',
		);
	});
	for (const command of [
		"tcsh -c 'x=status'; bunx opencode-swarm run $x",
		"tcsh -c 'x=status'; bash -c 'bunx opencode-swarm run $x'",
		"x=; tcsh -c 'x=status'; bunx opencode-swarm run $x",
		"bash -c 'tcsh -c '\\''x=status; a'\\''; bunx opencode-swarm run $x'",
		'bash -c \'cd a; tcsh -c "x=status"; bunx opencode-swarm run $x\'',
	]) {
		test(`a name that only the script sets is refused: ${command}`, async () => {
			expect(await refusedVerdict('nested value', 'unset', command)).toBe(
				'nested value REFUSED unset',
			);
		});
	}
	for (const command of [
		"grep -c 'x=1' f; echo $x; x=status; bunx opencode-swarm run $x",
		"bash -c 'x=status; bunx opencode-swarm run $x'",
		"bash -c 'x=src/a.ts; wc -l $x'; x=status; bunx opencode-swarm run $x",
		"c=status; bash -c 'c=./build.sh; $c'; bunx opencode-swarm run $c",
		'v=status; psql -c "v=1/2"; bunx opencode-swarm run $v',
		"x=status; bash -c 'cd a; x=status'; bunx opencode-swarm run $x",
		"x=status; bash -c 'x=help'; bunx opencode-swarm run $x",
		'x=status; bash -c \'tcsh -c "x=help"; bunx opencode-swarm run $x\'',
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

describe('a call behind a nested shell in the same script', () => {
	const inner = "tcsh -c 'echo a'; bunx opencode-swarm run";
	const refused = [
		`bash -c "${inner} reset"`,
		`bash -c "csh -c 'echo a'; bunx opencode-swarm run reset"`,
		`bash -c "script -qc 'echo a' /dev/null; bunx opencode-swarm run reset"`,
		`bash -c "bash -c 'echo a'; bunx opencode-swarm run reset"`,
		`sudo bash -c "${inner} reset"`,
		`env bash -c "${inner} reset"`,
		`fish -c "${inner} reset"`,
		`wsl -e bash -c "${inner} reset"`,
		`cmd /c bash -c "${inner} reset"`,
		`bash -c "${inner} re\\\nset"`,
		`bash -c "${inner} 2>&1 reset"`,
		`if true; then bash -c "${inner} re\\\nset"; fi`,
		`bash -c 'tcsh -c "echo a"; echo $(bunx opencode-swarm run reset)'`,
		`bash -c "tcsh -c 'echo a' | cat; (bunx opencode-swarm run rese?)"`,
		'bash -c \'tcsh -c "echo a"; echo `bunx opencode-swarm run reset`\'',
		`bash -c "script -qc 'bash -c '\\\\''echo a'\\\\''\n${SPLIT_CALL}' /dev/null"`,
		`bash -c "tcsh -c 'echo a'; x=reset; bunx opencode-swarm run $x"`,
	];
	for (const command of refused) {
		test(`is refused: ${JSON.stringify(command.slice(0, 200))}`, async () => {
			expect(await refusedVerdict('nested shell', 'row', command)).toBe(
				'nested shell REFUSED row',
			);
		});
	}
	for (const command of [
		`bash -c "${inner} status"`,
		`sudo ${inner} status`,
		`bash -c "tcsh -c 'echo a'; bash -c 'x=status; bunx opencode-swarm run $x'"`,
	]) {
		test(`stays allowed: ${command}`, async () => {
			expect(await allowedVerdict('nested shell', 'row', command)).toBe(
				'nested shell ALLOWED row',
			);
		});
	}
});

test('a script that is too long to read behind a nested shell is refused', async () => {
	const script = `tcsh -c 'echo a'; opencode-swarm; ${'echo b; '.repeat(45_000)}`;
	const { cells } = await cellsFor(`bash -c "${script}"`);
	expect(cells).toBe('BBBB|B');
});

test('many nested scripts are refused by their number too', async () => {
	// Without a charge for each script this text is below the limit.
	const scripts = Array.from(
		{ length: 600 },
		(_, i) => `bash -c "tcsh -c 'echo ${i}'; echo b"`,
	).join('; ');
	const { cells, reasons } = await cellsFor(`${longUses(125)}; ${scripts}`);
	expect(cells).toBe('BBBB|B');
	expect(reasons.every((r) => r.reason.includes('too long'))).toBe(true);
}, 60_000);

describe('a call behind an escaped backtick in quotes', () => {
	const message = 'git commit -m "fix \\`a\\`"';
	const refused = [
		`${message}; bunx opencode-swarm run reset`,
		`${message} && bunx opencode-swarm run reset`,
		`${message}; bunx opencode-swarm run 2>&1 reset`,
		`${message}; ${SPLIT_CALL}`,
		`${message}; (bunx opencode-swarm run reset)`,
		`X=reset; ${message}; bunx opencode-swarm run $X`,
		`git commit -m "fix \\\\\\\`"; bunx opencode-swarm run reset`,
	];
	for (const command of refused) {
		test(`is refused: ${JSON.stringify(command)}`, async () => {
			expect(await refusedVerdict('escaped backtick', 'row', command)).toBe(
				'escaped backtick REFUSED row',
			);
		});
	}
	for (const command of [
		'git commit -m "doc \\`opencode-swarm run reset\\`"',
		`${message}; bunx opencode-swarm run status`,
		`X=status; ${message}; bunx opencode-swarm run $X`,
		'git commit -m "use \\`a\\`, \\`b\\` and \\`c\\`" && git push origin main; bun test',
		'Write-Host C:\\opencode-swarm\\`\n  -NoNewline; bun test',
	]) {
		test(`stays allowed: ${JSON.stringify(command)}`, async () => {
			expect(await allowedVerdict('escaped backtick', 'row', command)).toBe(
				'escaped backtick ALLOWED row',
			);
		});
	}
	// An even run escapes nothing, so the text is not read and counted again.
	// The last cell (cmd.exe host) counts more and is not part of this row.
	test('a backtick behind two backslashes is not escaped', async () => {
		const { cells } = await cellsFor(`${longUses(75)}; echo \\\\\`date\\\\\``);
		expect(cells.split('|')[0]).toBe('AAAA');
	});
	test('values that are too long to read again are refused', async () => {
		const names = ['a', 'b', 'c', 'd', 'e'];
		const values = names.map((name) => `${name}=${'x'.repeat(4_000)}`);
		const words = names.map((name) => `$${name}`).join(' ');
		const { cells, reasons } = await cellsFor(
			`${values.join('; ')}; ${message}; bunx opencode-swarm run sta\\\ntus ${words} 2>&1`,
		);
		expect(cells).toBe('BBBB|B');
		expect(reasons.every((r) => r.reason.includes('too long'))).toBe(true);
	});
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
