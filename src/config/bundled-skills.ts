import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { advisoryWarn } from '../services/warning-buffer.js';
import { canonicalRootKeyFresh } from '../utils/canonical-root.js';
import { log } from '../utils/logger.js';
import { withTimeout } from '../utils/timeout.js';
import {
	GENERATED_BUNDLED_SKILLS_ROOT,
	RETROSPECTIVE_EXTRACTOR_FILES,
	RETROSPECTIVE_SKILL,
} from './retrospective-assets.js';
export const BUNDLED_PROJECT_SKILLS = [
	'brainstorm',
	'specify',
	'clarify-spec',
	'swarm-resume',
	'clarify',
	'discover',
	'consult',
	'pre-phase-briefing',
	'council',
	'deep-dive',
	'deep-research',
	'codebase-review-swarm',
	'swarm-implement',
	'design-docs',
	'swarm-pr-review',
	'swarm',
	'swarm-pr-feedback',
	'swarm-pr-subscribe',
	'swarm-ci-monitor',
	'issue-ingest',
	'swarm-plan',
	'critic-gate',
	'execute',
	'phase-wrap',
	'loop',
	'writing-tests',
	'running-tests',
	'engineering-conventions',
	'commit-pr',
	// Phase 1 / swarm workflow skills
	'ci-failure-batching',
	'gate-attribution',
	'merge-queue-readiness',
	'skill-edit-validation',
	'worktree-retry-cleanup',
	'test-file-split',
	'fork-pr-operations',
	'parallel-work-check',
	'ci-fix-monitor',
	'issue-tracer',
	'orchestrating-subagents',
	'durable-session-state',
	RETROSPECTIVE_SKILL,
] as const;
export type BundledProjectSkill = (typeof BUNDLED_PROJECT_SKILLS)[number];
/**
 * Bundled skill slugs that were retired (renamed away) in shipped releases.
 * The sync removes their materialized directories from
 * `.swarm/bundled-skills/` in existing user projects so a rename never leaves
 * a stale protocol copy behind (issue #2379: `resume` → `swarm-resume`;
 * issue #2388 via #2493: `plan` → `swarm-plan`).
 * A slug must never appear both here and in BUNDLED_PROJECT_SKILLS (asserted
 * by tests/unit/skills/claude-slug-collision-guard.test.ts).
 */
export const RETIRED_BUNDLED_PROJECT_SKILLS = [
	// `resume` → `swarm-resume` (issue #2379): the bare slug shadowed Claude
	// Code's built-in /resume conversation-resume command.
	'resume',
	// `plan` → `swarm-plan` (issue #2388, delivered via #2493): the bare slug
	// shadowed both hosts' built-in /plan plan-mode command.
	'plan',
] as const;
/**
 * Project-private runtime location for plugin-owned skills. Repository-native
 * skill roots (`.opencode/skills`, `.claude/skills`, and `.agents/skills`) are
 * user-owned and must never be used as materialization destinations.
 */
export const BUNDLED_PROJECT_SKILL_ROOT = '.swarm/bundled-skills';
export function bundledProjectSkillFileReference(
	slug: BundledProjectSkill,
): string {
	return `file:${BUNDLED_PROJECT_SKILL_ROOT}/${slug}/SKILL.md`;
}
const MAX_SKILL_FILES = 64;
const MAX_SKILL_BYTES = 512_000;
const MAX_IN_FLIGHT_SYNCS = 64;
const inFlightSyncs = new Map<string, Promise<void>>();
function bundledSyncKey(projectDirectory: string): string {
	return `${canonicalRootKeyFresh(projectDirectory)}\u0000${BUNDLED_PROJECT_SKILL_ROOT}`;
}

// ---------------------------------------------------------------------------
// Materialization registry (#3364): a per-root completion handle so the
// first-turn gate can ORDER the architect's MODE self-load read after the
// deferred bundled-skill copy. Entries track materialization SUCCESS, not
// mere promise settlement (the sync is fail-open by design and resolves after
// copy failures — those settle 'failed'). Keyed on canonicalRootKeyFresh per
// the path-identity convention; bounded with delete-then-set recency; a
// pending entry is never evicted, and when every slot is pending a new
// registration is REFUSED (the caller learns via the return value and the
// root degrades to today's command-path backstop ordering).
// ---------------------------------------------------------------------------
export type BundledSkillsMaterializationOutcome =
	| 'scheduled'
	| 'in-flight'
	| 'materialized'
	| 'failed';
export type BundledSkillsMaterializationStatus =
	| 'ready'
	| 'failed'
	| 'timeout'
	| 'not-started';
interface MaterializationEntry {
	outcome: BundledSkillsMaterializationOutcome;
	promise: Promise<void>;
	settle: (outcome: 'materialized' | 'failed') => void;
}
const MAX_MATERIALIZATION_REGISTRY = 8;
const materializationRegistry = new Map<string, MaterializationEntry>();

