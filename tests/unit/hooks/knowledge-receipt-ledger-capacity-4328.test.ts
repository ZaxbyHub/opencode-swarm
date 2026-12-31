import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	commitDisplayedMembership,
	commitPhaseClosed,
	compactKnowledgeReceiptLedger,
	queryHistoricalOutcomes,
	queryLiveMemberships,
	type ReceiptLedgerResult,
	repairKnowledgeReceiptLedger,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { receiptRecordHash } from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

/**
 * Issue #4328: the journal must stay below its 32 MiB read limit on every
 * route that used to pin rows in it, and a valid journal that is already over
 * the limit must be recoverable without losing a receipt.
 */
const READ_LIMIT = 32 * 1024 * 1024;
const DAY_MS = 86_400_000;
const cleanups: Array<() => void> = [];
const originalNowMs = _internals.nowMs;
const originalMaxArchiveRecords = _internals.maxArchiveRecords;

afterEach(() => {
	_internals.nowMs = originalNowMs;
	_internals.maxArchiveRecords = originalMaxArchiveRecords;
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

function advanceDays(days: number): void {
	const base = _internals.nowMs();
	_internals.nowMs = () => base + days * DAY_MS;
}

async function seedTraces(
	directory: string,
	input: { sessionId: string; phase?: string; traces: number },
): Promise<number> {
	for (let trace = 0; trace < input.traces; trace++) {
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: `${input.sessionId}-trace-${trace}`,
				session_id: input.sessionId,
				phase: input.phase,
				exposure_kind: 'delegate_directive',
				entries: Array.from({ length: 16 }, (_, entry) => ({
					entry_id: `entry-${entry}`,
					critical: false,
				})),
			}),
		);
	}
	return input.traces * 16;
}

describe('receipt journal capacity (#4328)', () => {
	test('a full archive does not keep closed receipts in the journal', async () => {
		const directory = project('receipt-4328-full-archive-');
		_internals.maxArchiveRecords = 4;
		const sizes: number[] = [];
		for (let round = 0; round < 24; round++) {
			const trace = `trace-${round}`;
			unwrap(
				await commitDisplayedMembership(directory, {
					trace_id: trace,
					session_id: 'architect',
					phase: `phase-${round}`,
					grace_days: 0,
					entries: [{ entry_id: 'entry', critical: true }],
				}),
			);
			unwrap(
				await validateAndCommitTerminalBatch(directory, {
					trace_id: trace,
					session_id: 'architect',
					items: [{ entry_id: 'entry', outcome: 'applied' }],
				}),
			);
			unwrap(await commitPhaseClosed(directory, `phase-${round}`, 'architect'));
			unwrap(await compactKnowledgeReceiptLedger(directory));
			sizes.push(
				unwrap(await queryLiveMemberships(directory)).memberships.length,
			);
		}
		expect(Math.max(...sizes)).toBe(0);
		expect(
			unwrap(await queryHistoricalOutcomes(directory)).memberships,
		).toHaveLength(24);
	});

	test('unanswered receipts without a phase leave the journal and stay in history', async () => {
		const directory = project('receipt-4328-no-phase-');
		const seeded = await seedTraces(directory, {
			sessionId: 'recall',
			traces: 20,
		});
		advanceDays(8);
		unwrap(await compactKnowledgeReceiptLedger(directory));
		expect(
			unwrap(await queryLiveMemberships(directory)).memberships,
		).toHaveLength(0);
		expect(
			unwrap(await queryHistoricalOutcomes(directory)).memberships,
		).toHaveLength(seeded);
	});

	test('child-session receipts leave the journal after the parent closes the phase', async () => {
		const directory = project('receipt-4328-child-session-');
		const seeded = await seedTraces(directory, {
			sessionId: 'lane-child',
			phase: 'Phase 1: Build',
			traces: 20,
		});
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'parent-trace',
				session_id: 'architect',
				phase: 'Phase 1: Build',
				entries: [{ entry_id: 'entry', critical: false }],
			}),
		);
		advanceDays(1);
		unwrap(await commitPhaseClosed(directory, 'Phase 1: Build', 'architect'));
		advanceDays(8);
		unwrap(await compactKnowledgeReceiptLedger(directory));
		expect(
			unwrap(await queryLiveMemberships(directory)).memberships,
		).toHaveLength(0);
		expect(
			unwrap(await queryHistoricalOutcomes(directory)).memberships,
		).toHaveLength(seeded + 1);
	});

	test('the repair tool recovers a valid journal that is over the read limit', async () => {
		const directory = project('receipt-4328-oversized-');
		const committedAt = new Date(_internals.nowMs()).toISOString();
		const padding = 'x'.repeat(300);
		const memberships = Array.from({ length: 62_000 }, (_, index) => ({
			trace_id: `trace-${index}`,
			entry_id: `entry-${index % 50}`,
			session_id: `session-${index % 7}`,
			...(index % 2 === 0 ? { phase: 'Phase 2: Ship', phase_id: 2 } : {}),
			agent: padding,
			critical: index % 1_000 === 0,
			committed_at: committedAt,
			membership_event_id: `event-${index}`,
			grace_days: 7,
			exposure_kind: 'delegate_directive',
			origin: 'v2',
		}));
		const withoutHash = {
			schema_version: 2,
			cutover_version: 1,
			seq: 1,
			prev_hash: 'GENESIS',
			event_id: 'oversized-checkpoint',
			timestamp: committedAt,
			kind: 'checkpoint',
			payload: {
				memberships,
				empty_traces: [],
				cutover_completed: true,
				legacy_unverifiable: false,
				legacy_trace_registry: [],
				legacy_unverifiable_trace_ids: [],
				phase_lifecycle: [],
				repair_uncertainties: [],
				audit_tail: [],
			},
		};
		fs.mkdirSync(path.dirname(journalPath(directory)), { recursive: true });
		fs.writeFileSync(
			journalPath(directory),
			`${JSON.stringify({ ...withoutHash, hash: receiptRecordHash(withoutHash) })}\n`,
		);
		expect(fs.statSync(journalPath(directory)).size).toBeGreaterThan(
			READ_LIMIT,
		);
		expect((await queryLiveMemberships(directory)).ok).toBe(false);

		unwrap(
			await repairKnowledgeReceiptLedger(directory, {
				phase: 'Phase 2: Ship',
				session_id: 'session-0',
				reason: 'journal is over the 32 MiB read limit',
			}),
		);

		expect(fs.statSync(journalPath(directory)).size).toBeLessThan(READ_LIMIT);
		const history = unwrap(
			await queryHistoricalOutcomes(directory),
		).memberships;
		expect(new Set(history.map((row) => row.trace_id)).size).toBe(62_000);
		const live = unwrap(await queryLiveMemberships(directory)).memberships;
		expect(live.filter((row) => row.critical && row.phase)).toHaveLength(62);
	}, 120_000);
});
