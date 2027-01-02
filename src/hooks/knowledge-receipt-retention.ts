/**
 * Which receipt rows may leave the live journal for the archive files
 * (issue #4328). Pure selection: nothing here reads or writes a file.
 *
 * One rule comes first: a row that can still block a gate never moves. All
 * other rows are only history, and a late answer finds them in the archive.
 */
import { extractPhaseIdFromLabel } from './extractors.js';
import type {
	ArchivedEmptyTrace,
	EmptyTrace,
	PhaseLifecycle,
	ReceiptMembership,
} from './knowledge-receipt-ledger.js';

const DAY_MS = 86_400_000;
/** Shortest live time of a row that carries no phase. */
const NO_PHASE_FLOOR_DAYS = 7;
/** Shortest live time of a row whose phase was never closed. */
const OPEN_PHASE_FLOOR_DAYS = 30;
/** Size pressure leaves rows younger than this alone. */
const PRESSURE_MIN_AGE_MS = DAY_MS;
const LIFECYCLE_GRACE_DAYS = 7;

type MovableRow = ReceiptMembership | ArchivedEmptyTrace;

export interface RetentionPlan {
	/** Answered rows of a closed phase after the grace time. */
	settled: MovableRow[];
	/** Rows that only time or another session's phase close released. */
	aged: MovableRow[];
	/** Rows that only size pressure may move, oldest first. */
	pressure: MovableRow[];
}

/**
 * True when the phase gate or the application gate can still block on the row.
 * Both read live critical rows that are not phase-closed: the phase gate by
 * phase, the application gate by architect exposure.
 */
export function isGateRow(row: ReceiptMembership): boolean {
	return (
		row.critical &&
		!row.phase_closed_at &&
		(row.phase !== undefined ||
			row.phase_id !== undefined ||
			row.exposure_kind === 'architect_directive')
	);
}

const phaseIdOf = (row: {
	phase?: string;
	phase_id?: number;
}): number | undefined => row.phase_id ?? extractPhaseIdFromLabel(row.phase);

/**
 * The application gate takes its scope (phase and task) from the newest open
 * architect row of a session. While such a session holds a gate row, the rows
 * of that newest scope must stay, or the gate would fall back to an older one.
 */
function heldArchitectRows(
	memberships: Iterable<ReceiptMembership>,
): Set<ReceiptMembership> {
	const bySession = new Map<
		string,
		{ rows: ReceiptMembership[]; latest: ReceiptMembership; gated: boolean }
	>();
	for (const row of memberships) {
		if (row.exposure_kind !== 'architect_directive' || row.phase_closed_at) {
			continue;
		}
		const group = bySession.get(row.session_id);
		if (!group) {
			bySession.set(row.session_id, {
				rows: [row],
				latest: row,
				gated: row.critical,
			});
			continue;
		}
		group.rows.push(row);
		group.gated ||= row.critical;
		if (Date.parse(row.committed_at) >= Date.parse(group.latest.committed_at)) {
			group.latest = row;
		}
	}
	const held = new Set<ReceiptMembership>();
	for (const { rows, latest, gated } of bySession.values()) {
		if (!gated) continue;
		for (const row of rows) {
			if (row.phase === latest.phase && row.task_id === latest.task_id) {
				held.add(row);
			}
		}
	}
	return held;
}

function latestCloseTimes(lifecycles: Iterable<PhaseLifecycle>): {
	byId: Map<number, number>;
	byLabel: Map<string, number>;
} {
	const byId = new Map<number, number>();
	const byLabel = new Map<string, number>();
	for (const lifecycle of lifecycles) {
		if (!lifecycle.closed_at) continue;
		const closedMs = Date.parse(lifecycle.closed_at);
		byLabel.set(
			lifecycle.phase,
			Math.max(closedMs, byLabel.get(lifecycle.phase) ?? 0),
		);
		const phaseId = phaseIdOf(lifecycle);
		if (phaseId !== undefined) {
			byId.set(phaseId, Math.max(closedMs, byId.get(phaseId) ?? 0));
		}
	}
	return { byId, byLabel };
}

