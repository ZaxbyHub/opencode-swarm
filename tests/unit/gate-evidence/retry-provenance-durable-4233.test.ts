/**
 * Issue #4233 AC5: every charge to the content retry budget leaves a durable,
 * auditable provenance record that survives `repair_idle`.
 *
 * CONTRACT the implementation must satisfy (observable in the evidence file
 * `.swarm/evidence/<task>.json`, field `workflow.retryProvenance`):
 *
 *   retryProvenance: Array<{
 *     outcome: 'stage_a_failed' | 'dispatch_no_mutation' | 'accepted_mutation'
 *            | 'stage_b_failed';   // the transition outcome that charged
 *     transitionId: string;       // the charging event's transitionId
 *     count: number;              // retryCount AFTER this charge (1-based)
 *   }>
 *
 * - One entry is appended per CHARGE (retryCount incremented). An infra-exempt
 *   no-mutation dispatch (context.infraFailure within the exemption bound)
 *   does not charge, so it adds no entry.
 * - A replay of an already-applied transition (duplicate) adds no entry.
 * - It is NOT capped at 3 by the retryHistory window and is NOT cleared by
 *   `repair_idle` (retryCount and retryHistory still reset to 0 / []). A
 *   repair may annotate or relocate entries, but the pre-repair charges must
 *   remain readable at `workflow.retryProvenance`, in charge order.
 *
 * At base the field does not exist: the zod schema strips it, retryHistory is
 * an outcome-only list capped at 3, and repair_idle clears it, so the
 * count -> cause mapping is unrecoverable after a repair (field case 3.41).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	transitionAlreadySettled,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

let dir = '';

beforeEach(() => {
	dir = canonicalMkdtemp('retry-provenance-4233-');
});
afterEach(() => {
	removeTreeWithRetry(dir);
});

interface Wf {
	generation: number;
	state: string;
	retryCount: number;
	retryHistory: string[];
	settledTransitionKeys?: string[];
	lastTransitionId?: string;
	retryProvenance?: Array<{
		outcome: string;
		transitionId: string;
		count: number;
	}>;
}

function wf(): Wf {
	return JSON.parse(
		fs.readFileSync(path.join(dir, '.swarm', 'evidence', '1.1.json'), 'utf8'),
	).workflow;
}

/** Observable that does not exist at base: null when the field is absent. */
function provenance(): Wf['retryProvenance'] | null {
	return wf().retryProvenance ?? null;
}

const t = (event: Record<string, unknown>) =>
	transitionTaskWorkflowEvidence(dir, '1.1', event as never);

/** Round 1: accepted, then Stage A fails (charge 1). */
async function chargeStageAFail(): Promise<void> {
	await t({
		type: 'dispatch_attempted',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:call-r1',
	});
	await t({
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:call-r1',
	});
	await t({
		type: 'stage_a_failed',
		expectedGeneration: 1,
		transitionId: 'pre-check-tool:r1',
	});
}

/** A coder round that ends with no mutation (charge). */
async function chargeNoMutation(
	round: string,
	context?: Record<string, unknown>,
): Promise<void> {
	await t({
		type: 'dispatch_attempted',
		agentType: 'coder',
		expectedGeneration: 1,
		transitionId: `coder:call-${round}`,
	});
	await t({
		type: 'dispatch_no_mutation',
		agentType: 'coder',
		expectedGeneration: 1,
		transitionId: `background-coder:child-${round}`,
		...(context ? { context } : {}),
	});
}

