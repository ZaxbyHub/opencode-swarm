// #2958 (J18) sqlite arms of the divergence suite: schema matrix (current /
// pre-v12 matching pair / skew) and the memory_proposals unresolved arm.
// Split from memory-family-divergence.test.ts (FR-006 500-line cap).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadDatabaseCtor } from '../../../src/db/sqlite-loader';
import {
	_internals,
	migrateMemoryFamily,
} from '../../../src/memory/memory-family-migration';
import type { VettedMemoryRoot } from '../../../src/memory/storage-root';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const T1 = '2026-09-20T00:00:00.000Z';
const T2 = '2026-09-22T00:00:00.000Z';

let tmpDir: string;

beforeEach(() => {
	tmpDir = canonicalMkdtemp('swarm-family-div-sqlite-');
});

afterEach(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

function localRoot(directory: string): VettedMemoryRoot {
	return { kind: 'local', root: path.join(directory, '.swarm'), directory };
}

interface SeedItem {
	id: string;
	updatedAt: string;
	deleted?: 0 | 1;
	payload: string;
}

function buildItemsDb(dir: string, legacy: boolean, row: SeedItem): void {
	const storage = path.join(dir, '.swarm', 'memory');
	fs.mkdirSync(storage, { recursive: true });
	const Db = loadDatabaseCtor();
	const db = new Db(path.join(storage, 'memory.db'));
	try {
		// legacy = pre-v12 8-column shape; current adds the #1466 provenance
		// columns. Both carry updated_at and id PRIMARY KEY.
		const ddl =
			'id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, kind TEXT NOT NULL, updated_at TEXT NOT NULL,' +
			' expires_at TEXT, superseded_by TEXT, deleted INTEGER NOT NULL DEFAULT 0, record_json TEXT NOT NULL' +
			(legacy
				? ''
				: ', source_task_id TEXT, agent_role TEXT, embedding_model_version TEXT, valid_from TEXT, supersedes_reason TEXT');
		db.run(`CREATE TABLE memory_items (${ddl});`);
		const vals = [
			row.id,
			'global',
			'fact',
			row.updatedAt,
			null,
			null,
			row.deleted ?? 0,
			row.payload,
		];
		if (!legacy) vals.push(null, null, null, row.updatedAt, null);
		db.run(
			`INSERT INTO memory_items VALUES (${vals.map(() => '?').join(', ')});`,
			vals,
		);
	} finally {
		db.close();
	}
}

/** Build a store whose memory.db carries a memory_proposals table with one row. */
function buildProposalsDb(
	dir: string,
	proposalId: string,
	status: string,
): void {
	const storage = path.join(dir, '.swarm', 'memory');
	fs.mkdirSync(storage, { recursive: true });
	const Db = loadDatabaseCtor();
	const db = new Db(path.join(storage, 'memory.db'));
	try {
		db.run(
			'CREATE TABLE memory_proposals (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL, proposal_json TEXT NOT NULL);',
		);
		db.run('INSERT INTO memory_proposals VALUES (?, ?, ?, ?);', [
			proposalId,
			status,
			T1,
			JSON.stringify({ id: proposalId, status }),
		]);
	} finally {
		db.close();
	}
}

interface DestRow {
	updated_at: string;
	record_json: string;
	deleted: number;
}

function readDestItem(dir: string): DestRow | undefined {
	const Db = loadDatabaseCtor();
	const db = new Db(path.join(dir, '.swarm', 'memory', 'memory.db'));
	try {
		return db
			.query<DestRow, [string]>(
				'SELECT updated_at, record_json, deleted FROM memory_items WHERE id = ?',
			)
			.get('M') as DestRow | undefined;
	} finally {
		db.close();
	}
}

describe('#2958 schema matrix (sqlite memory_items)', () => {
	test('matching pre-v12 pair keeps merging: newer row wins on shared columns', async () => {
		const destDir = path.join(tmpDir, 'dest');
		const srcDir = path.join(tmpDir, 'src');
		buildItemsDb(destDir, true, { id: 'M', updatedAt: T1, payload: 'v1' });
		buildItemsDb(srcDir, true, { id: 'M', updatedAt: T2, payload: 'v2' });
		const result = await migrateMemoryFamily(
			localRoot(destDir),
			localRoot(srcDir),
		);
		const row = readDestItem(destDir);
		expect(row?.updated_at).toBe(T2);
		expect(row?.record_json).toBe('v2');
		// PRR-009: the sqlite supersession counters must be pinned non-vacuously
		// (a regression to always-0 must fail here).
		const dbMember = result.perMember.find((m) => m.filename === 'memory.db');
		expect(dbMember?.superseded).toBe(1);
		expect(
			result.audit.find((m) => m.filename === 'memory.db')?.supersededCount,
		).toBe(1);
	});

	test('current vs pre-v12 skew degrades per-table (failedTables path), merge still resolves', async () => {
		const destDir = path.join(tmpDir, 'dest');
		const srcDir = path.join(tmpDir, 'src');
		buildItemsDb(destDir, false, { id: 'M', updatedAt: T1, payload: 'v1' });
		buildItemsDb(srcDir, true, { id: 'M', updatedAt: T2, payload: 'v2' });
		// Column-count skew fails the shapesMatch gate, so memory_items falls
		// back to the positional INSERT OR IGNORE SELECT * — whose 8-vs-13
		// count mismatch throws into the per-table catch → failedTables
		// (today's degradation, unchanged).
		const result = await migrateMemoryFamily(
			localRoot(destDir),
			localRoot(srcDir),
		);
		const row = readDestItem(destDir);
		expect(row?.updated_at).toBe(T1); // destination untouched
		// The per-table catch surfaces as a skipped count (failedTables proxy) —
		// the merge did NOT silently succeed.
		expect(
			result.perMember.find((m) => m.filename === 'memory.db')?.skipped,
		).toBe(1);
	});

	test('sqlite memory_proposals same-id collision: destination kept, id reported unresolved', async () => {
		const destDir = path.join(tmpDir, 'dest');
		const srcDir = path.join(tmpDir, 'src');
		// created_at is immutable at propose, so recency cannot resolve the
		// collision — the table keeps INSERT OR IGNORE and reports the id.
		buildProposalsDb(destDir, 'P1', 'pending');
		buildProposalsDb(srcDir, 'P1', 'applied');
		const result = await migrateMemoryFamily(
			localRoot(destDir),
			localRoot(srcDir),
		);
		const Db = loadDatabaseCtor();
		const db = new Db(path.join(destDir, '.swarm', 'memory', 'memory.db'));
		try {
			const kept = db
				.query<{ status: string }, []>(
					"SELECT status FROM memory_proposals WHERE id = 'P1'",
				)
				.get();
			expect(kept?.status).toBe('pending'); // destination version kept
		} finally {
			db.close();
		}
		const audit = result.audit.find((m) => m.filename === 'memory.db');
		expect(audit?.unresolvedCollisions).toContain('P1');
		expect(audit?.resurrectedIds).toHaveLength(0);
	});
});

describe('a destination database without a table of the source', () => {
	const dbFile = (dir: string): string =>
		path.join(dir, '.swarm', 'memory', 'memory.db');
	function tablesOf(dir: string): string[] {
		const Db = loadDatabaseCtor();
		const db = new Db(dbFile(dir));
		try {
			return db
				.query<{ name: string }, []>(
					"SELECT name FROM sqlite_master WHERE type = 'table'",
				)
				.all()
				.map((row) => row.name);
		} finally {
			db.close();
		}
	}
	const builds: Array<[string, (dir: string) => void, string[]]> = [
		[
			'an empty file',
			(dir) => {
				fs.mkdirSync(path.dirname(dbFile(dir)), { recursive: true });
				fs.writeFileSync(dbFile(dir), '');
			},
			[],
		],
		[
			'another table only',
			(dir) => buildProposalsDb(dir, 'P1', 'pending'),
			['memory_proposals'],
		],
	];

	test.each(
		builds,
	)('without memory_items the migration fails: %s', async (_, build, tables) => {
		const destDir = path.join(tmpDir, 'dest');
		const srcDir = path.join(tmpDir, 'src');
		build(destDir);
		buildItemsDb(srcDir, false, { id: 'M', updatedAt: T1, payload: 'v1' });
		await expect(
			migrateMemoryFamily(localRoot(destDir), localRoot(srcDir)),
		).rejects.toThrow(/no memory_items table.*run the command again/);
		expect(tablesOf(destDir)).toEqual(tables);
		expect(readDestItem(srcDir)?.record_json).toBe('v1');
	});

	test.each([
		'memory_proposals',
		'memory_reward_events',
	])('without %s the table is counted and no collision is reported', async (table) => {
		const destDir = path.join(tmpDir, 'dest');
		const srcDir = path.join(tmpDir, 'src');
		buildItemsDb(destDir, false, { id: 'N', updatedAt: T1, payload: 'v1' });
		buildItemsDb(srcDir, false, { id: 'M', updatedAt: T1, payload: 'v1' });
		const Db = loadDatabaseCtor();
		const source = new Db(dbFile(srcDir));
		try {
			source.run(`CREATE TABLE ${table} (id TEXT PRIMARY KEY);`);
			source.run(`INSERT INTO ${table} VALUES ('row');`);
		} finally {
			source.close();
		}
		const result = await migrateMemoryFamily(
			localRoot(destDir),
			localRoot(srcDir),
		);
		expect(result.audit).toEqual([]);
		expect(
			result.perMember.find((m) => m.filename === 'memory.db'),
		).toMatchObject({ merged: 1, skipped: 1 });
	});
});

describe('#2958 outcome-events control (fail-closed, unchanged)', () => {
	test('same-id different-payload outcome events still throw', () => {
		const dest = [
			{
				id: 'e1',
				memoryId: 'M',
				generation: 'g1',
				outcome: { outcome: 'useful', at: T1 },
				anchors: [],
			},
		];
		const src = [
			{
				id: 'e1',
				memoryId: 'M',
				generation: 'g1',
				outcome: { outcome: 'dead_end', at: T2 },
				anchors: [],
			},
		];
		expect(() => _internals.appendUnionOutcomeEvents(dest, src)).toThrow(
			/different payload|identity/i,
		);
	});
});