function settleMaterializationEntry(
	entry: MaterializationEntry,
	outcome: 'materialized' | 'failed',
): void {
	if (entry.outcome === 'materialized' || entry.outcome === 'failed') return;
	entry.outcome = outcome;
	entry.settle(outcome === 'materialized' ? 'materialized' : 'failed');
}

function createMaterializationEntry(
	key: string,
	outcome: 'scheduled' | 'in-flight',
): MaterializationEntry | undefined {
	// Admission at cap with every slot pending (#3364 plan D1.6): refuse rather
	// than break the bound or evict a pending handle. Settled entries are
	// evicted oldest-first (delete-then-set keeps recency honest on re-run).
	if (materializationRegistry.size >= MAX_MATERIALIZATION_REGISTRY) {
		let evicted = false;
		for (const [k, v] of materializationRegistry) {
			if (v.outcome === 'materialized' || v.outcome === 'failed') {
				materializationRegistry.delete(k);
				evicted = true;
				break;
			}
		}
		if (!evicted) return undefined;
	}
	let settleFn: () => void = () => {};
	const promise = new Promise<void>((resolve) => {
		settleFn = () => resolve();
	});
	const entry: MaterializationEntry = {
		outcome,
		promise,
		settle: (o) => {
			settleFn();
			entry.outcome = o;
		},
	};
	materializationRegistry.delete(key);
	materializationRegistry.set(key, entry);
	return entry;
}

/**
 * Pre-register a deferred materialization handle for a project root BEFORE the
 * plugin's post-resolution task runs (#3364). Cost: one bounded SYNCHRONOUS
 * realpath (canonicalRootKeyFresh) plus one map write — no AWAITED I/O — so
 * it is safe to call during plugin init at task-enqueue time. The
 * post-resolution task's `syncBundledProjectSkillsIfMissingAsync` call adopts
 * the scheduled entry; only the actual sync completion settles it (the outer
 * await timeout never does).
 */
export function registerDeferredBundledSkillsSync(
	projectDirectory: string,
): 'registered' | 'registration-refused' {
	const key = canonicalRootKeyFresh(projectDirectory);
	const existing = materializationRegistry.get(key);
	if (existing) {
		if (existing.outcome === 'scheduled' || existing.outcome === 'in-flight') {
			return 'registered';
		}
		// Settled: re-register fresh (delete-then-set refreshes recency).
	}
	return createMaterializationEntry(key, 'scheduled')
		? 'registered'
		: 'registration-refused';
}

/**
 * Settle a still-SCHEDULED entry as failed (#3364): the post-resolution task's
 * error path calls this so an entry whose sync never adopted cannot remain
 * pending forever. No-op for adopted (in-flight/settled) entries — after
 * adoption only the sync promise itself settles the entry.
 */
export function failScheduledBundledSkillsSync(projectDirectory: string): void {
	const key = canonicalRootKeyFresh(projectDirectory);
	const entry = materializationRegistry.get(key);
	if (entry && entry.outcome === 'scheduled') {
		settleMaterializationEntry(entry, 'failed');
	}
}

/**
 * Await bundled-skill materialization for a project root, bounded (#3364).
 * - 'ready': the sync settled with materialization success.
 * - 'failed': the sync settled without success (copy failure or guard refusal).
 * - 'timeout': the bounded wait expired before settlement.
 * - 'not-started': no registration exists for the root (plugin never
 *   initialized it, or registration was refused at the all-pending cap).
 * Never throws. The deadline uses `withTimeout` semantics (ref'd timer,
 * finally cleanup) — never a detached unref'd race.
 */
