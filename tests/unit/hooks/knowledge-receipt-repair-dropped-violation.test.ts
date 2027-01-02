/**
 * Issue #4386, AC1: a repair keeps an older answer `applied` and drops a later
 * violation of the same directive. The old answer must not close the phase. So
 * the repair writes the violation into the new journal, with its original time.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	_internals,
	commitPhaseClosed,
	queryLiveMemberships,
	type ReceiptMembership,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { recordDirectiveOverrides } from '../../../src/hooks/phase-complete-directive-gate.js';
import {
	answerAs,
	corruptLineWith,
	damage,
	foreignBlocks,
	journalLines,
	showDamaged,
	showOpen,
	writeLines,
} from '../../helpers/receipt-foreign-block-4386.js';
import {
	closePhase,
	PARENT,
	settle,
	showChild,
} from '../../helpers/receipt-lane-child-4364.js';
import {
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	failLedgerWriteOnce,
	journalSize,
	PHASE,
	phaseProject,
	receiptFiles,
	refusal,
	repair,
} from '../../helpers/receipt-repair-4364.js';
import {
	fileAnswer,
	LESSON,
	RECALL,
	recall,
	runRepair,
	writeLesson,
} from '../../helpers/receipt-repair-tools-4364.js';

const OTHER = 'session-2';
const UNRESOLVED = { success: false, reason: 'UNRESOLVED_CRITICAL_DIRECTIVES' };
const SHUT = { success: false, reason: 'DIRECTIVE_GATE_FAILED_CLOSED' };
const KEPT_NOTE = 'of the dropped receipts, with the answer "violated"';

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

/** Every later write gets a later time. */
function tick(): void {
	const base = _internals.nowMs();
	_internals.nowMs = () => base + 1_000;
}

const ask = (directory: string, session: string, trace_id: string) =>
	showOpen(directory, session, {
		trace_id,
		entries: [{ entry_id: LESSON, critical: true }],
	});

const answer = async (
	directory: string,
	session: string,
	trace: string,
	outcome: 'applied' | 'violated' | 'contradicted' = 'violated',
) => {
	tick();
	await answerAs(directory, session, trace, outcome, LESSON);
	tick();
};

/** The receipt of one trace, with all that the store has about it. */
const receipt = (
	directory: string,
	trace_id: string,
): ReceiptMembership | undefined =>
	JSON.parse(
		fs.readFileSync(
			receiptFile(directory, 'knowledge-receipts-v2.snapshot.json'),
			'utf8',
		),
	).memberships.find((row: ReceiptMembership) => row.trace_id === trace_id);

/** `first` is answered `applied` and kept. `second` is dropped. */
async function twoReceipts(directory: string, session: string): Promise<void> {
	await ask(directory, session, 'first');
	await answer(directory, session, 'first', 'applied');
	await showDamaged(directory);
	await ask(directory, session, 'second');
}

/** Make the recall that the tool names, and return its trace. */
async function recallAfter(
	directory: string,
	session: string,
): Promise<string> {
	const { message } = (await runRepair(
		directory,
		undefined,
		undefined,
		session,
	)) as { message: string };
	const proof = JSON.parse(RECALL.exec(message)?.[1] as string);
	const recalled = await recall(directory, proof, session);
	expect(recalled).toMatchObject({ total: 1 });
	return recalled.trace_id as string;
}

/** A retrieval in the event file from before the receipt journal. */
const writeOldEvents = (directory: string, traces: string[]): void =>
	fs.writeFileSync(
		receiptFile(directory, 'knowledge-events.jsonl'),
		traces
			.map(
				(trace_id) =>
					`${JSON.stringify({
						type: 'retrieved',
						event_id: `event-${trace_id}`,
						timestamp: '2026-01-01T00:00:00.000Z',
						trace_id,
						session_id: OTHER,
						phase: PHASE,
						result_ids: [LESSON],
					})}\n`,
			)
			.join(''),
	);

