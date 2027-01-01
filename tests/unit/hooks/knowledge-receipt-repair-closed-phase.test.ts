/**
 * Issue #4364: the recall that ends a repair, for a phase that the session
 * closed in whole or for some tasks. Its directives need an answer, the phase
 * stays closed for other rows, and no text names a step that moves nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import { DEFAULT_KNOWLEDGE_APPLICATION_CONFIG } from '../../../src/hooks/knowledge-application.js';
import {
	knowledgeApplicationGateBefore,
	knowledgeApplicationTransformScan,
} from '../../../src/hooks/knowledge-application-gate.js';
import {
	_internals,
	commitDisplayedMembership,
	commitEmptyRetrieval,
	queryLiveMemberships,
	recordPhaseCloseIntent,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import {
	closePhase,
	journalRecords,
	PARENT,
	settle,
	showChild,
} from '../../helpers/receipt-lane-child-4364.js';
import {
	JOURNAL,
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	corruptLine,
	PHASE,
	phaseProject,
	readJournal,
	refusal,
	repair,
	writePlan,
} from '../../helpers/receipt-repair-4364.js';
import {
	fileAnswer,
	LESSON,
	RECALL,
	recall,
	runRepair,
	writeLesson,
} from '../../helpers/receipt-repair-tools-4364.js';
import {
	writeGateEvidence,
	writeRetroBundle,
} from '../tools/_phase-complete-test-helpers.js';

const NO_STEP = 'No supported step can free enough space';
let cleanupEnv: () => void;

beforeEach(() => {
	cleanupEnv = createIsolatedTestEnv().cleanup;
});

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
	cleanupEnv();
});

const critical = (
	trace_id: string,
	phase: number,
	task_id?: string,
	agent?: string,
) => ({
	trace_id,
	session_id: 'architect',
	phase: phase === 1 ? PHASE : `Phase ${phase}: Receipts [IN PROGRESS]`,
	phase_id: phase,
	task_id,
	agent,
	exposure_kind: 'architect_directive' as const,
	entries: [{ entry_id: trace_id, critical: true }],
});

const next = (directory: string) =>
	commitDisplayedMembership(directory, {
		trace_id: 'next',
		session_id: 'other',
		entries: [{ entry_id: 'entry', critical: false }],
	});

/** Open critical rows of the architect for the lesson of the recall. */
const openRecallRows = async (directory: string): Promise<unknown[]> =>
	unwrap(
		await queryLiveMemberships(directory, {
			session_id: 'architect',
			include_phase_closed: false,
		}),
	).memberships.filter((row) => row.critical && row.entry_id === LESSON);

interface State {
	name: string;
	/** Scopes of phase 1 that the first plan closes. */
	closed: Array<string | undefined>;
	/** Record an intent for task 1.2, as a stopped phase_complete does. */
	intent?: boolean;
	/** The damaged line holds an open critical directive for task 1.2. */
	dropped: boolean;
	repairTask?: string;
	recallTask?: string;
	/** The phase whose open rows fill the journal. */
	full: number;
}

const states: State[] = [
	{
		name: 'task 1.1 closed, 1.2 open, recall for 1.1',
		closed: ['1.1'],
		dropped: true,
		recallTask: '1.1',
		full: 1,
	},
	{
		name: 'task 1.1 closed, 1.2 open, repair and recall for 1.1',
		closed: ['1.1'],
		dropped: true,
		repairTask: '1.1',
		recallTask: '1.1',
		full: 1,
	},
	{
		name: 'task 1.1 closed, 1.2 open, recall without a task',
		closed: ['1.1'],
		dropped: true,
		full: 1,
	},
	{
		name: 'only tasks closed and nothing open, recall for 1.1',
		closed: ['1.1', '1.2'],
		dropped: false,
		recallTask: '1.1',
		full: 2,
	},
	{
		name: 'whole phase closed, recall without a task',
		closed: [undefined, '1.1'],
		dropped: false,
		full: 2,
	},
	{
		name: 'whole phase closed, recall for 1.1',
		closed: [undefined, '1.1'],
		dropped: false,
		recallTask: '1.1',
		full: 2,
	},
	{
		name: 'whole phase closed, a later row of 1.2 dropped',
		closed: [undefined],
		intent: true,
		dropped: true,
		full: 2,
	},
];

