/**
 * Issue #4364: a repaired journal that stays above the new-receipt limit can
 * still be emptied. The recall that ends the repair may use the space that is
 * kept for answers and closes, and nothing else may.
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
	commitPhaseClosed,
	queryLiveMemberships,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { swarmState } from '../../../src/state.js';
import { knowledge_recall } from '../../../src/tools/knowledge-recall.js';
import { knowledge_receipt } from '../../../src/tools/knowledge-receipt.js';
import { executePhaseComplete } from '../../../src/tools/phase-complete.js';
import { executeRepairKnowledgeReceiptLedger } from '../../../src/tools/repair-knowledge-receipt-ledger.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import {
	JOURNAL,
	receiptFile,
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

const LESSON = 'a1b2c3d4-e2e5-4184-9abc-def012345678';
const RECALL =
	/run knowledge_recall with a comprehensive query and repair_re_evaluation (\{.*?\})/;
let cleanupEnv: () => void;

beforeEach(() => {
	cleanupEnv = createIsolatedTestEnv().cleanup;
	swarmState.knowledgeAckDedup.clear();
	swarmState.gateDenialCounts.clear();
});

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
	cleanupEnv();
});

const context = (directory: string) =>
	({ directory, sessionID: 'architect', agent: 'architect' }) as never;

const recall = async (
	directory: string,
	repair_re_evaluation?: unknown,
): Promise<Record<string, unknown>> =>
	JSON.parse(
		String(
			await knowledge_recall.execute(
				{ query: 'receipt repair lesson', repair_re_evaluation },
				context(directory),
			),
		),
	);

const answer = async (
	directory: string,
	trace_id: string,
	id: string,
): Promise<void> => {
	const result = JSON.parse(
		String(
			await knowledge_receipt.execute(
				{ trace_id, applied: [{ id, how: 'followed in this phase' }] },
				context(directory),
			),
		),
	);
	expect(result).toMatchObject({ recorded: true });
};

const runRepair = (directory: string, task_id?: string, phase = PHASE) =>
	executeRepairKnowledgeReceiptLedger(
		{
			phase,
			session_id: 'architect',
			task_id,
			reason: 'the receipt journal is corrupt',
		},
		directory,
	);

const next = (directory: string, trace_id = 'next') =>
	commitDisplayedMembership(directory, {
		trace_id,
		session_id: 'other',
		entries: [{ entry_id: 'entry', critical: false }],
	});

/** Six open critical rows of 10 KB, a torn tail and a limit of 40,000 bytes. */
async function corruptAndFull(
	prefix: string,
	task?: string,
	closedPhase?: string,
): Promise<string> {
	const directory = phaseProject(prefix);
	if (closedPhase) {
		unwrap(await commitPhaseClosed(directory, closedPhase, 'architect'));
	}
	for (let index = 0; index < 6; index++) {
		await show(directory, {
			trace_id: `own-${index}`,
			phase: PHASE,
			phase_id: 1,
			task_id: task,
			exposure_kind: 'architect_directive',
			agent: 'x'.repeat(10_000),
			entries: [{ entry_id: `entry-${index}`, critical: true }],
		});
	}
	fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
	_internals.exposureJournalBytes = 40_000;
	_internals.newReceiptReserveBytes = 5_000;
	_internals.journalHighBytes = 1_000;
	_internals.journalLowBytes = 500;
	return directory;
}

function writeLesson(directory: string): void {
	fs.writeFileSync(
		receiptFile(directory, 'knowledge.jsonl'),
		`${JSON.stringify({
			id: LESSON,
			tier: 'swarm',
			lesson: 'receipt repair lesson',
			category: 'process',
			tags: [],
			scope: 'global',
			confidence: 0.9,
			status: 'established',
			confirmed_by: [],
			retrieval_outcomes: {
				applied_count: 0,
				succeeded_after_count: 0,
				failed_after_count: 0,
			},
			schema_version: 2,
			created_at: '2026-01-01T00:00:00.000Z',
			updated_at: '2026-01-01T00:00:00.000Z',
			directive_priority: 'critical',
		})}\n`,
	);
}

