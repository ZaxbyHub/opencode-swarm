import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	_internals as isolationInternals,
	resetStandardWorktreeIsolationState,
	standardWorktreeByCallID,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import { deleteStoredInputArgs } from '../../../src/hooks/guardrails';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import { _internals as settlementInternals } from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from '../worktree/_merge-empty-lane-4217-helpers';

const realProvision = isolationInternals.provisionWorktree;

afterEach(() => {
	deleteStoredInputArgs('lane-call');
	isolationInternals.provisionWorktree = realProvision;
	swarmState.opencodeClient = null;
	resetStandardWorktreeIsolationState();
	resetSwarmState();
	settlementInternals.liveDispatches.clear();
	cleanupLaneFixtures4217();
});

// Retirement matches the publication identity, which carries these two fields.
test('the foreground WAL descriptor records the dispatch reservation and generation', async () => {
	resetSwarmState();
	const lane = createLaneFixture4217('merge', {
		laneCommit: false,
		label: 'foreground-descriptor',
		trustedBase: true,
	});
	const directory = lane.root;
	fs.appendFileSync(
		path.join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n.swarm-worktrees/\n',
	);
	await writeApprovedPlan(directory, [{ id: '1.1', files: ['result.txt'] }], {
		executionProfile: {
			parallelization_enabled: true,
			max_concurrent_tasks: 2,
			locked: true,
		},
	});
	const branchName = 'swarm/lane/parent/1.1';
	const worktreePath = path.join(directory, '.swarm-worktrees', 'lane-1');
	isolationInternals.provisionWorktree = async () => {
		git(directory, 'worktree', 'add', '-b', branchName, worktreePath);
		return {
			worktreePath,
			branchName,
			purpose: 'lane',
			id: '1.1',
			sessionId: 'parent',
		};
	};
	swarmState.opencodeClient = {
		session: { create: async () => ({ data: { id: 'lane-child' } }) },
	} as unknown as typeof swarmState.opencodeClient;
	ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
	const hook = createDelegationGateHook(
		{
			max_iterations: 5,
			qa_retry_limit: 3,
			inject_phase_reminders: true,
			hooks: { delegation_gate: true },
			worktree: {
				policy: 'auto',
				merge_strategy: 'merge',
				deps_strategy: 'skip',
			},
		} as PluginConfig,
		directory,
	);

	await hook.toolBefore(
		{ tool: 'Task', sessionID: 'parent', callID: 'lane-call' },
		{
			args: {
				subagent_type: 'coder',
				task_id: '1.1',
				prompt: 'TASK: 1.1\nFILE: result.txt\nACCEPTANCE: it is updated',
			},
		},
	);

	const dispatch = standardWorktreeByCallID.get('lane-call');
	expect(dispatch?.reservationId).toEqual(expect.any(String));
	const wal = JSON.parse(
		fs.readFileSync(
			path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
			'utf8',
		),
	);
	expect(wal.worktree).toMatchObject({
		reservationId: dispatch?.reservationId,
		generation: dispatch?.generation,
	});
}, 60_000);
