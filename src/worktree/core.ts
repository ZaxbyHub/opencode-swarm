/**
 * Git worktree lifecycle operations for lean turbo parallel lanes.
 *
 * Provides five public functions for creating, removing, inspecting, and
 * cleaning git worktrees used by parallel coder lanes. All subprocess
 * calls go through the `_internals` DI seam so tests can replace the
 * real `bunSpawn` without leaking across Bun's shared test-runner process.
 *
 * @module worktree
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SWARM_WORKTREE_DIR_NAME } from '../config/constants';
import {
	buildSwarmBranchName,
	matchSwarmLaneBranch,
} from '../config/swarm-branch';
import { closeProjectDb } from '../db/project-db';
import { LOCK_TIMEOUT_MS } from '../parallel/file-locks';
import { clearLiveLaneOwner } from '../parallel/lane-owners';
import { advisoryWarn } from '../services/warning-buffer';
import { log } from '../utils';
import {
	renameSyncWithRetry,
	unlinkSyncWithRetry,
} from '../utils/atomic-write';
import { bunSpawn, collectGarbageBestEffort } from '../utils/bun-compat';
import { canonicalExistingFilesystemPath } from '../utils/filesystem-identity';
import { resolveGitExecutable } from '../utils/git-executable.js';
import {
	assertSettlementArtifactsRemovable,
	withSettlementArtifactLifecycle,
} from './settlement-artifact-lifecycle';
// Note: writeScopeToDisk is accessed via _internals.writeScopeToDisk at call time
// to allow DI for tests without mock.module leakage. The top-level import is intentionally
// omitted; the seam default performs a dynamic import on first use.
import type {
	DependencyPreparationStrategy,
	WorktreeHandle,
	WorktreeOptions,
	WorktreeProvisionResult,
} from './types';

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
	/**
	 * Issue #2527 F3: clear the durable live-lane-owner record when this
	 * module removes a worktree (seam so tests can observe the clear).
	 */
	clearLiveLaneOwner: typeof clearLiveLaneOwner;
	/** Test seam for process.platform — allows non-Windows CIs to exercise Windows paths. */
	platform: string;
	/** Test seam for sleep — allows tests to skip real delays. */
	sleep: (ms: number) => Promise<void>;
	/** Test seam for os.tmpdir() — allows tests to control temp path. */
	osTmpdir: () => string;
	/**
	 * Test seam for querying `git config core.longpaths`.
	 * Returns `'true'` | `'false'` | `undefined` (not set or query failed).
	 * Production implementation runs `git config core.longpaths` via runGit.
	 */
	getCoreLongPaths: (directory: string) => Promise<string | undefined>;
	/** Test seam for filesystem ops used by deps_strategy copy/link (DI to avoid mock.module leaks). */
	fs: {
		existsSync: typeof fs.existsSync;
		cp: typeof fsPromises.cp;
		cpSync: typeof fs.cpSync;
		symlinkSync: typeof fs.symlinkSync;
	};
	/**
	 * Test seam for scope materialization into worktree lanes (FR-102).
	 * Allows tests to inject a spy without mock.module on node:fs or scope-persistence.
	 */
	writeScopeToDisk: (
		directory: string,
		taskId: string,
		files: string[],
	) => Promise<void>;
	/**
	 * Test seam for lane runtime profile materialization into worktree lanes (FR-201).
	 * Allows tests to inject a spy without mock.module on node:fs.
	 */
	writeLaneProfileToDisk: (
		worktreePath: string,
		laneIndex: number,
		envOverrides: Record<string, string>,
	) => Promise<void>;
	/**
	 * Test seam for lane profile removal at teardown (FR-205 SC-134).
	 * Allows tests to inject a spy without mock.module on node:fs.
	 */
	removeLaneProfileFromDisk: (
		worktreePath: string,
		laneIndex: number,
	) => Promise<void>;
	/** Test seam for removeWorktree — allows tests to intercept worktree removal calls. */
	removeWorktree: typeof removeWorktree;
	preserveLandedSwarmState: typeof preserveLandedSwarmState;
	/** Test seam: rename of lane `.swarm` into its preservation slot (EXDEV). */
	renameLaneState: (
		sourcePath: string,
		destinationPath: string,
		beforeAttempt: () => void,
	) => void;
	/** Test seam: release the lane's project DB handle before moving `.swarm`. */
	closeProjectDb: typeof closeProjectDb;
	/** Test seam for checked, non-recursive directory removal. */
	rmdirSync: (directoryPath: string) => void;
	statExistingLane: typeof landedDirectStat;
	/** Test seam for atomically moving a landed worktree into checked cleanup staging. */
	renameLandedWorktreePath: (
		sourcePath: string,
		destinationPath: string,
	) => void;
	/**
	 * Test seam for the git binary resolution (issue #2236 hardening, lane
	 * C1b) — see `src/utils/git-executable.ts`. Allows tests to stub a
	 * deterministic value instead of exercising the real filesystem-probing
	 * resolver against a mocked `bunSpawn`.
	 */
	resolveGitExecutable: typeof resolveGitExecutable;
	/** Test seam for GC-assisted Windows EBUSY teardown retry (issue #3932 F-a). */
	collectGarbageBestEffort: typeof collectGarbageBestEffort;
	/** Test seam for residual worktree directory removal (issue #3932 F-a). */
	rmSync: typeof fs.rmSync;
} = {
	withSettlementArtifactLifecycle,
	assertSettlementArtifactsRemovable,
	clearLiveLaneOwner,
	bunSpawn,
	resolveGitExecutable,
	collectGarbageBestEffort,
	rmSync: fs.rmSync.bind(fs),
	platform: process.platform,
	sleep: (ms: number) =>
		new Promise<void>((resolve) => setTimeout(resolve, ms)),
	osTmpdir: () => os.tmpdir(),
	getCoreLongPaths: async (directory: string) => {
		const result = await runGit(['config', 'core.longpaths'], directory);
		if (result.exitCode !== 0) {
			return undefined;
		}
		const value = result.stdout.trim().toLowerCase();
		return value === '' ? undefined : value;
	},
	fs: {
		existsSync: fs.existsSync,
		cp: fsPromises.cp,
		cpSync: fs.cpSync,
		symlinkSync: fs.symlinkSync,
	},
	writeScopeToDisk: async (
		directory: string,
		taskId: string,
		files: string[],
	) => {
		// Default delegates to the real implementation.
		// Tests replace this to spy or no-op.
		const { writeScopeToDisk: realWrite } = await import(
			'../scope/scope-persistence'
		);
		return realWrite(directory, taskId, files);
	},
	writeLaneProfileToDisk: async (
		_worktreePath: string,
		_laneIndex: number,
		_envOverrides: Record<string, string>,
	) => {
		// Default delegates to the real implementation.
		// Tests replace this to spy or no-op.
		return writeLaneProfileToDiskReal(_worktreePath, _laneIndex, _envOverrides);
	},
	removeLaneProfileFromDisk: async (
		_worktreePath: string,
		_laneIndex: number,
	) => {
		// Default delegates to the real implementation.
		// Tests replace this to spy or no-op.
		return removeLaneProfileFromDiskReal(_worktreePath, _laneIndex);
	},
	removeWorktree,
	preserveLandedSwarmState,
	renameLaneState: (sourcePath, destinationPath, beforeAttempt) =>
		renameSyncWithRetry(sourcePath, destinationPath, undefined, beforeAttempt),
	closeProjectDb,
	rmdirSync: (directoryPath) => fs.rmdirSync(directoryPath),
	statExistingLane: landedDirectStat,
	renameLandedWorktreePath: (sourcePath, destinationPath) =>
		renameSyncWithRetry(sourcePath, destinationPath),
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * FR-201 SC-124: Writes the lane runtime profile as `.swarm/lanes/{laneIndex}.env`.
 *
 * The file is written in KEY=VAL format (one entry per line) so it can be
 * sourced by shell scripts or parsed by Node.js.
 *
 * Defense-in-depth: failures are non-fatal. The lane can still function without
 * the env file if the write fails (e.g. permissions), as long as the child
 * processes get the env vars through other means.
 *
 * @param worktreePath - Absolute path to the lane worktree root.
 * @param laneIndex    - 0-based lane index used for filename derivation.
 * @param envOverrides - Map of env var names to values (set) or null (unset).
 */
export async function writeLaneProfileToDiskReal(
	worktreePath: string,
	laneIndex: number,
	envOverrides: Record<string, string>,
): Promise<void> {
	// Build KEY=VAL lines; skip null values (unset)
	const lines: string[] = [];
	for (const [key, value] of Object.entries(envOverrides)) {
		if (value === null) continue;
		// Basic safety: skip keys that would be shell-injection vectors
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
		// Skip values containing newlines — they would corrupt the KEY=VAL file format
		if (value.includes('\n') || value.includes('\r')) {
			log('writeLaneProfileToDisk: skipping env var with newline in value', {
				key,
			});
			continue;
		}
		lines.push(`${key}=${value}`);
	}

	if (lines.length === 0) return;

	// Create .swarm/lanes/ directory
	const lanesDir = path.join(worktreePath, '.swarm', 'lanes');
	await fs.promises.mkdir(lanesDir, { recursive: true });

	// Write {laneIndex}.env
	const envPath = path.join(lanesDir, `${laneIndex}.env`);
	await fs.promises.writeFile(envPath, `${lines.join('\n')}\n`, 'utf-8');
}

/**
 * FR-205 SC-134: Removes the lane runtime profile `.swarm/lanes/{laneIndex}.env`.
 *
 * Called at lane teardown to clean up the materialization created by
 * `writeLaneProfileToDiskReal`. Removing this file prevents stale lane data
 * from accumulating in `.swarm/lanes/` across phases.
 *
 * Defense-in-depth: failures are non-fatal. The lane teardown can still
 * complete even if the env file removal fails (e.g. permissions).
 *
 * @param worktreePath - Absolute path to the lane worktree root.
 * @param laneIndex   - 0-based lane index used for filename derivation.
 */
export async function removeLaneProfileFromDiskReal(
	worktreePath: string,
	laneIndex: number,
): Promise<void> {
	const envPath = path.join(
		worktreePath,
		'.swarm',
		'lanes',
		`${laneIndex}.env`,
	);
	try {
		await fs.promises.unlink(envPath);
	} catch (err) {
		// ENOENT means the file was already absent — this is fine.
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
			log(
				`[worktree] Failed to remove lane profile ${envPath}: ${(err as Error).message}`,
			);
		}
	}
}

interface GitResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

/** Default timeout for git worktree operations (30 seconds). */
const WORKTREE_TIMEOUT_MS = 30_000;
/**
 * Issue #2271 bug 1: budget for the two post-provision verification probes
 * (`.git` stat + `git rev-parse --git-dir` inside the fresh lane). These run
 * on an already-created lane, so a tight bound suffices — a lane whose git
 * link cannot be probed in 5 s is broken, not slow.
 */
const WORKTREE_VERIFICATION_TIMEOUT_MS = 5_000;

/**
 * Windows MAX_PATH safety margin. The OS limit is 260 characters; we use
 * 250 to leave room for UNC prefix overhead or other edge cases.
 */
const WIN_PATH_BUDGET = 250;

/**
 * Exit code reported when git never started at all (resolution or spawn
 * failure). Mirrors `GIT_SPAWN_FAILURE_EXIT_CODE` in `./merge.ts`; kept local
 * rather than shared so `core.ts` gains no import edge on `merge.ts`.
 */
const GIT_SPAWN_FAILURE_EXIT_CODE = 1;

/**
 * Runs a git command via `_internals.bunSpawn` and returns the exit code,
 * captured stdout, and captured stderr.
 *
 * Every call uses:
 * - Array-form command (never shell-string)
 * - Explicit `cwd`
 * - `stdin: 'ignore'` (prevents Bun/Windows pipe hangs)
 * - Bounded `timeout`
 * - Best-effort `proc.kill()` in `finally`
 *
 * Never throws on a start failure. Resolution and spawn are contained
 * TOGETHER, inside one guard, and mapped onto the non-zero `GitResult` this
 * function already returns for a git that did not succeed (the containment
 * shape used by `src/review/diff-source.ts`).
 *
 * `resolveGitExecutable()` no longer throws on its own account — every
 * non-accepting outcome returns the bare `'git'` name (issue #2236 BL-1, see
 * `src/utils/git-executable.ts`) — so the containment is no longer there to
 * catch a `GitBinaryMissingError`. It stays because the guarded region is
 * still genuinely throw-capable: the spawn it wraps throws, and
 * `_internals.resolveGitExecutable` is a DI seam a caller (or a test) can
 * replace with something that does. Resolving OUTSIDE the guard would let any
 * such throw escape `runGit` entirely — structurally the same leak as the
 * original `merge.ts` defect issue #2236 fixes.
 */
