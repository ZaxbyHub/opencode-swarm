/**
 * Merge-back operations for lean turbo parallel lanes.
 *
 * Provides four public functions for merging lane branches back into
 * the primary worktree, cleaning up lane branches, and handling merge
 * conflicts. All subprocess calls go through the `_internals` DI seam
 * so tests can replace the real `bunSpawn` without leaking across Bun's
 * shared test-runner process.
 *
 * @module merge-back
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { advisoryWarn } from '../services/warning-buffer';
import {
	hasRecoveryRecordForBranch,
	recoveryReadErrored,
} from '../turbo/lean/recovery';
import { log } from '../utils';
import { agentChildEnvOverrides } from '../utils/agent-shell-marker.js';
import { type BunCompatSubprocess, bunSpawn } from '../utils/bun-compat';
import {
	isSpawnCwdMissing,
	isSpawnCwdUnreadable,
} from '../utils/git-binary-missing-error';
import { resolveGitExecutable } from '../utils/git-executable.js';
import { autoCommitDirty, cleanUntrackedFiles } from './core';
import {
	assertSettlementArtifactsRemovable,
	withSettlementArtifactLifecycle,
} from './settlement-artifact-lifecycle';
import {
	preserveSettlementSource,
	probeSettlementSource,
	releaseSettlementSource,
	restoreSettlementBranch,
} from './settlement-source-recovery';
import type { MergeStrategy } from './types';

// ---------------------------------------------------------------------------
// _internals DI seam
// ---------------------------------------------------------------------------

/**
 * Test-only dependency-injection seam. Production code calls
 * `_internals.bunSpawn(...)` so tests can replace the function on this object
 * without touching the real `../../utils/bun-compat` module — `mock.module`
 * from `bun:test` leaks across files in Bun's shared test-runner process,
 * which would corrupt unrelated suites that import `bun-compat`. Mutating this
 * local object is file-scoped and trivially restorable via `afterEach`.
 */
