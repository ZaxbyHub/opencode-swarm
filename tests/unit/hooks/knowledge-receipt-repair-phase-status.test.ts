/**
 * Issue #4364: the block of a repair after the plan changed the label of the
 * phase. The label holds the status, and the last finished task changes it.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import { DEFAULT_KNOWLEDGE_APPLICATION_CONFIG } from '../../../src/hooks/knowledge-application.js';
import { knowledgeApplicationGateBefore } from '../../../src/hooks/knowledge-application-gate.js';
import {
	commitDisplayedMembership,
	queryLiveMemberships,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { receiptRecordHash } from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import { swarmState } from '../../../src/state.js';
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
	DONE,
	finishTask,
	PHASE,
	phaseProject,
	readJournal,
	receiptFiles,
	refusal,
	repair,
	startPlan,
} from '../../helpers/receipt-repair-4364.js';
import {
	fileAnswer,
	LESSON,
	recall,
	runRepair,
	writeLesson,
} from '../../helpers/receipt-repair-tools-4364.js';

beforeEach(() => {
	swarmState.knowledgeAckDedup.clear();
	swarmState.gateDenialCounts.clear();
});

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

/** Show an open critical directive of phase 1, then damage its line. */
async function damagedProject(): Promise<string> {
	const directory = phaseProject('receipt-4364-status-');
	await startPlan(directory);
	await show(directory, {
		trace_id: 'dropped',
		phase: PHASE,
		phase_id: 1,
		exposure_kind: 'architect_directive',
		entries: [{ entry_id: LESSON, critical: true }],
	});
	const lines = readJournal(directory).toString('utf8').split('\n');
	corruptLine(
		directory,
		lines.findIndex((line) => line.includes('dropped')) + 1,
	);
	writeLesson(directory);
	return directory;
}

/** The arguments that the text of a repair tells the agent to use. */
const proofOf = (result: { message: string }): Record<string, unknown> =>
	JSON.parse(
		/repair_re_evaluation (\{.*?\})/.exec(result.message)?.[1] as string,
	);

const query = (
	directory: string,
	phase: string,
	phase_id?: number,
	session_id = 'architect',
) => queryLiveMemberships(directory, { phase, phase_id, session_id });

const PENDING = 'pending re-evaluation for repaired phase/session scope';

interface Flow {
	name: string;
	/** Label of a repair before the task ended. */
	before?: string;
	/** Label of a repair after that, new or repeated. */
	after?: string;
	/** Label that the block has, and that the text of the repair must name. */
	stored: string;
	/** Label of the recall, when it is not the one from the text. */
	recallAs?: string;
}

const flows: Flow[] = [
	{ name: 'repair before the change', before: PHASE, stored: PHASE },
	{ name: 'repair after the change', after: DONE, stored: DONE },
	{
		name: 'the repair is repeated after the change',
		before: PHASE,
		after: DONE,
		stored: PHASE,
	},
	{
		name: 'the recall names the new label',
		before: PHASE,
		stored: PHASE,
		recallAs: DONE,
	},
	{ name: 'the repair names only the number', before: '1', stored: '1' },
	{
		name: 'the repair names the phase with spaces',
		before: ' Phase 1 ',
		stored: 'Phase 1',
	},
];

describe('a repair block and the status of the phase (#4364)', () => {
	for (const mode of ['default', 'enforce'] as const) {
		for (const flow of flows) {
			test(`${flow.name}: phase_complete waits for the recall and its answer, ${mode} mode`, async () => {
				const directory = await damagedProject();
				const finish = async () => {
					if (mode === 'enforce') {
						await knowledgeApplicationGateBefore(
							directory,
							{
								tool: 'phase_complete',
								agent: 'architect',
								sessionID: 'architect',
							},
							{ ...DEFAULT_KNOWLEDGE_APPLICATION_CONFIG, mode },
						);
					}
					return completePhase(directory, 'architect');
				};
				let repaired: unknown;
				if (flow.before) {
					repaired = await runRepair(directory, undefined, flow.before);
				}
				expect(await finishTask(directory)).toBe(DONE);
				if (flow.after) {
					repaired = await runRepair(directory, undefined, flow.after);
				}
				expect(repaired).toMatchObject({ success: true, phase: flow.stored });
				const proof = proofOf(repaired as { message: string });
				expect(proof.phase).toBe(flow.stored);

				expect(await completePhase(directory, 'architect')).toMatchObject({
					success: false,
					reason: 'DIRECTIVE_GATE_FAILED_CLOSED',
				});
				if (mode === 'enforce') {
					await expect(finish()).rejects.toThrow('receipt_policy_rejected');
				}

				const recalled = await recall(directory, {
					...proof,
					phase: flow.recallAs ?? proof.phase,
				});
				expect(recalled.error).toBeUndefined();
				expect(recalled.total).toBe(1);
				const trace = recalled.trace_id as string;
				const blocked = await finish();
				expect(blocked).toMatchObject({
					success: false,
					reason: 'UNRESOLVED_CRITICAL_DIRECTIVES',
				});
				expect(blocked.message).toContain(`- ${trace}/${LESSON}: no terminal`);

				expect(await fileAnswer(directory, trace, LESSON)).toMatchObject({
					recorded: true,
				});
				expect(await finish()).toMatchObject({ success: true });
				// The block is over, also for a later plan with the same number.
				unwrap(await query(directory, 'Phase 1: Other [IN PROGRESS]', 1));
				expect(await runRepair(directory)).toMatchObject({
					status: 'validated_projection',
				});
			});
		}
	}
});

