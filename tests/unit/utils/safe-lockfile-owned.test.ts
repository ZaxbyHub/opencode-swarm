/**
 * `assertLockOwned` looks at the lock folder itself. It must see a takeover
 * before any refresh does, and must never stop a holder that still has its lock.
 * Real library and real file system.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import properLockfile from 'proper-lockfile';
import {
	_internals,
	assertLockOwned,
	lockfile,
} from '../../../src/utils/safe-lockfile';
import { takeOverLock } from '../../helpers/lock-takeover';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const MODULE = path.resolve(
	import.meta.dir,
	'../../../src/utils/safe-lockfile.ts',
);
/** No refresh during a test, except where the test waits for one. */
const HELD = { stale: 60_000 } as const;
/** 1000 ms is the shortest refresh interval of the library. */
const REFRESHED = { stale: 60_000, update: 1000 } as const;
const REFRESH_WAIT_MS = 5_000;

let target: string;
let warnings: string[];
let consoleWarn: ReturnType<typeof spyOn>;
const real = { ..._internals.fs };

beforeEach(() => {
	target = path.join(canonicalMkdtemp('safe-lockfile-owned-'), 'store');
	fs.mkdirSync(target);
	warnings = [];
	consoleWarn = spyOn(console, 'warn').mockImplementation((message) => {
		warnings.push(String(message));
	});
});

afterEach(() => {
	Object.assign(_internals.fs, real);
	consoleWarn.mockRestore();
	removeTreeWithRetry(path.dirname(target));
});

/**
 * Polls a signal. Its own timer also keeps the event loop alive: the refresh
 * timer of the library does not, and Bun then spins without an end.
 */
async function until(condition: () => boolean): Promise<void> {
	for (let waited = 0; !condition(); waited += 10) {
		if (waited > REFRESH_WAIT_MS) throw new Error('condition never held');
		await Bun.sleep(10);
	}
}

type Stat = (
	folder: string,
	done: (error: Error | null, stats: fs.Stats) => void,
) => void;
type Utimes = (
	folder: string,
	atime: Date,
	mtime: Date,
	done: (error: Error | null) => void,
) => void;

/**
 * Replace a call of the refresh, only for the lock of this test: a lost lock of
 * an earlier test has a refresh timer too.
 */
function onRefresh(own: { stat?: Stat; utimes?: Utimes }): void {
	const folder = `${target}.lock`;
	const { stat = real.stat, utimes = real.utimes } = own;
	_internals.fs.stat = ((...args: Parameters<Stat>) =>
		(args[0] === folder ? stat : real.stat)(...args)) as typeof fs.stat;
	_internals.fs.utimes = ((...args: Parameters<Utimes>) =>
		(args[0] === folder ? utimes : real.utimes)(...args)) as typeof fs.utimes;
}

/** Returns when the library has the answer of the next refresh `utimes`. */
async function nextRefresh(utimes: Utimes = real.utimes): Promise<void> {
	let answered = false;
	onRefresh({
		utimes: (folder, atime, mtime, done) =>
			utimes(folder, atime, mtime, (error) => {
				done(error);
				answered = true;
			}),
	});
	await until(() => answered);
}

/**
 * Holds back the answer of the next refresh `stat`. Returns the function that
 * delivers it: the refresh then goes on with what it read before.
 */
async function holdRefresh(): Promise<() => void> {
	const held: Array<() => void> = [];
	onRefresh({
		stat: (folder, done) =>
			real.stat(folder, (error, stats) => {
				held.push(() => done(error, stats));
			}),
	});
	await until(() => held.length > 0);
	return held[0];
}

/** Runs `script` in a process of its own. Returns what it printed. */
function runChild(script: string): string {
	const child = Bun.spawnSync(
		[
			process.execPath,
			'-e',
			`const fs = await import('node:fs');
			const { assertLockOwned, lockfile } = await import(${JSON.stringify(MODULE)});
			const target = ${JSON.stringify(target)};
			const folder = target + '.lock';
			${script}`,
		],
		{
			cwd: target,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 30_000,
		},
	);
	expect(child.exitCode).toBe(0);
	return `${child.stdout}${child.stderr}`;
}

