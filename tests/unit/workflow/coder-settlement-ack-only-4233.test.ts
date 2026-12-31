/**
 * Issue #4233 AC3 / AC4: coder-settlement `ackOnly` replay (commitPrepared
 * "step 2") and the `infraFailure` carrier on the settlement WAL.
 *
 * Step 2 fires only for a COMMITTED WAL whose transition the evidence already
 * records in `workflow.settledTransitionKeys` while a later (usually id-less)
 * event rewrote the tail that the step-1 predicate reads. It returns
 * `{ alreadyApplied: true, ackOnly: true }` and writes NOTHING (no charge, no
 * WAL rewrite). Step 1 (tail still matches, the #2525 repair path) and the
 * keyless pre-fix shape (#2763 re-apply) must keep their exact behavior.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot.js';
import { writeTaskEvidencePairSync } from '../../../src/evidence/authenticated-file.js';
import {
	_internals as gateEvidenceInternals,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence.js';
import { resetSwarmState } from '../../../src/state.js';
import {
	beginCoderSettlement,
	settleCoderDispatch,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement.js';
import {
	commitWorkflowWalHead,
	removeWorkflowWalHead,
} from '../../../src/workflow/workflow-wal-file.js';
import { parseCoderSettlementWal } from '../../../src/workflow/workflow-wal-schema.js';
import { writeApprovedPlan } from '../../helpers/approved-plan.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

const TASK_ID = '1.1';
const TID = 'coder:call-ack-only-4233';
const realAppendReceipt =
	gateEvidenceInternals.appendTaskGateRequirementsReceiptIfNeeded;

let directory = '';
let cleanup = (): void => {};

const evidencePath = (): string =>
	path.join(directory, '.swarm', 'evidence', `${TASK_ID}.json`);
const walPath = (): string =>
	path.join(directory, '.swarm', 'coder-settlements', `${TASK_ID}.json`);
const walBytes = (): string => fs.readFileSync(walPath(), 'utf8');
const evidenceBytes = (): string => fs.readFileSync(evidencePath(), 'utf8');
const readWalJson = (): Record<string, unknown> => JSON.parse(walBytes());

async function workflow() {
	const evidence = await readTaskEvidence(directory, TASK_ID);
	return evidence?.workflow as NonNullable<typeof evidence>['workflow'] & {
		settledTransitionKeys?: string[];
		infraExemptStreak?: number;
		retryProvenance?: unknown[];
	};
}

async function begin(
	declaredFiles: string[] = ['src/example.ts'],
	transitionId = TID,
): Promise<void> {
	await beginCoderSettlement({
		directory,
		taskId: TASK_ID,
		transitionId,
		actor: 'architect',
		expectedGeneration: 0,
		context: {
			declaredFiles,
			baseline: captureWorkspaceSnapshot(directory),
			workflowGeneration: 0,
		},
	});
}

const noMutation = (extra: Record<string, unknown> = {}) =>
	settleCoderDispatch({
		directory,
		taskId: TASK_ID,
		transitionId: TID,
		accepted: false,
		testEngineerExempt: false,
		...extra,
	});

const accepted = (extra: Record<string, unknown> = {}) =>
	settleCoderDispatch({
		directory,
		taskId: TASK_ID,
		transitionId: TID,
		accepted: true,
		testEngineerExempt: false,
		...extra,
	});

/** An id-less verifier dispatch: rewrites lastOutcome, keeps lastTransitionId. */
async function recordVerifierDispatch(generation: number): Promise<void> {
	await transitionTaskWorkflowEvidence(directory, TASK_ID, {
		type: 'dispatch_attempted',
		agentType: 'reviewer',
		expectedGeneration: generation,
	});
}