export async function awaitBundledSkillsMaterialization(
	projectDirectory: string,
	timeoutMs: number,
): Promise<BundledSkillsMaterializationStatus> {
	const key = canonicalRootKeyFresh(projectDirectory);
	const entry = materializationRegistry.get(key);
	if (!entry) return 'not-started';
	try {
		await withTimeout(
			Promise.resolve(entry.promise),
			timeoutMs,
			new Error(
				`awaitBundledSkillsMaterialization exceeded ${timeoutMs}ms budget`,
			),
		);
	} catch {
		return 'timeout';
	}
	return entry.outcome === 'materialized' ? 'ready' : 'failed';
}
interface CopyState {
	files: number;
	bytes: number;
}
interface BundledSkillFile {
	relativePath: string;
}
function describeBundledSkillSyncFailure(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	return `[opencode-swarm] Could not install bundled project skills; continuing without sync: ${message}`;
}
// ---------------------------------------------------------------------------
// Async materialization for the plugin-init path. The plugin-init path must be
// bounded by `withTimeout` (AGENTS.md Invariant 1). `withTimeout` is
// `Promise.race`, so it can only bound work that actually yields — a synchronous
// copy loop wrapped in an async IIFE still runs to completion on one tick and is
// NOT bounded. This implementation uses `fs/promises` with real await points
// between files so the timeout is enforceable at file boundaries.
//
// Guarantees: update known private bundled copies in place, symlink refusal,
// MAX_SKILL_FILES/MAX_SKILL_BYTES bounds, and rollback-on-error. Any filesystem
// error leaves command execution fail-open.
// ---------------------------------------------------------------------------
async function isSymbolicLinkAsync(p: string): Promise<boolean> {
	try {
		return (await fsp.lstat(p)).isSymbolicLink();
	} catch {
		return false;
	}
}
async function ensureNotSymlinkedDirectoryAsync(p: string): Promise<boolean> {
	try {
		const stat = await fsp.lstat(p);
		return stat.isDirectory() && !stat.isSymbolicLink();
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'ENOENT';
	}
}
async function pathExistsAsync(p: string): Promise<boolean> {
	try {
		await fsp.access(p);
		return true;
	} catch {
		return false;
	}
}
async function collectBundledSkillFilesBoundedAsync(
	sourceDir: string,
	state: CopyState,
	relativeDir = '',
): Promise<BundledSkillFile[]> {
	const currentSource = path.join(sourceDir, relativeDir);
	const entries = await fsp.readdir(currentSource, { withFileTypes: true });
	entries.sort((a, b) => a.name.localeCompare(b.name));
	const files: BundledSkillFile[] = [];
	for (const entry of entries) {
		const relativeEntry = path.join(relativeDir, entry.name);
		const sourcePath = path.join(sourceDir, relativeEntry);
		if (entry.isSymbolicLink() || (await isSymbolicLinkAsync(sourcePath))) {
			throw new Error('refusing to copy symlinked bundled skill entry');
		}
		if (entry.isDirectory()) {
			files.push(
				...(await collectBundledSkillFilesBoundedAsync(
					sourceDir,
					state,
					relativeEntry,
				)),
			);
			continue;
		}
		if (!entry.isFile()) continue;
		const stat = await fsp.stat(sourcePath);
		const nextFiles = state.files + 1;
		const nextBytes = state.bytes + stat.size;
		if (nextFiles > MAX_SKILL_FILES || nextBytes > MAX_SKILL_BYTES) {
			throw new Error('bundled skill package exceeds copy bounds');
		}
		state.files = nextFiles;
		state.bytes = nextBytes;
		files.push({ relativePath: relativeEntry });
	}
	return files;
}
async function ensureContainedDirectoryAsync(
	rootDir: string,
	directory: string,
): Promise<void> {
	const safeRoot = path.resolve(rootDir);
	const safeDirectory = path.resolve(directory);
	const relative = path.relative(safeRoot, safeDirectory);
	if (relative.startsWith('..') || path.isAbsolute(relative)) {
		throw new Error('bundled skill destination escaped its private root');
	}
	try {
		const rootStat = await fsp.lstat(safeRoot);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			throw new Error('refusing to traverse unsafe bundled skill directory');
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
		await fsp.mkdir(safeRoot, { recursive: true });
		const rootStat = await fsp.lstat(safeRoot);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			throw new Error('refusing to traverse unsafe bundled skill directory');
		}
	}
	let current = safeRoot;
	for (const segment of relative.split(path.sep).filter(Boolean)) {
		current = path.join(current, segment);
		try {
			const stat = await fsp.lstat(current);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				throw new Error('refusing to traverse unsafe bundled skill directory');
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
			try {
				await fsp.mkdir(current);
			} catch (mkdirErr) {
				if ((mkdirErr as NodeJS.ErrnoException).code !== 'EEXIST') {
					throw mkdirErr;
				}
			}
			const stat = await fsp.lstat(current);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				throw new Error('refusing to traverse unsafe bundled skill directory');
			}
		}
	}
}
async function rollbackCopiedFilesAsync(
	copiedFiles: string[],
	destDir: string,
	overwrittenFiles: Array<{ path: string; contents: Buffer }> = [],
): Promise<void> {
	const safeDestDir = path.resolve(destDir);
	const dirs = new Set<string>();
	for (const copiedFile of copiedFiles) {
		const resolvedFile = path.resolve(copiedFile);
		const relative = path.relative(safeDestDir, resolvedFile);
		if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
		try {
			await fsp.rm(resolvedFile, { force: true });
		} catch {
			// Best effort cleanup only; the original copy error is more useful.
		}
		dirs.add(path.dirname(resolvedFile));
	}
	for (const overwritten of overwrittenFiles.reverse()) {
		const resolvedFile = path.resolve(overwritten.path);
		const relative = path.relative(safeDestDir, resolvedFile);
		if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
		try {
			await fsp.writeFile(resolvedFile, overwritten.contents);
		} catch {
			// Best effort restore only; the original copy error remains primary.
		}
	}
	for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
		const relative = path.relative(safeDestDir, path.resolve(dir));
		if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
		try {
			await fsp.rmdir(dir);
		} catch {
			// Directory may contain user files or previously installed skill files.
		}
	}
}
async function copyFileAtomicAsync(
	sourcePath: string,
	destPath: string,
): Promise<void> {
	const tempPath = path.join(
		path.dirname(destPath),
		`.${path.basename(destPath)}.tmp.${randomUUID()}`,
	);
	try {
		await fsp.copyFile(sourcePath, tempPath);
		await fsp.rename(tempPath, destPath);
	} catch (err) {
		try {
			await fsp.rm(tempPath, { force: true });
		} catch {
			// Best effort cleanup of a temp file from this copy attempt.
		}
		throw err;
	}
}
async function copyBundledDirectoryBoundedAsync(
	sourceDir: string,
	destDir: string,
	publishSkillLast = false,
): Promise<void> {
	const files = await collectBundledSkillFilesBoundedAsync(sourceDir, {
		files: 0,
		bytes: 0,
	});
	if (publishSkillLast) {
		// Readers discover the command through SKILL.md. On first install, make
		// the entry point visible only after its executable assets are present.
		files.sort(
			(a, b) =>
				Number(a.relativePath === 'SKILL.md') -
				Number(b.relativePath === 'SKILL.md'),
		);
	}
	const copiedFiles: string[] = [];
	const overwrittenFiles: Array<{ path: string; contents: Buffer }> = [];
	try {
		for (const file of files) {
			const sourcePath = path.join(sourceDir, file.relativePath);
			const destPath = path.join(destDir, file.relativePath);
			await ensureContainedDirectoryAsync(destDir, path.dirname(destPath));
			if (await pathExistsAsync(destPath)) {
				if (await isSymbolicLinkAsync(destPath)) {
					throw new Error('refusing to overwrite symlinked bundled skill file');
				}
				const [sourceContents, destContents] = await Promise.all([
					fsp.readFile(sourcePath),
					fsp.readFile(destPath),
				]);
				if (sourceContents.equals(destContents)) {
					continue;
				}
				overwrittenFiles.push({ path: destPath, contents: destContents });
				await copyFileAtomicAsync(sourcePath, destPath);
			} else {
				await copyFileAtomicAsync(sourcePath, destPath);
				copiedFiles.push(destPath);
			}
		}
	} catch (err) {
		await rollbackCopiedFilesAsync(copiedFiles, destDir, overwrittenFiles);
		throw err;
	}
}
/**
 * Best-effort removal of retired bundled-slug directories from a project's
 * private runtime root. Validates its own root (refuses a symlinked
 * `skillsDir` before any delete), is bounded (fixed retired list — no
 * directory scanning), contained (each target is verified to sit under
 * `skillsDir` before any delete), symlink-refusing, and fail-open per slug:
 * a removal failure (including Windows EPERM/EACCES, which `force: true`
 * does not swallow) logs and continues without failing the surrounding sync.
 *
 * #2493 review: a retired directory may hold user edits made to the bundled
 * copy before the slug was retired, so each target is first RENAMED aside to
 * `<slug>.retired-backup` (same-directory rename — cheap, bounded, atomic on
 * every supported platform) rather than deleted outright. Only when a backup
 * from a prior retirement already exists (or the rename fails) does the
 * recursive removal proceed — the first-preserved copy wins, and the
 * retirement still completes.
 */
