/**
 * #4204 — an over-budget pass keeps the lane records of a PR workflow for 14
 * days, not for 72 h. The completion of a workflow reads them again, so a pass
 * must not change its answer. The row limit of 2,048 closed records stays.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'bun:test';
import {
	activatePrWorkflow,
	completePrWorkflow,
	enforcePrReviewBaseDimensions,
	_test_exports as gate,
	PR_REVIEW_BASE_DIMENSION_IDS,
} from '../../../src/hooks/pr-workflow-gate.js';
import {
	PR_ARTIFACT_HEAD_SHA,
	PR_ARTIFACT_REVISION_DIGEST,
	PR_ARTIFACT_SESSION_ID,
	persistPrReviewBatch,
} from '../../helpers/pr-review-artifact-fixtures.js';
import { LEGACY_PR_REVIEW_RESILIENCE_POLICY } from '../pr-review-test-policy.js';
import {
	advisory,
	base,
	closed,
	DAY,
	HOUR,
	ids,
	makeStore,
	mutate,
	NOW,
	pd,
	pinned,
	present,
	putRows,
	type Rec,
	restoreNow,
	rows,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';
import { stampRows } from './_compaction-over-budget-4204-row-limit';

const TIMEOUT = 120_000;
const LANE_MODE = 'swarm-pr-review:base';
const store = makeStore('swarm-bg-4204-workflow-');
const gateSeams = { ...gate };
const retentionClass = pd._internals.closedRetentionClass;

beforeEach(() => {
	store.reset();
	setNow(NOW);
	gate.resetTrackedStateCache();
	gate.resolveCurrentGitHead = () => PR_ARTIFACT_HEAD_SHA;
	gate.resolveCurrentGitHeadAsync = async () => PR_ARTIFACT_HEAD_SHA;
	gate.resolvePrWorkflowRevisionDigest = () => PR_ARTIFACT_REVISION_DIGEST;
	gate.resolveIsWorkingTreeClean = () => true;
	gate.resolveIsWorkingTreeCleanAsync = async () => true;
	gate.getSessionOps = () => null;
});
afterEach(() => {
	Object.assign(gate, gateSeams);
	gate.resetTrackedStateCache();
	restoreNow();
});
afterAll(store.dispose);

/** 180 live records of about 16 KB: over the checkpoint limit of 1 MiB. */
const overBudget = (): Rec[] =>
	Array.from({ length: 180 }, (_, i) => pinned(`pin-${i}`));
/** A closed record without its large bodies, so that 2,100 rows stay small. */
const small = (id: string, at: number, extra: Partial<Rec> = {}): Rec => ({
	...base(id, at),
	status: 'consumed',
	completedAt: at,
	...extra,
});
const lane = (id: string, age: number, extra: Partial<Rec> = {}): Rec =>
	closed(id, NOW - age, {
		batchId: 'b1',
		laneId: id,
		mode: LANE_MODE,
		...extra,
	});

