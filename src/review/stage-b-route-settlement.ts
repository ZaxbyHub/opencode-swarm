import {
	readTaskGateRequirementsReceiptsSync,
	sessionRouteEvidenceFromTaskGateRequirements,
	type TaskGateRequirementsReceipt,
} from '../evidence/task-gate-requirements.js';
import {
	type AgentSessionState,
	stageBRouteEvidenceForSettlement,
} from '../state.js';
import {
	enforcePersistedReviewRouteReceipt,
	type ReviewRouteEvidence,
	type ReviewRouteRecord,
	readReviewRouteReceiptSync,
} from './routing-enforcement.js';

function claimTimeMs(value: string | undefined): number | null {
	if (!value) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Stage-B route supersession across session-continuation heads.
 *
 * Session-scoped durable views (sessionRouteEvidenceFromTaskGateRequirements)
 * keep foreign-session rows out of a session's admission, so a NEWER head is
 * no longer poisoned by an older head's rows. The same filter also hides the
 * newer head's rows from an OLDER head: without this guard, a late verdict of
 * a superseded head whose own route receipt is still valid would be admitted
 * and overwrite the newer head's settled gate (regressing tests_run to
 * reviewer_run).
 *
 * A session's route is superseded for a task when another parent session that
 * has bound route evidence on the task's durable requirements chain claimed
 * the task's Stage-B route LATER than this session did. The claim time is the
 * route record's createdAt: every Stage-B dispatch re-persists the dispatching
 * session's route record, so it marks that session's latest route claim. A
 * foreign session whose route record is missing, unreadable or undated falls
 * back to its latest chain row's recordedAt. Equal claim times are not
 * supersession.
 *
 * Fail-closed: if this session's receipt has no parseable createdAt, or a
 * foreign session's claim time cannot be established at all, the session is
 * treated as superseded.
 *
 * Returns the rejection reason, or null when the session is not superseded or
 * the rule does not apply: no foreign-session route bindings on the chain, or
 * this session's own route is not a review_route_receipt (router-error,
 * pending, missing and unreadable records keep their existing handling in
 * the route predicate).
 */
export function stageBRouteSupersessionReason(input: {
	directory: string;
	sessionId: string;
	taskId: string;
	receipts: readonly TaskGateRequirementsReceipt[];
	/** This session's already-read route record, when the caller has one. */
	route?: ReviewRouteRecord | null;
}): string | null {
	// Chain order is append order: the last row per foreign session is its
	// latest durable binding.
	const foreignLatestRecordedAt = new Map<string, string>();
	for (const receipt of input.receipts) {
		const bindingSessionId = receipt.routeBinding?.sessionId;
		if (!bindingSessionId || bindingSessionId === input.sessionId) continue;
		foreignLatestRecordedAt.set(bindingSessionId, receipt.recordedAt);
	}
	if (foreignLatestRecordedAt.size === 0) return null;
	let route = input.route;
	if (route === undefined) {
		try {
			route = readReviewRouteReceiptSync({
				projectRoot: input.directory,
				sessionId: input.sessionId,
				taskId: input.taskId,
			});
		} catch {
			return null;
		}
	}
	if (route?.kind !== 'review_route_receipt') return null;
	const ownClaim = claimTimeMs(route.createdAt);
	if (ownClaim === null) {
		return 'ROUTE_RECEIPT_SUPERSESSION_UNORDERED: this session route receipt has no claim time, and other parent sessions have bound route evidence for this task';
	}
	for (const [foreignSessionId, latestRecordedAt] of foreignLatestRecordedAt) {
		let foreignClaim: number | null = null;
		try {
			foreignClaim = claimTimeMs(
				readReviewRouteReceiptSync({
					projectRoot: input.directory,
					sessionId: foreignSessionId,
					taskId: input.taskId,
				})?.createdAt,
			);
		} catch {
			foreignClaim = null;
		}
		foreignClaim ??= claimTimeMs(latestRecordedAt);
		if (foreignClaim === null) {
			return 'ROUTE_RECEIPT_SUPERSESSION_UNORDERED: the claim time of another parent session that bound route evidence for this task cannot be established';
		}
		if (foreignClaim > ownClaim) {
			return 'ROUTE_RECEIPT_SUPERSEDED: a later parent session has claimed this task Stage-B route and bound route evidence on its requirements chain';
		}
	}
	return null;
}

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