for (const label of [PHASE, 'Phase 1', '1']) {
	test(`a repeated recall as "${label}" cannot add a receipt to the closed phase (#4364)`, async () => {
		const directory = await damagedProject();
		const proof = proofOf(
			(await runRepair(directory)) as unknown as { message: string },
		);
		await finishTask(directory);
		const recalled = await recall(directory, proof);
		await fileAnswer(directory, recalled.trace_id as string, LESSON);
		expect(await completePhase(directory, 'architect')).toMatchObject({
			success: true,
		});
		expect(await recall(directory, { ...proof, phase: label })).toMatchObject({
			total: 0,
			code: 'receipt_policy_rejected',
			error: expect.stringContaining('closed lifecycle'),
		});
		// A recall without a phase still works.
		expect(await recall(directory)).toMatchObject({ total: 1 });
	});
}

for (const phase of [
	'phase-1',
	'Phase One',
	'Receipts',
	'1: Receipts',
	'Phase 0',
]) {
	test(`a repair that names "${phase}" is refused and changes no file (#4364)`, async () => {
		const directory = await damagedProject();
		const swarm = receiptFile(directory, '.');
		const files = () =>
			fs
				.readdirSync(swarm)
				.filter((name) => name.startsWith('knowledge-receipts-v2'))
				.map((name) => [name, fs.readFileSync(`${swarm}/${name}`, 'hex')]);
		const before = files();
		expect(await runRepair(directory, undefined, phase)).toMatchObject({
			success: false,
			code: 'receipt_policy_rejected',
			errors: [expect.stringContaining('for example "Phase 2" or "2"')],
		});
		expect(files()).toEqual(before);
		await finishTask(directory);
		expect(await completePhase(directory, 'architect')).toMatchObject({
			success: false,
		});
	});
}

