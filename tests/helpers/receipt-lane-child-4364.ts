import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	type CommitDisplayedMembershipInput,
	commitPhaseClosed,
	queryLiveMemberships,
	type ReceiptMembership,
} from '../../src/hooks/knowledge-receipt-ledger.js';
import {
	advanceDays,
	archiveFiles,
	compact,
	JOURNAL,
	receiptFile,
	show,
	unwrap,
} from './receipt-ledger-4328.js';
import { PHASE } from './receipt-repair-4364.js';

export const PARENT = 'architect';

/** Show one critical directive in a lane child session. */
export const showChild = (
	directory: string,
	session: string,
	parent: string | null | undefined,
	input: Partial<CommitDisplayedMembershipInput> = {},
): Promise<ReceiptMembership[]> =>
	show(directory, {
		trace_id: `${session}-trace`,
		session_id: session,
		phase: PHASE,
		phase_id: 1,
		entries: [{ entry_id: `${session}-entry`, critical: true }],
		...(parent === undefined ? {} : { parent_session_id: parent }),
		...input,
	});

export const closePhase = async (
	directory: string,
	session = PARENT,
	phase = PHASE,
	phaseId: number | undefined = phase === PHASE ? 1 : undefined,
): Promise<string> =>
	unwrap(await commitPhaseClosed(directory, phase, session, undefined, phaseId))
		.event_id;

/** Trace ids that the live journal holds for a session. */
export const liveTraces = async (
	directory: string,
	session: string,
): Promise<string[]> =>
	unwrap(
		await queryLiveMemberships(directory, {
			session_id: session,
			include_terminal: true,
			include_phase_closed: true,
		}),
	)
		.memberships.map((row) => row.trace_id)
		.sort();

/** Rewrite the journal and move every row that the rules release by now. */
export async function settle(directory: string, days: number): Promise<void> {
	advanceDays(days);
	_internals.maxJournalRecords = 0;
	await compact(directory);
}

export const journalRecords = (
	directory: string,
): Array<Record<string, unknown>> =>
	fs
		.readFileSync(receiptFile(directory, JOURNAL), 'utf8')
		.trimEnd()
		.split('\n')
		.map((line) => JSON.parse(line));

export const archiveText = (directory: string): string =>
	archiveFiles(directory)
		.map((name) =>
			fs.readFileSync(path.join(directory, '.swarm', name), 'utf8'),
		)
		.join('');
