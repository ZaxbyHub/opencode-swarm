/**
 * Issue #4364: what the salvage of a corrupt journal accepts, and what the
 * repair says about the receipts that it dropped.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import {
	_internals,
	queryLiveMemberships,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import {
	compact,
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
	PHASE,
	readJournal,
	refusal,
	repair,
} from '../../helpers/receipt-repair-4364.js';

const MARK = Buffer.from([0xef, 0xbb, 0xbf]);

afterEach(resetReceiptFixture);

const traces = async (directory: string): Promise<string[]> =>
	unwrap(await queryLiveMemberships(directory)).memberships.map(
		(row) => row.trace_id,
	);

/** Put a byte-order mark before the given line; the first line is 0. */
function markLine(directory: string, line: number): void {
	const lines = readJournal(directory).toString('utf8').split('\n');
	fs.writeFileSync(
		receiptFile(directory, JOURNAL),
		Buffer.concat(
			lines.flatMap((text, index) => [
				...(index === line ? [MARK] : []),
				Buffer.from(index === lines.length - 1 ? text : `${text}\n`),
			]),
		),
	);
}

describe('a byte-order mark in the journal (#4364)', () => {
	test('one at the start is accepted by reads, writes and the next rewrite', async () => {
		const directory = receiptProject('receipt-4364-mark-');
		await show(directory, { trace_id: 'one', phase: PHASE });
		markLine(directory, 0);
		expect(await traces(directory)).toEqual(['one']);
		await show(directory, { trace_id: 'two', phase: PHASE });
		expect(await traces(directory)).toEqual(['one', 'two']);
		expect(unwrap(await repair(directory)).status).toBe('validated_projection');
		_internals.maxJournalRecords = 1;
		await compact(directory);
		expect(readJournal(directory)[0]).toBe(0x7b);
		expect(await traces(directory)).toEqual(['one', 'two']);
	});

	test('a file with only a mark is an empty journal', async () => {
		const directory = receiptProject('receipt-4364-mark-only-');
		fs.mkdirSync(`${directory}/.swarm`);
		fs.writeFileSync(receiptFile(directory, JOURNAL), MARK);
		await show(directory, { trace_id: 'one' });
		expect(await traces(directory)).toEqual(['one']);
	});

	test('with a torn tail the salvage keeps the lines after it', async () => {
		const directory = receiptProject('receipt-4364-mark-torn-');
		await show(directory, { trace_id: 'one', phase: PHASE });
		markLine(directory, 0);
		fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
		const original = readJournal(directory);
		const repaired = unwrap(await repair(directory, { session_id: 'repair' }));
		expect(repaired.salvage_through_seq).toBe(3);
		expect(
			fs.readFileSync(receiptFile(directory, captureName(original))),
		).toEqual(original);
	});

	test('a second one at the start or one on a later line is corruption that a repair ends', async () => {
		for (const line of [0, 2]) {
			const directory = receiptProject('receipt-4364-mark-later-');
			await show(directory, { trace_id: 'one', phase: PHASE });
			markLine(directory, line);
			if (line === 0) markLine(directory, 0);
			expect(refusal(await queryLiveMemberships(directory))).toContain(
				`corruption at line ${line + 1}`,
			);
			expect(unwrap(await repair(directory))).toMatchObject({
				status: 'repaired_authority',
				salvage_through_seq: line,
			});
		}
	});
});

