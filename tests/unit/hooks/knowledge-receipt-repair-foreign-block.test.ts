/**
 * Issue #4386, AC1: a repair that drops an open critical directive of another
 * session keeps the phase of that session shut until it loaded its directives
 * again and answered them.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	_internals,
	commitDisplayedMembership,
	queryLiveMemberships,
	type ReceiptMembership,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { evaluatePhaseCriticalDirectives } from '../../../src/hooks/phase-complete-directive-gate.js';
import {
	answerAs,
	blocks,
	damage,
	foreignBlocks,
	journalLines,
	showDamaged,
	showOpen,
	writeLines,
} from '../../helpers/receipt-foreign-block-4386.js';
import {
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	DONE,
	failLedgerWriteOnce,
	finishTask,
	journalSize,
	PHASE,
	phaseProject,
	receiptFiles,
	refusal,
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

const OTHER = 'session-2';
const SHUT = { success: false, reason: 'DIRECTIVE_GATE_FAILED_CLOSED' };

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

/** Session `architect` repairs a journal that holds `LESSON` of `OTHER`. */
async function repairedByAnother(prefix: string): Promise<string> {
	const directory = phaseProject(prefix);
	writeLesson(directory);
	await showDamaged(directory);
	await showOpen(directory, OTHER, {
		entries: [{ entry_id: LESSON, critical: true }],
	});
	damage(directory);
	expect(await runRepair(directory)).toMatchObject({
		success: true,
		status: 'repaired_authority',
	});
	return directory;
}

const proofFor = async (
	directory: string,
	session: string,
	phase?: string,
): Promise<Record<string, unknown>> => {
	const { message } = (await runRepair(
		directory,
		undefined,
		phase,
		session,
	)) as { message: string };
	return JSON.parse(RECALL.exec(message)?.[1] as string);
};

