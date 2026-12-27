import { dlopen } from 'bun:ffi';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
	clearDeferredWarnings,
	getDeferredWarnings,
} from '../../../src/services/warning-buffer';
import {
	appendTestRun,
	getAllHistory,
	_internals as historyInternals,
} from '../../../src/test-impact/history-store';
import {
	_internals as atomicInternals,
	renameSyncWithRetry,
	unlinkSyncWithRetry,
} from '../../../src/utils/atomic-write';
import { removeDirWithWindowsLockRetry } from '../../../src/utils/windows-lock-retry';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * The other lock tests inject error codes. These tests hold a real Windows
 * handle, so they show which codes Bun gives and that each retry list has them.
 * The handle closes after the first failed attempt: no timer, no second process.
 *
 * A failure on a code after a Bun update means that the comments in the source
 * and the retry lists need a new look.
 */
const NO_SHARING = 0;
const SHARE_READ = 1;
const SHARE_READ_WRITE = 1 | 2;
const SHARE_WRITE_DELETE = 2 | 4;

function holdOpen(target: string, share: number): () => void {
	const kernel32 = dlopen('kernel32.dll', {
		CreateFileW: {
			args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'],
			returns: 'i64',
		},
		CloseHandle: { args: ['i64'], returns: 'i32' },
	});
	const GENERIC_READ = 0x80000000;
	const OPEN_EXISTING = 3;
	const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000; // needed to open a folder
	const handle = kernel32.symbols.CreateFileW(
		Buffer.from(`${target}\0`, 'utf16le'),
		GENERIC_READ,
		share,
		null,
		OPEN_EXISTING,
		FILE_FLAG_BACKUP_SEMANTICS,
		null,
	);
	if (handle === -1n) {
		kernel32.close();
		throw new Error(`CreateFileW failed for ${target}`);
	}
	let open = true;
	return () => {
		if (!open) return;
		open = false;
		kernel32.symbols.CloseHandle(handle);
		kernel32.close();
	};
}