export const _internals: {
	withSettlementArtifactLifecycle: typeof withSettlementArtifactLifecycle;
	assertSettlementArtifactsRemovable: typeof assertSettlementArtifactsRemovable;
	bunSpawn: typeof bunSpawn;
	/** Test seam for process.platform — allows non-Windows CIs to exercise Windows paths. */
	platform: string;
	/** Test seam for sleep — allows tests to skip real delays. */
	sleep: (ms: number) => Promise<void>;
	/** Test seam for cleanupOrphanedBranches — allows tests to intercept the cleanup call. */
	cleanupOrphanedBranches: typeof cleanupOrphanedBranches;
	/** Test seam for startupOrphanRecovery — allows tests to intercept the recovery call. */
	startupOrphanRecovery: typeof startupOrphanRecovery;
	/** Test seam for the dirty merge overlap preflight. */
	captureMergeOverlapSnapshot: typeof captureMergeOverlapSnapshot;
	/** FR-001b: exposes extractSessionId for lane ownership validation. */
	extractSessionId: typeof extractSessionId;
	/**
	 * Issue #2236 hardening (F1/F4/F5) — resolves the absolute git executable
	 * path instead of spawning the bare `'git'` name. Exposed for test
	 * injection following the `src/worktree/core.ts` convention.
	 */
	resolveGitExecutable: typeof resolveGitExecutable;
	/**
	 * #4217 follow-up: resolves a lane worktree path for the empty-lane probe.
	 * Exposed so tests can inject a non-ENOENT failure or a case-differing
	 * canonical path on any host.
	 */
	realpath: (candidate: string) => Promise<string>;
} = {
	withSettlementArtifactLifecycle,
	assertSettlementArtifactsRemovable,
	bunSpawn,
	platform: process.platform,
	sleep: (ms: number) =>
		new Promise<void>((resolve) => setTimeout(resolve, ms)),
	cleanupOrphanedBranches,
	startupOrphanRecovery,
	captureMergeOverlapSnapshot,
	extractSessionId,
	resolveGitExecutable,
	realpath: (candidate: string) => fs.promises.realpath(candidate),
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Why a git child process never started (issue #2236).
 *
 * `cwd-missing` is the reported bug: a lane worktree path read from durable
 * WAL state whose directory has already been torn down. `cwd-unreadable` is
 * the deliberate third state — "cannot tell" must never be treated as "gone",
 * because the recovery path decides whether to discard a branch on it.
 */
export type GitSpawnFailureKind =
	| 'cwd-missing'
	| 'cwd-unreadable'
	| 'spawn-failed';

export interface GitSpawnFailure {
	kind: GitSpawnFailureKind;
	cwd: string;
	message: string;
}

interface GitResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	/**
	 * Present only when the child never started. `exitCode` is a synthetic
	 * non-zero value in that case — it is NOT git's exit status.
	 */
	spawnFailure?: GitSpawnFailure;
}

/** Default timeout for git merge-back operations (30 seconds). */
const MERGE_TIMEOUT_MS = 30_000;

/**
 * Synthetic exit code for a git process that was never created. Non-zero so
 * every existing `exitCode === 0` gate treats it as a failure; `spawnFailure`
 * is the field that says the process never ran.
 */
const GIT_SPAWN_FAILURE_EXIT_CODE = 1;

/**
 * Stage reported when the lane worktree directory is gone AND the lane branch
 * no longer exists — nothing is recoverable. The coder-settlement recovery
 * path keys its self-heal on this stage, then re-verifies branch absence
 * itself before touching the WAL.
 */
export const SOURCE_WORKTREE_GONE_STAGE = 'source-worktree-gone';

/**
 * Stage reported when the lane worktree directory is gone but branch existence
 * could not be determined. Fails closed: callers must never self-heal on it.
 */
export const SOURCE_WORKTREE_UNCERTAIN_STAGE = 'source-worktree-uncertain';

/**
 * Converts a spawn-time failure into `runGit`'s typed failure result.
 *
 * Never throws and never returns a success shape: before #2236 a synchronous
 * spawn throw escaped `runGit` entirely and its raw
 * `ENOENT ... posix_spawn 'git'` reached the user looking like a missing git
 * binary. git was never missing — the `cwd` was.
 */
function gitSpawnFailureResult(
	error: unknown,
	cwd: string,
	args: string[],
): GitResult {
	const operation = args[0] ?? 'command';
	let kind: GitSpawnFailureKind;
	let message: string;
	if (isSpawnCwdMissing(error, cwd)) {
		kind = 'cwd-missing';
		message = `git ${operation} could not start: working directory no longer exists: ${cwd}`;
	} else if (isSpawnCwdUnreadable(error, cwd)) {
		kind = 'cwd-unreadable';
		message = `git ${operation} could not start: working directory could not be inspected: ${cwd}`;
	} else {
		kind = 'spawn-failed';
		message = `git ${operation} could not start in ${cwd}: ${
			error instanceof Error ? error.message : String(error)
		}`;
	}
	return {
		exitCode: GIT_SPAWN_FAILURE_EXIT_CODE,
		stdout: '',
		stderr: message,
		spawnFailure: { kind, cwd, message },
	};
}

/**
 * Runs a git command via `_internals.bunSpawn` and returns the exit code,
 * captured stdout, and captured stderr.
 *
 * Every call uses:
 * - Array-form command (never shell-string)
 * - Explicit `cwd`
 * - `stdin: 'ignore'` (prevents Bun/Windows pipe hangs)
 * - `env: { LC_ALL: 'C' }` (ensures locale-independent English output)
 * - Bounded `timeout`
 * - Best-effort `proc.kill()` in `finally`
 *
 * #2236 F0a: the spawn call itself sits INSIDE the `try`. It used to sit
 * outside, so a synchronous spawn throw bypassed both the `try` and the
 * `finally`'s `proc.kill()`. `proc` is therefore declared before the `try`
 * and killed with `proc?.kill()`, or the timeout-kill guarantee would
 * silently regress for every caller.
 */
async function runGit(
	args: string[],
	cwd: string,
	timeoutMs = MERGE_TIMEOUT_MS,
): Promise<GitResult> {
	let proc: BunCompatSubprocess | undefined;
	try {
		proc = _internals.bunSpawn([_internals.resolveGitExecutable(), ...args], {
			cwd,
			timeout: timeoutMs,
			stdin: 'ignore' as const,
			stdout: 'pipe' as const,
			stderr: 'pipe' as const,
			env: { ...process.env, LC_ALL: 'C' },
			envOverrides: agentChildEnvOverrides(),
		});
		// The Bun path reports process-creation failure synchronously (now as a
		// value, not a throw); the Node path reports it asynchronously via the
		// `error` event. Check both sides of the await, and return before
		// touching the streams of a process that never existed.
		if (proc.spawnError) {
			return gitSpawnFailureResult(proc.spawnError, cwd, args);
		}
		const exitCode = await proc.exited;
		if (proc.spawnError) {
			return gitSpawnFailureResult(proc.spawnError, cwd, args);
		}
		const stdout = await proc.stdout.text();
		const stderr = await proc.stderr.text();
		return { exitCode, stdout, stderr };
	} catch (error) {
		// Defense in depth behind the chokepoint in `bunSpawn`: even if a future
		// spawn path throws again, the raw error is contained here and converted
		// into the typed failure result rather than escaping to a tool boundary.
		return gitSpawnFailureResult(error, cwd, args);
	} finally {
		try {
			proc?.kill();
		} catch {
			// best-effort — process may already be exited
		}
	}
}

/**
 * Parses conflicted file names from git merge/rebase/cherry-pick output.
 * Looks for lines matching "CONFLICT (content) Merge conflict in <path>"
 * and extracts the file path.
 */
function parseConflictFiles(output: string): string[] {
	const files: string[] = [];
	const lines = output.split('\n');
	for (const line of lines) {
		const match = line.match(/CONFLICT\b.*(?:Merge conflict in |in )(.+)/);
		if (match?.[1]) {
			files.push(match[1].trim());
		}
	}
	return files;
}

// ---------------------------------------------------------------------------
// Return-type interfaces
// ---------------------------------------------------------------------------

export interface MergeSuccess {
	merged: true;
	// Ephemeral landing shape — legitimately carries the internal
	// 'squash-unstaged' value; only persisted provenance structs exclude it.
	strategy: MergeStrategy;
}

export interface MergeConflict {
	conflict: true;
	files: string[];
	message: string;
}

export interface MergeFailure {
	error: string;
}

export interface CleanupSuccess {
	cleaned: true;
}

export interface CleanupFailure {
	error: string;
	partial?: boolean;
}

export interface ConflictInfo {
	files: string[];
	message: string;
	aborted: true;
}

export interface ConflictHandlingError {
	error: string;
	aborted: boolean;
}

// ---------------------------------------------------------------------------
// Progressive dirty-cleanup merge-back return types (DD-7)
// ---------------------------------------------------------------------------

export interface DirtyMergeSuccess {
	merged: true;
	strategy: MergeStrategy;
	autoCommitted: boolean;
	cleaned: boolean;
	/** True when a resumed operation was already present on the target. */
	reconciled?: boolean;
	/** Durable identity for the Git operation, when settlement tracking is enabled. */
	provenance?: MergeOperationProvenance;
}

export interface DirtyMergePartial {
	partial: true;
	stage: string;
	autoCommitted: boolean;
	cleaned: boolean;
	message: string;
	conflictFiles?: string[];
	/** #2508: stable machine-readable diagnostic code (e.g. SETTLEMENT_OVERLAP_BLOCKED). */
	code?: string;
	/** #2508: imperative recovery instruction in the ACTION[...] house style. */
	recoveryHint?: string;
	provenance?: MergeOperationProvenance;
}

export interface DirtyMergeFailure {
	failed: true;
	stage: string;
	message: string;
	provenance?: MergeOperationProvenance;
}

/**
 * Durable identity for a standard-worktree merge-back operation.
 *
 * `sourceHead` is captured after the lane's dirty state is auto-committed and
 * `targetHeadBefore` immediately before the merge starts. The stable
 * `operationId` is supplied by the durable background-delegation record.
 */
export interface MergeOperationProvenance {
	operationId: string;
	sourceHead: string;
	targetHeadBefore: string;
	branchName: string;
	/**
	 * Always the PASSED dispatch strategy, never the internal
	 * `'squash-unstaged'` landing value (#2508): this struct is persisted into
	 * the settlement WAL, whose schema only accepts the three legacy values.
	 */
	strategy: Exclude<MergeStrategy, 'squash-unstaged'>;
}

/**
 * Git object ids as written by `git rev-parse HEAD`: sha1 (40) today, sha256 (64)
 * under the sha256 object format. Abbreviated ids are deliberately rejected —
 * nothing in this codebase persists them. Constraining the shape also makes a
 * leading `-` structurally impossible for values later passed to git as
 * revisions, which matters because neither sink below passes a separator that
 * would protect one today: the `git log` call's `--` sits after the range and
 * separates pathspecs rather than options, and the
 * `git merge-base --is-ancestor` call passes the revision bare. (Both commands
 * would accept `--`/`--end-of-options` before the operand, so sink-side
 * hardening is also available; this pattern guards the value itself.)
 *
 * Owned here beside `MergeOperationProvenance` because this module defines the
 * struct whose head fields reach git argv; `workflow-wal-schema.ts` re-imports
 * it so the two validation surfaces for the same values cannot drift apart.
 */
export const GIT_OBJECT_ID_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

export type MergeReconciliationResult =
	| {
			landed: true;
			method: 'ancestry' | 'cherry-pick-trailer' | 'worktree-match';
	  }
	| {
			landed: false;
			error?: string;
	  };

/**
 * Detects an already-applied squash-unstaged landing (#2508). A squash landing
 * never advances HEAD, so the ancestry probe in `reconcileLandedMerge` can
 * never see it; recovery would re-enter the merge path and misread the
 * landing's own unstaged bytes as user work. Instead: every path where
 * `sourceHead` differs from HEAD must carry exactly `sourceHead`'s content in
 * the working tree (and index). Anything else — a user edit on an incoming
 * path, a missing added file, a resurrected deleted file, a quoted path git
 * escaped — keeps the result conservative (`landed: false`), which routes
 * recovery back to the overlap preflight and preserves the pre-existing
 * blocked behavior. Git probe failures surface as `error` so callers can
 * distinguish "not landed" from "cannot tell".
 */
async function matchesSourceHeadWorkingTree(
	primaryDir: string,
	sourceHead: string,
): Promise<MergeReconciliationResult> {
	// The landing applied exactly mergeBase..sourceHead's diff, so the
	// incoming set must be scoped to the merge base — HEAD..sourceHead would
	// wrongly include paths HEAD advanced past the base without the lane
	// ever touching them.
	const mergeBase = await runGit(
		['merge-base', 'HEAD', sourceHead],
		primaryDir,
	);
	if (mergeBase.exitCode !== 0) {
		return {
			landed: false,
			error:
				mergeBase.stderr.trim() ||
				`git merge-base exited ${mergeBase.exitCode}`,
		};
	}
	const incoming = await runGit(
		// --no-renames keeps statuses to A/M/D/T; a rename pair would otherwise
		// put a second tab inside the status field and corrupt the path parse.
		[
			'diff',
			'--name-status',
			'--no-renames',
			mergeBase.stdout.trim(),
			sourceHead,
			'--',
		],
		primaryDir,
	);
	if (incoming.exitCode !== 0) {
		return {
			landed: false,
			error:
				incoming.stderr.trim() ||
				incoming.stdout.trim() ||
				`git diff exited ${incoming.exitCode}`,
		};
	}
	for (const line of incoming.stdout.split('\n')) {
		if (!line) continue;
		const tabIndex = line.indexOf('\t');
		if (tabIndex < 0) continue;
		const status = line.slice(0, tabIndex);
		const filePath = line.slice(tabIndex + 1);
		// Quoted (non-ASCII / special-character) paths are treated as divergent:
		// un-escaping them here risks a false "landed", and declining keeps the
		// conservative block.
		if (filePath.startsWith('"')) return { landed: false };
		if (status === 'A') {
			const worktreePath = path.join(primaryDir, filePath);
			if (!fs.existsSync(worktreePath)) return { landed: false };
			const expected = await runGit(
				['rev-parse', `${sourceHead}:${filePath}`],
				primaryDir,
			);
			const actual = await runGit(['hash-object', '--', filePath], primaryDir);
			if (expected.exitCode !== 0 || actual.exitCode !== 0) {
				return {
					landed: false,
					error:
						expected.stderr.trim() ||
						actual.stderr.trim() ||
						`git content probe exited ${expected.exitCode}/${actual.exitCode}`,
				};
			}
			// hash-object applies the same clean filter that produced the blob,
			// so equality holds whenever the filters round-trip; a
			// non-round-tripping config degrades to {landed: false} (the old
			// blocked behavior), never to a false positive.
			if (actual.stdout.trim() !== expected.stdout.trim()) {
				return { landed: false };
			}
			continue;
		}
		// 'M' / 'T' / 'D': commit-vs-worktree diff spans staged and unstaged,
		// so a user who staged the landed bytes still reconciles, and a
		// deleted-in-lane path is landed exactly when it stays absent (a
		// resurrected file diverges and keeps the conservative block).
		const diff = await runGit(
			['diff', '--quiet', sourceHead, '--', filePath],
			primaryDir,
		);
		if (diff.exitCode !== 0) return { landed: false };
	}
	return { landed: true, method: 'worktree-match' };
}

/**
 * Immutable preserved-lane coordinates captured by the #2105 recovery
 * authority. This path deliberately consumes exact object ids rather than a
 * mutable branch ref, so a redispatch can recover the preserved lane even if
 * the lane branch later advances, rewinds, or is renamed.
 */
export interface ImmutableMergeRecoveryCoordinates {
	sourceBaseOid: string;
	sourceHeadOid: string;
	targetHeadOid: string;
	/**
	 * Persisted recovery identity — always one of the three legacy dispatch
	 * strategies, never the internal `'squash-unstaged'` landing value (#2508).
	 */
	strategy: Exclude<MergeStrategy, 'squash-unstaged'>;
}

export type ImmutableMergeRecoveryResult =
	| (MergeSuccess & {
			sourceCommitOrder?: string[];
			rewrittenCommitOrder?: string[];
	  })
	| (MergeConflict & { sourceCommitOrder?: string[] })
	| (MergeFailure & { sourceCommitOrder?: string[] });

export interface DirtyMergeOptions {
	/** Stable identifier allocated before the merge-back begins. */
	operationId?: string;
	/** Previously persisted provenance when resuming a `settling` operation. */
	resume?: MergeOperationProvenance;
	/**
	 * #2508: opt OUT of the squash-merge-unstaged default landing for a
	 * `'merge'` dispatch. Callers that own their own committed-merge cleanup
	 * (Lean Turbo merge-back) pass `true` to keep `git merge --no-edit`.
	 * `'rebase'` and `'cherry-pick'` always land committed regardless.
	 */
	commitLanding?: boolean;
	/**
	 * Epic v2 C3: message of the committed landing (only with
	 * `commitLanding` on a `'merge'` dispatch). When set, the lane lands as
	 * an explicit merge commit carrying this message (`git -c
	 * commit.gpgsign=false merge --no-ff --no-edit --no-verify -m <message>`)
	 * so the landing is identifiable in history. It is a protocol commit on
	 * the epic branch: repository commit hooks and signing apply when the
	 * user commits the epic's squash at close. Absent ⇒ the plain
	 * `git merge --no-edit` landing.
	 */
	landingCommitMessage?: string;
	/**
	 * Awaited after auto-commit and HEAD capture, but before the Git merge.
	 * A rejection fails closed without invoking the merge.
	 */
	onBeforeMerge?: (provenance: MergeOperationProvenance) => Promise<void>;
}

type PathCasePolicy = 'sensitive' | 'insensitive';

interface MergeOverlapSnapshot {
	targetHead: string;
	laneHead: string;
	mergeBase: string;
	indexDigest: string;
	statusDigest: string;
	incomingDigest: string;
	overlapPaths: string[];
}

function abortArgsForStrategy(strategy: MergeStrategy): string[] {
	return strategy === 'rebase'
		? ['rebase', '--abort']
		: strategy === 'cherry-pick'
			? ['cherry-pick', '--abort']
			: ['merge', '--abort'];
}

async function finalizeMergeStrategyResult<
	T extends {
		sourceCommitOrder?: string[];
		rewrittenCommitOrder?: string[];
	},
>(
	primaryDir: string,
	strategy: MergeStrategy,
	result: GitResult,
	metadata: T,
): Promise<(MergeSuccess & T) | (MergeConflict & T) | (MergeFailure & T)> {
	if (result.exitCode === 0) {
		return { merged: true, strategy, ...metadata };
	}

	const combinedOutput = `${result.stderr}\n${result.stdout}`;
	const hasConflict = /CONFLICT/i.test(combinedOutput);
	const operationState = await detectInProgressOperation(primaryDir);

	if (hasConflict || operationState.inProgress) {
		const abortResult = await runGit(
			abortArgsForStrategy(strategy),
			primaryDir,
		);
		if (abortResult.exitCode !== 0) {
			return {
				error: `${strategy} abort failed after a non-zero merge result: ${abortResult.stderr.trim() || abortResult.stdout.trim() || 'unknown abort failure'}`,
				...metadata,
			};
		}
		return {
			conflict: true,
			files: parseConflictFiles(combinedOutput),
			message:
				result.stderr.trim() ||
				result.stdout.trim() ||
				(operationState.inProgress
					? `${strategy} left an in-progress operation; it was aborted`
					: `${strategy} reported a conflict`),
			...metadata,
		};
	}

	return {
		error: result.stderr.trim() || result.stdout.trim(),
		...metadata,
	};
}

/**
 * Detect Git operation state independently of human-readable stderr. Git can
 * leave a sequencer or merge marker behind after applying some commits and
 * then failing for a non-conflict reason (for example an untracked-file
 * overwrite). Such state must be aborted before the caller can retry.
 */
async function detectInProgressOperation(
	primaryDir: string,
): Promise<{ inProgress: boolean }> {
	for (const marker of [
		'MERGE_HEAD',
		'CHERRY_PICK_HEAD',
		'rebase-merge',
		'rebase-apply',
		'sequencer',
	]) {
		const result = await runGit(
			['rev-parse', '--git-path', marker],
			primaryDir,
		);
		if (result.exitCode !== 0) continue;
		const rawPath = result.stdout.trim();
		if (!rawPath) continue;
		const markerPath = path.isAbsolute(rawPath)
			? rawPath
			: path.resolve(primaryDir, rawPath);
		if (fs.existsSync(markerPath)) return { inProgress: true };
	}
	return { inProgress: false };
}

interface PathNormalizationResult {
	normalized: string;
	display: string;
}

function currentPathCasePolicy(): PathCasePolicy {
	return _internals.platform === 'win32' ? 'insensitive' : 'sensitive';
}

function normalizeGitPath(
	rawPath: string,
	casePolicy: PathCasePolicy,
): PathNormalizationResult | null {
	if (rawPath.includes('\0')) {
		return null;
	}
	const slashNormalized = rawPath.replaceAll('\\', '/');
	const segments = slashNormalized.split('/');
	const normalizedSegments: string[] = [];
	const displaySegments: string[] = [];
	for (const segment of segments) {
		if (segment.length === 0 || segment === '.') {
			continue;
		}
		if (segment === '..') {
			return null;
		}
		displaySegments.push(segment);
		normalizedSegments.push(
			casePolicy === 'insensitive' ? segment.toLowerCase() : segment,
		);
	}
	if (displaySegments.length === 0) {
		return null;
	}
	return {
		normalized: normalizedSegments.join('/'),
		display: displaySegments.join('/'),
	};
}

function collapseOverlapPaths(paths: Iterable<string>): string[] {
	return Array.from(new Set(paths)).sort((a, b) => a.localeCompare(b));
}

function extractRecordPath(
	record: string,
	spacesToSkip: number,
): string | null {
	let cursor = 0;
	for (let index = 0; index < spacesToSkip; index++) {
		const next = record.indexOf(' ', cursor);
		if (next === -1) {
			return null;
		}
		cursor = next + 1;
	}
	return record.slice(cursor);
}

function parsePrimaryDirtyPaths(
	rawStatus: string,
	casePolicy: PathCasePolicy,
): { paths: Map<string, string> } | { error: string } {
	const paths = new Map<string, string>();
	const records = rawStatus.split('\0');
	for (let index = 0; index < records.length; index++) {
		const record = records[index];
		if (!record) {
			continue;
		}
		switch (record[0]) {
			case '1': {
				const path = extractRecordPath(record, 8);
				const normalized = path ? normalizeGitPath(path, casePolicy) : null;
				if (!normalized) {
					return { error: `Malformed porcelain v2 entry: ${record}` };
				}
				paths.set(normalized.normalized, normalized.display);
				break;
			}
			case '2': {
				const path = extractRecordPath(record, 9);
				const previousPath = records[++index];
				const normalizedPath = path ? normalizeGitPath(path, casePolicy) : null;
				const normalizedPrevious = previousPath
					? normalizeGitPath(previousPath, casePolicy)
					: null;
				if (!normalizedPath || !normalizedPrevious) {
					return {
						error: `Malformed porcelain v2 rename/copy entry: ${record}`,
					};
				}
				paths.set(normalizedPath.normalized, normalizedPath.display);
				paths.set(normalizedPrevious.normalized, normalizedPrevious.display);
				break;
			}
			case 'u': {
				const path = extractRecordPath(record, 10);
				const normalized = path ? normalizeGitPath(path, casePolicy) : null;
				if (!normalized) {
					return { error: `Malformed porcelain v2 unmerged entry: ${record}` };
				}
				paths.set(normalized.normalized, normalized.display);
				break;
			}
			case '?': {
				const normalized = normalizeGitPath(record.slice(2), casePolicy);
				if (!normalized) {
					return { error: `Malformed porcelain v2 untracked entry: ${record}` };
				}
				paths.set(normalized.normalized, normalized.display);
				break;
			}
			case '!':
				break;
			default:
				return { error: `Malformed porcelain v2 record kind: ${record}` };
		}
	}
	return { paths };
}

function parseIncomingPaths(
	rawDiff: string,
	casePolicy: PathCasePolicy,
): { paths: Map<string, string> } | { error: string } {
	const paths = new Map<string, string>();
	const records = rawDiff.split('\0');
	for (let index = 0; index < records.length; ) {
		const status = records[index++];
		if (!status) {
			continue;
		}
		if (status.startsWith('R') || status.startsWith('C')) {
			const fromPath = records[index++];
			const toPath = records[index++];
			const normalizedFrom = fromPath
				? normalizeGitPath(fromPath, casePolicy)
				: null;
			const normalizedTo = toPath ? normalizeGitPath(toPath, casePolicy) : null;
			if (!normalizedFrom || !normalizedTo) {
				return { error: `Malformed diff rename/copy entry: ${status}` };
			}
			paths.set(normalizedFrom.normalized, normalizedFrom.display);
			paths.set(normalizedTo.normalized, normalizedTo.display);
			continue;
		}
		const path = records[index++];
		const normalized = path ? normalizeGitPath(path, casePolicy) : null;
		if (!normalized) {
			return { error: `Malformed diff entry: ${status}` };
		}
		paths.set(normalized.normalized, normalized.display);
	}
	return { paths };
}

function pathsOverlap(left: string, right: string): boolean {
	return (
		left === right ||
		left.startsWith(`${right}/`) ||
		right.startsWith(`${left}/`)
	);
}

function buildOverlapPaths(
	dirtyPaths: Map<string, string>,
	incomingPaths: Map<string, string>,
): string[] {
	const collisions = new Set<string>();
	for (const dirtyNormalized of dirtyPaths.keys()) {
		for (const incomingNormalized of incomingPaths.keys()) {
			if (!pathsOverlap(dirtyNormalized, incomingNormalized)) {
				continue;
			}
			collisions.add(dirtyNormalized);
			collisions.add(incomingNormalized);
		}
	}
	return collapseOverlapPaths(collisions);
}

async function readVerifiedGitObjectId(
	cwd: string,
	ref: string,
	description: string,
): Promise<{ oid: string } | { error: string }> {
	const result = await runGit(['rev-parse', '--verify', `${ref}^0`], cwd);
	const oid = result.stdout.trim();
	if (result.exitCode !== 0 || !GIT_OBJECT_ID_PATTERN.test(oid)) {
		return {
			error: `Unable to verify ${description} for overlap preflight`,
		};
	}
	return { oid };
}

async function captureMergeOverlapSnapshot(
	primaryDir: string,
	branchName: string,
): Promise<{ snapshot: MergeOverlapSnapshot } | { error: string }> {
	const casePolicy = currentPathCasePolicy();
	const targetHead = await readVerifiedGitObjectId(
		primaryDir,
		'HEAD',
		'primary HEAD',
	);
	if ('error' in targetHead) {
		return targetHead;
	}
	const laneHead = await readVerifiedGitObjectId(
		primaryDir,
		branchName,
		'lane HEAD',
	);
	if ('error' in laneHead) {
		return laneHead;
	}
	const mergeBaseResult = await runGit(
		['merge-base', targetHead.oid, laneHead.oid],
		primaryDir,
	);
	const mergeBase = mergeBaseResult.stdout.trim();
	if (
		mergeBaseResult.exitCode !== 0 ||
		!GIT_OBJECT_ID_PATTERN.test(mergeBase)
	) {
		return {
			error: 'Unable to determine incoming lane changes for overlap preflight',
		};
	}
	const statusResult = await runGit(
		['status', '--porcelain=v2', '-z', '--untracked-files=all'],
		primaryDir,
	);
	if (statusResult.exitCode !== 0) {
		return {
			error: 'Unable to inspect primary dirty state for overlap preflight',
		};
	}
	const parsedStatus = parsePrimaryDirtyPaths(statusResult.stdout, casePolicy);
	if ('error' in parsedStatus) {
		return { error: parsedStatus.error };
	}
	const indexResult = await runGit(['ls-files', '--stage', '-z'], primaryDir);
	if (indexResult.exitCode !== 0) {
		return { error: 'Unable to inspect primary index for overlap preflight' };
	}
	const incomingResult = await runGit(
		[
			'diff',
			'--name-status',
			'-z',
			'--find-renames',
			`${mergeBase}..${laneHead.oid}`,
		],
		primaryDir,
	);
	if (incomingResult.exitCode !== 0) {
		return {
			error: 'Unable to inspect incoming lane paths for overlap preflight',
		};
	}
	const parsedIncoming = parseIncomingPaths(incomingResult.stdout, casePolicy);
	if ('error' in parsedIncoming) {
		return { error: parsedIncoming.error };
	}
	return {
		snapshot: {
			targetHead: targetHead.oid,
			laneHead: laneHead.oid,
			mergeBase,
			indexDigest: indexResult.stdout,
			statusDigest: statusResult.stdout,
			incomingDigest: incomingResult.stdout,
			overlapPaths: buildOverlapPaths(parsedStatus.paths, parsedIncoming.paths),
		},
	};
}

async function captureImmutableMergeOverlapSnapshot(
	primaryDir: string,
	coordinates: ImmutableMergeRecoveryCoordinates,
): Promise<{ snapshot: MergeOverlapSnapshot } | { error: string }> {
	const snapshot = await captureMergeOverlapSnapshot(
		primaryDir,
		coordinates.sourceHeadOid,
	);
	if ('error' in snapshot) return snapshot;
	if (
		snapshot.snapshot.laneHead !== coordinates.sourceHeadOid ||
		snapshot.snapshot.mergeBase !== coordinates.sourceBaseOid
	) {
		return {
			error:
				'Immutable recovery coordinates changed during overlap preflight; refusing merge-back',
		};
	}
	return snapshot;
}

function sameOverlapSnapshot(
	left: MergeOverlapSnapshot,
	right: MergeOverlapSnapshot,
): boolean {
	return (
		left.targetHead === right.targetHead &&
		left.laneHead === right.laneHead &&
		left.mergeBase === right.mergeBase &&
		left.indexDigest === right.indexDigest &&
		left.statusDigest === right.statusDigest &&
		left.incomingDigest === right.incomingDigest
	);
}

// ---------------------------------------------------------------------------
// Orphaned branch cleanup return types
// ---------------------------------------------------------------------------

export interface OrphanCleanupResult {
	removed: string[];
	skipped: string[];
	errors: Array<{ branch: string; error: string }>;
	/** #1657: lane branches skipped because a recovery record references them. */
	skippedRecoveryBranches: string[];
	/** #1657: set when the recovery-directory read errored and ALL lane-branch
	 * deletions were skipped this pass (fail-safe). */
	recoveryReadError?: boolean;
}

export interface OrphanCleanupOptions {
	/**
	 * Preserve branches that are not merged into HEAD. Interactive reset flows
	 * retain the historical force-delete default; unattended startup recovery
	 * sets this to true so a missing worktree cannot erase its only commits.
	 */
	preserveUnmerged?: boolean;
}

export interface StartupRecoveryResult {
	prunedWorktrees: boolean;
	remainingBranches: string[];
	warnings: string[];
}

// ---------------------------------------------------------------------------
// Exported functions
// ---------------------------------------------------------------------------

/**
 * Reads the merge strategy from the lean turbo configuration.
 *
 * Returns `config.merge_strategy` if set, otherwise defaults to `'merge'`.
 * This is a pure function — no subprocess calls.
 *
 * @param config - Lean turbo configuration.
 * @returns The merge strategy to use: `'merge'`, `'rebase'`, or `'cherry-pick'`.
 */
export function getMergeStrategy(config: {
	mergeStrategy?: Exclude<MergeStrategy, 'squash-unstaged'>;
	merge_strategy?: Exclude<MergeStrategy, 'squash-unstaged'>;
}): Exclude<MergeStrategy, 'squash-unstaged'> {
	// Config only ever carries the three persisted strategy values; the
	// internal 'squash-unstaged' landing mode is produced by
	// attemptMergeBackFromDirty's remap, never by configuration (#2508).
	return config.mergeStrategy ?? config.merge_strategy ?? 'merge';
}

/**
 * Index and working-tree state taken right before `git merge --squash` runs.
 * A failed squash is restored by comparing against this snapshot rather than
 * by trusting git's output text.
 */
interface SquashStateSnapshot {
	/** Every index record (`mode oid stage`) for each path in the whole index. */
	index: Map<string, string>;
	/** Incoming path -> blob oid, `absent`, or `other` (directory, symlink). */
	worktree: Map<string, string>;
	/**
	 * Fingerprint of every path outside the incoming paths that differs from
	 * HEAD, plus every assume-unchanged entry. git's failed rollback can rewrite
	 * these too. Report-only: an `unreadable` marker never blocks a squash.
	 */
	dirty: Map<string, string>;
}

/** Paths per `hash-object` call. */
const FINGERPRINT_BATCH = 200;
/**
 * Characters of path text per `hash-object` call. Windows caps a command line
 * near 32K, so long paths close a batch before the path count does.
 */
const FINGERPRINT_ARG_BUDGET = 24_000;

async function hashWorktreeFiles(
	primaryDir: string,
	files: string[],
): Promise<string[] | string> {
	const hashed = await runGit(['hash-object', '--', ...files], primaryDir);
	if (hashed.exitCode !== 0)
		return `hash-object: ${
			hashed.stderr.trim() ||
			hashed.stdout.trim() ||
			`git exited ${hashed.exitCode}`
		}`;
	const oids = hashed.stdout.split(/\r?\n/).filter(Boolean);
	return oids.length === files.length
		? oids
		: 'hash-object: unexpected output length';
}

/**
 * Fingerprints working-tree files: blob oid, `absent` (missing or behind a
 * file), `other` (directory, symlink), or `unreadable`. The default fails
 * closed with a description, which the restore needs for the incoming paths.
 * `tolerant` marks an unreadable file `unreadable` and keeps the rest.
 */
async function fingerprintWorktreePaths(
	primaryDir: string,
	paths: string[],
	tolerant = false,
): Promise<Map<string, string> | string> {
	const fingerprints = new Map<string, string>();
	const regular: string[] = [];
	for (const p of paths) {
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(path.join(primaryDir, p));
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ENOENT' || code === 'ENOTDIR') {
				fingerprints.set(p, 'absent');
				continue;
			}
			if (!tolerant)
				return `worktree stat for ${p}: ${(error as Error).message}`;
			fingerprints.set(p, 'unreadable');
			continue;
		}
		if (stat.isFile()) regular.push(p);
		else fingerprints.set(p, 'other');
	}
	const batches: string[][] = [];
	let batch: string[] = [];
	let length = 0;
	for (const p of regular) {
		if (
			batch.length > 0 &&
			(batch.length >= FINGERPRINT_BATCH ||
				length + p.length + 1 > FINGERPRINT_ARG_BUDGET)
		) {
			batches.push(batch);
			batch = [];
			length = 0;
		}
		batch.push(p);
		length += p.length + 1;
	}
	if (batch.length > 0) batches.push(batch);
	for (const current of batches) {
		const oids = await hashWorktreeFiles(primaryDir, current);
		if (typeof oids !== 'string') {
			for (const [index, p] of current.entries())
				fingerprints.set(p, oids[index]);
			continue;
		}
		if (!tolerant) return oids;
		// Retry one at a time so a single unreadable file cannot hide the others.
		for (const p of current) {
			const single = await hashWorktreeFiles(primaryDir, [p]);
			fingerprints.set(
				p,
				typeof single === 'string' ? 'unreadable' : single[0],
			);
		}
	}
	return fingerprints;
}

