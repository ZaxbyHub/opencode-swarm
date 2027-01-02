/**
 * Issue #4386: lines of an old copy of the journal can stand behind a newer
 * checkpoint (a second writer, a file merge). A repair drops and reads them. They
 * must not replace a newer answer that is in the kept part or in an archive file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	_internals,
	commitPhaseClosed,
	queryHistoricalOutcomes,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { receiptRecordHash } from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import { recordDirectiveOverrides } from '../../../src/hooks/phase-complete-directive-gate.js';
import {
	answerAs,
	foreignBlocks,
	journalLines,
	receipt,
	showOpen,
	tick,
	writeLines,
} from '../../helpers/receipt-foreign-block-4386.js';
import { settle } from '../../helpers/receipt-lane-child-4364.js';
import {
	receiptProject,
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import { PHASE, repair } from '../../helpers/receipt-repair-4364.js';

const OTHER = 'session-2';
const TRACE = `${OTHER}-trace`;
const CARRIED = 'of the dropped receipts, with the answer "violated"';

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

const lastLine = (directory: string): string =>
	journalLines(directory).at(-1) as string;

/** A violated receipt, and the two lines that an old copy has of it. */
async function violatedReceipt(directory: string): Promise<string[]> {
	await showOpen(directory, OTHER);
	const open = lastLine(directory);
	tick();
	await answerAs(directory, OTHER, undefined, 'violated');
	const old = [open, lastLine(directory)];
	tick();
	return old;
}

/**
 * An open receipt, and the lines of a second writer that answered it `violated`
 * at the same time as the store or `later`. The store never had this answer.
 */
async function violatedElsewhere(
	directory: string,
	later: number,
): Promise<string[]> {
	await showOpen(directory, OTHER);
	const lines = journalLines(directory);
	const now = _internals.nowMs();
	_internals.nowMs = () => now + later;
	await answerAs(directory, OTHER, undefined, 'violated');
	const old = [lines.at(-1) as string, lastLine(directory)];
	writeLines(directory, lines);
	_internals.nowMs = () => now + 1_000;
	return old;
}

const override = (directory: string) =>
	recordDirectiveOverrides(
		directory,
		[`${TRACE}/entry`],
		'accepted for this phase',
		OTHER,
		PHASE,
		1,
	);

/** Rewrite the journal, so that no kept line has the hash of an old one. */
async function repairWithOldLines(
	directory: string,
	old: string[],
): Promise<string | undefined> {
	await settle(directory, 0);
	expect(journalLines(directory)).toHaveLength(1);
	writeLines(directory, [...journalLines(directory), ...old]);
	return unwrap(await repair(directory)).salvage_note;
}

/** The repair changed nothing of the kept receipt and set no block for it. */
async function expectUntouched(
	directory: string,
	old: string[],
	outcome: string,
): Promise<void> {
	const kept = receipt(directory, TRACE);
	expect(kept?.terminal?.outcome).toBe(outcome as never);
	expect(await repairWithOldLines(directory, old)).not.toContain(CARRIED);
	expect(receipt(directory, TRACE)).toEqual(kept);
	expect(foreignBlocks(directory)).toEqual([]);
}

describe('old lines and a kept answer (#4386)', () => {
	test('an `applied` after a remediation stays', async () => {
		const directory = receiptProject('receipt-4386-old-applied-');
		const old = await violatedReceipt(directory);
		unwrap(
			await validateAndCommitTerminalBatch(directory, {
				trace_id: TRACE,
				session_id: OTHER,
				items: [{ entry_id: 'entry', outcome: 'applied', source: 'reviewer' }],
				authorization: {
					actor: 'reviewer-remediation',
					reason: 'verified remediation',
					expected_event_id: receipt(directory, TRACE)?.terminal
						?.event_id as string,
				},
			}),
		);
		await expectUntouched(directory, old, 'applied');
	});

	test('an authorized override stays', async () => {
		const directory = receiptProject('receipt-4386-old-override-');
		const old = await violatedReceipt(directory);
		await override(directory);
		await expectUntouched(directory, old, 'violated');
		expect(
			receipt(directory, TRACE)?.terminal?.authorized_transition,
		).toBeDefined();
	});

	test('a later answer stays although the store never had the old one', async () => {
		const directory = receiptProject('receipt-4386-old-unknown-');
		const old = await violatedElsewhere(directory, 0);
		await answerAs(directory, OTHER);
		await expectUntouched(directory, old, 'applied');
	});

	test('an override stays although the unknown answer is later', async () => {
		const directory = receiptProject('receipt-4386-old-later-');
		const old = await violatedElsewhere(directory, 5_000);
		await override(directory);
		await expectUntouched(directory, old, 'n_a');
	});

	test('an override stays although the clock went back before it', async () => {
		const directory = receiptProject('receipt-4386-old-clock-');
		const old = await violatedReceipt(directory);
		tick(-60_000);
		const violated = receipt(directory, TRACE);
		await override(directory);
		const row = receipt(directory, TRACE);
		expect(
			(row?.terminal?.committed_at ?? '') <
				(violated?.terminal?.committed_at ?? ''),
		).toBe(true);
		await expectUntouched(directory, old, 'violated');
	});

	test('a later violation that the store never had is carried', async () => {
		const directory = receiptProject('receipt-4386-new-unknown-');
		const old = await violatedElsewhere(directory, 5_000);
		await answerAs(directory, OTHER);
		expect(await repairWithOldLines(directory, old)).toContain(CARRIED);
		expect(receipt(directory, TRACE)?.terminal?.outcome).toBe('violated');
		expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
	});
});

describe('old lines and an archived receipt (#4386)', () => {
	/** An archived and closed receipt, and the old lines of it. */
	async function archivedReceipt(directory: string): Promise<string[]> {
		const old = await violatedReceipt(directory);
		await showOpen(directory, OTHER, { trace_id: 'applied' });
		await answerAs(directory, OTHER, 'applied');
		unwrap(await commitPhaseClosed(directory, PHASE, OTHER, undefined, 1));
		await settle(directory, 400);
		expect(receipt(directory, TRACE)).toBeUndefined();
		return old;
	}

	test('the archived receipt is not live again and the history is the same', async () => {
		const directory = receiptProject('receipt-4386-old-archived-');
		const old = await archivedReceipt(directory);
		const history = unwrap(await queryHistoricalOutcomes(directory));
		expect(history.memberships).toHaveLength(2);
		expect(await repairWithOldLines(directory, old)).not.toContain(CARRIED);
		expect(receipt(directory, TRACE)).toBeUndefined();
		expect(foreignBlocks(directory)).toEqual([]);
		expect(unwrap(await queryHistoricalOutcomes(directory))).toEqual(history);
	});

	test('a receipt that was restored after the archive is carried', async () => {
		const directory = receiptProject('receipt-4386-restored-');
		const [open, violated] = await archivedReceipt(directory);
		const { hash: _hash, ...record } = JSON.parse(open);
		record.kind = 'membership_restored';
		record.payload.memberships[0].archive_revision = 1;
		const restored = JSON.stringify({
			...record,
			hash: receiptRecordHash(record),
		});
		const note = await repairWithOldLines(directory, [restored, violated]);
		expect(note).toContain(CARRIED);
		await settle(directory, 1);
		expect(receipt(directory, TRACE)).toMatchObject({
			archive_revision: 1,
			terminal: { outcome: 'violated' },
		});
	});
});
