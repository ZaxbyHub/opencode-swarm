/** Regressions found by the pull request review of issue #4328. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { knowledgeApplicationTransformScan } from '../../../src/hooks/knowledge-application-gate.js';
import * as archive from '../../../src/hooks/knowledge-receipt-archive.js';
import {
	_internals,
	commitDisplayedMembership,
	commitGateReleaseBatch,
	commitPhaseClosed,
	queryHistoricalOutcomes,
	queryLiveMemberships,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { atomicWriteFsynced } from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import { _internals as observability } from '../../../src/hooks/knowledge-receipt-observability.js';
import { swarmState } from '../../../src/state.js';
import {
	advanceDays,
	archiveFiles,
	archiveRounds,
	compact,
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';

const PHASE = 'Phase 1: Build';
const TRACE = '11111111-1111-4111-8111-111111111111';
const ENTRY = '22222222-2222-4222-8222-222222222222';
const FILE_1 = 'knowledge-receipts-v2-archive.jsonl';
const FILE_2 = 'knowledge-receipts-v2-archive.2.jsonl';
const FILE_3 = 'knowledge-receipts-v2-archive.3.jsonl';

const live = async (directory: string) =>
	unwrap(await queryLiveMemberships(directory)).memberships;
const history = async (directory: string) =>
	unwrap(await queryHistoricalOutcomes(directory)).memberships;
const answer = (directory: string, trace_id: string, entry_id = 'entry') =>
	validateAndCommitTerminalBatch(directory, {
		trace_id,
		session_id: 'architect',
		items: [{ entry_id, outcome: 'applied' }],
	});

/** Archive every open row, then stop automatic rewrites again. */
async function archiveOpenRows(directory: string): Promise<void> {
	advanceDays(31);
	_internals.maxJournalRecords = 0;
	await compact(directory);
	expect(await live(directory)).toEqual([]);
	_internals.maxJournalRecords = 2_000;
}

const emit = observability.emit;
afterEach(() => {
	observability.emit = emit;
	resetReceiptFixture();
	swarmState.knowledgeAckDedup.clear();
});

describe('a row that returns to the journal (#4328)', () => {
	test('can be archived and come back more than once', async () => {
		const directory = receiptProject('receipt-4328-twice-');
		await show(directory, { trace_id: 'late', phase: PHASE });
		await archiveOpenRows(directory);
		unwrap(
			await commitGateReleaseBatch(directory, {
				trace_id: 'late',
				session_id: 'architect',
				items: [{ entry_id: 'entry' }],
			}),
		);
		await archiveOpenRows(directory);
		expect(unwrap(await answer(directory, 'late')).accepted).toHaveLength(1);
		await show(directory, { trace_id: 'next' });
		const rows = await history(directory);
		expect(rows.find((row) => row.trace_id === 'late')).toMatchObject({
			archive_revision: 2,
			terminal: { outcome: 'applied' },
		});
	});

	test('is closed when its session closed the phase for its task', async () => {
		const directory = receiptProject('receipt-4328-task-');
		await show(directory, {
			trace_id: 'late',
			phase: PHASE,
			task_id: '1.1',
		});
		await archiveOpenRows(directory);
		unwrap(await commitPhaseClosed(directory, PHASE, 'architect'));
		unwrap(await answer(directory, 'late'));
		const [row] = await live(directory);
		expect(row?.task_id).toBe('1.1');
		expect(row?.phase_closed_at).toBeDefined();
	});

	test('is reported with its ids', async () => {
		const directory = receiptProject('receipt-4328-event-');
		await show(directory, {
			trace_id: TRACE,
			phase: PHASE,
			entries: [{ entry_id: ENTRY, critical: false }],
		});
		await archiveOpenRows(directory);
		const events: unknown[] = [];
		observability.emit = ((_kind: string, payload: unknown) => {
			events.push(payload);
		}) as typeof emit;
		unwrap(await answer(directory, TRACE, ENTRY));
		expect(events).toContainEqual(
			expect.objectContaining({
				transition: 'membership_restored',
				knowledgeTraceId: TRACE,
				knowledgeEntryId: ENTRY,
				sessionId: 'architect',
			}),
		);
	});
});

describe('one phase label closed under two phase ids (#4328)', () => {
	test('keeps both archived records and finds each one', async () => {
		const directory = receiptProject('receipt-4328-two-ids-');
		_internals.maxLiveClosedLifecycles = 0;
		_internals.maxJournalRecords = 0;
		const close = async (phaseId: number) =>
			unwrap(
				await commitPhaseClosed(
					directory,
					'Build',
					'architect',
					undefined,
					phaseId,
				),
			).event_id;
		const first = await close(1);
		advanceDays(8);
		await compact(directory);
		const second = await close(2);
		expect(second).not.toBe(first);
		advanceDays(8);
		await compact(directory);
		archive._internals.viewCache.clear();
		expect(await close(1)).toBe(first);
		expect(await close(2)).toBe(second);
		for (const phase_id of [1, 2]) {
			expect(
				await commitDisplayedMembership(directory, {
					trace_id: `new-${phase_id}`,
					session_id: 'architect',
					phase: 'Build',
					phase_id,
					entries: [{ entry_id: 'entry', critical: true }],
				}),
			).toMatchObject({ ok: false, code: 'receipt_policy_rejected' });
		}
	});
});