async function removeRetiredBundledSkillDirsAsync(
	skillsDir: string,
): Promise<void> {
	if (!(await ensureNotSymlinkedDirectoryAsync(skillsDir))) return;
	const safeRoot = path.resolve(skillsDir);
	for (const slug of RETIRED_BUNDLED_PROJECT_SKILLS) {
		try {
			const target = path.resolve(safeRoot, slug);
			const relative = path.relative(safeRoot, target);
			if (relative.startsWith('..') || path.isAbsolute(relative)) {
				throw new Error('retired bundled skill path escaped its private root');
			}
			try {
				const stat = await fsp.lstat(target);
				// Skip symlinks (never delete or rename through a link) and
				// non-directories.
				if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
			} catch (err) {
				// ENOENT: nothing to clean up — the expected state for projects
				// that never materialized this slug.
				if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
				throw err;
			}
			const backupTarget = `${target}.retired-backup`;
			let backupExists = true;
			try {
				await fsp.lstat(backupTarget);
			} catch {
				backupExists = false;
			}
			if (!backupExists) {
				try {
					await fsp.rename(target, backupTarget);
					log('preserved retired bundled skill as .retired-backup', {
						slug,
					});
					continue;
				} catch (renameErr) {
					log(
						'could not preserve retired bundled skill (continuing to removal)',
						{
							slug,
							message:
								renameErr instanceof Error
									? renameErr.message
									: String(renameErr),
						},
					);
				}
			}
			await fsp.rm(target, { recursive: true, force: true });
			log('removed retired bundled skill', { slug });
		} catch (err) {
			log('could not remove retired bundled skill (continuing)', {
				slug,
				message: err instanceof Error ? err.message : String(err),
			});
		}
	}
}
async function performBundledProjectSkillSyncAsync(
	projectDirectory: string,
	packageRoot: string,
	quiet: boolean,
): Promise<{ materialized: boolean }> {
	// Tracks whether `skillsDir` passed its symlink/directory guards. The
	// retired-dir cleanup below must ONLY run on that validated path: running
	// it unconditionally (e.g. via a bare `finally`) would also fire on the
	// guard early-returns above, where `skillsDir` may be a symlink and a
	// recursive rm could follow it outside the project (PR #2387 review
	// finding F-003). Inside the validated region the cleanup must also run
	// when the copy loop throws, so a failed copy can never leave the stale
	// retired directory behind.
	let skillsDirValidated = false;
	try {
		const sourceRoot = path.join(packageRoot, '.opencode', 'skills');
		const swarmDir = path.join(projectDirectory, '.swarm');
		const skillsDir = path.join(projectDirectory, BUNDLED_PROJECT_SKILL_ROOT);
		if (!(await ensureNotSymlinkedDirectoryAsync(sourceRoot))) {
			throw new Error('refusing to copy symlinked bundled skill source root');
		}
		if (!(await ensureNotSymlinkedDirectoryAsync(swarmDir))) {
			return { materialized: false };
		}
		if (!(await ensureNotSymlinkedDirectoryAsync(skillsDir))) {
			return { materialized: false };
		}
		skillsDirValidated = true;
		for (const slug of BUNDLED_PROJECT_SKILLS) {
			const generated = slug === RETROSPECTIVE_SKILL;
			const slugRoot = generated
				? path.join(packageRoot, GENERATED_BUNDLED_SKILLS_ROOT)
				: sourceRoot;
			if (
				generated &&
				(!(await ensureNotSymlinkedDirectoryAsync(
					path.join(packageRoot, 'dist'),
				)) ||
					!(await ensureNotSymlinkedDirectoryAsync(slugRoot)))
			) {
				throw new Error(
					'refusing to copy symlinked generated skill source root',
				);
			}
			const sourceDir = path.join(slugRoot, slug);
			const sourceSkill = path.join(sourceDir, 'SKILL.md');
			const destDir = path.join(skillsDir, slug);
			if (!(await pathExistsAsync(sourceSkill))) {
				if (
					generated &&
					(await pathExistsAsync(path.join(packageRoot, 'dist', 'index.js')))
				) {
					throw new Error('missing packaged retrospective skill');
				}
				continue;
			}
			if (!(await ensureNotSymlinkedDirectoryAsync(sourceDir))) {
				throw new Error('refusing to copy symlinked bundled skill directory');
			}
			if (!(await ensureNotSymlinkedDirectoryAsync(destDir))) continue;
			if (generated) {
				const scriptsDir = path.join(sourceDir, 'scripts');
				if (!(await ensureNotSymlinkedDirectoryAsync(scriptsDir))) {
					throw new Error('invalid packaged retrospective scripts directory');
				}
				const assets = [
					sourceSkill,
					...RETROSPECTIVE_EXTRACTOR_FILES.map((name) =>
						path.join(scriptsDir, name),
					),
				];
				for (const asset of assets) {
					const stat = await fsp.lstat(asset).catch(() => undefined);
					if (!stat?.isFile()) {
						throw new Error(
							`missing or invalid packaged retrospective asset: ${path.basename(asset)}`,
						);
					}
				}
			}
			// Publish SKILL.md last for EVERY slug (not only the generated one): the
			// readiness gate treats a readable destination SKILL.md as "workflow
			// ready", so an interrupted copy must never leave SKILL.md visible
			// with its sibling assets still missing.
			await copyBundledDirectoryBoundedAsync(sourceDir, destDir, true);
			// Success is a routine, expected, non-advisory event (the sync is
			// best-effort by design). Emit ONLY through the debug-gated logger so
			// it never reaches raw stderr/stdout and corrupts the host TUI (issue
			// #1249 class). `quiet` is intentionally not consulted here: a success
			// narration is diagnostic noise under either quiet setting.
			log('synchronized bundled skill', {
				slug: bundledProjectSkillFileReference(slug),
			});
		}
		return { materialized: true };
	} catch (err) {
		// Non-fatal: plugin init and command registration must remain fail-open.
		// The failure IS operator-actionable (the backstop broke): under
		// quiet=true route it to advisoryWarn (buffered for /swarm diagnose +
		// debug-gated, no raw stderr). The quiet=false branch keeps the legacy
		// visible-warning for parity with other init advisories that still use
		// the two-way `!config.quiet` routing. PR2-5 of epic #1752 collapses
		// this to advisoryWarn once the broader surface is migrated.
		// Per AGENTS.md Invariant 10.
		const failureMsg = describeBundledSkillSyncFailure(err);
		if (quiet) {
			advisoryWarn(failureMsg);
		} else {
			// biome-ignore lint/suspicious/noConsole: Fallback user-facing warning when bundled skill sync fails non-quietly — cannot use advisoryWarn as it would duplicate the already-raised advisory
			console.warn(failureMsg);
		}
		return { materialized: false };
	} finally {
		// Retired slugs (renamed away in past releases) have no copy loop entry,
		// so remove their stale materialized directories separately — on the
		// success path AND after a caught copy failure. Gated on the validated
		// flag so the guard early-returns above never reach it. Fail-open per
		// slug inside the helper; a cleanup failure must never surface as a
		// sync failure.
		if (skillsDirValidated) {
			await removeRetiredBundledSkillDirsAsync(
				path.join(projectDirectory, BUNDLED_PROJECT_SKILL_ROOT),
			);
		}
	}
}
/**
 * Materialize built-in mode skills into the target project's private runtime
 * tree so architect MODE dispatch never collides with repository-owned skills
 * that happen to use the same slug.
 *
 * Async, bounded, and fail-open: register `withTimeout(...)` in the
 * wrapper-owned post-resolution task queue on the plugin-init path
 * (AGENTS.md Invariant 1). Runs at plugin init so the
 * architect's very first auto-entered mode (e.g. SPECIFY on a fresh project) can
 * load its SKILL.md without a manual `/swarm` command or session restart; the
 * command path calls it again as a backstop for pre-existing projects.
 *
 * This is intentionally fail-open: bundled slugs are refreshed from the package
 * source, and any filesystem error is swallowed here (the returned promise
 * never rejects on a copy failure). The sync itself therefore never blocks
 * plugin init or command registration; mode commands that need a specific
 * workflow verify the destination afterwards via
 * {@link ensureBundledWorkflowReady} and refuse (typed, actionable) when it
 * is not readable.
 */
