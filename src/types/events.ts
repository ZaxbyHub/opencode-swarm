/**
 * v6.19.0 JSONL Event Types
 * Event interfaces for the prompt-quality and adversarial robustness update
 */

export interface SoundingBoardConsultedEvent {
	type: 'sounding_board_consulted';
	timestamp: string;
	architectQuery: string;
	criticVerdict: 'UNNECESSARY' | 'REPHRASE' | 'APPROVED' | 'RESOLVE';
	phase: number;
	taskId?: string;
}

export interface ArchitectLoopDetectedEvent {
	type: 'architect_loop_detected';
	timestamp: string;
	impasseDescription: string;
	occurrenceCount: number;
	phase: number;
	taskId?: string;
}

export interface PrecedentManipulationDetectedEvent {
	type: 'precedent_manipulation_detected';
	timestamp: string;
	pattern: 'PRECEDENT_MANIPULATION';
	severity: 'HIGHEST';
	detectedIn: string;
	phase: number;
	taskId?: string;
}

export interface CoderSelfAuditEvent {
	type: 'coder_self_audit';
	timestamp: string;
	taskId: string;
	filesModified: string[];
	checklistResults: {
		filesMatchSpec: boolean;
		noExtraFunctionality: boolean;
		noSkippedAcceptanceCriteria: boolean;
		didNotRunTests: boolean;
		syntaxCheckPassed: boolean;
	};
	meta: {
		summary: string;
	};
}

export interface CoderRetryCircuitBreakerEvent {
	type: 'coder_retry_circuit_breaker';
	timestamp: string;
	taskId: string;
	generation?: number;
	retryEpoch: number;
	rejectionCount: number;
	rejectionHistory: string[];
	phase: number;
	action:
		| 'sounding_board_consultation'
		| 'simplification'
		| 'user_escalation'
		| 'sounding_board_manual_approval';
	/** Present only on sounding_board_manual_approval (issue #2703): the
	 * architect-stated justification for the manual override, bounded to 500
	 * chars by the recorder. */
	reason?: string;
	/** Present only on sounding_board_manual_approval (issue #4391): the stored
	 * sounding-board answer that was the proof, `direct:<session>` or
	 * `parent-coder:<session>`. */
	consultationProof?: string;
}

export interface AgentConflictDetectedEvent {
	type: 'agent_conflict_detected';
	timestamp: string;
	sessionId: string;
	phase: number;
	taskId?: string;
	sourceAgent: 'architect' | 'coder' | 'reviewer' | 'critic' | 'test_engineer';
	targetAgent: 'architect' | 'coder' | 'reviewer' | 'critic' | 'test_engineer';
	conflictType:
		| 'feedback_rejection'
		| 'authority_collision'
		| 'retry_spiral'
		| 'scope_disagreement'
		| 'quality_gate_dispute';
	resolutionPath:
		| 'self_resolve'
		| 'soundingboard'
		| 'simplification'
		| 'sme_consult'
		| 'user_escalation';
	summary: string;
}

export interface AuthorityHandoffResolvedEvent {
	type: 'authority_handoff_resolved';
	timestamp: string;
	sessionId: string;
	previousAgent: string;
	newAgent: string;
	reason:
		| 'task_complete'
		| 'stale_delegation'
		| 'conflict_escalation'
		| 'manual_reset';
}

export interface SpecStaleDetectedEvent {
	type: 'spec_stale_detected';
	timestamp: string;
	phase: number;
	specHash_plan: string;
	specHash_current: string | null;
	reason: string;
	planTitle: string;
}

export interface SpecDriftAcknowledgedEvent {
	type: 'spec_drift_acknowledged';
	timestamp: string;
	phase: number;
	planTitle: string;
	acknowledgedBy: string;
	previousHash: string;
	newHash: string | null;
	markerHash: string;
	transitionId: string;
}

export interface SpecDriftRepairedEvent {
	type: 'spec_drift_repaired';
	timestamp: string;
	phase: number;
	planTitle: string;
	repairedBy: string;
	previousHash: string;
	newHash: string | null;
	markerHash: string;
	transitionId: string;
}

