import * as child_process from 'node:child_process';
import {
	isIngestionCommitGivenUp,
	isIngestionRedriveExhausted,
	readDelegationsDetailedForDecisions,
} from '../background/pending-delegations.js';
import {
	committedFilesBetweenAsync,
	isSwarmRuntimePath,
	resolveCurrentGitHeadAsync,
} from '../background/workspace-snapshot.js';
import { stripKnownSwarmPrefix } from '../config/schema.js';
import {
	isPathWithinDeclaredScope,
	sanitizeDiagnosticText,
} from '../scope/path-identity.js';
import {
	canonicalWorkspaceIdentity,
	getScopeBindingForParentDispatch,
	type ScopeBinding,
} from '../scope/scope-binding.js';
import {
	attachReviewerScopeGenerationDispatchSnapshot,
	claimReviewerScopeGeneration,
	discardReviewerScopeGenerationClaim,
	discardReviewerScopeGenerationForCoderCall,
	ensureAgentSession,
	getReviewerScopeGenerationForCoderCall,
	isReviewerScopeGenerationCurrent,
	MAX_REVIEWER_SCOPE_GENERATION_FILES,
	markReviewerScopeGenerationMergebackPending,
	markReviewerScopeGenerationNoChange,
	markReviewerScopeGenerationReady,
	peekReadyReviewerScopeGeneration,
	peekReviewerScopeGenerationByStatus,
	type ReviewerScopeGeneration,
	recordReviewerScopeGenerationCaptureFailure,
	recordReviewerScopeGenerationFile,
	recordReviewerScopeGenerationFileFingerprint,
	resolveSessionWorkspaceDirectory,
	startReviewerScopeGeneration,
} from '../state.js';
import { pushAdvisory } from '../utils/advisory-queue.js';
import { agentChildEnvOverrides } from '../utils/agent-shell-marker.js';
import { mergeEnvForChild } from '../utils/bun-compat.js';
import { resolveGitExecutable } from '../utils/git-executable.js';
import {
	abortStandardWorktreeDispatch,
	standardWorktreeByCallID,
} from './delegation-gate/worktree-isolation.js';
import { isTaskToolId } from './normalize-tool-name.js';
import { computeScopeFingerprint } from './review-receipt.js';
import {
	buildReviewerTaskScope,
	classifyWorkspaceGitHealth,
	REVIEWER_TASK_SCOPE_DESCRIPTION,
	REVIEWER_TASK_SCOPE_HEADER,
	type ReviewerTaskScope,
	resolveReviewerScopeTaskId,
} from './review-receipt-scope.js';
import {
	captureReviewerScopeFileFingerprint,
	REVIEWER_SCOPE_CAPTURE_ATTEMPTS,
	REVIEWER_SCOPE_CAPTURE_BATCH_DEADLINE_MS,
	reviewerScopeCaptureToFingerprint,
	reviewerScopeFileFingerprintsEqual,
} from './reviewer-scope-file-fingerprint.js';
import { parseDelegationArgs } from './skill-propagation-gate.js';
import { classifyTaskResult } from './task-result-classifier.js';

export type ReviewerScopeLifecycleTransition =
	| 'coder_started'
	| 'coder_ready'
	| 'coder_no_change'
	| 'reviewer_claimed';

/** Test-only dependency-injection seam for the no-change status probe. */
export const _internals: {
	spawn: typeof child_process.spawn;
	backoffMs?: number;
	/** Test-only deadline override for the bounded retry loop (ms). */
	retryDeadlineMs?: number;
	/**
	 * Issue #2236 hardening (F1/F4/F5) — resolves the absolute git executable
	 * path instead of spawning the bare `'git'` name, which resolves against
	 * the PATH inside the child's env and can pick up an unintended binary.
	 * Exposed for test injection following the convention in
	 * `src/hooks/review-receipt-scope.ts`.
	 */
	resolveGitExecutable: typeof resolveGitExecutable;
} = {
	spawn: child_process.spawn,
	resolveGitExecutable,
};

const NOCHANGE_STATUS_TIMEOUT_MS = 10_000;
/** Byte cap for small bounded git text probes (rev-parse and friends). */
const NOCHANGE_TEXT_BYTES = 4 * 1024;
/**
 * Byte cap for the porcelain status probe. Per-file enumeration
 * (`--untracked-files=all`) expands untracked directories into one record per
 * file, so an ordinary dirty workspace easily produces tens of KiB — this
 * keeps the historical 256 KiB status bound rather than the tiny rev-parse
 * one (PR #3668 Stage B: a shared 4 KiB cap degraded the flat committed case
 * into a false DEGRADED on ~400-entry workspaces).
 */
const NOCHANGE_STATUS_BYTES = 256 * 1024;
const MANIFEST_PROMPT_BYTES = 8 * 1024;

function lifecycleTarget(args: unknown): string {
	const delegation = parseDelegationArgs(args);
	return delegation
		? stripKnownSwarmPrefix(delegation.targetAgent).toLowerCase()
		: '';
}

function isTaskTool(tool: unknown): boolean {
	return typeof tool === 'string' && isTaskToolId(tool);
}

type FreshnessOutcome =
	| { current: true }
	| { current: false; reason: 'genuine_drift' }
	| {
			current: false;
			reason: 'capture_failed';
			failure: { file: string; code: string; retryable: boolean };
	  };

function generationFingerprintsAreCurrent(
	generation: ReviewerScopeGeneration,
	options: { deadlineAt?: number } = {},
): FreshnessOutcome {
	const modifiedFiles = generation.modifiedFiles;
	const fingerprints = generation.modifiedFileFingerprints;
	if (
		modifiedFiles.length === 0 ||
		modifiedFiles.length !== fingerprints.length ||
		new Set(modifiedFiles).size !== modifiedFiles.length ||
		new Set(fingerprints.map((entry) => entry.file)).size !==
			fingerprints.length
	) {
		return { current: false, reason: 'genuine_drift' };
	}
	for (const file of modifiedFiles) {
		const stored = fingerprints.filter((entry) => entry.file === file);
		if (stored.length !== 1) return { current: false, reason: 'genuine_drift' };
		const current = captureReviewerScopeFileFingerprint(
			generation.captureDirectory,
			file,
			{ deadlineAt: options.deadlineAt },
		);
		if (current.kind === 'capture_failed') {
			return {
				current: false,
				reason: 'capture_failed',
				failure: {
					file: current.file,
					code: current.code,
					retryable: current.retryable,
				},
			};
		}
		const currentFingerprint = reviewerScopeCaptureToFingerprint(current);
		if (
			!currentFingerprint ||
			!reviewerScopeFileFingerprintsEqual(stored[0], currentFingerprint)
		) {
			return { current: false, reason: 'genuine_drift' };
		}
	}
	return { current: true };
}