function unmergedIndexPaths(index: Map<string, string>): Set<string> {
	const unmerged = new Set<string>();
	for (const [name, records] of index) {
		if (records.split('\n').some((record) => !record.endsWith(' 0')))
			unmerged.add(name);
	}
	return unmerged;
}

async function takeSquashStateSnapshot(
	primaryDir: string,
	incomingPaths: string[],
): Promise<SquashStateSnapshot | string> {
	const describe = (result: GitResult, operation: string): string =>
		`${operation}: ${
			result.stderr.trim() ||
			result.stdout.trim() ||
			`git exited ${result.exitCode}`
		}`;
	const listing = await runGit(['ls-files', '-s', '-z'], primaryDir);
	if (listing.exitCode !== 0) return describe(listing, 'index listing');
	const index = new Map<string, string>();
	for (const record of listing.stdout.split('\0')) {
		const tab = record.indexOf('\t');
		if (tab < 0) continue;
		const name = record.slice(tab + 1);
		const entry = record.slice(0, tab);
		index.set(name, index.has(name) ? `${index.get(name)}\n${entry}` : entry);
	}
	const worktree = await fingerprintWorktreePaths(primaryDir, incomingPaths);
	if (typeof worktree === 'string') return worktree;
	// Against HEAD, not the index: a staged-only change or a staged deletion of a
	// committed file must be covered too.
	const differing = await runGit(
		['diff', '--name-only', '--no-renames', '-z', 'HEAD'],
		primaryDir,
	);
	if (differing.exitCode !== 0) return describe(differing, 'HEAD diff listing');
	const flagged = await runGit(['ls-files', '-v', '-z'], primaryDir);
	if (flagged.exitCode !== 0) return describe(flagged, 'index tag listing');
	const incoming = new Set(incomingPaths);
	const outside = new Set<string>();
	for (const name of differing.stdout.split('\0')) {
		if (name !== '' && !incoming.has(name)) outside.add(name);
	}
	for (const record of flagged.stdout.split('\0')) {
		// A lowercase tag marks an assume-unchanged entry. git's rollback rewrites
		// those too, and they never show up in a diff.
		if (!/^[a-z] /.test(record)) continue;
		const name = record.slice(2);
		if (!incoming.has(name)) outside.add(name);
	}
	const dirty = await fingerprintWorktreePaths(primaryDir, [...outside], true);
	if (typeof dirty === 'string') return dirty;
	return { index, worktree, dirty };
}

/**
 * Restores a failed `git merge --squash --no-commit` by comparing the incoming
 * paths against the snapshot taken just before the squash. Only state the squash
 * changed is touched, so a user's own edit made in that window is kept:
 *   - a path whose index entry changed was staged or unmerged by the squash;
 *   - a tracked path whose index entry did not change, but whose working tree
 *     did, is restored only when git's own rollback failed and left it absent
 *     or holding exactly the lane blob (both are recoverable). Any other
 *     working-tree edit is the user's and is reported, never overwritten;
 *   - a lane-added path is removed only when its bytes are exactly the lane blob,
 *     re-checked immediately before removal.
 * Index changes and unstaged working-tree changes outside the incoming paths,
 * and unmerged entries the squash created, are reported, never restored.
 *
 * @returns `null` when nothing the squash wrote is left behind, otherwise a
 *   description of what could not be restored.
 */
async function restoreFailedSquashPaths(
	primaryDir: string,
	branchName: string,
	incomingPaths: string[],
	before: SquashStateSnapshot,
): Promise<string | null> {
	const describe = (result: GitResult, operation: string): string =>
		`${operation}: ${
			result.stderr.trim() ||
			result.stdout.trim() ||
			`git exited ${result.exitCode}`
		}`;
	const after = await takeSquashStateSnapshot(primaryDir, incomingPaths);
	if (typeof after === 'string') return after;
	const incoming = new Set(incomingPaths);
	const reported: string[] = [];
	const indexChanged = new Set<string>();
	const indexNames = new Set([...before.index.keys(), ...after.index.keys()]);
	for (const name of indexNames) {
		if (incoming.has(name)) continue;
		if (before.index.get(name) !== after.index.get(name)) {
			reported.push(`changed outside the incoming paths: ${name}`);
			indexChanged.add(name);
		}
	}
	const headListing = await runGit(
		['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', ...incomingPaths],
		primaryDir,
	);
	if (headListing.exitCode !== 0) return describe(headListing, 'HEAD listing');
	const headTypes = new Map<string, string>();
	for (const record of headListing.stdout.split('\0')) {
		const tab = record.indexOf('\t');
		if (tab < 0) continue;
		const [, type] = record.slice(0, tab).split(' ');
		headTypes.set(record.slice(tab + 1), type);
	}
	const laneListing = await runGit(
		[
			'--literal-pathspecs',
			'ls-tree',
			'-z',
			branchName,
			'--',
			...incomingPaths,
		],
		primaryDir,
	);
	// A failed lane listing does not stop the restore: without lane bytes no
	// lane-added file can be proven, so every such file is kept and reported.
	const laneBlobs = new Map<string, string>();
	if (laneListing.exitCode !== 0)
		reported.push(describe(laneListing, 'lane listing'));
	const laneRecords =
		laneListing.exitCode === 0 ? laneListing.stdout.split('\0') : [];
	for (const record of laneRecords) {
		const tab = record.indexOf('\t');
		if (tab < 0) continue;
		const [mode, type, oid] = record.slice(0, tab).split(' ');
		if (type === 'blob' && mode !== '120000' && oid)
			laneBlobs.set(record.slice(tab + 1), oid);
	}
	const changed: string[] = [];
	for (const p of incomingPaths) {
		if (before.index.get(p) !== after.index.get(p)) {
			changed.push(p);
			continue;
		}
		if (before.worktree.get(p) === after.worktree.get(p)) continue;
		if (headTypes.get(p) !== 'blob') {
			changed.push(p);
			continue;
		}
		// A tracked path the squash changed without touching its index entry: git's
		// own rollback failed (absent, or left the lane bytes), or the user edited it.
		const state = after.worktree.get(p);
		if (
			state === 'absent' ||
			(state !== 'other' && state === laneBlobs.get(p))
		) {
			changed.push(p);
		} else {
			reported.push(
				`left in place (working tree changed without an index change): ${p}`,
			);
		}
	}
	if (changed.length > 0) {
		const trackedBlobs = changed.filter((p) => headTypes.get(p) === 'blob');
		const absentFromHead = changed.filter((p) => !headTypes.has(p));
		for (const p of changed) {
			const type = headTypes.get(p);
			// A tree or submodule in HEAD is never checked out here: a directory
			// checkout would restore its whole subtree.
			if (type !== undefined && type !== 'blob')
				reported.push(`not restored (directory or submodule in HEAD): ${p}`);
		}
		const restorable = [...trackedBlobs, ...absentFromHead];
		if (restorable.length > 0) {
			const reset = await runGit(
				['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', ...restorable],
				primaryDir,
			);
			if (reset.exitCode !== 0) return describe(reset, 'index reset');
		}
		if (trackedBlobs.length > 0) {
			const checkout = await runGit(
				[
					'--literal-pathspecs',
					'checkout',
					'-q',
					'HEAD',
					'--',
					...trackedBlobs,
				],
				primaryDir,
			);
			if (checkout.exitCode !== 0) return describe(checkout, 'checkout');
		}
		const candidates: string[] = [];
		for (const p of absentFromHead) {
			const state = after.worktree.get(p);
			if (state === 'other')
				reported.push(`left in place (not a regular file): ${p}`);
			else if (state !== 'absent') candidates.push(p);
		}
		for (const p of candidates) {
			if (laneBlobs.get(p) !== after.worktree.get(p)) {
				reported.push(`left in place (not the exact lane bytes): ${p}`);
				continue;
			}
			// Re-hash right before removal: the match above was taken earlier, and a
			// concurrent writer may have replaced the file since.
			const current = await runGit(['hash-object', '--', p], primaryDir);
			if (
				current.exitCode !== 0 ||
				current.stdout.trim() !== laneBlobs.get(p)
			) {
				reported.push(`left in place (changed since it was checked): ${p}`);
				continue;
			}
			try {
				fs.unlinkSync(path.join(primaryDir, p));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
					reported.push(`could not remove ${p}: ${(error as Error).message}`);
			}
		}
	}
	// git's failed rollback rewrites the whole tree, so unstaged files outside the
	// incoming paths are compared as well. Such a change is reported, never restored:
	// nothing proves the pre-squash bytes are the squash's to revert.
	const dirtyNames = new Set([...before.dirty.keys(), ...after.dirty.keys()]);
	for (const name of dirtyNames) {
		if (
			!indexChanged.has(name) &&
			before.dirty.get(name) !== after.dirty.get(name)
		)
			reported.push(
				`working tree outside the incoming paths changed during the failed squash: ${name}`,
			);
	}
	// Unmerged entries are checked across the whole index: a rename target or a
	// directory-versus-file clash outside the incoming paths is still the squash's
	// output. Entries already unmerged before the squash are not ours.
	const remaining = await runGit(['ls-files', '-u', '-z'], primaryDir);
	if (remaining.exitCode !== 0)
		return describe(remaining, 'unmerged listing after restore');
	const unmergedBefore = unmergedIndexPaths(before.index);
	for (const record of remaining.stdout.split('\0')) {
		const tab = record.indexOf('\t');
		if (tab < 0) continue;
		const name = record.slice(tab + 1);
		if (!unmergedBefore.has(name)) reported.push(`unmerged: ${name}`);
	}
	const unique = [...new Set(reported)];
	return unique.length === 0 ? null : `not restored: ${unique.join('; ')}`;
}

/**
 * Stable code on every #4217 "empty lane still holds work" refusal, so callers
 * and operators can branch on it instead of parsing prose.
 */
export const EMPTY_LANE_UNMERGED_WORK = 'EMPTY_LANE_UNMERGED_WORK';

/**
 * Every refusal names how to continue. A probe error is not proof of work, but
 * the lane cannot be released until the check succeeds.
 */
const EMPTY_LANE_PROBE_ERROR_HINT =
	' Fix the git error above (for example a stale lock file or a permission problem), then retry; the lane stays preserved until the check succeeds.';