describe('a dropped violation after a kept answer (#4386)', () => {
	test.each([
		['another session', OTHER],
		['the repairing session', 'architect'],
	])('%s needs a new answer after the recall', async (_name, session) => {
		const directory = phaseProject('receipt-4386-violated-');
		writeLesson(directory);
		await twoReceipts(directory, session);
		await answer(directory, session, 'second');
		expect(await completePhase(directory, session)).toMatchObject(UNRESOLVED);
		const violated = receipt(directory, 'second');
		damage(directory);
		const repaired = (await runRepair(directory)) as { message: string };
		expect(await completePhase(directory, session)).toMatchObject(SHUT);

		const trace = await recallAfter(directory, session);
		expect(await completePhase(directory, session)).toMatchObject(UNRESOLVED);
		expect(receipt(directory, 'second')).toEqual(violated);
		expect(repaired.message).toContain(`still has 1 ${KEPT_NOTE}`);
		tick();
		expect(
			await fileAnswer(directory, trace, LESSON, undefined, session),
		).toMatchObject({ recorded: true });
		expect(await completePhase(directory, session)).toMatchObject({
			success: true,
		});
	});

	test('a later `applied` that was dropped too leaves nothing open', async () => {
		const directory = phaseProject('receipt-4386-remediated-');
		writeLesson(directory);
		for (const session of ['architect', OTHER]) {
			await ask(directory, session, `${session}-1`);
			await answer(directory, session, `${session}-1`, 'applied');
		}
		await showDamaged(directory);
		for (const session of ['architect', OTHER]) {
			for (const trace of [`${session}-2`, `${session}-3`]) {
				await ask(directory, session, trace);
			}
			await answer(directory, session, `${session}-2`);
			await answer(directory, session, `${session}-3`, 'applied');
		}
		damage(directory);
		const repaired = (await runRepair(directory)) as { message: string };
		expect(repaired.message).not.toContain(KEPT_NOTE);
		expect(foreignBlocks(directory)).toEqual([]);
		expect(await completePhase(directory, OTHER)).toMatchObject({
			success: true,
		});
		await recallAfter(directory, 'architect');
		expect(await completePhase(directory, 'architect')).toMatchObject({
			success: true,
		});
	});

	test('only the violation without a later `applied` stays', async () => {
		const directory = receiptProject('receipt-4386-two-violations-');
		await ask(directory, 'kept-violation', 'kept');
		await answer(directory, 'kept-violation', 'kept');
		await twoReceipts(directory, OTHER);
		await ask(directory, 'kept-violation', 'dropped');
		await ask(directory, OTHER, 'third');
		await ask(directory, OTHER, 'fourth');
		await answer(directory, OTHER, 'second');
		await answer(directory, OTHER, 'third', 'applied');
		await answer(directory, OTHER, 'fourth', 'contradicted');
		damage(directory);
		const { salvage_note } = unwrap(await repair(directory));
		expect(salvage_note).toContain(`still has 1 ${KEPT_NOTE}`);
		expect(receipt(directory, 'second')).toBeUndefined();
		expect(receipt(directory, 'third')).toBeUndefined();
		expect(receipt(directory, 'fourth')?.terminal?.outcome).toBe(
			'contradicted',
		);
	});

	test('it stays for each directive and for each close that saw it', async () => {
		const directory = receiptProject('receipt-4386-each-');
		await showDamaged(directory);
		const violate = async (
			trace_id: string,
			entry_id: string,
			phase_id: number,
		) => {
			await showOpen(directory, OTHER, {
				trace_id,
				phase_id,
				entries: [{ entry_id, critical: true }],
			});
			tick();
			await answerAs(directory, OTHER, trace_id, 'violated', entry_id);
		};
		await violate('one', 'entry', 1);
		await violate('two', 'another', 1);
		// The label belongs to phase 1, and a close of phase 2 sees a later answer.
		await violate('label', 'entry', 2);
		await showOpen(directory, OTHER, {
			trace_id: 'phase-2',
			phase: 'Phase 2: Billing',
			phase_id: 2,
		});
		tick();
		await answerAs(directory, OTHER, 'phase-2');
		damage(directory);
		unwrap(await repair(directory));
		for (const trace of ['one', 'two', 'label']) {
			expect(receipt(directory, trace)?.terminal?.outcome).toBe('violated');
		}
		expect(receipt(directory, 'phase-2')).toBeUndefined();
	});

	test('an `applied` of the same moment is not a later one', async () => {
		const directory = receiptProject('receipt-4386-same-time-');
		const now = _internals.nowMs();
		_internals.nowMs = () => now;
		await showOpen(directory, OTHER, { trace_id: 'a' });
		await showOpen(directory, OTHER, { trace_id: 'b' });
		await showDamaged(directory);
		await answerAs(directory, OTHER, 'a');
		await answerAs(directory, OTHER, 'b', 'violated');
		damage(directory);
		unwrap(await repair(directory));
		expect(receipt(directory, 'b')?.terminal?.outcome).toBe('violated');
	});

	test('it survives further repairs and a compaction, also in a kept receipt', async () => {
		const directory = phaseProject('receipt-4386-stays-');
		writeLesson(directory);
		await ask(directory, OTHER, 'first');
		await answer(directory, OTHER, 'first', 'applied');
		await ask(directory, OTHER, 'second');
		await showDamaged(directory);
		await answer(directory, OTHER, 'second');
		const violated = receipt(directory, 'second');
		damage(directory);
		unwrap(await repair(directory));
		expect(receipt(directory, 'second')).toEqual(violated);

		await showOpen(directory, 'next-session');
		corruptLineWith(directory, '"next-session"');
		unwrap(await repair(directory));
		expect(receipt(directory, 'second')).toEqual(violated);

		// The repaired journal itself is the dropped part now.
		writeLines(directory, ['#', ...journalLines(directory)]);
		unwrap(await repair(directory));
		expect(receipt(directory, 'second')).toEqual(violated);

		await settle(directory, 400);
		expect(receipt(directory, 'second')).toEqual(violated);
		await recallAfter(directory, OTHER);
		expect(await completePhase(directory, OTHER)).toMatchObject(UNRESOLVED);
	});
});

