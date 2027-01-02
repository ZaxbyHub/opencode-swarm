/**
 * Issue #4386: a later repair of a corrupt journal keeps the audit of a released
 * block, and it starts the wait for the release of a block again.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	_internals,
	type HostSessionState,
	type RepairBlockRelease,
	releaseRepairBlock,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import {
	blocks,
	damage,
	foreignBlocks,
	journalLines,
	showDamaged,
	showOpen,
	tick,
	writeLines,
} from '../../helpers/receipt-foreign-block-4386.js';
import { journalRecords } from '../../helpers/receipt-lane-child-4364.js';
import {
	advanceDays,
	receiptProject,
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import { PHASE, refusal, repair } from '../../helpers/receipt-repair-4364.js';

const OTHER = 'session-2';
const LONG_SILENT: HostSessionState = { kind: 'found', last_active_ms: 0 };

let directory: string;

const release = (session_id = OTHER, host: HostSessionState = LONG_SILENT) =>
	releaseRepairBlock(directory, {
		phase: PHASE,
		session_id,
		released_by: 'architect',
		reason: 'the laptop of this session was replaced in May',
		host,
	});

const released = async (session_id = OTHER): Promise<RepairBlockRelease> => {
	tick();
	return unwrap(await release(session_id)).releases[0];
};

/** The audits in the checkpoint that a repair wrote. */
const keptAudits = (): unknown => {
	const [checkpoint] = journalRecords(directory);
	expect(checkpoint.kind).toBe('checkpoint');
	return checkpoint.repair_releases;
};

/** Damage the first line, so that the repair can keep no record. */
function damageFirstLine(): void {
	const [first, ...others] = journalLines(directory);
	writeLines(directory, [`#${first.slice(1)}`, ...others]);
}

const repairAsThird = async (): Promise<void> => {
	unwrap(await repair(directory, { session_id: 'third' }));
};

/** `OTHER` repaired the journal and made no recall after it. */
beforeEach(async () => {
	directory = receiptProject('receipt-4386-release-repair-');
	await showDamaged(directory);
	damage(directory);
	unwrap(await repair(directory, { session_id: OTHER }));
	expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
});

afterEach(() => {
	closeAllProjectDbs();
	resetReceiptFixture();
});

describe('the audit of a release in dropped lines (#4386)', () => {
	test('stays, and the block does not come back when its record was dropped too', async () => {
		const audit = await released();
		damageFirstLine();
		await repairAsThird();
		expect(keptAudits()).toEqual([audit]);
		expect(foreignBlocks(directory)).toEqual([`third/${PHASE}`]);
	});

	test('stays, but the block comes back when its record was kept', async () => {
		const [block] = blocks(directory);
		await showDamaged(directory);
		const audit = await released();
		expect(foreignBlocks(directory)).toEqual([]);
		damage(directory);
		await repairAsThird();
		expect(keptAudits()).toEqual([audit]);
		expect(foreignBlocks(directory)).toEqual([
			`${OTHER}/${PHASE}`,
			`third/${PHASE}`,
		]);
		const second = await released();
		expect(second.repair_id).toBe(block.repair_id);
		expect(second.release_id).not.toBe(audit.release_id);
	});

	test('an old copy of a kept audit adds no second one', async () => {
		const audit = await released();
		const line = journalLines(directory).at(-1) as string;
		expect(line).toContain(audit.release_id);
		await showDamaged(directory);
		damage(directory);
		writeLines(directory, [...journalLines(directory), line]);
		await repairAsThird();
		expect(keptAudits()).toEqual([audit]);
	});

	test('an old copy above the limit replaces no newer audit', async () => {
		Object.assign(_internals, { maxRepairReleases: 2 });
		await released();
		const oldest = journalLines(directory).at(-1) as string;
		await showDamaged(directory);
		await showOpen(directory, 'session-3');
		await showOpen(directory, 'session-4');
		damage(directory);
		unwrap(await repair(directory));
		const newer = [await released('session-3'), await released('session-4')];
		await showDamaged(directory);
		damage(directory);
		writeLines(directory, [...journalLines(directory), oldest]);
		await repairAsThird();
		expect(keptAudits()).toEqual(newer);
	});
});

describe('the wait for the release of an older block (#4386)', () => {
	for (const { name, harm } of [
		{
			name: 'whose record the repair kept',
			harm: async () => {
				await showDamaged(directory);
				damage(directory);
			},
		},
		{
			name: 'whose record was in the dropped lines',
			harm: async () => damageFirstLine(),
		},
	]) {
		test(`starts again at the repair, for a block ${name}`, async () => {
			const [older] = blocks(directory);
			advanceDays(8);
			await harm();
			const start = _internals.nowMs();
			await repairAsThird();
			const block = blocks(directory).find((row) => row.session_id === OTHER);
			expect(block).toEqual({ ...older, installed_at: expect.any(String) });
			expect(Date.parse(block?.installed_at ?? '')).toBeGreaterThanOrEqual(
				start,
			);
			for (const days of [0, 6]) {
				advanceDays(days);
				expect(refusal(await release(OTHER, { kind: 'not_found' }))).toContain(
					'does not count as ended',
				);
			}
			advanceDays(2);
			unwrap(await release(OTHER, { kind: 'not_found' }));
			expect(foreignBlocks(directory)).toEqual([`third/${PHASE}`]);
		});
	}
});
