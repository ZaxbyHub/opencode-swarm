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
} from '../../test-impact/history-store.js';

describe('history-store', () => {
	let tempDir: string;
	let savedValidateProjectRoot: typeof historyInternals.validateProjectRoot;

	beforeEach(() => {
		// Isolate lock behavior from project markers above the temp directory.
		savedValidateProjectRoot = historyInternals.validateProjectRoot;
		historyInternals.validateProjectRoot = () => {};

		// Create a unique temp directory for each test
		tempDir = canonicalMkdtemp('history-store-test-');
	});

	afterEach(() => {
		historyInternals.validateProjectRoot = savedValidateProjectRoot;
		// Clean up temp directory
		safeRmRecursive(tempDir);
	});

	describe('file I/O with real temp files', () => {
		describe('writer lock contention', () => {
			const lock = () =>
				path.join(tempDir, '.swarm', 'cache', 'test-history.jsonl.write-lock');

			function appendWithFault(
				platform: NodeJS.Platform,
				code: string,
				beforeRetry?: () => void,
			) {
				const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
				const mkdir = fs.mkdirSync;
				let attempts = 0;
				try {
					Object.defineProperty(process, 'platform', { value: platform });
					fs.mkdirSync = ((...args: Parameters<typeof mkdir>) => {
						const [target, options] = args;
						if (target === lock()) {
							if (++attempts === 1)
								throw Object.assign(new Error(code), { code });
							if (attempts === 2) beforeRetry?.();
						}
						return mkdir(target, options);
					}) as typeof mkdir;
					appendTestRun(
						{
							timestamp: new Date().toISOString(),
							taskId: 'lock',
							testFile: 'a.test.ts',
							testName: 'writer',
							result: 'pass',
							durationMs: 1,
							changedFiles: [],
						},
						tempDir,
					);
					return attempts;
				} finally {
					fs.mkdirSync = mkdir;
					Object.defineProperty(process, 'platform', original);
				}
			}

			test('Windows EPERM without a lock directory remains fatal', () => {
				fs.mkdirSync(path.dirname(lock()), { recursive: true });
				const attempt = () => appendWithFault('win32', 'EPERM');
				expect(attempt).toThrow('Failed to acquire test history lock: EPERM');
				fs.writeFileSync(lock(), 'not a directory');
				expect(attempt).toThrow('Failed to acquire test history lock: EPERM');
				expect(fs.readFileSync(lock(), 'utf8')).toBe('not a directory');
			});

			test('other permission failures stay fatal even with an existing lock', () => {
				fs.mkdirSync(lock(), { recursive: true });
				expect(() => appendWithFault('linux', 'EPERM')).toThrow(
					'Failed to acquire test history lock: EPERM',
				);
				expect(() => appendWithFault('win32', 'EACCES')).toThrow(
					'Failed to acquire test history lock: EACCES',
				);
			});

			test('Windows contention retains the deadline and leaves a live lock alone', () => {
				fs.mkdirSync(lock(), { recursive: true });
				let restoreClock: (() => void) | undefined;
				try {
					expect(() =>
						appendWithFault('win32', 'EPERM', () => {
							restoreClock = freezeClock({ fixedNow: Date.now() + 5_001 });
						}),
					).toThrow('Timed out waiting for test history lock');
				} finally {
					restoreClock?.();
				}
				expect(fs.existsSync(lock())).toBe(true);
				expect(getAllHistory(tempDir)).toHaveLength(0);
			});

			test('Windows EPERM on a stale directory still requires fresh acquisition', () => {
				fs.mkdirSync(lock(), { recursive: true });
				fs.utimesSync(lock(), 1, 1);
				expect(appendWithFault('win32', 'EPERM')).toBe(2);
				expect(getAllHistory(tempDir)).toHaveLength(1);
			});

			test('Windows EPERM does not reap a fresh successor to a stale lock', () => {
				fs.mkdirSync(lock(), { recursive: true });
				fs.utimesSync(lock(), 1, 1);
				const mkdir = fs.mkdirSync;
				const lstat = fs.lstatSync;
				let restoreClock: (() => void) | undefined;
				let replaced = false;
				try {
					fs.lstatSync = ((target: fs.PathLike, options?: fs.StatOptions) => {
						const snapshot = lstat(target, options);
						if (target === lock() && !replaced) {
							replaced = true;
							fs.rmdirSync(lock());
							mkdir(lock());
						}
						return snapshot;
					}) as typeof lstat;
					expect(() =>
						appendWithFault('win32', 'EPERM', () => {
							restoreClock = freezeClock({ fixedNow: Date.now() + 5_001 });
						}),
					).toThrow('Timed out waiting for test history lock');
				} finally {
					fs.lstatSync = lstat;
					restoreClock?.();
				}
				expect(replaced).toBe(true);
				expect(fs.existsSync(lock())).toBe(true);
				expect(getAllHistory(tempDir)).toHaveLength(0);
			});

			test('Windows EPERM waits for the owner to release before acquiring', () => {
				fs.mkdirSync(lock(), { recursive: true });
				const attempts = appendWithFault('win32', 'EPERM', () => {
					expect(getAllHistory(tempDir)).toHaveLength(0);
					fs.rmdirSync(lock());
				});
				expect(attempts).toBe(2);
				expect(getAllHistory(tempDir)).toHaveLength(1);
				expect(fs.existsSync(lock())).toBe(false);
			});
		});
	});
});