describe('retry provenance is durable per charged count (#4233 AC5)', () => {
	test('a stage_a_failed charge records outcome, transition id and count', async () => {
		await chargeStageAFail();
		expect(wf()).toMatchObject({ retryCount: 1, state: 'rework_required' });
		expect(provenance()).toEqual([
			{
				outcome: 'stage_a_failed',
				transitionId: 'pre-check-tool:r1',
				count: 1,
			},
		]);
	});

	test('mixed charges are recorded in charge order, one per count', async () => {
		await chargeStageAFail();
		await chargeNoMutation('r2');
		await chargeNoMutation('r3');
		expect(wf()).toMatchObject({ retryCount: 3 });
		expect(provenance()).toEqual([
			{
				outcome: 'stage_a_failed',
				transitionId: 'pre-check-tool:r1',
				count: 1,
			},
			{
				outcome: 'dispatch_no_mutation',
				transitionId: 'background-coder:child-r2',
				count: 2,
			},
			{
				outcome: 'dispatch_no_mutation',
				transitionId: 'background-coder:child-r3',
				count: 3,
			},
		]);
	});

	test('provenance survives repair_idle while the budget itself resets', async () => {
		await chargeStageAFail();
		await chargeNoMutation('r2');
		await chargeNoMutation('r3');
		const before = provenance();
		expect(before?.length).toBe(3);

		await t({
			type: 'repair_idle',
			expectedGeneration: wf().generation,
			transitionId: 'repair:4233',
		});

		// Control (base behaviour that must stay): the budget resets.
		expect(wf()).toMatchObject({
			state: 'idle',
			retryCount: 0,
			retryHistory: [],
		});
		// The audit trail of the three pre-repair charges remains readable.
		const after = provenance();
		expect(after?.slice(0, 3)).toEqual(before ?? []);
	});

	test('an infra-exempt no-mutation round adds no provenance entry', async () => {
		await chargeStageAFail();
		await chargeNoMutation('r2', { infraFailure: true });
		// Exempt: the count did not move (control, true at base).
		expect(wf().retryCount).toBe(1);
		expect(provenance()).toEqual([
			{
				outcome: 'stage_a_failed',
				transitionId: 'pre-check-tool:r1',
				count: 1,
			},
		]);
	});

	test('a duplicate replay of the charging transition adds no second entry', async () => {
		await chargeStageAFail();
		await t({
			type: 'stage_a_failed',
			expectedGeneration: 1,
			transitionId: 'pre-check-tool:r1',
		});
		expect(wf().retryCount).toBe(1);
		expect(provenance()?.length).toBe(1);
	});
});

/**
 * Keyed settlement arms (isKeyedSettlementEvent): a replay of an applied
 * stage_a_failed / stage_b_failed id must be a no-op even after a later event
 * rewrote lastTransitionId (the adjacent-duplicate fallback no longer
 * matches), because only the durable settledTransitionKeys key can dedupe it.
 */
describe('stage failure charges are keyed settlements (#4233 AC3)', () => {
	async function acceptedThenStageA(): Promise<void> {
		await t({
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder:call-k1',
		});
		await t({
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder:call-k1',
		});
	}

	async function chargeThenRewriteTail(
		failure: Record<string, unknown>,
		prelude: () => Promise<void>,
	): Promise<void> {
		await prelude();
		await t({ ...failure, expectedGeneration: wf().generation });
		// A later dispatch with its own id overwrites lastTransitionId/lastOutcome
		// (an id-less event would carry them forward unchanged).
		await t({
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: wf().generation,
			transitionId: 'coder:call-k2',
		});
	}

	test.each([
		[
			'stage_a_failed',
			{ type: 'stage_a_failed', transitionId: 'pre-check-tool:k1' },
			async () => acceptedThenStageA(),
		],
		[
			'stage_b_failed',
			{
				type: 'stage_b_failed',
				gate: 'reviewer',
				transitionId: 'stage-b:k1',
			},
			async () => {
				await acceptedThenStageA();
				await t({
					type: 'stage_a_passed',
					expectedGeneration: wf().generation,
					transitionId: 'pre-check-tool:k1-pass',
				});
			},
		],
	])('%s replay after a tail rewrite is a durable no-op', async (_n, failure, prelude) => {
		await chargeThenRewriteTail(failure, prelude);
		const before = wf();
		expect(before.retryCount).toBe(1);
		const id = String(failure.transitionId);
		const keysFor = (w: Wf) =>
			(w.settledTransitionKeys ?? []).filter((k) => k.startsWith(`${id}#`));
		// The adjacent-duplicate fallback cannot match: the tail was rewritten.
		expect(before.lastTransitionId).not.toBe(id);
		expect(keysFor(before)).toEqual([`${id}#${failure.type}`]);
		expect(transitionAlreadySettled(before as never, id)).toBe(true);

		await t({ ...failure, expectedGeneration: before.generation });

		const after = wf();
		expect(after.retryCount).toBe(1);
		expect(keysFor(after)).toEqual([`${id}#${failure.type}`]);
		expect(after.settledTransitionKeys).toEqual(before.settledTransitionKeys);
		expect(after.retryProvenance?.length).toBe(1);
		expect(after.generation).toBe(before.generation);
		expect(transitionAlreadySettled(after as never, id)).toBe(true);
	});
});
