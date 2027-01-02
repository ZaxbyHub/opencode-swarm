/** Blocks that a repair sets for other sessions (#4386). */
import * as fs from 'node:fs';
import {
	_internals,
	type CommitDisplayedMembershipInput,
	type ReceiptMembership,
	type ReceiptOutcome,
	type ReceiptRepairUncertainty,
	validateAndCommitTerminalBatch,
} from '../../src/hooks/knowledge-receipt-ledger.js';
import { JOURNAL, receiptFile, show, unwrap } from './receipt-ledger-4328.js';
import { PHASE, readJournal } from './receipt-repair-4364.js';

/** The open directive that every dropped part of these tests holds. */
export const CONTROL = 'control';

/** Show one critical architect directive in phase 1. */
export const showOpen = (
	directory: string,
	session_id: string,
	input: Partial<CommitDisplayedMembershipInput> = {},
): Promise<ReceiptMembership[]> =>
	show(directory, {
		trace_id: `${session_id}-trace`,
		session_id,
		phase: PHASE,
		phase_id: 1,
		exposure_kind: 'architect_directive',
		entries: [{ entry_id: 'entry', critical: true }],
		...input,
	});

export async function answerAs(
	directory: string,
	session_id: string,
	trace_id = `${session_id}-trace`,
	outcome: ReceiptOutcome = 'applied',
	entry_id = 'entry',
	reason = 'done in this phase',
): Promise<void> {
	const result = unwrap(
		await validateAndCommitTerminalBatch(directory, {
			trace_id,
			session_id,
			items: [{ entry_id, outcome, reason }],
		}),
	);
	if (result.committed.length !== 1) throw new Error(JSON.stringify(result));
}

/** Every later write gets a later time. */
export function tick(ms = 1_000): void {
	const base = _internals.nowMs();
	_internals.nowMs = () => base + ms;
}

/** The live receipt of one trace, with all that the store has about it. */
export const receipt = (
	directory: string,
	trace_id: string,
): ReceiptMembership | undefined =>
	JSON.parse(
		fs.readFileSync(
			receiptFile(directory, 'knowledge-receipts-v2.snapshot.json'),
			'utf8',
		),
	).memberships.find((row: ReceiptMembership) => row.trace_id === trace_id);

export const journalLines = (directory: string): string[] =>
	readJournal(directory).toString('utf8').trimEnd().split('\n');

export const writeLines = (directory: string, lines: string[]): void =>
	fs.writeFileSync(
		receiptFile(directory, JOURNAL),
		lines.map((line) => `${line}\n`).join(''),
	);

/** Damage the one line that holds the given text, without changing its size. */
export function corruptLineWith(directory: string, text: string): void {
	const lines = journalLines(directory);
	const found = lines.flatMap((line, index) =>
		line.includes(text) ? [index] : [],
	);
	if (found.length !== 1) throw new Error(`${found.length} lines: ${text}`);
	lines[found[0]] = `#${lines[found[0]].slice(1)}`;
	writeLines(directory, lines);
}

/**
 * A row whose line is damaged later. Everything that follows it is dropped. Its
 * own session never gets a block, because nobody can read which one it was.
 */
export const showDamaged = (directory: string): Promise<ReceiptMembership[]> =>
	showOpen(directory, 'damaged-session');

export const damage = (directory: string): void =>
	corruptLineWith(directory, '"damaged-session"');

/** The repair blocks that the store has now. */
export const blocks = (directory: string): ReceiptRepairUncertainty[] =>
	JSON.parse(
		fs.readFileSync(
			receiptFile(directory, 'knowledge-receipts-v2.snapshot.json'),
			'utf8',
		),
	).repair_uncertainties;

/** Session and phase of each block, without that of the repairing session. */
export const foreignBlocks = (directory: string): string[] =>
	blocks(directory)
		.filter((block) => block.session_id !== 'architect')
		.map((block) => `${block.session_id}/${block.phase}`)
		.sort();
