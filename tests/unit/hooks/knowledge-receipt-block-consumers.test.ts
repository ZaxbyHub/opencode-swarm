/**
 * Issue #4386: a repair block can now sit in a session that made no repair. Each
 * caller that reads the receipts of that session meets it. A gate must refuse and
 * name the way out. A caller that needs only existing rows must go on.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { handleResetSessionCommand } from '../../../src/commands/reset-session.js';
import { KnowledgeConfigSchema } from '../../../src/config/schema.js';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import { collectLaneDelegateAcks } from '../../../src/hooks/delegate-ack-collector.js';
import { DEFAULT_KNOWLEDGE_APPLICATION_CONFIG } from '../../../src/hooks/knowledge-application.js';
import {
	HIGH_RISK_TOOLS,
	knowledgeApplicationGateBefore,
	knowledgeApplicationTransformScan,
} from '../../../src/hooks/knowledge-application-gate.js';
import {
	createKnowledgeInjectorHook,
	drainKnowledgeInjectionWrites,
} from '../../../src/hooks/knowledge-injector.js';
import {
	queryLiveMemberships,
	type ReceiptMembership,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { validateReceipt } from '../../../src/hooks/knowledge-receipt-validator.js';
import type { MessageWithParts } from '../../../src/hooks/knowledge-types.js';
import { swarmState } from '../../../src/state.js';
import {
	damage,
	foreignBlocks,
	journalLines,
	showDamaged,
	showOpen,
} from '../../helpers/receipt-foreign-block-4386.js';
import {
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	corruptLine,
	PHASE,
	phaseProject,
	repair,
} from '../../helpers/receipt-repair-4364.js';
import {
	LESSON,
	RECALL,
	recall,
	runRepair,
	writeLesson,
} from '../../helpers/receipt-repair-tools-4364.js';

const OTHER = 'session-2';
const critical = [{ entry_id: LESSON, critical: true }];

let directory: string;

beforeEach(() => {
	directory = phaseProject('receipt-4386-consumers-');
	writeLesson(directory);
	swarmState.knowledgeAckDedup.clear();
	swarmState.gateDenialCounts.clear();
});

afterEach(async () => {
	await drainKnowledgeInjectionWrites(directory);
	swarmState.activeAgent.clear();
	swarmState.knowledgeAckDedup.clear();
	swarmState.gateDenialCounts.clear();
	closeAllProjectDbs();
	resetReceiptFixture();
});

/** The repair of `architect` drops an open directive of `OTHER` and blocks it. */
async function blockOther(): Promise<void> {
	await showDamaged(directory);
	await showOpen(directory, OTHER, { entries: critical });
	damage(directory);
	unwrap(await repair(directory));
	expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
}

const rowsOf = async (session_id: string): Promise<ReceiptMembership[]> =>
	unwrap(
		await queryLiveMemberships(directory, {
			session_id,
			ignore_repair_blocks: true,
		}),
	).memberships;

describe('the injector in a blocked session (#4386)', () => {
	/** Identical model steps of `OTHER`. Returns how many got the directives. */
	const turns = async (
		hook: ReturnType<typeof createKnowledgeInjectorHook>,
		count: number,
	): Promise<number> => {
		swarmState.activeAgent.set(OTHER, 'architect');
		let injected = 0;
		for (let turn = 0; turn < count; turn++) {
			const output = {
				messages: [
					{
						info: { role: 'system', agent: 'architect', sessionID: OTHER },
						parts: [{ type: 'text', text: 'System prompt' }],
					},
					{
						info: { role: 'user', sessionID: OTHER },
						parts: [{ type: 'text', text: 'receipt repair lesson' }],
					},
				] as MessageWithParts[],
			};
			await hook({}, output);
			if (JSON.stringify(output).includes(LESSON)) injected++;
		}
		await drainKnowledgeInjectionWrites(directory);
		return injected;
	};
	const injector = () =>
		createKnowledgeInjectorHook(
			directory,
			KnowledgeConfigSchema.parse({ hive_enabled: false }),
		);

	test('identical turns commit one receipt', async () => {
		await blockOther();
		const before = journalLines(directory).length;
		expect(await turns(injector(), 5)).toBe(5);
		expect(await rowsOf(OTHER)).toHaveLength(1);
		expect(journalLines(directory)).toHaveLength(before + 1);
		expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
	});

	test('directives that the repair dropped are shown again, once', async () => {
		const hook = injector();
		await showDamaged(directory);
		expect(await turns(hook, 2)).toBe(2);
		const [shown] = await rowsOf(OTHER);
		expect(shown).toMatchObject({ entry_id: LESSON, critical: true });
		damage(directory);
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toHaveLength(1);
		expect(await rowsOf(OTHER)).toEqual([]);

		expect(await turns(hook, 4)).toBe(4);
		const rows = await rowsOf(OTHER);
		expect(rows).toHaveLength(1);
		expect(rows[0].trace_id).not.toBe(shown.trace_id);
	});

	test('directives that the repair kept are not committed again', async () => {
		const hook = injector();
		expect(await turns(hook, 1)).toBe(1);
		const shown = await rowsOf(OTHER);
		await blockOther();
		expect(await turns(hook, 3)).toBe(3);
		expect((await rowsOf(OTHER)).map((row) => row.trace_id)).toEqual(
			shown.map((row) => row.trace_id),
		);
	});
});