test('an override, a lane child and a phase without a number do not stay (#4386)', async () => {
	const directory = phaseProject('receipt-4386-not-carried-');
	await twoReceipts(directory, OTHER);
	await answer(directory, OTHER, 'second');
	await recordDirectiveOverrides(
		directory,
		[`second/${LESSON}`],
		'accepted for this phase',
		OTHER,
		PHASE,
		1,
	);
	expect(
		receipt(directory, 'second')?.terminal?.authorized_transition,
	).toBeDefined();
	await showChild(directory, 'child', PARENT);
	await answerAs(directory, 'child', 'child-trace', 'violated', 'child-entry');
	await showOpen(directory, 'no-number', {
		phase: 'cleanup',
		phase_id: undefined,
	});
	await answerAs(directory, 'no-number', undefined, 'violated');
	damage(directory);
	const repaired = unwrap(await repair(directory));
	expect(repaired.salvage_note).not.toContain(KEPT_NOTE);
	expect(repaired.unblocked_scopes).toMatchObject([
		{ session_id: 'no-number' },
	]);
	for (const trace of ['second', 'child-trace', 'no-number-trace']) {
		expect(receipt(directory, trace)).toBeUndefined();
	}
	expect(await completePhase(directory, OTHER)).toMatchObject({
		success: true,
	});
});

/** A violated receipt of the old event file, in a repair that stopped early. */
async function stoppedWithOldReceipt(
	directory: string,
): Promise<ReceiptMembership | undefined> {
	fs.mkdirSync(receiptFile(directory, ''), { recursive: true });
	writeOldEvents(directory, ['old']);
	await ask(directory, 'architect', 'new');
	await answer(directory, OTHER, 'old');
	const violated = receipt(directory, 'old');
	expect(violated?.origin).toBe('legacy');
	writeLines(directory, ['#', ...journalLines(directory)]);
	const append = _internals.appendFsynced;
	_internals.appendFsynced = async () => {
		throw new Error('stopped');
	};
	expect(refusal(await repair(directory))).toContain('stopped');
	_internals.appendFsynced = append;
	return violated;
}

