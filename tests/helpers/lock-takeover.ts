import * as fs from 'node:fs';
import {
	lockfile,
	_internals as safeLockfile,
} from '../../src/utils/safe-lockfile';

/** The stale limit of an ordinary writer of the knowledge store. */
const WRITER_STALE_MS = 5_000;

/**
 * A second holder takes the lock on `target` over, with the real library and
 * without waiting: the lock is first made as old as one that was not refreshed.
 * Runs `peer`, then releases, or keeps the lock when `keep` is set. Returns the
 * release of the second holder.
 */
export function takeOverLock(
	target: string,
	peer: () => void = () => {},
	{ keep = false }: { keep?: boolean } = {},
): () => void {
	const folder = `${target}.lock`;
	const old = new Date('2020-01-01T00:00:00.000Z');
	fs.utimesSync(folder, old, old);
	const release = lockfile.lockSync(target, {
		stale: WRITER_STALE_MS,
		realpath: false,
	});
	// A real takeover comes seconds after the last stamp of the first holder.
	// The library can give two locks of the same second the same first stamp.
	const later = new Date('2030-01-01T00:00:00.000Z');
	fs.utimesSync(folder, later, later);
	peer();
	if (!keep) release();
	return release;
}

/**
 * The refresh of a lock reads and stamps the folder in one step. So no refresh
 * is half done when a test takes the lock over: its late stamp would make the
 * lock of the second holder look like the lock of the first one. Returns the
 * function that restores the real calls.
 */
export function refreshInOneStep(): () => void {
	const { stat, utimes } = safeLockfile.fs;
	type Done = (error: unknown, stats?: fs.Stats) => void;
	const answer = (done: Done, call: () => fs.Stats | undefined): void => {
		let result: fs.Stats | undefined;
		try {
			result = call();
		} catch (error) {
			done(error);
			return;
		}
		done(null, result);
	};
	safeLockfile.fs.stat = ((folder: string, done: Done) =>
		answer(done, () => fs.statSync(folder))) as typeof fs.stat;
	safeLockfile.fs.utimes = ((
		folder: string,
		atime: Date,
		mtime: Date,
		done: Done,
	) =>
		answer(done, () => {
			fs.utimesSync(folder, atime, mtime);
			return undefined;
		})) as typeof fs.utimes;
	return () => {
		Object.assign(safeLockfile.fs, { stat, utimes });
	};
}