export async function syncBundledProjectSkillsIfMissingAsync(
	projectDirectory: string,
	packageRoot: string,
	quiet = false,
): Promise<void> {
	const rootKey = canonicalRootKeyFresh(projectDirectory);
	const syncKey = bundledSyncKey(projectDirectory);
	const existing = inFlightSyncs.get(syncKey);
	if (existing) return existing;
	if (inFlightSyncs.size >= MAX_IN_FLIGHT_SYNCS) {
		log('skipping bundled skill sync because the in-flight limit was reached', {
			limit: MAX_IN_FLIGHT_SYNCS,
		});
		// The sync will not run: a pre-registered scheduled entry for this root
		// must not stay pending forever (#3364 — every path settles exactly once).
		failScheduledBundledSkillsSync(projectDirectory);
		return;
	}
	// Materialization-registry integration (#3364): adopt a pre-registered
	// 'scheduled' entry (created at post-resolution-task ENQUEUE time so the
	// handle exists before the first turn can ask), or create a fresh entry.
	// Only THIS promise's own completion settles the entry — the caller's
	// outer await timeout is a race and must never fail it.
	const scheduled = materializationRegistry.get(rootKey);
	const entry =
		scheduled?.outcome === 'scheduled'
			? scheduled
			: (createMaterializationEntry(rootKey, 'in-flight') ?? scheduled);
	if (entry && entry.outcome === 'scheduled') entry.outcome = 'in-flight';
	const syncPromise = performBundledProjectSkillSyncAsync(
		projectDirectory,
		packageRoot,
		quiet,
	)
		.then(
			(result) => {
				if (entry)
					settleMaterializationEntry(
						entry,
						result.materialized ? 'materialized' : 'failed',
					);
			},
			() => {
				if (entry) settleMaterializationEntry(entry, 'failed');
			},
		)
		.finally(() => {
			if (inFlightSyncs.get(syncKey) === syncPromise) {
				inFlightSyncs.delete(syncKey);
			}
		});
	inFlightSyncs.set(syncKey, syncPromise);
	return syncPromise;
}
// ---------------------------------------------------------------------------
// Per-slug mode-workflow readiness (ensure-bundled-workflows-ready).
//
// The #3364 materialization registry settles on SYNC SUCCESS, but the sync is
// missing-only and fail-open: an installation whose package cannot supply the
// static workflow assets (the Homebrew tap staged layout ships only
// dist/, package.json/, node_modules/ and server.js) settles
// 'materialized' after copying the single generated skill it CAN supply.
// A mode entry that trusts that settlement announces a workflow the architect
// cannot read. This API verifies the REQUESTED workflow against the files on
// disk, restores it with one bounded resync when the package can supply it,
// and reports a typed status otherwise. A settled registry entry is never
// trusted as readiness — the destination file is the truth.
//
// The sync stays fail-open (it never blocks plugin init or registration); the
// mode COMMAND path is what refuses when this check reports a non-ready
// status (see bundledWorkflowRefusalText and the registry gate).
// ---------------------------------------------------------------------------
type BundledWorkflowReadinessStatus =
	| 'ready'
	| 'restored'
	| 'source-missing'
	| 'restore-failed'
	| 'timeout'
	| 'sync-busy';

