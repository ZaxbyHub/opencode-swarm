import { loadPluginConfig } from '../config/loader.js';
import {
	readTaskGateRequirementsReceiptsSync,
	sessionRouteEvidenceFromTaskGateRequirements,
	type TaskGateRequirementsReceipt,
} from '../evidence/task-gate-requirements.js';
import {
	getTaskWorkflowSnapshot,
	isTaskEvidenceReceiptRollbackFailure,
	isTaskWorkflowRoundSupersededError,
	isTestEngineerDurablyExempt,
	readTaskEvidence,
	readTaskEvidenceRaw,
	recordGateEvidence,
	type TaskEvidence,
	transitionAlreadySettled,
	transitionTaskWorkflowEvidence,
} from '../gate-evidence.js';
import { isMarkdownOnlyTaskChange } from '../gate-evidence-classification.js';
import {
	collectReviewerReceiptFromTranscript,
	type ReviewerReceiptValidationOptions,
} from '../hooks/review-receipt-collector.js';
import {
	captureReviewerScopeFileFingerprint,
	type ReviewerScopeFileFingerprint,
	reviewerScopeCaptureToFingerprint,
	reviewerScopeFileFingerprintsEqual,
} from '../hooks/reviewer-scope-file-fingerprint.js';
import { extractPlanCriticVerdict } from '../plan/critic-approval.js';
import { isRouteBlockedForSettlement } from '../review/route-invalidation-registry.js';
import {
	enforcePersistedReviewRouteReceipt,
	type ReviewRouteEvidence,
	readReviewRouteReceiptSync,
} from '../review/routing-enforcement.js';
import {
	isStageBRouteCompleteAtSettlement,
	stageBRouteSupersessionReason,
} from '../review/stage-b-route-settlement.js';
import { isPathIdentityWithin } from '../scope/path-identity.js';
import { canonicalWorkspaceIdentity } from '../scope/scope-binding.js';
import {
	type AgentSessionState,
	advanceTaskState,
	getReviewerScopeGenerationForCoderCall,
	getReviewerScopeOwnershipHistory,
	getSettledStageBRouteEvidence,
	getStageBRouteEvidence,
	getTaskState,
	hasActiveTurboMode,
	isReviewerScopeGenerationSupersededForCoderCall,
	isStageBRouteRequired,
	markReviewerScopeGenerationMergebackPending,
	markReviewerScopeGenerationNoChange,
	markReviewerScopeGenerationReady,
	mergeStageBRouteEvidence,
	type ReviewerScopeGeneration,
	recordModifiedFilesForTask,
	recordReviewerScopeGenerationFileFingerprint,
	recordStageBCompletion,
	recordStageBRouteEvidence,
	reserveStageBRouteEvidence,
	reviewerScopeGenerationHasDeclaredOverlap,
	type StageBRouteEvidenceRollback,
	swarmState,
	updateTaskWorkflowCache,
} from '../state.js';
import { pushAdvisory } from '../utils/advisory-queue.js';
import * as logger from '../utils/logger.js';
import { sanitizeDenialText } from '../utils/sanitize-advisory-text.js';
import { normalizeAttributionPath } from './attribution-path.js';
import type {
	BackgroundDelegationRecord,
	BackgroundDelegationResult,
	BackgroundWorkspaceSnapshot,
} from './pending-delegations.js';
import { isStageBBarrierSatisfied } from './stage-b-barrier.js';
import {
	isReviewRouteEnforcementEnabled,
	resolveStageBBarrierRouteEvidence,
} from './stage-b-barrier-evidence.js';
import {
	captureScopedDirtyHashesSync,
	captureWorkspaceSnapshot,
	changedFilesSinceSnapshot,
	committedFilesBetween,
	compareWorkspaceSnapshots,
	workspaceSnapshotMatches,
} from './workspace-snapshot.js';

const GATE_EVIDENCE_ROLES = new Set([
	'reviewer',
	'test_engineer',
	'docs',
	'designer',
	'critic',
	'critic_sounding_board',
	'critic_drift_verifier',
	'critic_hallucination_verifier',
	'critic_architecture_supervisor',
	'explorer',
	'sme',
]);
// Only reviewer/test_engineer advance the live task state machine. The broader
// set above records gate evidence for other gate-bearing background roles.

type StageBStateRole = 'reviewer' | 'test_engineer';

/** Critics whose answer is gate proof only when it is positive (#4379, #4391). */
const VERDICT_CRITICS = new Set([
	'critic',
	'critic_sounding_board',
	'critic_drift_verifier',
	'critic_hallucination_verifier',
	'critic_architecture_supervisor',
]);

function isVerdictCritic(role: string): boolean {
	return VERDICT_CRITICS.has(role);
}

/**
 * The verdict of critic_architecture_supervisor. Its prompt asks for one JSON
 * object and no other text. Null for another format, also when the key `verdict`
 * is there two times.
 */
function supervisorVerdict(text: string): string | null {
	const json = text.trim().replace(/^```(?:json)?\s([\s\S]*)```$/, '$1');
	if (json.match(/"verdict"\s*:/g)?.length !== 1) return null;
	try {
		const verdict = JSON.parse(json)?.verdict;
		return ['APPROVE', 'CONCERNS', 'REJECT'].includes(verdict) ? verdict : null;
	} catch {
		return null;
	}
}

/**
 * #4379: null when the answer is positive, else the refusal. A refusal is
 * consumed and touches no evidence. A truncated answer keeps only its head, so a
 * later verdict can be lost: it is refused also when the head says APPROVED, as
 * the plan-critic approval does. The reason stays below the 240 characters that
 * the observer shows, so a long task id is cut; {@link criticProofNote} has the
 * explanation.
 */
function refuseCriticAnswer(
	directory: string,
	role: string,
	taskId: string,
	result: BackgroundDelegationResult,
): StageBIngestionResult | null {
	const text = result.text ?? '';
	const supervisor = role === 'critic_architecture_supervisor';
	const verdict = supervisor
		? supervisorVerdict(text)
		: extractPlanCriticVerdict(text);
	// CONCERNS has the rule of the phase gate (architecture-supervisor-gate.ts).
	const positive =
		verdict === 'APPROVED' ||
		verdict === 'APPROVE' ||
		(verdict === 'CONCERNS' &&
			loadPluginConfig(directory).architectural_supervision
				?.allow_concerns_to_complete !== false);
	if (positive && !result.truncated) return null;
	const empty = !text.trim();
	const found = empty
		? 'empty captured result'
		: result.truncated
			? 'the answer was truncated, its verdict is unknown'
			: verdict
				? `verdict ${verdict}`
				: 'no parseable verdict';
	const task = taskId.length > 24 ? `${taskId.slice(0, 21)}...` : taskId;
	// The longer role names are not repeated, to stay below the limit.
	const again =
		role === 'critic' || role === 'critic_sounding_board'
			? `a new ${role} run`
			: 'a new run';
	const answer = supervisor ? '{"verdict": "APPROVE"}' : 'VERDICT: APPROVED';
	return {
		ok: false,
		consumed: true,
		...(empty ? { skipped: true, skipKind: 'capture_loss' as const } : {}),
		reason: `background ${role} answer for task ${task} is not proof (${found}). If the task waits for this gate: ${again} that returns ${answer}`,
	};
}

/**
 * The parent notice of a refused critic answer: why an answer that looks fine is
 * not proof. Empty for every other role.
 */
export function criticProofNote(role: string): string {
	if (!isVerdictCritic(role)) return '';
	const why =
		role === 'critic'
			? ' A MODE: ANALYZE answer has no such verdict and cannot be the proof.'
			: role === 'critic_sounding_board'
				? ' UNNECESSARY, REPHRASE and RESOLVE are not approvals, also when the [SOUNDING_BOARD] notice shows UNNECESSARY as APPROVED (always-surface policy). Never use approve_retry_sounding_board for an answer that is not APPROVED.'
				: '';
	return `.${why} The other gate proofs and the task state are unchanged.`;
}

/** The different verdicts of the verdict lines for the task. */
function stageBVerdicts(
	role: StageBStateRole,
	text: string,
	taskId: string,
): Set<string> {
	const escapedTaskId = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const pattern =
		role === 'reviewer'
			? new RegExp(
					`^\\[REVIEWED\\]\\s*\\|\\s*(?:task-)?${escapedTaskId}\\s*\\|\\s*(APPROVED|REJECTED|CONCERNS)\\s*\\|`,
					'gim',
				)
			: new RegExp(
					`^\\[TESTED\\]\\s*\\|\\s*(?:task-)?${escapedTaskId}\\s*\\|\\s*(PASS|FAIL|SKIPPED)\\s*\\|`,
					'gim',
				);
	return new Set(Array.from(text.matchAll(pattern), (m) => m[1]));
}

function structuredStageBVerdict(
	verdicts: ReadonlySet<string>,
): 'pass' | 'fail' | 'skip' | null {
	// Some tests passed and some were not run: not a failure.
	if (verdicts.size === 2 && verdicts.has('PASS') && verdicts.has('SKIPPED')) {
		return 'skip';
	}
	// Two different verdicts for the task are not a readable verdict: one of
	// them can be an example or a quote (#4391).
	if (verdicts.size !== 1) return null;
	const [verdict] = verdicts;
	if (verdict === 'APPROVED' || verdict === 'PASS') return 'pass';
	// SKIPPED means the tests were not run (issue #2756): a tool-argument
	// outcome the caller can retry, not a code failure.
	if (verdict === 'SKIPPED') return 'skip';
	return 'fail';
}

function normalizedPathSet(
	files: readonly string[] | null,
): Set<string> | null {
	if (!files) return null;
	const normalized = new Set<string>();
	for (const file of files) {
		const candidate = normalizeAttributionPath(file);
		if (!candidate) return null;
		normalized.add(candidate);
	}
	return normalized;
}

function pathSetsEqual(left: Set<string>, right: Set<string>): boolean {
	return left.size === right.size && [...left].every((file) => right.has(file));
}

/**
 * Scope-membership test for a file against a declared scope set.
 *
 * A declared entry may be a DIRECTORY (e.g. `declare_scope` called with
 * `files: ["context"]`): the coder write-scope guard treats such a scope as
 * covering everything beneath it, so a coder scoped to a directory can
 * legitimately edit `context/<file>`. The attribution filters here must not
 * be stricter than the write gate — with exact-path matching only, every
 * file a directory-scoped background coder changed fell out of
 * `attributedFiles`, the completion settled as `dispatch_no_mutation`
 * despite real mutations, and the task wedged at Stage A forever (the
 * observed task-1.13 background settlement wedge). Directory-prefix
 * matching cannot false-positive: a declared FILE entry has no children, so
 * `file.startsWith(entry + '/')` is false for every other path.
 *
 * Both sides are keyed through {@link scopeMatchKey} so win32 case-folds
 * exactly like the write gate this mirrors (`isPathWithinDeclaredScope` →
 * `normalizePathIdentity` lowercases on win32 while declare-scope.ts retains
 * the relative input spelling): a declared `Context` must still cover the
 * Git-reported `context/a.md`, or the write is permitted but unattributed
 * and the task wedges at `dispatch_no_mutation` (PR 3918 review F-003).
 * Case-sensitive platforms keep exact matching so two files differing only
 * by case remain distinct.
 */
