/**
 * #4220 AC9: ordinary commands stay allowed in all five cells. Green at base
 * and after the fix. Refusals that must be kept are in
 * `human-only-kept-refusals-4220.test.ts`.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	allowedVerdict,
	cellsFor,
	disposeCells,
	HUMAN_ONLY_REFUSAL,
} from '../../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const A = 'acknowledge-spec-drift';
const R = 'bunx opencode-swarm run';

type Row = [id: string, command: string];

const CONTROLS: Row[] = [
	['status', `${R} status`],
	['status-redirect', `${R} status 2>&1`],
	['status-quoted', `${R} "status"`],
	['commit-message', `git commit -m "document ${R} ${A}"`],
	['commit-message-assignment', `git commit -m "document X='${R} reset'"`],
	['echo-mention', `echo "${R} ${A}"`],
	['grep-name', `grep -rn ${A} src`],
	['grep-override', 'grep SWARM_ALLOW_HUMAN_ONLY_CLI src/cli/index.ts'],
	['find-grep', String.raw`find . -name '*.ts' -exec grep -l foo {} \;`],
	['find-status', String.raw`find . -exec ${R} status \;`],
	['find-wc-plus', 'find . -exec wc -l {} +'],
	['find-sh-c', String.raw`find . -exec sh -c 'echo "$1"' _ {} \;`],
	['find-name-glob', `find . -name '*.md'`],
	['xargs-status', `echo x | xargs ${R} status`],
	['ls-glob', 'ls src/*.ts'],
	['status-glob', `${R} status src/*.ts`],
	['evidence-glob', `${R} evidence 1.*`],
	['knowledge-list', `${R} knowledge list`],
	['memory-status', `${R} memory status`],
	['var-command-status', `c='${R} status'; $c`],
	['export-status', `export C='${R} status'`],
	['node-dist-status', 'node dist/cli/index.js run status'],
	['script-bun-test', `script -qc 'bun test'`],
	['line-continuation', 'grep -rn foo \\\n  src'],
	['grep-backslash', String.raw`grep 'a\.b' file`],
	['quoted-glob', `grep -rn 'acknowledge*' src`],
	['editor-var', '"$EDITOR" file'],
	['pager-var', '$PAGER file'],
	['eval-ssh-agent', 'eval "$(ssh-agent -s)"'],
	['ifs-read', 'IFS=,; read -r a b'],
];

describe('AC9 ordinary commands stay allowed', () => {
	for (const [id, command] of CONTROLS) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await allowedVerdict('AC9', id, command)).toBe(
				`AC9 ALLOWED ${id}`,
			);
		});
	}
});

// The coder cell of `xargs grep` is refused at base by the sandbox wrapper
// circuit breaker, not by the human-only check, so it is not pinned.
describe('AC9 ordinary xargs use', () => {
	test('xargs-grep: "ls | xargs grep foo"', async () => {
		const got = await cellsFor('ls | xargs grep foo');
		expect(got.reasons.filter((r) => r.cell !== 'coder')).toEqual([]);
		for (const { reason } of got.reasons) {
			expect(reason).not.toMatch(HUMAN_ONLY_REFUSAL);
		}
	});
});
