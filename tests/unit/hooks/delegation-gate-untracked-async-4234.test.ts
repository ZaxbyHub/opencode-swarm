/**
 * Issues #4234 / #4202 (C, D.4, AC7, PC-11, PC-37) through the real hook.
 *
 * - C: a foreground coder whose Task returns a running placeholder while
 *   background tracking is off keeps its DISPATCHED WAL (the task stays
 *   blocked), gains the durable `untrackedAsync` marker and exactly one
 *   CODER_DISPATCH_UNTRACKED_ASYNC advisory carrying the operator hint.
 *   With tracking on there is no marker and no advisory.
 * - AC7: a coder launch refused in toolBefore opens no round.
 * - D.4 / PC-11: a legacy-dialect background coder opens its coder round in
 *   toolAfter once its delegation row is durable, but not when its
 *   `background-coder:<corr>` completion already settled.
 * - PC-37: the CODER_SETTLEMENT_ABORTED advisory no longer advises stash.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import * as gateEvidence from '../../../src/gate-evidence';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { resetStandardWorktreeIsolationState } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { setStoredInputArgs } from '../../../src/hooks/guardrails/stored-input-args';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import {
	abortCoderSettlement,
	releaseCoderDispatchOwnership,
	_internals as settlementInternals,
	untrackedAsyncCoderHint,
} from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 10_000,
		maxBuffer: 128 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

function makeConfig(background: boolean | undefined): PluginConfig {
	const hooks: Record<string, unknown> = { delegation_gate: true };
	if (background !== undefined) {
		hooks.background_subagents = background;
		hooks.background_pending_timeout_minutes = 30;
	}
	return {
		max_iterations: 5,
		qa_retry_limit: 3,
		inject_phase_reminders: true,
		hooks,
		worktree: { policy: 'disabled' },
	} as PluginConfig;
}

const coderArgs = (extra: Record<string, unknown> = {}) => ({
	subagent_type: 'coder',
	task_id: '1.1',
	prompt: 'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented',
	...extra,
});

const runningResult = () => ({
	state: 'running',
	output:
		'<task id="coder-session" state="running">Background task started</task>',
	metadata: { background: true, jobId: 'coder-job' },
});

let directory = '';
let cleanup = (): void => {};

function walPath(): string {
	return path.join(directory, '.swarm', 'coder-settlements', '1.1.json');
}

function readWal(): Record<string, unknown> | null {
	try {
		return JSON.parse(fs.readFileSync(walPath(), 'utf8'));
	} catch {
		return null;
	}
}

const snapshot = async () =>
	getTaskWorkflowSnapshot(await readTaskEvidence(directory, '1.1'));

function advisories(): string[] {
	return [
		...(ensureAgentSession('parent', 'architect', directory)
			.pendingAdvisoryMessages ?? []),
	];
}

async function setup(prefix: string): Promise<void> {
	resetSwarmState();
	settlementInternals.liveDispatches.clear();
	const safe = createSafeTestDir(prefix);
	directory = safe.dir;
	cleanup = safe.cleanup;
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	git(directory, ['init']);
	git(directory, ['config', 'user.email', 'tests@example.com']);
	git(directory, ['config', 'user.name', 'Tests']);
	fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
	fs.writeFileSync(path.join(directory, 'src', 'feature.ts'), 'export {};\n');
	git(directory, ['add', '.']);
	git(directory, ['commit', '-m', 'test: seed repository']);
	fs.appendFileSync(
		path.join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n',
	);
	await writeApprovedPlan(directory, [
		{ id: '1.1', files: ['src/feature.ts'] },
	]);
	const session = ensureAgentSession('parent', 'architect', directory);
	session.currentTaskId = '1.1';
	session.lastCoderDelegationTaskId = '1.1';
}

function teardown(): void {
	releaseCoderDispatchOwnership(directory, '1.1', 'coder:coder-call');
	resetStandardWorktreeIsolationState();
	resetSwarmState();
	settlementInternals.liveDispatches.clear();
	cleanup();
}

function legacyHook(background: boolean | undefined) {
	return createDelegationGateHook(
		makeConfig(background),
		directory,
		undefined,
		{ subagentDialect: 'legacy' },
	);
}

describe('#4234 C: untracked running coder placeholder marks the WAL and advises', () => {
	beforeEach(() => setup('untracked-async-4234-'));
	afterEach(teardown);

	test('tracking off: the WAL gains untrackedAsync, stays DISPATCHED, and one advisory carries the hint', async () => {
		const hook = legacyHook(undefined);
		const args = coderArgs();
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		expect(readWal()?.untrackedAsync).toBeUndefined();
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
			runningResult(),
		);
		const wal = readWal();
		expect(wal?.state).toBe('DISPATCHED');
		expect(wal?.transitionId).toBe('coder:coder-call');
		expect(wal?.untrackedAsync).toBe(true);
		const untracked = advisories().filter((m) =>
			m.startsWith('CODER_DISPATCH_UNTRACKED_ASYNC:'),
		);
		expect(untracked).toHaveLength(1);
		expect(untracked[0]).toContain(
			'task 1.1 dispatch coder-call returned a running placeholder while background tracking is off',
		);
		expect(untracked[0]).toContain(untrackedAsyncCoderHint('1.1'));
		expect(untracked[0]).toContain('hooks.background_subagents');
		// The task stays blocked: the coder round is still open.
		expect((await snapshot()).openCoderDispatchId).toBe('coder:coder-call');
	});

	test('tracking on (hooks.background_subagents true): no marker, no advisory', async () => {
		const hook = legacyHook(true);
		const args = coderArgs();
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
			runningResult(),
		);
		expect(readWal()?.untrackedAsync).toBeUndefined();
		expect(
			advisories().some((m) => m.includes('CODER_DISPATCH_UNTRACKED_ASYNC')),
		).toBe(false);
	});

	test('a normal completed foreground coder is never marked', async () => {
		const hook = legacyHook(undefined);
		const args = coderArgs();
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = 2;\n',
		);
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
			{ state: 'completed', output: 'implemented feature', metadata: {} },
		);
		expect(readWal()?.untrackedAsync).toBeUndefined();
		expect(readWal()?.state).toBe('COMMITTED');
		expect(
			advisories().some((m) => m.includes('CODER_DISPATCH_UNTRACKED_ASYNC')),
		).toBe(false);
	});

	test('a WAL no longer DISPATCHED (aborted before the placeholder arrived) is not marked and no advisory is pushed', async () => {
		const hook = legacyHook(undefined);
		const args = coderArgs();
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		await abortCoderSettlement({
			directory,
			taskId: '1.1',
			transitionId: 'coder:coder-call',
			reason: 'aborted before the placeholder',
		});
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
			runningResult(),
		);
		expect(readWal()?.state).toBe('ABORTED');
		expect(readWal()?.untrackedAsync).toBeUndefined();
		expect(
			advisories().some((m) => m.includes('CODER_DISPATCH_UNTRACKED_ASYNC')),
		).toBe(false);
	});
});

describe('#4202 AC7: a refused coder launch opens no round', () => {
	beforeEach(() => setup('ac7-refused-4234-'));
	afterEach(teardown);

	for (const [label, background] of [
		['tracking off', undefined],
		['tracking on', true],
	] as const) {
		test(`dirty baseline refusal (${label}) leaves no open round and no coder dispatch_attempted`, async () => {
			fs.writeFileSync(path.join(directory, 'wip-note.md'), 'wip\n');
			const hook = legacyHook(background);
			let message = '';
			try {
				await hook.toolBefore(
					{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
					{ args: coderArgs() },
				);
			} catch (err) {
				message = err instanceof Error ? err.message : String(err);
			}
			expect(message).toContain('CODER_SETTLEMENT_CLEAN_BASELINE_REQUIRED');
			const evidence = await readTaskEvidence(directory, '1.1');
			const workflow = getTaskWorkflowSnapshot(evidence);
			expect(workflow.openCoderDispatchId).toBeUndefined();
			expect(workflow.lastTransitionId).not.toBe('coder:coder-call');
			expect(workflow.supersededCoderDispatchIds).toBeUndefined();
			expect(JSON.stringify(evidence ?? {})).not.toContain('coder:coder-call');
			expect(readWal()).toBeNull();
		});
	}
});

describe('#4202 D.4 / PC-11: legacy background coder round in toolAfter', () => {
	beforeEach(() => setup('d4-legacy-4234-'));
	afterEach(teardown);

	async function launchBackgroundCoder(seedSettled: boolean) {
		const hook = legacyHook(true);
		const args = coderArgs({ background: true });
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		// A legacy background coder writes no foreground WAL and no round yet.
		expect(readWal()).toBeNull();
		expect((await snapshot()).openCoderDispatchId).toBeUndefined();
		if (seedSettled) {
			const before = await snapshot();
			await transitionTaskWorkflowEvidence(directory, '1.1', {
				type: 'dispatch_no_mutation',
				agentType: 'coder',
				expectedGeneration: before.generation,
				transitionId: 'background-coder:coder-session',
				context: { settlesCoderDispatchId: 'coder:coder-call' },
			});
			expect((await snapshot()).settledTransitionKeys).toContain(
				'background-coder:coder-session#dispatch_no_mutation',
			);
		}
		setStoredInputArgs('coder-call', args);
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
			runningResult(),
		);
		return snapshot();
	}

	test('control: the durable delegation row opens the coder round coder:<callID>', async () => {
		const after = await launchBackgroundCoder(false);
		expect(after.openCoderDispatchId).toBe('coder:coder-call');
		expect(after.lastTransitionId).toBe('coder:coder-call');
		expect(readWal()).toBeNull();
		expect(
			advisories().some((m) => m.includes('BACKGROUND CODER ROUND UNRECORDED')),
		).toBe(false);
	});

	test('PC-11: a completion that already settled background-coder:<corr> opens no dead round', async () => {
		const after = await launchBackgroundCoder(true);
		expect(after.openCoderDispatchId).toBeUndefined();
		expect(after.lastTransitionId).toBe('background-coder:coder-session');
		expect(after.supersededCoderDispatchIds).toBeUndefined();
		const evidence = await readTaskEvidence(directory, '1.1');
		const settledDispatchIds = evidence?.workflow?.settledCoderDispatchIds;
		expect(settledDispatchIds).toEqual(['coder:coder-call']);
		expect(
			advisories().some((m) => m.includes('BACKGROUND CODER ROUND UNRECORDED')),
		).toBe(false);
	});

	test('PC-11 race: a completion that settles after the hook decided still opens no dead round', async () => {
		// The settlement lands inside the round-open call, before its evidence
		// lock: an unlocked pre-read in the hook cannot see it.
		const real = gateEvidence.transitionTaskWorkflowEvidence;
		const spy = spyOn(
			gateEvidence,
			'transitionTaskWorkflowEvidence',
		).mockImplementation(async (dir, taskId, event, options) => {
			if (
				event.type === 'dispatch_attempted' &&
				event.transitionId === 'coder:coder-call'
			) {
				const current = await snapshot();
				await real(dir, taskId, {
					type: 'dispatch_no_mutation',
					agentType: 'coder',
					expectedGeneration: current.generation,
					transitionId: 'background-coder:coder-session',
					context: { settlesCoderDispatchId: 'coder:coder-call' },
				});
			}
			return real(dir, taskId, event, options);
		});
		let after: Awaited<ReturnType<typeof snapshot>>;
		try {
			after = await launchBackgroundCoder(false);
		} finally {
			spy.mockRestore();
		}
		expect(after.settledTransitionKeys).toContain(
			'background-coder:coder-session#dispatch_no_mutation',
		);
		expect(after.openCoderDispatchId).toBeUndefined();
		expect(after.lastTransitionId).toBe('background-coder:coder-session');
		expect(after.supersededCoderDispatchIds).toBeUndefined();
		expect(
			advisories().some((m) => m.includes('BACKGROUND CODER ROUND UNRECORDED')),
		).toBe(false);
	});

	test('a stale generation at record time pushes the unrecorded advisory instead of throwing', async () => {
		const hook = legacyHook(true);
		const args = coderArgs({ background: true });
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		// Another coder settlement rotates the generation before toolAfter.
		const before = await snapshot();
		await transitionTaskWorkflowEvidence(directory, '1.1', {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: before.generation,
			transitionId: 'coder:other-call',
		});
		setStoredInputArgs('coder-call', args);
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
			runningResult(),
		);
		const unrecorded = advisories().filter((m) =>
			m.startsWith('BACKGROUND CODER ROUND UNRECORDED:'),
		);
		expect(unrecorded).toHaveLength(1);
		expect(unrecorded[0]).toContain('task 1.1 dispatch coder-call');
		// PR #4247 review F-1: the advisory names the operator remedy.
		expect(unrecorded[0]).toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(unrecorded[0]).toContain('ask the user to run `/swarm recover 1.1`');
		expect((await snapshot()).openCoderDispatchId).toBeUndefined();
	});
});

describe('#4234 PC-37: the ABORTED advisory does not advise stash', () => {
	beforeEach(() => setup('aborted-no-stash-4234-'));
	afterEach(teardown);

	test('a late completion after an abort pushes an advisory that says to ask the user', async () => {
		const hook = legacyHook(undefined);
		const args = coderArgs();
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'late-abort' },
			{ args },
		);
		await abortCoderSettlement({
			directory,
			taskId: '1.1',
			transitionId: 'coder:late-abort',
			reason: 'recovery aborted before the coder finished',
		});
		setStoredInputArgs('late-abort', { ...args });
		let error = '';
		try {
			await hook.toolAfter(
				{ tool: 'Task', sessionID: 'parent', callID: 'late-abort' },
				{ state: 'completed', output: 'implemented feature' },
			);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		}
		// An ABORTED WAL refuses the late completion (the exact code depends on
		// whether the launch baseline was provable).
		expect(error).toMatch(/^CODER_SETTLEMENT_[A-Z_]+/);
		const aborted = advisories().filter((m) =>
			m.startsWith('CODER_SETTLEMENT_ABORTED:'),
		);
		expect(aborted).toHaveLength(1);
		const text = aborted[0] as string;
		expect(text).toContain(
			'task 1.1 dispatch late-abort was settled as ABORTED',
		);
		expect(text).toContain('ask the user');
		expect(text).not.toMatch(/\bstash\b/i);
		expect(text).toContain('repair the task with update_task_status');
	});
});
