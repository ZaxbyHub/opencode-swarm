import { scheduleSettlementRetry } from './pending-completions.js';
import {
	hasRetryableCoderSettlement,
	maintainBackgroundDelegations,
} from './pending-delegations.js';

/**
 * The first maintenance pass of a process. A restart loses the settlement retry
 * timer, and the floor between two closeout replays can make this pass skip an
 * open settlement, so arm the timer again (#4331).
 */
export async function runPostInitMaintenance(
	directory: string,
	options: Parameters<typeof maintainBackgroundDelegations>[1],
): Promise<void> {
	await maintainBackgroundDelegations(directory, options);
	const hasRetryable = () => hasRetryableCoderSettlement(directory);
	if (hasRetryable()) scheduleSettlementRetry(directory, hasRetryable);
}
