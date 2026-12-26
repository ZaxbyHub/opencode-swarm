/**
 * Acceptance coverage for issue #4295. Behavior is observed through public
 * writer lookup, queue/flush, and project-DB APIs. The existence seam makes
 * the stale-handle check portable; real unlink tests are POSIX-only because
 * Windows refuses to delete an open DB file with EBUSY.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	closeAllGroupCommitWriters,
	type GroupCommitWriter,
	getGroupCommitWriter,
} from '../../../src/db/group-commit-writer.js';
import {
	closeAllProjectDbs,
	getProjectDb,
	_internals as projectDbInternals,
} from '../../../src/db/project-db.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const PROBE_TABLE = 'issue_4295_acceptance';

let tempDir: string;
let savedDbFileExists: typeof projectDbInternals.dbFileExists | undefined;

beforeEach(() => {
	tempDir = canonicalMkdtemp('group-commit-writer-backing-file-4295-');
});

afterEach(() => {
	if (savedDbFileExists !== undefined) {
		projectDbInternals.dbFileExists = savedDbFileExists;
		savedDbFileExists = undefined;
	}
	closeAllGroupCommitWriters();
	closeAllProjectDbs();
	removeTreeWithRetry(tempDir);
});

function dbFilePath(): string {
	return path.join(tempDir, '.swarm', 'swarm.db');
}

function deleteBackingFile(removeSidecars: boolean): void {
	const dbFile = dbFilePath();
	fs.unlinkSync(dbFile);
	if (!removeSidecars) return;
	for (const suffix of ['-wal', '-shm']) {
		const sidecar = `${dbFile}${suffix}`;
		if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
	}
}

function enqueueRow(writer: GroupCommitWriter, value: string): void {
	writer.enqueue({
		durability: 'normal',
		run: (db) => {
			db.run(`CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (value TEXT NOT NULL)`);
			db.run(`INSERT INTO ${PROBE_TABLE} (value) VALUES (?)`, [value]);
		},
	});
}

function countCommittedRows(): number {
	const db = getProjectDb(tempDir);
	// An absent probe table represents zero committed rows rather than a
	// setup error, both when reading a recreated DB and an intact one.
	db.run(`CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (value TEXT NOT NULL)`);
	return (
		db
			.query<{ count: number }, []>(
				`SELECT COUNT(*) AS count FROM ${PROBE_TABLE}`,
			)
			.get()?.count ?? 0
	);
}

describe('group-commit writer backing-file lookup (#4295)', () => {
	test('AC1: cached writer lookup replaces the project DB handle when the backing file is missing', () => {
		const firstDb = getProjectDb(tempDir);
		getGroupCommitWriter(tempDir);

		const originalDbFileExists = projectDbInternals.dbFileExists;
		savedDbFileExists = originalDbFileExists;
		projectDbInternals.dbFileExists = () => false;
		try {
			getGroupCommitWriter(tempDir);
		} finally {
			projectDbInternals.dbFileExists = originalDbFileExists;
			savedDbFileExists = undefined;
		}

		// Restore the real probe before this read: on the broken path the file
		// still exists, so project-DB lookup cannot perform the eviction for us.
		const currentDb = getProjectDb(tempDir);
		const outcome =
			currentDb === firstDb
				? 'cached writer lookup retained the stale project DB handle'
				: 'cached writer lookup replaced the stale project DB handle';
		expect(currentDb, `TARGET_4295_AC1: ${outcome}`).not.toBe(firstDb);
	});

	test('AC2: repeated lookup returns the same writer and DB handle while the backing file exists', () => {
		const firstWriter = getGroupCommitWriter(tempDir);
		const firstDb = getProjectDb(tempDir);
		const secondWriter = getGroupCommitWriter(tempDir);
		const secondDb = getProjectDb(tempDir);

		expect(secondWriter === firstWriter && secondDb === firstDb).toBe(true);
	});

	for (const sidecars of ['retained', 'removed'] as const) {
		test.skipIf(process.platform === 'win32')(
			`AC3: a row flushed after real deletion is readable with ${sidecars} WAL/SHM sidecars`,
			() => {
				getProjectDb(tempDir).run(
					`CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (value TEXT NOT NULL)`,
				);
				getGroupCommitWriter(tempDir);

				deleteBackingFile(sidecars === 'removed');
				const writer = getGroupCommitWriter(tempDir);
				enqueueRow(writer, `written-with-${sidecars}-sidecars`);
				writer.flushSync();

				const rowCount = countCommittedRows();
				expect(
					rowCount,
					`TARGET_4295_AC3: ${sidecars} sidecars; readable row count after flush was ${rowCount}, expected 1`,
				).toBe(1);
			},
		);
	}

	test.skipIf(process.platform === 'win32')(
		'AC4: an operation queued before real deletion is applied by the next flush after lookup',
		() => {
			getProjectDb(tempDir).run(
				`CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (value TEXT NOT NULL)`,
			);
			const writer = getGroupCommitWriter(tempDir);
			enqueueRow(writer, 'queued-before-deletion');

			deleteBackingFile(false);
			const lookedUpWriter = getGroupCommitWriter(tempDir);
			lookedUpWriter.flushSync();

			const rowCount = countCommittedRows();
			expect(
				rowCount,
				`TARGET_4295_AC4: readable count for the operation queued before deletion was ${rowCount}, expected 1`,
			).toBe(1);
		},
	);
});
