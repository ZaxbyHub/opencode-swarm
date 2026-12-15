/**
 * Save plan tool for persisting validated implementation plans.
 * Allows the Architect agent to save structured plans to .swarm/plan.json and .swarm/plan.md.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolDefinition } from '@opencode-ai/plugin/tool';
import { z } from 'zod';
import { loadPluginConfigWithMeta } from '../config';
import {
	type ExecutionProfile,
	ExecutionProfileSchema,
	ExternalEvidenceAnchorSchema,
	type Phase,
	type Plan,
	PlanSchema,
	type RuntimePlan,
	resolveActivePhaseId,
	type Task,
	type TaskStatus,
} from '../config/plan-schema';
import type { PluginConfig } from '../config/schema';
// QA gate check — first save-plan integration with profile store
import {
	getOrCreateProfileForIdentity,
	getProfileLookupForIdentity,
} from '../db/qa-gate-profile.js';
import { isEpicModeConfigEnabled } from '../epic/config-gate.js';
import {
	computeSavePlanEpicShaping,
	type EpicSavePlanShaping,
} from '../epic/plan-shaping-seam.js';
import { taskEvidencePath } from '../evidence/task-file.js';
import { transitionTaskWorkflowEvidence } from '../gate-evidence';
import { tryAcquireLock } from '../parallel/file-locks.js';
import { writeCheckpoint } from '../plan/checkpoint';
import {
	appendLedgerEvent,
	computePlanLedgerHash,
	readLedgerEvents,
	takeSnapshotWithRetry,
} from '../plan/ledger';
import {
	loadPlan,
	loadPlanJsonOnly,
	PlanTaskRemovalNotAcknowledgedError,
	savePlan,
} from '../plan/manager';
import { resolvePlanningProfile } from '../plan/planning-profile';
import { derivePlanId } from '../plan/utils.js';

/**
 * DI seam for hermetic config-load substitution in tests (AGENTS.md invariant 7).
 * Mirrors `src/tools/apply-patch.ts`. Tests override
 * `_internals.loadPluginConfigWithMeta` and restore it in `afterEach` instead of
 * writing real config files or using `mock.module` (which leaks across test
 * files in Bun's shared runner). Used by the #2504 conservative-preset
 * new-plan default below.
 */
export const _internals = {
	loadPluginConfigWithMeta,
	computeSavePlanEpicShaping,
};

import { formatLegacyQaBindingRecovery } from '../qa-gate/recovery.js';
import { normalizeScopeFiles } from '../scope/scope-binding.js';
import { readEffectiveSpecSync } from '../sdd/effective-spec';
import * as logger from '../utils/logger';
import {
	assertProjectRoot,
	hasExplicitProjectBoundary,
	isStrictPathDescendant,
} from '../utils/project-boundary';
import { escapeRegex } from '../utils/regex';
import { createSwarmTool } from './create-tool';
import { extractRequirements } from './req-coverage';

/** Test seam for the snapshot retry helper (FR-004). */
export const _test_exports = { takeSnapshotWithRetry };

/**
 * Arguments for the save_plan tool
 */
export interface SavePlanArgs {
	title: string;
	swarm_id: string;
	phases: Array<{
		id: number;
		name: string;
		tasks: Array<{
			id: string;
			description: string;
			size?: 'small' | 'medium' | 'large';
			depends?: string[];
			acceptance?: string;
			/** Exact project-relative paths this task is expected to modify. */
			files_touched?: string[];
			/** Spec FR-###/SC-### IDs this task maps to (issue #1687, FR-000). */
			fr_refs?: string[];
			/**
			 * External-evidence completion class (issue #3422) — declare
			 * 'external_git' for deliverables proven outside coder mutations
			 * (commit/push, gh ops). Omission on a revision preserves the
			 * prior declaration; an explicit 'coder_mutation' clears it.
			 */
			evidence_class?: 'coder_mutation' | 'external_git';
			/**
			 * Pinned read-only git anchors attesting the external deliverable
			 * (issue #3422). Require evidence_class === 'external_git'.
			 */
			evidence_anchors?: Array<{
				command: string;
				expect?: string;
				expect_prefix?: string;
			}>;
		}>;
	}>;
	/**
	 * Must be the project root directory. When provided, it anchors all .swarm directory
	 * creation and plan file operations to the project root (issue #577).
	 * Omit to use the fallback directory (injected by createSwarmTool, typically process.cwd()).
	 */
	working_directory?: string;
	/**
	 * When true, all task statuses are reset to 'pending' and existing completed
	 * statuses are NOT preserved.  Use this when creating a fresh revision of a
	 * plan where prior completion state should no longer apply (e.g., re-planning
	 * after a failed phase).  Defaults to false (existing statuses preserved).
	 */
	reset_statuses?: boolean;
	/**
	 * Issue #853: tasks that are present in the prior plan but intentionally
	 * being removed by this save. Every task missing from `phases` must be
	 * enumerated here, otherwise save_plan rejects with
	 * `PLAN_TASK_REMOVAL_NOT_ACKNOWLEDGED`.
	 */
	removed_task_ids?: string[];
	/**
	 * Human-readable reason for the removals listed in `removed_task_ids`.
	 * Must be non-empty when `removed_task_ids` is non-empty. Recorded on
	 * each `task_removed` ledger event for audit.
	 */
	removal_reason?: string;
	/**
	 * Required when both `reset_statuses` is true AND at least one task is
	 * missing from the new plan. Without this flag set, save_plan rejects to
	 * prevent a destructive reset from silently dropping unfinished work.
	 */
	confirm_destructive_reset?: boolean;
	/**
	 * When true, allows save_plan to overwrite an existing plan that has a
	 * different identity (swarm_id + title). Without this flag, save_plan
	 * rejects with PLAN_IDENTITY_MISMATCH if the incoming identity differs
	 * from the existing plan's identity.
	 */
	confirm_identity_change?: boolean;
	/**
	 * When true, allows saving a plan even when required FR-### MUST/SHALL
	 * requirements from the effective spec are not explicitly mapped in task
	 * descriptions or acceptance criteria.
	 */
	confirm_requirement_coverage_gaps?: boolean;
	/**
	 * Architect-facing concurrency controls for this plan.
	 * When execution_profile.locked is true the profile is immutable — subsequent
	 * save_plan calls that try to change it will be rejected (fail-closed).
	 * Omit to leave the current profile unchanged.
	 */
	execution_profile?: Partial<ExecutionProfile>;
	/**
	 * Narrow recovery mode for stale plan.json projections whose ledger replay
	 * previously failed. When true, save_plan will only accept an unchanged
	 * semantic re-save that reconverges plan.json with the authoritative ledger.
	 */
	reconcile_ledger_projection?: boolean;
}

/**
 * Result from executing save_plan
 */
export interface SavePlanResult {
	success: boolean;
	message: string;
	plan_path?: string;
	phases_count?: number;
	tasks_count?: number;
	errors?: string[];
	warnings?: string[];
	recovery_guidance?: string;
	requirement_coverage?: RequirementCoverageResult;
	/** The resolved execution_profile that was persisted, if any. */
	execution_profile?: ExecutionProfile;
	/**
	 * Epic v2 C7 plan-shaping advisory — present only when
	 * `epic.mode.enabled` is true and no epic is open.
	 */
	epic_shaping?: EpicSavePlanShaping;
}

interface RequirementCoverageEntry {
	id: string;
	obligation: 'MUST' | 'SHOULD' | 'SHALL' | null;
	text: string;
	mapped_task_ids: string[];
}

interface RequirementCoverageResult {
	status: 'passed' | 'failed' | 'override';
	total_requirements: number;
	covered_count: number;
	missing_count: number;
	blocking_missing_count: number;
	covered: RequirementCoverageEntry[];
	missing: RequirementCoverageEntry[];
	blocking_missing: RequirementCoverageEntry[];
}

function executionProfilesEqual(
	a: NonNullable<Plan['execution_profile']>,
	b: NonNullable<Plan['execution_profile']>,
): boolean {
	return (
		a.parallelization_enabled === b.parallelization_enabled &&
		a.max_concurrent_tasks === b.max_concurrent_tasks &&
		a.council_parallel === b.council_parallel &&
		a.locked === b.locked &&
		a.auto_proceed === b.auto_proceed &&
		a.commit_after_each_completed_task === b.commit_after_each_completed_task &&
		a.planning_profile === b.planning_profile
	);
}

type LedgerTailCapture = { seq: number; plan_hash_after: string };

export function isLedgerProjectionReconcileRequest(
	args: Pick<SavePlanArgs, 'reconcile_ledger_projection'>,
): boolean {
	return args.reconcile_ledger_projection === true;
}

export function isPureLedgerProjectionReconcileRequest(
	args: SavePlanArgs,
): boolean {
	return (
		isLedgerProjectionReconcileRequest(args) &&
		args.reset_statuses !== true &&
		(args.removed_task_ids?.length ?? 0) === 0 &&
		(args.removal_reason?.trim().length ?? 0) === 0 &&
		args.confirm_destructive_reset !== true &&
		args.confirm_identity_change !== true &&
		args.confirm_requirement_coverage_gaps !== true
	);
}

function derivePhaseStatusesForComparison(plan: Plan): void {
	for (const phase of plan.phases) {
		const tasks = phase.tasks;
		if (
			tasks.length > 0 &&
			tasks.every((task) => task.status === 'completed')
		) {
			phase.status = 'complete';
		} else if (tasks.some((task) => task.status === 'in_progress')) {
			phase.status = 'in_progress';
		} else if (tasks.some((task) => task.status === 'blocked')) {
			phase.status = 'blocked';
		} else {
			phase.status = 'pending';
		}
	}
}

function normalizePlanForReconcileComparison(
	plan: Plan,
): Record<string, unknown> {
	return {
		schema_version: plan.schema_version,
		title: plan.title,
		swarm: plan.swarm,
		current_phase: plan.current_phase,
		migration_status: plan.migration_status,
		execution_profile: plan.execution_profile
			? {
					parallelization_enabled:
						plan.execution_profile.parallelization_enabled,
					max_concurrent_tasks: plan.execution_profile.max_concurrent_tasks,
					council_parallel: plan.execution_profile.council_parallel,
					locked: plan.execution_profile.locked,
					auto_proceed: plan.execution_profile.auto_proceed,
					commit_after_each_completed_task:
						plan.execution_profile.commit_after_each_completed_task,
					...(plan.execution_profile.planning_profile !== undefined
						? {
								planning_profile: plan.execution_profile.planning_profile,
							}
						: {}),
				}
			: undefined,
		phases: plan.phases.map((phase) => ({
			id: phase.id,
			name: phase.name,
			status: phase.status,
			tasks: phase.tasks.map((task) => ({
				id: task.id,
				phase: task.phase,
				status: task.status,
				size: task.size,
				description: task.description,
				depends: task.depends,
				acceptance: task.acceptance,
				files_touched: task.files_touched,
				fr_refs: task.fr_refs,
				// #3422: declaration edits are real semantic changes — a
				// stale-projection reconcile that silently rewrote a
				// declaration would bypass the revocation pass below.
				evidence_class: task.evidence_class,
				evidence_anchors: task.evidence_anchors,
			})),
		})),
	};
}