async function runGit(
	args: string[],
	cwd: string,
	timeoutMs = WORKTREE_TIMEOUT_MS,
): Promise<GitResult> {
	let proc: ReturnType<typeof _internals.bunSpawn>;
	try {
		proc = _internals.bunSpawn([_internals.resolveGitExecutable(), ...args], {
			cwd,
			timeout: timeoutMs,
			stdin: 'ignore' as const,
			stdout: 'pipe' as const,
			stderr: 'pipe' as const,
			env: { ...process.env, LC_ALL: 'C' },
		});
	} catch (error) {
		return {
			exitCode: GIT_SPAWN_FAILURE_EXIT_CODE,
			stdout: '',
			stderr: `git ${args[0] ?? 'command'} could not start in ${cwd}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	}
	try {
		const exitCode = await proc.exited;
		const stdout = await proc.stdout.text();
		const stderr = await proc.stderr.text();
		return { exitCode, stdout, stderr };
	} catch {
		return {
			exitCode: GIT_SPAWN_FAILURE_EXIT_CODE,
			stdout: '',
			stderr: `git ${args[0] ?? 'command'} output could not be read in ${cwd}`,
		};
	} finally {
		try {
			proc.kill();
		} catch {
			// best-effort — process may already be exited
		}
	}
}

// ---------------------------------------------------------------------------
// Exported functions
// ---------------------------------------------------------------------------

// ---- Path budget (Windows) ----

interface PathBudgetOk {
	ok: true;
}

interface PathBudgetExceeded {
	ok: false;
	error: string;
	suggestion: string;
}

/**
 * Checks whether the total path length for files inside a worktree would
 * exceed the Windows MAX_PATH budget (260 chars).
 *
 * On non-Windows platforms this is a no-op and always returns `{ ok: true }`.
 *
 * If `core.longpaths` is enabled in the git config (`true`), the MAX_PATH
 * limit does not apply (Git 2.35+) and the budget check is skipped entirely.
 * If the config query fails or returns anything other than `true`, the
 * existing budget check proceeds (fail-safe).
 *
 * The check runs `git ls-files` via `_internals.bunSpawn` to discover the
 * longest relative file path in the project, then computes
 * `worktreeRoot.length + 1 + longestRelativePath.length`. If this total is
 * >= 250 (a safety margin under 260), the budget is exceeded.
 *
 * @param worktreeRoot - Absolute path to the worktree root directory.
 * @param directory    - Project root (used as `cwd` for `git ls-files`).
 */
export async function checkPathBudget(
	worktreeRoot: string,
	directory: string,
): Promise<PathBudgetOk | PathBudgetExceeded> {
	if (_internals.platform !== 'win32') {
		return { ok: true };
	}

	// If core.longpaths is enabled, skip the budget check entirely.
	// Git 2.35+ bypasses MAX_PATH when this is true.
	// If the query throws, treat as undefined and proceed with budget check (fail-safe).
	let longPaths: string | undefined;
	try {
		longPaths = await _internals.getCoreLongPaths(directory);
	} catch {
		// Fail-safe: treat as undefined and proceed with budget check
	}
	if (longPaths === 'true') {
		return { ok: true };
	}

	// Issue #2236: resolving outside this guard let a throw from the
	// resolve-then-spawn sequence escape an otherwise fail-open advisory
	// check. (`resolveGitExecutable()` itself no longer throws — BL-1 made
	// every non-accepting outcome return the bare `'git'` name — but the spawn
	// does, and `_internals.resolveGitExecutable` is a replaceable DI seam.)
	// Resolution and spawn are contained together and mapped onto this
	// function's documented fail-open contract — every other failure below
	// (non-zero exit, empty output, longpaths query throw) already returns
	// `{ ok: true }`, and a git that cannot start must not be the one failure
	// mode that blocks worktree creation.
	let proc: ReturnType<typeof _internals.bunSpawn>;
	try {
		proc = _internals.bunSpawn(
			[_internals.resolveGitExecutable(), 'ls-files'],
			{
				cwd: directory,
				timeout: WORKTREE_TIMEOUT_MS,
				stdin: 'ignore' as const,
				stdout: 'pipe' as const,
				stderr: 'ignore' as const,
				env: { ...process.env, LC_ALL: 'C' },
			},
		);
	} catch {
		return { ok: true };
	}

	try {
		const exitCode = await proc.exited;
		const stdout = await proc.stdout.text();

		if (exitCode !== 0 || stdout.trim().length === 0) {
			return { ok: true };
		}

		const files = stdout.split(/\r?\n/);
		let longest = 0;
		for (const file of files) {
			if (file.length > longest) {
				longest = file.length;
			}
		}

		const totalPathLength = worktreeRoot.length + 1 + longest;
		if (totalPathLength >= WIN_PATH_BUDGET) {
			return {
				ok: false,
				error: `Total path budget exceeded: worktree root "${worktreeRoot}" (${worktreeRoot.length} chars) + longest file "${files.find((f) => f.length === longest)}" (${longest} chars) = ${totalPathLength} chars (budget: ${WIN_PATH_BUDGET})`,
				suggestion:
					'Set config.worktree_dir to a shorter absolute path, or let the auto-shorten feature relocate the worktree to the system temp directory.',
			};
		}

		return { ok: true };
	} catch {
		// The path budget is advisory: unreadable bounded output must not block a lane.
		return { ok: true };
	} finally {
		try {
			proc.kill();
		} catch {
			// best-effort — process may already be exited
		}
	}
}

/**
 * Returns a shortened worktree path under the system temp directory.
 *
 * On non-Windows platforms this is not typically needed but still returns
 * a deterministic path. The returned path is
 * `<os.tmpdir()>/swwt/<sessionId>/<laneId>`.
 *
 * @param directory  - Project root (unused but kept for API symmetry).
 * @param sessionId  - Lean turbo session identifier.
 * @param laneId     - Lane identifier.
 */
export function shortenWorktreePath(
	_directory: string,
	sessionId: string,
	laneId: string,
): string {
	// Resolve os.tmpdir() through realpathSync so the shortened worktree path
	// is canonical. On the GitHub windows-latest runner, os.tmpdir() returns
	// the 8.3 short name (C:\Users\RUNNER~1\...) while git worktree porcelain
	// emits the long form (C:\Users\runneradmin\...). Building the shortened
	// fallback path from the resolved long form keeps it consistent with the
	// porcelain output and with the realpath-resolved fixtures in the tests
	// (issue #1729 Windows quarantine).
	let tmp = _internals.osTmpdir();
	try {
		tmp = fs.realpathSync(tmp);
	} catch {
		// Best-effort: if tmpdir itself doesn't resolve (shouldn't happen in
		// practice), fall through with the lexical form.
	}
	return path.join(tmp, 'swwt', sessionId, laneId);
}

export interface ProvisionSuccess extends WorktreeHandle {}

export interface ProvisionFailure {
	error: string;
}

export interface RemoveSuccess {
	success: true;
}

export interface RemoveFailure {
	error: string;
}

export interface AutoCommitSuccess {
	committed: true;
	message: string;
}

export interface AutoCommitSkip {
	committed: false;
	reason: string;
}

export interface CleanSuccess {
	cleaned: true;
}

export interface CleanFailure {
	cleaned: false;
	error: string;
}

export interface CleanCheckSuccess {
	clean: true;
}

export interface CleanCheckFailure {
	clean: false;
	error: string;
}

export function makeWorktreeBranchName(
	sessionId: string,
	id: string,
	options: Pick<WorktreeOptions, 'purpose' | 'branchStyle'>,
): string {
	// Delegates to the shared grammar in src/config/swarm-branch.ts so that this
	// producer and the lane-detection recogniser (matchSwarmLaneBranch) cannot
	// drift. A new naming style must be added to that grammar, or lanes using it
	// become invisible to lane-permission scoping.
	return buildSwarmBranchName(
		sessionId,
		id,
		options.purpose,
		options.branchStyle === 'legacy-lane' && options.purpose === 'lane',
	);
}

/**
 * Creates a new git worktree for an isolated swarm execution unit.
 *
 * Branch naming defaults to `swarm/<purpose>/<sessionId>/<id>`. Lean Turbo
 * callers pass `branchStyle: 'legacy-lane'` to preserve
 * `swarm-lane/<sessionId>/<laneId>`.
 * Worktree path uses `options.worktreeDir` when set, otherwise defaults to
 * `<project-parent>/.swarm-worktrees/<sessionId>/<id>`.
 *
 * Before creating the worktree, checks whether the branch already exists
 * (via `git branch --list`) and returns an error if so.
 *
 * @param directory  - Project root (an absolute path to the git working tree).
 * @param id        - Execution unit identifier (for example, task or lane ID).
 * @param sessionId - Parent session identifier.
 * @param options   - Worktree purpose, branch naming, and path options.
 * @returns A worktree handle on success, or `{ error: string }` on failure.
 */

/**
 * Resolves the swarm-managed worktree base directory: `directory/worktreeDir`
 * when an override is configured, otherwise the project-INTERNAL default
 * `<project>/.swarm-worktrees` (issue #2527 root fix — the pre-#2527 default
 * was the project's PARENT, so every sibling checkout shared one base and
 * reclamation in one project could destroy another project's lanes).
 * Shared by `provisionWorktree` (path construction) and the
 * destructive-command guard / removeWorktree force fallback (containment
 * checks) so both sides agree on what counts as "swarm-managed". The legacy
 * parent-level base is migrated by `base-migration.ts`, never deleted.
 *
 * @param directory   - Project root (an absolute path to the git working tree).
 * @param worktreeDir - Optional worktree-dir override (relative to `directory`
 *                      or absolute). When absent, the default base is used.
 * @returns The absolute worktree base directory.
 */
export function resolveWorktreeBaseDir(
	directory: string,
	worktreeDir?: string,
): string {
	return worktreeDir
		? path.resolve(directory, worktreeDir)
		: path.resolve(directory, SWARM_WORKTREE_DIR_NAME);
}

/**
 * Checks whether `targetPath` is contained within the swarm-managed worktree
 * base directory (default base, plus any `worktreeDirOverrides`), using
 * `fs.realpathSync` on both sides to resolve symlinks/junctions before the
 * containment comparison — this both establishes containment AND defeats a
 * symlink/junction escape in one step. Fails closed (returns false) if the
 * target cannot be resolved (e.g. does not exist, or a permission error).
 * Case-insensitive comparison on Windows, matching `isInDeclaredScope` in
 * `src/hooks/guardrails/helpers.ts`.
 *
 * @param targetPath           - Path to check (relative to `directory` or absolute).
 * @param directory            - Project root, used to resolve relative targets
 *                               and the default base.
 * @param worktreeDirOverrides - Additional configured worktree-dir overrides
 *                               whose resolved bases are also treated as trusted.
 * @returns `true` when the resolved target is inside a trusted base, else `false`.
 */
export function isPathUnderSwarmWorktreeBase(
	targetPath: string,
	directory: string,
	worktreeDirOverrides: string[] = [],
): boolean {
	const caseInsensitive = process.platform === 'win32';
	let realTarget: string;
	try {
		realTarget = fs.realpathSync(path.resolve(directory, targetPath));
	} catch {
		return false;
	}
	const bases = [
		resolveWorktreeBaseDir(directory),
		...worktreeDirOverrides.map((d) => resolveWorktreeBaseDir(directory, d)),
	];
	const cmpTarget = caseInsensitive ? realTarget.toLowerCase() : realTarget;
	return bases.some((base) => {
		let realBase: string;
		try {
			realBase = fs.realpathSync(base);
		} catch {
			// Base may not exist yet (e.g. no worktrees created) — fall back to
			// the literal resolved path.
			realBase = path.resolve(base);
		}
		const cmpBase = caseInsensitive ? realBase.toLowerCase() : realBase;
		if (cmpTarget === cmpBase) return true;
		const rel = path.relative(cmpBase, cmpTarget);
		return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
	});
}

export async function provisionWorktree(
	directory: string,
	id: string,
	sessionId: string,
	options: WorktreeOptions,
): Promise<WorktreeProvisionResult> {
	const branchName = makeWorktreeBranchName(sessionId, id, options);

	// STRUCTURAL GUARD — a lane whose branch the recogniser cannot match is a
	// lane that will HANG.
	//
	// Lane permission scoping (src/config/lane-context.ts) identifies a lane by
	// its branch. If we provision one whose branch falls outside the grammar,
	// detection silently returns "not a lane", no permissions are pre-resolved,
	// and the first external_directory request in that lane parks forever on a
	// deferred no TUI can answer — the exact defect this subsystem exists to
	// remove, reintroduced silently.
	//
	// The realistic source is an unvalidated `sessionId`: tool arguments are
	// LLM-supplied (`sessionID: z.string()`), and the host's own `SessionID`
	// brand is only `isStartsWith("ses")`, so a value like `ses-run-1` reaches
	// here intact. Asserting at the provisioning boundary makes the defect
	// unreachable no matter where the id came from.
	//
	// Hard failure, not a warning: silently creating an unrecognisable lane is
	// strictly worse than refusing to create one.
	if (!matchSwarmLaneBranch(branchName)) {
		return {
			error:
				`Refusing to provision worktree: branch "${branchName}" does not match the swarm lane grammar, ` +
				`so lane permission scoping could not recognise it and the lane would hang on the first ` +
				`external-directory prompt. This is almost always an invalid sessionId ("${sessionId}"); ` +
				`it must look like "ses_" followed by letters/digits, and the execution-unit id ("${id}") ` +
				`must be a single path segment.`,
		};
	}

	// Resolve worktree path: explicit config or DD-6 default
	let worktreePath = path.resolve(
		resolveWorktreeBaseDir(directory, options.worktreeDir),
		sessionId,
		id,
	);

	// Windows path budget check (DD-8)
	const budgetResult = await checkPathBudget(worktreePath, directory);
	if (budgetResult.ok === false) {
		if (options.worktreeDir) {
			// User explicitly set worktree_dir — warn but proceed
			advisoryWarn(
				`[swarm] Path budget warning: ${budgetResult.error} ${budgetResult.suggestion}`,
			);
		} else {
			// Try auto-shortening to temp directory
			const shortPath = shortenWorktreePath(directory, sessionId, id);
			const shortBudget = await checkPathBudget(shortPath, directory);
			if (shortBudget.ok === false) {
				return { error: budgetResult.error };
			}
			worktreePath = shortPath;
		}
	}

	// Check if the branch already exists before creating the worktree
	const checkResult = await runGit(
		['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
		directory,
	);
	const existingLaneRefusal = {
		error: `Existing or unverifiable lane ${branchName} was preserved. Inspect ${worktreePath}, recover any work, remove that worktree and branch ${branchName} (\`git worktree prune\` if the directory is already gone), and delete the lane's recovery record if one exists, then retry.`,
	};
	if (options.refuseExistingLane && checkResult.exitCode !== 0) {
		try {
			if (
				checkResult.exitCode !== 1 ||
				_internals.statExistingLane(worktreePath)
			) {
				return existingLaneRefusal;
			}
		} catch (error) {
			return {
				error: `Cannot verify the lane path is unused: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
	if (checkResult.exitCode === 0) {
		// Branch exists — reconcile stale vs active worktree (FR-004)
		//
		// Always inspect ALL registered worktrees (not just the expected path).
		// A branch checked out in a different registered worktree (different
		// worktree_dir, shortened temp path, or previous concurrent session)
		// must be treated as an active collision even when the expected path
		// is missing on disk. Without this check, `git worktree add -f` would
		// silently create a second checkout of an active branch.
		const listResult = await runGit(
			['worktree', 'list', '--porcelain'],
			directory,
		);

		// Normalize a filesystem path for equality comparison against git
		// porcelain output. Beyond the trailing-slash/backslash normalization,
		// realpath-canonicalize so that Windows 8.3 short-name vs long-name
		// mismatches don't defeat the comparison (issue #1729 Windows quarantine:
		// GitHub's windows-latest RunnerAdmin user exposes the temp dir as
		// C:\Users\RUNNER~1\... while `git worktree list --porcelain` emits the
		// long form C:\Users\runneradmin\..., so a pure string compare silently
		// mismatches and the active-collision check at line ~409 fires
		// incorrectly — or, conversely, fails to detect a real collision).
		// realpathSync resolves both sides to the canonical underlying path.
		// Best-effort: if the path doesn't exist (e.g. a worktree whose
		// directory was removed but is still registered), fall back to the
		// lexical normalized form so porcelain parsing still works.
		const normalizeGitPath = (p: string): string => {
			const lexical = p.replace(/\\/g, '/').replace(/\/+$/, '');
			try {
				return fs.realpathSync(p).replace(/\\/g, '/').replace(/\/+$/, '');
			} catch {
				return lexical;
			}
		};
		const expectedPath = normalizeGitPath(worktreePath);

		// Parse all worktree entries from porcelain output.
		// Each entry has a "worktree <path>" line and optionally a
		// "branch refs/heads/<name>" line.
		interface ParsedWorktree {
			path: string;
			branch: string | undefined;
			/** #2208: git marks a registration `prunable` when its directory is gone. */
			prunable: boolean;
		}
		let entries: ParsedWorktree[] = [];

		if (listResult.exitCode !== 0) {
			const raw = listResult.stderr.trim() || listResult.stdout.trim();
			const bounded =
				raw.length > 500 ? `${raw.slice(0, 500)}... (truncated)` : raw;
			return {
				error: `worktree enumeration failed: ${bounded}`,
			};
		}

		const parsePorcelain = (stdout: string): ParsedWorktree[] => {
			const parsed: ParsedWorktree[] = [];
			let cur: ParsedWorktree = {
				path: '',
				branch: undefined,
				prunable: false,
			};
			for (const rawLine of stdout.split('\n')) {
				const line = rawLine.trim();
				if (line.startsWith('worktree ')) {
					if (cur.path) parsed.push(cur);
					cur = {
						path: normalizeGitPath(line.slice('worktree '.length)),
						branch: undefined,
						prunable: false,
					};
				} else if (line.startsWith('branch ')) {
					cur.branch = line.slice('branch '.length);
				} else if (line === 'prunable' || line.startsWith('prunable ')) {
					cur.prunable = true;
				}
			}
			if (cur.path) parsed.push(cur);
			return parsed;
		};
		entries = parsePorcelain(listResult.stdout);

		// #2208: a registration git itself marks `prunable` (worktree directory
		// deleted by a crash/kill mid-task while the branch survived) is stale
		// metadata, not an active lane. Without this, the classification below
		// treats the deleted path as an active collision and isCleanWorktree
		// fails on the missing directory — surfacing "expected worktree is
		// dirty" and stalling recovery. Prune the stale registration and
		// re-enumerate; the leftover branch then reconciles through the normal
		// stale-branch path below (ahead-count check + branch -d + re-add).
		const hasPrunableCollision = entries.some(
			(e) =>
				e.prunable &&
				(e.path === expectedPath || e.branch === `refs/heads/${branchName}`),
		);
		if (hasPrunableCollision && !options.refuseExistingLane) {
			const pruneResult = await runGit(['worktree', 'prune'], directory);
			if (pruneResult.exitCode !== 0) {
				return {
					error: `Failed to prune stale worktree registration: ${
						pruneResult.stderr.trim() || pruneResult.stdout.trim()
					}`,
				};
			}
			const relistResult = await runGit(
				['worktree', 'list', '--porcelain'],
				directory,
			);
			if (relistResult.exitCode !== 0) {
				const raw = relistResult.stderr.trim() || relistResult.stdout.trim();
				const bounded =
					raw.length > 500 ? `${raw.slice(0, 500)}... (truncated)` : raw;
				return {
					error: `worktree enumeration failed after prune: ${bounded}`,
				};
			}
			entries = parsePorcelain(relistResult.stdout);
		}

		if (options.refuseExistingLane) {
			entries = entries.filter((entry) => !entry.prunable);
		}

		// Case (b) active collision: branch is checked out in ANY registered
		// worktree, OR the expected path is itself registered (regardless of
		// on-disk presence).
		const expectedPathIsRegistered = entries.some(
			(e) => e.path === expectedPath,
		);
		const branchIsActiveAtExpectedPath = entries.some(
			(e) => e.branch === `refs/heads/${branchName}` && e.path === expectedPath,
		);
		const branchIsActiveElsewhere = entries.some(
			(e) => e.branch === `refs/heads/${branchName}` && e.path !== expectedPath,
		);

		if (
			branchIsActiveElsewhere ||
			(expectedPathIsRegistered && !branchIsActiveAtExpectedPath)
		) {
			return {
				error: `Branch already exists and worktree is active: ${branchName} (owned by another session)`,
			};
		}

		// A Lean lane name can recur while an earlier phase still owns its state.
		if (options.refuseExistingLane) return existingLaneRefusal;

		const aheadResult = await runGit(
			['rev-list', '--count', `HEAD..${branchName}`],
			directory,
		);
		if (aheadResult.exitCode !== 0) {
			return {
				error: `Failed to inspect stale worktree branch: ${aheadResult.stderr.trim() || aheadResult.stdout.trim()}`,
			};
		}
		const aheadCount = Number.parseInt(aheadResult.stdout.trim(), 10);
		if (!Number.isFinite(aheadCount) || aheadCount > 0) {
			return {
				error: `Branch already exists and has unmerged commits: ${branchName}`,
			};
		}

		if (branchIsActiveAtExpectedPath) {
			const clean = await isCleanWorktree(worktreePath);
			if (!clean) {
				return {
					error: `Branch already exists and expected worktree is dirty: ${branchName}`,
				};
			}
			const removeResult = await removeWorktree(worktreePath, directory, {
				force: true,
				worktreeDir: options.worktreeDir,
			});
			if (!('success' in removeResult)) {
				return { error: removeResult.error };
			}
		}

		const deleteResult = await runGit(['branch', '-d', branchName], directory);
		if (deleteResult.exitCode !== 0) {
			return {
				error: `Failed to delete stale worktree branch: ${deleteResult.stderr.trim() || deleteResult.stdout.trim()}`,
			};
		}
		await runGit(['worktree', 'prune'], directory);
	}

	// Create the worktree: git worktree add -b <branch> <path> HEAD
	const addResult = await runGit(
		['worktree', 'add', '-b', branchName, worktreePath, 'HEAD'],
		directory,
	);
	if (addResult.exitCode !== 0) {
		return {
			error: `Failed to create worktree: ${addResult.stderr.trim() || addResult.stdout.trim()}`,
		};
	}

	// Issue #2271 bug 1: `git worktree add` exiting 0 does not by itself prove
	// the lane is a registered, usable worktree — a concurrent prune, a partial
	// removal from a sibling dispatch's collision cleanup, or a half-consumed
	// `worktree remove` can leave a plain directory with no `.git` link. A coder
	// session created in such a directory writes files git can never attribute,
	// and settlement records dispatch_no_mutation even though the coder worked.
	// Probe git's own view of the lane before any session is created inside it.
	// (Deliberately a git probe, not a filesystem `.git` probe: lanes live
	// outside the project root by default, where rev-parse only succeeds inside
	// a genuinely registered worktree; and a filesystem probe breaks the
	// spawn-mocked provisioning tests whose lanes never exist on disk. A lane
	// rooted inside another repository via a custom worktree_dir would still
	// resolve — accepted residual, strictly narrower than the reported defect.)
	const revParseResult = await runGit(
		['rev-parse', '--git-dir'],
		worktreePath,
		WORKTREE_VERIFICATION_TIMEOUT_MS,
	);
	if (revParseResult.exitCode !== 0) {
		// The lane is unusable; remove the partial registration so the next
		// attempt provisions cleanly instead of colliding with this carcass.
		// removeWorktree never REJECTS — it resolves with { error } on failure
		// (Windows EBUSY/EPERM retries exhausted, non-force-refusable path) —
		// so a bare .catch() cannot observe that failure. Report the removal
		// outcome honestly instead of claiming the lane was removed.
		const removeResult = await removeWorktree(worktreePath, directory, {
			force: true,
			worktreeDir: options.worktreeDir,
		}).catch((removalError: unknown): { error: string } => ({
			error:
				removalError instanceof Error
					? removalError.message
					: String(removalError),
		}));
		const removalNote =
			'error' in removeResult
				? `The lane could NOT be removed (${removeResult.error}) — it may collide with the next provisioning attempt; clear ${worktreePath} manually if retries fail.`
				: 'The lane was removed; retry the dispatch.';
		return {
			error: `WORKTREE_VERIFICATION_FAILED: lane ${worktreePath} did not register as a usable git worktree (git rev-parse --git-dir failed in the lane: ${revParseResult.stderr.trim() || revParseResult.stdout.trim() || `exit ${revParseResult.exitCode}`}). ${removalNote}`,
		};
	}

	// Dependency preparation per depsStrategy (FR-101 / SC-101..SC-103)
	// 'skip' (default): no preparation — caller may emit advisory if task gates include test/build.
	// 'copy': recursive copy of host node_modules into lane (real files, not symlink).
	// 'link': platform-appropriate symlink/junction so lane resolves host's dependency entries at same paths.
	const strategy: DependencyPreparationStrategy =
		options.depsStrategy ?? 'skip';
	if (strategy !== 'skip') {
		const hostDepDir = path.join(directory, 'node_modules');
		const laneDepDir = path.join(worktreePath, 'node_modules');
		if (_internals.fs.existsSync(hostDepDir)) {
			try {
				if (strategy === 'copy') {
					await _internals.fs.cp(hostDepDir, laneDepDir, {
						recursive: true,
						force: true,
					});
				} else if (strategy === 'link') {
					const isWindows = _internals.platform === 'win32';
					// 'junction' on Windows for directory symlinks (no admin required for local targets);
					// 'dir' on POSIX.
					_internals.fs.symlinkSync(
						hostDepDir,
						laneDepDir,
						isWindows ? 'junction' : 'dir',
					);
				}
			} catch (e) {
				// Non-fatal: the lane may still function for tasks that do not require the deps,
				// or the subsequent commands will surface the real missing-dep error.
				log(
					`[swarm] deps_strategy '${strategy}' preparation failed for ${id}: ${e instanceof Error ? e.message : String(e)}`,
				);
			}
		} else {
			// SC-103: no silent no-op for copy/link when host node_modules is absent.
			// Return error so callers can fail-fast or surface loudly instead of provisioning a lane
			// that will immediately fail on any test/build command.
			return {
				error: `WORKTREE_DEPS_STRATEGY_HOST_DIR_MISSING: deps_strategy ${strategy} requires node_modules at ${hostDepDir} but it does not exist`,
			};
		}
	}

	// FR-102 / SC-105: Materialize declared scope into the lane's .swarm/scopes/
	// so that resolveScopeWithFallbacks({ directory: worktreePath, ... }) recovers
	// the narrow scope after a plugin restart (in-memory state is lost).
	// This makes the lane self-sufficient; the scope file is written under the
	// worktree root which inherits the primary .gitignore (excludes .swarm/).
	// Write is best-effort (defense-in-depth); failure is non-fatal.
	if (options.scope?.taskId && Array.isArray(options.scope.files)) {
		try {
			await _internals.writeScopeToDisk(
				worktreePath,
				options.scope.taskId,
				options.scope.files,
			);
		} catch {
			/* non-fatal — scope persistence is defense-in-depth */
		}
	}

	// FR-201 SC-124: Materialize lane runtime profile as `.swarm/lanes/{laneIndex}.env`.
	// This file allows child processes spawned inside the lane to source lane-specific
	// env vars (PORT, TMPDIR, cache redirects, etc.) by reading this file.
	// Write is best-effort (defense-in-depth); failure is non-fatal.
	if (options.laneProfile) {
		try {
			await _internals.writeLaneProfileToDisk(
				worktreePath,
				options.laneProfile.laneIndex,
				options.laneProfile.envOverrides,
			);
		} catch {
			/* non-fatal — profile materialization is defense-in-depth */
		}
	}

	return {
		worktreePath,
		branchName,
		purpose: options.purpose,
		id,
		sessionId,
	};
}

/**
 * Removes a git worktree, **without** `--force` by default.
 *
 * On Windows (`process.platform === 'win32'`), retries up to 3 times with a
 * 2-second delay when git's output reports a file lock: `EBUSY`, `EPERM`,
 * `Device or resource busy`, or `Permission denied` (DD-10; Git for Windows
 * reports a held handle as `Permission denied`). A best-effort GC runs before
 * each retry so evicted Bun SQLite statements release `swarm.db` (issue #3932
 * F-a). After exhausting retries the worktree is abandoned — the function
 * returns an error but does NOT throw. A residual directory left after git
 * unregisters the worktree is removed with the same kind of bounded,
 * GC-assisted lock retry, re-checking containment before every attempt.
 *
 * When `options.force` is set, the removal is escalated (issue #1708): if the
 * default non-forced removal gives up (either a non-retryable error such as the
 * "contains modified or untracked files, use --force" message on the first
 * attempt, or EBUSY/EPERM retries exhausted on Windows), a single
 * `git worktree remove --force` is attempted — but ONLY when `worktreePath`
 * resolves inside the swarm-managed worktree base directory
 * (`isPathUnderSwarmWorktreeBase`). A path outside that trusted base is NEVER
 * force-removed even if `force` is requested. When `force` is not set, behavior
 * is unchanged (non-force only; returns an error, does not throw, on exhaustion).
 *
 * @param worktreePath        - Absolute path to the worktree directory to remove.
 * @param projectRoot         - Absolute path to the project root (a git repository)
 *                              used as `cwd` for the `git worktree remove` command.
 *                              Required because the worktree's parent directory may
 *                              not itself be a git repository.
 * @param options             - Optional escalation controls.
 * @param options.force       - When true, opt into the forced-fallback removal
 *                              described above (scoped to the trusted base).
 * @param options.worktreeDir - The configured worktree-dir override, if any, so
 *                              the containment check trusts the same base
 *                              `provisionWorktree` used.
 * @returns `{ success: true }` on success or `{ error: string }` on failure.
 */
export async function removeWorktree(
	worktreePath: string,
	projectRoot: string,
	options?: { force?: boolean; worktreeDir?: string },
): Promise<RemoveSuccess | RemoveFailure> {
	try {
		return await _internals.withSettlementArtifactLifecycle(
			projectRoot,
			async () => {
				await _internals.assertSettlementArtifactsRemovable(projectRoot, {
					path: worktreePath,
				});
				return removeWorktreeUnderLifecycleLock(
					worktreePath,
					projectRoot,
					options,
				);
			},
		);
	} catch (error) {
		return {
			error: `CODER_SETTLEMENT_ARTIFACT_REMOVAL_REFUSED: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export interface LandedWorktreeRemovalOptions {
	branchName: string;
	expectedTip?: string;
	worktreeDir?: string;
	retainBranch?: boolean;
	dispatchCallId?: string;
}

interface LandedWorktreeRecord {
	path: string;
	head?: string;
	branch?: string;
	locked?: boolean;
}

interface LandedDisposableFile {
	relativePath: string;
	absPath: string;
	stat: fs.Stats;
}

const LANDED_STATE_MANIFEST_MAX_BYTES = 4096;

function landedDirectStat(candidate: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(candidate);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

function requireLandedDirectDirectory(candidate: string): void {
	const stat = landedDirectStat(candidate);
	if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new Error(
			`lane state preservation path is not a direct directory: ${candidate}`,
		);
	}
}

function matchesLandedStateManifest(
	candidate: string,
	expected: Buffer,
): boolean {
	const stat = landedDirectStat(candidate);
	if (!stat?.isFile() || stat.size !== expected.length) return false;
	const fd = fs.openSync(candidate, 'r');
	try {
		const actual = Buffer.alloc(expected.length + 1);
		const bytesRead = fs.readSync(fd, actual, 0, actual.length, 0);
		return (
			bytesRead === expected.length &&
			actual.subarray(0, bytesRead).equals(expected)
		);
	} finally {
		fs.closeSync(fd);
	}
}

/** Newest preservation slots kept under `.swarm/landed-lane-state/`. */
export const LANDED_STATE_SLOT_RETENTION = 20;
/** Distinct `state`, `state-2` .. `state-N` directories one slot may hold. */
const LANDED_STATE_VARIANT_LIMIT = 20;
const LANDED_STATE_COPY_ENTRY_LIMIT = 50_000;
const LANDED_STATE_COPY_BYTE_LIMIT = 1024 * 1024 * 1024;
const LANDED_LANE_LOCK_ENTRY_LIMIT = 1000;
const LANDED_LANE_LOCK_MAX_BYTES = 64 * 1024;

const LANDED_RMDIR_RETRY_DELAYS_MS = [10, 25, 50, 100, 200] as const;

/** Non-recursive rmdir with the same bounded Windows-lock retry as unlink. */
function rmdirLandedWithRetry(directoryPath: string): void {
	for (let attempt = 0; ; attempt++) {
		try {
			_internals.rmdirSync(directoryPath);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (
				(code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') ||
				attempt >= LANDED_RMDIR_RETRY_DELAYS_MS.length
			) {
				throw error;
			}
			Atomics.wait(
				new Int32Array(new SharedArrayBuffer(4)),
				0,
				0,
				LANDED_RMDIR_RETRY_DELAYS_MS[attempt],
			);
		}
	}
}

function isLandedLockOwnerAlive(pid: unknown): boolean | undefined {
	if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return undefined;
	try {
		process.kill(pid as number, 0);
		return true;
	} catch (error) {
		// Same rule as parallel/file-locks: only ESRCH proves the owner dead.
		return (error as NodeJS.ErrnoException).code !== 'ESRCH';
	}
}

/**
 * True when a `.swarm/locks` entry no longer protects anything, following
 * `parallel/file-locks.ts`: a live owner pid always blocks; a provably dead
 * owner, an expired lane sidecar, or an ownerless artifact past the lock TTL
 * does not. Unrecognized entries always block.
 */
function isStaleLandedLaneLock(locks: string, name: string): boolean {
	const entry = path.join(locks, name);
	const stat = fs.lstatSync(entry);
	if (stat.isSymbolicLink()) return false;
	const aged = Date.now() - stat.mtimeMs > LOCK_TIMEOUT_MS;
	if (stat.isDirectory()) return name.endsWith('.lock') && aged;
	if (!stat.isFile() || stat.size > LANDED_LANE_LOCK_MAX_BYTES) return false;
	let payload: {
		ownerPid?: unknown;
		breakerPid?: unknown;
		expiresAt?: unknown;
	} = {};
	try {
		payload = JSON.parse(fs.readFileSync(entry, 'utf8')) ?? {};
	} catch {
		// Torn or foreign bytes: ownerless, so only the TTL can retire it.
	}
	if (name.endsWith('.breaking') || name.includes('.take.')) {
		const alive = isLandedLockOwnerAlive(payload.breakerPid);
		return alive === undefined ? aged : !alive;
	}
	if (name.endsWith('.lck')) {
		const alive = isLandedLockOwnerAlive(payload.ownerPid);
		return alive === undefined ? aged : !alive;
	}
	if (name.endsWith('.meta')) {
		if (
			typeof payload.expiresAt === 'number' &&
			payload.expiresAt < Date.now()
		) {
			return true;
		}
		return isLandedLockOwnerAlive(payload.ownerPid) === false;
	}
	if (name.endsWith('.lock')) {
		return aged && !landedDirectStat(`${entry}.lock`);
	}
	return false;
}

function assertLandedLaneLocksReleased(source: string): void {
	const locks = path.join(source, 'locks');
	const locksStat = landedDirectStat(locks);
	if (!locksStat) return;
	if (locksStat.isSymbolicLink() || !locksStat.isDirectory()) {
		throw new Error(`lane lock path is not a direct directory: ${locks}`);
	}
	const directory = fs.opendirSync(locks);
	try {
		let seen = 0;
		for (
			let entry = directory.readSync();
			entry !== null;
			entry = directory.readSync()
		) {
			if (
				++seen > LANDED_LANE_LOCK_ENTRY_LIMIT ||
				!isStaleLandedLaneLock(locks, entry.name)
			) {
				throw new Error(
					`lane lock directory is occupied and must be preserved in place: ${locks}`,
				);
			}
		}
	} finally {
		directory.closeSync();
	}
}

function hashLandedFile(filePath: string): string {
	const hash = createHash('sha256');
	const buffer = Buffer.alloc(64 * 1024);
	const fd = fs.openSync(filePath, 'r');
	try {
		for (;;) {
			const read = fs.readSync(fd, buffer, 0, buffer.length, null);
			if (read === 0) break;
			hash.update(buffer.subarray(0, read));
		}
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest('hex');
}

/**
 * Cross-device fallback: copy lane state without following links into a
 * temporary sibling inside the slot, verify it, publish it with a rename, and
 * only then remove exactly the source entries that were copied.
 */
function copyLandedStateAcrossDevices(
	source: string,
	slot: string,
	destination: string,
): void {
	const staging = path.join(slot, `state.tmp-${randomUUID()}`);
	const copied: Array<{ from: string; stat: fs.Stats }> = [];
	const directories: string[] = [];
	let entries = 0;
	let bytes = 0;
	const copy = (from: string, to: string): void => {
		const stat = fs.lstatSync(from);
		bytes += stat.isFile() ? stat.size : 0;
		if (
			++entries > LANDED_STATE_COPY_ENTRY_LIMIT ||
			bytes > LANDED_STATE_COPY_BYTE_LIMIT
		) {
			throw new Error('lane state exceeds the cross-device copy limit');
		}
		if (stat.isSymbolicLink()) {
			fs.symlinkSync(fs.readlinkSync(from), to);
		} else if (stat.isDirectory()) {
			fs.mkdirSync(to);
			directories.push(from);
			for (const name of fs.readdirSync(from)) {
				copy(path.join(from, name), path.join(to, name));
			}
			return;
		} else if (stat.isFile()) {
			fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
			if (hashLandedFile(from) !== hashLandedFile(to)) {
				throw new Error(`lane state copy verification failed: ${from}`);
			}
		} else {
			throw new Error(`lane state holds a special file: ${from}`);
		}
		copied.push({ from, stat });
	};
	try {
		copy(source, staging);
		renameSyncWithRetry(staging, destination);
	} catch (error) {
		// Only our own partial copy is removed; the source is untouched.
		fs.rmSync(staging, { recursive: true, force: true });
		throw error;
	}
	for (const file of copied) {
		if (!sameLandedFileStat(file.stat, fs.lstatSync(file.from))) {
			throw new Error(
				`lane state changed during cross-device preservation; both trees are retained: ${source}; ${destination}`,
			);
		}
		unlinkSyncWithRetry(file.from);
	}
	// `directories` is parent-first, so reverse order is deepest-first.
	for (const directory of directories.reverse()) {
		rmdirLandedWithRetry(directory);
	}
}

/** Keep the newest slots by modification time; never the one just written. */
function pruneLandedStateSlots(storageRoot: string, currentSlot: string): void {
	try {
		const others = fs
			.readdirSync(storageRoot, { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isDirectory() &&
					entry.name !== currentSlot &&
					/^[0-9a-f]{64}$/.test(entry.name),
			)
			.map((entry) => {
				const slot = path.join(storageRoot, entry.name);
				return { slot, mtimeMs: fs.lstatSync(slot).mtimeMs };
			})
			.sort((left, right) => right.mtimeMs - left.mtimeMs);
		for (const stale of others.slice(LANDED_STATE_SLOT_RETENTION - 1)) {
			// rmSync unlinks symlinks inside the slot without following them.
			fs.rmSync(stale.slot, { recursive: true, force: true });
		}
	} catch (error) {
		log(
			`[swarm] landed lane state retention skipped: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Move the entire ignored lane state out of Git's removal target. A stable slot
 * and exact manifest make an interrupted move recoverable without scanning or
 * guessing which artifact belongs to this worktree. The lifecycle lock protects
 * in-process retries; a preserved `state` directory is never overwritten.
 */
function preserveLandedSwarmState(
	projectRoot: string,
	worktreeRoot: string,
	branchName: string,
	branchTip: string,
	dispatchCallId?: string,
): void {
	const source = path.join(worktreeRoot, '.swarm');
	const projectState = path.join(projectRoot, '.swarm');
	const storageRoot = path.join(projectState, 'landed-lane-state');
	if (
		sameLandedPath(worktreeRoot, storageRoot) ||
		isLandedPathInsideBase(storageRoot, worktreeRoot)
	) {
		throw new Error(
			'lane state preservation destination overlaps the worktree',
		);
	}
	const identity = JSON.stringify({
		projectRoot,
		worktreeRoot,
		branchName,
		branchTip,
		dispatchCallId,
	});
	const slotName = createHash('sha256').update(identity).digest('hex');
	const slot = path.join(storageRoot, slotName);
	const manifestPath = path.join(slot, 'manifest.json');
	const manifest = Buffer.from(
		`${JSON.stringify({ schema: 1, status: 'PREPARED', identity })}\n`,
	);
	if (manifest.length > LANDED_STATE_MANIFEST_MAX_BYTES) {
		throw new Error(
			'lane state preservation identity exceeds the manifest limit',
		);
	}
	const sourceStat = landedDirectStat(source);
	if (
		sourceStat &&
		(sourceStat.isSymbolicLink() || !sourceStat.isDirectory())
	) {
		throw new Error(
			'lane .swarm is not a direct directory and must be preserved in place',
		);
	}
	if (sourceStat) assertLandedLaneLocksReleased(source);
	const slotStat = landedDirectStat(slot);
	if (!sourceStat && !slotStat) return;
	if (!landedDirectStat(projectState)) fs.mkdirSync(projectState);
	requireLandedDirectDirectory(projectState);
	if (!landedDirectStat(storageRoot)) fs.mkdirSync(storageRoot);
	requireLandedDirectDirectory(storageRoot);
	if (!slotStat) fs.mkdirSync(slot);
	requireLandedDirectDirectory(slot);

	const variants = Array.from(
		{ length: LANDED_STATE_VARIANT_LIMIT },
		(_, index) => path.join(slot, index === 0 ? 'state' : `state-${index + 1}`),
	);
	const preserved = variants.filter((candidate) => {
		const stat = landedDirectStat(candidate);
		if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
			throw new Error(
				`lane state preservation slot cannot be reconciled: ${slot}`,
			);
		}
		return stat !== undefined;
	});
	if (!matchesLandedStateManifest(manifestPath, manifest)) {
		// A crash can leave no manifest, or a truncated one. Anything else is
		// foreign content and is left for the operator.
		const current = landedDirectStat(manifestPath);
		if (
			current &&
			(!current.isFile() ||
				current.size >= manifest.length ||
				!manifest
					.subarray(0, current.size)
					.equals(fs.readFileSync(manifestPath)))
		) {
			throw new Error(
				`lane state preservation slot cannot be reconciled: ${slot}`,
			);
		}
		if (!sourceStat && preserved.length === 0) return;
		const pending = path.join(slot, `manifest.json.tmp-${randomUUID()}`);
		fs.writeFileSync(pending, manifest, { flag: 'wx' });
		renameSyncWithRetry(pending, manifestPath);
	}
	if (!sourceStat) {
		if (preserved.length > 0) return;
		throw new Error(
			`lane state preservation source and destination are absent: ${source}; ${variants[0]}`,
		);
	}
	const destination = variants.find(
		(candidate) => !preserved.includes(candidate),
	);
	if (!destination) {
		throw new Error(
			`lane state preservation slot has no free state directory: ${source}; ${slot}`,
		);
	}
	// An open SQLite handle blocks the directory rename on Windows.
	_internals.closeProjectDb(worktreeRoot);
	const beforeAttempt = (): void => {
		requireLandedDirectDirectory(projectState);
		requireLandedDirectDirectory(storageRoot);
		requireLandedDirectDirectory(slot);
		requireLandedDirectDirectory(source);
		if (landedDirectStat(destination)) {
			throw new Error(
				`lane state preservation destination appeared: ${destination}`,
			);
		}
	};
	try {
		_internals.renameLaneState(source, destination, beforeAttempt);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error;
		beforeAttempt();
		copyLandedStateAcrossDevices(source, slot, destination);
	}
	requireLandedDirectDirectory(destination);
	pruneLandedStateSlots(storageRoot, slotName);
}

interface LandedTreeFile {
	relativePath: string;
	absPath: string;
	stat: fs.Stats;
}

interface LandedTreeDirectory {
	relativePath: string;
	absPath: string;
}

interface LandedTreeInventory {
	files: LandedTreeFile[];
	directories: LandedTreeDirectory[];
}

/**
 * Remove a lane after its merge has been verified. This path deliberately
 * does not share removeWorktree's force fallback or residual-directory cleanup:
 * every file Git could discard is inventoried first and the checkout is
 * revalidated after selectively deleting recognized runtime/generated files.
 */
export async function removeLandedWorktree(
	worktreePath: string,
	projectRoot: string,
	options: LandedWorktreeRemovalOptions,
): Promise<RemoveSuccess | RemoveFailure> {
	try {
		return await _internals.withSettlementArtifactLifecycle(
			projectRoot,
			async () => {
				await _internals.assertSettlementArtifactsRemovable(projectRoot, {
					path: worktreePath,
					branch: options.branchName,
				});
				return removeLandedWorktreeUnderLifecycleLock(
					worktreePath,
					projectRoot,
					options,
				);
			},
		);
	} catch (error) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: ' +
				(error instanceof Error ? error.message : String(error)),
		};
	}
}

function normalizeLandedPathKey(candidate: string): string {
	const resolved = path.resolve(candidate).replace(/\\/g, '/');
	return _internals.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isLandedPathInsideBase(target: string, base: string): boolean {
	const targetKey = normalizeLandedPathKey(target);
	const baseKey = normalizeLandedPathKey(base);
	const relative = path.posix.relative(baseKey, targetKey);
	return (
		relative.length > 0 &&
		relative !== '..' &&
		!relative.startsWith('../') &&
		!path.posix.isAbsolute(relative)
	);
}

function isTrustedLandedWorktreePath(
	worktreePath: string,
	projectRoot: string,
	worktreeDir?: string,
): boolean {
	if (!path.isAbsolute(worktreePath)) return false;
	const target = path.resolve(worktreePath);
	const physicalTarget = canonicalExistingFilesystemPath(target);
	const bases = [
		resolveWorktreeBaseDir(projectRoot),
		...(worktreeDir ? [resolveWorktreeBaseDir(projectRoot, worktreeDir)] : []),
	];
	return bases.some((base) => {
		// Missing paths occur on retries. Do not mix a lexical short path with
		// the native path of its existing counterpart in that comparison.
		const physicalBase = canonicalExistingFilesystemPath(base);
		if (physicalTarget !== null) {
			return (
				physicalBase !== null &&
				isLandedPathInsideBase(physicalTarget, physicalBase)
			);
		}
		return isLandedPathInsideBase(target, base);
	});
}

function parseLandedWorktreeList(output: string): LandedWorktreeRecord[] {
	const records: LandedWorktreeRecord[] = [];
	let current: LandedWorktreeRecord = { path: '' };
	const finish = () => {
		if (!current.path) {
			current = { path: '' };
			return;
		}
		if (current.branch && !current.head) {
			throw new Error('registered worktree record is missing its HEAD');
		}
		records.push(current);
		current = { path: '' };
	};
	for (const rawLine of output.split(/\r?\n/)) {
		const line = rawLine.trimEnd();
		if (!line) {
			finish();
		} else if (line.startsWith('worktree ')) {
			if (current.path) finish();
			current.path = line.slice('worktree '.length);
		} else if (line.startsWith('HEAD ')) {
			current.head = line.slice('HEAD '.length).toLowerCase();
		} else if (line.startsWith('branch ')) {
			current.branch = line.slice('branch '.length);
		} else if (line === 'locked' || line.startsWith('locked ')) {
			current.locked = true;
		}
	}
	finish();
	return records;
}

async function requireLandedGitOutput(
	args: string[],
	cwd: string,
	label: string,
): Promise<string> {
	const result = await runLandedGit(args, cwd);
	if (result.exitCode !== 0) {
		throw new Error(
			label +
				': ' +
				(result.stderr.trim() ||
					result.stdout.trim() ||
					`git exited ${result.exitCode}`),
		);
	}
	return result.stdout.trim();
}

async function requireLandedGitRawOutput(
	args: string[],
	cwd: string,
	label: string,
): Promise<string> {
	const result = await runLandedGit(args, cwd);
	if (result.exitCode !== 0) {
		throw new Error(
			label +
				': ' +
				(result.stderr.trim() ||
					result.stdout.trim() ||
					`git exited ${result.exitCode}`),
		);
	}
	return result.stdout;
}

const LANDED_GIT_STDOUT_LIMIT_BYTES = 4 * 1024 * 1024;
const LANDED_GIT_STDERR_LIMIT_BYTES = 64 * 1024;
const LANDED_WORKTREE_PATH_LIMIT = 5000;
// This repo has over 9,000 tracked paths. Keep the tracked-tree inventory
// separately bounded while leaving the smaller untracked-file safety cap intact.
// `git ls-files` output remains capped by LANDED_GIT_STDOUT_LIMIT_BYTES.
const LANDED_TRACKED_TREE_PATH_LIMIT = 50_000;
// Ignored dependency/cache trees are walked directly and do not count against
// LANDED_WORKTREE_PATH_LIMIT; this bounds that walk.
const LANDED_DISPOSABLE_TREE_ENTRY_LIMIT = 500_000;
/** Directory names whose git-ignored contents are reproducible. */
const LANDED_DEPENDENCY_TREE_NAMES: ReadonlySet<string> = new Set([
	'node_modules',
	'__pycache__',
	'.venv',
	'venv',
	'target',
	'.next',
	'.pytest_cache',
	'.mypy_cache',
	'.ruff_cache',
	'.gradle',
]);
/** Name prefix of the stage, cleanup and escrow siblings of a landed lane. */
export const LANDED_CLEANUP_SIBLING_PREFIX = '.swarm-landed-';
/** Retained siblings per directory before further cleanup refuses. */
export const LANDED_CLEANUP_SIBLING_LIMIT = 20;

async function readLandedGitStreamBounded(
	stream: ReadableStream<Uint8Array>,
	limitBytes: number,
): Promise<string> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			totalBytes += next.value.byteLength;
			if (totalBytes > limitBytes) {
				await reader.cancel();
				throw new Error(
					'git output exceeded the landed cleanup inspection limit',
				);
			}
			chunks.push(next.value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function runLandedGit(args: string[], cwd: string): Promise<GitResult> {
	let proc: ReturnType<typeof _internals.bunSpawn>;
	try {
		proc = _internals.bunSpawn([_internals.resolveGitExecutable(), ...args], {
			cwd,
			timeout: WORKTREE_TIMEOUT_MS,
			stdin: 'ignore' as const,
			stdout: 'pipe' as const,
			stderr: 'pipe' as const,
			env: { ...process.env, LC_ALL: 'C' },
		});
	} catch (error) {
		throw new Error(
			'git could not start for landed cleanup: ' +
				(error instanceof Error ? error.message : String(error)),
		);
	}
	const stdoutTask = readLandedGitStreamBounded(
		proc.stdout as unknown as ReadableStream<Uint8Array>,
		LANDED_GIT_STDOUT_LIMIT_BYTES,
	);
	const stderrTask = readLandedGitStreamBounded(
		proc.stderr as unknown as ReadableStream<Uint8Array>,
		LANDED_GIT_STDERR_LIMIT_BYTES,
	);
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			stdoutTask,
			stderrTask,
			proc.exited,
		]);
		return { stdout, stderr, exitCode };
	} catch (error) {
		try {
			proc.kill();
		} catch {
			// The process may have exited while its bounded streams were settling.
		}
		await Promise.allSettled([stdoutTask, stderrTask, proc.exited]);
		throw error;
	} finally {
		try {
			proc.kill();
		} catch {
			// best-effort; the process normally exited above
		}
	}
}

async function readLandedBranchTip(
	projectRoot: string,
	branchRef: string,
): Promise<string | undefined> {
	const result = await runLandedGit(
		['rev-parse', '--verify', '--quiet', `${branchRef}^{commit}`],
		projectRoot,
	);
	if (result.exitCode === 1) return undefined;
	if (result.exitCode !== 0) {
		throw new Error(
			'cannot inspect branch ref: ' +
				(result.stderr.trim() ||
					result.stdout.trim() ||
					`git exited ${result.exitCode}`),
		);
	}
	const tip = result.stdout.trim().toLowerCase();
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip)) {
		throw new Error('branch ref returned an invalid object id');
	}
	return tip;
}

function sameLandedPath(left: string, right: string): boolean {
	const physicalLeft = canonicalExistingFilesystemPath(left);
	const physicalRight = canonicalExistingFilesystemPath(right);
	if (physicalLeft !== null && physicalRight !== null)
		return physicalLeft === physicalRight;
	return normalizeLandedPathKey(left) === normalizeLandedPathKey(right);
}

function getLandedWorktreeRecordPath(record: LandedWorktreeRecord): string {
	if (!path.isAbsolute(record.path)) {
		throw new Error('git returned a non-absolute registered worktree path');
	}
	let resolved = path.resolve(record.path);
	try {
		resolved = fs.realpathSync(resolved);
	} catch {
		// A prunable worktree can have no directory; lexical identity still lets
		// us distinguish it from an absent, already-removed lane.
	}
	return resolved;
}

function getLandedWorktreeRecordsForPath(
	records: LandedWorktreeRecord[],
	worktreePath: string,
): LandedWorktreeRecord[] {
	return records.filter((record) =>
		sameLandedPath(getLandedWorktreeRecordPath(record), worktreePath),
	);
}

function getLandedBranchOwners(
	records: LandedWorktreeRecord[],
	branchRef: string,
): LandedWorktreeRecord[] {
	return records.filter((record) => record.branch === branchRef);
}

function normalizeLandedRelativePath(candidate: string): string {
	if (!candidate || candidate.includes('\uFFFD')) {
		throw new Error('Git returned an empty or undecodable untracked path');
	}
	if (/[\r\n]/.test(candidate)) {
		throw new Error('Git returned an ambiguous untracked path');
	}
	const normalized = candidate.replace(/\\/g, '/');
	if (
		normalized.startsWith('/') ||
		/^[A-Za-z]:/.test(normalized) ||
		normalized
			.split('/')
			.some((segment) => !segment || segment === '.' || segment === '..')
	) {
		throw new Error('Git returned an unsafe untracked path');
	}
	return normalized;
}

function isCredentialLikeLandedPath(relativePath: string): boolean {
	return relativePath.split('/').some((segment) => {
		const name = segment.toLowerCase();
		return (
			name === '.env' ||
			name.startsWith('.env.') ||
			/(?:credential|secret|token|private[-_.]?key|id_rsa|id_ed25519)/i.test(
				name,
			) ||
			/\.(?:pem|key|p12|pfx)$/i.test(name)
		);
	});
}

function parseLandedNulPaths(
	output: string,
	pathLimit = LANDED_WORKTREE_PATH_LIMIT,
	kind = 'untracked',
	allowDirectories = false,
): string[] {
	if (output.length === 0) return [];
	if (!output.endsWith('\u0000')) {
		throw new Error(`Git returned a malformed NUL-delimited ${kind} path list`);
	}
	const entries = output.slice(0, -1).split('\u0000');
	if (entries.length > pathLimit) {
		throw new Error(
			`${kind} worktree inventory exceeds the landed cleanup limit`,
		);
	}
	for (const entry of entries) {
		if (!entry || (!allowDirectories && entry.endsWith('/'))) {
			throw new Error(
				'Git returned an empty path or an ignored directory instead of a file inventory',
			);
		}
	}
	return entries;
}

/**
 * Narrow secret-file test used inside dependency trees, where package and
 * module names such as `js-tokens` or `tokenize.js` are not credentials.
 */
function isSecretDependencyFileName(name: string): boolean {
	const lower = name.toLowerCase();
	if (lower === 'cacert.pem') return false; // public CA bundle (certifi, pip)
	return (
		lower === '.env' ||
		lower.startsWith('.env.') ||
		lower === '.netrc' ||
		/^(?:id_rsa|id_ed25519)(?:\.pub)?$/.test(lower) ||
		/^(?:credentials?|secrets?|tokens?)(?:\.(?:json|ya?ml|toml|ini|txt))?$/.test(
			lower,
		) ||
		/\.(?:pem|key|p12|pfx)$/.test(lower)
	);
}

/**
 * Index of the dependency/cache directory segment in a path, or -1. A directory
 * that holds tracked files is source (e.g. `src/target/`), not a generated tree.
 */
function landedDependencyTreeIndex(
	segments: readonly string[],
	finalIsLink: boolean,
	trackedDirectories: ReadonlySet<string>,
): number {
	const limit = finalIsLink ? segments.length : segments.length - 1;
	for (let index = 0; index < limit; index++) {
		if (
			LANDED_DEPENDENCY_TREE_NAMES.has(segments[index]) &&
			!trackedDirectories.has(segments.slice(0, index + 1).join('/'))
		) {
			return index;
		}
	}
	return -1;
}

/**
 * Applies only to paths from the git-ignored inventory. A non-ignored untracked
 * path is never disposable.
 */
function isLandedPathDisposable(
	relativePath: string,
	isLink: boolean,
	trackedDirectories: ReadonlySet<string>,
): boolean {
	const segments = relativePath.split('/');
	// The original lane state has already moved. Any .swarm path seen by
	// inventory now belongs to a late writer and must stay in the checkout.
	if (segments[0] === '.swarm' || segments.includes('.git')) return false;
	const tree = landedDependencyTreeIndex(segments, isLink, trackedDirectories);
	if (tree >= 0) {
		return (
			!isCredentialLikeLandedPath(segments.slice(0, tree).join('/')) &&
			!isSecretDependencyFileName(segments[segments.length - 1])
		);
	}
	// Only these exact repository-root output directories are recognized as
	// generated. A suffix match such as src/debug.log is user work and stays.
	return (
		!isLink &&
		!isCredentialLikeLandedPath(relativePath) &&
		segments.length > 1 &&
		['dist', 'build', '.turbo', 'coverage'].includes(segments[0]) &&
		!trackedDirectories.has(segments[0])
	);
}

function isLandedInDependencyTree(
	file: LandedDisposableFile,
	trackedDirectories: ReadonlySet<string>,
): boolean {
	return (
		landedDependencyTreeIndex(
			file.relativePath.split('/'),
			file.stat.isSymbolicLink(),
			trackedDirectories,
		) >= 0
	);
}

function requireLandedDirectParents(
	worktreeRoot: string,
	normalized: string,
): void {
	let parent = worktreeRoot;
	for (const segment of normalized.split('/').slice(0, -1)) {
		parent = path.join(parent, segment);
		const parentStat = fs.lstatSync(parent);
		if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
			throw new Error(
				`untracked path traverses a non-directory or symlink: ${normalized}`,
			);
		}
	}
}

function getLandedDisposableFile(
	worktreeRoot: string,
	relativePath: string,
	trackedDirectories: ReadonlySet<string>,
): LandedDisposableFile {
	const normalized = normalizeLandedRelativePath(relativePath);
	requireLandedDirectParents(worktreeRoot, normalized);
	const absPath = path.join(worktreeRoot, ...normalized.split('/'));
	const relativeFromRoot = path.relative(worktreeRoot, absPath);
	if (relativeFromRoot.startsWith('..') || path.isAbsolute(relativeFromRoot)) {
		throw new Error(`untracked path escaped the worktree: ${normalized}`);
	}
	const stat = fs.lstatSync(absPath);
	if (
		!isLandedPathDisposable(
			normalized,
			stat.isSymbolicLink(),
			trackedDirectories,
		)
	) {
		throw new Error(
			`untracked source or credential must be preserved: ${normalized}`,
		);
	}
	if (!stat.isSymbolicLink() && !stat.isFile()) {
		throw new Error(
			`untracked path is not a direct regular file: ${normalized}`,
		);
	}
	return { relativePath: normalized, absPath, stat };
}

/**
 * Changes to ctime (NTFS ChangeTime on Windows) cannot be masked by utimes.
 * Pass `afterFileRename` when the rename of this file itself moved its ctime.
 */
function sameLandedFileStat(
	left: fs.Stats,
	right: fs.Stats,
	afterFileRename = false,
): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.mode === right.mode &&
		left.size === right.size &&
		left.mtimeMs === right.mtimeMs &&
		// Renaming or unlinking one hard link changes its siblings' ctime.
		(afterFileRename || left.nlink !== 1 || left.ctimeMs === right.ctimeMs)
	);
}

interface LandedDisposableInventory {
	files: LandedDisposableFile[];
	/** Directories of wholly ignored trees, removed once their files are. */
	directories: LandedTreeDirectory[];
}

/** True when the lane's root node_modules links to the project's own. */
function isHostDependencyLink(
	worktreeRoot: string,
	projectRoot: string,
): boolean {
	const link = path.join(worktreeRoot, 'node_modules');
	if (!landedDirectStat(link)?.isSymbolicLink()) return false;
	const target = canonicalExistingFilesystemPath(link);
	return (
		target !== null &&
		target ===
			canonicalExistingFilesystemPath(path.join(projectRoot, 'node_modules'))
	);
}

/** Bounded, non-following walk of a wholly git-ignored directory. */
function walkLandedIgnoredDirectory(
	worktreeRoot: string,
	rootRelative: string,
	inventory: LandedDisposableInventory,
	trackedDirectories: ReadonlySet<string>,
): void {
	const pending = [rootRelative];
	while (pending.length > 0) {
		const relativeDirectory = pending.pop() as string;
		const absDirectory = path.join(
			worktreeRoot,
			...relativeDirectory.split('/'),
		);
		inventory.directories.push({
			relativePath: relativeDirectory,
			absPath: absDirectory,
		});
		for (const name of fs.readdirSync(absDirectory)) {
			if (name === '.git') {
				throw new Error(
					`nested repository must be preserved: ${relativeDirectory}`,
				);
			}
			if (
				inventory.files.length + inventory.directories.length >=
				LANDED_DISPOSABLE_TREE_ENTRY_LIMIT
			) {
				throw new Error(
					'ignored worktree tree exceeds the landed cleanup limit',
				);
			}
			const relativePath = `${relativeDirectory}/${name}`;
			const stat = fs.lstatSync(path.join(absDirectory, name));
			if (stat.isDirectory() && !stat.isSymbolicLink()) {
				pending.push(relativePath);
			} else {
				inventory.files.push(
					getLandedDisposableFile(
						worktreeRoot,
						relativePath,
						trackedDirectories,
					),
				);
			}
		}
	}
}

async function inspectLandedWorktreeContents(
	worktreeRoot: string,
	projectRoot: string,
	excludeLaneState = false,
): Promise<LandedDisposableInventory> {
	const tracked = await runLandedGit(
		['status', '--porcelain=v1', '-z', '--untracked-files=no'],
		worktreeRoot,
	);
	if (tracked.exitCode !== 0) {
		throw new Error(
			'cannot inspect tracked worktree changes: ' +
				(tracked.stderr.trim() || `git exited ${tracked.exitCode}`),
		);
	}
	if (tracked.stdout.length > 0) {
		throw new Error('tracked or staged worktree changes must be preserved');
	}
	for (const record of (
		await requireLandedGitRawOutput(
			['ls-files', '-s', '-z'],
			worktreeRoot,
			'cannot inventory submodule paths',
		)
	).split('\0')) {
		if (!record.startsWith('160000 ')) continue;
		const submodule = path.join(
			worktreeRoot,
			...record.slice(record.indexOf('\t') + 1).split('/'),
		);
		if (
			landedDirectStat(submodule)?.isDirectory() &&
			fs.readdirSync(submodule).length > 0
		) {
			throw new Error(
				`populated submodule must be preserved: ${submodule}; save any work in it, then remove the lane with \`git worktree remove --force\``,
			);
		}
	}
	// `git worktree move` also refuses once a submodule was ever initialised in
	// this lane, even after `git submodule deinit` emptied its directory.
	const gitLinkPath = path.join(worktreeRoot, '.git');
	const gitDirectory = landedDirectStat(gitLinkPath)?.isFile()
		? /^gitdir: (.+)$/m.exec(fs.readFileSync(gitLinkPath, 'utf8'))?.[1].trim()
		: undefined;
	if (!gitDirectory) {
		throw new Error(`cannot locate the lane Git directory: ${gitLinkPath}`);
	}
	const modules = path.resolve(worktreeRoot, gitDirectory, 'modules');
	// Git refuses even an empty modules directory.
	if (landedDirectStat(modules)?.isDirectory()) {
		throw new Error(
			`lane submodule repositories must be preserved: ${modules}; save any work in them, then remove the lane with \`git worktree remove --force\``,
		);
	}
	const excluded: string[] = [];
	if (excludeLaneState) excluded.push('.swarm');
	// A deps_strategy link is unlinked as a link; Git must not list through it.
	let hostLink = isHostDependencyLink(worktreeRoot, projectRoot);
	if (
		hostLink &&
		(await requireLandedGitRawOutput(
			['ls-files', '-z', '--', ':(literal)node_modules'],
			worktreeRoot,
			'cannot verify the dependency link is untracked',
		)) !== ''
	) {
		hostLink = false;
	}
	if (hostLink) excluded.push('node_modules');
	const pathspec =
		excluded.length > 0
			? ['--', '.', ...excluded.map((name) => `:(exclude,literal)${name}`)]
			: [];
	const untracked = parseLandedNulPaths(
		await requireLandedGitRawOutput(
			['ls-files', '--others', '--exclude-standard', '-z', ...pathspec],
			worktreeRoot,
			'cannot inspect non-ignored untracked paths',
		),
	);
	if (untracked.length > 0) {
		throw new Error(
			`untracked source or credential must be preserved: ${untracked[0]}`,
		);
	}
	// --directory collapses wholly ignored trees so a large dependency tree
	// does not exhaust the path cap or the Git output limit.
	const ignored = parseLandedNulPaths(
		await requireLandedGitRawOutput(
			[
				'ls-files',
				'--others',
				'--ignored',
				'--exclude-standard',
				'--directory',
				'-z',
				...pathspec,
			],
			worktreeRoot,
			'cannot inspect ignored untracked paths',
		),
		LANDED_TRACKED_TREE_PATH_LIMIT,
		'untracked',
		true,
	).filter(
		// --directory can report an excluded directory despite the pathspec.
		(entry) =>
			!excluded.some((name) => entry === name || entry.startsWith(`${name}/`)),
	);
	const inventory: LandedDisposableInventory = { files: [], directories: [] };
	const trackedDirectories = new Set<string>();
	if (ignored.length > 0) {
		for (const file of parseLandedNulPaths(
			await requireLandedGitRawOutput(
				['ls-files', '-z'],
				worktreeRoot,
				'cannot inventory tracked paths before staged cleanup',
			),
			LANDED_TRACKED_TREE_PATH_LIMIT,
			'tracked',
		)) {
			const segments = file.split('/');
			for (let length = 1; length <= segments.length; length++) {
				trackedDirectories.add(segments.slice(0, length).join('/'));
			}
		}
	}
	for (const entry of ignored) {
		if (!entry.endsWith('/')) {
			inventory.files.push(
				getLandedDisposableFile(worktreeRoot, entry, trackedDirectories),
			);
			continue;
		}
		const relative = normalizeLandedRelativePath(entry.slice(0, -1));
		if (relative === '.swarm' || relative.startsWith('.swarm/')) {
			throw new Error(
				`untracked source or credential must be preserved: ${relative}`,
			);
		}
		requireLandedDirectParents(worktreeRoot, relative);
		if (
			fs
				.lstatSync(path.join(worktreeRoot, ...relative.split('/')))
				.isSymbolicLink()
		) {
			inventory.files.push(
				getLandedDisposableFile(worktreeRoot, relative, trackedDirectories),
			);
			continue;
		}
		if (trackedDirectories.has(relative)) {
			throw new Error(`ignored directory holds tracked files: ${relative}`);
		}
		walkLandedIgnoredDirectory(
			worktreeRoot,
			relative,
			inventory,
			trackedDirectories,
		);
	}
	if (hostLink) {
		const absPath = path.join(worktreeRoot, 'node_modules');
		inventory.files.push({
			relativePath: 'node_modules',
			absPath,
			stat: fs.lstatSync(absPath),
		});
	}
	// Git can list a collapsed directory and a directory nested inside it.
	inventory.files = [
		...new Map(inventory.files.map((file) => [file.absPath, file])).values(),
	];
	inventory.directories = [
		...new Map(
			inventory.directories.map((entry) => [entry.absPath, entry]),
		).values(),
	];
	if (
		inventory.files.filter(
			(file) => !isLandedInDependencyTree(file, trackedDirectories),
		).length > LANDED_WORKTREE_PATH_LIMIT
	) {
		throw new Error(
			'untracked worktree inventory exceeds the landed cleanup limit',
		);
	}
	return inventory;
}

function getLandedDisposableParentDirectories(
	disposableFiles: readonly LandedDisposableFile[],
): string[] {
	if (disposableFiles.length > LANDED_DISPOSABLE_TREE_ENTRY_LIMIT) {
		throw new Error(
			'untracked worktree inventory exceeds the landed cleanup limit',
		);
	}
	const directories = new Set<string>();
	for (const file of disposableFiles) {
		const normalized = normalizeLandedRelativePath(file.relativePath);
		if (normalized !== file.relativePath) {
			throw new Error('disposable worktree path is not normalized');
		}
		const segments = normalized.split('/');
		for (let length = 1; length < segments.length; length++) {
			directories.add(segments.slice(0, length).join('/'));
			if (directories.size > LANDED_TRACKED_TREE_PATH_LIMIT) {
				throw new Error(
					'generated worktree directory inventory exceeds the landed cleanup limit',
				);
			}
		}
	}
	return [...directories];
}

/**
 * Build an exact, non-following inventory of the clean tracked checkout. The
 * only additional file allowed in a linked worktree is its root `.git` link.
 * Empty parent directories of validated disposable files may remain after
 * selective unlinking; unknown paths, symlinks, or special entries fail closed.
 */
function inspectLandedTreeForRemoval(
	worktreeRoot: string,
	trackedPaths: readonly string[],
	allowEmptyDirectories: readonly string[] = [],
): LandedTreeInventory {
	if (trackedPaths.length > LANDED_TRACKED_TREE_PATH_LIMIT) {
		throw new Error(
			'tracked worktree inventory exceeds the landed cleanup limit',
		);
	}
	const expectedFiles = new Set<string>(['.git']);
	const expectedDirectories = new Set<string>();
	for (const trackedPath of trackedPaths) {
		const normalized = normalizeLandedRelativePath(trackedPath);
		if (normalized === '.git' || normalized.startsWith('.git/')) {
			throw new Error('tracked worktree inventory contains Git metadata');
		}
		expectedFiles.add(normalized);
		if (
			expectedFiles.size + expectedDirectories.size >
			LANDED_TRACKED_TREE_PATH_LIMIT
		) {
			throw new Error('tracked worktree tree exceeds the landed cleanup limit');
		}
		const segments = normalized.split('/');
		for (let length = 1; length < segments.length; length++) {
			expectedDirectories.add(segments.slice(0, length).join('/'));
			if (
				expectedFiles.size + expectedDirectories.size >
				LANDED_TRACKED_TREE_PATH_LIMIT
			) {
				throw new Error(
					'tracked worktree tree exceeds the landed cleanup limit',
				);
			}
		}
	}
	if (allowEmptyDirectories.length > LANDED_TRACKED_TREE_PATH_LIMIT) {
		throw new Error(
			'generated worktree directory inventory exceeds the landed cleanup limit',
		);
	}
	for (const directoryPath of allowEmptyDirectories) {
		const normalized = normalizeLandedRelativePath(directoryPath);
		if (normalized !== directoryPath) {
			throw new Error('generated worktree directory path is not normalized');
		}
		if (
			normalized === '.git' ||
			normalized.startsWith('.git/') ||
			expectedFiles.has(normalized)
		) {
			throw new Error(
				`generated worktree directory conflicts with a file: ${normalized}`,
			);
		}
		expectedDirectories.add(normalized);
		if (
			expectedFiles.size + expectedDirectories.size >
			LANDED_TRACKED_TREE_PATH_LIMIT
		) {
			throw new Error(
				'worktree tree inventory exceeds the landed cleanup limit',
			);
		}
	}

	const files = new Map<string, LandedTreeFile>();
	const directories: LandedTreeDirectory[] = [];
	const emptyGitlinks = new Set<string>();
	let entryCount = 0;
	const visit = (directoryPath: string, relativeDirectory: string): void => {
		for (const name of fs.readdirSync(directoryPath)) {
			const relativePath = relativeDirectory
				? `${relativeDirectory}/${name}`
				: name;
			if (++entryCount > LANDED_TRACKED_TREE_PATH_LIMIT) {
				throw new Error(
					'worktree tree inventory exceeds the landed cleanup limit',
				);
			}
			const absPath = path.join(directoryPath, name);
			const stat = fs.lstatSync(absPath);
			if (!stat.isSymbolicLink() && stat.isDirectory()) {
				// A tracked path that is an empty directory is an uninitialised
				// submodule. Other unexpected directories are walked: any file in
				// them is refused below, and empty ones hold nothing to preserve.
				if (expectedFiles.has(relativePath)) {
					if (fs.readdirSync(absPath).length > 0) {
						throw new Error(
							`unrecognized worktree directory must be preserved: ${relativePath}`,
						);
					}
					emptyGitlinks.add(relativePath);
				}
				directories.push({ relativePath, absPath });
				visit(absPath, relativePath);
				continue;
			}
			if (!expectedFiles.has(relativePath)) {
				throw new Error(
					`unrecognized worktree path must be preserved: ${relativePath}`,
				);
			}
			if (!stat.isFile() && !stat.isSymbolicLink()) {
				throw new Error(
					`non-file worktree path must be preserved: ${relativePath}`,
				);
			}
			if (relativePath === '.git' && !stat.isFile()) {
				throw new Error('linked worktree .git entry is not a regular file');
			}
			files.set(relativePath, { relativePath, absPath, stat });
		}
	};
	visit(worktreeRoot, '');
	for (const relativePath of expectedFiles) {
		if (!files.has(relativePath) && !emptyGitlinks.has(relativePath)) {
			throw new Error(
				`expected tracked worktree file is missing: ${relativePath}`,
			);
		}
	}
	return { files: [...files.values()], directories };
}

function assertLandedTrackedFilesUnchanged(
	beforeMove: LandedTreeInventory,
	afterMove: LandedTreeInventory,
): void {
	const before = new Map(
		beforeMove.files
			.filter((file) => file.relativePath !== '.git')
			.map((file) => [file.relativePath, file] as const),
	);
	const after = new Map(
		afterMove.files
			.filter((file) => file.relativePath !== '.git')
			.map((file) => [file.relativePath, file] as const),
	);
	if (before.size !== after.size) {
		throw new Error(
			'tracked worktree file inventory changed during staged cleanup',
		);
	}
	for (const [relativePath, previous] of before) {
		const current = after.get(relativePath);
		if (!current || !sameLandedFileStat(previous.stat, current.stat)) {
			throw new Error(
				`tracked worktree file changed during staged cleanup: ${relativePath}`,
			);
		}
	}
}

function landedPathExists(candidate: string): boolean {
	try {
		fs.lstatSync(candidate);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

type LandedCleanupArtifact = 'files' | 'stage' | 'cleanup';

export function isLandedCleanupArtifact(candidate: string): boolean {
	return /^\.swarm-landed-(?:files|stage|cleanup)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(
		path.basename(candidate),
	);
}

function createLandedCleanupSibling(
	parentPath: string,
	artifact: LandedCleanupArtifact,
): string {
	for (let attempt = 0; attempt < 3; attempt++) {
		const candidate = path.join(
			parentPath,
			`${LANDED_CLEANUP_SIBLING_PREFIX}${artifact}-${randomUUID()}`,
		);
		if (!landedPathExists(candidate)) return candidate;
	}
	throw new Error('could not reserve a unique landed worktree cleanup path');
}

interface EscrowedLandedFile {
	relativePath: string;
	absPath: string;
	escrowPath: string;
	stat: fs.Stats;
}

interface CheckedLandedTreeRemoval {
	directoryRemoved: boolean;
	error?: string;
}

function restoreLandedFileEscrow(
	worktreeRoot: string,
	inventory: LandedTreeInventory,
	escrowed: readonly EscrowedLandedFile[],
	escrowDirectory: string,
): string | undefined {
	const errors: string[] = [];
	try {
		if (!landedPathExists(worktreeRoot)) fs.mkdirSync(worktreeRoot);
		const rootStat = fs.lstatSync(worktreeRoot);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			return `cannot restore files through changed worktree root ${worktreeRoot}; tracked files remain at ${escrowDirectory}`;
		}
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}

	const directories = [...inventory.directories].sort(
		(left, right) =>
			left.relativePath.split('/').length -
			right.relativePath.split('/').length,
	);
	for (const directory of directories) {
		try {
			if (landedPathExists(directory.absPath)) {
				const stat = fs.lstatSync(directory.absPath);
				if (stat.isSymbolicLink() || !stat.isDirectory()) {
					errors.push(
						`cannot restore tracked directory ${directory.relativePath}`,
					);
				}
			} else {
				fs.mkdirSync(directory.absPath);
			}
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}

	const ordered = [...escrowed].sort((left, right) => {
		if (left.relativePath === '.git') return 1;
		if (right.relativePath === '.git') return -1;
		return left.relativePath.localeCompare(right.relativePath);
	});
	for (const file of ordered) {
		try {
			if (!landedPathExists(file.escrowPath)) continue;
			let parentPath = worktreeRoot;
			let safeParent = true;
			for (const segment of file.relativePath.split('/').slice(0, -1)) {
				parentPath = path.join(parentPath, segment);
				const parentStat = fs.lstatSync(parentPath);
				if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
					safeParent = false;
					break;
				}
			}
			if (!safeParent) {
				errors.push(
					`cannot restore through a changed parent for ${file.relativePath}`,
				);
				continue;
			}
			if (landedPathExists(file.absPath)) {
				errors.push(
					`preserved colliding path ${file.absPath}; original file remains in ${file.escrowPath}`,
				);
				continue;
			}
			_internals.renameLandedWorktreePath(file.escrowPath, file.absPath);
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}
	try {
		if (fs.readdirSync(escrowDirectory).length === 0) {
			rmdirLandedWithRetry(escrowDirectory);
		} else {
			errors.push(`tracked file escrow remains at ${escrowDirectory}`);
		}
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}
	return errors.length > 0
		? `${errors.join('; ')}; tracked files remain at ${escrowDirectory}`
		: undefined;
}

function removeLandedTreeByCheckedUnlinks(
	worktreeRoot: string,
	inventory: LandedTreeInventory,
): CheckedLandedTreeRemoval {
	const gitLink = inventory.files.find((file) => file.relativePath === '.git');
	if (!gitLink) {
		return {
			directoryRemoved: false,
			error: 'linked worktree .git file was not inventoried',
		};
	}
	const parentPath = path.dirname(worktreeRoot);
	let escrowDirectory: string;
	try {
		escrowDirectory = createLandedCleanupSibling(parentPath, 'files');
		fs.mkdirSync(escrowDirectory);
	} catch (error) {
		return {
			directoryRemoved: false,
			error: `cannot create checked file escrow: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	const escrowed: EscrowedLandedFile[] = [];
	let rootRemoved = false;
	try {
		const orderedFiles = [
			...inventory.files.filter((file) => file.relativePath !== '.git'),
			gitLink,
		].sort((left, right) => {
			if (left.relativePath === '.git') return 1;
			if (right.relativePath === '.git') return -1;
			return left.relativePath.localeCompare(right.relativePath);
		});
		for (const [index, file] of orderedFiles.entries()) {
			const current = fs.lstatSync(file.absPath);
			if (
				!sameLandedFileStat(file.stat, current) ||
				(!current.isFile() && !current.isSymbolicLink()) ||
				(file.relativePath === '.git' && !current.isFile())
			) {
				throw new Error(
					`tracked worktree path changed during checked cleanup: ${file.relativePath}`,
				);
			}
			const escrowPath = path.join(escrowDirectory, `entry-${index}`);
			_internals.renameLandedWorktreePath(file.absPath, escrowPath);
			const escrowedFile: EscrowedLandedFile = {
				relativePath: file.relativePath,
				absPath: file.absPath,
				escrowPath,
				stat: file.stat,
			};
			escrowed.push(escrowedFile);
			const escrowStat = fs.lstatSync(escrowPath);
			// Renaming this file can itself change ctime. Once staged, use the
			// new ctime for the final checks before any unlink.
			if (!sameLandedFileStat(file.stat, escrowStat, true)) {
				throw new Error(
					`tracked worktree path changed while entering escrow: ${file.relativePath}`,
				);
			}
			escrowedFile.stat = escrowStat;
		}

		const deepestDirectories = [...inventory.directories].sort(
			(left, right) =>
				right.relativePath.split('/').length -
				left.relativePath.split('/').length,
		);
		for (const directory of deepestDirectories) {
			const current = fs.lstatSync(directory.absPath);
			if (current.isSymbolicLink() || !current.isDirectory()) {
				throw new Error(
					`tracked worktree directory changed during checked cleanup: ${directory.relativePath}`,
				);
			}
			// Nonrecursive removal fails if a writer created anything after the
			// inventory; never turn that race into a recursive deletion.
			rmdirLandedWithRetry(directory.absPath);
		}
		const rootStat = fs.lstatSync(worktreeRoot);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			throw new Error('staged worktree root changed during checked cleanup');
		}
		rmdirLandedWithRetry(worktreeRoot);
		rootRemoved = true;

		// Check every escrowed file before unlinking any. A changed file stays
		// in escrow so a late writer's data is not discarded.
		for (const file of escrowed) {
			const current = fs.lstatSync(file.escrowPath);
			if (!sameLandedFileStat(file.stat, current)) {
				return {
					directoryRemoved: true,
					error: `tracked worktree file changed in cleanup escrow: ${file.relativePath}; preserved at ${file.escrowPath}`,
				};
			}
		}
		for (const file of escrowed) {
			const current = fs.lstatSync(file.escrowPath);
			if (!sameLandedFileStat(file.stat, current)) {
				return {
					directoryRemoved: true,
					error: `tracked worktree file changed while leaving cleanup escrow: ${file.relativePath}; preserved at ${file.escrowPath}`,
				};
			}
			unlinkSyncWithRetry(file.escrowPath);
		}
		rmdirLandedWithRetry(escrowDirectory);
		return { directoryRemoved: true };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		if (rootRemoved) {
			return {
				directoryRemoved: true,
				error: `${reason}; checked file escrow is preserved at ${escrowDirectory}`,
			};
		}
		const restoreError = restoreLandedFileEscrow(
			worktreeRoot,
			inventory,
			escrowed,
			escrowDirectory,
		);
		return {
			directoryRemoved: false,
			error: `${reason}${restoreError ? `; ${restoreError}` : '; tracked files and .git link were restored'}`,
		};
	}
}

async function restoreStagedLandedWorktree(
	registeredStagePath: string,
	cleanupPath: string,
	requestedPath: string,
	projectRootReal: string,
): Promise<string | undefined> {
	try {
		if (landedPathExists(cleanupPath)) {
			if (landedPathExists(registeredStagePath)) {
				return `cleanup staging path ${cleanupPath} is preserved; registered path ${registeredStagePath} was recreated`;
			}
			_internals.renameLandedWorktreePath(cleanupPath, registeredStagePath);
		}
		if (!landedPathExists(registeredStagePath)) {
			return `staged worktree is preserved at ${cleanupPath}`;
		}
		if (landedPathExists(requestedPath)) {
			return `staged worktree is preserved at ${registeredStagePath}; original path was recreated at ${requestedPath}`;
		}
		const restored = await runLandedGit(
			['worktree', 'move', registeredStagePath, requestedPath],
			projectRootReal,
		);
		return restored.exitCode === 0
			? undefined
			: `staged worktree is preserved at ${registeredStagePath}; restore failed: ${restored.stderr.trim() || restored.stdout.trim() || `git exited ${restored.exitCode}`}`;
	} catch (error) {
		return `staged worktree is preserved; restore failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

async function removeLandedWorktreeDirectorySafely(
	worktreeRoot: string,
	requestedPath: string,
	projectRootReal: string,
	allowEmptyDirectories: readonly string[],
): Promise<string | undefined> {
	const trackedOutput = await requireLandedGitRawOutput(
		['ls-files', '-z'],
		worktreeRoot,
		'cannot inventory tracked paths before staged cleanup',
	);
	const trackedPaths = parseLandedNulPaths(
		trackedOutput,
		LANDED_TRACKED_TREE_PATH_LIMIT,
		'tracked',
	);
	// Snapshot tracked files before moving the registration. A later clean-status
	// check alone cannot detect a write that lands after it but before deletion.
	const preMoveInventory = inspectLandedTreeForRemoval(
		worktreeRoot,
		trackedPaths,
		allowEmptyDirectories,
	);

	const parentPath = path.dirname(worktreeRoot);
	const retained = fs
		.readdirSync(parentPath)
		.filter((name) => name.startsWith(LANDED_CLEANUP_SIBLING_PREFIX)).length;
	if (retained >= LANDED_CLEANUP_SIBLING_LIMIT) {
		return `LANDED_WORKTREE_REMOVAL_REFUSED: ${retained} retained ${LANDED_CLEANUP_SIBLING_PREFIX}* cleanup directories already exist in ${parentPath}; inspect and remove them before retrying`;
	}
	const registeredStagePath = createLandedCleanupSibling(parentPath, 'stage');
	const cleanupPath = createLandedCleanupSibling(parentPath, 'cleanup');
	const moved = await runLandedGit(
		['worktree', 'move', worktreeRoot, registeredStagePath],
		projectRootReal,
	);
	if (moved.exitCode !== 0) {
		return (
			'LANDED_WORKTREE_REMOVAL_REFUSED: cannot move worktree into unique cleanup staging: ' +
			(moved.stderr.trim() ||
				moved.stdout.trim() ||
				`git exited ${moved.exitCode}`) +
			`; inspect both ${worktreeRoot} and ${registeredStagePath} for the preserved lane`
		);
	}

	let directoryRemoved = false;
	try {
		if (landedPathExists(requestedPath)) {
			throw new Error(
				`original worktree path was recreated during staging: ${requestedPath}`,
			);
		}
		const stagedUntracked = await inspectLandedWorktreeContents(
			registeredStagePath,
			projectRootReal,
		);
		if (stagedUntracked.files.length > 0) {
			throw new Error(
				'untracked paths appeared while moving the worktree into staging',
			);
		}
		const stagedInventory = inspectLandedTreeForRemoval(
			registeredStagePath,
			trackedPaths,
			allowEmptyDirectories,
		);
		assertLandedTrackedFilesUnchanged(preMoveInventory, stagedInventory);

		_internals.renameLandedWorktreePath(registeredStagePath, cleanupPath);
		if (landedPathExists(registeredStagePath)) {
			throw new Error(
				`registered staging path was recreated: ${registeredStagePath}`,
			);
		}
		if (landedPathExists(requestedPath)) {
			throw new Error(
				`original worktree path was recreated during staging: ${requestedPath}`,
			);
		}
		// This second exact inventory closes the gap after the final Git status
		// check. A late ignored file is unknown here and is left untouched.
		const cleanupInventory = inspectLandedTreeForRemoval(
			cleanupPath,
			trackedPaths,
			allowEmptyDirectories,
		);
		assertLandedTrackedFilesUnchanged(preMoveInventory, cleanupInventory);
		const checkedRemoval = removeLandedTreeByCheckedUnlinks(
			cleanupPath,
			cleanupInventory,
		);
		if (checkedRemoval.error && !checkedRemoval.directoryRemoved) {
			throw new Error(checkedRemoval.error);
		}
		directoryRemoved = checkedRemoval.directoryRemoved;
		const preservationDetail = checkedRemoval.error
			? `; ${checkedRemoval.error}`
			: '';
		if (landedPathExists(registeredStagePath)) {
			return `LANDED_WORKTREE_REMOVAL_REFUSED: registered staging path was recreated and preserved at ${registeredStagePath}${preservationDetail}`;
		}

		const unregistered = await runLandedGit(
			['worktree', 'remove', registeredStagePath],
			projectRootReal,
		);
		if (unregistered.exitCode !== 0) {
			return (
				'LANDED_WORKTREE_REMOVAL_REFUSED: staged directory was safely removed but Git could not unregister the missing path: ' +
				(unregistered.stderr.trim() ||
					unregistered.stdout.trim() ||
					`git exited ${unregistered.exitCode}`) +
				preservationDetail
			);
		}
		if (landedPathExists(requestedPath)) {
			return `LANDED_WORKTREE_REMOVAL_REFUSED: original worktree path was recreated and preserved at ${requestedPath}${preservationDetail}`;
		}
		if (checkedRemoval.error) {
			return `LANDED_WORKTREE_REMOVAL_REFUSED: ${checkedRemoval.error}`;
		}
		return undefined;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		if (directoryRemoved) {
			return `LANDED_WORKTREE_REMOVAL_REFUSED: ${reason}; the worktree directory was already removed`;
		}
		const restore = await restoreStagedLandedWorktree(
			registeredStagePath,
			cleanupPath,
			requestedPath,
			projectRootReal,
		);
		return `LANDED_WORKTREE_REMOVAL_REFUSED: ${reason}${restore ? `; ${restore}` : '; original registered worktree path was restored'}`;
	}
}

async function verifyLandedTipForRemoval(
	projectRoot: string,
	branchRef: string,
	branchTip: string,
	expectedTip: string | undefined,
): Promise<void> {
	// A caller without a recorded landing tip cannot assert that this branch
	// landed. In that case only target ancestry can justify deleting its ref.
	if (expectedTip !== undefined && branchTip === expectedTip) return;
	const targetTip = await requireLandedGitOutput(
		['rev-parse', '--verify', 'HEAD^{commit}'],
		projectRoot,
		'cannot inspect the target commit for moved-tip verification',
	);
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(targetTip)) {
		throw new Error('target returned an invalid object id');
	}
	const ancestor = await runLandedGit(
		['merge-base', '--is-ancestor', branchTip, targetTip],
		projectRoot,
	);
	if (ancestor.exitCode !== 0) {
		throw new Error(
			ancestor.exitCode === 1
				? 'branch tip moved after landing and is not contained in the target commit'
				: 'cannot verify moved branch tip against the target commit',
		);
	}
	if (!branchRef.startsWith('refs/heads/')) {
		throw new Error('branch ref is not a local branch');
	}
}

async function compareAndDeleteLandedBranch(
	projectRoot: string,
	branchRef: string,
	branchTip: string,
): Promise<void> {
	const deleted = await runLandedGit(
		['update-ref', '-d', branchRef, branchTip],
		projectRoot,
	);
	if (deleted.exitCode !== 0) {
		throw new Error(
			'branch ref changed or could not be compare-deleted: ' +
				(deleted.stderr.trim() ||
					deleted.stdout.trim() ||
					`git exited ${deleted.exitCode}`),
		);
	}
	const remaining = await readLandedBranchTip(projectRoot, branchRef);
	if (remaining) {
		throw new Error('branch ref still exists after compare-delete');
	}
}

async function removeLandedWorktreeUnderLifecycleLock(
	worktreePath: string,
	projectRoot: string,
	options: LandedWorktreeRemovalOptions,
): Promise<RemoveSuccess | RemoveFailure> {
	const branchName = options.branchName;
	const branchRef = `refs/heads/${branchName}`;
	const expectedTip = options.expectedTip?.toLowerCase();
	const retainBranch = options.retainBranch === true;
	if (
		!branchName ||
		branchName.startsWith('refs/') ||
		(options.expectedTip !== undefined &&
			!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(options.expectedTip))
	) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: branch identity or expected tip is invalid',
		};
	}
	const checkRef = await runLandedGit(
		['check-ref-format', '--branch', branchName],
		projectRoot,
	);
	if (checkRef.exitCode !== 0) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: branch name is not a valid local branch',
		};
	}
	if (
		!isTrustedLandedWorktreePath(worktreePath, projectRoot, options.worktreeDir)
	) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: worktree path is outside the trusted swarm worktree base',
		};
	}
	const projectRootReal = fs.realpathSync(path.resolve(projectRoot));
	const repoTop = await requireLandedGitOutput(
		['rev-parse', '--show-toplevel'],
		projectRootReal,
		'cannot verify project repository root',
	);
	if (!sameLandedPath(fs.realpathSync(repoTop), projectRootReal)) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: projectRoot is not the repository root',
		};
	}

	const requestedPath = path.resolve(worktreePath);
	let pathExists = false;
	try {
		const requestedStat = fs.lstatSync(requestedPath);
		if (requestedStat.isSymbolicLink() || !requestedStat.isDirectory()) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: worktree path is not a direct directory',
			};
		}
		pathExists = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: cannot inspect worktree path: ' +
					(error instanceof Error ? error.message : String(error)),
			};
		}
	}
	const records = parseLandedWorktreeList(
		await requireLandedGitOutput(
			['worktree', 'list', '--porcelain'],
			projectRootReal,
			'cannot inspect registered worktrees',
		),
	);
	const pathRecords = getLandedWorktreeRecordsForPath(records, requestedPath);
	const branchOwners = getLandedBranchOwners(records, branchRef);
	if (!pathExists) {
		if (pathRecords.length > 0) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: absent worktree still has a registered Git entry',
			};
		}
		if (branchOwners.length > 0) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: branch is claimed by another registered worktree',
			};
		}
		if (!expectedTip) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: missing worktree has no expected tip proof',
			};
		}
		const currentTip = await readLandedBranchTip(projectRootReal, branchRef);
		if (retainBranch) {
			if (currentTip !== expectedTip) {
				return {
					error:
						'LANDED_WORKTREE_REMOVAL_REFUSED: retained branch is absent or no longer matches the expected tip',
				};
			}
			_internals.clearLiveLaneOwner(projectRootReal, requestedPath);
			return { success: true };
		}
		if (currentTip) {
			try {
				await verifyLandedTipForRemoval(
					projectRootReal,
					branchRef,
					currentTip,
					expectedTip,
				);
				await compareAndDeleteLandedBranch(
					projectRootReal,
					branchRef,
					currentTip,
				);
			} catch (error) {
				return {
					error:
						'LANDED_WORKTREE_REMOVAL_REFUSED: ' +
						(error instanceof Error ? error.message : String(error)),
				};
			}
		}
		_internals.clearLiveLaneOwner(projectRootReal, requestedPath);
		return { success: true };
	}
	if (pathRecords.length !== 1) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: path is not exactly one registered worktree',
		};
	}
	// `git worktree move` refuses a locked worktree; refuse before .swarm moves.
	if (pathRecords[0].locked) {
		return {
			error: `LANDED_WORKTREE_REMOVAL_REFUSED: lane worktree is locked; run \`git worktree unlock\` on ${requestedPath} and retry`,
		};
	}
	const registeredPath = getLandedWorktreeRecordPath(pathRecords[0]);
	const worktreeRoot = fs.realpathSync(requestedPath);
	if (!sameLandedPath(registeredPath, worktreeRoot)) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: registered and physical worktree paths differ',
		};
	}
	if (branchOwners.length !== 1 || branchOwners[0] !== pathRecords[0]) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: branch is missing, duplicated, or claimed by another worktree',
		};
	}
	const worktreeTop = await requireLandedGitOutput(
		['rev-parse', '--show-toplevel'],
		worktreeRoot,
		'cannot verify the actual worktree checkout',
	);
	if (!sameLandedPath(fs.realpathSync(worktreeTop), worktreeRoot)) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: Git checkout root differs from the requested worktree',
		};
	}
	const checkoutBranch = await requireLandedGitOutput(
		['symbolic-ref', '--quiet', '--short', 'HEAD'],
		worktreeRoot,
		'worktree is detached or its checked-out branch cannot be verified',
	);
	if (checkoutBranch !== branchName || pathRecords[0].branch !== branchRef) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: registered branch differs from the requested lane branch',
		};
	}
	const head = await requireLandedGitOutput(
		['rev-parse', '--verify', 'HEAD^{commit}'],
		worktreeRoot,
		'cannot verify lane HEAD',
	);
	if (
		!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(head) ||
		pathRecords[0].head !== head.toLowerCase()
	) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: registered worktree HEAD does not match the checkout',
		};
	}
	const branchTip = await readLandedBranchTip(projectRootReal, branchRef);
	if (!branchTip || branchTip !== head.toLowerCase()) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: branch ref does not match the checked-out HEAD',
		};
	}
	if (!expectedTip || expectedTip !== branchTip) {
		try {
			await verifyLandedTipForRemoval(
				projectRootReal,
				branchRef,
				branchTip,
				expectedTip,
			);
		} catch (error) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: ' +
					(error instanceof Error ? error.message : String(error)),
			};
		}
	}

	try {
		if (
			landedDirectStat(path.join(worktreeRoot, '.swarm')) &&
			(
				await requireLandedGitRawOutput(
					['ls-files', '-z', '--', ':(icase,literal).swarm'],
					worktreeRoot,
					'cannot verify lane .swarm is outside the tracked tree',
				)
			).length > 0
		) {
			throw new Error('tracked lane .swarm paths must remain in place');
		}
	} catch (error) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: cannot preserve lane .swarm state: ' +
				(error instanceof Error ? error.message : String(error)),
		};
	}
	// A lane that will be refused anyway keeps its .swarm where it is.
	try {
		await inspectLandedWorktreeContents(worktreeRoot, projectRootReal, true);
	} catch (error) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: ' +
				(error instanceof Error ? error.message : String(error)),
		};
	}
	try {
		_internals.preserveLandedSwarmState(
			projectRootReal,
			worktreeRoot,
			branchName,
			branchTip,
			options.dispatchCallId,
		);
	} catch (error) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: cannot preserve lane .swarm state: ' +
				(error instanceof Error ? error.message : String(error)),
		};
	}

	let inventory: LandedDisposableInventory;
	let disposableParentDirectories: string[];
	try {
		inventory = await inspectLandedWorktreeContents(
			worktreeRoot,
			projectRootReal,
		);
		disposableParentDirectories = getLandedDisposableParentDirectories([
			...inventory.files,
		]);
	} catch (error) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: ' +
				(error instanceof Error ? error.message : String(error)),
		};
	}
	for (const file of inventory.files) {
		try {
			const current = fs.lstatSync(file.absPath);
			if (
				!sameLandedFileStat(file.stat, current) ||
				(!current.isFile() && !current.isSymbolicLink())
			) {
				return {
					error:
						'LANDED_WORKTREE_REMOVAL_REFUSED: disposable path changed during cleanup: ' +
						file.relativePath,
				};
			}
			// Unlinks a symlink or junction itself, never its target.
			unlinkSyncWithRetry(file.absPath);
		} catch (error) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: cannot selectively remove ' +
					file.relativePath +
					': ' +
					(error instanceof Error ? error.message : String(error)),
			};
		}
	}
	const emptiedDirectories = [...inventory.directories].sort(
		(left, right) =>
			right.relativePath.split('/').length -
			left.relativePath.split('/').length,
	);
	for (const directory of emptiedDirectories) {
		try {
			// Non-recursive: anything written since the walk keeps its parent.
			rmdirLandedWithRetry(directory.absPath);
		} catch (error) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: cannot selectively remove ' +
					directory.relativePath +
					': ' +
					(error instanceof Error ? error.message : String(error)),
			};
		}
	}

	try {
		const refreshedRecords = parseLandedWorktreeList(
			await requireLandedGitOutput(
				['worktree', 'list', '--porcelain'],
				projectRootReal,
				'cannot recheck registered worktrees after selective cleanup',
			),
		);
		const refreshedPathRecords = getLandedWorktreeRecordsForPath(
			refreshedRecords,
			requestedPath,
		);
		const refreshedOwners = getLandedBranchOwners(refreshedRecords, branchRef);
		if (
			refreshedPathRecords.length !== 1 ||
			refreshedPathRecords[0].branch !== branchRef ||
			refreshedOwners.length !== 1 ||
			refreshedOwners[0] !== refreshedPathRecords[0]
		) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: worktree or branch ownership changed during cleanup',
			};
		}
		const refreshedHead = await requireLandedGitOutput(
			['rev-parse', '--verify', 'HEAD^{commit}'],
			worktreeRoot,
			'cannot recheck lane HEAD after selective cleanup',
		);
		const refreshedBranch = await requireLandedGitOutput(
			['symbolic-ref', '--quiet', '--short', 'HEAD'],
			worktreeRoot,
			'cannot recheck lane branch after selective cleanup',
		);
		const refreshedTip = await readLandedBranchTip(projectRootReal, branchRef);
		if (
			refreshedHead.toLowerCase() !== branchTip ||
			refreshedPathRecords[0].head !== branchTip ||
			refreshedBranch !== branchName ||
			refreshedTip !== branchTip
		) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: lane branch or HEAD changed during cleanup',
			};
		}
		const remaining = await inspectLandedWorktreeContents(
			worktreeRoot,
			projectRootReal,
		);
		if (remaining.files.length > 0) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: untracked paths appeared during selective cleanup',
			};
		}
	} catch (error) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: ' +
				(error instanceof Error ? error.message : String(error)),
		};
	}

	const directoryRemovalError = await removeLandedWorktreeDirectorySafely(
		worktreeRoot,
		requestedPath,
		projectRootReal,
		disposableParentDirectories,
	);
	if (directoryRemovalError) return { error: directoryRemovalError };
	const recordsAfterRemoval = parseLandedWorktreeList(
		await requireLandedGitOutput(
			['worktree', 'list', '--porcelain'],
			projectRootReal,
			'cannot verify Git worktree removal',
		),
	);
	if (
		fs.existsSync(requestedPath) ||
		getLandedWorktreeRecordsForPath(recordsAfterRemoval, requestedPath).length >
			0
	) {
		return {
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: Git removal left a registered or residual worktree path',
		};
	}
	_internals.clearLiveLaneOwner(projectRootReal, requestedPath);
	if (!retainBranch) {
		const ownersAfterRemoval = getLandedBranchOwners(
			recordsAfterRemoval,
			branchRef,
		);
		if (ownersAfterRemoval.length > 0) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: branch became claimed after worktree removal',
			};
		}
		const tipAfterRemoval = await readLandedBranchTip(
			projectRootReal,
			branchRef,
		);
		if (!tipAfterRemoval) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: branch ref disappeared before compare-delete',
			};
		}
		try {
			await verifyLandedTipForRemoval(
				projectRootReal,
				branchRef,
				tipAfterRemoval,
				expectedTip,
			);
			await compareAndDeleteLandedBranch(
				projectRootReal,
				branchRef,
				tipAfterRemoval,
			);
		} catch (error) {
			return {
				error:
					'LANDED_WORKTREE_REMOVAL_REFUSED: ' +
					(error instanceof Error ? error.message : String(error)),
			};
		}
	}
	return { success: true };
}

