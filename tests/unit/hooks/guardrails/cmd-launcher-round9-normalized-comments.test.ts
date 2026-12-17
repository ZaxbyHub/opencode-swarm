/**
 * PR #4160 round 9: the literal `for` loop reading blanks a comment or a
 * subshell pair only in the raw command bash runs.
 *
 * Round 8 read comments in the normalized text, and normalization makes a
 * `#` that starts a word where bash sees none: `""#x` and `''#x` (empty
 * quote pairs are collapsed), `＃` and `﹟` (NFKC), `；#x` (NFKC makes the
 * `;`), `｀#x` (NFKC makes a backtick, then the backtick is stripped), and a
 * no-break space before `#` (NFKC makes a space). The reading blanked the
 * rest of the line, so the copy `bunx opencode-swarm run acknowledge-spec-drift`
 * was never built while `c` still counted as resolved: the gate allowed a
 * human-only command bash runs. Now:
 *
 * - comments and the subshell pair are read only when the caller passed the
 *   raw command and normalization left it unchanged; otherwise a `#` that
 *   starts a word or any parenthesis leaves the loop unread, as in round 7;
 * - the raw reading's copies are always checked, as written and normalized,
 *   so a difference between the two readings can only add refusals.
 *
 * Each row gives the four bash-tool cells (architect gate, coder gate,
 * explain, explain --scope src) and the `shell` tool gate on a cmd.exe host.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
	dcCollectSegmentOccurrences,
	dcNormalizeCommand,
} from '../../../../src/hooks/guardrails/destructive-command';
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
	[`${LOOP}echo; ""#x; ${RUN}\ndone`, 'BBBB|B', REFUSED],
	[`${LOOP}echo; ''#x; ${RUN}\ndone`, 'BBBB|B', REFUSED],
	[`${LOOP}echo; ＃ x; ${RUN}\ndone`, 'BBBB|B', REFUSED],
	[`${LOOP}echo ＃; ${RUN}\ndone`, 'BBBB|B', REFUSED],
	[`${LOOP}echo; ；#x; ${RUN}\ndone`, 'BBBB|B', REFUSED],
	[`${LOOP}echo; ﹟ x; ${RUN}\ndone`, 'BBBB|B', REFUSED],
	[`${LOOP}echo; ｀#x; ${RUN}\ndone`, 'BBBB|B', REFUSED],
	[`${LOOP}echo\u00a0#x; ${RUN}\ndone`, 'BBBB|B', REFUSED],
	[`${LOOP}echo; ""#x; ${RUN}\r\ndone`, 'BBBB|B', REFUSED],
	// the subcommand through the variable: main AAAA|A, r7 AAAA|A, r8 AAAA|A; since round
	// 10 the gates refuse the unresolved `$c` there before the copy
	[
		'for c in run; do echo; ""#x; bunx opencode-swarm $c acknowledge-spec-drift\ndone',
		'BBBB|B',
		REFUSED,
	],

	// parentheses only normalization makes; the first four are BBBB|B at
	// main, r7 and r8
	[`""(for c in acknowledge-spec-drift; do ${RUN}; done)`, 'BBBB|B', REFUSED],
	[`（for c in acknowledge-spec-drift; do ${RUN}; done）`, 'BBBB|B', REFUSED],
	[`(for c in acknowledge-spec-drift; do ${RUN}; done）`, 'BBBB|B', REFUSED],
	['（cd web && for c in build test; do npm run $c; done）', 'BBBB|B', REFUSED],
	// `⑴` is `(1)` after NFKC: main AAAA|A, r7 BBAA|B, r8 BBBB|B
	[`⑴; for c in acknowledge-spec-drift; do ${RUN}; done`, 'BBBB|B', REFUSED],

	// CRLF line ends: main AAAA|A, r7 BBAA|B, r8 as head
	['for c in build test; do npm run $c\r\ndone', 'AAAA|A'],
	['for c in build test; do npm run $c # x\r\ndone', 'AAAA|A'],
	// since round 11 the gates may refuse the unresolved word first
	[`${LOOP}${RUN}\r\ndone`, 'BBBB|B', REFUSED],

	// still allowed: main AAAA|A, r7 BBAA|B, r8 AAAA|A
	['for c in build test; do npm run $c; done # all', 'AAAA|A'],
	['(cd web && for c in build test; do npm run $c; done)', 'AAAA|A'],
	['for c in build test; do npm run $c; done', 'AAAA|A'],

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

describe('the collector reads comments only in text it knows bash runs', () => {
	const command = 'for c in build test; do npm run $c; done # all';
	test('with the raw command, the comment is read and `c` resolves', () => {
		const collected = dcCollectSegmentOccurrences(
			dcNormalizeCommand(command),
			process.cwd(),
			command,
		);
		expect([...collected.loopResolvedVars]).toEqual(['c']);
	});
	test('without it, the comment leaves the loop unread', () => {
		const collected = dcCollectSegmentOccurrences(command, process.cwd());
		expect([...collected.loopResolvedVars]).toEqual([]);
	});
	test("the raw reading's copies are checked when the normalized reading is unread", () => {
		const raw = `${LOOP}echo; ""#x; ${RUN}\ndone`;
		const collected = dcCollectSegmentOccurrences(
			dcNormalizeCommand(raw),
			process.cwd(),
			raw,
		);
		expect([...collected.loopResolvedVars]).toEqual([]);
		expect(collected.occurrences.map((o) => o.segment)).toContain(
			'bunx opencode-swarm run acknowledge-spec-drift',
		);
	});
});
