#!/usr/bin/env bun
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import packageJson from '../../package.json' with { type: 'json' };
import { formatCommandNotFound } from '../commands/command-dispatch.js';
import {
	COMMAND_REGISTRY,
	handleHelpCommand,
	isCommandFailure,
	resolveCommand,
	VALID_COMMANDS,
} from '../commands/registry.js';
import {
	discoverVersionPinnedCachePaths,
	getHostConfigDir,
	getPluginCachePaths,
	getPluginConfigDir,
	getPluginLockFilePaths,
	readCachePackageVersion,
	VERSION_PINNED_LEAF,
} from '../config/cache-paths.js';
import { DEFAULT_AGENT_CONFIGS } from '../config/constants.js';
import { CONFIG_SCHEMA_REF } from '../config/project-init.js';
import { safeRealpathSync } from '../tools/repo-graph/safe-realpath.js';
import {
	HUMAN_ONLY_OVERRIDE_ENV,
	isAgentShell,
} from '../utils/agent-shell-marker.js';
import {
	renameSyncWithRetry,
	unlinkSyncWithRetry,
} from '../utils/atomic-write.js';
import { realpathWithoutAutomountHang } from '../utils/realpath-without-automount-hang.js';

const { version } = packageJson;

// Two levels up, NOT one. This module lives one directory deeper than the main
// plugin entry: the CLI builds to `<root>/dist/cli/index.js` (`bun build
// src/cli/index.ts --outdir dist/cli`) and runs from `<root>/src/cli/index.ts`
// in dev, whereas `src/index.ts` builds to `<root>/dist/index.js`. Copying that
// module's single `'..'` here would resolve to `<root>/dist` (or `<root>/src`),
// which silently breaks every consumer: the bundled-skill sync would look for a
// nonexistent `<root>/dist/.opencode/skills` and no-op, and `gate-audit` would
// override its correct DEFAULT_PACKAGE_ROOT with a path that hard-throws ENOENT.
// Matches resolvePackageRoot (src/commands/gate-audit.ts) and
// resolvePackageRootFromModule (src/commands/memory.ts), which both special-case
// a `cli`/`commands` leaf with two `'..'`.
const PACKAGE_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
	'..',
);

// The installer manages files in TWO config directories that coincide unless
// OPENCODE_CONFIG_DIR is set:
//
// - HOST_CONFIG_DIR (getHostConfigDir, honors OPENCODE_CONFIG_DIR): where the
//   OpenCode HOST reads `opencode.json`. Issue #2493: the plugin registration,
//   its install backup, and the legacy `config.json` migration live here.
// - PLUGIN_CONFIG_DIR (getPluginConfigDir, `$XDG_CONFIG_HOME/opencode`, else
//   `~/.config/opencode`): where THIS PLUGIN reads its own user config
//   (`loadPluginConfig` / `loadAgentPrompt` in src/config/loader.ts,
//   src/commands/config.ts, src/services/config-doctor.ts). Those readers
//   never consult OPENCODE_CONFIG_DIR, so `opencode-swarm.json` and the custom
//   prompts directory must be written here or the plugin never reads them.
const HOST_CONFIG_DIR = getHostConfigDir();
const PLUGIN_CONFIG_DIR = getPluginConfigDir();

const OPENCODE_CONFIG_PATH = path.join(HOST_CONFIG_DIR, 'opencode.json');
const INSTALL_BACKUP_BASENAME = 'opencode.swarm-install-backup.json';
const INSTALL_BACKUP_PATH = path.join(HOST_CONFIG_DIR, INSTALL_BACKUP_BASENAME);
const PLUGIN_CONFIG_BASENAME = 'opencode-swarm.json';
const PROMPTS_DIR_BASENAME = 'opencode-swarm';
const PLUGIN_CONFIG_PATH = path.join(PLUGIN_CONFIG_DIR, PLUGIN_CONFIG_BASENAME);
const PROMPTS_DIR = path.join(PLUGIN_CONFIG_DIR, PROMPTS_DIR_BASENAME);

const OPENCODE_PLUGIN_CACHE_PATHS = getPluginCachePaths();
const OPENCODE_PLUGIN_LOCK_FILE_PATHS = getPluginLockFilePaths();

// Safety floor: refuse to recursively delete a path that could catastrophically
// damage the user's filesystem if XDG_CACHE_HOME or XDG_CONFIG_HOME are
// pathologically set (e.g., XDG_CACHE_HOME='/'). Defense in depth, four checks:
//   1. Refuse the filesystem root, home, or any ancestor of home.
//   2. Require ≥ 4 path components from root (the canonical cache layout has
//      AT LEAST: <root>/opencode/{packages|node_modules}/<leaf> = 3 segments,
//      so any LEGITIMATE cache lives at least one segment deeper. This rejects
//      XDG_CACHE_HOME='/' which produces '/opencode/node_modules/opencode-swarm'
//      (3 segments) while accepting XDG_CACHE_HOME='/var/cache' (5+ segments)
//      AND tmpdir-based test paths on every CI platform.
//   3. Require a recognized leaf name ('opencode-swarm', 'opencode-swarm@latest',
//      or an anchored version-pinned shape 'opencode-swarm@<semver>' — issue #2236 RC3).
//   4. Require the canonical OpenCode plugin structure as the parent chain:
//      .../opencode/{packages|node_modules}/<leaf>. This prevents any pattern
//      that happens to have a recognized leaf but isn't the actual cache.
/**
 * Count path components BELOW the filesystem root, platform-agnostically.
 *
 * `path.resolve()` prefixes a drive letter on Windows (e.g. `C:\`), which a
 * plain `resolved.split(path.sep).filter(Boolean)` would count as an extra
 * segment — inflating a POSIX-style `/opencode/opencode-swarm` (2 real
 * components) to 3 on Windows and silently defeating a "too shallow" depth
 * floor there (Windows-only merge-queue CI failure, PR #1831). Stripping
 * `path.parse().root` (which is `/` on POSIX and e.g. `C:\` on Windows) makes
 * both platforms count the same real components. On POSIX this returns exactly
 * what the old filter produced (the leading empty segment was already dropped),
 * so it is behavior-preserving there.
 */
function segmentDepthBelowRoot(resolved: string): number {
	const { root } = path.parse(resolved);
	return resolved
		.slice(root.length)
		.split(path.sep)
		.filter((s) => s.length > 0).length;
}

/**
 * Normalize paths for exact containment comparisons. Windows filesystems are
 * case-insensitive, while POSIX filesystems are not; path.normalize() handles
 * separator and dot-segment normalization on both platforms.
 */
