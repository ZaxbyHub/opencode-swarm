/**
 * Issue #4386, AC3: a repair that drops the record of an older block keeps that
 * phase and session blocked. Blocks also outlive compaction and later repairs.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	_internals,
	type ReceiptRepairUncertainty,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import {
	answerAs,
	blocks,
	corruptLineWith,
	damage,
	foreignBlocks,
	journalLines,
	showDamaged,
	showOpen,
	writeLines,
} from '../../helpers/receipt-foreign-block-4386.js';
import { settle } from '../../helpers/receipt-lane-child-4364.js';
import {
	compact,
	receiptProject,
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	PHASE,
	phaseProject,
	repair,
} from '../../helpers/receipt-repair-4364.js';
import {
	recall,
	writeLesson,
} from '../../helpers/receipt-repair-tools-4364.js';

const OTHER = 'session-2';
const SHUT = { success: false, reason: 'DIRECTIVE_GATE_FAILED_CLOSED' };

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

/** The same block after a later repair, which starts its time again. */
const sameBlock = (block: ReceiptRepairUncertainty) => ({
	...block,
	installed_at: expect.any(String),
});

/** `OTHER` repaired the journal itself and made no recall after it. */
async function withOlderBlock(
	directory: string,
	task_id?: string,
): Promise<void> {
	await showDamaged(directory);
	damage(directory);
	unwrap(await repair(directory, { session_id: OTHER, task_id }));
	expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
}

const endBlock = async (directory: string): Promise<void> => {
	const [{ repair_id, phase }] = blocks(directory);
	await recall(directory, { repair_id, phase, scope_complete: true }, OTHER);
	expect(foreignBlocks(directory)).toEqual([]);
};

/** Damage the first line, so that the repair can keep no record. */
function damageFirstLine(directory: string): void {
	const [first, ...others] = journalLines(directory);
	writeLines(directory, [`#${first.slice(1)}`, ...others]);
}

describe('the record of an older block is dropped (#4386)', () => {
	test('the phase stays shut, and the repair id of the block still works', async () => {
		const directory = phaseProject('receipt-4386-older-');
		writeLesson(directory);
		await withOlderBlock(directory);
		const [older] = blocks(directory);
		damageFirstLine(directory);
		const repaired = unwrap(await repair(directory));

		expect(await completePhase(directory, OTHER)).toMatchObject(SHUT);
		expect(blocks(directory)).toContainEqual(sameBlock(older));
		expect(repaired.dropped_scopes).toEqual([
			{ session_id: OTHER, phase: PHASE },
		]);
		const { repair_id, phase } = older;
		expect(
			await recall(
				directory,
				{ repair_id, phase, scope_complete: true },
				OTHER,
			),
		).toMatchObject({ total: 1 });
		expect(foreignBlocks(directory)).toEqual([]);
	});

	test('a block of one task stays as it is', async () => {
		const directory = receiptProject('receipt-4386-task-');
		await withOlderBlock(directory, '1.2');
		const [older] = blocks(directory);
		expect(older.task_id).toBe('1.2');
		damageFirstLine(directory);
		unwrap(await repair(directory));
		expect(blocks(directory)).toContainEqual(sameBlock(older));
	});

	test('a dropped checkpoint gives its blocks', async () => {
		const directory = receiptProject('receipt-4386-in-checkpoint-');
		await withOlderBlock(directory);
		const [older] = blocks(directory);
		_internals.maxJournalRecords = 1;
		await compact(directory);
		const lines = journalLines(directory);
		expect(lines).toHaveLength(1);
		writeLines(directory, ['{"lost":"line"}', ...lines]);
		unwrap(await repair(directory));
		expect(blocks(directory)).toContainEqual(sameBlock(older));
	});

	test('the same session gets its older block back, not a second one', async () => {
		const directory = receiptProject('receipt-4386-same-');
		await withOlderBlock(directory);
		const [older] = blocks(directory);
		damageFirstLine(directory);
		// Another label of the same phase number.
		const again = unwrap(
			await repair(directory, { session_id: OTHER, phase: 'Phase 1' }),
		);
		expect(again.repair_id).toBe(older.repair_id);
		expect(again.dropped_scopes).toBeUndefined();
		expect(blocks(directory)).toEqual([sameBlock(older)]);
	});

	test('a block that a recall ended does not come back', async () => {
		const directory = receiptProject('receipt-4386-ended-');
		await withOlderBlock(directory);
		await endBlock(directory);
		damageFirstLine(directory);
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toEqual([]);
	});

	test('a repeated record does not set an ended block again', async () => {
		const directory = receiptProject('receipt-4386-again-');
		await withOlderBlock(directory);
		const installed = journalLines(directory).at(-1) as string;
		expect(installed).toContain('"repair_uncertainty_installed"');
		await endBlock(directory);
		await showDamaged(directory);
		damage(directory);
		writeLines(directory, [...journalLines(directory), installed]);
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toEqual([]);
	});

	test('a kept block whose end was dropped stays', async () => {
		const directory = receiptProject('receipt-4386-lost-end-');
		await withOlderBlock(directory);
		const [older] = blocks(directory);
		await showOpen(directory, 'between');
		await endBlock(directory);
		corruptLineWith(directory, '"between-trace"');
		unwrap(await repair(directory));
		expect(blocks(directory)).toContainEqual(sameBlock(older));
	});
});

describe('the block of another session stays (#4386)', () => {
	async function withForeignBlock(prefix: string): Promise<string> {
		const directory = receiptProject(prefix);
		await showDamaged(directory);
		await showOpen(directory, OTHER);
		damage(directory);
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
		return directory;
	}

	test('after a rewrite of the journal and a year of retention', async () => {
		const directory = await withForeignBlock('receipt-4386-retention-');
		const before = blocks(directory);
		await showOpen(directory, 'settled');
		await answerAs(directory, 'settled');
		await settle(directory, 400);
		expect(journalLines(directory)).toHaveLength(1);
		expect(blocks(directory)).toEqual(before);
	});

	for (const { name, harm } of [
		{
			name: 'that keeps its record',
			harm: async (directory: string) => {
				await showDamaged(directory);
				// It needs no second block for this.
				await showOpen(directory, OTHER, { trace_id: 'again' });
				damage(directory);
			},
		},
		{
			name: 'that drops its record',
			harm: async (directory: string) => damageFirstLine(directory),
		},
	]) {
		test(`after a second repair ${name}`, async () => {
			const directory = await withForeignBlock('receipt-4386-second-');
			const before = blocks(directory);
			await harm(directory);
			const second = unwrap(await repair(directory, { session_id: 'third' }));
			expect(second.status).toBe('repaired_authority');
			expect(blocks(directory)).toEqual(
				expect.arrayContaining(before.map(sameBlock)),
			);
			expect(blocks(directory)).toHaveLength(3);
		});
	}
});
