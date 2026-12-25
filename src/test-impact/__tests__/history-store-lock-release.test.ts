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
 * The end of a history write: publish the file, then release the lock. A
 * scanner that holds either path for a moment must not cost a record, and a
 * lock that cannot be released must not stay unreported.
 */
describe('history-store publish and lock release under Windows locks', () => {
	const ATTEMPTS = 6;
	const realRm = fs.rmSync;
	const realRename = atomicInternals.renameSync;
	const realUnlink = atomicInternals.unlinkSync;
	const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
	const realValidate = historyInternals.validateProjectRoot;
	let tempDir: string;
	let lock: string;

	beforeEach(() => {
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
		fs.rmSync = realRm;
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

	test.each([
		'EBUSY',
		'EPERM',
		'EFAULT',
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

	test('other platforms try once and report the failure', () => {
		const seen = lockRelease('linux', 'EPERM', Number.POSITIVE_INFINITY);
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
		// A registered name with a writer token, so close can also find residue.
		const grammar = matchTempGrammar(path.basename(lateTemp));
		expect(grammar?.id).toBe('target-suffix-tmp-num-alnum');
	});

	test('only old temp files of the history are removed as abandoned', () => {
		append('one');
		const cache = path.dirname(lock);
		const history = path.join(cache, 'test-history.jsonl');
		const old = fs.statSync(history).mtimeMs / 1000 - 31 * 60;
		const abandoned = ['.tmp', '.tmp.12.0123456789ab'];
		const kept = ['.tmp.13.0123456789ab', '.tmp.keep', '.bak'];
		for (const suffix of [...abandoned, ...kept]) {
			const file = path.join(cache, `test-history.jsonl${suffix}`);
			fs.writeFileSync(file, 'x');
			if (suffix !== kept[0]) fs.utimesSync(file, old, old);
		}
		append('two');
		const left = fs.readdirSync(cache).sort();
		expect(left).toEqual(
			['', ...kept].map((suffix) => `test-history.jsonl${suffix}`).sort(),
		);
	});
});
