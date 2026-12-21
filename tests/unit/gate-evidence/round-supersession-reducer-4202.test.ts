/**
 * Issue #4202 reducer-level round supersession (plan D.1-D.3, R3-2, R3-5):
 * D.1 clear order, D.2 replaced-dispatch ring + TASK_WORKFLOW_ROUND_SUPERSEDED
 * refusal, D.3 requireOpenCoderDispatchId, R3-5 field retention. The reducer
 * has no duplicate handling, so persistence legs use the evidence file.
 */
import { describe, expect, test } from 'bun:test';
import {
	type GateDerivationContext,
	isTaskWorkflowRoundSupersededError,
	TASK_WORKFLOW_ROUND_SUPERSEDED,
	type TaskWorkflowSnapshot,
	type TaskWorkflowState,
} from '../../../src/gate-evidence';
import {
	type Event,
	ev,
	snap,
	step,
	thrown,
	useEvidenceDir,
} from './_audit-fixtures-4233';

/** Round B is open on a rework_required task. */
const bOpen = (overrides: Partial<TaskWorkflowSnapshot> = {}) =>
	snap('rework_required', {
		openCoderDispatchId: 'coder:call-B',
		...overrides,
	});
const ringed = () => bOpen({ supersededCoderDispatchIds: ['coder:call-A'] });

const settle =
	(
		type: 'dispatch_no_mutation' | 'accepted_mutation',
		base: GateDerivationContext = {},
	) =>
	(id?: string, context: GateDerivationContext = {}): Event =>
		ev({ type, agentType: 'coder', context: { ...base, ...context } }, id);

const SETTLE_ARMS = [
	{ name: 'dispatch_no_mutation', make: settle('dispatch_no_mutation') },
	{ name: 'accepted_mutation', make: settle('accepted_mutation') },
	{
		name: 'accepted_mutation settlementFailed',
		make: settle('accepted_mutation', { settlementFailed: true }),
	},
];

describe('D.1 clear order for the open coder round', () => {
	for (const arm of SETTLE_ARMS) {
		describe(arm.name, () => {
			const open = (id: string | undefined, settles?: string) =>
				step(
					bOpen(),
					arm.make(
						id,
						settles === undefined ? {} : { settlesCoderDispatchId: settles },
					),
				).openCoderDispatchId;

			test('an explicit settlesCoderDispatchId equal to the open round clears it', () => {
				expect(open('background-coder:x', 'coder:call-B')).toBeUndefined();
			});

			test('the explicit id wins over a mismatching coder: transitionId (clears)', () => {
				expect(open('coder:call-A', 'coder:call-B')).toBeUndefined();
			});

			test('a mismatching explicit id preserves the open round', () => {
				expect(open('background-coder:x', 'coder:call-A')).toBe('coder:call-B');
			});

			test('the explicit id wins over a matching coder: transitionId (preserves)', () => {
				expect(open('coder:call-B', 'coder:call-A')).toBe('coder:call-B');
			});

			test('a mismatching coder: transitionId without an explicit id preserves it', () => {
				expect(open('coder:call-A')).toBe('coder:call-B');
			});

			test('an equal coder: transitionId without an explicit id clears it', () => {
				expect(open('coder:call-B')).toBeUndefined();
			});

			for (const unmappable of [
				'coder-preflight:x',
				'background-coder:x',
				'background-coder-terminal:x',
				'mycoder:call-B',
				undefined,
			]) {
				test(`unmappable id ${unmappable ?? '(none)'} with no explicit id takes the legacy clear`, () => {
					expect(open(unmappable)).toBeUndefined();
				});
			}

			test('an empty explicit id is ignored: unmappable clears, a mismatching coder: id preserves', () => {
				expect(open('coder-preflight:x', '')).toBeUndefined();
				expect(open('coder:call-A', '')).toBe('coder:call-B');
			});
		});
	}
});

