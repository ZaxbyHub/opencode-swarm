/**
 * A holder that lost its lock must not replace a store with data that it read
 * earlier: a second holder may have changed the store since then.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals as hiveInternals,
	transactHiveStore,
} from '../../../src/hooks/hive-transaction';
import {
	MAX_LEGACY_APPLICATION_LOG_ENTRIES,
	recordKnowledgeShown,
} from '../../../src/hooks/knowledge-application';
import {
	appendHiveKnowledgeEvent,
	appendKnowledgeEvent,
	MAX_EVENT_LOG_ENTRIES,
} from '../../../src/hooks/knowledge-events';
import {
	bumpKnowledgeConfidenceBatchResult,
	transactFile,
	transactKnowledge,
} from '../../../src/hooks/knowledge-store';
import type { HiveKnowledgeEntry } from '../../../src/hooks/knowledge-types';
import {
	quarantineEntry,
	restoreEntry,
	unarchiveEntry,
} from '../../../src/hooks/knowledge-validator';
import { migrateKnowledgeFamily } from '../../../src/knowledge/family-migration';
import {
	resolveHiveDataDir,
	resolveHiveEventsPath,
	resolveHiveKnowledgePath,
} from '../../../src/knowledge/hive-paths';
import { claimNextScanBatch } from '../../../src/knowledge/scan-cursor';
import { migrateMemoryFamily } from '../../../src/memory/memory-family-migration';
import {
	releaseQuota,
	reserveQuota,
	resolveQuotaPath,
	todayKey,
} from '../../../src/services/skill-improver-quota';
import { redirectHiveHome } from '../../helpers/hive-home';
import { losingAtWrite, withLosableLocks } from '../../helpers/losable-locks';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';
import { collectUncaughtErrors } from '../../helpers/uncaught-errors';

const LOST = { code: 'ECOMPROMISED' };
const ENTRY = {
	id: '11111111-1111-4111-8111-111111111111',
	tier: 'swarm',
	lesson: 'Run the database migration smoke test before every merge.',
	category: 'process',
	tags: [],
	scope: 'global',
	confidence: 0.5,
	status: 'candidate',
	confirmed_by: [],
	retrieval_outcomes: {},
	schema_version: 2,
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-01-01T00:00:00.000Z',
};

let root: string;
let swarmDir: string;
let restoreHome: () => void;
let consoleWarn: ReturnType<typeof spyOn>;

beforeEach(() => {
	root = canonicalMkdtemp('lock-fences-');
	swarmDir = path.join(root, '.swarm');
	fs.mkdirSync(swarmDir);
	restoreHome = redirectHiveHome(path.join(root, 'home'));
	fs.mkdirSync(resolveHiveDataDir(), { recursive: true });
	consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	consoleWarn.mockRestore();
	restoreHome();
	removeTreeWithRetry(root);
});

function seed(file: string, ...rows: unknown[]): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
	return file;
}

const lineCount = (file: string): number =>
	fs.readFileSync(file, 'utf-8').trimEnd().split('\n').length;

describe('a real lock directory that disappears during a transaction', () => {
	test('gives no uncaught error, a warning, and no write', async () => {
		const uncaught = collectUncaughtErrors();
		const file = seed(path.join(swarmDir, 'store.jsonl'), 'old');
		const writes: unknown[] = [];
		try {
			const transaction = transactFile<string>(
				file,
				async () => {
					fs.rmdirSync(`${swarmDir}.lock`);
					// The refresh of a 5000 ms lock runs after 2500 ms.
					for (let i = 0; i < 500; i++) {
						if (uncaught.errors.length + consoleWarn.mock.calls.length) break;
						await Bun.sleep(10);
					}
					return 'read under a lost lock';
				},
				async (_file, data) => {
					writes.push(data);
				},
				(data) => data,
			);
			await transaction.catch((error) => expect(error).toMatchObject(LOST));
			expect(uncaught.errors).toEqual([]);
			expect(writes).toEqual([]);
			expect(String(consoleWarn.mock.calls[0]?.[0])).toContain(swarmDir);
		} finally {
			uncaught.stop();
		}
	}, 15_000);
});

type Prepared = { file: string; run: () => Promise<unknown> };

const filesBelow = (directory: string): Record<string, string> =>
	Object.fromEntries(
		fs
			.readdirSync(directory, { recursive: true, encoding: 'utf-8' })
			.map((name) => path.join(directory, name))
			.filter((file) => fs.statSync(file).isFile())
			.map((file) => [file, fs.readFileSync(file, 'utf-8')]),
	);

const knowledge = (): string => path.join(swarmDir, 'knowledge.jsonl');

const rejecting: Array<[string, () => Prepared]> = [
	[
		'transactKnowledge',
		() => ({
			file: seed(knowledge(), ENTRY),
			run: () => transactKnowledge(knowledge(), () => []),
		}),
	],
	[
		'quarantineEntry',
		() => ({
			file: seed(knowledge(), ENTRY),
			run: () => quarantineEntry(root, ENTRY.id, 'wrong', 'user'),
		}),
	],
	[
		'restoreEntry',
		() => {
			seed(path.join(swarmDir, 'knowledge-rejected.jsonl'), { id: ENTRY.id });
			return {
				file: seed(path.join(swarmDir, 'knowledge-quarantined.jsonl'), {
					...ENTRY,
					status: 'quarantined',
					original_status: 'candidate',
				}),
				run: () => restoreEntry(root, ENTRY.id),
			};
		},
	],
	[
		'unarchiveEntry',
		() => ({
			file: seed(knowledge(), { ...ENTRY, status: 'archived' }),
			run: () => unarchiveEntry(root, ENTRY.id),
		}),
	],
	[
		'migrateKnowledgeFamily',
		() => {
			const source = path.join(root, 'source');
			seed(path.join(source, 'knowledge.jsonl'), {
				...ENTRY,
				id: '22222222-2222-4222-8222-222222222222',
			});
			return {
				file: seed(knowledge(), ENTRY),
				run: () => migrateKnowledgeFamily(swarmDir, source),
			};
		},
	],
	[
		'migrateMemoryFamily',
		() => {
			const directory = path.join(root, 'wt');
			const local = path.join(directory, '.swarm');
			const cohortRoot = path.join(root, 'cohort', 'memory');
			seed(path.join(local, 'memory', 'memories.jsonl'), { id: 'src-1' });
			return {
				file: seed(path.join(cohortRoot, 'memories.jsonl'), { id: 'dest-1' }),
				run: () =>
					migrateMemoryFamily(
						{
							kind: 'cohort',
							cohortRoot,
							cohortId: 'fence-cohort',
							generation: 1,
							linkId: 'fence-link',
							directory,
						},
						{ kind: 'local', root: local, directory },
					),
			};
		},
	],
	...[reserveQuota, releaseQuota].flatMap((change) =>
		['today', 'on a new day'].map((day): [string, () => Prepared] => [
			`${change.name} ${day}`,
			() => {
				const now = new Date(0);
				return {
					file: seed(resolveQuotaPath(root), {
						date: day === 'today' ? todayKey('utc', now) : '1969-12-31',
						calls_used: 3,
						max_calls: 10,
						window: 'utc',
					}),
					run: () =>
						change(root, { nCalls: 1, maxCalls: 10, window: 'utc', now }),
				};
			},
		]),
	),
];

describe('no store is replaced after the lock is lost', () => {
	test.each(rejecting)('%s rejects', async (_name, prepare) => {
		await withLosableLocks(async () => {
			const { file, run } = prepare();
			const before = filesBelow(root);
			expect(before[file]).toBeDefined();
			await expect(run()).rejects.toMatchObject(LOST);
			expect(filesBelow(root)).toEqual(before);
		});
	});

	test('a confidence batch reports a failure, so that its feedback is kept', async () => {
		const file = seed(knowledge(), ENTRY);
		const before = fs.readFileSync(file, 'utf-8');
		await withLosableLocks(async () => {
			const result = await bumpKnowledgeConfidenceBatchResult(root, [
				{ id: ENTRY.id, delta: 0.1 },
			]);
			expect(result).toEqual({ applied: 0, failed: true });
			expect(fs.readFileSync(file, 'utf-8')).toBe(before);
		});
	});

	test('a confidence batch that saved the project part is not retried', async () => {
		const other = { ...ENTRY, id: '33333333-3333-4333-8333-333333333333' };
		const local = seed(knowledge(), ENTRY);
		const hive = seed(resolveHiveKnowledgePath(), other);
		const hiveBefore = fs.readFileSync(hive, 'utf-8');
		await withLosableLocks(
			async () => {
				const result = await bumpKnowledgeConfidenceBatchResult(root, [
					{ id: ENTRY.id, delta: 0.1 },
					{ id: other.id, delta: 0.1 },
				]);
				expect(result).toEqual({ applied: 1, failed: false });
			},
			(target) => target === path.dirname(hive),
		);
		expect(JSON.parse(fs.readFileSync(local, 'utf-8')).confidence).toBe(0.6);
		expect(fs.readFileSync(hive, 'utf-8')).toBe(hiveBefore);
		expect(String(consoleWarn.mock.calls.at(-1)?.[0])).toContain(
			'confidence updates of 1 hive entries were dropped',
		);
	});

	test('a confidence batch for hive entries only reports a failure', async () => {
		const hive = seed(resolveHiveKnowledgePath(), ENTRY);
		const before = fs.readFileSync(hive, 'utf-8');
		await withLosableLocks(
			async () => {
				const result = await bumpKnowledgeConfidenceBatchResult(root, [
					{ id: ENTRY.id, delta: 0.1 },
				]);
				expect(result).toEqual({ applied: 0, failed: true });
			},
			(target) => target === path.dirname(hive),
		);
		expect(fs.readFileSync(hive, 'utf-8')).toBe(before);
	});

	test('claimNextScanBatch claims nothing', async () => {
		seed(knowledge(), ENTRY);
		const before = fs.readdirSync(swarmDir);
		await withLosableLocks(async () => {
			await expect(claimNextScanBatch(root)).rejects.toMatchObject(LOST);
			expect(fs.readdirSync(swarmDir)).toEqual(before);
		});
	});

	test('transactHiveStore reports an aborted commit', async () => {
		const hive = seed(resolveHiveKnowledgePath(), ENTRY);
		const before = fs.readFileSync(hive, 'utf-8');
		await withLosableLocks(async () => {
			const result = await transactHiveStore(() => ({
				kind: 'commit',
				entries: [],
				return: 'not committed',
			}));
			expect(result.committed).toBe(false);
			expect(result.return).toBeUndefined();
			expect(result.diagnostics.join(' ')).toContain('hive lock lost');
			expect(fs.readFileSync(hive, 'utf-8')).toBe(before);
		});
	});
});

describe('the trim of a log after the lock is lost', () => {
	const rows = (count: number): object[] =>
		Array.from({ length: count }, (_, i) => ({ row: i }));

	test('is skipped in the application log', async () => {
		const max = MAX_LEGACY_APPLICATION_LOG_ENTRIES;
		const log = seed(
			path.join(swarmDir, 'knowledge-application.jsonl'),
			...rows(max),
		);
		await withLosableLocks(async () => {
			await recordKnowledgeShown(root, [ENTRY.id], {});
		});
		expect(lineCount(log)).toBe(max + 1);
	});

	test('is skipped in the project and hive event logs', async () => {
		const max = MAX_EVENT_LOG_ENTRIES;
		const event = { type: 'injection_skip', reason: 'test' } as never;
		const local = seed(
			path.join(swarmDir, 'knowledge-events.jsonl'),
			...rows(max),
		);
		const hive = seed(resolveHiveEventsPath(), ...rows(max));
		await withLosableLocks(async () => {
			await appendKnowledgeEvent(root, event);
			await appendHiveKnowledgeEvent(event);
		});
		expect(lineCount(local)).toBe(max + 1);
		expect(lineCount(hive)).toBe(max + 1);
	});

	test('still removes events whose counts are already saved', async () => {
		const max = MAX_EVENT_LOG_ENTRIES;
		const event = { type: 'injection_skip', reason: 'test' } as never;
		const log = seed(
			path.join(swarmDir, 'knowledge-events.jsonl'),
			...rows(max),
		);
		const peerLine = '{"row":"peer"}';
		// A stop here would leave them in the log and in the saved counts.
		await losingAtWrite(
			(target) => target.endsWith('knowledge-counter-baseline.json'),
			() => appendKnowledgeEvent(root, event),
			() => fs.appendFileSync(log, `${peerLine}\n`),
		);
		const kept = fs.readFileSync(log, 'utf-8');
		expect(kept).not.toContain('{"row":0}');
		// The price, see "Known caveats" in the release note.
		expect(kept).not.toContain(peerLine);
		expect(lineCount(log)).toBe(max);
	});

	test('is skipped in the hive audit log of a commit', async () => {
		const max = MAX_EVENT_LOG_ENTRIES;
		const hive = seed(resolveHiveEventsPath(), ...rows(max));
		const write = hiveInternals.atomicWriteFile;
		try {
			await withLosableLocks(
				async (lose) => {
					hiveInternals.atomicWriteFile = async (...args) => {
						await write(...args);
						lose();
					};
					const result = await transactHiveStore(() => ({
						kind: 'commit',
						entries: [ENTRY as unknown as HiveKnowledgeEntry],
						audit: [{ line: '{"row":"audit"}' }],
						return: 'committed',
					}));
					expect(result.committed).toBe(true);
				},
				() => false,
			);
		} finally {
			hiveInternals.atomicWriteFile = write;
		}
		expect(lineCount(hive)).toBe(max + 1);
	});
});