describe('the store that holds the violation (#4386)', () => {
	test('a parent that was contradictory before the damage does not settle it', async () => {
		const directory = receiptProject('receipt-4386-parent-');
		await showChild(directory, 'child', PARENT);
		await showDamaged(directory);
		const trace_id = 'late';
		await showChild(directory, 'child', 'another-parent', { trace_id });
		await answerAs(directory, 'child', trace_id, 'violated', 'child-entry');
		const violated = receipt(directory, trace_id);
		damage(directory);
		unwrap(await repair(directory, { session_id: 'repairing-session' }));
		await closePhase(directory);
		expect(violated).toBeDefined();
		expect(receipt(directory, trace_id)).toEqual(violated);
	});

	test('the old event file does not replace it', async () => {
		const directory = receiptProject('receipt-4386-legacy-');
		await twoReceipts(directory, OTHER);
		await answer(directory, OTHER, 'second');
		const violated = receipt(directory, 'second');
		writeOldEvents(directory, ['first', 'second']);
		// No line can be kept, so the repair reads the event file again.
		writeLines(directory, ['#', ...journalLines(directory).slice(1)]);
		unwrap(await repair(directory));
		expect(receipt(directory, 'second')).toEqual(violated);
	});

	test('a receipt of the old event file is readable when the repair stops', async () => {
		const directory = receiptProject('receipt-4386-legacy-row-');
		const violated = await stoppedWithOldReceipt(directory);
		const { memberships } = unwrap(
			await queryLiveMemberships(directory, {
				session_id: OTHER,
				include_terminal: true,
				ignore_repair_blocks: true,
			}),
		);
		expect(JSON.parse(JSON.stringify(memberships))).toEqual([violated]);
	});

	test('the next repair accepts such a receipt before the event file is read', async () => {
		const directory = receiptProject('receipt-4386-legacy-again-');
		const violated = await stoppedWithOldReceipt(directory);
		writeLines(directory, [...journalLines(directory), '#']);
		unwrap(await repair(directory));
		expect(receipt(directory, 'old')).toEqual(violated);
	});

	test('a receipt that is also in an archive file is newer than that one', async () => {
		const directory = receiptProject('receipt-4386-archived-');
		await ask(directory, OTHER, 'second');
		const open = journalLines(directory).at(-1) as string;
		await answer(directory, OTHER, 'second');
		const violated = journalLines(directory).at(-1) as string;
		unwrap(await commitPhaseClosed(directory, PHASE, OTHER, undefined, 1));
		await settle(directory, 400);
		expect(receipt(directory, 'second')).toBeUndefined();
		// A second writer added the same receipt to an old copy of the journal.
		writeLines(directory, [...journalLines(directory), open, violated]);
		unwrap(await repair(directory));
		await settle(directory, 1);
		expect(receipt(directory, 'second')).toMatchObject({
			archive_revision: 1,
			terminal: { outcome: 'violated' },
		});
	});

	test('a violation that does not fit the size limit refuses the repair', async () => {
		const directory = receiptProject('receipt-4386-size-');
		await showDamaged(directory);
		await showOpen(directory, OTHER);
		const reason = 'r'.repeat(4_000);
		await answerAs(directory, OTHER, undefined, 'violated', 'entry', reason);
		damage(directory);
		_internals.maxRecoveryJournalBytes = journalSize(directory);
		const before = receiptFiles(directory);
		expect(refusal(await repair(directory))).toContain('would exceed');
		expect(receiptFiles(directory)).toEqual(before);
	});

	test('a repair that stops before the journal write keeps it in the next run', async () => {
		const directory = receiptProject('receipt-4386-stopped-');
		await twoReceipts(directory, OTHER);
		await answer(directory, OTHER, 'second');
		const violated = receipt(directory, 'second');
		damage(directory);
		failLedgerWriteOnce(/^knowledge-receipts-v2\.jsonl$/, new Error('killed'));
		expect(refusal(await repair(directory))).toContain('killed');
		unwrap(await repair(directory));
		expect(receipt(directory, 'second')).toEqual(violated);
	});
});
