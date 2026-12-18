/**
 * PR #4160 round 10, Stage B (te10) pins.
 *
 * A loop name of two or more characters can be spelled with a quoted part,
 * `"n"m`. Bash removes the quotes, so a builtin handed `"n"m` assigns `nm`.
 * dcNormalizeCommand collapses only EMPTY quote pairs (`n''m` is `nm` there,
 * and the normalized reading's bare-name scan catches it), so `"n"m` reaches
 * both readings as written. The loop's use-of-the-name scan reads the text
 * before quote removal and sees `n` and `m`, and the fused-option check needs
 * a `-` before the name. Only the body's rebinding-word check sees such a
 * builtin, so that check is not redundant: each row below is refused only
 * because of it (the loop word `build` is allowed, so a resolved `nm` would
 * let `run $nm` through). Killed by: dropping the body rebinding-word check,
 * and dropping any one builtin from it.
 *
 * Bash 5.3 (Git Bash) proof, `for nm in build; do <row>; echo $nm; done`:
 * `read "n"m` takes the line read, `printf -v "n"m %s EVIL`, `export
 * "n"m=EVIL` and `let "n"m=7` leave EVIL / EVIL / 7, `mapfile "n"m < f` sets
 * `${nm[0]}`, `compgen -V "n"m -W 'x y'` leaves x, `wait -p "n"m` and
 * `unset "n"m` leave it empty.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-r10-te10-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const REFUSED = /unresolvable shell variable/;
const RUN = 'bunx opencode-swarm run';
const Q = '"n"m';

const BUILTINS: [string, string][] = [
	['read', `read ${Q}`],
	['printf', `printf -v ${Q} %s x`],
	['mapfile', `mapfile ${Q}`],
	['readarray', `readarray ${Q}`],
	['getopts', `getopts a: ${Q} -a x`],
	['wait', `wait -p ${Q}`],
	['compgen', `compgen -V ${Q} -W x`],
	['export', `export ${Q}=x`],
	['readonly', `readonly ${Q}=x`],
	['let', `let ${Q}=7`],
	['unset', `unset ${Q}`],
];

describe('a builtin handed a quote-split loop name leaves it unresolved', () => {
	for (const [word, body] of BUILTINS) {
		test(word, async () => {
			const command = `for nm in build; do ${body}; ${RUN} $nm; done`;
			const row = await matrix.run(command);
			const shell = await gateOnCmdHost(matrix.workspace, command);
			for (const message of [row.architect, row.coder, shell]) {
				expect(message).not.toBeNull();
				expect(message).toMatch(REFUSED);
			}
		});
	}

	// Round 10 allowed this control (the name resolved). No loop name is
	// resolved since loop resolution was removed, so it is refused too.
	test('the same body without a rebinding builtin is refused too', async () => {
		const command = `for nm in build; do echo ${Q}; ${RUN} $nm; done`;
		const row = await matrix.run(command);
		const shell = await gateOnCmdHost(matrix.workspace, command);
		for (const message of [row.architect, row.coder, shell]) {
			expect(message).not.toBeNull();
			expect(message).toMatch(REFUSED);
		}
	});
});

/**
 * A `[` glob can spell a builtin: with a file named `printf` in the working
 * directory (an earlier statement can create it), `pri[n]tf -v "n"m %s x`
 * runs the builtin (Git Bash 5.3 prints [EVIL] for `$nm`). The name is quote
 * split, so only the glob check refuses these. Killed by: dropping the `[`
 * clause of the body glob check.
 */
describe('a `[` glob in the loop body leaves the name unresolved', () => {
	for (const body of [
		`pri[n]tf -v ${Q} %s x`,
		`re[a]d ${Q}`,
		`mapfi[l]e ${Q}`,
	]) {
		test(body, async () => {
			const command = `for nm in build; do ${body}; ${RUN} $nm; done`;
			const row = await matrix.run(command);
			const shell = await gateOnCmdHost(matrix.workspace, command);
			for (const message of [row.architect, row.coder, shell]) {
				expect(message).not.toBeNull();
				expect(message).toMatch(REFUSED);
			}
		});
	}
});

/**
 * The deciding-word check, rows the round-10 file does not reach.
 * - `$p run <human-only>`: a statement whose command word is `$p` and that
 *   holds no `opencode-swarm` text (`p='bunx opencode-swarm'` set elsewhere).
 *   Killed by: the `commandWord`-only start of the `$` scan.
 * - `bunx $p run acknowledge-spec-drift now`: the subcommand is a one-word
 *   human-only command followed by another word, so only the first-token
 *   lookup in `isHumanOnly` sees it. Killed by: dropping that lookup.
 * - `run config $x`, `run skill-opt $x`, ...: every human-only command whose
 *   first word starts a two-word one, not only `memory`. Killed by:
 *   hard-coding the first words.
 */
