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
	getProjectDb,
	withProjectDbReadOnly,
} from '../../../src/db/project-db.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

let tempDir: string;
let savedExists: unknown;

beforeEach(() => {
	tempDir = canonicalMkdtemp('project-db-deleted-swarm-');
});

afterEach(() => {
	if (savedExists !== undefined) {
		(_internals as Record<string, unknown>).dbFileExists = savedExists;
		savedExists = undefined;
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
		const tables = second
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type='table'",
			)
			.all();
		expect(tables.length).toBeGreaterThan(0);
	});

	test('reopens when only swarm.db is gone but .swarm and sidecars remain', () => {
		const first = getProjectDb(tempDir);
		// Predicate that reports the main file missing but every other
		// path (including the .swarm directory) present: kills a mutant
		// that checks directory existence instead of the DB file.
		stubFileMissing((p) => !p.endsWith(`${path.sep}swarm.db`));
		const second = getProjectDb(tempDir);
		expect(second).not.toBe(first);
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
		stubFileMissing(() => false);
		let called = false;
		const result = withProjectDbReadOnly(tempDir, () => {
			called = true;
			return 'should-not-happen';
		});
		expect(called).toBe(false);
		expect(result).toBeNull();
	});

	test('withProjectDbReadOnly still reads through the cached handle when present', () => {
		getProjectDb(tempDir);
		const result = withProjectDbReadOnly(tempDir, () => 'read-ok');
		expect(result).toBe('read-ok');
	});

	test('real deletion of .swarm reopens a fresh handle', () => {
		if (process.platform === 'win32') return; // EBUSY: open file cannot be deleted
		const first = getProjectDb(tempDir);
		fs.rmSync(path.join(tempDir, '.swarm'), { recursive: true, force: true });
		const second = getProjectDb(tempDir);
		expect(second).not.toBe(first);
		expect(fs.existsSync(dbFilePath())).toBe(true);
	});

	test('real deletion of only swarm.db reopens a fresh handle', () => {
		if (process.platform === 'win32') return; // EBUSY: open file cannot be deleted
		const first = getProjectDb(tempDir);
		fs.unlinkSync(dbFilePath());
		const second = getProjectDb(tempDir);
		expect(second).not.toBe(first);
		expect(fs.existsSync(dbFilePath())).toBe(true);
	});
});
