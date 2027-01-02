import type { Database } from 'bun:sqlite';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadDatabaseCtor } from '../db/sqlite-loader.js';
import { resolveHiveDataDir } from '../knowledge/hive-paths.js';

const HEAD_VERSION = 1 as const;
const KEY_NAME = 'stage-b-evidence-auth.key';
const HEAD_DIR = 'stage-b-evidence-heads';
const COMMIT_LOG_DIR = 'stage-b-evidence-commit-log';

// #4240: the commit log is per-binding (one file per head id), mirroring the
// per-binding head files and the per-binding write lock. A single shared log
// would let one binding's rollback rewrite drop another binding's concurrent
// append, and would accumulate state across unrelated writers.
function commitLogPath(id: string): string {
	return path.join(realHiveDir(), COMMIT_LOG_DIR, `${id}.jsonl`);
}
const ABSENT = 'opencode-swarm/authenticated-file/absent/v1';

export interface AuthenticatedFileBinding {
	projectRoot: string;
	taskId: string;
	phase: string;
	recordFamily: string;
	relativePath: string;
}

interface AuthenticatedHead {
	version: typeof HEAD_VERSION;
	counter: number;
	binding: AuthenticatedFileBinding;
	transactionToken: string;
	mac: string;
}

// Heads are trusted only when an exact serialized commit was writer-registered
// in the durable log or in this process. Same-user plugin-internals access can
// still invoke the trusted writer; the hive key alone cannot register a commit.
const committedHeads = new Map<string, { token: string; serialized: string }>();
const pendingHeadTokens = new Map<string, string>();
const liveWriteTokens = new Set<string>();
const MAX_LIVE_HEADS = 10_000;

function rememberCommittedHead(
	id: string,
	token: string,
	serialized: string,
): void {
	committedHeads.delete(id);
	committedHeads.set(id, { token, serialized });
	liveWriteTokens.add(token);
	while (committedHeads.size > MAX_LIVE_HEADS) {
		const oldest = committedHeads.keys().next().value;
		if (oldest === undefined) break;
		committedHeads.delete(oldest);
	}
}

export interface AuthenticatedFileBytes {
	path: string;
	bytes: Buffer | null;
}

function canonicalBinding(
	binding: AuthenticatedFileBinding,
): AuthenticatedFileBinding {
	const projectRoot = fs.realpathSync(binding.projectRoot);
	const relativePath = binding.relativePath
		.replaceAll('\\', '/')
		.replace(/^\/+/, '');
	if (
		!relativePath ||
		relativePath
			.split('/')
			.some((part) => !part || part === '.' || part === '..')
	) {
		throw new Error(
			'AUTHENTICATED_FILE_BINDING_INVALID: relative path is not canonical',
		);
	}
	return { ...binding, projectRoot, relativePath };
}

function bindingId(binding: AuthenticatedFileBinding): string {
	return createHmac('sha256', 'opencode-swarm/authenticated-file/head-id/v1')
		.update(JSON.stringify(binding))
		.digest('hex');
}

/**
 * #4240 R6: canonicalize the hive app-data root. The hive dir can be reached
 * through a symlink/junction whose target lies inside the project, which a
 * lexical `path.resolve` would miss. Resolve the deepest existing ancestor and
 * re-append any not-yet-created tail so the containment check compares real
 * paths. The returned root may not exist on disk yet.
 */
