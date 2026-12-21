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
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
	clearParkedCompletionReconcileStateForTests,
	listPendingCompletions,
	parkedCompletionReconcileTimerCountForTests,
	pendingCompletionsInternals,
} from '../../../../src/background/pending-completions';
import { findDelegationForCompletion } from '../../../../src/background/pending-delegations';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../../src/gate-evidence';
import { openCodeSwarmV2Setup } from '../../../../src/host/v2/setup';
import type { V1HooksSubset, V2InitInput } from '../../../../src/host/v2/types';
import OpenCodeSwarm, {
	overrideIndexInternalsForTest,
} from '../../../../src/index';
import { ensureAgentSession, resetSwarmState } from '../../../../src/state';
import { writeApprovedPlan } from '../../../helpers/approved-plan';
import { createIsolatedTestEnv } from '../../../helpers/isolated-test-env';
import { createSafeTestDir } from '../../../helpers/safe-test-dir';

const PARENT = 'ses_parent4234e2e';
const CHILD = 'ses_coderchild4234e2e';
const TASK = '1.1';
const PARK_RECONCILE_DELAY_MS = 400;
const realParkDelay = pendingCompletionsInternals.parkReconcileDelayMs;

let directory = '';
let cleanupDir: () => void = () => {};
let restoreInit: () => void = () => {};
let restoreEnv: () => void = () => {};
let disposeSetup: (() => Promise<void>) | null = null;

type HookCb = (event: unknown) => unknown;

beforeEach(() => {
	resetSwarmState();
	clearParkedCompletionReconcileStateForTests();
	pendingCompletionsInternals.parkReconcileDelayMs = PARK_RECONCILE_DELAY_MS;
	({ dir: directory, cleanup: cleanupDir } =
		createSafeTestDir('v2-async-e2e-4234-'));
	restoreEnv = createIsolatedTestEnv().cleanup;
	restoreInit = overrideIndexInternalsForTest({
		schedulePostResolutionTasks: () => {},
	});
});

afterEach(async () => {
	await disposeSetup?.();
	disposeSetup = null;
	clearParkedCompletionReconcileStateForTests();
	pendingCompletionsInternals.parkReconcileDelayMs = realParkDelay;
	restoreInit();
	restoreEnv();
	resetSwarmState();
	cleanupDir();
});

function git(...args: string[]): void {
	const r = spawnSync('git', ['-C', directory, ...args], {
		stdio: 'ignore',
		timeout: 20_000,
		windowsHide: true,
	});
	if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
}

function walState(): unknown {
	try {
		return JSON.parse(
			readFileSync(
				join(directory, '.swarm', 'coder-settlements', `${TASK}.json`),
				'utf8',
			),
		).state;
	} catch {
		return null;
	}
}

async function until<T>(
	probe: () => T | Promise<T>,
	done: (value: T) => boolean,
	timeoutMs = 20_000,
): Promise<T> {
	const deadline = performance.now() + timeoutMs;
	let value = await probe();
	while (!done(value) && performance.now() < deadline) {
		await Bun.sleep(40);
		value = await probe();
	}
	return value;
}

interface Harness {
	before: HookCb;
	after: HookCb;
	/** Release the (initially blocked) event stream so it yields the completion. */
	releaseEvent: () => void;
	/** Parked-entry and timer snapshot taken right after the pump captured. */
	captured: Promise<{ parked: number; timers: number }>;
}

/**
 * Real v2 setup at `version` with the config as given; the event stream yields
 * the `<background-result>` completion for CHILD once `releaseEvent()` is called.
 */