describe('a lock that another holder took over', () => {
	test.each([
		['still holds it', true],
		['has released it', false],
	])('is found at once when that holder %s', async (_, keep) => {
		const release = await lockfile.lock(target, HELD);
		assertLockOwned(release);
		const releasePeer = takeOverLock(target, () => {}, { keep });

		const lost = { name: 'LockCompromisedError', code: 'ECOMPROMISED' };
		expect(() => assertLockOwned(release)).toThrow(
			expect.objectContaining(lost),
		);
		await expect(release()).rejects.toMatchObject(lost);
		// The first holder leaves the lock of the second one alone.
		expect(fs.existsSync(`${target}.lock`)).toBe(keep);
		if (keep) releasePeer();
	});

	test('is reported once, also when the refresh finds the loss again', async () => {
		let refreshes = 0;
		const release = await lockfile.lock(target, REFRESHED);
		takeOverLock(target);
		expect(() => assertLockOwned(release)).toThrow();
		expect(() => assertLockOwned(release)).toThrow();
		onRefresh({
			stat: (folder, done) =>
				real.stat(folder, (error, stats) => {
					done(error, stats);
					refreshes++;
				}),
		});

		await until(() => refreshes > 0);

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(`lost the lock on ${target} while`);
	});

	test('is found when the folder has a stamp from before the last refresh', async () => {
		const release = await lockfile.lock(target, REFRESHED);
		const folder = `${target}.lock`;
		const stamp = (): Date => fs.statSync(folder).mtime;
		const first = stamp();
		// The first stamp can lie a few ms in the future and equal the second one.
		while (stamp().getTime() === first.getTime()) await nextRefresh();
		assertLockOwned(release);
		fs.utimesSync(folder, first, first);
		expect(() => assertLockOwned(release)).toThrow();
	}, 20_000);

	// The refresh reads the folder, and stamps it when the event loop runs again.
	test.each([
		['a check has found the loss', true],
		['nothing has found the loss', false],
	])(
		'is not stamped by a late refresh, when %s',
		async (_, found) => {
			const release = await lockfile.lock(target, REFRESHED);
			const goOn = await holdRefresh();
			// As from another process: the library here does not know this holder.
			const folder = `${target}.lock`;
			fs.rmdirSync(folder);
			fs.mkdirSync(folder);
			const peerStamp = Date.parse('2030-01-01T00:00:00.000Z');
			fs.utimesSync(folder, new Date(peerStamp), new Date(peerStamp));
			if (found) expect(() => assertLockOwned(release)).toThrow();
			onRefresh({
				utimes: (folder, atime, mtime, done) => {
					fs.utimesSync(folder, atime, mtime);
					done(null);
				},
			});

			const timer = spyOn(globalThis, 'setTimeout');
			try {
				goOn();
				// The library gives the lock up: it plans no other refresh.
				expect(timer).not.toHaveBeenCalled();
			} finally {
				timer.mockRestore();
			}

			expect(fs.statSync(folder).mtime.getTime()).toBe(peerStamp);
			expect(() => assertLockOwned(release)).toThrow();
			expect(warnings).toHaveLength(1);
			await expect(release()).rejects.toMatchObject({ code: 'ECOMPROMISED' });
		},
		20_000,
	);

	// The exit hook of the library removes the folder of every lock that it
	// still lists, and it lists this one until the next refresh.
	test.each([
		['a check has found the loss', true, true],
		['the holder still has its lock', false, false],
	])(
		'at the exit of the process, when %s',
		async (_, takenOver, stays) => {
			const output = runChild(`
				const release = await lockfile.lock(target, { stale: 60000 });
				if (${takenOver}) {
					fs.rmdirSync(folder);
					fs.mkdirSync(folder);
					fs.utimesSync(folder, 1, 1);
					try { assertLockOwned(release); } catch (error) { console.log(error.code); }
				}
				process.exit(0);`);
			if (takenOver) expect(output).toStartWith('ECOMPROMISED\n');
			else expect(output).toBe('');
			expect(fs.existsSync(`${target}.lock`)).toBe(stays);
		},
		40_000,
	);
});

describe('a holder that still has its lock is not stopped', () => {
	test('across refreshes, and while the stamp of a refresh is written', async () => {
		let written = 0;
		const release = await lockfile.lock(target, REFRESHED);
		onRefresh({
			utimes: (folder, atime, mtime, done) => {
				assertLockOwned(release);
				real.utimes(folder, atime, mtime, (error) => {
					// The folder has the new stamp, but the library does not know it yet.
					assertLockOwned(release);
					done(error);
					assertLockOwned(release);
					written++;
				});
			},
		});
		assertLockOwned(release);

		await until(() => {
			assertLockOwned(release);
			return written >= 2;
		});

		await release();
		// Not a loss either: the holder gave the lock back.
		assertLockOwned(release);
		expect(warnings).toEqual([]);
	}, 20_000);

	test('when a refresh cannot stamp the folder', async () => {
		const release = await lockfile.lock(target, REFRESHED);
		await nextRefresh((_folder, _atime, _mtime, done) => {
			done(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
		});
		// The folder still has the stamp from before this refresh.
		assertLockOwned(release);
		await release();
		expect(warnings).toEqual([]);
	}, 20_000);

	// The acquire has read the stamp of the old holder, and the first lock of a
	// process stamps its folder itself: that is not a loss.
	test('when it is the first lock of a process and replaced a stale one', () => {
		fs.mkdirSync(`${target}.lock`);
		fs.utimesSync(`${target}.lock`, 1, 1);
		const output = runChild(`
			const release = await lockfile.lock(target, { stale: 60000 });
			assertLockOwned(release);
			await release();
			console.log(fs.existsSync(folder));`);
		expect(output).toBe('false\n');
	}, 40_000);

	test('when the folder cannot be read', async () => {
		const release = await lockfile.lock(target, HELD);
		const stat = spyOn(fs, 'statSync').mockImplementation(() => {
			throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
		});
		try {
			assertLockOwned(release);
			expect(stat).toHaveBeenCalledTimes(1);
		} finally {
			stat.mockRestore();
		}
		await release();
		expect(warnings).toEqual([]);
	});

	test('when the lock has no stamp', async () => {
		const releaseSync = lockfile.lockSync(target, HELD);
		assertLockOwned(releaseSync);
		releaseSync();
		assertLockOwned(null);
		assertLockOwned(async () => {});
		const lock = spyOn(properLockfile, 'lock').mockImplementation(
			async () => async () => {},
		);
		try {
			assertLockOwned(await lockfile.lock(target, HELD));
		} finally {
			lock.mockRestore();
		}
		expect(warnings).toEqual([]);
	});
});
