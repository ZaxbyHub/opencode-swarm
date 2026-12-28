import { afterEach, beforeEach, expect } from 'bun:test';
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
import {
	type BackgroundDelegationRecord,
	findDelegationForCompletion,
	MAX_INGESTION_REDRIVE_ATTEMPTS,
} from '../../../../src/background/pending-delegations';
import {
	getCoordinationState,
	transitionCoordinationState,
} from '../../../../src/db';
import {
	captureReviewerScopeFileFingerprint,
	reviewerScopeCaptureToFingerprint,
} from '../../../../src/hooks/reviewer-scope-file-fingerprint';
import { beginApprovedReviewerScopeLifecycle } from '../../../../src/hooks/reviewer-scope-lifecycle';
import { clearTrackedNativeChildrenForTests } from '../../../../src/host/v2/native-async-mode';
import { openCodeSwarmV2Setup } from '../../../../src/host/v2/setup';
import type { V1HooksSubset, V2InitInput } from '../../../../src/host/v2/types';
import OpenCodeSwarm, {
	overrideIndexInternalsForTest,
} from '../../../../src/index';
import {
	ensureAgentSession,
	getReviewerScopeGenerationForCoderCall,
	resetSwarmState,
} from '../../../../src/state';
import { writeApprovedPlan } from '../../../helpers/approved-plan';
import { createIsolatedTestEnv } from '../../../helpers/isolated-test-env';
import { createSafeTestDir } from '../../../helpers/safe-test-dir';
import { repeatNativeEdits } from './_native-coder-edits-4313';
import {
	inputStarted,
	progress,
} from './_scope-activation-progress-3401-helpers';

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

