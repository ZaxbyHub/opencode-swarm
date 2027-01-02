/**
 * Issue #4386, AC2: which dropped receipts need a block. A close belongs to one
 * task and a block covers the whole phase, so phases with an open and a finished
 * task count. In each test `control` has an open directive and must get a block.
 */
import { afterEach, expect, test } from 'bun:test';
import {
	_internals,
	commitPhaseClosed,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import {
	answerAs,
	CONTROL,
	damage,
	foreignBlocks,
	journalLines,
	showDamaged,
	showOpen,
	writeLines,
} from '../../helpers/receipt-foreign-block-4386.js';
import { PARENT, showChild } from '../../helpers/receipt-lane-child-4364.js';
import {
	compact,
	receiptProject,
	resetReceiptFixture,
	show,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import { PHASE, repair } from '../../helpers/receipt-repair-4364.js';

afterEach(resetReceiptFixture);

const named = (...sessions: string[]): string[] =>
	sessions.map((session) => `${session}/${PHASE}`).sort();

/** Show `entry` once for each task of phase 1. */
async function showTasks(
	directory: string,
	session: string,
	entries = ['entry', 'entry'],
): Promise<void> {
	for (const [index, entry_id] of entries.entries()) {
		await showOpen(directory, session, {
			trace_id: `${session}-${index + 1}`,
			task_id: `1.${index + 1}`,
			entries: [{ entry_id, critical: true }],
		});
	}
}

const close = async (directory: string, session: string, task?: string) =>
	unwrap(await commitPhaseClosed(directory, PHASE, session, task, 1));

/** Run `work` after a line that is damaged then, and repair. */
async function dropped(
	work: (directory: string) => Promise<void>,
): Promise<string> {
	const directory = receiptProject('receipt-4386-scope-');
	await showDamaged(directory);
	await work(directory);
	await showOpen(directory, CONTROL);
	damage(directory);
	unwrap(await repair(directory));
	return directory;
}

test('answered and closed directives need no block', async () => {
	const directory = await dropped(async (project) => {
		for (const session of ['answered', 'closed', 'both']) {
			await showTasks(project, session);
		}
		await answerAs(project, 'answered', 'answered-1');
		await close(project, 'closed');
		await answerAs(project, 'both', 'both-1');
		await close(project, 'both');
	});
	expect(foreignBlocks(directory)).toEqual(named(CONTROL));
});

test('an answer and a close of a kept receipt count, also in dropped lines', async () => {
	const directory = receiptProject('receipt-4386-kept-');
	await showOpen(directory, 'answered');
	await showOpen(directory, 'answered-before', { trace_id: 'early' });
	await answerAs(directory, 'answered-before', 'early');
	await showDamaged(directory);
	await showOpen(directory, 'answered-before', { trace_id: 'late' });
	await answerAs(directory, 'answered');
	await showOpen(directory, CONTROL);
	damage(directory);
	unwrap(await repair(directory));
	expect(foreignBlocks(directory)).toEqual(named(CONTROL));
});

test('one closed or answered task does not cover an open one', async () => {
	const directory = await dropped(async (project) => {
		await showTasks(project, 'one-closed');
		await close(project, 'one-closed', '1.1');
		await showTasks(project, 'one-answered', ['entry', 'another']);
		await answerAs(project, 'one-answered', 'one-answered-1');
		// The answer of a closed task does not count for the open one.
		await showTasks(project, 'closed-answer');
		await answerAs(project, 'closed-answer', 'closed-answer-1');
		await close(project, 'closed-answer', '1.1');
		// An old answer does not cover a later violation.
		await showTasks(project, 'violated');
		await answerAs(project, 'violated', 'violated-1');
		const base = _internals.nowMs();
		_internals.nowMs = () => base + 1_000;
		await answerAs(project, 'violated', 'violated-2', 'violated');
	});
	expect(foreignBlocks(directory)).toEqual(
		named('one-closed', 'one-answered', 'closed-answer', 'violated', CONTROL),
	);
});

test('a row with another phase number counts with its exact label only', async () => {
	const nextPhase = (directory: string, session: string, label: string) =>
		showOpen(directory, session, {
			trace_id: `${session}-${label}`,
			phase: label,
			phase_id: 2,
		});
	const directory = await dropped(async (project) => {
		// All are answered where a close of phase 1 or 2 can see them.
		await showOpen(project, 'answered-twice');
		await answerAs(project, 'answered-twice');
		await nextPhase(project, 'answered-twice', PHASE);
		await answerAs(project, 'answered-twice', `answered-twice-${PHASE}`);
		// The later close of phase 2 answered both rows, and only the answer of
		// one label is there when phase 1 closes with the other label.
		await nextPhase(project, 'two-labels', 'Phase 1: Old');
		await nextPhase(project, 'two-labels', 'Phase 1: New');
		await answerAs(project, 'two-labels', 'two-labels-Phase 1: New');
	});
	expect(foreignBlocks(directory)).toEqual(
		[...named(CONTROL), 'two-labels/Phase 1: New'].sort(),
	);
});

test('lane children need no block, sessions without a proven parent do', async () => {
	const directory = await dropped(async (project) => {
		await showChild(project, 'child', PARENT);
		await showChild(project, 'contradicted', PARENT);
		await showChild(project, 'contradicted', 'another-parent', {
			trace_id: 'contradicted-2',
		});
		await showChild(project, 'unknown-parent', undefined);
		// It has gates of its own, although a parent is known.
		await showChild(project, 'architect-child', PARENT);
		await showOpen(project, 'architect-child', { trace_id: 'own-gate' });
	});
	expect(foreignBlocks(directory)).toEqual(
		named('contradicted', 'unknown-parent', 'architect-child', CONTROL),
	);
});

test('open directives without a phase number are only reported', async () => {
	const directory = receiptProject('receipt-4386-unnumbered-');
	const noNumber = { phase_id: undefined };
	await showDamaged(directory);
	await showOpen(directory, 'no-phase', { ...noNumber, phase: undefined });
	await showOpen(directory, 'no-number', { ...noNumber, phase: 'cleanup' });
	await showOpen(directory, 'done', { ...noNumber, phase: 'cleanup' });
	await answerAs(directory, 'done');
	// An answer under one label does not resolve another label.
	await showOpen(directory, 'two-labels', { ...noNumber, phase: 'cleanup' });
	await showOpen(directory, 'two-labels', {
		...noNumber,
		trace_id: 'answered',
		phase: 'misc',
	});
	await answerAs(directory, 'two-labels', 'answered');
	await showOpen(directory, 'not-critical', {
		...noNumber,
		phase: undefined,
		entries: [{ entry_id: 'entry', critical: false }],
	});
	damage(directory);
	const repaired = unwrap(await repair(directory));
	expect(foreignBlocks(directory)).toEqual([]);
	expect(repaired).toMatchObject({
		unblocked_scopes: [
			{ session_id: 'no-phase' },
			{ session_id: 'no-number', phase: 'cleanup' },
			{ session_id: 'two-labels', phase: 'cleanup' },
		],
		unblocked_scopes_total: 3,
	});
	expect(repaired.dropped_scopes).toBeUndefined();
	expect(repaired.salvage_note).toContain(
		'without a phase number, of: session "no-phase", no phase; session "no-number", phase "cleanup"; session "two-labels", phase "cleanup". No phase close waits',
	);
});

test('the report of directives without a phase number is bounded', async () => {
	const directory = receiptProject('receipt-4386-unnumbered-many-');
	await showDamaged(directory);
	for (let index = 0; index < 22; index++) {
		await showOpen(directory, `session-${index}-${'x'.repeat(300)}`, {
			phase: undefined,
			phase_id: undefined,
		});
	}
	damage(directory);
	const repaired = unwrap(await repair(directory));
	expect(repaired.unblocked_scopes).toHaveLength(20);
	expect(repaired.unblocked_scopes_total).toBe(22);
	expect(repaired.unblocked_scopes?.[0]?.session_id.length).toBeLessThan(140);
	expect(repaired.salvage_note).toContain('and 2 more. No phase close waits');
});

test('receipts that stop no phase close need no block', async () => {
	const directory = await dropped(async (project) => {
		await showOpen(project, 'no-phase', {
			phase: undefined,
			phase_id: undefined,
		});
		await showOpen(project, 'no-number', {
			phase: 'cleanup',
			phase_id: undefined,
		});
		await showOpen(project, 'not-critical', {
			entries: [{ entry_id: 'entry', critical: false }],
		});
		await show(project, { trace_id: 'plain', session_id: 'plain' });
	});
	expect(foreignBlocks(directory)).toEqual(named(CONTROL));
});

test('repeated lines bring no finished directive back', async () => {
	const directory = receiptProject('receipt-4386-repeated-');
	await showOpen(directory, 'answered');
	await answerAs(directory, 'answered');
	await showOpen(directory, 'closed');
	await close(directory, 'closed');
	const kept = journalLines(directory);
	await showDamaged(directory);
	await showOpen(directory, CONTROL);
	damage(directory);
	writeLines(directory, [...journalLines(directory), ...kept]);
	unwrap(await repair(directory));
	expect(foreignBlocks(directory)).toEqual(named(CONTROL));
});

test('a checkpoint after a damaged first line gives its open directives', async () => {
	const directory = receiptProject('receipt-4386-checkpoint-');
	await showOpen(directory, CONTROL);
	await showOpen(directory, 'answered');
	await answerAs(directory, 'answered');
	await showChild(directory, 'child', PARENT);
	// A child that closes a task itself has gates of its own.
	await showChild(directory, 'closing-child', PARENT);
	await close(directory, 'closing-child', '9.9');
	_internals.maxJournalRecords = 1;
	await compact(directory);
	const [checkpoint] = journalLines(directory);
	writeLines(directory, ['{"lost":"line"}', checkpoint]);
	_internals.maxJournalRecords = 2_000;
	const repaired = unwrap(await repair(directory));
	expect(repaired.salvage_through_seq).toBe(0);
	expect(foreignBlocks(directory)).toEqual(named(CONTROL, 'closing-child'));
});

test('an older checkpoint after the damage takes nothing away', async () => {
	const directory = receiptProject('receipt-4386-older-checkpoint-');
	const rewrite = async (): Promise<string[]> => {
		_internals.maxJournalRecords = 1;
		await compact(directory);
		_internals.maxJournalRecords = 2_000;
		return journalLines(directory);
	};
	await showOpen(directory, 'answered');
	const older = await rewrite();
	await answerAs(directory, 'answered');
	await rewrite();
	await showDamaged(directory);
	await showOpen(directory, CONTROL);
	damage(directory);
	// The older file was written over the end of the newer one.
	writeLines(directory, [...journalLines(directory), ...older]);
	unwrap(await repair(directory));
	expect(foreignBlocks(directory)).toEqual(named(CONTROL));
});

test('a dropped line whose hash does not match is not used', async () => {
	const directory = receiptProject('receipt-4386-hash-');
	await showDamaged(directory);
	await showOpen(directory, 'real-name');
	await showOpen(directory, CONTROL);
	damage(directory);
	writeLines(
		directory,
		journalLines(directory).map((line) =>
			line.replaceAll('real-name', 'fake-name'),
		),
	);
	unwrap(await repair(directory));
	expect(foreignBlocks(directory)).toEqual(named(CONTROL));
});
