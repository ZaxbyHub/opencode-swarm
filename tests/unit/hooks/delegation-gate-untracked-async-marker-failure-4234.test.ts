/**
 * Issue #4234 (C) failure leg: when the durable `untrackedAsync` marker write
 * rejects, toolAfter must NOT throw (the host already launched the coder; a
 * throw would turn a bookkeeping failure into a failed tool call). The
 * observable fail-open behaviour is: the call resolves, no
 * CODER_DISPATCH_UNTRACKED_ASYNC advisory is pushed (the push sits after the
 * marker write inside the same try), the WAL keeps its DISPATCHED state with
 * no marker, and the coder round stays open so the task stays blocked.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { resetStandardWorktreeIsolationState } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import * as coderSettlement from '../../../src/workflow/coder-settlement';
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

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;

const args = {
	subagent_type: 'coder',
	task_id: '1.1',
	prompt: 'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented',
};

let directory = '';
let cleanup = (): void => {};

beforeEach(async () => {
	resetSwarmState();
	coderSettlement._internals.liveDispatches.clear();
	({ dir: directory, cleanup } = createSafeTestDir('untracked-marker-fail-'));
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	git(directory, ['init']);
	git(directory, ['config', 'user.email', 'tests@example.com']);
	git(directory, ['config', 'user.name', 'Tests']);
	git(directory, ['config', 'commit.gpgsign', 'false']);
	git(directory, ['config', 'core.autocrlf', 'false']);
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
});

afterEach(() => {
	coderSettlement.releaseCoderDispatchOwnership(
		directory,
		'1.1',
		'coder:coder-call',
	);
	resetStandardWorktreeIsolationState();
	resetSwarmState();
	coderSettlement._internals.liveDispatches.clear();
	cleanup();
});

describe('#4234 C: untracked-async marker write failure is fail-open', () => {
	test('a rejecting marker write does not throw, pushes no advisory, and leaves the round open', async () => {
		const spy = spyOn(
			coderSettlement,
			'markCoderSettlementUntrackedAsync',
		).mockRejectedValue(new Error('EIO: marker write failed'));
		try {
			const hook = createDelegationGateHook(config, directory, undefined, {
				subagentDialect: 'legacy',
			});
			await hook.toolBefore(
				{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
				{ args },
			);
			await expect(
				hook.toolAfter(
					{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
					{
						state: 'running',
						output:
							'<task id="coder-session" state="running">Background task started</task>',
						metadata: { background: true, jobId: 'coder-job' },
					},
				),
			).resolves.toBeUndefined();

			// The failing seam really was reached, exactly once, for this round.
			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy.mock.calls[0]?.[0]).toMatchObject({
				directory,
				taskId: '1.1',
				transitionId: 'coder:coder-call',
			});
			// No advisory: it is pushed only after a successful marker write.
			const messages =
				ensureAgentSession('parent', 'architect', directory)
					.pendingAdvisoryMessages ?? [];
			expect(
				messages.some((m) => m.includes('CODER_DISPATCH_UNTRACKED_ASYNC')),
			).toBe(false);
			// The WAL is intact: still DISPATCHED, no marker; the task stays blocked.
			const wal = JSON.parse(
				fs.readFileSync(
					path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
					'utf8',
				),
			) as Record<string, unknown>;
			expect(wal.state).toBe('DISPATCHED');
			expect(wal.untrackedAsync).toBeUndefined();
			expect(
				getTaskWorkflowSnapshot(await readTaskEvidence(directory, '1.1'))
					.openCoderDispatchId,
			).toBe('coder:coder-call');
		} finally {
			spy.mockRestore();
		}
	});
});