/**
 * Deterministic comparison key for an #3422 evidence declaration. Anchors are
 * an ORDERED list, so order changes count as declaration changes; key order
 * inside each anchor is normalized so prior-plan and constructed-plan objects
 * compare equal regardless of JSON key order.
 */
function canonicalDeclarationKey(
	evidenceClass: Task['evidence_class'],
	evidenceAnchors: Task['evidence_anchors'],
): string {
	return JSON.stringify([
		evidenceClass ?? null,
		(evidenceAnchors ?? []).map((anchor) => [
			anchor.command,
			anchor.expect ?? null,
			anchor.expect_prefix ?? null,
		]),
	]);
}

async function readLedgerTailCapture(
	directory: string,
): Promise<LedgerTailCapture | null> {
	const events = await readLedgerEvents(directory);
	const tail = events[events.length - 1];
	if (!tail) {
		return null;
	}
	return { seq: tail.seq, plan_hash_after: tail.plan_hash_after };
}

function materializeResolvedExecutionProfile(
	profile: ExecutionProfile,
	persistedPlanningProfile: ExecutionProfile['planning_profile'],
): ExecutionProfile {
	if (persistedPlanningProfile === undefined) {
		const { planning_profile: _planningProfile, ...withoutPlanningProfile } =
			profile;
		return withoutPlanningProfile;
	}
	return {
		...profile,
		planning_profile: persistedPlanningProfile,
	};
}

function canRatchetLockedPlanningProfile(
	existingProfile: NonNullable<Plan['execution_profile']>,
	requestedProfile: NonNullable<Plan['execution_profile']>,
): boolean {
	return (
		existingProfile.planning_profile === 'balanced' &&
		requestedProfile.planning_profile === 'strict' &&
		existingProfile.parallelization_enabled ===
			requestedProfile.parallelization_enabled &&
		existingProfile.max_concurrent_tasks ===
			requestedProfile.max_concurrent_tasks &&
		existingProfile.council_parallel === requestedProfile.council_parallel &&
		existingProfile.locked === requestedProfile.locked &&
		existingProfile.auto_proceed === requestedProfile.auto_proceed &&
		existingProfile.commit_after_each_completed_task ===
			requestedProfile.commit_after_each_completed_task
	);
}

function evaluateRequirementCoverage(
	specContent: string | undefined,
	args: SavePlanArgs,
): RequirementCoverageResult | null {
	if (!specContent) return null;

	const requirements = extractRequirements(specContent);
	if (requirements.length === 0) return null;

	const covered: RequirementCoverageEntry[] = [];
	const missing: RequirementCoverageEntry[] = [];

	for (const requirement of requirements) {
		const mappedTaskIds: string[] = [];
		// Issue #2501: a requirement may carry a feature-scoped id
		// (`<featureId>/FR-###`). Task text (or fr_refs) may cite either the full
		// namespaced id or the natural bare `FR-###` form — both count as mapping.
		const bareSuffix = requirement.id.includes('/')
			? requirement.id.slice(requirement.id.lastIndexOf('/') + 1)
			: null;
		const idPattern = new RegExp(
			`\\b(?:${[requirement.id, ...(bareSuffix ? [bareSuffix] : [])].map(escapeRegex).join('|')})\\b`,
			'i',
		);
		for (const phase of args.phases) {
			for (const task of phase.tasks) {
				const taskText = `${task.description}\n${task.acceptance ?? ''}`;
				const matchesFreeText = idPattern.test(taskText);
				// FR-000/FR-004: also treat a requirement as covered when the
				// task explicitly maps to it via fr_refs, in addition to the
				// existing free-text fallback. fr_refs is `undefined` for any
				// task that doesn't set it (schema uses `.optional()`, not
				// `.default([])`), so it must be null-guarded. #2501: a bare
				// fr_ref entry covers the namespaced requirement it suffixes.
				const matchesFrRefs =
					task.fr_refs?.some(
						(ref) =>
							ref === requirement.id ||
							(bareSuffix !== null && ref === bareSuffix),
					) ?? false;
				if (matchesFreeText || matchesFrRefs) {
					mappedTaskIds.push(task.id);
				}
			}
		}

		const entry: RequirementCoverageEntry = {
			id: requirement.id,
			obligation: requirement.obligation,
			text: requirement.text,
			mapped_task_ids: mappedTaskIds,
		};
		if (mappedTaskIds.length > 0) {
			covered.push(entry);
		} else {
			missing.push(entry);
		}
	}

	const blockingMissing = missing.filter(
		(entry) => entry.obligation === 'MUST' || entry.obligation === 'SHALL',
	);

	return {
		status:
			blockingMissing.length > 0
				? args.confirm_requirement_coverage_gaps === true
					? 'override'
					: 'failed'
				: 'passed',
		total_requirements: requirements.length,
		covered_count: covered.length,
		missing_count: missing.length,
		blocking_missing_count: blockingMissing.length,
		covered,
		missing,
		blocking_missing: blockingMissing,
	};
}

/**
 * Detect template placeholder content (e.g., [task], [Project], [description], [N]).
 * These patterns indicate the LLM reproduced template examples literally rather than
 * filling in real content from the specification.
 * @param args - The save plan arguments to validate
 * @returns Array of issue strings describing found placeholders
 */
export function detectPlaceholderContent(args: SavePlanArgs): string[] {
	const issues: string[] = [];
	// Pattern matches strings like [task], [Project], [description], [N]
	// - starts with [
	// - contains at least one word character
	// - ends with ]
	const placeholderPattern = /^\[\w[\w\s]*\]$/;

	// Check title
	if (placeholderPattern.test(args.title.trim())) {
		issues.push(
			`Plan title appears to be a template placeholder: "${args.title}"`,
		);
	}

	// Check each phase name
	for (const phase of args.phases) {
		if (placeholderPattern.test(phase.name.trim())) {
			issues.push(
				`Phase ${phase.id} name appears to be a template placeholder: "${phase.name}"`,
			);
		}

		// Check each task description
		for (const task of phase.tasks) {
			if (placeholderPattern.test(task.description.trim())) {
				issues.push(
					`Task ${task.id} description appears to be a template placeholder: "${task.description}"`,
				);
			}
		}
	}

	return issues;
}

/**
 * Validate target workspace path.
 * Rejects missing, empty, whitespace-only, and traversal-style paths.
 * @param target - The target workspace path to validate
 * @param source - Description of the source (for error messages)
 * @returns Error message if invalid, undefined if valid
 */
export function validateTargetWorkspace(
	target: string | undefined,
	source: string,
): string | undefined {
	// Reject missing
	if (target === undefined || target === null) {
		return `Target workspace is required: ${source} not provided`;
	}

	// Reject empty or whitespace-only
	const trimmed = target.trim();
	if (trimmed.length === 0) {
		return `Target workspace cannot be empty or whitespace: ${source}`;
	}

	// Reject path traversal patterns
	const normalized = trimmed.replace(/\\/g, '/');
	if (normalized.includes('..')) {
		return `Target workspace cannot contain path traversal: ${source} contains ".."`;
	}

	return undefined;
}

/**
 * #4190: find dependency cycles that this revision CREATES through an
 * INHERITED depends edge (a task whose `depends` was omitted in the call and
 * resolved from the prior plan). Edge `u -> v` means "u depends on v".
 *
 * A cycle is reported only if it contains at least one NEW edge (absent from
 * `priorEdges`, the prior plan's edge set) AND at least one inherited edge.
 * Cycles made entirely of pre-existing edges are accepted, as base would
 * accept re-saving them explicitly, and explicit-only new cycles are not
 * checked. Inherited edges are always prior edges (keyed by task id, so a
 * moved task's inherited edge is not new); a new edge is always explicit.
 *
 * Algorithm: for every new edge `a -> b`, run a BFS from `b` to `a` over the
 * product graph (node, sawInherited). Reaching (a, true) means a closed walk
 * through the new edge that uses an inherited edge. This is O(new * (V+E)).
 * It is exact except for a conservative figure-eight case: a closed walk that
 * joins an explicit-only new cycle and a separate old inherited cycle sharing
 * a node is also reported, since both lie in one strongly connected component
 * of the resolved graph. `argPhases` and `resolvedPhases` are index-aligned.
 */
function findInheritedDependsCycles(
	argPhases: SavePlanArgs['phases'],
	resolvedPhases: Plan['phases'],
	priorEdges: ReadonlySet<string>,
): string[][] {
	// adjacency: node -> [(dep, inherited)] in deterministic insertion order.
	const adjacency = new Map<string, Array<[string, boolean]>>();
	const newEdges: Array<[string, string]> = [];
	let anyInherited = false;
	argPhases.forEach((phase, pi) => {
		phase.tasks.forEach((task, ti) => {
			const inherited = task.depends === undefined;
			const edges = adjacency.get(task.id) ?? [];
			for (const dep of resolvedPhases[pi].tasks[ti].depends) {
				if (inherited) anyInherited = true;
				edges.push([dep, inherited]);
				if (!priorEdges.has(`${task.id}->${dep}`)) {
					newEdges.push([task.id, dep]);
				}
			}
			adjacency.set(task.id, edges);
		});
	});
	// A cycle needs a new edge and an inherited edge; skip every BFS otherwise
	// (a dense first save has all edges new and none inherited).
	if (!anyInherited || newEdges.length === 0) return [];
	const cycles: string[][] = [];
	const seen = new Set<string>();
	for (const [from, to] of newEdges) {
		// BFS over (node, sawInherited) from `to`; goal is (from, true).
		const startKey = `${to}|0`;
		const parent = new Map<string, string | null>([[startKey, null]]);
		const queue: Array<[string, boolean]> = [[to, false]];
		let goal: string | null = null;
		for (let head = 0; head < queue.length && goal === null; head++) {
			const [node, flag] = queue[head];
			if (node === from && flag) {
				goal = `${node}|1`;
				break;
			}
			for (const [next, edgeInherited] of adjacency.get(node) ?? []) {
				const nextFlag = flag || edgeInherited;
				const key = `${next}|${nextFlag ? 1 : 0}`;
				if (!parent.has(key)) {
					parent.set(key, `${node}|${flag ? 1 : 0}`);
					queue.push([next, nextFlag]);
				}
			}
		}
		if (goal === null) continue;
		const cycle: string[] = [];
		for (
			let cur: string | null | undefined = goal;
			cur !== null && cur !== undefined;
			cur = parent.get(cur)
		) {
			cycle.push(cur.slice(0, cur.lastIndexOf('|')));
		}
		// cycle is from <- ... <- to; reverse to read to -> ... -> from
		cycle.reverse();
		const key = [...cycle].sort().join('|');
		if (!seen.has(key)) {
			seen.add(key);
			cycles.push(cycle);
		}
	}
	return cycles;
}

/**
 * #4190: cursor rank of each phase, indexed like `plan.phases`. Mirrors the
 * canonical active-phase resolver (`resolveActivePhaseId`) used by the
 * delegation gate: the active phase (a non-terminal `current_phase`, else the
 * first non-terminal phase) runs first; when it finishes the cursor falls back
 * to the first non-terminal phase in array order, so every other phase ranks by
 * array position after it.
 */
function phaseExecutionRanks(plan: Plan): number[] {
	const activeId = resolveActivePhaseId(plan);
	return plan.phases.map((phase, pi) => (phase.id === activeId ? 0 : pi + 1));
}

