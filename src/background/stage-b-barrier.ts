import { type AgentSessionState, hasBothStageBCompletions } from '../state.js';

/**
 * Issue #4229: the ONE Stage-B advancement barrier predicate, shared by the
 * background settlement loop (stage-b-gates.ts applyStageBStateCompletion) and
 * the foreground delegation-gate toolAfter arm, so the two cannot drift.
 *
 * The barrier advances a task to tests_run only when the route decision is
 * complete AND at least one of these proofs holds:
 *  - the volatile live projection (`session.stageBCompletion`) holds both the
 *    reviewer and the test_engineer for this task;
 *  - the task is durably test-engineer exempt and this settlement is the
 *    reviewer's;
 *  - the durable workflow already reached tests_run in the SAME generation the
 *    settlement was launched for. The durable reducer only reaches tests_run
 *    with every required gate present and a complete route, and it rotates the
 *    generation (and clears the gates) on accepted_mutation / repair_idle, so
 *    this fallback rescues a live view whose projection was lost on restart,
 *    rehydration or a recovery view refresh, without resurrecting an earlier
 *    cycle's completion. A generation mismatch fails closed,
 *    and so does `expectedGeneration === undefined`: a caller with no launch
 *    generation gets no durable fallback at all (only the live projection and
 *    the exempt-reviewer proofs).
 *
 * Pure: no I/O. Callers read the durable workflow themselves.
 */
export interface StageBBarrierInput {
	session: AgentSessionState;
	taskId: string;
	routeComplete: boolean;
	agent: 'reviewer' | 'test_engineer';
	testEngineerExempt: boolean;
	durableWorkflow: { state: string; generation: number } | null | undefined;
	expectedGeneration: number | undefined;
}

export function isStageBBarrierSatisfied(input: StageBBarrierInput): boolean {
	if (!input.routeComplete) return false;
	const durableComplete =
		input.expectedGeneration !== undefined &&
		input.durableWorkflow?.state === 'tests_run' &&
		input.durableWorkflow.generation === input.expectedGeneration;
	return (
		hasBothStageBCompletions(input.session, input.taskId) ||
		(input.testEngineerExempt && input.agent === 'reviewer') ||
		durableComplete
	);
}
