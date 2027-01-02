import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as archive from '../../../src/hooks/knowledge-receipt-archive.js';
import {
	_internals,
	commitDisplayedMembership,
	commitPhaseClosed,
	queryHistoricalOutcomes,
	queryLiveMemberships,
	recordPhaseCloseIntent,
	repairKnowledgeReceiptLedger,
	withValidatedReceiptIdentity,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import {
	advanceDays,
	archiveFiles,
	archiveRounds,
	compact,
	JOURNAL,
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';

const FILE_1 = 'knowledge-receipts-v2-archive.jsonl';
const FILE_2 = 'knowledge-receipts-v2-archive.2.jsonl';
const FILE_3 = 'knowledge-receipts-v2-archive.3.jsonl';
const identityOf = (directory: string): Promise<string> =>
	withValidatedReceiptIdentity(directory, async (identity) => identity);

afterEach(resetReceiptFixture);

describe('receipt archive files (#4328)', () => {
	test('a full file is sealed and the next number starts', async () => {
		const directory = receiptProject('receipt-4328-rotate-');
		_internals.maxArchiveRecords = 2;
		await archiveRounds(directory, 0, 2);
		const sealed = fs.readFileSync(receiptFile(directory, FILE_1));
		await archiveRounds(directory, 2, 5);
		expect(archiveFiles(directory)).toEqual([FILE_1, FILE_2, FILE_3]);
		expect(fs.readFileSync(receiptFile(directory, FILE_1))).toEqual(sealed);
		const history = unwrap(await queryHistoricalOutcomes(directory));
		expect(history.memberships.map((row) => row.trace_id).sort()).toEqual([
			'trace-0',
			'trace-1',
			'trace-2',
			'trace-3',
			'trace-4',
		]);
	});

	test('the byte cap also starts a new file', async () => {
		const directory = receiptProject('receipt-4328-bytes-');
		await archiveRounds(directory, 0, 1);
		_internals.maxArchiveBytes =
			fs.statSync(receiptFile(directory, FILE_1)).size + 10;
		await archiveRounds(directory, 1, 3);
		expect(archiveFiles(directory)).toEqual([FILE_1, FILE_2, FILE_3]);
	});

	test('a later commit does not parse full files again', async () => {
		const directory = receiptProject('receipt-4328-cache-');
		_internals.maxArchiveRecords = 2;
		archive._internals.maxCachedStores = 1;
		await archiveRounds(directory, 0, 6);
		archive._internals.viewCache.clear();
		const parsed: string[] = [];
		archive._internals.onParse = (file) => {
			parsed.push(path.basename(file));
		};
		await show(directory, { trace_id: 'cold' });
		expect(parsed).toEqual([FILE_1, FILE_2, FILE_3]);
		parsed.length = 0;
		await show(directory, { trace_id: 'warm' });
		await archiveRounds(directory, 6, 9);
		expect(parsed).toEqual([]);
	});

	test('a crash after a write across two files loses and doubles nothing', async () => {
		const directory = receiptProject('receipt-4328-crash-');
		_internals.maxArchiveRecords = 2;
		await archiveRounds(directory, 0, 1);
		for (const trace_id of ['a', 'b', 'c']) await show(directory, { trace_id });
		advanceDays(8);
		_internals.maxJournalRecords = 0;
		const before = await identityOf(directory);
		const write = _internals.atomicWriteFsynced;
		_internals.atomicWriteFsynced = async (file, content) => {
			if (path.basename(file) === JOURNAL) throw new Error('crash');
			await write(file, content);
		};
		// The archive write happens, the checkpoint does not.
		const crashed = await commitPhaseClosed(directory, 'later', 'architect');
		expect(crashed.ok).toBe(false);
		expect(archiveFiles(directory)).toEqual([FILE_1, FILE_2]);
		_internals.atomicWriteFsynced = write;
		archive._internals.viewCache.clear();

		expect(await identityOf(directory)).toBe(before);
		const pending = unwrap(
			await queryHistoricalOutcomes(directory, undefined, undefined, {
				answeredOnly: true,
			}),
		);
		expect(pending.shown_counts.get('entry')).toBe(4);

		await compact(directory);
		expect(
			unwrap(await queryLiveMemberships(directory)).memberships,
		).toHaveLength(0);
		expect(await identityOf(directory)).toBe(before);
		const history = unwrap(await queryHistoricalOutcomes(directory));
		expect(history.memberships).toHaveLength(4);
		expect(history.shown_counts.get('entry')).toBe(4);
	});

	test('a missing, short or changed full file is corruption', async () => {
		const directory = receiptProject('receipt-4328-tamper-');
		_internals.maxArchiveRecords = 2;
		await archiveRounds(directory, 0, 5);
		const file = receiptFile(directory, FILE_1);
		const original = fs.readFileSync(file, 'utf8');
		const detailAfter = async (change: () => void): Promise<string> => {
			change();
			const result = await commitDisplayedMembership(directory, {
				trace_id: 'next',
				session_id: 'architect',
				entries: [{ entry_id: 'entry', critical: false }],
			});
			fs.writeFileSync(file, original);
			return result.ok ? 'accepted' : `${result.code}: ${result.detail}`;
		};
		expect(await detailAfter(() => fs.rmSync(file))).toBe(
			`store_corrupt: receipt archive file is missing: ${FILE_1}`,
		);
		expect(
			await detailAfter(() =>
				fs.writeFileSync(file, `${original.split('\n')[0]}\n`),
			),
		).toBe(
			'store_corrupt: receipt archive is shorter than its committed prefix',
		);
		expect(
			await detailAfter(() =>
				fs.writeFileSync(file, original.replace('"applied"', '"ignored"')),
			),
		).toBe(
			'store_corrupt: receipt archive does not match its committed prefix',
		);
		expect(await detailAfter(() => {})).toBe('accepted');
	});

	test('a deleted newest file is corruption', async () => {
		const directory = receiptProject('receipt-4328-newest-');
		_internals.maxArchiveRecords = 2;
		await archiveRounds(directory, 0, 3);
		fs.rmSync(receiptFile(directory, FILE_2));
		expect(await queryHistoricalOutcomes(directory)).toMatchObject({
			ok: false,
			code: 'store_corrupt',
		});
	});

	test('repair of a corrupt journal keeps every archive file committed', async () => {
		const directory = receiptProject('receipt-4328-salvage-');
		_internals.maxArchiveRecords = 2;
		await archiveRounds(directory, 0, 5);
		fs.appendFileSync(receiptFile(directory, JOURNAL), '{"broken":');
		const repaired = unwrap(
			await repairKnowledgeReceiptLedger(directory, {
				phase: 'Phase 9',
				session_id: 'architect',
				reason: 'unterminated final journal record',
			}),
		);
		expect(repaired.status).toBe('repaired_authority');
		const checkpoint = JSON.parse(
			fs
				.readFileSync(receiptFile(directory, JOURNAL), 'utf8')
				.split('\n')[0] as string,
		);
		expect(checkpoint.payload.archive_segments).toHaveLength(2);
		expect(checkpoint.payload.archive_prefix.count).toBe(1);
		expect(
			unwrap(await queryHistoricalOutcomes(directory)).memberships,
		).toHaveLength(5);
	});

	test('an archived phase record still closes its phase', async () => {
		const directory = receiptProject('receipt-4328-lifecycle-');
		_internals.maxLiveClosedLifecycles = 0;
		await show(directory, { trace_id: 'old', phase: 'Phase 1: Build' });
		const closed = unwrap(
			await commitPhaseClosed(directory, 'Phase 1: Build', 'architect'),
		);
		advanceDays(8);
		_internals.maxJournalRecords = 0;
		const before = await identityOf(directory);
		await compact(directory);
		expect(await identityOf(directory)).toBe(before);
		const checkpoint = JSON.parse(
			fs.readFileSync(receiptFile(directory, JOURNAL), 'utf8').trim(),
		);
		expect(checkpoint.payload.phase_lifecycle).toEqual([]);

		expect(
			await commitDisplayedMembership(directory, {
				trace_id: 'new',
				session_id: 'architect',
				phase: 'Phase 1: Build',
				entries: [{ entry_id: 'entry', critical: true }],
			}),
		).toMatchObject({ ok: false, code: 'receipt_policy_rejected' });
		expect(
			unwrap(await commitPhaseClosed(directory, 'Phase 1: Build', 'architect'))
				.event_id,
		).toBe(closed.event_id);
		expect(
			unwrap(
				await recordPhaseCloseIntent(directory, 'Phase 1: Build', 'architect'),
			).event_id,
		).toBe(closed.event_id);
	});
});