export interface TaskWorkflowRepairedEvent {
	type: 'task_workflow_repaired';
	timestamp: string;
	taskId: string;
	transitionId: string;
	reason: string;
	actor: string;
	oldPlanStatus: string;
	newPlanStatus: 'in_progress';
	oldWorkflowState: string;
	newWorkflowState: 'idle';
	generation: number;
	/**
	 * #4164: whether the operator opted in to keeping the reviewer/
	 * test_engineer/critic receipts across this repair. Absent on events
	 * recorded before the flag existed (those repairs cleared every receipt).
	 */
	retainStageBVerdicts?: boolean;
}

/**
 * Emitted whenever savePlan removes one or more tasks from the prior plan
 * (issue #853). Functional during replayFromLedger (post-merge fix) — the
 * ledger commit precedes the plan.json rename, so rebuild must drop the
 * task to maintain crash consistency. The `source` identifies the caller
 * (e.g. 'save_plan_tool', 'phase_complete_rebuild_from_ledger'); the
 * removal reason rides on the `payload` envelope to match LedgerEvent.
 */
export interface TaskRemovedEvent {
	type: 'task_removed';
	timestamp: string;
	task_id: string;
	phase_id: number;
	from_status: string;
	source: string;
	payload?: {
		reason?: string;
		source?: string;
	};
}

export interface PrmPatternDetectedEvent {
	type: 'prm_pattern_detected';
	timestamp: string;
	sessionId: string;
	pattern: string;
	severity: string;
	category: string;
	stepRange: [number, number];
}

export interface PrmCourseCorrectionInjectedEvent {
	type: 'prm_course_correction_injected';
	timestamp: string;
	sessionId: string;
	pattern: string;
	level: number;
}

export interface PrmEscalationTriggeredEvent {
	type: 'prm_escalation_triggered';
	timestamp: string;
	sessionId: string;
	pattern: string;
	level: number;
	occurrenceCount: number;
}

export interface PrmHardStopEvent {
	type: 'prm_hard_stop';
	timestamp: string;
	sessionId: string;
	pattern: string;
	level: number;
	occurrenceCount: number;
}

/**
 * Issue #2063 C2 — the hard stop was DELIVERED (denial thrown at the agent),
 * as opposed to {@link PrmHardStopEvent} which records that it was TRIGGERED.
 * The pair makes "armed but never reached the model" observable.
 */
export interface PrmHardStopDeliveredEvent {
	type: 'prm_hard_stop_delivered';
	timestamp: string;
	sessionId: string;
	pattern: string;
	level: number;
	occurrenceCount: number;
}

/**
 * Issue #2678 — a PRM hard-stop EPISODE reached its bounded TERMINAL/handoff
 * state (fired exactly once per terminal transition). The third of the three
 * noninterchangeable counters: TRIGGER (`prm_hard_stop`), DELIVERY
 * (`prm_hard_stop_delivered`), TERMINAL (this event).
 */
export interface PrmHardStopTerminalEvent {
	type: 'prm_hard_stop_terminal';
	timestamp: string;
	sessionId: string;
	pattern: string;
	level: number;
	occurrenceCount: number;
}

// Union type for all v6.19 events
export type V619Event =
	| SoundingBoardConsultedEvent
	| ArchitectLoopDetectedEvent
	| PrecedentManipulationDetectedEvent
	| CoderSelfAuditEvent
	| CoderRetryCircuitBreakerEvent
	| AgentConflictDetectedEvent
	| AuthorityHandoffResolvedEvent
	| SpecStaleDetectedEvent
	| SpecDriftAcknowledgedEvent
	| SpecDriftRepairedEvent
	| TaskWorkflowRepairedEvent
	| TaskRemovedEvent
	| PrmPatternDetectedEvent
	| PrmCourseCorrectionInjectedEvent
	| PrmEscalationTriggeredEvent
	| PrmHardStopEvent
	| PrmHardStopTerminalEvent
	| PrmHardStopDeliveredEvent;