describe('D.2 the replaced-dispatch ring', () => {
	const dispatch = (id?: string, agentType = 'coder') =>
		ev({ type: 'dispatch_attempted', agentType }, id);

	test('a coder dispatch replacing a different open id appends the replaced id', () => {
		const next = step(bOpen(), dispatch('coder:call-C'));
		expect(next.openCoderDispatchId).toBe('coder:call-C');
		expect(next.supersededCoderDispatchIds).toEqual(['coder:call-B']);
	});

	test('an id-less coder dispatch also appends and clears the open round', () => {
		const next = step(bOpen(), dispatch(undefined));
		expect(next.openCoderDispatchId).toBeUndefined();
		expect(next.supersededCoderDispatchIds).toEqual(['coder:call-B']);
	});

	test('re-dispatching the same id, or dispatching with no round open, appends nothing', () => {
		const same = step(bOpen(), dispatch('coder:call-B'));
		expect(same.openCoderDispatchId).toBe('coder:call-B');
		expect(same.supersededCoderDispatchIds).toBeUndefined();
		const none = step(snap('idle'), dispatch('coder:call-C'));
		expect(none.supersededCoderDispatchIds).toBeUndefined();
	});

	test('a non-coder dispatch neither appends nor changes the open round', () => {
		for (const agentType of ['reviewer', 'test_engineer']) {
			const next = step(bOpen(), dispatch(undefined, agentType));
			expect(next.openCoderDispatchId).toBe('coder:call-B');
			expect(next.supersededCoderDispatchIds).toBeUndefined();
		}
	});

	test('an already-ringed replaced id is not appended twice', () => {
		const next = step(
			bOpen({ supersededCoderDispatchIds: ['coder:call-B', 'coder:call-Z'] }),
			dispatch('coder:call-C'),
		);
		expect(next.supersededCoderDispatchIds).toEqual([
			'coder:call-B',
			'coder:call-Z',
		]);
	});
});

describe('D.2 settlement of a replaced round is refused', () => {
	for (const arm of SETTLE_ARMS) {
		test(`${arm.name}: a coder: transitionId in the ring throws TASK_WORKFLOW_ROUND_SUPERSEDED`, () => {
			const error = thrown(() => step(ringed(), arm.make('coder:call-A')));
			expect(
				error.message.startsWith(`${TASK_WORKFLOW_ROUND_SUPERSEDED}:`),
			).toBe(true);
			expect(error.message).toContain('coder:call-A');
			expect(isTaskWorkflowRoundSupersededError(error)).toBe(true);
		});

		test(`${arm.name}: an explicit settlesCoderDispatchId in the ring throws`, () => {
			const error = thrown(() =>
				step(
					ringed(),
					arm.make('background-coder:x', {
						settlesCoderDispatchId: 'coder:call-A',
					}),
				),
			);
			expect(isTaskWorkflowRoundSupersededError(error)).toBe(true);
		});

		test(`${arm.name}: the explicit id wins both ways (ringed explicit refuses, open explicit admits)`, () => {
			const refused = thrown(() =>
				step(
					ringed(),
					arm.make('coder:call-B', { settlesCoderDispatchId: 'coder:call-A' }),
				),
			);
			expect(isTaskWorkflowRoundSupersededError(refused)).toBe(true);
			const admitted = step(
				ringed(),
				arm.make('coder:call-A', { settlesCoderDispatchId: 'coder:call-B' }),
			);
			expect(admitted.openCoderDispatchId).toBeUndefined();
		});

		test(`${arm.name}: an unmappable id or the open round is admitted despite a non-empty ring`, () => {
			for (const id of [
				'coder-preflight:x',
				'background-coder:x',
				'coder:call-B',
				undefined,
			]) {
				expect(() => step(ringed(), arm.make(id))).not.toThrow();
			}
		});
	}

	test('stage_a_failed and stage_b_failed are never refused by the ring', () => {
		const events = [
			ev({ type: 'stage_a_failed' }, 'coder:call-A'),
			ev({ type: 'stage_b_failed', gate: 'reviewer' }, 'coder:call-A'),
		];
		for (const event of events) {
			expect(() => step(ringed(), event)).not.toThrow();
		}
	});

	test('isTaskWorkflowRoundSupersededError matches only the code prefix', () => {
		const code = TASK_WORKFLOW_ROUND_SUPERSEDED;
		expect(isTaskWorkflowRoundSupersededError(new Error(`${code}: x`))).toBe(
			true,
		);
		expect(isTaskWorkflowRoundSupersededError(`${code}: x`)).toBe(true);
		for (const other of [
			new Error('TASK_WORKFLOW_GENERATION_MISMATCH: expected 1, current 2'),
			new Error(`wrapped ${code}: x`),
			new Error(code),
			new Error(''),
			null,
			undefined,
			42,
		]) {
			expect(isTaskWorkflowRoundSupersededError(other)).toBe(false);
		}
	});
});