function stripSettlementIdentity(): void {
	const evidence = JSON.parse(evidenceBytes());
	delete evidence.workflow.settledTransitionKeys;
	delete evidence.workflow.settledCoderDispatchIds;
	delete evidence.workflow.settledCoderDispatchIdsEvicted;
	// #4240: re-seal the authenticated pair after patching the evidence bytes so
	// the fail-closed reader does not quarantine the patched fixture.
	const chainPath = path.join(
		directory,
		'.swarm',
		'evidence',
		'task-gate-requirements',
		`${TASK_ID}.jsonl`,
	);
	writeTaskEvidencePairSync(
		directory,
		TASK_ID,
		Buffer.from(JSON.stringify(evidence, null, 2)),
		fs.existsSync(chainPath) ? fs.readFileSync(chainPath) : null,
	);
}

function forceWalState(state: 'PREPARED' | 'COMMITTED'): void {
	const serialized = JSON.stringify({ ...readWalJson(), state });
	fs.writeFileSync(walPath(), serialized);
	// #4240: re-seal the head over the patched WAL bytes.
	commitWorkflowWalHead(
		'coder-settlement',
		walPath(),
		TASK_ID,
		Buffer.from(serialized),
	);
}

/** #4240: re-seal the head over whatever WAL bytes are currently on disk. */
function sealCurrentWal(): void {
	commitWorkflowWalHead(
		'coder-settlement',
		walPath(),
		TASK_ID,
		fs.readFileSync(walPath()),
	);
}

beforeEach(async () => {
	resetSwarmState();
	settlementInternals.liveDispatches.clear();
	({ dir: directory, cleanup } = createSafeTestDir('coder-ack-only-4233-'));
	await writeApprovedPlan(directory, [
		{ id: TASK_ID, files: ['src/example.ts'] },
	]);
});

afterEach(() => {
	gateEvidenceInternals.appendTaskGateRequirementsReceiptIfNeeded =
		realAppendReceipt;
	settlementInternals.liveDispatches.clear();
	resetSwarmState();
	cleanup();
});

