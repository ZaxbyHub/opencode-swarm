/**
 * #4168 hook-level wiring: the in-flight gate-round exemption must reach
 * canRunWhileTaskAwaitsCompletion through createDelegationGateHook's
 * toolBefore path with the CALLER'S sessionID.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import type { Plan } from '../../../src/config/plan-schema';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import {
	recordPlanCriticApproval,
	seedAuthoritativeTaskWorkflow,
} from './_delegation-gate-helpers';
import { seedTeRound } from './_inflight-round-4168-helpers';

const ARCHITECT = 'arch-4168';
const GATE_SESSION = 'ses-te-live-4168';

function makeConfig(): PluginConfig {
	return {
		max_iterations: 5,
		qa_retry_limit: 3,
		inject_phase_reminders: true,
		hooks: {
			system_enhancer: true,
			compaction: true,
			agent_activity: true,
			delegation_tracker: false,
			agent_awareness_max_chars: 300,
			delegation_gate: true,
			delegation_max_chars: 4000,
		},
	} as PluginConfig;
}

async function writePlan(dir: string): Promise<void> {
	const plan: Plan = {
		schema_version: '1.0.0' as const,
		title: 'Test Plan',
		swarm: 'test-swarm',
		current_phase: 1,
		phases: [
			{
				id: 1,
				name: 'Phase 1',
				status: 'in_progress',
				tasks: ['1.1', '1.2'].map((id) => ({
					id,
					phase: 1,
					status: 'pending' as const,
					size: 'small' as const,
					description: `Task ${id}`,
					depends: [],
					files_touched: ['src/foo.ts'],
				})),
			},
		],
	};
	fs.writeFileSync(
		path.join(dir, '.swarm', 'plan.json'),
		JSON.stringify(plan, null, 2),
	);
	await recordPlanCriticApproval(dir, plan);
}

async function denial(run: () => Promise<unknown>): Promise<string | null> {
	try {
		await run();
		return null;
	} catch (err) {
		return (err as Error).message;
	}
}

describe('completion gate in-flight round: hook wiring (#4168)', () => {
	let dir: string;
	let hook: ReturnType<typeof createDelegationGateHook>;

	beforeEach(async () => {
		resetSwarmState();
		dir = canonicalMkdtemp('completion-inflight-hook-4168-');
		fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
		await writePlan(dir);
		ensureAgentSession(ARCHITECT);
		await seedAuthoritativeTaskWorkflow(dir, '1.1', 'tests_run', ARCHITECT);
		seedTeRound(dir, GATE_SESSION, '1.1');
		hook = createDelegationGateHook(makeConfig(), dir);
	});

	afterEach(() => {
		resetSwarmState();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const call = (tool: string, sessionID: string, args: object = {}) =>
		denial(() =>
			hook.toolBefore(
				{ tool, sessionID, callID: `call-${tool}-${sessionID}` },
				{ args },
			),
		);

	it('allows an execution tool from the active gate round and denies it from an unrelated session', async () => {
		expect(
			await call('shell', GATE_SESSION, { command: 'echo hi' }),
		).toBeNull();
		expect(await call('shell', ARCHITECT, { command: 'echo hi' })).toContain(
			'TASK_COMPLETION_GATE_VIOLATION',
		);
	});

	it('does not newly allow save_plan from the active gate round', async () => {
		expect(await call('save_plan', GATE_SESSION, { title: 'x' })).toContain(
			'TASK_COMPLETION_GATE_VIOLATION',
		);
	});
});