export const WINDOWS_LOCK_RM_RETRY_DELAYS_MS = [50, 150, 350] as const;

function isWindowsLockErrno(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	// EFAULT: Bun reports it when another process has the directory open without
	// sharing. Bun also reports it for an invalid name; that error is rethrown
	// after the waits.
	return (
		code === 'EBUSY' ||
		code === 'EPERM' ||
		code === 'ENOTEMPTY' ||
		code === 'EFAULT'
	);
}

function isWindowsGitLockError(message: string): boolean {
	return (
		message.includes('EBUSY') ||
		message.includes('EPERM') ||
		message.includes('Device or resource busy') ||
		message.includes('Permission denied')
	);
}

/**
 * Seams used by {@link removeDirWithWindowsLockRetry}. Each caller passes its
 * own module `_internals` object so tests can stub the module they exercise.
 */
export interface WindowsLockRetryDeps {
	readonly platform: string;
	readonly rmSync: typeof fs.rmSync;
	readonly collectGarbageBestEffort: () => void;
	readonly sleep: (ms: number) => Promise<void>;
}

/**
 * Remove a directory with a bounded Windows lock-error retry that
 * runs a best-effort GC before each retry (issue #3932 F-a): evicted SQLite
 * Statement wrappers in Bun can briefly keep `.swarm/swarm.db` locked on
 * Windows even after `closeProjectDb`.
 *
 * `isStillTrusted` is re-checked before EVERY attempt, so a directory that
 * stops being a safe removal target between retries (containment or marker
 * change) is never removed; it throws `untrustedMessage` instead. Non-lock
 * errors, non-Windows hosts, and an exhausted retry budget rethrow the last
 * `rmSync` error. A caller that removes many directories can pass a shorter
 * `retryDelaysMs`; an empty list means one attempt.
 */
