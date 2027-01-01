/**
 * Issue #4364, AC3: a repair that meets a missing or damaged archive names the
 * file and the next step, and changes no receipt file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { _internals } from '../../../src/hooks/knowledge-receipt-ledger.js';
import { receiptRecordHash } from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import {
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
import {
	corruptLine,
	failLedgerWriteOnce,
	journalSize,
	receiptFiles,
	refusal,
	repair,
	resetQuarantineSeams,
} from '../../helpers/receipt-repair-4364.js';

const FILE_1 = 'knowledge-receipts-v2-archive.jsonl';
const FILE_2 = 'knowledge-receipts-v2-archive.2.jsonl';
const FILE_3 = 'knowledge-receipts-v2-archive.3.jsonl';
const SEALED = 'any undamaged copy of it matches';
const ACTIVE = 'an older copy matches only if it holds every committed row';

/** Three archive files of two rows each; the third is the active one. */
async function threeArchives(prefix: string): Promise<string> {
	const directory = receiptProject(prefix);
	_internals.maxArchiveRecords = 2;
	await archiveRounds(directory, 0, 6);
	expect(archiveFiles(directory)).toEqual([FILE_1, FILE_2, FILE_3]);
	return directory;
}

const edit = (
	directory: string,
	name: string,
	change: (text: string) => string | Buffer,
): void => {
	const file = receiptFile(directory, name);
	fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
};

/** The repair must refuse, name `file` and leave every receipt file as it is. */
async function expectArchiveFault(
	directory: string,
	file: string,
	copy: string,
): Promise<void> {
	const before = receiptFiles(directory);
	const refused = await repair(directory);
	expect(refused).toMatchObject({ ok: false, code: 'store_corrupt' });
	const text = refusal(refused);
	expect(text).toContain(`archive file ${file} is missing or damaged`);
	expect(text).toContain('Repair changed no receipt file');
	expect(text).toContain(
		`restores a copy of ${file} that holds every row committed so far, then runs the repair again`,
	);
	expect(text).toContain(copy);
	expect(receiptFiles(directory)).toEqual(before);
}

afterEach(() => {
	resetReceiptFixture();
	resetQuarantineSeams();
});

describe('repair with a missing archive file (#4364)', () => {
	const files: Array<[string, string, string]> = [
		['first', FILE_1, SEALED],
		['middle', FILE_2, SEALED],
		['last', FILE_3, ACTIVE],
	];
	for (const [position, file, copy] of files) {
		test(`the ${position} file: it is named, and a matching copy completes the repair`, async () => {
			const directory = await threeArchives('receipt-4364-missing-');
			const path = receiptFile(directory, file);
			const saved = fs.readFileSync(path);
			fs.rmSync(path);
			await expectArchiveFault(directory, file, copy);

			fs.writeFileSync(path, saved);
			expect(unwrap(await repair(directory)).status).toBe(
				'validated_projection',
			);
		});
	}

	test('the only file', async () => {
		const directory = receiptProject('receipt-4364-only-');
		await archiveRounds(directory, 0, 1);
		fs.rmSync(receiptFile(directory, FILE_1));
		await expectArchiveFault(directory, FILE_1, ACTIVE);
	});

	test('an older copy of the active file without the last rows does not match', async () => {
		const directory = receiptProject('receipt-4364-older-');
		await archiveRounds(directory, 0, 1);
		const older = fs.readFileSync(receiptFile(directory, FILE_1));
		await archiveRounds(directory, 1, 2);
		fs.writeFileSync(receiptFile(directory, FILE_1), older);
		await expectArchiveFault(directory, FILE_1, ACTIVE);
	});
});

describe('repair with a damaged archive file (#4364)', () => {
	const damage: Array<[string, (text: string) => string | Buffer]> = [
		['invalid UTF-8', (text) => Buffer.concat([Buffer.from(text), INVALID])],
		['a torn line', (text) => text.slice(0, -20)],
		['an empty line', (text) => `\n${text}`],
		['a changed row', (text) => text.replace('applied', 'ignored')],
		['a lost row', (text) => text.slice(text.indexOf('\n') + 1)],
		['a duplicate row', (text) => text + text],
		['no content', () => ''],
	];
	const INVALID = Buffer.from([0xff, 0xfe, 0x0a]);
	for (const [name, change] of damage) {
		test(`${name} in a full file`, async () => {
			const directory = await threeArchives('receipt-4364-damaged-');
			edit(directory, FILE_2, change);
			await expectArchiveFault(directory, FILE_2, SEALED);
		});
	}

	test('a corrupt journal does not hide the damaged archive', async () => {
		const directory = await threeArchives('receipt-4364-both-');
		fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
		fs.rmSync(receiptFile(directory, FILE_3));
		await expectArchiveFault(directory, FILE_3, ACTIVE);
		expect(refusal(await repair(directory))).toContain(
			'receipt journal corruption at line',
		);
	});
});

