import {
	readTaskGateRequirementsReceiptsSync,
	sessionRouteEvidenceFromTaskGateRequirements,
} from '../evidence/task-gate-requirements.js';
import {
	type AgentSessionState,
	stageBRouteEvidenceForSettlement,
} from '../state.js';
import {
	enforcePersistedReviewRouteReceipt,
	type ReviewRouteEvidence,
} from './routing-enforcement.js';

/**
 * Evaluate Stage-B route completeness against the durable siblings visible
 * while the task evidence lock is held. The current completion replaces an
 * older same-identity durable row; pending live reservations never count.
 * Unreadable durable evidence fails closed.
 */
export function isStageBRouteCompleteAtSettlement(input: {
	directory: string;
	session: AgentSessionState;
	sessionId: string;
	taskId: string;
	current: ReviewRouteEvidence;
	legacyUnrouted: boolean;
	testEngineerExempt: boolean;
}): boolean {
	let durable: ReviewRouteEvidence[];
	try {
		// Session-scoped like the admission view in resolveBackgroundStageBRoute:
		// foreign-session rows are audit history for their own route, never
		// completeness evidence for this session's session-bound route (they
		// would either poison the barrier with ROUTE_RECEIPT_SESSION_MISMATCH
		// or, worse, satisfy an identity this session never dispatched).
		durable = sessionRouteEvidenceFromTaskGateRequirements(
			readTaskGateRequirementsReceiptsSync(input.directory, input.taskId),
			input.sessionId,
		);
	} catch {
		return false;
	}
	const receipts = stageBRouteEvidenceForSettlement(
		input.session,
		input.taskId,
		durable,
		input.current,
	);
	return enforcePersistedReviewRouteReceipt({
		projectRoot: input.directory,
		sessionId: input.sessionId,
		taskId: input.taskId,
		receipts,
		enforcementEnabled: true,
		legacyUnrouted: input.legacyUnrouted,
		requireEvidenceBindings: true,
		requireCompleteEvidence: true,
		testEngineerExempt: input.testEngineerExempt,
	}).canAdvance;
}
