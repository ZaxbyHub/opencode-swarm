/**
 * Issue #4364, AC1: a corrupt journal above 4 MiB can be repaired. The exact
 * original stays in a capture file and the valid prefix goes back into use.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import {
	_internals,
	commitDisplayedMembership,
	queryHistoricalOutcomes,
	queryLiveMemberships,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { _internals as quarantine } from '../../../src/hooks/knowledge-receipt-quarantine.js';
import {
	archiveFiles,
	archiveRounds,
	JOURNAL,
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	captureName,
	corruptLine,
	failLedgerWriteOnce,
	INDEX,
	journalSize,
	largeJournal,
	PHASE,
	readJournal,
	receiptFiles,
	refusal,
	repair,
	resetQuarantineSeams,
	sha256,
} from '../../helpers/receipt-repair-4364.js';

// Large files are compared by hash: a diff of 4 MiB would take minutes.
const MIB = 1024 * 1024;
const CAPTURE = /^knowledge-receipts-v2-quarantine\.[a-f0-9]{64}\.jsonl$/;

const GATES_OPEN =
	'Open critical directives of other sessions on or after that line no longer block their phase close';

const captures = (directory: string): string[] =>
	Object.keys(receiptFiles(directory)).filter((name) => CAPTURE.test(name));

const indexEntries = (directory: string): Array<Record<string, unknown>> =>
	fs
		.readFileSync(receiptFile(directory, INDEX), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));

/** Every receipt that is still known, live or archived. */
const knownTraces = async (directory: string): Promise<string[]> => {
	const history = unwrap(await queryHistoricalOutcomes(directory)).memberships;
	const live = unwrap(
		await queryLiveMemberships(directory, {
			session_id: 'other',
			include_terminal: true,
		}),
	).memberships;
	return [...new Set([...history, ...live].map((row) => row.trace_id))];
};

async function largeCorrupt(prefix: string): Promise<{
	directory: string;
	original: Buffer;
}> {
	const directory = receiptProject(prefix);
	await largeJournal(directory);
	fs.appendFileSync(
		receiptFile(directory, JOURNAL),
		Buffer.from([0x7b, 0xff, 0xfe, 0x0a, 0x7b, 0x22]),
	);
	return { directory, original: readJournal(directory) };
}

afterEach(() => {
	resetReceiptFixture();
	resetQuarantineSeams();
});

describe('repair of a corrupt journal above 4 MiB (#4364)', () => {
	test('keeps the exact original, salvages the prefix and accepts the next receipt', async () => {
		const { directory, original } = await largeCorrupt('receipt-4364-large-');
		expect(original.byteLength).toBeGreaterThan(4 * MIB);
		expect(refusal(await queryLiveMemberships(directory))).toContain('line 11');

		const repaired = unwrap(await repair(directory));

		const file = captureName(original);
		expect(repaired).toMatchObject({
			status: 'repaired_authority',
			pending_re_evaluation: true,
			capture_file: file,
			// Three plain receipts are history and leave the large journal.
			archived_receipts: 3,
		});
		expect(repaired.next_step).toBeUndefined();
		expect(repaired.salvage_note).toContain('line 11');
		expect(repaired.salvage_note).toContain('other sessions');
		expect(repaired.salvage_note).not.toContain('No record of the journal');
		expect(sha256(fs.readFileSync(receiptFile(directory, file)))).toBe(
			sha256(original),
		);
		expect(indexEntries(directory)).toEqual([
			expect.objectContaining({
				schema_version: 2,
				repair_id: repaired.repair_id,
				capture_file: file,
				original_journal_bytes: original.byteLength,
				original_journal_sha256: sha256(original),
			}),
		]);
		expect(archiveFiles(directory)).toHaveLength(1);

		await show(directory, { trace_id: 'next', session_id: 'other' });
		const known = await knownTraces(directory);
		expect(known).toContain('next');
		for (const trace of ['large-5', 'large-6', 'large-7']) {
			expect(known).toContain(trace);
		}
		// The gate rows are still in the journal, not in the archive.
		const [checkpoint] = readJournal(directory).toString('utf8').split('\n');
		expect(
			JSON.parse(checkpoint as string).payload.memberships.map(
				(row: { trace_id: string }) => row.trace_id,
			),
		).toEqual(['large-0', 'large-1', 'large-2', 'large-3', 'large-4']);
	});

	test('a corrupt line in the middle keeps only the records before it', async () => {
		const directory = receiptProject('receipt-4364-middle-');
		await largeJournal(directory);
		// Two cutover records come first, so line 5 is `large-2`.
		corruptLine(directory, 5);
		const original = readJournal(directory);

		const repaired = unwrap(await repair(directory));

		expect(repaired.salvage_through_seq).toBe(4);
		expect(repaired.salvage_note).toContain('line 5');
		expect(
			sha256(fs.readFileSync(receiptFile(directory, captureName(original)))),
		).toBe(sha256(original));
		await show(directory, { trace_id: 'next', session_id: 'other' });
		expect(await knownTraces(directory)).toEqual([
			'large-0',
			'large-1',
			'next',
		]);
	});

	test('a second large repair adds a second capture and keeps the first', async () => {
		const { directory, original } = await largeCorrupt('receipt-4364-second-');
		const first = unwrap(await repair(directory));
		for (let index = 0; index < 5; index++) {
			await show(directory, {
				trace_id: `again-${index}`,
				session_id: 'other',
				phase: PHASE,
				agent: 'y'.repeat(600_000),
				entries: [{ entry_id: 'entry', critical: true }],
			});
		}
		fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
		const second = readJournal(directory);
		expect(second.byteLength).toBeGreaterThan(4 * MIB);

		const repaired = unwrap(await repair(directory));

		// The first uncertainty is still open, so its identity stays.
		expect(repaired.repair_id).toBe(first.repair_id as string);
		expect(captures(directory).sort()).toEqual(
			[captureName(original), captureName(second)].sort(),
		);
		expect(
			sha256(fs.readFileSync(receiptFile(directory, captureName(original)))),
		).toBe(sha256(original));
		expect(
			fs.readFileSync(receiptFile(directory, captureName(second))),
		).toEqual(second);
		expect(indexEntries(directory)).toHaveLength(2);
	});
});