describe('the recall of a repaired phase that was closed (#4364)', () => {
	for (const state of states) {
		test(`${state.name}: the advised steps work, and only with an answer`, async () => {
			const { full, recallTask } = state;
			const whole = state.closed.includes(undefined);
			const directory = phaseProject('receipt-4364-closed-');
			writeRetroBundle(directory, 2);
			writeGateEvidence(directory, 2);
			for (const task of state.closed) {
				const row = critical(`first-${task}`, 1, task);
				await show(directory, row);
				await fileAnswer(directory, row.trace_id, row.trace_id);
			}
			expect(await completePhase(directory, 'architect')).toMatchObject({
				success: true,
			});

			writePlan(directory, 'Next plan');
			if (state.intent) {
				unwrap(
					await commitEmptyRetrieval(directory, {
						trace_id: 'none',
						session_id: 'architect',
						phase: PHASE,
						task_id: '1.2',
					}),
				);
				unwrap(
					await recordPhaseCloseIntent(
						directory,
						PHASE,
						'architect',
						undefined,
						1,
					),
				);
			}
			for (let index = 0; index < 6; index++) {
				await show(
					directory,
					critical(
						`own-${index}`,
						full,
						full === 1 ? '1.2' : '2.1',
						'x'.repeat(10_000),
					),
				);
			}
			if (state.dropped) {
				await show(directory, critical('dropped', 1, '1.2'));
				const lines = readJournal(directory).toString('utf8').split('\n');
				corruptLine(
					directory,
					lines.findIndex((line) => line.includes('dropped')) + 1,
				);
			} else {
				fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
			}
			_internals.exposureJournalBytes = 40_000;
			_internals.newReceiptReserveBytes = 5_000;
			_internals.journalHighBytes = 1_000;
			_internals.journalLowBytes = 500;
			writeLesson(directory);

			const { next_step: step } = (await runRepair(
				directory,
				state.repairTask,
			)) as { next_step: string };
			expect(step).toContain(`phase ${full} (6 receipts`);
			const proof = JSON.parse(RECALL.exec(step)?.[1] as string);
			expect(proof.task_id).toBe(state.repairTask);
			const recalled = await recall(directory, {
				...proof,
				task_id: recallTask,
			});
			expect(recalled.error).toBeUndefined();
			expect(recalled.total).toBe(1);
			const trace = recalled.trace_id as string;
			expect(await openRecallRows(directory)).toHaveLength(1);
			for (let index = 0; index < 6; index++) {
				expect(
					await fileAnswer(directory, `own-${index}`, `own-${index}`),
				).toMatchObject({ recorded: true });
			}

			// Nothing but the directive of the recall is open in phase 1 now.
			const blocked = await completePhase(directory, 'architect');
			expect(blocked.success).toBe(false);
			expect(blocked.message).toContain(`- ${trace}/${LESSON}: no terminal`);
			expect(blocked.message).not.toContain('own-');

			// The recall result says how to answer, and that answer is accepted.
			if (recallTask) {
				expect(recalled.receipt_note).toContain('Do not give task_id');
				expect(
					await fileAnswer(directory, trace, LESSON, recallTask),
				).toMatchObject({ recorded: false, reason: 'wrong_task' });
			} else {
				expect(recalled).not.toHaveProperty('receipt_note');
			}
			expect(await fileAnswer(directory, trace, LESSON)).toMatchObject({
				recorded: true,
			});

			writePlan(directory, 'Next plan', full);
			expect(await completePhase(directory, 'architect', full)).toMatchObject({
				success: true,
			});
			const freed = await runRepair(directory);
			expect(freed).toMatchObject({ success: true });
			expect(freed).not.toHaveProperty('next_step');
			unwrap(await next(directory));

			// The answered row does not block a later close of its phase. Only a
			// whole phase that was closed before keeps it.
			writePlan(directory, 'Last plan');
			expect(await completePhase(directory, 'architect')).toMatchObject({
				success: true,
			});
			expect(await openRecallRows(directory)).toHaveLength(whole ? 1 : 0);
			expect(
				refusal(
					await commitDisplayedMembership(directory, critical('new', 1, '1.1')),
				),
			).toContain('closed lifecycle');
		});
	}
});

test('a repair of closed phase 1 while the plan is at phase 2, in enforce mode (#4364)', async () => {
	const directory = phaseProject('receipt-4364-at-phase-2-');
	writeRetroBundle(directory, 2);
	writeGateEvidence(directory, 2);
	expect(await completePhase(directory, 'architect')).toMatchObject({
		success: true,
	});
	writePlan(directory, 'Receipt plan', 2);
	for (let index = 0; index < 3; index++) {
		await show(
			directory,
			critical(`own-${index}`, 2, '2.1', 'x'.repeat(20_000)),
		);
	}
	fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
	_internals.exposureJournalBytes = 40_000;
	_internals.newReceiptReserveBytes = 5_000;
	_internals.journalHighBytes = 1_000;
	_internals.journalLowBytes = 500;
	writeLesson(directory);
	const gate = () =>
		knowledgeApplicationGateBefore(
			directory,
			{ tool: 'phase_complete', agent: 'architect', sessionID: 'architect' },
			{ ...DEFAULT_KNOWLEDGE_APPLICATION_CONFIG, mode: 'enforce' },
		);

	const { next_step: step } = (await runRepair(directory)) as {
		next_step: string;
	};
	expect(step).toContain('phase 2 (3 receipts');
	const recalled = await recall(
		directory,
		JSON.parse(RECALL.exec(step)?.[1] as string),
	);
	expect(recalled).toMatchObject({ total: 1 });
	const [row] = await openRecallRows(directory);
	expect(row).toMatchObject({ phase: PHASE, phase_id: undefined });
	await expect(gate()).rejects.toThrow('own-0:own-0');
	const text = [0, 1, 2]
		.map((index) => `KNOWLEDGE_APPLIED:own-${index}:own-${index}`)
		.join('\n');
	await knowledgeApplicationTransformScan(
		directory,
		{
			messages: [
				{
					info: { role: 'assistant', agent: 'architect' },
					parts: [{ type: 'text', text }],
				},
			],
		},
		'architect',
	);
	await gate();
	// The directive of the recall is of phase 1, so it blocks that phase only.
	writePlan(directory, 'Receipt plan');
	const trace = recalled.trace_id as string;
	expect((await completePhase(directory, 'architect')).message).toContain(
		`- ${trace}/${LESSON}: no terminal`,
	);
	writePlan(directory, 'Receipt plan', 2);
	expect(await completePhase(directory, 'architect', 2)).toMatchObject({
		success: true,
	});
	const freed = await runRepair(directory);
	expect(freed).toMatchObject({ success: true });
	expect(freed).not.toHaveProperty('next_step');
	unwrap(await next(directory));
	expect(await fileAnswer(directory, trace, LESSON)).toMatchObject({
		recorded: true,
	});
	writePlan(directory, 'Receipt plan');
	expect(await completePhase(directory, 'architect')).toMatchObject({
		success: true,
	});
});

