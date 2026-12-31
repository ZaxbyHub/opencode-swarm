import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { _internals as gateInternals } from '../../../src/hooks/knowledge-application-gate.js';
import { readAuthoritativeKnowledgeCounterRollups } from '../../../src/hooks/knowledge-events.js';
import {
	_internals,
	commitApplicationOutcomeBatch,
	commitDisplayedMembership,
	commitEmptyRetrieval,
	commitGateReleaseBatch,
	commitPhaseClosed,
	ensureLegacyCutover,
	queryHistoricalOutcomes,
	queryLiveMemberships,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { executeRepairKnowledgeReceiptLedger } from '../../../src/tools/repair-knowledge-receipt-ledger.js';
import {
	advanceDays,
	compact,
	JOURNAL,
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';

const PHASE = 'Phase 1: Build';
const liveTraces = async (directory: string): Promise<string[]> =>
	unwrap(await queryLiveMemberships(directory))
		.memberships.map((row) => row.trace_id)
		.sort();
const journalSize = (directory: string): number =>
	fs.statSync(receiptFile(directory, JOURNAL)).size;

/** Make every compaction run, whatever the number of released rows. */
function compactAlways(): void {
	_internals.maxJournalRecords = 0;
}

/** Any journal is over the high mark and must shrink to the low mark. */
function pressure(lowBytes = 0): void {
	_internals.journalHighBytes = 0;
	_internals.journalLowBytes = lowBytes;
	_internals.pressureRerunBytes = 0;
}

afterEach(resetReceiptFixture);

describe('rows that can block a gate (#4328)', () => {
	test('stay live under any age and any size pressure', async () => {
		const directory = receiptProject('receipt-4328-gate-');
		const entries = [{ entry_id: 'entry', critical: true }];
		await show(directory, {
			trace_id: 'phase-gate',
			session_id: 'child',
			phase: PHASE,
			entries,
		});
		await show(directory, { trace_id: 'phase-id-gate', phase_id: 4, entries });
		await show(directory, {
			trace_id: 'app-gate',
			exposure_kind: 'architect_directive',
			entries,
		});
		await show(directory, { trace_id: 'plain', phase: PHASE });
		unwrap(await commitPhaseClosed(directory, PHASE, 'architect'));
		advanceDays(400);
		compactAlways();
		pressure();
		await compact(directory);
		// The child session never closed the phase, so its critical row still counts.
		expect(await liveTraces(directory)).toEqual([
			'app-gate',
			'phase-gate',
			'phase-id-gate',
		]);
	});

	test('stay live also when they are answered or released', async () => {
		const directory = receiptProject('receipt-4328-gate-answered-');
		const entries = [{ entry_id: 'entry', critical: true }];
		for (const outcome of ['applied', 'violated', 'contradicted'] as const) {
			await show(directory, { trace_id: outcome, phase: PHASE, entries });
			unwrap(
				await validateAndCommitTerminalBatch(directory, {
					trace_id: outcome,
					session_id: 'architect',
					items: [{ entry_id: 'entry', outcome }],
				}),
			);
		}
		await show(directory, { trace_id: 'released', phase: PHASE, entries });
		unwrap(
			await commitGateReleaseBatch(directory, {
				trace_id: 'released',
				session_id: 'architect',
				items: [{ entry_id: 'entry' }],
			}),
		);
		advanceDays(400);
		compactAlways();
		pressure();
		await compact(directory);
		expect(await liveTraces(directory)).toEqual([
			'applied',
			'contradicted',
			'released',
			'violated',
		]);
	});

	test('the application gate keeps its newest scope', async () => {
		const directory = receiptProject('receipt-4328-scope-');
		const exposure_kind = 'architect_directive' as const;
		await show(directory, { trace_id: 'first', phase: PHASE, exposure_kind });
		await show(directory, {
			trace_id: 'older-critical',
			phase: PHASE,
			exposure_kind,
			entries: [{ entry_id: 'entry', critical: true }],
		});
		advanceDays(1);
		await show(directory, {
			trace_id: 'newest',
			phase: 'Phase 2: Ship',
			exposure_kind,
		});
		const scope = async () =>
			gateInternals
				.selectCurrentArchitectDirectiveMemberships(
					unwrap(await queryLiveMemberships(directory)).memberships,
				)
				.map((row) => row.trace_id);
		expect(await scope()).toEqual(['newest']);
		advanceDays(400);
		compactAlways();
		pressure();
		await compact(directory);
		expect(await scope()).toEqual(['newest']);
	});
});

describe('time and size rules (#4328)', () => {
	test('each floor holds until its day', async () => {
		const directory = receiptProject('receipt-4328-floors-');
		await show(directory, { trace_id: 'no-phase', grace_days: 0 });
		await show(directory, {
			trace_id: 'open-phase',
			phase: PHASE,
			grace_days: 0,
		});
		compactAlways();
		advanceDays(6);
		await compact(directory);
		expect(await liveTraces(directory)).toEqual(['no-phase', 'open-phase']);
		advanceDays(1);
		await compact(directory);
		expect(await liveTraces(directory)).toEqual(['open-phase']);
		advanceDays(23);
		await compact(directory);
		expect(await liveTraces(directory)).toEqual([]);
	});

	test('a close before the row was written does not release it', async () => {
		const directory = receiptProject('receipt-4328-reuse-');
		await show(directory, { trace_id: 'first', phase: PHASE });
		unwrap(await commitPhaseClosed(directory, PHASE, 'architect'));
		advanceDays(1);
		await show(directory, {
			trace_id: 'second-plan',
			session_id: 'other',
			phase: PHASE,
		});
		advanceDays(8);
		compactAlways();
		await compact(directory);
		expect(await liveTraces(directory)).toEqual(['second-plan']);
	});

	test('pressure moves the oldest rows first and spares the last day', async () => {
		const directory = receiptProject('receipt-4328-pressure-');
		for (const trace_id of ['t1', 't2', 't3', 't4']) {
			await show(directory, { trace_id, phase: PHASE });
			advanceDays(0.5);
		}
		// Nothing has to move while the checkpoint fits under the low mark.
		pressure(1_000_000);
		await compact(directory);
		expect(await liveTraces(directory)).toEqual(['t1', 't2', 't3', 't4']);
		pressure(journalSize(directory) - 300);
		await compact(directory);
		expect(await liveTraces(directory)).toEqual(['t2', 't3', 't4']);
		// t4 is half a day old.
		pressure();
		await compact(directory);
		expect(await liveTraces(directory)).toEqual(['t4']);
	});

	test('a full journal refuses new receipts but accepts answers', async () => {
		const directory = receiptProject('receipt-4328-guard-');
		await show(directory, { trace_id: 'shown', phase: PHASE });
		_internals.exposureJournalBytes = journalSize(directory);
		const refused = await commitDisplayedMembership(directory, {
			trace_id: 'refused',
			session_id: 'architect',
			entries: [{ entry_id: 'entry', critical: false }],
		});
		expect(refused).toMatchObject({
			ok: false,
			code: 'receipt_policy_rejected',
		});
		expect(refused.ok ? '' : refused.detail).toContain(
			'repair_knowledge_receipt_ledger',
		);
		const answer = {
			trace_id: 'shown',
			session_id: 'architect',
			items: [{ entry_id: 'entry', outcome: 'applied' as const }],
		};
		expect(
			unwrap(await validateAndCommitTerminalBatch(directory, answer)).accepted,
		).toHaveLength(1);
		unwrap(await commitPhaseClosed(directory, PHASE, 'architect'));
		// Nothing may cross the read limit, not even an answer.
		_internals.maxJournalBytes = journalSize(directory);
		expect(
			await validateAndCommitTerminalBatch(directory, answer),
		).toMatchObject({ ok: false, code: 'receipt_policy_rejected' });
		expect((await queryLiveMemberships(directory)).ok).toBe(true);
	});

	test('a legacy file too large for the journal still completes cutover', async () => {
		const directory = receiptProject('receipt-4328-legacy-');
		fs.mkdirSync(receiptFile(directory, ''), { recursive: true });
		const legacy = receiptFile(directory, 'knowledge-events.jsonl');
		const content = `${JSON.stringify({
			type: 'retrieved',
			trace_id: 'legacy',
			event_id: 'legacy-event',
			session_id: 'architect',
			timestamp: new Date(_internals.nowMs()).toISOString(),
			result_ids: ['entry'],
		})}\n`;
		fs.writeFileSync(legacy, content);
		_internals.exposureJournalBytes = 100;
		unwrap(await ensureLegacyCutover(directory));
		expect(await liveTraces(directory)).toEqual([]);
		expect(fs.readFileSync(legacy, 'utf8')).toBe(content);
		expect(
			unwrap(
				await validateAndCommitTerminalBatch(directory, {
					trace_id: 'legacy',
					session_id: 'architect',
					items: [{ entry_id: 'entry', outcome: 'applied' }],
				}),
			).rejected,
		).toEqual([{ entry_id: 'entry', reason: 'legacy_unverifiable' }]);
	});
});

describe('late answers to archived rows (#4328)', () => {
	const batch = {
		trace_id: 'late',
		session_id: 'architect',
		items: [{ entry_id: 'entry', outcome: 'applied' as const }],
	};

	async function archived(prefix: string): Promise<string> {
		const directory = receiptProject(prefix);
		await show(directory, { trace_id: 'late', phase: PHASE });
		advanceDays(31);
		compactAlways();
		await compact(directory);
		expect(await liveTraces(directory)).toEqual([]);
		_internals.maxJournalRecords = 2_000;
		return directory;
	}

	test('are accepted once, counted once and archived again', async () => {
		const directory = await archived('receipt-4328-late-');
		const first = unwrap(
			await validateAndCommitTerminalBatch(directory, batch),
		);
		expect(first.accepted).toHaveLength(1);
		compactAlways();
		await compact(directory);
		expect(await liveTraces(directory)).toEqual([]);
		const again = unwrap(
			await validateAndCommitTerminalBatch(directory, batch),
		);
		expect(again.accepted).toEqual([]);
		expect(again.idempotent_events).toEqual(first.accepted);
		const history = unwrap(await queryHistoricalOutcomes(directory));
		expect(history.memberships).toHaveLength(1);
		expect(history.memberships[0]).toMatchObject({
			archive_revision: 1,
			terminal: { outcome: 'applied' },
		});
		const rollups = await readAuthoritativeKnowledgeCounterRollups(directory);
		expect(rollups.get('entry')).toMatchObject({
			shown_count: 1,
			applied_explicit_count: 1,
		});
	});

	test('are checked like answers to live rows', async () => {
		const directory = await archived('receipt-4328-late-checks-');
		const reject = async (change: object) =>
			unwrap(
				await validateAndCommitTerminalBatch(directory, {
					...batch,
					...change,
				}),
			).rejected.map((item) => item.reason);
		expect(await reject({ session_id: 'stranger' })).toEqual(['wrong_session']);
		expect(await reject({ phase: 'Phase 7: Else' })).toEqual(['wrong_phase']);
		expect(
			await reject({ items: [{ entry_id: 'other', outcome: 'applied' }] }),
		).toEqual(['id_not_in_trace']);
		expect(await reject({ trace_id: 'unknown' })).toEqual(['trace_not_found']);
		expect(await reject({ items: [], no_relevant_knowledge: true })).toEqual([
			'no_relevant_on_nonempty_trace',
		]);
		// A refused answer brings nothing back.
		expect(await liveTraces(directory)).toEqual([]);
	});

	test('work for releases, markers and repeated displays', async () => {
		const directory = await archived('receipt-4328-late-kinds-');
		expect(
			await show(directory, { trace_id: 'late', phase: PHASE }),
		).toHaveLength(1);
		expect(await liveTraces(directory)).toEqual([]);
		expect(
			unwrap(
				await commitGateReleaseBatch(directory, {
					trace_id: 'late',
					session_id: 'architect',
					items: [{ entry_id: 'entry' }],
				}),
			).committed,
		).toHaveLength(1);
		expect(
			unwrap(await commitApplicationOutcomeBatch(directory, batch)).committed,
		).toHaveLength(1);
		const [row] = unwrap(await queryLiveMemberships(directory)).memberships;
		expect(row?.archive_revision).toBe(1);
		expect(row?.gate_release).toBeDefined();
		expect(row?.application_marker?.outcome).toBe('applied');
		expect(row?.terminal?.outcome).toBe('applied');
	});

	test('an archived empty retrieval keeps its ids', async () => {
		const directory = receiptProject('receipt-4328-empty-');
		const sentinel = { trace_id: 'none', session_id: 'architect' };
		const first = unwrap(await commitEmptyRetrieval(directory, sentinel));
		advanceDays(8);
		compactAlways();
		await compact(directory);
		const [checkpoint] = fs
			.readFileSync(receiptFile(directory, JOURNAL), 'utf8')
			.split('\n');
		expect(JSON.parse(checkpoint as string).payload.empty_traces).toEqual([]);
		expect(unwrap(await commitEmptyRetrieval(directory, sentinel))).toEqual(
			first,
		);
		expect(
			unwrap(
				await validateAndCommitTerminalBatch(directory, {
					...sentinel,
					no_relevant_knowledge: true,
				}),
			).terminal_event_id,
		).toBe(first.terminal_event_id);
	});
});

describe('repair of a journal over its limits (#4328)', () => {
	const repair = (directory: string) =>
		executeRepairKnowledgeReceiptLedger(
			{
				phase: PHASE,
				session_id: 'architect',
				reason: 'journal is over its size limit',
			},
			directory,
		);

	test('moves recent history and reports the number of receipts', async () => {
		const directory = receiptProject('receipt-4328-tool-');
		for (const trace_id of ['a', 'b', 'c', 'd', 'e', 'f']) {
			await show(directory, {
				trace_id,
				agent: 'x'.repeat(2_000),
			});
		}
		_internals.maxJournalBytes = 8_000;
		_internals.journalHighBytes = 8_000;
		_internals.journalLowBytes = 0;
		expect(await queryLiveMemberships(directory)).toMatchObject({
			ok: false,
			code: 'store_corrupt',
		});
		expect(await repair(directory)).toMatchObject({
			success: true,
			status: 'recovered_oversized',
			archived_receipts: 6,
			pending_re_evaluation: false,
		});
		expect(await liveTraces(directory)).toEqual([]);
		expect(
			unwrap(await queryHistoricalOutcomes(directory)).memberships,
		).toHaveLength(6);
		expect(await repair(directory)).toMatchObject({
			status: 'validated_projection',
		});
	});

	test('changes nothing when gate rows alone are over the limit', async () => {
		const directory = receiptProject('receipt-4328-tool-gate-');
		await show(directory, {
			trace_id: 'critical',
			phase: PHASE,
			entries: [{ entry_id: 'entry', critical: true }],
		});
		await show(directory, { trace_id: 'plain', phase: PHASE });
		const journal = receiptFile(directory, JOURNAL);
		const before = fs.readFileSync(journal);
		_internals.maxJournalBytes = 300;
		_internals.journalHighBytes = 200;
		_internals.journalLowBytes = 100;
		expect(await repair(directory)).toMatchObject({
			success: false,
			code: 'receipt_policy_rejected',
			errors: [expect.stringContaining('Do not retry')],
		});
		expect(fs.readFileSync(journal)).toEqual(before);
		expect(
			fs.existsSync(
				receiptFile(directory, 'knowledge-receipts-v2-archive.jsonl'),
			),
		).toBe(false);
	});
});
