import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	_internals,
	reconcilePhaseClose,
	recordPhaseCloseIntent,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import {
	archiveText,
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
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	journalSize,
	PHASE,
	phaseProject,
	repair,
} from '../../helpers/receipt-repair-4364.js';

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

describe('a parent session closes the phase of its lane children (#4364)', () => {
	test('critical child rows leave the journal after grace, not before', async () => {
		const directory = receiptProject('receipt-4364-lane-');
		await showChild(directory, 'child', PARENT);
		await settle(directory, 0);
		await closePhase(directory);

		await settle(directory, 6);
		expect(await liveTraces(directory, 'child')).toEqual(['child-trace']);
		await settle(directory, 2);
		expect(await liveTraces(directory, 'child')).toEqual([]);
		expect(archiveText(directory)).toContain('"child-trace"');
	});

	test('without a close by the parent the row never leaves', async () => {
		const directory = receiptProject('receipt-4364-lane-open-');
		await showChild(directory, 'child', PARENT);
		await settle(directory, 400);
		expect(await liveTraces(directory, 'child')).toEqual(['child-trace']);
	});

	test('rows of every session without this proven parent stay live', async () => {
		const directory = receiptProject('receipt-4364-lane-negative-');
		await showChild(directory, 'mine', PARENT);
		await showChild(directory, 'other-parent', 'architect-2');
		await showChild(directory, 'no-parent', undefined);
		await showChild(directory, 'own-parent', 'own-parent');
		await showChild(directory, 'two-parents', PARENT);
		await showChild(directory, 'two-parents', 'architect-2', {
			trace_id: 'two-parents-later',
		});
		await showChild(directory, 'disputed', PARENT);
		await showChild(directory, 'disputed', null, { trace_id: 'disputed-2' });
		await showChild(directory, 'blank', '');
		await showChild(directory, 'grandchild', 'mine');
		await showChild(directory, 'architect-2', PARENT);
		await show(directory, {
			trace_id: 'architect-2-own',
			session_id: 'architect-2',
			exposure_kind: 'architect_directive',
			phase: 'Phase 2: Later',
		});
		await closePhase(directory);
		await settle(directory, 400);

		expect(await liveTraces(directory, 'mine')).toEqual([]);
		for (const session of [
			'other-parent',
			'no-parent',
			'own-parent',
			'disputed',
			'blank',
			'grandchild',
			'architect-2',
		]) {
			expect(await liveTraces(directory, session)).toContain(
				`${session}-trace`,
			);
		}
		expect(await liveTraces(directory, 'two-parents')).toEqual([
			'two-parents-later',
			'two-parents-trace',
		]);

		// The other named parent does not release the contradictory child either.
		await closePhase(directory, 'architect-2');
		await settle(directory, 8);
		expect(await liveTraces(directory, 'other-parent')).toEqual([]);
		expect(await liveTraces(directory, 'two-parents')).toHaveLength(2);
	});

	test('a session that closed or began to close a phase itself is no lane child', async () => {
		const directory = receiptProject('receipt-4364-lane-lifecycle-');
		await showChild(directory, 'closer', PARENT);
		await closePhase(directory, 'closer', 'Phase 2: Later', 2);
		await showChild(directory, 'starter', PARENT);
		unwrap(
			await recordPhaseCloseIntent(
				directory,
				'Phase 2: Later',
				'starter',
				undefined,
				2,
			),
		);
		await closePhase(directory);
		await settle(directory, 400);
		expect(await liveTraces(directory, 'closer')).toEqual(['closer-trace']);
		expect(await liveTraces(directory, 'starter')).toEqual(['starter-trace']);
	});

	test('architect evidence that is only in an archive file still counts', async () => {
		const directory = receiptProject('receipt-4364-lane-archived-');
		_internals.maxLiveClosedLifecycles = 0;
		await show(directory, {
			trace_id: 'shown-as-architect',
			session_id: 'was-architect',
			exposure_kind: 'architect_directive',
			phase: 'Phase 8: Old',
		});
		await show(directory, {
			trace_id: 'recalled-as-architect',
			session_id: 'was-repairer',
			exposure_kind: 'manual_recall',
			phase: 'Phase 8: Old',
		});
		await show(directory, {
			trace_id: 'unknown-kind',
			session_id: 'was-unknown',
			exposure_kind: 'legacy_unknown',
			phase: 'Phase 8: Old',
		});
		await closePhase(directory, 'was-closer', 'Phase 9: Old', 9);
		await settle(directory, 40);
		expect(archiveText(directory)).toContain('"shown-as-architect"');
		expect(archiveText(directory)).toContain('"was-closer"');
		const journal = fs.readFileSync(receiptFile(directory, JOURNAL), 'utf8');
		const architects = [
			'was-architect',
			'was-repairer',
			'was-unknown',
			'was-closer',
		];
		for (const session of architects) expect(journal).not.toContain(session);

		for (const session of [...architects, 'child']) {
			await showChild(directory, session, PARENT);
		}
		await closePhase(directory);
		await settle(directory, 400);
		for (const session of architects) {
			expect(await liveTraces(directory, session)).toEqual([
				`${session}-trace`,
			]);
		}
		expect(await liveTraces(directory, 'child')).toEqual([]);
	});
});

