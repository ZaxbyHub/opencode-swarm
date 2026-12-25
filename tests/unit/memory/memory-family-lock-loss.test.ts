/**
 * After a lost lock, two migrations into one destination can run at once. Each
 * one must merge its own copy of the source database, or fail.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	migrateMemoryFamily,
} from '../../../src/memory/memory-family-migration';
import type { VettedMemoryRoot } from '../../../src/memory/storage-root';
import { withLosableLocks } from '../../helpers/losable-locks';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

let base: string;

beforeEach(() => {
	base = canonicalMkdtemp('memory-family-lock-loss-');
});

afterEach(() => {
	removeTreeWithRetry(base);
});

const storage = (name: string): string =>
	path.join(base, name, '.swarm', 'memory');
const rootOf = (name: string): VettedMemoryRoot => ({
	kind: 'local',
	root: path.join(base, name, '.swarm'),
	directory: path.join(base, name),
});

function withDb<T>(name: string, use: (db: Database) => T): T {
	const db = new Database(path.join(storage(name), 'memory.db'), {
		create: true,
	});
	try {
		return use(db);
	} finally {
		db.close();
	}
}

function seedDb(name: string, id?: string): void {
	fs.mkdirSync(storage(name), { recursive: true });
	withDb(name, (db) => {
		db.run(
			'CREATE TABLE memory_items (id TEXT PRIMARY KEY, deleted INTEGER, updated_at TEXT)',
		);
		if (id) {
			db.run(`INSERT INTO memory_items VALUES ('${id}', 0, '2026-01-01')`);
		}
	});
}

const idsOf = (name: string): string[] =>
	withDb(name, (db) =>
		db
			.query<{ id: string }, []>('SELECT id FROM memory_items ORDER BY id')
			.all()
			.map((row) => row.id),
	);

describe('two memory migrations into one destination', () => {
	test.each([
		'existing',
		'empty',
	])('a finished one has its rows in the %s destination', async (kind) => {
		seedDb('first', 'row-first');
		seedDb('second', 'row-second');
		if (kind === 'existing') seedDb('shared');
		const sources = ['first', 'second'];
		const migrate = (source: string) =>
			migrateMemoryFamily(rootOf('shared'), rootOf(source));

		await withLosableLocks(
			async () => {
				const results = await Promise.allSettled(sources.map(migrate));
				const present = idsOf('shared');
				for (const [index, result] of results.entries()) {
					if (result.status === 'rejected') continue;
					expect(present).toContain(`row-${sources[index]}`);
				}
				expect(present).not.toEqual([]);
			},
			() => false,
		);

		// A failed one can run again.
		for (const source of sources) await migrate(source);
		expect(idsOf('shared')).toEqual(['row-first', 'row-second']);
		expect(
			fs
				.readdirSync(storage('shared'))
				.filter((name) => name.startsWith('.memory.db.stage')),
		).toEqual([]);
	});

	test.each([
		'existing',
		'empty',
	])('a merge into the %s destination fails when its copy is gone', async (kind) => {
		seedDb('first', 'row-first');
		seedDb('second', 'row-second');
		if (kind === 'existing') seedDb('shared');
		else fs.mkdirSync(storage('shared'), { recursive: true });
		const first = _internals.stageSqliteDb(storage('first'), storage('shared'));
		const second = _internals.stageSqliteDb(
			storage('second'),
			storage('shared'),
		);
		// The second one removed the copy of the first one as a leftover.
		await expect(
			_internals.mergeStagedSqlite(storage('shared'), first!.stagedPath),
		).rejects.toThrow('copy of the source database is gone');
		await _internals.mergeStagedSqlite(storage('shared'), second!.stagedPath);
		expect(idsOf('shared')).toEqual(['row-second']);
	});

	test('a leftover copy of a crashed migration is removed', () => {
		seedDb('first', 'row-first');
		fs.mkdirSync(storage('shared'), { recursive: true });
		for (const name of ['.memory.db.stage', '.memory.db.stage-wal']) {
			fs.writeFileSync(path.join(storage('shared'), name), 'old');
		}
		const staged = _internals.stageSqliteDb(
			storage('first'),
			storage('shared'),
		);
		expect(fs.readdirSync(storage('shared'))).toEqual([
			path.basename(staged!.stagedPath),
		]);
	});
});
