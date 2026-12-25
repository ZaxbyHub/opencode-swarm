/**
 * Supplemental lookup coverage for issue #4295. The missing-file state uses
 * the project-db existence seam, so every test also runs on Windows.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { canonicalProjectKey } from '../../../src/db/canonical-project.js';
import {
	closeAllGroupCommitWriters,
	getGroupCommitWriter,
	_internals as writerInternals,
} from '../../../src/db/group-commit-writer.js';
import {
	_resetPhaseReportImportGuards,
	readPhaseReportsDb,
	upsertPhaseReportDb,
} from '../../../src/db/phase-report-store.js';
import {
	closeAllProjectDbs,
	getProjectDb,
	_internals as projectDbInternals,
} from '../../../src/db/project-db.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const realDbFileExists = projectDbInternals.dbFileExists;
const realStatFile = projectDbInternals.statFile;
const realGetProjectDb = writerInternals.getProjectDb;
let tempDir: string;

beforeEach(() => {
	tempDir = canonicalMkdtemp('group-commit-writer-lookup-4295-');
});

afterEach(() => {
	projectDbInternals.dbFileExists = realDbFileExists;
	projectDbInternals.statFile = realStatFile;
	writerInternals.getProjectDb = realGetProjectDb;
	closeAllGroupCommitWriters();
	closeAllProjectDbs();
	_resetPhaseReportImportGuards();
	removeTreeWithRetry(tempDir);
});

describe('group-commit writer lookup (#4295)', () => {
	test('a healthy cache hit probes the canonical DB path and skips getProjectDb', () => {
		const db = getProjectDb(tempDir);
		getGroupCommitWriter(tempDir);
		const probed: string[] = [];
		let opens = 0;
		writerInternals.getProjectDb = (directory) => {
			opens += 1;
			return realGetProjectDb(directory);
		};
		projectDbInternals.dbFileExists = (p) => {
			probed.push(p);
			return realDbFileExists(p);
		};
		getGroupCommitWriter(tempDir);
		projectDbInternals.dbFileExists = realDbFileExists;

		expect(opens).toBe(0);
		expect(probed).toEqual([
			path.join(canonicalProjectKey(tempDir), '.swarm', 'swarm.db'),
		]);
		expect(getProjectDb(tempDir)).toBe(db);
	});

	test('a stale handle inside an open transaction is refused with open_failed', () => {
		const db = getProjectDb(tempDir);
		const writer = getGroupCommitWriter(tempDir);
		db.run('BEGIN IMMEDIATE');
		projectDbInternals.dbFileExists = () => false;
		let caught: unknown;
		try {
			getGroupCommitWriter(tempDir);
		} catch (err) {
			caught = err;
		}
		db.run('ROLLBACK');

		expect(caught).toMatchObject({
			name: 'ProjectDbError',
			category: 'open_failed',
		});
		expect(getGroupCommitWriter(tempDir)).toBe(writer);
		projectDbInternals.dbFileExists = realDbFileExists;
		expect(getProjectDb(tempDir)).not.toBe(db);
	});

	test('a probe error keeps the writer and its handle', () => {
		const db = getProjectDb(tempDir);
		const writer = getGroupCommitWriter(tempDir);
		projectDbInternals.statFile = () => {
			throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
		};
		expect(getGroupCommitWriter(tempDir)).toBe(writer);
		projectDbInternals.statFile = realStatFile;
		expect(getProjectDb(tempDir)).toBe(db);
	});

	test('queued operations survive eviction and are applied once', () => {
		const db = getProjectDb(tempDir);
		db.run('CREATE TABLE lookup_4295 (value TEXT NOT NULL)');
		const writer = getGroupCommitWriter(tempDir);
		writer.enqueue({
			durability: 'normal',
			run: (d) => {
				d.run("INSERT INTO lookup_4295 (value) VALUES ('queued')");
			},
		});
		projectDbInternals.dbFileExists = () => false;
		const after = getGroupCommitWriter(tempDir);
		projectDbInternals.dbFileExists = realDbFileExists;

		expect(after).toBe(writer);
		expect(after.queuedOpCount).toBe(1);
		after.flushSync();
		const current = getProjectDb(tempDir);
		expect(current).not.toBe(db);
		expect(current.query('SELECT value FROM lookup_4295').all()).toEqual([
			{ value: 'queued' },
		]);
	});

	test('a phase-report write after eviction lands through the new handle', async () => {
		await upsertPhaseReportDb(tempDir, 'curator_drift', 1, '{"n":1}');
		const db = getProjectDb(tempDir);
		projectDbInternals.dbFileExists = () => false;
		await upsertPhaseReportDb(tempDir, 'curator_drift', 2, '{"n":2}');
		projectDbInternals.dbFileExists = realDbFileExists;

		expect(getProjectDb(tempDir)).not.toBe(db);
		expect(readPhaseReportsDb(tempDir, 'curator_drift')).toContainEqual({
			phase: 2,
			payload: '{"n":2}',
		});
	});
});
