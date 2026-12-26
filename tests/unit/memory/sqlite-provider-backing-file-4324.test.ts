import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	computeMemoryContentHash,
	createMemoryId,
	type MemoryProposalStore,
	type MemoryProvider,
	type MemoryRecord,
	MemoryValidationError,
	resolveMemoryConfig,
	SQLiteMemoryProvider,
} from '../../../src/memory';
import {
	clearPool,
	getOrCreateProvider,
} from '../../../src/memory/provider-pool';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

type ProviderUnderTest = MemoryProvider & MemoryProposalStore;

type WriteObservation =
	| { kind: 'resolved' }
	| { kind: 'validation-rejection'; code: string }
	| { kind: 'other-rejection'; detail: string };

let root: string;
const directProviders: SQLiteMemoryProvider[] = [];

beforeEach(() => {
	root = canonicalMkdtemp('swarm-memory-4324-');
});

afterEach(() => {
	for (const provider of directProviders.splice(0)) {
		provider.close();
	}
	// This really closes pooled providers; their public close only releases a ref.
	clearPool();
	removeTreeWithRetry(root);
});

function createDirectProvider(directory: string): SQLiteMemoryProvider {
	const provider = new SQLiteMemoryProvider(directory, {
		enabled: true,
		provider: 'sqlite',
	});
	directProviders.push(provider);
	return provider;
}

function createPooledProvider(directory: string): ProviderUnderTest {
	return getOrCreateProvider(
		directory,
		resolveMemoryConfig({ enabled: true, provider: 'sqlite' }),
	);
}

function makeRecord(directory: string, text: string): MemoryRecord {
	const base = {
		scope: {
			type: 'repository' as const,
			repoId: 'repo-4324',
			repoRoot: path.join(directory, 'repo'),
		},
		kind: 'repo_convention' as const,
		text,
	};
	return {
		id: createMemoryId(base),
		...base,
		tags: ['acceptance-4324'],
		confidence: 0.9,
		stability: 'durable',
		source: { type: 'file', filePath: 'package.json' },
		createdAt: '2026-05-24T12:00:00.000Z',
		updatedAt: '2026-05-24T12:00:00.000Z',
		contentHash: computeMemoryContentHash(base),
		metadata: {},
	};
}

function deleteBackingFiles(directory: string): void {
	const databasePath = path.join(directory, '.swarm', 'memory', 'memory.db');
	if (!fs.existsSync(databasePath)) {
		throw new Error(`setup did not create ${databasePath}`);
	}
	for (const filename of ['memory.db', 'memory.db-wal', 'memory.db-shm']) {
		try {
			fs.unlinkSync(path.join(directory, '.swarm', 'memory', filename));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
	}
}

async function observeWrite(
	write: () => Promise<unknown>,
): Promise<WriteObservation> {
	try {
		await write();
		return { kind: 'resolved' };
	} catch (error) {
		if (error instanceof MemoryValidationError) {
			return { kind: 'validation-rejection', code: error.code };
		}
		const detail =
			error instanceof Error
				? `${error.name}: ${error.message}`
				: String(error);
		return { kind: 'other-rejection', detail };
	}
}

async function readAfterRealClose(
	directory: string,
	provider: ProviderUnderTest,
	pooled: boolean,
	id: string,
): Promise<MemoryRecord | null> {
	if (pooled) {
		clearPool();
	} else {
		await provider.close?.();
	}
	const reopened = createDirectProvider(directory);
	return await reopened.get(id);
}

async function assessPostDeletionWrite(
	directory: string,
	provider: ProviderUnderTest,
	pooled: boolean,
	record: MemoryRecord,
	write: () => Promise<unknown>,
): Promise<{ accepted: boolean; observed: string }> {
	const outcome = await observeWrite(write);
	const reloaded = await readAfterRealClose(
		directory,
		provider,
		pooled,
		record.id,
	);

	if (outcome.kind === 'validation-rejection') {
		return {
			accepted: true,
			observed: `write-rejected-MemoryValidationError(${outcome.code})`,
		};
	}
	if (outcome.kind === 'other-rejection') {
		return {
			accepted: false,
			observed: `write-rejected-with-non-validation-error(${outcome.detail})`,
		};
	}

	const durable = reloaded?.id === record.id && reloaded.text === record.text;
	return {
		accepted: durable,
		observed: durable
			? 'write-resolved-row-readable-after-close-reopen'
			: 'write-resolved-row-lost-after-close-reopen',
	};
}

test.skipIf(process.platform === 'win32')(
	'AC5: direct provider never reports success for a row lost after backing-file deletion',
	async () => {
		const provider = createDirectProvider(root);
		await provider.initialize();
		const record = makeRecord(root, 'direct upsert after deletion');
		deleteBackingFiles(root);

		const result = await assessPostDeletionWrite(
			root,
			provider,
			false,
			record,
			() => provider.upsert(record),
		);

		expect(result.accepted, `TARGET_4324_AC5: ${result.observed}`).toBe(true);
	},
);

test.skipIf(process.platform === 'win32')(
	'AC5: pooled provider never reports success for a row lost after backing-file deletion',
	async () => {
		const provider = createPooledProvider(root);
		await provider.initialize();
		const record = makeRecord(root, 'pooled upsert after deletion');
		deleteBackingFiles(root);

		const result = await assessPostDeletionWrite(
			root,
			provider,
			true,
			record,
			() => provider.upsert(record),
		);

		expect(result.accepted, `TARGET_4324_AC5: ${result.observed}`).toBe(true);
	},
);

test.skipIf(process.platform === 'win32')(
	'AC6: direct provider transaction never reports success for a row lost after backing-file deletion',
	async () => {
		const provider = createDirectProvider(root);
		await provider.initialize();
		const record = makeRecord(root, 'direct transaction after deletion');
		deleteBackingFiles(root);

		const result = await assessPostDeletionWrite(
			root,
			provider,
			false,
			record,
			() =>
				provider.withTransaction(async () => {
					await provider.upsert(record);
				}),
		);

		expect(result.accepted, `TARGET_4324_AC6: ${result.observed}`).toBe(true);
	},
);

test.skipIf(process.platform === 'win32')(
	'AC6: pooled provider transaction never reports success for a row lost after backing-file deletion',
	async () => {
		const provider = createPooledProvider(root);
		await provider.initialize();
		const record = makeRecord(root, 'pooled transaction after deletion');
		deleteBackingFiles(root);

		const result = await assessPostDeletionWrite(
			root,
			provider,
			true,
			record,
			() =>
				provider.withTransaction(async () => {
					await provider.upsert(record);
				}),
		);

		expect(result.accepted, `TARGET_4324_AC6: ${result.observed}`).toBe(true);
	},
);

test('AC7: direct writes remain durable while the backing file exists', async () => {
	const provider = createDirectProvider(root);
	await provider.initialize();
	const record = makeRecord(root, 'ordinary durable direct write');
	await provider.upsert(record);
	provider.close();

	const reopened = createDirectProvider(root);
	const reloaded = await reopened.get(record.id);

	expect(reloaded).toEqual(record);
});

test('AC7: repeated pool lookup reuses the provider and pooled writes remain durable', async () => {
	const first = createPooledProvider(root);
	await first.initialize();
	const second = createPooledProvider(root);
	const record = makeRecord(root, 'ordinary durable pooled write');
	await second.upsert(record);

	clearPool();
	const reopened = createDirectProvider(root);
	const reloaded = await reopened.get(record.id);

	expect({
		sameProvider: first === second,
		durable: reloaded?.id === record.id && reloaded.text === record.text,
	}).toEqual({ sameProvider: true, durable: true });
});