function scopeSetContainsFile(scope: Set<string>, file: string): boolean {
	for (const entry of scope) {
		if (isPathIdentityWithin(file, entry)) return true;
	}
	return false;
}

export { scopeSetContainsFile };
/** Nullable twin of {@link scopeSetContainsFile}: a missing scope contains nothing. */
function scopeSetMaybeContainsFile(
	scope: Set<string> | null | undefined,
	file: string,
): boolean {
	return scope ? scopeSetContainsFile(scope, file) : false;
}

/**
 * Fingerprint equality with the filename reconciled through the win32
 * case-fold key (PR 3918 review F-003): the routed (guardrail-observed) and
 * the Git-reported spelling of one file may differ in case on Windows, so
 * both file fields are keyed through {@link scopeMatchKey} before the exact
 * field-for-field equality. POSIX keys are identity — unchanged there.
 */
function fingerprintsEqualWithCanonicalFile(
	routed: ReviewerScopeFileFingerprint,
	observed: ReviewerScopeFileFingerprint,
): boolean {
	return reviewerScopeFileFingerprintsEqual(
		{ ...routed, file: scopeMatchKey(routed.file) },
		{ ...observed, file: scopeMatchKey(observed.file) },
	);
}

/**
 * Canonical-keyed routed-file membership for distinct-owner validation: the
 * owner's routed (guardrail-observed) spelling may differ in case from the
 * Git-reported spelling on Windows (PR 3918 review F-003 round 2), so
 * membership is keyed through {@link scopeMatchKey}. Two routed spellings
 * folding onto one key are ambiguous provenance and fail closed; POSIX keys
 * are identity, so exact matching (and case-distinct files) are preserved
 * there. Routed entries are concrete files and are never matched as
 * directory containers.
 */
function routedSetUnambiguouslyContainsFile(
	routed: Set<string> | null,
	file: string,
): boolean {
	if (!routed) return false;
	const key = scopeMatchKey(file);
	let matches = 0;
	for (const entry of routed) {
		if (scopeMatchKey(entry) !== key) continue;
		matches += 1;
		if (matches > 1) return false;
	}
	return matches === 1;
}

/**
 * File-identity leg of distinct-owner validation, shared by the live and
 * historical paths (PR 3918 review F-003 round 2): declared membership
 * (directory-aware), routed membership, and the routed fingerprint are all
 * reconciled to the Git-observed spelling through the same win32 case-fold
 * key used by the receipts handoff. Routed spellings or fingerprint entries
 * that fold two identities onto one key are ambiguous provenance and fail
 * closed. POSIX keys are identity, so behavior there is exactly the previous
 * exact-match semantics.
 */
function ownerExplainsObservedFile(input: {
	file: string;
	fingerprint: ReviewerScopeFileFingerprint;
	declaredFiles: readonly string[] | null;
	modifiedFiles: readonly string[] | null;
	modifiedFileFingerprints: readonly ReviewerScopeFileFingerprint[] | null;
}): boolean {
	const declared = normalizedPathSet(input.declaredFiles);
	const routed = normalizedPathSet(input.modifiedFiles);
	if (
		!scopeSetMaybeContainsFile(declared, input.file) ||
		!routedSetUnambiguouslyContainsFile(routed, input.file)
	) {
		return false;
	}
	const key = scopeMatchKey(input.file);
	const fingerprints = (input.modifiedFileFingerprints ?? []).filter(
		(entry) =>
			scopeMatchKey(normalizeAttributionPath(entry.file) ?? '') === key,
	);
	return (
		fingerprints.length === 1 &&
		fingerprintsEqualWithCanonicalFile(fingerprints[0], input.fingerprint)
	);
}

function hasDistinctBackgroundOwner(input: {
	parentSessionID: string;
	taskId: string;
	coderCallID: string;
	file: string;
	fingerprint: ReviewerScopeFileFingerprint;
	candidateCreatedAt: number;
	candidateCompletedAt: number;
}): boolean {
	if (
		!Number.isFinite(input.candidateCreatedAt) ||
		!Number.isFinite(input.candidateCompletedAt) ||
		input.candidateCreatedAt > input.candidateCompletedAt
	) {
		return false;
	}
	const generations =
		swarmState.agentSessions.get(input.parentSessionID)
			?.reviewerScopeGenerations ?? new Map<string, ReviewerScopeGeneration>();
	const liveOwners = [...generations.values()].filter((generation) => {
		if (
			generation.background !== true ||
			(generation.taskId === input.taskId &&
				generation.coderCallID === input.coderCallID)
		) {
			return false;
		}
		const ownerCompletedAt = generation.readyAt ?? input.candidateCompletedAt;
		return (
			Number.isFinite(generation.createdAt) &&
			Number.isFinite(ownerCompletedAt) &&
			generation.createdAt <= input.candidateCompletedAt &&
			input.candidateCreatedAt <= ownerCompletedAt &&
			ownerExplainsObservedFile({
				file: input.file,
				fingerprint: input.fingerprint,
				declaredFiles: generation.declaredFiles,
				modifiedFiles: generation.modifiedFiles,
				modifiedFileFingerprints: generation.modifiedFileFingerprints,
			})
		);
	});
	const historicalOwners = getReviewerScopeOwnershipHistory({
		parentSessionID: input.parentSessionID,
	}).filter((owner) => {
		if (
			owner.taskId === input.taskId &&
			owner.coderCallID === input.coderCallID
		) {
			return false;
		}
		return (
			owner.parentSessionID === input.parentSessionID &&
			owner.background === true &&
			Number.isFinite(owner.createdAt) &&
			Number.isFinite(owner.readyAt) &&
			owner.createdAt <= input.candidateCompletedAt &&
			input.candidateCreatedAt <= owner.readyAt &&
			ownerExplainsObservedFile({
				file: input.file,
				fingerprint: input.fingerprint,
				declaredFiles: owner.declaredFiles,
				modifiedFiles: owner.modifiedFiles,
				modifiedFileFingerprints: owner.modifiedFileFingerprints,
			})
		);
	});
	return liveOwners.length + historicalOwners.length === 1;
}

export interface StageBIngestionResult {
	ok: boolean;
	consumed: boolean;
	stale?: boolean;
	/** True when the gate reported a not-run outcome (TESTED SKIPPED) or the
	 * captured result body was EMPTY (#4193 capture loss — the session's
	 * verdict never reached the delegation terminal): no transition fired, no
	 * proof was cleared, and the task remains Stage B eligible for
	 * re-dispatch (issues #2756 / #4193; an empty critic answer: #4379). */
	skipped?: boolean;
	/** Why `skipped` is set, so the observer advisory can name the right
	 * remedy: `tests_not_run` = the #2756 TESTED SKIPPED verdict (re-dispatch
	 * the test gate); `capture_loss` = the #4193 empty captured body
	 * (re-dispatch the gate that returned it); `answer_cut` = a truncated
	 * answer without a visible negative verdict (#4391). Undefined is treated
	 * as `tests_not_run` (legacy shape). Never persisted. */
	skipKind?: 'tests_not_run' | 'capture_loss' | 'answer_cut';
	/** `superseded`: the coder completion answers a replaced coder dispatch
	 * (issue #4202). */
	code?: 'superseded';
	reason?: string;
}

export function isBackgroundGateBearingRecord(
	record: BackgroundDelegationRecord,
): boolean {
	return (
		record.batchId === undefined &&
		record.evidenceTaskId !== null &&
		GATE_EVIDENCE_ROLES.has(record.normalizedAgent)
	);
}

export function validateStageBWorkspace(
	directory: string,
	record: BackgroundDelegationRecord,
): { ok: boolean; stale: boolean; reason?: string } {
	const actualWorkspace = captureWorkspaceSnapshot(directory, {
		scope: record.workspace?.scope ?? null,
		prHeadSha: record.workspace?.prHeadSha ?? null,
		resolveCurrentPrHeadSha: record.workspace?.prHeadSha !== null,
		captureChangedFileHashes: true,
	});
	const check = compareStageBWorkspace(record, actualWorkspace, directory);
	return { ...check, ok: !check.stale };
}

const BARE_TASK_ID = /^\d+(?:\.\d+)*$/;

/**
 * Case-fold scope path keys on Windows only (canonicalRootKey precedent):
 * core.ignorecase lets git report paths with different case than the authored
 * scope entries, and the freshness predicate must not miss in-scope drift over
 * casing. Case-sensitive platforms keep exact matching so two files that differ
 * only by case remain distinct.
 */
const SCOPE_CASE_FOLD = process.platform === 'win32';

function scopeMatchKey(normalized: string): string {
	return SCOPE_CASE_FOLD ? normalized.toLowerCase() : normalized;
}

/**
 * Derive the declared review-scope file set from a dispatch snapshot's stored
 * scope string (issue #2814). The delegation gate stores the session's
 * comma-joined declared coder scope, falling back to the bare task id when
 * none was declared. Bare task ids, empty fragments, and implausible paths
 * are dropped individually; an empty result means no derivable scope and the
 * caller must keep the whole-tree comparison.
 */
function deriveScopeFiles(
	scope: string | null | undefined,
): Set<string> | null {
	if (!scope) return null;
	const files = new Set<string>();
	for (const fragment of scope.split(',')) {
		const normalized = normalizeAttributionPath(fragment);
		if (normalized === null || BARE_TASK_ID.test(normalized)) continue;
		files.add(scopeMatchKey(normalized));
	}
	return files.size > 0 ? files : null;
}

function scopeDirtySlice(
	files: readonly string[],
	scopeFiles: Set<string>,
): Set<string> {
	const slice = new Set<string>();
	for (const file of files) {
		if (scopeSetContainsFile(scopeFiles, file)) slice.add(file);
	}
	return slice;
}

function canonicalDirtyHashMap(
	hashes: Record<string, string> | null | undefined,
): Map<string, string> | null {
	if (!hashes) return null;
	const canonical = new Map<string, string>();
	for (const [file, hash] of Object.entries(hashes)) {
		if (
			file.length === 0 ||
			(hash !== 'missing' && !/^[a-f0-9]{64}$/.test(hash))
		) {
			return null;
		}
		const key = scopeMatchKey(file);
		if (canonical.has(key)) return null;
		canonical.set(key, hash);
	}
	return canonical;
}

