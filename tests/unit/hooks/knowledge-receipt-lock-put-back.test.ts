/**
 * #4388: a recovery that moved the wrong lock puts it back. Released versions
 * can still cause this. The step must never replace the lock of a new owner.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import {
	_internals,
	withReceiptLedgerLock,
} from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import {
	DEAD_PID,
	holdLock,
	LOCK,
	type LockProject,
	listing,
	lockError,
	lockProject,
	lockToken,
	original,
	RIGHT,
	resetReceiptLockTest,
	writeOwner,
} from '../../helpers/receipt-lock-4388.js';

let project: LockProject;

/** The recovery moves a dead lock that turns out to belong to a live owner. */
beforeEach(() => {
	project = lockProject();
	writeOwner(project.paths, 'moved-owner', DEAD_PID);
	let alive = false;
	_internals.isProcessAlive = async () => alive;
	_internals.afterRecoveryRename = async () => {
		alive = true;
	};
});
afterEach(resetReceiptLockTest);

const recover = () => _internals.recoverLockIfSafe(project.paths);
const otherFiles = () =>
	listing(project.paths).filter((name) => name !== RIGHT && name !== LOCK);

describe('receipt lock put-back (#4388)', () => {
	test('the same file comes back and no second name stays', async () => {
		const { paths } = project;
		const { ino } = fs.statSync(paths.lockTarget);
		await recover();
		expect(lockToken(paths)).toBe('moved-owner');
		expect(fs.statSync(paths.lockTarget).ino).toBe(ino);
		expect(otherFiles()).toEqual([]);
	});

	for (const code of ['ENOTSUP', 'EPERM', 'EISDIR', 'ENOSYS']) {
		test(`without hard links (${code}) the content comes back`, async () => {
			const { paths } = project;
			_internals.platform = () => 'linux';
			let links = 0;
			_internals.link = async () => {
				links += 1;
				throw lockError(code);
			};
			const before = fs.readFileSync(paths.lockTarget, 'utf8');
			await recover();
			expect(links).toBe(1);
			expect(fs.readFileSync(paths.lockTarget, 'utf8')).toBe(before);
			expect(otherFiles()).toEqual([]);
		});
	}

	test('a short EPERM on Windows is not a missing hard link support', async () => {
		const { paths } = project;
		_internals.platform = () => 'win32';
		const { ino } = fs.statSync(paths.lockTarget);
		let links = 0;
		_internals.link = async (from, to) => {
			links += 1;
			if (links <= 2) throw lockError('EPERM');
			await original.link(from, to);
		};
		await recover();
		expect(links).toBe(3);
		expect(fs.statSync(paths.lockTarget).ino).toBe(ino);
		expect(otherFiles()).toEqual([]);
	});

	for (const links of [true, false]) {
		test(`a new lock is never replaced (hard links: ${links})`, async () => {
			const { directory, paths } = project;
			let successor: Awaited<ReturnType<typeof holdLock>> | undefined;
			let token: string | null = null;
			const takeLock = async () => {
				successor = await holdLock(directory);
				token = lockToken(paths);
			};
			// The new owner comes at the last moment before the put-back.
			_internals.link = async (from, to) => {
				if (!links) throw lockError('ENOTSUP');
				await takeLock();
				await original.link(from, to);
			};
			let armed = !links;
			_internals.readLockFile = async (file) => {
				const content = await original.readLockFile(file);
				if (armed && file.endsWith('.recovering') && ++reads === 2) {
					armed = false;
					await takeLock();
				}
				return content;
			};
			let reads = 0;

			await expect(recover()).rejects.toMatchObject({
				code: 'store_unavailable',
			});
			expect(token).not.toBeNull();
			expect(lockToken(paths)).toBe(token);
			// The moved lock stays, because its owner lives.
			expect(otherFiles()).toHaveLength(1);

			await successor?.release();
			expect(await withReceiptLedgerLock(directory, async () => 1)).toBe(1);
			_internals.isProcessAlive = async () => false;
			_internals.uninitializedLockStaleMs = 0;
			await withReceiptLedgerLock(directory, async () => undefined);
			expect(listing(paths)).toEqual([RIGHT]);
		});
	}

	test('a second name that could not be deleted does not fail the put-back', async () => {
		const { paths } = project;
		_internals.rm = async () => {
			throw lockError('EIO');
		};
		await recover();
		expect(lockToken(paths)).toBe('moved-owner');
		expect(otherFiles()).toHaveLength(1);
	});
});
