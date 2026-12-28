import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findDelegationForCompletion } from '../../../src/background/pending-delegations';
import { loadPluginConfigWithMetaAsync } from '../../../src/config/loader';
import { drainKnowledgeInjectionWrites } from '../../../src/hooks/knowledge-injector';
import OpenCodeSwarm, {
	overrideIndexInternalsForTest,
} from '../../../src/index';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

let directory: string;
let cleanup: () => void;
let restoreInit: () => void;
let restoreEnv: () => void;

beforeEach(() => {
	resetSwarmState();
	({ dir: directory, cleanup } = createSafeTestDir('native23-bg-default-'));
	restoreEnv = createIsolatedTestEnv().cleanup;
	restoreInit = overrideIndexInternalsForTest({
		schedulePostResolutionTasks: () => {},
	});
});

afterEach(async () => {
	await drainKnowledgeInjectionWrites(directory);
	restoreInit();
	restoreEnv();
	resetSwarmState();
	cleanup();
});

async function initialize(
	config: Record<string, unknown> | string,
	dialect: 'native-2.3' | 'legacy',
) {
	const configDir = join(directory, '.opencode');
	mkdirSync(configDir);
	writeFileSync(
		join(configDir, 'opencode-swarm.json'),
		typeof config === 'string' ? config : JSON.stringify(config),
	);
	const input = {
		client: {},
		project: {},
		directory,
		worktree: directory,
		serverUrl: new URL('http://localhost:3000'),
		$: {},
		subagentDialect: dialect,
	};
	const hooks = await OpenCodeSwarm.server(
		input as unknown as Parameters<typeof OpenCodeSwarm.server>[0],
	);
	ensureAgentSession('parent', 'architect', directory);
	return hooks;
}

const invocation = { tool: 'Task', sessionID: 'parent', callID: 'review-call' };

function dispatchArgs() {
	return {
		subagent_type: 'explorer',
		background: true,
		description: 'Explore the project',
		prompt: 'Read the fixture.',
	};
}

test.each([
	{},
	{ hooks: {} },
	{ council: { typoField: 99 } },
])('omitted key admits and tracks a native call (%j)', async (config) => {
	const hooks = await initialize(config, 'native-2.3');
	if ('council' in config) {
		expect(await loadPluginConfigWithMetaAsync(directory)).toMatchObject({
			recovery: 'stripped_keys',
			removedKeys: ['council.typoField'],
			backgroundSubagentsOmitted: true,
		});
	}
	const args = dispatchArgs();
	await hooks['tool.execute.before']?.(invocation, { args });
	await hooks['tool.execute.after']?.(
		{ ...invocation, args },
		{
			title: 'Explore',
			output:
				'<task id="ses_explorer" state="running">Background task started</task>',
			metadata: { background: true, jobId: 'explorer-job' },
		},
	);
	expect(
		(await findDelegationForCompletion(directory, 'ses_explorer'))?.record,
	).toMatchObject({
		status: 'pending',
		callID: 'review-call',
		parentSessionId: 'parent',
	});
	const status = { parts: [] as unknown[] };
	await hooks['command.execute.before']?.(
		{ command: 'swarm', arguments: 'status', sessionID: 'parent' },
		status,
	);
	expect(JSON.stringify(status.parts)).toContain('swarm_command');
	const tool = hooks.tool?.swarm_command;
	if (!tool) throw new Error('Swarm command tool was not registered');
	const result = await tool.execute({ command: 'status', args: [] }, {
		directory,
		sessionID: 'parent',
	} as Parameters<typeof tool.execute>[1]);
	expect(result).toContain('**Background Work**:');
	expect(result).toContain('1 pending');
});

test('explicit false retains the native tracking refusal', async () => {
	const hooks = await initialize(
		{ hooks: { background_subagents: false } },
		'native-2.3',
	);
	await expect(
		hooks['tool.execute.before']?.(invocation, { args: dispatchArgs() }),
	).rejects.toThrow(
		/(?:explicitly set|explicit) hooks\.background_subagents=false/i,
	);
});

test('invalid configuration reports a repair hint when refusing dispatch', async () => {
	const hooks = await initialize('{"hooks":', 'native-2.3');
	await expect(
		hooks['tool.execute.before']?.(invocation, { args: dispatchArgs() }),
	).rejects.toThrow(/If Swarm reported a configuration error, repair it/);
});

test('omitted key retains the legacy background refusal', async () => {
	const hooks = await initialize({}, 'legacy');
	await expect(
		hooks['tool.execute.before']?.(invocation, { args: dispatchArgs() }),
	).rejects.toThrow(/background.*(?:blocked|disabled)/i);
});
