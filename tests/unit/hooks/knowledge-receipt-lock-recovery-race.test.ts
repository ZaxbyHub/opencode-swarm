/**
 * #4388 AC1: several calls find the same unused receipt lock. The lock of the
 * next live owner must stay in place at every moment. Each test forces one
 * order of the steps.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import {
	_internals,
	withReceiptLedgerLock,
} from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import {
	DEAD_PID,
	holdLock,
	holdRight,
	type LockProject,
	listing,
	lockError,
	lockProject,
	lockToken,
	makeOld,
	original,
	ownerRecord,
	RIGHT,
	resetReceiptLockTest,
	sleep,
	writeOwner,
} from '../../helpers/receipt-lock-4388.js';
import { waitFor } from '../../helpers/wait-for.js';

afterEach(resetReceiptLockTest);

/** Record every rename that takes the lock of the present live owner away. */
function watchLiveLock({ paths }: LockProject) {
	const seen = { live: null as string | null, renames: 0, gaps: 0 };
	_internals.rename = async (from, to) => {
		seen.renames += 1;
		await original.rename(from, to);
		if (seen.live !== null && lockToken(paths) !== seen.live) seen.gaps += 1;
	};
	return seen;
}

describe('receipt lock recovery: forced orders (#4388)', () => {
	for (const competitors of [2, 3]) {
		test(`a late recovery leaves the next live lock in place (${competitors} competitors)`, async () => {
			const project = lockProject();
			const { directory, paths } = project;
			const seen = watchLiveLock(project);
			writeOwner(paths, 'dead-owner', DEAD_PID);

			// The late calls have read the dead owner and wait here.
			let waiting = 0;
			let goOn: () => void = () => undefined;
			const gate = new Promise<void>((resolve) => {
				goOn = resolve;
			});
			_internals.isProcessAlive = async (pid) => {
				waiting += 1;
				if (waiting < competitors) await gate;
				return pid === process.pid;
			};
			const late = Array.from({ length: competitors - 1 }, () =>
				_internals.recoverLockIfSafe(paths),
			);
			await waitFor(() => waiting === competitors - 1, 20_000, 'late calls');

			await _internals.recoverLockIfSafe(paths);
			const next = await holdLock(directory);
			seen.live = lockToken(paths);
			expect(seen.live).not.toBeNull();
			goOn();
			await Promise.all(late);

			expect(seen.gaps).toBe(0);
			expect(seen.renames).toBe(1);
			expect(lockToken(paths)).toBe(seen.live);
			await next.release();
			expect(listing(paths)).toEqual([RIGHT]);
		});
	}

	test('nobody else recovers between the last check and the rename', async () => {
		const project = lockProject();
		const { paths } = project;
		writeOwner(paths, 'dead-owner', DEAD_PID);
		const seen = watchLiveLock(project);
		const rename = _internals.rename;
		let first = true;
		_internals.rename = async (from, to) => {
			if (first) {
				first = false;
				await _internals.recoverLockIfSafe(paths);
				// The other call must not have freed the path for a new owner.
				if (!fs.existsSync(paths.lockTarget)) {
					writeOwner(paths, 'next-live-owner', process.pid);
					seen.live = 'next-live-owner';
				}
			}
			await rename(from, to);
		};

		await _internals.recoverLockIfSafe(paths);
		expect(seen).toEqual({ live: null, renames: 1, gaps: 0 });
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('a lock that changed during its inspection is not moved', async () => {
		const project = lockProject();
		const { paths } = project;
		const seen = watchLiveLock(project);
		fs.writeFileSync(paths.lockTarget, '');
		makeOld(paths.lockTarget);
		let reads = 0;
		_internals.readLockFile = async (file) => {
			reads += 1;
			const content = await original.readLockFile(file);
			if (reads === 2) {
				// The empty lock was read twice. Now a live owner has its own lock,
				// and this call stalls until that lock is old too.
				fs.rmSync(paths.lockTarget);
				writeOwner(paths, 'next-live-owner', process.pid);
				fs.utimesSync(paths.lockTarget, 1_700_000_100, 1_700_000_100);
				seen.live = 'next-live-owner';
			}
			return content;
		};

		await _internals.recoverLockIfSafe(paths);
		expect(reads).toBe(2);
		expect(seen).toEqual({ live: 'next-live-owner', renames: 0, gaps: 0 });
		expect(listing(paths)).toEqual(['knowledge-receipts-v2.lock', RIGHT]);
	});

	test('an old unreadable lock is still recovered', async () => {
		const { directory, paths } = lockProject();
		fs.writeFileSync(paths.lockTarget, '{"owner_token":');
		makeOld(paths.lockTarget);
		expect(await withReceiptLedgerLock(directory, async () => 'done')).toBe(
			'done',
		);
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('a lock of this process that was not deleted also needs the right', async () => {
		const project = lockProject();
		const { directory, paths } = project;
		_internals.rm = async () => {
			throw lockError('EIO');
		};
		await withReceiptLedgerLock(directory, async () => undefined);
		_internals.rm = original.rm;
		const token = lockToken(paths);

		// Another process is about to move this lock. If this call freed the path
		// now, that process would move the lock of the next owner.
		const other = holdRight(paths);
		expect(other).not.toBeNull();
		await _internals.recoverLockIfSafe(paths);
		expect(lockToken(paths)).toBe(token);

		other?.release();
		expect(await withReceiptLedgerLock(directory, async () => 'next')).toBe(
			'next',
		);
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('calls of one process take turns after a crash', async () => {
		const { directory, paths } = lockProject();
		writeOwner(paths, 'dead-owner', DEAD_PID);
		let holders = 0;
		let most = 0;
		const call = () =>
			withReceiptLedgerLock(directory, async () => {
				holders += 1;
				most = Math.max(most, holders);
				await sleep(5);
				holders -= 1;
			});
		await Promise.all(Array.from({ length: 6 }, call));
		expect(most).toBe(1);
		expect(listing(paths)).toEqual([RIGHT]);
	});
});

describe('receipt lock: a creator that stalls before its write (#4388)', () => {
	/** Run `during` between the create and the write of the first lock file. */
	function stallFirstCreation(during: () => Promise<void>): void {
		let first = true;
		_internals.openLock = async (file) => {
			const handle = await original.openLock(file);
			if (!first) return handle;
			first = false;
			const write = handle.write.bind(handle) as (
				...args: unknown[]
			) => Promise<unknown>;
			handle.write = (async (...args: unknown[]) => {
				await during();
				return await write(...args);
			}) as unknown as typeof handle.write;
			return handle;
		};
	}

	test('it is not a holder after its file was recovered', async () => {
		const { directory, paths } = lockProject();
		let next: Awaited<ReturnType<typeof holdLock>> | undefined;
		stallFirstCreation(async () => {
			makeOld(paths.lockTarget);
			await _internals.recoverLockIfSafe(paths);
			next = await holdLock(directory);
		});
		let ran = false;
		const stalled = withReceiptLedgerLock(directory, async () => {
			ran = true;
		});
		await waitFor(() => next !== undefined, 20_000, 'the next holder');
		const live = lockToken(paths);
		await sleep(100);
		expect(ran).toBe(false);
		expect(lockToken(paths)).toBe(live);

		// It waits like any other call and gets the lock later.
		await next?.release();
		await stalled;
		expect(ran).toBe(true);
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('its next lock is not open to other calls of the process', async () => {
		const { directory, paths } = lockProject();
		// The first lock file is gone, so its token counts as abandoned.
		stallFirstCreation(async () => fs.rmSync(paths.lockTarget));
		let looks = 0;
		_internals.recoverLockIfSafe = async (...args) => {
			await original.recoverLockIfSafe(...args);
			looks += 1;
		};
		let holders = 0;
		let most = 0;
		const work = async (during?: () => Promise<void>) => {
			holders += 1;
			most = Math.max(most, holders);
			await during?.();
			holders -= 1;
		};
		let second: Promise<void> | undefined;
		await withReceiptLedgerLock(directory, () =>
			work(async () => {
				second = withReceiptLedgerLock(directory, () => work());
				await waitFor(() => looks >= 3 || most > 1, 20_000, 'the second call');
			}),
		);
		await second;
		expect(most).toBe(1);
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('it gives up a file that a recovery can have chosen', async () => {
		const project = lockProject();
		const { directory, paths } = project;
		_internals.lockCreationLimitMs = 50;
		let attempts = 0;
		_internals.loadDatabaseCtor = () => {
			attempts += 1;
			return original.loadDatabaseCtor();
		};
		let ran = false;
		let ranBeforeMove: boolean | undefined;
		_internals.rename = async (from, to) => {
			// The recovery has made its decision. The creator now finishes: it
			// must ask for the right, and not work with this lock.
			await waitFor(() => ran || attempts > 1, 20_000, 'the creator');
			ranBeforeMove = ran;
			await original.rename(from, to);
		};
		let recovery: Promise<void> | undefined;
		stallFirstCreation(async () => {
			makeOld(paths.lockTarget);
			recovery = _internals.recoverLockIfSafe(paths);
			await waitFor(() => attempts === 1, 20_000, 'the recovery');
			await sleep(60);
		});

		await withReceiptLedgerLock(directory, async () => {
			ran = true;
		});
		await recovery;
		expect(ranBeforeMove).toBe(false);
		expect(ran).toBe(true);
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('it leaves an unfinished file to the age rule after the limit', async () => {
		const { directory, paths } = lockProject();
		_internals.lockCreationLimitMs = 50;
		// Another lock can have the same file identity by now.
		stallFirstCreation(async () => {
			await sleep(60);
			throw lockError('ENOSPC');
		});
		await expect(
			withReceiptLedgerLock(directory, async () => undefined),
		).rejects.toMatchObject({ message: 'ENOSPC: injected lock failure' });
		expect(fs.readFileSync(paths.lockTarget, 'utf8')).toBe('');

		makeOld(paths.lockTarget);
		expect(await withReceiptLedgerLock(directory, async () => 'next')).toBe(
			'next',
		);
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('a fast creation does not use the recovery right', async () => {
		const { directory, paths } = lockProject();
		let record = '';
		await withReceiptLedgerLock(directory, async () => {
			record = fs.readFileSync(paths.lockTarget, 'utf8');
		});
		// Released versions read this name and this format.
		const owner = JSON.parse(record);
		expect(Object.keys(owner)).toEqual(
			Object.keys(JSON.parse(ownerRecord(paths, 'token', 1))),
		);
		expect(owner.pid).toBe(process.pid);
		expect(listing(paths)).toEqual([]);
	});
});
