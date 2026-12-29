import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { safeRmRecursive } from '../../../tests/helpers/safe-test-dir.js';
import { freezeClock } from '../../../tests/helpers/test-clock.js';
import { canonicalMkdtemp } from '../../../tests/helpers/tmpdir.js';
import {
	appendTestRun,
	getAllHistory,
	_internals as historyInternals,
} from '../history-store.js';

/**
 * Windows answers `mkdir` with EPERM or EBUSY while the previous owner's lock
 * directory is being deleted. The directory is often gone before the store can
 * look at it, so "no lock visible" must be retried, but only briefly: a real
 * permission error looks the same.
 */
describe('history-store writer lock turnover on Windows', () => {
	const MAX_UNSEEN_DENIALS = 25;
	const realMkdir = fs.mkdirSync;
	const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
	const realValidate = historyInternals.validateProjectRoot;
	let tempDir: string;
	let lock: string;

	beforeEach(() => {
		historyInternals.validateProjectRoot = () => {};
		tempDir = canonicalMkdtemp('history-turnover-');
		lock = path.join(
			tempDir,
			'.swarm',
			'cache',
			'test-history.jsonl.write-lock',
		);
	});

	afterEach(() => {
		fs.mkdirSync = realMkdir;
		Object.defineProperty(process, 'platform', realPlatform);
		historyInternals.validateProjectRoot = realValidate;
		safeRmRecursive(tempDir);
	});

	/** `fault(n)` names the error code for lock attempt n, or lets it through. */
	function injectLockFaults(
		platform: NodeJS.Platform,
		fault: (attempt: number) => string | undefined,
	): { attempts: number } {
		const seen = { attempts: 0 };
		Object.defineProperty(process, 'platform', { value: platform });
		fs.mkdirSync = ((...args: Parameters<typeof realMkdir>) => {
			if (args[0] === lock) {
				seen.attempts += 1;
				const code = fault(seen.attempts);
				if (code) {
					throw Object.assign(new Error(`${code}: injected, mkdir`), { code });
				}
			}
			return realMkdir(...args);
		}) as typeof realMkdir;
		return seen;
	}

	function append(): void {
		appendTestRun(
			{
				timestamp: '2026-01-01T00:00:00.000Z',
				taskId: 'lock',
				testFile: 'a.test.ts',
				testName: 'writer',
				result: 'pass',
				durationMs: 1,
				changedFiles: [],
			},
			tempDir,
		);
	}

	test.each([
		'EPERM',
		'EBUSY',
	])('%s is retried when the lock directory has already gone', (code) => {
		const seen = injectLockFaults('win32', (n) => (n <= 3 ? code : undefined));
		append();
		expect(seen.attempts).toBe(4);
		expect(getAllHistory(tempDir)).toHaveLength(1);
		expect(fs.existsSync(lock)).toBe(false);
	});

	test('EBUSY with a visible lock waits for the owner, past the unseen limit', () => {
		realMkdir(lock, { recursive: true });
		const released = MAX_UNSEEN_DENIALS + 5;
		const seen = injectLockFaults('win32', (n) => {
			if (n < released) return 'EBUSY';
			fs.rmdirSync(lock);
			return undefined;
		});
		append();
		expect(seen.attempts).toBe(released);
		expect(getAllHistory(tempDir)).toHaveLength(1);
	});

	test('a permanent denial surfaces its own error after a bounded number of tries', () => {
		const seen = injectLockFaults('win32', () => 'EPERM');
		expect(append).toThrow(
			'Failed to acquire test history lock: EPERM: injected, mkdir',
		);
		expect(seen.attempts).toBe(MAX_UNSEEN_DENIALS + 1);
		expect(getAllHistory(tempDir)).toHaveLength(0);
	});

	test('a visible lock between denials restarts the denial count', () => {
		const contended = MAX_UNSEEN_DENIALS;
		const seen = injectLockFaults('win32', (n) => {
			if (n === contended) {
				realMkdir(lock);
				return 'EEXIST';
			}
			if (n === contended + 1) fs.rmdirSync(lock);
			return n < contended * 2 ? 'EPERM' : undefined;
		});
		append();
		expect(seen.attempts).toBe(contended * 2);
		expect(getAllHistory(tempDir)).toHaveLength(1);
	});

	test('a wait that ends on a denial reports both the timeout and the denial', () => {
		realMkdir(lock, { recursive: true });
		let restoreClock: (() => void) | undefined;
		try {
			injectLockFaults('win32', (n) => {
				if (n === 2) {
					restoreClock = freezeClock({ fixedNow: Date.now() + 5_001 });
				}
				return 'EPERM';
			});
			expect(append).toThrow(
				/Timed out waiting for test history lock: .*last error: EPERM: injected/,
			);
		} finally {
			restoreClock?.();
		}
		expect(fs.existsSync(lock)).toBe(true);
	});

	test.each([
		['linux', 'EPERM'],
		['darwin', 'EBUSY'],
		['win32', 'EACCES'],
	] as const)('%s %s fails on the first attempt', (platform, code) => {
		const seen = injectLockFaults(platform, () => code);
		expect(append).toThrow(`Failed to acquire test history lock: ${code}`);
		expect(seen.attempts).toBe(1);
	});
});