describe('which rows of a child the close covers (#4364)', () => {
	test('phases match by number, and by label only without a number', async () => {
		const directory = receiptProject('receipt-4364-lane-label-');
		await showChild(directory, 'renamed', PARENT, {
			phase: 'Phase 1: Old name [PENDING]',
		});
		await showChild(directory, 'label-id', PARENT, {
			phase: 'Phase 1',
			phase_id: undefined,
		});
		// The label of phase 1 on a row that carries the number of phase 2.
		await showChild(directory, 'skewed', PARENT, { phase_id: 2 });
		await showChild(directory, 'next-phase', PARENT, {
			phase: 'Phase 2: Later',
			phase_id: 2,
		});
		for (const [session, phaseId] of [
			['no-number', undefined],
			['numbered', 3],
		] as const) {
			await showChild(directory, session, PARENT, {
				phase: 'Setup',
				phase_id: phaseId,
			});
		}
		await closePhase(directory);
		await closePhase(directory, PARENT, 'Setup');
		await settle(directory, 8);

		expect(await liveTraces(directory, 'renamed')).toEqual([]);
		expect(await liveTraces(directory, 'label-id')).toEqual([]);
		expect(await liveTraces(directory, 'no-number')).toEqual([]);
		expect(await liveTraces(directory, 'skewed')).toEqual(['skewed-trace']);
		expect(await liveTraces(directory, 'next-phase')).toEqual([
			'next-phase-trace',
		]);
		expect(await liveTraces(directory, 'numbered')).toEqual(['numbered-trace']);
	});

	test('a second plan with the same phase number releases its own children', async () => {
		const directory = receiptProject('receipt-4364-lane-plans-');
		await showChild(directory, 'first', PARENT);
		const firstClose = await closePhase(directory);
		await showChild(directory, 'second', PARENT);
		await showChild(directory, 'first', PARENT, { trace_id: 'first-again' });
		// The parent's own scope is closed already, so its event is the old one.
		expect(await closePhase(directory)).toBe(firstClose);
		await settle(directory, 8);
		expect(await liveTraces(directory, 'first')).toEqual([]);
		expect(await liveTraces(directory, 'second')).toEqual([]);
	});

	test('every task of the child is closed, or only the named one', async () => {
		const directory = receiptProject('receipt-4364-lane-task-');
		for (const task of ['1.1', '1.2']) {
			await showChild(directory, 'child', PARENT, {
				trace_id: `task-${task}`,
				task_id: task,
			});
		}
		unwrap(await reconcilePhaseClose(directory, PHASE, true, PARENT, '1.1', 1));
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual(['task-1.2']);
		// The reconciliation of /swarm close uses the same path without a task.
		unwrap(
			await reconcilePhaseClose(directory, PHASE, true, PARENT, undefined, 1),
		);
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual([]);
	});

	test('an answer of the child is accepted in grace and after the archive', async () => {
		const directory = receiptProject('receipt-4364-lane-answer-');
		const answer = (trace_id: string) =>
			validateAndCommitTerminalBatch(directory, {
				trace_id,
				session_id: 'child',
				items: [{ entry_id: 'child-entry', outcome: 'applied' }],
			});
		await showChild(directory, 'child', PARENT);
		await showChild(directory, 'child', PARENT, { trace_id: 'late' });
		await closePhase(directory);
		await settle(directory, 1);
		unwrap(await answer('child-trace'));
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual([]);
		unwrap(await answer('late'));
	});
});