function scopeMatchesGenerationFingerprints(
	scope: ReviewerTaskScope,
	generation: ReviewerScopeGeneration,
): boolean {
	const lines = scope.content.split('\n');
	if (lines[0] !== REVIEWER_TASK_SCOPE_HEADER) return false;
	const records = new Map<string, Record<string, unknown>>();
	for (const line of lines.slice(1)) {
		if (!line) continue;
		try {
			const parsed = JSON.parse(line) as Record<string, unknown>;
			if (typeof parsed.path === 'string') records.set(parsed.path, parsed);
		} catch {
			return false;
		}
	}
	if (
		records.size !== generation.modifiedFileFingerprints.length ||
		scope.files.length !== generation.modifiedFiles.length
	) {
		return false;
	}
	return generation.modifiedFileFingerprints.every((fingerprint) => {
		const record = records.get(fingerprint.file);
		if (!record) return false;
		return fingerprint.kind === 'deleted'
			? record.state === 'deleted'
			: record.state === 'file' &&
					record.bytes === fingerprint.size &&
					record.sha256 === fingerprint.hash;
	});
}

/** Resolve the canonical capture root from the activated binding — never ambient for lanes. */
function resolveReviewerCaptureDirectory(input: {
	binding: ScopeBinding;
	callID: string;
	ambient: string;
}):
	| { ok: true; directory: string; identity: string }
	| { ok: false; detail: string } {
	const sessionRoot =
		resolveSessionWorkspaceDirectory(input.binding.childSessionId ?? '', '') ||
		input.ambient;
	const directory =
		input.binding.source === 'worktree_derived'
			? (standardWorktreeByCallID.get(input.callID)?.handle.worktreePath ??
				sessionRoot)
			: sessionRoot;
	if (!directory.trim()) {
		return { ok: false, detail: 'workspace root unavailable' };
	}
	const identity = canonicalWorkspaceIdentity(directory);
	if (!identity) {
		return { ok: false, detail: `workspace root ${directory} not resolvable` };
	}
	if (identity !== input.binding.workspaceIdentity) {
		return {
			ok: false,
			detail: `resolved workspace ${identity} does not match activated binding identity ${input.binding.workspaceIdentity}`,
		};
	}
	return { ok: true, directory, identity };
}

function missingFingerprintCount(generation: ReviewerScopeGeneration): number {
	const captured = new Set(
		generation.modifiedFileFingerprints.map(({ file }) => file),
	);
	return generation.modifiedFiles.filter((file) => !captured.has(file)).length;
}

function describeUnpublishedReviewerHandoff(
	directory: string,
	parentSessionID: string,
	collecting: ReviewerScopeGeneration,
): Error {
	const { taskId } = collecting;
	const read = collecting.background
		? readDelegationsDetailedForDecisions(directory)
		: null;
	const matches =
		read?.status === 'ok'
			? read.records.filter(
					(record) =>
						record.normalizedAgent === 'coder' &&
						record.parentSessionId === parentSessionID &&
						record.callID === collecting.coderCallID &&
						(record.evidenceTaskId ?? record.planTaskId) === taskId,
				)
			: [];
	const record = matches.length === 1 ? matches[0] : undefined;
	const abandoned =
		record &&
		(isIngestionCommitGivenUp(record) || isIngestionRedriveExhausted(record));
	const recovery = record?.worktree
		? 're-dispatch the coder if its result is still needed'
		: 'commit or safely set aside uncommitted edits to establish a clean baseline for shared-root work, then re-dispatch the coder';
	if (record && (record.status === 'ingestion_error' || abandoned)) {
		const reason = record.ingestion?.lastReason;
		return typedReviewerScopeError(
			'REVIEWER_HANDOFF_REJECTED',
			`task ${taskId} generation ${collecting.generation}: handoff ${abandoned ? 'abandoned' : 'rejected'}${reason ? ` (${sanitizeDiagnosticText(reason, 180)})` : ''} (retryable=${!abandoned}, responsible: architect). ACTION[architect]: ${abandoned ? '' : 'if ingestion cannot recover, '}${recovery}`,
		);
	}
	const action = record
		? 'inspect the background completion record for the handoff result'
		: `inspect the coder completion and scope publication result. If the handoff failed, ${recovery}`;
	return typedReviewerScopeError(
		'REVIEWER_HANDOFF_PENDING',
		`task ${taskId} generation ${collecting.generation}: fingerprints are stored and the reviewer handoff has yet to be published (retryable=true, responsible: architect). ACTION[architect]: ${action}`,
	);
}

/** A diagnostic for an existing Stage A refusal. Never admits a dispatch. */
export function describeCollectingReviewerHandoff(
	directory: string,
	parentSessionID: string,
	taskId: string,
): string | undefined {
	const collecting = peekReviewerScopeGenerationByStatus({
		parentSessionID,
		taskId,
		status: 'collecting',
	});
	if (
		!collecting?.background ||
		collecting.modifiedFiles.length === 0 ||
		collecting.captureFailures.length > 0 ||
		missingFingerprintCount(collecting) > 0
	)
		return undefined;
	return describeUnpublishedReviewerHandoff(
		directory,
		parentSessionID,
		collecting,
	).message;
}

function typedReviewerScopeError(code: string, detail: string): Error {
	return new Error(`${code}: ${detail}`);
}

function freshnessDenial(
	outcome: FreshnessOutcome,
	generation: ReviewerScopeGeneration,
	attempt: number,
): Error {
	if (outcome.current === false && outcome.reason === 'capture_failed') {
		const { failure } = outcome;
		return typedReviewerScopeError(
			failure.retryable
				? 'REVIEWER_CAPTURE_RETRY_EXHAUSTED'
				: 'REVIEWER_CAPTURE_FAILED',
			`task ${generation.taskId} generation ${generation.generation}: file ${failure.file} capture failed (${failure.code}, retryable=${failure.retryable}, attempts=${attempt}/${REVIEWER_SCOPE_CAPTURE_ATTEMPTS}, responsible: architect). ACTION[architect]: ${
				failure.retryable
					? 're-dispatch the reviewer to retry capture, or route explicit manual review'
					: `resolve the ${failure.code} condition for the file, then re-dispatch the reviewer or route explicit manual review`
			}`,
		);
	}
	return typedReviewerScopeError(
		'REVIEWER_SCOPE_STALE',
		`task ${generation.taskId} generation ${generation.generation}: coder post-write fingerprints changed before reviewer dispatch (retryable=false, responsible: architect)`,
	);
}

