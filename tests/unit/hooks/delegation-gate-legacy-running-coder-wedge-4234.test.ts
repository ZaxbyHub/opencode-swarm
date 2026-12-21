/**
 * Issue #4234: legacy-dialect foreground coder Task wedge.
 *
 * Defect: on a host that is not OpenCode 2.3.x the plugin uses subagentDialect
 * 'legacy' with background tracking off by default. toolBefore writes a
 * foreground DISPATCHED coder settlement WAL. When the Task result is a
 * background "running" placeholder, toolAfter enters the background branch,
 * sees tracking disabled and returns without settling, aborting, or
 * transferring the WAL. A later reviewer Task for the same plan task is then
 * refused with CODER_DISPATCH_IN_PROGRESS.
 *
 * AC1 contract (owner decision: fail-safe C plus default-on A for v2 >= 2.4):
 * on the legacy dialect with tracking off the task deliberately stays BLOCKED
 * (reviewer still refused), but the refusal must name
 * `hooks.background_subagents` and `/swarm recover` so the operator can act.
 * Expected at base: the control passes; the background_subagents test FAILS
 * (the base text names only /swarm recover). The E1 describe block is an
 * EXPERIMENT with tracking enabled; it logs what it observes and asserts only
 * invariants.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { resetStandardWorktreeIsolationState } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { releaseCoderDispatchOwnership } from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 5_000,
		maxBuffer: 128 * 1024,
	});
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

function readWal(directory: string): Record<string, unknown> | null {
	try {
		return JSON.parse(
			fs.readFileSync(
				path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
				'utf8',
			),
		);
	} catch {
		return null;
	}
}

function listBackgroundFiles(directory: string): string[] {
	const swarm = path.join(directory, '.swarm');
	if (!fs.existsSync(swarm)) return [];
	return fs
		.readdirSync(swarm, { recursive: true })
		.map(String)
		.filter((p) => p.includes('background-delegations'));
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

const coderArgs = () => ({
	subagent_type: 'coder',
	task_id: '1.1',
	prompt: 'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented',
});

const reviewerArgs = () => ({
	subagent_type: 'reviewer',
	task_id: '1.1',
	prompt: 'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented',
});

const runningResult = () => ({
	state: 'running',
	output:
		'<task id="coder-session" state="running">Background task started</task>',
	metadata: { background: true, jobId: 'coder-job' },
});

let directory = '';
let cleanup = (): void => {};

async function setup(prefix: string): Promise<void> {
	resetSwarmState();
	const safe = createSafeTestDir(prefix);
	directory = safe.dir;
	cleanup = safe.cleanup;
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	git(directory, ['init']);
	git(directory, ['config', 'user.email', 'tests@example.com']);
	git(directory, ['config', 'user.name', 'Tests']);
	git(directory, ['config', 'commit.gpgsign', 'false']);
	git(directory, ['config', 'core.autocrlf', 'false']);
	fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
	git(directory, ['add', 'base.txt']);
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
	cleanup();
}

function legacyHook(background: boolean | undefined) {
	return createDelegationGateHook(
		makeConfig(background),
		directory,
		undefined,
		{
			subagentDialect: 'legacy',
		},
	);
}

async function dispatchCoderWithRunningPlaceholder(
	hook: ReturnType<typeof createDelegationGateHook>,
): Promise<void> {
	const args = coderArgs();
	await hook.toolBefore(
		{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
		{ args },
	);
	// Sanity: the foreground WAL exists and is DISPATCHED before the result.
	expect(readWal(directory)?.state).toBe('DISPATCHED');
	await hook.toolAfter(
		{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
		runningResult(),
	);
}

async function reviewerOutcome(
	hook: ReturnType<typeof createDelegationGateHook>,
): Promise<string> {
	try {
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'reviewer-call' },
			{ args: reviewerArgs() },
		);
		return 'ADMITTED';
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

describe('#4234 AC1: legacy dialect, tracking off, running coder placeholder stays blocked with an actionable refusal', () => {
	beforeEach(() => setup('legacy-running-wedge-4234-'));
	afterEach(teardown);

	test('control: the next reviewer dispatch is refused (task stays blocked)', async () => {
		const hook = legacyHook(undefined);
		await dispatchCoderWithRunningPlaceholder(hook);
		const outcome = await reviewerOutcome(hook);
		expect(outcome).not.toBe('ADMITTED');
		expect(outcome).toContain('CODER_DISPATCH_IN_PROGRESS');
	});

	test('the refusal names hooks.background_subagents', async () => {
		const hook = legacyHook(undefined);
		await dispatchCoderWithRunningPlaceholder(hook);
		const outcome = await reviewerOutcome(hook);
		expect(outcome).toMatch(/hooks\.background_subagents/);
	});

	test('the refusal names /swarm recover', async () => {
		const hook = legacyHook(undefined);
		await dispatchCoderWithRunningPlaceholder(hook);
		const outcome = await reviewerOutcome(hook);
		expect(outcome).toMatch(/\/swarm recover/);
	});
});

describe('EXPERIMENT E1 (#4234): legacy dialect with background_subagents=true', () => {
	beforeEach(() => setup('legacy-running-e1-4234-'));
	afterEach(teardown);

	test('observe: placeholder, completion delivery, reviewer admission', async () => {
		const log: string[] = [];
		const hook = legacyHook(true);
		const args = coderArgs();
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		log.push(`step1 WAL after toolBefore: ${readWal(directory)?.state}`);
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
			runningResult(),
		);
		log.push(
			`step2 WAL after placeholder: ${JSON.stringify(readWal(directory))}`,
		);
		log.push(
			`step2 background files: ${JSON.stringify(listBackgroundFiles(directory))}`,
		);
		log.push(
			`step2b reviewer before completion: ${(await reviewerOutcome(hook)).slice(0, 200)}`,
		);

		fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
		fs.writeFileSync(path.join(directory, 'src', 'feature.ts'), 'feature\n');
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'parent',
						text:
							'<task id="coder-session" state="completed">\n' +
							'<task_result>done</task_result>\n</task>',
					},
				},
			},
		});
		log.push(
			`step3 WAL after completion: ${JSON.stringify(readWal(directory))}`,
		);
		log.push(
			`step4 reviewer after completion: ${(await reviewerOutcome(hook)).slice(0, 300)}`,
		);
		console.log(`E1-OBSERVATIONS\n${log.join('\n')}`);

		// Invariant only: the tracking-on path records a durable delegation row.
		expect(listBackgroundFiles(directory).length).toBeGreaterThan(0);
	});
});