describe('corruption of the first line (#4364)', () => {
	test('without archives it starts an empty journal and says what is only in the copy', async () => {
		const directory = receiptProject('receipt-4364-line1-');
		await largeJournal(directory);
		await show(directory, { trace_id: 'foreign', session_id: 'other' });
		corruptLine(directory, 1);
		const original = readJournal(directory);

		const repaired = unwrap(await repair(directory));

		expect(repaired).toMatchObject({
			status: 'repaired_authority',
			salvage_through_seq: 0,
		});
		expect(repaired.salvage_note).toContain(
			`including those of other sessions, are only in ${captureName(original)}`,
		);
		expect(repaired.salvage_note).toContain(
			'No record of the journal could be kept',
		);
		expect(
			sha256(fs.readFileSync(receiptFile(directory, captureName(original)))),
		).toBe(sha256(original));
		await show(directory, { trace_id: 'next', session_id: 'other' });
		expect(await knownTraces(directory)).toEqual(['next']);
	});

	test('with archives it is refused, names the journal and changes no file', async () => {
		const directory = receiptProject('receipt-4364-line1-archive-');
		await archiveRounds(directory, 0, 3);
		expect(archiveFiles(directory)).toHaveLength(1);
		corruptLine(directory, 1);
		const before = receiptFiles(directory);

		const text = refusal(await repair(directory));

		expect(text).toContain('corruption at line 1');
		expect(text).toContain(JOURNAL);
		expect(text).toContain('from one backup');
		expect(text).toContain('Repair changed no receipt file');
		expect(receiptFiles(directory)).toEqual(before);
	});
});