describe('D.3 requireOpenCoderDispatchId re-check', () => {
	for (const arm of SETTLE_ARMS) {
		test(`${arm.name}: a required id equal to the open round admits and clears it`, () => {
			const next = step(
				bOpen(),
				arm.make('background-coder:x', {
					settlesCoderDispatchId: 'coder:call-B',
					requireOpenCoderDispatchId: 'coder:call-B',
				}),
			);
			expect(next.openCoderDispatchId).toBeUndefined();
		});

		test(`${arm.name}: a required id that is not the open round throws`, () => {
			const error = thrown(() =>
				step(
					bOpen(),
					arm.make('background-coder:x', {
						requireOpenCoderDispatchId: 'coder:call-A',
					}),
				),
			);
			expect(isTaskWorkflowRoundSupersededError(error)).toBe(true);
			expect(error.message).toContain('coder:call-A');
			expect(error.message).toContain('(open: coder:call-B)');
		});

		test(`${arm.name}: a required id with no round open throws and names open: none`, () => {
			const error = thrown(() =>
				step(
					snap('rework_required'),
					arm.make('coder:call-A', {
						requireOpenCoderDispatchId: 'coder:call-A',
					}),
				),
			);
			expect(isTaskWorkflowRoundSupersededError(error)).toBe(true);
			expect(error.message).toContain('(open: none)');
		});

		test(`${arm.name}: without requireOpenCoderDispatchId no open-round check runs`, () => {
			expect(() =>
				step(snap('rework_required'), arm.make('background-coder:x')),
			).not.toThrow();
		});
	}

	test('the ring refusal wins over the require check (replaced message)', () => {
		const error = thrown(() =>
			step(
				ringed(),
				SETTLE_ARMS[0]!.make('coder:call-A', {
					requireOpenCoderDispatchId: 'coder:call-A',
				}),
			),
		);
		expect(error.message).toContain('was replaced by a newer coder dispatch');
	});
});

describe('R3-5 audit fields ride every other transition', () => {
	const audit = {
		retryProvenance: [
			{
				outcome: 'dispatch_no_mutation' as const,
				transitionId: 'p:1',
				count: 1,
			},
			{ outcome: 'stage_a_failed' as const, transitionId: null, count: 2 },
		],
		settledTransitionKeys: [
			'p:1#dispatch_no_mutation',
			'k:2#accepted_mutation',
		],
		supersededCoderDispatchIds: ['coder:old-1', 'coder:old-2'],
	};
	const seeded = (state: TaskWorkflowState) =>
		snap(state, {
			...audit,
			retryCount: 2,
			retryHistory: ['dispatch_no_mutation', 'stage_a_failed'],
			openCoderDispatchId: 'coder:open',
		});

	const rows: Array<[string, TaskWorkflowState, Event]> = [
		['stage_a_passed', 'coder_delegated', ev({ type: 'stage_a_passed' })],
		[
			'stage_b_completed',
			'pre_check_passed',
			ev({
				type: 'stage_b_completed',
				gate: 'reviewer',
				sessionId: 's',
				routeComplete: false,
			}),
		],
		[
			'gate_recorded',
			'pre_check_passed',
			ev({ type: 'gate_recorded', gate: 'sounding', sessionId: 's' }),
		],
		[
			'non-coder dispatch_attempted',
			'rework_required',
			ev({ type: 'dispatch_attempted', agentType: 'reviewer' }),
		],
		[
			'task_completed (qaExempt)',
			'rework_required',
			ev({ type: 'task_completed', qaExempt: true }),
		],
		['task_blocked', 'rework_required', ev({ type: 'task_blocked' })],
		['task_closed from blocked', 'blocked', ev({ type: 'task_closed' })],
		[
			'repair_idle from rework_required',
			'rework_required',
			ev({ type: 'repair_idle' }),
		],
		['repair_idle from complete', 'complete', ev({ type: 'repair_idle' })],
		['repair_idle from blocked', 'blocked', ev({ type: 'repair_idle' })],
	];

	for (const [name, state, event] of rows) {
		test(`${name} keeps provenance, keys and the ring byte-for-byte`, () => {
			const next = step(seeded(state), event);
			expect(next.retryProvenance).toEqual(audit.retryProvenance);
			expect(next.settledTransitionKeys).toEqual(audit.settledTransitionKeys);
			expect(next.supersededCoderDispatchIds).toEqual(
				audit.supersededCoderDispatchIds,
			);
		});
	}

	test('repair_idle resets the budget but keeps the three audit fields and clears the round', () => {
		const next = step(
			seeded('rework_required'),
			ev({ type: 'repair_idle' }, 'repair:x'),
		);
		expect(next).toMatchObject({
			state: 'idle',
			generation: 2,
			retryCount: 0,
			retryHistory: [],
			retryEpoch: 0,
			...audit,
		});
		expect(next.openCoderDispatchId).toBeUndefined();
	});

	test('a coder dispatch keeps the old ring entries and appends the replaced round last', () => {
		const next = step(
			seeded('rework_required'),
			ev({ type: 'dispatch_attempted', agentType: 'coder' }, 'coder:new'),
		);
		expect(next.supersededCoderDispatchIds).toEqual([
			'coder:old-1',
			'coder:old-2',
			'coder:open',
		]);
		expect(next.retryProvenance).toEqual(audit.retryProvenance);
		expect(next.settledTransitionKeys).toEqual(audit.settledTransitionKeys);
	});
});