export function compareStageBWorkspace(
	record: BackgroundDelegationRecord,
	actualWorkspace: BackgroundWorkspaceSnapshot,
	directory?: string,
): { stale: boolean; reason?: string } {
	// A docs agent legitimately changes the dirty-tree digest by authoring
	// documentation. Bind it to the same project, Git HEAD, and PR head while
	// allowing those expected uncommitted documentation edits.
	const expectedWorkspace =
		record.normalizedAgent === 'docs' && record.workspace
			? { ...record.workspace, dirtyHash: null }
			: record.workspace;
	if (!expectedWorkspace) return { stale: false };
	if (record.normalizedAgent === 'docs') {
		return compareWorkspaceSnapshots(expectedWorkspace, actualWorkspace);
	}
	// Reviewer/test roles must observe the tree they were dispatched against —
	// scoped to the gate's declared review scope (issue #2814): concurrent
	// activity on OTHER tasks' files (commits, dirt, untracked noise) must not
	// invalidate a clean Stage B verdict, while any in-scope drift (dirty,
	// committed, or reverted during the run) still does. When no scope can be
	// derived, or either snapshot is capture-degraded (null gitHead or
	// changedFiles), the narrowed legs cannot be computed soundly: fall back to
	// the strict whole-tree comparison, which never admits MORE than before.
	const scopeFiles = deriveScopeFiles(expectedWorkspace.scope);
	const expectedHead = expectedWorkspace.gitHead;
	const currentHead = actualWorkspace.gitHead;
	const expectedChanged = expectedWorkspace.changedFiles;
	const currentChanged = actualWorkspace.changedFiles;
	if (scopeFiles === null) {
		return compareWorkspaceSnapshots(expectedWorkspace, actualWorkspace);
	}
	if (
		expectedHead == null ||
		currentHead == null ||
		expectedChanged == null ||
		currentChanged == null ||
		directory === undefined
	) {
		return {
			stale: true,
			reason: 'scoped workspace freshness evidence unavailable',
		};
	}
	// Project-root and PR-head identity still bind the whole workspace; only
	// the tree-state legs narrow. Nulling the two tree fields reuses the
	// exported matcher for exactly the identity legs.
	const identity = workspaceSnapshotMatches(
		{ ...expectedWorkspace, gitHead: null, dirtyHash: null },
		{ ...actualWorkspace, gitHead: null, dirtyHash: null },
	);
	if (!identity.ok) return { stale: true, reason: identity.reason };
	const committed = committedFilesBetween(directory, expectedHead, currentHead);
	if (committed === null) {
		// The in-scope committed slice cannot be proven — fall back to the
		// whole-tree comparison, which fails closed on a moved head.
		return compareWorkspaceSnapshots(expectedWorkspace, actualWorkspace);
	}
	const committedInScope = committed.filter((file) =>
		scopeSetContainsFile(scopeFiles, file),
	);
	const dispatchDirty = scopeDirtySlice(expectedChanged, scopeFiles);
	const currentDirty = scopeDirtySlice(currentChanged, scopeFiles);
	// Identical-content adoption (consumer field incident 2026-12-01): a
	// parent-side commit that adopts the EXACT in-scope content the gate
	// observed — uncommitted/untracked work committed verbatim after gate
	// completion, the architect's release commit for the verified work —
	// moves the content's commit state only. The bytes the verdict is bound
	// to are unchanged, so the verdict survives it: the chronologically last
	// gate (the test_engineer) otherwise races the parent's release commit
	// and deterministically loses its receipt (stale flip, retryable burn,
	// no gate evidence). Adoption is proven per file: the file must have LEFT
	// the dirty set (a clean working-tree file IS the committed blob), and
	// re-hashing it with the dispatch-time bounded hasher must reproduce the
	// dispatch-time changed-file identity byte-for-byte. Anything unprovable
	// or differing keeps the stale verdict — exactly the pre-adoption
	// fail-closed behavior.
	const adoptedCommitted = new Set<string>();
	if (committedInScope.length > 0) {
		const observedIdentities = canonicalDirtyHashMap(
			expectedWorkspace.changedFileHashes,
		);
		// Collect the adoption candidates first, then replay them through ONE
		// bounded capture call: captureScopedDirtyHashesSync shares the scoped
		// dirty-hash byte budget and the file-count cap across every file it is
		// given, so a large release commit cannot hash an unbounded aggregate.
		// A candidate must have a dispatch-time identity and must have LEFT the
		// dirty set (a clean working-tree file IS the committed blob; a file
		// still dirty at settlement time cannot prove its HEAD blob through the
		// working tree).
		const adoptionCandidates: string[] = [];
		for (const file of committedInScope) {
			const observed = observedIdentities?.get(scopeMatchKey(file));
			if (observed === undefined || observed === 'missing') continue;
			if (currentDirty.has(file)) continue;
			adoptionCandidates.push(file);
		}
		const replayed =
			adoptionCandidates.length > 0
				? captureScopedDirtyHashesSync(
						directory,
						expectedWorkspace.scope ?? null,
						adoptionCandidates,
					)
				: null;
		for (const file of adoptionCandidates) {
			const observed = observedIdentities?.get(scopeMatchKey(file));
			if (observed === undefined || observed === 'missing') continue;
			// A null replay (over budget, over the file cap, or a read failure)
			// adopts nothing — every candidate stays unadopted (fail-closed).
			if (replayed && replayed[file] === observed) {
				adoptedCommitted.add(scopeMatchKey(file));
			}
		}
		const unadopted = committedInScope.filter(
			(file) => !adoptedCommitted.has(scopeMatchKey(file)),
		);
		if (unadopted.length > 0) {
			const shown = unadopted.slice(0, 5).join(', ');
			const extra =
				unadopted.length > 5 ? ` (+${unadopted.length - 5} more)` : '';
			return {
				stale: true,
				reason: `in-scope committed change: ${shown}${extra}`,
			};
		}
	}
	const dirtied = [...currentDirty].filter((file) => !dispatchDirty.has(file));
	// A dispatch-dirty file that left the dirty set because its exact content
	// was adopted into a commit (see above) is the same commit-state
	// transition, not drift; every other disappearance (revert, delete) keeps
	// the stale verdict.
	const cleaned = [...dispatchDirty].filter(
		(file) =>
			!currentDirty.has(file) && !adoptedCommitted.has(scopeMatchKey(file)),
	);
	if (dirtied.length > 0 || cleaned.length > 0) {
		return {
			stale: true,
			reason: `in-scope dirty set changed: +[${dirtied.join(', ')}] -[${cleaned.join(', ')}]`,
		};
	}
	// Path sets cannot detect another edit to a file that was already dirty.
	// Stage B captures bounded per-file content identities for the declared
	// scope; compare only those identities so unrelated dirt stays isolated.
	// Legacy records without the optional map fail closed when scoped dirt
	// exists rather than claiming freshness they cannot prove.
	if (dispatchDirty.size > 0 || currentDirty.size > 0) {
		const expectedHashes = canonicalDirtyHashMap(
			expectedWorkspace.changedFileHashes,
		);
		const currentHashes = canonicalDirtyHashMap(
			actualWorkspace.changedFileHashes,
		);
		if (!expectedHashes || !currentHashes) {
			return {
				stale: true,
				reason: 'in-scope dirty content identities unavailable',
			};
		}
		for (const file of new Set([...dispatchDirty, ...currentDirty])) {
			// An adopted file that is now CLEAN left the dirty set through the
			// verbatim commit proven above — there is no current dirty content
			// to compare. A file that re-entered the dirty set after adoption
			// is NOT skipped: its current content is compared and any
			// deviation still rejects the verdict.
			if (
				adoptedCommitted.has(scopeMatchKey(file)) &&
				!currentDirty.has(file)
			) {
				continue;
			}
			const key = scopeMatchKey(file);
			const expectedHash = expectedHashes.get(key);
			const currentHash = currentHashes.get(key);
			if (expectedHash === undefined || currentHash === undefined) {
				return {
					stale: true,
					reason: `in-scope dirty content identity unavailable: ${file}`,
				};
			}
			if (expectedHash !== currentHash) {
				return {
					stale: true,
					reason: `in-scope dirty content changed: ${file}`,
				};
			}
		}
	}
	return { stale: false };
}