describe('ackOnly replay of a COMMITTED settlement (#4233 AC3)', () => {
	test('R6-3 keyed: no-mutation replay after an id-less verifier dispatch is acked with no second charge and no write', async () => {
		await begin();
		const first = await noMutation();
		expect(first.alreadyApplied).toBe(false);
		expect(first.ackOnly).toBeUndefined();
		await recordVerifierDispatch(0);
		const wf = await workflow();
		// Preconditions that make the leg discriminating: the tail was rewritten
		// (step 1 cannot match), the task is idle, and the key survived.
		expect(wf).toMatchObject({
			state: 'idle',
			generation: 0,
			retryCount: 1,
			lastOutcome: 'dispatch_attempted',
		});
		expect(wf.settledTransitionKeys).toEqual([`${TID}#dispatch_no_mutation`]);
		expect(readWalJson().state).toBe('COMMITTED');
		const walBefore = walBytes();
		const evidenceBefore = evidenceBytes();

		const replay = await noMutation();

		expect(replay.ackOnly).toBe(true);
		expect(replay.alreadyApplied).toBe(true);
		expect(replay.accepted).toBe(false);
		expect((await workflow()).retryCount).toBe(1);
		expect(walBytes()).toBe(walBefore);
		expect(evidenceBytes()).toBe(evidenceBefore);
		expect(replay.evidence.workflow?.lastOutcome).toBe('dispatch_attempted');
	});

	test('R6-3 unkeyed (pre-fix evidence shape): the same replay re-applies and charges a second time, with no ackOnly', async () => {
		await begin();
		await noMutation();
		await recordVerifierDispatch(0);
		stripSettlementIdentity();
		expect((await workflow()).settledTransitionKeys).toBeUndefined();
		expect((await workflow()).settledCoderDispatchIds).toBeUndefined();
		expect((await workflow()).retryCount).toBe(1);

		const replay = await noMutation();

		expect(replay.ackOnly).toBeUndefined();
		expect(replay.alreadyApplied).toBe(false);
		expect((await workflow()).retryCount).toBe(2);
		// The re-apply is what restores the key, so a third replay now acks.
		expect((await workflow()).settledTransitionKeys).toEqual([
			`${TID}#dispatch_no_mutation`,
		]);
		await recordVerifierDispatch(0);
		expect((await noMutation()).ackOnly).toBe(true);
		expect((await workflow()).retryCount).toBe(2);
	});

	test('R5-1: a COMMITTED accepted WAL replayed after gate_recorded is acked, evidence and WAL untouched', async () => {
		await begin();
		const first = await accepted();
		expect(first.alreadyApplied).toBe(false);
		await transitionTaskWorkflowEvidence(directory, TASK_ID, {
			type: 'gate_recorded',
			gate: 'sounding_board',
			sessionId: 'session-ack-only',
			expectedGeneration: 1,
		});
		const wf = await workflow();
		expect(wf.lastOutcome).toBe('gate_recorded');
		expect(wf.generation).toBe(1);
		expect(wf.settledTransitionKeys).toEqual([`${TID}#accepted_mutation`]);
		const walBefore = walBytes();
		const evidenceBefore = evidenceBytes();

		const replay = await accepted();

		expect(replay.ackOnly).toBe(true);
		expect(replay.alreadyApplied).toBe(true);
		expect(replay.accepted).toBe(true);
		expect(walBytes()).toBe(walBefore);
		expect(evidenceBytes()).toBe(evidenceBefore);
		expect((await workflow()).generation).toBe(1);
	});

	test('an accepted_mutation settlementFailed replay after an id-less event is acked with no second charge', async () => {
		await begin();
		await accepted({ settlementFailed: true });
		expect(await workflow()).toMatchObject({
			state: 'rework_required',
			retryCount: 1,
			generation: 1,
		});
		await recordVerifierDispatch(1);
		expect((await workflow()).lastOutcome).toBe('dispatch_attempted');
		const walBefore = walBytes();
		const evidenceBefore = evidenceBytes();

		const replay = await accepted({ settlementFailed: true });

		expect(replay.ackOnly).toBe(true);
		expect(replay.accepted).toBe(true);
		const after = await workflow();
		expect(after.retryCount).toBe(1);
		expect(after.retryProvenance).toHaveLength(1);
		expect(after.state).toBe('rework_required');
		expect(walBytes()).toBe(walBefore);
		expect(evidenceBytes()).toBe(evidenceBefore);
	});

	test('#2525-style crash replay (transition applied, WAL left PREPARED) takes step 1: no ackOnly, WAL reaches COMMITTED, key present', async () => {
		await begin();
		gateEvidenceInternals.appendTaskGateRequirementsReceiptIfNeeded = async (
			...args
		) => {
			if (args[0] === directory && args[4].type === 'accepted_mutation') {
				throw new Error('injected receipt publication crash');
			}
			return realAppendReceipt(...args);
		};
		await expect(accepted()).rejects.toThrow(
			'injected receipt publication crash',
		);
		gateEvidenceInternals.appendTaskGateRequirementsReceiptIfNeeded =
			realAppendReceipt;
		// The crash window: the transition is durable, the WAL is not COMMITTED.
		expect(readWalJson().state).toBe('PREPARED');
		const crashed = await workflow();
		expect(crashed.generation).toBe(1);
		expect(crashed.settledTransitionKeys).toEqual([`${TID}#accepted_mutation`]);

		const replay = await accepted();

		expect(replay.alreadyApplied).toBe(true);
		expect(replay.ackOnly).toBeUndefined();
		expect(readWalJson().state).toBe('COMMITTED');
		const after = await workflow();
		expect(after.generation).toBe(1);
		expect(after.settledTransitionKeys).toEqual([`${TID}#accepted_mutation`]);
	});

	test('a step-1 replay (tail still matches) does not set ackOnly, for both settlement arms', async () => {
		await begin();
		await noMutation();
		const noMutationReplay = await noMutation();
		expect(noMutationReplay.alreadyApplied).toBe(true);
		expect('ackOnly' in noMutationReplay).toBe(false);
		expect((await workflow()).retryCount).toBe(1);

		fs.rmSync(walPath());
		// #4240 R3: removing the WAL file strands its authenticated head, which
		// the fail-closed reader would read as a deletion-after-commit. Clear the
		// head too so the fresh round below starts from a genuine absence.
		removeWorkflowWalHead('coder-settlement', walPath(), TASK_ID);
		settlementInternals.liveDispatches.clear();
		// Fresh accepted round on the same task at its current generation.
		await beginCoderSettlement({
			directory,
			taskId: TASK_ID,
			transitionId: 'coder:call-step1-accepted',
			actor: 'architect',
			expectedGeneration: 0,
			context: {
				declaredFiles: ['src/example.ts'],
				baseline: captureWorkspaceSnapshot(directory),
				workflowGeneration: 0,
			},
		});
		const settle = () =>
			settleCoderDispatch({
				directory,
				taskId: TASK_ID,
				transitionId: 'coder:call-step1-accepted',
				accepted: true,
				testEngineerExempt: false,
			});
		expect((await settle()).alreadyApplied).toBe(false);
		const acceptedReplay = await settle();
		expect(acceptedReplay.alreadyApplied).toBe(true);
		expect('ackOnly' in acceptedReplay).toBe(false);
	});

	test('a PREPARED WAL never acks through step 2, even with a key hit and a tail miss (COMMITTED conjunct)', async () => {
		await begin();
		await noMutation();
		await recordVerifierDispatch(0);
		forceWalState('PREPARED');
		expect((await workflow()).settledTransitionKeys).toEqual([
			`${TID}#dispatch_no_mutation`,
		]);

		const replay = await noMutation();

		expect(replay.ackOnly).toBeUndefined();
		expect(replay.alreadyApplied).toBe(false);
		expect(readWalJson().state).toBe('COMMITTED');
		// The durable key still dedups the charge inside the reducer.
		expect((await workflow()).retryCount).toBe(1);
	});

	test('an ABORTED WAL is never acked through step 2', async () => {
		await begin();
		await noMutation();
		await recordVerifierDispatch(0);
		fs.writeFileSync(
			walPath(),
			JSON.stringify({
				...readWalJson(),
				state: 'ABORTED',
				abortReason: 'test abort',
			}),
		);
		sealCurrentWal();
		await expect(noMutation()).rejects.toThrow(
			'CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT',
		);
		expect((await workflow()).retryCount).toBe(1);
	});
});