function emptyLaneRefusal(detail: string, hint: string): string {
	return `${EMPTY_LANE_UNMERGED_WORK}: ${detail}. The lane was not marked landed, and its worktree is preserved.${hint}`;
}

interface WorktreeListRecord {
	path: string;
	/** `refs/heads/<name>` when a branch is checked out; null when detached. */
	ref: string | null;
}

/** Parses `git worktree list --porcelain` (no `-z`: CI spans older git). */
function parseWorktreeList(stdout: string): WorktreeListRecord[] {
	const records: WorktreeListRecord[] = [];
	let current: WorktreeListRecord | undefined;
	for (const rawLine of `${stdout}\n`.split('\n')) {
		const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
		if (line.startsWith('worktree ')) {
			current = { path: line.slice('worktree '.length), ref: null };
			records.push(current);
		} else if (current && line.startsWith('branch ')) {
			current.ref = line.slice('branch '.length);
		}
	}
	return records;
}

/**
 * Comparable identity for a worktree path: the real path (so git's
 * forward-slash, long-name form and the caller's form agree), with forward
 * slashes and case-folded on Windows. `null` means the path does not exist.
 * When the real path cannot be resolved for any other reason the lexical,
 * normalised path is used instead (the `src/worktree/core.ts` collision-check
 * behaviour): it still matches the same spelling, and a miss fails closed as
 * an unregistered directory.
 */
async function worktreePathKey(candidate: string): Promise<string | null> {
	const absolute = path.resolve(candidate);
	let resolved: string;
	try {
		resolved = await _internals.realpath(absolute);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return null;
		resolved = absolute;
	}
	if (_internals.platform !== 'win32') {
		return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
	}
	const slashed = resolved.replace(/\\/g, '/').toLowerCase();
	return /^[a-z]:\/$/.test(slashed) ? slashed : slashed.replace(/\/+$/, '');
}

/**
 * #4217 follow-up: an empty commit range proves only that the lane BRANCH has
 * nothing to replay, not that the lane holds no work. A failed dirty-lane
 * auto-commit (rejecting pre-commit hook, broken gpgsign) leaves the work
 * STAGED in the lane worktree, and commits made on a DETACHED lane HEAD are
 * not on the lane branch at all. Reporting such a lane as merged or landed lets
 * callers force-remove the worktree and lose that work.
 *
 * Returns clean only when:
 * - the lane worktree PATH (when known) is either absent from disk, or is a
 *   registered worktree with the lane branch checked out (a detached HEAD or
 *   another branch is never clean; an existing but unregistered directory is
 *   never clean), and
 * - neither that worktree nor any other worktree with the lane branch checked
 *   out holds tracked, staged, or non-ignored untracked changes when requested.
 *
 * A worktree whose directory is gone (`cwd-missing`, the #2236 F0b case) has no
 * working tree left to lose and counts as clean. Every probe error fails closed.
 */
async function probeEmptyLaneWork(
	primaryDir: string,
	branchName: string,
	laneWorktreePath?: string,
	expectedSourceHead?: string,
	includeUntracked = true,
): Promise<
	{ clean: true; laneHead: string } | { clean: false; message: string }
> {
	const laneRef = branchName.startsWith('refs/heads/')
		? branchName
		: `refs/heads/${branchName}`;
	const laneBranch = laneRef.slice('refs/heads/'.length);
	const list = await runGit(
		['-c', 'core.quotepath=false', 'worktree', 'list', '--porcelain'],
		primaryDir,
	);
	if (list.exitCode !== 0) {
		return {
			clean: false,
			message: emptyLaneRefusal(
				`could not list worktrees to verify lane branch "${laneBranch}" (${
					list.stderr.trim() || `git exited ${list.exitCode}`
				})`,
				EMPTY_LANE_PROBE_ERROR_HINT,
			),
		};
	}
	const records = parseWorktreeList(list.stdout);
	if (records.length === 0 || records.some((record) => !record.path)) {
		return {
			clean: false,
			message: emptyLaneRefusal(
				'worktree list output was empty or malformed',
				EMPTY_LANE_PROBE_ERROR_HINT,
			),
		};
	}
	/** git's path for each worktree to inspect -> the path to report. */
	const toInspect = new Map<string, string>();
	for (const record of records) {
		if (record.ref === laneRef) toInspect.set(record.path, record.path);
	}
	if (laneWorktreePath !== undefined) {
		const laneKey = await worktreePathKey(laneWorktreePath);
		if (laneKey === null) {
			const missingProof = await runGit(
				['rev-parse', '--git-dir'],
				laneWorktreePath,
			);
			if (missingProof.spawnFailure?.kind !== 'cwd-missing') {
				return {
					clean: false,
					message: emptyLaneRefusal(
						`could not prove lane worktree "${laneWorktreePath}" is missing`,
						EMPTY_LANE_PROBE_ERROR_HINT,
					),
				};
			}
		} else {
			let matched: WorktreeListRecord | undefined;
			for (const record of records) {
				const recordKey = await worktreePathKey(record.path);
				if (recordKey === laneKey) {
					matched = record;
					break;
				}
			}
			if (matched === undefined) {
				return {
					clean: false,
					message: emptyLaneRefusal(
						`lane worktree "${laneWorktreePath}" exists but is not a registered worktree of this repository, so its contents cannot be verified`,
						` Inspect "${laneWorktreePath}"; if it holds nothing you need, delete it, then retry.`,
					),
				};
			}
			if (matched.ref !== laneRef) {
				return {
					clean: false,
					message: emptyLaneRefusal(
						`lane worktree "${laneWorktreePath}" is not on lane branch "${laneBranch}" (${
							matched.ref === null
								? 'detached HEAD'
								: `it has ${matched.ref} checked out`
						}); commits made there are not on the lane branch`,
						` Check out lane branch "${laneBranch}" in "${laneWorktreePath}" after merging or cherry-picking onto it any commits made there, or land those commits on the target yourself and discard them in the lane, then retry.`,
					),
				};
			}
			toInspect.set(matched.path, laneWorktreePath);
		}
	}
	const laneHeadResult = await readLaneBranchHead(laneBranch, primaryDir);
	let laneHead: string;
	if (
		laneHeadResult.exitCode === 0 &&
		laneHeadResult.spawnFailure === undefined
	) {
		laneHead = laneHeadResult.stdout.trim();
		if (!GIT_OBJECT_ID_PATTERN.test(laneHead)) {
			return {
				clean: false,
				message: emptyLaneRefusal(
					`lane branch "${laneBranch}" returned a malformed commit id`,
					EMPTY_LANE_PROBE_ERROR_HINT,
				),
			};
		}
	} else if (
		laneHeadResult.exitCode === 1 &&
		laneHeadResult.spawnFailure === undefined &&
		toInspect.size === 0 &&
		expectedSourceHead !== undefined &&
		GIT_OBJECT_ID_PATTERN.test(expectedSourceHead)
	) {
		const sourceLanded = await runGit(
			['merge-base', '--is-ancestor', expectedSourceHead, 'HEAD'],
			primaryDir,
		);
		if (
			sourceLanded.exitCode !== 0 ||
			sourceLanded.spawnFailure !== undefined
		) {
			return {
				clean: false,
				message: emptyLaneRefusal(
					`lane branch "${laneBranch}" is absent and recorded source ${expectedSourceHead} is not proven on the target`,
					EMPTY_LANE_PROBE_ERROR_HINT,
				),
			};
		}
		return { clean: true, laneHead: expectedSourceHead };
	} else {
		return {
			clean: false,
			message: emptyLaneRefusal(
				`could not read lane branch "${laneBranch}" (${laneHeadResult.stderr.trim() || `git exited ${laneHeadResult.exitCode}`})`,
				EMPTY_LANE_PROBE_ERROR_HINT,
			),
		};
	}
	if (
		expectedSourceHead !== undefined &&
		(!GIT_OBJECT_ID_PATTERN.test(expectedSourceHead) ||
			laneHead !== expectedSourceHead)
	) {
		const movedTipLanded = await runGit(
			['merge-base', '--is-ancestor', laneHead, 'HEAD'],
			primaryDir,
		);
		if (
			movedTipLanded.exitCode !== 0 ||
			movedTipLanded.spawnFailure !== undefined
		) {
			const unlandedTip =
				GIT_OBJECT_ID_PATTERN.test(expectedSourceHead) &&
				movedTipLanded.exitCode === 1 &&
				movedTipLanded.spawnFailure === undefined;
			return {
				clean: false,
				message: emptyLaneRefusal(
					`lane branch "${laneBranch}" is at ${laneHead}, not recorded source ${expectedSourceHead}, and the observed tip is not proven on the target`,
					unlandedTip
						? ` Merge lane branch "${laneBranch}" into the target, or reset it to ${expectedSourceHead}, then retry.`
						: EMPTY_LANE_PROBE_ERROR_HINT,
				),
			};
		}
	}
	for (const [laneDir, shownPath] of toInspect) {
		const gitDirProbe = await runGit(['rev-parse', '--git-dir'], laneDir);
		if (gitDirProbe.spawnFailure?.kind === 'cwd-missing') continue;
		if (gitDirProbe.exitCode !== 0 || gitDirProbe.spawnFailure !== undefined) {
			return {
				clean: false,
				message: emptyLaneRefusal(
					`could not inspect registered lane worktree "${shownPath}" (${gitDirProbe.stderr.trim() || `git exited ${gitDirProbe.exitCode}`})`,
					EMPTY_LANE_PROBE_ERROR_HINT,
				),
			};
		}
		const symbolicHead = await runGit(
			['symbolic-ref', '--quiet', 'HEAD'],
			laneDir,
		);
		if (
			symbolicHead.exitCode !== 0 ||
			symbolicHead.spawnFailure !== undefined ||
			symbolicHead.stdout.trim() !== laneRef
		) {
			return {
				clean: false,
				message: emptyLaneRefusal(
					`lane worktree "${shownPath}" is detached or checked out on a different branch`,
					EMPTY_LANE_PROBE_ERROR_HINT,
				),
			};
		}
		const worktreeHead = await runGit(
			['rev-parse', '--verify', 'HEAD^{commit}'],
			laneDir,
		);
		if (
			worktreeHead.exitCode !== 0 ||
			worktreeHead.spawnFailure !== undefined ||
			worktreeHead.stdout.trim() !== laneHead
		) {
			return {
				clean: false,
				message: emptyLaneRefusal(
					`lane worktree "${shownPath}" HEAD does not match lane branch "${laneBranch}"`,
					EMPTY_LANE_PROBE_ERROR_HINT,
				),
			};
		}
		const status = await runGit(
			[
				'--no-optional-locks',
				'status',
				'--porcelain=v1',
				'-z',
				`--untracked-files=${includeUntracked ? 'all' : 'no'}`,
			],
			laneDir,
		);
		if (status.exitCode !== 0) {
			return {
				clean: false,
				message: emptyLaneRefusal(
					`could not inspect lane worktree "${shownPath}" (${
						status.stderr.trim() || `git exited ${status.exitCode}`
					})`,
					EMPTY_LANE_PROBE_ERROR_HINT,
				),
			};
		}
		if (status.stdout.length > 0) {
			return {
				clean: false,
				message: emptyLaneRefusal(
					`lane worktree "${shownPath}" (branch "${laneBranch}") holds tracked, staged, or non-ignored untracked changes`,
					` Discard those changes, or commit them and merge lane branch "${laneBranch}" into the target yourself, then retry.`,
				),
			};
		}
	}
	return { clean: true, laneHead };
}

/**
 * Verifies that a lane's physical checkout still reflects its registered
 * branch and contains no tracked or non-ignored untracked work before a
 * landing or successful reconciliation is accepted.
 *
 * A moved branch tip is accepted only when the observed tip is already on the
 * current target, preserving the #4217 recovery case without discarding newer
 * lane commits.
 */
export async function verifyLaneWorktreeForLanding(
	primaryDir: string,
	worktreePath: string,
	branchName: string,
	expectedSourceHead?: string,
): Promise<
	{ safe: true; laneHead: string } | { safe: false; message: string }
> {
	const probe = await probeEmptyLaneWork(
		primaryDir,
		branchName,
		worktreePath,
		expectedSourceHead,
		true,
	);
	return probe.clean
		? { safe: true, laneHead: probe.laneHead }
		: { safe: false, message: probe.message };
}

async function verifyReconciledLaneWorktree(
	primaryDir: string,
	provenance: MergeOperationProvenance,
	laneWorktreePath?: string,
): Promise<string | null> {
	const probe = await probeEmptyLaneWork(
		primaryDir,
		provenance.branchName,
		laneWorktreePath,
		provenance.sourceHead,
		true,
	);
	return probe.clean ? null : probe.message;
}

/**
 * #4217 follow-up: an ancestry answer proves the recorded source head is
 * reachable, not that later lane work landed. Refuse a moved tip that is not
 * itself on the target, and refuse staged, unstaged, or untracked work left in
 * a lane worktree. Returns the refusal message, or null when no lane work
 * remains to lose.
 */
async function laneWorkLandingRefusal(
	primaryDir: string,
	provenance: Pick<
		MergeOperationProvenance,
		'sourceHead' | 'targetHeadBefore' | 'branchName'
	>,
	laneWorktreePath: string | undefined,
): Promise<string | null> {
	const tip = await readLaneBranchHead(provenance.branchName, primaryDir);
	const tipAbsent = tip.spawnFailure === undefined && tip.exitCode === 1;
	if (!tipAbsent) {
		if (tip.spawnFailure !== undefined || tip.exitCode !== 0) {
			return emptyLaneRefusal(
				`could not read lane branch "${provenance.branchName}" (${
					tip.stderr.trim() || `git exited ${tip.exitCode}`
				})`,
				EMPTY_LANE_PROBE_ERROR_HINT,
			);
		}
		const tipOid = tip.stdout.trim();
		if (tipOid !== provenance.sourceHead) {
			// A moved tip is safe only once it is itself reachable from HEAD
			// (for example the user committed the lane work and merged the lane
			// branch); otherwise its new commits would be lost with the branch.
			const tipLanded = await runGit(
				['merge-base', '--is-ancestor', tipOid, 'HEAD'],
				primaryDir,
			);
			if (tipLanded.exitCode === 1) {
				return emptyLaneRefusal(
					`lane branch "${provenance.branchName}" moved from the recorded source ${provenance.sourceHead} to ${tipOid} after the merge-back was recorded, and ${tipOid} is not on the target`,
					` Merge lane branch "${provenance.branchName}" into the target, or reset it to ${provenance.sourceHead}, then retry.`,
				);
			}
			if (tipLanded.exitCode !== 0) {
				return emptyLaneRefusal(
					`could not determine whether moved lane branch "${provenance.branchName}" (${tipOid}) is on the target (${
						tipLanded.stderr.trim() || `git exited ${tipLanded.exitCode}`
					})`,
					EMPTY_LANE_PROBE_ERROR_HINT,
				);
			}
		}
	}
	let sourceHasCommitsBeyondRecordedBase = false;
	if (provenance.sourceHead !== provenance.targetHeadBefore) {
		const sourceInRecordedBase = await runGit(
			[
				'merge-base',
				'--is-ancestor',
				provenance.sourceHead,
				provenance.targetHeadBefore,
			],
			primaryDir,
		);
		if (
			sourceInRecordedBase.spawnFailure !== undefined ||
			(sourceInRecordedBase.exitCode !== 0 &&
				sourceInRecordedBase.exitCode !== 1)
		) {
			return emptyLaneRefusal(
				`could not determine whether lane branch "${provenance.branchName}" contributed commits (${sourceInRecordedBase.stderr.trim() || `git exited ${sourceInRecordedBase.exitCode}`})`,
				EMPTY_LANE_PROBE_ERROR_HINT,
			);
		}
		sourceHasCommitsBeyondRecordedBase = sourceInRecordedBase.exitCode === 1;
	}
	// Empty lanes have no committed source, so all remaining work is outside
	// the recorded landing. For non-empty lanes, tracked/staged edits are still
	// refused here; nonignored untracked files are checked at the immediate
	// cleanup boundary, where refusing them leaves a committed WAL retryable.
	const probe = await probeEmptyLaneWork(
		primaryDir,
		provenance.branchName,
		laneWorktreePath,
		provenance.sourceHead,
		!sourceHasCommitsBeyondRecordedBase,
	);
	return probe.clean ? null : probe.message;
}

