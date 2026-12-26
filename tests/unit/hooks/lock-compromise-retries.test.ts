/**
 * An operation that stops because its lock was lost is run again by its caller.
 * That second run must finish the work, and must not count anything twice.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	applyKnowledgeVerdictFeedback,
	_internals as eventInternals,
} from '../../../src/hooks/knowledge-events';
import type { ReceiptMembership } from '../../../src/hooks/knowledge-receipt-ledger';
import {
	quarantineEntry,
	restoreEntry,
} from '../../../src/hooks/knowledge-validator';
import { KNOWLEDGE_FAMILY } from '../../../src/knowledge/family-manifest';
import { migrateKnowledgeFamily } from '../../../src/knowledge/family-migration';
import { resolveHiveKnowledgePath } from '../../../src/knowledge/hive-paths';
import { redirectHiveHome } from '../../helpers/hive-home';
import {
	losingAfterWrite,
	losingAtWrite,
	withLosableLocks,
} from '../../helpers/losable-locks';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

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
	root = canonicalMkdtemp('lock-retries-');
	swarmDir = path.join(root, '.swarm');
	fs.mkdirSync(swarmDir);
	restoreHome = redirectHiveHome(path.join(root, 'home'));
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

const rowsOf = (file: string): Array<Record<string, unknown>> =>
	fs
		.readFileSync(file, 'utf-8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));

describe('migrateKnowledgeFamily after a lost lock', () => {
	const rollup = (shown_count: number): object => ({
		shown_count,
		violation_timestamps: [],
	});

	/** The source holds a near-duplicate and counters: both merges are sums. */
	function seedPair(name: string): { destination: string; source: string } {
		const destination = path.join(root, name, 'shared');
		const source = path.join(root, name, 'local');
		const outcomes = (shown_count: number): object => ({
			retrieval_outcomes: { shown_count },
		});
		seed(path.join(destination, 'knowledge.jsonl'), {
			...ENTRY,
			...outcomes(1),
		});
		seed(path.join(source, 'knowledge.jsonl'), {
			...ENTRY,
			...outcomes(10),
			id: '22222222-2222-4222-8222-222222222222',
		});
		const counters = 'knowledge-counter-baseline.json';
		seed(path.join(destination, counters), { [ENTRY.id]: rollup(1) });
		seed(path.join(source, counters), { [ENTRY.id]: rollup(10) });
		return { destination, source };
	}

	const contents = (directory: string): string[] =>
		KNOWLEDGE_FAMILY.map(({ filename }) =>
			fs.readFileSync(path.join(directory, filename), 'utf-8'),
		);

	test('a second run gives the same store, wherever the first one stopped', async () => {
		const clean = seedPair('clean');
		await migrateKnowledgeFamily(clean.destination, clean.source);
		const expected = contents(clean.destination);
		expect(expected.join('')).toContain('"shown_count":11');

		let stopped = 0;
		for (let count = 1; count <= KNOWLEDGE_FAMILY.length; count++) {
			const { destination, source } = seedPair(`lost-${count}`);
			let failed = false;
			await losingAfterWrite(count, () =>
				migrateKnowledgeFamily(destination, source).catch((error) => {
					expect(error).toMatchObject(LOST);
					failed = true;
				}),
			);
			// `/swarm link` keeps the old pointer after a failure and can run again.
			if (failed) {
				stopped++;
				await migrateKnowledgeFamily(destination, source);
			}
			expect({ count, files: contents(destination) }).toEqual({
				count,
				files: expected,
			});
		}
		// A loss after `knowledge.jsonl` or the counter file does not stop it.
		expect(stopped).toBe(KNOWLEDGE_FAMILY.length - 2);
	}, 30_000);

	test('the counter file keeps counts that the new owner saved', async () => {
		const { destination, source } = seedPair('counters');
		const counters = path.join(destination, 'knowledge-counter-baseline.json');
		await losingAtWrite(
			(target) => target.endsWith('knowledge.jsonl'),
			() => migrateKnowledgeFamily(destination, source),
			() => seed(counters, { [ENTRY.id]: rollup(500), peer: rollup(7) }),
		);
		expect(rowsOf(counters)).toMatchObject([
			{ [ENTRY.id]: { shown_count: 510 }, peer: { shown_count: 7 } },
		]);
	});
});

test('a counter file that is unreadable at the second read keeps its counts', async () => {
	const counters = 'knowledge-counter-baseline.json';
	const destination = path.join(root, 'shared');
	const source = path.join(root, 'local');
	const rollup = (applied: number): object => ({
		[ENTRY.id]: { shown_count: applied, violation_timestamps: [] },
	});
	const file = seed(path.join(destination, counters), rollup(1));
	seed(path.join(source, counters), rollup(10));
	await losingAtWrite(
		(target) => target.endsWith('knowledge.jsonl'),
		() => migrateKnowledgeFamily(destination, source),
		() => fs.writeFileSync(file, '{"torn'),
	);
	expect(rowsOf(file)).toMatchObject([{ [ENTRY.id]: { shown_count: 11 } }]);
});

