/**
 * The only module that may import `proper-lockfile`
 * (tests/unit/utils/safe-lockfile-wiring.test.ts).
 *
 * proper-lockfile refreshes a held lock from a timer. When the refresh finds
 * that the lock is gone or taken over, its default `onCompromised` throws from
 * that timer, where no caller can catch it, and a process without a global
 * handler exits. Here the loss is logged, `release()` rejects with it, and
 * {@link assertLockHeld} lets the holder stop before it overwrites newer data.
 * {@link assertLockOwned} also looks at the lock folder, so it does not have to
 * wait for the next refresh.
 */
import * as fs from 'node:fs';
import properLockfile, { type LockOptions } from 'proper-lockfile';
import * as logger from './logger.js';

export type SafeLockOptions = Omit<LockOptions, 'fs' | 'onCompromised'>;

/** Exclusion was lost while the lock was held. The message has no host path. */
export class LockCompromisedError extends Error {
	readonly code = 'ECOMPROMISED';
	readonly cause: unknown;

	constructor(
		cause: unknown,
		message = 'Lock lost while it was held: its lock directory was removed or taken over',
	) {
		super(message);
		this.name = 'LockCompromisedError';
		this.cause = cause;
	}
}

interface LockState {
	readonly target: string;
	released: boolean;
	compromised?: LockCompromisedError;
	acquired: boolean;
	/** Lock folder and the mtimes that show this holder; unset without a stamp. */
	folder?: fs.PathLike;
	stamps: number[];
}

const newState = (target: string): LockState => ({
	target,
	released: false,
	acquired: false,
	stamps: [],
});

const stateByRelease = new WeakMap<object, LockState>();

/** Mutable copy: proper-lockfile caches the mtime precision on its `fs`. */
const baseFs = { ...fs };

/**
 * The refresh does not check for a release that ran during its `stat`: ENOENT
 * is then a false compromise, and any other error throws a TypeError inside
 * proper-lockfile, past `onCompromised`. Drop the result of such a `stat`.
 * Per lock, so that it can never swallow the `stat` of another acquire.
 *
 * It also records the stamps of the holder. The last `stat` of an acquire is
 * the one that the library keeps as its own mtime. During a refresh `utimes`
 * both the old and the new stamp are valid.
 *
 * The refresh stamps the folder from the callback of its `stat`, which can run
 * long after the `stat`. {@link findLoss} looks again directly before the stamp:
 * a stamp on the folder of a new owner would hide the takeover from this holder
 * and make the new owner report a false loss. The library treats ENOENT from
 * `utimes` as a compromise.
 *
 * `rmdirSync` is only used by the exit hook of the library. It still lists a
 * lock whose loss {@link assertLockOwned} found, and would then remove the
 * folder of the new owner.
 */
function fsForLock(state: LockState): typeof fs {
	const stat = (
		target: fs.PathLike,
		callback: (err: NodeJS.ErrnoException | null, stats: fs.Stats) => void,
	): void => {
		baseFs.stat(target, (err, stats) => {
			if (!state.acquired && !err) {
				state.folder = target;
				state.stamps = [stats.mtime.getTime()];
			}
			if (!state.released) callback(err, stats);
		});
	};
	const utimes = (
		target: fs.PathLike,
		atime: Date,
		mtime: Date,
		callback: (err: NodeJS.ErrnoException | null) => void,
	): void => {
		if (state.acquired && findLoss(state)) {
			callback(Object.assign(new Error('lock is lost'), { code: 'ENOENT' }));
			return;
		}
		const stamp = mtime.getTime();
		if (state.acquired) state.stamps.push(stamp);
		baseFs.utimes(target, atime, mtime, (err) => {
			if (state.acquired && !err) state.stamps = [stamp];
			callback(err);
		});
	};
	const rmdirSync = (target: fs.PathLike): void => {
		if (!state.compromised) baseFs.rmdirSync(target);
	};
	const own: Partial<Record<string | symbol, unknown>> = {
		stat,
		utimes,
		rmdirSync,
	};
	return new Proxy(baseFs, {
		get: (target, key) => own[key] ?? Reflect.get(target, key),
	});
}

/** The first report wins: the refresh finds a loss again that a check found. */
function markLost(state: LockState, cause: Error): LockCompromisedError {
	if (state.compromised) return state.compromised;
	state.compromised = new LockCompromisedError(cause);
	try {
		logger.criticalWarn(
			`[lockfile] lost the lock on ${state.target} while it was held (${cause.message}). Another process may have changed the same files.`,
		);
	} catch {
		// Can run in a timer: nothing could catch this.
	}
	return state.compromised;
}

/**
 * The known loss of a lock, or the one that its folder shows now: the folder is
 * gone or has an mtime that this holder did not set. Any other `stat` error
 * proves nothing.
 */
function findLoss(state: LockState): LockCompromisedError | undefined {
	if (state.compromised || state.folder === undefined) return state.compromised;
	let mtime: number;
	try {
		mtime = fs.statSync(state.folder).mtime.getTime();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
		return markLost(state, error as Error);
	}
	return state.stamps.includes(mtime)
		? undefined
		: markLost(state, new Error('another holder has taken it over'));
}

async function lock(
	target: string,
	options: SafeLockOptions = {},
): Promise<() => Promise<void>> {
	const state = newState(target);
	const release = await properLockfile.lock(target, {
		...options,
		fs: fsForLock(state),
		onCompromised: (cause) => void markLost(state, cause),
	});
	state.acquired = true;
	const safeRelease = async (): Promise<void> => {
		if (state.compromised) throw state.compromised;
		state.released = true;
		await release();
	};
	stateByRelease.set(safeRelease, state);
	return safeRelease;
}

/** Synchronous `fs` calls cannot interleave with a release: no `fs` guard. */
function lockSync(target: string, options: SafeLockOptions = {}): () => void {
	const state = newState(target);
	const release = properLockfile.lockSync(target, {
		...options,
		onCompromised: (cause) => void markLost(state, cause),
	});
	const safeRelease = (): void => {
		if (state.compromised) throw state.compromised;
		state.released = true;
		release();
	};
	stateByRelease.set(safeRelease, state);
	return safeRelease;
}

export const lockfile = { lock, lockSync };

/**
 * Throw when the lock behind `release` is known to be lost. Call it directly
 * before a write that replaces data read earlier under the lock. It narrows the
 * window but does not close it: a loss is only seen at the next refresh.
 */
export function assertLockHeld(release: object | null | undefined): void {
	const compromised = release && stateByRelease.get(release)?.compromised;
	if (compromised) throw compromised;
}

/**
 * {@link assertLockHeld}, and the check of the refresh itself, now: throw when
 * the lock folder is gone or has an mtime that this holder did not set. For a
 * write after long work without an event loop turn, when a refresh is overdue.
 *
 * It reads only, and compares like the library does. Not found: a takeover
 * between this check and the write, and one between the last look of a refresh
 * and its stamp, which the folder of the new owner then gets. A `stat` error
 * other than ENOENT is left to the refresh. A lock from `lockSync` has no stamp
 * and gets {@link assertLockHeld} only.
 */
export function assertLockOwned(release: object | null | undefined): void {
	assertLockHeld(release);
	const state = release ? stateByRelease.get(release) : undefined;
	if (!state || state.released) return;
	const lost = findLoss(state);
	if (lost) throw lost;
}

/** Test-only seam: lets a test hold back the refresh `stat`. */
export const _internals = { fs: baseFs };
