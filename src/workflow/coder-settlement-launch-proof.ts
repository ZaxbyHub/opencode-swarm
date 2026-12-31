/**
 * Durable launch-finished proof for one exact coder dispatch, read from the
 * shared coder-settlement WAL (the 2026-11-27 task 2.18 stale
 * background-coder-reservation wedge).
 *
 * Wild failure (consumer-project, 2026-11-27): a background repair
 * coder finished its work and the architect durably settled its coder
 * settlement — `.swarm/coder-settlements/2.18.json` at `state: 'COMMITTED'`,
 * `accepted: true`, `transitionId: 'coder:<callID>'` — but the delegation
 * store's owner record never observed the child terminal (it stayed
 * `pending` with no terminalResult; the store's `lastTerminalAt` predated the
 * dispatch). The reservation logic that guards per-task capacity consults
 * ONLY that delegation record: the maintenance sweep kept renewing the
 * reservation lease ("exact owner record still active") and every redispatch
 * of the task was refused as `duplicate_task` — the wedge extended itself,
 * with no lease-based escape (task-keyed reservation ids are minted per
 * parent+task, so a fresh call id resolves to the SAME reservation).
 *
 * This module is the bridge: the same durable receipt the #2828
 * settlement-wedge recovery reads (`latestCommittedAcceptedSettlementMs`) is
 * a launch-finished proof for reservation release. Kept in its own module to
 * avoid the pending-delegations ↔ coder-settlement import cycle
 * (coder-settlement.ts already imports from pending-delegations.ts); it
 * depends only on the shared WAL file reader and schema parser.
 */

import { validateSwarmPath } from '../hooks/utils.js';
import { readWorkflowWalFile } from './workflow-wal-file.js';

function launchSettlementWalPath(directory: string, taskId: string): string {
	return validateSwarmPath(directory, `coder-settlements/${taskId}.json`);
}

/** Outcome flags of the COMMITTED settlement of exactly one launch. */
export interface CommittedLaunchSettlement {
	accepted: boolean;
	settlementFailed: boolean;
}

/**
 * The COMMITTED settlement of one exact launch, or null when the WAL does not
 * durably prove that the launch is finished:
 *
 * - the WAL exists and parses (a missing/corrupt WAL proves nothing);
 * - `state === 'COMMITTED'` (the dispatch was settled);
 * - `transitionId` matches EXACTLY, so a settlement for any other dispatch of
 *   the task (a newer launch's PREPARED/DISPATCHED WAL, an older call's
 *   COMMITTED) never proves THIS launch idle.
 *
 * A caller that needs an attributed mutation must also check `accepted` (the
 * same bar as `latestCommittedAcceptedSettlementMs` and the #2828 recovery). A
 * recovery can finish a lane without an accepted change (issue #4331).
 */
export async function readCommittedSettlementForLaunch(
	directory: string,
	taskId: string,
	transitionId: string,
	/** `strict`: throw when the WAL exists but cannot be read. */
	options: { strict?: boolean } = {},
): Promise<CommittedLaunchSettlement | null> {
	if (!taskId || !transitionId) return null;
	try {
		const wal = await readWorkflowWalFile(
			'coder-settlement',
			launchSettlementWalPath(directory, taskId),
			taskId,
		);
		if (wal?.state !== 'COMMITTED' || wal.transitionId !== transitionId) {
			return null;
		}
		return {
			accepted: wal.accepted === true,
			settlementFailed: wal.settlementFailed === true,
		};
	} catch (error) {
		if (options.strict) throw error;
		// Unreadable/oversized/mismatched WAL: not a proof. The reservation
		// stays; the WAL's own remediation surfaces elsewhere.
		return null;
	}
}

/**
 * True when the WAL of the task belongs to another launch that was recorded
 * after `launchedAt`: that launch now owns the task and its lane (#4331). A
 * refused dispatch (`coder-preflight:`) starts no coder and does not count.
 * Throws when the WAL exists but cannot be read.
 */
export async function isLaunchSuperseded(
	directory: string,
	taskId: string,
	transitionId: string,
	launchedAt: number,
): Promise<boolean> {
	const wal = await readWorkflowWalFile(
		'coder-settlement',
		launchSettlementWalPath(directory, taskId),
		taskId,
	);
	return (
		wal !== null &&
		wal.transitionId !== transitionId &&
		wal.transitionId.startsWith('coder:') &&
		!(Date.parse(wal.recordedAt) <= launchedAt)
	);
}
