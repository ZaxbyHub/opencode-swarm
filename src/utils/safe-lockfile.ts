/**
 * The only module that may import `proper-lockfile`
 * (tests/unit/utils/safe-lockfile-wiring.test.ts).
 *
 * proper-lockfile refreshes a held lock from a timer. When the refresh finds
 * that the lock is gone or taken over, its default `onCompromised` throws from
 * that timer, where no caller can catch it, and a process without a global
 * handler exits. Here the loss is logged, `release()` rejects with it, and
 * {@link assertLockHeld} lets the holder stop before it overwrites newer data.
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
	released: boolean;
	compromised?: LockCompromisedError;
}

const stateByRelease = new WeakMap<object, LockState>();

/** Mutable copy: proper-lockfile caches the mtime precision on its `fs`. */
const baseFs = { ...fs };

/**
 * The refresh does not check for a release that ran during its `stat`: ENOENT
 * is then a false compromise, and any other error throws a TypeError inside
 * proper-lockfile, past `onCompromised`. Drop the result of such a `stat`.
 * Per lock, so that it can never swallow the `stat` of another acquire.
 */
function fsForLock(state: LockState): typeof fs {
	const stat = (
		target: fs.PathLike,
		callback: (err: NodeJS.ErrnoException | null, stats: fs.Stats) => void,
	): void => {
		baseFs.stat(target, (err, stats) => {
			if (!state.released) callback(err, stats);
		});
	};
	return new Proxy(baseFs, {
		get: (target, key) => (key === 'stat' ? stat : Reflect.get(target, key)),
	});
}

function compromiseHandler(
	target: string,
	state: LockState,
): (cause: Error) => void {
	return (cause) => {
		state.compromised = new LockCompromisedError(cause);
		try {
			logger.criticalWarn(
				`[lockfile] lost the lock on ${target} while it was held (${cause.message}). Another process may have changed the same files.`,
			);
		} catch {
			// Runs in a timer: nothing could catch this.
		}
	};
}

async function lock(
	target: string,
	options: SafeLockOptions = {},
): Promise<() => Promise<void>> {
	const state: LockState = { released: false };
	const release = await properLockfile.lock(target, {
		...options,
		fs: fsForLock(state),
		onCompromised: compromiseHandler(target, state),
	});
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
	const state: LockState = { released: false };
	const release = properLockfile.lockSync(target, {
		...options,
		onCompromised: compromiseHandler(target, state),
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

/** Test-only seam: lets a test hold back the refresh `stat`. */
export const _internals = { fs: baseFs };
