/**
 * #4366: on Windows a short EPERM or EBUSY on the receipt lock file is waited
 * out inside the lock budget. A lasting error keeps its own text and code.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	type ReceiptLedgerPaths,
	resolveReceiptLedgerPaths,
	withReceiptLedgerLock,
} from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

const cleanups: Array<() => void> = [];
const original = { ..._internals };

afterEach(() => {
	Object.assign(_internals, original);
	while (cleanups.length > 0) cleanups.pop()?.();
});

function project(): { directory: string; paths: ReceiptLedgerPaths } {
	const fixture = createSafeTestDir('receipt-lock-transient-');
	cleanups.push(fixture.cleanup);
	fs.mkdirSync(path.join(fixture.dir, '.git'));
	const paths = resolveReceiptLedgerPaths(fixture.dir);
	fs.mkdirSync(paths.swarmDir);
	_internals.platform = () => 'win32';
	// A slow computer must not use up the wait. Tests that wait for the limit
	// set a shorter one.
	_internals.lockTimeoutMs = 20_000;
	return { directory: fixture.dir, paths };
}

function writeOwner(
	paths: ReceiptLedgerPaths,
	token: string,
	pid: number,
): void {
	fs.writeFileSync(
		paths.lockTarget,
		`${JSON.stringify({
			owner_token: token,
			pid,
			created_at_ms: 1_700_000_000_000,
			root_identity: paths.root,
		})}\n`,
	);
}

function lockError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: injected lock failure`), { code });
}

type Operation = 'openLock' | 'readLockFile' | 'stat' | 'rename' | 'rm';

/** Fail the first `times` calls of one lock file operation. */
function failFirst(operation: Operation, code: string, times: number) {
	const calls = { count: 0 };
	const run = original[operation] as (...args: unknown[]) => Promise<unknown>;
	Object.assign(_internals, {
		[operation]: async (...args: unknown[]) => {
			calls.count += 1;
			if (calls.count <= times) throw lockError(code);
			return await run(...args);
		},
	});
	return calls;
}

function leftovers(paths: ReceiptLedgerPaths): string[] {
	return fs
		.readdirSync(paths.swarmDir)
		.filter((name) => name.includes('.recovering') || name.endsWith('.lock'));
}

