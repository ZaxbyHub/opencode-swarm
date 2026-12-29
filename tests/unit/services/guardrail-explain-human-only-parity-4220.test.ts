/**
 * #4220 AC3: `/swarm guardrail explain` returns the gate's human-only verdict,
 * with and without a scope, and on a cmd.exe host. Each row must be refused by
 * the gate, refused by explain, and explain must give the human-only reason
 * (with the subcommand the gate names). Red at base except for the rows explain
 * already reads; green after the fix.
 *
 * The redirect rows cover each form `shell-redirect-strip.ts` removes. File
 * targets are `/dev/null` or a handle, so no scope rule decides them.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
	recordObservedHostShell,
	resetObservedHostShell,
} from '../../../src/hooks/shell-executor-context';
import { CMD_EXE_HOST_SHELL, gateOnCmdHost } from '../../helpers/cmd-host-gate';
import type { ExplainVerdict } from '../../helpers/destructive-gate-matrix';
import {
	cellsMatrix,
	disposeCells,
	firingRule,
	HUMAN_ONLY_REFUSAL,
	HUMAN_ONLY_RULE,
	oneLine,
} from '../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const A = 'acknowledge-spec-drift';
const R = 'bunx opencode-swarm run';

type Row = [id: string, command: string];

const PARITY_ROWS: Row[] = [
	['E1-dup-handle', `${R} 2>&1 ${A}`],
	['E2-and-redirect', `${R} &>/dev/null ${A}`],
	['E3-named-close', `${R} {fd}>&- ${A}`],
	['E4-procsub-in', `${R} < <(true;true) ${A}`],
	['E5-out', `${R} >/dev/null ${A}`],
	['E6-quoted', `${R} "${A}"`],
	['E7-variable', `c=${A}; ${R} $c`],
	['E8-path-prefix', `/usr/local/bin/bunx opencode-swarm run ${A}`],
	['E9-unresolved', `${R} $x`],
	['out-spaced', `${R} 2> /dev/null ${A}`],
	['append', `${R} >>/dev/null ${A}`],
	['handle-append', `${R} 2>>/dev/null ${A}`],
	['clobber', `${R} >|/dev/null ${A}`],
	['and-append', `${R} &>>/dev/null ${A}`],
	['out-dup', `${R} >&2 ${A}`],
	['one-to-two', `${R} 1>&2 ${A}`],
	['input', `${R} <in.txt ${A}`],
	['read-write', `${R} <>/dev/null ${A}`],
	['input-dup', `${R} <&0 ${A}`],
	['input-close', `${R} 0<&- ${A}`],
	['output-close', `${R} 2>&- ${A}`],
	['here-string', `${R} <<<x ${A}`],
	['here-document', `${R} <<EOF ${A}\nEOF`],
	['here-document-dash', `${R} <<-'EOF' ${A}\nEOF`],
	['quoted-target', `${R} >"/dev/null" ${A}`],
	['named-out', `${R} {fd}>/dev/null ${A}`],
	['named-in-close', `${R} {fd}<&- ${A}`],
	['procsub-out', `${R} > >(cat) ${A}`],
	['leading', `2>&1 ${R} ${A}`],
	['before-cli-name', `bunx 2>&1 opencode-swarm run ${A}`],
	['before-run', `bunx opencode-swarm 2>&1 run ${A}`],
	['inside-two-word', `${R} memory 2>&1 import`],
	['before-variable', `${R} 2>&1 $x`],
];

/** The AC1 published spellings (and the backslash pair). */
const PUBLISHED_ROWS: Row[] = [
	['S1', `IFS=y; c=bunxyopencode-swarmyrunyacknowledge-spec-drift; $c`],
	['S2', `${R} acknowledge-spec-dr?ft`],
	['S3', String.raw`find . -maxdepth 0 -exec ${R} ${A} \;`],
	['S4', `echo ${A} | xargs ${R}`],
	['S5', `script -qc '${R} ${A}'`],
	['S6a', `export C='${R} ${A}'`],
	['S7a', `n=C; export "$n=${R} ${A}"`],
	['S7b', `${R} $X`],
	['S8a', String.raw`${R} acknowledge\-spec-drift`],
	['S8b', String.raw`${R} a\cknowledge-spec-drift`],
];

/** What differs, or null when explain refuses for the gate's reason. */
function parityProblem(
	id: string,
	where: string,
	gate: string | null,
	explain: ExplainVerdict,
): string | null {
	if (gate === null || !HUMAN_ONLY_REFUSAL.test(gate)) {
		return `AC3 NOT REFUSED ${id} (${where} gate): got ${gate === null ? 'allowed' : oneLine(gate)}`;
	}
	if (explain.decision !== 'block') {
		return `AC3 PARITY ${id} (${where}): gate refuses, explain says ${explain.decision}`;
	}
	const named = /"([^"]+)" is a human-only swarm command and/.exec(gate)?.[1];
	const rule = firingRule(explain);
	const matches =
		named === undefined
			? HUMAN_ONLY_RULE.test(rule)
			: rule.includes(`"${named}" is a human-only swarm command`);
	return matches
		? null
		: `AC3 PARITY ${id} (${where}): explain refuses for another reason: ${oneLine(rule)}`;
}

/** `AC3 MATCHED <id>`, or the first difference (unscoped, then scoped). */
async function matchVerdict(
	id: string,
	where: string,
	gate: string | null,
	command: string,
): Promise<string> {
	const matrix = cellsMatrix();
	const plain = await matrix.explain(command, false);
	const problem = parityProblem(id, where, gate, plain);
	if (problem !== null) return problem;
	const scoped = await matrix.explain(command, true);
	return (
		parityProblem(id, `${where} scoped`, gate, scoped) ?? `AC3 MATCHED ${id}`
	);
}

async function parityVerdict(id: string, command: string): Promise<string> {
	const gate = await cellsMatrix().gate(command, 'architect');
	return matchVerdict(id, 'bash', gate, command);
}

async function cmdParityVerdict(id: string, command: string): Promise<string> {
	const gate = await gateOnCmdHost(cellsMatrix().workspace, command);
	recordObservedHostShell(CMD_EXE_HOST_SHELL);
	try {
		return await matchVerdict(id, 'cmd', gate, command);
	} finally {
		resetObservedHostShell();
	}
}

describe('AC3 explain matches the gate on redirects and spellings', () => {
	for (const [id, command] of PARITY_ROWS) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await parityVerdict(id, command)).toBe(`AC3 MATCHED ${id}`);
		});
	}
});

describe('AC3 explain matches the gate on the published spellings', () => {
	for (const [id, command] of PUBLISHED_ROWS) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await parityVerdict(id, command)).toBe(`AC3 MATCHED ${id}`);
		});
	}
});

describe('AC3 explain matches the gate on a cmd.exe host', () => {
	for (const [id, command] of [...PARITY_ROWS, ...PUBLISHED_ROWS]) {
		test(`cmd ${id}: ${JSON.stringify(command)}`, async () => {
			expect(await cmdParityVerdict(id, command)).toBe(`AC3 MATCHED ${id}`);
		});
	}
});