export async function ingestBackgroundStageBCompletion(args: {
	directory: string;
	record: BackgroundDelegationRecord;
	result: BackgroundDelegationResult;
	reviewerReceiptOptions?: ReviewerReceiptValidationOptions;
}): Promise<StageBIngestionResult> {
	const taskId = args.record.evidenceTaskId ?? args.record.planTaskId;
	if (!taskId) {
		// The trusted terminal completion is still settled in the durable ledger by
		// the caller; it simply has no Stage B evidence/state side effects.
		return { ok: true, consumed: false };
	}

	if (args.record.normalizedAgent === 'coder') {
		const taskChangeContext = args.record.taskChangeContext;
		const settledFiles =
			args.record.coderSettlement?.state === 'settled'
				? args.record.coderSettlement.observedFiles
				: undefined;
		const observedFiles =
			settledFiles !== undefined
				? settledFiles
				: taskChangeContext
					? changedFilesSinceSnapshot(
							taskChangeContext.baseline.directory,
							taskChangeContext.baseline,
						)
					: null;
		if (observedFiles === null) {
			return {
				ok: false,
				consumed: false,
				stale: true,
				reason:
					'background coder files could not be attributed to a clean immutable baseline',
			};
		}
		try {
			const observedSet = normalizedPathSet(observedFiles);
			const declaredSet = normalizedPathSet(
				taskChangeContext?.declaredFiles ?? null,
			);
			const completionTime = args.record.completedAt ?? args.record.updatedAt;
			let attributedFiles = observedFiles ?? [];
			if (args.reviewerReceiptOptions?.config?.enabled !== true) {
				// Without ownership validation, restrict attributed files to the
				// declared scope so concurrent background coders don't cross-attribute.
				if (observedSet && declaredSet) {
					attributedFiles = [...observedSet].filter((file) =>
						scopeSetContainsFile(declaredSet, file),
					);
				}
			}
			if (args.reviewerReceiptOptions?.config?.enabled === true) {
				if (!observedSet || !declaredSet) {
					return {
						ok: false,
						consumed: false,
						reason:
							'background coder changed-file attribution could not be reconstructed exactly',
					};
				}
				attributedFiles = [...observedSet].filter((file) =>
					scopeSetContainsFile(declaredSet, file),
				);
				const generation = getReviewerScopeGenerationForCoderCall({
					parentSessionID: args.record.parentSessionId,
					taskId,
					coderCallID: args.record.callID,
				});
				const generationScope = normalizedPathSet(
					generation?.declaredFiles ?? null,
				);
				const routedFiles = normalizedPathSet(
					generation?.modifiedFiles ?? null,
				);
				const routedFingerprints = generation?.modifiedFileFingerprints ?? null;
				// Superseded dispatch: a re-dispatch of the same task deleted this
				// call's unclaimed generation (startReviewerScopeGeneration
				// supersedes every older unclaimed generation of the task), so this
				// completion can NEVER reconstruct its scope handoff — the
				// successor dispatch already owns the task. Consume it as a
				// terminal-negative stale instead of burning the redrive budget on
				// deterministic retries (field cascade: every retry failed
				// identically until exhaustion, and the exhaustion advisory's
				// "re-dispatch" advice then armed the same fate for the successor
				// round).
				if (
					!generation &&
					isReviewerScopeGenerationSupersededForCoderCall({
						parentSessionID: args.record.parentSessionId,
						taskId,
						coderCallID: args.record.callID,
					})
				) {
					return {
						ok: false,
						consumed: true,
						stale: true,
						reason: `background coder scope generation for task ${taskId} was superseded by a newer dispatch of the same task; the completion is stale by construction`,
					};
				}
				// Issue #2100: a background coder with zero observed files and a
				// zero-route collecting generation is a truthful no-change, not an
				// attribution failure.
				if (
					generation?.status === 'collecting' &&
					generation.background === true &&
					observedSet.size === 0 &&
					routedFiles?.size === 0 &&
					declaredSet
				) {
					if (
						markReviewerScopeGenerationNoChange({
							parentSessionID: args.record.parentSessionId,
							taskId,
							coderCallID: args.record.callID,
						})
					) {
						return { ok: true, consumed: true };
					}
				}
				// Capture from the generation's bound workspace root (the lane
				// for worktree-isolated background coders) with typed results.
				const captureRoot =
					generation?.captureDirectory?.trim() || args.directory;
				const observedFingerprints = new Map<
					string,
					ReviewerScopeFileFingerprint
				>();
				for (const file of observedSet) {
					const captured = captureReviewerScopeFileFingerprint(
						captureRoot,
						file,
					);
					if (captured.kind === 'capture_failed') {
						return {
							ok: false,
							consumed: false,
							reason: `background coder post-write fingerprint could not be reconstructed exactly (${captured.code}${captured.retryable ? ' (retryable)' : ' (permanent)'} on ${captured.file})`,
						};
					}
					const fingerprint = reviewerScopeCaptureToFingerprint(captured);
					if (!fingerprint) {
						return {
							ok: false,
							consumed: false,
							reason:
								'background coder post-write fingerprint returned an unusable result',
						};
					}
					observedFingerprints.set(file, fingerprint);
				}
				const changedWithinDeclaredScope = new Set(
					[...observedSet].filter(
						(file) =>
							scopeSetContainsFile(declaredSet, file) &&
							scopeSetMaybeContainsFile(generationScope, file),
					),
				);
				// Reconcile guardrail-routed spellings with Git-reported
				// spellings through the same win32 case-fold key used for
				// scope membership (PR 3918 review F-003): on a
				// case-insensitive checkout the coder may route
				// `Context/entry-a.md` while git reports the tracked file as
				// `context/entry-a.md`. Distinct spellings folding to one key
				// on either side are ambiguous identities and fail closed in
				// the guard below; POSIX keys are identity, so exact matching
				// and case-distinct files are preserved there.
				const observedFileByKey = new Map<string, string>();
				let observedIdentitiesUnambiguous = true;
				for (const file of observedSet) {
					const key = scopeMatchKey(file);
					if (observedFileByKey.has(key)) {
						observedIdentitiesUnambiguous = false;
					} else {
						observedFileByKey.set(key, file);
					}
				}
				const routedFileByKey = new Map<string, string>();
				let routedIdentitiesUnambiguous = true;
				for (const file of routedFiles ?? []) {
					const key = scopeMatchKey(file);
					if (routedFileByKey.has(key)) {
						routedIdentitiesUnambiguous = false;
					} else {
						routedFileByKey.set(key, file);
					}
				}
				const routedIdentitiesReconciled =
					observedIdentitiesUnambiguous &&
					routedIdentitiesUnambiguous &&
					routedFileByKey.size === changedWithinDeclaredScope.size &&
					[...changedWithinDeclaredScope].every((file) =>
						routedFileByKey.has(scopeMatchKey(file)),
					);
				const observedOutsideCurrentScope = [...observedSet].filter(
					(file) => !scopeSetMaybeContainsFile(generationScope, file),
				);
				const rejectHandoff = (detail: string) =>
					({
						ok: false,
						consumed: false,
						reason: `background coder scope handoff could not be reconstructed exactly (${detail})`,
					}) as const;
				if (
					generation?.status !== 'collecting' &&
					generation?.status !== 'ready'
				) {
					return rejectHandoff('generation missing or status invalid');
				}
				if (generation.background !== true) {
					return rejectHandoff('generation is not background');
				}
				if (
					!generationScope ||
					!routedFiles ||
					!routedFingerprints ||
					routedFiles.size === 0
				) {
					return rejectHandoff('scope or routed evidence missing');
				}
				if (!pathSetsEqual(declaredSet, generationScope)) {
					return rejectHandoff('declared scope differs from generation scope');
				}
				if (!routedIdentitiesReconciled) {
					return rejectHandoff(
						'routed file identities are ambiguous or differ',
					);
				}
				if (
					reviewerScopeGenerationHasDeclaredOverlap({
						parentSessionID: args.record.parentSessionId,
						taskId,
						coderCallID: args.record.callID,
						declaredFiles: generation.declaredFiles,
						workspaceIdentity: generation.workspaceIdentity,
					})
				) {
					return rejectHandoff(
						'declared scope overlaps another background generation',
					);
				}
				if (
					observedOutsideCurrentScope.some(
						(file) =>
							!hasDistinctBackgroundOwner({
								parentSessionID: args.record.parentSessionId,
								taskId,
								coderCallID: args.record.callID,
								file,
								fingerprint: observedFingerprints.get(file)!,
								candidateCreatedAt: args.record.createdAt,
								candidateCompletedAt: completionTime,
							}),
					)
				) {
					return rejectHandoff(
						'outside-scope change has no distinct background owner',
					);
				}
				for (const file of routedFiles) {
					const key = scopeMatchKey(file);
					const observedFile = observedFileByKey.get(key);
					const fingerprints = routedFingerprints.filter(
						(entry) =>
							scopeMatchKey(normalizeAttributionPath(entry.file) ?? '') === key,
					);
					const observedFingerprint = observedFile
						? observedFingerprints.get(observedFile)
						: undefined;
					if (
						observedFile === undefined ||
						!scopeSetContainsFile(declaredSet, file) ||
						!scopeSetContainsFile(generationScope, file) ||
						fingerprints.length !== 1 ||
						!observedFingerprint
					) {
						return rejectHandoff(
							'routed fingerprint identity could not be matched',
						);
					}
					if (
						!fingerprintsEqualWithCanonicalFile(
							fingerprints[0],
							observedFingerprint,
						)
					) {
						return rejectHandoff('fingerprint content changed');
					}
				}
				// Credit the Git-reported (canonical) spelling — the identity
				// git and the durable evidence agree on. The routed spelling is
				// only the coder's authored path and may differ in case on
				// Windows; the guard above proved a 1:1 key correspondence, so
				// exactly one canonical file is credited per routed entry.
				attributedFiles = [...routedFiles].map(
					(file) => observedFileByKey.get(scopeMatchKey(file)) ?? file,
				);
				// Repair path (issue #2100): ingestion re-captured every routed
				// file's exact bytes against the generation's bound root — write
				// them back so the completeness gate at ready-publication sees a
				// fully populated fingerprint set even when a write-time capture
				// transiently failed. The fingerprint is rekeyed to the routed
				// spelling so the generation's modifiedFiles and fingerprint
				// files stay in one identity family for markReady's exact
				// completeness check.
				for (const file of routedFiles) {
					const observedFile = observedFileByKey.get(scopeMatchKey(file));
					const fingerprint = observedFile
						? observedFingerprints.get(observedFile)
						: undefined;
					if (fingerprint) {
						recordReviewerScopeGenerationFileFingerprint({
							parentSessionID: args.record.parentSessionId,
							taskId,
							coderCallID: args.record.callID,
							fingerprint: { ...fingerprint, file },
						});
					}
				}
			}
			const accepted = attributedFiles.length > 0;
			const expectedGeneration =
				args.record.taskChangeContext?.workflowGeneration ?? 0;
			const transitionId = `background-coder:${args.record.correlationId}`;
			// Issue #4202 AC4: the coder dispatch this completion settles.
			const settlesCoderDispatchId = `coder:${args.record.callID}`;
			// PR #4247 review F-6: the reviewer-scope ready/mergeback mark is idempotent,
			// so it runs on the normal tail AND on the settled-key early ack — a
			// re-driven completion must still leave the generation published.
			const publishReviewerScopeHandoff = (): StageBIngestionResult => {
				if (args.reviewerReceiptOptions?.config?.enabled === true) {
					// Lane-rooted background generations are never published ready
					// from the primary root without merge-back verification (F-001):
					// retain them as mergeback_pending; the merge-back verifier
					// repoints and publishes when the primary matches.
					const laneGeneration = getReviewerScopeGenerationForCoderCall({
						parentSessionID: args.record.parentSessionId,
						taskId,
						coderCallID: args.record.callID,
					});
					const laneRooted =
						laneGeneration !== null &&
						laneGeneration.workspaceIdentity !==
							canonicalWorkspaceIdentity(args.directory);
					if (laneRooted) {
						markReviewerScopeGenerationMergebackPending({
							parentSessionID: args.record.parentSessionId,
							taskId,
							coderCallID: args.record.callID,
						});
						return { ok: true, consumed: true };
					}
				}
				if (
					args.reviewerReceiptOptions?.config?.enabled === true &&
					!markReviewerScopeGenerationReady({
						parentSessionID: args.record.parentSessionId,
						taskId,
						coderCallID: args.record.callID,
						primaryWorkspaceIdentity:
							canonicalWorkspaceIdentity(args.directory) ?? undefined,
					})
				) {
					return {
						ok: false,
						consumed: false,
						reason:
							'background coder scope handoff could not be marked ready after evidence persisted',
					};
				}
				return { ok: true, consumed: true };
			};
			const existingEvidence = await readTaskEvidence(args.directory, taskId);
			const existingWorkflow = getTaskWorkflowSnapshot(existingEvidence);
			// A retry of a completion this record already settled is answered
			// from the durable workflow before the late check: settling closes
			// this record's open coder dispatch, so the late check below would
			// otherwise refuse the retry and leave an applied settlement
			// unconsumed. This first answer reads the tail; an id-less event
			// after the settlement hides it, and the durable key check below
			// answers that case (issue #4233 AC3).
			const alreadyApplied =
				existingWorkflow.authoritative &&
				existingWorkflow.lastTransitionId === transitionId &&
				existingWorkflow.lastOutcome ===
					(accepted ? 'accepted_mutation' : 'dispatch_no_mutation') &&
				existingWorkflow.generation === expectedGeneration + (accepted ? 1 : 0);
			if (
				!alreadyApplied &&
				existingWorkflow.authoritative &&
				transitionAlreadySettled(existingWorkflow, transitionId)
			) {
				// Issue #4233 AC3: this completion already settled; a later event
				// rewrote the tail. Ack it without a transition or a session reset,
				// so nothing is charged or applied twice. The idempotent
				// scope-generation publication still runs (PR #4247 review F-6).
				return publishReviewerScopeHandoff();
			}
			if (
				!alreadyApplied &&
				existingWorkflow.authoritative &&
				existingWorkflow.supersededCoderDispatchIds?.includes(
					settlesCoderDispatchId,
				)
			) {
				return {
					ok: false,
					consumed: false,
					code: 'superseded',
					reason: `background coder completion for task ${taskId} answers replaced coder dispatch ${settlesCoderDispatchId}`,
				};
			}
			const parentSession = swarmState.agentSessions.get(
				args.record.parentSessionId,
			);
			let requireOpenCoderDispatchId: string | undefined;
			if (parentSession && !alreadyApplied) {
				const state = getTaskState(parentSession, taskId);
				// #4170: a completion whose call is the durable workflow's OPEN
				// coder dispatch answers the CURRENT round, whatever the task
				// state holds. A re-dispatch onto a task that already passed
				// Stage A leaves the state at pre_check_passed
				// (dispatch_attempted does not rotate it), and misclassifying
				// that completion as "late" defers the settlement of real,
				// clean, in-scope work while the un-gated mutation collapses
				// the task (field: 2026-12-13 task 3.24 round 2 — the
				// completion was refused as late, pre_check_batch failed
				// against the unsettled mutation, stage_a_failed consumed the
				// retry budget, and the deferred settlement only landed twelve
				// minutes later, admitted because the wedge's own damage had
				// collapsed the state to rework_required in the meantime).
				// The open dispatch is tracked explicitly
				// (`openCoderDispatchId`: set by a coder dispatch_attempted,
				// cleared by a settlement of this round (issue #4202 AC4),
				// repair_idle and the terminal transitions, carried by
				// everything else) rather than read off the tail:
				// `lastTransitionId` is carried forward by id-less events, so a
				// verifier dispatch after this call already settled would
				// rebuild a dispatch_attempted tail still naming it and charge
				// the round twice. A verifier dispatch or a Stage A pass
				// recorded while the round is open leaves it open. A newer
				// round's dispatch, or a settlement of this one, closes it —
				// the refusal below stays. The native 2.3 background path
				// records the coder dispatch via beginCoderSettlement; a
				// legacy-dialect background coder with tracking on records it
				// in toolAfter once its delegation row is durable (issue #4202).
				// A legacy record that opened no round keeps the state-only
				// rule.
				const answersOpenDispatch =
					existingWorkflow.authoritative &&
					existingWorkflow.openCoderDispatchId === settlesCoderDispatchId;
				const stateAdmits =
					state === 'idle' ||
					state === 'coder_delegated' ||
					state === 'rework_required';
				if (!answersOpenDispatch && !stateAdmits) {
					return {
						ok: false,
						consumed: false,
						reason: `background coder completion is late for task ${taskId}: current state is ${state}`,
					};
				}
				// Issue #4202 AC4: admission relied on the unlocked read of the
				// open round, so the reducer re-checks it under the evidence lock.
				if (!stateAdmits) {
					requireOpenCoderDispatchId = settlesCoderDispatchId;
				}
			}
			const settlementContext = {
				settlesCoderDispatchId,
				...(requireOpenCoderDispatchId !== undefined
					? { requireOpenCoderDispatchId }
					: {}),
			};
			if (!alreadyApplied) {
				await _internals.beforeCoderSettlementTransition(taskId);
			}
			const updated = alreadyApplied
				? existingEvidence!
				: await transitionTaskWorkflowEvidence(
						args.directory,
						taskId,
						accepted
							? {
									type: 'accepted_mutation',
									agentType: 'coder',
									context: {
										...settlementContext,
										testEngineerExempt: isMarkdownOnlyTaskChange(
											taskChangeContext?.declaredFiles,
											attributedFiles,
										),
									},
									expectedGeneration,
									transitionId,
								}
							: {
									type: 'dispatch_no_mutation',
									agentType: 'coder',
									context: settlementContext,
									expectedGeneration,
									transitionId,
								},
					);
			if (accepted) {
				const workflow = getTaskWorkflowSnapshot(updated);
				const parentSession = swarmState.agentSessions.get(
					args.record.parentSessionId,
				);
				if (parentSession) {
					if (
						!recordModifiedFilesForTask(
							parentSession,
							taskId,
							attributedFiles,
							args.directory,
						)
					) {
						logger.warn(
							`[background] durable coder mutation for ${taskId} exceeded session file-attribution capacity`,
						);
					}
					parentSession.taskWorkflowStates.set(taskId, 'coder_delegated');
					parentSession.stageBCompletion?.delete(taskId);
					parentSession.taskCouncilApproved?.delete(taskId);
					parentSession.taskCouncilWorkflowGeneration?.delete(taskId);
					updateTaskWorkflowCache(parentSession, taskId, workflow);
				}
			}
			return publishReviewerScopeHandoff();
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (isTaskWorkflowRoundSupersededError(err)) {
				return {
					ok: false,
					consumed: false,
					code: 'superseded',
					reason: `background coder completion refused: ${message}`,
				};
			}
			return {
				ok: false,
				consumed: false,
				reason: `background coder evidence ingestion failed: ${message}`,
			};
		}
	}

	if (!isBackgroundGateBearingRecord(args.record)) {
		return { ok: true, consumed: false };
	}

	const workspaceCheck = validateStageBWorkspace(args.directory, args.record);
	if (workspaceCheck.stale) {
		return {
			ok: false,
			consumed: false,
			stale: true,
			reason:
				workspaceCheck.reason ?? 'workspace changed while gate was running',
		};
	}

	try {
		if (args.record.workflowGeneration === undefined) {
			return {
				ok: false,
				consumed: false,
				reason: `stage-b ingestion failed: TASK_WORKFLOW_GENERATION_REQUIRED for ${taskId}`,
			};
		}
		const existingEvidence = await readTaskEvidence(args.directory, taskId);
		const isStageBRole =
			args.record.normalizedAgent === 'reviewer' ||
			args.record.normalizedAgent === 'test_engineer';
		const stageBRole = isStageBRole
			? (args.record.normalizedAgent as StageBStateRole)
			: null;
		const verdicts = stageBRole
			? stageBVerdicts(stageBRole, args.result.text ?? '', taskId)
			: new Set<string>();
		const verdict = structuredStageBVerdict(verdicts);
		if (isVerdictCritic(args.record.normalizedAgent)) {
			const refusal = refuseCriticAnswer(
				args.directory,
				args.record.normalizedAgent,
				taskId,
				args.result,
			);
			if (refusal) return refusal;
		}
		if (
			stageBRole &&
			args.result.truncated &&
			(args.result.text ?? '').trim() &&
			![...verdicts].some((v) => /^(?:FAIL|REJECTED|CONCERNS)$/i.test(v))
		) {
			// #4391: the lost part can hold the verdict or a different one. Skip as
			// for the empty capture below; a visible negative verdict stays rework.
			return {
				ok: false,
				consumed: true,
				skipped: true,
				skipKind: 'answer_cut',
				reason: `background ${stageBRole} answer for task ${taskId} was cut or its end is not clear, so its verdict is unknown. Run the gate again with an answer that is below 20,000 characters and quotes no task envelope`,
			};
		}
		if (stageBRole && verdict === 'skip') {
			// TESTED SKIPPED = tests not run (issue #2756): consume the record so
			// the observer publishes the skip advisory and no retry loop forms,
			// but fire NO stage_b_failed transition and clear no gate proof —
			// the task stays Stage B eligible for a test-gate re-dispatch.
			return {
				ok: false,
				consumed: true,
				skipped: true,
				skipKind: 'tests_not_run',
				reason: `background ${stageBRole} skipped task ${taskId} — tests not run; re-dispatch the test gate (task stays Stage B eligible; reviewer proof preserved)`,
			};
		}
		if (stageBRole && verdict === null && !(args.result.text ?? '').trim()) {
			// #4193: an EMPTY captured result body is never a content verdict.
			// The session's real verdict can be lost by the result capture on
			// long-running gate sessions (field: a 12h34m reviewer corroboration
			// round delivered VERDICT APPROVED in its output, but the delegation
			// terminal carried empty text — the completion was still booked as
			// stage_b_failed, which deleted the sibling TE PASS receipt and
			// collapsed the workflow to rework_required on double-verified-green
			// substance). Treat the empty capture exactly like the #2756 skip
			// shape: consume the record (the observer publishes this advisory,
			// no retry loop forms), fire NO stage_b_failed transition, clear no
			// gate proof, keep the task Stage B eligible for a re-dispatch.
			// Non-empty text without a parseable verdict keeps the strict
			// rejection below — the structured-verdict protocol obligation
			// stands for content that was actually captured.
			return {
				ok: false,
				consumed: true,
				skipped: true,
				skipKind: 'capture_loss',
				reason: `background ${stageBRole} returned an empty captured result for task ${taskId} (capture loss, chars=${args.result.chars ?? 0}) — no verdict booked`,
			};
		}
		if (stageBRole && verdict !== 'pass') {
			const rejected = await transitionTaskWorkflowEvidence(
				args.directory,
				taskId,
				{
					type: 'stage_b_failed',
					gate: stageBRole,
					expectedGeneration: args.record.workflowGeneration,
					transitionId: `background-gate-failed:${args.record.correlationId}`,
				},
			);
			const parentSession = swarmState.agentSessions.get(
				args.record.parentSessionId,
			);
			if (parentSession) {
				parentSession.taskWorkflowStates.set(taskId, 'rework_required');
				parentSession.stageBCompletion?.delete(taskId);
				updateTaskWorkflowCache(
					parentSession,
					taskId,
					getTaskWorkflowSnapshot(rejected),
				);
			}
			return {
				ok: false,
				consumed: true,
				reason:
					verdict === 'fail'
						? `background ${stageBRole} rejected task ${taskId}`
						: `background ${stageBRole} returned no valid structured verdict for task ${taskId}`,
			};
		}
		let preparedRoute:
			| ReturnType<typeof resolveBackgroundStageBRoute>
			| undefined;
		let routeCompleteForPersistence: boolean | undefined;
		const routeEnabled = (() => {
			try {
				return (
					loadPluginConfig(args.directory).review_routing?.enforce_receipts ??
					true
				);
			} catch {
				return true;
			}
		})();
		if (stageBRole) {
			const parentSession = swarmState.agentSessions.get(
				args.record.parentSessionId,
			);
			if (parentSession) {
				try {
					preparedRoute = resolveBackgroundStageBRoute({
						directory: args.directory,
						taskId,
						parentSessionId: args.record.parentSessionId,
						role: stageBRole,
						callId: args.record.callID,
						childSessionId: args.record.subagentSessionId,
						generation: args.record.workflowGeneration,
						session: parentSession,
					});
				} catch (error) {
					if (routeEnabled) throw error;
					logger.warn(
						`[background-stage-b] disabled route reservation read failed for ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				// #3509 consult site A (ingestion admission read): this
				// completion's dispatch faulted before its route receipt
				// persisted — a prior receipt must not authorize the background
				// evidence publication. BLOCK-only: consults never retire the
				// marker; only the completion observer's confirmed consumed
				// commit does.
				if (
					routeEnabled &&
					preparedRoute &&
					isRouteBlockedForSettlement(
						args.directory,
						args.record.callID,
						args.record.parentSessionId,
						taskId,
					)
				) {
					logger.warn(
						`[background-stage-b] route receipt invalidated before evidence publication for ${taskId} (call ${args.record.callID})`,
					);
					return {
						ok: false,
						consumed: true,
						reason: `route receipt invalidated before Stage-B evidence publication: this dispatch's routing faulted before its receipt persisted; a prior receipt does not authorize the background completion`,
					};
				}
				const routeDecision =
					routeEnabled && preparedRoute
						? enforcePersistedReviewRouteReceipt({
								projectRoot: args.directory,
								sessionId: args.record.parentSessionId,
								taskId,
								receipts: preparedRoute.prospective,
								enforcementEnabled: true,
								legacyUnrouted: preparedRoute.legacyUnrouted,
								requireEvidenceBindings: true,
								requireCompleteEvidence: false,
								expectedDispatch: preparedRoute.binding
									? {
											role: preparedRoute.binding.role,
											identity: preparedRoute.binding.identity,
											callId: preparedRoute.binding.callId,
											childSessionId: preparedRoute.binding.childSessionId,
											generation: preparedRoute.binding.generation,
										}
									: undefined,
							})
						: null;
				if (routeDecision && !routeDecision.canAdvance) {
					logger.warn(
						`[background-stage-b] route receipt blocked before evidence publication for ${taskId}: ${routeDecision.reason ?? 'unknown reason'}`,
					);
					// TERMINAL drop (round-4/5 W3): an invalidated/blocked
					// completion cannot advance AND must not retry —
					// consumed:true matches the terminal-negative pattern at
					// the verdict arms above so the observer durably consumes
					// instead of retrying forever.
					return {
						ok: false,
						consumed: true,
						reason: `route receipt blocked before Stage-B evidence publication: ${routeDecision.reason ?? 'unknown reason'}`,
					};
				}
				// Supersession fence: a late verdict from a parent session whose
				// route a later head has claimed and settled must not overwrite
				// that head's gates or regress its workflow. TERMINAL like the
				// route block above: retrying reproduces the same chain state.
				if (routeEnabled && preparedRoute?.supersededReason) {
					logger.warn(
						`[background-stage-b] route receipt superseded before evidence publication for ${taskId}: ${preparedRoute.supersededReason}`,
					);
					return {
						ok: false,
						consumed: true,
						reason: `route receipt superseded before Stage-B evidence publication: ${preparedRoute.supersededReason}`,
					};
				}
				if (
					routeEnabled &&
					preparedRoute?.route?.kind === 'review_route_receipt'
				) {
					// #3509 consult site B (completeness read): same call-scoped
					// refusal before the completeness decision is recorded.
					if (
						isRouteBlockedForSettlement(
							args.directory,
							args.record.callID,
							args.record.parentSessionId,
							taskId,
						)
					) {
						logger.warn(
							`[background-stage-b] route receipt invalidated at completeness read for ${taskId} (call ${args.record.callID})`,
						);
						return {
							ok: false,
							consumed: true,
							reason: `route receipt invalidated at the Stage-B completeness read: this dispatch's routing faulted before its receipt persisted`,
						};
					}
					routeCompleteForPersistence = enforcePersistedReviewRouteReceipt({
						projectRoot: args.directory,
						sessionId: args.record.parentSessionId,
						taskId,
						receipts: preparedRoute.prospective,
						enforcementEnabled: true,
						legacyUnrouted: preparedRoute.legacyUnrouted,
						requireEvidenceBindings: true,
						requireCompleteEvidence: true,
						// Exempt wedge: a receipt that still lists test-engineer
						// slots (allocated before exemption-aware routing, or by
						// an unrouted complexity fallback) must not pin the durable
						// workflow at reviewer_run when the durable evidence
						// proves the sanctioned exemption.
						testEngineerExempt: isTestEngineerDurablyExempt(existingEvidence),
					}).canAdvance;
				}
			} else if (routeEnabled) {
				// #3509 consult site C (parent-unavailable recovery arm): only
				// enforced receipt mode requires the identity-bound recovery marker.
				if (
					isRouteBlockedForSettlement(
						args.directory,
						args.record.callID,
						args.record.parentSessionId,
						taskId,
					)
				) {
					logger.warn(
						`[background-stage-b] route receipt invalidated in parent-unavailable recovery for ${taskId} (call ${args.record.callID})`,
					);
					return {
						ok: false,
						consumed: true,
						reason:
							'route receipt invalidated in the parent-unavailable recovery arm: this dispatch\u2019s routing faulted before its receipt persisted',
					};
				}
				const route = readReviewRouteReceiptSync({
					projectRoot: args.directory,
					sessionId: args.record.parentSessionId,
					taskId,
				});
				if (
					route?.kind !== 'review_route_router_error' ||
					route.sessionId !== args.record.parentSessionId ||
					route.taskId !== taskId
				) {
					// TERMINAL drop (round-4/5 W3): the parent session is
					// unavailable and the recovery receipt is not
					// identity-bound — retrying reproduces the same state.
					return {
						ok: false,
						consumed: true,
						reason:
							'route receipt blocked before Stage-B evidence publication: parent session is unavailable and recovery receipt is not identity-bound',
					};
				}
			}
		}
		let routeEvidenceRollback: StageBRouteEvidenceRollback | null = null;
		if (preparedRoute?.binding) {
			const parentSession = swarmState.agentSessions.get(
				args.record.parentSessionId,
			);
			if (!parentSession) {
				logger.warn(
					`[background-stage-b] route receipt blocked before evidence publication for ${taskId}: parent session unavailable`,
				);
				return {
					ok: false,
					consumed: false,
					reason:
						'route receipt blocked before Stage-B evidence publication: parent session unavailable',
				};
			}
			// The reserve lands the reclaim on the LIVE array too: a fully-bound
			// reservation replaces the obsolete same-identity binding (see
			// reserveStageBRouteEvidence), so the live evidence a later
			// advancement or update_task_status reads never carries the
			// superseded entry beside the fresh one (ROUTE_RECEIPT_DUPLICATE).
			routeEvidenceRollback = reserveStageBRouteEvidence(
				parentSession,
				taskId,
				preparedRoute.binding,
			);
			if (!routeEvidenceRollback) {
				logger.warn(
					`[background-stage-b] route receipt blocked before evidence publication for ${taskId}: bounded route evidence capacity exceeded`,
				);
				return {
					ok: false,
					consumed: false,
					reason:
						'route receipt blocked before Stage-B evidence publication: bounded route evidence capacity exceeded',
				};
			}
		}
		if (routeEvidenceRollback && !routeEvidenceRollback.beginPublication()) {
			routeEvidenceRollback();
			throw new Error('STAGE_B_ROUTE_PUBLISHING');
		}
		try {
			await recordGateEvidence(
				args.directory,
				taskId,
				args.record.normalizedAgent,
				args.record.subagentSessionId,
				hasActiveTurboMode(args.record.parentSessionId),
				{
					expectedGeneration: args.record.workflowGeneration,
					transitionId: `background-gate:${args.record.correlationId}`,
					// Missing/non-exempt provenance is conservative: require the full
					// Stage B pair without fabricating a new coder mutation/generation.
					ensureDefaultStageB: !isTestEngineerDurablyExempt(existingEvidence),
					routeBinding: preparedRoute?.binding,
					routeComplete: routeCompleteForPersistence,
					resolveRouteComplete:
						routeEnabled &&
						preparedRoute?.route?.kind === 'review_route_receipt' &&
						preparedRoute.binding
							? () => {
									const current = preparedRoute?.binding;
									const session = current
										? swarmState.agentSessions.get(args.record.parentSessionId)
										: undefined;
									if (!current || !session) return false;
									return isStageBRouteCompleteAtSettlement({
										directory: args.directory,
										session,
										sessionId: args.record.parentSessionId,
										taskId,
										current,
										legacyUnrouted: preparedRoute.legacyUnrouted,
										testEngineerExempt:
											isTestEngineerDurablyExempt(existingEvidence),
									});
								}
							: undefined,
					beforeCommit: routeEvidenceRollback
						? () => {
								if (!routeEvidenceRollback.isCurrent()) {
									throw new Error('STAGE_B_ROUTE_SUPERSEDED');
								}
							}
						: undefined,
				},
			);
			// The durable route-evidence write succeeded: commit the live
			// reservation so its chain metadata (predecessor links) is pruned —
			// settled slots must not retain the binding history of every
			// re-dispatch (PR 3919 round-2 review finding).
			routeEvidenceRollback?.settle();
		} catch (err) {
			// A rollback failure leaves durable evidence possibly advanced: keep
			// the live reservation fail-closed instead of rolling it back.
			if (!isTaskEvidenceReceiptRollbackFailure(err)) routeEvidenceRollback?.();
			throw err;
		} finally {
			routeEvidenceRollback?.endPublication();
		}

		if (args.record.normalizedAgent === 'reviewer') {
			await collectReviewerReceiptFromTranscript(
				args.directory,
				{
					targetAgent: args.record.swarmPrefixedAgent,
					prompt: args.record.prompt?.text ?? '',
					transcript: args.result.text ?? '',
					// Guardrails records current coder-task scope on the architect
					// parent session, not the returning reviewer child session.
					sessionID: args.record.parentSessionId,
					taskId,
					reviewerCallID: args.record.callID,
					consumeHandoff: true,
				},
				args.reviewerReceiptOptions,
			);
		}

		if (
			args.record.normalizedAgent === 'reviewer' ||
			args.record.normalizedAgent === 'test_engineer'
		) {
			applyStageBStateCompletion(
				taskId,
				args.record.normalizedAgent,
				args.record.parentSessionId,
				isTestEngineerDurablyExempt(existingEvidence),
				args.directory,
				args.record.callID,
				args.record.subagentSessionId,
				args.record.workflowGeneration,
				preparedRoute,
			);
		}

		return { ok: true, consumed: true };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logger.warn(`[background-stage-b] ingestion failed: ${message}`);
		return {
			ok: false,
			consumed: false,
			reason: `stage-b ingestion failed: ${message}`,
		};
	}
}