/** #4190: where a task sits, for the forward-phase guard. */
type PhaseSlot = { phaseId: number; pos: number; rank: number };

/**
 * #4190: whether `to` runs later than `from`. Two schedulers read the plan:
 * the delegation gate follows the cursor order (`phaseExecutionRanks`) and
 * epic wave selection follows array order (`epicCurrentPhase`), so a target
 * that is later in EITHER order can stall the dependent.
 */
function runsLater(from: PhaseSlot, to: PhaseSlot): boolean {
	return to.rank > from.rank || to.pos > from.pos;
}

/**
 * #4190: find INHERITED depends edges `a -> b` (a's `depends` omitted in the
 * call) that point at an uncompleted task in a phase that runs later than a's
 * phase (`runsLater`). Such a dependency would not become eligible while a's
 * phase is active. A target that is completed or closed is treated as
 * satisfied, as the delegation gate does, and a dependent that is completed or
 * closed is never scheduled again; both are skipped. An edge the prior plan
 * already stored as later-running is accepted unchanged only when neither
 * task changed phase and, for each order in which it runs later now, it
 * already ran later in that order before; `priorSlot` holds only tasks that were not yet completed
 * or closed in the prior plan (empty under an identity change, where nothing
 * is inherited), so a reset that reopens a finished end gets no exemption.
 * O(E). `argPhases` and `resolvedPhases` are index-aligned; `resolvedRanks` is
 * indexed like `resolvedPhases`.
 */
function findInheritedForwardPhaseDepends(
	argPhases: SavePlanArgs['phases'],
	resolvedPhases: Plan['phases'],
	resolvedRanks: readonly number[],
	priorSlot: ReadonlyMap<string, PhaseSlot>,
): Array<{ from: string; to: string; fromPhase: number; toPhase: number }> {
	const resolvedPos = new Map<string, number>();
	const resolvedStatus = new Map<string, string>();
	resolvedPhases.forEach((phase, pi) => {
		for (const t of phase.tasks) {
			resolvedPos.set(t.id, pi);
			resolvedStatus.set(t.id, t.status);
		}
	});
	const slotAt = (pos: number): PhaseSlot => ({
		phaseId: resolvedPhases[pos].id,
		pos,
		rank: resolvedRanks[pos],
	});
	const found: Array<{
		from: string;
		to: string;
		fromPhase: number;
		toPhase: number;
	}> = [];
	argPhases.forEach((phase, pi) => {
		phase.tasks.forEach((task, ti) => {
			if (task.depends !== undefined) return;
			const resolvedTask = resolvedPhases[pi].tasks[ti];
			if (
				resolvedTask.status === 'completed' ||
				resolvedTask.status === 'closed'
			) {
				return; // a finished dependent is never scheduled again
			}
			const fromSlot = slotAt(pi);
			for (const dep of resolvedTask.depends) {
				const depPos = resolvedPos.get(dep);
				if (depPos === undefined) continue;
				const toSlot = slotAt(depPos);
				if (!runsLater(fromSlot, toSlot)) continue;
				const depStatus = resolvedStatus.get(dep);
				if (depStatus === 'completed' || depStatus === 'closed') continue;
				const priorFrom = priorSlot.get(task.id);
				const priorTo = priorSlot.get(dep);
				if (
					priorFrom !== undefined &&
					priorTo !== undefined &&
					priorFrom.phaseId === fromSlot.phaseId &&
					priorTo.phaseId === toSlot.phaseId &&
					// Per order: a reset can move the cursor under an edge that
					// was forward only in array order, making it newly forward in
					// cursor order; that must not inherit the exemption.
					(toSlot.rank <= fromSlot.rank || priorTo.rank > priorFrom.rank) &&
					(toSlot.pos <= fromSlot.pos || priorTo.pos > priorFrom.pos)
				) {
					continue; // already stored as forward, neither task moved
				}
				found.push({
					from: task.id,
					to: dep,
					fromPhase: fromSlot.phaseId,
					toPhase: toSlot.phaseId,
				});
			}
		});
	});
	return found;
}

/**
 * Execute the save_plan tool.
 * Validates for placeholder content, builds a Plan object, and saves to disk.
 * @param args - The save plan arguments
 * @returns SavePlanResult with success status and details
 */
