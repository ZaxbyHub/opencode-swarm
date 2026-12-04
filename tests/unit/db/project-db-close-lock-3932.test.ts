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
 *    without throwing; if the retry also fails, the `close(false)` fallback is
 *    still followed by a post-drop GC pass on Windows.
 *
 * Every GC stub here counts calls and then delegates to the real
 * `collectGarbageBestEffort`, so on a native Windows runner no test leaves the
 * closed handle unreleased for the `afterEach` tree removal.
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

/**
 * Counting GC stub that still runs the real `collectGarbageBestEffort`.
 *
 * A counting no-op is not safe here: on a real Windows host the closed
 * `swarm.db` handle (and its `-wal`/`-shm` siblings) is only released once GC
 * finalizes the evicted Statement wrappers, so a no-op stub leaves the
 * directory locked and the `afterEach` tree removal fails with EBUSY
 * (#4042 review F-01). Delegating keeps the stub observable without changing
 * what the production close path does to the OS handle.
 */
function delegatingGc(onCall: () => void): () => void {
	return () => {
		onCall();
		originals.collectGarbageBestEffort();
	};
}

/** Wrap `db.close` to log each call's `throwOnError` argument into `events`. */
function recordCloseCalls(
	db: ReturnType<typeof getProjectDb>,
	events: string[],
	failStrictAttempts: number,
): void {
	const realClose = db.close.bind(db);
	let strictFailuresLeft = failStrictAttempts;
	db.close = ((throwOnError?: boolean) => {
		events.push(`close:${String(throwOnError)}`);
		if (throwOnError === true && strictFailuresLeft > 0) {
			strictFailuresLeft -= 1;
			throw new Error(
				'SQLITE_BUSY: unable to close due to unfinalized statements',
			);
		}
		realClose(throwOnError);
	}) as typeof db.close;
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
		if (process.platform === 'linux') {
			// Positive control: the fd probe does see the open handle.
			expect(findOpenFdsForPath(dbFile).length).toBeGreaterThan(0);
		}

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
		if (process.platform === 'linux') {
			expect(findOpenFdsForPath(dbFile).length).toBeGreaterThan(0);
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
		//
		// One cached query keeps strict close(true) on its success path, so the
		// only GC this test can observe is closeRecord's post-drop pass, not
		// the strict-close recovery pass.
		const events: string[] = [];
		let openCountDuringGc = -1;
		_internals.platform = () => 'win32';
		_internals.collectGarbageBestEffort = delegatingGc(() => {
			events.push('gc');
			openCountDuringGc = getOpenProjectDbCount();
		});

		const db = getProjectDb(laneDir);
		expect(db.query<{ v: number }, []>('SELECT 1 AS v').get()?.v).toBe(1);
		recordCloseCalls(db, events, 0);

		closeProjectDb(laneDir);

		// Strict close succeeded first, then exactly one GC ran after the cache
		// entry was dropped.
		expect(events).toEqual(['close:true', 'gc']);
		expect(openCountDuringGc).toBe(0);
		expect(getOpenProjectDbCount()).toBe(0);
	});

	test('recovers cleanly when strict close(true) throws SQLITE_BUSY for unfinalized statements', () => {
		// Previous code did not attempt strict close or GC-assisted retry.
		const events: string[] = [];
		_internals.platform = () => 'win32';
		_internals.collectGarbageBestEffort = delegatingGc(() => {
			events.push('gc');
		});

		const db = getProjectDb(laneDir);
		recordCloseCalls(db, events, 1);

		expect(() => closeProjectDb(laneDir)).not.toThrow();
		// Only one GC pass is needed: the recovery GC is followed by a clean
		// strict close, so closeRecord must not double-collect.
		expect(events).toEqual(['close:true', 'gc', 'close:true']);
		expect(getOpenProjectDbCount()).toBe(0);
	});

	test('on Windows, a GC pass still follows the close(false) fallback when both strict attempts fail', () => {
		// The close(false) fallback leaves a sqlite3_close_v2 zombie whose OS
		// handle is only released once GC finalizes outstanding statements, so
		// closeRecord must run its post-drop GC after the fallback as well.
		const events: string[] = [];
		_internals.platform = () => 'win32';
		_internals.collectGarbageBestEffort = delegatingGc(() => {
			events.push('gc');
		});

		const db = getProjectDb(laneDir);
		recordCloseCalls(db, events, 2);

		expect(() => closeProjectDb(laneDir)).not.toThrow();
		expect(events).toEqual([
			'close:true',
			'gc',
			'close:true',
			'close:false',
			'gc',
		]);
		expect(getOpenProjectDbCount()).toBe(0);
	});

	test('on Windows, closeAllProjectDbs runs one GC pass after closing every cached handle', () => {
		const otherDir = canonicalMkdtemp('projdb-close-3932-other-');
		try {
			const events: string[] = [];
			_internals.platform = () => 'win32';
			_internals.collectGarbageBestEffort = delegatingGc(() => {
				events.push(`gc(open=${getOpenProjectDbCount()})`);
			});

			recordCloseCalls(getProjectDb(laneDir), events, 0);
			recordCloseCalls(getProjectDb(otherDir), events, 0);
			expect(getOpenProjectDbCount()).toBe(2);

			closeAllProjectDbs();

			expect(events).toEqual(['close:true', 'close:true', 'gc(open=0)']);
			expect(getOpenProjectDbCount()).toBe(0);
		} finally {
			closeAllProjectDbs();
			removeTreeWithRetry(otherDir);
		}
	});

	test('non-Windows fast path avoids unnecessary GC when strict close succeeds', () => {
		let gcCalls = 0;
		_internals.platform = () => 'linux';
		_internals.collectGarbageBestEffort = delegatingGc(() => {
			gcCalls += 1;
		});

		const db = getProjectDb(laneDir);
		expect(db.query<{ v: number }, []>('SELECT 1 AS v').get()?.v).toBe(1);

		closeProjectDb(laneDir);

		expect(gcCalls).toBe(0);
		expect(getOpenProjectDbCount()).toBe(0);
		expect(existsSync(path.join(laneDir, '.swarm', 'swarm.db'))).toBe(true);
	});
});
