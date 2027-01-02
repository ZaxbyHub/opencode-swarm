import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import {
	link,
	lstat,
	mkdir,
	open,
	readFile,
	realpath,
	rename,
	rm,
	stat,
} from 'node:fs/promises';
import * as path from 'node:path';
import { classifyDbWriteError } from '../db/db-errors.js';
import { loadDatabaseCtor } from '../db/sqlite-loader.js';
import { assertProjectRoot } from '../utils/project-boundary.js';
import { validateSwarmPath } from './utils.js';

export const RECEIPT_SCHEMA_VERSION = 2;
export const RECEIPT_CUTOVER_VERSION = 1;
const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 500;
// One elapsed deadline covers stale-owner inspection, bounded Linux zombie
// probes, and retry waits of an acquisition. Individual probes cannot multiply
// the lock budget. A release has its own budget of the same length.
const UNINITIALIZED_LOCK_STALE_MS = 30_000;
// #4388: a recovery may have judged a lock file that took longer than this to
// write, so its creator gives it up. It must stay well below the limit above.
const LOCK_CREATION_LIMIT_MS = UNINITIALIZED_LOCK_STALE_MS / 2;
const MAX_LEFTOVERS_PER_CALL = 16;
const RECOVERY_LEFTOVER_PATTERN =
	/^knowledge-receipts-v2\.lock\.[0-9a-f-]{36}\.recovering$/;
const PROC_STATE_READ_TIMEOUT_MS = 25;
const MAX_ABANDONED_LOCKS = 32;

/**
 * #4366: owner tokens of locks that this process no longer uses but could not
 * delete. Its pid stays alive, so without this record every later call would
 * wait for a holder that does not exist. A token names one lock only.
 */
const abandonedLockTokens = new Set<string>();

export interface ReceiptLedgerPaths {
	root: string;
	swarmDir: string;
	journal: string;
	snapshot: string;
	archive: string;
	quarantine: string;
	lockTarget: string;
	/** #4388: see `takeRecoveryRight`. Nothing deletes this file. */
	recoveryRight: string;
	legacyEvents: string;
	legacyBaseline: string;
	linkPointer: string;
}

/**
 * #3767 (census site class): typed codes for deterministic request rejections
 * emitted by the ledger's policy/validation layer. A request rejection is a
 * permanent outcome of the request itself — a conflicting immutable record, a
 * failed precondition, an invalid payload — so it must never ride the
 * retry-inviting `store_unavailable` store channel (AGENTS.md invariant 9).
 * `receipt_conflict` means recorded authority disagrees with the filing
 * (remedy: re-file with the recorded identity); `receipt_policy_rejected`
 * means the operation is disallowed as filed (retrying the identical request
 * fails forever).
 */
export type ReceiptRequestRejectionCode =
	| 'receipt_conflict'
	| 'receipt_policy_rejected';

/**
 * Error codes carried across the ledger lock boundary. The three base codes
 * are store conditions (infrastructure/correctness); the request-rejection
 * codes are deterministic request outcomes. Genuine I/O failures stay on
 * `store_unavailable` — only the policy/validation/conflict sites use the
 * rejection codes.
 */
export type ReceiptStoreErrorCode =
	| 'lock_timeout'
	| 'store_unavailable'
	| 'store_corrupt'
	| ReceiptRequestRejectionCode;

export class ReceiptStoreError extends Error {
	constructor(
		readonly code: ReceiptStoreErrorCode,
		message: string,
	) {
		super(message);
		this.name = 'ReceiptStoreError';
	}
}

export function resolveReceiptLedgerPaths(
	directory: string,
): ReceiptLedgerPaths {
	assertProjectRoot(directory, undefined, 'knowledge receipt state');
	let root: string;
	try {
		root = fs.realpathSync(directory);
	} catch {
		throw new ReceiptStoreError(
			'store_unavailable',
			'cannot canonicalize project root',
		);
	}
	return {
		root,
		swarmDir: path.join(root, '.swarm'),
		journal: validateSwarmPath(root, 'knowledge-receipts-v2.jsonl'),
		snapshot: validateSwarmPath(root, 'knowledge-receipts-v2.snapshot.json'),
		archive: validateSwarmPath(root, 'knowledge-receipts-v2-archive.jsonl'),
		quarantine: validateSwarmPath(
			root,
			'knowledge-receipts-v2-quarantine.json',
		),
		lockTarget: validateSwarmPath(root, 'knowledge-receipts-v2.lock'),
		// Not validated here: a link at this name must not fail a receipt call.
		// `takeRecoveryRight` refuses it.
		recoveryRight: path.join(
			root,
			'.swarm',
			'knowledge-receipts-v2.lock-recovery.db',
		),
		legacyEvents: validateSwarmPath(root, 'knowledge-events.jsonl'),
		legacyBaseline: validateSwarmPath(root, 'knowledge-counter-baseline.json'),
		linkPointer: validateSwarmPath(root, 'link.json'),
	};
}

