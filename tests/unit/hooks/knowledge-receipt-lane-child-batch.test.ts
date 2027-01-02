/**
 * Issue #4364, AC4: one write closes a phase for the parent and all its lane
 * children, so the receipt lock is not held for one sync per child.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	_internals,
	commitPhaseClosed,
	reconcilePhaseClose,
	recordPhaseCloseIntent,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import {
	closePhase,
	journalRecords,
	liveTraces,
	PARENT,
	settle,
	showChild,
} from '../../helpers/receipt-lane-child-4364.js';
import {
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
	receiptFiles,
	refusal,
	repair,
	writePlan,
} from '../../helpers/receipt-repair-4364.js';

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

const names = (count: number): string[] =>
	Array.from({ length: count }, (_, index) => `child-${index}`);

async function withChildren(directory: string, count: number): Promise<void> {
	for (const child of names(count)) await showChild(directory, child, PARENT);
}

/** Record the lines of every append from now on. */
function watchAppends(): string[][] {
	const original = _internals.appendFsynced;
	const appends: string[][] = [];
	_internals.appendFsynced = async (filePath, text) => {
		appends.push(text.trimEnd().split('\n'));
		await original(filePath, text);
	};
	return appends;
}

const closesOfPhase1 = (directory: string) =>
	journalRecords(directory).filter(
		(record) =>
			record.kind === 'phase_closed' &&
			(record.payload as { phase_id: number }).phase_id === 1,
	);

const closeParent = async (directory: string) =>
	unwrap(await commitPhaseClosed(directory, PHASE, PARENT, undefined, 1));