describe('receipt lock: short Windows errors (#4366)', () => {
	for (const code of ['EPERM', 'EBUSY']) {
		test(`waits out ${code} when it opens the lock file`, async () => {
			const { directory, paths } = project();
			const calls = failFirst('openLock', code, 2);

			expect(await withReceiptLedgerLock(directory, async () => 'done')).toBe(
				'done',
			);
			expect(calls.count).toBe(3);
			expect(fs.existsSync(paths.lockTarget)).toBe(false);
		});
	}

	for (const operation of ['stat', 'readLockFile', 'rename', 'rm'] as const) {
		test(`waits out EPERM from ${operation} while it recovers a dead lock`, async () => {
			const { directory, paths } = project();
			if (operation === 'stat') {
				// Only a lock without a readable owner is judged by its age.
				fs.writeFileSync(paths.lockTarget, '');
				fs.utimesSync(paths.lockTarget, 1_700_000_000, 1_700_000_000);
			} else {
				writeOwner(paths, 'dead-owner', 999_999);
			}
			_internals.isProcessAlive = async (pid) => pid === process.pid;
			const calls = failFirst(operation, 'EPERM', 1);

			expect(await withReceiptLedgerLock(directory, async () => 'done')).toBe(
				'done',
			);
			expect(calls.count).toBeGreaterThan(1);
			expect(leftovers(paths)).toEqual([]);
		});
	}

	for (const operation of ['stat', 'readLockFile'] as const) {
		test(`waits out EPERM from ${operation} after the claim`, async () => {
			const { directory, paths } = project();
			writeOwner(paths, 'dead-owner', 999_999);
			_internals.isProcessAlive = async (pid) => pid === process.pid;
			const run = original[operation] as (file: string) => Promise<unknown>;
			let claimed = 0;
			Object.assign(_internals, {
				[operation]: async (file: string) => {
					if (file.endsWith('.recovering')) {
						claimed += 1;
						if (claimed === 1) throw lockError('EPERM');
					}
					return await run(file);
				},
			});

			expect(await withReceiptLedgerLock(directory, async () => 'done')).toBe(
				'done',
			);
			expect(claimed).toBe(2);
			expect(leftovers(paths)).toEqual([]);
		});
	}

	test('a wait during the claim never moves the lock of a new live holder', async () => {
		const { directory, paths } = project();
		_internals.lockTimeoutMs = 2_000;
		writeOwner(paths, 'dead-owner', 999_999);
		_internals.isProcessAlive = async (pid) => pid === process.pid;
		let renames = 0;
		_internals.rename = async (from, to) => {
			renames += 1;
			if (renames === 1) {
				// Another process recovers the dead lock and takes it.
				writeOwner(paths, 'new-live-holder', process.pid);
				throw lockError('EPERM');
			}
			await original.rename(from, to);
		};

		const started = performance.now();
		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ code: 'lock_timeout' });
		expect(performance.now() - started).toBeLessThan(10_000);
		expect(renames).toBe(1);
		expect(fs.readFileSync(paths.lockTarget, 'utf8')).toContain(
			'new-live-holder',
		);
	});

	test('a wait during restore never replaces a successor lock', async () => {
		const { paths } = project();
		writeOwner(paths, 'first-owner', 999_999);
		let alive = false;
		_internals.isProcessAlive = async () => alive;
		// The claimed lock turns out to be live, so recovery must put it back.
		_internals.afterRecoveryRename = async () => {
			alive = true;
		};
		let renames = 0;
		_internals.rename = async (from, to) => {
			renames += 1;
			if (renames === 2) {
				writeOwner(paths, 'successor-owner', process.pid);
				throw lockError('EPERM');
			}
			await original.rename(from, to);
		};

		await expect(_internals.recoverLockIfSafe(paths)).rejects.toMatchObject({
			code: 'store_unavailable',
		});
		expect(renames).toBe(2);
		expect(fs.readFileSync(paths.lockTarget, 'utf8')).toContain(
			'successor-owner',
		);
	});

	test('a claimed lock that proves to be live is put back', async () => {
		const { paths } = project();
		writeOwner(paths, 'live-after-all', 999_999);
		let alive = false;
		_internals.isProcessAlive = async () => alive;
		_internals.afterRecoveryRename = async () => {
			alive = true;
		};
		let renames = 0;
		_internals.rename = async (from, to) => {
			renames += 1;
			if (renames === 2) throw lockError('EPERM');
			await original.rename(from, to);
		};

		await _internals.recoverLockIfSafe(paths);
		expect(renames).toBe(3);
		expect(fs.readFileSync(paths.lockTarget, 'utf8')).toContain(
			'live-after-all',
		);
		expect(leftovers(paths)).toEqual([path.basename(paths.lockTarget)]);
	});

	test('an old age is never paired with the empty lock of a new holder', async () => {
		const { paths } = project();
		fs.writeFileSync(paths.lockTarget, '');
		fs.utimesSync(paths.lockTarget, 1_700_000_000, 1_700_000_000);
		let looks = 0;
		// A new holder replaces the old lock after the first look at it.
		const replaceAfterFirstLook = () => {
			looks += 1;
			if (looks > 1) return;
			fs.rmSync(paths.lockTarget);
			fs.writeFileSync(paths.lockTarget, '');
		};
		_internals.readLockFile = async (file) => {
			const content = await original.readLockFile(file);
			replaceAfterFirstLook();
			return content;
		};
		_internals.stat = async (file) => {
			const info = await original.stat(file);
			replaceAfterFirstLook();
			return info;
		};
		let renames = 0;
		_internals.rename = async (from, to) => {
			renames += 1;
			await original.rename(from, to);
		};

		await _internals.recoverLockIfSafe(paths);
		expect(looks).toBe(2);
		expect(renames).toBe(0);
	});
});

