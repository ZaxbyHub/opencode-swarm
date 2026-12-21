/**
 * Issue #4234 AC2 (owner decision A+C): on an OpenCode v2 host at 2.4 or later,
 * asynchronous subagent tracking is ON when `hooks.background_subagents` is
 * omitted from the config.
 *
 * SEAM: the default is computed inline in src/index.ts (backgroundSubagentsEnabled)
 * from the dialect that src/host/v2/setup.ts resolves from `ctx.app.version`.
 * There is no exported seam for the computation, so these tests drive the REAL
 * path: openCodeSwarmV2Setup(ctx with app.version) -> real OpenCodeSwarm.server
 * init (deps.runInit forwards the V2InitInput unchanged) -> the real v1 hooks.
 * The observable is design-agnostic: a `background: true` Task dispatch plus a
 * running placeholder leaves a pending durable delegation row when tracking is
 * on, and is refused by tool.execute.before when tracking is off.
 *
 * Expected at base: 2.6.4 and 2.4.3 with the key omitted are REFUSED (RED).
 * Controls that must pass at base and after: 2.3.2, explicit false, 1.x,
 * unparseable versions.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { findDelegationForCompletion } from '../../../../src/background/pending-delegations';
import { parseV2NativeSubagentCompletion } from '../../../../src/host/v2/events';
import { openCodeSwarmV2Setup } from '../../../../src/host/v2/setup';
import type { V1HooksSubset, V2InitInput } from '../../../../src/host/v2/types';
import OpenCodeSwarm, {
	overrideIndexInternalsForTest,
} from '../../../../src/index';
import { ensureAgentSession, resetSwarmState } from '../../../../src/state';
import { writeApprovedPlan } from '../../../helpers/approved-plan';
import { createIsolatedTestEnv } from '../../../helpers/isolated-test-env';
import { createSafeTestDir } from '../../../helpers/safe-test-dir';

let directory = '';
let cleanupDir: () => void = () => {};
let restoreInit: () => void = () => {};
let restoreEnv: () => void = () => {};
let disposeSetup: (() => Promise<void>) | null = null;

beforeEach(() => {
	resetSwarmState();
	({ dir: directory, cleanup: cleanupDir } =
		createSafeTestDir('v2-bg-default-'));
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

function makeCtx(version: unknown): never {
	return {
		app: { name: 'opencode', version, channel: 'test' },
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
			hook: async () => ({ dispose: async () => {} }),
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
}

/** Run the real v2 setup + real init at `version`; return the v1 hooks. */
async function setupAt(
	version: unknown,
	config: Record<string, unknown>,
): Promise<V1HooksSubset> {
	mkdirSync(join(directory, '.opencode'), { recursive: true });
	writeFileSync(
		join(directory, '.opencode', 'opencode-swarm.json'),
		JSON.stringify(config),
	);
	let captured: V1HooksSubset | null = null;
	disposeSetup = await openCodeSwarmV2Setup(makeCtx(version), {
		runInit: async (input: V2InitInput) => {
			captured = (await OpenCodeSwarm.server(
				input as never,
			)) as unknown as V1HooksSubset;
			return captured;
		},
	} as never);
	ensureAgentSession('parent', 'architect', directory);
	if (!captured) throw new Error('runInit was not invoked');
	return captured;
}

const invocation = { tool: 'Task', sessionID: 'parent', callID: 'probe-call' };

function dispatchArgs() {
	return {
		subagent_type: 'explorer',
		background: true,
		description: 'Explore the project',
		prompt: 'Read the fixture.',
	};
}