describe('a phase of a session whose directives another repair dropped (#4386)', () => {
	test('it closes only after the recall and the answer, through the real tools', async () => {
		const directory = await repairedByAnother('receipt-4386-tools-');
		expect(await completePhase(directory, OTHER)).toMatchObject(SHUT);

		const proof = await proofFor(directory, OTHER);
		expect(proof).toMatchObject({ phase: PHASE, scope_complete: true });
		// The recall of another session does not count.
		await recall(directory, proof, 'session-3');
		expect(await completePhase(directory, OTHER)).toMatchObject(SHUT);

		const recalled = await recall(directory, proof, OTHER);
		expect(recalled).toMatchObject({ total: 1 });
		expect(await completePhase(directory, OTHER)).toMatchObject({
			success: false,
			reason: 'UNRESOLVED_CRITICAL_DIRECTIVES',
		});
		const trace = recalled.trace_id as string;
		expect(
			await fileAnswer(directory, trace, LESSON, undefined, OTHER),
		).toMatchObject({ recorded: true });
		expect(await completePhase(directory, OTHER)).toMatchObject({
			success: true,
		});
	});

	test('the block stays when the last task ends and the label changes', async () => {
		const directory = phaseProject('receipt-4386-label-');
		await startPlan(directory);
		await showDamaged(directory);
		await showOpen(directory, OTHER);
		damage(directory);
		unwrap(await repair(directory));
		expect(await finishTask(directory)).toBe(DONE);
		expect(await completePhase(directory, OTHER)).toMatchObject(SHUT);
	});

	test('the result and the tool text name the blocked scopes, not the damaged one', async () => {
		const directory = receiptProject('receipt-4386-text-');
		await showDamaged(directory);
		const long = 's'.repeat(300);
		await showOpen(directory, OTHER);
		await showOpen(directory, long);
		// Its phase is the one that the repair is for.
		await showOpen(directory, 'architect');
		damage(directory);
		const repaired = unwrap(await repair(directory));
		expect(repaired.dropped_scopes_total).toBe(2);
		expect(repaired.salvage_note).toContain('session "session-2", phase');
		expect(repaired.salvage_note).toContain(
			'An ended session needs no action, because its block stops no other session. If such a block must go, use operation release_ended_session',
		);
		expect(repaired.salvage_note).toContain(
			'What a line held that is unreadable or has no valid hash of its own is not known',
		);
		// The text is cut, the block is not.
		expect(repaired.dropped_scopes?.[1]?.session_id.length).toBeLessThan(140);
		expect(foreignBlocks(directory)).toEqual(
			[OTHER, long].map((session) => `${session}/${PHASE}`).sort(),
		);
	});

	test('a row that two phases can read blocks both', async () => {
		const directory = receiptProject('receipt-4386-skew-');
		await showDamaged(directory);
		// The plan moved on to phase 2 before the label did.
		await showOpen(directory, OTHER, { phase: PHASE, phase_id: 2 });
		damage(directory);
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toEqual(
			[PHASE, 'Phase 2'].map((phase) => `${OTHER}/${phase}`),
		);
	});

	test('an answer that the close does not see hides no open directive', async () => {
		const directory = phaseProject('receipt-4386-hidden-');
		await showDamaged(directory);
		await showOpen(directory, OTHER, { trace_id: 'open' });
		// The same directive, filed under the next phase with the old label.
		await showOpen(directory, OTHER, { trace_id: 'answered', phase_id: 2 });
		await answerAs(directory, OTHER, 'answered');
		expect(await completePhase(directory, OTHER)).toMatchObject({
			success: false,
			reason: 'UNRESOLVED_CRITICAL_DIRECTIVES',
		});
		damage(directory);
		unwrap(await repair(directory));
		expect(await completePhase(directory, OTHER)).toMatchObject(SHUT);
		expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
	});

	test('a dropped violation counts although the receipt itself was kept', async () => {
		const directory = receiptProject('receipt-4386-violation-');
		for (const trace_id of ['first', 'second']) {
			await showOpen(directory, OTHER, { trace_id });
		}
		await answerAs(directory, OTHER, 'first');
		await showDamaged(directory);
		const base = _internals.nowMs();
		_internals.nowMs = () => base + 1_000;
		await answerAs(directory, OTHER, 'second', 'violated');
		damage(directory);
		unwrap(await repair(directory));
		const gate = await evaluatePhaseCriticalDirectives({
			directory,
			sessionId: OTHER,
			phaseLabel: PHASE,
			phaseId: 1,
		});
		expect(gate).toMatchObject({ blocked: true, failedClosed: true });
	});

	test('a dropped answer does not get into the receipts that are kept', async () => {
		const directory = receiptProject('receipt-4386-kept-rows-');
		await showOpen(directory, OTHER);
		await answerAs(directory, OTHER, undefined, 'violated');
		const snapshot = (): { memberships: ReceiptMembership[] } =>
			JSON.parse(
				fs.readFileSync(
					receiptFile(directory, 'knowledge-receipts-v2.snapshot.json'),
					'utf8',
				),
			);
		const kept = snapshot().memberships;
		await showDamaged(directory);
		unwrap(
			await validateAndCommitTerminalBatch(directory, {
				trace_id: `${OTHER}-trace`,
				session_id: OTHER,
				items: [{ entry_id: 'entry', outcome: 'applied', source: 'reviewer' }],
				authorization: {
					actor: 'reviewer-remediation',
					reason: 'verified remediation',
					expected_event_id: kept[0].terminal?.event_id as string,
				},
			}),
		);
		damage(directory);
		unwrap(await repair(directory));
		expect(kept[0].terminal_history).toHaveLength(1);
		expect(snapshot().memberships).toEqual(kept);
		expect(journalLines(directory).join()).not.toContain('reviewer');
	});

	test('a record of a second writer with the same place in the chain counts', async () => {
		const directory = receiptProject('receipt-4386-fork-');
		await showOpen(directory, 'kept');
		const common = journalLines(directory);
		await showOpen(directory, OTHER);
		const second = journalLines(directory).at(-1) as string;
		writeLines(directory, common);
		await showOpen(directory, 'first-writer');
		writeLines(directory, [...journalLines(directory), second]);
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
	});

	test('a repair that stops before the journal write sets the blocks in the next run', async () => {
		const directory = receiptProject('receipt-4386-crash-');
		await showDamaged(directory);
		await showOpen(directory, OTHER);
		damage(directory);
		failLedgerWriteOnce(/^knowledge-receipts-v2\.jsonl$/, new Error('killed'));
		expect(refusal(await repair(directory))).toContain('killed');
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
	});
});

