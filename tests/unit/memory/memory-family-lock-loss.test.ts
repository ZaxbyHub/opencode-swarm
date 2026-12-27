/**
 * After a lost lock, two migrations into one destination can run at once. Each
 * one must merge its own copy of the source database, or fail. A migration that
 * sees the loss stops before the next file.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	migrateMemoryFamily,
} from '../../../src/memory/memory-family-migration';
import type { VettedMemoryRoot } from '../../../src/memory/storage-root';
import { _internals as atomicWrite } from '../../../src/utils/atomic-write';
import { losingAtWrite, withLosableLocks } from '../../helpers/losable-locks';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

/** What may stop one of two migrations that run at once. */
const ALLOWED_FAILURE =
	/copy of the source database is gone|database is locked/;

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
					if (result.status === 'rejected') {
						expect(String(result.reason)).toMatch(ALLOWED_FAILURE);
						continue;
					}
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

describe('the move into an empty destination', () => {
	const rename = atomicWrite.renameSync;
	afterEach(() => {
		atomicWrite.renameSync = rename;
	});
	const destination = (): string => path.join(storage('shared'), 'memory.db');
	function stage(): string {
		seedDb('first', 'row-first');
		fs.mkdirSync(storage('shared'), { recursive: true });
		return _internals.stageSqliteDb(storage('first'), storage('shared'))!
			.stagedPath;
	}

	test('lets no other work run between its files', async () => {
		const stagedPath = stage();
		fs.writeFileSync(`${stagedPath}-wal`, 'frames');
		let otherWorkRan = false;
		const moved: Array<[string, string, boolean]> = [];
		atomicWrite.renameSync = (from, to) => {
			rename(from, to);
			// Read here: opening the database later can remove the file.
			const content = to.endsWith('-wal') ? fs.readFileSync(to, 'utf-8') : '';
			moved.push([path.basename(to), content, otherWorkRan]);
			queueMicrotask(() => {
				otherWorkRan = true;
			});
		};
		await _internals.mergeStagedSqlite(storage('shared'), stagedPath);
		expect(moved).toEqual([
			['memory.db', '', false],
			['memory.db-wal', 'frames', false],
		]);
	});

	// How far the other process is at the retry, and the rest of its work.
	const peers: Array<[string, () => void, () => void]> = [
		[
			'an empty',
			() => fs.writeFileSync(destination(), ''),
			() => seedDb('shared', 'row-peer'),
		],
		[
			'a partly created',
			() =>
				withDb('shared', (db) => {
					db.run('CREATE TABLE memory_items (id TEXT PRIMARY KEY)');
				}),
			() =>
				withDb('shared', (db) => {
					db.run('ALTER TABLE memory_items ADD COLUMN deleted INTEGER');
					db.run('ALTER TABLE memory_items ADD COLUMN updated_at TEXT');
					db.run(
						"INSERT INTO memory_items VALUES ('row-peer', 0, '2026-01-01')",
					);
				}),
		],
		['a complete', () => seedDb('shared', 'row-peer'), () => {}],
	];
	test.each(
		peers,
	)('stops at %s database that appears before a retry', async (_, start, finish) => {
		seedDb('first', 'row-first');
		const bytes = (): string => fs.readFileSync(destination(), 'hex');
		let attempts = 0;
		let peerBytes = '';
		atomicWrite.renameSync = (from, to) => {
			if (to === destination() && ++attempts === 1) {
				start();
				peerBytes = bytes();
				throw Object.assign(new Error('busy'), { code: 'EPERM' });
			}
			rename(from, to);
		};
		const migrate = () =>
			migrateMemoryFamily(rootOf('shared'), rootOf('first'));

		await expect(migrate()).rejects.toThrow('run the command again');
		expect(attempts).toBe(1);
		expect(bytes()).toBe(peerBytes);

		finish();
		await migrate();
		expect(idsOf('shared')).toEqual(['row-first', 'row-peer']);
		expect(
			fs
				.readdirSync(storage('shared'))
				.filter((name) => name.startsWith('.memory.db.stage')),
		).toEqual([]);
	});
});