/**
 * Refusal for lane commits that would put a root `node_modules` symlink into
 * the primary checkout. A `deps_strategy: link` link points at the primary's
 * own `node_modules`, so landing it replaces that directory with a link to
 * itself, and a `.gitignore` entry of `node_modules/` does not protect it. A
 * coder can stage or commit the link itself, so this is checked at the merge.
 */
async function dependencyLinkRefusal(
	primaryDir: string,
	ref: string,
	strategy: MergeStrategy,
): Promise<string | null> {
	if (!fs.existsSync(path.join(primaryDir, 'node_modules'))) return null;
	const treeEntry = ['ls-tree', 'HEAD', '--', 'node_modules'];
	const primary = await runGit(treeEntry, primaryDir);
	if (primary.exitCode === 0 && primary.stdout.startsWith('120000')) {
		return null;
	}
	// merge and squash apply the tip tree; rebase and cherry-pick replay every
	// commit, so a link added and later removed still reaches the checkout.
	const replays = strategy === 'rebase' || strategy === 'cherry-pick';
	const lane = await runGit(
		replays
			? [
					'log',
					'--raw',
					'--no-renames',
					'--format=',
					`HEAD..${ref}`,
					'--',
					'node_modules',
				]
			: ['ls-tree', ref, '--', 'node_modules'],
		primaryDir,
	);
	if (primary.exitCode !== 0 || lane.exitCode !== 0) {
		return `cannot verify that ${ref} leaves the primary node_modules in place: ${(primary.stderr || lane.stderr).trim()}`;
	}
	const addsLink = replays
		? /^:\d{6} 120000 /m.test(lane.stdout)
		: lane.stdout.startsWith('120000');
	return addsLink
		? `lane commits add a root node_modules symlink, which would replace the project's node_modules; remove it from the lane's commits (${ref}) and retry`
		: null;
}

/**
 * Merges a lane branch back into the primary worktree using the specified
 * strategy.
 *
 * On conflict, automatically aborts the in-progress merge/rebase/cherry-pick
 * to restore the working tree to a clean state, then returns conflict details.
 *
 * @param primaryDir - The main project root (cwd for all git commands).
 * @param branchName - The lane branch name (e.g. `swarm-lane/<sessionId>/<laneId>`).
 * @param strategy   - Merge strategy to use.
 * @returns Discriminated union: success, conflict, or failure.
 */
export async function mergeLaneBranch(
	primaryDir: string,
	branchName: string,
	strategy: MergeStrategy,
	/** Epic v2 C3: explicit merge-commit message (see `DirtyMergeOptions`). */
	commitMessage?: string,
	/**
	 * #4217 follow-up: the lane worktree path, when the caller knows it. The
	 * empty cherry-pick guard then also requires that path to be on the lane
	 * branch (a detached HEAD's commits are not on it) and clean.
	 */
	laneOptions: { laneWorktreePath?: string } = {},
): Promise<MergeSuccess | MergeConflict | MergeFailure> {
	let result: GitResult;

	const linkRefusal = await dependencyLinkRefusal(
		primaryDir,
		branchName,
		strategy,
	);
	if (linkRefusal !== null) {
		return { error: linkRefusal };
	}

	switch (strategy) {
		case 'merge':
			result = await runGit(
				commitMessage === undefined
					? ['merge', '--no-edit', branchName]
					: [
							'-c',
							'commit.gpgsign=false',
							'merge',
							'--no-ff',
							'--no-edit',
							'--no-verify',
							'-m',
							commitMessage,
							branchName,
						],
				primaryDir,
			);
			break;
		case 'squash-unstaged': {
			// #2508 squash-merge-unstaged landing: apply the lane's changes to
			// the working tree WITHOUT committing, then unstage only the lane's
			// incoming paths so the user's pre-existing staged entries survive
			// and the lane work lands as reviewable unstaged modifications.
			const mergeBaseResult = await runGit(
				['merge-base', 'HEAD', branchName],
				primaryDir,
			);
			const mergeBase = mergeBaseResult.stdout.trim();
			if (
				mergeBaseResult.exitCode !== 0 ||
				!GIT_OBJECT_ID_PATTERN.test(mergeBase)
			) {
				return {
					error: `Unable to determine merge base for squash-unstaged landing of ${branchName}`,
				};
			}
			const incomingResult = await runGit(
				[
					'diff',
					'--name-status',
					'-z',
					'--find-renames',
					`${mergeBase}..${branchName}`,
				],
				primaryDir,
			);
			if (incomingResult.exitCode !== 0) {
				return {
					error: `Unable to enumerate incoming paths for squash-unstaged landing of ${branchName}`,
				};
			}
			const parsedIncoming = parseIncomingPaths(
				incomingResult.stdout,
				currentPathCasePolicy(),
			);
			if ('error' in parsedIncoming || parsedIncoming.paths.size === 0) {
				return {
					error: `No parsable incoming paths for squash-unstaged landing of ${branchName}`,
				};
			}
			// Both sides of every rename record must be handled; a one-sided
			// pathspec splits a rename into a deletion + untracked file.
			const incomingPaths = [...parsedIncoming.paths.values()];
			const squashSnapshot = await takeSquashStateSnapshot(
				primaryDir,
				incomingPaths,
			);
			if (typeof squashSnapshot === 'string') {
				return {
					error: `could not record pre-merge state before squash of ${branchName}: ${squashSnapshot}`,
				};
			}
			const squashResult = await runGit(
				['merge', '--squash', '--no-commit', branchName],
				primaryDir,
			);
			if (squashResult.exitCode !== 0) {
				// A conflicted `git merge --squash --no-commit` writes NO
				// MERGE_HEAD, so `git merge --abort` cannot clean it. Restore
				// ONLY the incoming paths — the overlap preflight proved they
				// were clean before the merge, so resetting them to HEAD is
				// exactly the pre-merge state; the user's unrelated staged and
				// unstaged entries are untouched.
				const combined = `${squashResult.stderr}\n${squashResult.stdout}`;
				const restoreFailure = await restoreFailedSquashPaths(
					primaryDir,
					branchName,
					incomingPaths,
					squashSnapshot,
				);
				if (restoreFailure !== null) {
					advisoryWarn(
						`[worktree] mergeLaneBranch: squash merge failed and targeted restore also failed for ${branchName}: ${restoreFailure}`,
					);
				}
				const restoreSuffix =
					restoreFailure === null
						? ''
						: `; restore of pre-merge state incomplete, partial merge state may remain: ${restoreFailure}`;
				if (/CONFLICT/i.test(combined)) {
					return {
						conflict: true,
						files: parseConflictFiles(combined),
						message: `${
							squashResult.stderr.trim() ||
							squashResult.stdout.trim() ||
							'squash merge reported a conflict'
						}${restoreSuffix}`,
					};
				}
				return {
					error: `${
						squashResult.stderr.trim() ||
						squashResult.stdout.trim() ||
						'squash merge failed'
					}${restoreSuffix}`,
				};
			}
			const resetResult = await runGit(
				['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', ...incomingPaths],
				primaryDir,
			);
			if (resetResult.exitCode !== 0) {
				// Fail-safe: the changes are staged (reviewable, nothing lost).
				// Leave them staged rather than guessing a wider reset scope.
				advisoryWarn(
					`[worktree] mergeLaneBranch: targeted unstage failed for ${branchName} (${resetResult.stderr.trim() || resetResult.stdout.trim()}); lane changes remain staged`,
				);
			}
			return { merged: true, strategy };
		}
		case 'rebase':
			result = await runGit(['rebase', branchName], primaryDir);
			break;
		case 'cherry-pick': {
			// Cherry-pick the full commit range, not just the tip.
			// Find the merge-base between HEAD and the lane branch so we can
			// replay every commit on the lane since it diverged.
			const mergeBaseResult = await runGit(
				['merge-base', 'HEAD', branchName],
				primaryDir,
			);
			if (mergeBaseResult.exitCode === 0 && mergeBaseResult.stdout.trim()) {
				const mergeBase = mergeBaseResult.stdout.trim();
				// #4217: a lane with no commits beyond the merge-base has nothing to
				// replay, and `git cherry-pick <base>..<branch>` on an empty range exits
				// 128 ("empty commit set passed"). Only a clean `0` count is "empty": a
				// failed or non-numeric rev-list falls through so real failures surface.
				// An empty lane is merged only when its worktree holds nothing the
				// branch lacks; otherwise it fails with an explicit, actionable error
				// (never the misleading "empty commit set passed") and is preserved.
				const rangeCount = await runGit(
					['rev-list', '--count', `${mergeBase}..${branchName}`, '--'],
					primaryDir,
				);
				if (rangeCount.exitCode === 0 && rangeCount.stdout.trim() === '0') {
					const probe = await probeEmptyLaneWork(
						primaryDir,
						branchName,
						laneOptions.laneWorktreePath,
					);
					if (!probe.clean) return { error: probe.message };
					// Same success shape a clean cherry-pick yields via
					// finalizeMergeStrategyResult: nothing to replay, target untouched.
					return { merged: true, strategy: 'cherry-pick' };
				}
				result = await runGit(
					['cherry-pick', `${mergeBase}..${branchName}`, '-x'],
					primaryDir,
				);
			} else {
				// No common ancestor (e.g. unrelated histories) — fall back
				// to cherry-picking just the branch tip with a warning.
				advisoryWarn(
					'[worktree] mergeLaneBranch: git merge-base failed for cherry-pick; falling back to tip-only cherry-pick',
				);
				result = await runGit(['cherry-pick', branchName, '-x'], primaryDir);
			}
			break;
		}
	}

	return finalizeMergeStrategyResult(primaryDir, strategy, result, {});
}

async function requireAncestorRelation(
	primaryDir: string,
	ancestor: string,
	descendant: string,
	description: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
	const relation = await runGit(
		['merge-base', '--is-ancestor', ancestor, descendant],
		primaryDir,
	);
	if (relation.exitCode === 0) {
		return { ok: true };
	}
	if (relation.exitCode === 1) {
		return { ok: false, error: description };
	}
	return {
		ok: false,
		error:
			relation.stderr.trim() ||
			relation.stdout.trim() ||
			`git merge-base exited ${relation.exitCode}`,
	};
}

async function readOrderedCommitRange(
	primaryDir: string,
	fromExclusive: string,
	toInclusive: string,
	description: string,
): Promise<{ commits: string[] } | { error: string }> {
	const revList = await runGit(
		[
			'rev-list',
			'--reverse',
			'--topo-order',
			`${fromExclusive}..${toInclusive}`,
		],
		primaryDir,
	);
	if (revList.exitCode !== 0) {
		return {
			error:
				revList.stderr.trim() ||
				revList.stdout.trim() ||
				`${description}: git rev-list exited ${revList.exitCode}`,
		};
	}
	const commits = revList.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (!commits.every((commit) => GIT_OBJECT_ID_PATTERN.test(commit))) {
		return {
			error: `${description}: git rev-list returned a malformed object id`,
		};
	}
	return { commits };
}

/**
 * Re-applies a preserved lane using exact immutable object ids captured by the
 * #2105 recovery authority.
 *
 * This is the strategy-specific recovery primitive that `worktree-isolation`
 * can call when a same-task redispatch claims a preserved lane. It refuses to
 * operate on mutable branch refs, verifies that the captured lane ancestry is
 * coherent, and fails closed if the current primary checkout no longer
 * descends from the captured target head.
 * Explicit landing messages retain the ordinary committed-merge policy;
 * callers that omit options keep the existing plain Git merge behavior.
 */
