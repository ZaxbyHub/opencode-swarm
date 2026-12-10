import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	createBackgroundCompletionObserver,
	_internals as observerInternals,
} from '../../../src/background/completion-observer';
import {
	buildBackgroundCompletionEventId,
	claimTerminalResult,
	findDelegationForCompletion,
	maintainBackgroundDelegations,
} from '../../../src/background/pending-delegations';
import { _internals as snapshotInternals } from '../../../src/background/workspace-snapshot';
import type { PluginConfig } from '../../../src/config';
import { readTaskEvidence } from '../../../src/gate-evidence';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { resetStandardWorktreeIsolationState } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { mapV2EventToV1 } from '../../../src/host/v2/events';
import { registerV2ToolHooks } from '../../../src/host/v2/hooks';
import { clearTrackedNativeChildrenForTests } from '../../../src/host/v2/native-async-mode';
import type {
	V1HooksSubset,
	V2EventEnvelope,
	V2PluginContext,
} from '../../../src/host/v2/types';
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

function readLegacyWal(directory: string): Record<string, unknown> {
	return JSON.parse(
		fs.readFileSync(
			path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
			'utf8',
		),
	) as Record<string, unknown>;
}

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
} as PluginConfig;
describe('issue #4084 native coder settlement', () => {
	let directory = '';
	let cleanup = (): void => {};
	const realTransfer = observerInternals.transferCoderSettlementToBackground;
	const realMarkPending =
		observerInternals.markLegacyCoderSettlementTransferPending;
	const realSleep = observerInternals.sleep;
	const realSnapshotSpawn = snapshotInternals.bunSpawn;

	beforeEach(() => {
		resetSwarmState();
		const safe = createSafeTestDir('legacy-bg-wal-transfer-');
		directory = safe.dir;
		cleanup = safe.cleanup;
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		fs.appendFileSync(
			path.join(directory, '.git', 'info', 'exclude'),
			'\n.swarm/\n',
		);
	});

	afterEach(() => {
		snapshotInternals.bunSpawn = realSnapshotSpawn;
		clearTrackedNativeChildrenForTests();
		observerInternals.transferCoderSettlementToBackground = realTransfer;
		observerInternals.markLegacyCoderSettlementTransferPending =
			realMarkPending;
		observerInternals.sleep = realSleep;
		releaseCoderDispatchOwnership(directory, '1.1', 'coder:coder-call');
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		cleanup();
	});

	test.each([
		'seeded',
		'unborn',
		'switched',
		'first-commit',
		'foreign-commit',
		'foreign-dirty',
		'foreign-dirty-after-commit',
		'switch-during-proof',
	] as const)('native 2.3 settlement with a %s branch', async (scenario) => {
		if (scenario === 'seeded')
			git(directory, [
				'commit',
				'--allow-empty',
				'-m',
				'test: seed repository',
			]);
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['src/feature.ts'] },
		]);
		const session = ensureAgentSession(
			'ses_parent_4084',
			'architect',
			directory,
		);
		session.currentTaskId = '1.1';
		session.lastCoderDelegationTaskId = '1.1';
		const gate = createDelegationGateHook(config, directory, undefined, {
			subagentDialect: 'native-2.3',
		});
		const registrations = new Map<
			string,
			(event: unknown) => Promise<unknown>
		>();
		const context = {
			tool: {
				hook: async (
					name: string,
					hook: (event: unknown) => Promise<unknown>,
				) => {
					registrations.set(name, hook);
					return { dispose: async () => {} };
				},
			},
		} as unknown as V2PluginContext;
		await registerV2ToolHooks(
			context,
			{
				'tool.execute.before': gate.toolBefore,
				'tool.execute.after': gate.toolAfter,
			} as V1HooksSubset,
			directory,
			[],
			'native-2.3',
		);
		const invocation = {
			tool: 'subagent',
			sessionID: 'ses_parent_4084',
			id: 'coder-call',
			messageID: 'test-message',
			agent: 'architect',
			input: {
				agent: 'coder',
				prompt: 'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: implemented',
			},
		};
		const before = registrations.get('execute.before');
		const after = registrations.get('execute.after');
		if (!before || !after)
			throw new Error('Native tool hooks were not registered');
		await before(invocation);
		expect(readLegacyWal(directory).state).toBe('DISPATCHED');
		await after({
			...invocation,
			status: 'completed',
			result: {
				output: {
					status: 'running',
					sessionID: 'ses_native_coder',
					output: 'Working',
				},
			},
		});
		expect(
			(await findDelegationForCompletion(directory, 'ses_native_coder'))?.record
				.status,
		).toBe('pending');

		fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
		fs.writeFileSync(path.join(directory, 'src', 'feature.ts'), 'feature\n');
		if (scenario === 'switched')
			git(directory, ['symbolic-ref', 'HEAD', 'refs/heads/other']);
		if (
			scenario === 'first-commit' ||
			scenario === 'foreign-commit' ||
			scenario === 'foreign-dirty-after-commit' ||
			scenario === 'switch-during-proof'
		) {
			git(directory, ['add', 'src/feature.ts']);
			if (scenario === 'foreign-commit') {
				fs.writeFileSync(path.join(directory, 'foreign.txt'), 'foreign\n');
				git(directory, ['add', 'foreign.txt']);
			}
			git(directory, ['commit', '-m', 'test: first commit']);
		}
		if (
			scenario === 'foreign-dirty' ||
			scenario === 'foreign-dirty-after-commit'
		) {
			fs.writeFileSync(path.join(directory, 'outside-task.txt'), 'untracked\n');
		}
		let switchedDuringProof = false;
		if (scenario === 'switch-during-proof') {
			snapshotInternals.bunSpawn = (args, options) => {
				if (args.includes('diff-tree') && args.includes('--root')) {
					git(directory, ['switch', '-c', 'other-at-same-commit']);
					switchedDuringProof = true;
				}
				return realSnapshotSpawn(args, options);
			};
		}
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		const event = mapV2EventToV1({
			type: 'session.inbox.enqueued',
			data: {
				sessionID: 'ses_parent_4084',
				inboxID: 'test-completion',
				item: {
					type: 'synthetic',
					payload: {
						text: '<subagent sessionID="ses_native_coder" state="completed" description="Probe task">done</subagent>',
						metadata: {
							source: 'subagent',
							childID: 'ses_native_coder',
							state: 'completed',
							agent: 'coder',
						},
					},
				},
			},
		} as V2EventEnvelope);
		if (!event) throw new Error('Native completion was not mapped');
		await observer.event({ event });
		const settled = (
			await findDelegationForCompletion(directory, 'ses_native_coder')
		)?.record;
		expect(settled?.terminalResult?.status).toBe('completed');
		if (
			scenario === 'switched' ||
			scenario === 'foreign-commit' ||
			scenario === 'foreign-dirty' ||
			scenario === 'foreign-dirty-after-commit' ||
			scenario === 'switch-during-proof'
		) {
			if (scenario === 'switch-during-proof')
				expect(switchedDuringProof).toBe(true);
			if (scenario.startsWith('foreign-')) {
				expect(settled?.coderSettlement?.outcome?.reason).toContain(
					'could not be attributed to the declared scope',
				);
			}
			expect(settled?.coderSettlement?.state).toBe('preserved');
			expect(readLegacyWal(directory).state).toBe('DISPATCHED');
			return;
		}
		expect(settled?.coderSettlement?.outcome?.reason).toBeUndefined();
		expect(settled).toMatchObject({
			status: 'consumed',
			planTaskId: '1.1',
			terminalResult: { status: 'completed' },
			coderSettlement: { state: 'settled', observedFiles: ['src/feature.ts'] },
			ingestion: { outcome: 'accepted' },
		});

		expect(readLegacyWal(directory)).toMatchObject({
			state: 'ABORTED',
			cleanupComplete: true,
		});
		expect(String(readLegacyWal(directory).abortReason)).toContain(
			'background',
		);
		expect((await readTaskEvidence(directory, '1.1'))?.workflow?.state).toBe(
			'coder_delegated',
		);
	});
});