describe('infraFailure on the settlement WAL (#4233 AC4, R3-8)', () => {
	test('a no-mutation settle with infraFailure records it on the WAL and is exempt from the retry charge', async () => {
		await begin();
		const result = await noMutation({ infraFailure: true });
		expect(result.alreadyApplied).toBe(false);
		expect(readWalJson().infraFailure).toBe(true);
		const wf = await workflow();
		expect(wf.retryCount).toBe(0);
		expect(wf.infraExemptStreak).toBe(1);
		expect(wf.retryHistory).toEqual(['dispatch_no_mutation']);
		expect(wf.retryProvenance).toBeUndefined();
	});

	test('control: the same no-mutation settle without infraFailure is charged and leaves no infraFailure on the WAL', async () => {
		await begin();
		await noMutation();
		expect('infraFailure' in readWalJson()).toBe(false);
		const wf = await workflow();
		expect(wf.retryCount).toBe(1);
		expect(wf.infraExemptStreak).toBeUndefined();
	});

	test('an infra replay stays exempt: no second streak step and no charge', async () => {
		await begin();
		await noMutation({ infraFailure: true });
		const replay = await noMutation({ infraFailure: true });
		expect(replay.alreadyApplied).toBe(true);
		const wf = await workflow();
		expect(wf.retryCount).toBe(0);
		expect(wf.infraExemptStreak).toBe(1);
	});

	test('infraFailure with an accepted (observed in-scope change) settlement is not recorded and the accepted path is unaffected', async () => {
		await begin();
		const result = await accepted({ infraFailure: true });
		expect(result.accepted).toBe(true);
		expect('infraFailure' in readWalJson()).toBe(false);
		const wf = await workflow();
		expect(wf).toMatchObject({
			state: 'coder_delegated',
			generation: 1,
			retryCount: 0,
		});
		expect(wf.infraExemptStreak).toBeUndefined();
		expect(wf.lastOutcome).toBe('accepted_mutation');
	});

	test('an empty-scope mutation promoted to accepted drops infraFailure and is charged as settlementFailed', async () => {
		await begin([]);
		const result = await noMutation({
			infraFailure: true,
			observedFiles: ['src/unattributed.ts'],
		});
		expect(result.accepted).toBe(true);
		expect('infraFailure' in readWalJson()).toBe(false);
		expect(await workflow()).toMatchObject({
			state: 'rework_required',
			retryCount: 1,
			lastOutcome: 'accepted_mutation_failed',
		});
	});

	test('#4120 pin: a settlementFailed accepted settlement with infraFailure is still charged', async () => {
		await begin();
		await accepted({ settlementFailed: true, infraFailure: true });
		expect('infraFailure' in readWalJson()).toBe(false);
		const wf = await workflow();
		expect(wf).toMatchObject({ state: 'rework_required', retryCount: 1 });
		expect(wf.infraExemptStreak).toBeUndefined();
	});

	test('infraFailure is recorded on a fresh WAL only: a replay of a PREPARED WAL that lacks it does not gain it and is charged', async () => {
		await begin();
		const dispatched = readWalJson();
		fs.writeFileSync(
			walPath(),
			JSON.stringify({
				...dispatched,
				state: 'PREPARED',
				accepted: false,
				testEngineerExempt: false,
				settlementFailed: false,
			}),
		);
		sealCurrentWal();
		await noMutation({ infraFailure: true });
		expect('infraFailure' in readWalJson()).toBe(false);
		expect((await workflow()).retryCount).toBe(1);
	});
});

