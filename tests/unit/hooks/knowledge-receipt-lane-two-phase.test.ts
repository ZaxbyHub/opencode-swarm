/**
 * Issue #4364: phase_complete(N) closes with the label of the next phase, because
 * the plan went on when the last task of phase N ended. A child session can have
 * rows from before and after that.
 */
import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { KnowledgeConfigSchema } from '../../../src/config/schema.js';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	createKnowledgeInjectorHook,
	drainKnowledgeInjectionWrites,
} from '../../../src/hooks/knowledge-injector.js';
import { savePlan, updateTaskStatus } from '../../../src/plan/manager.js';
import { resetSwarmState, swarmState } from '../../../src/state.js';
import {
	closePhase,
	journalRecords,
	liveTraces,
	PARENT,
	settle,
	showChild,
} from '../../helpers/receipt-lane-child-4364.js';
import {
	receiptFile,
	receiptProject,
	resetReceiptFixture,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	phaseProject,
} from '../../helpers/receipt-repair-4364.js';
import { writeLesson } from '../../helpers/receipt-repair-tools-4364.js';
import {
	writeGateEvidence,
	writeRetroBundle,
} from '../tools/_phase-complete-test-helpers.js';

const CHILD = 'lane-child';
let directory: string;

afterEach(async () => {
	await drainKnowledgeInjectionWrites(directory);
	closeAllProjectDbs();
	resetSwarmState();
	resetReceiptFixture();
});

/** A plan whose phase 1 is in progress and whose phase 2 waits. */
async function twoPhases(): Promise<void> {
	directory = phaseProject('receipt-4364-two-phase-');
	writeRetroBundle(directory, 2);
	writeGateEvidence(directory, 2);
	const file = receiptFile(directory, 'plan.json');
	const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
	const [first] = plan.phases;
	const phase = (id: number, name: string, status: string) => ({
		...first,
		id,
		name,
		status,
		tasks: [{ ...first.tasks[0], id: `${id}.1`, phase: id, status }],
	});
	plan.phases = [
		phase(1, 'First', 'in_progress'),
		phase(2, 'Second', 'pending'),
	];
	fs.rmSync(file);
	await savePlan(directory, plan);
	writeLesson(directory);
}

/** Show the critical lesson to the child, and return the label of its new row. */
async function step(): Promise<string> {
	swarmState.activeAgent.set(CHILD, 'coder');
	const hook = createKnowledgeInjectorHook(
		directory,
		KnowledgeConfigSchema.parse({}),
		{},
		undefined,
		async () => PARENT,
	);
	await hook(
		{},
		{
			messages: [
				{
					info: { role: 'user', agent: 'coder', sessionID: CHILD },
					parts: [{ type: 'text', text: 'Apply the receipt repair lesson' }],
				},
			],
		},
	);
	const row = journalRecords(directory).at(-1)?.payload as {
		memberships: Array<{ phase: string }>;
	};
	return row.memberships[0]?.phase as string;
}

test('each close releases the rows of its own phase, and nothing stays', async () => {
	await twoPhases();
	expect(await step()).toStartWith('Phase 1: First');
	await updateTaskStatus(directory, '1.1', 'completed');
	expect(await step()).toStartWith('Phase 2: Second');
	const [first, second] = (
		journalRecords(directory).flatMap(
			(record) =>
				(record.payload as { memberships?: Array<{ trace_id: string }> })
					.memberships ?? [],
		) as Array<{ trace_id: string }>
	).map((row) => row.trace_id);
	expect(first).not.toBe(second as string);

	expect(await completePhase(directory, PARENT, 1)).toMatchObject({
		success: true,
	});
	await settle(directory, 400);
	expect(await liveTraces(directory, CHILD)).toEqual([second as string]);

	await updateTaskStatus(directory, '2.1', 'completed');
	expect(await completePhase(directory, PARENT, 2)).toMatchObject({
		success: true,
	});
	await settle(directory, 8);
	expect(await liveTraces(directory, CHILD)).toEqual([]);
});

test('the close never uses a label that an open row of another phase has', async () => {
	directory = receiptProject('receipt-4364-labels-');
	const NEXT = 'Phase 2: Second [PENDING]';
	const row = (
		trace_id: string,
		phase: string,
		phase_id: number,
		task?: string,
	) =>
		showChild(directory, CHILD, PARENT, {
			trace_id,
			phase,
			phase_id,
			task_id: task,
		});
	// Task A: the label of the row to close is taken, the one of the call is free.
	await row('a-1', 'Phase 1: First', 1, 'A');
	await row('a-2', 'Phase 1: First', 2, 'A');
	// Task B: both labels are taken, so the close waits.
	await row('b-1', NEXT, 1, 'B');
	await row('b-2', NEXT, 2, 'B');

	await closePhase(directory, PARENT, NEXT, 1);
	await settle(directory, 400);

	expect(await liveTraces(directory, CHILD)).toEqual(['a-2', 'b-1', 'b-2']);
});
