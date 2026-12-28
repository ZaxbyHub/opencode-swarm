/**
 * Issue #4233 (ASK-5) wiring pin: src/index.ts must pass `hostIsV2` into the
 * delegation-gate hook. The foreground infra exemption is v1-only, so the
 * observable is a REAL plugin boot followed by a foreground coder Task that
 * ends in a host infra <task_error>:
 *   - subagentDialect omitted (pure v1 entry)  -> exempt (retryCount stays 0)
 *   - subagentDialect set (v2 adapter always sets one) -> counted (retryCount 1)
 * Replacing `hostIsV2` with `false` at the createDelegationGateHook call site
 * in src/index.ts makes the v2 case exempt and fails the second test.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../../src/gate-evidence';
import { resetStandardWorktreeIsolationState } from '../../../../src/hooks/delegation-gate/worktree-isolation';
import { drainKnowledgeInjectionWrites } from '../../../../src/hooks/knowledge-injector';
import OpenCodeSwarm, {
	overrideIndexInternalsForTest,
} from '../../../../src/index';
import { ensureAgentSession, resetSwarmState } from '../../../../src/state';
import { releaseCoderDispatchOwnership } from '../../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../../helpers/approved-plan';
import { createIsolatedTestEnv } from '../../../helpers/isolated-test-env';
import { createSafeTestDir } from '../../../helpers/safe-test-dir';

let directory = '';
let cleanupDir: () => void = () => {};
let restoreInit: () => void = () => {};
let restoreEnv: () => void = () => {};

function git(...args: string[]): void {
	const r = spawnSync('git', ['-C', directory, ...args], {
		stdio: 'ignore',
		timeout: 5_000,
		windowsHide: true,
	});
	if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
}

beforeEach(async () => {
	resetSwarmState();
	({ dir: directory, cleanup: cleanupDir } = createSafeTestDir('host-is-v2-'));
	restoreEnv = createIsolatedTestEnv().cleanup;
	restoreInit = overrideIndexInternalsForTest({
		schedulePostResolutionTasks: () => {},
	});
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
	mkdirSync(join(directory, '.opencode'), { recursive: true });
	writeFileSync(
		join(directory, '.opencode', 'opencode-swarm.json'),
		JSON.stringify({ worktree: { policy: 'disabled' } }),
	);
	await writeApprovedPlan(directory, [
		{ id: '1.1', files: ['src/feature.ts'] },
	]);
});

afterEach(async () => {
	await drainKnowledgeInjectionWrites(directory);
	releaseCoderDispatchOwnership(directory, '1.1', 'coder:coder-call');
	resetStandardWorktreeIsolationState();
	restoreInit();
	restoreEnv();
	resetSwarmState();
	cleanupDir();
});

async function retryCountAfterInfraFailure(
	dialect: 'legacy' | undefined,
): Promise<{ retryCount: number; streak: number | undefined }> {
	const input = {
		client: {},
		project: {},
		directory,
		worktree: directory,
		serverUrl: new URL('http://localhost:3000'),
		$: {},
		...(dialect === undefined ? {} : { subagentDialect: dialect }),
	};
	const hooks = await OpenCodeSwarm.server(
		input as unknown as Parameters<typeof OpenCodeSwarm.server>[0],
	);
	const session = ensureAgentSession('parent', 'architect', directory);
	session.currentTaskId = '1.1';
	session.lastCoderDelegationTaskId = '1.1';
	const args = {
		subagent_type: 'coder',
		task_id: '1.1',
		prompt:
			'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented',
	};
	const call = { tool: 'Task', sessionID: 'parent', callID: 'coder-call' };
	await hooks['tool.execute.before']?.(call, { args });
	await hooks['tool.execute.after']?.({ ...call, args }, {
		state: 'error',
		output:
			'<task id="coder-session" state="error">\n<task_error>ECONNREFUSED: Unable to connect. Is the computer able to access the url?</task_error>\n</task>',
		metadata: {},
	} as never);
	const snap = getTaskWorkflowSnapshot(
		await readTaskEvidence(directory, '1.1'),
	);
	expect(snap.openCoderDispatchId).toBeUndefined();
	return { retryCount: snap.retryCount, streak: snap.infraExemptStreak };
}

describe('index.ts wires hostIsV2 into the delegation gate (#4233)', () => {
	test('v1 host (no subagentDialect): foreground infra failure is exempt', async () => {
		expect(await retryCountAfterInfraFailure(undefined)).toEqual({
			retryCount: 0,
			streak: 1,
		});
	});

	test('v2 host (subagentDialect set): foreground infra exemption is disabled', async () => {
		expect(await retryCountAfterInfraFailure('legacy')).toEqual({
			retryCount: 1,
			streak: undefined,
		});
	});
});