function candidateSessions(parentSessionId: string): AgentSessionState[] {
	const parent = swarmState.agentSessions.get(parentSessionId);
	return parent ? [parent] : [];
}

function routeDispatchKey(entry: ReviewRouteEvidence): string | null {
	if (
		!entry.callId ||
		!entry.childSessionId ||
		typeof entry.generation !== 'number'
	) {
		return null;
	}
	return [
		entry.role,
		entry.sessionId ?? '',
		entry.taskId ?? '',
		entry.callId,
		entry.childSessionId,
		String(entry.generation),
	].join('\u0000');
}

function resolveBackgroundStageBRoute(input: {
	directory: string;
	taskId: string;
	parentSessionId: string;
	role: StageBStateRole;
	callId: string;
	childSessionId: string;
	generation: number;
	session: AgentSessionState;
}): {
	route: ReturnType<typeof readReviewRouteReceiptSync>;
	binding?: ReviewRouteEvidence;
	prospective: ReviewRouteEvidence[];
	legacyUnrouted: boolean;
	/**
	 * Set when a later parent session has claimed this task's route and bound
	 * route evidence on the chain (stageBRouteSupersessionReason). Callers
	 * enforcing receipts must reject the completion instead of recording it.
	 */
	supersededReason?: string;
} {
	const route = readReviewRouteReceiptSync({
		projectRoot: input.directory,
		sessionId: input.parentSessionId,
		taskId: input.taskId,
	});
	const liveEvidence = getSettledStageBRouteEvidence(
		input.session,
		input.taskId,
	);
	let durableEvidence: ReviewRouteEvidence[] = [];
	let chainReceipts: TaskGateRequirementsReceipt[] | null = null;
	try {
		chainReceipts = readTaskGateRequirementsReceiptsSync(
			input.directory,
			input.taskId,
		);
		// Session-scope the durable view: the task-scoped requirements chain
		// accumulates stage_b_completed bindings from every parent session
		// that ever dispatched this task, but this completion is authorized
		// only by THIS session's route receipt. Foreign-session rows are
		// audit history for their own route — never evidence here (unfiltered
		// they trip ROUTE_RECEIPT_SESSION_MISMATCH fail-fast on the admission
		// below and terminally drop every later generation's verdicts).
		durableEvidence = sessionRouteEvidenceFromTaskGateRequirements(
			chainReceipts,
			input.parentSessionId,
		);
	} catch {
		// The durable evidence read will fail closed in the route predicate below.
	}
	// The session filter above also hides a NEWER head's rows from this
	// session; the supersession fence restores the stale-head rejection the
	// unfiltered view used to provide by accident. An unreadable chain skips
	// the fence: the durable append re-reads the same chain and fails there.
	const supersededReason =
		(chainReceipts &&
			stageBRouteSupersessionReason({
				directory: input.directory,
				sessionId: input.parentSessionId,
				taskId: input.taskId,
				receipts: chainReceipts,
				route,
			})) ||
		undefined;
	const evidence = mergeStageBRouteEvidence(liveEvidence, durableEvidence);
	const legacyUnrouted =
		route === null &&
		!isStageBRouteRequired(input.session, input.taskId) &&
		(() => {
			try {
				const receipts = readTaskGateRequirementsReceiptsSync(
					input.directory,
					input.taskId,
				);
				return (
					receipts.length > 0 &&
					receipts.every((receipt) => !receipt.routeBinding)
				);
			} catch {
				return false;
			}
		})();
	let binding: ReviewRouteEvidence | undefined;
	let prospective = evidence;
	if (route?.kind === 'review_route_receipt') {
		const identities =
			input.role === 'reviewer'
				? route.identities.reviewers
				: route.identities.testEngineers;
		const slots =
			input.role === 'reviewer'
				? (route.slots?.reviewers ?? identities)
				: (route.slots?.testEngineers ?? identities);
		const dispatchKey = [
			input.role,
			input.parentSessionId,
			input.taskId,
			input.callId,
			input.childSessionId,
			String(input.generation),
		].join('\u0000');
		const retry = evidence.find(
			(entry) =>
				entry.role === input.role && routeDispatchKey(entry) === dispatchKey,
		);
		const usedSlots = new Set(
			evidence
				.filter(
					(entry) =>
						entry.role === input.role && entry !== retry && entry.slotId,
				)
				.map((entry) => entry.slotId as string),
		);
		let slotIndex = retry
			? slots.indexOf(retry.slotId ?? '')
			: slots.findIndex((slot) => !usedSlots.has(slot));
		// Stage-B re-dispatch slot reclamation (the reviewer_run wedge class):
		// when every slot of this role is already occupied by a DIFFERENT
		// dispatch, the prior attempt is an obsolete review of the same gate
		// cycle — either its settlement never advanced the workflow (the
		// pre-exemption wedge: all proof recorded, state pinned at
		// reviewer_run) or the generation rotated past it (rework). The
		// sanctioned unwedging path is to re-dispatch the Stage-B agent, so the
		// fresh dispatch must be able to re-earn the identity: it REPLACES the
		// obsolete binding instead of finding the slot occupied forever. The
		// replacement preserves the exact identity count (no extra identity is
		// invented) and tightens the binding to the dispatch actually being
		// verified; the durable requirements chain keeps both rows for audit
		// and collapses them per identity on read.
		let superseded: ReviewRouteEvidence | undefined;
		if (!retry && slotIndex < 0) {
			for (const entry of evidence) {
				if (entry.role !== input.role || entry === retry || !entry.slotId) {
					continue;
				}
				if (!identities.includes(entry.identity)) continue;
				const candidateIndex = slots.indexOf(entry.slotId);
				if (candidateIndex >= 0 && candidateIndex < identities.length) {
					superseded = entry;
					slotIndex = candidateIndex;
					break;
				}
			}
		}
		if (slotIndex >= 0 && slotIndex < identities.length) {
			const slotId = slots[slotIndex];
			const identity = identities[slotIndex];
			binding = {
				role: input.role,
				identity,
				sessionId: input.parentSessionId,
				taskId: input.taskId,
				slotId,
				callId: input.callId,
				childSessionId: input.childSessionId,
				generation: input.generation,
			};
			prospective = retry
				? evidence.map((entry) => (entry === retry ? binding! : entry))
				: superseded
					? evidence.map((entry) => (entry === superseded ? binding! : entry))
					: [...evidence, binding];
		}
	}
	return { route, binding, prospective, legacyUnrouted, supersededReason };
}

