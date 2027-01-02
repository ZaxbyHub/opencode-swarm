/**
 * Issue #4364: a delegated child session that later runs as architect shows
 * directives to its own delegates. The parent cannot close the phase for it then.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { KnowledgeConfigSchema } from '../../../src/config/schema.js';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import { injectDelegateDirectivesBefore } from '../../../src/hooks/delegate-directive-injection.js';
import {
	createKnowledgeInjectorHook,
	drainKnowledgeInjectionWrites,
} from '../../../src/hooks/knowledge-injector.js';
import { queryLiveMemberships } from '../../../src/hooks/knowledge-receipt-ledger.js';
import { resetSwarmState, swarmState } from '../../../src/state.js';
import {
	liveTraces,
	PARENT,
	settle,
} from '../../helpers/receipt-lane-child-4364.js';
import {
	receiptFile,
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	phaseProject,
} from '../../helpers/receipt-repair-4364.js';
import { writeLesson } from '../../helpers/receipt-repair-tools-4364.js';

const CHILD = 'lane-child';
const config = KnowledgeConfigSchema.parse({});
let directory: string;

beforeEach(() => {
	resetSwarmState();
	directory = phaseProject('receipt-4364-dispatch-');
	writeLesson(directory);
});

afterEach(async () => {
	await drainKnowledgeInjectionWrites(directory);
	closeAllProjectDbs();
	resetSwarmState();
	resetReceiptFixture();
});

/** One model step of the child session, through the real injector. */
async function step(
	agent: string,
	text: string,
	parent: string | undefined = PARENT,
): Promise<void> {
	swarmState.activeAgent.set(CHILD, agent);
	const hook = createKnowledgeInjectorHook(
		directory,
		config,
		{},
		undefined,
		async () => parent || undefined,
	);
	await hook(
		{},
		{
			messages: [
				{
					info: { role: 'user', agent, sessionID: CHILD },
					parts: [{ type: 'text', text }],
				},
			],
		},
	);
}

/** The child session starts a Task, as an architect does. */
const dispatch = () =>
	injectDelegateDirectivesBefore(
		directory,
		{
			tool: 'Task',
			agent: 'architect',
			sessionID: CHILD,
			args: {
				subagent_type: 'coder',
				prompt: 'TASK: apply the receipt repair lesson\nFILE: src/a.ts',
			},
		},
		config,
	);

const shown = async () =>
	unwrap(
		await queryLiveMemberships(directory, {
			session_id: CHILD,
			include_phase_closed: true,
		}),
	).memberships.map((row) => [row.exposure_kind, row.critical]);

for (const [name, turn] of [
	['without an architect turn', undefined],
	['after an architect turn that had no space', 'x'.repeat(2_000_000)],
] as const) {
	test(`the close by the parent opens no gate of a child that dispatched, ${name}`, async () => {
		await step('coder', 'Apply the receipt repair lesson');
		if (turn) await step('architect', turn);
		await dispatch();
		expect(await shown()).toEqual([
			['delegate_directive', true],
			['delegate_directive', true],
		]);

		expect(await completePhase(directory, PARENT)).toMatchObject({
			success: true,
		});
		expect(await completePhase(directory, CHILD)).toMatchObject({
			success: false,
			reason: 'UNRESOLVED_CRITICAL_DIRECTIVES',
		});
		await settle(directory, 400);
		expect(await liveTraces(directory, CHILD)).toHaveLength(2);
	});
}

test('a dispatch without a critical directive shuts the same way', async () => {
	await step('coder', 'Apply the receipt repair lesson');
	// The injector also writes this file, in the background.
	await drainKnowledgeInjectionWrites(directory);
	const file = receiptFile(directory, 'knowledge.jsonl');
	const lesson = fs.readFileSync(file, 'utf8');
	fs.writeFileSync(file, lesson.replace('"critical"', '"high"'));
	await dispatch();
	expect(await shown()).toEqual([
		['delegate_directive', true],
		['delegate_directive', false],
	]);

	expect(await completePhase(directory, PARENT)).toMatchObject({
		success: true,
	});
	expect(await completePhase(directory, CHILD)).toMatchObject({
		success: false,
		reason: 'UNRESOLVED_CRITICAL_DIRECTIVES',
	});
});

test('one failed lookup does not keep the rows of a normal child', async () => {
	await step('coder', 'Apply the receipt repair lesson');
	await step('coder', 'Apply the receipt repair lesson', '');
	expect(await shown()).toHaveLength(2);

	expect(await completePhase(directory, PARENT)).toMatchObject({
		success: true,
	});
	await settle(directory, 8);
	expect(await liveTraces(directory, CHILD)).toEqual([]);
});