export async function recoverMergeBackFromImmutableCoordinates(
	primaryDir: string,
	coordinates: ImmutableMergeRecoveryCoordinates,
	options?: Pick<DirtyMergeOptions, 'landingCommitMessage'> & {
		/**
		 * Land a `'merge'` recovery via the #2508 squash-unstaged shape (changes
		 * applied unstaged, no merge commit, HEAD does not move) instead of
		 * `git merge --no-edit`. `attemptMergeBackFromDirty` sets it whenever the
		 * caller did not opt into `commitLanding`, so the retarget path lands in
		 * the same shape as the normal path. Ignored for `rebase`/`cherry-pick`.
		 */
		landUnstaged?: boolean;
		/**
		 * #4217 follow-up: the claimed lane. When the captured source head is
		 * already reachable from the current HEAD (the lane contributed no
		 * commits, or they landed since capture), every strategy is a no-op that
		 * reports merged, and the caller's success cleanup would force-remove
		 * the lane. With this set, that case is refused (`{ error }` carrying
		 * `EMPTY_LANE_UNMERGED_WORK`) unless the lane branch still points at the
		 * captured head (or its new tip is on HEAD) and the lane worktree is on
		 * the lane branch with no tracked or staged changes. Every production
		 * caller passes it; omitting it keeps the unguarded primitive.
		 */
		emptyLaneGuard?: { branchName: string; laneWorktreePath: string };
	},
): Promise<ImmutableMergeRecoveryResult> {
	if (
		!GIT_OBJECT_ID_PATTERN.test(coordinates.sourceBaseOid) ||
		!GIT_OBJECT_ID_PATTERN.test(coordinates.sourceHeadOid) ||
		!GIT_OBJECT_ID_PATTERN.test(coordinates.targetHeadOid)
	) {
		return {
			error: 'Malformed preserved lane recovery coordinates',
		};
	}

	const laneAncestry = await requireAncestorRelation(
		primaryDir,
		coordinates.sourceBaseOid,
		coordinates.sourceHeadOid,
		'Preserved lane recovery base does not reach the preserved lane head',
	);
	if (!laneAncestry.ok) {
		return { error: laneAncestry.error };
	}

	const targetBaseRelation = await requireAncestorRelation(
		primaryDir,
		coordinates.sourceBaseOid,
		coordinates.targetHeadOid,
		'Preserved lane recovery base does not reach the captured target head',
	);
	if (!targetBaseRelation.ok) {
		return { error: targetBaseRelation.error };
	}

	const currentTargetRelation = await requireAncestorRelation(
		primaryDir,
		coordinates.targetHeadOid,
		'HEAD',
		'Current primary HEAD no longer descends from the captured recovery target',
	);
	if (!currentTargetRelation.ok) {
		return { error: currentTargetRelation.error };
	}

	// Recovery must apply the same two-snapshot overlap fence as the dirty
	// merge-back path. Use only the immutable object ids captured in the
	// authority; resolving a mutable lane branch here would allow a later branch
	// advance to bypass the preflight.
	const initialOverlapSnapshot = await captureImmutableMergeOverlapSnapshot(
		primaryDir,
		coordinates,
	);
	if ('error' in initialOverlapSnapshot) {
		return { error: initialOverlapSnapshot.error };
	}
	if (initialOverlapSnapshot.snapshot.overlapPaths.length > 0) {
		return {
			error: `Primary checkout has overlapping dirty paths with incoming preserved lane changes: ${initialOverlapSnapshot.snapshot.overlapPaths.join(', ')}`,
		};
	}
	const finalOverlapSnapshot = await captureImmutableMergeOverlapSnapshot(
		primaryDir,
		coordinates,
	);
	if ('error' in finalOverlapSnapshot) {
		return { error: finalOverlapSnapshot.error };
	}
	if (
		!sameOverlapSnapshot(
			initialOverlapSnapshot.snapshot,
			finalOverlapSnapshot.snapshot,
		)
	) {
		return {
			error:
				'Primary or preserved lane state changed during overlap preflight; refusing merge-back',
		};
	}

	if (options?.emptyLaneGuard) {
		const currentHead = await readVerifiedGitObjectId(
			primaryDir,
			'HEAD',
			'current primary HEAD before the empty-lane check',
		);
		if ('error' in currentHead) {
			return { error: currentHead.error };
		}
		const refusal = await laneWorkLandingRefusal(
			primaryDir,
			{
				sourceHead: coordinates.sourceHeadOid,
				targetHeadBefore: currentHead.oid,
				branchName: options.emptyLaneGuard.branchName,
			},
			options.emptyLaneGuard.laneWorktreePath,
		);
		if (refusal !== null) {
			return { error: refusal };
		}
	}

	if (options?.emptyLaneGuard) {
		const laneSafety = await verifyLaneWorktreeForLanding(
			primaryDir,
			options.emptyLaneGuard.laneWorktreePath,
			options.emptyLaneGuard.branchName,
			coordinates.sourceHeadOid,
		);
		if (!laneSafety.safe) {
			return {
				error: `Claimed lane worktree is not safe to land: ${laneSafety.message}`,
			};
		}
	}

	const linkRefusal = await dependencyLinkRefusal(
		primaryDir,
		coordinates.sourceHeadOid,
		coordinates.strategy,
	);
	if (linkRefusal !== null) {
		return { error: linkRefusal };
	}

	if (coordinates.strategy === 'merge') {
		if (options?.landUnstaged) {
			return mergeLaneBranch(
				primaryDir,
				coordinates.sourceHeadOid,
				'squash-unstaged',
			);
		}
		return mergeLaneBranch(
			primaryDir,
			coordinates.sourceHeadOid,
			'merge',
			options?.landingCommitMessage,
		);
	}

	if (coordinates.strategy === 'rebase') {
		return finalizeMergeStrategyResult(
			primaryDir,
			'rebase',
			await runGit(
				[
					'rebase',
					'--onto',
					coordinates.sourceHeadOid,
					coordinates.sourceBaseOid,
				],
				primaryDir,
			),
			{},
		);
	}

	const sourceCommitOrder = await readOrderedCommitRange(
		primaryDir,
		coordinates.sourceBaseOid,
		coordinates.sourceHeadOid,
		'Malformed preserved lane recovery coordinates: exact cherry-pick order could not be reconstructed',
	);
	if ('error' in sourceCommitOrder) {
		return { error: sourceCommitOrder.error };
	}
	if (sourceCommitOrder.commits.length === 0) {
		return {
			merged: true,
			strategy: 'cherry-pick',
			sourceCommitOrder: [],
		};
	}
	const headBefore = await readVerifiedGitObjectId(
		primaryDir,
		'HEAD',
		'current primary HEAD before preserved cherry-pick recovery',
	);
	if ('error' in headBefore) {
		return { error: headBefore.error };
	}
	const cherryPickResult = await finalizeMergeStrategyResult(
		primaryDir,
		'cherry-pick',
		await runGit(
			['cherry-pick', ...sourceCommitOrder.commits, '-x'],
			primaryDir,
		),
		{ sourceCommitOrder: sourceCommitOrder.commits },
	);
	if (!('merged' in cherryPickResult) || !cherryPickResult.merged) {
		return cherryPickResult;
	}
	const rewrittenCommitOrder = await readOrderedCommitRange(
		primaryDir,
		headBefore.oid,
		'HEAD',
		'Unable to reconstruct rewritten preserved cherry-pick order',
	);
	if ('error' in rewrittenCommitOrder) {
		return {
			error: rewrittenCommitOrder.error,
			sourceCommitOrder: sourceCommitOrder.commits,
		};
	}
	if (
		rewrittenCommitOrder.commits.length !== sourceCommitOrder.commits.length
	) {
		return {
			error:
				'Unable to reconstruct rewritten preserved cherry-pick order: rewritten commit count did not match the captured lane range',
			sourceCommitOrder: sourceCommitOrder.commits,
		};
	}
	return {
		...cherryPickResult,
		rewrittenCommitOrder: rewrittenCommitOrder.commits,
	};
}

/**
 * Detect whether a previously-started merge-back already landed on the target.
 *
 * Merge and rebase settlement uses ancestry. Cherry-pick settlement first
 * accepts a verified source head that is already an ancestor of HEAD (#4217:
 * the lane added no commits, or its head is otherwise reachable), then falls
 * back to the exact provenance trailer emitted by Git's `cherry-pick -x`; patch
 * identity or subject matching is intentionally insufficient.
 */
export async function reconcileLandedMerge(
	primaryDir: string,
	provenance: MergeOperationProvenance,
	/**
	 * #4217 follow-up (F1): the lane worktree path, when the caller knows it.
	 * An ancestry landing of a lane that contributed no commits is refused
	 * (`{ landed: false, error }`) while that path, or any worktree with the
	 * lane branch checked out, holds work the branch lacks. Without the path
	 * only the branch-keyed worktrees are inspected.
	 */
	options: { laneWorktreePath?: string } = {},
): Promise<MergeReconciliationResult> {
	if (
		!provenance.operationId ||
		!provenance.sourceHead ||
		!provenance.targetHeadBefore
	) {
		return { landed: false, error: 'Incomplete merge operation provenance' };
	}

	// Both heads reach `git` argv below (a revision operand and a revision range).
	// They round-trip through the on-disk delegation ledger, so re-validate their
	// shape here — the single chokepoint every argv path passes through — rather
	// than trusting whichever caller rebuilt the struct.
	if (
		!GIT_OBJECT_ID_PATTERN.test(provenance.sourceHead) ||
		!GIT_OBJECT_ID_PATTERN.test(provenance.targetHeadBefore)
	) {
		return { landed: false, error: 'Malformed merge operation provenance' };
	}

	if (provenance.strategy !== 'cherry-pick') {
		const ancestry = await runGit(
			['merge-base', '--is-ancestor', provenance.sourceHead, 'HEAD'],
			primaryDir,
		);
		if (ancestry.exitCode === 0) {
			const refusal = await laneWorkLandingRefusal(
				primaryDir,
				provenance,
				options.laneWorktreePath,
			);
			if (refusal !== null) return { landed: false, error: refusal };
			return { landed: true, method: 'ancestry' };
		}
		if (ancestry.exitCode === 1) {
			// #2508: a squash-unstaged landing ('merge' dispatch remapped inside
			// mergeLaneBranch) writes no commit, so ancestry can never see it.
			// Fall back to working-tree content identity before declaring the
			// operation unlanded — otherwise recovery re-enters the merge path
			// and misreads the landing's own unstaged bytes as user work.
			if (provenance.strategy === 'merge') {
				const worktreeMatch = await matchesSourceHeadWorkingTree(
					primaryDir,
					provenance.sourceHead,
				);
				if (!worktreeMatch.landed) return worktreeMatch;
				const refusal = await verifyReconciledLaneWorktree(
					primaryDir,
					provenance,
					options.laneWorktreePath,
				);
				return refusal === null
					? worktreeMatch
					: { landed: false, error: refusal };
			}
			return { landed: false };
		}
		return {
			landed: false,
			error:
				ancestry.stderr.trim() ||
				ancestry.stdout.trim() ||
				`git merge-base exited ${ancestry.exitCode}`,
		};
	}

	// #4217: a lane whose head is already reachable from HEAD (empty lane, or the
	// target moved on and the lane added nothing) leaves no `-x` trailer, so the
	// trailer search below can never see it. Only a verified source head with
	// `--is-ancestor` exit 0 short-circuits; every other outcome (unverifiable
	// head, exit 1, 128, other, spawn error) falls through to the trailer search.
	// The ancestry answer is refused if the lane branch or worktree still holds
	// work the target lacks (see `laneWorkLandingRefusal`).
	const sourceVerify = await runGit(
		['rev-parse', '--verify', '--quiet', `${provenance.sourceHead}^{commit}`],
		primaryDir,
	);
	if (sourceVerify.exitCode === 0) {
		const ancestry = await runGit(
			['merge-base', '--is-ancestor', provenance.sourceHead, 'HEAD'],
			primaryDir,
		);
		if (ancestry.exitCode === 0) {
			const refusal = await laneWorkLandingRefusal(
				primaryDir,
				provenance,
				options.laneWorktreePath,
			);
			if (refusal !== null) return { landed: false, error: refusal };
			return { landed: true, method: 'ancestry' };
		}
	}

	const exactTrailer = `(cherry picked from commit ${provenance.sourceHead})`;
	const escapedTrailer = exactTrailer.replace(/[\\.^$|?*+()[\]{}]/g, '\\$&');
	const trailerSearch = await runGit(
		[
			'log',
			'--format=%H',
			'--extended-regexp',
			`--grep=^${escapedTrailer}$`,
			'--max-count=1',
			`${provenance.targetHeadBefore}..HEAD`,
			// Trailing `--` (after the revision range, never before it) so the range can
			// never be reinterpreted as a pathspec. `git merge-base --is-ancestor` above
			// takes no pathspec operand, so it deliberately does not get the same guard.
			'--',
		],
		primaryDir,
	);
	if (trailerSearch.exitCode !== 0) {
		return {
			landed: false,
			error:
				trailerSearch.stderr.trim() ||
				trailerSearch.stdout.trim() ||
				`git log exited ${trailerSearch.exitCode}`,
		};
	}
	if (!trailerSearch.stdout.trim()) return { landed: false };
	const refusal = await verifyReconciledLaneWorktree(
		primaryDir,
		provenance,
		options.laneWorktreePath,
	);
	return refusal === null
		? { landed: true, method: 'cherry-pick-trailer' }
		: { landed: false, error: refusal };
}

/**
 * Cleans up a lane branch after a successful merge.
 *
 * Deletes the lane branch and prunes stale worktree metadata (DD-9).
 * Reports partial success if branch deletion fails but worktree prune succeeds.
 *
 * @param directory  - The project root (cwd for git commands).
 * @param branchName - The lane branch name to delete.
 * @returns Discriminated union: success, partial failure, or full failure.
 */
export async function postMergeCleanup(
	directory: string,
	branchName: string,
): Promise<CleanupSuccess | CleanupFailure> {
	try {
		return await _internals.withSettlementArtifactLifecycle(
			directory,
			async () => {
				await _internals.assertSettlementArtifactsRemovable(directory, {
					branch: branchName,
				});
				// Prune stale worktree metadata FIRST (DD-9, #2236 BR-2).
				//
				// Order is load-bearing, not cosmetic: git refuses `branch -d/-D` for a
				// branch that a *registered* worktree still claims — including a worktree
				// whose directory has already been deleted — with
				// `error: cannot delete branch 'X' used by worktree at ...`. Pruning after
				// the delete leaves the branch alive, which then trips
				// CODER_SETTLEMENT_WORKTREE_CLEANUP_UNVERIFIED and reproduces the #2236
				// deadlock under a different message. Verified empirically on git 2.54.
				const pruneResult = await runGit(['worktree', 'prune'], directory);
				const pruneOk = pruneResult.exitCode === 0;

				// Delete the lane branch (DD-9)
				const deleteResult = await runGit(
					['branch', '-D', branchName],
					directory,
				);
				const deleteOk = deleteResult.exitCode === 0;

				if (deleteOk && pruneOk) {
					return { cleaned: true };
				}

				if (!deleteOk && pruneOk) {
					return {
						error: `Branch delete failed: ${deleteResult.stderr.trim() || deleteResult.stdout.trim()}`,
						partial: true,
					};
				}

				return {
					error: deleteOk
						? `Worktree prune failed: ${pruneResult.stderr.trim() || pruneResult.stdout.trim()}`
						: `Branch delete failed: ${deleteResult.stderr.trim() || deleteResult.stdout.trim()}; worktree prune failed: ${pruneResult.stderr.trim() || pruneResult.stdout.trim()}`,
				};
			},
		);
	} catch (error) {
		return { error: String(error) };
	}
}

/**
 * Remove only stale Git worktree registration metadata. This deliberately does
 * not delete a lane branch; callers hand branch reconciliation to
 * `provisionWorktree`, which refuses branches with unmerged commits and uses
 * non-forced `git branch -d` for proven-merged stale branches.
 */
export async function pruneStaleWorktreeMetadata(
	directory: string,
): Promise<{ pruned: true } | { error: string }> {
	const result = await runGit(['worktree', 'prune'], directory);
	if (result.exitCode === 0) return { pruned: true };
	return {
		error:
			result.stderr.trim() ||
			result.stdout.trim() ||
			`git worktree prune exited ${result.exitCode}`,
	};
}

export type RegisteredWorktreeLivenessScan =
	| { status: 'ok'; liveBranches: string[] }
	| { status: 'uncertain'; reason: string };

/**
 * Enumerate branches whose registered worktree paths still exist. Stale Git
 * metadata with a missing path is deliberately excluded so an expired
 * provisional owner cannot become permanent ownership after a crash.
 */
