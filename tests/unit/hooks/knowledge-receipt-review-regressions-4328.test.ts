/** Regressions found by the implementation review of issue #4328. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { collectLaneDelegateAcks } from '../../../src/hooks/delegate-ack-collector.js';
import {
	_internals as gateInternals,
	knowledgeApplicationTransformScan,
} from '../../../src/hooks/knowledge-application-gate.js';
import {
	_internals,
	commitEmptyRetrieval,
	commitPhaseClosed,
	queryHistoricalOutcomes,
	queryLiveMemberships,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { swarmState } from '../../../src/state.js';
import {
	advanceDays,
	archiveRounds,
	compact,
	JOURNAL,
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';

const PHASE = 'Phase 1: Build';
const TRACE = '11111111-1111-4111-8111-111111111111';
const ENTRY = '22222222-2222-4222-8222-222222222222';
const HOUR = 1 / 24;

const live = async (directory: string) =>
	unwrap(await queryLiveMemberships(directory)).memberships;

afterEach(() => {
	resetReceiptFixture();
	swarmState.knowledgeAckDedup.clear();
});

describe('a sentinel id that is filed again (#4328)', () => {
	test('is a new receipt and never blocks the store', async () => {
		const directory = receiptProject('receipt-4328-refile-');
		const file = async (phase: string) =>
			unwrap(
				await commitEmptyRetrieval(directory, {
					trace_id: 'none',
					session_id: 'architect',
					phase,
					grace_days: 0,
				}),
			);
		const first = await file(PHASE);
		unwrap(await commitPhaseClosed(directory, PHASE, 'architect'));
		_internals.maxJournalRecords = 0;
		await compact(directory);
		// The archived sentinel answers a repeat of itself.
		expect(await file(PHASE)).toEqual(first);

		// Older versions left exactly this pair: one archived, one live.
		const second = await file('Phase 2: Ship');
		expect(second.event_id).not.toBe(first.event_id);
		await show(directory, { trace_id: 'later' });
		expect((await queryHistoricalOutcomes(directory)).ok).toBe(true);
		unwrap(await commitPhaseClosed(directory, 'Phase 2: Ship', 'architect'));
		await compact(directory);
		await show(directory, { trace_id: 'after-second-archive' });
		const archived = fs.readFileSync(
			receiptFile(directory, 'knowledge-receipts-v2-archive.jsonl'),
			'utf8',
		);
		expect(archived).toContain(first.event_id);
		expect(archived).toContain(second.event_id);
		// Not only the newest archived sentinel answers a repeat.
		expect(await file(PHASE)).toEqual(first);
	});
});

describe('size pressure (#4328)', () => {
	test('also works when settled rows start every rewrite', async () => {
		const directory = receiptProject('receipt-4328-reset-');
		_internals.journalHighBytes = 0;
		_internals.journalLowBytes = 0;
		// Only the rewrites that settled rows start can move the other rows.
		_internals.pressureRerunBytes = Number.MAX_SAFE_INTEGER;
		for (let round = 0; round < 18; round++) {
			await show(directory, { trace_id: `open-${round}`, phase: 'Open phase' });
			await archiveRounds(directory, round, round + 1);
			advanceDays(2 * HOUR);
		}
		await archiveRounds(directory, 18, 20);
		const oldest = Math.min(
			...(await live(directory)).map((row) => Date.parse(row.committed_at)),
		);
		const ageHours = (_internals.nowMs() - oldest) / 3_600_000;
		expect(ageHours).toBeLessThan(27);
	});

	test('frees a large checkpoint before a new receipt is refused', async () => {
		const directory = receiptProject('receipt-4328-checkpoint-');
		for (let row = 0; row < 20; row++) {
			await show(directory, { trace_id: `old-${row}`, phase: PHASE });
		}
		_internals.maxJournalRecords = 0;
		await compact(directory);
		const size = fs.statSync(receiptFile(directory, JOURNAL)).size;
		advanceDays(2);
		_internals.maxJournalRecords = 2_000;
		_internals.journalHighBytes = size / 4;
		_internals.journalLowBytes = 0;
		_internals.pressureRerunBytes = 2_000;
		_internals.exposureJournalBytes = size;
		await show(directory, { trace_id: 'new', phase: PHASE });
		expect((await live(directory)).map((row) => row.trace_id)).toEqual(['new']);
	});
});

describe('rows released by time (#4328)', () => {
	test('start a rewrite by size, before their number does', async () => {
		const directory = receiptProject('receipt-4328-aged-');
		for (const trace_id of ['a', 'b', 'c']) {
			await show(directory, { trace_id, agent: 'x'.repeat(1_000) });
		}
		_internals.maxJournalRecords = 0;
		await compact(directory);
		_internals.maxJournalRecords = 2_000;
		_internals.journalHighBytes = 1_000;
		_internals.pressureRerunBytes = 3_000;
		advanceDays(8);
		await compact(directory);
		expect(await live(directory)).toEqual([]);
	});
});

describe('a row that comes back after its phase was closed (#4328)', () => {
	test('is closed too and does not change the application gate', async () => {
		const directory = receiptProject('receipt-4328-closed-');
		const exposure_kind = 'architect_directive' as const;
		await show(directory, {
			trace_id: 'critical',
			exposure_kind,
			phase: PHASE,
			entries: [{ entry_id: ENTRY, critical: true }],
		});
		advanceDays(HOUR);
		await show(directory, {
			trace_id: 'answered-late',
			exposure_kind,
			phase: 'Phase 2: Ship',
		});
		advanceDays(HOUR);
		await show(directory, {
			trace_id: 'newest',
			exposure_kind,
			phase: 'Phase 3: Run',
		});
		advanceDays(2);
		_internals.journalHighBytes = 0;
		_internals.journalLowBytes = 0;
		_internals.pressureRerunBytes = 0;
		await compact(directory);
		expect((await live(directory)).map((row) => row.trace_id)).toEqual([
			'critical',
			'newest',
		]);
		for (const phase of ['Phase 2: Ship', 'Phase 3: Run']) {
			unwrap(await commitPhaseClosed(directory, phase, 'architect'));
		}
		const scope = async () =>
			gateInternals
				.selectCurrentArchitectDirectiveMemberships(await live(directory))
				.map((row) => row.trace_id);
		expect(await scope()).toEqual(['critical']);
		unwrap(
			await validateAndCommitTerminalBatch(directory, {
				trace_id: 'answered-late',
				session_id: 'architect',
				items: [{ entry_id: 'entry', outcome: 'applied' }],
			}),
		);
		const restored = (await live(directory)).find(
			(row) => row.trace_id === 'answered-late',
		);
		expect(restored?.phase_closed_at).toBeDefined();
		expect(await scope()).toEqual(['critical']);
		expect(
			unwrap(
				await queryLiveMemberships(directory, {
					session_id: 'architect',
					include_phase_closed: false,
					archived: { trace_ids: ['answered-late'] },
				}),
			).memberships.map((row) => row.trace_id),
		).toEqual(['critical']);
	});
});

describe('late answers through their real callers (#4328)', () => {
	/** One row of a lane without a phase, archived while the lane still runs. */
	async function archivedLaneRow(
		session_id: string,
		critical: boolean,
	): Promise<string> {
		const directory = receiptProject('receipt-4328-lane-');
		await show(directory, {
			trace_id: TRACE,
			session_id,
			entries: [{ entry_id: ENTRY, critical }],
		});
		advanceDays(8);
		_internals.maxJournalRecords = 0;
		await compact(directory);
		expect(await live(directory)).toEqual([]);
		_internals.maxJournalRecords = 2_000;
		return directory;
	}
	const outcome = async (directory: string) =>
		(await live(directory)).map((row) => row.terminal?.outcome);

	test('a lane marker is recorded', async () => {
		const directory = await archivedLaneRow('child', false);
		await collectLaneDelegateAcks({
			directory,
			sessionId: 'child',
			agent: 'coder',
			transcript: `KNOWLEDGE_APPLIED:${TRACE}:${ENTRY}`,
		});
		expect(await outcome(directory)).toEqual(['applied']);
	});

	test('a silent lane still violates a critical directive', async () => {
		const directory = await archivedLaneRow('child', true);
		const result = await collectLaneDelegateAcks({
			directory,
			sessionId: 'child',
			agent: 'coder',
			transcript: 'Done.',
		});
		expect(result.unacknowledgedCriticals).toHaveLength(1);
		expect(await outcome(directory)).toEqual(['violated']);
	});

	test('the parent-session fallback finds only its own trace', async () => {
		const directory = await archivedLaneRow('parent', true);
		const settle = (traceId: string) =>
			collectLaneDelegateAcks({
				directory,
				sessionId: 'child',
				parentSessionId: 'parent',
				traceId,
				agent: 'coder',
				transcript: 'Done.',
			});
		await settle('33333333-3333-4333-8333-333333333333');
		expect(await outcome(directory)).toEqual([]);
		await settle(TRACE);
		expect(await outcome(directory)).toEqual(['violated']);
	});

	test('an architect marker is recorded', async () => {
		const directory = receiptProject('receipt-4328-marker-');
		await show(directory, {
			trace_id: TRACE,
			exposure_kind: 'architect_directive',
			phase: PHASE,
			entries: [{ entry_id: ENTRY, critical: false }],
		});
		advanceDays(31);
		_internals.maxJournalRecords = 0;
		await compact(directory);
		expect(await live(directory)).toEqual([]);
		await knowledgeApplicationTransformScan(
			directory,
			{
				messages: [
					{
						info: { role: 'assistant', agent: 'architect' },
						parts: [
							{ type: 'text', text: `KNOWLEDGE_APPLIED:${TRACE}:${ENTRY}` },
						],
					},
				],
			},
			'architect',
		);
		const history = unwrap(await queryHistoricalOutcomes(directory, [ENTRY]));
		expect(history.memberships[0]?.application_marker?.outcome).toBe('applied');
	});

	test('an answered archived lane row is not returned again', async () => {
		const directory = receiptProject('receipt-4328-answered-');
		await show(directory, {
			trace_id: TRACE,
			session_id: 'child',
			entries: [{ entry_id: ENTRY, critical: false }],
		});
		unwrap(
			await validateAndCommitTerminalBatch(directory, {
				trace_id: TRACE,
				session_id: 'child',
				items: [{ entry_id: ENTRY, outcome: 'applied' }],
			}),
		);
		advanceDays(8);
		_internals.maxJournalRecords = 0;
		await compact(directory);
		expect(
			unwrap(
				await queryLiveMemberships(directory, {
					session_id: 'child',
					archived: {},
				}),
			).memberships,
		).toEqual([]);
	});
});
