import { loadPluginConfig } from '../config/loader.js';
import {
	readTaskGateRequirementsReceiptsSync,
	sessionRouteEvidenceFromTaskGateRequirements,
} from '../evidence/task-gate-requirements.js';
import type { ReviewRouteEvidence } from '../review/routing-enforcement.js';
import {
	type AgentSessionState,
	getSettledStageBRouteEvidence,
	mergeStageBRouteEvidence,
} from '../state.js';

/**
 * Whether persisted review-route receipts are enforced for this project.
 * Unreadable config fails closed to enforcement, matching the Stage-B
 * advancement barrier.
 */
export function isReviewRouteEnforcementEnabled(directory: string): boolean {
	try {
		return loadPluginConfig(directory).review_routing?.enforce_receipts ?? true;
	} catch {
		return true;
	}
}

/**
 * The route evidence the Stage-B completeness barrier evaluates before it
 * advances a task to tests_run: settled live bindings (pending reservations
 * excluded) merged with the durable task-gate requirement bindings, where
 * durable bindings supply siblings and win same-identity conflicts. When the
 * durable receipts cannot be read, only the settled live bindings count.
 *
 * The durable bindings are scoped to `sessionId`, the parent session whose
 * route receipt the barrier enforces: rows another parent session appended to
 * the task-scoped chain are audit history for that session's route and would
 * otherwise fail this session-bound barrier with ROUTE_RECEIPT_SESSION_MISMATCH
 * (or mask this session's own earlier row in the latest-wins collapse).
 *
 * Shared by the advancement barrier and the completion guard's diagnosis so
 * the two cannot disagree about which route slots are bound.
 */
export function resolveStageBBarrierRouteEvidence(
	directory: string,
	session: AgentSessionState | undefined,
	taskId: string,
	sessionId: string,
): ReviewRouteEvidence[] {
	const live = session ? getSettledStageBRouteEvidence(session, taskId) : [];
	try {
		return mergeStageBRouteEvidence(
			live,
			sessionRouteEvidenceFromTaskGateRequirements(
				readTaskGateRequirementsReceiptsSync(directory, taskId),
				sessionId,
			),
		);
	} catch {
		return live;
	}
}
