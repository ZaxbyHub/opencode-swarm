/**
 * Issue #4364: the reviewer prompt reads the directives of all sessions of a
 * phase. A repair that one session never finished must not empty that list for
 * the others when the phase has another label now.
 */
import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { parseDirectivesToVerifyBlock } from '../../../src/agents/reviewer-directive-compliance.js';
import { KnowledgeConfigSchema } from '../../../src/config/schema.js';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import { injectDelegateDirectivesBefore } from '../../../src/hooks/delegate-directive-injection.js';
import { drainKnowledgeInjectionWrites } from '../../../src/hooks/knowledge-injector.js';
import {
	receiptFile,
	resetReceiptFixture,
	show,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	corruptLine,
	DONE,
	finishTask,
	PHASE,
	phaseProject,
	startPlan,
} from '../../helpers/receipt-repair-4364.js';
import {
	LESSON,
	runRepair,
	writeLesson,
} from '../../helpers/receipt-repair-tools-4364.js';

let directory: string;

afterEach(async () => {
	await drainKnowledgeInjectionWrites(directory);
	closeAllProjectDbs();
	resetReceiptFixture();
});

/** Session `architect` repairs phase 1 and ends before the recall. */
async function abandonedRepair(directory: string): Promise<void> {
	await show(directory, { trace_id: 'old', phase: PHASE, phase_id: 1 });
	corruptLine(directory, 2);
	expect(await runRepair(directory)).toMatchObject({
		status: 'repaired_authority',
		phase: PHASE,
	});
}

/** The directives to verify in the prompt of a reviewer of `session-2`. */
async function reviewerList(directory: string): Promise<string[]> {
	const args = {
		subagent_type: 'reviewer',
		prompt: 'TASK: review the change\nFILE: src/a.ts',
	};
	await injectDelegateDirectivesBefore(
		directory,
		{ tool: 'Task', agent: 'architect', sessionID: 'session-2', args },
		KnowledgeConfigSchema.parse({}),
	);
	return parseDirectivesToVerifyBlock(args.prompt).map(
		({ entry_id }) => entry_id,
	);
}

const showCritical = (directory: string, phase: string) =>
	show(directory, {
		trace_id: 'critical',
		session_id: 'session-2',
		phase,
		phase_id: 1,
		exposure_kind: 'architect_directive',
		entries: [{ entry_id: LESSON, critical: true }],
	});

test('a later plan with the same phase number keeps the reviewer list', async () => {
	directory = phaseProject('receipt-4364-reviewer-');
	await abandonedRepair(directory);
	const file = receiptFile(directory, 'plan.json');
	const plan = fs.readFileSync(file, 'utf8');
	fs.writeFileSync(file, plan.replace('"Receipts"', '"Billing"'));
	await startPlan(directory);
	writeLesson(directory);
	await showCritical(directory, 'Phase 1: Billing [IN PROGRESS]');

	expect(await reviewerList(directory)).toEqual([LESSON]);
});

test('the reviewer list stays when the last task ends, and the gate stays shut', async () => {
	directory = phaseProject('receipt-4364-reviewer-');
	await startPlan(directory);
	await abandonedRepair(directory);
	writeLesson(directory);
	await showCritical(directory, PHASE);
	expect(await finishTask(directory)).toBe(DONE);

	expect(await reviewerList(directory)).toEqual([LESSON]);
	expect(await completePhase(directory, 'architect')).toMatchObject({
		success: false,
		reason: 'DIRECTIVE_GATE_FAILED_CLOSED',
	});
});
