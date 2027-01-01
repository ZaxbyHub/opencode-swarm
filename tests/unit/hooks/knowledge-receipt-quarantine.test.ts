/** Issue #4364, AC1: the quarantine index, its two versions and its bounds. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { _internals as quarantine } from '../../../src/hooks/knowledge-receipt-quarantine.js';
import {
	JOURNAL,
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	captureName,
	failLedgerWriteOnce,
	INDEX,
	PHASE,
	readJournal,
	receiptFiles,
	refusal,
	repair,
	resetQuarantineSeams,
	sha256,
} from '../../helpers/receipt-repair-4364.js';

const MOVE_TOGETHER =
	'move knowledge-receipts-v2-quarantine.json and all knowledge-receipts-v2-quarantine.<hash>.jsonl files together';

async function corruptProject(prefix: string): Promise<{
	directory: string;
	original: Buffer;
}> {
	const directory = receiptProject(prefix);
	await show(directory, { trace_id: 'kept', phase: PHASE });
	fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
	return { directory, original: readJournal(directory) };
}

/** An index line exactly as version 1 of the format wrote it. */
const version1 = (journal: Buffer, overrides: Record<string, unknown> = {}) =>
	`${JSON.stringify({
		schema_version: 1,
		repair_id: 'repair-from-version-1',
		created_at: '2026-01-01T00:00:00.000Z',
		phase: PHASE,
		session_id: 'architect',
		reason: 'an older repair',
		corruption_detail: 'receipt journal corruption at line 4',
		original_journal_sha256: sha256(journal),
		original_journal_bytes: journal.byteLength,
		original_journal_base64: journal.toString('base64'),
		salvage_through_seq: 3,
		salvage_through_hash: 'hash',
		...overrides,
	})}\n`;

const indexText = (directory: string): string =>
	fs.readFileSync(receiptFile(directory, INDEX), 'utf8');

afterEach(() => {
	resetReceiptFixture();
	resetQuarantineSeams();
});

