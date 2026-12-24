import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	commitDisplayedMembership,
	commitPhaseClosed,
	compactKnowledgeReceiptLedger,
	ensureLegacyCutover,
	_internals as ledgerInternals,
	queryHistoricalOutcomes,
	queryLiveMemberships,
	type ReceiptLedgerResult,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { receiptRecordHash } from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import { computePhaseEvidenceSnapshot } from '../../../src/tools/phase-complete/snapshot-identity';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock';

const cleanups: Array<() => void> = [];
const originalMaxJournalRecords = ledgerInternals.maxJournalRecords;
const realNowMs = ledgerInternals.nowMs;
const realAtomicWriteFsynced = ledgerInternals.atomicWriteFsynced;
const FIXED_NOW_MS = Date.parse('2026-01-01T00:00:00.000Z');
const FIXED_NOW_ISO = '2026-01-01T00:00:00.000Z';
let restoreClock: (() => void) | undefined;

afterEach(() => {
	restoreClock?.();
	restoreClock = undefined;
	ledgerInternals.maxJournalRecords = originalMaxJournalRecords;
	ledgerInternals.nowMs = realNowMs;
	ledgerInternals.atomicWriteFsynced = realAtomicWriteFsynced;
	while (cleanups.length > 0) cleanups.pop()?.();
});

function project(prefix: string): string {
	const fixture = createSafeTestDir(prefix);
	cleanups.push(fixture.cleanup);
	fs.mkdirSync(path.join(fixture.dir, '.git'));
	return fixture.dir;
}

function unwrap<T>(result: ReceiptLedgerResult<T>): T {
	if (!result.ok) throw new Error(`${result.code}: ${result.detail}`);
	return result;
}

function journalPath(directory: string): string {
	return path.join(directory, '.swarm', 'knowledge-receipts-v2.jsonl');
}

async function createSettledClosedMembership(directory: string): Promise<void> {
	const traceId = 'archived-trace';
	const sessionId = 'archived-session';
	const phase = 'archived-phase';
	unwrap(
		await commitDisplayedMembership(directory, {
			trace_id: traceId,
			session_id: sessionId,
			phase,
			grace_days: 1,
			entries: [{ entry_id: 'archived-entry', critical: true }],
		}),
	);
	unwrap(
		await validateAndCommitTerminalBatch(directory, {
			trace_id: traceId,
			session_id: sessionId,
			items: [{ entry_id: 'archived-entry', outcome: 'applied' }],
		}),
	);
	unwrap(await commitPhaseClosed(directory, phase, sessionId));
}

function archivePath(directory: string): string {
	return path.join(directory, '.swarm', 'knowledge-receipts-v2-archive.jsonl');
}