/**
 * Issue #4229 (PC-13): the settlement loop advances the live task state
 * through this indirection so unit tests can force an advance failure with
 * `spyOn(_internals, 'advanceTaskState')` (restored by `mock.restore()`)
 * instead of `mock.module`. Production behaviour is identical. Call sites must
 * use `_internals.advanceTaskState(...)` and never destructure it, so a spy
 * installed after module load is observed.
 */
export const _internals = {
	advanceTaskState,
	/**
	 * Issue #4202 AC4 (PC-22): runs between the unlocked admission read of a
	 * background coder completion and its locked settlement transition. A
	 * no-op in production; tests spy on it to land a concurrent coder
	 * dispatch inside that window. Call as
	 * `_internals.beforeCoderSettlementTransition(...)`, never destructured.
	 */
	beforeCoderSettlementTransition: async (_taskId: string): Promise<void> => {},
};

/**
 * Issue #4229 AC4: one user-visible advisory for a refused or failed Stage-B
 * settlement advance, on top of the existing logger.warn. The dedupe key is
 * built HERE and only here, and the message always starts with it verbatim
 * (pushAdvisory dedupes on key presence in a queued message):
 *  - `[stageb-settlement-refused:<reason>:<taskId>]` for every reason except
 *    ROUTE_RECEIPT_INCOMPLETE;
 *  - `[stageb-settlement-refused:ROUTE_RECEIPT_INCOMPLETE:<taskId>:<sorted
 *    unbound slot ids joined by ':'>]` for that reason, so a later stranding
 *    with a different slot set inside the same undrained window still
 *    surfaces (queues clear every architect turn).
 * Reasons: the completion decision's ROUTE_RECEIPT_* code, ROUTE_INVALIDATED,
 * ROUTE_SUPERSEDED, ROUTE_EVIDENCE_CAPACITY and ADVANCE_FAILED.
 */