describe('receipt repair quarantine (#4364)', () => {
	for (const name of ['my$proj', 'a%x%b']) {
		test(`a project folder with "${name}" in its name can be repaired`, async () => {
			const { directory, original } = await corruptProject(
				`receipt-4364-${name}-`,
			);
			expect(unwrap(await repair(directory)).status).toBe('repaired_authority');
			expect(
				fs.readFileSync(receiptFile(directory, captureName(original))),
			).toEqual(original);
			await show(directory, { trace_id: 'next' });
		});
	}

	test('a version 1 index stays byte for byte and gets a version 2 line', async () => {
		const { directory, original } = await corruptProject('receipt-4364-v1-');
		// Version 1 appended, so a last line without a newline is possible.
		const old = version1(Buffer.from('another journal')).trimEnd();
		fs.writeFileSync(receiptFile(directory, INDEX), old);

		unwrap(await repair(directory));

		const text = indexText(directory);
		expect(text.startsWith(`${old}\n`)).toBe(true);
		expect(JSON.parse(text.trim().split('\n')[1] as string)).toMatchObject({
			schema_version: 2,
			capture_file: captureName(original),
		});
	});

	test('a version 1 entry of the same journal continues that repair', async () => {
		const { directory, original } = await corruptProject('receipt-4364-v1id-');
		fs.writeFileSync(receiptFile(directory, INDEX), version1(original));

		expect(unwrap(await repair(directory))).toMatchObject({
			repair_id: 'repair-from-version-1',
			capture_file: INDEX,
		});
		expect(indexText(directory)).toBe(version1(original));
		expect(receiptFiles(directory)).not.toHaveProperty(captureName(original));
	});

	test('the id of a block in the journal wins over that of an older index entry', async () => {
		const { directory } = await corruptProject('receipt-4364-block-id-');
		const { repair_id } = unwrap(await repair(directory));
		fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
		fs.writeFileSync(
			receiptFile(directory, INDEX),
			version1(readJournal(directory)),
		);

		expect(unwrap(await repair(directory)).repair_id).toBe(repair_id);

		await show(directory, {
			trace_id: 'recall',
			phase: PHASE,
			exposure_kind: 'manual_recall',
			repair_re_evaluation: {
				repair_id: repair_id as string,
				scope_complete: true,
			},
		});
		expect(unwrap(await repair(directory)).status).toBe('validated_projection');
	});

	const damaged: Array<[string, (journal: Buffer) => string]> = [
		['an empty copy', () => ''],
		['a truncated copy', (journal) => journal.toString('base64').slice(0, -8)],
		[
			'a copy of other bytes of the same length',
			(journal) => Buffer.alloc(journal.byteLength, 1).toString('base64'),
		],
	];
	for (const [name, copy] of damaged) {
		test(`a version 1 entry with ${name} does not count as the copy`, async () => {
			const { directory, original } = await corruptProject('receipt-4364-v1x-');
			const old = version1(original, {
				original_journal_base64: copy(original),
			});
			fs.writeFileSync(receiptFile(directory, INDEX), old);
			failLedgerWriteOnce(
				/^knowledge-receipts-v2\.jsonl$/,
				new Error('power lost'),
			);
			expect(refusal(await repair(directory))).toContain('power lost');

			expect(unwrap(await repair(directory))).toMatchObject({
				repair_id: 'repair-from-version-1',
				capture_file: captureName(original),
			});
			expect(
				fs.readFileSync(receiptFile(directory, captureName(original))),
			).toEqual(original);
			// The old line stays, and the second run adds no second line.
			const lines = indexText(directory).trim().split('\n');
			expect(`${lines[0]}\n`).toBe(old);
			expect(lines).toHaveLength(2);
			expect(JSON.parse(lines[1] as string)).toMatchObject({
				schema_version: 2,
				repair_id: 'repair-from-version-1',
				capture_file: captureName(original),
			});
		});
	}

	test('the largest index that version 1 could write is still accepted', async () => {
		const { directory } = await corruptProject('receipt-4364-v1max-');
		// 4 MiB of index plus one base64 copy of a 4 MiB journal.
		fs.writeFileSync(
			receiptFile(directory, INDEX),
			version1(Buffer.alloc(3 * 1024 * 1024 - 1024, 1)) +
				version1(Buffer.alloc(4 * 1024 * 1024, 2)),
		);
		unwrap(await repair(directory));
		expect(indexText(directory).trim().split('\n')).toHaveLength(3);
	});

	test('at the cap a new journal is refused, with the step for the operator', async () => {
		const { directory } = await corruptProject('receipt-4364-cap-');
		// One indexed copy and one file whose index entry was never written.
		fs.writeFileSync(
			receiptFile(directory, INDEX),
			version1(Buffer.from('indexed')),
		);
		const orphan = Buffer.from('orphan');
		fs.writeFileSync(receiptFile(directory, captureName(orphan)), orphan);
		quarantine.maxCaptures = 2;
		const before = receiptFiles(directory);

		const refused = await repair(directory);

		expect(refused).toMatchObject({ code: 'receipt_policy_rejected' });
		expect(refusal(refused)).toContain('the journal was not changed');
		expect(refusal(refused)).toContain(MOVE_TOGETHER);
		expect(receiptFiles(directory)).toEqual(before);
		quarantine.maxCaptures = 3;
		unwrap(await repair(directory));
	});

	test('at the cap another session can still finish a repair of a kept journal', async () => {
		const { directory, original } = await corruptProject('receipt-4364-kept-');
		fs.writeFileSync(
			receiptFile(directory, INDEX),
			version1(original, { session_id: 'architect-before-restart' }),
		);
		quarantine.maxCaptures = 1;
		expect(unwrap(await repair(directory)).capture_file).toBe(
			captureName(original),
		);
	});

	test('the size of the index is bounded before and after a write', async () => {
		const { directory } = await corruptProject('receipt-4364-bytes-');
		fs.writeFileSync(
			receiptFile(directory, INDEX),
			version1(Buffer.from('indexed')),
		);
		const before = receiptFiles(directory);
		const size = indexText(directory).length;
		for (const limit of [size - 1, size + 10]) {
			quarantine.maxIndexBytes = limit;
			const refused = await repair(directory);
			expect(refused).toMatchObject({ code: 'receipt_policy_rejected' });
			expect(refusal(refused)).toContain(MOVE_TOGETHER);
			expect(receiptFiles(directory)).toEqual(before);
		}
	});

	const invalid: Array<[string, string | Buffer]> = [
		['not JSON', '{torn'],
		['not an object', '[]\n'],
		['an unknown version', version1(Buffer.from('a'), { schema_version: 3 })],
		['an unknown key', version1(Buffer.from('a'), { extra: true })],
		[
			'a missing copy',
			version1(Buffer.from('a'), {
				schema_version: 2,
				original_journal_base64: undefined,
			}),
		],
		[
			'a copy under another name',
			version1(Buffer.from('a'), {
				schema_version: 2,
				original_journal_base64: undefined,
				capture_file: '../outside.jsonl',
			}),
		],
		['invalid UTF-8', Buffer.from([0xff, 0x0a])],
	];
	for (const [name, content] of invalid) {
		test(`an index with ${name} stops the repair and changes nothing`, async () => {
			const { directory } = await corruptProject('receipt-4364-index-');
			fs.writeFileSync(receiptFile(directory, INDEX), content);
			const before = receiptFiles(directory);
			const refused = await repair(directory);
			expect(refused).toMatchObject({ code: 'store_corrupt' });
			expect(refusal(refused)).toContain('metadata is invalid');
			expect(refusal(refused)).toContain(MOVE_TOGETHER);
			expect(receiptFiles(directory)).toEqual(before);
		});
	}

	test('a file with the name of the copy but other bytes is never overwritten', async () => {
		const { directory, original } = await corruptProject('receipt-4364-other-');
		const file = receiptFile(directory, captureName(original));
		fs.writeFileSync(file, 'other bytes');
		const before = receiptFiles(directory);
		const refused = await repair(directory);
		// The file stays as it is, so a retry cannot help.
		expect(refused).toMatchObject({ code: 'receipt_policy_rejected' });
		expect(refusal(refused)).toContain('does not match its name');
		expect(receiptFiles(directory)).toEqual(before);

		fs.rmSync(file);
		fs.mkdirSync(file);
		expect(refusal(await repair(directory))).toContain('not a regular file');
		expect(readJournal(directory)).toEqual(original);
	});
});
