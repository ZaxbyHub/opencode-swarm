/**
 * Shared fixtures for the #4128 liveness-expiry suites (underscore-prefixed
 * so bun does not treat this as a test file). Builds on the Z43 seed: a
 * reviewer delegation whose terminal landed through the real completion
 * observer, leaving a closeout journal whose parent_advisory step is pending
 * (the advisory sink is stubbed to null).
 *
 * Every suite freezes the clock at {@link NOW_4128} (tests/helpers/test-clock)
 * and stamps fixture ages relative to it, so TTL boundaries are exact.
 */

import {
	type BackgroundDelegationRecord,
	findByCorrelationId,
	putPendingBackgroundAdvisory,
} from '../../../src/background/pending-delegations';
import {
	overwriteRecordPayload,
	Z43_PARENT,
	type Z43Fixture,
} from './_terminal-closeout-redrive-z43-helpers';

/** The frozen instant every #4128 suite runs at (a fixed recent epoch). */
export const NOW_4128 = Date.UTC(2026, 11, 10, 12, 0, 0);

export const DAY_MS = 24 * 60 * 60 * 1000;

function requireRecord(
	fx: Z43Fixture,
	cid: string,
	what: string,
): BackgroundDelegationRecord {
	const record = findByCorrelationId(fx.dir, cid);
	if (!record) throw new Error(`${what}: record ${cid} missing`);
	return record;
}

/**
 * Complete every pending step of the record's closeout journal, so the
 * terminal-closeout re-drive no longer owns the record (the settled-journal
 * field shape: the parent advisory was established, then never consumed).
 */
export function settleCloseoutJournal(fx: Z43Fixture, cid: string): void {
	const record = requireRecord(fx, cid, 'settleCloseoutJournal');
	if (!record.closeout) throw new Error('settleCloseoutJournal: no journal');
	const steps = Object.fromEntries(
		Object.entries(record.closeout.steps).map(([name, step]) => [
			name,
			step?.state === 'pending'
				? {
						state: 'completed' as const,
						completedAt: record.updatedAt,
						updatedAt: record.updatedAt,
					}
				: step,
		]),
	);
	overwriteRecordPayload(fx.dir, cid, {
		...record,
		closeout: { ...record.closeout, steps },
		updatedAt: record.updatedAt + 1,
	});
}

/** Establish the record's advisory slot with an explicit age. */
export async function seedAdvisory(
	fx: Z43Fixture,
	cid: string,
	message: string,
	createdAt: number,
): Promise<string> {
	const record = requireRecord(fx, cid, 'seedAdvisory');
	if (!record.terminalResult) throw new Error('seedAdvisory: no terminal');
	const stored = await putPendingBackgroundAdvisory(fx.dir, cid, {
		eventId: record.terminalResult.eventId,
		parentSessionId: Z43_PARENT,
		message,
		createdAt,
	});
	if (stored?.state !== 'pending') throw new Error('seedAdvisory: not stored');
	// The store never moves a record back in time (#4331); the age is set here.
	overwriteRecordPayload(fx.dir, cid, {
		...requireRecord(fx, cid, 'seedAdvisory'),
		updatedAt: createdAt,
	});
	return record.terminalResult.eventId;
}

/** Overwrite fields of a record through the authoritative coordination row. */
export function patchRecord(
	fx: Z43Fixture,
	cid: string,
	patch: Partial<BackgroundDelegationRecord>,
): BackgroundDelegationRecord {
	const record = requireRecord(fx, cid, 'patchRecord');
	const next = { ...record, ...patch, updatedAt: record.updatedAt + 1 };
	overwriteRecordPayload(fx.dir, cid, next);
	return next;
}

/** A schema-valid coder settlement (field shapes: preserved and pending). */
export function settlementFor(
	fx: Z43Fixture,
	cid: string,
	state: 'preserved' | 'pending',
	updatedAt: number,
	outcomeReason?: string,
): NonNullable<BackgroundDelegationRecord['coderSettlement']> {
	const record = requireRecord(fx, cid, 'settlementFor');
	if (!record.workspace) throw new Error('settlementFor: no workspace');
	return {
		state,
		provenance: {
			correlationId: cid,
			parentSessionId: Z43_PARENT,
			callID: `call-${cid}`,
			planTaskId: '1.1',
			baseline: record.workspace,
			worktree: null,
		},
		...(state === 'preserved'
			? {
					operationId: `op-${cid}`,
					outcome: {
						kind: 'shared-root' as const,
						result: 'failed' as const,
						...(outcomeReason ? { reason: outcomeReason } : {}),
					},
				}
			: {}),
		observedFiles: null,
		updatedAt,
	};
}

/**
 * Inject an unclaimable settlement on a terminal record (status flip plus
 * settlement), with a settled journal so the re-drive stays out of the way.
 */
export function injectSettlement(
	fx: Z43Fixture,
	cid: string,
	status: BackgroundDelegationRecord['status'],
	settlement: NonNullable<BackgroundDelegationRecord['coderSettlement']>,
): void {
	settleCloseoutJournal(fx, cid);
	patchRecord(fx, cid, { status, coderSettlement: settlement });
	if (!findByCorrelationId(fx.dir, cid)?.coderSettlement) {
		throw new Error(`settlement seed lost for ${cid}`);
	}
}

/** Four filler closeout advisories (the list cap). */
export function fullCloseoutAdvisoryList(
	createdAt: number,
): NonNullable<BackgroundDelegationRecord['closeoutAdvisories']> {
	return [1, 2, 3, 4].map((i) => ({
		eventId: `bgc1:cap-${i}`,
		parentSessionId: Z43_PARENT,
		state: 'pending' as const,
		message: `cap-${i}`,
		createdAt,
	}));
}
