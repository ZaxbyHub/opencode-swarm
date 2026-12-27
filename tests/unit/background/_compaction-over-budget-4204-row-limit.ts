/**
 * Small records for the #4204 unit tests at the row limit (underscore-prefixed
 * so bun does not treat this as a test file).
 */

import {
	advisory,
	base,
	closed,
	DAY,
	getProjectDb,
	HOUR,
	MIN,
	NOW,
	pd,
	pendingInput,
	type Rec,
	rows,
	running,
} from './_compaction-over-budget-4204-helpers';

export const TIMEOUT = 100_000;

/** The only ledger record before the import. `seedStore` adds a second live row. */
export const firstLive = (): Rec[] => [running('live-first', 1, NOW - MIN)];

/** Live rows. The first `overdue` ones are an hour old, `live-0` the oldest. */
export const live = (count: number, overdue = 0): Rec[] =>
	Array.from({ length: count }, (_, i) =>
		running(`live-${i}`, 1, i < overdue ? NOW - HOUR + i : NOW - MIN),
	);

/** Closed rows without bodies, so that a pass never rewrites one. */
const closedRows = (prefix: string, count: number, from: number): Rec[] =>
	Array.from({ length: count }, (_, i) => {
		const at = from + i * 1_000;
		return {
			...base(`${prefix}-${i}`, at),
			status: 'cancelled' as const,
			completedAt: at,
		};
	});
/** Old, owes nothing: a pass removes them. `old-0` is the first in line. */
export const old = (count: number): Rec[] =>
	closedRows('old', count, NOW - 20 * DAY);
export const young = (count: number): Rec[] =>
	closedRows('young', count, NOW - DAY);

/**
 * A clean-up deletes by the row's `updated_at`, the wall-clock time of the write.
 * The frozen clock does not reach it, and many seeded rows share one millisecond.
 * Give each row the time of its record, so that the order is fixed.
 */
export function stampRows(dir: string, records: readonly Rec[]): void {
	const db = getProjectDb(dir);
	const stamp = db.query(
		"UPDATE coordination_state SET updated_at = ? WHERE namespace = 'background.pending-delegation' AND entity_key = ?",
	);
	db.transaction(() => {
		for (const { correlationId, updatedAt } of records) {
			stamp.run(new Date(updatedAt).toISOString(), correlationId);
		}
	})();
}

/** Give every row the same write time, as a fast disk does for a part of them. */
export function tieRows(dir: string): void {
	getProjectDb(dir).run(
		"UPDATE coordination_state SET updated_at = ? WHERE namespace = 'background.pending-delegation'",
		[new Date(NOW).toISOString()],
	);
}

/** Closed, with an unread terminal message that the advisory expiry gives up. */
export const expiring = (id: string): Rec =>
	closed(id, NOW - DAY, {
		status: 'cancelled',
		advisoryInbox: advisory(`bgc1:${id}`, NOW - 8 * DAY),
	});

/** Closed, with a coder settlement that nobody can claim any more. */
export function unclaimable(dir: string, id: string): Rec {
	const at = NOW - 25 * DAY;
	const workspace = {
		directory: dir,
		gitHead: null,
		dirtyHash: null,
		prHeadSha: null,
		scope: null,
	};
	return closed(id, at, {
		status: 'cancelled',
		workspace,
		coderSettlement: {
			state: 'pending',
			provenance: {
				correlationId: id,
				parentSessionId: base(id, at).parentSessionId,
				callID: `call_${id}`,
				planTaskId: '1.1',
				baseline: workspace,
				worktree: null,
			},
			observedFiles: null,
			updatedAt: at,
		},
	});
}

/** One new delegation with the sweep before it; false when it is refused. */
export async function dispatch(dir: string, id: string): Promise<boolean> {
	const record = await pd.recordPendingDelegation(dir, pendingInput(id), {
		staleTimeoutMs: 30 * MIN,
	});
	return record !== null;
}

/** Ids whose stored record has one of the statuses, oldest first. */
export function withStatus(dir: string, ...statuses: string[]): string[] {
	return [...rows(dir).values()]
		.filter(({ record }) => statuses.includes(record.status))
		.sort((a, b) => a.record.createdAt - b.record.createdAt)
		.map(({ record }) => record.correlationId);
}