describe('a damaged archive without a readable journal (#4364)', () => {
	const faults: Array<[string, (directory: string) => void]> = [
		['its first line is corrupt', (directory) => corruptLine(directory, 1)],
		[
			'it is missing',
			(directory) => fs.rmSync(receiptFile(directory, JOURNAL)),
		],
	];
	for (const [name, damage] of faults) {
		test(`${name}: everything comes from one backup`, async () => {
			const directory = await threeArchives('receipt-4364-nothing-');
			damage(directory);
			edit(directory, FILE_2, () => '');
			const before = receiptFiles(directory);
			const text = refusal(await repair(directory));
			expect(text).toContain(`archive file ${FILE_2} is missing or damaged`);
			expect(text).toContain(
				`restores ${JOURNAL} and all archive files together from one backup`,
			);
			// Nothing shows which files were full.
			expect(text).not.toContain(SEALED);
			expect(text).not.toContain(ACTIVE);
			expect(receiptFiles(directory)).toEqual(before);
		});
	}
});

describe('faults of the journal that the archive check finds (#4364)', () => {
	async function expectJournalFault(
		directory: string,
		detail: string,
	): Promise<void> {
		const before = receiptFiles(directory);
		const refused = await repair(directory);
		expect(refused).toMatchObject({ ok: false, code: 'store_corrupt' });
		const text = refusal(refused);
		expect(text).toContain(detail);
		expect(text).toContain(
			`The journal ${JOURNAL} is damaged or does not match the archive files`,
		);
		expect(text).toContain('Repair changed no receipt file');
		expect(text).toContain('all archive files together from one backup');
		expect(text).not.toContain('is missing or damaged');
		expect(receiptFiles(directory)).toEqual(before);
	}

	test('a missing journal', async () => {
		const directory = receiptProject('receipt-4364-nojournal-');
		await archiveRounds(directory, 0, 1);
		fs.rmSync(receiptFile(directory, JOURNAL));
		await expectJournalFault(directory, 'exists without journal authority');
	});

	test('a legacy row without its marker, before the cutover can append', async () => {
		const directory = receiptProject('receipt-4364-precutover-');
		await show(directory, { trace_id: 'legacy' });
		_internals.maxJournalRecords = 1;
		await compact(directory);
		const { hash: _hash, ...record } = JSON.parse(
			fs.readFileSync(receiptFile(directory, JOURNAL), 'utf8'),
		);
		record.payload.cutover_completed = false;
		record.payload.memberships[0].origin = 'legacy';
		fs.writeFileSync(
			receiptFile(directory, JOURNAL),
			`${JSON.stringify({ ...record, hash: receiptRecordHash(record) })}\n`,
		);
		await expectJournalFault(directory, 'missing its trace registry marker');
	});

	test('an older journal', async () => {
		const directory = receiptProject('receipt-4364-oldjournal-');
		await archiveRounds(directory, 0, 1);
		const older = fs.readFileSync(receiptFile(directory, JOURNAL));
		await archiveRounds(directory, 1, 2);
		fs.writeFileSync(receiptFile(directory, JOURNAL), older);
		await expectJournalFault(directory, 'unmatched post-commit suffix');
	});

	test('a compaction that stopped after its archive write still repairs', async () => {
		const directory = receiptProject('receipt-4364-suffix-');
		for (const trace_id of ['a', 'b']) await show(directory, { trace_id });
		_internals.journalHighBytes = 100;
		_internals.journalLowBytes = 0;
		failLedgerWriteOnce(
			/^knowledge-receipts-v2\.jsonl$/,
			new Error('power lost'),
		);
		expect(refusal(await repair(directory))).toContain('power lost');
		expect(archiveFiles(directory)).toEqual([FILE_1]);
		fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
		expect(unwrap(await repair(directory)).status).toBe('repaired_authority');
		await compact(directory);
		expect(journalSize(directory)).toBeGreaterThan(0);
	});

	test('a read error of an archive is not reported as damage', async () => {
		const directory = await threeArchives('receipt-4364-io-');
		const file = receiptFile(directory, FILE_2);
		fs.rmSync(file);
		fs.mkdirSync(file);
		const refused = await repair(directory);
		expect(refused).toMatchObject({ ok: false, code: 'store_unavailable' });
		expect(refusal(refused)).toContain(FILE_2);
	});
});