const file = (name: string, member: string): string =>
	path.join(storage(name), member);
function seedRows(name: string, member: string, rows: object[]): void {
	fs.mkdirSync(storage(name), { recursive: true });
	fs.writeFileSync(
		file(name, member),
		rows.map((row) => `${JSON.stringify(row)}\n`).join(''),
	);
}

/** `first` has newer live rows of memories that are deleted in `shared`. */
function seedDeletedMemories(ids: string[]): void {
	const rows = (updatedAt: string, deleted: boolean): object[] =>
		ids.map((id) => ({ id, updatedAt, metadata: { deleted } }));
	seedRows('first', 'memories.jsonl', rows('2026-02-02T00:00:00.000Z', false));
	seedRows('shared', 'memories.jsonl', rows('2026-01-01T00:00:00.000Z', true));
}

test('a loss between two files stops the migration and reports what is merged', async () => {
	seedDeletedMemories(['mem-again']);
	seedRows('first', 'proposals.jsonl', [{ id: 'proposal-new' }]);
	seedRows('shared', 'proposals.jsonl', [{ id: 'proposal-old' }]);
	const before = fs.readFileSync(file('shared', 'proposals.jsonl'), 'utf-8');
	const consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
	try {
		await losingAtWrite(
			(target) => target === file('shared', 'memories.jsonl'),
			() =>
				expect(
					migrateMemoryFamily(rootOf('shared'), rootOf('first')),
				).rejects.toMatchObject({ code: 'ECOMPROMISED' }),
		);
		expect(fs.readFileSync(file('shared', 'proposals.jsonl'), 'utf-8')).toBe(
			before,
		);
		expect(consoleWarn.mock.calls.at(-1)).toMatchObject([
			expect.stringContaining(
				'stopped after some files were merged; collisions found in them',
			),
			[{ filename: 'memories.jsonl', resurrectedIds: ['mem-again'] }],
		]);
	} finally {
		consoleWarn.mockRestore();
	}
});

test('the report of a stopped migration bounds and cleans the ids of the store', async () => {
	const text = (id: string): object => ({ id, content: 'no time stamp' });
	const plain = ['b', 'c', 'd', 'e', 'f', 'g'];
	// What must not reach a terminal: ANSI, bidi controls, C0 and C1 controls.
	const hostile =
		'\u202e\u001b[31m\n\r\u0007\u007f\u009b\u061c\u200e\u200f\u2066';
	seedDeletedMemories([`${hostile}${'x'.repeat(3_000)}`, ...plain]);
	for (const name of ['first', 'shared']) {
		seedRows(name, 'proposals.jsonl', [
			{ ...text(`${hostile}${'y'.repeat(3_000)}`), side: name },
			...plain.map((id) => ({ ...text(id), side: name })),
		]);
		seedRows(name, 'audit.jsonl', [{ id: `audit-${name}` }]);
	}
	const consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
	try {
		await losingAtWrite(
			(target) => target === file('shared', 'proposals.jsonl'),
			() =>
				expect(
					migrateMemoryFamily(rootOf('shared'), rootOf('first')),
				).rejects.toMatchObject({ code: 'ECOMPROMISED' }),
		);
		const ids = (start: string): string[] => [
			`${start.repeat(39)}…`,
			...plain.slice(0, 4),
			'+2 more',
		];
		expect(consoleWarn.mock.calls.at(-1)?.[1]).toEqual([
			{
				filename: 'memories.jsonl',
				resurrectedIds: ids('x'),
				supersededCount: 0,
				unresolvedCollisions: [],
			},
			{
				filename: 'proposals.jsonl',
				resurrectedIds: [],
				supersededCount: 0,
				unresolvedCollisions: ids('y'),
			},
		]);
	} finally {
		consoleWarn.mockRestore();
	}
});
