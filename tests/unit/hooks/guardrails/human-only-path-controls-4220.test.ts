/**
 * #4220 AC9, extra controls: commands that name the CLI's own checkout or
 * sources without calling a human-only subcommand stay allowed by the gate
 * and by explain, in all five cells. Green at base and after the fix. No
 * command is executed; each is passed as text.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	allowedVerdict,
	disposeCells,
} from '../../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const REPO = '/e/ZCode/opencode-swarm';

const CONTROLS: [id: string, command: string][] = [
	['brace-after-cli-path', 'wc -l src/cli/index.ts src/{index,state}.ts'],
	['brace-under-checkout', `bunx biome check ${REPO}/src/{cli,hooks}`],
	[
		'root-var-checkout',
		`ROOT=${REPO}; $ROOT/node_modules/.bin/biome ci src/config; bun run typecheck`,
	],
	[
		'xargs-grep-cli-path',
		'rg -l isTTY src | xargs grep -n override src/cli/index.ts',
	],
	['xargs-0-grep-name', 'rg -l x src | xargs -0 grep -l opencode-swarm'],
	[
		'find-grep-plus-name',
		'find . -name "*.ts" -exec grep -l opencode-swarm {} +',
	],
	['env-i-checkout', `env -i bash -c "cd ${REPO} && bun test"`],
	['git-C-checkout', `git -C ${REPO} log --oneline -5`],
	['cd-checkout', `cd ${REPO} && bun run lint && git status`],
	['trap-cleanup', "trap 'rm -f out.txt' EXIT"],
];

describe('#4220 AC9 controls: paths and names are not calls', () => {
	for (const [id, command] of CONTROLS) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await allowedVerdict('AC9', id, command)).toBe(
				`AC9 ALLOWED ${id}`,
			);
		});
	}
});