describe('unusual archive files (#4328)', () => {
	test('empty files at the end do not block the store', async () => {
		const directory = receiptProject('receipt-4328-empty-files-');
		_internals.maxArchiveRecords = 1;
		await archiveRounds(directory, 0, 1);
		for (const name of [FILE_2, FILE_3]) {
			fs.writeFileSync(receiptFile(directory, name), '');
		}
		await archiveRounds(directory, 1, 4);
		archive._internals.viewCache.clear();
		expect(await history(directory)).toHaveLength(4);
	});

	test('a missing last newline counts against the size limit', async () => {
		const directory = receiptProject('receipt-4328-newline-');
		await archiveRounds(directory, 0, 1);
		const file = receiptFile(directory, FILE_1);
		const original = fs.readFileSync(file, 'utf8');
		fs.writeFileSync(file, original.trimEnd());
		// One more row of the same length fits only if that newline is forgotten.
		const limit = 2 * original.length - 1;
		_internals.maxArchiveBytes = limit;
		await archiveRounds(directory, 1, 2);
		expect(archiveFiles(directory)).toEqual([FILE_1, FILE_2]);
		expect(fs.statSync(file).size).toBeLessThanOrEqual(limit);
	});

	test.each([
		[
			'other spacing',
			(text: string) => text.replaceAll('"trace_id":', '"trace_id": '),
		],
		[
			'other escapes',
			(text: string) => text.replaceAll('"trace-', '"\\u0074race-'),
		],
		['a byte order mark', (text: string) => `\uFEFF${text}`],
	])('rows are found after a rewrite with %s', async (_name, change) => {
		const directory = receiptProject('receipt-4328-rewrite-');
		await archiveRounds(directory, 0, 2);
		const file = receiptFile(directory, FILE_1);
		fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
		for (const trace_id of ['trace-0', 'trace-1']) {
			const again = unwrap(await answer(directory, trace_id));
			expect(again.accepted).toEqual([]);
			expect(again.idempotent_events).toHaveLength(1);
		}
	});

	test('every row of a trace is found in a file with mixed spacing', async () => {
		const directory = receiptProject('receipt-4328-mixed-');
		await show(directory, {
			trace_id: 'late',
			phase: PHASE,
			entries: ['a', 'b'].map((entry_id) => ({ entry_id, critical: false })),
		});
		await archiveOpenRows(directory);
		const file = receiptFile(directory, FILE_1);
		const text = fs.readFileSync(file, 'utf8');
		fs.writeFileSync(file, text.replaceAll('"trace_id":', '"trace_id": '));
		// The answered row returns to the same file with the usual spacing.
		expect(unwrap(await answer(directory, 'late', 'a')).accepted).toHaveLength(
			1,
		);
		await archiveOpenRows(directory);
		expect(unwrap(await answer(directory, 'late', 'b')).accepted).toHaveLength(
			1,
		);
		expect(await history(directory)).toHaveLength(2);
	});

	test('a crash between two new files leaves a readable store', async () => {
		const directory = receiptProject('receipt-4328-between-');
		_internals.maxArchiveRecords = 1;
		for (const trace_id of ['a', 'b', 'c']) await show(directory, { trace_id });
		advanceDays(8);
		_internals.maxJournalRecords = 0;
		const write = _internals.atomicWriteFsynced;
		let writes = 0;
		_internals.atomicWriteFsynced = async (file, content) => {
			if (++writes === 2) throw new Error('crash');
			await write(file, content);
		};
		expect((await commitPhaseClosed(directory, 'later', 'architect')).ok).toBe(
			false,
		);
		expect(archiveFiles(directory)).toEqual([FILE_1]);
		_internals.atomicWriteFsynced = write;
		archive._internals.viewCache.clear();
		await compact(directory);
		expect(await live(directory)).toEqual([]);
		expect(await history(directory)).toHaveLength(3);
	});
});

test('a failed receipt write leaves no partial file (#4328)', async () => {
	const directory = receiptProject('receipt-4328-partial-');
	await show(directory, { trace_id: 'a' });
	const target = receiptFile(directory, 'knowledge-receipts-v2.jsonl');
	const before = fs.readdirSync(path.dirname(target)).sort();
	// A value that cannot be written fails after the temp file was opened.
	await expect(
		atomicWriteFsynced(target, undefined as unknown as string),
	).rejects.toThrow();
	expect(fs.readdirSync(path.dirname(target)).sort()).toEqual(before);
});

test('a recorded architect marker is not looked up again (#4328)', async () => {
	const directory = receiptProject('receipt-4328-turns-');
	await show(directory, {
		trace_id: TRACE,
		exposure_kind: 'architect_directive',
		phase: PHASE,
		entries: [{ entry_id: ENTRY, critical: false }],
	});
	await archiveOpenRows(directory);
	const parsed: string[] = [];
	archive._internals.onParse = (file) => {
		parsed.push(file);
	};
	const turn = async (): Promise<number> => {
		archive._internals.viewCache.clear();
		parsed.length = 0;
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
		return parsed.length;
	};
	expect(await turn()).toBeGreaterThan(0);
	expect((await live(directory))[0]?.application_marker?.outcome).toBe(
		'applied',
	);
	expect(await turn()).toBe(0);
});