function validateExistingRegularFile(filePath: string): void {
	if (!fs.existsSync(filePath)) return;
	const info = fs.lstatSync(filePath, { throwIfNoEntry: false });
	if (!info) return;
	if (info.isSymbolicLink() || !info.isFile()) {
		throw new ReceiptStoreError(
			'store_unavailable',
			`receipt artifact is not a regular file: ${path.basename(filePath)}`,
		);
	}
}

const ARCHIVE_FILE_PATTERN =
	/^knowledge-receipts-v2-archive(?:\.([2-9]|[1-9]\d+))?\.jsonl$/;

export function isReceiptArchiveFileName(name: string): boolean {
	return ARCHIVE_FILE_PATTERN.test(name);
}

/** Receipt archive file names present in a `.swarm` directory, in file order. */
export function listReceiptArchiveFileNames(swarmDir: string): string[] {
	let names: string[];
	try {
		names = fs.readdirSync(swarmDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
	return names
		.flatMap((name) => {
			const match = ARCHIVE_FILE_PATTERN.exec(name);
			return match ? [{ name, fileNumber: Number(match[1] ?? 1) }] : [];
		})
		.sort((left, right) => left.fileNumber - right.fileNumber)
		.map((item) => item.name);
}

async function preparePaths(paths: ReceiptLedgerPaths): Promise<void> {
	await mkdir(paths.swarmDir, { recursive: true });
	const swarmInfo = fs.lstatSync(paths.swarmDir);
	if (swarmInfo.isSymbolicLink() || !swarmInfo.isDirectory()) {
		throw new ReceiptStoreError(
			'store_unavailable',
			'.swarm is not a real project-local directory',
		);
	}
	if (
		fs.realpathSync(path.dirname(paths.journal)) !==
		fs.realpathSync(paths.swarmDir)
	) {
		throw new ReceiptStoreError(
			'store_unavailable',
			'receipt artifact parent escaped the project .swarm directory',
		);
	}
	for (const artifact of [
		paths.journal,
		paths.snapshot,
		paths.archive,
		...listReceiptArchiveFileNames(paths.swarmDir).map((name) =>
			path.join(paths.swarmDir, name),
		),
		paths.quarantine,
		paths.lockTarget,
	]) {
		validateExistingRegularFile(artifact);
	}
}

interface LockOwner {
	owner_token: string;
	pid: number;
	created_at_ms: number;
	root_identity: string;
}

interface FileIdentity {
	dev: number;
	ino: number;
}

function samePath(left: string, right: string): boolean {
	const normalize = (value: string) =>
		process.platform === 'win32'
			? path.resolve(value).toLowerCase()
			: path.resolve(value);
	return normalize(left) === normalize(right);
}

interface MutationParentDependencies {
	lstat: typeof lstat;
	realpath: typeof realpath;
}

async function validateMutationParent(
	filePath: string,
	dependencies: MutationParentDependencies = { lstat, realpath },
): Promise<string> {
	const parent = path.dirname(path.resolve(filePath));
	const info = await dependencies.lstat(parent);
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw new ReceiptStoreError(
			'store_unavailable',
			'receipt artifact parent is not a real directory',
		);
	}
	const canonical = await dependencies.realpath(parent);
	const canonicalInfo = await dependencies.lstat(canonical);
	if (
		canonicalInfo.isSymbolicLink() ||
		!canonicalInfo.isDirectory() ||
		(!samePath(canonical, parent) &&
			!sameIdentity(
				{ dev: info.dev, ino: info.ino },
				{ dev: canonicalInfo.dev, ino: canonicalInfo.ino },
			))
	) {
		throw new ReceiptStoreError(
			'store_unavailable',
			'receipt artifact parent identity changed before mutation',
		);
	}
	return canonical;
}

async function existingFileIdentity(
	filePath: string,
): Promise<FileIdentity | null> {
	try {
		const info = await lstat(filePath);
		if (info.isSymbolicLink() || !info.isFile()) {
			throw new ReceiptStoreError(
				'store_unavailable',
				`receipt artifact is not a regular file: ${path.basename(filePath)}`,
			);
		}
		return { dev: info.dev, ino: info.ino };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

function sameIdentity(
	left: FileIdentity | null,
	right: FileIdentity | null,
): boolean {
	return (
		left !== null &&
		right !== null &&
		left.dev === right.dev &&
		left.ino === right.ino
	);
}

async function syncParentDirectory(parent: string): Promise<void> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(parent, 'r');
		await handle.sync();
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// Windows does not support opening a directory as a FileHandle. The rename
		// is still atomic there; POSIX platforms must durably sync the directory.
		if (
			process.platform !== 'win32' ||
			(code !== 'EISDIR' && code !== 'EPERM' && code !== 'EACCES')
		) {
			throw error;
		}
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function writeAll(
	handle: Awaited<ReturnType<typeof open>>,
	content: string | Uint8Array,
): Promise<void> {
	// Bytes are not copied: a captured journal can have 128 MiB.
	const bytes =
		typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
	let offset = 0;
	while (offset < bytes.length) {
		const { bytesWritten } = await handle.write(
			bytes,
			offset,
			bytes.length - offset,
			null,
		);
		if (bytesWritten <= 0) throw new Error('receipt write made no progress');
		offset += bytesWritten;
	}
}

async function readLinuxProcStat(
	pid: number,
	signal: AbortSignal,
): Promise<string> {
	return await readFile(`/proc/${pid}/stat`, { encoding: 'utf8', signal });
}

async function isProcessAlive(pid: number): Promise<boolean> {
	try {
		_internals.killProcess(pid);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== 'ESRCH';
	}
	if (_internals.platform() !== 'linux') return true;

	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const procRead = _internals
			.readLinuxProcStat(pid, controller.signal)
			.catch(() => null);
		const timedOut = new Promise<null>((resolve) => {
			timer = setTimeout(() => {
				controller.abort();
				resolve(null);
			}, _internals.procStateReadTimeoutMs);
		});
		const statLine = await Promise.race([procRead, timedOut]);
		if (statLine === null) return true;
		// /proc/<pid>/stat is `pid (comm) state ...`; comm may contain spaces or
		// parentheses, so parse the state after the final closing parenthesis.
		const commandEnd = statLine.lastIndexOf(')');
		if (commandEnd < 0) return true;
		const state = statLine
			.slice(commandEnd + 1)
			.trimStart()
			.charAt(0);
		return state !== 'Z';
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * #4366: Windows can answer EPERM or EBUSY for a short time while another
 * process deletes or scans the file.
 */
function isTransientLockError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return (
		_internals.platform() === 'win32' && (code === 'EPERM' || code === 'EBUSY')
	);
}

async function waitForLockRetry(remainingMs: number): Promise<void> {
	await new Promise((resolve) =>
		setTimeout(resolve, Math.min(LOCK_RETRY_MS, remainingMs)),
	);
}

/**
 * Wait out a short error on a file that only this caller uses. Do not use it
 * where the operation relies on an earlier check of a shared path.
 */
async function retryTransientLockError<T>(
	operation: () => Promise<T>,
	deadline: number,
): Promise<T> {
	for (;;) {
		try {
			return await operation();
		} catch (error) {
			const remainingMs = deadline - performance.now();
			if (!isTransientLockError(error) || remainingMs <= 0) throw error;
			await waitForLockRetry(remainingMs);
		}
	}
}

function recordAbandonedLock(ownerToken: string): void {
	abandonedLockTokens.add(ownerToken);
	if (abandonedLockTokens.size > MAX_ABANDONED_LOCKS) {
		const oldest = abandonedLockTokens.values().next().value;
		if (oldest !== undefined) abandonedLockTokens.delete(oldest);
	}
}

/**
 * Delete a lock of this process. If it is not deleted, record its token so that
 * a later call can take it: the delete failed, or a recovery moved the lock
 * aside and may put it back. `created` also identifies a lock file whose
 * content was not fully written.
 */
async function releaseOwnLock(
	paths: ReceiptLedgerPaths,
	ownerToken: string,
	parent: string,
	created?: FileIdentity,
): Promise<void> {
	const lockPath = paths.lockTarget;
	let removed = false;
	try {
		await retryTransientLockError(async () => {
			const current = await readLockOwner(lockPath, paths.root);
			const own = current
				? current.owner_token === ownerToken
				: created !== undefined &&
					sameIdentity(await existingFileIdentity(lockPath), created);
			if (!own) return;
			// No `force`: a recovery can move the lock after the read above, and a
			// missing file must then count as not deleted.
			await _internals.rm(lockPath);
			removed = true;
		}, performance.now() + _internals.lockTimeoutMs);
	} finally {
		if (!removed) recordAbandonedLock(ownerToken);
	}
	if (removed) await syncParentDirectory(parent);
}

interface RecoveryRight {
	/** False: this runtime or file cannot give the right. */
	held: boolean;
	release: () => void;
}

/**
 * #4388: the right to move or delete a receipt lock that is not in use. It is
 * an open SQLite write transaction on a file that nobody deletes, so one call
 * of one process has it, and the system frees it when that process dies. Never
 * open this file in another way: on POSIX, closing it drops the right.
 *
 * Returns null when another call has the right. Without a SQLite driver, or
 * with a right file that cannot be used, nothing excludes another recovery:
 * the recovery then works as it did before #4388, so that a dead lock never
 * blocks the store for good. A file error can be short, so it counts as "not
 * now" in the first half of the budget. Released versions ignore the right.
 *
 * SQLite also answers "busy" when the drive does not support file locks. A read
 * shows the difference: the holder never commits, so others can read, but
 * without file locks a read is refused too.
 */
function takeRecoveryRight(
	paths: ReceiptLedgerPaths,
	deadline: number,
): RecoveryRight | null {
	const unavailable: RecoveryRight = { held: false, release: () => undefined };
	let Database: ReturnType<typeof loadDatabaseCtor>;
	try {
		Database = _internals.loadDatabaseCtor();
	} catch {
		return unavailable;
	}
	let db: InstanceType<typeof Database> | undefined;
	const release = () => {
		try {
			db?.run('ROLLBACK');
		} catch {
			// No transaction was open. The close below ends any other state.
		}
		try {
			db?.close();
		} catch {
			// The result of the recovery must not change here.
		}
	};
	try {
		// `preparePaths` does not check this file, because that would block every
		// receipt call.
		const info = fs.lstatSync(paths.recoveryRight, { throwIfNoEntry: false });
		if (info && !info.isFile()) throw new Error('not a regular file');
		db = new Database(paths.recoveryRight);
		db.run('PRAGMA busy_timeout = 0');
		// No journal file beside the right, also not after a crash.
		db.run('PRAGMA journal_mode = MEMORY');
		db.run('BEGIN IMMEDIATE');
		// A read-only file starts a read transaction, which excludes nobody. Only a
		// change shows that. It is always rolled back.
		db.run('PRAGMA user_version = 1');
		return { held: true, release };
	} catch (error) {
		const mayPass = performance.now() < deadline - _internals.lockTimeoutMs / 2;
		let hasHolder = false;
		if (!mayPass && classifyDbWriteError(error) === 'busy') {
			try {
				db?.run('SELECT count(*) FROM sqlite_schema');
				hasHolder = true;
			} catch {
				// No file locks here.
			}
		}
		release();
		return mayPass || hasHolder ? null : unavailable;
	}
}

/**
 * Remove a lock file whose creation failed or took too long. Another process
 * may be recovering it, so this needs the recovery right.
 */
async function removeFailedLock(
	paths: ReceiptLedgerPaths,
	ownerToken: string,
	parent: string,
	created: FileIdentity | undefined,
	inTime: () => boolean,
): Promise<void> {
	const deadline = performance.now() + _internals.lockTimeoutMs;
	for (;;) {
		const right = takeRecoveryRight(paths, deadline);
		if (right) {
			try {
				// After the limit another lock can have the same file identity.
				return await releaseOwnLock(
					paths,
					ownerToken,
					parent,
					inTime() ? created : undefined,
				);
			} finally {
				right.release();
			}
		}
		const remainingMs = deadline - performance.now();
		if (remainingMs <= 0) return recordAbandonedLock(ownerToken);
		await waitForLockRetry(remainingMs);
	}
}

async function readLockOwner(
	lockPath: string,
	expectedRoot?: string,
): Promise<LockOwner | null> {
	try {
		validateExistingRegularFile(lockPath);
		const parsed = JSON.parse(
			await _internals.readLockFile(lockPath),
		) as Partial<LockOwner>;
		if (
			typeof parsed.owner_token !== 'string' ||
			!parsed.owner_token ||
			!Number.isInteger(parsed.pid) ||
			(parsed.pid ?? 0) <= 0 ||
			!Number.isFinite(parsed.created_at_ms) ||
			typeof parsed.root_identity !== 'string' ||
			!parsed.root_identity ||
			(expectedRoot !== undefined &&
				!samePath(parsed.root_identity, expectedRoot))
		) {
			return null;
		}
		return parsed as LockOwner;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		if (error instanceof SyntaxError) return null;
		throw error;
	}
}

interface RecoverableLock {
	owner: LockOwner | null;
	abandoned: boolean;
	/** Equal in two inspections only when no one wrote or replaced the lock. */
	observed: string;
}

/** Returns null when there is no lock, or when it can still be in use. */
async function inspectRecoverableLock(
	paths: ReceiptLedgerPaths,
	claimedToken?: string,
): Promise<RecoverableLock | null> {
	// Read the owner before the age: an old age must never be paired with the
	// still empty lock file of a new holder.
	const owner = await readLockOwner(paths.lockTarget, paths.root);
	if (owner) {
		const token = owner.owner_token;
		const abandoned = token === claimedToken || abandonedLockTokens.has(token);
		if (!abandoned && (await _internals.isProcessAlive(owner.pid))) return null;
		return { owner, abandoned, observed: token };
	}
	try {
		const info = await _internals.stat(paths.lockTarget);
		if (Date.now() - info.mtimeMs < _internals.uninitializedLockStaleMs) {
			return null;
		}
		return {
			owner: null,
			abandoned: false,
			observed: `${info.dev}:${info.ino}:${info.mtimeMs}`,
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

/**
 * One recovery attempt. An error before the claim leaves this function, so that
 * the caller repeats the checks and the claim together: a claim that waits on
 * its own could move the lock of a new live holder.
 *
 * #4388: the first inspection only avoids the right for a lock in use. Another
 * process can recover the same lock after it, so the second one, under the
 * right, decides. An abandoned lock needs the right too: its creator can have
 * given it up while another process was about to move it.
 */
async function recoverLockIfSafe(
	paths: ReceiptLedgerPaths,
	deadline = performance.now() + _internals.lockTimeoutMs,
): Promise<void> {
	const parent = await validateMutationParent(paths.lockTarget);
	const seen = await inspectRecoverableLock(paths);
	if (!seen) return;
	const right = takeRecoveryRight(paths, deadline);
	if (!right) return;
	// Taking the token out keeps the other calls of this process away from an
	// abandoned lock, also when the right is not available.
	const token = seen.abandoned ? seen.owner?.owner_token : undefined;
	let recovered = false;
	try {
		if (token && !abandonedLockTokens.delete(token)) return;
		try {
			const lock = await inspectRecoverableLock(paths, token);
			recovered =
				lock?.observed === seen.observed &&
				(await claimAndRemoveLock(
					paths,
					parent,
					lock.owner,
					lock.abandoned,
					deadline,
				));
		} finally {
			if (token && !recovered) recordAbandonedLock(token);
		}
	} finally {
		right.release();
	}
}

/** Returns true when the inspected lock was claimed and deleted. */
async function claimAndRemoveLock(
	paths: ReceiptLedgerPaths,
	parent: string,
	owner: LockOwner | null,
	abandoned: boolean,
	deadline: number,
): Promise<boolean> {
	const lockPath = paths.lockTarget;
	// We only ever delete the claimed path, never lockPath, so a successor created
	// after the rename cannot be removed by this recovery. The check after the
	// rename stays, because released versions do not know the recovery right.
	const claimTarget = `${lockPath}.${randomUUID()}.recovering`;
	try {
		await _internals.rename(lockPath, claimTarget);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
	await _internals.afterRecoveryRename(paths, claimTarget);

	const claimedInfo = await retryTransientLockError(
		() => _internals.stat(claimTarget),
		deadline,
	);
	const claimedOwner = await retryTransientLockError(
		() => readLockOwner(claimTarget, paths.root),
		deadline,
	);
	const sameObservedOwner = owner
		? claimedOwner?.owner_token === owner.owner_token
		: claimedOwner === null;
	const stillRecoverable = owner
		? sameObservedOwner &&
			(abandoned || !(await _internals.isProcessAlive(owner.pid)))
		: sameObservedOwner &&
			Date.now() - claimedInfo.mtimeMs >= _internals.uninitializedLockStaleMs;
	if (stillRecoverable) {
		await retryTransientLockError(
			() => _internals.rm(claimTarget, { force: true }),
			deadline,
		);
		await syncParentDirectory(parent);
		return true;
	}

	const restored = await putBackLock(paths, claimTarget, deadline);
	if (restored) {
		await syncParentDirectory(parent);
		return false;
	}
	throw new ReceiptStoreError(
		'store_unavailable',
		'receipt recovery claim changed while a successor lock exists',
	);
}

/** Returns false when a successor lock exists. It is never replaced. */
async function putBackLock(
	paths: ReceiptLedgerPaths,
	claimTarget: string,
	deadline: number,
): Promise<boolean> {
	try {
		await retryTransientLockError(
			() => _internals.link(claimTarget, paths.lockTarget),
			deadline,
		);
	} catch (linkError) {
		if ((linkError as NodeJS.ErrnoException).code === 'EEXIST') return false;
		// No hard links here. A new file with the same content does not replace a
		// successor either. Its holder finds it by its token.
		const content = await _internals.readLockFile(claimTarget);
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await retryTransientLockError(
				() => _internals.openLock(paths.lockTarget),
				deadline,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
			throw error;
		}
		try {
			await writeAll(handle, content);
			await handle.sync();
		} finally {
			await handle.close();
		}
	}
	// The lock is back. `removeRecoveryLeftovers` finds a claim that stays.
	await retryTransientLockError(
		() => _internals.rm(claimTarget, { force: true }),
		deadline,
	).catch(() => undefined);
	return true;
}

/**
 * #4388: a process that dies during a recovery can leave its claimed file. The
 * caller holds the receipt lock. This cleanup runs only with the recovery right.
 * But a recovery of a released version, or of a process without a usable right,
 * can use its claimed file without the right: for those the age counts from the
 * rename (ctime). The file of a live owner stays, because it can be put back. A
 * failure here must not fail a receipt call: the next call tries again.
 */
async function removeRecoveryLeftovers(
	paths: ReceiptLedgerPaths,
): Promise<void> {
	const names = fs
		.readdirSync(paths.swarmDir)
		.filter((name) => RECOVERY_LEFTOVER_PATTERN.test(name));
	if (names.length === 0) return;
	const right = takeRecoveryRight(paths, performance.now());
	if (!right) return;
	let deleted = 0;
	try {
		for (const name of right.held ? names : []) {
			// Files that must stay do not count, or they could hide the others.
			if (deleted >= MAX_LEFTOVERS_PER_CALL) break;
			const leftover = path.join(paths.swarmDir, name);
			try {
				const info = await _internals.stat(leftover);
				const age = Date.now() - Math.max(info.mtimeMs, info.ctimeMs);
				if (age < _internals.uninitializedLockStaleMs) continue;
				const owner = await readLockOwner(leftover, paths.root);
				if (owner && (await _internals.isProcessAlive(owner.pid))) continue;
				await _internals.rm(leftover, { force: true });
				deleted += 1;
			} catch {
				// See above. The other files still get their turn.
			}
		}
	} finally {
		right.release();
	}
}

async function acquireReceiptLock(
	paths: ReceiptLedgerPaths,
): Promise<() => Promise<void>> {
	const lockPath = paths.lockTarget;
	// Use a monotonic clock for the elapsed contention budget. Receipt tests and
	// callers may freeze wall-clock time for deterministic lifecycle timestamps;
	// that must never disable the correctness-lock timeout.
	const deadline = performance.now() + _internals.lockTimeoutMs;
	let contended = false;
	for (;;) {
		// A new token for each attempt: the token of a lock that was given up can be
		// recorded as abandoned, and then every call of this process may remove it.
		const owner: LockOwner = {
			owner_token: randomUUID(),
			pid: process.pid,
			created_at_ms: Date.now(),
			root_identity: paths.root,
		};
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		let createdIn: string | undefined;
		let created: FileIdentity | undefined;
		let attemptFailure: unknown;
		const startedAt = Date.now();
		const started = performance.now();
		// Both clocks: a sleeping computer can stop one, a clock change the other.
		const inTime = () =>
			Math.max(Date.now() - startedAt, performance.now() - started) <=
			_internals.lockCreationLimitMs;
		try {
			const parent = await validateMutationParent(lockPath);
			handle = await _internals.openLock(lockPath);
			createdIn = parent;
			// The identity only helps to clean up a partial write. Without it, go on:
			// a complete record is also found by its token.
			const opened = await handle.stat().catch(() => undefined);
			if (opened) created = { dev: opened.dev, ino: opened.ino };
			await writeAll(handle, `${JSON.stringify(owner)}\n`);
			await handle.sync();
			const info = await handle.stat();
			if (!info.isFile()) throw new Error('receipt lock is not a regular file');
			await handle.close();
			handle = undefined;
			// #4388: a recovery takes an unreadable lock only when it is 30 seconds
			// old. In time, and with a steady clock, none can have chosen this file,
			// and now it names a live owner. Otherwise it may be moved at any moment.
			if (
				inTime() &&
				sameIdentity(await existingFileIdentity(lockPath), info)
			) {
				await syncParentDirectory(parent);
				return () => releaseOwnLock(paths, owner.owner_token, parent);
			}
			contended = true;
			await removeFailedLock(
				paths,
				owner.owner_token,
				parent,
				created,
				inTime,
			).catch(() => undefined);
		} catch (error) {
			await handle?.close().catch(() => undefined);
			if (createdIn !== undefined) {
				await removeFailedLock(
					paths,
					owner.owner_token,
					createdIn,
					created,
					inTime,
				).catch(() => undefined);
				throw error;
			}
			try {
				if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
				await _internals.recoverLockIfSafe(paths, deadline);
				// Keep an earlier sighting: the holder can release just before this
				// check. A recovered lock is gone and does not count.
				contended ||= fs.existsSync(lockPath);
			} catch (attemptError) {
				if (!isTransientLockError(attemptError)) throw attemptError;
				attemptFailure = attemptError;
			}
		}
		const remainingMs = deadline - performance.now();
		// A lasting error keeps its own text. A short one at the end of a wait
		// for a live holder is still contention.
		if (remainingMs <= 0 && attemptFailure && !contended) {
			throw attemptFailure;
		}
		if (remainingMs <= 0) break;
		await waitForLockRetry(remainingMs);
	}
	throw new ReceiptStoreError(
		'lock_timeout',
		'receipt correctness lock unavailable before bounded timeout',
	);
}

export async function withReceiptLedgerLock<T>(
	directory: string,
	action: (paths: ReceiptLedgerPaths) => Promise<T>,
): Promise<T> {
	const paths = resolveReceiptLedgerPaths(directory);
	try {
		await preparePaths(paths);
		const release = await acquireReceiptLock(paths);
		try {
			// Revalidate after lock acquisition to close the validation/mutation gap.
			resolveReceiptLedgerPaths(paths.root);
			await preparePaths(paths);
			await removeRecoveryLeftovers(paths).catch(() => undefined);
			return await action(paths);
		} finally {
			await release().catch(() => undefined);
		}
	} catch (error) {
		if (error instanceof ReceiptStoreError) throw error;
		throw new ReceiptStoreError(
			'store_unavailable',
			error instanceof Error ? error.message : String(error),
		);
	}
}

export function receiptRecordHash(value: unknown): string {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function readUtf8IfPresent(
	filePath: string,
	maxBytes = 32 * 1024 * 1024,
): Promise<string | null> {
	const bytes = await readBytesIfPresent(filePath, maxBytes);
	return bytes === null ? null : bytes.toString('utf8');
}

/** Read an authoritative receipt artifact without lossy text decoding. */
export async function readBytesIfPresent(
	filePath: string,
	maxBytes = 32 * 1024 * 1024,
): Promise<Buffer | null> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		validateExistingRegularFile(filePath);
		const before = await stat(filePath);
		if (before.size > maxBytes) {
			throw new ReceiptStoreError(
				'store_corrupt',
				`receipt artifact exceeds ${maxBytes} bytes: ${path.basename(filePath)}`,
			);
		}
		handle = await open(filePath, 'r');
		const opened = await handle.stat();
		if (
			!opened.isFile() ||
			opened.dev !== before.dev ||
			opened.ino !== before.ino ||
			opened.size !== before.size
		) {
			throw new ReceiptStoreError(
				'store_unavailable',
				`receipt artifact changed while opening: ${path.basename(filePath)}`,
			);
		}
		const bytes = await handle.readFile();
		const after = await handle.stat();
		if (
			after.dev !== opened.dev ||
			after.ino !== opened.ino ||
			after.size !== opened.size ||
			after.mtimeMs !== opened.mtimeMs ||
			after.ctimeMs !== opened.ctimeMs
		) {
			throw new ReceiptStoreError(
				'store_unavailable',
				`receipt artifact changed while reading: ${path.basename(filePath)}`,
			);
		}
		if (bytes.byteLength > maxBytes) {
			throw new ReceiptStoreError(
				'store_corrupt',
				`receipt artifact exceeds ${maxBytes} bytes: ${path.basename(filePath)}`,
			);
		}
		return bytes;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

export async function appendFsynced(
	filePath: string,
	line: string,
): Promise<void> {
	const parent = await validateMutationParent(filePath);
	const before = await existingFileIdentity(filePath);
	const handle = await open(filePath, 'a');
	try {
		const opened = await handle.stat();
		if (!opened.isFile())
			throw new Error('receipt journal is not a regular file');
		if (before && (opened.dev !== before.dev || opened.ino !== before.ino)) {
			throw new ReceiptStoreError(
				'store_unavailable',
				'receipt journal identity changed before append',
			);
		}
		await writeAll(handle, line);
		await handle.sync();
		const after = await existingFileIdentity(filePath);
		if (
			!after ||
			after.dev !== opened.dev ||
			after.ino !== opened.ino ||
			!samePath(await realpath(path.dirname(filePath)), parent)
		) {
			throw new ReceiptStoreError(
				'store_unavailable',
				'receipt journal identity changed during append',
			);
		}
	} finally {
		await handle.close();
	}
	if (!before) await syncParentDirectory(parent);
}

async function renameWithRetry(
	tempPath: string,
	targetPath: string,
): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 6; attempt++) {
		try {
			await rename(tempPath, targetPath);
			return;
		} catch (error) {
			lastError = error;
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EEXIST')
				throw error;
			await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
		}
	}
	throw lastError;
}

export async function atomicWriteFsynced(
	targetPath: string,
	content: string | Uint8Array,
): Promise<void> {
	const parent = await validateMutationParent(targetPath);
	await existingFileIdentity(targetPath);
	const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
	const handle = await open(tempPath, 'wx');
	let tempIdentity: FileIdentity | undefined;
	let complete = false;
	try {
		await writeAll(handle, content);
		await handle.sync();
		const info = await handle.stat();
		if (!info.isFile()) throw new Error('receipt temp is not a regular file');
		tempIdentity = { dev: info.dev, ino: info.ino };
	} finally {
		try {
			await handle.close();
			complete = tempIdentity !== undefined;
		} finally {
			// A full disk must not also keep the partial file.
			if (!complete) {
				await rm(tempPath, { force: true }).catch(() => undefined);
			}
		}
	}
	try {
		const onDiskTemp = await existingFileIdentity(tempPath);
		if (!sameIdentity(onDiskTemp, tempIdentity!)) {
			throw new ReceiptStoreError(
				'store_unavailable',
				'receipt temp identity changed before rename',
			);
		}
		if (!samePath(await realpath(path.dirname(targetPath)), parent)) {
			throw new ReceiptStoreError(
				'store_unavailable',
				'receipt artifact parent identity changed before rename',
			);
		}
		await existingFileIdentity(targetPath);
		await renameWithRetry(tempPath, targetPath);
		const targetIdentity = await existingFileIdentity(targetPath);
		if (!sameIdentity(targetIdentity, tempIdentity!)) {
			throw new ReceiptStoreError(
				'store_unavailable',
				'receipt target identity changed during rename',
			);
		}
		if (!samePath(await realpath(path.dirname(targetPath)), parent)) {
			throw new ReceiptStoreError(
				'store_unavailable',
				'receipt artifact parent identity changed after rename',
			);
		}
		await syncParentDirectory(parent);
	} finally {
		await rm(tempPath, { force: true }).catch(() => undefined);
	}
}

export async function fileMtimeMs(filePath: string): Promise<number | null> {
	try {
		return (await stat(filePath)).mtimeMs;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

export const _internals = {
	platform: (): NodeJS.Platform => process.platform,
	killProcess: (pid: number): void => {
		process.kill(pid, 0);
	},
	readLinuxProcStat,
	procStateReadTimeoutMs: PROC_STATE_READ_TIMEOUT_MS,
	lockTimeoutMs: LOCK_TIMEOUT_MS,
	uninitializedLockStaleMs: UNINITIALIZED_LOCK_STALE_MS,
	lockCreationLimitMs: LOCK_CREATION_LIMIT_MS,
	loadDatabaseCtor,
	isProcessAlive,
	openLock: (lockPath: string) => open(lockPath, 'wx'),
	readLockFile: (lockPath: string) => readFile(lockPath, 'utf8'),
	stat: (filePath: string) => stat(filePath),
	link,
	rename,
	rm,
	afterRecoveryRename: async (
		_paths: ReceiptLedgerPaths,
		_claimedPath: string,
	): Promise<void> => {},
	recoverLockIfSafe,
	validateMutationParent,
};
