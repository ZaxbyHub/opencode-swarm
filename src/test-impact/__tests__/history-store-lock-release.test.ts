import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { safeRmRecursive } from '../../../tests/helpers/safe-test-dir.js';
import { canonicalMkdtemp } from '../../../tests/helpers/tmpdir.js';
import {
	clearDeferredWarnings,
	getDeferredWarnings,
} from '../../services/warning-buffer.js';
import {
	_internals as atomicInternals,
	matchTempGrammar,
} from '../../utils/atomic-write.js';
import {
	appendTestRun,
	batchAppendTestRuns,
	getAllHistory,
	_internals as historyInternals,
	type TestRunRecord,
} from '../history-store.js';

/**
 * A history write under the lock: read the file, publish the new one, release
 * the lock. A scanner that holds a path for a moment must not cost a record,
 * and a lock that cannot be released must not stay unreported.
 */
describe('history-store read, publish and lock release under Windows locks', () => {
	const WAITS_MS = [10, 25, 50, 100, 200];
	const ATTEMPTS = WAITS_MS.length + 1;
	const realRead = fs.readFileSync;
	const realSleep = historyInternals.sleepSync;
	const realLstat = fs.lstatSync;
	const realRm = fs.rmSync;
	const realExists = fs.existsSync;
	const realRename = atomicInternals.renameSync;
	const realUnlink = atomicInternals.unlinkSync;
	const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
	const realValidate = historyInternals.validateProjectRoot;
	let tempDir: string;
	let lock: string;
	let waits: number[];

	beforeEach(() => {
		waits = [];
		historyInternals.sleepSync = (ms) => {
			waits.push(ms);
		};
		historyInternals.validateProjectRoot = () => {};
		clearDeferredWarnings();
		tempDir = canonicalMkdtemp('history-release-');
		lock = path.join(
			tempDir,
			'.swarm',
			'cache',
			'test-history.jsonl.write-lock',
		);
	});

	afterEach(() => {
		fs.lstatSync = realLstat;
		fs.rmSync = realRm;
		fs.existsSync = realExists;
		fs.readFileSync = realRead;
		historyInternals.sleepSync = realSleep;
		atomicInternals.renameSync = realRename;
		atomicInternals.unlinkSync = realUnlink;
		Object.defineProperty(process, 'platform', realPlatform);
		historyInternals.validateProjectRoot = realValidate;
		clearDeferredWarnings();
		safeRmRecursive(tempDir);
	});

	const record = (testName: string): TestRunRecord => ({
		timestamp: '2026-01-01T00:00:00.000Z',
		taskId: 'lock',
		testFile: 'a.test.ts',
		testName,
		result: 'pass',
		durationMs: 1,
		changedFiles: [],
	});
	const expectLostLockWarning = () => {
		expect(getDeferredWarnings()).toHaveLength(1);
		expect(getDeferredWarnings()[0]).toContain(
			'the write lock was removed or taken over during a write',
		);
	};
	const append = (testName = 'one') => appendTestRun(record(testName), tempDir);
	const temps = () =>
		fs.readdirSync(path.dirname(lock)).filter((n) => n.includes('.tmp'));
	const errno = (code: string) =>
		Object.assign(new Error(`${code}: injected`), { code });

	/** The first `failures` removals of the lock fail with `code`. */
	function lockRelease(
		platform: NodeJS.Platform,
		code: string,
		failures: number,
	): { attempts: number } {
		const seen = { attempts: 0 };
		Object.defineProperty(process, 'platform', { value: platform });
		fs.rmSync = ((target, options) => {
			if (target === lock) {
				seen.attempts += 1;
				if (seen.attempts <= failures) throw errno(code);
			}
			realRm(target, options);
		}) as typeof realRm;
		return seen;
	}

	/** The first `failures` reads of the history file fail with `code`. */
	function historyRead(
		platform: NodeJS.Platform,
		code: string,
		failures: number,
	): { attempts: number } {
		const seen = { attempts: 0 };
		const history = path.join(path.dirname(lock), 'test-history.jsonl');
		Object.defineProperty(process, 'platform', { value: platform });
		fs.readFileSync = ((...args: Parameters<typeof realRead>) => {
			if (args[0] === history) {
				seen.attempts += 1;
				if (seen.attempts <= failures) throw errno(code);
			}
			return realRead(...args);
		}) as typeof realRead;
		return seen;
	}

	test.each([
		'EBUSY',
		'EPERM',
		'EFAULT',
		'ENOTEMPTY',
	])('a short %s on release is retried and the next writer gets the lock', (code) => {
		const seen = lockRelease('win32', code, 2);
		append('one');
		expect(seen.attempts).toBe(3);
		expect(fs.existsSync(lock)).toBe(false);
		append('two');
		expect(getAllHistory(tempDir)).toHaveLength(2);
		expect(getDeferredWarnings()).toEqual([]);
	});

	test('a lock that cannot be released keeps the write and is reported', () => {
		const seen = lockRelease('win32', 'EBUSY', Number.POSITIVE_INFINITY);
		append();
		expect(seen.attempts).toBe(ATTEMPTS);
		expect(waits).toEqual(WAITS_MS);
		expect(getAllHistory(tempDir)).toHaveLength(1);
		expect(getDeferredWarnings()).toHaveLength(1);
		expect(getDeferredWarnings()[0]).toContain(
			'could not release the write lock',
		);
		expect(getDeferredWarnings()[0]).toContain('EBUSY: injected');
	});

	test('a failed release does not hide the error of a failed write', () => {
		lockRelease('win32', 'EBUSY', Number.POSITIVE_INFINITY);
		atomicInternals.renameSync = () => {
			throw errno('ENOSPC');
		};
		expect(() => append()).toThrow(
			'Failed to write test history: ENOSPC: injected',
		);
	});

	test.each([
		['linux', 'EPERM'],
		['win32', 'EACCES'],
	] as const)('%s %s on release is tried once and reported', (platform, code) => {
		const seen = lockRelease(platform, code, Number.POSITIVE_INFINITY);
		append();
		expect(seen.attempts).toBe(1);
		expect(getDeferredWarnings()).toHaveLength(1);
	});

	test('a lock that another writer took over as stale is left alone', () => {
		atomicInternals.renameSync = (from, to) => {
			realRename(from, to);
			// This writer took too long: its lock was removed as stale, and the
			// new owner's lock is newer by the 60 s stale limit.
			const newer = fs.statSync(lock).mtimeMs / 1000 + 60;
			fs.rmdirSync(lock);
			fs.mkdirSync(lock);
			fs.utimesSync(lock, newer, newer);
		};
		append();
		expect(fs.existsSync(lock)).toBe(true);
		expect(getAllHistory(tempDir)).toHaveLength(1);
		expectLostLockWarning();
	});

	test('a lock that goes away between release attempts is not reported', () => {
		const seen = lockRelease('win32', 'EBUSY', 1);
		const failing = fs.rmSync;
		fs.rmSync = ((target, options) => {
			try {
				failing(target, options);
			} finally {
				// Forced order: something else removes the lock during the wait.
				if (target === lock) realRm(target, options);
			}
		}) as typeof realRm;
		append();
		expect(seen.attempts).toBe(1);
		expect(waits).toEqual(WAITS_MS.slice(0, 1));
		expect(fs.existsSync(lock)).toBe(false);
		expect(getDeferredWarnings()).toEqual([]);
	});

	/**
	 * Read number `n` of the lock's timestamp fails (0: none). Read 1 is at
	 * acquire, 2 before the first delete, 3 after that delete failed.
	 */
	function failLockTimeRead(n: number): void {
		let reads = 0;
		fs.lstatSync = ((...args: Parameters<typeof realLstat>) => {
			if (args[0] === lock) {
				reads += 1;
				if (reads === n) throw errno('EPERM');
			}
			return realLstat(...args);
		}) as typeof realLstat;
	}

	/** Set the lock's timestamp, `seconds` after the one it has now. */
	function moveLockTime(seconds: number, replace: () => void = () => {}): void {
		const time = fs.statSync(lock).mtimeMs / 1000 + seconds;
		replace();
		fs.utimesSync(lock, time, time);
	}

	test('a timestamp that moves a little during the write does not keep the lock', () => {
		atomicInternals.renameSync = (from, to) => {
			realRename(from, to);
			moveLockTime(0.05);
		};
		append();
		expect(fs.existsSync(lock)).toBe(false);
		expect(getDeferredWarnings()).toEqual([]);
	});

	test('a release that fails halfway still removes its own lock on the retry', () => {
		const seen = lockRelease('win32', 'EBUSY', 0);
		const remove = fs.rmSync;
		fs.rmSync = ((target, options) => {
			if (target === lock && seen.attempts === 0) {
				seen.attempts += 1;
				// An outside process put files in the lock. The delete removes one of
				// them, which changes the timestamp, and then fails on the next one.
				moveLockTime(0.05);
				throw errno('EBUSY');
			}
			remove(target, options);
		}) as typeof realRm;
		append();
		expect(seen.attempts).toBe(2);
		expect(fs.existsSync(lock)).toBe(false);
		expect(getDeferredWarnings()).toEqual([]);
	});

	test('a failed look at the lock does not hide that another writer took it over', () => {
		const seen = lockRelease('win32', 'EBUSY', 0);
		failLockTimeRead(2);
		atomicInternals.renameSync = (from, to) => {
			realRename(from, to);
			moveLockTime(60);
		};
		append();
		expect(waits).toEqual(WAITS_MS.slice(0, 1));
		expect(seen.attempts).toBe(0);
		expect(fs.existsSync(lock)).toBe(true);
		expectLostLockWarning();
	});

	test.each([
		['newer', '', 0.05, 0],
		['older', '', -0.05, 0],
		['newer', ' when the read of the time at acquire failed', 0.05, 1],
		['newer', ' when the read after the failed delete failed', 0.05, 3],
	] as const)('a release retry leaves the %s lock of another writer alone%s', (_age, _name, seconds, failedRead) => {
		const seen = lockRelease('win32', 'EBUSY', 1);
		failLockTimeRead(failedRead);
		historyInternals.sleepSync = () => {
			// The first lock goes away during the wait and another writer takes
			// the free path: its lock is only a moment newer, not stale-age newer.
			// It can look older when the system clock was set back.
			moveLockTime(seconds, () => {
				realRm(lock, { recursive: true });
				fs.mkdirSync(lock);
			});
		};
		append();
		expect(seen.attempts).toBe(1);
		expect(fs.existsSync(lock)).toBe(true);
		expect(getAllHistory(tempDir)).toHaveLength(1);
		expect(getDeferredWarnings()).toHaveLength(1);
		expect(getDeferredWarnings()[0]).toContain(
			'the write lock changed during its release',
		);
	});

	test.each([
		'EBUSY',
		'EPERM',
		'EACCES',
	])('a short %s on the read of the history keeps old and new records', (code) => {
		append('one');
		const seen = historyRead('win32', code, 2);
		append('two');
		expect(seen.attempts).toBe(3);
		expect(waits).toEqual(WAITS_MS.slice(0, 2));
		expect(getAllHistory(tempDir).map((r) => r.testName)).toEqual([
			'one',
			'two',
		]);
	});

	test('batchAppendTestRuns also retries a short lock on the read', () => {
		append('one');
		const seen = historyRead('win32', 'EBUSY', 1);
		batchAppendTestRuns([record('two')], tempDir);
		expect(seen.attempts).toBe(2);
		expect(getAllHistory(tempDir)).toHaveLength(2);
	});

	test.each([
		['appendTestRun', () => append('two')],
		[
			'batchAppendTestRuns',
			() => batchAppendTestRuns([record('two')], tempDir),
		],
	] as const)('%s keeps the old history when existsSync says that it is missing', (_name, write) => {
		append('one');
		const history = path.join(path.dirname(lock), 'test-history.jsonl');
		// Previous code read nothing after a false existsSync. It returns false for
		// every failed check, so the append published a history with one record.
		fs.existsSync = (target) => target !== history && realExists(target);
		write();
		expect(getAllHistory(tempDir).map((r) => r.testName)).toEqual([
			'one',
			'two',
		]);
	});

	test.each([
		'ENOENT',
		'ENOTDIR',
	])('a history file that is missing (%s) is an empty history', (code) => {
		const seen = historyRead('win32', code, Number.POSITIVE_INFINITY);
		expect(getAllHistory(tempDir)).toEqual([]);
		append('one');
		expect(seen.attempts).toBe(2);
		expect(waits).toEqual([]);
	});

	test.each([
		['win32', 'EBUSY', ATTEMPTS],
		['win32', 'EIO', 1],
		['linux', 'EPERM', 1],
	] as const)('%s: a permanent %s on the read fails after %i tries and keeps the file', (platform, code, tries) => {
		append('one');
		const seen = historyRead(platform, code, Number.POSITIVE_INFINITY);
		expect(() => append('two')).toThrow(
			`Failed to read test history: ${code}: injected`,
		);
		expect(seen.attempts).toBe(tries);
		expect(waits).toEqual(WAITS_MS.slice(0, tries - 1));
		fs.readFileSync = realRead;
		expect(getAllHistory(tempDir).map((r) => r.testName)).toEqual(['one']);
		expect(fs.existsSync(lock)).toBe(false);
	});

	test('a read without the write lock does not wait', () => {
		append('one');
		const seen = historyRead('win32', 'EBUSY', Number.POSITIVE_INFINITY);
		expect(() => getAllHistory(tempDir)).toThrow('EBUSY: injected');
		expect(seen.attempts).toBe(1);
	});

	test.each([
		['appendTestRun', () => append()],
		[
			'batchAppendTestRuns',
			() => batchAppendTestRuns([record('one')], tempDir),
		],
	] as const)('%s retries a short lock on the history file', (_name, write) => {
		let attempts = 0;
		atomicInternals.renameSync = (from, to) => {
			attempts += 1;
			if (attempts <= 2) throw errno('EPERM');
			realRename(from, to);
		};
		write();
		expect(attempts).toBe(3);
		expect(getAllHistory(tempDir)).toHaveLength(1);
	});

	test('a permanent lock on the history file fails the write and frees the lock', () => {
		let attempts = 0;
		atomicInternals.renameSync = () => {
			attempts += 1;
			throw errno('EPERM');
		};
		expect(() => append()).toThrow(
			'Failed to write test history: EPERM: injected',
		);
		expect(attempts).toBe(ATTEMPTS);
		expect(fs.existsSync(lock)).toBe(false);
		expect(temps()).toEqual([]);
	});

	test('a failed write also removes a temp file that is locked for a moment', () => {
		atomicInternals.renameSync = () => {
			throw errno('ENOSPC');
		};
		let attempts = 0;
		atomicInternals.unlinkSync = (target) => {
			attempts += 1;
			if (attempts <= 2) throw errno('EBUSY');
			realUnlink(target);
		};
		expect(() => append()).toThrow('ENOSPC: injected');
		expect(attempts).toBe(3);
		expect(temps()).toEqual([]);
	});

	test('a late writer does not publish the temp file of the new owner', () => {
		const names = () => getAllHistory(tempDir).map((r) => r.testName);
		let lateTemp = '';
		let afterLatePublish: string[] = [];
		atomicInternals.renameSync = (from, to) => {
			if (lateTemp === '') {
				// The late writer is blocked here until its lock is stale and a
				// second writer has taken over.
				lateTemp = String(from);
				const old = fs.statSync(lock).mtimeMs / 1000 - 61;
				fs.utimesSync(lock, old, old);
				append('new owner');
				return;
			}
			// The new owner has written its temp file. The late rename wins now.
			realRename(lateTemp, to);
			afterLatePublish = names();
			realRename(from, to);
		};
		append('late');
		expect(afterLatePublish).toEqual(['late']);
		expect(names()).toEqual(['new owner']);
		// The new owner has already released, so the late writer finds no lock.
		expectLostLockWarning();
		// A registered name with a writer token, so close can also find residue.
		const grammar = matchTempGrammar(path.basename(lateTemp));
		expect(grammar?.id).toBe('target-suffix-tmp-num-alnum');
	});

	test('only old temp files of the history are removed as abandoned', () => {
		append('one');
		const cache = path.dirname(lock);
		const history = path.join(cache, 'test-history.jsonl');
		const now = fs.statSync(history).mtimeMs / 1000;
		const abandoned = ['.tmp', '.tmp.12.0123456789ab'];
		const recent = '.tmp.13.0123456789ab';
		const kept = [recent, '.tmp.keep', '.bak'];
		for (const suffix of [...abandoned, ...kept]) {
			const file = path.join(cache, `test-history.jsonl${suffix}`);
			fs.writeFileSync(file, 'x');
			const mtime = now - (suffix === recent ? 29 : 31) * 60;
			fs.utimesSync(file, mtime, mtime);
		}
		append('two');
		const left = fs.readdirSync(cache).sort();
		expect(left).toEqual(
			['', ...kept].map((suffix) => `test-history.jsonl${suffix}`).sort(),
		);
	});
});