export function planRetention(input: {
	memberships: ReadonlyMap<string, ReceiptMembership>;
	emptyTraces: ReadonlyMap<string, EmptyTrace>;
	lifecycles: ReadonlyMap<string, PhaseLifecycle>;
	nowMs: number;
	/** A repair of a journal above the high mark also moves today's rows. */
	includeRecent?: boolean;
}): RetentionPlan {
	const { nowMs } = input;
	const plan: RetentionPlan = { settled: [], aged: [], pressure: [] };
	const held = heldArchitectRows(input.memberships.values());
	const closes = latestCloseTimes(input.lifecycles.values());

	const releasedByTime = (row: ReceiptMembership | EmptyTrace): boolean => {
		const committedMs = Date.parse(row.committed_at);
		const graceMs = row.grace_days * DAY_MS;
		const phaseId = phaseIdOf(row);
		if (row.phase === undefined && phaseId === undefined) {
			return (
				nowMs >= committedMs + Math.max(graceMs, NO_PHASE_FLOOR_DAYS * DAY_MS)
			);
		}
		// Another session closed this phase after the row was written. Rows that
		// carry a child session are released here, but not critical ones: those
		// are gate rows until their own session or its parent closes the phase.
		const closedMs = Math.max(
			phaseId === undefined ? 0 : (closes.byId.get(phaseId) ?? 0),
			row.phase === undefined ? 0 : (closes.byLabel.get(row.phase) ?? 0),
		);
		if (closedMs >= committedMs && nowMs >= closedMs + graceMs) return true;
		return (
			nowMs >= committedMs + Math.max(graceMs, OPEN_PHASE_FLOOR_DAYS * DAY_MS)
		);
	};

	const place = (row: MovableRow, answered: boolean): void => {
		if (
			row.phase_closed_at &&
			nowMs >= Date.parse(row.phase_closed_at) + row.grace_days * DAY_MS
		) {
			(answered ? plan.settled : plan.aged).push(row);
		} else if (releasedByTime(row)) {
			plan.aged.push(row);
		} else if (
			input.includeRecent ||
			nowMs >= Date.parse(row.committed_at) + PRESSURE_MIN_AGE_MS
		) {
			plan.pressure.push(row);
		}
	};

	for (const row of input.memberships.values()) {
		if (isGateRow(row) || held.has(row)) continue;
		place(row, row.terminal !== undefined || row.gate_release !== undefined);
	}
	for (const trace of input.emptyTraces.values()) {
		// Without its closing event the sentinel is still being written.
		if (!trace.terminal_event_id) continue;
		place({ ...trace, summary_kind: 'empty_trace' }, true);
	}
	plan.pressure.sort(
		(left, right) =>
			Date.parse(left.committed_at) - Date.parse(right.committed_at),
	);
	return plan;
}

/**
 * Closed phase records beyond the newest `keep`. A record stays while a live
 * row belongs to its phase, because that row may still need the close time.
 */
export function selectArchivableLifecycles(
	lifecycles: Iterable<PhaseLifecycle>,
	liveRows: Iterable<{ phase?: string; phase_id?: number }>,
	nowMs: number,
	keep: number,
): PhaseLifecycle[] {
	const closed = [...lifecycles]
		.filter((item) => item.closed_event_id && item.closed_at)
		.sort(
			(left, right) =>
				Date.parse(right.closed_at as string) -
				Date.parse(left.closed_at as string),
		)
		.slice(keep);
	if (closed.length === 0) return [];
	const labels = new Set<string>();
	const ids = new Set<number>();
	for (const row of liveRows) {
		if (row.phase !== undefined) labels.add(row.phase);
		const phaseId = phaseIdOf(row);
		if (phaseId !== undefined) ids.add(phaseId);
	}
	return closed.filter((item) => {
		const phaseId = phaseIdOf(item);
		return (
			nowMs >=
				Date.parse(item.closed_at as string) + LIFECYCLE_GRACE_DAYS * DAY_MS &&
			!labels.has(item.phase) &&
			(phaseId === undefined || !ids.has(phaseId))
		);
	});
}