describe('the recall that ends such a block (#4386)', () => {
	test('it accepts the phase that the tool names for a very long label', async () => {
		const directory = receiptProject('receipt-4386-long-label-');
		const phase = `Phase 1: ${'x'.repeat(300)}`;
		await showDamaged(directory);
		await showOpen(directory, OTHER, { phase });
		writeLesson(directory);
		damage(directory);
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toEqual([`${OTHER}/${phase}`]);
		const refused = refusal(
			await queryLiveMemberships(directory, { session_id: OTHER }),
		);
		expect(refused.length).toBeLessThan(400);
		const proof = await proofFor(directory, OTHER, '1');
		expect(await recall(directory, proof, OTHER)).toMatchObject({ total: 1 });
		expect(foreignBlocks(directory)).toEqual([]);
	});

	test('it may use the space above the limit for new receipts', async () => {
		const directory = await repairedByAnother('receipt-4386-space-');
		_internals.exposureJournalBytes = journalSize(directory);
		const plain = await commitDisplayedMembership(directory, {
			trace_id: 'plain',
			session_id: OTHER,
			entries: [{ entry_id: 'entry', critical: false }],
		});
		expect(refusal(plain)).toContain('size limit');
		const proof = await proofFor(directory, OTHER);
		expect(await recall(directory, proof, OTHER)).toMatchObject({ total: 1 });
		expect(foreignBlocks(directory)).toEqual([]);
	});

	test('a session with two blocked phases is told about both', async () => {
		const directory = receiptProject('receipt-4386-two-');
		const second = 'Phase 2: Billing';
		await showDamaged(directory);
		for (const [phase, phase_id] of [
			[PHASE, 1],
			[second, 2],
		] as const) {
			await showOpen(directory, OTHER, { trace_id: phase, phase, phase_id });
			await showOpen(directory, 'architect', {
				trace_id: `own-${phase}`,
				phase,
				phase_id,
			});
		}
		damage(directory);
		writeLesson(directory);

		// The repairing session named only phase 1, and phase 2 needs a recall too.
		for (const session of ['architect', OTHER]) {
			const result = (await runRepair(
				directory,
				undefined,
				PHASE,
				session,
			)) as { message: string };
			expect(result).toMatchObject({
				phase: PHASE,
				other_blocks: [{ phase: second }],
				other_blocks_total: 1,
			});
			expect(result.message).toContain(`"phase":"${second}"`);
		}
		for (const phase of [PHASE, second]) {
			const proof = await proofFor(directory, OTHER, phase);
			const recalled = await recall(directory, proof, OTHER);
			expect(recalled).toMatchObject({ total: 1 });
		}
		unwrap(await queryLiveMemberships(directory, { session_id: OTHER }));
		expect(
			blocks(directory)
				.map((block) => block.phase)
				.sort(),
		).toEqual([PHASE, second]);
	});
});

describe('more blocks than one repair can set (#4386)', () => {
	test('the repair refuses, names them, and every gate stays shut', async () => {
		const directory = receiptProject('receipt-4386-cap-');
		await showDamaged(directory);
		for (const session of ['one', 'two', 'three']) {
			await showOpen(directory, session);
		}
		damage(directory);
		Object.assign(_internals, { maxRepairBlocks: 2 });
		const before = receiptFiles(directory);
		const text = refusal(await repair(directory));
		expect(text).toContain('open critical directives of 3 other phases');
		expect(text).toContain('repeating the repair does not help');
		expect(text).toContain('it loses every receipt that was recorded after');
		expect(text).toContain('Without a backup, no supported step exists');
		for (const session of ['one', 'two', 'three']) {
			expect(text).toContain(`session "${session}", phase`);
			expect(
				(await queryLiveMemberships(directory, { session_id: session })).ok,
			).toBe(false);
		}
		expect(receiptFiles(directory)).toEqual(before);

		Object.assign(_internals, { maxRepairBlocks: 3 });
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toHaveLength(3);
	});
});
