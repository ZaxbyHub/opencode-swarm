/**
 * Issue #4364, AC2: when rows that can block a gate fill the journal, the
 * refusal and the repair name a step that frees space, or say that none exists.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	_internals,
	type CommitDisplayedMembershipInput,
	commitDisplayedMembership,
	commitPhaseClosed,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import {
	executeRepairKnowledgeReceiptLedger,
	repair_knowledge_receipt_ledger,
} from '../../../src/tools/repair-knowledge-receipt-ledger.js';
import {
	receiptProject,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	journalSize,
	PHASE,
	phaseProject,
	receiptFiles,
	refusal,
	repair,
} from '../../helpers/receipt-repair-4364.js';

const REPAIR = 'repair_knowledge_receipt_ledger';
const REPAIR_FREES_SPACE = `can free space without losing receipts by running ${REPAIR}`;
const ASK_REPAIR = `This call cannot tell which session closes the phase of these receipts. The architect must run ${REPAIR} once`;
const NO_STEP = `No supported step can free enough space, and repeating ${REPAIR} does not help`;

/** Commit `count` critical architect directives of about 10 KB each. */
async function gateRows(
	directory: string,
	count: number,
	input: Partial<CommitDisplayedMembershipInput> = {},
): Promise<void> {
	const session = input.session_id ?? 'architect';
	const phase = 'phase' in input ? input.phase : PHASE;
	for (let index = 0; index < count; index++) {
		await show(directory, {
			trace_id: `${session}-${phase}-${index}`,
			phase: PHASE,
			phase_id: 1,
			exposure_kind: 'architect_directive',
			agent: 'x'.repeat(10_000),
			entries: [{ entry_id: `entry-${index}`, critical: true }],
			...input,
		});
	}
}

const next = (directory: string) =>
	commitDisplayedMembership(directory, {
		trace_id: 'next',
		session_id: 'other',
		entries: [{ entry_id: 'entry', critical: false }],
	});

/** Set the new-receipt limit to the present size of the journal. */
function fill(directory: string): void {
	_internals.exposureJournalBytes = journalSize(directory);
	_internals.newReceiptReserveBytes = 5_000;
	_internals.journalHighBytes = 1_000;
	_internals.journalLowBytes = 500;
}

async function answer(directory: string, count: number): Promise<void> {
	for (let index = 0; index < count; index++) {
		unwrap(
			await validateAndCommitTerminalBatch(directory, {
				trace_id: `architect-${PHASE}-${index}`,
				session_id: 'architect',
				items: [{ entry_id: `entry-${index}`, outcome: 'applied' }],
			}),
		);
	}
}

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