function sleepBounded(ms: number): Promise<void> {
	// Deliberately a normal (ref'd) timer: an unref'd timer can leave the
	// resolve callback unscheduled when nothing else holds the event loop,
	// hanging the bounded retry. Bounded attempts + deadline cap total time.
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * #3680: the two zero-routed attribution legs classify workspace git health
 * synchronously on the hook path. Called without a deadline, that probe's
 * worst case is ~17s (2s availability + three 5s HEAD-classification
 * children) against a 10s hook-path batch budget — the probe could outlive
 * the very batch deadline the surrounding lifecycle honours (FB-010; source
 * read of review-receipt-scope.ts:498-560). Derive the bound from the batch
 * deadline already used for the hook path's own git work above.
 */
function reviewerScopeGitHealthDeadline(): number {
	return Date.now() + REVIEWER_SCOPE_CAPTURE_BATCH_DEADLINE_MS;
}

/**
 * #3680: per-code architect remedy for a PERMANENT git-environment denial.
 * docs/configuration.md:654 promises a specific command for
 * `git_dubious_ownership` (`git config --global --add safe.directory <path>`),
 * but both terminal denial sites previously emitted one cause-independent
 * sentence — "resolve git availability for this workspace (initialize a
 * repository, repair a corrupt ref, or exclude it from reviewer gating)" —
 * that named none of the four causes and never mentioned safe.directory, so
 * the documented remedy was unreachable from the runtime message (FB-008).
 * Single source for both sites so the text and the docs cannot drift apart
 * again; every arm keeps the "or exclude from reviewer gating" escape that
 * the original sentence offered.
 */
function permanentGitEnvironmentRemedy(
	code:
		| 'head_timeout'
		| 'no_git_workspace'
		| 'git_unavailable'
		| 'git_dubious_ownership'
		| 'git_unhealthy',
): string {
	switch (code) {
		case 'no_git_workspace':
			return 'initialize a git repository at this workspace root (`git init`), or exclude the workspace from reviewer gating';
		case 'git_unavailable':
			return 'make the git executable resolvable (install git, or repair PATH), or exclude the workspace from reviewer gating';
		case 'git_dubious_ownership':
			return 'add this workspace to git’s safe-directory set (`git config --global --add safe.directory <path>`), or exclude the workspace from reviewer gating';
		case 'git_unhealthy':
			return 'repair the corrupt ref/object in this workspace (`git fsck`, then reset or re-clone), or exclude the workspace from reviewer gating';
		case 'head_timeout':
			// Unreachable from either call site: head_timeout is the ONLY
			// retryable denial code, and both callers guard on `!retryable`
			// before reaching here. Typed and answered rather than omitted so
			// the switch stays total — a future retryable code must land on a
			// real sentence, never on a crash inside an error-message builder.
			return 'retry the dispatch (the cause is transient); if it persists, verify git availability for the workspace';
	}
}

/** Bounded inline retry for typed retryable capture failures (issue #2100 contract E). */
async function withCaptureRetry<T>(
	run: (attempt: number, deadlineAt: number) => Promise<T> | T,
	isRetryable: (value: T) => boolean,
	options: { deadlineMs?: number } = {},
): Promise<{ value: T; attemptsRun: number }> {
	const backoff = _internals.backoffMs ?? 100;
	const deadlineAt =
		Date.now() +
		(options.deadlineMs ??
			_internals.retryDeadlineMs ??
			REVIEWER_SCOPE_CAPTURE_BATCH_DEADLINE_MS);
	let last: T | undefined;
	let attemptsRun = 0;
	for (
		let attempt = 1;
		attempt <= REVIEWER_SCOPE_CAPTURE_ATTEMPTS;
		attempt += 1
	) {
		// The deadline may skip a MIDDLE attempt (continue) but never the final
		// one — exhaustion must never be reported while a funded attempt slot
		// remains unspent, and the reported attempt count is always the true
		// number of executed attempts.
		if (
			attempt > 1 &&
			attempt < REVIEWER_SCOPE_CAPTURE_ATTEMPTS &&
			Date.now() > deadlineAt
		) {
			continue;
		}
		attemptsRun += 1;
		last = await run(attempt, deadlineAt);
		if (!isRetryable(last)) return { value: last, attemptsRun };
		if (attempt < REVIEWER_SCOPE_CAPTURE_ATTEMPTS) await sleepBounded(backoff);
	}
	return { value: last as T, attemptsRun };
}

/**
 * Small bounded git text probe (rev-parse and friends). Null on any failure,
 * timeout, or oversized output — never blocks indefinitely, never floods
 * stdout into memory, never leaks git errors into chat.
 */
async function runBoundedGitText(
	directory: string,
	args: readonly string[],
	maxBytes: number = NOCHANGE_TEXT_BYTES,
): Promise<string | null> {
	let child: child_process.ChildProcess | undefined;
	let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
	try {
		child = _internals.spawn(_internals.resolveGitExecutable(), [...args], {
			cwd: directory,
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: NOCHANGE_STATUS_TIMEOUT_MS,
			windowsHide: true,
			env: mergeEnvForChild(undefined, agentChildEnvOverrides()),
		});
		return await new Promise<string | null>((resolve) => {
			let settled = false;
			let stdoutBytes = 0;
			const chunks: Buffer[] = [];
			const finish = (value: string | null): void => {
				if (settled) return;
				settled = true;
				if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
				resolve(value);
			};
			const killNull = (): void => {
				try {
					child?.kill();
				} catch {
					// Best-effort cleanup; the child may already have exited.
				}
				finish(null);
			};
			timeoutHandle = setTimeout(killNull, NOCHANGE_STATUS_TIMEOUT_MS);
			timeoutHandle.unref?.();
			child?.once('error', killNull);
			child?.stdout?.on('data', (chunk: Buffer | string) => {
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				stdoutBytes += bytes.byteLength;
				if (stdoutBytes > maxBytes) {
					killNull();
					return;
				}
				chunks.push(bytes);
			});
			child?.once('close', (exitCode) => {
				finish(exitCode === 0 ? Buffer.concat(chunks).toString('utf-8') : null);
			});
		});
	} catch {
		return null;
	} finally {
		if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
		try {
			child?.kill();
		} catch {
			// Best-effort cleanup; the child may already have exited.
		}
	}
}

/** Minimal C-style unquote for core.quotePath porcelain paths (PR #3668 F-4/F-8). */
function unquotePorcelainPath(p: string): string {
	if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
		return p
			.slice(1, -1)
			.replace(/\\(["\\nt])/g, (_, e: string) =>
				e === 'n' ? '\n' : e === 't' ? '\t' : e,
			);
	}
	return p;
}

/**
 * Strip the repo-toplevel→capture-root prefix from a porcelain/diff path so
 * nested-root workspaces (project root a subdirectory of the git repo) get
 * capture-relative paths, matching the declared-scope and runtime-filter
 * bases (PR #3668 F-1). Returns null for paths outside the capture root —
 * they cannot belong to this generation's declared scope.
 */
function toCaptureRelativePath(
	p: string,
	capturePrefix: string,
): string | null {
	const unquoted = unquotePorcelainPath(p);
	const normalized = unquoted.replaceAll('\\', '/');
	if (capturePrefix === '') return normalized;
	if (normalized === capturePrefix) return '';
	if (normalized.startsWith(`${capturePrefix}/`)) {
		return normalized.slice(capturePrefix.length + 1);
	}
	return null;
}

/**
 * Bounded workspace-dirt enumeration for the no-change/reconciliation paths.
 * Returns the capture-root-relative non-runtime dirt paths plus the total
 * dirt count (paths outside the capture root count as dirt but cannot carry
 * declared scope), or null when git is unavailable — classification fails
 * closed on null. Runtime paths (.swarm/...) never count as dirt (same
 * rationale as the settlement side's filterSwarmRuntimePorcelain, #2271
 * bug 2); `--untracked-files=all` keeps per-file granularity so a wholly
 * untracked `.swarm/` directory cannot collapse a visible-code file out of
 * the verdict (PR #3668 F-4).
 */
async function captureWorkspaceDirtPaths(
	directory: string,
): Promise<{ inRoot: string[]; totalDirt: number } | null> {
	// The capture prefix comes from git itself (`rev-parse --show-prefix`),
	// never from a lexical `path.relative(git-toplevel, resolve(directory))`:
	// the two strings can disagree about Windows 8.3 short names (os.tmpdir()
	// hands out `RUNNER~1` while `rev-parse --show-toplevel` prints the long
	// form) — and path.relative treats those as DIFFERENT directories, so
	// every porcelain path was classified "outside the capture root" on such
	// runners, silently dropping declared-scope dirt from the routing loop
	// (no fingerprint, no recorded failure) and reading no-change workspaces
	// as dirty. `--show-prefix` is resolved by git, so the forms cannot
	// disagree. A failed probe degrades (null), matching every other probe.
	const showPrefix = await runBoundedGitText(directory, [
		'rev-parse',
		'--show-prefix',
	]);
	if (showPrefix === null) return null;
	const capturePrefix = showPrefix.trim().replace(/\/+$/, '');
	const status = await runBoundedGitText(
		directory,
		['status', '--porcelain', '--untracked-files=all'],
		NOCHANGE_STATUS_BYTES,
	);
	if (status === null) return null;
	const inRoot = new Set<string>();
	let totalDirt = 0;
	for (const line of status.split('\n')) {
		const trimmedLine = line.replace(/\r$/, '');
		if (trimmedLine.length < 4) continue;
		// Porcelain v1 line shape is exactly "XY <path>" (two status columns,
		// one space, path; rename: "XY O -> N") — the X column may itself be a
		// space (" M path"), so the line is NOT trimmed before the slice.
		// Divergence from the settlement side's filterSwarmRuntimePorcelain
		// (documented, fail-closed): porcelain v1 without -z C-quotes exotic
		// names under core.quotePath, and a rename with one runtime side counts
		// as dirt here where the v2 -z helper drops the record — both
		// directions err toward "dirty", never toward a false clean.
		for (const rawPath of trimmedLine.slice(3).split(' -> ')) {
			if (rawPath.length === 0) continue;
			const captureRelative = toCaptureRelativePath(rawPath, capturePrefix);
			if (captureRelative === null) {
				// Outside the capture root: another actor's tree area. Counts as
				// dirt for the clean verdict but can never carry declared scope.
				totalDirt += 1;
				continue;
			}
			if (isSwarmRuntimePath(captureRelative)) continue;
			totalDirt += 1;
			inRoot.add(captureRelative);
		}
	}
	return { inRoot: [...inRoot], totalDirt };
}

/**
 * Bounded `git status --porcelain` verdict for the no-change path. Only ever
 * answers clean/dirty/unverifiable — never blocks indefinitely, never floods
 * stdout into memory, never leaks git errors into chat.
 */
async function verifyWorkingTreeClean(
	directory: string,
): Promise<'clean' | 'dirty' | 'unverifiable'> {
	const dirt = await captureWorkspaceDirtPaths(directory);
	if (dirt === null) return 'unverifiable';
	return dirt.totalDirt === 0 ? 'clean' : 'dirty';
}

function reviewerManifestPromptBlock(input: {
	description: string;
	hash: string;
	headSha: string;
	workspaceIdentity: string;
	entries: Array<{
		path: string;
		state: 'file' | 'deleted';
		bytes?: number;
		sha256?: string;
		mode: string;
	}>;
}): string {
	const header = [
		'<reviewer_scope_manifest>',
		`description: ${input.description}`,
		`manifest_hash: ${input.hash}`,
		`head: ${input.headSha}`,
		`workspace: ${input.workspaceIdentity}`,
	];
	// Paths are coder-influenced strings: JSON-quoting neutralizes tag and
	// delimiter injection (a raw `</reviewer_scope_manifest>` in a filename
	// must never splice fake structure into the reviewer's prompt).
	const full = input.entries.map((entry) =>
		entry.state === 'deleted'
			? `${JSON.stringify(entry.path)} state=deleted delivery=${entry.mode}`
			: `${JSON.stringify(entry.path)} state=file bytes=${entry.bytes} sha256=${entry.sha256} delivery=${entry.mode}`,
	);
	const instruction = [
		'completeness: attributed — every attributed modified file (guardrail-observed, committed since dispatch, or a declared-scope working-tree change) is listed; none omitted.',
		'Every listed file must be verified against its sha256 (current bytes) before a verdict.',
		'Files with delivery=manual MUST be inspected through read-only tools; inline bytes were not attached.',
		'</reviewer_scope_manifest>',
	];
	const withEntries = [...header, ...full, ...instruction].join('\n');
	if (withEntries.length <= MANIFEST_PROMPT_BYTES) return withEntries;
	const pathsOnly = [
		...header,
		...input.entries.map((entry) => JSON.stringify(entry.path)),
		...instruction,
	].join('\n');
	if (pathsOnly.length <= MANIFEST_PROMPT_BYTES) return pathsOnly;
	return [
		...header,
		`files: ${input.entries.length} (manifest too large to list — inspect each declared file via read-only tools; delivery=manual for all)`,
		...instruction,
	].join('\n');
}

/** Append the exact manifest (bounded) to the reviewer Task prompt. Best-effort; never blocks. */
function injectReviewerManifestPrompt(
	args: unknown,
	scope: ReviewerTaskScope,
	hash: string,
): void {
	try {
		if (!args || typeof args !== 'object') return;
		const record = args as { prompt?: unknown };
		if (typeof record.prompt !== 'string') return;
		if (record.prompt.includes('<reviewer_scope_manifest>')) return;
		const deliveryByPath = new Map(scope.delivery.map((e) => [e.path, e.mode]));
		const entries = scope.files.map((file) => {
			const fingerprintLine = scope.content
				.split('\n')
				.map((line) => {
					try {
						const parsed = JSON.parse(line) as Record<string, unknown>;
						return typeof parsed.path === 'string' && parsed.path === file
							? parsed
							: null;
					} catch {
						return null;
					}
				})
				.find((parsed) => parsed !== null);
			const state: 'file' | 'deleted' =
				fingerprintLine?.state === 'deleted' ? 'deleted' : 'file';
			return {
				path: file,
				state,
				bytes:
					typeof fingerprintLine?.bytes === 'number'
						? fingerprintLine.bytes
						: undefined,
				sha256:
					typeof fingerprintLine?.sha256 === 'string'
						? fingerprintLine.sha256
						: undefined,
				mode: deliveryByPath.get(file) ?? 'manual',
			};
		});
		const block = reviewerManifestPromptBlock({
			description: REVIEWER_TASK_SCOPE_DESCRIPTION,
			hash,
			headSha: scope.headSha,
			workspaceIdentity: scope.workspaceIdentity,
			entries,
		});
		record.prompt = `${block}\n\n${record.prompt}`;
	} catch {
		// Advisory prompt augmentation must never block a claimed dispatch.
	}
}

/** Run only after the complete blocking before-chain approved this Task call. */
export async function beginApprovedReviewerScopeLifecycle(input: {
	directory: string;
	tool: unknown;
	args: unknown;
	/** Native v2.4+ dispatches run asynchronously without a background argument. */
	asyncSubagent?: boolean;
	parentSessionID: string;
	callID: string;
	maxBytes?: number;
}): Promise<ReviewerScopeLifecycleTransition | null> {
	if (!isTaskTool(input.tool)) return null;
	const taskId = await resolveReviewerScopeTaskId(input.directory, input.args);
	if (!taskId) return null;
	const target = lifecycleTarget(input.args);
	if (target === 'coder') {
		const binding = getScopeBindingForParentDispatch({
			parentSessionId: input.parentSessionID,
			dispatchCallId: input.callID,
		});
		if (!binding) return null;
		if (binding.taskId !== taskId) {
			// This throw fires after the fail-closed region, so the normal
			// before-chain cleanup never runs — abort any provisioned lane
			// first or the worktree/branch leaks (F-006).
			if (standardWorktreeByCallID.has(input.callID)) {
				try {
					await abortStandardWorktreeDispatch(
						input.callID,
						'cancelled',
						input.directory,
					);
				} catch {
					// Best-effort; the typed denial below is the payload.
				}
			}
			throw typedReviewerScopeError(
				'REVIEWER_SCOPE_BINDING_MISMATCH',
				`task ${taskId}: the activated scope binding names task ${binding.taskId} for this dispatch (retryable=true, responsible: architect). ACTION[architect]: re-declare scope for the exact task and redispatch`,
			);
		}
		const capture = resolveReviewerCaptureDirectory({
			binding,
			callID: input.callID,
			ambient: input.directory,
		});
		if (!capture.ok) {
			if (standardWorktreeByCallID.has(input.callID)) {
				try {
					await abortStandardWorktreeDispatch(
						input.callID,
						'cancelled',
						input.directory,
					);
				} catch {
					// Best-effort; the typed denial below is the payload.
				}
			}
			throw typedReviewerScopeError(
				'REVIEWER_SCOPE_BINDING_MISMATCH',
				`task ${taskId}: coder workspace root could not be bound (${capture.detail}) (retryable=true, responsible: architect). ACTION[architect]: verify the worktree lane/scope binding for this dispatch, then redispatch`,
			);
		}
		const rawArgs =
			input.args && typeof input.args === 'object'
				? (input.args as Record<string, unknown>)
				: null;
		// Issue #3655: record the dispatch-time HEAD so coder completion can
		// reconcile committed changes into the generation when guardrail
		// write-routing observed nothing. A null head (non-git workspace or a
		// failed rev-parse) reconciles as degraded — never as proof of no change.
		const dispatchGitHead = await resolveCurrentGitHeadAsync(capture.directory);
		return startReviewerScopeGeneration({
			parentSessionID: input.parentSessionID,
			taskId,
			coderCallID: input.callID,
			background:
				input.asyncSubagent === true ||
				rawArgs?.background === true ||
				rawArgs?.background === 'true',
			declaredFiles: binding.files,
			captureDirectory: capture.directory,
			workspaceIdentity: capture.identity,
			dispatchGitHead,
		})
			? 'coder_started'
			: null;
	}
	if (target === 'reviewer') {
		const ready = peekReadyReviewerScopeGeneration({
			parentSessionID: input.parentSessionID,
			taskId,
		});
		if (!ready) {
			const noChange = peekReviewerScopeGenerationByStatus({
				parentSessionID: input.parentSessionID,
				taskId,
				status: 'no_change',
			});
			if (noChange) {
				throw typedReviewerScopeError(
					'REVIEWER_SCOPE_NO_CHANGE',
					`task ${taskId} generation ${noChange.generation}: the coder made zero guardrail-observed writes and no committed or working-tree change exists within the declared reviewer scope — no reviewer pass is owed (retryable=true, responsible: architect). ACTION[architect]: satisfy acceptance deterministically, or re-dispatch the coder if changes were intended`,
				);
			}
			const pending = peekReviewerScopeGenerationByStatus({
				parentSessionID: input.parentSessionID,
				taskId,
				status: 'mergeback_pending',
			});
			if (pending) {
				throw typedReviewerScopeError(
					'REVIEWER_SCOPE_MERGEBACK_PENDING',
					`task ${taskId} generation ${pending.generation}: lane merge-back has not been verified against the primary checkout yet (retryable=true, responsible: architect). ACTION[architect]: wait for the merge-back advisory, then re-dispatch the reviewer`,
				);
			}
			const mismatch = peekReviewerScopeGenerationByStatus({
				parentSessionID: input.parentSessionID,
				taskId,
				status: 'mergeback_mismatch',
			});
			if (mismatch) {
				const mergebackReason =
					mismatch.mergeback && 'failedAt' in mismatch.mergeback
						? mismatch.mergeback.reason
						: 'unverified';
				throw typedReviewerScopeError(
					'REVIEWER_SCOPE_MERGEBACK_MISMATCH',
					`task ${taskId} generation ${mismatch.generation}: merge-back verification failed (${mergebackReason}) (retryable=true, responsible: architect). ACTION[architect]: resolve the lane merge conflict or re-dispatch the coder`,
				);
			}
			// Issue #3655: a generation still `collecting` at reviewer dispatch
			// is an attribution problem with a typed cause, not terminal
			// fingerprint drift. Zero routed files means attribution was empty
			// (or degraded — reconciliation could not prove the committed diff);
			// routed files without complete fingerprints is a capture problem
			// whose retryability follows the recorded failure class.
			const collecting = peekReviewerScopeGenerationByStatus({
				parentSessionID: input.parentSessionID,
				taskId,
				status: 'collecting',
			});
			if (collecting) {
				if (collecting.modifiedFiles.length === 0) {
					// #3680: a permanent git-environment condition (no git at all, missing
					// binary, dubious ownership, corrupt ref) must surface as a TERMINAL
					// denial — re-dispatch can never resolve it. Transient causes keep the
					// retryable attribution-empty arm unchanged (frozen C10/C13 contract).
					const zeroRoutedHealth = await classifyWorkspaceGitHealth(
						collecting.captureDirectory,
						reviewerScopeGitHealthDeadline(),
					);
					if (
						zeroRoutedHealth.kind === 'denial' &&
						!zeroRoutedHealth.retryable
					) {
						throw typedReviewerScopeError(
							'REVIEWER_ATTRIBUTION_EMPTY',
							`task ${taskId} generation ${collecting.generation}: coder attribution was empty and the workspace has a permanent git-environment condition (${zeroRoutedHealth.code}, retryable=false, responsible: architect). ACTION[architect]: ${permanentGitEnvironmentRemedy(zeroRoutedHealth.code)}; re-dispatching the coder cannot resolve a permanent cause`,
						);
					}
					throw typedReviewerScopeError(
						'REVIEWER_ATTRIBUTION_EMPTY',
						`task ${taskId} generation ${collecting.generation}: coder attribution was empty — zero guardrail-observed writes were routed and no committed declared change was proven (declaredFiles=${collecting.declaredFiles.length}, routed=0, committed-in-scope=unproven-or-empty, retryable=true, responsible: architect). ACTION[architect]: inspect the workspace for writes that bypassed guardrails, or re-dispatch the coder`,
					);
				}
				const permanentCaptureFailure = collecting.captureFailures.find(
					(entry) => entry.retryable === false,
				);
				if (permanentCaptureFailure) {
					throw typedReviewerScopeError(
						'REVIEWER_CAPTURE_FAILED',
						`task ${taskId} generation ${collecting.generation}: file ${sanitizeDiagnosticText(permanentCaptureFailure.file, 120)} capture failed permanently (${permanentCaptureFailure.code}, retryable=false, responsible: architect). ACTION[architect]: resolve the ${permanentCaptureFailure.code} condition, then re-dispatch the coder so completion recaptures before dispatching the reviewer`,
					);
				}
				const missing = missingFingerprintCount(collecting);
				if (missing === 0 && collecting.captureFailures.length === 0) {
					throw describeUnpublishedReviewerHandoff(
						input.directory,
						input.parentSessionID,
						collecting,
					);
				}
				const shown = collecting.captureFailures
					.map((entry) => sanitizeDiagnosticText(entry.file, 120))
					.slice(0, 5)
					.join(', ');
				throw typedReviewerScopeError(
					'REVIEWER_CAPTURE_INCOMPLETE',
					`task ${taskId} generation ${collecting.generation}: ${missing ? `${missing} file(s) have no stored fingerprint` : 'the latest fingerprint capture failed'}${shown ? ` (capture failures: ${shown})` : ''} (retryable=true, responsible: architect). ACTION[architect]: re-dispatch the coder so capture re-runs, or inspect the capture failures`,
				);
			}
			throw typedReviewerScopeError(
				'REVIEWER_SCOPE_STALE',
				`task ${taskId}: coder post-write fingerprints are incomplete or changed before reviewer dispatch (retryable=false, responsible: architect)`,
			);
		}
		// First freshness gate: typed transient failures get one bounded retry
		// pass (3 attempts / batch deadline, identity re-read each attempt);
		// genuine drift stays stale; infrastructure failure never discards.
		const freshFirst = await withCaptureRetry(
			(_attempt, deadlineAt) =>
				generationFingerprintsAreCurrent(
					peekReadyReviewerScopeGeneration({
						parentSessionID: input.parentSessionID,
						taskId,
					}) ?? ready,
					{ deadlineAt },
				),
			(outcome) =>
				outcome.current === false &&
				outcome.reason === 'capture_failed' &&
				outcome.failure.retryable,
		);
		if (freshFirst.value.current === false) {
			const outcome = freshFirst.value;
			if (outcome.reason === 'genuine_drift') {
				discardReviewerScopeGenerationForCoderCall({
					parentSessionID: input.parentSessionID,
					taskId,
					coderCallID: ready.coderCallID,
				});
			}
			throw freshnessDenial(outcome, ready, freshFirst.attemptsRun);
		}
		const build = await withCaptureRetry(
			(_attempt, deadlineAt) =>
				buildReviewerTaskScope(
					input.directory,
					ready.modifiedFiles,
					input.maxBytes,
					{
						taskId: ready.taskId,
						coderCallID: ready.coderCallID,
						generation: ready.generation,
						sessionIncarnation: ready.sessionIncarnation,
					},
					{ deadlineAt },
				),
			(result) => result.ok === false && result.retryable,
		);
		if (!build.value.ok) {
			const failure = build.value;
			throw typedReviewerScopeError(
				failure.retryable
					? 'REVIEWER_CAPTURE_RETRY_EXHAUSTED'
					: 'REVIEWER_CAPTURE_FAILED',
				`task ${ready.taskId} generation ${ready.generation}${failure.file ? `: file ${failure.file}` : ''}: scope build failed (${failure.code}, retryable=${failure.retryable}, attempts=${build.attemptsRun}/${REVIEWER_SCOPE_CAPTURE_ATTEMPTS}, responsible: architect). ACTION[architect]: ${
					failure.retryable
						? 're-dispatch the reviewer to retry capture, or route explicit manual review'
						: `resolve the ${failure.code} condition, then re-dispatch the reviewer or route explicit manual review`
				}`,
			);
		}
		const current = peekReadyReviewerScopeGeneration({
			parentSessionID: input.parentSessionID,
			taskId,
		});
		const exactGenerationStillCurrent =
			current !== null &&
			current.coderCallID === ready.coderCallID &&
			current.generation === ready.generation &&
			current.sessionIncarnation === ready.sessionIncarnation &&
			isReviewerScopeGenerationCurrent({
				parentSessionID: input.parentSessionID,
				taskId,
				coderCallID: ready.coderCallID,
				generation: ready.generation,
				sessionIncarnation: ready.sessionIncarnation,
			});
		if (
			!current ||
			!exactGenerationStillCurrent ||
			!generationFingerprintsAreCurrent(current, {
				deadlineAt: Date.now() + REVIEWER_SCOPE_CAPTURE_BATCH_DEADLINE_MS,
			}).current ||
			!scopeMatchesGenerationFingerprints(build.value.scope, current)
		) {
			discardReviewerScopeGenerationForCoderCall({
				parentSessionID: input.parentSessionID,
				taskId,
				coderCallID: ready.coderCallID,
			});
			throw typedReviewerScopeError(
				'REVIEWER_SCOPE_STALE',
				`task ${taskId} generation ${ready.generation}: exact reviewer dispatch scope changed during capture (retryable=false, responsible: architect)`,
			);
		}
		// No await is permitted between the final byte/generation recheck above
		// and the exact claim plus immutable dispatch binding below.
		const claimed = claimReviewerScopeGeneration({
			parentSessionID: input.parentSessionID,
			taskId,
			reviewerCallID: input.callID,
		});
		if (
			!claimed ||
			claimed.coderCallID !== ready.coderCallID ||
			claimed.generation !== ready.generation ||
			claimed.sessionIncarnation !== ready.sessionIncarnation
		) {
			discardReviewerScopeGenerationClaim({
				parentSessionID: input.parentSessionID,
				taskId,
				reviewerCallID: input.callID,
			});
			throw typedReviewerScopeError(
				'REVIEWER_SCOPE_STALE',
				`task ${taskId}: exact reviewer dispatch scope could not be claimed (retryable=false, responsible: architect)`,
			);
		}
		const dispatchHash = computeScopeFingerprint(
			build.value.scope.content,
			build.value.scope.description,
		).hash;
		if (
			!attachReviewerScopeGenerationDispatchSnapshot({
				parentSessionID: input.parentSessionID,
				taskId,
				reviewerCallID: input.callID,
				snapshot: {
					hash: dispatchHash,
					description: build.value.scope.description,
					files: [...build.value.scope.files],
					headSha: build.value.scope.headSha,
					taskId: claimed.taskId,
					coderCallID: claimed.coderCallID,
					generation: claimed.generation,
					sessionIncarnation: claimed.sessionIncarnation,
				},
			})
		) {
			discardReviewerScopeGenerationClaim({
				parentSessionID: input.parentSessionID,
				taskId,
				reviewerCallID: input.callID,
			});
			throw typedReviewerScopeError(
				'REVIEWER_SCOPE_STALE',
				`task ${taskId}: exact reviewer dispatch scope could not be captured (retryable=false, responsible: architect)`,
			);
		}
		// Claim is durable; hand the reviewer the exact manifest it reviews under.
		injectReviewerManifestPrompt(input.args, build.value.scope, dispatchHash);
		return 'reviewer_claimed';
	}
	return null;
}

/**
 * Issue #3655 (extended by PR #3668 feedback F-2): reconcile committed and
 * declared-scope working-tree attribution into the generation at coder
 * completion — runs on EVERY completion whose declared scope still has
 * unrouted files (the shared-root counterpart of the background ingestion
 * bridge in stage-b-gates).
 *
 * - `skipped` — every declared file was already guardrail-routed; no git
 *   work needed (read-only fast path).
 * - `routed` — at least one newly routed in-declared-scope file entered the
 *   generation (fingerprints captured or typed failures recorded); the caller
 *   continues into the completeness/ready path with a refreshed view.
 * - `proved-empty` — the committed diff was PROVEN to contain nothing in
 *   declared scope; classification falls to the working-tree verdict.
 * - `degraded` — attribution could not be proven (no dispatch head recorded,
 *   current head unresolvable, or a failed diff). Never treated as proof of
 *   no change. Zero-routed generations stay `collecting` for the typed
 *   attribution-empty denial at reviewer dispatch; routed completions
 *   proceed on their guardrail-routed attribution with a DEGRADED advisory
 *   (closeout review: a non-git workspace can never produce a dispatch
 *   head, so a hard denial would repeat forever).
 * - `overflow` — the declared-scope candidate set exceeds the generation
 *   file cap; the OVERFLOW advisory is pushed here and the caller returns
 *   without classification.
 */
async function routeCommittedDeclaredChanges(
	parentSessionID: string,
	generation: ReviewerScopeGeneration,
): Promise<'routed' | 'proved-empty' | 'degraded' | 'overflow' | 'skipped'> {
	// PR #3668 feedback F-2: reconcile on EVERY completion whose declared scope
	// still has unrouted files (previously gated on zero routed writes, which
	// silently under-reported committed declared output when at least one
	// write was guardrail-observed). A fully routed scope needs no git work.
	const routedFiles = new Set(generation.modifiedFiles);
	const missingDeclared = generation.declaredFiles.filter(
		(file) => !routedFiles.has(file),
	);
	// An empty declared scope keeps the proved-empty classification (the
	// read-only no-change contract), never an empty ready publication.
	if (generation.declaredFiles.length > 0 && missingDeclared.length === 0) {
		return 'skipped';
	}
	const dispatchHead = generation.dispatchGitHead ?? null;
	if (dispatchHead === null) return 'degraded';
	const currentHead = await resolveCurrentGitHeadAsync(
		generation.captureDirectory,
	);
	if (currentHead === null) return 'degraded';
	// `relative: true` (F-1): the diff is run with cwd = captureDirectory, so
	// the returned paths are capture-root-relative even when the project root
	// is a subdirectory of the git repo; `../`-prefixed paths outside the root
	// cannot match declared scope.
	const committed = await committedFilesBetweenAsync(
		generation.captureDirectory,
		dispatchHead,
		currentHead,
		{ relative: true },
	);
	if (committed === null) return 'degraded';
	// Declared-scope working-tree changes (written but not committed, or never
	// guardrail-observed) join the union — capture-relative so nested roots
	// match (captureWorkspaceDirtPaths).
	const dirt = await captureWorkspaceDirtPaths(generation.captureDirectory);
	if (dirt === null) return 'degraded';
	const declaredDirt = dirt.inRoot.filter((file) =>
		isPathWithinDeclaredScope(
			file,
			generation.declaredFiles,
			generation.captureDirectory,
		),
	);
	const candidates = [
		...new Set([
			...committed.filter((file) => !isSwarmRuntimePath(file)),
			...declaredDirt,
		]),
	].filter((file) =>
		isPathWithinDeclaredScope(
			file,
			generation.declaredFiles,
			generation.captureDirectory,
		),
	);
	if (candidates.length === 0) return 'proved-empty';
	// F-3: the per-generation file cap DELETES the generation when exceeded;
	// detect it up front so routing never destroys the generation mid-loop and
	// the architect gets a typed, retryable advisory instead of a silent null.
	// Capacity counts only NEWLY routed files: `candidates` mixes already
	// guardrail-routed declared files (still dirty on disk) with genuinely new
	// committed/dirty ones, and `generation.modifiedFiles.length` already owns
	// the routed half (PR #3668 Stage B: double-counting emitted a false
	// OVERFLOW when 130 routed-dirty files plus 1 committed file filled well
	// under the cap).
	const unroutedCandidateCount = candidates.filter(
		(file) => !routedFiles.has(file),
	).length;
	const capacity =
		MAX_REVIEWER_SCOPE_GENERATION_FILES - generation.modifiedFiles.length;
	if (unroutedCandidateCount > capacity) {
		pushAdvisory(
			ensureAgentSession(parentSessionID),
			`REVIEWER_SCOPE_GENERATION_OVERFLOW: task ${generation.taskId} generation ${generation.generation}: ${unroutedCandidateCount} new declared-scope changes exceed the ${MAX_REVIEWER_SCOPE_GENERATION_FILES}-file generation cap (${capacity} slots remaining); the generation is retained unclassified. ACTION[architect]: split the task or narrow the declared scope, then re-dispatch the coder`,
		);
		return 'overflow';
	}
	let routed = 0;
	const deadlineAt = Date.now() + REVIEWER_SCOPE_CAPTURE_BATCH_DEADLINE_MS;
	for (const file of candidates) {
		if (
			!recordReviewerScopeGenerationFile({
				parentSessionID,
				taskId: generation.taskId,
				coderCallID: generation.coderCallID,
				file,
			})
		) {
			continue;
		}
		routed += 1;
		// F-6/F-3: bounded attempts + batch deadline at this hook-path capture
		// site, matching the guardrails sibling convention.
		let fingerprint = null;
		for (
			let attempt = 1;
			attempt <= REVIEWER_SCOPE_CAPTURE_ATTEMPTS;
			attempt += 1
		) {
			const capture = captureReviewerScopeFileFingerprint(
				generation.captureDirectory,
				file,
				{ deadlineAt },
			);
			if (capture.kind !== 'capture_failed') {
				fingerprint = reviewerScopeCaptureToFingerprint(capture);
				break;
			}
			if (
				!capture.retryable ||
				Date.now() > deadlineAt ||
				attempt === REVIEWER_SCOPE_CAPTURE_ATTEMPTS
			) {
				recordReviewerScopeGenerationCaptureFailure({
					parentSessionID,
					taskId: generation.taskId,
					coderCallID: generation.coderCallID,
					file: capture.file,
					code: capture.code,
					retryable: capture.retryable,
				});
				break;
			}
		}
		if (fingerprint) {
			recordReviewerScopeGenerationFileFingerprint({
				parentSessionID,
				taskId: generation.taskId,
				coderCallID: generation.coderCallID,
				fingerprint,
			});
		}
	}
	// Files entered the generation even when every capture failed — the
	// completeness check and dispatch denials own that state (capture
	// incomplete / capture failed), not the empty-attribution class.
	return routed > 0 ? 'routed' : 'degraded';
}

/** Mark a synchronous coder terminal; background running placeholders are inert. */
export async function completeReviewerScopeLifecycle(input: {
	directory: string;
	tool: unknown;
	args: unknown;
	output: unknown;
	parentSessionID: string;
	callID: string;
}): Promise<ReviewerScopeLifecycleTransition | null> {
	if (!isTaskTool(input.tool)) return null;
	if (lifecycleTarget(input.args) !== 'coder') return null;
	const result = classifyTaskResult(input.output);
	if (result === 'running') return null;
	const taskId = await resolveReviewerScopeTaskId(input.directory, input.args);
	if (!taskId) {
		discardReviewerScopeGenerationForCoderCall({
			parentSessionID: input.parentSessionID,
			coderCallID: input.callID,
		});
		return null;
	}
	if (result === 'non_success') {
		discardReviewerScopeGenerationForCoderCall({
			parentSessionID: input.parentSessionID,
			taskId,
			coderCallID: input.callID,
		});
		return null;
	}
	const generation = getReviewerScopeGenerationForCoderCall({
		parentSessionID: input.parentSessionID,
		taskId,
		coderCallID: input.callID,
	});
	if (!generation) return null;
	if (generation.status !== 'collecting') return null;
	let scoped = generation;
	{
		// Issue #3655 (extended by PR #3668 feedback F-2): classify from
		// guardrail routing only after reconciling committed AND declared-scope
		// working-tree attribution — on every completion whose declared scope
		// still has unrouted files, not only the zero-routed case.
		const reconciliation = await routeCommittedDeclaredChanges(
			input.parentSessionID,
			scoped,
		);
		if (reconciliation === 'degraded') {
			if (scoped.modifiedFiles.length > 0) {
				// Closeout review (PR #3668): routed completions must NOT lose
				// their attribution to a degraded git channel. The cases this
				// rescues: the coder dispatched before the repo's first commit
				// (unborn HEAD — no dispatch head was recorded, but the commit
				// lands during the coder's run, so reviewer dispatch resolves
				// HEAD by then), and a transiently failed committed diff. The
				// guardrail-routed attribution stands; the advisory records
				// that the committed-diff leg was unproven, and the
				// completeness/ready path proceeds with what was routed
				// (over-review, not denial). Attribution for the no-git wall:
				// the ROUTED head_timeout denial pre-dates PR #3668 (the
				// review-receipt-scope.ts producer is byte-identical across its
				// merge base — executed); what #3668 changed is the ZERO-ROUTED
				// leg, which converted the previously terminal REVIEWER_SCOPE_STALE
				// into a retryable attribution-empty loop. #3680 types both: transient
				// (unborn HEAD) stays retryable; permanent (no git at all, missing
				// binary, dubious ownership, corrupt ref) is terminal with an
				// actionable cause — see classifyWorkspaceGitHealth.
				pushAdvisory(
					ensureAgentSession(input.parentSessionID),
					`REVIEWER_ATTRIBUTION_DEGRADED: task ${taskId} generation ${scoped.generation}: committed-change reconciliation could not be proven (no dispatch git head, unresolvable current head, or failed committed diff); proceeding on the ${scoped.modifiedFiles.length} guardrail-routed file(s). ACTION[architect]: if committed output was expected beyond the routed writes, inspect the workspace manually`,
				);
				// Fall through to completeness/ready with the routed view.
			} else {
				// Zero-routed completion with an unproven git channel: a clean
				// working tree is NOT proof of no mutation, and nothing was
				// routed — retain for the typed reviewer-dispatch denial.
				const degradedHealth = await classifyWorkspaceGitHealth(
					scoped.captureDirectory,
					reviewerScopeGitHealthDeadline(),
				);
				const degradedPermanent =
					degradedHealth.kind === 'denial' && !degradedHealth.retryable;
				const degradedRemedy =
					degradedPermanent && degradedHealth.kind === 'denial'
						? permanentGitEnvironmentRemedy(degradedHealth.code)
						: '';
				pushAdvisory(
					ensureAgentSession(input.parentSessionID),
					`REVIEWER_ATTRIBUTION_DEGRADED: task ${taskId} generation ${scoped.generation}: committed-change reconciliation could not be proven (no dispatch git head, unresolvable current head, or failed committed diff); the generation is retained for a typed reviewer-dispatch denial${degradedPermanent ? ` (${(degradedHealth as { code: string }).code}, permanent). ACTION[architect]: ${degradedRemedy}; re-dispatching the coder cannot resolve a permanent git-environment condition` : `. ACTION[architect]: verify git availability for the workspace, then re-dispatch the coder`}`,
				);
				return null;
			}
		}
		if (reconciliation === 'overflow') {
			// The generation-cap advisory was already pushed by the
			// reconciliation; the generation stays collecting for the typed
			// (retryable) reviewer-dispatch denial. Never terminal.
			return null;
		}
		if (reconciliation === 'routed') {
			const refreshed = getReviewerScopeGenerationForCoderCall({
				parentSessionID: input.parentSessionID,
				taskId,
				coderCallID: input.callID,
			});
			if (
				!refreshed ||
				refreshed.status !== 'collecting' ||
				refreshed.modifiedFiles.length === 0
			) {
				// Routing raced with another transition; leave the recorded
				// state to the dispatch-time denial paths.
				return null;
			}
			scoped = refreshed;
		} else if (reconciliation === 'proved-empty') {
			// proved-empty: the committed diff and the declared-scope working
			// tree were proven to contain nothing attributable. Truthfulness
			// now rests on the rest of the working tree.
			const status = await verifyWorkingTreeClean(scoped.captureDirectory);
			if (status === 'clean') {
				return markReviewerScopeGenerationNoChange({
					parentSessionID: input.parentSessionID,
					taskId,
					coderCallID: input.callID,
				})
					? 'coder_no_change'
					: null;
			}
			// Dirty or unverifiable workspace with zero observed writes: changes
			// escaped guardrail observation. Fail closed — retained, actionable.
			pushAdvisory(
				ensureAgentSession(input.parentSessionID),
				`REVIEWER_SCOPE_UNATTRIBUTED_CHANGE: task ${taskId} generation ${scoped.generation}: the workspace diff was ${status === 'dirty' ? 'dirty' : 'not verifiable'} while zero guardrail-observed writes were routed. ACTION[architect]: inspect the workspace for writes that bypassed guardrails, then re-dispatch the coder`,
			);
			return null;
		}
		// 'skipped': every declared file was already routed — proceed to the
		// completeness/ready path with the existing generation view.
	}
	const generationScoped = scoped;
	const missing = missingFingerprintCount(generationScoped);
	if (
		missing ||
		generationScoped.modifiedFiles.length !==
			generationScoped.modifiedFileFingerprints.length
	) {
		pushAdvisory(
			ensureAgentSession(input.parentSessionID),
			`REVIEWER_CAPTURE_INCOMPLETE: task ${taskId} generation ${generationScoped.generation}: ${missing ? `${missing} file(s) have no stored fingerprint` : 'fingerprint records do not match the routed file set'} after coder completion; the generation is retained but not reviewable yet. ACTION[architect]: retry the coder so capture re-runs, or inspect ${generationScoped.captureFailures
				.map((entry) => sanitizeDiagnosticText(entry.file, 120))
				.slice(0, 5)
				.join(', ')} capture failures (responsible: architect)`,
		);
		return null;
	}
	const laneIdentity = generationScoped.workspaceIdentity;
	// Both this identity and the merge-back verifier's primary identity derive
	// from the same plugin root (ctx.directory) in the single-host model; the
	// verifier records the exact primary identity it verified on settlement.
	const primaryIdentity = canonicalWorkspaceIdentity(input.directory);
	if (laneIdentity && primaryIdentity && laneIdentity !== primaryIdentity) {
		// Lane-captured bytes: merge-back verification publishes `ready`.
		markReviewerScopeGenerationMergebackPending({
			parentSessionID: input.parentSessionID,
			taskId,
			coderCallID: input.callID,
		});
		return null;
	}
	return markReviewerScopeGenerationReady({
		parentSessionID: input.parentSessionID,
		taskId,
		coderCallID: input.callID,
		// Arm the state-level lane gate whenever the primary identity is
		// computable, mirroring the background path's fail-closed routing.
		primaryWorkspaceIdentity: primaryIdentity ?? undefined,
	})
		? 'coder_ready'
		: null;
}