describe.skipIf(process.platform !== 'win32')('real Windows handles', () => {
	const realRm = fs.rmSync;
	const realRead = fs.readFileSync;
	const realRename = atomicInternals.renameSync;
	const realUnlink = atomicInternals.unlinkSync;
	const realValidate = historyInternals.validateProjectRoot;
	let dir: string;
	let release: () => void;
	let firstCode: string | undefined;

	beforeEach(() => {
		dir = canonicalMkdtemp('real-handle-');
		release = () => {};
		firstCode = undefined;
		historyInternals.validateProjectRoot = () => {};
		clearDeferredWarnings();
	});

	afterEach(() => {
		release();
		fs.rmSync = realRm;
		fs.readFileSync = realRead;
		atomicInternals.renameSync = realRename;
		atomicInternals.unlinkSync = realUnlink;
		historyInternals.validateProjectRoot = realValidate;
		clearDeferredWarnings();
		safeRmRecursive(dir);
	});

	/** Run a real call. The first failure sets the code and closes the handle. */
	function attempt<T>(call: () => T): T {
		try {
			return call();
		} catch (error) {
			firstCode ??= (error as NodeJS.ErrnoException).code;
			release();
			throw error;
		}
	}

	const append = (testName: string) =>
		appendTestRun(
			{
				timestamp: '2026-01-01T00:00:00.000Z',
				taskId: 'handle',
				testFile: 'a.test.ts',
				testName,
				result: 'pass',
				durationMs: 1,
				changedFiles: [],
			},
			dir,
		);
	const names = () => getAllHistory(dir).map((r) => r.testName);
	const history = () => path.join(dir, '.swarm', 'cache', 'test-history.jsonl');

	const folderCodes = [
		['no sharing', NO_SHARING, 'EFAULT'],
		['write and delete sharing', SHARE_WRITE_DELETE, 'EFAULT'],
		['read sharing', SHARE_READ, 'EBUSY'],
		['read and write sharing', SHARE_READ_WRITE, 'EBUSY'],
	] as const;

	test.each(
		folderCodes,
	)('rmSync ignores maxRetries for a folder open with %s', (_name, share, code) => {
		const target = path.join(dir, 'held');
		fs.mkdirSync(target);
		release = holdOpen(target, share);
		const started = performance.now();
		expect(() =>
			attempt(() =>
				fs.rmSync(target, {
					recursive: true,
					force: true,
					maxRetries: 3,
					retryDelay: 2_000,
				}),
			),
		).toThrow();
		// With working retries the call would wait at least 6 s.
		expect(performance.now() - started).toBeLessThan(3_000);
		expect(firstCode).toBe(code);
	});

	test.each(
		folderCodes,
	)('removeDirWithWindowsLockRetry removes a folder open with %s', async (_name, share, code) => {
		const target = path.join(dir, 'held');
		fs.mkdirSync(target);
		release = holdOpen(target, share);
		await removeDirWithWindowsLockRetry(target, () => true, 'untrusted', {
			platform: process.platform,
			rmSync: (...args) => attempt(() => realRm(...args)),
			collectGarbageBestEffort: () => {},
			sleep: async () => {},
		});
		expect(firstCode).toBe(code);
		expect(fs.existsSync(target)).toBe(false);
	});

	test.each(
		folderCodes,
	)('test history survives a lock folder open with %s', (_name, share, code) => {
		const lock = `${history()}.write-lock`;
		atomicInternals.renameSync = (from, to) => {
			realRename(from, to);
			atomicInternals.renameSync = realRename;
			release = holdOpen(lock, share);
		};
		fs.rmSync = ((target, options) =>
			attempt(() => realRm(target, options))) as typeof realRm;
		append('one');
		expect(firstCode).toBe(code);
		expect(fs.existsSync(lock)).toBe(false);
		append('two');
		expect(names()).toEqual(['one', 'two']);
		expect(getDeferredWarnings()).toEqual([]);
	});

	test('test history survives a lock folder that is only half deleted', () => {
		const lock = `${history()}.write-lock`;
		const held = path.join(lock, 'b');
		let before = 0;
		let after = 0;
		let left: string[] = [];
		atomicInternals.renameSync = (from, to) => {
			realRename(from, to);
			atomicInternals.renameSync = realRename;
			// An outside process puts files in the lock and keeps one open.
			for (const name of ['a', 'b'])
				fs.writeFileSync(path.join(lock, name), '');
			before = fs.statSync(lock).mtimeMs - 1_000;
			fs.utimesSync(lock, before / 1000, before / 1000);
			release = holdOpen(held, SHARE_READ_WRITE);
		};
		fs.rmSync = ((target, options) =>
			attempt(() => {
				try {
					realRm(target, options);
				} catch (error) {
					left = fs.readdirSync(lock);
					after = fs.statSync(lock).mtimeMs;
					throw error;
				}
			})) as typeof realRm;
		append('one');
		expect(firstCode).toBe('EBUSY');
		expect(left).toEqual(['b']);
		// The failed delete moved the timestamp of this writer's own lock.
		expect(after - before).toBeGreaterThan(500);
		expect(fs.existsSync(lock)).toBe(false);
		append('two');
		expect(names()).toEqual(['one', 'two']);
		expect(getDeferredWarnings()).toEqual([]);
	});

	test('test history survives a history file open with no sharing', () => {
		append('one');
		release = holdOpen(history(), NO_SHARING);
		// Each real call goes in the trace, so a failure names the step and code.
		const trace = [`bun ${Bun.version}`, `exists ${fs.existsSync(history())}`];
		let firstRefusal = '';
		const traced = <T>(step: string, call: () => T): T => {
			try {
				const result = attempt(call);
				const size =
					typeof result === 'string' || Buffer.isBuffer(result)
						? ` ${result.length}`
						: '';
				trace.push(`${step} ok${size}`);
				return result;
			} catch (error) {
				const { code } = error as NodeJS.ErrnoException;
				firstRefusal ||= `${step.split(' ')[0]} ${code}`;
				trace.push(`${step} ${code}`);
				throw error;
			}
		};
		fs.readFileSync = ((...args: Parameters<typeof realRead>) =>
			traced(`read ${path.basename(String(args[0]))}`, () =>
				realRead(...args),
			)) as typeof realRead;
		// Which call is refused first depends on the host. Development hosts
		// (Bun 1.3.13 and 1.3.14) refuse the read (EBUSY). The GitHub-hosted
		// Windows runner (Bun 1.3.13) allows the read and refuses the rename
		// (EPERM). The cause of the difference is not known. Both are retried.
		atomicInternals.renameSync = (from, to) =>
			traced(`rename to ${path.basename(to)}`, () => realRename(from, to));
		try {
			append('two');
		} catch (error) {
			throw new Error(`${error}; ${trace.join('; ')}`, { cause: error });
		}
		expect(['read EBUSY', 'rename EPERM'], trace.join('; ')).toContain(
			firstRefusal,
		);
		expect(names(), trace.join('; ')).toEqual(['one', 'two']);
	});

	test.each([
		['no sharing', NO_SHARING],
		['read and write sharing', SHARE_READ_WRITE],
	] as const)('unlinkSyncWithRetry removes a file open with %s', (_name, share) => {
		const target = path.join(dir, 'held.tmp');
		fs.writeFileSync(target, 'x');
		release = holdOpen(target, share);
		atomicInternals.unlinkSync = (file) => attempt(() => realUnlink(file));
		unlinkSyncWithRetry(target);
		expect(firstCode).toBe('EBUSY');
		expect(fs.existsSync(target)).toBe(false);
	});

	test('renameSyncWithRetry replaces a file that is open without delete sharing', () => {
		const target = path.join(dir, 'held.jsonl');
		const temp = `${target}.tmp`;
		fs.writeFileSync(target, 'old');
		fs.writeFileSync(temp, 'new');
		release = holdOpen(target, SHARE_READ_WRITE);
		atomicInternals.renameSync = (from, to) =>
			attempt(() => realRename(from, to));
		renameSyncWithRetry(temp, target);
		expect(firstCode).toBe('EPERM');
		expect(fs.readFileSync(target, 'utf-8')).toBe('new');
	});
});