describe('a journal that gate rows fill (#4364)', () => {
	test('the advised step works through the real tools and lets a receipt in', async () => {
		const directory = phaseProject('receipt-4364-advice-');
		await gateRows(directory, 6);
		fill(directory);

		const text = refusal(await next(directory));
		expect(text).toContain(
			'Next step for session "architect", phase 1 (6 receipts, ',
		);
		expect(text).toContain(
			'answer its open critical directives and those of the current plan phase, run phase_complete for the phase',
		);
		expect(text).toContain('An answer alone frees no space');
		expect(text).toContain('a phase of the current plan');
		expect(text).toContain('no unfinished tasks');
		expect(text).not.toContain(REPAIR_FREES_SPACE);

		// The repair alone moves nothing and gives the same step.
		const alone = unwrap(await repair(directory));
		expect(alone.archived_receipts ?? 0).toBe(0);
		expect(alone.next_step).toContain('run phase_complete for the phase');
		expect((await next(directory)).ok).toBe(false);

		// Answers alone free nothing either.
		await answer(directory, 6);
		expect(unwrap(await repair(directory)).archived_receipts ?? 0).toBe(0);
		expect((await next(directory)).ok).toBe(false);

		expect(await completePhase(directory, 'architect')).toMatchObject({
			success: true,
		});
		const freed = unwrap(await repair(directory));
		expect(freed.archived_receipts).toBe(6);
		expect(freed.next_step).toBeUndefined();
		expect(unwrap(await next(directory)).memberships).toHaveLength(1);
	});

	test('history in the journal: the plain repair is still the advice', async () => {
		const directory = receiptProject('receipt-4364-history-');
		await gateRows(directory, 6, {
			entries: [{ entry_id: 'entry', critical: false }],
		});
		fill(directory);
		expect(refusal(await next(directory))).toContain(REPAIR_FREES_SPACE);
		expect(unwrap(await repair(directory)).archived_receipts).toBe(6);
		unwrap(await next(directory));
	});

	test('it names the largest phase first and lists what else is needed', async () => {
		const directory = receiptProject('receipt-4364-two-');
		await gateRows(directory, 2, { phase: 'Phase 1: A', phase_id: undefined });
		await gateRows(directory, 5, { phase: 'Phase 2: B', phase_id: 2 });
		fill(directory);
		const one = refusal(await next(directory));
		expect(one).toContain('Next step for session "architect", phase 2');
		expect(one).not.toContain('not enough');

		// With a much lower limit one phase is not enough.
		_internals.exposureJournalBytes -= 55_000;
		const both = refusal(await next(directory));
		expect(both).toContain('Next step for session "architect", phase 2');
		expect(both).toContain(
			'That phase alone is not enough. Do the same for: session "architect", phase 1 (2 receipts',
		);
	});

	test('the list of further phases is bounded', async () => {
		const directory = receiptProject('receipt-4364-many-');
		for (let phase = 1; phase <= 9; phase++) {
			await gateRows(directory, 1, {
				phase: `Phase ${phase}: X`,
				phase_id: phase,
			});
		}
		fill(directory);
		_internals.exposureJournalBytes = 20_000;
		expect(refusal(await next(directory))).toMatch(/; \d more\.$/);
	});

	test('the repair in the closing session names a step that a refusal cannot', async () => {
		const directory = receiptProject('receipt-4364-exact-');
		await gateRows(directory, 6, { exposure_kind: 'delegate_directive' });
		fill(directory);
		const text = refusal(await next(directory));
		expect(text).toContain(ASK_REPAIR);
		expect(text).not.toContain('No supported step');
		expect(unwrap(await repair(directory)).next_step).toContain(
			'Next step for session "architect", phase 1 (6 receipts, ',
		);
	});

	test('a session that closed a phase counts as an architect session', async () => {
		const directory = receiptProject('receipt-4364-closer-');
		const delegate = { exposure_kind: 'delegate_directive' as const };
		await gateRows(directory, 6, delegate);
		fill(directory);
		expect(refusal(await next(directory))).toContain(ASK_REPAIR);
		_internals.exposureJournalBytes = Number.MAX_SAFE_INTEGER;
		unwrap(await commitPhaseClosed(directory, 'Phase 9: Other', 'architect'));
		fill(directory);
		expect(refusal(await next(directory))).toContain('phase 1 (6 receipts');
	});
});

describe('gate rows without a supported step (#4364)', () => {
	const groups: Array<
		[string, Partial<CommitDisplayedMembershipInput>, boolean]
	> = [
		['no phase', { phase: undefined, phase_id: undefined }, true],
		[
			'a label without a number',
			{ phase: 'cleanup', phase_id: undefined },
			true,
		],
		[
			'a session that is not known as an architect',
			{ session_id: 'child', exposure_kind: 'delegate_directive' },
			false,
		],
	];
	for (const [name, input, certain] of groups) {
		test(`${name}: it says so and promises nothing`, async () => {
			const directory = receiptProject('receipt-4364-stuck-');
			await gateRows(directory, 6, input);
			fill(directory);
			const session = input.session_id ?? 'architect';
			const expected = `${NO_STEP}. The largest group belongs to session "${session}"`;
			const text = refusal(await next(directory));
			expect(text).toContain(certain ? expected : ASK_REPAIR);
			expect(text).not.toContain('Next step');
			const before = receiptFiles(directory);
			const repaired = unwrap(await repair(directory));
			expect(repaired.next_step).toContain(expected);
			expect(Object.keys(receiptFiles(directory))).toEqual(Object.keys(before));
		});
	}

	test('a smaller group with a step is chosen over a larger one without', async () => {
		const directory = receiptProject('receipt-4364-smaller-');
		await gateRows(directory, 5, {
			session_id: 'child',
			exposure_kind: 'delegate_directive',
		});
		await gateRows(directory, 3);
		fill(directory);
		expect(refusal(await next(directory))).toContain(
			'Next step for session "architect", phase 1 (3 receipts',
		);
	});
});