describe('what a repair block matches (#4364)', () => {
	async function blocked(phase: string): Promise<[string, string]> {
		const directory = receiptProject('receipt-4364-block-');
		fs.mkdirSync(receiptFile(directory, '.'), { recursive: true });
		fs.writeFileSync(receiptFile(directory, JOURNAL), 'torn');
		const { repair_id } = unwrap(await repair(directory, { phase }));
		return [directory, repair_id as string];
	}

	const endBlock = (
		directory: string,
		repair_id: string,
		phase: string,
		session_id = 'architect',
	) =>
		show(directory, {
			trace_id: `${repair_id}-${phase}-${session_id}`,
			session_id,
			phase,
			exposure_kind: 'manual_recall',
			repair_re_evaluation: { repair_id, scope_complete: true },
		});

	test('every label with the number, and no other phase or session', async () => {
		const [directory, repair_id] = await blocked(PHASE);
		for (const [phase, id] of [
			[PHASE, undefined],
			[DONE, 1],
			[DONE, undefined],
			['Phase 1: New name [BLOCKED]', undefined],
			['Phase 1', undefined],
			['1', undefined],
			['A label without a number', 1],
		] as const) {
			expect(refusal(await query(directory, phase, id))).toContain(PENDING);
		}
		unwrap(await query(directory, 'Phase 2: Receipts [IN PROGRESS]', 2));
		unwrap(await query(directory, 'Phase 10: Receipts [IN PROGRESS]'));
		unwrap(await query(directory, 'A label without a number'));
		unwrap(await query(directory, DONE, 1, 'other'));
		// A reader without a session matches only the stored label.
		expect(
			refusal(await queryLiveMemberships(directory, { phase: PHASE })),
		).toContain(PENDING);
		unwrap(await queryLiveMemberships(directory, { phase: DONE, phase_id: 1 }));

		// The proof ends the block only for the same phase and session.
		await endBlock(directory, repair_id, 'Phase 2: Receipts [IN PROGRESS]');
		await endBlock(directory, repair_id, DONE, 'other');
		expect(refusal(await query(directory, DONE, 1))).toContain(PENDING);
		await endBlock(directory, repair_id, DONE);
		unwrap(await query(directory, PHASE, 1));
	});

	/** Write the record of a block as an older version did. */
	function addOldBlock(directory: string, phase: string): string {
		const repair_id = crypto.randomUUID();
		const lines = readJournal(directory).toString('utf8').trimEnd().split('\n');
		const last = JSON.parse(
			lines.findLast((line) =>
				line.includes('uncertainty_installed'),
			) as string,
		);
		const tail = JSON.parse(lines.at(-1) as string);
		const { hash: _hash, ...record } = {
			...last,
			seq: tail.seq + 1,
			prev_hash: tail.hash,
			event_id: crypto.randomUUID(),
			payload: {
				uncertainty: { ...last.payload.uncertainty, phase, repair_id },
			},
		};
		fs.appendFileSync(
			receiptFile(directory, JOURNAL),
			`${JSON.stringify({ ...record, hash: receiptRecordHash(record) })}\n`,
		);
		return repair_id;
	}

	test('an old block with a label without a number matches only itself', async () => {
		const [directory, first] = await blocked(PHASE);
		await endBlock(directory, first, PHASE);
		const repair_id = addOldBlock(directory, 'Bootstrap');
		const files = receiptFiles(directory);
		for (const wrong of [
			{ phase: 'Bootstrap [COMPLETE]' },
			{ phase: ' Bootstrap' },
			{ phase: 'Bootstrap', session_id: 'other' },
		]) {
			expect(refusal(await repair(directory, wrong))).toContain(
				'the phase number',
			);
		}
		expect(receiptFiles(directory)).toEqual(files);
		expect(
			unwrap(await repair(directory, { phase: 'Bootstrap' })),
		).toMatchObject({
			status: 'pending_re_evaluation',
			repair_id,
			phase: 'Bootstrap',
		});
		expect(refusal(await query(directory, 'Bootstrap', 1))).toContain(PENDING);
		unwrap(await query(directory, 'Bootstrap [COMPLETE]'));
		await endBlock(directory, repair_id, 'Bootstrap [COMPLETE]');
		expect(refusal(await query(directory, 'Bootstrap'))).toContain(PENDING);
		await endBlock(directory, repair_id, 'Bootstrap');
		unwrap(await query(directory, 'Bootstrap'));
	});

	test('the repair gives the recall that ends an old block, with its exact label', async () => {
		const [directory] = await blocked('Phase 2');
		const repair_id = addOldBlock(directory, ' Bootstrap ');
		const named = await runRepair(directory, undefined, ' Bootstrap ');
		const proof = proofOf(named as { message: string });
		expect(proof).toMatchObject({ repair_id, phase: ' Bootstrap ' });
		expect((await recall(directory, proof)).error).toBeUndefined();
		unwrap(await query(directory, ' Bootstrap '));
		expect(
			refusal(await repair(directory, { phase: ' Bootstrap ' })),
		).toContain('the phase number');
	});

	test('an old block without a number cannot stand in for a new repair', async () => {
		const [directory, first] = await blocked(PHASE);
		await endBlock(directory, first, PHASE);
		const repair_id = addOldBlock(directory, 'Bootstrap');
		fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
		const files = receiptFiles(directory);
		// phase_complete asks with a number, so that block stops no phase.
		expect(refusal(await repair(directory, { phase: 'Bootstrap' }))).toContain(
			'the phase number',
		);
		expect(receiptFiles(directory)).toEqual(files);

		expect(unwrap(await repair(directory)).status).toBe('repaired_authority');
		expect(refusal(await query(directory, DONE, 1))).toContain(PENDING);
		expect(
			unwrap(await repair(directory, { phase: 'Bootstrap' })).repair_id,
		).toBe(repair_id);
	});

	test('a second repair of the phase continues the block under its first label', async () => {
		const [directory, repair_id] = await blocked(PHASE);
		fs.appendFileSync(receiptFile(directory, JOURNAL), 'torn');
		expect(unwrap(await repair(directory, { phase: DONE }))).toMatchObject({
			status: 'repaired_authority',
			repair_id,
			phase: PHASE,
		});
		await endBlock(directory, repair_id, DONE);
		unwrap(await query(directory, DONE, 1));
	});

	test('two blocks of one phase from an older version need a recall each', async () => {
		const [directory, first] = await blocked(PHASE);
		const second = addOldBlock(directory, DONE);
		await endBlock(directory, second, PHASE);
		expect(unwrap(await repair(directory, { phase: DONE }))).toMatchObject({
			status: 'pending_re_evaluation',
			repair_id: first,
			phase: PHASE,
		});
		await endBlock(directory, first, DONE);
		unwrap(await query(directory, DONE, 1));
	});

	test('a repeat of the recall with its task is a conflict, without it is not', async () => {
		const [directory, repair_id] = await blocked(PHASE);
		const input = {
			trace_id: 'recall',
			session_id: 'architect',
			phase: PHASE,
			task_id: '1.1',
			exposure_kind: 'manual_recall' as const,
			repair_re_evaluation: { repair_id, scope_complete: true as const },
			entries: [{ entry_id: 'entry', critical: true }],
		};
		unwrap(await commitDisplayedMembership(directory, input));
		expect(await commitDisplayedMembership(directory, input)).toMatchObject({
			ok: false,
			code: 'receipt_conflict',
		});
		unwrap(
			await commitDisplayedMembership(directory, {
				...input,
				task_id: undefined,
			}),
		);
	});
});
