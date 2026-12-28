/**
 * Issue #4234 PC-8, real OpenCode 2.4+ leg: a foreground-shaped coder Task whose
 * host result is a `<background-result kind="subagent" state="running">`
 * placeholder is TRACKED by default (config omits `hooks.background_subagents`),
 * and its completion, delivered ONLY through the real v2 event pump with NO
 * progress event, settles the coder round.
 *
 * Chain driven for real (no hand-built applier):
 *   openCodeSwarmV2Setup(2.6.4) -> OpenCodeSwarm.server -> captured
 *   ctx.tool.hook('execute.before'/'execute.after') callbacks (onV2ToolBefore /
 *   onV2ToolAfter) -> real event.subscribe iterator -> createPumpCompletionCapture
 *   (park) -> the production parked-reconcile runner registered by src/index.ts
 *   -> observer settlement -> a reviewer dispatch.
 *
 * On a 2.4+ host nothing calls rememberVerifiedNativeChild, so the live mapped
 * path drops the completion; park -> reconcile is the only route.
 *
 * Revert checks: removing `v2AsyncSubagentResultHost` from the default makes the
 * parked-reconcile runner unregistered (timer count 0), the WAL stays DISPATCHED
 * and the reviewer is refused with CODER_DISPATCH_IN_PROGRESS.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listPendingCompletions } from '../../../../src/background/pending-completions';
import { findDelegationForCompletion } from '../../../../src/background/pending-delegations';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../../src/gate-evidence';
import {
	CHILD,
	directory,
	dispatchCoder,
	installCoderHarness,
	PARENT,
	PARK_RECONCILE_DELAY_MS,
	reviewerRefusal,
	seedRepoAndPlan,
	setupV2,
	TASK,
	until,
	walState,
} from './_async-coder-harness';

installCoderHarness();
describe('v2 2.6.4 coder round settles through park -> reconcile (#4234 PC-8)', () => {
	test('config omitted: running placeholder is tracked, the parked completion is reconciled and settles the coder, then a reviewer is admitted', async () => {
		await seedRepoAndPlan();
		const h = await setupV2('2.6.4', {});
		await dispatchCoder(h);

		// Precondition: the running placeholder was durably tracked and the
		// coder round is open and owned.
		const row = (await findDelegationForCompletion(directory, CHILD))?.record;
		expect(row).toMatchObject({
			status: 'pending',
			callID: 'coder-call',
			parentSessionId: PARENT,
			normalizedAgent: 'coder',
		});
		expect(walState()).toBe('DISPATCHED');
		const before = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, TASK),
		);
		expect(before.openCoderDispatchId).toBe('coder:coder-call');

		// The coder works; the host then delivers the completion notice.
		mkdirSync(join(directory, 'src'), { recursive: true });
		writeFileSync(join(directory, 'src', 'feature.ts'), 'feature\n');
		h.releaseEvent();

		// 1) Parked, with the production reconcile runner armed.
		const snapshot = await h.captured;
		expect(snapshot.parked).toBe(1);
		expect(snapshot.timers).toBeGreaterThan(0);

		// 2) The reconcile applies it and the coder round settles.
		const settled = await until(walState, (state) => state !== 'DISPATCHED');
		expect(settled).not.toBe('DISPATCHED');
		const lookup = await until(
			() => findDelegationForCompletion(directory, CHILD),
			(l) => l?.record.status === 'consumed',
		);
		expect(lookup?.record.status).toBe('consumed');
		expect(lookup?.record.terminalResult?.status).toBe('completed');
		expect(await listPendingCompletions(directory)).toHaveLength(0);

		// 3) Workflow settled by the background completion, charged nothing.
		const after = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, TASK),
		);
		expect(after.openCoderDispatchId).toBeUndefined();
		expect(after.lastTransitionId).toBe(`background-coder:${CHILD}`);
		expect(after.generation).toBe(before.generation + 1);
		expect(after.retryCount).toBe(before.retryCount);

		// 4) The next gate dispatch is not blocked by the coder round. With the
		// round settled the only remaining precondition is Stage A, recorded here
		// through the real workflow transition (the control test shows the same
		// reviewer dispatch is refused while the coder WAL stays DISPATCHED).
		await transitionTaskWorkflowEvidence(directory, TASK, {
			type: 'stage_a_passed',
			expectedGeneration: after.generation,
			transitionId: 'pre-check-tool:e2e-4234',
		});
		const refusal = await reviewerRefusal(h);
		expect(refusal ?? '').not.toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(refusal).toBeNull();
	}, 60_000);

	test('control: explicit background_subagents:false never reconciles, the WAL stays DISPATCHED and the reviewer is refused', async () => {
		await seedRepoAndPlan();
		const h = await setupV2('2.6.4', {
			hooks: { background_subagents: false },
		});
		await dispatchCoder(h);
		expect(await findDelegationForCompletion(directory, CHILD)).toBeNull();

		mkdirSync(join(directory, 'src'), { recursive: true });
		writeFileSync(join(directory, 'src', 'feature.ts'), 'feature\n');
		h.releaseEvent();
		const snapshot = await h.captured;
		// No reconcile runner is registered while tracking is off.
		expect(snapshot.timers).toBe(0);
		await Bun.sleep(PARK_RECONCILE_DELAY_MS + 600);

		expect(walState()).toBe('DISPATCHED');
		const refusal = await reviewerRefusal(h);
		expect(refusal).toContain('CODER_DISPATCH_IN_PROGRESS');
	}, 60_000);
});
