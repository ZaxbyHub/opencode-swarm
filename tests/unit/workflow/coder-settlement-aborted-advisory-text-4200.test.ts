/**
 * PR #4200 round 10: the CODER_SETTLEMENT_ABORTED advisory is cause-neutral.
 * A late completion for a dispatch that was ABORTED (here: recovery aborted it
 * before the coder finished) pushes an architect advisory that must not claim
 * the only cause is a dirty launch baseline, and must name the self-healed
 * lane worktree cause, the task id and call id, and the way out.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { setStoredInputArgs } from '../../../src/hooks/guardrails/stored-input-args';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import {
	abortCoderSettlement,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;
const CODER_ARGS = {
	subagent_type: 'coder',
	task_id: '1.1',
	prompt:
		'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
};

describe('CODER_SETTLEMENT_ABORTED advisory text (#4200 round 10)', () => {
	let dir = '';
	let cleanup = (): void => {};
	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		({ dir, cleanup } = createSafeTestDir('aborted-text-4200-'));
		await writeApprovedPlan(dir, [{ id: '1.1', files: ['src/feature.ts'] }]);
	});
	afterEach(() => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	test('a late completion after an abort pushes the cause-neutral advisory', async () => {
		const hook = createDelegationGateHook(config, dir);
		ensureAgentSession('parent', 'architect', dir).currentTaskId = '1.1';
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'late-abort' },
			{ args: { ...CODER_ARGS } },
		);
		const wal = JSON.parse(
			(await import('node:fs')).readFileSync(
				`${dir}/.swarm/coder-settlements/1.1.json`,
				'utf8',
			),
		) as { transitionId: string };
		await abortCoderSettlement({
			directory: dir,
			taskId: '1.1',
			transitionId: wal.transitionId,
			reason: 'recovery aborted before the coder finished',
		});
		setStoredInputArgs('late-abort', { ...CODER_ARGS });
		await expect(
			hook.toolAfter(
				{ tool: 'Task', sessionID: 'parent', callID: 'late-abort' },
				{ state: 'completed', output: 'implemented feature' },
			),
		).rejects.toThrow('CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN');
		const advisories =
			ensureAgentSession('parent', 'architect').pendingAdvisoryMessages ?? [];
		const aborted = advisories.filter((m) =>
			m.startsWith('CODER_SETTLEMENT_ABORTED:'),
		);
		expect(aborted).toHaveLength(1);
		const text = aborted[0] as string;
		expect(text).toContain(
			'task 1.1 dispatch late-abort was settled as ABORTED',
		);
		expect(text).toContain('(for example its launch baseline was dirty');
		expect(text).toContain('recovery self-healed a missing lane worktree');
		expect(text).toContain('repair the task with update_task_status');
		// Not the old single-cause wording.
		expect(text).not.toContain('ABORTED — its launch baseline');
	});
});
