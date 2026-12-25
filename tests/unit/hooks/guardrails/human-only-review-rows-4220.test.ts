/**
 * #4220 review rows: words that a human-only call builds from variables, brace
 * lists and a changed `IFS`, each judged in all five cells.
 *
 * - `${NAME...}` with an operator, and a variable that a builtin or only a
 *   part of the command sets, can hold any value: such a call is refused;
 * - a brace list or range is read as the words that bash makes of it;
 * - `IFS=: read` changes no later word, and a changed `IFS` matters only when
 *   its characters can cut out a whole human-only name.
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
	disposeCells,
	refusedVerdict,
} from '../../../helpers/human-only-cells-4220';

// Five gate calls for each row; the first one loads the parser.
setDefaultTimeout(30_000);
afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const VARIABLES_REFUSED: string[] = [
	'c=status; printf -vc %s reset; bunx opencode-swarm run $c',
	'c=status; read -ac < f; bunx opencode-swarm run $c',
	'c=status; wait -n -pc; bunx opencode-swarm run $c',
	'c=status; read -p "x; y" c; bunx opencode-swarm run $c',
	'c=status; read -p "(y|n)" c; bunx opencode-swarm run $c',
	'c=status; \\read c < f; bunx opencode-swarm run $c',
	'c=status; re\\ad c < f; bunx opencode-swarm run $c',
	'c=status; "read" c < f; bunx opencode-swarm run $c',
	'c=status; command \\read -r "c" < f; bunx opencode-swarm run $c',
	'c=status; read -r {a,c} < f; bunx opencode-swarm run $c',
	'c=status; read -rp "a b" x c; bunx opencode-swarm run $c',
	'c=status; printf "-v" c %s reset; bunx opencode-swarm run $c',
	'c=status; \\declare -n r=c; r=reset; bunx opencode-swarm run $c',
	"c=status; bash -c '\\read c < f; bunx opencode-swarm run $c'",
	'c="re"set; bunx opencode-swarm run $c',
	'c=RESET; bunx opencode-swarm run ${c,,}',
	'c=re; c+=set; bunx opencode-swarm run $c',
	'c=reset; (c=status); bunx opencode-swarm run $c',
	'c=reset; [ -f x ] && c=status || c=help; bunx opencode-swarm run $c',
	'c=reset; c=status true; bunx opencode-swarm run $c',
	'c=reset; false && c=status; bunx opencode-swarm run $c',
	'c=status; bunx opencode-swarm run ${c/status/reset}',
	'c=status; bunx opencode-swarm run ${c:+acknowledge-spec-drift}',
	'c=status; bunx opencode-swarm run ${c:-status}',
	'c=status; bunx opencode-swarm run ${c:0:0}reset',
	'c=status; c=; bunx opencode-swarm run $c reset',
	'c=status; c[0]=reset; bunx opencode-swarm run $c',
	'c=status; declare "c"=reset; bunx opencode-swarm run $c',
	'c=status; declare -n r=c; r=reset; bunx opencode-swarm run $c',
	'c=status; env bunx opencode-swarm run ${c/status/reset}',
	'c=status; getopts ab c; bunx opencode-swarm run $c',
	'c=status; mapfile -t c < f; bunx opencode-swarm run $c',
	'c=status; read -r c < f; bunx opencode-swarm run $c',
	'c=status; readarray -t c < f; bunx opencode-swarm run $c',
	"c=status; trap 'c=reset' DEBUG; bunx opencode-swarm run $c",
	'c=status; unset c; bunx opencode-swarm run $c reset',
	'c=x; : ${c:=reset}; bunx opencode-swarm run $c',
	'c=x; bunx opencode-swarm run ${c/x/reset}',
	'c=x; for c in reset; do bunx opencode-swarm run $c; done',
	'c=xreset; bunx opencode-swarm run ${c#x}',
	'declare -l c=RESET; bunx opencode-swarm run $c',
	'declare -ln r=c; c=status; bunx opencode-swarm run $c',
	'f(){ c=reset;}; c=status; f; bunx opencode-swarm run $c',
	'r=run; bunx opencode-swarm ${r%x} reset',
	'r=x; r+=un; bunx opencode-swarm $r status',
	'c=status; printf -v c %s reset; bunx opencode-swarm run $c',
];

const VARIABLES_ALLOWED: string[] = [
	'f(){ local CMD; CMD=status; bunx opencode-swarm run "$CMD"; }; f',
	'declare CMD; CMD=status; bunx opencode-swarm run "$CMD"',
	'local -r CMD=status; bunx opencode-swarm run "$CMD"',
	'CMD=status; read -p "sure? (y|n)" a; bunx opencode-swarm run "$CMD"',
	'. ./env.sh; c=status; bunx opencode-swarm run $c',
	'CMD=status; bunx opencode-swarm run "$CMD"',
	'CMD=status; bunx opencode-swarm run ${CMD}',
	'[ -f x ] && c=status || c=help; bunx opencode-swarm run $c',
	'bunx opencode-swarm run evidence {1..3}.1',
	'bunx opencode-swarm run show-plan $1',
	'bunx opencode-swarm run status {1..3}',
	'bunx opencode-swarm run {status,help}',
	'c=status; for i in 1 2 3; do bunx opencode-swarm run $c; done',
	'cd /e/opencode-swarm && for t in a b; do bun test tests/$t; done',
	'cd /e/opencode-swarm; bun run {lint,build}',
	'cd opencode-swarm; for f in reset clear; do echo $f; done; bun run build',
	'eval "$(fnm env)"; c=status; bunx opencode-swarm run $c',
	'eval "$(ssh-agent -s)"; bunx opencode-swarm run status',
	'f=x; f=${f/x/y}; bunx opencode-swarm run status $f',
	'for i in 1 2 3; do echo $i; done; bunx opencode-swarm run status',
];

const BRACES_REFUSED: string[] = [
	"bash -c 'bunx {opencode-swarm,run,reset}'",
	'bunx opencode-swarm run acknowledge-spec-drif{t..t}',
	'bunx opencode-swarm run {a..a}cknowledge-spec-drift',
	'bunx opencode-swarm run {reset,{x,y}}',
	'bunx opencode-swarm run {reset,{x}}',
	'bunx opencode-swar{m..m} run reset',
	'bunx {opencode-swarm,run,acknowledge-spec-drift}',
	'bunx {opencode-swarm,run,reset}',
	'{bunx,-y} opencode-swarm run reset',
	'{bunx,opencode-swarm,run,reset}',
	'{opencode-swarm,run} reset',
];

const IFS_REFUSED: string[] = [
	'printf -vIFS y; c=acknowledge-spec-driftytail; bunx opencode-swarm run $c',
	'read -r x IFS < f; c=acknowledge-spec-driftytail; bunx opencode-swarm run $c',
	'\\read IFS < f; c=acknowledge-spec-driftytail; bunx opencode-swarm run $c',
	'for IFS in y; do c=acknowledge-spec-driftytail; bunx opencode-swarm run $c; done',
	'read IFS < f; c=acknowledge-spec-driftytail; bunx opencode-swarm run $c',
	'IFS=-; c=reset-x; bunx opencode-swarm run $c',
	'IFS=Y; c=acknowledge-spec-driftYtail; bunx opencode-swarm run $c',
	'IFS=y read -r a; IFS=y; c=acknowledge-spec-driftytail; bunx opencode-swarm run $c',
	'IFS=y; c=acknowledge-spec-driftytail; bunx opencode-swarm run $c',
	'IFS=y; c=bunxyopencode-swarmyrunyacknowledge-spec-drift; $c',
];

const IFS_ALLOWED: string[] = [
	'cd /e/ZCode/opencode-swarm; t=build; IFS=,; for x in $LIST; do bun run $t; done; cat config.json',
	'cd /e/ZCode/opencode-swarm; t=build; while IFS=: read -r a b; do bun run $t; done < f; git log --grep reset',
	'cd ~/opencode-swarm && while IFS=, read -r s a; do echo $s; done < jobs.csv && git checkout package.json',
];

test('row counts: every row of each table is judged', () => {
	expect([
		VARIABLES_REFUSED.length,
		VARIABLES_ALLOWED.length,
		BRACES_REFUSED.length,
		IFS_REFUSED.length,
		IFS_ALLOWED.length,
	]).toEqual([46, 20, 11, 10, 3]);
});

function allowedRows(group: string, rows: string[]): void {
	describe(`${group}: allowed`, () => {
		for (const command of rows) {
			test(command, async () => {
				expect(await allowedVerdict(group, 'row', command)).toBe(
					`${group} ALLOWED row`,
				);
			});
		}
	});
}

function refusedRows(group: string, rows: string[]): void {
	describe(`${group}: refused by the human-only check`, () => {
		for (const command of rows) {
			test(command, async () => {
				expect(await refusedVerdict(group, 'row', command)).toBe(
					`${group} REFUSED row`,
				);
			});
		}
	});
}

refusedRows('variables', VARIABLES_REFUSED);
allowedRows('variables', VARIABLES_ALLOWED);
refusedRows('braces', BRACES_REFUSED);
refusedRows('ifs', IFS_REFUSED);
allowedRows('ifs', IFS_ALLOWED);
