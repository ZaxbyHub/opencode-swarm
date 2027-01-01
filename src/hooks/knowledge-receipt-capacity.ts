/**
 * What can free space in a full receipt journal (issue #4364).
 *
 * The refusal of a record and the result of a repair use this one classifier,
 * so neither can advise a step that moves nothing. Pure: it reads no file.
 */
import { sanitizeDiagnosticText } from '../scope/path-identity.js';
import { directiveResolution } from './directive-resolution.js';
import { extractPhaseIdFromLabel } from './extractors.js';
import type {
	ReceiptMembership,
	ReceiptRepairUncertainty,
} from './knowledge-receipt-ledger.js';

/** Journal space reserved for the answer to one directive. */
const ANSWER_BYTES = 1024;
/** Journal space reserved to close one task of one session. */
const CLOSE_BYTES = 1024;
/**
 * Journal space reserved for the recall that ends one repair: five results, the
 * default number, and an answer to each.
 */
const RECALL_BYTES = 10 * 1024;
/** Longest list of further phases in one message. */
const MAX_LISTED_GROUPS = 5;
/** Longest list of recalls for one session in one message. */
const MAX_LISTED_RECALLS = 5;
const MAX_SCOPE_FIELD_CHARS = 128;
/** Longest phase label that knowledge_recall accepts. */
const MAX_RECALL_PHASE_CHARS = 256;

const REPAIR = 'repair_knowledge_receipt_ledger';

export const truncateCodePoints = (value: string, max: number): string => {
	const codePoints = Array.from(value);
	return codePoints.length > max
		? `${codePoints.slice(0, max).join('')}…`
		: value;
};

/** A session or phase name as a message shows it: short and without controls. */
export const scopeText = (value: string): string =>
	sanitizeDiagnosticText(truncateCodePoints(value, MAX_SCOPE_FIELD_CHARS));

/**
 * The arguments of the recall that ends a repair, never cut: they must match.
 * The receipts of the recall get this label, and some readers compare only the
 * label, so it is the stored one. `Phase N` stands for a label that is too long
 * for the recall.
 */
export const recallProof = ({
	repair_id,
	phase,
	task_id,
}: Pick<
	ReceiptRepairUncertainty,
	'repair_id' | 'phase' | 'task_id'
>): string => {
	const phaseId =
		phase.length > MAX_RECALL_PHASE_CHARS
			? extractPhaseIdFromLabel(phase)
			: undefined;
	return JSON.stringify({
		repair_id,
		phase: phaseId === undefined ? phase : `Phase ${phaseId}`,
		task_id,
		scope_complete: true,
	});
};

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
	/** The session closed this scope before, so a close of it moves nothing. */
	alreadyClosed: (row: ReceiptMembership) => boolean;
	/**
	 * Repairs that keep the gates of their session shut until a recall. The
	 * application gate reads all phases of a session, so the phase is no filter.
	 */
	repairs: readonly ReceiptRepairUncertainty[];
	/**
	 * True for a refused record. A repair in the architect session can know the
	 * closing session of a row that this call does not.
	 */
	repairKnowsMore: boolean;
}

interface PhaseGroup {
	session: string;
	/** Set only when phase_complete can close the group. */
	phaseId?: number;
	/** The rows have a phase number, but their closing session is not known. */
	needsCloser: boolean;
	rows: number;
	bytes: number;
	/** Receipts of each directive, by entry and session. */
	directives: Map<string, ReceiptMembership[]>;
	/** Each session and task gets its own close record. */
	closes: Set<string>;
	repairs: ReceiptRepairUncertainty[];
}