describe('#4204 PR workflow lanes in an over-budget store', () => {
	it(
		'a pass keeps a lane until 14 days, and only a lane of a workflow',
		async () => {
			const kept = [
				lane('young', HOUR),
				lane('80h', 80 * HOUR),
				lane('feedback-13d', 13 * DAY, { mode: 'swarm-pr-feedback:x' }),
			];
			const removed = [
				lane('15d', 15 * DAY),
				closed('plain-80h', NOW - 80 * HOUR),
				closed('no-batch', NOW - 80 * HOUR, { mode: LANE_MODE }),
				lane('other-mode', 80 * HOUR, { mode: 'swarm-other' }),
			];
			await seedStore(store.dir, {
				rows: [...overBudget(), ...kept, ...removed],
			});

			await mutate(store.dir, 'go');

			expect(present(store.dir, ids([...kept, ...removed]))).toEqual(ids(kept));
		},
		TIMEOUT,
	);

	it('the class ends exactly at 14 days and ranks above every other old record', () => {
		const order = [
			lane('a', 14 * DAY - 1),
			lane('b', 14 * DAY),
			lane('c', 71 * HOUR),
			closed('d', NOW - 80 * HOUR, {
				closeoutAdvisories: [advisory('bgc1:d', NOW - 2 * DAY)],
			}),
		].map((record) => retentionClass(record, NOW));
		expect(order).toEqual(['workflow-held', 'other', 'young', 'advisory-held']);
	});

	it(
		'the limit of 2,048 closed rows stays, and other old records go first',
		async () => {
			const lanes = Array.from({ length: 1_100 }, (_, i) =>
				small(`lane-${i}`, NOW - 80 * HOUR, { batchId: 'b1', mode: LANE_MODE }),
			);
			const plain = Array.from({ length: 1_000 }, (_, i) =>
				small(`plain-${i}`, NOW - 75 * HOUR),
			);
			await seedStore(store.dir, {
				arm: false,
				ledger: [closed('first', NOW - 80 * HOUR)],
				rows: [...lanes, ...plain],
			});
			// The lanes are the older rows: by write time alone they would go first.
			stampRows(store.dir, [...lanes, ...plain]);

			await mutate(store.dir, 'go');

			const left = [...rows(store.dir).values()].filter(
				({ record }) => record.status === 'consumed',
			);
			expect(left).toHaveLength(2_048);
			expect(present(store.dir, ids(lanes))).toHaveLength(1_100);
			expect(present(store.dir, ids(plain)).length).toBeLessThan(1_000);
		},
		TIMEOUT,
	);

	it(
		'the limit cuts the lanes too, when they alone are over it',
		async () => {
			const lanes = Array.from({ length: 2_100 }, (_, i) =>
				small(`lane-${i}`, NOW - 80 * HOUR, { batchId: 'b1', mode: LANE_MODE }),
			);
			await seedStore(store.dir, {
				arm: false,
				ledger: [closed('first', NOW - 80 * HOUR)],
				rows: lanes,
			});

			await mutate(store.dir, 'go');

			expect(present(store.dir, ids(lanes))).toHaveLength(2_048);
		},
		TIMEOUT,
	);

	it(
		'a pass does not change what an INCOMPLETE completion answers after 80 h',
		async () => {
			const { dir } = store;
			await activatePrWorkflow(dir, PR_ARTIFACT_SESSION_ID, 'PR_REVIEW', {
				prHeadSha: PR_ARTIFACT_HEAD_SHA,
			});
			const lanes = PR_REVIEW_BASE_DIMENSION_IDS.map((workflowLane) => ({
				laneId: `lane-${workflowLane}`,
				workflowLane,
			}));
			const batch = async (
				batchId: string,
				members: typeof lanes,
				options?: Parameters<typeof persistPrReviewBatch>[4],
			) => {
				await enforcePrReviewBaseDimensions(
					dir,
					PR_ARTIFACT_SESSION_ID,
					members,
					{
						batchId,
						prHeadSha: PR_ARTIFACT_HEAD_SHA,
						prReviewResiliencePolicy: LEGACY_PR_REVIEW_RESILIENCE_POLICY,
					},
				);
				await persistPrReviewBatch(
					dir,
					batchId,
					'swarm-pr-review:base',
					members,
					options,
				);
			};
			await batch('five', lanes.slice(0, 5));
			await batch('failed', lanes.slice(5), {
				status: 'error',
				workflowLaneFailureClass: 'contract',
			});
			setNow(NOW + 80 * HOUR);
			const laneIds = [...rows(dir).keys()];
			expect(laneIds).toHaveLength(6);
			const complete = () =>
				completePrWorkflow(
					dir,
					PR_ARTIFACT_SESSION_ID,
					'PR_REVIEW',
					PR_ARTIFACT_HEAD_SHA,
					{ reportVerdict: 'INCOMPLETE' },
				).then(String, (error: Error) => error.message);
			const before = await complete();
			expect(before).toContain('eligible retryable work remains');

			putRows(dir, [...overBudget(), closed('plain-80h', NOW)]);
			pd.readDelegations(dir);
			await mutate(dir, 'go');

			// The pass ran: it removed the plain record of the same age.
			expect(present(dir, ['plain-80h', ...laneIds])).toEqual(laneIds);
			expect(await complete()).toBe(before);
		},
		TIMEOUT,
	);
});