export async function removeDirWithWindowsLockRetry(
	dirPath: string,
	isStillTrusted: () => boolean,
	untrustedMessage: string,
	deps: WindowsLockRetryDeps,
	retryDelaysMs: readonly number[] = WINDOWS_LOCK_RM_RETRY_DELAYS_MS,
): Promise<void> {
	for (let attempt = 0; ; attempt += 1) {
		if (!isStillTrusted()) {
			throw new Error(untrustedMessage);
		}
		try {
			deps.rmSync(dirPath, { recursive: true, force: true });
			return;
		} catch (error) {
			const delay = retryDelaysMs[attempt];
			if (
				deps.platform !== 'win32' ||
				!isWindowsLockErrno(error) ||
				delay === undefined
			) {
				throw error;
			}
			deps.collectGarbageBestEffort();
			await deps.sleep(delay);
		}
	}
}

function removeResidualWorktreeDir(
	worktreePath: string,
	checkTrusted: () => boolean,
): Promise<void> {
	return removeDirWithWindowsLockRetry(
		worktreePath,
		checkTrusted,
		'residual directory is outside the trusted swarm worktree base',
		_internals,
	);
}

/** Caller holds artifact lifecycle admission across every Git and residual removal. */
async function removeWorktreeUnderLifecycleLock(
	worktreePath: string,
	projectRoot: string,
	options?: { force?: boolean; worktreeDir?: string },
): Promise<RemoveSuccess | RemoveFailure> {
	const isWindows = _internals.platform === 'win32';
	const MAX_RETRIES = 4;
	const RETRY_DELAY_MS = 2000;

	let lastError = '';

	for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
		const result = await runGit(
			['worktree', 'remove', worktreePath],
			projectRoot,
		);

		if (result.exitCode === 0) {
			// Issue #2527 F3: the worktree is gone (or going) — its durable
			// live-owner record dies with it, at BOTH success returns.
			_internals.clearLiveLaneOwner(projectRoot, worktreePath);
			if (fs.existsSync(worktreePath)) {
				const trusted = isPathUnderSwarmWorktreeBase(
					worktreePath,
					projectRoot,
					options?.worktreeDir ? [options.worktreeDir] : [],
				);
				if (!trusted) {
					return {
						error:
							'git removed the worktree registration but the residual directory is outside the trusted swarm worktree base',
					};
				}
				try {
					await removeResidualWorktreeDir(worktreePath, () =>
						isPathUnderSwarmWorktreeBase(
							worktreePath,
							projectRoot,
							options?.worktreeDir ? [options.worktreeDir] : [],
						),
					);
				} catch (error) {
					return {
						error: `git removed the worktree registration but residual directory cleanup failed: ${
							error instanceof Error ? error.message : String(error)
						}`,
					};
				}
				if (fs.existsSync(worktreePath)) {
					return {
						error:
							'git removed the worktree registration but the residual directory still exists after cleanup',
					};
				}
			}
			return { success: true };
		}

		lastError = result.stderr.trim() || result.stdout.trim();

		// On Windows, trigger best-effort GC (for evicted Bun SQLite statements)
		// and retry boundedly for EBUSY / EPERM file-lock errors (issue #3932 F-a).
		if (
			isWindows &&
			isWindowsGitLockError(lastError) &&
			attempt < MAX_RETRIES - 1
		) {
			_internals.collectGarbageBestEffort();
			await _internals.sleep(RETRY_DELAY_MS);
			continue;
		}

		// Non-retryable error or final attempt exhausted. This is the single
		// reachable give-up point (the post-loop return below is unreachable
		// because attempt 3 hits `attempt < MAX_RETRIES - 1` === false and
		// returns here). Opt-in force fallback (issue #1708): escalate to a
		// single `--force` removal, but ONLY when the target resolves inside the
		// trusted swarm worktree base. Never force-remove a path outside it.
		if (
			options?.force &&
			isPathUnderSwarmWorktreeBase(
				worktreePath,
				projectRoot,
				options.worktreeDir ? [options.worktreeDir] : [],
			)
		) {
			const forced = await runGit(
				['worktree', 'remove', '--force', worktreePath],
				projectRoot,
			);
			if (forced.exitCode === 0) {
				// Issue #2527 F3 (force-fallback success return).
				_internals.clearLiveLaneOwner(projectRoot, worktreePath);
				if (fs.existsSync(worktreePath)) {
					try {
						await removeResidualWorktreeDir(worktreePath, () =>
							isPathUnderSwarmWorktreeBase(
								worktreePath,
								projectRoot,
								options.worktreeDir ? [options.worktreeDir] : [],
							),
						);
					} catch (error) {
						return {
							error: `git force-removed the worktree registration but residual directory cleanup failed: ${
								error instanceof Error ? error.message : String(error)
							}`,
						};
					}
					if (fs.existsSync(worktreePath)) {
						return {
							error:
								'git force-removed the worktree registration but the residual directory still exists after cleanup',
						};
					}
				}
				return { success: true };
			}
			// Surface the force attempt's own failure, not the stale lastError.
			return { error: forced.stderr.trim() || forced.stdout.trim() };
		}

		return { error: lastError };
	}

	return { error: lastError };
}

