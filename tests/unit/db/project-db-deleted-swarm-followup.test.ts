/**
 * Tests for issue #4249: a cached project DB handle must not be returned
 * after `.swarm/swarm.db` has been deleted.
 *
 * Windows cannot delete an open DB file (EBUSY), so the missing-file
 * state is driven deterministically through the `_internals` existence
 * seam on all platforms; real-deletion variants run on non-Windows.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	closeAllProjectDbs,
	closeProjectDb,
	getProjectDb,
	withProjectDbReadOnly,
} from '../../../src/db/project-db.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

let tempDir: string;
let savedExists: unknown;
let savedCheckpoint: unknown;

beforeEach(() => {
	tempDir = canonicalMkdtemp('project-db-deleted-swarm-');
});

afterEach(() => {
	if (savedExists !== undefined) {
		(_internals as Record<string, unknown>).dbFileExists = savedExists;
		savedExists = undefined;
	}
	if (savedCheckpoint !== undefined) {
		(_internals as Record<string, unknown>).checkpointWalBestEffort =
			savedCheckpoint;
		savedCheckpoint = undefined;
	}
	closeAllProjectDbs();
	removeTreeWithRetry(tempDir);
});

function dbFilePath(): string {
	return path.join(tempDir, '.swarm', 'swarm.db');
}

function stubFileMissing(predicate: (p: string) => boolean): void {
	savedExists = (_internals as Record<string, unknown>).dbFileExists;
	(_internals as Record<string, unknown>).dbFileExists = predicate;
}

describe('project-db deleted .swarm follow-up (#4249)', () => {
	test('reopens a fresh handle when the cached DB file is gone', () => {
		const first = getProjectDb(tempDir);
		expect(fs.existsSync(dbFilePath())).toBe(true);
		stubFileMissing(() => false);
		const second = getProjectDb(tempDir);
		expect(second).not.toBe(first);
		expect(_internals.projectDbCount()).toBe(1);
		expect(fs.existsSync(dbFilePath())).toBe(true);
		// The evicted handle must actually be closed, not just uncached.
		expect(() => first.query('SELECT 1').get()).toThrow();
		const tables = second
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type='table'",
			)
			.all();
		expect(tables.length).toBeGreaterThan(0);
	});

	test('reopens when only swarm.db is gone but .swarm and sidecars remain', () => {
		const first = getProjectDb(tempDir);
		// Force a WAL sidecar to exist, then confirm eviction still
		// reopens and the old handle is closed.
		first.run('CREATE TABLE IF NOT EXISTS _wal_probe (x INTEGER)');
		first.run('INSERT INTO _wal_probe VALUES (1)');
		expect(fs.existsSync(`${dbFilePath()}-wal`)).toBe(true);
		// Predicate that reports the main file missing but every other
		// path (including the .swarm directory) present: kills a mutant
		// that checks directory existence instead of the DB file.
		stubFileMissing((p) => !p.endsWith(`${path.sep}swarm.db`));
		const second = getProjectDb(tempDir);
		expect(second).not.toBe(first);
		expect(() => first.query('SELECT 1').get()).toThrow();
		expect(fs.existsSync(dbFilePath())).toBe(true);
	});

	test('returns the cached handle while the DB file exists', () => {
		const first = getProjectDb(tempDir);
		const second = getProjectDb(tempDir);
		expect(second).toBe(first);
		expect(_internals.projectDbCount()).toBe(1);
	});

	test('withProjectDbReadOnly does not use a stale handle when the file is gone', () => {
		getProjectDb(tempDir);
		const probed: string[] = [];
		stubFileMissing((p) => {
			probed.push(p);
			return false;
		});
		let called = false;
		const result = withProjectDbReadOnly(tempDir, () => {
			called = true;
			return 'should-not-happen';
		});
		expect(called).toBe(false);
		expect(result).toBeNull();
		// The probe must target the DB file itself, not the directory:
		// kills a mutant that checks .swarm existence on the read path.
		expect(probed.length).toBeGreaterThan(0);
		expect(probed.every((p) => p.endsWith(`${path.sep}swarm.db`))).toBe(true);
	});

	test('withProjectDbReadOnly still reads through the cached handle when present', () => {
		getProjectDb(tempDir);
		const result = withProjectDbReadOnly(tempDir, () => 'read-ok');
		expect(result).toBe('read-ok');
	});

	test('dbFileExists classifies only ENOENT/ENOTDIR as missing', () => {
		expect(_internals.dbFileExists(dbFilePath())).toBe(false);
		const marker = path.join(tempDir, 'marker.txt');
		fs.writeFileSync(marker, 'x');
		expect(_internals.dbFileExists(marker)).toBe(true);
		// Path through a regular file yields ENOTDIR, not presence.
		expect(_internals.dbFileExists(path.join(marker, 'child'))).toBe(false);
	});

	test('dbFileExists maps stat error codes: ENOENT/ENOTDIR missing, others present', () => {
		const original = (_internals as Record<string, unknown>).statFile;
		try {
			for (const [code, expected] of [
				['ENOENT', false],
				['ENOTDIR', false],
				['EACCES', true],
				['EPERM', true],
				['EBUSY', true],
			] as const) {
				(_internals as Record<string, unknown>).statFile = () => {
					const err = new Error(code) as NodeJS.ErrnoException;
					err.code = code;
					throw err;
				};
				expect(_internals.dbFileExists('anything')).toBe(expected);
			}
		} finally {
			(_internals as Record<string, unknown>).statFile = original;
		}
	});

	test('a probe error on a cache hit keeps the cached handle', () => {
		const first = getProjectDb(tempDir);
		const original = (_internals as Record<string, unknown>).statFile;
		try {
			(_internals as Record<string, unknown>).statFile = () => {
				const err = new Error('EACCES') as NodeJS.ErrnoException;
				err.code = 'EACCES';
				throw err;
			};
			expect(getProjectDb(tempDir)).toBe(first);
		} finally {
			(_internals as Record<string, unknown>).statFile = original;
		}
	});

	test('stale eviction skips the checkpoint; ordinary close runs it', () => {
		let checkpoints = 0;
		savedCheckpoint = (_internals as Record<string, unknown>)
			.checkpointWalBestEffort;
		(_internals as Record<string, unknown>).checkpointWalBestEffort = () => {
			checkpoints += 1;
		};
		getProjectDb(tempDir);
		stubFileMissing(() => false);
		getProjectDb(tempDir);
		expect(checkpoints).toBe(0);
		closeProjectDb(tempDir);
		expect(checkpoints).toBe(1);
	});

	test('does not evict a handle inside an open transaction', () => {
		const db = getProjectDb(tempDir);
		db.run('BEGIN IMMEDIATE');
		stubFileMissing(() => false);
		expect(() => getProjectDb(tempDir)).toThrow(/open transaction/);
		db.run('ROLLBACK');
		// After the transaction settles, eviction proceeds normally.
		const second = getProjectDb(tempDir);
		expect(second).not.toBe(db);
	});

	test.skipIf(process.platform === 'win32')(
		'real deletion of .swarm reopens a fresh handle',
		() => {
			// EBUSY: open file cannot be deleted on Windows.
			const first = getProjectDb(tempDir);
			removeTreeWithRetry(path.join(tempDir, '.swarm'));
			const second = getProjectDb(tempDir);
			expect(second).not.toBe(first);
			expect(() => first.query('SELECT 1').get()).toThrow();
			expect(fs.existsSync(dbFilePath())).toBe(true);
		},
	);

	test.skipIf(process.platform === 'win32')(
		'real deletion of only swarm.db reopens a fresh handle',
		() => {
			// EBUSY: open file cannot be deleted on Windows.
			const first = getProjectDb(tempDir);
			fs.unlinkSync(dbFilePath());
			const second = getProjectDb(tempDir);
			expect(second).not.toBe(first);
			expect(fs.existsSync(dbFilePath())).toBe(true);
		},
	);

	test.skipIf(process.platform === 'win32')(
		'real deletion: read-only preview reports absence without invoking callback',
		() => {
			// EBUSY: open file cannot be deleted on Windows.
			getProjectDb(tempDir);
			fs.unlinkSync(dbFilePath());
			let called = false;
			const result = withProjectDbReadOnly(tempDir, () => {
				called = true;
				return 'should-not-happen';
			});
			expect(called).toBe(false);
			expect(result).toBeNull();
		},
	);
});
