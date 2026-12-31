/**
 * Issue #4233 AC3/AC5 (B1 dedup legs + invariant leg). The reducer has NO
 * duplicate handling (it charges every call), so the invariant, cap, id-less
 * and bounds legs drive it directly; every dedup leg goes through
 * transitionTaskWorkflowEvidence against a temp dir.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import {
	INFRA_EXEMPT_ROUND_LIMIT,
	RETRY_PROVENANCE_LIMIT,
	readTaskEvidence,
	SETTLED_TRANSITION_KEYS_LIMIT,
	SUPERSEDED_CODER_DISPATCH_LIMIT,
	transitionAlreadySettled,
} from '../../../src/gate-evidence';
import {
	type Event,
	ev,
	resealEvidence,
	snap,
	step,
	useEvidenceDir,
	writeEmptyScopeWal,
} from './_audit-fixtures-4233';

const CHARGING_ARMS: Array<{
	name: string;
	outcome: string;
	event: (id?: string) => Event;
}> = [
	{
		name: 'stage_a_failed',
		outcome: 'stage_a_failed',
		event: (id) => ev({ type: 'stage_a_failed' }, id),
	},
	{
		name: 'stage_b_failed',
		outcome: 'stage_b_failed',
		event: (id) => ev({ type: 'stage_b_failed', gate: 'reviewer' }, id),
	},
	{
		name: 'counted dispatch_no_mutation',
		outcome: 'dispatch_no_mutation',
		event: (id) => ev({ type: 'dispatch_no_mutation', agentType: 'coder' }, id),
	},
	{
		name: 'accepted_mutation settlementFailed',
		outcome: 'accepted_mutation_failed',
		event: (id) =>
			ev(
				{
					type: 'accepted_mutation',
					agentType: 'coder',
					context: { settlementFailed: true },
				},
				id,
			),
	},
];

describe('every charging arm appends exactly one retryProvenance entry (#4233 AC5)', () => {
	for (const arm of CHARGING_ARMS) {
		test(`${arm.name}: first charge records {outcome, transitionId, count 1} and one key`, () => {
			const next = step(snap('rework_required'), arm.event('t:one'));
			expect(next.retryCount).toBe(1);
			expect(next.retryProvenance).toEqual([
				{ outcome: arm.outcome, transitionId: 't:one', count: 1 },
			] as never);
			expect(next.settledTransitionKeys).toEqual([`t:one#${arm.outcome}`]);
		});

		test(`${arm.name}: appends after existing entries, count follows retryCount`, () => {
			const prior = [
				{ outcome: 'stage_a_failed', transitionId: 't:zero', count: 1 },
			];
			const next = step(
				snap('rework_required', {
					retryCount: 1,
					retryHistory: ['stage_a_failed'],
					retryProvenance: prior as never,
					settledTransitionKeys: ['t:zero#stage_a_failed'],
				}),
				arm.event('t:two'),
			);
			expect(next.retryCount).toBe(2);
			expect(next.retryProvenance).toEqual([
				...prior,
				{ outcome: arm.outcome, transitionId: 't:two', count: 2 },
			] as never);
			expect(next.settledTransitionKeys).toEqual([
				't:zero#stage_a_failed',
				`t:two#${arm.outcome}`,
			]);
		});

		test(`${arm.name}: a charge at the cap still appends an entry with count 3`, () => {
			const capped = [1, 2, 3].map((n) => ({
				outcome: 'stage_a_failed',
				transitionId: `t:cap-${n}`,
				count: n,
			}));
			const next = step(
				snap('rework_required', {
					retryCount: 3,
					retryHistory: ['stage_a_failed', 'stage_a_failed', 'stage_a_failed'],
					retryProvenance: capped as never,
				}),
				arm.event('t:over'),
			);
			expect(next.retryCount).toBe(3);
			expect(next.retryProvenance).toHaveLength(4);
			expect(next.retryProvenance?.at(-1)).toEqual({
				outcome: arm.outcome,
				transitionId: 't:over',
				count: 3,
			} as never);
		});

		test(`${arm.name}: id-less and empty-string-id charges record null and no key`, () => {
			for (const id of [undefined, '']) {
				const next = step(snap('rework_required'), arm.event(id));
				expect(next.retryProvenance).toEqual([
					{ outcome: arm.outcome, transitionId: null, count: 1 },
				] as never);
				expect(next.settledTransitionKeys).toBeUndefined();
			}
		});

		test(`${arm.name}: two id-less charges append two entries (never deduped)`, () => {
			const second = step(
				step(snap('rework_required'), arm.event()),
				arm.event(),
			);
			expect(second.retryCount).toBe(2);
			expect(second.retryProvenance).toEqual([
				{ outcome: arm.outcome, transitionId: null, count: 1 },
				{ outcome: arm.outcome, transitionId: null, count: 2 },
			] as never);
		});
	}
});

describe('non-charging arms append no provenance (#4233 AC5)', () => {
	test('a successful accepted_mutation charges nothing but is keyed', () => {
		const next = step(
			snap('idle'),
			ev({ type: 'accepted_mutation', agentType: 'coder' }, 'coder:ok'),
		);
		expect(next.retryCount).toBe(0);
		expect(next.retryProvenance).toBeUndefined();
		expect(next.settledTransitionKeys).toEqual(['coder:ok#accepted_mutation']);
	});

	test('an infra-exempt dispatch_no_mutation appends no entry but records its key', () => {
		const next = step(
			snap('rework_required'),
			ev(
				{
					type: 'dispatch_no_mutation',
					agentType: 'coder',
					context: { infraFailure: true },
				},
				'background-coder:infra-1',
			),
		);
		expect(next.retryCount).toBe(0);
		expect(next.infraExemptStreak).toBe(1);
		expect(next.retryHistory).toEqual(['dispatch_no_mutation']);
		expect(next.retryProvenance).toBeUndefined();
		expect(next.settledTransitionKeys).toEqual([
			'background-coder:infra-1#dispatch_no_mutation',
		]);
	});

	test('past INFRA_EXEMPT_ROUND_LIMIT the infra-flagged round charges and is recorded', () => {
		const next = step(
			snap('rework_required', { infraExemptStreak: INFRA_EXEMPT_ROUND_LIMIT }),
			ev(
				{
					type: 'dispatch_no_mutation',
					agentType: 'coder',
					context: { infraFailure: true },
				},
				'background-coder:infra-over',
			),
		);
		expect(next.retryCount).toBe(1);
		expect(next.retryProvenance).toEqual([
			{
				outcome: 'dispatch_no_mutation',
				transitionId: 'background-coder:infra-over',
				count: 1,
			},
		] as never);
	});

	test('dispatch_attempted, stage_a_passed and gate_recorded add neither entries nor keys', () => {
		const events = [
			ev({ type: 'dispatch_attempted', agentType: 'coder' }, 'coder:x'),
			ev({ type: 'stage_a_passed' }, 'pre:x'),
			ev({ type: 'gate_recorded', gate: 'sb', sessionId: 's' }, 'gate:x'),
		];
		for (const event of events) {
			const next = step(snap('coder_delegated'), event);
			expect(next.retryProvenance).toBeUndefined();
			expect(next.settledTransitionKeys).toBeUndefined();
		}
	});
});

describe('retry audit bounds (#4233 AC3/AC5, #4202 AC1)', () => {
	const noMutation = (id: string) =>
		ev({ type: 'dispatch_no_mutation', agentType: 'coder' }, id);
	const coderDispatch = (id: string) =>
		ev({ type: 'dispatch_attempted', agentType: 'coder' }, `coder:${id}`);

	test('settledTransitionKeys and retryProvenance keep the newest 64', () => {
		let current = snap('rework_required');
		const total = RETRY_PROVENANCE_LIMIT + 6;
		for (let i = 0; i < total; i++)
			current = step(current, noMutation(`bg:${i}`));
		expect(RETRY_PROVENANCE_LIMIT).toBe(64);
		expect(SETTLED_TRANSITION_KEYS_LIMIT).toBe(64);
		expect(current.settledTransitionKeys).toHaveLength(64);
		expect(current.settledTransitionKeys?.[0]).toBe(
			'bg:6#dispatch_no_mutation',
		);
		expect(current.settledTransitionKeys?.at(-1)).toBe(
			`bg:${total - 1}#dispatch_no_mutation`,
		);
		expect(current.retryProvenance).toHaveLength(64);
		expect(current.retryProvenance?.[0]?.transitionId).toBe('bg:6');
		expect(current.retryProvenance?.at(-1)).toEqual({
			outcome: 'dispatch_no_mutation',
			transitionId: `bg:${total - 1}`,
			count: 3,
		});
	});

	test('the replaced-dispatch ring keeps the newest 32', () => {
		expect(SUPERSEDED_CODER_DISPATCH_LIMIT).toBe(32);
		let current = snap('idle');
		for (let i = 0; i < 40; i++)
			current = step(current, coderDispatch(`d-${i}`));
		// d-0..d-38 were replaced; d-39 is still open.
		expect(current.openCoderDispatchId).toBe('coder:d-39');
		expect(current.supersededCoderDispatchIds).toHaveLength(32);
		expect(current.supersededCoderDispatchIds?.[0]).toBe('coder:d-7');
		expect(current.supersededCoderDispatchIds?.at(-1)).toBe('coder:d-38');
	});

	test('the ring never records the same replaced id twice; a replayed A is a no-op (A, B, A, B, PR #4247 F-3)', () => {
		let current = snap('idle');
		for (const id of ['A', 'B', 'A', 'B'])
			current = step(current, coderDispatch(id));
		expect(current.openCoderDispatchId).toBe('coder:B');
		expect(current.supersededCoderDispatchIds).toEqual(['coder:A']);
	});
});

describe('transitionAlreadySettled (#4233 AC3)', () => {
	const workflow = {
		settledTransitionKeys: [
			'p:1#stage_a_failed',
			'p:2#accepted_mutation_failed',
			'coder:call-10#dispatch_no_mutation',
			'a#b#dispatch_no_mutation',
			'p:3#accepted_mutation',
		],
	};

	test('matches on the id alone for any recorded outcome (ids containing # included)', () => {
		for (const id of ['p:1', 'p:2', 'coder:call-10', 'a#b', 'p:3']) {
			expect(transitionAlreadySettled(workflow, id)).toBe(true);
		}
	});

	test('does not match a prefix, a partial, an outcome name or a case variant', () => {
		for (const id of ['coder:call-1', 'p:', 'p:11', 'a', 'b', 'P:1']) {
			expect(transitionAlreadySettled(workflow, id)).toBe(false);
		}
		expect(transitionAlreadySettled(workflow, 'stage_a_failed')).toBe(false);
	});

	test('is false for the empty id and for every missing-field shape', () => {
		expect(transitionAlreadySettled(workflow, '')).toBe(false);
		const malformed = { settledTransitionKeys: ['ab'] };
		expect(transitionAlreadySettled(malformed, 'a')).toBe(false);
		for (const empty of [{ settledTransitionKeys: [] }, {}, undefined, null]) {
			expect(transitionAlreadySettled(empty, 'p:1')).toBe(false);
		}
	});
});

describe('replay dedup through the durable evidence file (#4233 AC3)', () => {
	const fx = useEvidenceDir('retry-dedup-4233-');
	const { wf, t, tStatus } = fx;
	const dispatch = (id: string, agentType = 'coder') =>
		ev({ type: 'dispatch_attempted', agentType }, id, 0);
	const acceptedGen1 = () =>
		ev({ type: 'accepted_mutation', agentType: 'coder' }, 'coder:g1', 0);

	const writeWal = (id: string) => writeEmptyScopeWal(fx.dir(), id);

	test('an infra-exempt replay after an id-less verifier dispatch is a no-op', async () => {
		await t(dispatch('coder:c1'));
		const infra = ev(
			{
				type: 'dispatch_no_mutation',
				agentType: 'coder',
				context: { infraFailure: true, settlesCoderDispatchId: 'coder:c1' },
			},
			'background-coder:b1',
			0,
		);
		await t(infra);
		expect(wf()).toMatchObject({
			retryCount: 0,
			infraExemptStreak: 1,
			settledTransitionKeys: ['background-coder:b1#dispatch_no_mutation'],
		});
		expect(wf().openCoderDispatchId).toBeUndefined();

		// An id-less dispatch rewrites lastOutcome, so the tail no longer matches.
		await t(
			ev({ type: 'dispatch_attempted', agentType: 'reviewer' }, undefined, 0),
		);
		expect(wf().lastOutcome).toBe('dispatch_attempted');
		const before = wf();

		expect((await tStatus(infra)).duplicated).toBe(true);
		const after = wf();
		expect(after.retryCount).toBe(0);
		expect(after.infraExemptStreak).toBe(1);
		expect(after.settledTransitionKeys).toEqual(before.settledTransitionKeys);
		expect(after.retryHistory).toEqual(before.retryHistory);
		expect(after.retryProvenance).toBeUndefined();
	});

	test('the WAL helper binds: at generation 0 an empty-scope settlement is pinned as proof', async () => {
		writeWal('coder:s0');
		await t(
			ev(
				{
					type: 'dispatch_no_mutation',
					agentType: 'coder',
					context: { declaredFiles: [] },
				},
				'coder:s0',
				0,
			),
		);
		expect(wf().noMutationSettlement).toEqual({
			generation: 0,
			transitionId: 'coder:s0',
			declaredFiles: [],
		});
	});

	/** Generation 1 plus one empty-scope no-mutation charge (id 'coder:e1'). */
	async function chargeEmptyScopeAtGeneration1() {
		await t(acceptedGen1());
		writeWal('coder:e1');
		const event = ev(
			{
				type: 'dispatch_no_mutation',
				agentType: 'coder',
				context: { declaredFiles: [] },
			},
			'coder:e1',
		);
		await t(event);
		expect(wf()).toMatchObject({ generation: 1, retryCount: 1 });
		// No gen-0 proof exists, so only the durable key can dedup a replay.
		expect(wf().noMutationSettlement).toBeUndefined();
		return event;
	}

	test('an empty-scope no-mutation replay at generation >= 1 charges nothing, immediately or after an id-less event', async () => {
		const event = await chargeEmptyScopeAtGeneration1();
		expect((await tStatus(event)).duplicated).toBe(true);
		await t(ev({ type: 'dispatch_attempted', agentType: 'reviewer' }));
		expect((await tStatus(event)).duplicated).toBe(true);
		expect(wf().retryCount).toBe(1);
		expect(wf().retryProvenance).toHaveLength(1);
		expect(wf().settledTransitionKeys).toEqual([
			'coder:g1#accepted_mutation',
			'coder:e1#dispatch_no_mutation',
		]);
	});

	test('legacy evidence with neither durable identity keeps its replay behavior', async () => {
		const event = await chargeEmptyScopeAtGeneration1();
		const raw = fx.raw();
		delete raw.workflow.settledTransitionKeys;
		delete raw.workflow.settledCoderDispatchIds;
		fs.writeFileSync(fx.file(), JSON.stringify(raw, null, 2));
		// #4240: re-seal the patched evidence pair so the reader accepts it.
		resealEvidence(fx.dir(), '1.1');
		await t(event);
		expect(wf().retryCount).toBe(2);
	});

	test('id-less charges are never deduped on disk', async () => {
		await t(acceptedGen1());
		await t(ev({ type: 'stage_a_failed' }));
		await t(ev({ type: 'stage_a_failed' }));
		expect(wf().retryCount).toBe(2);
		expect(wf().retryProvenance).toEqual([
			{ outcome: 'stage_a_failed', transitionId: null, count: 1 },
			{ outcome: 'stage_a_failed', transitionId: null, count: 2 },
		]);
		expect(wf().settledTransitionKeys).toEqual(['coder:g1#accepted_mutation']);
	});

	test('all three audit fields round-trip through readTaskEvidence (zod keeps them)', async () => {
		await t(dispatch('coder:A'));
		await t(dispatch('coder:B'));
		await t(
			ev({ type: 'dispatch_no_mutation', agentType: 'coder' }, 'coder:B', 0),
		);
		await t(
			ev(
				{
					type: 'accepted_mutation',
					agentType: 'coder',
					context: { settlementFailed: true },
				},
				'coder:C',
				0,
			),
		);
		await t(ev({ type: 'stage_a_failed' }, 'pre:1'));
		const expected = {
			retryProvenance: [
				{ outcome: 'dispatch_no_mutation', transitionId: 'coder:B', count: 1 },
				{
					outcome: 'accepted_mutation_failed',
					transitionId: 'coder:C',
					count: 2,
				},
				{ outcome: 'stage_a_failed', transitionId: 'pre:1', count: 3 },
			],
			settledTransitionKeys: [
				'coder:B#dispatch_no_mutation',
				'coder:C#accepted_mutation_failed',
				'pre:1#stage_a_failed',
			],
			supersededCoderDispatchIds: ['coder:A'],
		};
		expect((await readTaskEvidence(fx.dir(), '1.1'))?.workflow).toMatchObject(
			expected,
		);
		expect(wf()).toMatchObject(expected);
	});

	test('a file at the 64/64/32 limits parses and the next charge evicts the oldest', async () => {
		await t(dispatch('coder:open-0'));
		const seed = (n: number, make: (i: number) => unknown) =>
			Array.from({ length: n }, (_, i) => make(i));
		const raw = fx.raw();
		raw.workflow.retryProvenance = seed(64, (i) => ({
			outcome: 'stage_a_failed',
			transitionId: `old:${i}`,
			count: 3,
		}));
		raw.workflow.settledTransitionKeys = seed(
			64,
			(i) => `old:${i}#stage_a_failed`,
		);
		raw.workflow.supersededCoderDispatchIds = seed(32, (i) => `coder:old-${i}`);
		fs.writeFileSync(fx.file(), JSON.stringify(raw, null, 2));
		// #4240: re-seal the patched evidence pair so the reader accepts it.
		resealEvidence(fx.dir(), '1.1');

		await t(dispatch('coder:open-1'));
		await t(
			ev(
				{ type: 'dispatch_no_mutation', agentType: 'coder' },
				'coder:open-1',
				0,
			),
		);
		const after = wf();
		expect(after.retryProvenance).toHaveLength(64);
		expect(after.retryProvenance[0].transitionId).toBe('old:1');
		expect(after.retryProvenance.at(-1)).toEqual({
			outcome: 'dispatch_no_mutation',
			transitionId: 'coder:open-1',
			count: 1,
		});
		expect(after.settledTransitionKeys).toHaveLength(64);
		expect(after.settledTransitionKeys[0]).toBe('old:1#stage_a_failed');
		expect(after.settledTransitionKeys.at(-1)).toBe(
			'coder:open-1#dispatch_no_mutation',
		);
		expect(after.supersededCoderDispatchIds).toHaveLength(32);
		expect(after.supersededCoderDispatchIds[0]).toBe('coder:old-1');
		expect(after.supersededCoderDispatchIds.at(-1)).toBe('coder:open-0');
	});
});
