/**
 * proper-lockfile refreshes a held lock from a timer and by default throws from
 * that timer when the lock is lost. These tests use the real library and the
 * real file system; 1000 ms is the shortest refresh interval it allows.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import properLockfile from 'proper-lockfile';
import {
	_internals,
	assertLockHeld,
	LockCompromisedError,
	lockfile,
} from '../../../src/utils/safe-lockfile';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';
import { collectUncaughtErrors } from '../../helpers/uncaught-errors';

const FAST = { stale: 2000, update: 1000 } as const;
/** Refreshed as fast, but a stalled test process does not make it stale. */
const REFRESHED = { stale: 60_000, update: 1000 } as const;
const REFRESH_WAIT_MS = 5000;

let root: string;
let uncaught: ReturnType<typeof collectUncaughtErrors>;
let warnings: string[];
let consoleWarn: ReturnType<typeof spyOn>;
const realStat = _internals.fs.stat;

beforeEach(() => {
	root = canonicalMkdtemp('safe-lockfile-');
	uncaught = collectUncaughtErrors();
	warnings = [];
	consoleWarn = spyOn(console, 'warn').mockImplementation((message) => {
		warnings.push(String(message));
	});
});

afterEach(() => {
	_internals.fs.stat = realStat;
	consoleWarn.mockRestore();
	uncaught.stop();
	removeTreeWithRetry(root);
});

function makeTarget(name: string): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	return dir;
}

async function until(condition: () => boolean): Promise<void> {
	for (let waited = 0; !condition(); waited += 10) {
		if (waited > REFRESH_WAIT_MS) throw new Error('condition never held');
		await Bun.sleep(10);
	}
}

function held(release: object): boolean {
	try {
		assertLockHeld(release);
		return true;
	} catch {
		return false;
	}
}

describe('a lock that is lost while it is held', () => {
	test('is reported, not thrown from the refresh timer', async () => {
		const removed = makeTarget('removed');
		const takenOver = makeTarget('taken-over');
		const removedSync = makeTarget('removed-sync');
		const releases = {
			removed: await lockfile.lock(removed, FAST),
			takenOver: await lockfile.lock(takenOver, FAST),
			removedSync: lockfile.lockSync(removedSync, FAST),
		};
		for (const release of Object.values(releases)) {
			expect(held(release)).toBe(true);
		}

		fs.rmdirSync(`${removed}.lock`);
		fs.rmdirSync(`${removedSync}.lock`);
		// As after a takeover: the directory exists, with another mtime.
		fs.utimesSync(`${takenOver}.lock`, 1, 1);

		await until(() => Object.values(releases).every((r) => !held(r)));

		expect(uncaught.errors).toEqual([]);
		expect(warnings).toHaveLength(3);
		for (const target of [removed, takenOver, removedSync]) {
			const matching = warnings.filter((w) => w.includes(`${target} while`));
			expect(matching).toHaveLength(1);
			expect(matching[0]).toContain('CRITICAL-WARN');
		}

		await expect(releases.removed()).rejects.toMatchObject({
			name: 'LockCompromisedError',
			code: 'ECOMPROMISED',
		});
		expect(() => releases.removedSync()).toThrow(LockCompromisedError);
		// The new owner's lock survives the release of the old holder.
		await expect(releases.takenOver()).rejects.toThrow(LockCompromisedError);
		expect(fs.existsSync(`${takenOver}.lock`)).toBe(true);
	});

	test('does not throw from the timer when the logger fails', async () => {
		let onCompromised: ((err: Error) => void) | undefined;
		const lock = spyOn(properLockfile, 'lock').mockImplementation(
			async (_target, options) => {
				onCompromised = options?.onCompromised;
				return async () => {};
			},
		);
		try {
			const release = await lockfile.lock(root, FAST);
			consoleWarn.mockImplementation(() => {
				throw new Error('stderr is closed');
			});
			expect(onCompromised).toBeFunction();
			expect(() => onCompromised?.(new Error('lost'))).not.toThrow();
			expect(held(release)).toBe(false);
		} finally {
			lock.mockRestore();
		}
	});
});

describe('a release while the refresh reads the lock', () => {
	type StatCallback = (err: Error | null, stats?: fs.Stats) => void;

	test('is not a compromise and throws nothing, whatever the read returns', async () => {
		const pending = new Map<string, StatCallback>();
		const outcomes: Record<string, (done: StatCallback) => void> = {
			enoent: (done) =>
				done(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
			// Without the guard: a TypeError inside proper-lockfile.
			eperm: (done) =>
				done(Object.assign(new Error('EPERM'), { code: 'EPERM' })),
			// Another holder locked the same target after the release.
			reacquired: (done) => done(null, fs.statSync(root)),
		};
		const releases = await Promise.all(
			Object.keys(outcomes).map((name) =>
				lockfile.lock(makeTarget(name), FAST),
			),
		);
		_internals.fs.stat = ((target: string, done: StatCallback) => {
			pending.set(path.basename(target, '.lock'), done);
		}) as typeof fs.stat;
		await until(() => pending.size === releases.length);

		for (const release of releases) await release();
		for (const [name, deliver] of Object.entries(outcomes)) {
			const done = pending.get(name) as StatCallback;
			// From a timer, as the library would run it.
			setTimeout(() => deliver(done), 0);
		}
		await Bun.sleep(50);

		expect(uncaught.errors).toEqual([]);
		expect(warnings).toEqual([]);
		expect(releases.every(held)).toBe(true);
	});
});

describe('the lock itself is unchanged', () => {
	test('excludes a second holder, survives a refresh, and can be taken again', async () => {
		const target = makeTarget('normal');
		const lockDir = `${target}.lock`;
		const release = await lockfile.lock(target, REFRESHED);
		await expect(lockfile.lock(target, REFRESHED)).rejects.toMatchObject({
			code: 'ELOCKED',
		});
		expect(() => lockfile.lockSync(target, REFRESHED)).toThrow(
			/already being held/,
		);

		const acquired = fs.statSync(lockDir).mtimeMs;
		await until(() => fs.statSync(lockDir).mtimeMs !== acquired);
		expect(held(release)).toBe(true);

		await release();
		expect(fs.existsSync(lockDir)).toBe(false);
		await expect(release()).rejects.toMatchObject({ code: 'ERELEASED' });
		const releaseSync = lockfile.lockSync(target, REFRESHED);
		expect(fs.existsSync(lockDir)).toBe(true);
		releaseSync();
		expect(fs.existsSync(lockDir)).toBe(false);
	});

	test('a release that this module did not create reads as held', () => {
		expect(() => assertLockHeld(async () => {})).not.toThrow();
		expect(() => assertLockHeld(null)).not.toThrow();
	});
});