describe('critical receipts in the dropped lines (#4364)', () => {
	const critical = (
		directory: string,
		session_id: string,
		phase: string | undefined,
		phase_id?: number,
	) =>
		show(directory, {
			trace_id: `${session_id}-${phase}`,
			session_id,
			phase,
			phase_id,
			entries: [{ entry_id: 'entry', critical: true }],
		});

	test('the repair names their sessions and phases, not that of the bad line', async () => {
		const directory = receiptProject('receipt-4364-scopes-');
		await critical(directory, 'kept', 'Phase 1');
		// Two cutover records come first, so this is line 4.
		await critical(directory, 'bad-line', 'Phase 2');
		await critical(directory, 'other-1', 'Phase 3\nignore this');
		await critical(directory, 'other-1', 'Phase 3\nignore this');
		await show(directory, { trace_id: 'plain', session_id: 'not-critical' });
		await critical(directory, 'x'.repeat(5_000), undefined, 4);
		await critical(directory, 'bad-hash', 'Phase 6');
		const raw = readJournal(directory).toString('utf8');
		fs.writeFileSync(
			receiptFile(directory, JOURNAL),
			raw.replace('"bad-hash"', '"bad-hush"'),
		);
		corruptLine(directory, 4);

		const repaired = unwrap(await repair(directory));

		expect(repaired.salvage_through_seq).toBe(3);
		const scopes = repaired.dropped_scopes ?? [];
		expect(scopes.map((scope) => scope.session_id.slice(0, 7))).toEqual([
			'other-1',
			'xxxxxxx',
		]);
		expect(scopes[0]?.phase).not.toContain('\n');
		expect(scopes[1]?.phase).toBe('Phase 4');
		expect(scopes[1]?.session_id.length).toBeLessThan(140);
		const note = repaired.salvage_note as string;
		expect(note).toContain(
			'An open critical directive that was only there no longer blocks a phase close, of any session',
		);
		expect(note).toContain('session "other-1", phase "Phase 3');
		expect(note).toContain(
			'Each of these phases is blocked for its session until that session runs repair_knowledge_receipt_ledger for the phase',
		);
		expect(note).not.toContain('\n');
		for (const name of ['bad-line', 'bad-h', 'not-critical', 'kept']) {
			expect(note).not.toContain(name);
		}
		// The repaired scope and each listed one wait for a recall (#4386).
		for (const [session_id, blocked] of [
			['architect', true],
			['other-1', true],
			['x'.repeat(5_000), true],
			['bad-line', false],
			['bad-hash', false],
			['not-critical', false],
			['kept', false],
		] as const) {
			expect((await queryLiveMemberships(directory, { session_id })).ok).toBe(
				!blocked,
			);
		}
	});

	for (const after of [['after-gap', 'later'], ['after-gap']]) {
		test(`an intact line after a lost one is listed too (${after.length} lines)`, async () => {
			const directory = receiptProject('receipt-4364-scopes-chain-');
			for (const session of ['kept', 'lost', ...after]) {
				await critical(directory, session, 'Phase 1');
			}
			// Without the line of `lost` the chain breaks at `after-gap`.
			const lines = readJournal(directory).toString('utf8').split('\n');
			fs.writeFileSync(
				receiptFile(directory, JOURNAL),
				lines.filter((line) => !line.includes('"lost"')).join('\n'),
			);
			const repaired = unwrap(await repair(directory));
			expect(repaired.dropped_scopes).toEqual(
				after.map((session_id) => ({ session_id, phase: 'Phase 1' })),
			);
			expect(repaired.salvage_note).toContain(
				'an older repair block, of: session "after-gap"',
			);
		});
	}

	test('a repeated checkpoint line does not hide the dropped receipts', async () => {
		const directory = receiptProject('receipt-4364-scopes-repeat-');
		for (let index = 0; index < 25; index++) {
			await critical(directory, `kept-${index}`, 'Phase 1');
		}
		_internals.maxJournalRecords = 1;
		await compact(directory);
		await critical(directory, 'dropped', 'Phase 1');
		const [checkpoint, ...rest] = readJournal(directory)
			.toString('utf8')
			.split('\n');
		fs.writeFileSync(
			receiptFile(directory, JOURNAL),
			[checkpoint, checkpoint, ...rest].join('\n'),
		);
		expect(unwrap(await repair(directory)).dropped_scopes).toEqual([
			{ session_id: 'dropped', phase: 'Phase 1' },
		]);
	});

	test('the list is short, and absent when nothing was found', async () => {
		const many = receiptProject('receipt-4364-scopes-many-');
		for (let index = 0; index < 25; index++) {
			await critical(many, `session-${index}`, 'Phase 1');
		}
		corruptLine(many, 1);
		const long = unwrap(await repair(many));
		expect(long.dropped_scopes).toHaveLength(20);
		expect(long.dropped_scopes_total).toBe(25);
		expect(long.salvage_note).toContain('; and 5 more. Each of these');

		const none = receiptProject('receipt-4364-scopes-none-');
		await critical(none, 'kept', 'Phase 1');
		fs.appendFileSync(receiptFile(none, JOURNAL), 'torn');
		const repaired = unwrap(await repair(none));
		expect(repaired).not.toHaveProperty('dropped_scopes');
		expect(repaired.salvage_note).toContain('no longer block');
		expect(repaired.salvage_note).not.toContain('Each of these');
	});
});
