/**
 * Supplemental guard coverage for issue #4324. The missing-file state uses the
 * project-db existence seam, so these tests also run on Windows.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals as projectDbInternals } from '../../../src/db/project-db';
import {
	computeMemoryContentHash,
	createMemoryId,
	type MemoryRecord,
	MemoryValidationError,
	SQLiteMemoryProvider,
} from '../../../src/memory';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const CODE = 'memory_db_backing_file_missing';
const realDbFileExists = projectDbInternals.dbFileExists;
const realStatFile = projectDbInternals.statFile;
let root: string;
let dbPath: string;
let provider: SQLiteMemoryProvider;

beforeEach(async () => {
	root = canonicalMkdtemp('swarm-memory-guard-4324-');
	dbPath = path.join(root, '.swarm', 'memory', 'memory.db');
	provider = new SQLiteMemoryProvider(root, {
		enabled: true,
		provider: 'sqlite',
	});
	await provider.initialize();
});

afterEach(() => {
	projectDbInternals.dbFileExists = realDbFileExists;
	projectDbInternals.statFile = realStatFile;
	provider.close();
	removeTreeWithRetry(root);
});

function makeRecord(text: string): MemoryRecord {
	const base = {
		scope: {
			type: 'repository' as const,
			repoId: 'repo-4324',
			repoRoot: path.join(root, 'repo'),
		},
		kind: 'repo_convention' as const,
		text,
	};
	return {
		id: createMemoryId(base),
		...base,
		tags: ['guard-4324'],
		confidence: 0.9,
		stability: 'durable',
		source: { type: 'file', filePath: 'package.json' },
		createdAt: '2026-05-24T12:00:00.000Z',
		updatedAt: '2026-05-24T12:00:00.000Z',
		contentHash: computeMemoryContentHash(base),
		metadata: {},
	};
}

async function refusalCode(run: () => unknown): Promise<string> {
	try {
		await run();
		return 'resolved';
	} catch (error) {
		return error instanceof MemoryValidationError ? error.code : String(error);
	}
}

describe('memory provider backing-file guard (#4324)', () => {
	test('refuses writes, reads and recall when the file is missing', async () => {
		const record = makeRecord('guarded record');
		await provider.upsert(record);
		projectDbInternals.dbFileExists = () => false;

		expect({
			upsert: await refusalCode(() => provider.upsert(record)),
			get: await refusalCode(() => provider.get(record.id)),
			list: await refusalCode(() => provider.list()),
			proposals: await refusalCode(() => provider.listProposals()),
			remove: await refusalCode(() => provider.delete(record.id)),
			recall: await refusalCode(() =>
				provider.recall({
					query: 'guarded record',
					scopes: [record.scope],
					maxItems: 5,
					tokenBudget: 1000,
				}),
			),
		}).toEqual({
			upsert: CODE,
			get: CODE,
			list: CODE,
			proposals: CODE,
			remove: CODE,
			recall: CODE,
		});
	});

	test('withTransaction refuses before it runs the callback', async () => {
		let ran = false;
		projectDbInternals.dbFileExists = () => false;
		const code = await refusalCode(() =>
			provider.withTransaction(() => {
				ran = true;
			}),
		);
		expect({ code, ran }).toEqual({ code: CODE, ran: false });
	});

	test('hasMigration refuses when the file is missing', async () => {
		projectDbInternals.dbFileExists = () => false;
		expect(await refusalCode(() => provider.hasMigration('guard-4324'))).toBe(
			CODE,
		);
	});

	test('markMigration refuses and records nothing', async () => {
		projectDbInternals.dbFileExists = () => false;
		const code = await refusalCode(() =>
			provider.markMigration(994324, 'guard-4324'),
		);
		projectDbInternals.dbFileExists = realDbFileExists;
		expect({ code, marked: provider.hasMigration('guard-4324') }).toEqual({
			code: CODE,
			marked: false,
		});
	});

	test('probes the opened database path', async () => {
		const probed: string[] = [];
		projectDbInternals.dbFileExists = (p) => {
			probed.push(p);
			return true;
		};
		await provider.initialize();
		expect(probed).toEqual([dbPath]);
	});

	test('a probe error other than a missing file does not refuse', async () => {
		projectDbInternals.statFile = () => {
			throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
		};
		expect(await refusalCode(() => provider.list())).toBe('resolved');
	});

	test('close then use opens the database again', async () => {
		const record = makeRecord('written after close');
		projectDbInternals.dbFileExists = () => false;
		expect(await refusalCode(() => provider.upsert(record))).toBe(CODE);
		projectDbInternals.dbFileExists = realDbFileExists;
		provider.close();

		await provider.upsert(record);
		expect(await provider.get(record.id)).toEqual(record);
	});

	test('a closed provider still reports that it is not initialized', async () => {
		provider.close();
		projectDbInternals.dbFileExists = () => false;
		expect({
			transaction: await refusalCode(() => provider.withTransaction(() => {})),
			has: await refusalCode(() => provider.hasMigration('guard-4324')),
			mark: await refusalCode(() =>
				provider.markMigration(994324, 'guard-4324'),
			),
		}).toEqual({
			transaction: 'provider_not_initialized',
			has: 'provider_not_initialized',
			mark: 'provider_not_initialized',
		});
	});

	test('opening the database does not probe for the file', async () => {
		provider.close();
		let probes = 0;
		projectDbInternals.dbFileExists = () => {
			probes += 1;
			return false;
		};
		await provider.initialize();
		expect(probes).toBe(0);
	});

	test.skipIf(process.platform === 'win32')(
		'a refusal does not create a new file',
		async () => {
			fs.unlinkSync(dbPath);
			const code = await refusalCode(() =>
				provider.upsert(makeRecord('refused')),
			);
			expect({ code, exists: fs.existsSync(dbPath) }).toEqual({
				code: CODE,
				exists: false,
			});
		},
	);
});