describe('phase snapshot receipt authority identity (#4270)', () => {
	test('measuring a pre-cutover store leaves legacy, receipt journal, and snapshot bytes unchanged', async () => {
		const directory = project('phase-snapshot-pre-cutover-4270-');
		const swarm = path.join(directory, '.swarm');
		fs.mkdirSync(swarm, { recursive: true });
		const legacyPath = path.join(swarm, 'knowledge-events.jsonl');
		const legacyBytes = Buffer.from(
			`${JSON.stringify({
				type: 'retrieved',
				event_id: 'precutover-retrieval',
				trace_id: 'precutover-trace',
				timestamp: FIXED_NOW_ISO,
				session_id: 'precutover-session',
				phase: 'precutover-phase',
				result_ids: ['precutover-entry'],
			})}\n`,
		);
		fs.writeFileSync(legacyPath, legacyBytes);
		const journal = journalPath(directory);
		const snapshot = path.join(swarm, 'knowledge-receipts-v2.snapshot.json');
		expect(fs.existsSync(journal)).toBe(false);
		expect(fs.existsSync(snapshot)).toBe(false);

		const identity = await computePhaseEvidenceSnapshot(directory);
		expect(await computePhaseEvidenceSnapshot(directory)).toBe(identity);
		expect(fs.readFileSync(legacyPath)).toEqual(legacyBytes);
		expect(fs.existsSync(journal)).toBe(false);
		expect(fs.existsSync(snapshot)).toBe(false);
	});

	test('preserves identity when compaction archives a legacy-origin receipt and prunes its live registry', async () => {
		const directory = project('phase-snapshot-legacy-archive-4270-');
		restoreClock = freezeClock({
			fixedNow: FIXED_NOW_MS,
			isoNow: FIXED_NOW_ISO,
		});
		const swarm = path.join(directory, '.swarm');
		fs.mkdirSync(swarm, { recursive: true });
		const events = [
			{
				type: 'retrieved',
				trace_id: 'legacy-archive-trace',
				session_id: 'legacy-archive-session',
				phase: 'legacy-archive-phase',
				result_ids: ['legacy-archive-entry'],
				event_id: 'legacy-archive-membership',
				timestamp: FIXED_NOW_ISO,
				retrieval_mode: 'manual',
			},
			{
				type: 'applied',
				trace_id: 'legacy-archive-trace',
				knowledge_id: 'legacy-archive-entry',
				session_id: 'legacy-archive-session',
				event_id: 'legacy-archive-terminal',
				timestamp: FIXED_NOW_ISO,
				source: 'reviewer',
			},
		];
		fs.writeFileSync(
			path.join(swarm, 'knowledge-events.jsonl'),
			`${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
		);
		unwrap(await ensureLegacyCutover(directory, 1));
		const imported = unwrap(await queryLiveMemberships(directory))
			.memberships[0];
		expect(imported).toMatchObject({
			origin: 'legacy',
			terminal: { event_id: 'legacy-archive-terminal', outcome: 'applied' },
		});
		unwrap(
			await commitPhaseClosed(
				directory,
				'legacy-archive-phase',
				'legacy-archive-session',
			),
		);
		const before = await computePhaseEvidenceSnapshot(directory);

		restoreClock();
		restoreClock = freezeClock({
			fixedNow: FIXED_NOW_MS + 2 * 24 * 60 * 60 * 1000,
			isoNow: '2026-01-03T00:00:00.000Z',
		});
		unwrap(await compactKnowledgeReceiptLedger(directory));
		expect(await computePhaseEvidenceSnapshot(directory)).toBe(before);
		expect(unwrap(await queryLiveMemberships(directory)).memberships).toEqual(
			[],
		);
		expect(
			unwrap(await queryHistoricalOutcomes(directory, ['legacy-archive-entry']))
				.memberships,
		).toMatchObject([{ origin: 'legacy', trace_id: 'legacy-archive-trace' }]);
		const checkpoint = JSON.parse(
			fs.readFileSync(journalPath(directory), 'utf8'),
		) as { payload: { legacy_trace_registry: string[] } };
		expect(checkpoint.payload.legacy_trace_registry).toEqual([]);
	});

	test('accepts a valid active ledger above the snapshot byte cap and changes identity on append', async () => {
		const directory = project('phase-snapshot-receipt-large-4270-');
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'large-ledger-seed',
				session_id: 'large-ledger-session',
				phase: 'large-ledger-phase',
				entries: [{ entry_id: 'seed', critical: true }],
			}),
		);

		const rows = fs
			.readFileSync(journalPath(directory), 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const last = rows[rows.length - 1];
		if (!last) throw new Error('missing seed receipt record');
		let seq = Number(last.seq);
		let prevHash = String(last.hash);
		const seedMembership = (
			last.payload as { memberships: Array<Record<string, unknown>> }
		).memberships[0];
		if (!seedMembership) throw new Error('missing seed membership');

		const added: string[] = [];
		for (let index = 0; index < 900; index += 1) {
			const traceId = `large-trace-${index}`;
			const withoutHash = {
				schema_version: 2,
				cutover_version: 1,
				seq: ++seq,
				prev_hash: prevHash,
				event_id: `large-event-${index}`,
				timestamp: '2026-01-01T00:00:00.000Z',
				kind: 'membership_committed',
				payload: {
					memberships: [
						{
							...seedMembership,
							trace_id: traceId,
							entry_id: `durable-${String(index).padStart(4, '0')}-${'x'.repeat(20_000)}`,
							membership_event_id: `large-event-${index}`,
						},
					],
				},
			};
			const hash = receiptRecordHash(withoutHash);
			rows.push({ ...withoutHash, hash });
			prevHash = hash;
			added.push(traceId);
		}
		const journal = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
		const journalBytes = Buffer.byteLength(journal);
		expect(journalBytes).toBeGreaterThan(16 * 1024 * 1024);
		expect(journalBytes).toBeLessThan(32 * 1024 * 1024);
		fs.writeFileSync(journalPath(directory), journal);

		const replay = unwrap(await queryLiveMemberships(directory));
		expect(replay.memberships.length).toBe(added.length + 1);
		const beforeAppend = await computePhaseEvidenceSnapshot(directory);
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'post-snapshot-trace',
				session_id: 'large-ledger-session',
				entries: [{ entry_id: 'post-snapshot-entry', critical: true }],
			}),
		);
		expect(await computePhaseEvidenceSnapshot(directory)).not.toBe(
			beforeAppend,
		);
	});

	test('keeps logical identity across equivalent receipt compaction and derived snapshot writes', async () => {
		const directory = project('phase-snapshot-receipt-compact-4270-');
		for (const entryId of ['one', 'two', 'three']) {
			unwrap(
				await commitDisplayedMembership(directory, {
					trace_id: `trace-${entryId}`,
					session_id: 'compact-session',
					phase: 'compact-phase',
					entries: [{ entry_id: entryId, critical: true }],
				}),
			);
		}
		const before = await computePhaseEvidenceSnapshot(directory);
		ledgerInternals.maxJournalRecords = 1;
		unwrap(await compactKnowledgeReceiptLedger(directory));
		const compacted = await computePhaseEvidenceSnapshot(directory);
		expect(compacted).toBe(before);

		const snapshot = path.join(
			directory,
			'.swarm',
			'knowledge-receipts-v2.snapshot.json',
		);
		fs.writeFileSync(snapshot, '{"derived":"replacement"}');
		expect(await computePhaseEvidenceSnapshot(directory)).toBe(before);
	});

	test('fails closed when authoritative receipt recovery is malformed', async () => {
		const directory = project('phase-snapshot-receipt-corrupt-4270-');
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		fs.writeFileSync(
			journalPath(directory),
			'{"kind":"membership_committed"}\n',
		);
		await expect(
			Promise.resolve().then(() => computePhaseEvidenceSnapshot(directory)),
		).rejects.toThrow();
	});

	test('preserves identity when archive-first compaction is interrupted before its journal checkpoint', async () => {
		const directory = project(
			'phase-snapshot-receipt-archive-interrupted-4270-',
		);
		restoreClock = freezeClock({
			fixedNow: FIXED_NOW_MS,
			isoNow: FIXED_NOW_ISO,
		});
		await createSettledClosedMembership(directory);
		const before = await computePhaseEvidenceSnapshot(directory);

		restoreClock();
		restoreClock = freezeClock({
			fixedNow: FIXED_NOW_MS + 2 * 24 * 60 * 60 * 1000,
			isoNow: '2026-01-03T00:00:00.000Z',
		});
		ledgerInternals.atomicWriteFsynced = async (filePath, data) => {
			if (filePath === journalPath(directory)) {
				throw new Error('injected checkpoint interruption after archive write');
			}
			return realAtomicWriteFsynced(filePath, data);
		};
		const interrupted = await compactKnowledgeReceiptLedger(directory);
		expect(interrupted.ok).toBe(false);
		expect(fs.statSync(archivePath(directory)).size).toBeGreaterThan(0);
		ledgerInternals.atomicWriteFsynced = realAtomicWriteFsynced;
		expect(await computePhaseEvidenceSnapshot(directory)).toBe(before);
	});

	async function compactArchivedFixture(directory: string): Promise<string> {
		restoreClock = freezeClock({
			fixedNow: FIXED_NOW_MS,
			isoNow: FIXED_NOW_ISO,
		});
		await createSettledClosedMembership(directory);
		const before = await computePhaseEvidenceSnapshot(directory);

		restoreClock();
		restoreClock = freezeClock({
			fixedNow: FIXED_NOW_MS + 2 * 24 * 60 * 60 * 1000,
			isoNow: '2026-01-03T00:00:00.000Z',
		});
		unwrap(await compactKnowledgeReceiptLedger(directory));
		expect(fs.statSync(archivePath(directory)).size).toBeGreaterThan(0);
		return before;
	}

	test('preserves archived receipt identity after successful compaction', async () => {
		const directory = project('phase-snapshot-receipt-archive-success-4270-');
		const before = await compactArchivedFixture(directory);
		expect(await computePhaseEvidenceSnapshot(directory)).toBe(before);
	});

	test('fails closed if the committed receipt archive is lost', async () => {
		const directory = project('phase-snapshot-receipt-archive-loss-4270-');
		await compactArchivedFixture(directory);
		fs.writeFileSync(archivePath(directory), '');
		await expect(
			Promise.resolve().then(() => computePhaseEvidenceSnapshot(directory)),
		).rejects.toThrow(/receipt|archive|PHASE_SNAPSHOT/i);
	});
});
