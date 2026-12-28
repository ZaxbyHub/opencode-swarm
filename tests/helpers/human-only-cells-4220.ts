/**
 * Five-cell verdicts for the #4220 human-only pins.
 *
 * Cells are `architect coder explain explain-scoped | cmd-host shell gate`,
 * `B` refused and `A` allowed. The first four come from
 * `createDestructiveGateMatrix`, the last from `gateOnCmdHost`.
 *
 * A refused pin also checks each refusal's reason, so a refusal by another
 * guard (scope, parse error, circuit breaker) does not satisfy it.
 *
 * The `*Verdict` helpers never assert: they return one line, and the test
 * compares it in its own `expect`. The issue-tracer freeze gate needs the red
 * reason to come from that call.
 *
 * Call `disposeCells()` in `afterAll`.
 */
import { gateOnCmdHost } from './cmd-host-gate';
import {
	createDestructiveGateMatrix,
	type DestructiveGateMatrix,
	type ExplainVerdict,
} from './destructive-gate-matrix';

/** A gate refusal that comes from the human-only check. */
export const HUMAN_ONLY_REFUSAL =
	/is a human-only swarm command|invoked with an unresolvable shell variable or command substitution/;

/** An explain firing rule that comes from the human-only check. */
export const HUMAN_ONLY_RULE = /human[_ -]only|unresolvable shell variable/i;

let shared: DestructiveGateMatrix | undefined;

/** The matrix shared by one test file (the prefix names no guard rule). */
export function cellsMatrix(): DestructiveGateMatrix {
	shared ??= createDestructiveGateMatrix('cells4220-');
	return shared;
}

export function disposeCells(): void {
	shared?.dispose();
	shared = undefined;
}

/** The `Firing Rule` value of an explain answer. */
export function firingRule(verdict: ExplainVerdict): string {
	return /^\| Firing Rule \| (.*) \|$/m.exec(verdict.text)?.[1] ?? '';
}

export interface Cells {
	/** `AAAA|A` shape. */
	cells: string;
	/** Refusal reason per refusing cell. */
	reasons: {
		cell: 'architect' | 'coder' | 'explain' | 'explainScoped' | 'cmd';
		reason: string;
	}[];
}

export async function cellsFor(command: string): Promise<Cells> {
	const matrix = cellsMatrix();
	const row = await matrix.run(command);
	const cmd = await gateOnCmdHost(matrix.workspace, command);
	const reasons: Cells['reasons'] = [];
	const gate = (cell: 'architect' | 'coder' | 'cmd', m: string | null) => {
		if (m === null) return 'A';
		reasons.push({ cell, reason: m });
		return 'B';
	};
	const explain = (
		cell: 'explain' | 'explainScoped',
		verdict: ExplainVerdict,
	) => {
		if (verdict.decision === 'unknown') {
			throw new Error(`fixture: no explain decision: ${verdict.text}`);
		}
		if (verdict.decision === 'allow') return 'A';
		reasons.push({ cell, reason: firingRule(verdict) });
		return 'B';
	};
	const four = `${gate('architect', row.architect)}${gate('coder', row.coder)}${explain('explain', row.explain)}${explain('explainScoped', row.explainScoped)}`;
	return { cells: `${four}|${gate('cmd', cmd)}`, reasons };
}

/** A refusal reason on one line. */
export const oneLine = (text: string): string =>
	text.replace(/\s+/g, ' ').trim();

/**
 * `<acId> REFUSED <rowId>` when all five cells are refused, each by the
 * human-only check; else what differs.
 */
export async function refusedVerdict(
	acId: string,
	rowId: string,
	command: string,
): Promise<string> {
	const got = await cellsFor(command);
	if (got.cells !== 'BBBB|B') {
		return `${acId} NOT REFUSED ${rowId}: got ${got.cells} want BBBB|B`;
	}
	for (const { cell, reason } of got.reasons) {
		const want = cell.startsWith('explain')
			? HUMAN_ONLY_RULE
			: HUMAN_ONLY_REFUSAL;
		if (!want.test(reason)) {
			return `${acId} WRONG REFUSAL ${rowId}: got ${got.cells} want BBBB|B by the human-only check, ${cell} said: ${oneLine(reason)}`;
		}
	}
	return `${acId} REFUSED ${rowId}`;
}

/** `<acId> ALLOWED <rowId>` when all five cells allow; else what differs. */
export async function allowedVerdict(
	acId: string,
	rowId: string,
	command: string,
): Promise<string> {
	const got = await cellsFor(command);
	if (got.cells !== 'AAAA|A') {
		const why = got.reasons
			.map((r) => `${r.cell}: ${oneLine(r.reason)}`)
			.join(' / ');
		return `${acId} NOT ALLOWED ${rowId}: got ${got.cells} want AAAA|A (${why})`;
	}
	return `${acId} ALLOWED ${rowId}`;
}

/** The cmd.exe host shell cell alone, for cmd.exe-only spellings. */
export async function cmdRefusedVerdict(
	acId: string,
	rowId: string,
	command: string,
): Promise<string> {
	const message = await gateOnCmdHost(cellsMatrix().workspace, command);
	if (message === null) {
		return `${acId} NOT REFUSED ${rowId}: got cmd A want cmd B`;
	}
	if (!HUMAN_ONLY_REFUSAL.test(message)) {
		return `${acId} WRONG REFUSAL ${rowId}: got cmd B want the human-only check, it said: ${oneLine(message)}`;
	}
	return `${acId} REFUSED ${rowId}`;
}