describe('round supersession through the durable evidence file (#4202)', () => {
	const fx = useEvidenceDir('round-supersession-4202-');
	const { wf, t, bytes } = fx;
	const dispatch = (id: string) =>
		t(ev({ type: 'dispatch_attempted', agentType: 'coder' }, id, 0));
	const noMutation = (id: string, context?: GateDerivationContext) =>
		ev({ type: 'dispatch_no_mutation', agentType: 'coder', context }, id, 0);
	const refusal = (event: Event) => t(event).catch((e: unknown) => e);

	/** A dispatched, then B dispatched: round B open, call A in the ring. */
	async function aThenB() {
		await dispatch('coder:A');
		await dispatch('coder:B');
		expect(wf()).toMatchObject({
			openCoderDispatchId: 'coder:B',
			supersededCoderDispatchIds: ['coder:A'],
		});
	}

	test('a refused no-mutation settlement of call A charges and persists nothing', async () => {
		await aThenB();
		const before = bytes();
		expect(
			isTaskWorkflowRoundSupersededError(await refusal(noMutation('coder:A'))),
		).toBe(true);
		expect(bytes().equals(before)).toBe(true);
		expect(wf().retryCount).toBe(0);
		expect(wf().retryProvenance).toBeUndefined();

		// No fence or lock was left behind: B's own settlement still lands.
		await t(noMutation('coder:B'));
		expect(wf()).toMatchObject({ retryCount: 1 });
		expect(wf().openCoderDispatchId).toBeUndefined();
		expect(wf().retryProvenance).toEqual([
			{ outcome: 'dispatch_no_mutation', transitionId: 'coder:B', count: 1 },
		]);
	});

	test('a refused accepted_mutation of call A does not rotate the generation', async () => {
		await aThenB();
		const before = bytes();
		const error = await refusal(
			ev({ type: 'accepted_mutation', agentType: 'coder' }, 'coder:A', 0),
		);
		expect(isTaskWorkflowRoundSupersededError(error)).toBe(true);
		expect(bytes().equals(before)).toBe(true);
		expect(wf().generation).toBe(0);
	});

	test('a refused background settlement (explicit id) is also not persisted', async () => {
		await aThenB();
		const before = bytes();
		const error = await refusal(
			noMutation('background-coder:z', { settlesCoderDispatchId: 'coder:A' }),
		);
		expect(isTaskWorkflowRoundSupersededError(error)).toBe(true);
		expect(bytes().equals(before)).toBe(true);
	});

	test('requireOpenCoderDispatchId refuses a stale admission and persists nothing', async () => {
		await aThenB();
		const before = bytes();
		const error = await refusal(
			noMutation('background-coder:z', {
				settlesCoderDispatchId: 'coder:B',
				requireOpenCoderDispatchId: 'coder:A',
			}),
		);
		expect(isTaskWorkflowRoundSupersededError(error)).toBe(true);
		expect(bytes().equals(before)).toBe(true);
	});

	test('an exact id-bearing replay of a settled transition is a duplicate no-op even when its call is ringed', async () => {
		await dispatch('coder:A');
		const settled = noMutation('background-coder:b1', {
			settlesCoderDispatchId: 'coder:A',
		});
		await t(settled);
		expect(wf()).toMatchObject({ retryCount: 1 });
		// Re-open A, then B replaces it: A is now in the ring.
		await dispatch('coder:A');
		await dispatch('coder:B');
		expect(wf().supersededCoderDispatchIds).toEqual(['coder:A']);
		const before = wf();

		expect((await fx.tStatus(settled)).duplicated).toBe(true);
		expect(wf().retryCount).toBe(1);
		expect(wf().retryProvenance).toEqual(before.retryProvenance);
		expect(wf().openCoderDispatchId).toBe('coder:B');

		// Control: a NEW settlement id for the same ringed call is refused.
		const error = await refusal(
			noMutation('background-coder:b2', { settlesCoderDispatchId: 'coder:A' }),
		);
		expect(isTaskWorkflowRoundSupersededError(error)).toBe(true);
		expect(wf().retryCount).toBe(1);
	});
});