describe('the knowledge application gate in a blocked session (#4386)', () => {
	const gate = (
		tool: string,
		config: Partial<typeof DEFAULT_KNOWLEDGE_APPLICATION_CONFIG> = {},
	): Promise<void> =>
		knowledgeApplicationGateBefore(
			directory,
			{ tool, agent: 'architect', sessionID: OTHER },
			{ ...DEFAULT_KNOWLEDGE_APPLICATION_CONFIG, mode: 'enforce', ...config },
		);
	const text = async (call: Promise<void>): Promise<string> =>
		call.then(
			() => 'allowed',
			(error: Error) => error.message,
		);

	test('names the session, the phase and the steps, and these steps work', async () => {
		await blockOther();
		// Also when the operator lists every tool as high-risk.
		const high_risk_tools = [
			...HIGH_RISK_TOOLS,
			'repair_knowledge_receipt_ledger',
			'knowledge_recall',
		];
		for (const config of [{}, { high_risk_tools }]) {
			const refusal = await text(gate('phase_complete', config));
			expect(refusal).toStartWith(
				'KNOWLEDGE_ENFORCE_GATE_DENY: receipt authority unavailable (receipt_policy_rejected); refusing to infer acknowledgment from diagnostics. ',
			);
			expect(refusal).toContain(`${OTHER}/${PHASE}`);
			expect(refusal).toContain(
				'run repair_knowledge_receipt_ledger for the phase and then the knowledge_recall that it names',
			);
			await gate('repair_knowledge_receipt_ledger', config);
			await gate('knowledge_recall', config);
		}

		const { message } = (await runRepair(
			directory,
			undefined,
			PHASE,
			OTHER,
		)) as { message: string };
		const proof = JSON.parse(RECALL.exec(message)?.[1] as string);
		expect(await recall(directory, proof, OTHER)).toMatchObject({ total: 1 });
		expect(foreignBlocks(directory)).toEqual([]);
		await gate('phase_complete');
	});

	test('without a block these two tools have no exception', async () => {
		await showOpen(directory, OTHER, { entries: critical });
		for (const tool of ['repair_knowledge_receipt_ledger', 'knowledge_recall'])
			expect(await text(gate(tool, { high_risk_tools: [tool] }))).toContain(
				`${tool} blocked — unacknowledged critical knowledge directive`,
			);
	});

	test('another refusal reason keeps its text and stops every listed tool', async () => {
		await showOpen(directory, OTHER);
		corruptLine(directory, 1);
		for (const tool of ['phase_complete', 'knowledge_recall']) {
			expect(await text(gate(tool, { high_risk_tools: [tool] }))).toBe(
				'KNOWLEDGE_ENFORCE_GATE_DENY: receipt authority unavailable (store_corrupt); refusing to infer acknowledgment from diagnostics',
			);
		}
	});

	test('an acknowledgment is recorded, but does not open the gate', async () => {
		await blockOther();
		await showOpen(directory, OTHER, { trace_id: 'new', entries: critical });
		await mark('new');
		expect(await rowsOf(OTHER)).toMatchObject([
			{
				trace_id: 'new',
				application_marker: { outcome: 'applied', source: 'architect_marker' },
			},
		]);
		expect(await text(gate('save_plan'))).toContain('receipt_policy_rejected');
	});

	const mark = (trace_id: string): Promise<void> =>
		knowledgeApplicationTransformScan(
			directory,
			{
				messages: [
					{
						info: { role: 'assistant', agent: 'architect', sessionID: OTHER },
						parts: [
							{ type: 'text', text: `KNOWLEDGE_APPLIED:${trace_id}:${LESSON}` },
						],
					},
				] as MessageWithParts[],
			},
			OTHER,
		);
});

describe('answers and reset in a blocked session (#4386)', () => {
	const collect = (sessionId: string) =>
		collectLaneDelegateAcks({
			directory,
			sessionId,
			parentSessionId: OTHER,
			traceId: 'new',
			agent: 'reviewer',
			transcript: `KNOWLEDGE_APPLIED:new:${LESSON}`,
		});
	// The receipts of a delegate are filed for its own session or its parent's.
	for (const [whose, child] of [
		['the parent session', 'child'],
		['its own session', OTHER],
	]) {
		test(`the only answer of a delegate with receipts of ${whose} is recorded`, async () => {
			await blockOther();
			await showOpen(directory, OTHER, {
				trace_id: 'new',
				exposure_kind: 'delegate_directive',
				entries: critical,
			});
			expect(await collect(child)).toMatchObject({
				emitted: [{ id: LESSON, type: 'applied' }],
				phases: [PHASE],
			});
			expect(await rowsOf(OTHER)).toMatchObject([
				{ trace_id: 'new', terminal: { outcome: 'applied' } },
			]);
			// The answer does not open the phase gate of the blocked session.
			expect(await completePhase(directory, OTHER)).toMatchObject({
				success: false,
				reason: 'DIRECTIVE_GATE_FAILED_CLOSED',
			});
		});
	}

	test('a filed answer returns its trace', async () => {
		await blockOther();
		await showOpen(directory, OTHER, { trace_id: 'new', entries: critical });
		expect(
			await validateReceipt({
				directory,
				trace_id: 'new',
				session_id: OTHER,
				source: 'architect',
				items: [{ id: LESSON, outcome: 'applied' }],
				no_relevant_knowledge: false,
			}),
		).toMatchObject({
			ok: true,
			trace: { trace_id: 'new', result_ids: [LESSON] },
		});
	});

	test('reset-session releases nothing and names the steps', async () => {
		await blockOther();
		await showOpen(directory, OTHER, { trace_id: 'new', entries: critical });
		const summary = await handleResetSessionCommand(directory, [], OTHER);
		expect(summary).toContain(
			'Knowledge gate state not cleared: receipt authority unavailable (receipt_policy_rejected). ',
		);
		expect(summary).toContain('run repair_knowledge_receipt_ledger');
		expect((await rowsOf(OTHER))[0].gate_release).toBeUndefined();
	});
});
