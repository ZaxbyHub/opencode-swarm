/**
 * Issue #4202 PC-11 under the evidence lock: a legacy background coder's
 * round-open (`dispatch_attempted` for `coder:<callID>`) carries
 * `skipIfTransitionSettled: background-coder:<sid>`, and the locked
 * transition is a duplicate no-op when that completion already settled.
 * The race leg pins the interleaving an unlocked pre-read cannot see: the
 * settlement lands between the caller's read and its transition call.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import {
	ev,
	resealCoderWal,
	useEvidenceDir,
	writeEmptyScopeWal,
} from './_audit-fixtures-4233';

const SETTLED_ID = 'background-coder:sess-1';
const ROUND_ID = 'coder:call-1';

describe('dispatch_attempted skipIfTransitionSettled (#4202 PC-11)', () => {
	const fx = useEvidenceDir('skip-settled-4202-');
	const { wf, t, tStatus } = fx;

	/** The legacy background round-open, at generation 0. */
	const roundOpen = (skip?: string, generation = 0) =>
		ev(
			{
				type: 'dispatch_attempted',
				agentType: 'coder',
				...(skip === undefined
					? {}
					: { context: { skipIfTransitionSettled: skip } }),
			},
			ROUND_ID,
			generation,
		);

	/** The background completion settles as a trusted empty-scope no-mutation. */
	async function settle(): Promise<void> {
		writeEmptyScopeWal(fx.dir(), SETTLED_ID);
		await t(
			ev(
				{
					type: 'dispatch_no_mutation',
					agentType: 'coder',
					context: { declaredFiles: [], settlesCoderDispatchId: ROUND_ID },
				},
				SETTLED_ID,
				0,
			),
		);
	}

	const lockedSnapshot = async () =>
		getTaskWorkflowSnapshot(await readTaskEvidence(fx.dir(), '1.1'));

	test('settled key: the round-open is a duplicate no-op that leaves the workflow unchanged', async () => {
		await settle();
		const before = wf();
		const bytes = fx.bytes();
		expect(before.settledTransitionKeys).toEqual([
			`${SETTLED_ID}#dispatch_no_mutation`,
		]);
		// The proof the round-open would clear really exists.
		expect(before.noMutationSettlement).toEqual({
			generation: 0,
			transitionId: SETTLED_ID,
			declaredFiles: [],
		});

		const result = await tStatus(roundOpen(SETTLED_ID));

		expect(result.duplicated).toBe(true);
		// Writes nothing: the evidence file is byte-identical.
		expect(fx.bytes().equals(bytes)).toBe(true);
		expect(wf()).toEqual(before);
		expect(wf().openCoderDispatchId).toBeUndefined();
		expect(wf().lastTransitionId).toBe(SETTLED_ID);
		expect(wf().noMutationSettlement).toEqual(before.noMutationSettlement);
	});

	test('settled key: the skip wins over a stale expectedGeneration (no throw)', async () => {
		await settle();
		const before = wf();
		const result = await tStatus(roundOpen(SETTLED_ID, 7));
		expect(result.duplicated).toBe(true);
		expect(wf()).toEqual(before);
	});

	test('settled key: the skip writes nothing, so a held coder WAL fence does not refuse it', async () => {
		await settle();
		// Another call's foreground coder WAL now owns the task's evidence.
		const walFile = path.join(
			fx.dir(),
			'.swarm',
			'coder-settlements',
			'1.1.json',
		);
		const wal = JSON.parse(fs.readFileSync(walFile, 'utf8'));
		fs.writeFileSync(
			walFile,
			JSON.stringify({
				...wal,
				state: 'DISPATCHED',
				transitionId: 'coder:other',
			}),
		);
		// #4240: re-seal the patched WAL so the fence reader accepts it.
		resealCoderWal(fx.dir(), '1.1');
		const bytes = fx.bytes();
		expect((await tStatus(roundOpen(SETTLED_ID))).duplicated).toBe(true);
		expect(fx.bytes().equals(bytes)).toBe(true);
		// Control: the same fence refuses a round-open that is not skipped.
		await expect(t(roundOpen())).rejects.toThrow(
			'CODER_SETTLEMENT_IN_PROGRESS',
		);
		expect(fx.bytes().equals(bytes)).toBe(true);
	});

	test('key absent: the round-open applies as before and opens the round', async () => {
		const result = await tStatus(roundOpen(SETTLED_ID));
		expect(result.duplicated).toBe(false);
		// dispatch_attempted keeps the state; it opens the round.
		expect(wf()).toMatchObject({
			state: 'idle',
			openCoderDispatchId: ROUND_ID,
			lastTransitionId: ROUND_ID,
		});
	});

	test('a different settled key does not skip the round-open', async () => {
		await settle();
		await t(roundOpen('background-coder:other-session'));
		expect(wf().openCoderDispatchId).toBe(ROUND_ID);
		expect(wf().noMutationSettlement).toBeUndefined();
	});

	test('RACE: read sees no key, the settlement lands, then the round-open opens no round', async () => {
		// Step 1: the caller's read (pre-fix D.4 decided here, unlocked).
		const read = await lockedSnapshot();
		expect(read.settledTransitionKeys).toBeUndefined();
		// Step 2: the background completion settles in between.
		await settle();
		const settled = wf();
		// Step 3: the round-open call with the skip decided under the lock.
		await t(roundOpen(SETTLED_ID));
		expect(wf()).toEqual(settled);
		expect(wf().openCoderDispatchId).toBeUndefined();
		expect(wf().lastTransitionId).toBe(SETTLED_ID);
		expect(wf().noMutationSettlement?.transitionId).toBe(SETTLED_ID);
	});

	test('control: the pre-fix call shape (no skip field) reopens a dead round in the same race', async () => {
		const read = await lockedSnapshot();
		expect(read.settledTransitionKeys).toBeUndefined();
		await settle();
		await t(roundOpen());
		// The defect the locked skip closes: a round no coder will complete.
		expect(wf().openCoderDispatchId).toBe(ROUND_ID);
		expect(wf().lastTransitionId).toBe(ROUND_ID);
		expect(wf().noMutationSettlement).toBeUndefined();
	});
});