export function installCoderHarness() {
	beforeEach(() => {
		clearTrackedNativeChildrenForTests();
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
		clearTrackedNativeChildrenForTests();
		disposeSetup = null;
		clearParkedCompletionReconcileStateForTests();
		pendingCompletionsInternals.parkReconcileDelayMs = realParkDelay;
		restoreInit();
		restoreEnv();
		resetSwarmState();
		cleanupDir();
	});
}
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
	activateChild: () => Promise<void>;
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
	let activate!: () => void;
	let activated!: () => void;
	const activation = new Promise<void>((resolve) => {
		activate = resolve;
	});
	const delivered = new Promise<void>((resolve) => {
		activated = resolve;
	});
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
			// The original 2.6.4 controls omit progress and exercise parking.
			subscribe: () =>
				(async function* () {
					if (
						await Promise.race([
							activation.then(() => true),
							gate.then(() => false),
						])
					) {
						yield inputStarted(PARENT, 'coder-call', 'subagent');
						yield progress(PARENT, 'coder-call', CHILD);
						activated();
					}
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
		activateChild: () => {
			activate();
			return delivered;
		},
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

async function reviewerRefusalWithCompletion(
	h: Harness,
	record: BackgroundDelegationRecord | null,
): Promise<string | null> {
	const namespace = 'background.pending-delegation';
	const original = (await findDelegationForCompletion(directory, CHILD))
		?.record;
	if (!original) throw new Error('Expected an authoritative completion record');
	function replay(snapshot: BackgroundDelegationRecord, step: string): void {
		const current = getCoordinationState(directory, namespace, CHILD);
		const payload = JSON.stringify(snapshot);
		const update = transitionCoordinationState(directory, {
			namespace,
			entityKey: CHILD,
			expectedRevision: current?.revision ?? null,
			generation: Math.max(snapshot.generation ?? 1, 1),
			status: snapshot.status,
			payload,
			event: {
				streamId: CHILD,
				idempotencyKey: `fixture-${current?.revision}-${step}`,
				eventType: snapshot.status,
				payload,
			},
		});
		expect(update.outcome).toBe('applied');
	}
	try {
		// An unrelated call is equivalent to no matching completion for the reviewer.
		replay(record ?? { ...original, callID: 'unrelated-coder-call' }, 'replay');
		return await reviewerRefusal(h);
	} finally {
		replay(original, 'restore');
	}
}

export {
	CHILD,
	PARENT,
	TASK,
	PARK_RECONCILE_DELAY_MS,
	directory,
	until,
	walState,
	setupV2,
	seedRepoAndPlan,
	dispatchCoder,
	reviewerRefusal,
};
export async function replayNativeCoder(scenario: string) {
	const explicit = scenario === 'explicit';
	await seedRepoAndPlan();
	const file = 'src/feature.ts';
	const path = join(directory, file);
	mkdirSync(join(directory, 'src'), { recursive: true });
	writeFileSync(path, 'initial\n');
	git('add', file);
	git('commit', '-m', 'initial content');
	const h = await setupV2('2.6.7', {
		auto_review: { enabled: true },
		hooks: { background_subagents: true },
	});
	const session = ensureAgentSession(PARENT, 'architect', directory);
	session.currentTaskId = TASK;
	session.lastCoderDelegationTaskId = TASK;
	const dispatch = subagentEvent('coder-call', 'coder');
	if (explicit) Object.assign(dispatch.input, { background: true });
	await h.before(dispatch);
	await h.activateChild();
	if (!explicit) expect(dispatch.input).not.toHaveProperty('background');
	await h.after({
		...dispatch,
		status: 'completed',
		result: {
			output: {
				sessionID: CHILD,
				status: 'running',
				output: 'Background task started',
			},
			content: 'Background task started',
			metadata: { sessionID: CHILD, status: 'running' },
		},
	});
	const generation = () =>
		getReviewerScopeGenerationForCoderCall({
			parentSessionID: PARENT,
			taskId: TASK,
			coderCallID: 'coder-call',
		});
	expect(generation()?.status).toBe('collecting');
	const pendingRecord = (await findDelegationForCompletion(directory, CHILD))
		?.record;
	expect(pendingRecord?.status).toBe('pending');
	await repeatNativeEdits(h, directory, file, CHILD, generation);
	const drift = scenario === 'drift' || scenario === 'isolated';
	if (drift) writeFileSync(path, 'unattributed change\n');
	h.releaseEvent();
	await h.captured;
	const lookup = await until(
		() => findDelegationForCompletion(directory, CHILD),
		(value) =>
			value?.record.status === 'consumed' ||
			value?.record.status === 'ingestion_error',
	);
	expect(lookup?.record.terminalResult?.status).toBe('completed');
	expect(lookup?.record.coderSettlement).toMatchObject({
		state: 'settled',
		observedFiles: [file],
	});
	if (drift) {
		expect(lookup?.record.status).toBe('ingestion_error');
		expect(generation()?.status).toBe('collecting');
		const dispatchRefusal = await reviewerRefusal(h);
		expect(dispatchRefusal).not.toBeNull();
		const record = lookup?.record;
		if (!record?.ingestion) throw new Error('Expected rejected ingestion');
		if (scenario === 'isolated') {
			const isolatedRefusal = await reviewerRefusalWithCompletion(h, {
				...record,
				worktree: {
					callID: record.callID,
					parentSessionId: PARENT,
					planTaskId: TASK,
					taskId: TASK,
					worktreePath: directory,
					worktreeId: 'test-worktree',
					worktreeSessionId: CHILD,
					branchName: 'test-worktree',
					mergeStrategy: 'merge',
					laneIndex: 0,
					worktreeDir: directory,
				},
			});
			expect(isolatedRefusal).toContain(
				'ACTION[architect]: if ingestion cannot recover, re-dispatch the coder if its result is still needed',
			);
			return { dispatchRefusal: isolatedRefusal };
		}
		const pendingRefusal = await reviewerRefusalWithCompletion(
			h,
			pendingRecord ?? null,
		);
		expect(pendingRefusal).toContain('REVIEWER_HANDOFF_PENDING');
		expect(pendingRefusal).toContain(
			'ACTION[architect]: inspect the background completion record for the handoff result',
		);
		const missingRefusal = await reviewerRefusalWithCompletion(h, null);
		expect(missingRefusal).toContain('REVIEWER_HANDOFF_PENDING');
		expect(missingRefusal).toContain(
			'ACTION[architect]: inspect the coder completion and scope publication result. If the handoff failed, commit or safely set aside',
		);
		const abandonedRefusal = await reviewerRefusalWithCompletion(h, {
			...record,
			ingestion: {
				...record.ingestion,
				attempt: MAX_INGESTION_REDRIVE_ATTEMPTS,
			},
		});
		expect(abandonedRefusal).toContain('handoff abandoned');
		expect(abandonedRefusal).toContain('retryable=false');
		expect(abandonedRefusal).toContain(
			'ACTION[architect]: commit or safely set aside',
		);
		const refusal = await beginApprovedReviewerScopeLifecycle({
			directory,
			tool: 'Task',
			args: { subagent_type: 'reviewer', prompt: taskPrompt },
			parentSessionID: PARENT,
			callID: 'reviewer-call',
			maxBytes: 65536,
		}).catch((error: Error) => error.message);
		return {
			refusal,
			dispatchRefusal,
			reason: lookup?.record.ingestion?.lastReason,
		};
	}
	return {
		background: generation()?.background,
		status: lookup?.record.status,
		reason: lookup?.record.ingestion?.lastReason,
		generationStatus: generation()?.status,
		fingerprints: generation()?.modifiedFileFingerprints,
		expected: reviewerScopeCaptureToFingerprint(
			captureReviewerScopeFileFingerprint(directory, file),
		),
		pending: (await listPendingCompletions(directory)).length,
	};
}