describe('WAL parser: untrackedAsync / infraFailure must be booleans', () => {
	const WAL_FILE = '/tmp/coder-settlements/1.1.json';
	function walWith(extra: Record<string, unknown>): string {
		return JSON.stringify({
			version: 1,
			state: 'DISPATCHED',
			taskId: TASK_ID,
			transitionId: TID,
			actor: 'architect',
			processId: 1234,
			runtimeId: 'runtime-1',
			expectedGeneration: 0,
			recordedAt: '2026-08-16T00:00:00.000Z',
			context: {
				declaredFiles: ['src/example.ts'],
				baseline: {
					directory: '/tmp/project',
					gitHead: null,
					dirtyHash: null,
					prHeadSha: null,
					scope: null,
					changedFiles: [],
				},
			},
			...extra,
		});
	}

	for (const field of ['untrackedAsync', 'infraFailure'] as const) {
		test(`${field}: true and false parse and round-trip`, () => {
			expect(
				parseCoderSettlementWal(walWith({ [field]: true }), WAL_FILE),
			).toMatchObject({ [field]: true });
			expect(
				parseCoderSettlementWal(walWith({ [field]: false }), WAL_FILE),
			).toMatchObject({ [field]: false });
			expect(field in parseCoderSettlementWal(walWith({}), WAL_FILE)).toBe(
				false,
			);
		});

		for (const bad of ['true', 1, 0, null, {}, []]) {
			test(`${field}: ${JSON.stringify(bad)} is rejected as CODER_SETTLEMENT_WAL_UNREADABLE`, () => {
				expect(() =>
					parseCoderSettlementWal(walWith({ [field]: bad }), WAL_FILE),
				).toThrow('CODER_SETTLEMENT_WAL_UNREADABLE');
			});
		}
	}

	test('a non-boolean field on disk makes settleCoderDispatch refuse the WAL', async () => {
		await begin();
		fs.writeFileSync(
			walPath(),
			JSON.stringify({ ...readWalJson(), infraFailure: 'yes' }),
		);
		await expect(noMutation()).rejects.toThrow(
			'CODER_SETTLEMENT_WAL_UNREADABLE',
		);
	});
});