describe('receipt lock: lasting errors stay store errors (#4366)', () => {
	test('an EPERM that lasts for the full budget keeps its own text', async () => {
		const { directory } = project();
		_internals.lockTimeoutMs = 2_000;
		const calls = failFirst('openLock', 'EPERM', Number.POSITIVE_INFINITY);
		let ran = false;

		await expect(
			withReceiptLedgerLock(directory, async () => {
				ran = true;
			}),
		).rejects.toMatchObject({
			code: 'store_unavailable',
			message: 'EPERM: injected lock failure',
		});
		expect(calls.count).toBeGreaterThan(1);
		expect(ran).toBe(false);
	});

	test('a lasting EPERM in lock recovery is not reported as lock_timeout', async () => {
		const { directory, paths } = project();
		_internals.lockTimeoutMs = original.lockTimeoutMs;
		writeOwner(paths, 'dead-owner', 999_999);
		_internals.isProcessAlive = async () => false;
		failFirst('rename', 'EPERM', Number.POSITIVE_INFINITY);

		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({
			code: 'store_unavailable',
			message: 'EPERM: injected lock failure',
		});
	});

	test('a lasting EPERM after a recovered lock is not reported as lock_timeout', async () => {
		const { directory, paths } = project();
		_internals.lockTimeoutMs = 2_000;
		writeOwner(paths, 'dead-owner', 999_999);
		_internals.isProcessAlive = async () => false;
		let attempts = 0;
		_internals.openLock = async (lockPath) => {
			attempts += 1;
			if (attempts > 1) throw lockError('EPERM');
			return await original.openLock(lockPath);
		};

		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({
			code: 'store_unavailable',
			message: 'EPERM: injected lock failure',
		});
		expect(attempts).toBeGreaterThan(1);
		expect(leftovers(paths)).toEqual([]);
	});

	test('recovery gets the deadline of the call', async () => {
		const { directory, paths } = project();
		_internals.lockTimeoutMs = 200;
		writeOwner(paths, 'live-owner', process.pid);
		_internals.isProcessAlive = async () => true;
		const deadlines = new Set<number | undefined>();
		_internals.recoverLockIfSafe = async (lockPaths, deadline) => {
			deadlines.add(deadline);
			await original.recoverLockIfSafe(lockPaths, deadline);
		};
		const latest = performance.now();
		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ code: 'lock_timeout' });
		expect(deadlines.size).toBe(1);
		expect([...deadlines][0]).toBeGreaterThan(latest);
	});

	for (const kind of ['dead', 'abandoned'] as const) {
		for (const operation of ['stat', 'readLockFile', 'rm'] as const) {
			test(`a passed deadline ends the wait for ${operation} of a claimed ${kind} lock`, async () => {
				const { directory, paths } = project();
				if (kind === 'dead') {
					writeOwner(paths, 'dead-owner', 999_999);
				} else {
					_internals.rm = async () => {
						throw lockError('EIO');
					};
					await withReceiptLedgerLock(directory, async () => undefined);
					_internals.rm = original.rm;
				}
				_internals.isProcessAlive = async () => kind === 'abandoned';
				const run = original[operation] as (file: string) => Promise<unknown>;
				let claimed = 0;
				Object.assign(_internals, {
					[operation]: async (file: string) => {
						if (!file.endsWith('.recovering')) return await run(file);
						claimed += 1;
						throw lockError('EPERM');
					},
				});

				await expect(
					_internals.recoverLockIfSafe(paths, performance.now() - 1),
				).rejects.toMatchObject({ code: 'EPERM' });
				expect(claimed).toBe(1);
				expect(fs.existsSync(paths.lockTarget)).toBe(false);
			});
		}
	}

	test('other platforms and other errors fail at the first attempt', async () => {
		const { directory } = project();
		_internals.platform = () => 'linux';
		const onLinux = failFirst('openLock', 'EPERM', 1);
		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({
			code: 'store_unavailable',
			message: 'EPERM: injected lock failure',
		});
		expect(onLinux.count).toBe(1);

		_internals.platform = () => 'win32';
		const noSpace = failFirst('openLock', 'ENOSPC', 1);
		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ code: 'store_unavailable' });
		expect(noSpace.count).toBe(1);
	});

	test('a short error at the end of a wait for a live holder is contention', async () => {
		const { directory, paths } = project();
		_internals.lockTimeoutMs = original.lockTimeoutMs;
		writeOwner(paths, 'live-owner', process.pid);
		let attempts = 0;
		_internals.openLock = async (lockPath) => {
			attempts += 1;
			if (attempts > 1) throw lockError('EPERM');
			return await original.openLock(lockPath);
		};

		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ code: 'lock_timeout' });
	});

	test('a holder that leaves during the wait still counts as contention', async () => {
		const { directory, paths } = project();
		_internals.lockTimeoutMs = 2_000;
		writeOwner(paths, 'live-owner', process.pid);
		let looks = 0;
		_internals.isProcessAlive = async () => {
			looks += 1;
			// The holder releases just after the second look at it.
			if (looks === 2) fs.rmSync(paths.lockTarget);
			return true;
		};
		_internals.openLock = async (lockPath) => {
			if (looks >= 2) throw lockError('EPERM');
			return await original.openLock(lockPath);
		};

		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ code: 'lock_timeout' });
		expect(looks).toBe(2);
	});

	test('a live holder still ends as lock_timeout', async () => {
		const { directory, paths } = project();
		_internals.lockTimeoutMs = original.lockTimeoutMs;
		writeOwner(paths, 'live-owner', process.pid);

		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ code: 'lock_timeout' });
		expect(fs.readFileSync(paths.lockTarget, 'utf8')).toContain('live-owner');
	});
});
