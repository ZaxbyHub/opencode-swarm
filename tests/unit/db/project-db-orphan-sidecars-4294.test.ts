/**
 * Tests for issue #4294: reopening a project DB after the main `swarm.db`
 * file went missing must unlink orphan `-wal`/`-shm` sidecars first, so a
 * stale WAL cannot pair with a freshly recreated main file.
 *
 * RED at base, GREEN after the fix.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	closeAllProjectDbs,
	getProjectDb,
} from '../../../src/db/project-db.js';
import { loadDatabaseCtor } from '../../../src/db/sqlite-loader.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

let tempDir: string;
const saved = new Map<string, unknown>();

beforeEach(() => {
	tempDir = canonicalMkdtemp('project-db-orphan-sidecars-');
});

afterEach(() => {
	for (const [key, value] of saved) {
		(_internals as Record<string, unknown>)[key] = value;
	}
	saved.clear();
	closeAllProjectDbs();
	removeTreeWithRetry(tempDir);
});

function stubInternals(key: string, value: unknown): void {
	if (!saved.has(key)) {
		saved.set(key, (_internals as Record<string, unknown>)[key]);
	}
	(_internals as Record<string, unknown>)[key] = value;
}

function dbFilePath(): string {
	return path.join(tempDir, '.swarm', 'swarm.db');
}

function sidecarPaths(): string[] {
	return [`${dbFilePath()}-shm`, `${dbFilePath()}-wal`];
}

function normalizedPaths(paths: string[]): string[] {
	return paths
		.map((p) => {
			const resolved = path.resolve(p);
			return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
		})
		.sort();
}

function writeFreshMainDb(target: string): void {
	const Db = loadDatabaseCtor();
	const fresh = new Db(target);
	fresh.run('PRAGMA journal_mode = DELETE;');
	fresh.run('CREATE TABLE fresh_marker (y INTEGER)');
	fresh.run('INSERT INTO fresh_marker VALUES (7)');
	fresh.close();
}

describe('project-db orphan WAL/SHM sidecar cleanup (#4294)', () => {
	test.skipIf(process.platform === 'win32')(
		'eviction removes orphan sidecars so a stale WAL cannot pair with a recreated main file',
		() => {
			const db1 = getProjectDb(tempDir);
			db1.run('CREATE TABLE stale_marker (x INTEGER)');
			db1.run('INSERT INTO stale_marker VALUES (42)');
			// A second live connection keeps the old -wal/-shm alive across
			// db1's close (the contended-close case from the issue).
			const Db = loadDatabaseCtor();
			const peer = new Db(dbFilePath());
			peer.query('SELECT count(*) FROM sqlite_master').get();
			try {
				// Replace only the main file with a freshly created valid DB.
				const freshPath = path.join(tempDir, 'fresh.db');
				writeFreshMainDb(freshPath);
				fs.renameSync(freshPath, dbFilePath());
				expect(fs.existsSync(`${dbFilePath()}-wal`)).toBe(true);
				// Main file considered missing -> #4249 stale-eviction branch.
				stubInternals('dbFileExists', () => false);
				const db2 = getProjectDb(tempDir);
				const read = (sql: string): unknown => {
					try {
						return db2.query(sql).all();
					} catch (err) {
						return `ERROR: ${(err as Error).message}`;
					}
				};
				const freshRows = read('SELECT y FROM fresh_marker');
				const staleRows = read('SELECT x FROM stale_marker');
				expect({ freshRows, staleRows }).toEqual({
					freshRows: [{ y: 7 }],
					staleRows: 'ERROR: no such table: stale_marker',
				});
			} finally {
				try {
					peer.close();
				} catch {
					// best-effort test cleanup
				}
			}
		},
	);

	test('eviction unlinks orphan -wal and -shm before reopening', () => {
		const db1 = getProjectDb(tempDir);
		db1.run('CREATE TABLE stale_marker (x INTEGER)');
		db1.run('INSERT INTO stale_marker VALUES (42)');
		const removed: string[] = [];
		stubInternals('unlinkFileSync', (p: string) => {
			removed.push(p);
			try {
				fs.unlinkSync(p);
			} catch {
				// already gone
			}
		});
		stubInternals('dbFileExists', () => false);
		const db2 = getProjectDb(tempDir);
		expect(db2.query('SELECT 1 AS ok').get()).toEqual({ ok: 1 });
		expect(normalizedPaths(removed)).toEqual(normalizedPaths(sidecarPaths()));
	});

	test('cold open with a missing main file unlinks orphan sidecars before opening', () => {
		fs.mkdirSync(path.join(tempDir, '.swarm'), { recursive: true });
		// Build real sidecar bytes from a throwaway WAL database.
		const staleDir = path.join(tempDir, 'stale');
		fs.mkdirSync(staleDir, { recursive: true });
		const staleFile = path.join(staleDir, 'swarm.db');
		const Db = loadDatabaseCtor();
		const staleDb = new Db(staleFile);
		staleDb.run('PRAGMA journal_mode = WAL;');
		staleDb.run('CREATE TABLE stale_marker (x INTEGER)');
		staleDb.run('INSERT INTO stale_marker VALUES (42)');
		fs.copyFileSync(`${staleFile}-wal`, `${dbFilePath()}-wal`);
		fs.copyFileSync(`${staleFile}-shm`, `${dbFilePath()}-shm`);
		staleDb.close();
		const removed: string[] = [];
		const mainAbsentAtUnlink: boolean[] = [];
		stubInternals('unlinkFileSync', (p: string) => {
			removed.push(p);
			// Ordering: the main file must still be missing when cleanup runs.
			mainAbsentAtUnlink.push(!fs.existsSync(dbFilePath()));
			try {
				fs.unlinkSync(p);
			} catch {
				// already gone
			}
		});
		const db = getProjectDb(tempDir);
		expect(db.query('SELECT 1 AS ok').get()).toEqual({ ok: 1 });
		if (!mainAbsentAtUnlink.every(Boolean)) {
			throw new Error('sidecars were unlinked after the main file existed');
		}
		expect(normalizedPaths(removed)).toEqual(normalizedPaths(sidecarPaths()));
	});

	test('keeps existing sidecars when the main database file exists', () => {
		const db1 = getProjectDb(tempDir);
		db1.run('CREATE TABLE stale_marker (x INTEGER)');
		const removed: string[] = [];
		stubInternals('unlinkFileSync', (p: string) => {
			removed.push(p);
		});
		const db2 = getProjectDb(tempDir);
		expect(db2).toBe(db1);
		expect(removed).toEqual([]);
		expect(fs.existsSync(`${dbFilePath()}-wal`)).toBe(true);
	});

	test('a failing sidecar unlink does not block the open', () => {
		const db1 = getProjectDb(tempDir);
		db1.run('CREATE TABLE stale_marker (x INTEGER)');
		const attempts: string[] = [];
		stubInternals('unlinkFileSync', (p: string) => {
			attempts.push(p);
			const err = new Error('EACCES') as NodeJS.ErrnoException;
			err.code = 'EACCES';
			throw err;
		});
		stubInternals('dbFileExists', () => false);
		const db2 = getProjectDb(tempDir);
		expect(db2.query('SELECT 1 AS ok').get()).toEqual({ ok: 1 });
		expect(normalizedPaths(attempts)).toEqual(normalizedPaths(sidecarPaths()));
	});

	test('cold open keeps sidecars and uncheckpointed WAL rows when the main file exists', () => {
		fs.mkdirSync(path.join(tempDir, '.swarm'), { recursive: true });
		const Db = loadDatabaseCtor();
		const writer = new Db(dbFilePath());
		writer.run('PRAGMA journal_mode = WAL;');
		writer.run('CREATE TABLE wal_marker (x INTEGER)');
		writer.run('INSERT INTO wal_marker VALUES (99)');
		expect(fs.existsSync(`${dbFilePath()}-wal`)).toBe(true);
		const removed: string[] = [];
		stubInternals('unlinkFileSync', (p: string) => {
			removed.push(p);
			try {
				fs.unlinkSync(p);
			} catch {
				// already gone
			}
		});
		try {
			const db = getProjectDb(tempDir);
			expect(db.query('SELECT x FROM wal_marker').all()).toEqual([{ x: 99 }]);
			expect(removed).toEqual([]);
			expect(fs.existsSync(`${dbFilePath()}-wal`)).toBe(true);
		} finally {
			try {
				writer.close();
			} catch {
				// best-effort test cleanup
			}
		}
	});

	test('opens cleanly when the main file is missing and no sidecars exist', () => {
		const db = getProjectDb(tempDir);
		expect(db.query('SELECT 1 AS ok').get()).toEqual({ ok: 1 });
		expect(fs.existsSync(dbFilePath())).toBe(true);
	});
});