async function setupV2(
	version: string,
	config: Record<string, unknown>,
): Promise<Harness> {
	mkdirSync(join(directory, '.opencode'), { recursive: true });
	writeFileSync(
		join(directory, '.opencode', 'opencode-swarm.json'),
		JSON.stringify(config),
	);
	const hookCalls: Array<{ name: string; cb: HookCb }> = [];
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let resolveCaptured: (v: { parked: number; timers: number }) => void =
		() => {};
	const captured = new Promise<{ parked: number; timers: number }>((r) => {
		resolveCaptured = r;
	});
	const completionEnvelope = {
		type: 'session.synthetic',
		data: {
			sessionID: PARENT,
			text: `<background-result kind="subagent" sessionID="${CHILD}" state="completed">\ndone\n</background-result>`,
			metadata: { source: 'subagent', childID: CHILD, state: 'completed' },
		},
	};
	const ctx = {
		app: { name: 'opencode', version, channel: 'test' },
		location: {
			directory,
			workspaceID: 'w',
			project: { id: 'p', directory, canonical: directory },
		},
		options: {},
		tool: {
			transform: async () => ({ dispose: async () => {} }),
			reload: async () => {},
			list: async () => [],
			hook: async (name: string, cb: HookCb) => {
				hookCalls.push({ name, cb });
				return { dispose: async () => {} };
			},
		},
		agent: {
			transform: async () => ({ dispose: async () => {} }),
			reload: async () => {},
		},
		command: {
			transform: async () => ({ dispose: async () => {} }),
			reload: async () => {},
		},
		session: { hook: async () => ({ dispose: async () => {} }) },
		event: {
			// A real async iterator. NO session.tool.progress is ever yielded, so
			// the child is never registered as a verified native child.
			subscribe: () =>
				(async function* () {
					await gate;
					yield completionEnvelope;
					// The pump awaits the capture inline before resuming here.
					resolveCaptured({
						parked: (await listPendingCompletions(directory)).length,
						timers: parkedCompletionReconcileTimerCountForTests(),
					});
				})(),
		},
		permission: {},
	} as never;
	disposeSetup = await openCodeSwarmV2Setup(ctx, {
		runInit: async (input: V2InitInput) =>
			(await OpenCodeSwarm.server(input as never)) as unknown as V1HooksSubset,
	} as never);
	const find = (name: string): HookCb => {
		const hook = hookCalls.find((c) => c.name === name);
		if (!hook) throw new Error(`v2 hook ${name} was not registered`);
		return hook.cb;
	};
	return {
		before: find('execute.before'),
		after: find('execute.after'),
		releaseEvent: release,
		captured,
	};
}

const taskPrompt = `TASK: ${TASK}\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented`;

function subagentEvent(id: string, agent: 'coder' | 'reviewer') {
	return {
		tool: 'subagent',
		sessionID: PARENT,
		agent: 'architect',
		messageID: `msg-${id}`,
		id,
		input: { agent, prompt: taskPrompt },
	};
}

async function seedRepoAndPlan(): Promise<void> {
	git('init');
	git('config', 'user.email', 'tests@example.com');
	git('config', 'user.name', 'Tests');
	git('config', 'commit.gpgsign', 'false');
	git('config', 'core.autocrlf', 'false');
	writeFileSync(join(directory, 'base.txt'), 'base\n');
	git('add', 'base.txt');
	git('commit', '-m', 'seed');
	appendFileSync(
		join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n.opencode/\n',
	);
	await writeApprovedPlan(directory, [{ id: TASK, files: ['src/feature.ts'] }]);
}

/** Dispatch the coder through the real before/after adapters (2.4+ shape). */
async function dispatchCoder(h: Harness): Promise<void> {
	const session = ensureAgentSession(PARENT, 'architect', directory);
	session.currentTaskId = TASK;
	session.lastCoderDelegationTaskId = TASK;
	await h.before(subagentEvent('coder-call', 'coder'));
	await h.after({
		...subagentEvent('coder-call', 'coder'),
		status: 'completed',
		result: {
			content: [
				{
					type: 'text',
					text: `<background-result kind="subagent" sessionID="${CHILD}" state="running">\nBackground task started\n</background-result>`,
				},
			],
		},
	});
}

async function reviewerRefusal(h: Harness): Promise<string | null> {
	try {
		await h.before(subagentEvent('reviewer-call', 'reviewer'));
		return null;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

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