export type BundledWorkflowReadiness = {
	status: BundledWorkflowReadinessStatus;
	path: string;
};

/**
 * Default budget for the mode-entry readiness resync. Command path only
 * (post plugin-init), so this is NOT part of the ~400 ms init deadline —
 * it bounds an interactive turn, not plugin registration.
 */
const MODE_WORKFLOW_READINESS_BUDGET_MS = 5_000;

/**
 * DI seam (AGENTS.md invariant 7): tests replace the resync and the budget to
 * drive the timeout / unexpected-rejection branches deterministically.
 */
export const _internals: {
	sync: typeof syncBundledProjectSkillsIfMissingAsync;
	readinessBudgetMs: number;
} = {
	sync: syncBundledProjectSkillsIfMissingAsync,
	readinessBudgetMs: MODE_WORKFLOW_READINESS_BUDGET_MS,
};

/** Where the installed package keeps a slug's workflow source (SKILL.md). */
function bundledWorkflowSourceSkillPath(
	packageRoot: string,
	slug: string,
): string {
	const sourceRoot =
		slug === RETROSPECTIVE_SKILL
			? GENERATED_BUNDLED_SKILLS_ROOT
			: path.join('.opencode', 'skills');
	return path.join(packageRoot, sourceRoot, slug, 'SKILL.md');
}