describe('a repair that stops (#4364)', () => {
	const stopped = new Error('power lost');
	const stops: Array<[string, () => void]> = [
		[
			'before the capture',
			() => {
				quarantine.writeCapture = async () => {
					throw stopped;
				};
			},
		],
		[
			'after the capture, before the index',
			() => {
				quarantine.writeIndex = async () => {
					throw stopped;
				};
			},
		],
		[
			'after the index, before the journal',
			() => failLedgerWriteOnce(/^knowledge-receipts-v2\.jsonl$/, stopped),
		],
	];

	for (const [name, stop] of stops) {
		test(`${name}: the original stays and a rerun completes`, async () => {
			const { directory, original } = await largeCorrupt('receipt-4364-stop-');
			stop();
			expect(refusal(await repair(directory))).toContain('power lost');
			expect(sha256(readJournal(directory))).toBe(sha256(original));
			resetQuarantineSeams();
			const indexed = fs.existsSync(receiptFile(directory, INDEX))
				? indexEntries(directory)
				: [];

			const repaired = unwrap(await repair(directory));

			if (indexed[0]) {
				expect(repaired.repair_id).toBe(indexed[0].repair_id as string);
			}
			expect(captures(directory)).toEqual([captureName(original)]);
			expect(
				sha256(fs.readFileSync(receiptFile(directory, captureName(original)))),
			).toBe(sha256(original));
			expect(indexEntries(directory)).toEqual([
				expect.objectContaining({ repair_id: repaired.repair_id }),
			]);
			const records = readJournal(directory).toString('utf8');
			expect(records).toContain(repaired.repair_id as string);
			// No temporary file is left.
			expect(fs.readdirSync(`${directory}/.swarm`).join()).not.toContain(
				'.tmp',
			);
			await show(directory, { trace_id: 'next', session_id: 'other' });
		});
	}

	test('after the journal: the error says it was replaced and a rerun keeps the id', async () => {
		const { directory, original } = await largeCorrupt('receipt-4364-move-');
		failLedgerWriteOnce(/-archive\.jsonl$/, stopped);

		const text = refusal(await repair(directory));

		expect(text).toContain(`copied to ${captureName(original)} and replaced`);
		expect(text).toContain('Run the repair again');
		// The rerun reads a valid journal, so only this text can say it.
		expect(text).toContain(GATES_OPEN);
		expect(text).not.toContain('Nothing was changed');
		const [entry] = indexEntries(directory);
		const rerun = unwrap(await repair(directory));
		expect(rerun).toMatchObject({
			status: 'pending_re_evaluation',
			repair_id: entry?.repair_id as string,
			archived_receipts: 3,
		});
		expect(captures(directory)).toEqual([captureName(original)]);
	});

	test('a journal before cutover is not changed before the capture exists', async () => {
		const directory = receiptProject('receipt-4364-order-');
		fs.mkdirSync(`${directory}/.swarm`);
		// Corrupt from the first line on, so the cutover is still to be done.
		fs.writeFileSync(receiptFile(directory, JOURNAL), 'x'.repeat(5 * MIB));
		const original = readJournal(directory);
		quarantine.writeCapture = async () => {
			throw stopped;
		};
		expect(refusal(await repair(directory))).toContain('power lost');
		expect(sha256(readJournal(directory))).toBe(sha256(original));
		resetQuarantineSeams();
		unwrap(await repair(directory));
		await show(directory, { trace_id: 'next', session_id: 'other' });
	});
});

describe('gate rows above a limit after a corrupt journal (#4364)', () => {
	test('above the new-receipt limit the repair succeeds and names the next step', async () => {
		const { directory } = await largeCorrupt('receipt-4364-gate-');
		// Five gate rows of 0.6 MB each stay in the journal.
		_internals.exposureJournalBytes = 2 * MIB;

		const repaired = unwrap(await repair(directory));

		expect(repaired.archived_receipts).toBe(3);
		expect(repaired.next_step).toContain('run phase_complete');
		const refused = refusal(
			await commitDisplayedMembership(directory, {
				trace_id: 'next',
				session_id: 'other',
				entries: [{ entry_id: 'entry', critical: false }],
			}),
		);
		expect(refused).toContain('size limit');
		expect(refused).not.toContain('can free space without losing receipts');
	});

	test('above the read limit it says that the journal was replaced', async () => {
		const { directory, original } = await largeCorrupt('receipt-4364-hard-');
		_internals.maxJournalBytes = 2 * MIB;

		const text = refusal(await repair(directory));

		expect(text).toContain(`copied to ${captureName(original)} and replaced`);
		expect(text).toContain('No receipt was moved');
		expect(text).toContain(GATES_OPEN);
		expect(text).not.toContain('Nothing was changed');
		expect(text).not.toContain('Run the repair again');
		expect(journalSize(directory)).toBeGreaterThan(2 * MIB);
	});

	test('a journal above the repair limit must come from a backup', async () => {
		const { directory } = await largeCorrupt('receipt-4364-above-');
		_internals.maxRecoveryJournalBytes = 4 * MIB;
		const before = receiptFiles(directory);
		const refused = refusal(await repair(directory));
		expect(refused).toContain(
			`receipt journal exceeds ${4 * MIB} bytes, the most that a repair can read. Repair changed no receipt file, and repeating it does not help`,
		);
		expect(refused).toContain(
			`restores ${JOURNAL} and all archive files together from one backup`,
		);
		expect(receiptFiles(directory)).toEqual(before);
	});

	test('a repaired journal that no repair could read again is refused', async () => {
		const directory = receiptProject('receipt-4364-recovery-limit-');
		await show(directory, { trace_id: 'one', phase: PHASE });
		fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
		_internals.maxRecoveryJournalBytes = journalSize(directory);
		const before = receiptFiles(directory);

		expect(refusal(await repair(directory))).toContain(
			'the most that a repair can read',
		);
		expect(receiptFiles(directory)).toEqual(before);
	});
});
