/**
 * A rewrite of the JSONL memory files uses rows that were read earlier under
 * the lock. After a loss it would drop the rows that a second holder added.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	computeMemoryContentHash,
	createMemoryId,
	LocalJsonlMemoryProvider,
	type MemoryRecord,
} from '../../../src/memory';
import { withLosableLocks } from '../../helpers/losable-locks';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const LOST = { code: 'ECOMPROMISED' };
const FILES = ['memories.jsonl', 'outcome-events.jsonl'] as const;

let root: string;
let provider: LocalJsonlMemoryProvider;
let removable: MemoryRecord;
let consoleWarn: ReturnType<typeof spyOn>;

function memory(text: string): MemoryRecord {
	const base = {
		scope: { type: 'repository' as const, repoId: 'repo-a' },
		kind: 'code_pattern' as const,
		text,
	};
	return {
		id: createMemoryId(base),
		...base,
		tags: [],
		confidence: 0.8,
		stability: 'durable',
		source: { type: 'file', filePath: 'src/parser.ts' },
		createdAt: '2026-08-19T10:00:00.000Z',
		updatedAt: '2026-08-19T10:00:00.000Z',
		contentHash: computeMemoryContentHash(base),
		metadata: {},
	};
}

const fileOf = (name: string): string =>
	path.join(root, '.swarm', 'memory', name);
const contents = (): Record<string, string> =>
	Object.fromEntries(
		FILES.map((name) => [name, fs.readFileSync(fileOf(name), 'utf-8')]),
	);

beforeEach(async () => {
	root = canonicalMkdtemp('jsonl-lock-loss-');
	consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
	provider = new LocalJsonlMemoryProvider(root, {
		enabled: true,
		provider: 'local-jsonl',
		hardDelete: true,
	});
	// A rewrite drops the older row of this memory, and a deleted memory
	// with its outcome: both files change.
	removable = memory('Superseded pattern.');
	await provider.upsert(removable);
	await provider.appendOutcome(removable.id, {
		id: 'outcome-1',
		outcome: { outcome: 'useful', at: '2026-08-19T11:00:00.000Z' },
	});
	await provider.upsert({ ...removable, supersededBy: 'mem_other' });
	await provider.upsert(memory('Kept pattern.'));
});

afterEach(async () => {
	await provider.close?.();
	consoleWarn.mockRestore();
	removeTreeWithRetry(root);
});

/**
 * Compacts, and calls `onRewrite` after the rows were read: `now` is read at
 * that point, and nothing is awaited between it and the first write.
 */
const compact = (onRewrite: () => void) =>
	provider.compactMaintenance({
		dryRun: false,
		get now() {
			onRewrite();
			return undefined;
		},
	});

describe('a rewrite after the lock is lost', () => {
	test.each([
		['compactMaintenance', () => compact(() => {})],
		['compact', () => provider.compact()],
		['a hard delete', () => provider.delete(removable.id)],
	] as const)('%s changes no file', async (_name, rewrite) => {
		const before = contents();
		await withLosableLocks(async () => {
			await expect(rewrite()).rejects.toMatchObject(LOST);
		});
		expect(contents()).toEqual(before);
		// The same call does change the files when the lock is held.
		await rewrite();
		expect(contents()).not.toEqual(before);
	});

	test.each([
		['before the first write', (lose: () => void) => lose()],
		['during the first write', (lose: () => void) => queueMicrotask(lose)],
	] as const)('keeps a row of the new holder, %s', async (_name, when) => {
		const peer = memory('Pattern of the new holder.');
		let outcome: unknown;
		await withLosableLocks(
			async (lose) => {
				const takeOver = (): void => {
					fs.appendFileSync(
						fileOf('memories.jsonl'),
						`${JSON.stringify(peer)}\n`,
					);
					lose();
				};
				outcome = await compact(() => when(takeOver)).catch((error) => error);
			},
			() => false,
		);
		expect((await provider.get(peer.id))?.text).toBe(peer.text);
		expect(outcome).toMatchObject(LOST);

		// The compaction can run again.
		await compact(() => {});
		const kept = await provider.list({ includeInactive: true });
		expect(kept.map((entry) => entry.text).sort()).toEqual([
			'Kept pattern.',
			peer.text,
		]);
	});
});
