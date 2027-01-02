/** The steps that a repair advises, through the real tools (#4364). */
import * as fs from 'node:fs';
import { knowledge_recall } from '../../src/tools/knowledge-recall.js';
import { knowledge_receipt } from '../../src/tools/knowledge-receipt.js';
import { executeRepairKnowledgeReceiptLedger } from '../../src/tools/repair-knowledge-receipt-ledger.js';
import { receiptFile } from './receipt-ledger-4328.js';
import { PHASE } from './receipt-repair-4364.js';

export const LESSON = 'a1b2c3d4-e2e5-4184-9abc-def012345678';
export const RECALL =
	/run knowledge_recall with a comprehensive query and repair_re_evaluation (\{.*?\})/;

const context = (directory: string, sessionID = 'architect') =>
	({ directory, sessionID, agent: 'architect' }) as never;

export const recall = async (
	directory: string,
	repair_re_evaluation?: unknown,
	session?: string,
): Promise<Record<string, unknown>> =>
	JSON.parse(
		String(
			await knowledge_recall.execute(
				{ query: 'receipt repair lesson', repair_re_evaluation },
				context(directory, session),
			),
		),
	);

/** File the answer `applied` for one receipt. */
export const fileAnswer = async (
	directory: string,
	trace_id: string,
	id: string,
	task_id?: string,
	session?: string,
): Promise<Record<string, unknown>> =>
	JSON.parse(
		String(
			await knowledge_receipt.execute(
				{ trace_id, task_id, applied: [{ id, how: 'followed in this phase' }] },
				context(directory, session),
			),
		),
	);

export const runRepair = (
	directory: string,
	task_id?: string,
	phase = PHASE,
	session_id = 'architect',
) =>
	executeRepairKnowledgeReceiptLedger(
		{
			phase,
			session_id,
			task_id,
			reason: 'the receipt journal is corrupt',
		},
		directory,
	);

/** Store the one critical lesson that `recall` finds. */
export function writeLesson(directory: string): void {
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