describe('quarantine and restore after a lost lock', () => {
	const file = (name: string): string => path.join(swarmDir, name);

	test('the quarantine log is not trimmed, and the rejection is recorded', async () => {
		seed(file('knowledge.jsonl'), ENTRY);
		const old = Array.from({ length: 100 }, (_, i) => ({
			...ENTRY,
			id: `${i}`,
		}));
		seed(file('knowledge-quarantined.jsonl'), ...old);
		await losingAfterWrite(1, () =>
			expect(
				quarantineEntry(root, ENTRY.id, 'wrong', 'user'),
			).rejects.toMatchObject(LOST),
		);
		expect(rowsOf(file('knowledge-quarantined.jsonl'))).toHaveLength(101);
		expect(rowsOf(file('knowledge-rejected.jsonl'))).toMatchObject([
			{ id: ENTRY.id },
		]);
	});

	test('a restore that stopped can run again', async () => {
		seed(file('knowledge.jsonl'));
		seed(file('knowledge-quarantined.jsonl'), {
			...ENTRY,
			status: 'quarantined',
			original_status: 'candidate',
		});
		seed(file('knowledge-rejected.jsonl'), { id: ENTRY.id }, { id: 'other' });
		const writes = await losingAfterWrite(1, () =>
			expect(restoreEntry(root, ENTRY.id)).rejects.toMatchObject(LOST),
		);
		// The second file was not replaced after the loss.
		expect(writes).toBe(1);

		await restoreEntry(root, ENTRY.id);
		expect(rowsOf(file('knowledge.jsonl'))).toMatchObject([
			{ id: ENTRY.id, status: 'candidate' },
		]);
		expect(rowsOf(file('knowledge-quarantined.jsonl'))).toEqual([]);
		expect(rowsOf(file('knowledge-rejected.jsonl'))).toEqual([{ id: 'other' }]);
	});
});

describe('verdict feedback after a lost lock', () => {
	const committed_at = '2026-01-02T00:00:00.000Z';
	const membership = (
		entry_id: string,
		outcome: 'applied' | 'violated',
	): ReceiptMembership => ({
		trace_id: 'trace',
		entry_id,
		session_id: 'session',
		critical: false,
		committed_at,
		membership_event_id: `membership-${entry_id}`,
		grace_days: 7,
		exposure_kind: 'legacy_unknown',
		origin: 'v2',
		terminal: {
			outcome,
			source: 'test',
			event_id: `terminal-${entry_id}`,
			committed_at,
		},
	});
	const query = eventInternals.queryHistoricalOutcomes;
	const setVerdicts = (
		outcome: 'applied' | 'violated',
		...ids: string[]
	): void => {
		eventInternals.queryHistoricalOutcomes = async () => ({
			ok: true,
			memberships: ids.map((id) => membership(id, outcome)),
		});
	};
	afterEach(() => {
		eventInternals.queryHistoricalOutcomes = query;
	});

	test('is kept, and is applied once', async () => {
		const store = seed(path.join(swarmDir, 'knowledge.jsonl'), ENTRY);
		setVerdicts('applied', ENTRY.id);
		await withLosableLocks(async () => {
			// phase_complete saves its marker only when a timestamp is returned.
			expect(await applyKnowledgeVerdictFeedback(root)).toEqual({
				processed: 0,
				bumps: 0,
			});
		});
		for (const bumps of [1, 0]) {
			expect(await applyKnowledgeVerdictFeedback(root)).toEqual({
				processed: 1,
				bumps,
				lastProcessedTimestamp: committed_at,
				lastProcessedEventId: `terminal-${ENTRY.id}`,
			});
		}
		expect(rowsOf(store)[0].confidence).toBeCloseTo(0.53);
	});

	test('of the hive is kept if only the project part is saved', async () => {
		const other = { ...ENTRY, id: '33333333-3333-4333-8333-333333333333' };
		const store = seed(path.join(swarmDir, 'knowledge.jsonl'), ENTRY);
		// The project entry goes first: its hive row with the same ID gets nothing,
		// also when the second run skips the project entry.
		const hive = seed(resolveHiveKnowledgePath(), other, ENTRY);
		const confidences = (file: string): unknown[] =>
			rowsOf(file).map((row) => row.confidence);
		setVerdicts('applied', ENTRY.id, other.id);
		await withLosableLocks(
			async () => {
				// phase_complete reports every run that has bumps to the agent, and
				// this run is not complete.
				expect(await applyKnowledgeVerdictFeedback(root)).toEqual({
					processed: 0,
					bumps: 0,
				});
			},
			(target) => target === path.dirname(hive),
		);
		expect(confidences(store)).toEqual([0.53]);
		expect(confidences(hive)).toEqual([0.5, 0.5]);

		expect(await applyKnowledgeVerdictFeedback(root)).toEqual({
			processed: 2,
			bumps: 1,
			lastProcessedTimestamp: committed_at,
			lastProcessedEventId: `terminal-${other.id}`,
		});
		expect(confidences(store)).toEqual([0.53]);
		expect(confidences(hive)).toEqual([0.53, 0.5]);
	});

	test('of the hive does not stop the floor action for the project part', async () => {
		const other = { ...ENTRY, id: '33333333-3333-4333-8333-333333333333' };
		const store = seed(path.join(swarmDir, 'knowledge.jsonl'), {
			...ENTRY,
			confidence: 0.12,
			retrieval_outcomes: { violated_count: 5 },
		});
		const hive = seed(resolveHiveKnowledgePath(), other);
		setVerdicts('violated', ENTRY.id, other.id);
		// The next run skips the project entry, so the action must run now.
		await withLosableLocks(
			async () => {
				await applyKnowledgeVerdictFeedback(root);
			},
			(target) => target === path.dirname(hive),
		);
		expect(rowsOf(store)).toMatchObject([
			{ confidence: 0.1, confidence_floor_demoted: true },
		]);
	});
});
