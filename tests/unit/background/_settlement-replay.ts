/**
 * Helpers for settlement tests that use real git with the product time limit
 * (#4331). A busy machine can exceed the limit. The product then replays the
 * settlement in a later maintenance pass, and these tests do the same.
 */
import {
	hasRetryableCoderSettlement,
	maintainBackgroundDelegations,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';

/** Above the 60 s floor between two closeout replays. */
const PASS_STEP_MS = 61_000;
const REPLAY_BUDGET = 5;
const CAPTURE_ATTEMPTS = 10;

/** A launch baseline with a known HEAD; the setup is not under test. */
export function captureKnownBaseline(directory: string) {
	for (let attempt = 0; attempt < CAPTURE_ATTEMPTS; attempt++) {
		const snapshot = captureWorkspaceSnapshot(directory);
		if (snapshot.gitHead && snapshot.changedFiles) return snapshot;
	}
	throw new Error(`setup: git could not read ${directory}`);
}

/** Run the product replay if a git timeout left the settlement open. */
export async function replayTimedOutSettlement(
	directory: string,
): Promise<void> {
	let now = Date.now();
	for (let pass = 0; pass < REPLAY_BUDGET; pass++) {
		if (!hasRetryableCoderSettlement(directory)) return;
		now += PASS_STEP_MS;
		await maintainBackgroundDelegations(directory, { now });
	}
}
