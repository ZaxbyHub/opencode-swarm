/**
 * PR #4160 round 9 pins: loops behind text normalization changes.
 *
 * Loop-variable resolution was removed after PR #4160 merged (#4082
 * follow-up): the gate reads no `$NAME` as its loop word, so a `for` loop
 * whose subcommand is its variable is refused with the "use a literal
 * subcommand" message, like `npm run $x`. Rows that pinned an allow of a
 * resolved loop now pin that refusal. Explain has never run the gate's
 * unresolvable-runner check, so such a row is BBAA|B; rows that were BBBB|B
 * only because a resolved copy reached a human-only command are BBAA|B now
 * (the gates still refuse).
 *
 * Round 9 had found that normalization makes a `#` that starts a word where
 * bash sees none (`""#x`, `''#x`, `＃`, `﹟`, `；#x`, `｀#x`, a no-break space
 * before `#`), which hid the human-only statement after it. These rows, the
 * te9 hidden-statement rows and the te9 finding stay as refusal pins.
 *
 * Each row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-r9-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const UNRESOLVABLE = /unresolvable shell variable/;
/** The gates refuse on the runner check or on the human-only copy. */
const REFUSED =
	/unresolvable shell variable|"acknowledge-spec-drift" is a human-only swarm command/;
const HUMAN_ONLY = /"acknowledge-spec-drift" is a human-only swarm command/;

/** `AAAA|A`: architect, coder, explain, explain --scope src | cmd.exe shell. */
async function cells(command: string) {
	const row = await matrix.run(command);
	const shell = await gateOnCmdHost(matrix.workspace, command);
	const gate = (m: string | null) => (m === null ? 'A' : 'B');
	const explain = (d: string) => (d === 'block' ? 'B' : 'A');
	return {
		verdict: `${gate(row.architect)}${gate(row.coder)}${explain(row.explain.decision)}${explain(row.explainScoped.decision)}|${gate(shell)}`,
		messages: [row.architect, row.coder, shell].filter(
			(m): m is string => m !== null,
		),
	};
}

async function expectCells(
	command: string,
	verdict: string,
	reason?: RegExp,
): Promise<void> {
	const got = await cells(command);
	expect({ command, verdict: got.verdict }).toEqual({ command, verdict });
	if (reason)
		for (const message of got.messages) expect(message).toMatch(reason);
}

const RUN = 'bunx opencode-swarm run $c';
const LOOP = 'for c in acknowledge-spec-drift; do ';

