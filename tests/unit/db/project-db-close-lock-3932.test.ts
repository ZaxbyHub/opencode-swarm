/**
 * Issue #3932 F-a: Windows closed project DB file stays locked (EBUSY) past
 * ~20 cached `db.query` statements or any unfinalized `db.prepare` statement
 * until garbage collection runs.
 *
 * Pins:
 *  - `closeProjectDb` releases OS file handles eagerly without requiring the
 *    caller to invoke `Bun.gc(true)` (verified directly via `/proc/self/fd` on
 *    Linux and immediate `rmSync` across platforms).
 *  - On Windows (`_internals.platform() === 'win32'`), `closeProjectDb` runs a
 *    bounded best-effort GC pass after dropping cache references so immediate
 *    close-then-remove lane teardown does not hit EBUSY.
 *  - When strict `db.close(true)` reports unfinalized statements (SQLITE_BUSY),
 *    `closeProjectDb` runs one bounded GC pass and retries close cleanly
 *    without throwing.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	closeAllProjectDbs,
	closeProjectDb,
	getOpenProjectDbCount,
	getProjectDb,
	projectDbPath,
} from '../../../src/db/project-db.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const originals = {
	checkpointWalBestEffort: _internals.checkpointWalBestEffort,
	collectGarbageBestEffort: _internals.collectGarbageBestEffort,
	platform: _internals.platform,
};

function findOpenFdsForPath(targetPath: string): string[] {
	if (process.platform !== 'linux') return [];
	const open: string[] = [];
	for (const entry of readdirSync('/proc/self/fd')) {
		try {
			const link = readlinkSync(`/proc/self/fd/${entry}`);
			if (link === targetPath || link.startsWith(`${targetPath}-`)) {
				open.push(`${entry}->${link}`);
			}
		} catch {
			// Descriptor closed concurrently while scanning /proc/self/fd.
		}
	}
	return open;
}

describe('project-db closeProjectDb — regression: release closed DB file handle without caller GC (F-a)', () => {
	let laneDir: string;

	beforeEach(() => {
		laneDir = canonicalMkdtemp('projdb-close-3932-');
	});

	afterEach(() => {
		_internals.checkpointWalBestEffort = originals.checkpointWalBestEffort;
		_internals.collectGarbageBestEffort = originals.collectGarbageBestEffort;
		_internals.platform = originals.platform;
		closeAllProjectDbs();
		if (existsSync(laneDir)) {
			removeTreeWithRetry(laneDir);
		}
	});

	test('releases OS handle after unfinalized db.prepare() without caller Bun.gc(true)', () => {
		// Previous code called `record.db.close()` (sqlite3_close_v2), which left
		// the underlying SQLite connection and OS file descriptor open whenever an
		// unfinalized `db.prepare()` statement awaited GC — causing Windows EBUSY
		// on immediate lane-directory removal.
		const db = getProjectDb(laneDir);
		const dbFile = projectDbPath(laneDir);

		(() => {
			const stmt = db.prepare<{ v: number }, []>('SELECT 1 AS v');
			expect(stmt.get()?.v).toBe(1);
		})();

		closeProjectDb(laneDir);

		expect(getOpenProjectDbCount()).toBe(0);
		if (process.platform === 'linux') {
			expect(findOpenFdsForPath(dbFile)).toEqual([]);
		}
		rmSync(laneDir, { recursive: true, force: true });
		expect(existsSync(laneDir)).toBe(false);
	});

	test('releases OS handle and removes directory after >=25 cached db.query() statements', () => {
		// Previous code kept closed DB files locked on Windows once >~16-20
		// distinct `db.query()` statements evicted Statement wrappers from Bun's
		// query cache.
		const db = getProjectDb(laneDir);
		const dbFile = projectDbPath(laneDir);

		for (let i = 0; i < 25; i += 1) {
			const row = db
				.query<{ v: number }, []>(
					`SELECT ${i} AS v FROM schema_migrations LIMIT 1`,
				)
				.get();
			expect(row?.v).toBe(i);
		}

		closeProjectDb(laneDir);

		expect(getOpenProjectDbCount()).toBe(0);
		if (process.platform === 'linux') {
			expect(findOpenFdsForPath(dbFile)).toEqual([]);
		}
		rmSync(laneDir, { recursive: true, force: true });
		expect(existsSync(laneDir)).toBe(false);
	});

	test('on Windows, closeProjectDb triggers one best-effort GC pass after dropping cache references', () => {
		// Previous code never triggered GC on Windows teardown, so Bun releases
		// that deferred Statement finalization past close left swarm.db locked
		// until an unrelated GC cycle ran.
		let gcCalls = 0;
		let openCountDuringGc = -1;
		_internals.platform = () => 'win32';
		_internals.collectGarbageBestEffort = () => {
			gcCalls += 1;
			openCountDuringGc = getOpenProjectDbCount();
		};

		const db = getProjectDb(laneDir);
		for (let i = 0; i < 25; i += 1) {
			db.query<{ v: number }, []>(`SELECT ${i} AS v`).get();
		}

		closeProjectDb(laneDir);

		expect(gcCalls).toBe(1);
		expect(openCountDuringGc).toBe(0);
		expect(getOpenProjectDbCount()).toBe(0);
	});

	test('recovers cleanly when strict close(true) throws SQLITE_BUSY for unfinalized statements', () => {
		// Previous code did not attempt strict close or GC-assisted retry.
		let gcCalls = 0;
		_internals.platform = () => 'win32';
		_internals.collectGarbageBestEffort = () => {
			gcCalls += 1;
		};

		const db = getProjectDb(laneDir);
		const realClose = db.close.bind(db);
		const closeArgs: Array<boolean | undefined> = [];
		let firstStrictAttempt = true;
		db.close = ((throwOnError?: boolean) => {
			closeArgs.push(throwOnError);
			if (throwOnError === true && firstStrictAttempt) {
				firstStrictAttempt = false;
				throw new Error(
					'SQLITE_BUSY: unable to close due to unfinalized statements',
				);
			}
			realClose(throwOnError);
		}) as typeof db.close;

		expect(() => closeProjectDb(laneDir)).not.toThrow();
		expect(closeArgs).toEqual([true, true]);
		// Only one GC pass is needed — closeRecord must not double-collect.
		expect(gcCalls).toBe(1);
		expect(getOpenProjectDbCount()).toBe(0);
	});

	test('non-Windows fast path avoids unnecessary GC when strict close succeeds', () => {
		let gcCalls = 0;
		_internals.platform = () => 'linux';
		_internals.collectGarbageBestEffort = () => {
			gcCalls += 1;
		};

		const db = getProjectDb(laneDir);
		expect(db.query<{ v: number }, []>('SELECT 1 AS v').get()?.v).toBe(1);

		closeProjectDb(laneDir);

		expect(gcCalls).toBe(0);
		expect(getOpenProjectDbCount()).toBe(0);
		expect(existsSync(path.join(laneDir, '.swarm', 'swarm.db'))).toBe(true);
	});
});