function realHiveDir(): string {
	const target = path.resolve(resolveHiveDataDir());
	let current = target;
	const missing: string[] = [];
	for (;;) {
		try {
			const real = fs.realpathSync(current);
			return missing.length === 0
				? real
				: path.join(real, ...missing.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			const parent = path.dirname(current);
			if (parent === current) return target;
			missing.push(path.basename(current));
			current = parent;
		}
	}
}

function keyPath(projectRoot: string): string {
	const hive = realHiveDir();
	const relative = path.relative(path.resolve(projectRoot), hive);
	if (
		relative === '' ||
		(!path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`))
	) {
		throw new Error(
			'AUTHENTICATED_FILE_KEY_UNSAFE_PATH: key is inside project root',
		);
	}
	return path.join(hive, KEY_NAME);
}

function loadKey(projectRoot: string, create: boolean): Buffer | null {
	const file = keyPath(projectRoot);
	try {
		const stat = fs.lstatSync(file);
		if (stat.isSymbolicLink() || !stat.isFile())
			throw new Error('AUTHENTICATED_FILE_KEY_INVALID');
		const value = fs.readFileSync(file, 'utf8').trim();
		if (!/^[a-f0-9]{64}$/.test(value))
			throw new Error('AUTHENTICATED_FILE_KEY_INVALID');
		return Buffer.from(value, 'hex');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
			throw error;
		}
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const key = randomBytes(32);
	try {
		fs.writeFileSync(file, key.toString('hex'), { flag: 'wx', mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		return loadKey(projectRoot, false);
	}
	return key;
}

function headPath(binding: AuthenticatedFileBinding): string {
	return path.join(realHiveDir(), HEAD_DIR, `${bindingId(binding)}.json`);
}

// #4240 R5: per-binding write lock. The verify-then-publish-then-commit-head
// protocol in writeAuthenticatedFiles{,Sync} must not interleave with another
// writer to the same binding, or two writers read the same head counter and
// commit overlapping heads (lost update). The lock is a per-binding SQLite
// database under the hive app-data dir (outside the project); each writer holds
// a `BEGIN IMMEDIATE` write transaction for the duration of its body, so the
// lock is genuinely atomic — there is no check-then-act window for a stale
// observer to slip through — and the OS releases it when the holder's process
// exits, so a crashed writer's lock is auto-released with no racy recovery
// protocol. The lock database is never renamed, unlinked, or recreated as
// recovery, and carries no schema or evidence data.
const LOCK_DIR = 'stage-b-evidence-locks';
const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 60_000;

function lockDbPath(id: string): string {
	return path.join(realHiveDir(), LOCK_DIR, `${id}.lockdb`);
}

/**
 * #4240 R49: true when a SQLite error means another writer holds the write
 * transaction (retryable contention) rather than a storage failure (fail
 * closed). Both drivers surface SQLITE_BUSY as a message; node:sqlite may also
 * carry a code. Match both.
 */
function isLockBusy(error: unknown): boolean {
	const code = (error as { code?: unknown })?.code;
	if (typeof code === 'string' && /busy|locked/i.test(code)) return true;
	const message = (error as { message?: unknown })?.message;
	return typeof message === 'string' && /locked|busy/i.test(message);
}

/**
 * #4240 R49: acquire the binding lock by opening a dedicated connection to the
 * per-binding lock database and taking a `BEGIN IMMEDIATE` write transaction,
 * which is atomic against every other writer on the same database file. Returns
 * the open transaction holder, or null when the lock is contended (a busy write
 * transaction — retryable). Any other error fails closed.
 */
function tryAcquireBindingLock(id: string): Database | null {
	const file = lockDbPath(id);
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
	} catch {
		/* best effort — the open below re-creates the dir if needed */
	}
	const db = new (loadDatabaseCtor())(file);
	try {
		db.run('BEGIN IMMEDIATE');
	} catch (error) {
		try {
			db.close();
		} catch {
			/* best effort */
		}
		if (isLockBusy(error)) return null;
		throw error;
	}
	return db;
}

/**
 * #4240 R49: release the binding lock by rolling back the (data-less) write
 * transaction and closing the connection. The rollback releases the write lock;
 * close releases the file handle. Both are best-effort — the OS releases the
 * lock when the process exits, so a failed close never leaks the lock.
 */
function releaseBindingLock(db: Database): void {
	try {
		db.run('ROLLBACK');
	} catch {
		/* best effort — the transaction may already be gone */
	}
	try {
		db.close();
	} catch {
		/* best effort */
	}
}

async function withBindingLock<T>(
	id: string,
	fn: () => Promise<T>,
): Promise<T> {
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		const db = tryAcquireBindingLock(id);
		if (db) {
			try {
				return await fn();
			} finally {
				releaseBindingLock(db);
			}
		}
		if (Date.now() >= deadline)
			throw new Error(
				'AUTHENTICATED_FILE_LOCK_TIMEOUT: another writer holds this record',
			);
		// #4240 R12: bounded blocking wait. Yield the event loop between 25 ms
		// slices so the async holder can resume and release.
		await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
	}
}

function withBindingLockSync<T>(id: string, fn: () => T): T {
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		const db = tryAcquireBindingLock(id);
		if (db) {
			try {
				return fn();
			} finally {
				releaseBindingLock(db);
			}
		}
		if (Date.now() >= deadline)
			throw new Error(
				'AUTHENTICATED_FILE_LOCK_TIMEOUT: another writer holds this record',
			);
		// #4240 R12: bounded blocking wait. A same-process async holder is alive,
		// so this waiter never steals its lock; it yields between 25 ms slices so
		// the async holder can resume and release.
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
	}
}

function payloadMac(
	key: Buffer,
	binding: AuthenticatedFileBinding,
	counter: number,
	transactionToken: string,
	members: AuthenticatedFileBytes[],
): string {
	const entries = members.map(({ path: relativePath, bytes }) => ({
		path: relativePath,
		bytes: bytes === null ? ABSENT : bytes.toString('base64'),
	}));
	return createHmac('sha256', key)
		.update(
			JSON.stringify({
				version: HEAD_VERSION,
				binding,
				counter,
				transactionToken,
				entries,
			}),
		)
		.digest('hex');
}

function appendCommitLog(entry: {
	id: string;
	kind: 'commit' | 'pending' | 'pending-consumed';
	serialized?: string;
	token?: string;
}): void {
	const file = commitLogPath(entry.id);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

// Roll back a commit-log entry whose head installation (rename) failed, so a
// dangling commit does not make the previously installed head look superseded.
// The commit entry carries the head serialization (not a bare token), so match
// on id + kind + serialized.
function rollbackCommitLog(id: string, serialized: string): void {
	const file = commitLogPath(id);
	let lines: string[];
	try {
		lines = fs.readFileSync(file, 'utf8').split('\n');
	} catch {
		return;
	}
	const kept = lines.filter((line) => {
		if (!line) return true;
		try {
			const entry = JSON.parse(line) as {
				id?: string;
				kind?: string;
				serialized?: string;
			};
			return !(
				entry.id === id &&
				entry.kind === 'commit' &&
				entry.serialized === serialized
			);
		} catch {
			return true;
		}
	});
	fs.writeFileSync(file, kept.join('\n'), { mode: 0o600 });
}

function registerPendingHead(
	id: string,
	token: string,
	serialized: string,
): void {
	appendCommitLog({ id, kind: 'pending', token, serialized });
	pendingHeadTokens.set(id, token);
}

function hasRegisteredPendingHead(
	id: string,
	token: string,
	serialized: string,
): boolean {
	if (pendingHeadTokens.get(id) === token) return true;
	try {
		let pending = false;
		for (const line of fs.readFileSync(commitLogPath(id), 'utf8').split('\n')) {
			if (!line) continue;
			const entry = JSON.parse(line) as {
				id?: string;
				kind?: string;
				token?: string;
				serialized?: string;
			};
			if (entry.id === id && entry.token === token) {
				if (entry.kind === 'pending') pending = entry.serialized === serialized;
				if (entry.kind === 'pending-consumed') pending = false;
			}
		}
		return pending;
	} catch {
		return false;
	}
}

function consumePendingHead(id: string, token: string): void {
	appendCommitLog({ id, kind: 'pending-consumed', token });
	if (pendingHeadTokens.get(id) === token) pendingHeadTokens.delete(id);
}

function latestRegisteredCommit(id: string): string | null {
	try {
		let latest: string | null = null;
		for (const line of fs.readFileSync(commitLogPath(id), 'utf8').split('\n')) {
			if (!line) continue;
			try {
				const entry = JSON.parse(line) as {
					id?: string;
					kind?: string;
					serialized?: string;
				};
				if (
					entry.id === id &&
					(entry.kind === 'commit' || entry.kind === undefined)
				)
					latest = entry.serialized ?? null;
			} catch {
				return null;
			}
		}
		return latest;
	} catch {
		return null;
	}
}

function hasRegisteredCommit(id: string, serialized: string): boolean {
	return latestRegisteredCommit(id) === serialized;
}

function readHead(binding: AuthenticatedFileBinding): AuthenticatedHead | null {
	const file = headPath(binding);
	try {
		const stat = fs.lstatSync(file);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 16 * 1024)
			throw new Error('AUTHENTICATED_FILE_HEAD_INVALID');
		const value = JSON.parse(
			fs.readFileSync(file, 'utf8'),
		) as AuthenticatedHead;
		if (
			value.version !== HEAD_VERSION ||
			!Number.isSafeInteger(value.counter) ||
			value.counter < 1 ||
			JSON.stringify(value.binding) !== JSON.stringify(binding) ||
			!/^[a-f0-9]{64}$/.test(value.mac) ||
			typeof value.transactionToken !== 'string' ||
			!/^[a-f0-9]{64}$/.test(value.transactionToken)
		) {
			throw new Error('AUTHENTICATED_FILE_HEAD_INVALID');
		}
		const serialized = JSON.stringify(value);
		const id = bindingId(binding);
		let live = committedHeads.get(id);
		const isLatestCommit = hasRegisteredCommit(id, serialized);
		if (isLatestCommit && (!live || live.serialized !== serialized)) {
			live = { token: value.transactionToken, serialized };
			rememberCommittedHead(id, value.transactionToken, serialized);
		}
		// A head is trusted when it is the latest writer-registered commit OR it is
		// the live in-process committed head. The in-process registry is authoritative
		// for the current process, so a head it holds stays trusted even if its log
		// entry is later removed; after eviction (registry empty) only the latest
		// commit qualifies, which keeps an older logged head from regaining authority.
		const liveTrusted =
			live !== undefined &&
			live.token === value.transactionToken &&
			live.serialized === serialized;
		const latestSerialized = latestRegisteredCommit(id);
		const liveIsNotOlder =
			latestSerialized === null ||
			latestSerialized === serialized ||
			(JSON.parse(latestSerialized) as AuthenticatedHead).counter <=
				value.counter;
		if (
			(!isLatestCommit && (!liveTrusted || !liveIsNotOlder)) ||
			(liveWriteTokens.size > 0 && !liveWriteTokens.has(value.transactionToken))
		) {
			throw new Error(
				'AUTHENTICATED_FILE_QUARANTINED: bytes do not match authenticated head (head lacks a writer-registered commit)',
			);
		}
		return value;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

function readMember(filePath: string): Buffer | null {
	try {
		const stat = fs.lstatSync(filePath);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 256 * 1024)
			throw new Error('AUTHENTICATED_FILE_UNREADABLE');
		return fs.readFileSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

function isLegacyLeanBinding(binding: AuthenticatedFileBinding): boolean {
	return binding.recordFamily.startsWith('lean-turbo-');
}

function quarantineLegacyLeanMembers(
	binding: AuthenticatedFileBinding,
	members: AuthenticatedFileBytes[],
): void {
	if (!isLegacyLeanBinding(binding)) return;
	for (const member of members) {
		if (member.bytes === null) continue;
		const file = path.join(binding.projectRoot, ...member.path.split('/'));
		try {
			fs.renameSync(file, `${file}.legacy-quarantined`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
	}
}

function verifyMembers(
	binding: AuthenticatedFileBinding,
	paths: readonly string[],
	key: Buffer,
): { head: AuthenticatedHead; members: AuthenticatedFileBytes[] } {
	const head = readHead(binding);
	const members = paths.map((relativePath) => ({
		path: relativePath,
		bytes: readMember(
			path.join(binding.projectRoot, ...relativePath.split('/')),
		),
	}));
	if (!head) {
		if (members.every((member) => member.bytes === null)) {
			return {
				head: {
					version: HEAD_VERSION,
					counter: 0,
					binding,
					transactionToken: '',
					mac: '',
				},
				members,
			};
		}
		if (isLegacyLeanBinding(binding)) {
			quarantineLegacyLeanMembers(binding, members);
			return {
				head: {
					version: HEAD_VERSION,
					counter: 0,
					binding,
					transactionToken: '',
					mac: '',
				},
				members: members.map((member) => ({ ...member, bytes: null })),
			};
		}
		throw new Error(
			'AUTHENTICATED_FILE_QUARANTINED: missing authenticated head',
		);
	}
	const expected = Buffer.from(
		payloadMac(key, binding, head.counter, head.transactionToken, members),
		'hex',
	);
	const supplied = Buffer.from(head.mac, 'hex');
	if (
		expected.length !== supplied.length ||
		!timingSafeEqual(expected, supplied)
	) {
		throw new Error(
			'AUTHENTICATED_FILE_QUARANTINED: bytes do not match authenticated head',
		);
	}
	return { head, members };
}

// #4240 R6: staged publication. Members and the head are first written to
// `.stage` siblings; the head rename is the single commit point. A crash before
// the head rename leaves the old head plus staged bytes; recoverStagedPublications
// completes the intended publication forward (or drops orphan stages), so a
// strand never persists and unauthenticated workspace bytes are never trusted.
function memberStagePath(target: string, token: string): string {
	return `${target}.${token}.stage`;
}

function headStagePath(head: string, token: string): string {
	return `${head}.${token}.stage`;
}

function writeFsyncSync(target: string, bytes: Buffer): void {
	const parent = path.dirname(target);
	fs.mkdirSync(parent, { recursive: true });
	const fd = fs.openSync(target, 'w');
	try {
		fs.writeFileSync(fd, bytes);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function safeReaddirNames(dir: string): string[] {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}

interface StagedHead extends AuthenticatedHead {
	token?: string;
	absent?: string[];
}

/**
 * Complete or drop any staged publication for this binding. Called before a
 * write (to clear a prior strand) and by the lock-free reader on a mismatch (to
 * self-heal a publication that committed members but not yet its head). Only a
 * staged head whose counter exceeds the committed head is completed; older
 * staged heads and orphan member stages are removed. Idempotent and
 * rename-atomic, so concurrent invocation is benign.
 */
function recoverStagedPublicationsBody(
	binding: AuthenticatedFileBinding,
	paths: readonly string[],
): void {
	const head = headPath(binding);
	const headsDir = path.dirname(head);
	const headBase = path.basename(head);
	let committed: AuthenticatedHead | null = null;
	try {
		committed = readHead(binding);
	} catch {
		// A log-first writer can leave the prior installed head superseded while
		// its newer authenticated staged head is waiting for recovery.
	}
	const floor = committed?.counter ?? 0;
	const stagedHeads = safeReaddirNames(headsDir)
		.filter(
			(name) => name.startsWith(`${headBase}.`) && name.endsWith('.stage'),
		)
		.map((name) => {
			try {
				const parsed = JSON.parse(
					fs.readFileSync(path.join(headsDir, name), 'utf8'),
				) as StagedHead;
				return { name, parsed };
			} catch {
				return null;
			}
		})
		.filter(
			(entry): entry is { name: string; parsed: StagedHead } => entry !== null,
		)
		.sort((a, b) => b.parsed.counter - a.parsed.counter);

	if (stagedHeads.length === 0) {
		for (const relativePath of paths) {
			const target = path.join(binding.projectRoot, ...relativePath.split('/'));
			const base = path.basename(target);
			const dir = path.dirname(target);
			for (const name of safeReaddirNames(dir)) {
				if (name.startsWith(`${base}.`) && name.endsWith('.stage')) {
					try {
						fs.unlinkSync(path.join(dir, name));
					} catch {
						/* best effort */
					}
				}
			}
		}
		return;
	}

	const top = stagedHeads[0]!;
	const id = bindingId(binding);
	const stagedSerialized = JSON.stringify(top.parsed);
	const stagedKey = loadKey(binding.projectRoot, false);
	const stagedMembers = paths.map((relativePath) => {
		const target = path.join(binding.projectRoot, ...relativePath.split('/'));
		const staged = top.parsed.token
			? memberStagePath(target, top.parsed.token)
			: target;
		const absent = new Set(top.parsed.absent ?? []);
		return {
			path: relativePath,
			bytes: absent.has(relativePath)
				? null
				: (readMember(staged) ?? readMember(target)),
		};
	});
	const stagedMac =
		stagedKey && /^[a-f0-9]{64}$/.test(top.parsed.mac)
			? payloadMac(
					stagedKey,
					binding,
					top.parsed.counter,
					top.parsed.transactionToken,
					stagedMembers,
				)
			: '';
	if (
		top.parsed.counter <= floor ||
		!top.parsed.token ||
		top.parsed.transactionToken !== top.parsed.token ||
		!stagedKey ||
		stagedMac !== top.parsed.mac ||
		!hasRegisteredPendingHead(id, top.parsed.token, stagedSerialized)
	) {
		// Stale or malformed staged head — drop it, keep the committed state.
		try {
			fs.unlinkSync(path.join(headsDir, top.name));
		} catch {
			/* best effort */
		}
		return;
	}
	const token = top.parsed.token;
	const absent = new Set(top.parsed.absent ?? []);
	for (const relativePath of paths) {
		const target = path.join(binding.projectRoot, ...relativePath.split('/'));
		const stage = memberStagePath(target, token);
		if (absent.has(relativePath)) {
			try {
				fs.unlinkSync(target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
			try {
				fs.unlinkSync(stage);
			} catch {
				/* best effort */
			}
		} else {
			try {
				fs.renameSync(stage, target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				// Staged member already consumed by a prior commit; leave target.
			}
		}
	}
	try {
		liveWriteTokens.add(top.parsed.transactionToken);
		const serialized = JSON.stringify(top.parsed);
		appendCommitLog({ id, kind: 'commit', serialized });
		fs.renameSync(path.join(headsDir, top.name), head);
		rememberCommittedHead(id, top.parsed.transactionToken, serialized);
		consumePendingHead(id, token);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	for (const stale of stagedHeads.slice(1)) {
		try {
			fs.unlinkSync(path.join(headsDir, stale.name));
		} catch {
			/* best effort */
		}
	}
}

/**
 * #4240 R12: lock-free-reader entry point. Recovery mutates publication state,
 * so it must not interleave with a writer's commit or another reader's recovery.
 * Take the binding lock non-blocking (no Atomics.wait, no timeout): if a writer
 * holds it, skip recovery — the strand is recovered by the writer or a later
 * read. This serializes recovery with publication without ever blocking the
 * event loop.
 */
function recoverStagedPublications(
	binding: AuthenticatedFileBinding,
	paths: readonly string[],
): void {
	const db = tryAcquireBindingLock(bindingId(binding));
	if (!db) return;
	try {
		recoverStagedPublicationsBody(binding, paths);
	} finally {
		releaseBindingLock(db);
	}
}

export function readAuthenticatedFiles(
	bindingInput: AuthenticatedFileBinding,
	relativePaths: readonly string[],
): AuthenticatedFileBytes[] {
	const binding = canonicalBinding(bindingInput);
	const paths = relativePaths.map((relativePath) =>
		relativePath.replaceAll('\\', '/'),
	);
	const key = loadKey(binding.projectRoot, false);
	if (!key) {
		if (readHead(binding)) {
			throw new Error(
				'AUTHENTICATED_FILE_AUTHENTICATION_FAILED: authenticated head exists but its key is missing',
			);
		}
		const members = paths.map((relativePath) => ({
			path: relativePath,
			bytes: readMember(
				path.join(binding.projectRoot, ...relativePath.split('/')),
			),
		}));
		if (members.every((member) => member.bytes === null)) return members;
		if (isLegacyLeanBinding(binding)) {
			quarantineLegacyLeanMembers(binding, members);
			return members.map((member) => ({ ...member, bytes: null }));
		}
		throw new Error(
			'AUTHENTICATED_FILE_QUARANTINED: missing authentication key',
		);
	}
	// #4240 R4/R8/R13: lock-free consistent read. On a mismatch OR a missing head
	// (a first publication stranded before its head commit), complete any staged
	// publication and re-verify instead of blocking the event loop on the lock.
	// A genuinely headless pair has no staged head, so recovery is a no-op and the
	// original fail-closed error still propagates.
	try {
		return verifyMembers(binding, paths, key).members;
	} catch (error) {
		const message = String(error);
		const recoverable =
			message.includes('bytes do not match authenticated head') ||
			message.includes('missing authenticated head') ||
			message.includes('head lacks a writer-registered commit');
		if (!recoverable) throw error;
		recoverStagedPublications(binding, paths);
		return verifyMembers(binding, paths, key).members;
	}
}

export async function writeAuthenticatedFiles(
	bindingInput: AuthenticatedFileBinding,
	files: readonly AuthenticatedFileBytes[],
): Promise<void> {
	const binding = canonicalBinding(bindingInput);
	// #4240 R5: serialize the whole verify-and-publish cycle per binding.
	return withBindingLock(bindingId(binding), async () => {
		const key = loadKey(binding.projectRoot, true)!;
		const normalized = files.map((file) => ({
			...file,
			path: file.path.replaceAll('\\', '/'),
		}));
		const paths = normalized.map((file) => file.path);
		// #4240 R6: complete or drop any strand left by a previous interrupted
		// publication before verifying, so a crash never blocks future writes. The
		// binding lock is already held here, so call the body directly (R12).
		recoverStagedPublicationsBody(binding, paths);
		let prior: { head: AuthenticatedHead; members: AuthenticatedFileBytes[] };
		try {
			prior = verifyMembers(binding, paths, key);
		} catch (error) {
			if (
				!String(error).includes('AUTHENTICATED_FILE_UNREADABLE') &&
				!String(error).includes('missing authenticated head')
			) {
				throw error;
			}
			if (readHead(binding)) {
				throw error;
			}
			// Without a prior head, workspace members are untrusted legacy bytes.
			// Do not read through a symlink; staged rename replaces the path.
			prior = {
				head: {
					version: HEAD_VERSION,
					counter: 0,
					binding,
					transactionToken: '',
					mac: '',
				},
				members: paths.map((relativePath) => ({
					path: relativePath,
					bytes: null,
				})),
			};
		}
		const token = randomBytes(32).toString('hex');
		const absent = normalized
			.filter((file) => file.bytes === null)
			.map((file) => file.path);
		// Stage every member and the head first; nothing live is touched yet.
		for (const file of normalized) {
			if (file.bytes === null) continue;
			writeFsyncSync(
				memberStagePath(
					path.join(binding.projectRoot, ...file.path.split('/')),
					token,
				),
				file.bytes,
			);
		}
		const nextCounter = prior.head.counter + 1;
		const nextHead: StagedHead = {
			version: HEAD_VERSION,
			counter: nextCounter,
			binding,
			transactionToken: token,
			mac: payloadMac(key, binding, nextCounter, token, normalized),
			token,
			absent,
		};
		const stagedSerialized = JSON.stringify(nextHead);
		writeFsyncSync(
			headStagePath(headPath(binding), token),
			Buffer.from(`${stagedSerialized}\n`),
		);
		registerPendingHead(bindingId(binding), token, stagedSerialized);
		// Commit: move staged members into place, then install the head. The head
		// rename is the single commit point; a crash before it is recovered
		// forward by recoverStagedPublications. Renames tolerate ENOENT because a
		// concurrent lock-free reader recovery may already have completed them.
		for (const file of normalized) {
			const target = path.join(binding.projectRoot, ...file.path.split('/'));
			if (file.bytes === null) {
				try {
					fs.unlinkSync(target);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				}
				continue;
			}
			try {
				if (prior.head.counter === 0) {
					try {
						if (fs.lstatSync(target).isSymbolicLink()) fs.unlinkSync(target);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
					}
				}
				fs.renameSync(memberStagePath(target, token), target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
		}
		try {
			liveWriteTokens.add(token);
			const serialized = JSON.stringify(nextHead);
			appendCommitLog({ id: bindingId(binding), kind: 'commit', serialized });
			try {
				fs.renameSync(
					headStagePath(headPath(binding), token),
					headPath(binding),
				);
			} catch (error) {
				// Installation failed: drop the dangling commit so the previously
				// installed head does not look superseded by a head that never landed.
				rollbackCommitLog(bindingId(binding), serialized);
				throw error;
			}
			rememberCommittedHead(bindingId(binding), token, serialized);
			consumePendingHead(bindingId(binding), token);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		} finally {
			// Keep registration for a stranded staged transaction; recovery consumes it.
			if (!fs.existsSync(headStagePath(headPath(binding), token))) {
				pendingHeadTokens.delete(bindingId(binding));
			}
		}
	});
}

export function taskEvidenceBinding(
	projectRoot: string,
	taskId: string,
): AuthenticatedFileBinding {
	return {
		projectRoot,
		taskId,
		phase: taskId.split('.')[0] ?? 'unknown',
		recordFamily: 'task-evidence-pair',
		relativePath: `.swarm/evidence/${taskId}.json`,
	};
}

/**
 * Binding for a single project/phase-scoped evidence record (phase council,
 * final council, lean-turbo lane/reviewer/critic/phase, settlement WAL, and
 * background delegation records). Unlike the task-evidence pair these carry a
 * single file, so the head authenticates exactly one byte sequence (or its
 * explicit absence marker).
 */
export function evidenceRecordBinding(
	projectRoot: string,
	record: {
		phase: string;
		recordFamily: string;
		relativePath: string;
		taskId?: string;
	},
): AuthenticatedFileBinding {
	return {
		projectRoot,
		taskId: record.taskId ?? record.phase,
		phase: record.phase,
		recordFamily: record.recordFamily,
		relativePath: record.relativePath,
	};
}

/** Read a single authenticated record; returns null when absent and authenticated. */
export function readAuthenticatedRecord(
	bindingInput: AuthenticatedFileBinding,
	relativePath: string,
): Buffer | null {
	const binding = canonicalBinding(bindingInput);
	const rel = relativePath.replaceAll('\\', '/');
	return readAuthenticatedFiles(binding, [rel])[0]?.bytes ?? null;
}

/** Write a single authenticated record (async), committing its head atomically. */
export async function writeAuthenticatedRecord(
	bindingInput: AuthenticatedFileBinding,
	relativePath: string,
	bytes: Buffer | null,
): Promise<void> {
	await writeAuthenticatedFiles(bindingInput, [
		{ path: relativePath.replaceAll('\\', '/'), bytes },
	]);
}

/** Synchronous variant of {@link writeAuthenticatedRecord}. */
export function writeAuthenticatedRecordSync(
	bindingInput: AuthenticatedFileBinding,
	relativePath: string,
	bytes: Buffer | null,
): void {
	writeAuthenticatedFilesSync(bindingInput, [
		{ path: relativePath.replaceAll('\\', '/'), bytes },
	]);
}

/**
 * Verify a byte snapshot against the record's authenticated head WITHOUT the
 * 256 KiB member cap used by {@link readAuthenticatedFiles}. Used by the
 * workflow WAL readers, whose records can be much larger. Throws
 * AUTHENTICATED_FILE_QUARANTINED when the head is missing or the bytes do not
 * match the head's MAC.
 */
export function authenticateRecordBytes(
	bindingInput: AuthenticatedFileBinding,
	relativePath: string,
	bytes: Buffer,
): void {
	const binding = canonicalBinding(bindingInput);
	const key = loadKey(binding.projectRoot, false);
	if (key)
		recoverStagedPublicationsBody(binding, [
			relativePath.replaceAll('\\', '/'),
		]);
	const head = readHead(binding);
	if (!head || !key) {
		throw new Error(
			'AUTHENTICATED_FILE_QUARANTINED: missing authenticated head',
		);
	}
	const rel = relativePath.replaceAll('\\', '/');
	const expected = Buffer.from(
		payloadMac(key, binding, head.counter, head.transactionToken, [
			{ path: rel, bytes },
		]),
		'hex',
	);
	const supplied = Buffer.from(head.mac, 'hex');
	if (
		expected.length !== supplied.length ||
		!timingSafeEqual(expected, supplied)
	) {
		throw new Error(
			'AUTHENTICATED_FILE_QUARANTINED: bytes do not match authenticated head',
		);
	}
}

function commitRecordHeadBody(
	binding: AuthenticatedFileBinding,
	relativePath: string,
	bytes: Buffer,
): void {
	const key = loadKey(binding.projectRoot, true)!;
	const rel = relativePath.replaceAll('\\', '/');
	recoverStagedPublicationsBody(binding, [rel]);
	const prior = readHead(binding);
	const counter = (prior?.counter ?? 0) + 1;
	const token = randomBytes(32).toString('hex');
	liveWriteTokens.add(token);
	const head: AuthenticatedHead = {
		version: HEAD_VERSION,
		counter,
		binding,
		transactionToken: token,
		mac: payloadMac(key, binding, counter, token, [{ path: rel, bytes }]),
	};
	try {
		const serialized = JSON.stringify({ ...head, token, absent: [] });
		const stagedHead = headStagePath(headPath(binding), token);
		writeFsyncSync(stagedHead, Buffer.from(`${serialized}\n`));
		registerPendingHead(bindingId(binding), token, serialized);
		appendCommitLog({ id: bindingId(binding), kind: 'commit', serialized });
		liveWriteTokens.add(token);
		try {
			fs.renameSync(stagedHead, headPath(binding));
		} catch (error) {
			// Installation failed: drop the dangling commit so the previously
			// installed head does not look superseded by a head that never landed.
			rollbackCommitLog(bindingId(binding), serialized);
			throw error;
		}
		rememberCommittedHead(bindingId(binding), token, serialized);
		consumePendingHead(bindingId(binding), token);
	} finally {
		if (!fs.existsSync(headStagePath(headPath(binding), token))) {
			pendingHeadTokens.delete(bindingId(binding));
		}
	}
}

/**
 * Commit the authenticated head for a record whose workspace bytes were already
 * published atomically by the caller. Increments the monotonic counter. Used by
 * standalone head-commit callers (e.g. the background settlement writer).
 */
export function commitRecordHead(
	bindingInput: AuthenticatedFileBinding,
	relativePath: string,
	bytes: Buffer,
): void {
	const binding = canonicalBinding(bindingInput);
	// #4240 R51: the head-commit is a per-record critical section — read the prior
	// counter, increment, and write the head must not interleave with another writer
	// to the same binding, or two writers commit the same counter (lost update).
	withBindingLockSync(bindingId(binding), () =>
		commitRecordHeadBody(binding, relativePath, bytes),
	);
}

/**
 * #4240 R52: commit the head WITHOUT taking the binding lock. The caller must
 * already hold the per-binding lock (via withAuthenticatedRecordLock) across the
 * workspace publication AND this head commit, so the two are one serialized
 * per-record operation. Used by the workflow WAL writer, which publishes the
 * workspace bytes and commits the head inside a single lock.
 */
export function commitRecordHeadUnlocked(
	bindingInput: AuthenticatedFileBinding,
	relativePath: string,
	bytes: Buffer,
): void {
	commitRecordHeadBody(canonicalBinding(bindingInput), relativePath, bytes);
}

/**
 * #4240 R52: run `fn` under the per-binding lock for `bindingInput`. Callers that
 * publish workspace bytes AND commit the head use this to make both one
 * serialized per-record critical section, so two writers to the same binding can
 * never interleave their publications and head commits.
 */
export async function withAuthenticatedRecordLock<T>(
	bindingInput: AuthenticatedFileBinding,
	fn: () => Promise<T>,
): Promise<T> {
	const binding = canonicalBinding(bindingInput);
	return withBindingLock(bindingId(binding), fn);
}

/**
 * #4240 R3: true when an authenticated head exists for `bindingInput` — or the
 * head is present but malformed. The workflow WAL readers use this to tell a
 * genuinely absent record apart from one whose file was deleted after its head
 * was committed. A malformed head over an absent member fails closed (true).
 */
export function authenticatedHeadExists(
	bindingInput: AuthenticatedFileBinding,
): boolean {
	let binding: AuthenticatedFileBinding;
	try {
		binding = canonicalBinding(bindingInput);
	} catch (error) {
		// A missing projectRoot means the record's directory was never created,
		// so no head could have been committed there — a genuine absence, not a
		// deletion. Any other canonicalization failure fails closed.
		return (error as NodeJS.ErrnoException).code !== 'ENOENT';
	}
	try {
		return readHead(binding) !== null;
	} catch {
		return true;
	}
}

export function taskEvidencePairPaths(taskId: string): string[] {
	return [
		`.swarm/evidence/${taskId}.json`,
		`.swarm/evidence/task-gate-requirements/${taskId}.jsonl`,
	];
}

export function removeAuthenticatedHead(
	bindingInput: AuthenticatedFileBinding,
): void {
	const binding = canonicalBinding(bindingInput);
	try {
		fs.unlinkSync(headPath(binding));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}

/**
 * #4240 R8: record families whose durable authority is NOT a workspace member
 * file. Their heads authenticate a synthetic byte authority stored elsewhere —
 * the background settlement head binds a synthetic
 * `.swarm/background-settlements/<correlation>.json` path, but the fact lives in
 * the delegation ledger. For these families "member absent" is the normal state,
 * not a stranded head, so the close cleanup must retain them while the authority
 * is preserved.
 */
const HEADLESS_RECORD_FAMILIES = new Set(['background-coder-settlement']);

/**
 * #4240: drop every authenticated head for `projectRoot` whose member file is
 * no longer on disk. /swarm close archives and cleans the evidence / WAL
 * directories, but the heads live in the user-scoped hive app-data dir outside
 * `.swarm/`; a stranded head makes the fail-closed reader quarantine the next
 * read ("bytes do not match authenticated head"). Members that survive (an
 * archive failure preserved them) keep their head. Heads for headless record
 * families (no workspace member by design) are retained. Returns the count
 * removed.
 */
export function removeStrandedAuthenticatedHeads(projectRoot: string): number {
	let realRoot: string;
	try {
		realRoot = fs.realpathSync(projectRoot);
	} catch {
		return 0;
	}
	const headDir = path.join(realHiveDir(), HEAD_DIR);
	let entries: string[];
	try {
		entries = fs.readdirSync(headDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
		throw error;
	}
	let removed = 0;
	for (const entry of entries) {
		if (!entry.endsWith('.json')) continue;
		const file = path.join(headDir, entry);
		let head: AuthenticatedHead;
		try {
			const stat = fs.lstatSync(file);
			if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 16 * 1024)
				continue;
			head = JSON.parse(fs.readFileSync(file, 'utf8')) as AuthenticatedHead;
			if (
				head.version !== HEAD_VERSION ||
				!head.binding ||
				head.binding.projectRoot !== realRoot
			)
				continue;
			// #4240 R8: headless families have no workspace member by design;
			// their head is the authority, so never treat it as stranded.
			if (HEADLESS_RECORD_FAMILIES.has(head.binding.recordFamily)) continue;
		} catch {
			continue;
		}
		const member = path.join(
			realRoot,
			...head.binding.relativePath.replaceAll('\\', '/').split('/'),
		);
		try {
			fs.lstatSync(member);
			continue; // member survived; its head stays authoritative
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
		}
		try {
			fs.unlinkSync(file);
			removed++;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
	}
	return removed;
}

export function readTaskEvidencePair(
	projectRoot: string,
	taskId: string,
): AuthenticatedFileBytes[] {
	return readAuthenticatedFiles(
		taskEvidenceBinding(projectRoot, taskId),
		taskEvidencePairPaths(taskId),
	);
}

export async function writeTaskEvidencePair(
	projectRoot: string,
	taskId: string,
	flat: Buffer | null,
	chain: Buffer | null,
): Promise<void> {
	await writeAuthenticatedFiles(taskEvidenceBinding(projectRoot, taskId), [
		{ path: taskEvidencePairPaths(taskId)[0]!, bytes: flat },
		{ path: taskEvidencePairPaths(taskId)[1]!, bytes: chain },
	]);
}

function writeAnyRootSync(target: string, bytes: Buffer): void {
	const parent = path.dirname(target);
	fs.mkdirSync(parent, { recursive: true });
	const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(temp, 'wx');
		fs.writeFileSync(fd, bytes);
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		fs.renameSync(temp, target);
		try {
			const parentFd = fs.openSync(parent, 'r');
			try {
				fs.fsyncSync(parentFd);
			} finally {
				fs.closeSync(parentFd);
			}
		} catch {
			// Directory fsync is unsupported on some platforms.
		}
	} catch (error) {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				/* best effort */
			}
		}
		try {
			fs.unlinkSync(temp);
		} catch {
			/* best effort */
		}
		throw error;
	}
}

/**
 * Synchronous variant of {@link writeAuthenticatedFiles}. Uses the same
 * verify-then-publish-then-commit-head protocol; the head commit is a
 * temp-write + rename so a crash cannot leave a torn head. Workspace members
 * are written through the same any-root atomic path.
 */
export function writeAuthenticatedFilesSync(
	bindingInput: AuthenticatedFileBinding,
	files: readonly AuthenticatedFileBytes[],
): void {
	const binding = canonicalBinding(bindingInput);
	// #4240 R5: serialize the whole verify-and-publish cycle per binding
	// (shares the lock artifact with the async writer).
	withBindingLockSync(bindingId(binding), () => {
		const key = loadKey(binding.projectRoot, true)!;
		const paths = files.map(({ path: relativePath }) =>
			relativePath.replaceAll('\\', '/'),
		);
		let prior: { head: AuthenticatedHead; members: AuthenticatedFileBytes[] };
		try {
			prior = verifyMembers(binding, paths, key);
		} catch (error) {
			if (
				!String(error).includes('AUTHENTICATED_FILE_UNREADABLE') &&
				!String(error).includes('missing authenticated head')
			)
				throw error;
			if (readHead(binding)) throw error;
			prior = {
				head: {
					version: HEAD_VERSION,
					counter: 0,
					binding,
					transactionToken: '',
					mac: '',
				},
				members: paths.map((relativePath) => ({
					path: relativePath,
					bytes: null,
				})),
			};
		}
		const counter = prior.head.counter + 1;
		for (const file of files) {
			const target = path.join(binding.projectRoot, ...file.path.split('/'));
			if (file.bytes === null) {
				try {
					fs.unlinkSync(target);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				}
			} else {
				writeAnyRootSync(target, file.bytes);
			}
		}
		const transactionToken = randomBytes(32).toString('hex');
		liveWriteTokens.add(transactionToken);
		const nextHead: AuthenticatedHead = {
			version: HEAD_VERSION,
			counter,
			binding,
			transactionToken,
			mac: payloadMac(
				key,
				binding,
				counter,
				transactionToken,
				files.map((file) => ({
					path: file.path.replaceAll('\\', '/'),
					bytes: file.bytes,
				})),
			),
		};
		try {
			const absent = files
				.filter((file) => file.bytes === null)
				.map((file) => file.path.replaceAll('\\', '/'));
			const serialized = JSON.stringify({
				...nextHead,
				token: transactionToken,
				absent,
			});
			const stagedHead = headStagePath(headPath(binding), transactionToken);
			writeFsyncSync(stagedHead, Buffer.from(`${serialized}\n`));
			registerPendingHead(bindingId(binding), transactionToken, serialized);
			appendCommitLog({ id: bindingId(binding), kind: 'commit', serialized });
			try {
				fs.renameSync(stagedHead, headPath(binding));
			} catch (error) {
				// Installation failed: drop the dangling commit so the previously
				// installed head does not look superseded by a head that never landed.
				rollbackCommitLog(bindingId(binding), serialized);
				throw error;
			}
			rememberCommittedHead(
				bindingId(binding),
				transactionToken,
				JSON.stringify(nextHead),
			);
			consumePendingHead(bindingId(binding), transactionToken);
		} finally {
			if (!fs.existsSync(headStagePath(headPath(binding), transactionToken))) {
				pendingHeadTokens.delete(bindingId(binding));
			}
		}
	});
}

export function writeTaskEvidencePairSync(
	projectRoot: string,
	taskId: string,
	flat: Buffer | null,
	chain: Buffer | null,
): void {
	writeAuthenticatedFilesSync(taskEvidenceBinding(projectRoot, taskId), [
		{ path: taskEvidencePairPaths(taskId)[0]!, bytes: flat },
		{ path: taskEvidencePairPaths(taskId)[1]!, bytes: chain },
	]);
}

/**
 * #4240 R49: test seam. Exposes the per-binding SQLite lock primitives so the
 * held-transaction admission — a live holder is never displaced, a contender
 * cannot enter while the holder's body runs, and a crashed holder's lock is
 * released by the OS — can be driven deterministically. Not part of the public
 * plugin surface.
 */
export const _internals = {
	tryAcquireBindingLock,
	committedHeads,
	pendingHeadTokens,
	liveWriteTokens,
	releaseBindingLock,
	withBindingLock,
	withBindingLockSync,
	lockDbPath,
	isLockBusy,
	// #4240 R14: contention tests hold the lock via these while driving the
	// lock-free reader.
	bindingId,
};