describe('the recorded parents survive and stay bounded (#4364)', () => {
	test('a checkpoint and a salvage keep them', async () => {
		const directory = receiptProject('receipt-4364-lane-map-');
		await showChild(directory, 'child', PARENT);
		await showChild(directory, 'two-parents', PARENT);
		await showChild(directory, 'two-parents', 'architect-2', {
			trace_id: 'two-parents-later',
		});
		const parents = { child: PARENT, 'two-parents': null };
		await settle(directory, 0);
		_internals.maxJournalRecords = 2_000;
		expect(journalRecords(directory)).toHaveLength(1);
		expect(journalRecords(directory)[0]?.session_parents).toEqual(parents);

		fs.appendFileSync(receiptFile(directory, JOURNAL), '{"torn":\n');
		unwrap(await repair(directory, { phase: 'Phase 7: Other' }));
		expect(journalRecords(directory)[0]?.session_parents).toEqual(parents);

		await closePhase(directory);
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual([]);
		expect(await liveTraces(directory, 'two-parents')).toHaveLength(2);
		// A child without live rows is forgotten, a contradiction is not.
		expect(journalRecords(directory)[0]?.session_parents).toEqual({
			'two-parents': null,
		});
	});

	test('a contradiction outlives the rows that showed it', async () => {
		const directory = receiptProject('receipt-4364-lane-sticky-');
		const noPhase = { phase: undefined, phase_id: undefined };
		await showChild(directory, 'child', PARENT, noPhase);
		await showChild(directory, 'child', 'architect-2', {
			...noPhase,
			trace_id: 'child-2',
		});
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual([]);

		await showChild(directory, 'child', PARENT, { trace_id: 'later' });
		await closePhase(directory);
		await settle(directory, 400);
		expect(await liveTraces(directory, 'child')).toEqual(['later']);
	});

	test('a child above the bound has no parent, so its row stays live', async () => {
		const directory = receiptProject('receipt-4364-lane-bound-');
		_internals.maxSessionParents = 1;
		await showChild(directory, 'child', PARENT);
		await showChild(directory, 'one-too-many', PARENT);
		await closePhase(directory);
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual([]);
		expect(await liveTraces(directory, 'one-too-many')).toEqual([
			'one-too-many-trace',
		]);
	});

	test('a full journal keeps the close of the parent; a later close goes on', async () => {
		const directory = receiptProject('receipt-4364-lane-full-');
		const children = ['child-1', 'child-2', 'child-3'];
		for (const child of children) await showChild(directory, child, PARENT);
		const before = journalSize(directory);
		await closePhase(directory, PARENT, 'Phase 5: Size', 5);
		const closeBytes = journalSize(directory) - before;
		_internals.maxJournalBytes = Math.floor(
			journalSize(directory) + closeBytes * 2.6,
		);

		const eventId = await closePhase(directory);
		const closed = journalRecords(directory).filter(
			(record) =>
				record.kind === 'phase_closed' &&
				(record.payload as { phase_id: number }).phase_id === 1,
		);
		expect(closed).toHaveLength(2);
		expect(closed[0]?.event_id).toBe(eventId);

		_internals.maxJournalBytes = 32 * 1024 * 1024;
		await closePhase(directory);
		await settle(directory, 8);
		for (const child of children) {
			expect(await liveTraces(directory, child)).toEqual([]);
		}
	});

	test('a crash before the child record: phase_complete runs again and releases', async () => {
		const directory = phaseProject('receipt-4364-lane-crash-');
		await showChild(directory, 'child', PARENT);
		expect(await completePhase(directory, PARENT)).toMatchObject({
			success: true,
		});
		// Drop the last record: the process stopped before it was written.
		const file = receiptFile(directory, JOURNAL);
		const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
		expect(JSON.parse(lines.at(-1) as string).payload.session_id).toBe('child');
		fs.writeFileSync(file, `${lines.slice(0, -1).join('\n')}\n`);
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual(['child-trace']);
		expect(await completePhase(directory, PARENT)).toMatchObject({
			success: true,
		});
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child')).toEqual([]);
	});
});