describe('the close of a phase with many lane children (#4364)', () => {
	test('is one append with one record per child, the own close first', async () => {
		const directory = receiptProject('receipt-4364-batch-');
		await withChildren(directory, 12);
		const appends = watchAppends();

		const closed = await closeParent(directory);

		expect(appends).toHaveLength(1);
		const records = (appends[0] as string[]).map((line) => JSON.parse(line));
		expect(records).toHaveLength(13);
		expect(records[0].event_id).toBe(closed.event_id);
		expect(records.map((record) => record.payload.session_id)).toEqual([
			PARENT,
			...names(12),
		]);
		expect(closed).not.toHaveProperty('skipped_child_closes');
		// The next read checks the whole chain.
		await settle(directory, 8);
		for (const child of names(12)) {
			expect(await liveTraces(directory, child)).toEqual([]);
		}
	});

	test('a second close without new rows writes nothing', async () => {
		const directory = receiptProject('receipt-4364-batch-again-');
		await withChildren(directory, 2);
		const first = await closePhase(directory);
		const appends = watchAppends();
		expect(await closePhase(directory)).toBe(first);
		expect(appends).toEqual([]);
	});

	test('the tasks of one session are closed in one append too', async () => {
		const directory = receiptProject('receipt-4364-batch-tasks-');
		for (const task_id of ['1.1', '1.2', '1.3']) {
			await show(directory, {
				trace_id: `task-${task_id}`,
				phase: PHASE,
				phase_id: 1,
				task_id,
				exposure_kind: 'architect_directive',
				entries: [{ entry_id: 'entry', critical: true }],
			});
		}
		const appends = watchAppends();
		unwrap(
			await recordPhaseCloseIntent(directory, PHASE, PARENT, undefined, 1),
		);
		await closeParent(directory);
		expect(appends.map((lines) => lines.length)).toEqual([3, 3]);
		await settle(directory, 8);
		expect(await liveTraces(directory, PARENT)).toEqual([]);
	});

	test('the batch stops at a whole line, and the result counts the rest', async () => {
		const directory = receiptProject('receipt-4364-batch-cut-');
		await withChildren(directory, 5);
		const before = journalSize(directory);
		await closePhase(directory, PARENT, 'Phase 5: Size', 5);
		const closeBytes = journalSize(directory) - before;
		_internals.maxJournalBytes = Math.floor(
			journalSize(directory) + closeBytes * 3.6,
		);

		const closed = await closeParent(directory);

		expect(closesOfPhase1(directory)).toHaveLength(3);
		expect(closed.skipped_child_closes).toBe(3);
		// `/swarm close` gets the number through this call.
		const reconcile = () =>
			reconcilePhaseClose(directory, PHASE, true, PARENT, undefined, 1);
		expect(await reconcile()).toEqual({
			ok: true,
			reconciled: true,
			skipped_child_closes: 3,
		});
		expect(journalSize(directory)).toBeLessThanOrEqual(
			_internals.maxJournalBytes,
		);
		_internals.maxJournalBytes = 32 * 1024 * 1024;
		expect(await closeParent(directory)).toEqual({
			ok: true,
			event_id: closed.event_id,
		});
		expect(closesOfPhase1(directory)).toHaveLength(6);
		expect(await reconcile()).toEqual({ ok: true, reconciled: true });
	});

	test('without room for the own close nothing is written', async () => {
		const directory = receiptProject('receipt-4364-batch-none-');
		await withChildren(directory, 3);
		_internals.maxJournalBytes = journalSize(directory) + 100;
		const before = receiptFiles(directory);
		expect(
			refusal(await commitPhaseClosed(directory, PHASE, PARENT, undefined, 1)),
		).toContain('size limit');
		expect(receiptFiles(directory)).toEqual(before);
	});

	test('phase_complete warns about skipped children, and its advice works', async () => {
		const directory = phaseProject('receipt-4364-batch-warn-');
		const count = 8;
		await withChildren(directory, count);
		const before = journalSize(directory);
		await closePhase(directory, PARENT, 'Phase 5: Size', 5);
		const closeBytes = journalSize(directory) - before;
		// History that only a repair moves, then room for the intent and two closes.
		for (let index = 0; index < 4; index++) {
			await show(directory, {
				trace_id: `history-${index}`,
				agent: 'x'.repeat(4_000),
			});
		}
		_internals.maxJournalBytes = Math.floor(
			journalSize(directory) + closeBytes * 3.9,
		);

		const closed = await completePhase(directory, PARENT);

		expect(closed).toMatchObject({ success: true });
		const skipped = count + 1 - closesOfPhase1(directory).length;
		expect(skipped).toBeGreaterThan(0);
		expect(closed.warnings as string[]).toContainEqual(
			expect.stringContaining(
				`The receipt journal is full: ${skipped} phase close(s) for delegated child sessions were not recorded`,
			),
		);
		expect(closed.warnings as string[]).toContainEqual(
			expect.stringContaining('Repeat both steps if the warning stays.'),
		);

		_internals.journalHighBytes = 1_000;
		_internals.journalLowBytes = 500;
		unwrap(await repair(directory));
		const again = await completePhase(directory, PARENT);
		expect(again).toMatchObject({ success: true });
		expect(JSON.stringify(again.warnings)).not.toContain('journal is full');
		await settle(directory, 8);
		for (const child of names(count)) {
			expect(await liveTraces(directory, child)).toEqual([]);
		}
	});
});

test('after /swarm close, skipped child receipts stay until a later plan closes the phase (#4364)', async () => {
	const directory = phaseProject('receipt-4364-after-close-');
	await withChildren(directory, 4);
	for (let index = 0; index < 4; index++) {
		await show(directory, {
			trace_id: `history-${index}`,
			agent: 'x'.repeat(4_000),
		});
	}
	_internals.maxJournalBytes = journalSize(directory) + 600;
	expect(
		unwrap(
			await reconcilePhaseClose(directory, PHASE, true, PARENT, undefined, 1),
		).skipped_child_closes,
	).toBe(4);

	_internals.journalHighBytes = 1_000;
	_internals.journalLowBytes = 500;
	unwrap(await repair(directory));
	expect(await liveTraces(directory, 'history-0')).toEqual([]);
	await settle(directory, 400);
	for (const child of names(4)) {
		expect(await liveTraces(directory, child)).toEqual([`${child}-trace`]);
	}

	writePlan(directory, 'Next plan');
	expect(await completePhase(directory, PARENT)).toMatchObject({
		success: true,
	});
	await settle(directory, 8);
	for (const child of names(4)) {
		expect(await liveTraces(directory, child)).toEqual([]);
	}
});

