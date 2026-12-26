/**
 * Worktree link suggestion (auto-detect + manual confirm).
 *
 * When a session starts in a repository that has more than one git worktree and
 * this worktree is NOT yet linked to a shared knowledge store, emit a one-time,
 * non-blocking suggestion to run `/swarm link`. Detection is advisory only —
 * sharing is never enabled automatically; the user confirms with `/swarm link`.
 *
 * Safety (AGENTS.md Invariants 1, 3, 8):
 * - Fully fail-open: any error is swallowed; never throws.
 * - No subprocess: worktrees are counted from the git metadata on disk.
 * - Depth-capped ancestor walk, size-capped pointer reads, and one listing of
 *   the worktree registry. The reads have no time limit, so a pointer to another
 *   network share is not followed.
 * - Suggested-once per session, tracked in a FIFO-bounded module map.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isLinked } from '../hooks/knowledge-link.js';
import { advisoryWarn } from '../services/warning-buffer.js';
import { realpathWithoutAutomountHang } from '../utils/realpath-without-automount-hang.js';

/** Same ancestor cap as lane detection (`src/config/lane-context.ts`). */
const MAX_ANCESTOR_WALK_DEPTH = 40;
/**
 * `.git` and `commondir` pointer files hold a single path. Keep this small: Bun
 * on Windows panics, uncatchably, on an fs call with a path of about 50,000
 * characters.
 */
const MAX_GIT_POINTER_BYTES = 4096;
/** Exactly what git accepts, including the space. */
const GITDIR_PREFIX = 'gitdir: ';

/** Bounded set of sessions already suggested (Invariant 8: explicit eviction). */
const MAX_SUGGESTED_SESSIONS = 500;
const _suggestedSessions = new Set<string>();

function markSuggested(sessionId: string): void {
	// Atomic check-evict-add to prevent concurrent races from overshooting MAX_SUGGESTED_SESSIONS.
	// If already present, no-op (idempotent).
	if (_suggestedSessions.has(sessionId)) {
		return;
	}

	// Only evict if we're at capacity and need to make room for the new entry.
	if (_suggestedSessions.size >= MAX_SUGGESTED_SESSIONS) {
		const oldest = _suggestedSessions.values().next().value;
		if (oldest !== undefined) {
			_suggestedSessions.delete(oldest);
		}
	}

	_suggestedSessions.add(sessionId);
}

/** Read a small regular file. Throws when it is absent, oversized, or not a file. */
function readSmallFile(filePath: string): string {
	const stat = fs.statSync(filePath);
	if (!stat.isFile() || stat.size > MAX_GIT_POINTER_BYTES) {
		throw new Error(`not a git pointer file: ${filePath}`);
	}
	return fs.readFileSync(filePath, 'utf-8');
}

/**
 * Resolve a path read from a git pointer file. Throws when it leaves `from` for
 * another Windows network share: a dead one can block an fs call for about 20 s.
 */
function resolvePointer(from: string, target: string): string {
	const resolved = path.resolve(from, target);
	const { root } = path.parse(resolved);
	const sameRoot = root.toLowerCase() === path.parse(from).root.toLowerCase();
	if (root.startsWith('\\\\') && !sameRoot) {
		throw new Error(`git pointer to another network share: ${resolved}`);
	}
	return resolved;
}

/** True when `dir` is itself a git dir, such as a bare repo. */
function isGitDir(dir: string): boolean {
	return ['HEAD', 'objects', 'refs'].every((name) =>
		fs.existsSync(path.join(dir, name)),
	);
}

/**
 * Find the git dir that owns `directory`: the nearest ancestor's `.git` folder,
 * the target of its `.git` pointer file (linked worktree or submodule), or the
 * ancestor itself when it is a bare repo.
 * Starts from the real path, as git does, and skips a `.git` folder without a
 * `HEAD`. Throws when a pointer file is malformed.
 */
function findGitDir(directory: string): string | null {
	let current = realpathWithoutAutomountHang(directory);
	for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth++) {
		const dotGit = path.join(current, '.git');
		const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
		if (stat?.isFile()) {
			const pointer = readSmallFile(dotGit);
			if (!pointer.startsWith(GITDIR_PREFIX)) {
				throw new Error(`malformed git pointer: ${dotGit}`);
			}
			return resolvePointer(
				current,
				pointer.slice(GITDIR_PREFIX.length).trimEnd(),
			);
		}
		if (stat?.isDirectory() && fs.existsSync(path.join(dotGit, 'HEAD'))) {
			return dotGit;
		}
		if (isGitDir(current)) return current;
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
	return null;
}

/**
 * Count the worktrees of the repo that owns `directory`: the main one plus each
 * registered entry, including stale ones, as `git worktree list` does. Returns 0
 * on any failure.
 *
 * Reads the git metadata directly. A background `git -C <directory>` holds that
 * folder as its working directory, and Windows cannot delete the folder until
 * the process exits (#4223).
 */
function countWorktrees(directory: string): number {
	try {
		const gitDir = findGitDir(directory);
		if (!gitDir) return 0;
		// Only a linked worktree's git dir has `commondir`, the path to the shared one.
		const commonDirFile = path.join(gitDir, 'commondir');
		const commonDir = fs.existsSync(commonDirFile)
			? resolvePointer(gitDir, readSmallFile(commonDirFile).trim())
			: gitDir;
		if (!fs.existsSync(path.join(commonDir, 'HEAD'))) return 0;

		const registry = path.join(commonDir, 'worktrees');
		if (!fs.existsSync(registry)) return 1;
		const linked = fs
			.readdirSync(registry)
			.filter((name) => fs.existsSync(path.join(registry, name, 'gitdir')));
		return 1 + linked.length;
	} catch {
		return 0;
	}
}

/**
 * Best-effort, once-per-session suggestion to link this worktree. Never throws,
 * and leaves no work running after it returns.
 */
export function maybeSuggestWorktreeLink(
	directory: string,
	sessionId: string,
): void {
	try {
		if (!directory || !sessionId) return;
		if (_suggestedSessions.has(sessionId)) return;
		markSuggested(sessionId);

		// Already sharing — nothing to suggest.
		if (isLinked(directory)) return;

		const worktrees = countWorktrees(directory);
		if (worktrees > 1) {
			advisoryWarn(
				`[opencode-swarm] Detected ${worktrees} git worktrees of this repo. ` +
					'Run `/swarm link` in each to share swarm knowledge across them ' +
					'(or `/swarm link <name>` to share with similar projects).',
			);
		}
	} catch {
		// Advisory only — never disrupt the session.
	}
}

export const _internals = {
	maybeSuggestWorktreeLink,
	countWorktrees,
	resolvePointer,
	resetSuggested: (): void => {
		_suggestedSessions.clear();
	},
};