describe('a repaired journal above the new-receipt limit (#4364)', () => {
	for (const results of [1, 0]) {
		test(`the advised steps work through the real tools, recall with ${results} results`, async () => {
			const directory = await corruptAndFull('receipt-4364-dead-end-');
			if (results > 0) writeLesson(directory);

			const repaired = await runRepair(directory);
			expect(repaired).toMatchObject({
				success: true,
				status: 'repaired_authority',
			});
			const step = (repaired as { next_step: string }).next_step;
			expect(step).toContain('in that session run knowledge_recall');
			expect(step.indexOf('knowledge_recall')).toBeLessThan(
				step.indexOf('answer its open critical directives'),
			);
			const proof = JSON.parse(RECALL.exec(step)?.[1] as string);
			expect(proof).toEqual({
				repair_id: (repaired as { repair_id: string }).repair_id,
				phase: PHASE,
				scope_complete: true,
			});
			// The refusal of another receipt names the same first step.
			expect(refusal(await next(directory))).toContain(proof.repair_id);
			expect(await completePhase(directory, 'architect')).toMatchObject({
				success: false,
			});

			const before = receiptFiles(directory);
			expect(await recall(directory)).toMatchObject({
				unverifiable: true,
				code: 'receipt_policy_rejected',
			});
			expect(receiptFiles(directory)).toEqual(before);

			const recalled = await recall(directory, proof);
			expect(recalled).toMatchObject({ total: results });
			expect(recalled.error).toBeUndefined();
			// The space above the limit is open once for each repair.
			expect(await recall(directory, proof)).toMatchObject({
				code: 'receipt_policy_rejected',
			});

			for (let index = 0; index < 6; index++) {
				await answer(directory, `own-${index}`, `entry-${index}`);
			}
			if (results > 0) {
				// The recall itself showed a critical directive.
				expect(await completePhase(directory, 'architect')).toMatchObject({
					success: false,
				});
				await answer(directory, recalled.trace_id as string, LESSON);
			}
			expect(await completePhase(directory, 'architect')).toMatchObject({
				success: true,
			});
			const freed = await runRepair(directory);
			expect(freed).toMatchObject({ success: true });
			expect(freed).not.toHaveProperty('next_step');
			unwrap(await next(directory));
		});
	}

	for (const closed of [false, true]) {
		test(`in enforce mode a repair of another ${closed ? 'closed ' : ''}phase needs its recall first too`, async () => {
			const later = 'Phase 3: Later';
			const directory = await corruptAndFull(
				'receipt-4364-enforce-',
				undefined,
				closed ? later : undefined,
			);
			writeLesson(directory);
			const gate = () =>
				knowledgeApplicationGateBefore(
					directory,
					{
						tool: 'phase_complete',
						agent: 'architect',
						sessionID: 'architect',
					},
					{ ...DEFAULT_KNOWLEDGE_APPLICATION_CONFIG, mode: 'enforce' },
				);
			const { next_step: step } = (await runRepair(
				directory,
				undefined,
				later,
			)) as { next_step: string };
			expect(step).toContain('phase 1 (6 receipts');
			const proof = JSON.parse(RECALL.exec(step)?.[1] as string);
			expect(proof.phase).toBe(later);

			await expect(gate()).rejects.toThrow('receipt_policy_rejected');
			const recalled = await recall(directory, proof);
			expect(recalled).toMatchObject({ total: 1 });
			expect(recalled.error).toBeUndefined();
			const open = unwrap(
				await queryLiveMemberships(directory, {
					session_id: 'architect',
					phase: later,
					include_phase_closed: false,
				}),
			);
			// A closed phase stays closed: the row of the recall blocks nothing there.
			expect(open.memberships).toHaveLength(closed ? 0 : 1);
			if (closed) {
				expect(
					refusal(
						await commitDisplayedMembership(directory, {
							trace_id: 'not-the-recall',
							session_id: 'architect',
							phase: later,
							entries: [{ entry_id: 'entry', critical: true }],
						}),
					),
				).toContain('closed lifecycle');
			}
			await answer(directory, recalled.trace_id as string, LESSON);
			await expect(gate()).rejects.toThrow('own-0:entry-0');
			const text = Array.from(
				{ length: 6 },
				(_, index) => `KNOWLEDGE_APPLIED:own-${index}:entry-${index}`,
			).join('\n');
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
			expect(await completePhase(directory, 'architect')).toMatchObject({
				success: true,
			});
			const freed = await runRepair(directory);
			expect(freed).toMatchObject({ success: true });
			expect(freed).not.toHaveProperty('next_step');
			unwrap(await next(directory));
		});
	}

	test('a phase that is not in the plan has no supported step, and the text says so', async () => {
		const directory = phaseProject('receipt-4364-no-such-phase-');
		await show(directory, {
			trace_id: 'phase-7',
			phase: 'Phase 7: Gone',
			exposure_kind: 'architect_directive',
			agent: 'x'.repeat(40_000),
			entries: [{ entry_id: 'entry', critical: true }],
		});
		_internals.exposureJournalBytes = 30_000;
		_internals.newReceiptReserveBytes = 5_000;
		_internals.journalHighBytes = 1_000;
		_internals.journalLowBytes = 500;
		await answer(directory, 'phase-7', 'entry');
		const step = ((await runRepair(directory)) as { next_step: string })
			.next_step;
		expect(step).toContain('phase 7 (1 receipts');
		const tried = JSON.parse(
			await executePhaseComplete(
				{ phase: 7, sessionID: 'architect', callerAgent: 'architect' },
				directory,
				directory,
			),
		);
		expect(JSON.stringify(tried)).toContain('Phase 7 not found in plan.json');
		expect(await runRepair(directory)).toMatchObject({ next_step: step });
		expect(step).toContain(
			'If the phase is not in the current plan, no supported step exists, and repeating the repair does not help.',
		);
	});

	for (const again of ['a readable journal', 'a second corrupt line']) {
		test(`a later repair without the task, on ${again}, still names a recall that works`, async () => {
			const directory = await corruptAndFull('receipt-4364-task-', '1.1');
			const first = await runRepair(directory, '1.1');
			if (again !== 'a readable journal') {
				fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
			}
			const later = await runRepair(directory);
			expect(later).toMatchObject({
				success: true,
				repair_id: (first as { repair_id: string }).repair_id,
			});
			const [main] = (later.message as string).split('receipt journal is at');
			const proof = JSON.parse(
				/repair_re_evaluation (\{.*?\})/.exec(main as string)?.[1] as string,
			);
			expect(proof.task_id).toBe('1.1');
			expect(await recall(directory, proof)).toMatchObject({ total: 0 });
			expect(await runRepair(directory)).toMatchObject({
				pending_re_evaluation: false,
			});
		});
	}

	test('only the exact proof opens the space above the limit', async () => {
		const directory = await corruptAndFull('receipt-4364-proof-', '1.1');
		const { repair_id } = unwrap(await repair(directory, { task_id: '1.1' }));
		const before = receiptFiles(directory);
		const exact = {
			trace_id: 'recall',
			session_id: 'architect',
			phase: PHASE,
			task_id: '1.1',
			repair_re_evaluation: {
				repair_id: repair_id as string,
				scope_complete: true,
			},
		};
		const wrong = [
			{ repair_re_evaluation: undefined },
			{
				repair_re_evaluation: {
					repair_id: '00000000-0000-4000-8000-000000000000',
					scope_complete: true,
				},
			},
			{
				repair_re_evaluation: {
					repair_id: repair_id as string,
					scope_complete: false,
				},
			},
			{ task_id: undefined },
			{ task_id: '1.2' },
			{ phase: undefined },
			{ phase: 'Phase 1' },
			{ session_id: 'other' },
		];
		for (const change of wrong) {
			const input = { ...exact, ...change };
			expect(refusal(await commitEmptyRetrieval(directory, input))).toContain(
				'size limit (40000 bytes)',
			);
			expect(
				refusal(
					await commitDisplayedMembership(directory, {
						...input,
						entries: [{ entry_id: 'entry', critical: true }],
					}),
				),
			).toContain('size limit (40000 bytes)');
		}
		expect(receiptFiles(directory)).toEqual(before);
		unwrap(await commitEmptyRetrieval(directory, exact));
	});

	test('at the hard limit the recall is written in full or not at all', async () => {
		const directory = await corruptAndFull('receipt-4364-recall-hard-');
		const { repair_id } = unwrap(await repair(directory));
		const before = receiptFiles(directory);
		const size = journalSize(directory);
		const input = {
			session_id: 'architect',
			phase: PHASE,
			repair_re_evaluation: {
				repair_id: repair_id as string,
				scope_complete: true,
			},
		};
		// Every size of the room, from nothing up to all but the last record.
		for (let room = 0; room <= 1_000; room += 100) {
			_internals.maxJournalBytes = size + room;
			for (const refused of [
				await commitEmptyRetrieval(directory, {
					...input,
					trace_id: `empty-${room}`,
				}),
				await commitDisplayedMembership(directory, {
					...input,
					trace_id: `shown-${room}`,
					entries: [{ entry_id: 'entry', critical: false }],
				}),
			]) {
				const text = refusal(refused);
				expect(text).toContain(`size limit (${size + room} bytes)`);
				expect(text).toContain('At this limit answers and phase closes');
				// A recall cannot fit, so it is not advised.
				expect(text).toContain('No supported step');
			}
			expect(receiptFiles(directory)).toEqual(before);
		}
		expect(unwrap(await repair(directory))).toMatchObject({
			status: 'pending_re_evaluation',
			repair_id,
			next_step: expect.stringContaining('No supported step'),
		});
		_internals.maxJournalBytes = size + 100_000;
		unwrap(
			await commitEmptyRetrieval(directory, { ...input, trace_id: 'fits' }),
		);
	});
});