/**
 * Checks whether a worktree is clean — no uncommitted changes AND no
 * untracked files.
 *
 * Runs two git commands with `cwd` set to the worktree:
 * 1. `git status --porcelain` — detects staged/unstaged modifications
 * 2. `git ls-files --others --exclude-standard` — detects untracked files
 *
 * @param worktreePath - Absolute path to the worktree directory.
 * @returns `true` when the worktree is completely clean, `false` otherwise.
 */
export async function isCleanWorktree(worktreePath: string): Promise<boolean> {
	const [statusResult, untrackedResult] = await Promise.all([
		runGit(['status', '--porcelain'], worktreePath),
		runGit(['ls-files', '--others', '--exclude-standard'], worktreePath),
	]);

	// If either git command fails, we cannot determine cleanliness — treat as dirty
	if (statusResult.exitCode !== 0 || untrackedResult.exitCode !== 0) {
		return false;
	}

	const hasChanges = statusResult.stdout.trim().length > 0;
	const hasUntracked = untrackedResult.stdout.trim().length > 0;

	return !hasChanges && !hasUntracked;
}

/**
 * Removes a lane's untracked root `node_modules` link (`deps_strategy: 'link'`)
 * before anything stages the lane. A `.gitignore` entry of `node_modules/` does
 * not match a link, so `git add -A` would commit it, and merging that commit
 * replaces the project's own `node_modules` with a link to itself. Unlinks the
 * link only, never its target. Throws if Git cannot say whether it is tracked.
 */