export async function executeSavePlan(
	args: SavePlanArgs,
	fallbackDir?: string,
): Promise<SavePlanResult> {
	// Step 0: Validate phase IDs and task ID formats
	const validationErrors: string[] = [];

	// Validate phase IDs (must be positive integers; must be unique — a
	// duplicated id would make find-first cursor/phase resolution ambiguous)
	const seenPhaseIds = new Set<number>();
	for (const phase of args.phases) {
		if (!Number.isInteger(phase.id) || phase.id <= 0) {
			validationErrors.push(
				`Phase ${phase.id} has invalid id: must be a positive integer`,
			);
		} else if (seenPhaseIds.has(phase.id)) {
			validationErrors.push(
				`Phase ${phase.id} is duplicated: phase ids must be unique`,
			);
		}
		seenPhaseIds.add(phase.id);

		// Validate task ID formats (must match /^\d+\.\d+(\.\d+)*$/)
		const taskIdPattern = /^\d+\.\d+(\.\d+)*$/;
		for (const task of phase.tasks) {
			if (!taskIdPattern.test(task.id)) {
				validationErrors.push(
					`Task '${task.id}' in phase ${phase.id} has invalid id format: must match N.M pattern (e.g. '1.1', '2.3')`,
				);
			}
		}
	}

	if (validationErrors.length > 0) {
		return {
			success: false,
			message: 'Plan rejected: invalid phase or task IDs',
			errors: validationErrors,
			recovery_guidance:
				'Phase IDs must be positive integers: 1, 2, 3 (not 0, -1, or decimals). ' +
				'Task IDs must use N.M format: "1.1", "2.3", "3.1". ' +
				'Call save_plan again with corrected ids. ' +
				'Never write .swarm/plan.json or .swarm/plan.md directly.',
		};
	}

	// Step 1: Detect placeholder content
	const placeholderIssues = detectPlaceholderContent(args);
	if (placeholderIssues.length > 0) {
		return {
			success: false,
			message: 'Plan rejected: contains template placeholder content',
			errors: placeholderIssues,
			recovery_guidance:
				'Use save_plan with corrected inputs to create or restructure plans. Never write .swarm/plan.json or .swarm/plan.md directly.',
		};
	}

	// Step 2: Validate target workspace - do NOT fall back to process.cwd()
	const targetWorkspace = args.working_directory ?? fallbackDir;
	const workspaceError = validateTargetWorkspace(
		targetWorkspace,
		args.working_directory ? 'working_directory' : 'fallbackDir',
	);
	if (workspaceError) {
		return {
			success: false,
			message:
				'Target workspace validation failed: provide working_directory parameter to save_plan',
			errors: [workspaceError],
			recovery_guidance:
				'Use save_plan with corrected inputs to create or restructure plans. Never write .swarm/plan.json or .swarm/plan.md directly.',
		};
	}

	// Project root anchor check — prevent .swarm from being created in subdirectories (issue #577).
	// If working_directory was explicitly provided, reject only if it is a subdirectory of fallbackDir.
	// If fallbackDir doesn't exist (CWD mismatch), trust the explicit working_directory.
	// Enforce the authoritative boundary before any spec snapshot, QA profile,
	// ledger, or projection I/O. A fallback comparison cannot detect an ordinary
	// descendant when the injected fallback is unrelated.
	try {
		assertProjectRoot(targetWorkspace as string);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			success: false,
			message,
			errors: [message],
			recovery_guidance:
				'Pass the project root, or add an explicit local .git/.opencode project boundary before retrying save_plan.',
		};
	}

	if (args.working_directory && fallbackDir) {
		const resolvedTarget = path.resolve(args.working_directory);
		const resolvedRoot = path.resolve(fallbackDir);

		// Check if fallbackDir exists (to detect CWD mismatch scenario)
		let fallbackExists = false;
		try {
			fs.accessSync(resolvedRoot, fs.constants.F_OK);
			fallbackExists = true;
		} catch {
			fallbackExists = false;
		}

		if (fallbackExists) {
			// Reject only if working_directory is a subdirectory of fallback.
			// Example: workingDir=/project/src, fallback=/project → src is a subdirectory of /project → REJECT
			// Example: workingDir=/project, fallback=/tmp/wrong → /project is NOT a subdirectory of /tmp/wrong → TRUST
			const isSubdirectory = isStrictPathDescendant(
				resolvedTarget,
				resolvedRoot,
			);
			if (isSubdirectory) {
				if (!hasExplicitProjectBoundary(resolvedTarget)) {
					return {
						success: false,
						message:
							`working_directory must be the project root. ` +
							`Got "${args.working_directory}" (resolves to "${resolvedTarget}"), ` +
							`which is a subdirectory of fallback "${resolvedRoot}". ` +
							`Omit working_directory or pass the project root explicitly.`,
						errors: [
							`working_directory "${resolvedTarget}" is a subdirectory of fallback "${resolvedRoot}"`,
						],
						recovery_guidance: `Pass working_directory: "${resolvedRoot}" or omit the field entirely.`,
					};
				}
			}
		}
		// Trust explicit working_directory (fallback doesn't exist, or not a subdirectory)
	}

	const dir = targetWorkspace as string;
	const reconcileLedgerProjection = isLedgerProjectionReconcileRequest(args);
	if (
		reconcileLedgerProjection &&
		!isPureLedgerProjectionReconcileRequest(args)
	) {
		return {
			success: false,
			message:
				'RECONCILE_LEDGER_PROJECTION_INVALID: reconcile_ledger_projection only permits an unchanged semantic re-save.',
			errors: [
				'Remove reset_statuses, task-removal acknowledgements, identity overrides, and requirement-coverage overrides before retrying reconcile_ledger_projection.',
			],
			recovery_guidance:
				'Retry with reconcile_ledger_projection: true only when save_plan is re-saving the same identity, task graph, statuses, and execution_profile to reconverge a stale projection.',
		};
	}

	const existingStatusMap: Map<string, TaskStatus> = new Map();
	const existingFilesMap: Map<string, string[]> = new Map();
	const priorTaskIds = new Set<string>();
	let preservedExecutionProfile: Plan['execution_profile'];
	let existingPlan: Awaited<ReturnType<typeof loadPlanJsonOnly>> = null;
	try {
		existingPlan = await loadPlanJsonOnly(dir);
	} catch {
		// First plan write or unreadable — proceed with defaults
	}
	if (existingPlan) {
		for (const phase of existingPlan.phases) {
			for (const task of phase.tasks) {
				priorTaskIds.add(task.id);
				existingFilesMap.set(task.id, [...task.files_touched]);
			}
		}
		if (!args.reset_statuses) {
			for (const phase of existingPlan.phases) {
				for (const task of phase.tasks) {
					existingStatusMap.set(task.id, task.status);
				}
			}
		}
		preservedExecutionProfile = existingPlan.execution_profile;
	}

	const reconcileLedgerTailCapture = reconcileLedgerProjection
		? await readLedgerTailCapture(dir).catch(() => null)
		: null;

	// Step 2.x: SPEC GATE - verify an effective spec exists and capture its hash/mtime.
	// .swarm/spec.md remains preferred. If absent, an OpenSpec-compatible
	// projection may satisfy the same canonical plan gate.
	let specMtime: string | undefined = reconcileLedgerProjection
		? existingPlan?.specMtime
		: undefined;
	let specHash: string | undefined = reconcileLedgerProjection
		? existingPlan?.specHash
		: undefined;
	let specContent: string | undefined;
	const planningProfileResolution = resolvePlanningProfile({
		directory: dir,
		incomingExecutionProfile: args.execution_profile,
		existingExecutionProfile: preservedExecutionProfile,
		resetStatuses: args.reset_statuses,
	});
	const effectivePlanningProfile = planningProfileResolution.effective;
	const persistedPlanningProfile = planningProfileResolution.persisted;

	// Locked-profile authorization is a preflight, not a late validation step.
	// Reject before spec snapshots, QA-profile exact binding, or any other durable
	// mutation so a forbidden profile change is transactionally side-effect free.
	if (
		existingPlan?.execution_profile?.locked &&
		args.execution_profile !== undefined &&
		!args.reset_statuses
	) {
		const requestedProfile = ExecutionProfileSchema.safeParse({
			...existingPlan.execution_profile,
			...args.execution_profile,
		});
		if (!requestedProfile.success) {
			return {
				success: false,
				message: 'Invalid execution_profile: schema validation failed',
				errors: requestedProfile.error.issues.map(
					(issue) => `${issue.path.join('.')}: ${issue.message}`,
				),
				recovery_guidance:
					'Check execution_profile fields: parallelization_enabled (boolean), ' +
					'max_concurrent_tasks (integer 1-64), council_parallel (boolean), locked (boolean), auto_proceed (boolean), commit_after_each_completed_task (boolean), planning_profile ("balanced" | "strict").',
			};
		}

		const requestedMaterializedProfile = materializeResolvedExecutionProfile(
			requestedProfile.data,
			persistedPlanningProfile,
		);
		if (
			executionProfilesEqual(
				existingPlan.execution_profile,
				requestedMaterializedProfile,
			)
		) {
			preservedExecutionProfile = existingPlan.execution_profile;
		} else if (
			canRatchetLockedPlanningProfile(
				existingPlan.execution_profile,
				requestedMaterializedProfile,
			)
		) {
			preservedExecutionProfile = requestedMaterializedProfile;
		} else {
			return {
				success: false,
				message:
					'EXECUTION_PROFILE_LOCKED: The execution_profile for this plan is locked and cannot be changed.',
				errors: [
					'execution_profile.locked is true — only a balanced→strict planning_profile ratchet is allowed without reset_statuses. All other profile changes are rejected.',
				],
				recovery_guidance:
					'Remove the execution_profile field from this save_plan call to preserve the locked profile, ' +
					'or use reset_statuses: true to start fresh (this clears the lock). ' +
					'Never modify execution_profile directly in plan.json.',
			};
		}
	}
	if (!reconcileLedgerProjection && process.env.SWARM_SKIP_SPEC_GATE !== '1') {
		const spec = readEffectiveSpecSync(targetWorkspace as string);
		if (!spec && effectivePlanningProfile === 'strict') {
			return {
				success: false,
				message:
					'SPEC_REQUIRED: an effective spec (native .swarm/spec.md, OpenSpec openspec/specs or openspec/changes, or Spec-Kit .specify/) must exist before saving a plan.',
				errors: [
					'No effective spec found — .swarm/spec.md is absent and no OpenSpec/Spec-Kit projection succeeded.',
				],
				recovery_guidance:
					'Obtain explicit user consent, then run /swarm sdd project (agent-invocable) to materialize an effective spec from SDD sources. If .swarm/spec.md already exists, pass --overwrite after consent. Alternatively, run /swarm specify to author a native spec. Never write .swarm/plan.json or .swarm/plan.md directly.',
			};
		}
		if (spec) {
			specMtime = spec.mtime ?? undefined;
			specHash = spec.hash;
			specContent = spec.content;
			// Persist spec content snapshot for future drift diffing (FR-001).
			// Uses a separate snapshot file to avoid bloating plan.json/plan-ledger.
			// Best-effort: failure does not affect plan save.
			try {
				const snapshotPath = path.join(
					targetWorkspace as string,
					'.swarm',
					'spec-snapshot.md',
				);
				await fs.promises.writeFile(snapshotPath, spec.content, 'utf-8');
			} catch {
				// Non-fatal: snapshot write failure does not affect plan save
			}
		}
	}

	// Step 2.y: QA GATE SELECTION CHECK
	// Gate selection is tool-owned state keyed to the exact future plan identity.
	// A context.md marker is not proof that set_qa_gates completed.
	// Bypass for CI: SWARM_SKIP_GATE_SELECTION=1.
	if (
		!reconcileLedgerProjection &&
		process.env.SWARM_SKIP_GATE_SELECTION !== '1'
	) {
		let profileLookup: ReturnType<typeof getProfileLookupForIdentity>;
		try {
			profileLookup = getProfileLookupForIdentity(targetWorkspace as string, {
				swarm: args.swarm_id,
				title: args.title,
			});
		} catch (error) {
			return {
				success: false,
				message:
					'QA_GATE_PROFILE_UNAVAILABLE: save_plan could not verify the durable QA gate selection.',
				errors: [
					error instanceof Error
						? `QA gate profile store read failed: ${error.message}`
						: 'QA gate profile store read failed',
				],
				recovery_guidance:
					'Repair access to .swarm/swarm.db, then retry get_qa_gate_profile and save_plan with the same swarm_id and title.',
			};
		}

		if (profileLookup.kind === 'missing') {
			if (effectivePlanningProfile === 'balanced') {
				try {
					getOrCreateProfileForIdentity(dir, {
						swarm: args.swarm_id,
						title: args.title,
					});
				} catch (error) {
					return {
						success: false,
						message:
							'QA_GATE_PROFILE_UNAVAILABLE: save_plan could not create the default balanced QA profile.',
						errors: [
							error instanceof Error
								? `QA gate profile bootstrap failed: ${error.message}`
								: 'QA gate profile bootstrap failed',
						],
						recovery_guidance:
							'Repair access to .swarm/swarm.db, then retry save_plan with the same swarm_id and title.',
					};
				}
			} else {
				return {
					success: false,
					message:
						'QA_GATE_SELECTION_REQUIRED: no durable QA gate selection exists for this exact plan identity.',
					errors: ['No QA gate profile found for the exact plan identity'],
					recovery_guidance: `Present the PLAN gate dialogue, then call set_qa_gates with swarm_id=${JSON.stringify(args.swarm_id)} and plan_title=${JSON.stringify(args.title)} before retrying save_plan with the identical identity.`,
				};
			}
		} else if (profileLookup.kind === 'unbound_legacy') {
			if (effectivePlanningProfile === 'balanced') {
				try {
					getOrCreateProfileForIdentity(dir, {
						swarm: args.swarm_id,
						title: args.title,
					});
				} catch (error) {
					return {
						success: false,
						message:
							'QA_GATE_PROFILE_UNAVAILABLE: save_plan could not exact-bind the balanced QA profile.',
						errors: [
							error instanceof Error
								? `QA gate profile exact-bind failed: ${error.message}`
								: 'QA gate profile exact-bind failed',
						],
						recovery_guidance:
							'Repair access to .swarm/swarm.db, then retry save_plan with the same swarm_id and title.',
					};
				}
			} else {
				return {
					success: false,
					message:
						'QA_GATE_IDENTITY_UNBOUND: the current plan has a legacy QA gate profile row that is not exact-bound.',
					errors: [
						'QA gate profile exists for the readable plan id, but no exact swarm_id/plan_title binding has been adopted yet.',
					],
					recovery_guidance: formatLegacyQaBindingRecovery(
						{ swarm: args.swarm_id, title: args.title },
						'retry save_plan with the identical identity',
					),
				};
			}
		}
	}

	const requirementCoverage = evaluateRequirementCoverage(specContent, args);
	if (
		!reconcileLedgerProjection &&
		requirementCoverage?.status === 'failed' &&
		args.confirm_requirement_coverage_gaps !== true
	) {
		return {
			success: false,
			message:
				'REQUIREMENT_COVERAGE_GAPS: save_plan rejected because required FR-### MUST/SHALL requirements are not mapped to any task.',
			errors: requirementCoverage.blocking_missing.map(
				(requirement) =>
					`${requirement.id} (${requirement.obligation}): ${requirement.text}`,
			),
			recovery_guidance:
				'Add each required FR-### id to a task description or acceptance criterion, ' +
				'or retry with confirm_requirement_coverage_gaps: true only after surfacing the gaps to the user.',
			requirement_coverage: requirementCoverage,
		};
	}

	// Step 2.5: Read current plan for status preservation (merge mode).
	// Status merge: ensures all task statuses are preserved across plan revisions.
	// When args.reset_statuses is true the map is intentionally left empty.
	// True when the stored plan's raw swarm/title differ from the incoming
	// identity (an identity replacement). The Step 2.6 gate below rejects it
	// unless confirm_identity_change is set; when confirmed, the save starts
	// fresh: omitted size/depends/acceptance/fr_refs/blocked_reason/evidence_path
	// are NOT inherited from the unrelated old plan (files_touched, status
	// without reset_statuses, and declarations still carry by id, as on base).
	const identityReplaced =
		existingPlan !== null &&
		!(
			existingPlan.swarm === args.swarm_id && existingPlan.title === args.title
		);
	{
		const existing = existingPlan;
		if (existing) {
			// Step 2.6: Plan identity verification — reject mismatched identity
			// unless explicitly confirmed (FR-001). Prevents accidental overwrite
			// when an architect passes the wrong title or swarm_id.
			if (args.confirm_identity_change !== true) {
				if (identityReplaced) {
					const existingId = derivePlanId(existing);
					const incomingId = derivePlanId({
						swarm: args.swarm_id,
						title: args.title,
					});
					return {
						success: false,
						message:
							'PLAN_IDENTITY_MISMATCH: The incoming plan identity does not match the existing plan. ' +
							'To overwrite with a new identity, set confirm_identity_change: true.',
						errors: [
							`Existing plan identity: ${existingId} (swarm: "${existing.swarm}", title: "${existing.title}")`,
							`Incoming plan identity: ${incomingId} (swarm: "${args.swarm_id}", title: "${args.title}")`,
						],
						recovery_guidance:
							'Verify the title and swarm_id match the intended plan. ' +
							'If the identity change is intentional, retry with confirm_identity_change: true. ' +
							'Never write .swarm/plan.json or .swarm/plan.md directly.',
					};
				}
			}
		}
	}

	// Step 3: Resolve the effective execution_profile for this save.
	// Precedence: incoming args.execution_profile > preserved existing profile > undefined.
	// The locked-profile guard above rejected changes to locked profiles, but
	// permits idempotent no-op profile repeats so recovery retries can proceed.

	// #2504 conservative preset: a successfully loaded config with
	// `preset: "conservative"` restores the pre-flip (v7) serial default for
	// NEW plans. Any load failure (missing file, parse error, throw) is treated
	// as `preset: undefined` and falls through to the v8 default — a loaded
	// conservative config is authoritative. Read via the `_internals` DI seam so
	// tests substitute hermetically.
	let conservativePresetActive = false;
	// Epic v2 C7: the plan-shaping seam after the save reuses this config —
	// it is the only config read save_plan makes.
	let loadedConfig: PluginConfig | undefined;
	if (targetWorkspace) {
		try {
			const { config: presetConfig } =
				_internals.loadPluginConfigWithMeta(targetWorkspace);
			loadedConfig = presetConfig;
			conservativePresetActive = presetConfig.preset === 'conservative';
		} catch {
			conservativePresetActive = false;
		}
	}
	const newPlanParallelizationDefault = !conservativePresetActive;

	let resolvedProfile: Plan['execution_profile'] = preservedExecutionProfile;
	if (args.execution_profile !== undefined) {
		// Merge incoming profile fields over the preserved base (if any).
		// F-003: a partial profile on a new/effectively-new plan must inherit the
		// v8 parallel-first default (serial under the #2504 conservative
		// preset). Only an explicit false opts out; existing profiles retain
		// their persisted value through the preserved base.
		const base =
			preservedExecutionProfile ??
			(args.execution_profile.parallelization_enabled === undefined
				? { parallelization_enabled: newPlanParallelizationDefault }
				: {});
		const merged = { ...base, ...args.execution_profile };
		const parsed = ExecutionProfileSchema.safeParse(merged);
		if (!parsed.success) {
			return {
				success: false,
				message: 'Invalid execution_profile: schema validation failed',
				errors: parsed.error.issues.map(
					(i) => `${i.path.join('.')}: ${i.message}`,
				),
				recovery_guidance:
					'Check execution_profile fields: parallelization_enabled (boolean), ' +
					'max_concurrent_tasks (integer 1-64), council_parallel (boolean), locked (boolean), auto_proceed (boolean), commit_after_each_completed_task (boolean), planning_profile ("balanced" | "strict").',
			};
		}
		resolvedProfile = materializeResolvedExecutionProfile(
			parsed.data,
			persistedPlanningProfile,
		);
	}

	// Step 3.1 (v8 / #1674): new-plan-only parallelization default.
	// When the resolved profile is still undefined at this point — i.e. this is
	// a NEW plan (no existing profile preserved, no explicit incoming profile) —
	// apply the v8 default: `parallelization_enabled: true` (serial `false`
	// under the #2504 conservative preset). This is the ONLY place the v8
	// default is injected. Existing plans are loaded via `PlanSchema.parse`
	// (parsePlanJsonCached), whose schema default STAYS `false`, so upgrading
	// opencode-swarm never flips an existing plan's behavior. A revision of a
	// profile-less existing plan also reaches this branch (effectively-new;
	// documented in the release fragment).
	//
	// The default applies only to `parallelization_enabled`; the other profile
	// fields keep their schema defaults (max_concurrent_tasks: 10, etc.). The
	// execution gate independently enforces serial when the plan's pending tasks
	// are not provably file-disjoint (see delegation-gate.ts).
	if (resolvedProfile === undefined) {
		resolvedProfile = {
			...ExecutionProfileSchema.parse({}),
			parallelization_enabled: newPlanParallelizationDefault,
			...(persistedPlanningProfile !== undefined
				? { planning_profile: persistedPlanningProfile }
				: {}),
		};
	} else if (
		resolvedProfile.planning_profile === undefined &&
		persistedPlanningProfile !== undefined
	) {
		resolvedProfile = {
			...resolvedProfile,
			planning_profile: persistedPlanningProfile,
		};
	}

	// Step 3.5: Task-removal acknowledgement (issue #853).
	// Detect tasks present in the prior plan but absent from the new args.phases.
	// Reject the save unless the caller explicitly acknowledged each missing id
	// via removed_task_ids + a non-empty removal_reason. The destructive-reset
	// shortcut (reset_statuses + confirm_destructive_reset) auto-populates the
	// acknowledged set so the architect can reset a plan in one call.
	const incomingTaskIds = new Set<string>();
	for (const phase of args.phases) {
		for (const task of phase.tasks) incomingTaskIds.add(task.id);
	}
	const missingTaskIds: string[] = [];
	for (const id of priorTaskIds) {
		if (!incomingTaskIds.has(id)) missingTaskIds.push(id);
	}

	const rawRemovedIds = args.removed_task_ids ?? [];
	if (rawRemovedIds.length > 0) {
		const seen = new Set<string>();
		for (const id of rawRemovedIds) {
			if (seen.has(id)) {
				return {
					success: false,
					message:
						'PLAN_TASK_REMOVAL_INVALID: removed_task_ids contains duplicate entries',
					errors: [`Duplicate id in removed_task_ids: "${id}"`],
					recovery_guidance:
						'Deduplicate removed_task_ids and retry save_plan.',
				};
			}
			seen.add(id);
		}
		for (const id of rawRemovedIds) {
			if (incomingTaskIds.has(id)) {
				return {
					success: false,
					message:
						'PLAN_TASK_REMOVAL_INVALID: removed_task_ids contains a task that also appears in args.phases',
					errors: [
						`Task "${id}" appears in both removed_task_ids and args.phases — these are contradictory`,
					],
					recovery_guidance:
						'A task cannot be both kept and removed in the same save_plan call. Either drop it from args.phases or remove it from removed_task_ids.',
				};
			}
		}
		for (const id of rawRemovedIds) {
			if (!priorTaskIds.has(id)) {
				return {
					success: false,
					message:
						'PLAN_TASK_REMOVAL_INVALID: removed_task_ids contains an id that was not in the prior plan',
					errors: [
						`Task "${id}" is in removed_task_ids but not present in the prior plan`,
					],
					recovery_guidance:
						'Re-read the prior plan and update removed_task_ids to only list tasks that actually existed.',
				};
			}
		}
	}

	let resolvedRemovedIds: string[] = [...rawRemovedIds];
	let resolvedRemovalReason: string | undefined = args.removal_reason;

	if (args.reset_statuses === true && missingTaskIds.length > 0) {
		if (args.confirm_destructive_reset !== true) {
			return {
				success: false,
				message:
					'PLAN_DESTRUCTIVE_RESET_NOT_CONFIRMED: reset_statuses with missing tasks requires confirm_destructive_reset: true',
				errors: [
					`reset_statuses: true would drop ${missingTaskIds.length} task(s) from the prior plan: ${missingTaskIds.join(', ')}`,
				],
				recovery_guidance:
					'Surface the list of dropped tasks to the user and confirm intent before retrying. ' +
					'Pass confirm_destructive_reset: true (with reset_statuses: true) to acknowledge the destructive reset, ' +
					'or list removed_task_ids explicitly with a removal_reason.',
			};
		}
		if (rawRemovedIds.length === 0) {
			// Destructive-reset shortcut: auto-populate removals from the
			// computed missing set so the caller does not need to enumerate.
			resolvedRemovedIds = [...missingTaskIds];
			resolvedRemovalReason = 'destructive reset acknowledged';
		}
	}

	if (resolvedRemovedIds.length > 0) {
		const reason = (resolvedRemovalReason ?? '').trim();
		if (reason.length === 0) {
			return {
				success: false,
				message:
					'PLAN_TASK_REMOVAL_INVALID: removal_reason is required when removed_task_ids is non-empty',
				errors: ['removal_reason must be a non-empty, non-whitespace string'],
				recovery_guidance:
					'Provide a removal_reason describing why these tasks are being dropped.',
			};
		}
	}

	if (missingTaskIds.length > 0) {
		const ackSet = new Set(resolvedRemovedIds);
		const unacked = missingTaskIds.filter((id) => !ackSet.has(id));
		if (unacked.length > 0) {
			return {
				success: false,
				message:
					'PLAN_TASK_REMOVAL_NOT_ACKNOWLEDGED: this save would silently drop tasks from the prior plan',
				errors: [
					`The following prior tasks are missing from the new save and were not listed in removed_task_ids: ${unacked.join(', ')}`,
				],
				recovery_guidance:
					'Re-read the current plan, then retry save_plan with ' +
					`removed_task_ids: ${JSON.stringify(unacked)} and a non-empty removal_reason. ` +
					'Tasks not yet finished (status pending/in_progress/blocked) MUST NOT be removed without explicit user confirmation.',
			};
		}
	}

	// Normalize task scope before constructing or persisting any plan projection.
	// Omission means "preserve the existing task scope" during a revision, while
	// an explicit empty array intentionally clears it. Non-empty lists use the
	// same canonical project-relative normalizer as declare_scope so plan and
	// runtime scope cannot disagree because of separators, dot segments, or order.
	const resolvedFilesByTask = new Map<string, string[]>();
	for (const phase of args.phases) {
		for (const task of phase.tasks) {
			if (task.files_touched === undefined) {
				resolvedFilesByTask.set(task.id, existingFilesMap.get(task.id) ?? []);
				continue;
			}
			if (task.files_touched.length === 0) {
				resolvedFilesByTask.set(task.id, []);
				continue;
			}
			const normalized = normalizeScopeFiles(task.files_touched);
			if (!normalized) {
				return {
					success: false,
					message:
						'PLAN_TASK_SCOPE_INVALID: files_touched must contain valid project-relative paths',
					errors: [
						`Task "${task.id}" has an invalid files_touched list. Absolute paths, traversal, empty entries, and control characters are not allowed.`,
					],
					recovery_guidance:
						'Retry save_plan with normalized project-relative paths, omit files_touched to preserve the prior task scope, or pass [] to clear it explicitly.',
				};
			}
			resolvedFilesByTask.set(task.id, normalized);
		}
	}

	// #3422: plan-wide declaration lookup, keyed on task id only. The builder's
	// phase-keyed `existingTask` lookup below misses a task that moved to a
	// different phase, so without this map such a move would silently DROP an
	// external_git declaration (an omitted declaration field means "preserve
	// the prior one", never "clear"). Scoped to evidence declarations only.
	const priorDeclarationById = new Map<
		string,
		{
			evidence_class?: Task['evidence_class'];
			evidence_anchors?: Task['evidence_anchors'];
		}
	>();
	for (const priorTask of existingPlan?.phases.flatMap((p) => p.tasks) ?? []) {
		if (
			priorTask.evidence_class !== undefined ||
			priorTask.evidence_anchors !== undefined
		) {
			priorDeclarationById.set(priorTask.id, {
				evidence_class: priorTask.evidence_class,
				evidence_anchors: priorTask.evidence_anchors,
			});
		}
	}

	// Plan-wide prior-task lookup keyed on task id only (last wins, like
	// existingFilesMap) so a task that moved to another phase still inherits
	// size/depends/acceptance/fr_refs. Not used for evidence_path or
	// blocked_reason, which stay keyed on the same-phase prior task. Empty when
	// the save replaces the plan identity (confirm_identity_change): a new plan
	// does not inherit from an unrelated one.
	const priorTaskById = new Map<string, Task>();
	if (!identityReplaced) {
		for (const priorTask of existingPlan?.phases.flatMap((p) => p.tasks) ??
			[]) {
			priorTaskById.set(priorTask.id, priorTask);
		}
	}

	// Step 4: Build the Plan object from args
	const plan: Plan = {
		schema_version: '1.0.0',
		title: args.title,
		swarm: args.swarm_id,
		migration_status: reconcileLedgerProjection
			? existingPlan?.migration_status
			: 'native',
		// #2532 (PLAN-4): a revision of an EXISTING plan carries the prior
		// cursor forward instead of re-pinning it to phases[0] — the manager's
		// single-writer normalization (`normalizeCurrentPhaseInPlace` in
		// savePlan) then advances it off any completed phase. New plans still
		// start at the first phase. The reconcile-ledger-projection recovery
		// mode keeps copying the existing cursor verbatim. #4190:
		// `reset_statuses: true` returns every task to pending, so execution
		// restarts at the first phase; keeping a later cursor would rank the
		// earlier phases after it and stall dependents on them.
		current_phase: reconcileLedgerProjection
			? existingPlan?.current_phase
			: args.reset_statuses
				? args.phases[0]?.id
				: (existingPlan?.current_phase ?? args.phases[0]?.id),
		specMtime,
		specHash,
		...(resolvedProfile !== undefined
			? { execution_profile: resolvedProfile }
			: {}),
		phases: args.phases.map((phase): Phase => {
			// #4190: the existing-phase lookup is UNCONDITIONAL so an omitted
			// task size/depends/acceptance/fr_refs inherits the prior value on an
			// ordinary revision (the schema promises it; it was dead code when
			// gated on reconcileLedgerProjection). existingPlan is null for a
			// brand-new plan, so new plans still default. Phase `type` and
			// `required_agents` are NOT task fields and stay reconcile-only:
			// they feed QA/reviewer gates, no save_plan arg can clear them, and
			// carrying them across a reused phase id or reset_statuses would
			// fail unsafe. blocked_reason/evidence_path inherit conditionally
			// (see below).
			const existingPhase = existingPlan?.phases.find(
				(candidate) => candidate.id === phase.id,
			);
			return {
				id: phase.id,
				name: phase.name,
				status: 'pending',
				type: reconcileLedgerProjection ? existingPhase?.type : undefined,
				required_agents:
					reconcileLedgerProjection && existingPhase?.required_agents
						? [...existingPhase.required_agents]
						: undefined,
				tasks: phase.tasks.map((task): Task => {
					const existingTask = identityReplaced
						? undefined
						: existingPhase?.tasks.find(
								(candidate) => candidate.id === task.id,
							);
					// #3422 declaration semantics: an omitted field preserves the
					// prior declaration (the same-phase existingTask or the
					// prior-plan declaration lookup); an explicit 'coder_mutation'
					// clears it. A cleared/non-external declaration carries no
					// anchors, so stale anchors can never reactivate one.
					const resolvedEvidenceClass =
						task.evidence_class ??
						existingTask?.evidence_class ??
						priorDeclarationById.get(task.id)?.evidence_class;
					const resolvedEvidenceAnchors =
						resolvedEvidenceClass === 'external_git'
							? (task.evidence_anchors ??
								existingTask?.evidence_anchors ??
								priorDeclarationById.get(task.id)?.evidence_anchors)
							: undefined;
					const resolvedStatus = existingStatusMap.get(task.id) ?? 'pending';
					// #4190: size/depends/acceptance/fr_refs inherit from the
					// same-phase prior task, falling back to the plan-wide prior
					// task so a moved task keeps them.
					const inheritedFrom = existingTask ?? priorTaskById.get(task.id);
					// Explicit depends is kept verbatim. Inherited depends drops ids no
					// longer in the incoming plan so they never dangle; reconcile mode
					// re-saves unchanged state, so it keeps inherited depends verbatim.
					const inheritedDepends = inheritedFrom?.depends ?? [];
					const resolvedDepends =
						task.depends ??
						(reconcileLedgerProjection
							? inheritedDepends
							: inheritedDepends.filter((id) => incomingTaskIds.has(id)));
					return {
						id: task.id,
						phase: phase.id,
						status: resolvedStatus,
						size: task.size ?? inheritedFrom?.size ?? 'small',
						description: task.description,
						depends: resolvedDepends,
						acceptance: task.acceptance ?? inheritedFrom?.acceptance,
						files_touched: resolvedFilesByTask.get(task.id) ?? [],
						// Reconcile mode copies verbatim (it refuses reset_statuses and
						// re-saves unchanged state). Ordinary revisions keep
						// evidence_path unless statuses are reset, and blocked_reason
						// only while the task is still blocked.
						evidence_path:
							reconcileLedgerProjection || !args.reset_statuses
								? existingTask?.evidence_path
								: undefined,
						blocked_reason:
							reconcileLedgerProjection || resolvedStatus === 'blocked'
								? existingTask?.blocked_reason
								: undefined,
						fr_refs: task.fr_refs ?? inheritedFrom?.fr_refs,
						evidence_class: resolvedEvidenceClass,
						evidence_anchors: resolvedEvidenceAnchors,
					};
				}),
			};
		}),
	};

	// #4190: a revision whose NEW depends edge closes a cycle through an
	// inherited depends edge is rejected before any plan or ledger write. Cycles
	// made only of edges already in the prior plan, and explicit-only cycles
	// (except the figure-eight case described on findInheritedDependsCycles),
	// keep their prior behaviour (accepted). No reconcile exemption is needed:
	// a successful reconcile equals the stored projection, so it has no new
	// edge; a reconcile request carrying a new edge is rejected either here or
	// by the later projection-mismatch check.
	const priorEdges = new Set<string>();
	if (!identityReplaced) {
		for (const priorTask of existingPlan?.phases.flatMap((p) => p.tasks) ??
			[]) {
			for (const dep of priorTask.depends) {
				priorEdges.add(`${priorTask.id}->${dep}`);
			}
		}
	}
	const cycles = findInheritedDependsCycles(
		args.phases,
		plan.phases,
		priorEdges,
	);
	if (cycles.length > 0) {
		return {
			success: false,
			message:
				'Plan rejected: inherited depends would create a dependency cycle',
			errors: cycles.map(
				(cycle) =>
					`Dependency cycle created by an inherited depends: ${[...cycle, cycle[0]].join(' -> ')}`,
			),
			recovery_guidance:
				'Pass depends explicitly on the tasks in each cycle (use [] to clear an old edge) ' +
				'so the prior dependency is not inherited, then retry save_plan.',
		};
	}

	// #4190: an inherited depends edge that would point at an uncompleted task
	// in a phase that runs later than the dependent's (in cursor order or in
	// array order; see `runsLater`) would not become eligible while the
	// dependent's phase is active; reject it before any plan or ledger write.
	// Edges the prior plan already stored as forward are accepted unchanged when
	// neither task changed phase and, for each order in which the edge runs
	// later now, it already ran later in that order before (see
	// findInheritedForwardPhaseDepends). Under an identity change nothing is inherited,
	// and a successful reconcile cannot move phases, so no special case is
	// needed.
	const priorSlot = new Map<string, PhaseSlot>();
	if (!identityReplaced && existingPlan) {
		const priorRanks = phaseExecutionRanks(existingPlan);
		existingPlan.phases.forEach((priorPhase, pi) => {
			for (const priorTask of priorPhase.tasks) {
				// A finished end made a prior forward edge harmless; if a reset
				// reopens it, the edge must not be exempt.
				if (priorTask.status === 'completed' || priorTask.status === 'closed') {
					continue;
				}
				priorSlot.set(priorTask.id, {
					phaseId: priorPhase.id,
					pos: pi,
					rank: priorRanks[pi],
				});
			}
		});
	}
	const forwardDepends = findInheritedForwardPhaseDepends(
		args.phases,
		plan.phases,
		phaseExecutionRanks(plan),
		priorSlot,
	);
	if (forwardDepends.length > 0) {
		return {
			success: false,
			message:
				'Plan rejected: an inherited depends would point at an uncompleted task in a phase that runs later',
			errors: forwardDepends.map(
				(edge) =>
					`Inherited depends ${edge.from} -> ${edge.to} points at an uncompleted task in a phase that runs later (phase ${edge.fromPhase} -> phase ${edge.toPhase})`,
			),
			recovery_guidance:
				'Pass depends explicitly on the dependent task (use [] to clear the old edge) or keep both tasks in compatible phases, then retry save_plan.',
		};
	}

	// Count total tasks
	const tasksCount = plan.phases.reduce(
		(acc, phase) => acc + phase.tasks.length,
		0,
	);

	// #3422: validate the RESOLVED declarations (post preservation/clear
	// semantics above) against the producer contract — anchors require class
	// external_git, an external task pins 1..16 anchors, and every anchor
	// carries `expect` and/or a NON-EMPTY `expect_prefix` (an empty prefix
	// matches everything and attests nothing — 05-fix-plan.md §1/F6). Runs
	// before any durable mutation so an invalid declaration is
	// transactionally side-effect free.
	const resolvedDeclarationById = new Map<
		string,
		{
			evidence_class: Task['evidence_class'];
			evidence_anchors: Task['evidence_anchors'];
		}
	>();
	for (const constructedTask of plan.phases.flatMap((p) => p.tasks)) {
		resolvedDeclarationById.set(constructedTask.id, {
			evidence_class: constructedTask.evidence_class,
			evidence_anchors: constructedTask.evidence_anchors,
		});
	}
	const declarationErrors: string[] = [];
	for (const phase of args.phases) {
		for (const task of phase.tasks) {
			const resolved = resolvedDeclarationById.get(task.id);
			if (
				task.evidence_anchors !== undefined &&
				task.evidence_anchors.length > 0 &&
				resolved?.evidence_class !== 'external_git'
			) {
				declarationErrors.push(
					`Task "${task.id}": evidence_anchors require evidence_class external_git`,
				);
				continue;
			}
			if (resolved?.evidence_class !== 'external_git') continue;
			const anchors = resolved.evidence_anchors ?? [];
			if (anchors.length < 1 || anchors.length > 16) {
				declarationErrors.push(
					`Task "${task.id}" declares evidence_class external_git and must pin 1..16 evidence_anchors`,
				);
				continue;
			}
			for (const anchor of anchors) {
				if (
					anchor.expect === undefined &&
					(anchor.expect_prefix === undefined ||
						anchor.expect_prefix.length === 0)
				) {
					declarationErrors.push(
						`Task "${task.id}" anchor ${JSON.stringify(anchor.command)} must set expect and/or a non-empty expect_prefix`,
					);
				}
			}
		}
	}
	if (declarationErrors.length > 0) {
		return {
			success: false,
			message: 'Plan rejected: invalid external-evidence declarations',
			errors: declarationErrors,
			recovery_guidance:
				'Declare evidence_class external_git with 1..16 pinned evidence_anchors (each carrying expect and/or a non-empty expect_prefix), ' +
				'or clear the declaration with an explicit evidence_class coder_mutation and no anchors, then retry save_plan.',
		};
	}

	// Step 4: Save the plan using validated target workspace
	const lockTaskId = `save-plan-${Date.now()}`;
	const planFilePath = 'plan.json';
	let saved: SavePlanResult;
	try {
		// Acquire file lock to prevent concurrent plan writes
		const lockResult = await tryAcquireLock(
			dir,
			planFilePath,
			'architect',
			lockTaskId,
		);
		if (!lockResult.acquired) {
			return {
				success: false,
				message: `Plan write blocked: file is locked by ${lockResult.existing?.agent ?? 'another agent'} (task: ${lockResult.existing?.taskId ?? 'unknown'})`,
				errors: [
					'Concurrent plan write detected — retry after the current write completes',
				],
				recovery_guidance:
					'Wait a moment and retry save_plan. A lock held by a running process never expires; a lock whose owner process has exited is normally broken automatically (up to 5 minutes after a recent break attempt), and an empty, unreadable or malformed lock file is broken automatically once it is more than 5 minutes old.',
			};
		}
		try {
			if (reconcileLedgerProjection) {
				const lockedRuntimePlan: RuntimePlan | null = await loadPlan(dir).catch(
					() => null,
				);
				if (lockedRuntimePlan?._ledgerReplayStale !== true) {
					return {
						success: false,
						message:
							'RECONCILE_LEDGER_PROJECTION_NOT_STALE: reconcile_ledger_projection is only allowed when loadPlan reports a stale projection.',
						errors: [
							lockedRuntimePlan
								? 'The current plan projection is not marked _ledgerReplayStale.'
								: 'The current plan could not be loaded for stale-projection reconciliation.',
						],
						recovery_guidance:
							'Use reconcile_ledger_projection only to reconverge a workspace whose plan.json still hash-mismatches the ledger after replay failure.',
					};
				}
				const lockedTailCapture = await readLedgerTailCapture(dir).catch(
					() => null,
				);
				if (
					reconcileLedgerTailCapture === null ||
					lockedTailCapture === null ||
					reconcileLedgerTailCapture.seq !== lockedTailCapture.seq ||
					reconcileLedgerTailCapture.plan_hash_after !==
						lockedTailCapture.plan_hash_after
				) {
					return {
						success: false,
						message:
							'RECONCILE_LEDGER_PROJECTION_STALE: the ledger tail changed before save_plan acquired the lock.',
						errors: [
							'Re-read the stale plan and retry reconcile_ledger_projection against the latest ledger tail.',
						],
						recovery_guidance:
							'Retry reconcile_ledger_projection only when the incoming plan still matches the current stale projection exactly.',
					};
				}
				const comparableIncomingPlan = PlanSchema.parse(
					JSON.parse(JSON.stringify(plan)),
				);
				derivePhaseStatusesForComparison(comparableIncomingPlan);
				const comparableLoadedPlan = PlanSchema.parse(lockedRuntimePlan);
				if (
					JSON.stringify(
						normalizePlanForReconcileComparison(comparableIncomingPlan),
					) !==
					JSON.stringify(
						normalizePlanForReconcileComparison(comparableLoadedPlan),
					)
				) {
					return {
						success: false,
						message:
							'RECONCILE_LEDGER_PROJECTION_MISMATCH: reconcile_ledger_projection may not change plan semantics.',
						errors: [
							'Incoming save_plan content does not exactly match the loaded stale projection (identity, task graph, statuses, or execution_profile changed).',
						],
						recovery_guidance:
							'Remove semantic edits and retry reconcile_ledger_projection with the exact stale plan content, or retry save_plan without reconcile_ledger_projection for a normal plan revision.',
					};
				}
			}
			// #3422 (05-fix-plan.md §1 R3F2/R4F1/R4F2): declaration-change
			// evidence revocation. The declaration digest is deterministic, so
			// external_git(A) → coder_mutation → external_git(A) would make the
			// OLD bundle current again without a fresh attest unless the stale
			// proof is revoked here. Every prior external_git task that is
			// ABSENT from the incoming plan (removal/re-add cannot bypass
			// revocation) or whose resolved (class, anchors) declaration
			// changed gets an `external_evidence_revoked` transition that
			// clears the externalEvidence metadata — as does a plan title or
			// swarm rename (the declaration digest names plan identity, so a
			// rename stales every prior bundle; issue #3432 review PRR-010).
			// Ordering is critical:
			// AFTER the incoming plan + declarations validate and BEFORE the
			// ledger/projection write below — the safe failure direction is a
			// save that fails after revocation (old declaration without proof,
			// merely forcing a fresh attest); the reverse order would
			// re-create the stale-proof window. Inside the plan lock so the
			// repository's plan→evidence lock ordering holds. Terminal
			// evidence (complete/blocked/closed) is NEVER revoked — completed
			// bundles are preserved as audit history, and a repair_idle
			// reopen already forces a fresh attest on any reopened task.
			const revocationErrors: string[] = [];
			// Issue #3432 review PRR-010: the declaration digest names the plan
			// title and swarm too, so a plan RENAME silently invalidates every
			// prior external_git bundle even when (class, anchors) are
			// unchanged — the revocation comparison must include plan identity
			// or the stale bundle would linger attached to the task.
			const planIdentityChanged =
				existingPlan !== null &&
				(existingPlan.title !== plan.title ||
					existingPlan.swarm !== plan.swarm);
			for (const priorTask of existingPlan?.phases.flatMap((p) => p.tasks) ??
				[]) {
				if (priorTask.evidence_class !== 'external_git') continue;
				const resolved = resolvedDeclarationById.get(priorTask.id);
				// Absent from the incoming plan (undefined), a plan title/swarm
				// rename, and any changed declaration all count as a
				// declaration change.
				if (
					!planIdentityChanged &&
					resolved !== undefined &&
					canonicalDeclarationKey(
						priorTask.evidence_class,
						priorTask.evidence_anchors,
					) ===
						canonicalDeclarationKey(
							resolved.evidence_class,
							resolved.evidence_anchors,
						)
				) {
					continue;
				}
				let workflowState: string | undefined;
				let workflowGeneration = 0;
				try {
					const parsedEvidence = JSON.parse(
						fs.readFileSync(taskEvidencePath(dir, priorTask.id), 'utf-8'),
					) as { workflow?: { state?: unknown; generation?: unknown } };
					if (typeof parsedEvidence.workflow?.state === 'string') {
						workflowState = parsedEvidence.workflow.state;
					}
					if (typeof parsedEvidence.workflow?.generation === 'number') {
						workflowGeneration = parsedEvidence.workflow.generation;
					}
				} catch {
					// Missing or unparseable evidence — nothing durable to
					// revoke; the declaration change alone already forces a
					// fresh attest.
					continue;
				}
				if (
					workflowState === 'complete' ||
					workflowState === 'blocked' ||
					workflowState === 'closed'
				) {
					continue;
				}
				try {
					await transitionTaskWorkflowEvidence(dir, priorTask.id, {
						type: 'external_evidence_revoked',
						reason: 'declaration_changed',
						expectedGeneration: workflowGeneration,
						transitionId: `save-plan-declaration-change:${priorTask.id}:${Date.now()}`,
					});
				} catch (error) {
					// Fail the save: publishing a new declaration while a
					// stale external proof stays live would re-open the exact
					// window this pass exists to close.
					const revocationMessage =
						error instanceof Error ? error.message : String(error);
					logger.warn(
						`[save_plan] external-evidence revocation failed for task ${priorTask.id}: ${revocationMessage}`,
					);
					revocationErrors.push(
						`Task "${priorTask.id}": could not revoke stale external evidence (${revocationMessage})`,
					);
				}
			}
			if (revocationErrors.length > 0) {
				return {
					success: false,
					message:
						'PLAN_EXTERNAL_EVIDENCE_REVOCATION_FAILED: save_plan could not revoke external evidence for changed declarations',
					errors: revocationErrors,
					recovery_guidance:
						'Resolve the evidence failure for the listed tasks (e.g. a locked or corrupt .swarm/evidence/<taskId>.json), then retry save_plan. The plan was not saved.',
				};
			}
			// When reset_statuses is requested, bypass the preserveCompletedStatuses
			// guard in savePlan so that the caller's intent (all tasks → pending) is
			// fully honoured.  The existingStatusMap was already left empty above, but
			// savePlan has its own independent guard that would re-read disk and
			// silently restore 'completed' statuses — so we must also disable it here.
			const saveDurability = await savePlan(dir, plan, {
				preserveCompletedStatuses: !args.reset_statuses,
				planLockAlreadyHeld: true,
				...(reconcileLedgerProjection && reconcileLedgerTailCapture
					? {
							staleProjectionReconcile: {
								expectedSeq: reconcileLedgerTailCapture.seq,
								expectedLedgerHash: reconcileLedgerTailCapture.plan_hash_after,
							},
						}
					: {}),
				...(resolvedRemovedIds.length > 0
					? {
							acknowledged_removals: {
								ids: resolvedRemovedIds,
								reason: (resolvedRemovalReason ?? '').trim(),
								source: 'save_plan_tool',
							},
						}
					: {}),
			});
			// Take an explicit snapshot after every save_plan call.
			// This ensures replayFromLedger always has a complete plan baseline to work from.
			const savedPlan = await loadPlanJsonOnly(dir);
			if (savedPlan) {
				await takeSnapshotWithRetry(dir, savedPlan);
			}
			// Append execution_profile ledger events when the profile changed.
			// execution_profile_set tracks every profile write; execution_profile_locked
			// is appended once when the profile transitions to locked state.
			if (resolvedProfile !== undefined && savedPlan) {
				const planId = derivePlanId(plan);
				const planHashAfter = computePlanLedgerHash(savedPlan);
				const profileChanged =
					JSON.stringify(resolvedProfile) !==
					JSON.stringify(preservedExecutionProfile);
				if (profileChanged) {
					await appendLedgerEvent(
						dir,
						{
							event_type: 'execution_profile_set',
							source: 'save_plan',
							plan_id: planId,
							payload: { execution_profile: resolvedProfile },
						},
						{ planHashAfter },
					).catch(() => {});
				}
				// Append locked event when the profile was just locked
				const wasAlreadyLocked = preservedExecutionProfile?.locked === true;
				if (resolvedProfile.locked && !wasAlreadyLocked) {
					await appendLedgerEvent(
						dir,
						{
							event_type: 'execution_profile_locked',
							source: 'save_plan',
							plan_id: planId,
						},
						{ planHashAfter },
					).catch(() => {});
				}
			}
			// Write root-level checkpoint artifact (non-blocking)
			await writeCheckpoint(dir).catch(() => {});
			// Advisory: write marker file for unauthorized-write detection
			try {
				const markerPath = path.join(dir, '.swarm', '.plan-write-marker');
				const marker = JSON.stringify({
					source: 'save_plan',
					timestamp: new Date().toISOString(),
					phases_count: plan.phases.length,
					tasks_count: tasksCount,
				});
				await fs.promises.writeFile(markerPath, marker, 'utf8');
			} catch {
				// Advisory only - marker write failure does not affect plan save
			}
			const warnings: string[] = [];
			// #2531 (AC5): surface the manager's explicit durability outcome —
			// an advisory-surface (plan.md) write failure must reach the
			// calling agent instead of being silently swallowed.
			if (saveDurability.durability === 'incomplete') {
				warnings.push(
					`Plan saved with incomplete durability; degraded surfaces: ${saveDurability.degraded_surfaces.join(', ')}` +
						(saveDurability.md_write_error
							? ` (${saveDurability.md_write_error})`
							: ''),
				);
			}
			if (requirementCoverage?.status === 'override') {
				const missingIds = requirementCoverage.blocking_missing
					.map((requirement) => requirement.id)
					.join(', ');
				warnings.push(
					`Requirement coverage override used. Missing required FR mappings: ${missingIds}`,
				);
			}
			// #3422 (05-fix-plan.md §10): plan lint over the RESOLVED constructed
			// tasks — a git-ops-shaped task (commit/push/gh ops/tagging) with no
			// files in scope can never satisfy the coder-mutation completion gate.
			// Declared external_git tasks never warn; an explicit coder_mutation
			// still warns (it cannot complete either). The warning names both
			// remedies: a declared external attest, or a thin coder dispatch so a
			// settlement exists.
			const gitOpsPattern =
				/\b(commit|push|merge queue|gh pr|gh issue|gh release|tag)\b/i;
			for (const lintTask of plan.phases.flatMap((p) => p.tasks)) {
				if (lintTask.files_touched.length > 0) continue;
				if (lintTask.evidence_class === 'external_git') continue;
				if (!gitOpsPattern.test(lintTask.description)) continue;
				warnings.push(
					`plan-lint: task ${lintTask.id} looks like a git-ops task (commit/push) with no files in scope; it cannot satisfy the coder-mutation completion gate. ` +
						`Either declare evidence_class external_git with pinned evidence_anchors and run /swarm attest, ` +
						`or run it as a thin coder dispatch so a settlement exists.`,
				);
			}

			saved = {
				success: true,
				message: 'Plan saved successfully',
				plan_path: path.join(dir, '.swarm', 'plan.json'),
				phases_count: plan.phases.length,
				tasks_count: tasksCount,
				...(requirementCoverage
					? { requirement_coverage: requirementCoverage }
					: {}),
				...(resolvedProfile !== undefined
					? { execution_profile: resolvedProfile }
					: {}),
				...(warnings.length > 0 ? { warnings } : {}),
			};
		} finally {
			if (lockResult.acquired && lockResult.lock._release) {
				await lockResult.lock._release().catch(() => {});
			}
		}
	} catch (error) {
		// Defense-in-depth: the manager-level guard fires when the in-process
		// save-plan tool layer somehow bypasses the Step 3.5 acknowledgement
		// check (e.g. a future caller adds a new code path). Translate the
		// typed error into the standard SavePlanResult shape.
		if (error instanceof PlanTaskRemovalNotAcknowledgedError) {
			const ids = error.missingTasks.map((t) => t.id);
			return {
				success: false,
				message:
					'PLAN_TASK_REMOVAL_NOT_ACKNOWLEDGED: this save would silently drop tasks from the prior plan',
				errors: [error.message],
				recovery_guidance:
					'Re-read the current plan, then retry save_plan with ' +
					`removed_task_ids: ${JSON.stringify(ids)} and a non-empty removal_reason.`,
			};
		}
		return {
			success: false,
			message:
				'Failed to save plan: retry with save_plan after resolving the error above',
			errors: [error instanceof Error ? error.message : String(error)],
			recovery_guidance:
				'Use save_plan with corrected inputs to create or restructure plans. Never write .swarm/plan.json or .swarm/plan.md directly.',
		};
	}
	// Epic v2 C7 plan-shaping seam — Epic config only (the config loaded
	// above; Epic off ⇒ this is the whole cost: no read, no I/O, no await).
	// Runs after the plan lock is released, fails open: a throw leaves the
	// successful save as it is, without `epic_shaping`.
	if (loadedConfig && isEpicModeConfigEnabled(loadedConfig)) {
		try {
			const shaping = await _internals.computeSavePlanEpicShaping(
				dir,
				plan,
				loadedConfig,
			);
			if (shaping) saved.epic_shaping = shaping;
		} catch (error) {
			logger.warn(
				`[save_plan] Epic plan shaping failed (the plan was saved; no epic_shaping): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return saved;
}

/**
 * Tool definition for save_plan
 */
export const save_plan: ToolDefinition = createSwarmTool({
	description:
		'Save or revise a structured implementation plan to .swarm/plan.json and .swarm/plan.md. ' +
		'Use this tool for all structural plan changes on an existing plan (adding/removing tasks, updating descriptions, dependencies, or phase names) — existing task statuses are preserved by default (set reset_statuses: true to start fresh). ' +
		'Task descriptions and phase names MUST contain real content from the spec — ' +
		'bracket placeholders like [task] or [Project] will be rejected.',
	args: {
		title: z
			.string()
			.min(1)
			.describe(
				'Plan title — the REAL project name from the spec. NOT a placeholder like [Project].',
			),
		swarm_id: z.string().min(1).describe('Swarm identifier (e.g. "mega")'),
		phases: z
			.array(
				z.object({
					id: z
						.number()
						.int()
						.min(1)
						.describe(
							'Phase number — a positive integer starting at 1. Use 1, 2, 3, etc.',
						),
					name: z
						.string()
						.min(1)
						.describe('Descriptive phase name derived from the spec'),
					tasks: z
						.array(
							z.object({
								id: z
									.string()
									.min(1)
									.regex(
										/^\d+\.\d+(\.\d+)*$/,
										'Task ID must be in N.M format, e.g. "1.1"',
									)
									.describe('Task ID in N.M format, e.g. "1.1", "2.3"'),
								description: z
									.string()
									.min(1)
									.describe(
										'Specific task description from the spec. NOT a placeholder like [task].',
									),
								size: z
									.enum(['small', 'medium', 'large'])
									.optional()
									.describe(
										'Task size estimate. When omitted on a revision, the existing task keeps its size; new tasks default to small.',
									),
								depends: z
									.array(z.string())
									.optional()
									.describe(
										'Task IDs this task depends on, e.g. ["1.1", "1.2"]. Omit on revision to keep the prior dependencies (ids no longer in the plan are dropped); pass [] to clear them explicitly. A revision whose new depends edge closes a cycle through an inherited depends, or whose inherited depends would point at an uncompleted task in a phase that runs later, is rejected; pass depends explicitly to reverse an edge or clear a moved dependency.',
									),
								acceptance: z
									.string()
									.optional()
									.describe(
										'Acceptance criteria for this task. Omit on revision to keep the prior criteria; pass "" to clear them explicitly. The requirement-coverage check counts only values passed in this call, so re-pass them for FR-mapped tasks when a spec is active.',
									),
								files_touched: z
									.array(z.string())
									.max(10_000)
									.optional()
									.describe(
										'Exact project-relative files or directories this task may modify. Omit on revision to preserve the prior scope; pass [] to clear it explicitly.',
									),
								fr_refs: z
									.array(z.string())
									.optional()
									.describe(
										'Spec FR-###/SC-### IDs this task maps to, e.g. ["FR-001", "SC-002"]. Omit on revision to keep the prior mapping; pass [] to clear it explicitly. The requirement-coverage check counts only values passed in this call, so re-pass them for FR-mapped tasks when a spec is active.',
									),
								evidence_class: z
									.enum(['coder_mutation', 'external_git'])
									.optional()
									.describe(
										'External-evidence completion class (issue #3422). Declare "external_git" for a deliverable proven outside coder mutations (commit/push, gh ops). ' +
											'Omit on a revision to preserve the prior declaration; an explicit "coder_mutation" clears it.',
									),
								evidence_anchors: z
									.array(ExternalEvidenceAnchorSchema)
									.max(16)
									.optional()
									.describe(
										'Pinned read-only git anchors attesting the external deliverable (issue #3422), e.g. [{"command": "git rev-list --count HEAD~1..HEAD", "expect": "1"}]. ' +
											'Requires evidence_class "external_git"; each anchor needs expect and/or a non-empty expect_prefix.',
									),
							}),
						)
						.min(1)
						.describe('Tasks in this phase'),
				}),
			)
			.min(1)
			.describe('Implementation phases'),
		working_directory: z
			.string()
			.optional()
			.describe('Working directory (explicit path, required - no fallback)'),
		reset_statuses: z
			.boolean()
			.optional()
			.describe(
				'When true, reset ALL task statuses to pending regardless of prior completion state, ' +
					'and restart the phase cursor at the first phase. ' +
					'Use only when deliberately re-planning a phase from scratch. ' +
					'Default false (preserves existing task statuses across plan revisions).',
			),
		removed_task_ids: z
			.array(z.string())
			.optional()
			.describe(
				'Task IDs that are present in the prior plan but intentionally being ' +
					'removed by this save. Every task missing from `phases` MUST be enumerated ' +
					'here, otherwise save_plan rejects with PLAN_TASK_REMOVAL_NOT_ACKNOWLEDGED. ' +
					'Tasks not yet finished (status pending/in_progress/blocked) MUST NOT be ' +
					'removed without explicit user confirmation.',
			),
		removal_reason: z
			.string()
			.optional()
			.describe(
				'Required when removed_task_ids is non-empty. Human-readable reason recorded ' +
					'on each task_removed ledger event.',
			),
		confirm_destructive_reset: z
			.boolean()
			.optional()
			.describe(
				'Required when reset_statuses is true AND at least one task is missing from ' +
					'the new plan. Set true to acknowledge that the destructive reset drops ' +
					'unfinished work. When set together with reset_statuses, save_plan auto-' +
					'populates removed_task_ids from the missing set.',
			),
		confirm_identity_change: z
			.boolean()
			.optional()
			.describe(
				'When true, allows overwriting an existing plan that has a different ' +
					'identity (swarm_id + title). Without this flag, save_plan rejects ' +
					'with PLAN_IDENTITY_MISMATCH if the identity differs.',
			),
		confirm_requirement_coverage_gaps: z
			.boolean()
			.optional()
			.describe(
				'When true, allows saving a plan even when required FR-### MUST/SHALL ' +
					'requirements from the effective spec are not explicitly mapped in ' +
					'task descriptions or acceptance criteria. Use only after surfacing ' +
					'the structured requirement_coverage gaps to the user.',
			),
		execution_profile: z
			.object({
				parallelization_enabled: z
					.boolean()
					.optional()
					.describe(
						'When true, enables parallel task dispatch for this plan. Default false (serial).',
					),
				max_concurrent_tasks: z
					.number()
					.int()
					.min(1)
					.max(64)
					.optional()
					.describe(
						'Maximum tasks that may run concurrently when parallelization is enabled. Default 10.',
					),
				council_parallel: z
					.boolean()
					.optional()
					.describe(
						'When true, council review phases may run in parallel. Default true.',
					),
				locked: z
					.boolean()
					.optional()
					.describe(
						'When true, locks the profile — future save_plan calls that include ' +
							'execution_profile will be rejected (fail-closed). ' +
							'Unlock by resetting the plan (reset_statuses: true).',
					),
				auto_proceed: z
					.boolean()
					.optional()
					.describe(
						'When true, the architect advances to the next phase automatically without asking for confirmation. Default false.',
					),
				commit_after_each_completed_task: z
					.boolean()
					.optional()
					.describe(
						'When true, execution creates a checkpoint commit after each successfully completed task. Default false.',
					),
				planning_profile: z
					.enum(['balanced', 'strict'])
					.optional()
					.describe(
						'Planning-policy profile. balanced auto-seeds durable defaults and minimizes ceremony; strict requires the full QA questionnaire and an effective spec.',
					),
			})
			.optional()
			.describe(
				'Architect-facing concurrency controls. Once locked, cannot be changed without resetting. ' +
					'Omit to preserve the existing profile.',
			),
		reconcile_ledger_projection: z
			.boolean()
			.optional()
			.describe(
				'Narrow stale-ledger recovery mode. When true, save_plan only permits an unchanged semantic re-save that reconverges a _ledgerReplayStale plan.json with the authoritative ledger.',
			),
	},
	execute: async (args: unknown, _directory: string) => {
		return JSON.stringify(
			await executeSavePlan(args as SavePlanArgs, _directory),
			null,
			2,
		);
	},
});
