/**
 * Issue #4233: OpenCode 2.0.29 host-authored subagent failures must reach the
 * existing foreground gate through the v2 tool adapter and avoid charging the
 * content retry budget when no files changed.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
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

const PARENT = 'ses_parent4233follow';
const TASK = '1.1';
let directory = '';
let cleanupDir: () => void = () => {};
let restoreInit: () => void = () => {};
let restoreEnv: () => void = () => {};
let disposeSetup: (() => Promise<void>) | null = null;
type HookCb = (event: unknown) => unknown;

beforeEach(() => {
	resetSwarmState();
	({ dir: directory, cleanup: cleanupDir } = createSafeTestDir(
		'v2-foreground-infra-4233-',
	));
	restoreEnv = createIsolatedTestEnv().cleanup;
	restoreInit = overrideIndexInternalsForTest({
		schedulePostResolutionTasks: () => {},
	});
});

afterEach(async () => {
	await disposeSetup?.();
	disposeSetup = null;
	restoreInit();
	restoreEnv();
	resetSwarmState();
	cleanupDir();
});

function git(...args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdio: 'ignore',
		timeout: 20_000,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error('git failed: ' + args.join(' '));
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

async function setupV2(): Promise<{ before: HookCb; after: HookCb }> {
	mkdirSync(join(directory, '.opencode'), { recursive: true });
	writeFileSync(join(directory, '.opencode', 'opencode-swarm.json'), '{}');
	const callbacks: Array<{ name: string; cb: HookCb }> = [];
	const ctx = {
		app: { name: 'opencode', version: '2.0.29', channel: 'test' },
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
				callbacks.push({ name, cb });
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
		event: { subscribe: () => (async function* () {})() },
		permission: {},
	} as never;
	disposeSetup = await openCodeSwarmV2Setup(ctx, {
		runInit: async (input: V2InitInput) =>
			(await OpenCodeSwarm.server(input as never)) as unknown as V1HooksSubset,
	} as never);
	const find = (name: string): HookCb => {
		const hook = callbacks.find((entry) => entry.name === name);
		if (!hook) throw new Error('v2 hook ' + name + ' was not registered');
		return hook.cb;
	};
	return { before: find('execute.before'), after: find('execute.after') };
}

function subagentEvent(id: string) {
	return {
		tool: 'subagent',
		sessionID: PARENT,
		agent: 'architect',
		messageID: 'msg-' + id,
		id,
		input: {
			agent: 'coder',
			prompt:
				'TASK: ' +
				TASK +
				'\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented',
		},
	};
}

// AC1 plus negative control: the precise host-produced 503 terminal is infra;
// plain diagnostic prose remains chargeable through the same v2 adapter.
describe('#4233 v2 foreground infra retry exemption', () => {
	test('host 503 is exempt without file changes; plain unavailable diagnostics charge', async () => {
		await seedRepoAndPlan();
		const hooks = await setupV2();
		const session = ensureAgentSession(PARENT, 'architect', directory);
		session.currentTaskId = TASK;
		session.lastCoderDelegationTaskId = TASK;

		const infraCall = subagentEvent('host-infra-call');
		await hooks.before(infraCall);
		const beforeInfra = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, TASK),
		);
		await hooks.after({
			...infraCall,
			status: 'error',
			error: {
				message:
					'Subagent failed (sessionID: ses_host_child): Service Unavailable',
			},
		});
		const afterInfra = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, TASK),
		);
		expect(beforeInfra.retryCount).toBe(0);
		expect(afterInfra.retryCount).toBe(0);
		expect(afterInfra.infraExemptStreak).toBe(1);

		const contentCall = subagentEvent('content-call');
		await hooks.before(contentCall);
		await hooks.after({
			...contentCall,
			status: 'error',
			error: { message: 'diagnostic fixture unavailable' },
		});
		const afterContent = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, TASK),
		);
		expect(afterContent.retryCount).toBe(1);
		expect(afterContent.infraExemptStreak).toBeUndefined();
	});

	test('a normal completed result with a provider diagnostic still counts', async () => {
		await seedRepoAndPlan();
		const hooks = await setupV2();
		const session = ensureAgentSession(PARENT, 'architect', directory);
		session.currentTaskId = TASK;
		session.lastCoderDelegationTaskId = TASK;

		const call = subagentEvent('completed-coder-call');
		await hooks.before(call);
		await hooks.after({
			...call,
			status: 'completed',
			result: { content: 'Diagnostic from the fixture: Service Unavailable' },
		});

		const workflow = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, TASK),
		);
		expect(workflow.retryCount).toBe(1);
		expect(workflow.infraExemptStreak).toBeUndefined();
	});
});
