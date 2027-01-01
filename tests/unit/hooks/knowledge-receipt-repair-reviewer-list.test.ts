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
import { DEFAULT_KNOWLEDGE_APPLICATION_CONFIG } from '../../../src/hooks/knowledge-application.js';
import { knowledgeApplicationGateBefore } from '../../../src/hooks/knowledge-application-gate.js';
import { drainKnowledgeInjectionWrites } from '../../../src/hooks/knowledge-injector.js';
import { queryLiveMemberships } from '../../../src/hooks/knowledge-receipt-ledger.js';
import { readPhaseDirectivesToVerify } from '../../../src/hooks/phase-directives.js';
import {
	receiptFile,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	corruptLine,
	DONE,
	finishTask,
	PHASE,
	phaseProject,
	repair,
	startPlan,
} from '../../helpers/receipt-repair-4364.js';
import {
	fileAnswer,
	LESSON,
	RECALL,
	recall,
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

for (const { name, label, filed } of [
	{ name: 'its stored label', label: PHASE, filed: PHASE },
	{
		name: 'the phase number when the label is too long',
		label: `Phase 1: ${'x'.repeat(300)}`,
		filed: 'Phase 1',
	},
]) {
	test(`the receipts of a recall with ${name} reach the gates of the phase`, async () => {
		directory = phaseProject('receipt-4364-filed-');
		await show(directory, { trace_id: 'old', phase: PHASE, phase_id: 1 });
		corruptLine(directory, 2);
		writeLesson(directory);
		unwrap(await repair(directory, { phase: label }));
		const { message } = (await runRepair(directory, undefined, label)) as {
			message: string;
		};
		const proof = JSON.parse(RECALL.exec(message)?.[1] as string);
		expect(proof.phase).toBe(filed);
		const recalled = await recall(directory, proof);
		expect(recalled).toMatchObject({ total: 1 });
		const rows = unwrap(await queryLiveMemberships(directory)).memberships;
		expect(rows).toMatchObject([
			{
				phase: filed,
				phase_id: 1,
				critical: true,
				exposure_kind: 'manual_recall',
			},
		]);

		// These two ask with the phase number.
		expect(await reviewerList(directory)).toEqual([LESSON]);
		expect(await completePhase(directory, 'architect')).toMatchObject({
			success: false,
			reason: 'UNRESOLVED_CRITICAL_DIRECTIVES',
		});
		// The application gate reads no recall at all, whatever its label is.
		await knowledgeApplicationGateBefore(
			directory,
			{ tool: 'phase_complete', agent: 'architect', sessionID: 'architect' },
			{ ...DEFAULT_KNOWLEDGE_APPLICATION_CONFIG, mode: 'enforce' },
		);
		// The verdicts of a background reviewer are matched by label only. Without
		// a match the receipt stays open, and the phase stays blocked.
		expect(await readPhaseDirectivesToVerify(directory, PHASE)).toHaveLength(
			filed === PHASE ? 1 : 0,
		);

		expect(
			await fileAnswer(directory, recalled.trace_id as string, LESSON),
		).toMatchObject({ recorded: true });
		expect(await completePhase(directory, 'architect')).toMatchObject({
			success: true,
		});
	});
}
