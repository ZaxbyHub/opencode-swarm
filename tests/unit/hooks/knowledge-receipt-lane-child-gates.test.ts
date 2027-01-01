import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import { describeFullJournal } from '../../../src/hooks/knowledge-receipt-capacity.js';
import {
	_internals,
	commitDisplayedMembership,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { receiptRecordHash } from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import { evaluatePhaseCriticalDirectives } from '../../../src/hooks/phase-complete-directive-gate.js';
import { collectPhaseDirectiveIds } from '../../../src/hooks/phase-directives.js';
import {
	closePhase,
	journalRecords,
	liveTraces,
	PARENT,
	settle,
	showChild,
} from '../../helpers/receipt-lane-child-4364.js';
import {
	JOURNAL,
	receiptFile,
	receiptProject,
	resetReceiptFixture,
	show,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	journalSize,
	PHASE,
	phaseProject,
	refusal,
	repair,
} from '../../helpers/receipt-repair-4364.js';

const gate = (directory: string, sessionId: string) =>
	evaluatePhaseCriticalDirectives({
		directory,
		sessionId,
		phaseLabel: PHASE,
		phaseId: 1,
	});

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

describe('the gates after a parent closed the phase for a child (#4364)', () => {
	test('phase_complete of the parent releases the child rows, not earlier', async () => {
		const directory = phaseProject('receipt-4364-child-tool-');
		await showChild(directory, 'child', PARENT);
		// Until then the reviewer still gets the directive to verify.
		expect(await collectPhaseDirectiveIds(directory, PHASE, 1)).toEqual([
			'child-entry',
		]);
		expect((await gate(directory, 'child')).blocked).toBe(true);

		expect(await completePhase(directory, PARENT)).toMatchObject({
			success: true,
		});
		expect(await collectPhaseDirectiveIds(directory, PHASE, 1)).toEqual([]);
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual([]);
	});

	test('a refused phase_complete releases nothing', async () => {
		const directory = phaseProject('receipt-4364-child-refused-');
		await showChild(directory, 'child', PARENT);
		await showChild(directory, PARENT, undefined);
		expect(await completePhase(directory, PARENT)).toMatchObject({
			success: false,
		});
		await settle(directory, 400);
		expect(await liveTraces(directory, 'child')).toEqual(['child-trace']);
	});

	test('a row that the child gets after the close stays live and blocks', async () => {
		const directory = receiptProject('receipt-4364-child-late-');
		await showChild(directory, 'child', PARENT);
		await closePhase(directory);
		await showChild(directory, 'child', PARENT, { trace_id: 'late' });
		expect((await gate(directory, 'child')).blocked).toBe(true);
		await settle(directory, 400);
		expect(await liveTraces(directory, 'child')).toEqual(['late']);
		expect((await gate(directory, 'child')).blocked).toBe(true);
	});

	test('a child that becomes an architect has its own gate and its own close', async () => {
		const directory = receiptProject('receipt-4364-child-promoted-');
		await showChild(directory, 'child', PARENT);
		await closePhase(directory);
		await showChild(directory, 'child', undefined, {
			trace_id: 'as-architect',
			exposure_kind: 'architect_directive',
		});
		expect((await gate(directory, 'child')).unresolved).toHaveLength(1);

		// The parent cannot close the phase for this session any more.
		await closePhase(directory);
		expect((await gate(directory, 'child')).blocked).toBe(true);
		await settle(directory, 400);
		expect(await liveTraces(directory, 'child')).toEqual(['as-architect']);

		// Its own close is a new record, and only that one refuses later rows.
		await closePhase(directory, 'child');
		expect((await gate(directory, 'child')).blocked).toBe(false);
		const later = await commitDisplayedMembership(directory, {
			trace_id: 'too-late',
			session_id: 'child',
			phase: PHASE,
			phase_id: 1,
			exposure_kind: 'architect_directive',
			entries: [{ entry_id: 'entry', critical: true }],
		});
		expect(refusal(later)).toContain('closed lifecycle');
	});

	test('a close by the parent that is in an archive file refuses nothing', async () => {
		const directory = receiptProject('receipt-4364-child-archived-close-');
		_internals.maxLiveClosedLifecycles = 0;
		await showChild(directory, 'child', PARENT);
		await closePhase(directory);
		await settle(directory, 8);
		await settle(directory, 8);
		expect(journalRecords(directory)[0]?.payload).toMatchObject({
			phase_lifecycle: [],
		});
		await showChild(directory, 'child', PARENT, { trace_id: 'again' });
		expect((await gate(directory, 'child')).blocked).toBe(true);
		await closePhase(directory);
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual([]);
	});
});

test('a child can close the phase itself after the close by the parent was archived (#4364)', async () => {
	const directory = receiptProject('receipt-4364-child-own-close-');
	_internals.maxLiveClosedLifecycles = 0;
	await showChild(directory, 'child', PARENT);
	await closePhase(directory);
	await settle(directory, 8);
	await settle(directory, 8);
	expect(journalRecords(directory)[0]?.payload).toMatchObject({
		phase_lifecycle: [],
	});
	expect(await closePhase(directory, 'child')).not.toStartWith('parent-close:');
});

describe('the format that released versions read (#4364)', () => {
	test('the parent is on the record envelope and nowhere in the payload', async () => {
		const directory = receiptProject('receipt-4364-envelope-');
		await showChild(directory, 'plain', PARENT, {
			entries: [{ entry_id: 'entry', critical: false }],
		});
		await showChild(directory, 'child', PARENT);
		const [plain, child] = journalRecords(directory).slice(-2);
		const envelope = [
			'schema_version',
			'cutover_version',
			'seq',
			'prev_hash',
			'event_id',
			'timestamp',
			'kind',
			'payload',
		];
		expect(Object.keys(plain ?? {})).toEqual([...envelope, 'hash']);
		expect(Object.keys(child ?? {})).toEqual([
			...envelope,
			'session_parents',
			'hash',
		]);
		expect(child?.session_parents).toEqual({ child: PARENT });
		expect(JSON.stringify(child?.payload)).not.toContain('parent');

		await closePhase(directory);
		const close = journalRecords(directory).at(-1);
		expect(close?.event_id).toStartWith('parent-close:');
		expect(close?.payload).toEqual({
			phase: PHASE,
			phase_id: 1,
			session_id: 'child',
		});
	});

	test('a reader accepts an envelope key that it does not know', async () => {
		const directory = receiptProject('receipt-4364-envelope-key-');
		await showChild(directory, 'child', PARENT);
		const file = receiptFile(directory, JOURNAL);
		const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
		const { hash: _hash, ...record } = JSON.parse(lines.at(-1) as string);
		const future = { ...record, future_key: { child: PARENT } };
		lines[lines.length - 1] = JSON.stringify({
			...future,
			hash: receiptRecordHash(future),
		});
		fs.writeFileSync(file, `${lines.join('\n')}\n`);
		expect(await liveTraces(directory, 'child')).toEqual(['child-trace']);
	});
});

describe('the advice for a journal that child rows fill (#4364)', () => {
	test('the closes of many children need space at the hard limit', () => {
		const rows = Array.from({ length: 50 }, (_, index) => ({
			trace_id: `trace-${index}`,
			entry_id: 'entry',
			session_id: `child-${index}`,
			phase: PHASE,
			phase_id: 1,
			critical: true,
		}));
		const advice = (hardLimit: number, terminal?: unknown) =>
			describeFullJournal({
				staying: rows.map((row) => ({ ...row, terminal })) as never[],
				journalBytes: 100_000,
				repairedBytes: 100_000,
				neededBytes: 1_000,
				limit: 98_000,
				newReceiptLimit: 98_000,
				hardLimit,
				closingSession: () => PARENT,
				alreadyClosed: () => false,
				repairs: [],
				repairKnowsMore: false,
			});
		// 50 closes and one answer take 51 KiB.
		expect(advice(100_000 + 51 * 1024)).toContain(
			'Next step for session "architect", phase 1 (50 receipts, ',
		);
		expect(advice(100_000 + 51 * 1024 - 1)).toContain('No supported step');
		// An answer that the gate accepts needs no space again.
		const at = '2026-01-01T00:00:00.000Z';
		const applied = { outcome: 'applied', committed_at: at };
		expect(advice(100_000 + 50 * 1024, applied)).toContain('Next step');
		expect(advice(100_000 + 50 * 1024 - 1, applied)).toContain(
			'No supported step',
		);
		for (const open of [
			{ outcome: 'violated', committed_at: at },
			{ outcome: 'ignored', committed_at: at },
		]) {
			expect(advice(100_000 + 51 * 1024 - 1, open)).toContain(
				'No supported step',
			);
		}
	});

	test('a repair that waits for its recall needs the recall first, and space for it', () => {
		const row = (phase: number, trace: number, session_id = PARENT) => ({
			trace_id: `trace-${phase}-${trace}`,
			entry_id: 'entry',
			session_id,
			phase: `Phase ${phase}: Work`,
			critical: true,
		});
		const waiting = (phase: string, session_id = PARENT) =>
			({
				phase,
				session_id,
				task_id: '2.1',
				repair_id: `repair of ${phase}`,
			}) as never;
		const advice = (repairs: never[], hardLimit: number, needed = 1) =>
			describeFullJournal({
				staying: [
					row(1, 1),
					row(1, 2),
					row(2, 1),
					row(2, 2, 'second'),
				] as never[],
				journalBytes: 100_000,
				repairedBytes: 100_000,
				neededBytes: needed,
				limit: 100_000,
				newReceiptLimit: 100_000,
				hardLimit,
				closingSession: ({ session_id }) => session_id,
				alreadyClosed: () => false,
				repairs,
				repairKnowsMore: false,
			});
		// Ten KiB for the recall, one for the answer and one for the close.
		const first = [waiting('Phase 1: Work')];
		expect(advice(first, 100_000 + 12 * 1024)).toContain(
			'phase 1 (2 receipts, 218 bytes): in that session run knowledge_recall with a comprehensive query and repair_re_evaluation {"repair_id":"repair of Phase 1: Work","phase":"Phase 1","task_id":"2.1","scope_complete":true}, answer',
		);
		expect(advice(first, 100_000 + 12 * 1024 - 1)).toContain(
			'Next step for session "second", phase 2',
		);
		// A repair in another phase of the session counts too: the application
		// gate reads all of them. Its recall is named once.
		const all = advice(
			[waiting('Phase 3: Work'), waiting('Phase 9: Work', 'second')],
			200_000,
			400,
		);
		expect(all).toContain(
			'218 bytes): in that session run knowledge_recall with a comprehensive query and repair_re_evaluation {"repair_id":"repair of Phase 3: Work"',
		);
		expect(all).toContain(
			'Do the same for: session "architect", phase 2 (1 receipts, 109 bytes); session "second", phase 2 (1 receipts, 106 bytes), for which you first run knowledge_recall with a comprehensive query and repair_re_evaluation {"repair_id":"repair of Phase 9: Work"',
		);
		expect(all.match(/run knowledge_recall/g)).toHaveLength(2);
		expect(
			advice([waiting('Phase 1: Work', 'other')], 200_000, 400),
		).not.toContain('knowledge_recall');
	});

	test('the text stays short, and the values of a recall stay whole', () => {
		const session_id = `\u202e${'s'.repeat(50_000)}`;
		const task_id = 't'.repeat(200);
		const repairs = Array.from({ length: 8 }, (_, index) => ({
			phase: index === 0 ? 'Bootstrap' : `Phase ${index}: ${'x'.repeat(500)}`,
			session_id,
			task_id,
			repair_id: `repair-${index}`,
		}));
		const advice = (phase_id: number | undefined) =>
			describeFullJournal({
				staying: [
					{ trace_id: 'trace', entry_id: 'entry', session_id, phase_id },
				] as never[],
				journalBytes: 100_000,
				repairedBytes: 100_000,
				neededBytes: 1,
				limit: 100_000,
				newReceiptLimit: 100_000,
				hardLimit: 1_000_000,
				closingSession: (row) => row.session_id,
				alreadyClosed: () => false,
				repairs: repairs as never[],
				repairKnowsMore: false,
			});
		const step = advice(1);
		const stuck = advice(undefined);
		for (const text of [step, stuck]) {
			expect(text).toContain(`session "?${'s'.repeat(100)}`);
			expect(text).not.toContain('\u202e');
			expect(text.length).toBeLessThan(4_000);
		}
		expect(stuck).toContain('The largest group belongs to session "?s');
		const recalls = [...step.matchAll(/repair_re_evaluation (\{.*?\})/g)];
		// An old label without a number matches only itself.
		expect(recalls.map(([, proof]) => JSON.parse(proof as string))).toEqual(
			['Bootstrap', 'Phase 1', 'Phase 2', 'Phase 3', 'Phase 4'].map(
				(phase, index) => ({
					repair_id: `repair-${index}`,
					phase,
					task_id,
					scope_complete: true,
				}),
			),
		);
		expect(step).toContain(
			'run repair_knowledge_receipt_ledger again for the 3 recalls that this text does not list, answer',
		);
	});

	test('names the parent session, and that step frees the journal', async () => {
		const directory = phaseProject('receipt-4364-child-advice-');
		await show(directory, {
			trace_id: 'own',
			phase: PHASE,
			phase_id: 1,
			exposure_kind: 'architect_directive',
		});
		for (let index = 0; index < 6; index++) {
			await showChild(directory, `child-${index}`, PARENT, {
				agent: 'x'.repeat(4_000),
			});
		}
		_internals.exposureJournalBytes = journalSize(directory);
		_internals.newReceiptReserveBytes = 5_000;
		_internals.journalHighBytes = 1_000;
		_internals.journalLowBytes = 500;
		const next = () =>
			commitDisplayedMembership(directory, {
				trace_id: 'next',
				session_id: 'child-0',
				phase: PHASE,
				phase_id: 1,
				agent: 'x'.repeat(4_000),
				entries: [{ entry_id: 'entry', critical: true }],
			});

		const text = refusal(await next());
		expect(text).toContain(
			'Next step for session "architect", phase 1 (6 receipts, ',
		);
		expect(text).toContain('run phase_complete for the phase');
		expect(await completePhase(directory, PARENT)).toMatchObject({
			success: true,
		});
		expect((await repair(directory)).ok).toBe(true);
		expect((await next()).ok).toBe(true);
	});
});
