/**
 * #4220 review rows: places where the human-only check stopped reading and the
 * command was allowed. A limit, or a runner form that the check does not know,
 * must not hide a call whose subcommand is a glob or a brace list.
 *
 * The allowed rows name the CLI, or are over a limit, but hold no such call.
 * They are judged for a refusal by the human-only check only, because some of
 * them are refused by other rules (a path outside the workspace, `rm`).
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
	cellsFor,
	disposeCells,
	oneLine,
	refusedVerdict,
} from '../../../helpers/human-only-cells-4220';

// Five gate calls for each row; the first one loads the parser.
setDefaultTimeout(30_000);
afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const REPO = '/e/ZCode/opencode-swarm';
const five = (command: string): string => `${'winpty '.repeat(5)}${command}`;

type Group = [group: string, refused: string[], allowed: string[]];

const GROUPS: Group[] = [
	[
		// security-trust-02 and -07
		'runner option',
		[
			'npx --registry https://r.test opencode-swarm run rese?',
			'npx --cache ./c opencode-swarm@latest run {reset,x}',
			`bunx ${'-y '.repeat(65)}opencode-swarm run rese?`,
			'npx --cache workspace opencode-swarm run {reset,x}',
			'npx --cache opencode-swarm opencode-swarm run {reset,x}',
		],
		[
			'npx --registry https://r.test opencode-swarm run status',
			'npx --registry https://r.test opencode-swarm run statu?',
			'npx prettier --write opencode-swarm *',
			'npx -y rimraf opencode-swarm *',
			'npm pack opencode-swarm *',
			'npm ls opencode-swarm r*',
			'npx rg opencode-swarm run*',
			// The name is the value of an option, and `run` belongs to the runner.
			`xargs -n1 bun --cwd ${REPO} run`,
			`xargs -I{} npm --prefix=${REPO} run {}`,
			'xargs -n1 pnpm --filter opencode-swarm run',
			'xargs -n1 yarn workspace opencode-swarm run',
		],
	],
	[
		// security-trust-06
		'carrier depth',
		[
			five('opencode-swarm run rese?'),
			five('bunx opencode-swarm run rese?'),
			five('eval "opencode-swarm run rese?"'),
			five('xargs opencode-swarm run'),
			five(five('xargs opencode-swarm run')),
			five(`winpty bash -c 'opencode-swarm run rese?'`),
		],
		[
			five('opencode-swarm run status'),
			five(`ls ${REPO}`),
			five(`ls ${REPO}/*`),
			five(`bash ${REPO}/scripts/run-reset.sh *`),
		],
	],
	[
		// untrusted-input-boundaries-06
		'call in one long list',
		[
			'{bunx,opencode-swarm,run,reset,{1..300}}',
			'bunx {opencode-swarm,run,reset,{1..300}}',
		],
		[
			`touch ${REPO}/tmp/f{1..300}.txt`,
			'cp ~/opencode-swarm/logs/run-{001..600}.log out/',
			`rm -f ${REPO}/.cache/{1..500}`,
			`echo ${REPO}/run/reset-{1..300}`,
		],
	],
	[
		// security-trust-08
		'runner form',
		[
			"npx -c 'opencode-swarm run rese?'",
			"npx -y --call 'opencode-swarm run rese?'",
			"npx --call='opencode-swarm run rese?'",
			"npm exec -c 'opencode-swarm run rese?'",
			"npm x -c 'echo a; opencode-swarm run rese?'",
			'deno run -A npm:opencode-swarm run rese?',
			'deno run -A npm:opencode-swarm@latest run {reset,x}',
		],
		[
			"npx -c 'opencode-swarm run status'",
			"npm exec -c 'ls src/*'",
			'npx eslint -c opencode-swarm.config.js src/*',
			'npm run build -- -c opencode-swarm run-*',
			'deno run -A npm:opencode-swarm run status',
			'deno run -A npm:prettier opencode-swarm *',
		],
	],
];

/** The cells that the human-only check refuses. */
async function humanOnlyCells(command: string): Promise<string> {
	const { reasons } = await cellsFor(command);
	return reasons
		.filter(({ reason }) => /human[_ -]only/i.test(reason))
		.map(({ cell, reason }) => `${cell}: ${oneLine(reason)}`)
		.join(' / ');
}

test('row counts: every row of each group is judged', () => {
	const counts = GROUPS.map((g) => [g[1].length, g[2].length]);
	expect(counts).toEqual([
		[5, 11],
		[6, 4],
		[2, 4],
		[7, 6],
	]);
});

for (const [group, refused, allowed] of GROUPS) {
	describe(`${group}: refused by the human-only check`, () => {
		for (const command of refused) {
			test(command, async () => {
				expect(await refusedVerdict(group, 'row', command)).toBe(
					`${group} REFUSED row`,
				);
			});
		}
	});
	describe(`${group}: not refused by the human-only check`, () => {
		for (const command of allowed) {
			test(command, async () => {
				expect(await humanOnlyCells(command)).toBe('');
			});
		}
	});
}

describe('a list of names that is too long to read', () => {
	// correctness-state-06: such a list counted as a list without any name.
	test('is refused in all cells, and the text names no variable', async () => {
		const { cells, reasons } = await cellsFor('unset {a..z}{a..z}');
		expect(cells).toBe('BBBB|B');
		for (const { reason } of reasons) {
			expect(reason).toContain('human-only check cannot read');
			expect(reason).not.toContain('SWARM_');
		}
	});
	for (const command of ['unset v{1..300}', 'unset v{1..300}_{a,b}']) {
		test(`${command} stays allowed`, async () => {
			expect((await cellsFor(command)).cells).toBe('AAAA|A');
		});
	}
});