function noteStageBSettlementRefusal(
	session: AgentSessionState,
	taskId: string,
	agent: StageBStateRole,
	reason: string,
	detail: string,
	unboundSlotIds: readonly string[] = [],
): void {
	// #4229 review F-002: detail (err.message, supersededReason, callId) and slot
	// ids are error/host-sourced; strip control characters before BOTH the body
	// and the dedupe key are built (same policy as the foreground twin).
	detail = sanitizeDenialText(detail);
	taskId = sanitizeDenialText(taskId);
	const sortedSlotIds = unboundSlotIds.map(sanitizeDenialText).sort();
	const dedupeKey =
		reason === 'ROUTE_RECEIPT_INCOMPLETE'
			? `[stageb-settlement-refused:ROUTE_RECEIPT_INCOMPLETE:${taskId}:${sortedSlotIds.join(':')}]`
			: `[stageb-settlement-refused:${reason}:${taskId}]`;
	let body: string;
	if (reason === 'ROUTE_RECEIPT_INCOMPLETE') {
		// PC-3 / PC-14: the background loop cannot see whether a sibling
		// dispatch is still in flight, so the text is conditional and
		// non-imperative: wait first, dispatch only if nothing is running.
		body = `Stage-B ${agent} verdict for task ${taskId} is recorded, but route slot(s) ${sortedSlotIds.join(', ')} have no settled evidence, so the task stays at reviewer_run. If a dispatch for those slot(s) is still running, wait for it; a completed dispatch advances the task. If none is running, dispatch the named slot(s).`;
	} else if (reason === 'ADVANCE_FAILED') {
		body = `Stage-B ${agent} settlement for task ${taskId} could not advance the task (${reason}): ${detail}. Next action: check the task's workflow state with update_task_status; re-dispatch Stage B for this task if it stays parked.`;
	} else {
		const nextAction =
			reason === 'ROUTE_SUPERSEDED'
				? 'continue this task from the parent session that now owns its route; this session cannot advance it'
				: reason === 'ROUTE_INVALIDATED' || reason === 'ROUTE_EVIDENCE_CAPACITY'
					? 're-dispatch Stage B for this task'
					: 're-dispatch Stage B or repair the route receipt';
		body = `Stage-B ${agent} settlement for task ${taskId} was refused (${reason}): ${detail}. Next action: ${nextAction}.`;
	}
	pushAdvisory(session, `${dedupeKey} ${body}`, { dedupeKey });
}

/**
 * Durable task evidence for the advancement barrier. Read-only and
 * synchronous; an unreadable or malformed file is `null` (no durable
 * fallback, no stranded advisory) and never throws out of the loop.
 */