/**
 * A destination workflow counts as readable ONLY when the SKILL.md path is a
 * regular file AND is readable — a directory or symlink at the file path
 * (corruption) or a mode-000 file is NOT ready.
 */
async function isReadableRegularFileAsync(p: string): Promise<boolean> {
	try {
		const stat = await fsp.lstat(p);
		if (!stat.isFile()) return false;
		await fsp.access(p, fsp.constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Verify that the requested bundled mode workflow is readable in the
 * project's private runtime tree, restoring it first when possible.
 *
 * - 'ready': the destination SKILL.md is a readable regular file. The sync
 *   publishes SKILL.md LAST for every slug, so its presence implies the
 *   slug's sibling assets were copied first.
 * - 'restored': the destination was missing/unreadable, the package carries
 *   the workflow source, and one bounded resync (the same missing-only,
 *   fail-open sync the command path already uses) made it readable.
 * - 'source-missing': the installed package does not carry the workflow
 *   source — no resync can help (the staged-layout gap). Callers must
 *   refuse the mode with an actionable message.
 * - 'restore-failed': the source is present but the resync could not make
 *   the destination readable (copy failure, malformed destination, or an
 *   unexpected resync rejection — the cause is reported via advisoryWarn).
 * - 'timeout': the bounded resync outlived the budget.
 * - 'sync-busy': the process-wide in-flight sync limit was reached, so the
 *   resync was skipped (nothing was attempted).
 *
 * Never throws: every filesystem error degrades to a typed status, and the
 * underlying sync is itself fail-open. Native skill roots are never touched
 * (the sync only writes under `.swarm/bundled-skills/`).
 */
export async function ensureBundledWorkflowReady(
	projectDirectory: string,
	packageRoot: string,
	slug: BundledProjectSkill,
	budgetMs: number = _internals.readinessBudgetMs,
): Promise<BundledWorkflowReadiness> {
	const destPath = path.join(
		projectDirectory,
		BUNDLED_PROJECT_SKILL_ROOT,
		slug,
		'SKILL.md',
	);
	if (await isReadableRegularFileAsync(destPath)) {
		return { status: 'ready', path: destPath };
	}
	if (
		!(await pathExistsAsync(bundledWorkflowSourceSkillPath(packageRoot, slug)))
	) {
		return { status: 'source-missing', path: destPath };
	}
	const timeoutError = new Error(
		`ensureBundledWorkflowReady exceeded ${budgetMs}ms budget for '${slug}'`,
	);
	try {
		// The sync early-returns (without running) when the in-flight limit is
		// reached and this root has no sync to adopt. It returns void either way,
		// so detect the skip up front; nothing awaits between this check and the
		// sync call below, so the check is exact.
		if (
			!inFlightSyncs.has(bundledSyncKey(projectDirectory)) &&
			inFlightSyncs.size >= MAX_IN_FLIGHT_SYNCS
		) {
			advisoryWarn(
				`bundled workflow '${slug}' readiness resync skipped: in-flight sync limit (${MAX_IN_FLIGHT_SYNCS}) reached`,
			);
			return { status: 'sync-busy', path: destPath };
		}
		await withTimeout(
			_internals.sync(projectDirectory, packageRoot, true),
			budgetMs,
			timeoutError,
		);
	} catch (err) {
		if (err === timeoutError) {
			advisoryWarn(timeoutError.message);
			return { status: 'timeout', path: destPath };
		}
		advisoryWarn(
			`bundled workflow '${slug}' readiness resync failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return { status: 'restore-failed', path: destPath };
	}
	if (await isReadableRegularFileAsync(destPath)) {
		return { status: 'restored', path: destPath };
	}
	return { status: 'restore-failed', path: destPath };
}

function bundledWorkflowRefusalParts(
	slug: BundledProjectSkill,
	readiness: BundledWorkflowReadiness,
): { reason: string; recovery: string; backgroundStep: string } | null {
	const dest = `${BUNDLED_PROJECT_SKILL_ROOT}/${slug}/SKILL.md`;
	switch (readiness.status) {
		case 'ready':
		case 'restored':
			return null;
		case 'source-missing':
			// The staged-layout gap: the install does not carry the static
			// workflow assets at all.
			return {
				reason:
					`Bundled workflow '${slug}' is unavailable in this installation: expected ${dest}, and the installed package does not carry its source tree. ` +
					`This usually means an incomplete install (for example a Homebrew tap layout that ships only dist/, package.json/, node_modules/ and server.js).`,
				recovery:
					'reinstall the complete package (npm or bun, or upgrade the tap formula) and retry the command.',
				backgroundStep:
					'reinstall the complete package (npm or bun, or upgrade the tap formula)',
			};
		case 'timeout':
			return {
				reason: `Bundled workflow '${slug}' could not be materialised within its readiness budget.`,
				recovery:
					'retry the command; if it persists, check the project directory for disk or permission problems.',
				backgroundStep:
					'this is usually transient; if it persists, check the project directory for disk or permission problems',
			};
		case 'sync-busy':
			return {
				reason: `Bundled workflow '${slug}' could not be restored to ${dest} because too many bundled-skill syncs are already in flight in this process.`,
				recovery: 'wait a moment and retry the command.',
				backgroundStep: 'this is transient; wait a moment',
			};
		case 'restore-failed':
			// The package carries the source but the copy could not make the
			// destination readable (copy failure, malformed destination).
			return {
				reason: `Bundled workflow '${slug}' could not be restored to ${dest} (the installed package carries its source, but the copy failed).`,
				recovery: `check that ${dest} is not corrupted (for example a directory or a symlink where the SKILL.md file belongs) or on a read-only location, then retry.`,
				backgroundStep: `check that ${dest} is not corrupted (for example a directory or a symlink where the SKILL.md file belongs) or on a read-only location`,
			};
	}
}

/**
 * Typed, actionable refusal text for a mode whose bundled workflow is not
 * ready, or `null` when the workflow IS ready ('ready' / 'restored'). The
 * single source of the refusal wording for the slash-command mode-entry
 * surfaces; the background PR_FEEDBACK emission uses
 * {@link bundledWorkflowBackgroundRefusalText} (no command was run there).
 */
export function bundledWorkflowRefusalText(
	slug: BundledProjectSkill,
	readiness: BundledWorkflowReadiness,
): string | null {
	const parts = bundledWorkflowRefusalParts(slug, readiness);
	return parts ? `${parts.reason} Recovery: ${parts.recovery}` : null;
}

/**
 * Refusal text for the background PR_FEEDBACK emission. No command was run on
 * this path and the event is not re-attempted, so say plainly that automatic
 * feedback was NOT started, why, and the exact manual recovery.
 */
export function bundledWorkflowBackgroundRefusalText(
	slug: BundledProjectSkill,
	readiness: BundledWorkflowReadiness,
	prUrl: string,
): string | null {
	const parts = bundledWorkflowRefusalParts(slug, readiness);
	if (!parts) return null;
	const safePrUrl = prUrl.replace(/["<>\r\n[\]\s`]/g, '');
	return (
		`Automatic PR feedback was not started for this event: ${parts.reason} ` +
		`This event will not be re-attempted automatically. ` +
		`Recovery: ${parts.backgroundStep}, then run \`/swarm pr-feedback ${safePrUrl}\`.`
	);
}
export const _test_exports = {
	collectBundledSkillFilesBoundedAsync,
	copyBundledDirectoryBoundedAsync,
	resetBundledProjectSkillSyncCache: () => {
		inFlightSyncs.clear();
		materializationRegistry.clear();
	},
	materializationOutcomeFor: (projectDirectory: string) =>
		materializationRegistry.get(canonicalRootKeyFresh(projectDirectory))
			?.outcome,
};
