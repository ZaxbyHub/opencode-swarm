/**
 * #4379 AC4: a sounding-board dispatch without a task id is bound to the coder
 * round that was DISPATCHED last. Before the fix the newest `updatedAt` decided,
 * and the lease of a parent notice raises `updatedAt`, so the notice of an older
 * round could pull the consultation to the older task.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	claimTerminalResult,
	findByCorrelationId,
	findLatestCoderTaskForParentSession,
	preparePendingBackgroundAdvisories,
	putPendingBackgroundAdvisory,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import type { PluginConfig } from '../../../src/config';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { resetSwarmState } from '../../../src/state';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { fixtureGit } from '../../helpers/fixture-git';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';
import { freezeClock } from '../../helpers/test-clock.js';
import { ensureSessionDrained } from './_session-rehydration-drain';

const PARENT = 'sess-sb-latest-dispatch';
const OLDER = 'ses-coder-older';
const NEWER = 'ses-coder-newer';
const SOUNDING_BOARD = 'ses_sb_child';

describe('#4379 AC4: the latest coder round is the one that was dispatched last', () => {
	let directory = '';
	let cleanup = (): void => {};
	let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;
	let start = 0;
	let releaseClock = (): void => {};

	beforeEach(() => {
		isolatedEnv = createIsolatedTestEnv();
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('sb-latest-dispatch-'));
		start = Date.now() - 60_000;
	});

	afterEach(() => {
		releaseClock();
		resetSwarmState();
		closeAllProjectDbs();
		cleanup();
		isolatedEnv?.cleanup();
		isolatedEnv = undefined;
	});

	/** Hold the clock at `seconds` after the start of the fixture. */
	function at(seconds: number): number {
		const now = start + seconds * 1_000;
		releaseClock();
		releaseClock = freezeClock({ fixedNow: now });
		return now;
	}

	async function dispatchCoder(
		child: string,
		taskId: string | null,
	): Promise<void> {
		await recordPendingDelegation(directory, {
			correlationId: child,
			jobId: null,
			subagentSessionId: child,
			parentSessionId: PARENT,
			callID: `call-${child}`,
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			planTaskId: taskId,
			evidenceTaskId: taskId,
		});
	}

	/** Finish the round and leave its parent notice pending. */
	async function finishWithNotice(child: string, now: number): Promise<void> {
		const eventId = `bgc1:${child}`;
		const claimed = await claimTerminalResult(directory, child, {
			eventId,
			status: 'completed',
			recordedAt: now,
			result: { text: 'done', chars: 4, truncated: false, digest: child },
		});
		expect(claimed?.disposition).toBe('claimed');
		const notice = await putPendingBackgroundAdvisory(directory, child, {
			eventId,
			parentSessionId: PARENT,
			message: `${child} completed`,
		});
		expect(notice).not.toBeNull();
	}

	/** Task 1.1 is dispatched first, then 1.2; the notice of 1.1 is leased last. */
	async function seedTwoRoundsAndLeaseOlderNotice(): Promise<void> {
		at(1);
		await dispatchCoder(OLDER, '1.1');
		at(2);
		await dispatchCoder(NEWER, '1.2');
		await finishWithNotice(OLDER, at(3));
		await finishWithNotice(NEWER, at(4));
		at(5);
		const leased = await preparePendingBackgroundAdvisories(directory, PARENT, {
			preparationId: 'request-1',
		});
		expect(leased.map((entry) => entry.eventId)).toEqual([`bgc1:${OLDER}`]);
		const older = findByCorrelationId(directory, OLDER)!;
		const newer = findByCorrelationId(directory, NEWER)!;
		expect(older.createdAt).toBeLessThan(newer.createdAt);
		expect(older.updatedAt).toBeGreaterThan(newer.updatedAt);
		releaseClock();
	}

	/** A background sounding board whose prompt has no usable task id. */
	async function dispatchSoundingBoard(): Promise<void> {
		const hook = createDelegationGateHook(
			{
				hooks: { delegation_gate: true, background_subagents: true },
			} as unknown as PluginConfig,
			directory,
		);
		const call = { sessionID: PARENT, callID: 'call-sb' };
		const args = {
			subagent_type: 'critic_sounding_board',
			description: 'Consultation for the retried coder round',
			prompt: 'Is the simplified approach sound?',
			background: true,
		};
		await hook.toolBefore({ tool: 'Task', ...call }, { args });
		await hook.taskMetadata({
			callID: call.callID,
			parentSessionID: PARENT,
			childSessionID: SOUNDING_BOARD,
		});
		await hook.toolAfter(
			{ tool: 'Task', ...call, args },
			{
				state: 'running',
				output: `<task id="${SOUNDING_BOARD}" state="running"><task_result>running</task_result></task>`,
				metadata: { jobId: 'job-sb', background: true },
			},
		);
	}

	/** A repository with tasks 1.1 and 1.2 at Stage A; returns the one of 1.2. */
	async function seedProject(): Promise<number> {
		fixtureGit(directory, ['init'], 5_000);
		fixtureGit(directory, ['config', 'user.email', 't@example.com'], 5_000);
		fixtureGit(directory, ['config', 'user.name', 'Tests'], 5_000);
		fs.writeFileSync(path.join(directory, 'feature.ts'), 'export {};\n');
		fixtureGit(directory, ['add', 'feature.ts'], 5_000);
		fixtureGit(directory, ['commit', '-m', 'fixture'], 5_000);
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['feature.ts'] },
			{ id: '1.2', files: ['other.ts'] },
		]);
		await ensureSessionDrained(PARENT, directory);
		await seedStageAPassed(directory, '1.1');
		await seedStageAPassed(directory, '1.2');
		return seedStageAPassed(directory, '1.2');
	}

	test('a leased notice of the older round does not pull the sounding board to the older task', async () => {
		const newerGeneration = await seedProject();
		expect(newerGeneration).toBe(2);
		await seedTwoRoundsAndLeaseOlderNotice();

		await dispatchSoundingBoard();

		const bound = findByCorrelationId(directory, SOUNDING_BOARD);
		expect(bound?.normalizedAgent).toBe('critic_sounding_board');
		expect(bound?.planTaskId).toBe('1.2');
		expect(bound?.evidenceTaskId).toBe('1.2');
		expect(bound?.workflowGeneration).toBe(newerGeneration);
	});

	test('a newest round without a task leaves the sounding board unbound', async () => {
		await seedProject();
		at(1);
		await dispatchCoder(OLDER, '1.1');
		at(2);
		await dispatchCoder(NEWER, null);
		releaseClock();

		await dispatchSoundingBoard();

		const unbound = findByCorrelationId(directory, SOUNDING_BOARD);
		expect(unbound?.normalizedAgent).toBe('critic_sounding_board');
		expect(unbound?.planTaskId).toBeNull();
		expect(unbound?.evidenceTaskId).toBeNull();
	});

	// The store sorts equal dispatch times by correlation id: ses-0, ses-1, ...
	for (const [name, tasks, expected] of [
		['two tasks give no task', ['1.1', '1.2'], null],
		['one task is used', ['1.1', '1.1'], '1.1'],
		['a task after a round without a task gives no task', [null, '1.1'], null],
		['a round without a task after a task gives no task', ['1.1', null], null],
		['a third round does not undo a tie', ['1.1', '1.2', '1.2'], null],
	] as const) {
		test(`rounds with the same dispatch time: ${name}`, async () => {
			at(1);
			await dispatchCoder('ses-z-older', '1.3');
			const tie = at(2);
			for (const [index, task] of tasks.entries()) {
				await dispatchCoder(`ses-${index}`, task);
				expect(findByCorrelationId(directory, `ses-${index}`)?.createdAt).toBe(
					tie,
				);
			}

			expect(findLatestCoderTaskForParentSession(directory, PARENT)).toEqual({
				status: 'ok',
				taskId: expected,
			});
		});
	}
});
