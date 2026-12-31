/**
 * #4366 AC3: a lock that its own process could not delete must not block the
 * later calls of that process for as long as it lives.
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
	const fixture = createSafeTestDir('receipt-lock-release-');
	cleanups.push(fixture.cleanup);
	fs.mkdirSync(path.join(fixture.dir, '.git'));
	// A slow computer must not use up the wait for the lock.
	_internals.lockTimeoutMs = 20_000;
	return {
		directory: fixture.dir,
		paths: resolveReceiptLedgerPaths(fixture.dir),
	};
}

function lockError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: injected lock failure`), { code });
}

describe('receipt lock release (#4366)', () => {
	test('a short EPERM on release leaves no lock file', async () => {
		const { directory, paths } = project();
		_internals.platform = () => 'win32';
		let calls = 0;
		_internals.rm = async (...args) => {
			calls += 1;
			if (calls === 1) throw lockError('EPERM');
			await original.rm(...args);
		};

		expect(await withReceiptLedgerLock(directory, async () => 1)).toBe(1);
		expect(calls).toBe(2);
		expect(fs.existsSync(paths.lockTarget)).toBe(false);
	});

	for (const platform of ['win32', 'linux'] as const) {
		test(`a failed release does not block the next call (${platform})`, async () => {
			const { directory, paths } = project();
			_internals.platform = () => platform;
			// This process is alive, so only the release record can free the lock.
			_internals.isProcessAlive = async () => true;
			_internals.rm = async () => {
				throw lockError('EPERM');
			};
			_internals.openLock = async (lockPath) => {
				const handle = await original.openLock(lockPath);
				_internals.lockTimeoutMs = 50;
				return handle;
			};
			expect(await withReceiptLedgerLock(directory, async () => 1)).toBe(1);
			expect(fs.existsSync(paths.lockTarget)).toBe(true);

			_internals.rm = original.rm;
			_internals.openLock = original.openLock;
			_internals.lockTimeoutMs = 20_000;
			expect(await withReceiptLedgerLock(directory, async () => 2)).toBe(2);
			expect(fs.existsSync(paths.lockTarget)).toBe(false);
		});
	}

	test('the release record frees only the lock that failed to release', async () => {
		const { directory, paths } = project();
		_internals.platform = () => 'linux';
		_internals.isProcessAlive = async () => true;
		_internals.rm = async () => {
			throw lockError('EPERM');
		};
		await withReceiptLedgerLock(directory, async () => undefined);
		_internals.rm = original.rm;

		_internals.lockTimeoutMs = original.lockTimeoutMs;
		// Another holder now owns the same path, under its own token.
		const holder = JSON.parse(fs.readFileSync(paths.lockTarget, 'utf8'));
		holder.owner_token = 'other-holder';
		fs.writeFileSync(paths.lockTarget, `${JSON.stringify(holder)}\n`);

		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ code: 'lock_timeout' });
		expect(fs.readFileSync(paths.lockTarget, 'utf8')).toContain('other-holder');
	});

	test('at most 32 abandoned locks are kept, the oldest goes first', async () => {
		_internals.isProcessAlive = async () => true;
		const projects = Array.from({ length: 33 }, () => project());
		_internals.rm = async () => {
			throw lockError('EIO');
		};
		for (const { directory } of projects) {
			await withReceiptLedgerLock(directory, async () => undefined);
		}
		_internals.rm = original.rm;

		for (const kept of [projects[1], projects[32]]) {
			expect(
				await withReceiptLedgerLock(kept.directory, async () => 'next'),
			).toBe('next');
		}
		_internals.lockTimeoutMs = 50;
		await expect(
			withReceiptLedgerLock(projects[0].directory, async () => undefined),
		).rejects.toMatchObject({ code: 'lock_timeout' });
	}, 60_000);

	test('a lock that was moved aside during its use does not block later calls', async () => {
		const { directory, paths } = project();
		_internals.isProcessAlive = async () => true;
		const aside = `${paths.lockTarget}.aside`;
		await withReceiptLedgerLock(directory, async () => {
			fs.renameSync(paths.lockTarget, aside);
		});
		fs.renameSync(aside, paths.lockTarget);

		expect(await withReceiptLedgerLock(directory, async () => 'next')).toBe(
			'next',
		);
		expect(fs.existsSync(paths.lockTarget)).toBe(false);
	});

	test('a lock that was moved aside during its delete does not block later calls', async () => {
		const { directory, paths } = project();
		_internals.isProcessAlive = async () => true;
		const aside = `${paths.lockTarget}.aside`;
		_internals.rm = async (...args) => {
			fs.renameSync(paths.lockTarget, aside);
			await original.rm(...args);
		};
		await withReceiptLedgerLock(directory, async () => undefined);
		_internals.rm = original.rm;
		fs.renameSync(aside, paths.lockTarget);

		expect(await withReceiptLedgerLock(directory, async () => 'next')).toBe(
			'next',
		);
		expect(fs.existsSync(paths.lockTarget)).toBe(false);
	});

	test('only one call of the process may recover an abandoned lock', async () => {
		const { directory, paths } = project();
		_internals.isProcessAlive = async () => true;
		_internals.rm = async () => {
			throw lockError('EIO');
		};
		await withReceiptLedgerLock(directory, async () => undefined);
		_internals.rm = original.rm;

		let renames = 0;
		_internals.rename = async (from, to) => {
			renames += 1;
			// A second call reads the same lock while the first one claims it.
			if (renames === 1) await _internals.recoverLockIfSafe(paths);
			await original.rename(from, to);
		};
		expect(await withReceiptLedgerLock(directory, async () => 'next')).toBe(
			'next',
		);
		expect(renames).toBe(1);
	});

	test('a late read of an abandoned lock never moves the next live lock', async () => {
		const { directory, paths } = project();
		_internals.isProcessAlive = async () => true;
		_internals.rm = async () => {
			throw lockError('EIO');
		};
		await withReceiptLedgerLock(directory, async () => undefined);
		_internals.rm = original.rm;
		const abandoned = fs.readFileSync(paths.lockTarget, 'utf8');
		const live = JSON.stringify({
			...JSON.parse(abandoned),
			owner_token: 'next-live-holder',
		});
		fs.writeFileSync(paths.lockTarget, live);

		let reads = 0;
		_internals.readLockFile = async (lockPath) => {
			reads += 1;
			return reads === 1 ? abandoned : await original.readLockFile(lockPath);
		};
		let renames = 0;
		_internals.rename = async (from, to) => {
			renames += 1;
			await original.rename(from, to);
		};
		await _internals.recoverLockIfSafe(paths);
		expect(renames).toBe(0);
		expect(fs.readFileSync(paths.lockTarget, 'utf8')).toBe(live);
	});

	test('a failed recovery leaves the abandoned lock recoverable', async () => {
		const { directory } = project();
		_internals.isProcessAlive = async () => true;
		_internals.rm = async () => {
			throw lockError('EIO');
		};
		await withReceiptLedgerLock(directory, async () => undefined);
		_internals.rm = original.rm;

		_internals.rename = async () => {
			throw lockError('EIO');
		};
		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ message: 'EIO: injected lock failure' });
		_internals.rename = original.rename;
		expect(await withReceiptLedgerLock(directory, async () => 'next')).toBe(
			'next',
		);
	});

	test('concurrent calls take turns after a failed release', async () => {
		const { directory, paths } = project();
		_internals.isProcessAlive = async () => true;
		_internals.rm = async () => {
			throw lockError('EIO');
		};
		await withReceiptLedgerLock(directory, async () => undefined);
		_internals.rm = original.rm;

		let holders = 0;
		let most = 0;
		const call = () =>
			withReceiptLedgerLock(directory, async () => {
				holders += 1;
				most = Math.max(most, holders);
				await new Promise((resolve) => setTimeout(resolve, 5));
				holders -= 1;
			});
		const results = await Promise.allSettled([call(), call(), call()]);
		expect(results.map((result) => result.status)).toEqual([
			'fulfilled',
			'fulfilled',
			'fulfilled',
		]);
		expect(most).toBe(1);
		expect(fs.existsSync(paths.lockTarget)).toBe(false);
	});

	test('a lock file that was not fully written is removed', async () => {
		const { directory, paths } = project();
		let opened = 0;
		_internals.openLock = async (lockPath) => {
			opened += 1;
			const handle = await original.openLock(lockPath);
			if (opened === 1) {
				handle.write = async () => {
					throw lockError('ENOSPC');
				};
			}
			return handle;
		};

		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({
			code: 'store_unavailable',
			message: 'ENOSPC: injected lock failure',
		});
		expect(fs.existsSync(paths.lockTarget)).toBe(false);
	});

	test('cleanup of a partial lock keeps the new lock of another holder', async () => {
		const { directory, paths } = project();
		_internals.openLock = async (lockPath) => {
			const handle = await original.openLock(lockPath);
			const close = handle.close.bind(handle);
			handle.write = async () => {
				throw lockError('ENOSPC');
			};
			handle.close = async () => {
				await close();
				// Another holder has just created its own, still empty lock file.
				fs.renameSync(lockPath, `${lockPath}.aside`);
				fs.writeFileSync(lockPath, '');
			};
			return handle;
		};

		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ message: 'ENOSPC: injected lock failure' });
		expect(fs.existsSync(`${paths.lockTarget}.aside`)).toBe(true);
		expect(fs.existsSync(paths.lockTarget)).toBe(true);
	});

	for (const failures of [1, Number.POSITIVE_INFINITY]) {
		test(`a failed stat of the new lock file leaves no lock (${failures})`, async () => {
			const { directory, paths } = project();
			let stats = 0;
			_internals.openLock = async (lockPath) => {
				const handle = await original.openLock(lockPath);
				const run = handle.stat.bind(handle) as () => Promise<fs.Stats>;
				handle.stat = (async () => {
					stats += 1;
					if (stats <= failures) throw lockError('EIO');
					return await run();
				}) as typeof handle.stat;
				return handle;
			};

			const call = withReceiptLedgerLock(directory, async () => 'done');
			if (failures === 1) expect(await call).toBe('done');
			else {
				await expect(call).rejects.toMatchObject({
					message: 'EIO: injected lock failure',
				});
			}
			expect(stats).toBe(2);
			expect(fs.existsSync(paths.lockTarget)).toBe(false);
		});
	}

	test('a failure after the lock file was created leaves no lock', async () => {
		const { directory, paths } = project();
		let opened = 0;
		_internals.openLock = async (lockPath) => {
			opened += 1;
			const handle = await original.openLock(lockPath);
			if (opened === 1) {
				handle.sync = async () => {
					throw lockError('EIO');
				};
			}
			return handle;
		};

		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({
			code: 'store_unavailable',
			message: 'EIO: injected lock failure',
		});
		expect(fs.existsSync(paths.lockTarget)).toBe(false);
		expect(await withReceiptLedgerLock(directory, async () => 'next')).toBe(
			'next',
		);
	});
});
