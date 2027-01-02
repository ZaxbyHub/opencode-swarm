/**
 * #4388 AC3: a process that dies during the recovery of a receipt lock must not
 * block the store, and must not leave files for ever. Without the recovery
 * right the recovery must still work.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	withReceiptLedgerLock,
} from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import { canCreateFileSymlink } from '../../helpers/file-symlink-capability.js';
import {
	DEAD_PID,
	holdRight,
	LOCK,
	type LockProject,
	listing,
	lockError,
	lockProject,
	lockToken,
	makeOld,
	original,
	RIGHT,
	resetReceiptLockTest,
	startChild,
	writeOwner,
} from '../../helpers/receipt-lock-4388.js';
import { waitFor } from '../../helpers/wait-for.js';

afterEach(resetReceiptLockTest);

const leftoverName = (digit: number) =>
	`${LOCK}.00000000-0000-4000-8000-00000000000${digit}.recovering`;

const next = ({ directory }: LockProject) =>
	withReceiptLedgerLock(directory, async () => 'next');

describe('receipt lock recovery: the recovering process dies (#4388)', () => {
	for (const step of ['before-move', 'after-move'] as const) {
		test(`a later call gets the lock (killed ${step})`, async () => {
			const project = lockProject();
			const { directory, paths } = project;
			writeOwner(paths, 'dead-owner', DEAD_PID);
			const ready = path.join(directory, 'ready');
			const child = startChild('recover', directory, ready, step);
			await waitFor(() => fs.existsSync(ready), 60_000, 'the recovery');

			// The other process works on the recovery, so nobody else may.
			expect(holdRight(paths)).toBeNull();
			if (step === 'before-move') {
				_internals.lockTimeoutMs = 300;
				await expect(next(project)).rejects.toMatchObject({
					code: 'lock_timeout',
				});
				expect(lockToken(paths)).toBe('dead-owner');
				_internals.lockTimeoutMs = 20_000;
			}
			await child.kill();

			// The crash leaves one lock file, and nothing beside the right file.
			const [lock, ...others] = listing(paths).filter((n) => n !== RIGHT);
			expect(others).toEqual([]);
			if (step === 'before-move') expect(lock).toBe(LOCK);
			else expect(lock).toEndWith('.recovering');
			expect(await next(project)).toBe('next');
			const left = listing(paths).filter((name) => name !== RIGHT);
			expect(left).toHaveLength(step === 'after-move' ? 1 : 0);

			_internals.uninitializedLockStaleMs = 0;
			expect(await next(project)).toBe('next');
			expect(listing(paths)).toEqual([RIGHT]);
			expect(fs.statSync(path.join(paths.swarmDir, RIGHT)).size).toBe(0);
		}, 90_000);
	}

	test('a real crash of a holder is recovered', async () => {
		const project = lockProject();
		const { directory, paths } = project;
		const ready = path.join(directory, 'ready');
		const child = startChild('hold', directory, ready);
		await waitFor(() => fs.existsSync(ready), 60_000, 'the holder');
		_internals.lockTimeoutMs = 300;
		await expect(next(project)).rejects.toMatchObject({ code: 'lock_timeout' });
		// A live holder never makes another process use the right.
		expect(listing(paths)).toEqual([LOCK]);
		await child.kill();
		_internals.lockTimeoutMs = 20_000;
		expect(await next(project)).toBe('next');
		expect(listing(paths)).toEqual([RIGHT]);
		expect(fs.statSync(path.join(paths.swarmDir, RIGHT)).size).toBe(0);
	}, 90_000);
});

describe('receipt lock recovery: the recovery right (#4388)', () => {
	test('a busy right is asked for again until the deadline', async () => {
		const project = lockProject();
		const { paths } = project;
		writeOwner(paths, 'dead-owner', DEAD_PID);
		const other = holdRight(paths);
		let asked = 0;
		let free: () => void = () => undefined;
		_internals.loadDatabaseCtor = () => {
			asked += 1;
			if (asked === 3) free();
			return original.loadDatabaseCtor();
		};
		_internals.lockTimeoutMs = 300;
		const started = performance.now();
		await expect(next(project)).rejects.toMatchObject({ code: 'lock_timeout' });
		// SQLite itself does not wait, so the deadline of the call holds.
		expect(performance.now() - started).toBeLessThan(4_000);
		expect(lockToken(paths)).toBe('dead-owner');

		asked = 0;
		_internals.lockTimeoutMs = 20_000;
		free = () => other?.release();
		expect(await next(project)).toBe('next');
		expect(asked).toBe(3);
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('a busy right stays busy in the second half of the budget', async () => {
		const project = lockProject();
		const { paths } = project;
		writeOwner(paths, 'dead-owner', DEAD_PID);
		const other = holdRight(paths);
		for (let i = 0; i < 3; i++) {
			await _internals.recoverLockIfSafe(paths, performance.now());
			expect(lockToken(paths)).toBe('dead-owner');
			// The look at the file took nothing from its holder.
			expect(holdRight(paths)).toBeNull();
		}
		other?.release();
		await _internals.recoverLockIfSafe(paths, performance.now());
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('a drive without file locks does not stop the recovery', async () => {
		const project = lockProject();
		const { paths } = project;
		_internals.lockTimeoutMs = 2_000;
		writeOwner(paths, 'dead-owner', DEAD_PID);
		// SQLite reports ENOLCK as busy, for each statement that needs a lock.
		_internals.loadDatabaseCtor = () =>
			class {
				run(sql: string) {
					if (/^(BEGIN|SELECT)/.test(sql)) {
						throw new Error('database is locked');
					}
				}
				close() {}
			} as unknown as ReturnType<typeof original.loadDatabaseCtor>;
		// In the first half of the budget it can still be another call.
		await _internals.recoverLockIfSafe(paths);
		expect(lockToken(paths)).toBe('dead-owner');
		expect(await next(project)).toBe('next');
		expect(listing(paths)).toEqual([]);
	});

	test('the right is free again after a recovery that failed', async () => {
		const project = lockProject();
		const { paths } = project;
		writeOwner(paths, 'dead-owner', DEAD_PID);
		_internals.rename = async () => {
			throw lockError('EIO');
		};
		await expect(next(project)).rejects.toMatchObject({
			message: 'EIO: injected lock failure',
		});
		_internals.rename = original.rename;
		const free = holdRight(paths);
		expect(free).not.toBeNull();
		free?.release();
		expect(await next(project)).toBe('next');
	});

	test('a missing SQLite driver does not stop the recovery', async () => {
		const project = lockProject();
		const { paths } = project;
		_internals.loadDatabaseCtor = () => {
			throw new Error('no SQLite driver available');
		};
		writeOwner(paths, 'dead-owner', DEAD_PID);
		const left = path.join(paths.swarmDir, leftoverName(1));
		writeOwner(paths, 'dead-owner', DEAD_PID, left);
		_internals.uninitializedLockStaleMs = 0;
		expect(await next(project)).toBe('next');
		// Without the right, another process can still use the claimed file.
		expect(listing(paths)).toEqual([leftoverName(1)]);
	});

	test.skipIf(process.getuid?.() === 0)(
		'a read-only right file does not count as the right',
		async () => {
			const project = lockProject();
			const { paths } = project;
			_internals.lockTimeoutMs = 2_000;
			_internals.uninitializedLockStaleMs = 0;
			const right = path.join(paths.swarmDir, RIGHT);
			fs.writeFileSync(right, '');
			fs.chmodSync(right, 0o444);
			writeOwner(paths, 'dead-owner', DEAD_PID);
			const left = path.join(paths.swarmDir, leftoverName(1));
			writeOwner(paths, 'dead-owner', DEAD_PID, left);
			try {
				expect(await next(project)).toBe('next');
				expect(listing(paths)).toEqual([RIGHT, leftoverName(1)].sort());
			} finally {
				fs.chmodSync(right, 0o666);
			}
		},
	);

	test.skipIf(!canCreateFileSymlink())(
		'a link in place of the right file is not followed',
		async () => {
			const project = lockProject();
			const { directory, paths } = project;
			_internals.lockTimeoutMs = 2_000;
			const target = path.join(directory, 'outside');
			fs.symlinkSync(target, path.join(paths.swarmDir, RIGHT), 'file');
			writeOwner(paths, 'dead-owner', DEAD_PID);
			expect(await next(project)).toBe('next');
			expect(fs.existsSync(target)).toBe(false);
			expect(listing(paths)).toEqual([RIGHT]);
		},
	);

	test('a link to an existing place outside does not stop a receipt call', async () => {
		const project = lockProject();
		const { directory, paths } = project;
		_internals.lockTimeoutMs = 2_000;
		const outside = path.join(directory, 'outside');
		fs.mkdirSync(outside);
		// A junction needs no special right on Windows. Elsewhere it is a link.
		fs.symlinkSync(outside, path.join(paths.swarmDir, RIGHT), 'junction');
		expect(await next(project)).toBe('next');
		writeOwner(paths, 'dead-owner', DEAD_PID);
		expect(await next(project)).toBe('next');
		expect(fs.readdirSync(outside)).toEqual([]);
		expect(listing(paths)).toEqual([RIGHT]);
	});

	for (const kind of ['folder', 'other content'] as const) {
		test(`a right file that cannot be used does not stop the recovery (${kind})`, async () => {
			const project = lockProject();
			const { paths } = project;
			_internals.lockTimeoutMs = 2_000;
			const right = path.join(paths.swarmDir, RIGHT);
			if (kind === 'folder') fs.mkdirSync(right);
			else fs.writeFileSync(right, 'not a database'.repeat(500));
			writeOwner(paths, 'dead-owner', DEAD_PID);
			expect(await next(project)).toBe('next');
			expect(listing(paths)).toEqual([RIGHT]);
			expect(fs.statSync(right).isDirectory()).toBe(kind === 'folder');
		});
	}

	test('a short error of the right file does not skip the right', async () => {
		const project = lockProject();
		const { paths } = project;
		writeOwner(paths, 'dead-owner', DEAD_PID);
		let asked = 0;
		_internals.loadDatabaseCtor = () => {
			asked += 1;
			if (asked > 1) return original.loadDatabaseCtor();
			return class {
				constructor() {
					throw new Error('disk I/O error');
				}
			} as unknown as ReturnType<typeof original.loadDatabaseCtor>;
		};
		let taken: boolean | undefined;
		_internals.rename = async (from, to) => {
			taken = holdRight(paths) === null;
			await original.rename(from, to);
		};
		expect(await next(project)).toBe('next');
		expect(taken).toBe(true);
		expect(asked).toBe(2);
	});
});

describe('receipt lock recovery: files of a crash (#4388)', () => {
	test('a leftover is deleted only when nobody can need it', async () => {
		const project = lockProject();
		const { paths } = project;
		const dead = leftoverName(1);
		const live = leftoverName(2);
		const unreadable = leftoverName(3);
		const user = `${LOCK}.mine.recovering`;
		const at = (name: string) => path.join(paths.swarmDir, name);
		writeOwner(paths, 'dead-owner', DEAD_PID, at(dead));
		writeOwner(paths, 'live-owner', process.pid, at(live));
		fs.writeFileSync(at(unreadable), '');
		fs.writeFileSync(at(user), 'not ours');
		for (const name of [dead, live, unreadable, user]) makeOld(at(name));
		const all = [dead, live, unreadable, user].sort();

		// A released version can have moved them just now: the rename keeps the
		// old time of the content, so the time of the last change counts.
		expect(await next(project)).toBe('next');
		expect(listing(paths)).toEqual([RIGHT, ...all].sort());

		_internals.uninitializedLockStaleMs = 0;
		const other = holdRight(paths);
		expect(await next(project)).toBe('next');
		expect(listing(paths)).toEqual([RIGHT, ...all].sort());
		other?.release();

		expect(await next(project)).toBe('next');
		expect(listing(paths)).toEqual([RIGHT, live, user].sort());
	});

	test('files that must stay do not hide the others', async () => {
		const project = lockProject();
		const { paths } = project;
		const keep: string[] = [];
		for (let i = 0; i < 32; i++) {
			const id = String(i).padStart(12, '0');
			const name = `${LOCK}.00000000-0000-4000-8000-${id}.recovering`;
			const live = i < 16;
			if (live) keep.push(name);
			writeOwner(
				paths,
				'owner',
				live ? process.pid : DEAD_PID,
				path.join(paths.swarmDir, name),
			);
		}
		_internals.uninitializedLockStaleMs = 0;
		await next(project);
		expect(listing(paths)).toEqual([RIGHT, ...keep].sort());
	});

	test('one call deletes no more than 16 leftovers', async () => {
		const project = lockProject();
		const { paths } = project;
		for (let i = 0; i < 20; i++) {
			const id = String(i).padStart(12, '0');
			writeOwner(
				paths,
				'dead-owner',
				DEAD_PID,
				`${paths.lockTarget}.00000000-0000-4000-8000-${id}.recovering`,
			);
		}
		_internals.uninitializedLockStaleMs = 0;
		await next(project);
		expect(listing(paths)).toHaveLength(1 + 4);
		await next(project);
		expect(listing(paths)).toEqual([RIGHT]);
	});

	test('a failed cleanup does not fail the receipt call', async () => {
		const project = lockProject();
		const { paths } = project;
		const first = path.join(paths.swarmDir, leftoverName(1));
		const second = path.join(paths.swarmDir, leftoverName(2));
		writeOwner(paths, 'dead-owner', DEAD_PID, first);
		writeOwner(paths, 'dead-owner', DEAD_PID, second);
		_internals.uninitializedLockStaleMs = 0;
		_internals.rm = async (file, options) => {
			if (file === first) throw lockError('EACCES');
			await original.rm(file, options);
		};
		expect(await next(project)).toBe('next');
		expect(listing(paths)).toEqual([RIGHT, path.basename(first)].sort());
	});
});