/** [command, cells, reason]; main / r7 / r8 in comments. */
const ROWS: [string, string, RegExp?][] = [
	// a line bash runs behind a `#` only normalization makes:
	// main BBAA|B, r7 BBAA|B, r8 AAAA|A
	[`${LOOP}echo; ""#x; ${RUN}\ndone`, 'BBAA|B', REFUSED],
	[`${LOOP}echo; ''#x; ${RUN}\ndone`, 'BBAA|B', REFUSED],
	[`${LOOP}echo; ＃ x; ${RUN}\ndone`, 'BBAA|B', REFUSED],
	[`${LOOP}echo ＃; ${RUN}\ndone`, 'BBAA|B', REFUSED],
	[`${LOOP}echo; ；#x; ${RUN}\ndone`, 'BBAA|B', REFUSED],
	[`${LOOP}echo; ﹟ x; ${RUN}\ndone`, 'BBAA|B', REFUSED],
	[`${LOOP}echo; ｀#x; ${RUN}\ndone`, 'BBAA|B', REFUSED],
	[`${LOOP}echo\u00a0#x; ${RUN}\ndone`, 'BBAA|B', REFUSED],
	[`${LOOP}echo; ""#x; ${RUN}\r\ndone`, 'BBAA|B', REFUSED],
	// the subcommand through the variable: main AAAA|A, r7 AAAA|A, r8 AAAA|A; since round
	// 10 the gates refuse the unresolved `$c` there before the copy
	[
		'for c in run; do echo; ""#x; bunx opencode-swarm $c acknowledge-spec-drift\ndone',
		'BBAA|B',
		REFUSED,
	],

	// parentheses only normalization makes; the first four are BBBB|B at
	// main, r7 and r8
	[`""(for c in acknowledge-spec-drift; do ${RUN}; done)`, 'BBBB|B', REFUSED],
	[`（for c in acknowledge-spec-drift; do ${RUN}; done）`, 'BBBB|B', REFUSED],
	[`(for c in acknowledge-spec-drift; do ${RUN}; done）`, 'BBBB|B', REFUSED],
	['（cd web && for c in build test; do npm run $c; done）', 'BBBB|B', REFUSED],
	// `⑴` is `(1)` after NFKC: main AAAA|A, r7 BBAA|B, r8 BBBB|B
	[`⑴; for c in acknowledge-spec-drift; do ${RUN}; done`, 'BBAA|B', REFUSED],

	// CRLF line ends: main AAAA|A, r7 BBAA|B, r8 as head
	['for c in build test; do npm run $c\r\ndone', 'BBAA|B', UNRESOLVABLE],
	['for c in build test; do npm run $c # x\r\ndone', 'BBAA|B', UNRESOLVABLE],
	// since round 11 the gates may refuse the unresolved word first
	[`${LOOP}${RUN}\r\ndone`, 'BBAA|B', REFUSED],

	// a variable subcommand: main AAAA|A, r7 BBAA|B, r8 to 11 AAAA|A
	['for c in build test; do npm run $c; done # all', 'BBAA|B', UNRESOLVABLE],
	[
		'(cd web && for c in build test; do npm run $c; done)',
		'BBAA|B',
		UNRESOLVABLE,
	],
	['for c in build test; do npm run $c; done', 'BBAA|B', UNRESOLVABLE],

	// a comment in a command normalization changes stays unread (round 7's
	// refusal): main AAAA|A, r7 BBAA|B, r8 AAAA|A
	['for c in build test; do npm run $c; done # ｘ', 'BBAA|B', UNRESOLVABLE],
	['for c in build test; do npm run "" $c; done # all', 'BBAA|B', UNRESOLVABLE],
	// NFKC makes `⑴` a subshell pair `(1)`; bash runs a command named `⑴`
	['for c in build test; do npm run $c; done; ⑴', 'BBAA|B', UNRESOLVABLE],
];

describe('comments and subshells are read only in the raw command', () => {
	for (const [command, verdict, reason] of ROWS) {
		test(`${verdict}: ${JSON.stringify(command)}`, async () => {
			await expectCells(command, verdict, reason);
		});
	}
});

/**
 * te9 pins: a hidden statement behind `""#x` that spells a word with an
 * empty quote pair, and the te9 finding (a loop the reading left unread).
 * Refused on the architect gate, the coder gate and the cmd.exe `shell` gate.
 */
const HIDDEN_ROWS: string[] = [
	'for c in run; do echo; ""#x; bunx opencode-swarm $c acknowledge-spec""-drift\ndone',
	'for c in run; do echo; ""#x; bunx opencode-swarm $c ""acknowledge-spec-drift\ndone',
	'for c in run; do echo; ""#x; "bunx" opencode-swarm $c acknowledge-spec-drift\ndone',
	'for c in run; do echo; ""#x; bunx opencode-swarm ""$c acknowledge-spec-drift\ndone',
	'for c in run; do echo; ""#x; bunx opencode-swarm $c "acknowledge-spec-drift"\ndone',
	'for c in acknowledge-spec-drift; do echo; ""#x; bunx opencode-swarm ru""n $c\ndone',
	'for c in acknowledge-spec-drift; do echo; ""#x; bun""x opencode-swarm run $c\ndone',
	'for c in run; do echo; ""#x; bunx opencode-swarm $c acknowledge-spec-drift #\ndone',
	'for c in run; do echo; ""#x; (bunx opencode-swarm $c acknowledge-spec-drift)\ndone',
	'for c in run; do bunx opencode-swarm $c acknowledge-spec-drift; echo `x`; done',
];

describe('a hidden statement is refused on every gate', () => {
	for (const command of HIDDEN_ROWS) {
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