function groupByPhase(capacity: JournalCapacity): PhaseGroup[] {
	const groups = new Map<string, PhaseGroup>();
	for (const row of capacity.staying) {
		const closer = capacity.closingSession(row);
		// phase_complete takes a phase number, so a label without one is stuck.
		const rowPhaseId = capacity.alreadyClosed(row)
			? undefined
			: (row.phase_id ?? extractPhaseIdFromLabel(row.phase));
		const phaseId = closer === undefined ? undefined : rowPhaseId;
		const session = closer ?? row.session_id;
		const needsCloser = closer === undefined && rowPhaseId !== undefined;
		const key = JSON.stringify([session, phaseId, needsCloser]);
		const group = groups.get(key) ?? {
			session,
			phaseId,
			needsCloser,
			rows: 0,
			bytes: 0,
			directives: new Map(),
			closes: new Set(),
			repairs: capacity.repairs.filter(
				(repair) => repair.session_id === session,
			),
		};
		group.rows++;
		group.bytes += Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
		const directive = JSON.stringify([row.entry_id, row.session_id]);
		const receipts = group.directives.get(directive);
		if (receipts) receipts.push(row);
		else group.directives.set(directive, [row]);
		group.closes.add(JSON.stringify([row.session_id, row.task_id]));
		groups.set(key, group);
	}
	return [...groups.values()].sort((left, right) => right.bytes - left.bytes);
}

/** Space for the records that a close of the group still needs. */
function closingBytes(group: PhaseGroup): number {
	// A reviewer answers for the children too, once for each directive.
	const open = new Set<string>();
	for (const receipts of group.directives.values()) {
		if (!directiveResolution(receipts).resolved) open.add(receipts[0].entry_id);
	}
	return (
		group.repairs.length * RECALL_BYTES +
		open.size * ANSWER_BYTES +
		group.closes.size * CLOSE_BYTES
	);
}

function recallsOf({ repairs }: PhaseGroup): string[] {
	const recalls = repairs
		.slice(0, MAX_LISTED_RECALLS)
		.map(
			(repair) =>
				`run knowledge_recall with a comprehensive query and repair_re_evaluation ${recallProof(repair)}`,
		);
	const others = repairs.length - recalls.length;
	if (others > 0) {
		recalls.push(
			`run ${REPAIR} again for the ${others} recalls that this text does not list`,
		);
	}
	return recalls;
}

const sessionOf = (group: PhaseGroup): string =>
	`session ${JSON.stringify(scopeText(group.session))}`;

const nameOf = (group: PhaseGroup): string =>
	`${sessionOf(group)}, phase ${group.phaseId} (${group.rows} receipts, ${group.bytes} bytes)`;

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
	const target = Math.min(limit, capacity.newReceiptLimit);
	let bytes = repairedBytes;
	for (const group of groups) {
		if (bytes + neededBytes <= target) break;
		if (
			group.phaseId === undefined ||
			repairedBytes + closingBytes(group) > hardLimit
		) {
			continue;
		}
		steps.push(group);
		bytes -= group.bytes;
	}
	if (bytes + neededBytes > target) {
		if (
			capacity.repairKnowsMore &&
			groups.some(({ needsCloser }) => needsCloser)
		) {
			return `${stayText}. This call cannot tell which session closes the phase of these receipts. The architect must run ${REPAIR} once: it names the next step, or it says that no supported step exists.`;
		}
		return `${stayText}. No supported step can free enough space, and repeating ${REPAIR} does not help.${groups[0] ? ` The largest group belongs to ${sessionOf(groups[0])}.` : ''}`;
	}

	const [first, ...others] = steps as [PhaseGroup, ...PhaseGroup[]];
	const makeRoom =
		capacity.journalBytes + closingBytes(first) > hardLimit
			? `run ${REPAIR} to make room for the answers, then `
			: '';
	const listed = others.slice(0, MAX_LISTED_GROUPS).map((group) => {
		// One recall ends the repair for every phase of the session.
		const named =
			steps.find(({ session }) => session === group.session) !== group;
		return [nameOf(group), ...(named ? [] : recallsOf(group))].join(
			', for which you first ',
		);
	});
	if (others.length > listed.length) {
		listed.push(`${others.length - listed.length} more`);
	}
	const more =
		listed.length === 0
			? ''
			: ` That phase alone is not enough. Do the same for: ${listed.join('; ')}.`;
	return `${stayText}. Next step for ${nameOf(first)}: ${makeRoom}in that session ${[...recallsOf(first), 'answer its open critical directives and those of the current plan phase'].join(', ')}, run phase_complete for the phase, then run ${REPAIR}. An answer alone frees no space. phase_complete succeeds only in that session, for a phase of the current plan that has no unfinished tasks. If the phase is not in the current plan, no supported step exists until a plan has this phase again, and repeating the repair does not help.${more}`;
}