/** Dispatch a background Task and return the refusal text (null = admitted). */
async function dispatchBackground(
	hooks: V1HooksSubset,
): Promise<string | null> {
	const args = dispatchArgs();
	try {
		await hooks['tool.execute.before']?.(invocation, { args });
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	await hooks['tool.execute.after']?.(
		{ ...invocation, args },
		{
			title: 'Explore',
			output:
				'<task id="ses_explorer" state="running">Background task started</task>',
			metadata: { background: true, jobId: 'explorer-job' },
		},
	);
	return null;
}

async function pendingRow() {
	return (await findDelegationForCompletion(directory, 'ses_explorer'))?.record;
}

describe('v2 background tracking default (#4234 AC2)', () => {
	test.each([
		'2.6.4',
		'2.4.3',
		'2.4.0',
		'2.10.0',
		'2.6.4-beta.1',
	])('host %s with the key omitted tracks the background dispatch', async (version) => {
		const hooks = await setupAt(version, {});
		expect(await dispatchBackground(hooks)).toBeNull();
		expect(await pendingRow()).toMatchObject({
			status: 'pending',
			callID: 'probe-call',
			parentSessionId: 'parent',
		});
	});

	test('host 2.6.4 with hooks:{} (key omitted inside hooks) tracks too', async () => {
		const hooks = await setupAt('2.6.4', { hooks: {} });
		expect(await dispatchBackground(hooks)).toBeNull();
		expect(await pendingRow()).toMatchObject({ status: 'pending' });
	});

	test('host 2.6.4 with explicit background_subagents:false stays off', async () => {
		const hooks = await setupAt('2.6.4', {
			hooks: { background_subagents: false },
		});
		const refusal = await dispatchBackground(hooks);
		expect(refusal).toMatch(/background/i);
		expect(await pendingRow()).toBeUndefined();
	});

	test('host 2.6.4 with explicit background_subagents:true tracks', async () => {
		const hooks = await setupAt('2.6.4', {
			hooks: { background_subagents: true },
		});
		expect(await dispatchBackground(hooks)).toBeNull();
		expect(await pendingRow()).toMatchObject({ status: 'pending' });
	});

	// Controls: behaviour that must NOT change.
	test('control: host 2.3.2 with the key omitted still tracks (native-2.3)', async () => {
		const hooks = await setupAt('2.3.2', {});
		expect(await dispatchBackground(hooks)).toBeNull();
		expect(await pendingRow()).toMatchObject({ status: 'pending' });
	});

	test('control: host 2.3.2 with explicit false still refuses', async () => {
		const hooks = await setupAt('2.3.2', {
			hooks: { background_subagents: false },
		});
		expect(await dispatchBackground(hooks)).toMatch(
			/(?:explicitly set|explicit) hooks\.background_subagents=false/i,
		);
	});

	test.each([
		'1.14.0',
		'2.2.9',
		'3.0.0',
		'garbage',
		'',
		undefined,
		24,
	])('control: host %p with the key omitted stays off', async (version) => {
		const hooks = await setupAt(version, {});
		const refusal = await dispatchBackground(hooks);
		expect(refusal).toMatch(/background.*(?:blocked|disabled)/i);
		expect(await pendingRow()).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// End-to-end leg: real setup at 2.6.4, key omitted, legacy-shaped foreground
// coder Task that the host answers with a running placeholder, then the host's
// `<background-result kind="subagent">` completion arrives as a
// session.synthetic event (docs/host/v2-hook-inventory.md row 12), is parsed by
// the real v2 mapper, and is fed through the real v1 event hook.
// ---------------------------------------------------------------------------
const CHILD = 'ses_coderchild4234';

function git(...args: string[]): void {
	const r = spawnSync('git', ['-C', directory, ...args], {
		stdio: 'ignore',
		timeout: 5_000,
		windowsHide: true,
	});
	if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
}

function walState(): unknown {
	try {
		return JSON.parse(
			readFileSync(
				join(directory, '.swarm', 'coder-settlements', '1.1.json'),
				'utf8',
			),
		).state;
	} catch {
		return null;
	}
}

const taskPrompt =
	'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented';

describe('v2 2.6.4 end to end: coder round settles via background-result (#4234)', () => {
	test('coder placeholder + background-result completion leaves no DISPATCHED owner-less round', async () => {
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
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['src/feature.ts'] },
		]);
		const hooks = await setupAt('2.6.4', {});
		const session = ensureAgentSession('parent', 'architect', directory);
		session.currentTaskId = '1.1';
		session.lastCoderDelegationTaskId = '1.1';

		const coderArgs = {
			subagent_type: 'coder',
			task_id: '1.1',
			prompt: taskPrompt,
		};
		const coder = { tool: 'Task', sessionID: 'parent', callID: 'coder-call' };
		await hooks['tool.execute.before']?.(coder, { args: coderArgs });
		await hooks['tool.execute.after']?.(
			{ ...coder, args: coderArgs },
			{
				title: 'coder',
				output: `<task id="${CHILD}" state="running">Background task started</task>`,
				metadata: { background: true, jobId: 'coder-job' },
			},
		);

		// The coder works, then the host delivers its completion notice.
		mkdirSync(join(directory, 'src'), { recursive: true });
		writeFileSync(join(directory, 'src', 'feature.ts'), 'feature\n');
		const parsed = parseV2NativeSubagentCompletion({
			type: 'session.synthetic',
			data: {
				sessionID: 'parent',
				text: `<background-result kind="subagent" sessionID="${CHILD}" state="completed">\ndone\n</background-result>`,
				metadata: { source: 'subagent', childID: CHILD, state: 'completed' },
			},
		} as never);
		expect(parsed?.state).toBe('completed');
		await hooks.event?.({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'parent',
						text: parsed!.normalized,
					},
				},
			},
		} as never);

		expect(walState()).not.toBe('DISPATCHED');
		let refusal = 'ADMITTED';
		try {
			await hooks['tool.execute.before']?.(
				{ tool: 'Task', sessionID: 'parent', callID: 'reviewer-call' },
				{
					args: {
						subagent_type: 'reviewer',
						task_id: '1.1',
						prompt: taskPrompt,
					},
				},
			);
		} catch (err) {
			refusal = err instanceof Error ? err.message : String(err);
		}
		expect(refusal).not.toContain('CODER_DISPATCH_IN_PROGRESS');
	});
});