export async function unlinkUntrackedDependencyLink(
	worktreePath: string,
): Promise<void> {
	const link = path.join(worktreePath, 'node_modules');
	if (!landedDirectStat(link)?.isSymbolicLink()) return;
	const tracked = await requireLandedGitRawOutput(
		['ls-files', '-z', '--', ':(literal)node_modules'],
		worktreePath,
		'cannot verify the dependency link is untracked',
	);
	if (tracked !== '') {
		const committed = await requireLandedGitRawOutput(
			['ls-tree', '-z', 'HEAD', '--', 'node_modules'],
			worktreePath,
			'cannot verify the dependency link is uncommitted',
		);
		// A committed link stays; the merge-back guard refuses it.
		if (committed !== '') return;
		await requireLandedGitRawOutput(
			['rm', '--cached', '-q', '--', 'node_modules'],
			worktreePath,
			'cannot unstage the dependency link',
		);
	}
	unlinkSyncWithRetry(link);
}

/**
 * Auto-commits dirty state in a worktree before cleanup.
 *
 * Stages all files (`git add -A`) and commits with the message
 * `swarm-lane: auto-commit before cleanup`. If there is nothing to commit,
 * returns `{ committed: false, reason: 'Nothing to commit' }`.
 *
 * @param worktreePath - Absolute path to the worktree directory.
 * @returns `{ committed: true, message }` on success or `{ committed: false, reason }`
 *          if nothing to commit or on failure.
 */
