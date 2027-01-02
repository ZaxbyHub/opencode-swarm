/**
 * Issue #4386, AC4: the repair block of one session must not hide the open
 * directives of other sessions from the reviewer, also with the same label. The
 * gates keep refusing.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { parseDirectivesToVerifyBlock } from '../../../src/agents/reviewer-directive-compliance.js';
import { KnowledgeConfigSchema } from '../../../src/config/schema.js';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import { injectDelegateDirectivesBefore } from '../../../src/hooks/delegate-directive-injection.js';
import { drainKnowledgeInjectionWrites } from '../../../src/hooks/knowledge-injector.js';
import { queryLiveMemberships } from '../../../src/hooks/knowledge-receipt-ledger.js';
import { evaluatePhaseCriticalDirectives } from '../../../src/hooks/phase-complete-directive-gate.js';
import {
	collectPhaseDirectiveIds,
	readPhaseDirectivesToVerify,
} from '../../../src/hooks/phase-directives.js';
import {
	damage,
	showDamaged,
	showOpen,
} from '../../helpers/receipt-foreign-block-4386.js';
import {
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	PHASE,
	phaseProject,
	repair,
	startPlan,
} from '../../helpers/receipt-repair-4364.js';
import {
	LESSON,
	writeLesson,
} from '../../helpers/receipt-repair-tools-4364.js';

let directory: string;

/** `architect` has a block of phase 1, `session-2` an open directive of it. */
beforeEach(async () => {
	directory = phaseProject('receipt-4386-readers-');
	writeLesson(directory);
	await showDamaged(directory);
	damage(directory);
	unwrap(await repair(directory));
	await showOpen(directory, 'session-2', {
		entries: [{ entry_id: LESSON, critical: true }],
	});
});

afterEach(async () => {
	await drainKnowledgeInjectionWrites(directory);
	closeAllProjectDbs();
	resetReceiptFixture();
});

test('the reviewer prompt names the open directive of the other session', async () => {
	// The plan has the label of the block now.
	await startPlan(directory);
	const args = {
		subagent_type: 'reviewer',
		prompt: 'TASK: review the change\nFILE: src/a.ts',
	};
	await injectDelegateDirectivesBefore(
		directory,
		{ tool: 'Task', agent: 'architect', sessionID: 'session-2', args },
		KnowledgeConfigSchema.parse({}),
	);
	expect(
		parseDirectivesToVerifyBlock(args.prompt).map(({ entry_id }) => entry_id),
	).toEqual([LESSON]);
});

for (const phase_id of [1, undefined]) {
	test(`the readers of all sessions list it, phase number ${phase_id}`, async () => {
		const listed = await readPhaseDirectivesToVerify(
			directory,
			PHASE,
			phase_id,
		);
		expect(listed).toMatchObject([
			{ entry_id: LESSON, trace_id: 'session-2-trace' },
		]);
	});
}

test('the collector that throws for a gate does not ignore the block', async () => {
	for (const phase_id of [1, undefined]) {
		await expect(
			collectPhaseDirectiveIds(directory, PHASE, phase_id),
		).rejects.toThrow('receipt_policy_rejected');
	}
	expect(await collectPhaseDirectiveIds(directory, 'Phase 2', 2)).toEqual([]);
});

test('every gate still sees the block', async () => {
	for (const filters of [
		{},
		{ phase: PHASE, phase_id: 1 },
		{ session_id: 'architect' },
	]) {
		expect((await queryLiveMemberships(directory, filters)).ok).toBe(false);
	}
	expect(
		await evaluatePhaseCriticalDirectives({
			directory,
			phaseLabel: PHASE,
			phaseId: 1,
		}),
	).toMatchObject({ blocked: true, failedClosed: true });
	expect(await completePhase(directory, 'architect')).toMatchObject({
		success: false,
		reason: 'DIRECTIVE_GATE_FAILED_CLOSED',
	});
	expect(await completePhase(directory, 'session-2')).toMatchObject({
		success: false,
		reason: 'UNRESOLVED_CRITICAL_DIRECTIVES',
	});
});
