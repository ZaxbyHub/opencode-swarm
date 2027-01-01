/**
 * What can free space in a full receipt journal (issue #4364).
 *
 * The refusal of a record and the result of a repair use this one classifier,
 * so neither can advise a step that moves nothing. Pure: it reads no file.
 */
import { extractPhaseIdFromLabel } from './extractors.js';
import type { ReceiptMembership } from './knowledge-receipt-ledger.js';

/** Journal space reserved for the answer to one directive. */
const ANSWER_BYTES = 1024;
/** Journal space reserved to close one task of one session. */
const CLOSE_BYTES = 1024;
/** Longest list of further phases in one message. */
const MAX_LISTED_GROUPS = 5;

const REPAIR = 'repair_knowledge_receipt_ledger';

export interface JournalCapacity {
	/** Rows that a repair cannot move, because a gate can still read them. */
	staying: Iterable<ReceiptMembership>;
	journalBytes: number;
	/** Journal size after a repair that moves every movable row. */
	repairedBytes: number;
	/** Space that the refused record needs. */
	neededBytes: number;
	/** The limit that the record or the repaired journal reached. */
	limit: number;
	newReceiptLimit: number;
	hardLimit: number;
	/** The session whose phase_complete closes the row, when that is known. */
	closingSession: (row: ReceiptMembership) => string | undefined;
}

interface PhaseGroup {
	session: string;
	/** Set only when phase_complete can close the group. */
	phaseId?: number;
	rows: number;
	bytes: number;
	/** Each can need an answer, also a child's: the reviewer files those. */
	entries: Set<string>;
	/** Each session and task gets its own close record. */
	closes: Set<string>;
}

function groupByPhase(capacity: JournalCapacity): PhaseGroup[] {
	const groups = new Map<string, PhaseGroup>();
	for (const row of capacity.staying) {
		const closer = capacity.closingSession(row);
		// phase_complete takes a phase number, so a label without one is stuck.
		const phaseId =
			closer === undefined
				? undefined
				: (row.phase_id ?? extractPhaseIdFromLabel(row.phase));
		const session = closer ?? row.session_id;
		const key = JSON.stringify([session, phaseId]);
		const group = groups.get(key) ?? {
			session,
			phaseId,
			rows: 0,
			bytes: 0,
			entries: new Set(),
			closes: new Set(),
		};
		group.rows++;
		group.bytes += Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
		group.entries.add(row.entry_id);
		group.closes.add(JSON.stringify([row.session_id, row.task_id]));
		groups.set(key, group);
	}
	return [...groups.values()].sort((left, right) => right.bytes - left.bytes);
}

const closingBytes = (group: PhaseGroup): number =>
	group.entries.size * ANSWER_BYTES + group.closes.size * CLOSE_BYTES;

const nameOf = (group: PhaseGroup): string =>
	`session ${JSON.stringify(group.session)}, phase ${group.phaseId} (${group.rows} receipts, ${group.bytes} bytes)`;

/** The next step for a journal that is at a size limit. */
export function describeFullJournal(capacity: JournalCapacity): string {
	const { repairedBytes, neededBytes, limit, hardLimit } = capacity;
	const refused =
		limit < hardLimit
			? ''
			: ' At this limit answers and phase closes are refused too.';
	const head = `receipt journal is at its size limit (${limit} bytes)`;
	if (repairedBytes + neededBytes <= limit) {
		return `${head}; the architect can free space without losing receipts by running ${REPAIR}.${refused}`;
	}

	const groups = groupByPhase(capacity);
	const stayText = `${head}.${refused} Critical receipts that can still block a gate fill it, and a repair never moves those`;
	const steps: PhaseGroup[] = [];
	let bytes = repairedBytes;
	for (const group of groups) {
		if (bytes + neededBytes <= capacity.newReceiptLimit) break;
		if (
			group.phaseId === undefined ||
			repairedBytes + closingBytes(group) > hardLimit
		) {
			continue;
		}
		steps.push(group);
		bytes -= group.bytes;
	}
	if (bytes + neededBytes > capacity.newReceiptLimit) {
		return `${stayText}. No supported step can free enough space, and repeating ${REPAIR} does not help.${groups[0] ? ` The largest group belongs to session ${JSON.stringify(groups[0].session)}.` : ''}`;
	}

	const [first, ...others] = steps as [PhaseGroup, ...PhaseGroup[]];
	const makeRoom =
		capacity.journalBytes + closingBytes(first) > hardLimit
			? `run ${REPAIR} to make room for the answers, then `
			: '';
	const listed = others.slice(0, MAX_LISTED_GROUPS).map(nameOf);
	if (others.length > listed.length) {
		listed.push(`${others.length - listed.length} more`);
	}
	const more =
		listed.length === 0
			? ''
			: ` That phase alone is not enough. Do the same for: ${listed.join('; ')}.`;
	return `${stayText}. Next step for ${nameOf(first)}: ${makeRoom}in that session answer its open critical directives, run phase_complete for the phase, then run ${REPAIR}. An answer alone frees no space. phase_complete succeeds only in that session, for a phase of the current plan that has no unfinished tasks.${more}`;
}