function readDurableStageBEvidence(
	directory: string,
	taskId: string,
): TaskEvidence | null {
	try {
		return readTaskEvidenceRaw(directory, taskId);
	} catch (err) {
		logger.warn(
			`[background-stage-b] durable evidence unreadable for ${taskId}; no durable barrier fallback: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

/**
 * Issue #4229 AC4 (PC-3, slot level): the route slots a stranded settlement is
 * waiting for, or null when the incomplete-route refusal is a normal partial
 * settlement. A task is stranded when the route decision is
 * ROUTE_RECEIPT_INCOMPLETE while every required gate is already durable at a
 * Stage-B state; the unbound slots are the receipt's reviewer and
 * test-engineer identities (test engineers dropped when the task is exempt)
 * minus the identities bound in the barrier's own route evidence.
 */
function strandedUnboundRouteSlots(input: {
	route: ReturnType<typeof readReviewRouteReceiptSync>;
	decisionReason: string | undefined;
	boundEvidence: readonly ReviewRouteEvidence[];
	durable: TaskEvidence | null;
	testEngineerExempt: boolean;
}): string[] | null {
	if (input.decisionReason !== 'ROUTE_RECEIPT_INCOMPLETE') return null;
	if (input.route?.kind !== 'review_route_receipt') return null;
	const durable = input.durable;
	const durableState = durable?.workflow?.state;
	if (
		!durable ||
		(durableState !== 'pre_check_passed' && durableState !== 'reviewer_run')
	) {
		return null;
	}
	const requiredGates = Array.isArray(durable.required_gates)
		? durable.required_gates
		: [];
	if (
		requiredGates.length === 0 ||
		requiredGates.some((gate) => durable.gates?.[gate] == null)
	) {
		return null;
	}
	const bound = new Set(
		input.boundEvidence.map((entry) => entry.identity.trim()),
	);
	const unbound = [
		...input.route.identities.reviewers,
		...(input.testEngineerExempt ? [] : input.route.identities.testEngineers),
	].filter((identity) => !bound.has(identity.trim()));
	return unbound.length > 0 ? unbound : null;
}

function applyStageBStateCompletion(
	taskId: string,
	agent: StageBStateRole,
	parentSessionId: string,
	testEngineerExempt: boolean,
	directory: string,
	callId: string,
	childSessionId: string,
	generation: number | undefined,
	preparedRoute?: ReturnType<typeof resolveBackgroundStageBRoute>,
): void {
	for (const session of candidateSessions(parentSessionId)) {
		const resolvedRoute =
			preparedRoute ??
			resolveBackgroundStageBRoute({
				directory,
				taskId,
				parentSessionId,
				role: agent,
				callId,
				childSessionId,
				generation: generation ?? -1,
				session,
			});
		const {
			binding,
			prospective: routeEvidence,
			legacyUnrouted,
		} = resolvedRoute;
		const routeEnabled = isReviewRouteEnforcementEnabled(directory);
		// #3509 consult site D (completion recording + advancement): keyed by
		// this function's `callId` PARAMETER (the dispatch being completed, not
		// args.record.callID — direct recovery callers reach this function
		// without an ingestion record). BLOCK-only: never retires the marker.
		if (
			routeEnabled &&
			isRouteBlockedForSettlement(directory, callId, parentSessionId, taskId)
		) {
			logger.warn(
				`[background-stage-b] route receipt invalidated before completion recording for ${taskId} (call ${callId})`,
			);
			noteStageBSettlementRefusal(
				session,
				taskId,
				agent,
				'ROUTE_INVALIDATED',
				`the route receipt was invalidated before completion recording (call ${callId})`,
			);
			continue;
		}
		if (routeEnabled && resolvedRoute.supersededReason) {
			logger.warn(
				`[background-stage-b] route receipt superseded before completion recording for ${taskId}: ${resolvedRoute.supersededReason}`,
			);
			noteStageBSettlementRefusal(
				session,
				taskId,
				agent,
				'ROUTE_SUPERSEDED',
				resolvedRoute.supersededReason,
			);
			continue;
		}
		// First authorize and record this exact completion. A valid partial route
		// must be durable even while sibling slots are still outstanding; only the
		// advancement decision below requires the complete route.
		const completionDecision = enforcePersistedReviewRouteReceipt({
			projectRoot: directory,
			sessionId: parentSessionId,
			taskId,
			receipts: routeEvidence,
			enforcementEnabled: routeEnabled,
			legacyUnrouted,
			requireEvidenceBindings: true,
			requireCompleteEvidence: false,
			expectedDispatch: binding
				? {
						role: binding.role,
						identity: binding.identity,
						callId: binding.callId,
						childSessionId: binding.childSessionId,
						generation: binding.generation,
					}
				: undefined,
		});
		if (!completionDecision.canAdvance) {
			logger.warn(
				`[background-stage-b] route receipt blocked ${taskId}: ${completionDecision.reason ?? 'unknown reason'}`,
			);
			noteStageBSettlementRefusal(
				session,
				taskId,
				agent,
				/^ROUTE_RECEIPT_[A-Z_]+/.exec(completionDecision.reason ?? '')?.[0] ??
					'ROUTE_RECEIPT_BLOCKED',
				`route receipt blocked: ${completionDecision.reason ?? 'unknown reason'}`,
			);
			continue;
		}
		if (binding && preparedRoute !== undefined) {
			// PR 3919 closeout fence (stale re-record): through the prepared
			// (post-await) path this binding was installed and settled BEFORE
			// collectReviewerReceiptFromTranscript awaited. A NEWER settlement
			// of the same gate cycle can replace the slot's live binding during
			// that await; re-recording the captured binding would then clobber
			// that settlement with a stale write. The newer settlement owns the
			// slot — skip only this re-record (this dispatch's durable evidence
			// is already published, and the advancement decision below reads the
			// LIVE array). Direct recovery callers (no preparedRoute) resolve the
			// binding synchronously against the current live state, so the
			// fence never applies to them.
			const liveEntry = getStageBRouteEvidence(session, taskId).find(
				(entry) =>
					entry.role === binding.role && entry.identity === binding.identity,
			);
			const newerSettlementOwnsSlot =
				liveEntry !== undefined &&
				typeof liveEntry.callId === 'string' &&
				liveEntry.callId.length > 0 &&
				typeof liveEntry.childSessionId === 'string' &&
				liveEntry.childSessionId.length > 0 &&
				typeof liveEntry.generation === 'number' &&
				(liveEntry.callId !== binding.callId ||
					liveEntry.childSessionId !== binding.childSessionId ||
					liveEntry.generation !== binding.generation);
			if (newerSettlementOwnsSlot) {
				logger.warn(
					`[background-stage-b] skipped stale route-evidence re-record for ${taskId}: a newer settlement owns the slot (live call ${liveEntry.callId} vs completed call ${binding.callId ?? 'unknown'})`,
				);
			} else if (!recordStageBRouteEvidence(session, taskId, binding)) {
				logger.warn(
					`[background-stage-b] route receipt blocked before Stage-B evidence publication for ${taskId}: bounded route evidence capacity exceeded`,
				);
				noteStageBSettlementRefusal(
					session,
					taskId,
					agent,
					'ROUTE_EVIDENCE_CAPACITY',
					'bounded route evidence capacity exceeded, so the verdict was not bound to its route slot',
				);
				continue;
			}
		} else if (
			binding &&
			!recordStageBRouteEvidence(session, taskId, binding)
		) {
			logger.warn(
				`[background-stage-b] route receipt blocked before Stage-B evidence publication for ${taskId}: bounded route evidence capacity exceeded`,
			);
			noteStageBSettlementRefusal(
				session,
				taskId,
				agent,
				'ROUTE_EVIDENCE_CAPACITY',
				'bounded route evidence capacity exceeded, so the verdict was not bound to its route slot',
			);
			continue;
		}
		recordStageBCompletion(session, taskId, agent);
		const state = getTaskState(session, taskId);
		if (state === 'tests_run' || state === 'complete') continue;
		// #3509 consult site D2 (advancement barrier): re-consult before the
		// tests_run advancement — the completion consult above consumed a
		// per-task key, but the whole-call fault marker (the common routing
		// fault shape) is only removed by retirement and must gate advancement
		// too.
		if (
			routeEnabled &&
			isRouteBlockedForSettlement(directory, callId, parentSessionId, taskId)
		) {
			logger.warn(
				`[background-stage-b] route receipt invalidated before advancement for ${taskId} (call ${callId})`,
			);
			noteStageBSettlementRefusal(
				session,
				taskId,
				agent,
				'ROUTE_INVALIDATED',
				`the route receipt was invalidated before advancement (call ${callId})`,
			);
			continue;
		}
		// Shared with the completion guard's route-allocation diagnosis
		// (update-task-status.ts) so both read the same bound slots.
		const advancementEvidence = resolveStageBBarrierRouteEvidence(
			directory,
			session,
			taskId,
			parentSessionId,
		);
		const advancementDecision = enforcePersistedReviewRouteReceipt({
			projectRoot: directory,
			sessionId: parentSessionId,
			taskId,
			receipts: advancementEvidence,
			enforcementEnabled: routeEnabled,
			legacyUnrouted,
			requireEvidenceBindings: true,
			requireCompleteEvidence: true,
			// Exempt wedge (see the persistence-site comment): the completeness
			// barrier must not demand test-engineer evidence the sanctioned
			// exemption says will never exist.
			testEngineerExempt,
		});
		const routeComplete = advancementDecision.canAdvance;
		// Issue #4229: the durable twin of the volatile completion projection.
		// On the prepared (ingest) path the durable stage_b_completed write is
		// awaited before this function runs, so this read sees it; a direct
		// recovery caller reads whatever is durable now.
		const durableEvidence = readDurableStageBEvidence(directory, taskId);

		if (
			isStageBBarrierSatisfied({
				session,
				taskId,
				routeComplete,
				agent,
				testEngineerExempt,
				// Only schema-marked workflow metadata reaches here: parseTaskEvidence
				// rejects a workflow without TASK_WORKFLOW_SCHEMA_MARKER, so an
				// unmarked record reads as null (no durable fallback).
				durableWorkflow: durableEvidence?.workflow ?? null,
				// -1 and undefined are the unbound generation (a direct caller
				// with no launch generation): the durable fallback fails closed.
				expectedGeneration:
					typeof generation === 'number' && generation >= 0
						? generation
						: undefined,
			})
		) {
			let target: 'reviewer_run' | 'tests_run' = 'reviewer_run';
			try {
				if (state === 'coder_delegated' || state === 'pre_check_passed') {
					target = 'reviewer_run';
					_internals.advanceTaskState(session, taskId, 'reviewer_run', {
						telemetrySessionId: parentSessionId,
					});
				}
				if (getTaskState(session, taskId) === 'reviewer_run') {
					target = 'tests_run';
					_internals.advanceTaskState(session, taskId, 'tests_run', {
						telemetrySessionId: parentSessionId,
					});
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				logger.warn(
					`[background-stage-b] could not advance ${taskId} after ${agent}: ${message}`,
				);
				noteStageBSettlementRefusal(
					session,
					taskId,
					agent,
					'ADVANCE_FAILED',
					`advance to ${target} failed: ${message}`,
				);
			}
			continue;
		}

		if (!routeComplete) {
			const unboundSlotIds = strandedUnboundRouteSlots({
				route: resolvedRoute.route,
				decisionReason: advancementDecision.reason,
				boundEvidence: advancementEvidence,
				durable: durableEvidence,
				testEngineerExempt,
			});
			if (unboundSlotIds) {
				noteStageBSettlementRefusal(
					session,
					taskId,
					agent,
					'ROUTE_RECEIPT_INCOMPLETE',
					'',
					unboundSlotIds,
				);
			}
		}

		if (
			agent === 'reviewer' &&
			(state === 'coder_delegated' || state === 'pre_check_passed')
		) {
			try {
				_internals.advanceTaskState(session, taskId, 'reviewer_run', {
					telemetrySessionId: parentSessionId,
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				logger.warn(
					`[background-stage-b] could not advance ${taskId} to reviewer_run: ${message}`,
				);
				noteStageBSettlementRefusal(
					session,
					taskId,
					agent,
					'ADVANCE_FAILED',
					`advance to reviewer_run failed: ${message}`,
				);
			}
		} else if (
			routeComplete &&
			agent === 'test_engineer' &&
			state === 'reviewer_run'
		) {
			try {
				_internals.advanceTaskState(session, taskId, 'tests_run', {
					telemetrySessionId: parentSessionId,
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				logger.warn(
					`[background-stage-b] could not advance ${taskId} to tests_run: ${message}`,
				);
				noteStageBSettlementRefusal(
					session,
					taskId,
					agent,
					'ADVANCE_FAILED',
					`advance to tests_run failed: ${message}`,
				);
			}
		}
	}
}

/**
 * Focused regression seams for route allocation and state publication. These
 * keep the adversarial tests on the real resolver/authorizer without exposing
 * either helper as a runtime tool API.
 */
export const _test_exports = {
	resolveBackgroundStageBRoute,
	applyStageBStateCompletion,
	strandedUnboundRouteSlots,
};
