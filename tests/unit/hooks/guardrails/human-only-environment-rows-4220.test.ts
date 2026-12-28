/**
 * #4220 review rows: commands that set, remove, hide or stop to export one of
 * the variables that the CLI's own human-only check reads, judged in all five
 * cells, and commands that only mention such a name.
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
	oneLine,
} from '../../../helpers/human-only-cells-4220';

// Five gate calls for each row; the first one loads the parser.
setDefaultTimeout(30_000);
afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const GUARDED =
	/SWARM_ALLOW_HUMAN_ONLY_CLI|SWARM_AGENT_SHELL|OPENCODE_SESSION_ID/;
const CLEARED = /environment/i;

const CHANGED: string[] = [
	'$env:SWARM_ALLOW_HUMAN_ONLY_CLI ??= 1',
	"$null = [Environment]::SetEnvironmentVariable('SWARM_AGENT_SHELL', $null)",
	'Clear-Item Env:SWARM_AGENT_SHELL',
	'IFS=: read -ra SWARM_ALLOW_HUMAN_ONLY_CLI < f',
	'New-Item -Path Env:SWARM_ALLOW_HUMAN_ONLY_CLI -Value 1',
	'Remove-Item -Path:Env:SWARM_AGENT_SHELL',
	'Remove-Item Env:SWARM_*',
	'Remove-Item Env:SWARM_AGENT_SHELL',
	'Remove-Item Env:SWARM_AGENT_SHELL,Env:OPENCODE_SESSION_ID',
	'Remove-Item Microsoft.PowerShell.Core\\Environment::SWARM_AGENT_SHELL',
	'Rename-Item Env:SWARM_AGENT_SHELL x',
	'Set-Content Env:SWARM_ALLOW_HUMAN_ONLY_CLI 1',
	'declare -n r=SWARM_AGENT_SHELL; unset r',
	'echo 1 | read SWARM_ALLOW_HUMAN_ONLY_CLI',
	'env --uns=SWARM_AGENT_SHELL x',
	'env -S "-u SWARM_AGENT_SHELL bunx opencode-swarm run status"',
	'env -S "-u SWARM_AGENT_SHELL x"',
	'env -u SWARM_AGENT_{SHELL,X} x',
	'env -u SWARM_ALLOW_HUMAN_ONLY_CLI x',
	'export -np OPENCODE_SESSION_ID',
	'export -p -n SWARM_AGENT_SHELL',
	'export -pn SWARM_AGENT_SHELL',
	'f() { local SWARM_AGENT_SHELL; bunx opencode-swarm run status; }; f',
	'for SWARM_ALLOW_HUMAN_ONLY_CLI in 1; do :; done',
	'getopts a SWARM_AGENT_SHELL',
	'local -n r=OPENCODE_SESSION_ID',
	'mapfile -t SWARM_ALLOW_HUMAN_ONLY_CLI < f',
	'printf -v SWARM_ALLOW_HUMAN_ONLY_CLI 1',
	'read -p "x y" SWARM_ALLOW_HUMAN_ONLY_CLI',
	'read -r SWARM_ALLOW_HUMAN_ONLY_CLI <<< 1',
	'read SWARM_ALLOW_HUMAN_ONLY_CLI < f',
	'readarray SWARM_ALLOW_HUMAN_ONLY_CLI < f',
	'select SWARM_AGENT_SHELL in 1; do :; done',
	'typeset -n r=SWARM_ALLOW_HUMAN_ONLY_CLI; r=1',
	'unset ${!SWARM@}',
	'unset ${!SWARM_AGENT*}',
	"unset 'SWARM_AGENT_SHELL[0]'",
	'unset SWARM_AGENT_SHEL?',
	'unset SWARM_AGENT_SHEL{L..L}',
	'unset SWARM_AGENT_{SHELL,X}',
	'unset SWARM_ALLOW_HUMAN_ONLY_CLI',
	'wait -n -p SWARM_AGENT_SHELL',
	'while read -r SWARM_AGENT_SHELL; do :; done',
	'while read -r x SWARM_AGENT_SHELL; do :; done < f',
	'{unset,SWARM_AGENT_SHELL}',
];

const CLEARED_BEFORE_CALL: string[] = [
	'env --ignore-env bunx opencode-swarm run status',
	'exec -c bunx opencode-swarm run status',
];

const ALLOWED: string[] = [
	'declare -p SWARM_AGENT_SHELL',
	'echo "for SWARM_AGENT_SHELL in 1; do"',
	'echo "unset SWARM_AGENT_SHELL"',
	'echo SWARM_AGENT_SHELL',
	'env -u FOO bunx opencode-swarm run status',
	'exec -a name bunx opencode-swarm run status',
	'exec bunx opencode-swarm run status',
	'export -p | grep SWARM_AGENT_SHELL',
	'for f in a b; do echo $f; done',
	'for x in SWARM_AGENT_SHELL OPENCODE_SESSION_ID; do printenv $x; done',
	'git commit -m "read SWARM_ALLOW_HUMAN_ONLY_CLI from the environment"',
	'git log --grep "unset SWARM_AGENT_SHELL"',
	'grep -rn "read SWARM_ALLOW_HUMAN_ONLY_CLI" src',
	'printenv SWARM_AGENT_SHELL',
	"printf '%s\\n' SWARM_ALLOW_HUMAN_ONLY_CLI",
	'read -p "SWARM_AGENT_SHELL?" a',
	'read -r a b < f',
	'read -r a b < f; CMD=status; bunx opencode-swarm run "$CMD"',
	'read -r line < f; echo $SWARM_AGENT_SHELL',
	"rg 'for SWARM_AGENT_SHELL in' docs",
	"sed -n 's/unset SWARM_AGENT_SHELL//p' f",
	'unset FOO ${!BAR*}',
	'unset SWARM_OTHER',
];

/** All five cells refused, each for a reason that `names` matches. */
async function changeVerdict(command: string, names: RegExp): Promise<string> {
	const got = await cellsFor(command);
	if (got.cells !== 'BBBB|B') return `got ${got.cells} want BBBB|B`;
	// Without the echo of the command: that does not count as naming.
	const other = got.reasons.find(
		({ reason }) => !names.test(reason.split(command).join('')),
	);
	return other === undefined
		? 'REFUSED'
		: `${other.cell} has another reason: ${oneLine(other.reason)}`;
}

test('row counts: every row of each table is judged', () => {
	expect([CHANGED.length, CLEARED_BEFORE_CALL.length, ALLOWED.length]).toEqual([
		45, 2, 23,
	]);
});

describe('a changed variable is refused and named', () => {
	for (const command of CHANGED) {
		test(command, async () => {
			expect(await changeVerdict(command, GUARDED)).toBe('REFUSED');
		});
	}
});

describe('a cleared environment before a CLI call is refused', () => {
	for (const command of CLEARED_BEFORE_CALL) {
		test(command, async () => {
			expect(await changeVerdict(command, CLEARED)).toBe('REFUSED');
		});
	}
});

describe('a mention, or a change of another variable, is allowed', () => {
	for (const command of ALLOWED) {
		test(command, async () => {
			expect(await allowedVerdict('names', 'row', command)).toBe(
				'names ALLOWED row',
			);
		});
	}
});