describe('the hard limit (#4364)', () => {
	test('a directive that has its answer needs no space for another', async () => {
		const directory = receiptProject('receipt-4364-answered-');
		await gateRows(directory, 6);
		await answer(directory, 6);
		fill(directory);
		unwrap(await repair(directory));
		_internals.exposureJournalBytes = journalSize(directory);
		// Room for the close, but not for six answers.
		_internals.maxJournalBytes = journalSize(directory) + 2_000;
		expect(refusal(await next(directory))).toContain(
			'Next step for session "architect", phase 1 (6 receipts, ',
		);
		unwrap(
			await commitPhaseClosed(directory, PHASE, 'architect', undefined, 1),
		);
	});

	test('the reader promises no recovery that the repair cannot give', async () => {
		const directory = receiptProject('receipt-4364-reader-');
		await gateRows(directory, 6);
		fill(directory);
		_internals.maxJournalBytes = journalSize(directory) - 1_000;
		const text = refusal(await next(directory));
		expect(text).toContain(`exceeds ${_internals.maxJournalBytes} bytes`);
		expect(text).toContain(`the architect must run ${REPAIR}`);
		expect(text).toContain('when those alone exceed the limit, it says so');
		expect(refusal(await repair(directory))).toContain(
			'critical receipts of open phases alone exceed',
		);
	});

	test('answers and closes have their own text and phase_complete repeats it', async () => {
		const directory = phaseProject('receipt-4364-hard-');
		await gateRows(directory, 4);
		await answer(directory, 4);
		fill(directory);
		// Reads need the limit itself, so the refused record is what is too much.
		_internals.maxJournalBytes = journalSize(directory);
		const files = receiptFiles(directory);

		const closed = await completePhase(directory, 'architect');

		expect(closed).toMatchObject({
			success: false,
			reason: 'PHASE_CLOSE_INTENT_POLICY_REJECTED',
			message: expect.stringContaining('receipt journal is full'),
			recovery: {
				kind: 'user_action',
				action: expect.stringContaining('The phase label is correct'),
			},
		});
		expect(JSON.stringify(closed)).not.toContain('Check the phase label');
		const [detail] = closed.errors as string[];
		expect(detail).toContain(
			'At this limit answers and phase closes are refused too',
		);
		expect(receiptFiles(directory)).toEqual(files);
	});

	test('gate rows at the hard limit leave no room for the close', async () => {
		const directory = receiptProject('receipt-4364-hard-gate-');
		await gateRows(directory, 6);
		fill(directory);
		// The repair leaves one checkpoint that no second repair can shrink.
		unwrap(await repair(directory));
		_internals.maxJournalBytes = journalSize(directory) + 100;
		const text = refusal(
			await commitPhaseClosed(directory, PHASE, 'architect', undefined, 1),
		);
		expect(text).toContain(
			'At this limit answers and phase closes are refused too',
		);
		expect(text).toContain(NO_STEP);
	});

	test('when only a repair makes room for the answers, it comes first', async () => {
		const directory = receiptProject('receipt-4364-room-');
		await gateRows(directory, 6);
		for (let index = 0; index < 12; index++) {
			await show(directory, {
				trace_id: `history-${index}`,
				agent: 'x'.repeat(10_000),
			});
		}
		fill(directory);
		_internals.maxJournalBytes = journalSize(directory) + 100;
		_internals.exposureJournalBytes = 60_000;
		expect(refusal(await next(directory))).toContain(
			`run ${REPAIR} to make room for the answers, then in that session answer`,
		);
	});
});

describe('the repair tool (#4364)', () => {
	test('it takes no phase or task that the recall cannot name', () => {
		const { phase, task_id } = repair_knowledge_receipt_ledger.args;
		for (const field of [phase, task_id]) {
			expect(field?.safeParse('x'.repeat(256)).success).toBe(true);
			expect(field?.safeParse('x'.repeat(257)).success).toBe(false);
		}
	});

	test('it repeats the next step and does not advise a retry', async () => {
		const directory = receiptProject('receipt-4364-tool-');
		await gateRows(directory, 6);
		await show(directory, { trace_id: 'history' });
		fill(directory);
		_internals.exposureJournalBytes = 40_000;
		const result = await executeRepairKnowledgeReceiptLedger(
			{
				phase: PHASE,
				session_id: 'architect',
				reason: 'the receipt journal is full',
			},
			directory,
		);
		expect(result).toMatchObject({
			success: true,
			status: 'recovered_oversized',
			archived_receipts: 1,
		});
		expect(result.message).toContain('Next step for session "architect"');
		expect(result.message).toContain('none lost. receipt journal is at');
		expect(result.message).not.toContain('retry it');
	});
});