describe('a journal that answered rows of a closed phase fill (#4364)', () => {
	/** Close phase 1, then end a repair of it with one row of 30 KB. */
	async function withClosedRow(
		closeInArchive: boolean,
		closedLabel = PHASE,
	): Promise<string> {
		const directory = receiptProject('receipt-4364-closed-rows-');
		await closePhase(directory, 'architect', closedLabel, 1);
		if (closeInArchive) {
			_internals.maxLiveClosedLifecycles = 0;
			await settle(directory, 8);
			expect(journalRecords(directory)[0]?.payload).toMatchObject({
				phase_lifecycle: [],
			});
		}
		fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
		const { repair_id } = unwrap(await repair(directory));
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'recall',
				session_id: 'architect',
				phase: PHASE,
				agent: 'x'.repeat(30_000),
				exposure_kind: 'manual_recall',
				repair_re_evaluation: {
					repair_id: repair_id as string,
					scope_complete: true,
				},
				entries: [{ entry_id: 'entry', critical: true }],
			}),
		);
		expect(await fileAnswer(directory, 'recall', 'entry')).toMatchObject({
			recorded: true,
		});
		_internals.newReceiptReserveBytes = 5_000;
		_internals.journalHighBytes = 1_000;
		_internals.journalLowBytes = 500;
		return directory;
	}

	for (const [name, closeInArchive, label] of [
		['is in the journal', false, PHASE],
		['is in an archive file', true, PHASE],
		['used another label', false, 'Phase 1: Earlier'],
	] as const) {
		test(`it names no step for them, the close ${name}`, async () => {
			const directory = await withClosedRow(closeInArchive, label);
			_internals.exposureJournalBytes = 20_000;
			// A second close moves nothing, so it must not be advised.
			await closePhase(directory);
			const before = unwrap(await repair(directory)).next_step;
			expect(before).toContain(NO_STEP);
			expect(before).not.toContain('Next step');
			const text = refusal(await next(directory));
			expect(text).toContain(NO_STEP);
			expect(text).not.toContain('The architect must run');
		});
	}

	test('a close by the parent does not hide the step of a later architect', async () => {
		const directory = receiptProject('receipt-4364-closed-by-parent-');
		await showChild(directory, 'child', PARENT);
		await closePhase(directory);
		await showChild(directory, 'child', undefined, {
			trace_id: 'as-architect',
			exposure_kind: 'architect_directive',
			agent: 'x'.repeat(30_000),
		});
		_internals.exposureJournalBytes = 20_000;
		_internals.newReceiptReserveBytes = 5_000;
		_internals.journalHighBytes = 1_000;
		_internals.journalLowBytes = 500;
		expect(
			unwrap(await repair(directory, { session_id: 'child' })).next_step,
		).toContain('Next step for session "child", phase 1 (1 receipts');
		await fileAnswer(
			directory,
			'as-architect',
			'child-entry',
			undefined,
			'child',
		);
		await closePhase(directory, 'child');
		unwrap(await repair(directory, { session_id: 'child' }));
		unwrap(await next(directory));
	});

	test('open rows of another phase are counted without them', async () => {
		const directory = await withClosedRow(false);
		for (let index = 0; index < 3; index++) {
			await show(
				directory,
				critical(`own-${index}`, 2, '2.1', 'x'.repeat(5_000)),
			);
		}
		_internals.exposureJournalBytes = 45_000;
		const step = unwrap(await repair(directory)).next_step;
		expect(step).toContain('phase 2 (3 receipts');
		expect(step).not.toContain('phase 1 (');
		// Without the rows of phase 1 no close is enough at a lower limit.
		_internals.exposureJournalBytes = 20_000;
		expect(unwrap(await repair(directory)).next_step).toContain(NO_STEP);
	});
});
