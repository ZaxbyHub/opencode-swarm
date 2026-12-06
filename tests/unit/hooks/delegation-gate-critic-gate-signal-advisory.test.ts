/**
 * Issue #2012 silent-loss class — dispatch-time advisory for a critic
 * dispatch that cannot release the critic_pre_plan gate.
 *
 * Field shape: the architect dispatched a fresh foreground critic
 * re-review whose prompt did NOT carry the explicit plan-gate signal
 * ("critic-gate"), the critic returned VERDICT: APPROVED / CONFIDENCE: HIGH,
 * and the mechanical recorder correctly refused to persist it (audit P2-1:
 * only an explicit plan-gate dispatch may auto-record). The architect learned
 * this only when the coder dispatch failed with PLAN_CRITIC_GATE_VIOLATION —
 * after the verdict was already delivered — and had to escape via the audited
 * manual approve_plan_critic override.
 *
 * The fix: at DISPATCH time (toolBefore), when the target is a critic, the
 * prompt carries no plan-gate signal, and the critic_pre_plan gate is
 * effectively REQUIRED for the plan, push a non-blocking advisory naming the
 * consequence and the two remedies. The advisory never blocks the dispatch
 * (fail-open), it is skipped when a recorded critic-approved snapshot already
 * covers the plan, and the recording conditions stay untouched.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findByCorrelationId } from '../../../src/background/pending-delegations';
import type { Plan } from '../../../src/config/plan-schema';
import { closeProjectDb } from '../../../src/db/project-db';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import { executeSetQaGates } from '../../../src/tools/set-qa-gates';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { recordPlanCriticApproval } from './_delegation-gate-helpers';

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: {
		delegation_gate: true,
		background_subagents: true,
		background_pending_timeout_minutes: 30,
	},
	worktree: { policy: 'disabled' },
} as Parameters<typeof createDelegationGateHook>[0];

function makePlan(): Plan {
	return {
		schema_version: '1.0.0',
		title: 'Critic Signal Advisory Plan',
		swarm: 'critic-signal-advisory',
		current_phase: 1,
		phases: [
			{
				id: 1,
				name: 'Implementation',
				status: 'pending',
				tasks: [
					{
						id: '1.1',
						phase: 1,
						status: 'pending',
						size: 'small',
						description: 'Do the work',
						depends: [],
						files_touched: ['src/a.ts'],
					},
				],
			},
		],
	} as Plan;
}

function writePlan(directory: string, plan: Plan): void {
	mkdirSync(join(directory, '.swarm'), { recursive: true });
	writeFileSync(
		join(directory, '.swarm', 'plan.json'),
		JSON.stringify(plan, null, 2),
	);
}

// The field prompt shape: a genuine plan re-review with NO gate signal.
const FIELD_PROMPT =
	'TASK: Re-review the revised plan (cycle 2). Your previous verdict was NEEDS_REVISION. Verify both fixes are now encoded in the plan artifact.';
const GATE_PROMPT =
	'MODE: CRITIC-GATE\nReview the full plan before EXECUTE and return VERDICT.';

function criticDispatch(
	prompt: string,
	callID: string,
	subagentType = 'critic',
) {
	return {
		input: {
			tool: 'Task',
			sessionID: 'parent-architect',
			callID,
			args: {
				subagent_type: subagentType,
				background: true,
				prompt,
			},
		},
		output: {
			state: 'running',
			output: `<task id="critic-child" state="running">Background task started</task>`,
			metadata: { background: true, jobId: 'critic-job' },
		},
	};
}

function queuedAdvisories(sessionID: string): string[] {
	return swarmState.agentSessions.get(sessionID)?.pendingAdvisoryMessages ?? [];
}

describe('critic dispatch without the plan-gate signal — #2012 dispatch-time advisory', () => {
	let dir: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		({ dir, cleanup } = createSafeTestDir('critic-signal-advisory-'));
		writePlan(dir, makePlan());
	});

	afterEach(() => {
		resetSwarmState();
		closeProjectDb(dir);
		cleanup();
	});

	test('gate required + no signal: advisory names the loss and the remedies, dispatch stays unblocked (field shape)', async () => {
		ensureAgentSession('parent-architect', 'architect', dir);
		const hook = createDelegationGateHook(config, dir);
		const { input, output } = criticDispatch(FIELD_PROMPT, 'call-advisory-1');

		// Fail-open contract: the dispatch is NOT blocked by the advisory path.
		await hook.toolBefore(
			{ tool: 'Task', sessionID: input.sessionID, callID: input.callID },
			{ args: input.args },
		);
		await hook.toolAfter(input, output);

		const advisories = queuedAdvisories('parent-architect');
		expect(advisories.length).toBeGreaterThan(0);
		const advisory = advisories.find((m) =>
			m.includes('PLAN-CRITIC GATE ADVISORY'),
		);
		expect(advisory).toBeDefined();
		// The advisory names the consequence and both remedies.
		expect(advisory).toContain('will NOT be recorded');
		expect(advisory).toContain('critic-gate');
		expect(advisory).toContain('approve_plan_critic');
		expect(advisory).toContain('does not itself block the dispatch');

		// The honest recording behavior is unchanged: no signal → no durable
		// plan-critic dispatch binding (audit P2-1 / P1-6.3 untouched).
		const record = findByCorrelationId(dir, 'critic-child');
		expect(record?.planCriticDispatch).toBeUndefined();
	});

	test('explicit plan-gate signal: no advisory (the baseline path is the reviewed contract)', async () => {
		ensureAgentSession('parent-architect', 'architect', dir);
		const hook = createDelegationGateHook(config, dir);
		const { input } = criticDispatch(GATE_PROMPT, 'call-advisory-2');

		await hook.toolBefore(
			{ tool: 'Task', sessionID: input.sessionID, callID: input.callID },
			{ args: input.args },
		);

		expect(
			queuedAdvisories('parent-architect').filter((m) =>
				m.includes('PLAN-CRITIC GATE ADVISORY'),
			),
		).toEqual([]);
	});

	test('gate disabled for the plan: no advisory (nothing would block later anyway)', async () => {
		const configured = await executeSetQaGates({ critic_pre_plan: false }, dir);
		expect(configured.success).toBe(true);
		ensureAgentSession('parent-architect', 'architect', dir);
		const hook = createDelegationGateHook(config, dir);
		const { input } = criticDispatch(FIELD_PROMPT, 'call-advisory-3');

		await hook.toolBefore(
			{ tool: 'Task', sessionID: input.sessionID, callID: input.callID },
			{ args: input.args },
		);

		expect(
			queuedAdvisories('parent-architect').filter((m) =>
				m.includes('PLAN-CRITIC GATE ADVISORY'),
			),
		).toEqual([]);
	});
	test('covering critic-approved snapshot already recorded: no advisory (coder admission already passes)', async () => {
		await recordPlanCriticApproval(dir, makePlan());
		ensureAgentSession('parent-architect', 'architect', dir);
		const hook = createDelegationGateHook(config, dir);
		const { input } = criticDispatch(FIELD_PROMPT, 'call-advisory-4');

		await hook.toolBefore(
			{ tool: 'Task', sessionID: input.sessionID, callID: input.callID },
			{ args: input.args },
		);

		expect(
			queuedAdvisories('parent-architect').filter((m) =>
				m.includes('PLAN-CRITIC GATE ADVISORY'),
			),
		).toEqual([]);
	});

	test('non-critic target without the signal: no advisory (branch is critic-only)', async () => {
		ensureAgentSession('parent-architect', 'architect', dir);
		const hook = createDelegationGateHook(config, dir);
		const { input } = criticDispatch(
			FIELD_PROMPT,
			'call-advisory-5',
			'explorer',
		);

		await hook.toolBefore(
			{ tool: 'Task', sessionID: input.sessionID, callID: input.callID },
			{ args: input.args },
		);

		expect(
			queuedAdvisories('parent-architect').filter((m) =>
				m.includes('PLAN-CRITIC GATE ADVISORY'),
			),
		).toEqual([]);
	});

	test('session ratchet: persisted gate disabled but session override requires it, so the advisory fires', async () => {
		const configured = await executeSetQaGates({ critic_pre_plan: false }, dir);
		expect(configured.success).toBe(true);
		const session = ensureAgentSession('parent-architect', 'architect', dir);
		session.qaGateSessionOverrides = {
			...(session.qaGateSessionOverrides ?? {}),
			critic_pre_plan: true,
		};
		const hook = createDelegationGateHook(config, dir);
		const { input } = criticDispatch(FIELD_PROMPT, 'call-advisory-6');

		await hook.toolBefore(
			{ tool: 'Task', sessionID: input.sessionID, callID: input.callID },
			{ args: input.args },
		);

		expect(
			queuedAdvisories('parent-architect').some((m) =>
				m.includes('PLAN-CRITIC GATE ADVISORY'),
			),
		).toBe(true);
	});
	test('stale critic-approved snapshot (plan structurally revised after approval): advisory still fires', async () => {
		await recordPlanCriticApproval(dir, makePlan());
		const revised = makePlan();
		revised.phases[0].tasks[0].description = 'Do the revised work';
		writePlan(dir, revised);
		ensureAgentSession('parent-architect', 'architect', dir);
		const hook = createDelegationGateHook(config, dir);
		const { input } = criticDispatch(FIELD_PROMPT, 'call-advisory-7');

		await hook.toolBefore(
			{ tool: 'Task', sessionID: input.sessionID, callID: input.callID },
			{ args: input.args },
		);

		expect(
			queuedAdvisories('parent-architect').some((m) =>
				m.includes('PLAN-CRITIC GATE ADVISORY'),
			),
		).toBe(true);
	});
});