function normalizePathForComparison(value: string): string {
	const normalized = path.normalize(path.resolve(value));
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Catastrophic-path floor shared by every cleanup guard: the filesystem root,
 * the home directory, and any ANCESTOR of home (`/home`, `C:\\Users`) are
 * never deletion targets.
 *
 * This replaced a `resolved.length <= home.length` heuristic that also refused
 * legitimate targets which merely have a shorter path than home — e.g. a cache
 * under `XDG_CACHE_HOME=/var/cache` for a user whose home path is longer than
 * `/var/cache/opencode/packages/opencode-swarm@latest`, which then silently
 * could never be evicted. Every guard still applies its depth, basename, and
 * parent-shape layers after this floor.
 */
function isFilesystemRootOrHomeAncestor(resolved: string): boolean {
	const target = normalizePathForComparison(resolved);
	if (target === normalizePathForComparison(path.parse(target).root)) {
		return true;
	}
	const home = normalizePathForComparison(os.homedir());
	if (target === home) return true;
	const prefix = target.endsWith(path.sep) ? target : `${target}${path.sep}`;
	if (home.startsWith(prefix)) return true;
	if (process.platform !== 'darwin') return false;

	// Paths on macOS may refer to the same entry with different spelling.
	// Compare each physical home ancestor by device and inode rather than
	// assuming that the volume's case or Unicode rules are known.
	try {
		const physicalHome = realpathWithoutAutomountHang(home, true);
		if (physicalHome === target || physicalHome.startsWith(prefix)) {
			return true;
		}

		let targetIdentity: fs.Stats;
		try {
			targetIdentity = fs.lstatSync(target);
		} catch (error) {
			return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
		}
		if (!targetIdentity.ino) return true;
		let ancestor = physicalHome;
		for (let depth = 0; depth < 4096; depth++) {
			try {
				const identity = fs.lstatSync(ancestor);
				if (!identity.ino) return true;
				if (
					identity.dev === targetIdentity.dev &&
					identity.ino === targetIdentity.ino
				) {
					return true;
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return true;
			}
			const parent = path.dirname(ancestor);
			if (parent === ancestor) return false;
			ancestor = parent;
		}
		return true;
	} catch {
		return true;
	}
}

/** Resolve cleanup paths without a synchronous realpath on POSIX mount roots. */
function cleanupRealpathSync(target: string, fallback: string): string | null {
	if (process.platform === 'win32') {
		return safeRealpathSync(target, fallback, (input) =>
			fs.realpathSync.native(input),
		);
	}
	try {
		return realpathWithoutAutomountHang(target, true);
	} catch {
		return null;
	}
}

/**
 * Require a canonical cleanup target's parent to be the configured config
 * directory itself. The configured root may be a symlink (for example, an
 * XDG_CONFIG_HOME link), so resolve both sides before comparing them.
 */
function isExactConfiguredConfigChild(
	canonicalTarget: string,
	configuredDir: string,
): boolean {
	const canonicalConfigDir = cleanupRealpathSync(configuredDir, configuredDir);
	const canonicalParent = cleanupRealpathSync(
		path.dirname(canonicalTarget),
		path.dirname(canonicalTarget),
	);
	if (canonicalConfigDir === null || canonicalParent === null) {
		return false;
	}
	return (
		normalizePathForComparison(canonicalParent) ===
		normalizePathForComparison(canonicalConfigDir)
	);
}

/**
 * Bind a cleanup target to its config root. Callers that provide the
 * configured root must use canonical containment because that root may be a
 * symlink with a different basename. The default path retains the basename
 * check as a cheap safety guard when no explicit root was supplied; it
 * compares against `defaultRoot`, the directory the artifact canonically
 * lives in (PLUGIN_CONFIG_DIR for the plugin config and prompts directory,
 * HOST_CONFIG_DIR for the install backup). Every production cleanup caller
 * passes its exact root explicitly.
 */
function hasSafeConfigArtifactParent(
	resolved: string,
	configuredDir: string | undefined,
	defaultRoot: string,
): boolean {
	if (configuredDir !== undefined) {
		return isExactConfiguredConfigChild(resolved, configuredDir);
	}
	return path.basename(path.dirname(resolved)) === path.basename(defaultRoot);
}

// Issue #675 hardening — round 3 (depth-based guard replaces home-containment
// after critic's cross-platform CI regression finding).
export function isSafeCachePath(p: string): boolean {
	const resolved = path.resolve(p);
	// 1. Catastrophic-path floor.
	if (isFilesystemRootOrHomeAncestor(resolved)) {
		return false;
	}
	// 2. Require ≥ 4 path components below the filesystem root. This rejects
	// pathological XDG_CACHE_HOME='/' (3 components) while accepting any
	// legitimate cache layout including non-default XDG_CACHE_HOME=/var/cache
	// and tmpdir paths — cross-platform (drive letter excluded, see helper).
	if (segmentDepthBelowRoot(resolved) < 4) {
		return false;
	}
	// 3. Must end in a known cache leaf: the two static literals, or an
	// anchored version-pinned shape `opencode-swarm@<semver>` (issue #2236
	// RC3 — a version-pinned cache dir like `opencode-swarm@7.143.1` was
	// previously refused even if it had been discovered). `resolved` here is
	// already `path.resolve()`d and, at every delete call site, already
	// `cleanupRealpathSync()`d, so `path.basename` structurally forecloses `..`
	// and path separators before this pattern ever sees the string. This is
	// deliberately NOT a `startsWith('opencode-swarm@')` prefix test — that
	// would admit `opencode-swarm@../../..`. Every other containment check
	// below (segment depth, parent, grandparent) is unchanged.
	const leaf = path.basename(resolved);
	if (
		leaf !== 'opencode-swarm@latest' &&
		leaf !== 'opencode-swarm' &&
		!VERSION_PINNED_LEAF.test(leaf)
	) {
		return false;
	}
	// 4. Must match the canonical .../opencode/{packages|node_modules}/<leaf> shape.
	const parent = path.basename(path.dirname(resolved));
	if (parent !== 'packages' && parent !== 'node_modules') {
		return false;
	}
	const grandparent = path.basename(path.dirname(path.dirname(resolved)));
	if (grandparent !== 'opencode') {
		return false;
	}
	return true;
}

/**
 * Safety guard for lock file deletion. Lock files have different basenames
 * and directory structure than cache directories, requiring separate validation
 * logic. While both functions share defense-in-depth principles, they are kept
 * separate rather than extracted to a parameterized helper because the
 * validation rules differ significantly:
 * - Cache paths verify: parent ∈ {packages, node_modules}, grandparent === 'opencode'
 * - Lock file paths verify: parent === 'opencode', grandparent !== 'opencode'
 * This separation maintains clarity and avoids over-parameterization.
 *
 * This function mirrors isSafeCachePath()'s defense-in-depth: minimum segment
 * depth, recognized basename, parent directory must be 'opencode', and
 * grandparent structure validation to prevent misconfigured nested paths.
 */
export function isSafeLockFilePath(p: string): boolean {
	const resolved = path.resolve(p);
	if (isFilesystemRootOrHomeAncestor(resolved)) {
		return false;
	}
	if (segmentDepthBelowRoot(resolved) < 4) {
		return false;
	}
	const leaf = path.basename(resolved);
	if (
		leaf !== 'bun.lock' &&
		leaf !== 'bun.lockb' &&
		leaf !== 'package-lock.json'
	) {
		return false;
	}
	const parent = path.basename(path.dirname(resolved));
	if (parent !== 'opencode') {
		return false;
	}
	// Verify grandparent to ensure the path structure is correct and prevent
	// misconfigured nested paths like opencode/opencode/filename.
	const grandparent = path.basename(path.dirname(path.dirname(resolved)));
	if (grandparent === 'opencode') {
		return false;
	}
	return true;
}

/**
 * Safety guard for the `uninstall --clean` deletion of PROMPTS_DIR
 * (`<PLUGIN_CONFIG_DIR>/opencode-swarm`, a DIRECTORY removed recursively) and
 * of the legacy `<HOST_CONFIG_DIR>/opencode-swarm`, where older installers wrote custom prompts.
 *
 * This is a SEPARATE guard from isSafeCachePath — it is NOT reused because
 * isSafeCachePath's layer-4 requires parent ∈ {packages, node_modules} and
 * grandparent === 'opencode', which the prompts directory (parent basename is
 * the config dir's basename, typically 'opencode') does not satisfy, so
 * isSafeCachePath would false-REJECT a legitimate PROMPTS_DIR.
 *
 * Defense in depth:
 *   1. Canonicalize via safeRealpathSync (realpathSync with ENOENT→fallback)
 *      so the path a symlinked leaf actually resolves to is what we validate.
 *   2. Refuse the filesystem root, home, or any ancestor of home.
 *   3. Require ≥ 3 non-empty segments (rejects pathological
 *      XDG_CONFIG_HOME='/' which yields '/opencode/opencode-swarm', 2 segments).
 *   4. Require basename === 'opencode-swarm'. With no explicit configured
 *      root, the parent basename must equal PLUGIN_CONFIG_DIR's basename
 *      (canonical layout is '<PLUGIN_CONFIG_DIR>/opencode-swarm').
 *   5. When a configured root is supplied by the cleanup caller, require the
 *      canonical parent to equal that exact root, not merely share its name.
 */
export function isSafePromptsDir(p: string, configuredDir?: string): boolean {
	const canonical = cleanupRealpathSync(p, p);
	if (canonical === null) {
		return false;
	}
	const resolved = path.resolve(canonical);
	if (isFilesystemRootOrHomeAncestor(resolved)) {
		return false;
	}
	if (segmentDepthBelowRoot(resolved) < 3) {
		return false;
	}
	if (path.basename(resolved) !== PROMPTS_DIR_BASENAME) {
		return false;
	}
	if (
		!hasSafeConfigArtifactParent(resolved, configuredDir, PLUGIN_CONFIG_DIR)
	) {
		return false;
	}
	return true;
}

/**
 * Safety guard for the `uninstall --clean` deletion of PLUGIN_CONFIG_PATH
 * (`<PLUGIN_CONFIG_DIR>/opencode-swarm.json`, a FILE removed with unlinkSync)
 * and of the legacy `<HOST_CONFIG_DIR>/opencode-swarm.json`.
 *
 * File-oriented sibling of isSafePromptsDir. isSafePromptsDir would
 * false-REJECT this path because the leaf here is the `.json` FILE, not the
 * `opencode-swarm` directory — hence a dedicated guard.
 *
 * Defense in depth: canonicalize via safeRealpathSync; refuse root/home/
 * home ancestors; require basename === 'opencode-swarm.json'. With no
 * explicit configured root, the parent directory's basename must equal
 * PLUGIN_CONFIG_DIR's basename. Cleanup callers otherwise bind the canonical parent
 * to their exact configured root.
 */
export function isSafePluginConfigPath(
	p: string,
	configuredDir?: string,
): boolean {
	const canonical = cleanupRealpathSync(p, p);
	if (canonical === null) {
		return false;
	}
	const resolved = path.resolve(canonical);
	if (isFilesystemRootOrHomeAncestor(resolved)) {
		return false;
	}
	// Depth floor (parity with isSafePromptsDir): reject a pathological
	// XDG_CONFIG_HOME='/' which yields '/opencode/opencode-swarm.json'
	// (2 components below root). Cross-platform via segmentDepthBelowRoot.
	if (segmentDepthBelowRoot(resolved) < 3) {
		return false;
	}
	if (path.basename(resolved) !== PLUGIN_CONFIG_BASENAME) {
		return false;
	}
	if (
		!hasSafeConfigArtifactParent(resolved, configuredDir, PLUGIN_CONFIG_DIR)
	) {
		return false;
	}
	return true;
}

/**
 * Safety guard for the install-time backup removed by uninstall --clean.
 * This keeps the same canonical-root binding as the plugin config and prompts
 * guards while retaining the backup's distinct basename.
 */
export function isSafeInstallBackupPath(
	p: string,
	configuredDir?: string,
): boolean {
	const canonical = cleanupRealpathSync(p, p);
	if (canonical === null) {
		return false;
	}
	const resolved = path.resolve(canonical);
	if (isFilesystemRootOrHomeAncestor(resolved)) {
		return false;
	}
	if (segmentDepthBelowRoot(resolved) < 3) {
		return false;
	}
	if (path.basename(resolved) !== INSTALL_BACKUP_BASENAME) {
		return false;
	}
	return hasSafeConfigArtifactParent(resolved, configuredDir, HOST_CONFIG_DIR);
}

type CleanupTargetKind = 'file' | 'directory';

const cleanupFs = {
	lstatSync: (target: string) => fs.lstatSync(target),
	openSync: (target: string, flags: number) => fs.openSync(target, flags),
	fstatSync: (descriptor: number) => fs.fstatSync(descriptor),
	closeSync: (descriptor: number) => fs.closeSync(descriptor),
	unlinkSync: (target: string) => fs.unlinkSync(target),
	// Prompt-file deletes retry transient Windows locks (AV scanner, indexer)
	// on the same schedule as the quarantine rename.
	unlinkPrompt: (target: string) => unlinkSyncWithRetry(target),
	rmSync: (target: string) => fs.rmSync(target, { recursive: true }),
	readdirSync: (target: string) => fs.readdirSync(target),
	rmdirSync: (target: string) => fs.rmdirSync(target),
	// Bounded retry on the transient Windows EPERM/EBUSY a scanner or indexer
	// can cause while it holds a file in the directory being moved.
	rename: (from: string, to: string) => renameSyncWithRetry(from, to),
	// Put-back is a single attempt: retrying would widen the window between
	// the "original name is free" check and the rename.
	renameOnce: (from: string, to: string) => renameSyncWithRetry(from, to, []),
	existsSync: (target: string) => fs.existsSync(target),
};

type CleanupSnapshot = { parent: fs.Stats; target: fs.Stats };

function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Revalidate a cleanup target immediately before deleting it. The canonical
 * path checked earlier is not, by itself, a capability: an intermediate
 * config-directory symlink/junction can be swapped after realpath() returns.
 * Binding both the canonical parent and the target identity closes that gap
 * as far as Node's path-based unlink/rm APIs permit.
 */
function snapshotCleanupTarget(
	canonicalTarget: string,
	configuredDir: string,
	kind: CleanupTargetKind | 'link',
): CleanupSnapshot | null {
	const canonicalConfigDir = cleanupRealpathSync(configuredDir, configuredDir);
	const canonicalParent = cleanupRealpathSync(
		path.dirname(canonicalTarget),
		path.dirname(canonicalTarget),
	);
	if (
		canonicalConfigDir === null ||
		canonicalParent === null ||
		normalizePathForComparison(canonicalConfigDir) !==
			normalizePathForComparison(canonicalParent)
	) {
		return null;
	}
	try {
		const parentStat = cleanupFs.lstatSync(path.dirname(canonicalTarget));
		// The configured root itself may be a symlink alias, but the canonical
		// parent used for deletion must be a real directory, never a link that
		// can be redirected between validation and the path-based syscall.
		if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return null;
		const stat = cleanupFs.lstatSync(canonicalTarget);
		if (kind === 'link') {
			if (!stat.isSymbolicLink()) return null;
		} else {
			if (stat.isSymbolicLink()) return null;
			if (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) return null;
		}
		return { parent: parentStat, target: stat };
	} catch {
		return null;
	}
}

/**
 * Delete a validated prompts directory without ever following a link.
 * readdir and unlink resolve the path again, so the directory is first
 * renamed to an unpredictable (not secret) sibling name: rename moves
 * whatever sits at the path, so a link swapped in after validation moves as
 * a link, never its target, and the moved entry must still be the validated
 * real directory before it is scanned. Every entry is then checked before
 * any is removed: anything but a regular *.md file refuses the delete. The
 * final rmdir is not recursive, so an entry added after the listing makes it
 * fail. Each unlink retries transient Windows locks (EPERM/EBUSY/EACCES) on
 * a short bounded schedule. If an unlink still fails, the *.md files already
 * unlinked stay deleted (the error says how many) and the rest are kept. On any refusal
 * or error the directory is renamed back, unless
 * something now occupies the original name, in which case it is left where
 * it is and the error says where. Residual: a swap of the renamed directory
 * between the last identity check and an unlink is still possible, because
 * Node has no handle-relative unlink; the unlink retry schedule (up to about
 * 385ms per locked file) widens that window.
 */
function removePlainPromptsDirectory(
	canonicalTarget: string,
	validated: fs.Stats,
): { ok: boolean; error?: string } {
	const quarantine = path.join(
		path.dirname(canonicalTarget),
		`.${path.basename(canonicalTarget)}.uninstall-${randomBytes(6).toString('hex')}`,
	);
	cleanupFs.rename(canonicalTarget, quarantine);
	const putBack = (error: string): { ok: false; error: string } => {
		const leftAt = {
			ok: false as const,
			error: `${error}; left at ${quarantine}`,
		};
		try {
			// Never rename over something that appeared at the original name:
			// on Windows a directory rename replaces an existing file.
			cleanupFs.lstatSync(canonicalTarget);
			return leftAt;
		} catch (lstatError) {
			if ((lstatError as NodeJS.ErrnoException).code !== 'ENOENT') {
				return leftAt;
			}
		}
		try {
			cleanupFs.renameOnce(quarantine, canonicalTarget);
		} catch {
			return leftAt;
		}
		return { ok: false, error };
	};
	let unlinked = 0;
	try {
		const stillValidated = (): boolean => {
			const current = cleanupFs.lstatSync(quarantine);
			return (
				!current.isSymbolicLink() &&
				current.isDirectory() &&
				sameFileIdentity(validated, current)
			);
		};
		if (!stillValidated()) {
			return putBack('target changed before deletion');
		}
		const entries = cleanupFs
			.readdirSync(quarantine)
			.map((name) => ({ name, entry: path.join(quarantine, name) }));
		for (const { name, entry } of entries) {
			if (!name.endsWith('.md') || !cleanupFs.lstatSync(entry).isFile()) {
				return putBack(`not a prompts directory (found ${name})`);
			}
		}
		if (!stillValidated()) {
			return putBack('target changed before deletion');
		}
		for (const { entry } of entries) {
			cleanupFs.unlinkPrompt(entry);
			unlinked += 1;
		}
		cleanupFs.rmdirSync(quarantine);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return putBack(
			unlinked > 0
				? `${message} (after removing ${unlinked} prompt file(s))`
				: message,
		);
	}
	return { ok: true };
}

function removeBoundCleanupTarget(
	canonicalTarget: string,
	configuredDir: string,
	kind: CleanupTargetKind,
	plainPromptsOnly = false,
	beforeRemove?: (canonical: string, snapshot: CleanupSnapshot) => void,
): { ok: boolean; error?: string } {
	const before = snapshotCleanupTarget(canonicalTarget, configuredDir, kind);
	if (before === null) {
		if (kind === 'file') {
			try {
				const target = cleanupFs.lstatSync(canonicalTarget);
				// Keep the established EISDIR diagnostic for a concrete directory,
				// while still refusing symlinks and every other validation failure.
				if (!target.isSymbolicLink() && target.isDirectory()) {
					return { ok: false, error: 'path is a directory, not a file' };
				}
			} catch {
				// Preserve the generic fail-closed validation error below.
			}
		}
		return { ok: false, error: 'target or parent changed during validation' };
	}

	let descriptor: number | undefined;
	try {
		if (kind === 'file') {
			descriptor = cleanupFs.openSync(
				canonicalTarget,
				fs.constants.O_RDONLY |
					((fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0),
			);
			const opened = cleanupFs.fstatSync(descriptor);
			if (!sameFileIdentity(before.target, opened)) {
				return { ok: false, error: 'target changed while being opened' };
			}
		}

		// Re-check the parent and target after opening the file and immediately
		// before the path-based delete. This catches an intermediate symlink or
		// junction replacement in the common race window.
		const immediatelyBefore = snapshotCleanupTarget(
			canonicalTarget,
			configuredDir,
			kind,
		);
		if (
			immediatelyBefore === null ||
			!sameFileIdentity(before.parent, immediatelyBefore.parent) ||
			!sameFileIdentity(before.target, immediatelyBefore.target)
		) {
			if (immediatelyBefore === null && kind === 'file') {
				try {
					const target = cleanupFs.lstatSync(canonicalTarget);
					if (!target.isSymbolicLink() && target.isDirectory()) {
						return { ok: false, error: 'path is a directory, not a file' };
					}
				} catch {
					// Preserve the generic fail-closed race error below.
				}
			}
			return { ok: false, error: 'target or parent changed before deletion' };
		}
		if (beforeRemove !== undefined) {
			beforeRemove(canonicalTarget, immediatelyBefore);
			const current = snapshotCleanupTarget(
				canonicalTarget,
				configuredDir,
				kind,
			);
			if (
				current === null ||
				!sameFileIdentity(before.parent, current.parent) ||
				!sameFileIdentity(before.target, current.target)
			) {
				return {
					ok: false,
					error: 'target or parent changed during link cleanup',
				};
			}
		}
		if (kind === 'file') {
			cleanupFs.unlinkSync(canonicalTarget);
		} else if (plainPromptsOnly) {
			const removed = removePlainPromptsDirectory(
				canonicalTarget,
				before.target,
			);
			// A successful rmdir of the renamed directory is the postcondition;
			// the original name is already gone.
			return removed;
		} else {
			cleanupFs.rmSync(canonicalTarget);
		}
		if (cleanupFs.existsSync(canonicalTarget)) {
			return { ok: false, error: 'delete returned but target still exists' };
		}
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		if (descriptor !== undefined) {
			try {
				cleanupFs.closeSync(descriptor);
			} catch {
				// The delete result is the actionable outcome; preserve it.
			}
		}
	}
}

export const _test_exports = {
	cleanupFs,
	cleanupLinkedArtifacts,
	removeBoundCleanupTarget,
};

interface OpenCodeConfig {
	plugin?: string[];
	agent?: Record<string, unknown>;
	[key: string]: unknown;
}

function ensureDir(dir: string): void {
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
}

/**
 * Normalize the small JSONC dialect accepted by OpenCode before parsing it as
 * JSON. Comment and trailing-comma handling must be lexical: punctuation and
 * comment markers are valid text inside quoted JSON values.
 */
function normalizeJsonc(content: string): string | null {
	let normalized = '';
	let inString = false;
	let escaped = false;

	const nextSignificantToken = (from: number): number | null => {
		let index = from;
		while (index < content.length) {
			const current = content[index];
			if (/\s/.test(current)) {
				index += 1;
				continue;
			}
			if (current === '/' && content[index + 1] === '/') {
				index += 2;
				while (
					index < content.length &&
					content[index] !== '\n' &&
					content[index] !== '\r'
				) {
					index += 1;
				}
				continue;
			}
			if (current === '/' && content[index + 1] === '*') {
				const close = content.indexOf('*/', index + 2);
				if (close < 0) {
					return null;
				}
				index = close + 2;
				continue;
			}
			return index;
		}
		return content.length;
	};

	for (let index = 0; index < content.length; index += 1) {
		const current = content[index];

		if (inString) {
			normalized += current;
			if (escaped) {
				escaped = false;
			} else if (current === '\\') {
				escaped = true;
			} else if (current === '"') {
				inString = false;
			}
			continue;
		}

		if (current === '"') {
			inString = true;
			normalized += current;
			continue;
		}

		if (current === '/' && content[index + 1] === '/') {
			index += 2;
			while (
				index < content.length &&
				content[index] !== '\n' &&
				content[index] !== '\r'
			) {
				index += 1;
			}
			if (index < content.length) {
				normalized += content[index];
			}
			continue;
		}

		if (current === '/' && content[index + 1] === '*') {
			const close = content.indexOf('*/', index + 2);
			if (close < 0) {
				return null;
			}
			index = close + 1;
			normalized += ' ';
			continue;
		}

		if (current === ',') {
			const next = nextSignificantToken(index + 1);
			if (next === null) {
				return null;
			}
			if (content[next] === '}' || content[next] === ']') {
				continue;
			}
		}

		normalized += current;
	}

	return normalized;
}

function loadJson<T>(filepath: string): T | null {
	try {
		const content = fs.readFileSync(filepath, 'utf-8');
		const normalized = normalizeJsonc(content);
		if (normalized === null) {
			return null;
		}
		return JSON.parse(normalized) as T;
	} catch {
		return null;
	}
}

function isOpenCodeConfig(value: unknown): value is OpenCodeConfig {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type ConfigLoad =
	| { kind: 'missing' }
	| { kind: 'invalid' }
	| { kind: 'non-object' }
	| { kind: 'object'; value: OpenCodeConfig };

function loadConfigObject(filepath: string): ConfigLoad {
	if (!fs.existsSync(filepath)) return { kind: 'missing' };
	try {
		const content = fs.readFileSync(filepath, 'utf-8');
		const normalized = normalizeJsonc(content);
		if (normalized === null) return { kind: 'invalid' };
		const parsed: unknown = JSON.parse(normalized);
		return isOpenCodeConfig(parsed)
			? { kind: 'object', value: parsed }
			: { kind: 'non-object' };
	} catch {
		return { kind: 'invalid' };
	}
}

function saveJson(filepath: string, data: unknown): void {
	fs.writeFileSync(filepath, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
}

/**
 * Order-insensitive JSON serialization for semantic config comparison
 * (issue #2493): two configs that differ only in key ORDER are semantically
 * identical, so a re-install must not rewrite them.
 */
function stableJsonStringify(value: unknown): string {
	return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(sortKeysDeep);
	}
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			sorted[key] = sortKeysDeep(record[key]);
		}
		return sorted;
	}
	return value;
}

/**
 * True when two config-directory paths name the same directory, either
 * lexically or (when both exist) after canonicalization, so a symlink or
 * junction alias of the plugin dir is not mistaken for a separate host dir.
 * Canonicalized with canonicalForContainment, so a Windows 8.3 short-name
 * alias of the plugin dir also compares equal to it.
 */
function isSameConfigDir(left: string, right: string): boolean {
	if (normalizePathForComparison(left) === normalizePathForComparison(right)) {
		return true;
	}
	return (
		normalizePathForComparison(canonicalForContainment(left)) ===
		normalizePathForComparison(canonicalForContainment(right))
	);
}

/**
 * True when `dir` names a project's `.opencode` directory. The plugin reads
 * `<project>/.opencode/opencode-swarm.json` as the project config
 * (src/config/loader.ts), so a plugin config there is live, not a leftover.
 * `~/.opencode` is OpenCode's user-level tree, not a project dir, so it is
 * excluded, including through a link alias that is itself named `.opencode`.
 * Windows folds case, matching normalizePathForComparison.
 */
function isProjectOpencodeDir(dir: string): boolean {
	const resolved = path.resolve(dir);
	const base = path.basename(resolved);
	const isOpencode =
		process.platform === 'win32'
			? base.toLowerCase() === '.opencode'
			: base === '.opencode';
	if (!isOpencode) return false;
	return !isHomeOpencodeDir(resolved);
}

/**
 * True when `dir` is `~/.opencode`, lexically or through a symlink/junction
 * alias. The plugin still reads `~/.opencode/opencode-swarm.json` as a
 * project config when OpenCode runs from the home directory itself.
 */
function isHomeOpencodeDir(dir: string): boolean {
	return isSameConfigDir(dir, path.join(os.homedir(), '.opencode'));
}

/**
 * Plugin artifact paths in the host config dir, where an OLDER installer
 * wrote them when OPENCODE_CONFIG_DIR was set (the paths alone do not prove
 * who created what is there). The plugin never reads them (its global
 * readers use PLUGIN_CONFIG_DIR only). Returns null when the host dir IS the
 * plugin dir, because then these paths are the live artifacts, not legacy
 * copies. `pluginConfigPath` is null when the host dir is a project's
 * `.opencode` directory, whose opencode-swarm.json is that project's live
 * config; the prompts directory there is never read, so it stays legacy.
 */
function getLegacyHostPluginArtifacts(): {
	pluginConfigPath: string | null;
	promptsDir: string;
} | null {
	if (isSameConfigDir(HOST_CONFIG_DIR, PLUGIN_CONFIG_DIR)) return null;
	return {
		pluginConfigPath: isProjectOpencodeDir(HOST_CONFIG_DIR)
			? null
			: path.join(HOST_CONFIG_DIR, PLUGIN_CONFIG_BASENAME),
		promptsDir: path.join(HOST_CONFIG_DIR, PROMPTS_DIR_BASENAME),
	};
}

function isNonEmptyDirectory(dir: string): boolean {
	try {
		return fs.readdirSync(dir).length > 0;
	} catch {
		return false;
	}
}

/**
 * True when both paths exist and resolve to the same filesystem entry, e.g.
 * a user linked the live plugin-dir path to the legacy host-dir copy, or the
 * override is a Windows 8.3 short-name alias (see canonicalForContainment).
 */
function isSameExistingPath(left: string, right: string): boolean {
	if (!fs.existsSync(left) || !fs.existsSync(right)) return false;
	return (
		normalizePathForComparison(canonicalForContainment(left)) ===
		normalizePathForComparison(canonicalForContainment(right))
	);
}

/**
 * True when `dir` holds only regular `*.md` files (or nothing): the shape of a
 * custom prompts directory, whose files the prompt loader reads as
 * `<agent>.md` / `<agent>_append.md`. A subdirectory, a link, any other file,
 * or an unreadable entry means it is something else (for example a repository
 * clone that happens to be named `opencode-swarm`).
 */
function isPlainPromptsDirectory(dir: string): boolean {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return false;
	}
	for (const name of names) {
		if (!name.endsWith('.md')) return false;
		try {
			// lstat: a symlink to a regular file is still refused.
			if (!fs.lstatSync(path.join(dir, name)).isFile()) return false;
		} catch {
			return false;
		}
	}
	return true;
}

/**
 * Canonical form for containment checks. The native realpath expands Windows
 * 8.3 short names (`OPENCO~1`) and normalizes case, which the JS realpath
 * keeps as given; a short-name alias of a directory must compare equal to
 * its long form. Falls back to the JS realpath, then to the input.
 */
function canonicalForContainment(p: string): string {
	if (process.platform !== 'win32') return cleanupRealpathSync(p, p) ?? p;
	return (
		safeRealpathSync(p, p, (target) => fs.realpathSync.native(target)) ??
		safeRealpathSync(p, p) ??
		p
	);
}

/**
 * True when `dir` is `target` or lies inside it, with both sides
 * canonicalized (when they exist) by canonicalForContainment.
 */
function containsConfigDir(target: string, dir: string): boolean {
	const canonicalTarget = cleanupRealpathSync(target, target);
	const canonicalDir = cleanupRealpathSync(dir, dir);
	if (canonicalTarget === null || canonicalDir === null) return true;
	const rel = path.relative(
		normalizePathForComparison(canonicalTarget),
		normalizePathForComparison(canonicalDir),
	);
	if (
		rel === '' ||
		(!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`))
	) {
		return true;
	}
	if (process.platform !== 'darwin') return false;

	try {
		const targetIdentity = fs.lstatSync(canonicalTarget);
		if (!targetIdentity.ino) return true;
		let ancestor = canonicalDir;
		for (let depth = 0; depth < 4096; depth++) {
			try {
				const identity = fs.lstatSync(ancestor);
				if (!identity.ino) return true;
				if (
					identity.dev === targetIdentity.dev &&
					identity.ino === targetIdentity.ino
				) {
					return true;
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return true;
			}
			const parent = path.dirname(ancestor);
			if (parent === ancestor) return false;
			ancestor = parent;
		}
		return true;
	} catch {
		return true;
	}
}

/** Compare existing cleanup identities without entering realpath on POSIX. */
function isSameCleanupExistingPath(left: string, right: string): boolean {
	if (process.platform === 'win32') return isSameExistingPath(left, right);
	const leftPath = cleanupRealpathSync(left, left);
	const rightPath = cleanupRealpathSync(right, right);
	if (leftPath === null || rightPath === null) return false;
	const normalize = (value: string): string =>
		process.platform === 'darwin'
			? value.normalize('NFD').toLowerCase()
			: value;
	if (normalize(leftPath) !== normalize(rightPath)) return false;
	try {
		const leftIdentity = fs.lstatSync(leftPath);
		const rightIdentity = fs.lstatSync(rightPath);
		return (
			Boolean(leftIdentity.ino) && sameFileIdentity(leftIdentity, rightIdentity)
		);
	} catch {
		return false;
	}
}

/**
 * Install-time notice for plugin artifacts in the OPENCODE_CONFIG_DIR host
 * dir. Deliberately read-only: the user may have edited either copy, so
 * moving or merging is left to them; the warning names both paths. It does
 * not claim an older installer wrote them, because the installer cannot tell.
 * A legacy path the live path already resolves to (a user-made link) is not
 * reported.
 */
function warnAboutLegacyHostPluginArtifacts(): void {
	const legacy = getLegacyHostPluginArtifacts();
	if (legacy === null) return;
	if (
		legacy.pluginConfigPath !== null &&
		fs.existsSync(legacy.pluginConfigPath) &&
		!isSameExistingPath(PLUGIN_CONFIG_PATH, legacy.pluginConfigPath)
	) {
		console.warn(
			[
				`⚠ Found a plugin config at: ${legacy.pluginConfigPath}`,
				'  opencode-swarm does not read its global plugin config from OPENCODE_CONFIG_DIR.',
				...(isHomeOpencodeDir(HOST_CONFIG_DIR)
					? [
							'  It still applies as a project config when OpenCode runs from your home directory.',
						]
					: []),
				`  To keep its settings, move or merge it into: ${PLUGIN_CONFIG_PATH}`,
				'  (The installer did not change or move it.)',
			].join('\n'),
		);
	}
	// Older installers always created this directory, usually empty; only a
	// directory that holds something is worth a warning. A directory holding
	// anything but regular *.md files is not treated as prompts, and
	// uninstall --clean refuses to delete it (cleanupPluginOwnedFiles).
	if (
		isNonEmptyDirectory(legacy.promptsDir) &&
		!isSameExistingPath(PROMPTS_DIR, legacy.promptsDir)
	) {
		console.warn(
			(isPlainPromptsDirectory(legacy.promptsDir)
				? [
						`⚠ Found a custom prompts directory at: ${legacy.promptsDir}`,
						`  opencode-swarm reads custom prompts only from: ${PROMPTS_DIR}`,
						'  Move any prompt files you want to keep there.',
						'  (The installer did not change or move it.)',
					]
				: [
						`⚠ Found a directory named opencode-swarm at: ${legacy.promptsDir}`,
						'  It holds entries other than regular *.md files (for example a subdirectory or an OS metadata file), so it is not treated as a custom prompts directory and uninstall --clean leaves it in place.',
						`  opencode-swarm reads custom prompts only from: ${PROMPTS_DIR}`,
						'  (The installer did not change or move it.)',
					]
			).join('\n'),
		);
	}
}

async function install(): Promise<number> {
	console.log('🐝 Installing OpenCode Swarm...\n');

	// Ensure both config directories exist: the host dir for opencode.json and
	// the plugin dir for opencode-swarm.json and the prompts directory. They
	// are the same directory unless OPENCODE_CONFIG_DIR is set.
	ensureDir(HOST_CONFIG_DIR);
	ensureDir(PLUGIN_CONFIG_DIR);
	ensureDir(PROMPTS_DIR);

	// Load or create OpenCode config
	// Migration: if opencode.json doesn't exist but config.json does (old installer bug), use config.json as starting state
	const LEGACY_CONFIG_PATH = path.join(HOST_CONFIG_DIR, 'config.json');
	const configExisted = fs.existsSync(OPENCODE_CONFIG_PATH);
	const originalConfigRaw = configExisted
		? fs.readFileSync(OPENCODE_CONFIG_PATH, 'utf-8')
		: null;
	// Keep the pre-install parsed state so we can detect "no semantic change"
	// and skip the rewrite entirely (issue #2493: second install must be a
	// byte-for-byte no-op that preserves user formatting and comments).
	const originalConfigLoad = loadConfigObject(OPENCODE_CONFIG_PATH);
	if (originalConfigLoad.kind === 'non-object') {
		console.error(
			'✗ opencode.json must contain a JSON object at the root; refusing to overwrite it.',
		);
		return 1;
	}
	const originalConfig =
		originalConfigLoad.kind === 'object' ? originalConfigLoad.value : null;
	let opencodeConfig: OpenCodeConfig;
	if (originalConfig) {
		opencodeConfig = structuredClone(originalConfig);
	} else {
		const legacyConfigLoad = loadConfigObject(LEGACY_CONFIG_PATH);
		if (legacyConfigLoad.kind === 'non-object') {
			console.error(
				'✗ config.json must contain a JSON object at the root; refusing to overwrite it.',
			);
			return 1;
		}
		const legacyConfig =
			legacyConfigLoad.kind === 'object' ? legacyConfigLoad.value : null;
		if (legacyConfig) {
			console.log(
				'⚠ Migrating existing config from config.json to opencode.json...',
			);
			opencodeConfig = structuredClone(legacyConfig);
		} else {
			if (configExisted) {
				// Unparseable opencode.json: start fresh rather than fail the
				// install, but say so loudly — the byte-exact original is
				// preserved in the backup written below (#2493 review).
				console.warn(
					'⚠ opencode.json exists but could not be parsed as JSON. ' +
						'Starting from a fresh config; the original file is preserved in the backup written by this install.',
				);
			}
			opencodeConfig = {};
		}
	}

	// Add plugin to OpenCode config (note: 'plugin' not 'plugins')
	// #2493 review: a truthy-but-wrong-type `plugin` field (string, object)
	// passed the falsy guard and crashed the `.filter()` below in strict
	// mode. Treat any non-array as malformed and replace it, loudly.
	if (!Array.isArray(opencodeConfig.plugin)) {
		if (opencodeConfig.plugin) {
			console.warn(
				`⚠ opencode.json "plugin" field has an unexpected type (${typeof opencodeConfig.plugin}); replacing it with a plugin array.`,
			);
		}
		opencodeConfig.plugin = [];
	}

	const pluginName = 'opencode-swarm';

	// Remove any existing entries for this plugin
	opencodeConfig.plugin = opencodeConfig.plugin.filter(
		(p) => p !== pluginName && !p.startsWith(`${pluginName}@`),
	);

	// Add fresh entry
	opencodeConfig.plugin.push(pluginName);

	// Disable OpenCode's default agents to avoid conflicts.
	// Use merge semantics to preserve any custom settings (e.g. model) the user
	// may have configured. Issue #2493: never fight the user — if the agent
	// block already carries an EXPLICIT `disable` value (including `false`,
	// i.e. the user re-enabled it), leave it untouched. Only set `disable:
	// true` when the key is absent (fresh install) or the block is missing /
	// malformed (null, false, string, array — replaced safely to avoid
	// corruption; #2493 review: arrays are typeof 'object', so they must be
	// excluded explicitly or `agent.explore: ["a"]` spreads into
	// `{0: 'a', disable: true}`).
	const agentIsRecord =
		typeof opencodeConfig.agent === 'object' &&
		opencodeConfig.agent !== null &&
		!Array.isArray(opencodeConfig.agent);
	if (!agentIsRecord) {
		if (opencodeConfig.agent) {
			console.warn(
				`⚠ opencode.json "agent" field has an unexpected type (${Array.isArray(opencodeConfig.agent) ? 'array' : typeof opencodeConfig.agent}); replacing it with agent overrides.`,
			);
		}
		opencodeConfig.agent = {};
	}
	const agentRecord = opencodeConfig.agent as Record<string, unknown>;
	for (const builtinAgent of ['explore', 'general'] as const) {
		const existing = agentRecord[builtinAgent];
		const existingRecord =
			typeof existing === 'object' &&
			existing !== null &&
			!Array.isArray(existing)
				? (existing as Record<string, unknown>)
				: null;
		if (existingRecord && existingRecord.disable !== undefined) {
			continue;
		}
		agentRecord[builtinAgent] = {
			...(existingRecord ?? {}),
			disable: true,
		};
	}

	// Issue #2493: write only on semantic change. Comparing key-sorted JSON
	// makes the check order-insensitive; an unchanged config is never
	// rewritten, so user formatting/comments survive every re-install.
	const semanticallyChanged =
		!originalConfig ||
		stableJsonStringify(opencodeConfig) !== stableJsonStringify(originalConfig);
	if (semanticallyChanged) {
		if (configExisted && originalConfigRaw !== null) {
			fs.writeFileSync(INSTALL_BACKUP_PATH, originalConfigRaw, 'utf-8');
			console.log(`✓ Backed up existing config to ${INSTALL_BACKUP_PATH}`);
		}
		saveJson(OPENCODE_CONFIG_PATH, opencodeConfig);
		console.log('✓ Added opencode-swarm to OpenCode plugins');
		console.log('✓ Disabled default OpenCode agents (explore, general)');
	} else {
		console.log('✓ OpenCode config already up to date (no rewrite)');
	}

	// Evict the opencode plugin cache so the next startup pulls the latest version
	// from npm. opencode's Npm.add() is cache-first with no staleness check — once
	// the directory exists it is returned verbatim on every subsequent start,
	// ignoring all npm updates. Clearing it here ensures `bunx opencode-swarm install`
	// actually upgrades the running version, not just the config registration.
	const evicted = evictPluginCaches();
	if (evicted.cleared.length > 0) {
		console.log(
			`✓ Cleared opencode plugin cache (next start will fetch latest): ${evicted.cleared.join(', ')}`,
		);
	}
	for (const failed of evicted.failed) {
		console.warn(
			`⚠ Could not clear opencode plugin cache — you may need to delete it manually:\n  ${failed}`,
		);
	}
	const lockEvicted = evictLockFiles();
	if (lockEvicted.cleared.length > 0) {
		console.log(
			`✓ Cleared opencode lock file(s) (next start will fetch latest): ${lockEvicted.cleared.join(', ')}`,
		);
	}
	for (const failed of lockEvicted.failed) {
		console.warn(
			`⚠ Could not clear opencode lock file — you may need to delete it manually:\n  ${failed}`,
		);
	}

	// Create default plugin config if not exists
	if (!fs.existsSync(PLUGIN_CONFIG_PATH)) {
		const defaultConfig = {
			$schema: CONFIG_SCHEMA_REF,
			// Must match PluginConfigSchema in src/config/schema.ts
			// v6.14: free OpenCode Zen models; v6.73+ switched to big-pickle with gpt-5-nano fallback; architect inherits OpenCode UI selection
			// v6.85+: Multi-level fallback chains - defaults derive from DEFAULT_AGENT_CONFIGS (see the #3022 verified roster fixture)
			// General Council agents (council_generalist, council_skeptic, council_domain_expert)
			// derive their models from reviewer/critic/sme entries above. No separate config
			// entries are needed; if you want to override per-council-agent, set
			// temperature/variant on council_generalist / council_skeptic / council_domain_expert.
			agents: { ...DEFAULT_AGENT_CONFIGS },
			max_iterations: 5,
			// Issue #2493 (K3 UX-3): first-run activation. Fresh installs
			// opt into architect auto-selection so the gated pipeline is live
			// out of the box (the plugin's config hook disables the host's
			// build/plan built-ins when this is truthy). Existing config files
			// are never touched — users opt out by setting false or removing
			// the key. This default lives at the INSTALL layer, not the zod
			// schema, so it never changes behavior for existing installs.
			auto_select_architect: true,
		};
		saveJson(PLUGIN_CONFIG_PATH, defaultConfig);
		console.log('✓ Created default plugin config at:', PLUGIN_CONFIG_PATH);
	} else {
		console.log('✓ Plugin config already exists at:', PLUGIN_CONFIG_PATH);
	}

	warnAboutLegacyHostPluginArtifacts();

	console.log('\n📁 Configuration files:');
	console.log(`   OpenCode config: ${OPENCODE_CONFIG_PATH}`);
	console.log(`   Plugin config:   ${PLUGIN_CONFIG_PATH}`);
	console.log(`   Custom prompts:  ${PROMPTS_DIR}/`);

	console.log('\n🚀 Installation complete!');
	console.log('\nNext steps:');
	console.log('1. Run "opencode" in your project directory');
	console.log(
		'2. Ask the Architect anything — it coordinates all other agents automatically',
	);
	console.log(
		'3. Run /swarm diagnose inside OpenCode to confirm the plugin loaded',
	);
	console.log('   (also try: /swarm agents  /swarm config)');

	console.log('\n💡 Model configuration:');
	console.log(`   Global config: ${PLUGIN_CONFIG_PATH}`);
	console.log(
		'   Project override: .opencode/opencode-swarm.json  (create in your project root)',
	);
	console.log(
		'   On first OpenCode startup, .swarm/config.example.json will be written to your project root',
	);
	console.log('   — use it as a reference for customizing model assignments.');

	return 0;
}

/**
 * Cache-only refresh: deletes opencode's cached copy of opencode-swarm@latest so
 * the next opencode startup re-fetches from npm. Lighter than `install` — does
 * not touch opencode.json, plugin config, or custom prompts.
 *
 * Motivation: opencode's Npm.add() is cache-first with no staleness check on
 * `@latest`-tagged plugins (see comment in install()). Users who never re-run
 * `install` silently keep running an old version forever (issue #675).
 */
async function update(): Promise<number> {
	console.log('🐝 Refreshing OpenCode Swarm plugin cache...\n');
	// Issue #2236 RC3 item 3: the running plugin version was never reported
	// by `update`, making it impossible to tell which version issued the
	// refresh (or, together with the "was vX.Y.Z" lines below, whether the
	// refresh actually moved the user off a stale version).
	console.log(`opencode-swarm ${version}`);
	// Issue #2236 RC3 item 1: getPluginCachePaths() only ever returns the
	// fixed opencode-swarm@latest / opencode-swarm literals, so a
	// version-pinned OpenCode host cache (e.g. opencode-swarm@7.143.1, the
	// reporter's actual stale directory) is invisible unless discovered here
	// explicitly and merged in.
	const discoveredCachePaths = discoverVersionPinnedCachePaths();
	const result = evictPluginCaches(discoveredCachePaths);
	const lockResult = evictLockFiles();
	if (result.cleared.length > 0) {
		for (const cleared of result.cleared) {
			const beforeVersion = result.clearedVersions[cleared];
			const versionSuffix =
				beforeVersion != null ? ` (was v${beforeVersion})` : '';
			console.log(`✓ Cleared: ${cleared}${versionSuffix}`);
		}
		console.log('\nRestart OpenCode to fetch the latest version from npm.');
	}
	if (lockResult.cleared.length > 0) {
		for (const cleared of lockResult.cleared) {
			console.log(`✓ Cleared lock file: ${cleared}`);
		}
	}
	if (lockResult.failed.length > 0) {
		for (const failed of lockResult.failed) {
			console.error(`✗ Could not clear lock file: ${failed}`);
		}
	}
	if (
		result.cleared.length === 0 &&
		result.failed.length === 0 &&
		lockResult.cleared.length === 0 &&
		lockResult.failed.length === 0
	) {
		console.log(
			'No cached plugin found. Restart OpenCode to fetch the latest version from npm.',
		);
		console.log('Checked locations:');
		for (const p of [...OPENCODE_PLUGIN_CACHE_PATHS, ...discoveredCachePaths]) {
			console.log(`  - ${p}`);
		}
		console.log('Lock files checked:');
		for (const p of OPENCODE_PLUGIN_LOCK_FILE_PATHS) {
			console.log(`  - ${p}`);
		}
	}
	if (result.failed.length > 0) {
		for (const failed of result.failed) {
			console.error(`✗ Could not clear: ${failed}`);
		}
	}
	if (result.failed.length > 0 || lockResult.failed.length > 0) {
		return 1;
	}
	return 0;
}

/**
 * Recursively delete every known opencode plugin cache location for
 * opencode-swarm. Returns paths actually cleared and paths that errored.
 * Skips paths that don't exist or fail the safety guard.
 *
 * `additionalPaths` lets a caller merge in dynamically-discovered cache
 * locations — e.g. `discoverVersionPinnedCachePaths()` for version-pinned
 * `opencode-swarm@<semver>` dirs (issue #2236 RC3) — without changing the
 * fixed, pure `OPENCODE_PLUGIN_CACHE_PATHS` list every caller shares.
 * Defaults to `[]` so existing callers (`install()`) are unaffected.
 */
export function evictPluginCaches(additionalPaths: readonly string[] = []): {
	cleared: string[];
	failed: string[];
	/** Version read from each cleared path's package.json BEFORE deletion,
	 * keyed by the canonical path that appears in `cleared`. `null` when the
	 * version could not be determined (missing/unreadable package.json). */
	clearedVersions: Record<string, string | null>;
} {
	const cleared: string[] = [];
	const failed: string[] = [];
	const clearedVersions: Record<string, string | null> = {};
	for (const cachePath of [
		...OPENCODE_PLUGIN_CACHE_PATHS,
		...additionalPaths,
	]) {
		if (!fs.existsSync(cachePath)) continue;
		// M6: canonicalize first, then validate AND delete the SAME canonical
		// string so there is no re-resolution gap on the final component
		// between the safety check and the syscall. This closes a final-
		// component symlink swap. NOTE (residual TOCTOU): an intermediate-
		// directory symlink swap performed by an attacker between this
		// realpath and the rmSync syscall is NOT closeable via the rmSync
		// string API, which takes a path rather than an already-opened fd.
		const canonical = cleanupRealpathSync(cachePath, cachePath);
		if (canonical === null) {
			failed.push(`${cachePath} (refused: could not resolve path safely)`);
			continue;
		}
		if (!fs.existsSync(canonical)) continue;
		if (!isSafeCachePath(canonical)) {
			failed.push(`${canonical} (refused: failed safety check)`);
			continue;
		}
		// Capture the installed version BEFORE deletion so callers (update())
		// can report what was actually cleared (issue #2236 RC3 item 3).
		const versionBeforeDelete = readCachePackageVersion(canonical);
		try {
			const removal = removeBoundCleanupTarget(
				canonical,
				path.dirname(canonical),
				'directory',
			);
			// rmSync with `force: true` does not throw when the delete fails to
			// fully take (e.g. a file locked by another process on Windows, or a
			// permission-denied leaf inside the tree) — it silently no-ops
			// instead of throwing. Verify the postcondition rather than trusting
			// "no thrown error" (issue #2236 RC3 item 2: deletion was reported,
			// never verified).
			if (!removal.ok) {
				failed.push(
					`${canonical} (${removal.error ?? 'target changed before deletion'})`,
				);
				continue;
			}
			cleared.push(canonical);
			clearedVersions[canonical] = versionBeforeDelete;
		} catch (err) {
			failed.push(
				`${canonical} (${err instanceof Error ? err.message : String(err)})`,
			);
		}
	}
	return { cleared, failed, clearedVersions };
}

/**
 * Delete every known opencode plugin lock file (bun.lock, bun.lockb,
 * package-lock.json). Returns paths actually cleared and paths that
 * errored. Skips paths that don't exist or fail the safety guard.
 *
 * Why: opencode runs `bun install` at startup; bun.lock pins the
 * installed plugin version. Deleting the lock forces re-resolution
 * from npm so users actually receive the @latest version after `update`.
 */
export function evictLockFiles(): { cleared: string[]; failed: string[] } {
	const cleared: string[] = [];
	const failed: string[] = [];
	for (const lockPath of OPENCODE_PLUGIN_LOCK_FILE_PATHS) {
		if (!fs.existsSync(lockPath)) continue;
		// M6: canonicalize first, then validate AND delete the SAME canonical
		// string so there is no re-resolution gap on the final component
		// between the safety check and the syscall. This closes a final-
		// component symlink swap. NOTE (residual TOCTOU): an intermediate-
		// directory symlink swap performed by an attacker between this
		// realpath and the unlinkSync syscall is NOT closeable via the
		// unlinkSync string API, which takes a path rather than an fd.
		const canonical = cleanupRealpathSync(lockPath, lockPath);
		if (canonical === null || !fs.existsSync(canonical)) continue;
		if (!isSafeLockFilePath(canonical)) {
			failed.push(`${canonical} (refused: failed safety check)`);
			continue;
		}
		try {
			const removal = removeBoundCleanupTarget(
				canonical,
				path.dirname(canonical),
				'file',
			);
			// Verify the postcondition rather than trusting "unlinkSync didn't
			// throw" (issue #2236 RC3 item 2, same rationale as evictPluginCaches).
			if (!removal.ok) {
				failed.push(
					`${canonical} (${removal.error ?? 'target changed before deletion'})`,
				);
				continue;
			}
			cleared.push(canonical);
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === 'EISDIR') {
				failed.push(`${canonical} (path is a directory, not a file)`);
			} else {
				failed.push(
					`${canonical} (${err instanceof Error ? err.message : String(err)})`,
				);
			}
		}
	}
	return { cleared, failed };
}

type CleanupOutcome = 'absent' | 'removed' | 'refused';

type CleanupSpec = {
	label: string;
	target: string;
	root: string;
	kind: CleanupTargetKind;
	guard: (canonical: string, root: string) => boolean;
	/**
	 * Refuse the recursive delete unless the directory holds only regular
	 * `*.md` files. Set for the legacy host-dir prompts directory, whose
	 * name alone does not prove the installer made it.
	 */
	requirePlainPromptsDir?: boolean;
};

/**
 * Remove one plugin-owned artifact for `uninstall --clean`, bound to the exact
 * config root it lives in. The target is canonicalized, checked by its
 * artifact-specific guard against `root`, then deleted through
 * removeBoundCleanupTarget with the SAME root, so the canonical parent must
 * equal that root at validation time and again immediately before deletion.
 */
function cleanupBoundArtifact(
	spec: CleanupSpec,
	beforeRemove?: (canonical: string, snapshot: CleanupSnapshot) => void,
): CleanupOutcome {
	if (!fs.existsSync(spec.target)) return 'absent';
	const canonical = cleanupRealpathSync(spec.target, spec.target);
	if (canonical === null || !spec.guard(canonical, spec.root)) {
		console.log(
			`✗ Refused to remove ${spec.label} (failed safety check): ${canonical ?? spec.target}`,
		);
		return 'refused';
	}
	// A recursive delete must never take the other config directory with it
	// (e.g. OPENCODE_CONFIG_DIR set inside the plugin prompts directory).
	if (
		spec.kind === 'directory' &&
		[HOST_CONFIG_DIR, PLUGIN_CONFIG_DIR].some((dir) =>
			containsConfigDir(canonical, dir),
		)
	) {
		console.log(
			`✗ Refused to remove ${spec.label} (contains a config directory): ${canonical}`,
		);
		return 'refused';
	}
	// <OPENCODE_CONFIG_DIR>/opencode-swarm may be anything the user keeps
	// there (e.g. a repository clone when the override is a projects folder),
	// so the legacy prompts delete requires the shape of a prompts directory.
	if (
		spec.kind === 'directory' &&
		spec.requirePlainPromptsDir === true &&
		!isPlainPromptsDirectory(canonical)
	) {
		console.log(
			`✗ Refused to remove ${spec.label} (not a prompts directory): ${canonical}`,
		);
		return 'refused';
	}
	const removal = removeBoundCleanupTarget(
		canonical,
		spec.root,
		spec.kind,
		spec.requirePlainPromptsDir === true,
		beforeRemove,
	);
	if (removal.ok) {
		console.log(`✓ Removed ${spec.label}: ${canonical}`);
		return 'removed';
	}
	console.log(
		`✗ Refused to remove ${spec.label} (target changed): ${canonical} (${removal.error})`,
	);
	return 'refused';
}

function cleanupLinkedArtifacts(
	linkSpec: CleanupSpec,
	targetSpec: CleanupSpec,
): CleanupOutcome | null {
	if (linkSpec.kind !== targetSpec.kind) return null;
	const parent = cleanupRealpathSync(linkSpec.root, linkSpec.root);
	const targetParent = cleanupRealpathSync(targetSpec.root, targetSpec.root);
	if (parent === null || targetParent === null) return null;
	const link = path.join(parent, path.basename(linkSpec.target));
	const target = path.join(targetParent, path.basename(targetSpec.target));
	const before = snapshotCleanupTarget(link, linkSpec.root, 'link');
	const targetBefore = snapshotCleanupTarget(
		target,
		targetSpec.root,
		targetSpec.kind,
	);
	if (before === null || targetBefore === null) return null;

	let destination: string;
	try {
		destination = fs.readlinkSync(link);
	} catch {
		return null;
	}
	const resolved = cleanupRealpathSync(link, link);
	if (resolved === null || !isSameCleanupExistingPath(resolved, target)) {
		return null;
	}

	// Unlink the alias after the preliminary target checks. The plain-prompts
	// removal still checks the quarantined directory before deleting its contents.
	// If unlink fails, leave the target for a later clean. Target removal failures
	// can leave the directory at its original path or in the reported quarantine.
	return cleanupBoundArtifact(
		{
			...targetSpec,
			// A paired prompts directory inherits the legacy shape check in either direction.
			requirePlainPromptsDir:
				linkSpec.requirePlainPromptsDir || targetSpec.requirePlainPromptsDir,
		},
		(canonical, currentTarget) => {
			if (
				!isSameCleanupExistingPath(canonical, target) ||
				!sameFileIdentity(targetBefore.parent, currentTarget.parent) ||
				!sameFileIdentity(targetBefore.target, currentTarget.target)
			) {
				throw new Error('shared target changed before link cleanup');
			}
			const current = snapshotCleanupTarget(link, linkSpec.root, 'link');
			if (
				current === null ||
				!sameFileIdentity(before.parent, current.parent) ||
				!sameFileIdentity(before.target, current.target) ||
				fs.readlinkSync(link) !== destination
			) {
				throw new Error('link changed before deletion');
			}
			// The last identity check bounds the remaining path-based unlink window.
			cleanupFs.unlinkSync(link);
			console.log(`✓ Removed ${linkSpec.label} link: ${link}`);
		},
	);
}

function cleanupPluginOwnedFiles(): { cleaned: boolean; hadTargets: boolean } {
	const specs: CleanupSpec[] = [
		// The live plugin config and prompts directory: bound to the plugin dir
		// the plugin's readers use.
		{
			label: 'plugin config',
			target: PLUGIN_CONFIG_PATH,
			root: PLUGIN_CONFIG_DIR,
			kind: 'file',
			guard: isSafePluginConfigPath,
		},
		{
			label: 'custom prompts',
			target: PROMPTS_DIR,
			root: PLUGIN_CONFIG_DIR,
			kind: 'directory',
			guard: isSafePromptsDir,
		},
	];

	// Legacy copies an older installer may have written into the
	// OPENCODE_CONFIG_DIR host dir. Only considered when that dir differs from
	// the plugin dir, and bound to the host dir, never to the plugin dir. The
	// prompts directory is removed only when it holds nothing but *.md files.
	const legacy = getLegacyHostPluginArtifacts();
	const legacySpecs: CleanupSpec[] = [];
	if (legacy !== null) {
		if (legacy.pluginConfigPath !== null) {
			legacySpecs.push({
				label: 'legacy plugin config',
				target: legacy.pluginConfigPath,
				root: HOST_CONFIG_DIR,
				kind: 'file',
				guard: isSafePluginConfigPath,
			});
		}
		legacySpecs.push({
			label: 'legacy custom prompts',
			target: legacy.promptsDir,
			root: HOST_CONFIG_DIR,
			kind: 'directory',
			guard: isSafePromptsDir,
			requirePlainPromptsDir: true,
		});
	}

	// #2493 review: remove the install-time config backup too. It is a
	// byte copy of the user's opencode.json and may contain secrets
	// (e.g. env blocks), so an uninstall that cleans the primary
	// config must not leave an unmanaged copy behind. It sits next to
	// opencode.json, so it is bound to the host dir.
	specs.push(...legacySpecs, {
		label: 'install backup',
		target: INSTALL_BACKUP_PATH,
		root: HOST_CONFIG_DIR,
		kind: 'file',
		guard: isSafeInstallBackupPath,
	});

	let cleaned = false;
	let hadTargets = false;
	const handled = new Set<CleanupSpec>();
	for (const candidate of legacySpecs) {
		// The first spec of each kind is its live artifact, before legacy and backup entries.
		const live = specs.find((spec) => spec.kind === candidate.kind);
		if (live === undefined) continue;
		const outcome =
			cleanupLinkedArtifacts(live, candidate) ??
			cleanupLinkedArtifacts(candidate, live);
		if (outcome === null) continue;
		handled.add(live);
		handled.add(candidate);
		hadTargets ||= outcome !== 'absent';
		cleaned ||= outcome === 'removed';
	}
	for (const spec of specs) {
		if (handled.has(spec)) continue;
		const outcome = cleanupBoundArtifact(spec);
		if (outcome !== 'absent') hadTargets = true;
		if (outcome === 'removed') cleaned = true;
	}

	if (!cleaned && !hadTargets) {
		console.log('✓ No config files to clean up');
	}
	return { cleaned, hadTargets };
}

async function uninstall(): Promise<number> {
	try {
		console.log('🐝 Uninstalling OpenCode Swarm...\n');

		// Explicit plugin-owned cleanup is independent of host-config parsing or
		// mutation. Run it before every host-config decision, including malformed
		// and no-op configurations. Ordinary uninstall never cleans these files.
		const cleanupResult = process.argv.includes('--clean')
			? cleanupPluginOwnedFiles()
			: { cleaned: false, hadTargets: false };

		// Load opencode config
		const opencodeConfig = loadJson<OpenCodeConfig>(OPENCODE_CONFIG_PATH);

		// If config is null
		if (!opencodeConfig) {
			// Check if the file exists
			if (fs.existsSync(OPENCODE_CONFIG_PATH)) {
				// It's malformed JSON
				console.log(
					`✗ Could not parse opencode config at: ${OPENCODE_CONFIG_PATH}`,
				);
				return 1;
			} else {
				// File doesn't exist
				console.log(`⚠ No opencode config found at: ${OPENCODE_CONFIG_PATH}`);
				if (!cleanupResult.cleaned && !cleanupResult.hadTargets) {
					console.log('Nothing to uninstall.');
				}
				return 0;
			}
		}

		// If config has no plugin array or it's empty. #2493 review: a
		// truthy-but-wrong-type `plugin` field (string, object) crashed the
		// `.filter()` below in strict mode — refuse instead of mutating a
		// config we cannot interpret.
		if (!Array.isArray(opencodeConfig.plugin)) {
			if (opencodeConfig.plugin) {
				console.warn(
					'⚠ opencode.json "plugin" field has an unexpected type (expected array); refusing to modify it.',
				);
			}
			console.log('⚠ opencode-swarm is not installed (no plugins configured).');
			return 0;
		}
		if (opencodeConfig.plugin.length === 0) {
			console.log('⚠ opencode-swarm is not installed (no plugins configured).');
			return 0;
		}

		// Filter out 'opencode-swarm' and entries starting with 'opencode-swarm@'
		const pluginName = 'opencode-swarm';
		const filteredPlugins = opencodeConfig.plugin.filter(
			(p) => p !== pluginName && !p.startsWith(`${pluginName}@`),
		);

		// If array length didn't change (plugin wasn't found)
		if (filteredPlugins.length === opencodeConfig.plugin.length) {
			console.log('⚠ opencode-swarm is not installed.');
			return 0;
		}

		// Update config and save
		opencodeConfig.plugin = filteredPlugins;

		// Remove the disabled agent overrides. Skip wrong-type agent blocks
		// (same malformed-config policy as the plugin field above).
		if (
			typeof opencodeConfig.agent === 'object' &&
			opencodeConfig.agent !== null &&
			!Array.isArray(opencodeConfig.agent)
		) {
			delete opencodeConfig.agent.explore;
			delete opencodeConfig.agent.general;

			// If agent is now empty, delete it too
			if (Object.keys(opencodeConfig.agent).length === 0) {
				delete opencodeConfig.agent;
			}
		}

		// Save the updated config
		saveJson(OPENCODE_CONFIG_PATH, opencodeConfig);
		console.log('✓ Removed opencode-swarm from OpenCode plugins');
		console.log('✓ Re-enabled default OpenCode agents (explore, general)');

		console.log('\n✅ Uninstall complete!');
		return 0;
	} catch (error) {
		console.log(
			'✗ Uninstall failed: ' +
				(error instanceof Error ? error.message : String(error)),
		);
		return 1;
	}
}

function printHelp(): void {
	const commandList = VALID_COMMANDS.filter((cmd) => !cmd.includes(' '))
		.map((cmd) => `  ${cmd}`)
		.join('\n');
	console.log(`
opencode-swarm - Architect-centric agentic swarm plugin for OpenCode

Usage: bunx opencode-swarm [command] [OPTIONS]

Commands:
  install     Install and configure the plugin (default)
  update      Refresh OpenCode's plugin cache so the next start fetches latest from npm
  uninstall   Remove the plugin from OpenCode config
  run         Run a plugin command directly (for use outside OpenCode)
  ci          Advisory headless CI: evaluate gate/evidence state read-only (exit 0 only if all gates pass)

Options:
  --clean     Also remove config files and custom prompts (with uninstall)
  -h, --help  Show this help message

Run subcommands:
${commandList}

Configuration:
  Edit ~/.config/opencode/opencode-swarm.json to customize:
  - Model assignments per agent or category
  - Preset configurations (remote, hybrid)
  - Local inference endpoints (GPU/NPU URLs)
  - Max iterations and other settings

Custom Prompts:
  Place custom prompts in ~/.config/opencode/opencode-swarm/
  - {agent}.md       - Replace default prompt
  - {agent}_append.md - Append to default prompt

Examples:
  bunx opencode-swarm install
  bunx opencode-swarm update
  bunx opencode-swarm uninstall
  bunx opencode-swarm uninstall --clean
  bunx opencode-swarm --help
  bunx opencode-swarm ci                 # advisory headless CI (exit 0 = all gates pass)
  bunx opencode-swarm run status
  bunx opencode-swarm run sync-plan
  bunx opencode-swarm run knowledge migrate
  bunx opencode-swarm run dark-matter
  bunx opencode-swarm run diagnose
  bunx opencode-swarm run evidence summary
`);
}

async function printCommandHelp(command: string): Promise<void> {
	const text = await handleHelpCommand({
		directory: process.cwd(),
		args: [command],
		sessionID: '',
		agents: {},
		source: 'cli',
		packageRoot: PACKAGE_ROOT,
	});
	console.log(text);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);

	if (args.includes('-v') || args.includes('--version')) {
		console.log(`opencode-swarm ${version}`);
		process.exit(0);
	}

	const isHelpFlag = (arg: string | undefined): boolean =>
		arg === '-h' || arg === '--help';
	if (
		(args.length === 2 && args[0] === 'ci' && isHelpFlag(args[1])) ||
		(args.length === 3 &&
			args[0] === 'run' &&
			args[1] === 'ci' &&
			isHelpFlag(args[2]))
	) {
		await printCommandHelp('ci');
		process.exit(0);
	}

	if (args.includes('-h') || args.includes('--help')) {
		printHelp();
		process.exit(0);
	}

	// Default command is install
	const command = args[0] || 'install';

	if (command === 'install') {
		const exitCode = await install();
		process.exit(exitCode);
	} else if (command === 'update') {
		const exitCode = await update();
		process.exit(exitCode);
	} else if (command === 'uninstall') {
		const exitCode = await uninstall();
		process.exit(exitCode);
	} else if (command === 'run') {
		const exitCode = await run(args.slice(1));
		process.exit(exitCode);
	} else if (command === 'ci') {
		// Top-level entry for advisory headless CI (#2497): delegates to the
		// shared registry dispatcher so both surfaces get identical parity
		// behaviors (did-you-mean, deprecation warnings, policy gates).
		const exitCode = await run(['ci', ...args.slice(1)]);
		process.exit(exitCode);
	} else if (command === 'mcp') {
		// Read-only MCP verification server over stdio (#2499). Long-running
		// and CLI-only: it owns process stdin/stdout, so it cannot be a
		// /swarm registry command. The handler dynamic-imports the SDK-backed
		// server so it stays out of this entry chunk.
		const { handleMcpCommand } = await import('./mcp.js');
		const exitCode = await handleMcpCommand(args.slice(1));
		process.exit(exitCode);
	} else {
		console.error(`Unknown command: ${command}`);
		console.error('Run with --help for usage information');
		process.exit(1);
	}
}

// Guard against module-level side effects when imported by test files.
// In Bun's test worker, process.argv has only 2 elements, so slice(2) is
// empty and command defaults to 'install', which would overwrite the user's
// real opencode.json. import.meta.main is false when this module is imported,
// so main() only runs when the file is the actual CLI entry point.
if (import.meta.main) {
	main().catch((err) => {
		console.error('Fatal error:', err);
		process.exit(1);
	});
}

/**
 * Dispatch function for routing argv tokens to plugin command handlers.
 * Used by the "run" subcommand entry point.
 * Delegates to the unified COMMAND_REGISTRY via resolveCommand().
 */
export async function run(args: string[]): Promise<number> {
	const cwd = process.cwd();

	// Handle empty args
	if (!args || args.length === 0) {
		console.error(
			`Usage: bunx opencode-swarm run <command> [args]\nValid commands: ${VALID_COMMANDS.join(', ')}`,
		);
		return 1;
	}

	const resolved = resolveCommand(args);

	if (!resolved) {
		// Parity with the chat path (#1646 item 2 via #2493): top-3
		// did-you-mean suggestions instead of the full command dump.
		console.error(formatCommandNotFound(args));
		return 1;
	}

	// Deprecation warnings must reach CLI users too (#1646): stderr, before
	// the handler output, exactly the audience a sunset campaign needs.
	if (resolved.warning) {
		console.error(resolved.warning);
	}

	// Human-only / restricted commands are operator actions. The CLI is the
	// sanctioned human-terminal path, but agent Bash sessions are NOT TTYs —
	// refuse non-interactive invocation of mutating operator commands so a
	// shell-guardrail bypass (e.g. variable indirection) still meets a second
	// gate at the entry point (issue #2033 PR review, CC-2). Scripts that
	// genuinely need this path opt in with SWARM_ALLOW_HUMAN_ONLY_CLI=1.
	// A process that carries an agent mark is refused first, whatever the TTY
	// or the opt-in say: an agent can allocate a pty and set the variable.
	let policy = (resolved.entry as { toolPolicy?: string }).toolPolicy;
	if (!policy) {
		// resolveCommand dereferences pure (handler-less) aliases to their
		// canonical entry, whose toolPolicy the direct read above already
		// returns. This walk only matters for handler-BEARING aliases
		// (validateAliases permits handler + aliasOf; resolveRegistryEntry
		// does not dereference those) — it mirrors tool-policy.ts so the
		// dash form `run memory-import` can never bypass the gate.
		const aliasOf = (resolved.entry as { aliasOf?: string }).aliasOf;
		if (aliasOf) {
			const target = COMMAND_REGISTRY[
				aliasOf as keyof typeof COMMAND_REGISTRY
			] as { toolPolicy?: string } | undefined;
			policy = target?.toolPolicy;
		}
	}
	const operatorOnly = policy === 'human-only' || policy === 'restricted';
	if (operatorOnly && isAgentShell(process.env)) {
		console.error(
			`Refusing to run human-only command '${resolved.key}' from an agent shell. ` +
				'Run it yourself in a separate terminal, one that no agent started: ' +
				'a host that was started from an agent shell passes the agent mark on to every command it runs, your own `!` commands included.',
		);
		return 1;
	}
	if (
		operatorOnly &&
		!process.stdout.isTTY &&
		process.env[HUMAN_ONLY_OVERRIDE_ENV] !== '1'
	) {
		console.error(
			`Refusing to run human-only command '${resolved.key}' from a non-interactive shell. ` +
				'Run it yourself in a terminal, or set SWARM_ALLOW_HUMAN_ONLY_CLI=1 if this is an explicitly approved automation.',
		);
		return 1;
	}

	let result: string | { text: string; ok: false; exitCode?: number };
	try {
		result = await resolved.entry.handler({
			directory: cwd,
			args: resolved.remainingArgs,
			sessionID: '',
			agents: {},
			source: 'cli',
			packageRoot: PACKAGE_ROOT,
		});
	} catch (error) {
		// Handler exceptions previously escaped run() entirely as unhandled
		// rejections; map them to a normal CLI failure (#1646 via #2493).
		console.error(
			`Error executing command '${resolved.key}': ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return 1;
	}

	if (isCommandFailure(result)) {
		console.log(result.text);
		return result.exitCode ?? 1;
	}
	console.log(result);
	return 0;
}