export async function scanRegisteredWorktreeLiveness(
	directory: string,
): Promise<RegisteredWorktreeLivenessScan> {
	const result = await runGit(
		['-c', 'core.quotepath=false', 'worktree', 'list', '--porcelain'],
		directory,
	);
	if (result.exitCode !== 0) {
		const raw =
			result.stderr.trim() ||
			result.stdout.trim() ||
			`git worktree list exited ${result.exitCode}`;
		return {
			status: 'uncertain',
			reason: raw.length > 500 ? `${raw.slice(0, 500)}... (truncated)` : raw,
		};
	}

	const liveBranches: string[] = [];
	let worktreePath: string | undefined;
	for (const rawLine of `${result.stdout}\n`.split('\n')) {
		const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
		if (line.startsWith('worktree ')) {
			worktreePath = line.slice('worktree '.length);
			continue;
		}
		if (!line.startsWith('branch ') || !worktreePath) continue;
		try {
			fs.statSync(worktreePath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ENOENT' || code === 'ENOTDIR') continue;
			return {
				status: 'uncertain',
				reason: `registered worktree path "${worktreePath}" is unreadable: ${
					error instanceof Error ? error.message : String(error)
				}`,
			};
		}
		const branch = line.slice('branch '.length);
		liveBranches.push(
			branch.startsWith('refs/heads/')
				? branch.slice('refs/heads/'.length)
				: branch,
		);
	}
	return { status: 'ok', liveBranches };
}

/**
 * Handles a merge conflict by listing conflicted files and aborting the
 * in-progress operation to restore the working tree to a clean state.
 *
 * Uses a strategy-specific abort command so the correct git sub-command
 * is invoked (`merge --abort`, `rebase --abort`, or `cherry-pick --abort`).
 * Using the wrong abort command would leave the repository in a dirty state.
 *
 * @param primaryDir - The main project root (cwd for all git commands).
 * @param branchName - The lane branch name that caused the conflict.
 *   Retained for logging and future conflict-reporting use.
 * @param strategy - The merge strategy that is currently in progress.
 * @returns Discriminated union: conflict info or handling error.
 */
export async function handleMergeConflict(
	primaryDir: string,
	_branchName: string,
	strategy: MergeStrategy,
): Promise<ConflictInfo | ConflictHandlingError> {
	const abortArgs =
		strategy === 'rebase'
			? ['rebase', '--abort']
			: strategy === 'cherry-pick'
				? ['cherry-pick', '--abort']
				: ['merge', '--abort'];

	// List conflicted files
	const diffResult = await runGit(
		['diff', '--name-only', '--diff-filter=U'],
		primaryDir,
	);

	if (diffResult.exitCode !== 0) {
		// Attempt abort anyway using the correct strategy
		const abortResult = await runGit(abortArgs, primaryDir);
		return {
			error: `Failed to list conflicted files: ${diffResult.stderr.trim() || diffResult.stdout.trim()}`,
			aborted: abortResult.exitCode === 0,
		};
	}

	const files = diffResult.stdout
		.trim()
		.split('\n')
		.filter((f) => f.length > 0);

	// Abort the in-progress operation using the correct strategy
	const abortResult = await runGit(abortArgs, primaryDir);

	if (abortResult.exitCode === 0) {
		return {
			files,
			message: `Conflicts detected in ${files.length} file(s): ${files.join(', ')}`,
			aborted: true,
		};
	}

	return {
		error: `${strategy} abort failed: ${abortResult.stderr.trim() || abortResult.stdout.trim()}`,
		aborted: false,
	};
}

/**
 * Reads the lane branch tip from the PRIMARY repository.
 *
 * `--verify --quiet` gives a clean three-way answer, verified on git 2.54:
 * exit 0 with the object id on stdout when the branch exists, exit 1 with
 * empty stdout when it does not, anything else means git itself failed and
 * the answer is indeterminate. `refs/heads/` is spelled out so the revision
 * can never be reinterpreted (a lane branch name is repo-derived, and a bare
 * name is ambiguous between a ref and a path).
 */
async function readLaneBranchHead(
	branchName: string,
	primaryDir: string,
): Promise<GitResult> {
	const laneRef = branchName.startsWith('refs/heads/')
		? branchName
		: `refs/heads/${branchName}`;
	const result = await runGit(
		['rev-parse', '--verify', '--quiet', `${laneRef}^{commit}`],
		primaryDir,
	);
	if (
		result.spawnFailure !== undefined ||
		result.exitCode !== 128 ||
		result.stderr.trim() !== 'fatal: Needed a single revision'
	) {
		return result;
	}

	// Git versions differ on whether a missing ref with `--verify --quiet`
	// returns 1 silently or 128 with this exact diagnostic. Normalize only the
	// latter after a second Git command proves the fully qualified ref absent.
	// Any other ref-probe result preserves the original failure.
	const refProbe = await runGit(
		['show-ref', '--verify', '--quiet', laneRef],
		primaryDir,
	);
	if (
		refProbe.spawnFailure === undefined &&
		refProbe.exitCode === 1 &&
		refProbe.stderr.trim() === ''
	) {
		return { ...result, exitCode: 1, stdout: '', stderr: '' };
	}
	return result;
}

/**
 * Captures the lane's source HEAD (#2236 BR-1).
 *
 * The provenance guard this feeds is a merge-SAFETY check, not a convenience:
 * it refuses to proceed when the lane branch or the target has moved since
 * provenance was written, and the recovery path is the only path carrying it.
 * So when the worktree directory is gone the capture is RELOCATED to the
 * primary repository — never dropped. Everything the coder committed lives on
 * the lane branch in the primary object store and stays fully reachable
 * (verified on git 2.54 with the worktree directory deleted and its
 * registration left stale).
 *
 * Detection is reactive rather than a proactive `fs` probe: we only conclude
 * "gone" from an actual `cwd-missing` spawn failure, so a live worktree takes
 * exactly the pre-#2236 code path.
 */
async function captureLaneSourceHead(
	worktreePath: string,
	branchName: string,
	primaryDir: string,
	knownMissing: boolean,
): Promise<{ result: GitResult; sourceWorktreeMissing: boolean }> {
	if (!knownMissing) {
		const fromWorktree = await runGit(['rev-parse', 'HEAD'], worktreePath);
		if (fromWorktree.spawnFailure?.kind !== 'cwd-missing') {
			return { result: fromWorktree, sourceWorktreeMissing: false };
		}
	}
	return {
		result: await readLaneBranchHead(branchName, primaryDir),
		sourceWorktreeMissing: true,
	};
}

/**
 * "Source worktree is gone" mode (#2236 F0b).
 *
 * Returns `null` when the merge can still be recovered from the branch, or a
 * typed failure when it cannot. Decides on BRANCH existence, never on
 * directory existence alone — marking a settlement terminal while the branch
 * survives would strand the coder's commits on an orphan branch the user has
 * no pointer to.
 */
async function handleSourceWorktreeGone(
	branchHead: GitResult,
	worktreePath: string,
	branchName: string,
	primaryDir: string,
	provenance: MergeOperationProvenance | undefined,
): Promise<DirtyMergeFailure | null> {
	const branchResolved =
		branchHead.spawnFailure === undefined &&
		branchHead.exitCode === 0 &&
		branchHead.stdout.trim().length > 0;
	if (!branchResolved) {
		// Branch definitely absent (clean exit 1, empty stdout) vs. "cannot
		// tell". Only the first is recoverable-as-nothing; the second must fail
		// closed so no caller discards state on an uncertain answer.
		const definitelyAbsent =
			branchHead.spawnFailure === undefined && branchHead.exitCode === 1;
		return {
			failed: true,
			stage: definitelyAbsent
				? SOURCE_WORKTREE_GONE_STAGE
				: SOURCE_WORKTREE_UNCERTAIN_STAGE,
			message: definitelyAbsent
				? `Lane worktree "${worktreePath}" is gone and branch "${branchName}" no longer exists; nothing is recoverable`
				: `Lane worktree "${worktreePath}" is gone and branch "${branchName}" existence could not be determined: ${
						branchHead.stderr.trim() || `git exited ${branchHead.exitCode}`
					}`,
			...(provenance ? { provenance } : {}),
		};
	}
	// #2236 BR-2: drop the stale registration BEFORE anything tries to delete
	// the branch. `git branch -d/-D` refuses while a registered worktree still
	// claims it, even when that worktree's directory is already gone. Do not
	// rely on `git worktree remove` returning 0 for a missing directory — that
	// was only verified on one git version, and CI spans three.
	const prune = await runGit(['worktree', 'prune'], primaryDir);
	if (prune.exitCode !== 0) {
		log(
			`[worktree] attemptMergeBackFromDirty: worktree prune failed for "${worktreePath}": ${
				prune.stderr.trim() || prune.stdout.trim()
			}`,
		);
	}
	// Deliberately states what was DONE, not what will succeed: this runs
	// before the provenance guard below, which can still refuse the merge.
	advisoryWarn(
		`STALE_LANE_WORKTREE_DETECTED: lane worktree "${worktreePath}" no longer exists. ` +
			`Its stale git registration was pruned, and the merge-back for branch "${branchName}" ` +
			`is being taken from "${primaryDir}" instead. Any uncommitted work in that worktree is ` +
			'unrecoverable; every commit on the branch is preserved.',
	);
	return null;
}

/**
 * Releases the preserved settlement-source ref once a landing is VERIFIED
 * (ancestry, cherry-pick trailer, or a successful committed git merge).
 *
 * The landing has already happened, so a release failure must not change the
 * outcome: failing here would make a resumed settlement re-run a merge that
 * already landed. The leftover backup ref is harmless (the next reconcile
 * releases it again), so the failure is surfaced as an advisory warning only.
 * Every verified-landing call site routes through here so the same release
 * failure yields the same outcome on the resume, retarget and fresh paths.
 */
async function releaseVerifiedSettlementSource(
	primaryDir: string,
	sourceHead: string,
	context: string,
): Promise<void> {
	try {
		await releaseSettlementSource(primaryDir, sourceHead);
	} catch (error) {
		advisoryWarn(
			`[worktree] attemptMergeBackFromDirty: landing verified (${context}) but releasing preserved settlement source ${sourceHead} failed; outcome unchanged, backup ref left in place:`,
			error,
		);
	}
}

/**
 * Attempts to merge a lane branch back from a potentially dirty worktree
 * using progressive cleanup (DD-7).
 *
 * Pipeline:
 * 1. Auto-commit dirty state in the worktree
 * 2. Clean untracked files
 * 3. Attempt the merge-back
 *
 * Steps 1 and 2 fail closed: a failed auto-commit or untracked-file cleanup
 * returns `{ failed: true, stage: 'cleanup' }` and preserves the lane worktree.
 * A worktree directory that is proven gone skips both steps.
 *
 * @param worktreePath - Absolute path to the lane worktree directory.
 * @param branchName   - The lane branch name (e.g. `swarm-lane/<sessionId>/<laneId>`).
 * @param primaryDir   - The main project root (cwd for merge commands).
 * @param strategy     - Merge strategy to use.
 * @returns Discriminated union: success, partial, or failure.
 */
export async function attemptMergeBackFromDirty(
	worktreePath: string,
	branchName: string,
	primaryDir: string,
	/**
	 * The PASSED dispatch strategy (persisted identity). `'squash-unstaged'` is
	 * produced internally by the #2508 landing remap and is never a valid
	 * input — callers that want the committed merge pass `'merge'` with
	 * `options.commitLanding: true`.
	 */
	strategy: Exclude<MergeStrategy, 'squash-unstaged'>,
	options: DirtyMergeOptions = {},
): Promise<DirtyMergeSuccess | DirtyMergePartial | DirtyMergeFailure> {
	let autoCommitted = false;
	let cleaned = false;
	let cleanFailed = false;
	let provenance = options.resume;
	/**
	 * #2236 F0b: set once the lane worktree directory is proven gone. Drives
	 * the "dirty state is unrecoverable-and-empty" path — an added path, never
	 * an abort — and is only ever set from a definite `cwd-missing` spawn
	 * failure, so an unreadable directory keeps today's behaviour.
	 */
	let sourceWorktreeMissing = false;

	if (provenance) {
		if (
			provenance.branchName !== branchName ||
			provenance.strategy !== strategy ||
			(options.operationId !== undefined &&
				provenance.operationId !== options.operationId)
		) {
			return {
				failed: true,
				stage: 'reconciliation',
				message: 'Stored merge operation identity does not match this dispatch',
				provenance,
			};
		}

		let orphanRestored = false;
		try {
			if (
				(await probeSettlementSource(primaryDir, provenance.sourceHead)) ===
				'absent'
			) {
				return {
					failed: true,
					stage: SOURCE_WORKTREE_GONE_STAGE,
					message: 'Recorded source commit is absent',
					provenance,
				};
			}
		} catch (error) {
			return {
				failed: true,
				stage: 'reconciliation',
				message: String(error),
				provenance,
			};
		}
		try {
			await preserveSettlementSource(primaryDir, provenance.sourceHead);
		} catch (error) {
			return {
				failed: true,
				stage: 'reconciliation',
				message: String(error),
				provenance,
			};
		}
		// #4217 follow-up (F1): pass the lane path so an empty lane whose
		// worktree still holds work is never resumed as already landed.
		const reconciliation = await reconcileLandedMerge(primaryDir, provenance, {
			laneWorktreePath: worktreePath,
		});
		if ('error' in reconciliation && reconciliation.error) {
			return {
				failed: true,
				stage: 'reconciliation',
				message: `Unable to reconcile prior merge-back: ${reconciliation.error}`,
				provenance,
			};
		}
		if (reconciliation.landed) {
			const laneCheck = await verifyLaneWorktreeForLanding(
				primaryDir,
				worktreePath,
				branchName,
				provenance.sourceHead,
			);
			if (!laneCheck.safe) {
				return {
					failed: true,
					stage: 'reconciliation',
					message: `Prior landing was found, but lane safety could not be verified: ${laneCheck.message}`,
					provenance,
				};
			}
			if (reconciliation.method !== 'worktree-match') {
				await releaseVerifiedSettlementSource(
					primaryDir,
					provenance.sourceHead,
					'resume reconciliation',
				);
			}
			return {
				merged: true,
				// #2508: a worktree-match reconciliation means the earlier
				// attempt landed as squash-unstaged — report the actual landing
				// shape so the caller's landedUnstaged stamp and branch
				// retention key off it, not off the passed dispatch strategy.
				strategy:
					reconciliation.method === 'worktree-match'
						? 'squash-unstaged'
						: strategy,
				autoCommitted: false,
				cleaned: false,
				reconciled: true,
				provenance,
			};
		}

		try {
			orphanRestored = await restoreSettlementBranch(
				primaryDir,
				branchName,
				provenance.sourceHead,
			);
		} catch (error) {
			return {
				failed: true,
				stage: 'reconciliation',
				message: String(error),
				provenance,
			};
		}
		// #2236 BR-1: the guard below is RELOCATED, not skipped, when the lane
		// worktree is gone — its `sourceHead`/`targetHead` comparison is the
		// only thing stopping a stale-provenance merge, and this is the only
		// path that carries it.
		const source = await captureLaneSourceHead(
			worktreePath,
			branchName,
			primaryDir,
			false,
		);
		if (source.sourceWorktreeMissing) {
			const unrecoverable = await handleSourceWorktreeGone(
				source.result,
				worktreePath,
				branchName,
				primaryDir,
				provenance,
			);
			if (unrecoverable) return unrecoverable;
			sourceWorktreeMissing = true;
		}
		const sourceHead = source.result;
		const targetHead = await runGit(['rev-parse', 'HEAD'], primaryDir);
		if (
			sourceHead.exitCode !== 0 ||
			targetHead.exitCode !== 0 ||
			sourceHead.stdout.trim() !== provenance.sourceHead
		) {
			return {
				failed: true,
				stage: 'reconciliation',
				message:
					'Stored merge operation did not land and its source or target HEAD has changed',
				provenance,
			};
		}

		if (
			strategy === 'merge' &&
			(orphanRestored ||
				targetHead.stdout.trim() !== provenance.targetHeadBefore)
		) {
			const relation = await runGit(
				[
					'merge-base',
					'--is-ancestor',
					provenance.targetHeadBefore,
					targetHead.stdout.trim(),
				],
				primaryDir,
			);
			if (relation.exitCode !== 0)
				return {
					failed: true,
					stage: 'reconciliation',
					message:
						'Current primary HEAD no longer descends from recorded target',
					provenance,
				};
			const base = await runGit(
				['merge-base', targetHead.stdout.trim(), provenance.sourceHead],
				primaryDir,
			);
			if (base.exitCode !== 0)
				return {
					failed: true,
					stage: 'reconciliation',
					message: 'Unable to derive current immutable merge base',
					provenance,
				};
			const result = await recoverMergeBackFromImmutableCoordinates(
				primaryDir,
				{
					sourceBaseOid: base.stdout.trim(),
					sourceHeadOid: provenance.sourceHead,
					targetHeadOid: targetHead.stdout.trim(),
					strategy,
				},
				// Same mapping as the normal path below: a 'merge' dispatch without
				// `commitLanding` lands squash-unstaged, never as a merge commit.
				{
					...(options.commitLanding
						? options.landingCommitMessage === undefined
							? {}
							: { landingCommitMessage: options.landingCommitMessage }
						: { landUnstaged: true }),
					emptyLaneGuard: {
						branchName,
						laneWorktreePath: worktreePath,
					},
				},
			);
			if ('merged' in result) {
				// A squash-unstaged landing keeps its preserved source ref (the
				// unstaged bytes are only recognisable via that commit), exactly
				// like the worktree-match reconciliation above. The git merge
				// itself succeeded, so a release failure on a committed landing
				// is advisory only.
				if (result.strategy !== 'squash-unstaged') {
					await releaseVerifiedSettlementSource(
						primaryDir,
						provenance.sourceHead,
						'retarget recovery',
					);
				}
				return {
					merged: true,
					strategy:
						result.strategy === 'squash-unstaged'
							? 'squash-unstaged'
							: strategy,
					autoCommitted: false,
					cleaned: false,
					reconciled: false,
					provenance,
				};
			}
			return {
				failed: true,
				stage: 'merge',
				message: 'error' in result ? result.error : result.message,
				provenance,
			};
		}
		if (targetHead.stdout.trim() !== provenance.targetHeadBefore)
			return {
				failed: true,
				stage: 'reconciliation',
				message: 'Stored merge operation target HEAD has changed',
				provenance,
			};
	}

	// Step 1: Auto-commit dirty state.
	// Skipped when the worktree directory is gone: there is no working tree
	// left to commit, and nothing is lost by not trying.
	if (!provenance && !sourceWorktreeMissing) {
		const commitResult = await autoCommitDirty(worktreePath);
		if (commitResult.committed) {
			autoCommitted = true;
		} else if (commitResult.reason !== 'Nothing to commit') {
			const missingProbe = await runGit(
				['rev-parse', '--git-dir'],
				worktreePath,
			);
			if (missingProbe.spawnFailure?.kind !== 'cwd-missing') {
				return {
					failed: true,
					stage: 'cleanup',
					message: `Auto-commit failed for lane worktree "${worktreePath}" (branch "${branchName}"); cleanup was stopped to preserve lane work: ${commitResult.reason}`,
				};
			}
			const unrecoverable = await handleSourceWorktreeGone(
				await readLaneBranchHead(branchName, primaryDir),
				worktreePath,
				branchName,
				primaryDir,
				provenance,
			);
			if (unrecoverable) return unrecoverable;
			sourceWorktreeMissing = true;
			log(
				`[worktree] attemptMergeBackFromDirty: auto-commit failed for worktree "${worktreePath}" branch "${branchName}": ${commitResult.reason}`,
			);
		}
	}

	let worktreeHeadBeforeCleanup: string | undefined;
	if (!sourceWorktreeMissing) {
		const laneCheck = await probeEmptyLaneWork(
			primaryDir,
			branchName,
			worktreePath,
			provenance?.sourceHead,
			true,
		);
		if (!laneCheck.clean) {
			return {
				failed: true,
				stage: 'cleanup',
				message: laneCheck.message,
				...(provenance ? { provenance } : {}),
			};
		}
		worktreeHeadBeforeCleanup = laneCheck.laneHead;
	}

	// Step 2: Clean untracked files. Skipped for the same reason as step 1 —
	// no directory means no untracked files to clean.
	if (!sourceWorktreeMissing) {
		const cleanResult = await cleanUntrackedFiles(worktreePath);
		if (cleanResult.cleaned) {
			cleaned = true;
		} else {
			cleanFailed = true;
			log(
				`[worktree] attemptMergeBackFromDirty: clean untracked failed for worktree "${worktreePath}" branch "${branchName}": ${cleanResult.error}`,
			);
		}
	}

	if (cleanFailed) {
		return {
			failed: true,
			stage: 'cleanup',
			message:
				'Untracked-file cleanup did not pass its safety gate; lane worktree was preserved',
			...(provenance ? { provenance } : {}),
		};
	}

	const initialOverlapSnapshot = await _internals.captureMergeOverlapSnapshot(
		primaryDir,
		branchName,
	);
	if ('error' in initialOverlapSnapshot) {
		return {
			failed: true,
			stage: 'pre-merge',
			message: initialOverlapSnapshot.error,
			...(provenance ? { provenance } : {}),
		};
	}

	if (!provenance && (options.operationId || options.onBeforeMerge)) {
		if (!options.operationId) {
			return {
				failed: true,
				stage: 'pre-merge',
				message: 'A pre-merge callback requires a stable operationId',
			};
		}
		// #2236 BR-1: same relocation as the provenance branch above.
		provenance = {
			operationId: options.operationId,
			sourceHead: initialOverlapSnapshot.snapshot.laneHead,
			targetHeadBefore: initialOverlapSnapshot.snapshot.targetHead,
			branchName,
			strategy,
		};
		if (options.onBeforeMerge) {
			try {
				await options.onBeforeMerge(provenance);
			} catch (error) {
				return {
					failed: true,
					stage: 'pre-merge',
					message: `Unable to persist merge operation provenance: ${String(error)}`,
					provenance,
				};
			}
		}
	}

	const finalOverlapSnapshot = await _internals.captureMergeOverlapSnapshot(
		primaryDir,
		branchName,
	);
	if ('error' in finalOverlapSnapshot) {
		return {
			failed: true,
			stage: 'pre-merge',
			message: finalOverlapSnapshot.error,
			...(provenance ? { provenance } : {}),
		};
	}
	if (finalOverlapSnapshot.snapshot.overlapPaths.length > 0) {
		return {
			partial: true,
			stage: 'pre-merge-overlap',
			autoCommitted,
			cleaned,
			message: `Primary checkout has overlapping dirty paths with incoming lane changes: ${finalOverlapSnapshot.snapshot.overlapPaths.join(', ')}`,
			conflictFiles: finalOverlapSnapshot.snapshot.overlapPaths,
			// #2508: typed diagnostic + recovery hint on the overlap block so
			// consumers (/swarm status, architect prompts) can branch on the
			// stable code instead of parsing prose.
			code: 'SETTLEMENT_OVERLAP_BLOCKED',
			recoveryHint: `ACTION: stop and ask the user to commit or set aside their local changes to the overlapping paths (or run /swarm recover for the preserved lane), then re-dispatch the lane. Overlapping paths: ${finalOverlapSnapshot.snapshot.overlapPaths.join(', ')}`,
			...(provenance ? { provenance } : {}),
		};
	}
	if (
		!sameOverlapSnapshot(
			initialOverlapSnapshot.snapshot,
			finalOverlapSnapshot.snapshot,
		)
	) {
		return {
			failed: true,
			stage: 'pre-merge',
			message:
				'Primary or lane state changed during overlap preflight; refusing merge-back',
			...(provenance ? { provenance } : {}),
		};
	}

	// #4217 follow-up: a lane with no commits beyond the target is a no-op for
	// every strategy (`git merge` / `git rebase` exit 0 "up to date"), so the
	// merge result alone would report it merged and the success cleanup would
	// force-remove the worktree with anything the branch lacks: work left
	// staged by a failed auto-commit, or commits on a detached lane HEAD.
	// Refuse explicitly and preserve the lane. Runs after provenance is
	// recorded so a resumed settlement can still reconcile it.
	if (
		finalOverlapSnapshot.snapshot.laneHead ===
		finalOverlapSnapshot.snapshot.mergeBase
	) {
		const probe = await probeEmptyLaneWork(
			primaryDir,
			branchName,
			worktreePath,
		);
		if (!probe.clean) {
			return {
				failed: true,
				stage: 'merge',
				message: probe.message,
				...(provenance ? { provenance } : {}),
			};
		}
	}

	const laneBeforeLanding = await probeEmptyLaneWork(
		primaryDir,
		branchName,
		worktreePath,
		provenance?.sourceHead ?? worktreeHeadBeforeCleanup,
		true,
	);
	if (!laneBeforeLanding.clean) {
		return {
			failed: true,
			stage: 'merge',
			message: laneBeforeLanding.message,
			...(provenance ? { provenance } : {}),
		};
	}

	// Step 3b: Attempt merge-back.
	// #2508: a 'merge' dispatch lands via the internal squash-unstaged shape
	// unless the caller opted into a committed landing. The remap is
	// behavioral ONLY — `provenance` (persisted into the settlement WAL)
	// records the PASSED strategy above and must never see 'squash-unstaged'
	// (the WAL schema validates provenance.strategy against the three legacy
	// values and cross-checks it against the dispatch strategy).
	const landingStrategy: MergeStrategy =
		strategy === 'merge' && !options.commitLanding
			? 'squash-unstaged'
			: strategy;
	const mergeResult = await mergeLaneBranch(
		primaryDir,
		branchName,
		landingStrategy,
		landingStrategy === 'merge' && options.commitLanding
			? options.landingCommitMessage
			: undefined,
		{ laneWorktreePath: worktreePath },
	);

	if ('merged' in mergeResult && mergeResult.merged) {
		if (provenance && landingStrategy !== 'squash-unstaged') {
			// Same lane identity as the empty-lane gate above, so this answer
			// cannot disagree with the one that allowed the merge.
			const landed = await reconcileLandedMerge(primaryDir, provenance, {
				laneWorktreePath: worktreePath,
			});
			if (landed.landed && landed.method !== 'worktree-match') {
				await releaseVerifiedSettlementSource(
					primaryDir,
					provenance.sourceHead,
					'fresh landing',
				);
			}
		}
		return {
			merged: true,
			strategy: landingStrategy,
			autoCommitted,
			cleaned,
			...(provenance ? { reconciled: false, provenance } : {}),
		};
	}

	if ('conflict' in mergeResult) {
		return {
			partial: true,
			stage: 'merge',
			autoCommitted,
			cleaned,
			message: mergeResult.message,
			conflictFiles: mergeResult.files,
			...(provenance ? { provenance } : {}),
		};
	}

	// MergeFailure case — narrowed from the union by eliminating success and conflict
	if ('error' in mergeResult) {
		return {
			failed: true,
			stage: 'merge',
			message: mergeResult.error,
			...(provenance ? { provenance } : {}),
		};
	}

	// Fallback (should not reach here)
	return {
		failed: true,
		stage: 'merge',
		message: 'Merge failed with unexpected result',
		...(provenance ? { provenance } : {}),
	};
}

// ---------------------------------------------------------------------------
// Orphaned branch cleanup
// ---------------------------------------------------------------------------

/**
 * Extracts the session ID from a swarm-lane branch name.
 *
 * Branch format: `swarm-lane/<sessionId>/<laneId>` or
 * `swarm/lane/<sessionId>/<laneId>`.
 * Returns the sessionId (second segment), or `null` if the name does not
 * match the expected pattern.
 */
function extractSessionId(branchName: string): string | null {
	const segments = branchName.trim().split('/');
	// Expected legacy: ['swarm-lane', '<sessionId>', '<laneId>']
	if (segments.length >= 3 && segments[0] === 'swarm-lane') {
		return segments[1];
	}
	// Expected purpose-based: ['swarm', 'lane', '<sessionId>', '<laneId>']
	if (
		segments.length >= 4 &&
		segments[0] === 'swarm' &&
		segments[1] === 'lane'
	) {
		return segments[2];
	}
	return null;
}

async function listLaneBranches(directory: string): Promise<string[]> {
	const branches = new Set<string>();
	// List all branches without a --list pattern. Using `--list 'swarm-lane/*'`
	// is unreliable cross-platform: git's wildmatch uses WM_PATHNAME on Linux,
	// where `*` does not match `/`, missing nested branches like
	// `swarm-lane/session/lane`. Filtering in code is portable.
	const result = await runGit(
		['branch', '--format=%(refname:short)'],
		directory,
	);
	if (result.exitCode === 0) {
		for (const line of result.stdout.split('\n')) {
			const branch = line.trim();
			if (
				branch.length > 0 &&
				(branch.startsWith('swarm-lane/') || branch.startsWith('swarm/lane/'))
			) {
				branches.add(branch);
			}
		}
	}
	return [...branches];
}

/**
 * Cleans up orphaned swarm-lane branches that do not belong to any active session.
 *
 * Lists all swarm-lane/ and swarm/lane/ branches, identifies orphans (branches whose
 * session ID is not in `activeSessionIds`), deletes them according to the
 * requested preservation policy, and prunes stale worktree metadata.
 *
 * @param directory        - The project root (cwd for all git commands).
 * @param activeSessionIds - Session IDs that are still active; their branches are skipped.
 * @param options          - Branch preservation policy for unattended recovery.
 * @returns Result with arrays of removed, skipped, and errored branch names.
 */
export async function cleanupOrphanedBranches(
	directory: string,
	activeSessionIds: string[] = [],
	options: OrphanCleanupOptions = {},
): Promise<OrphanCleanupResult> {
	const removed: string[] = [];
	const skipped: string[] = [];
	const skippedRecoveryBranches: string[] = [];
	const errors: Array<{ branch: string; error: string }> = [];

	// #1657 fail-safe: if the recovery directory exists but is unreadable, we
	// cannot tell which branches are preserved for manual recovery. Skip ALL
	// lane-branch deletions this pass (recovery safety trumps orphan
	// cleanliness). The caller's advisory surfaces this; repairing
	// `.swarm/recovery/` (clearing corrupt records) restores normal cleanup.
	const recoveryReadError = recoveryReadErrored(directory);
	if (recoveryReadError) {
		log(
			'[worktree] cleanupOrphanedBranches: .swarm/recovery/ read error — skipping all ' +
				'lane-branch deletions this pass (fail-safe for preserved recovery branches).',
		);
		const branches = await listLaneBranches(directory);
		return {
			removed,
			skipped: branches,
			skippedRecoveryBranches,
			errors,
			recoveryReadError: true,
		};
	}

	const branches = await listLaneBranches(directory);

	// Prune stale worktree metadata FIRST (DD-9, #2236 BR-2).
	//
	// Order is load-bearing, not cosmetic: git refuses `branch -d/-D` for a
	// branch that a *registered* worktree still claims — including a worktree
	// whose directory has already been deleted — with
	// `error: cannot delete branch 'X' used by worktree at ...`. Pruning after
	// the delete leaves the branch alive, which then trips
	// CODER_SETTLEMENT_WORKTREE_CLEANUP_UNVERIFIED and reproduces the #2236
	// deadlock under a different message. Verified empirically on git 2.54.
	// See postMergeCleanup (:598-606) for the same rationale at the first
	// site this was fixed.
	await runGit(['worktree', 'prune'], directory);

	for (const branch of branches) {
		const sessionId = extractSessionId(branch);

		if (sessionId !== null && activeSessionIds.includes(sessionId)) {
			skipped.push(branch);
			continue;
		}

		// #1657: exempt branches with an unresolved recovery record — these are
		// preserved for manual recovery and must not be force-deleted by routine
		// orphan cleanup. (A record is auto-cleared on successful merge-back, so
		// this exemption ends when the lane recovers.)
		if (hasRecoveryRecordForBranch(directory, branch)) {
			skippedRecoveryBranches.push(branch);
			continue;
		}

		// Startup recovery is unattended: use non-forced deletion so Git preserves
		// a branch with commits not reachable from HEAD. Explicit reset flows keep
		// the historical force-delete behavior unless they opt into preservation.
		let deleteResult: GitResult;
		try {
			deleteResult = await _internals.withSettlementArtifactLifecycle(
				directory,
				async () => {
					await _internals.assertSettlementArtifactsRemovable(directory, {
						branch,
					});
					return runGit(
						['branch', options.preserveUnmerged ? '-d' : '-D', branch],
						directory,
					);
				},
			);
		} catch (error) {
			skipped.push(branch);
			errors.push({ branch, error: String(error) });
			continue;
		}

		if (deleteResult.exitCode === 0) {
			removed.push(branch);
		} else {
			errors.push({
				branch,
				error: deleteResult.stderr.trim() || deleteResult.stdout.trim(),
			});
		}
	}

	return {
		removed,
		skipped,
		skippedRecoveryBranches,
		errors,
	};
}

/**
 * Performs startup orphan recovery: prunes stale worktrees, then identifies
 * any remaining orphaned swarm-lane branches for warning.
 *
 * This is designed to run at session startup (DD-3). It does NOT delete branches —
 * it reports them as warnings so the caller can decide on further action.
 *
 * @param directory        - The project root (cwd for all git commands).
 * @param activeSessionIds - Session IDs that are still active; their branches are expected.
 * @returns Result indicating whether pruning happened, orphaned branches, and warnings.
 */
export async function startupOrphanRecovery(
	directory: string,
	activeSessionIds: string[] = [],
): Promise<StartupRecoveryResult> {
	const warnings: string[] = [];

	// Step 1: Prune stale worktree metadata (DD-3)
	const pruneResult = await runGit(['worktree', 'prune'], directory);

	if (pruneResult.exitCode !== 0) {
		warnings.push(
			`git worktree prune failed: ${pruneResult.stderr.trim() || pruneResult.stdout.trim()}`,
		);
	}

	// Step 2: List remaining lane branches (--format avoids
	// the `* ` prefix that `git branch --list` adds to the current branch)
	const allBranches = await listLaneBranches(directory);

	// Step 3: Filter out active-session branches; remaining are orphans
	const orphanBranches: string[] = [];
	for (const branch of allBranches) {
		const sessionId = extractSessionId(branch);
		if (sessionId === null || !activeSessionIds.includes(sessionId)) {
			orphanBranches.push(branch);
			warnings.push(
				`Orphaned swarm-lane branch "${branch}" detected in "${directory}"`,
			);
		}
	}

	for (const warning of warnings) {
		log(warning);
	}

	return {
		prunedWorktrees: pruneResult.exitCode === 0,
		remainingBranches: orphanBranches,
		warnings,
	};
}