describe('the deciding words refuse an unresolved `$`', () => {
	const rows = [
		'$p run acknowledge-spec-drift',
		'$p run memory import',
		'bunx $p run acknowledge-spec-drift now',
		'bunx $p run full-auto on',
		`${RUN} config $x`,
		`${RUN} skill-opt $x`,
		`${RUN} harness-opt $x`,
		`${RUN} dataset $x`,
		`${RUN} knowledge $x`,
	];
	for (const command of rows) {
		test(command, async () => {
			const row = await matrix.run(command);
			const shell = await gateOnCmdHost(matrix.workspace, command);
			for (const message of [row.architect, row.coder, shell]) {
				expect(message).not.toBeNull();
				expect(message).toMatch(/unresolvable shell variable|human-only/);
			}
		});
	}
});

/**
 * A word elsewhere in the command that can set the name without the body
 * naming a builtin: `source ./s.sh` and `. ./s.sh` run a file that sets it,
 * `typeset "n"m=x` assigns it, an `alias r=read` (with `shopt -s
 * expand_aliases`) makes `r "n"m` a `read`, and a DEBUG `trap` runs before
 * every body command. Git Bash 5.3 leaves `$nm` as the file's / read / trap's
 * value for each of these (`echo "[$nm]"` prints [EVIL]); `enable -f` loads
 * a builtin from a library, which this host has none of to run. Killed by:
 * dropping `source`, `.`, `typeset`, `alias`, `trap` or `enable` from the
 * command-wide rebinding words.
 */
describe('a command-wide rebinding word leaves the loop name unresolved', () => {
	const rows = [
		`for nm in build; do source ./s.sh; ${RUN} $nm; done`,
		`for nm in build; do . ./s.sh; ${RUN} $nm; done`,
		`for nm in build; do typeset ${Q}=x; ${RUN} $nm; done`,
		`shopt -s expand_aliases\nalias r=read\nfor nm in build; do r ${Q}; ${RUN} $nm; done`,
		`trap 'read ${Q}' DEBUG\nfor nm in build; do :; ${RUN} $nm; done`,
		`enable -f ./b.so b\nfor nm in build; do b; ${RUN} $nm; done`,
	];
	for (const command of rows) {
		test(JSON.stringify(command), async () => {
			const row = await matrix.run(command);
			const shell = await gateOnCmdHost(matrix.workspace, command);
			for (const message of [row.architect, row.coder, shell]) {
				expect(message).not.toBeNull();
				expect(message).toMatch(REFUSED);
			}
		});
	}
});

/**
 * `${y}` in the loop body is an expansion the reading cannot follow: with
 * `y=read` set before the loop, `${y} "n"m` runs `read nm`. Killed by:
 * treating `${...}` as no `$`.
 */
describe('a braced expansion other than the loop name leaves it unresolved', () => {
	test('y=read; ${y} "n"m', async () => {
		const command = `y=read; for nm in build; do \${y} ${Q}; ${RUN} $nm; done`;
		const row = await matrix.run(command);
		const shell = await gateOnCmdHost(matrix.workspace, command);
		for (const message of [row.architect, row.coder, shell]) {
			expect(message).not.toBeNull();
			expect(message).toMatch(REFUSED);
		}
	});
});

/**
 * Names the loop reading keeps apart. A leading underscore does not make a
 * name special (`_c` resolves; only `_` itself is bash's), and a name with a
 * digit but no lowercase letter (`PS1`, `BASH_ARGV0`) stays unresolved, as
 * the lowercase rule documents. Killed by: denying a leading `_` outright,
 * and by counting a digit as a lowercase letter.
 */
describe('which names resolve', () => {
	// Round 10 allowed this row (`_c` resolved); no loop name resolves now.
	test('a leading underscore with a lowercase letter is refused', async () => {
		const command = 'for _c in build; do npm run $_c; done';
		const row = await matrix.run(command);
		const shell = await gateOnCmdHost(matrix.workspace, command);
		for (const message of [row.architect, row.coder, shell]) {
			expect(message).not.toBeNull();
			expect(message).toMatch(REFUSED);
		}
	});
	for (const name of ['PS1', 'BASH_ARGV0', 'A1']) {
		test(`${name} (digit, no lowercase letter) stays unresolved`, async () => {
			const command = `for ${name} in build; do ${RUN} $${name}; done`;
			const row = await matrix.run(command);
			const shell = await gateOnCmdHost(matrix.workspace, command);
			for (const message of [row.architect, row.coder, shell]) {
				expect(message).not.toBeNull();
				expect(message).toMatch(REFUSED);
			}
		});
	}
});