export async function autoCommitDirty(
	worktreePath: string,
): Promise<AutoCommitSuccess | AutoCommitSkip> {
	const COMMIT_MESSAGE = 'swarm-lane: auto-commit before cleanup';

	try {
		await unlinkUntrackedDependencyLink(worktreePath);
	} catch (error) {
		return {
			committed: false,
			reason: `git add skipped: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	// Stage all files
	const addResult = await runGit(['add', '-A'], worktreePath);
	if (addResult.exitCode !== 0) {
		return {
			committed: false,
			reason: `git add failed: ${addResult.stderr.trim() || addResult.stdout.trim()}`,
		};
	}

	// Attempt the commit
	const commitResult = await runGit(
		['commit', '-m', COMMIT_MESSAGE],
		worktreePath,
	);

	if (commitResult.exitCode !== 0) {
		const stderr = commitResult.stderr.trim();
		const stdout = commitResult.stdout.trim();
		if (
			stderr.includes('nothing to commit') ||
			stdout.includes('nothing to commit') ||
			stderr.includes('nothing added to commit')
		) {
			return { committed: false, reason: 'Nothing to commit' };
		}
		return {
			committed: false,
			reason: `git commit failed: ${stderr || stdout}`,
		};
	}

	return { committed: true, message: COMMIT_MESSAGE };
}

/**
 * Patterns for files/directories that are safe to remove with
 * `git clean`.  Everything else is treated as potential source code and
 * blocks the clean to prevent data loss (DD-7 safety amendment).
 *
 * Two pattern forms:
 * - **Directory patterns** (ending with `/`): match paths that start with
 *   the directory prefix or contain it as a path segment.
 * - **File suffix patterns** (not ending with `/`): match paths that end
 *   with the suffix.
 */
const SAFE_CLEAN_PATTERNS: readonly string[] = [
	'dist/',
	'build/',
	'.turbo/',
	'coverage/',
	'node_modules/.cache/',
	'.log',
	'.tmp',
	'.o',
	'.pyc',
	'.class',
];

/**
 * Determines whether a single path from `git clean -fdn` output is safe
 * to permanently delete.
 *
 * Two matching strategies based on pattern type:
 * - **Directory patterns** (ending with `/`): the candidate path must
 *   start with the pattern or contain it as a path segment.
 *   Example: `dist/bundle.js` matches `dist/` because it starts with `dist/`.
 * - **File suffix patterns** (not ending with `/`): the candidate path
 *   must end with the pattern. Example: `app.log` matches `.log`.
 */
function isSafeToClean(candidatePath: string): boolean {
	const normalized = candidatePath.replace(/\\/g, '/').toLowerCase();
	return SAFE_CLEAN_PATTERNS.some((pattern) => {
		const p = pattern.toLowerCase();
		if (p.endsWith('/')) {
			return normalized.startsWith(p) || normalized.includes(`/${p}`);
		}
		return normalized.endsWith(p);
	});
}

/**
 * Removes untracked files and directories from a worktree (DD-7 amendment).
 *
 * Before running `git clean -fd`, performs a dry-run (`git clean -fdn`) to
 * list what would be deleted.  If the list contains anything that is not
 * a known generated/temporary artifact, the clean is **skipped** to prevent
 * accidental deletion of uncommitted source files created by lane coders.
 *
 * @param worktreePath - Absolute path to the worktree directory.
 * @returns `{ cleaned: true }` on success or `{ cleaned: false, error }`
 *          on failure or when untracked source files are detected.
 */
export async function cleanUntrackedFiles(
	worktreePath: string,
): Promise<CleanSuccess | CleanFailure> {
	// --- Dry-run safety gate ---
	const dryRun = await runGit(['clean', '-fdn'], worktreePath);
	if (dryRun.exitCode !== 0) {
		const detail =
			dryRun.stderr.trim() ||
			dryRun.stdout.trim() ||
			`git clean dry run exited ${dryRun.exitCode}`;
		return {
			cleaned: false,
			error: `git clean dry run failed; refusing to clean: ${detail}`,
		};
	}

	const dryRunLines = dryRun.stdout
		.split(/\r?\n/)
		.filter((line) => line.length > 0);
	const candidates: string[] = [];
	for (const line of dryRunLines) {
		// git clean -fdn output: "Would remove <path>". Any other non-empty
		// output is ambiguous (including quoted or newline-containing paths),
		// so do not let a partial parse authorize the destructive command.
		const match = /^Would remove (.+)$/.exec(line);
		if (!match) {
			return {
				cleaned: false,
				error: 'git clean dry run returned malformed output; refusing to clean',
			};
		}
		candidates.push(match[1]);
	}

	const unsafePaths = candidates.filter((p) => !isSafeToClean(p));

	if (unsafePaths.length > 0) {
		advisoryWarn(
			`[swarm:cleanUntrackedFiles] Skipping clean — untracked source files detected: ${unsafePaths.join(', ')}`,
		);
		return {
			cleaned: false,
			error:
				'untracked source files detected — skipping clean to prevent data loss',
		};
	}

	const result = await runGit(['clean', '-fd'], worktreePath);

	if (result.exitCode !== 0) {
		return {
			cleaned: false,
			error: result.stderr.trim() || result.stdout.trim(),
		};
	}

	return { cleaned: true };
}

/**
 * Verifies that the working tree at `directory` has no uncommitted or
 * untracked changes before worktree provisioning (DD-2).
 *
 * If the working tree is dirty, returns a descriptive error message
 * asking the agent to stop and have the user commit or set the changes aside.
 *
 * @param directory - Project root (an absolute path to the git working tree).
 * @returns `{ clean: true }` when the working tree is clean, or
 *          `{ clean: false, error: string }` when dirty or unverifiable.
 */
export async function assertCleanWorkingTree(
	directory: string,
): Promise<CleanCheckSuccess | CleanCheckFailure> {
	const [statusResult, untrackedResult] = await Promise.all([
		runGit(['status', '--porcelain'], directory),
		runGit(['ls-files', '--others', '--exclude-standard'], directory),
	]);

	if (statusResult.exitCode !== 0) {
		return {
			clean: false,
			error: `Unable to verify working tree cleanliness: ${statusResult.stderr.trim() || statusResult.stdout.trim()}`,
		};
	}

	if (untrackedResult.exitCode !== 0) {
		return {
			clean: false,
			error: `Unable to verify working tree cleanliness: ${untrackedResult.stderr.trim() || untrackedResult.stdout.trim()}`,
		};
	}

	const hasChanges = statusResult.stdout.trim().length > 0;
	const hasUntracked = untrackedResult.stdout.trim().length > 0;

	if (hasChanges || hasUntracked) {
		return {
			clean: false,
			error:
				"Working tree has uncommitted changes. Stop and ask the user to commit them or set them aside before provisioning worktrees. Run 'git status' for details.",
		};
	}

	return { clean: true };
}