describe('how long the parent of a child is kept (#4364)', () => {
	const parents = (directory: string) =>
		journalRecords(directory)[0]?.session_parents;

	test('a second parent after the close is still a contradiction', async () => {
		const directory = receiptProject('receipt-4364-kept-parent-');
		await showChild(directory, 'child', PARENT);
		await closePhase(directory);
		// The row is closed and recent, so it is still live.
		await settle(directory, 1);
		expect(await liveTraces(directory, 'child')).toEqual(['child-trace']);
		expect(parents(directory)).toEqual({ child: PARENT });
		await showChild(directory, 'next-child', PARENT);
		await settle(directory, 1);
		expect(parents(directory)).toEqual({
			child: PARENT,
			'next-child': PARENT,
		});

		await showChild(directory, 'child', 'architect-2', { trace_id: 'later' });
		await closePhase(directory, 'architect-2');
		await closePhase(directory);
		await settle(directory, 400);
		expect(await liveTraces(directory, 'child')).toEqual(['later']);
		expect(parents(directory)).toEqual({ child: null });
	});

	test('with no space a new child replaces the oldest one without gate rows', async () => {
		const directory = receiptProject('receipt-4364-replace-');
		_internals.maxSessionParents = 3;
		await showChild(directory, 'torn', PARENT);
		await showChild(directory, 'torn', 'architect-2', { trace_id: 'torn-2' });
		for (const child of ['old', 'middle']) {
			await showChild(directory, child, PARENT);
		}
		await closePhase(directory);
		await showChild(directory, 'open-1', PARENT);
		await showChild(directory, 'open-2', PARENT);
		// Now a contradiction and two open children fill the space.
		await showChild(directory, 'refused', PARENT);
		await closePhase(directory);
		await settle(directory, 400);

		expect(await liveTraces(directory, 'open-1')).toEqual([]);
		expect(await liveTraces(directory, 'open-2')).toEqual([]);
		expect(await liveTraces(directory, 'refused')).toEqual(['refused-trace']);
		expect((await liveTraces(directory, 'torn')).sort()).toEqual([
			'torn-2',
			'torn-trace',
		]);
		expect(parents(directory)).toEqual({ torn: null });
	});

	for (const rewrite of [false, true]) {
		test(`a parent that was refused makes a later one a contradiction, ${rewrite ? 'with' : 'without'} a rewrite between them`, async () => {
			const directory = receiptProject('receipt-4364-refused-parent-');
			_internals.maxSessionParents = 1;
			await showChild(directory, 'first', PARENT);
			await showChild(directory, 'child', 'architect-a', {
				trace_id: 'under-a',
			});
			await closePhase(directory);
			if (rewrite) await settle(directory, 8);
			await showChild(directory, 'child', 'architect-b', {
				trace_id: 'under-b',
			});
			await closePhase(directory, 'architect-b');
			await closePhase(directory, 'architect-a');
			await settle(directory, 400);
			expect(await liveTraces(directory, 'child')).toEqual([
				'under-a',
				'under-b',
			]);
			expect(parents(directory)).toEqual({ child: null });
		});
	}

	test('a parent that is recorded after the close of older rows counts', async () => {
		const directory = receiptProject('receipt-4364-later-parent-');
		_internals.maxSessionParents = 1;
		await showChild(directory, 'first', PARENT);
		await showChild(directory, 'child', PARENT);
		await closePhase(directory, 'child');
		await closePhase(directory);
		await showChild(directory, 'child', PARENT, {
			trace_id: 'later',
			phase: 'Phase 2: Later',
			phase_id: 2,
		});
		await settle(directory, 0);
		expect(parents(directory)).toEqual({ child: PARENT });
	});

	test('a load reads the gate rows once for all new children', async () => {
		const directory = receiptProject('receipt-4364-parent-cost-');
		_internals.maxSessionParents = 2;
		for (const child of names(8)) await showChild(directory, child, PARENT);
		const original = _internals.buildParentIndex;
		let builds = 0;
		_internals.buildParentIndex = (state) => {
			builds++;
			return original(state);
		};
		expect(await liveTraces(directory, 'child-7')).toEqual(['child-7-trace']);
		expect(builds).toBe(1);
	});

	test('a lower limit also holds for the parents of a rewritten journal', async () => {
		const directory = receiptProject('receipt-4364-lower-limit-');
		for (const child of names(3)) await showChild(directory, child, PARENT);
		await settle(directory, 0);
		_internals.maxSessionParents = 1;
		await settle(directory, 0);
		expect(parents(directory)).toEqual({ 'child-0': PARENT });
		await closePhase(directory);
		await settle(directory, 8);
		expect(await liveTraces(directory, 'child-0')).toEqual([]);
		expect(await liveTraces(directory, 'child-2')).toEqual(['child-2-trace']);
	});

	test('within one load a close frees the place of a child for a new one', async () => {
		const directory = receiptProject('receipt-4364-place-');
		_internals.maxSessionParents = 1;
		await showChild(directory, 'old', PARENT);
		await closePhase(directory);
		await showChild(directory, 'new', PARENT);
		const original = _internals.buildParentIndex;
		const sizes: number[] = [];
		_internals.buildParentIndex = (state) => {
			sizes.push(state.sessionParents.size);
			return original(state);
		};
		await liveTraces(directory, 'new');
		// The load meets both children, with the close between them.
		expect(sizes).toEqual([0, 1]);
		await settle(directory, 0);
		expect(parents(directory)).toEqual({ new: PARENT });
	});

	test('critical rows without a phase free their place, a contradiction does not', async () => {
		const directory = receiptProject('receipt-4364-no-phase-');
		_internals.maxSessionParents = 2;
		const noPhase = { phase: undefined, phase_id: undefined };
		await showChild(directory, 'torn', PARENT, noPhase);
		await showChild(directory, 'torn', 'architect-2', {
			...noPhase,
			trace_id: 'torn-2',
		});
		await showChild(directory, 'old', PARENT, noPhase);
		await showChild(directory, 'new', PARENT);
		await settle(directory, 0);
		expect(parents(directory)).toEqual({ torn: null, new: PARENT });
	});

	test('a new child never replaces a contradiction', async () => {
		const directory = receiptProject('receipt-4364-keep-torn-');
		_internals.maxSessionParents = 1;
		await showChild(directory, 'torn', PARENT);
		await showChild(directory, 'torn', 'architect-2', { trace_id: 'torn-2' });
		await closePhase(directory, 'torn');
		await showChild(directory, 'new', PARENT);
		await closePhase(directory);
		await settle(directory, 400);
		expect(await liveTraces(directory, 'new')).toEqual(['new-trace']);
		expect(parents(directory)).toEqual({ torn: null });
	});

	test('children without gate rows use at most half of the space', async () => {
		const directory = receiptProject('receipt-4364-half-space-');
		_internals.maxSessionParents = 4;
		for (const child of ['old', 'middle', 'new']) {
			await showChild(directory, child, PARENT);
		}
		await closePhase(directory);
		await settle(directory, 1);
		expect(parents(directory)).toEqual({ middle: PARENT, new: PARENT });

		// Two children with gate rows take that half, and nothing is left.
		await showChild(directory, 'open-1', PARENT);
		await showChild(directory, 'open-2', PARENT);
		await settle(directory, 1);
		expect(parents(directory)).toEqual({ 'open-1': PARENT, 'open-2': PARENT });
	});
});
