/** Issue #4331 part C: mixed failures, restart, races, notice slot and the retry timer. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals as observerInternals } from '../../../src/background/completion-observer';
import {
	clearParkedCompletionReconcileStateForTests,
	parkedCompletionReconcileTimerCountForTests,
	pendingCompletionsInternals as pendingInternals,
	setParkedCompletionReconcileRunner,
} from '../../../src/background/pending-completions';
import {
	_internals as delegationInternals,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	maintainBackgroundDelegations,
	putPendingBackgroundAdvisory,
} from '../../../src/background/pending-delegations';
import {
	captureWorkspaceSnapshot,
	createSettlementGit,
	_internals as snapshotInternals,
} from '../../../src/background/workspace-snapshot';
import {
	CORRELATION_ID,
	createFixture,
	createMaintenance,
	deliverCompletion,
	dispatchCoder,
	EXHAUSTING_PASSES,
	type Fixture,
	PARENT,
	readRecord,
	reserveOtherTask,
	TASK_ID,
} from './_settlement-git-timeout-4331-helpers';

describe('#4331 settlement retry edges', () => {
	const realUpdate = observerInternals.updateCoderSettlement;
	const { settlementRetryDelayMs, maxSettlementRetryPasses } = pendingInternals;
	let fixture: Fixture | undefined;

	afterEach(() => {
		observerInternals.updateCoderSettlement = realUpdate;
		pendingInternals.settlementRetryDelayMs = settlementRetryDelayMs;
		pendingInternals.maxSettlementRetryPasses = maxSettlementRetryPasses;
		clearParkedCompletionReconcileStateForTests();
		delegationInternals.resetCoderSettlementRetryReasons();
		fixture?.dispose();
		fixture = undefined;
	});

	async function outage(worktree: boolean, reservation = false) {
		const fx = createFixture({ worktree });
		fixture = fx;
		await dispatchCoder(fx, { wal: worktree, reservation });
		fx.setGit('timeout');
		return fx;
	}

	test('timeouts, then another git failure on the last attempt: the slot is released', async () => {
		const fx = await outage(true, true);
		await deliverCompletion(fx);
		const maintain = createMaintenance(fx);
		await maintain(MAX_CLOSEOUT_REDRIVE_ATTEMPTS - 1);
		expect(readRecord(fx).coderSettlement?.state).toBe('settling');

		fx.setGit('fail');
		await maintain();

		expect(readRecord(fx).coderSettlement?.outcome?.reason).toMatch(
			/timed out/,
		);
		expect(fx.mergeCount()).toBe(0);
		expect(await reserveOtherTask(fx, 'mixed')).toBe('granted');
	});

	test('a restart after the first timeout, then another git failure: the slot is released', async () => {
		const fx = await outage(true, true);
		await deliverCompletion(fx);
		delegationInternals.resetCoderSettlementRetryReasons();

		fx.setGit('fail');
		await createMaintenance(fx)(EXHAUSTING_PASSES);

		expect(readRecord(fx).coderSettlement?.state).toBe('preserved');
		expect(await reserveOtherTask(fx, 'restart')).toBe('granted');
	});

	test('an occupied advisory slot does not lose the release notice', async () => {
		const fx = await outage(true);
		await deliverCompletion(fx);
		await putPendingBackgroundAdvisory(fx.directory, CORRELATION_ID, {
			eventId: readRecord(fx).terminalResult?.eventId ?? '',
			parentSessionId: PARENT,
			message: 'an earlier message',
		});

		await createMaintenance(fx)(EXHAUSTING_PASSES);

		const record = readRecord(fx);
		expect(record.advisoryInbox?.message).toBe('an earlier message');
		expect(record.closeoutAdvisories?.map((entry) => entry.message)).toEqual([
			expect.stringContaining('timed out'),
		]);
	});

	test('shared root: a late attempt does not treat a released settlement as settled', async () => {
		const fx = createFixture({ worktree: false });
		fixture = fx;
		await dispatchCoder(fx, { wal: true });
		observerInternals.updateCoderSettlement = async (directory, id, input) => {
			await realUpdate(directory, id, {
				operationId: input.operationId,
				state: 'preserved',
				observedFiles: null,
				outcome: { kind: 'shared-root', result: 'failed', reason: 'released' },
			});
			return realUpdate(directory, id, input);
		};

		await deliverCompletion(fx);

		const record = readRecord(fx);
		expect(record.coderSettlement?.state).toBe('preserved');
		// `/swarm recover` needs this log; a settled result would abort it.
		const log = path.join(
			fx.directory,
			'.swarm',
			'coder-settlements',
			`${TASK_ID}.json`,
		);
		expect(JSON.parse(fs.readFileSync(log, 'utf8')).state).toBe('DISPATCHED');
	});

	test('a maintenance pass during the live attempt does not replay the same record', async () => {
		const fx = createFixture({ worktree: true });
		fixture = fx;
		await dispatchCoder(fx, { wal: true });
		const healthySpawn = snapshotInternals.bunSpawn;
		let mergesDuringPass = -1;
		let firstCall = true;
		snapshotInternals.bunSpawn = ((command, options) => {
			const child = healthySpawn(command, options);
			if (!firstCall) return child;
			firstCall = false;
			const pass = maintainBackgroundDelegations(fx.directory).then(() => {
				mergesDuringPass = fx.mergeCount();
			});
			return {
				stdout: child.stdout,
				stderr: child.stderr,
				kill: (signal?: NodeJS.Signals) => child.kill(signal),
				exited: pass.then(() => child.exited),
			};
		}) as typeof healthySpawn;

		await deliverCompletion(fx);

		expect(mergesDuringPass).toBe(0);
		expect(fx.mergeCount()).toBe(1);
		expect(readRecord(fx).coderSettlement?.state).toBe('settled');
	});

	test('a used-up shared time limit counts as a timeout', async () => {
		const fx = createFixture({ worktree: false });
		fixture = fx;
		const git = createSettlementGit();
		const baseline = {
			...captureWorkspaceSnapshot(fx.directory),
			gitHead: null,
			changedFiles: [],
		};
		snapshotInternals.gitTimeoutMs = 0;

		expect(
			await git.changesSinceUnbornLaunch(fx.directory, baseline, null),
		).toBeNull();
		expect(git.timedOut).toMatch(/^git status timed out/);
	});

	describe('retry timer', () => {
		function register(fx: Fixture): { passes: () => number } {
			let passes = 0;
			const maintain = createMaintenance(fx);
			setParkedCompletionReconcileRunner(fx.directory, async () => {
				passes += 1;
				await maintain();
			});
			return { passes: () => passes };
		}

		async function untilIdle(): Promise<void> {
			const deadline = performance.now() + 60_000;
			let idle = 0;
			// Quiet for 500 ms: no timer is armed while a pass runs.
			while (idle < 20) {
				if (performance.now() > deadline)
					throw new Error('the timer never stopped');
				idle =
					parkedCompletionReconcileTimerCountForTests() === 0 ? idle + 1 : 0;
				await Bun.sleep(25);
			}
		}

		test('settles the work in a quiet session', async () => {
			const fx = await outage(true);
			const runner = register(fx);
			pendingInternals.settlementRetryDelayMs = 50;
			await deliverCompletion(fx);
			expect(parkedCompletionReconcileTimerCountForTests()).toBe(1);

			fx.setGit('healthy');
			const deadline = performance.now() + 60_000;
			while (
				readRecord(fx).status !== 'consumed' &&
				performance.now() < deadline
			) {
				await Bun.sleep(25);
			}
			await untilIdle();

			expect(readRecord(fx).coderSettlement?.state).toBe('settled');
			expect(fx.mergeCount()).toBe(1);
			expect(runner.passes()).toBe(1);
		}, 120_000);

		test('stops after its pass bound when no pass closes the settlement', async () => {
			const fx = await outage(true);
			let passes = 0;
			setParkedCompletionReconcileRunner(fx.directory, async () => {
				passes += 1;
			});
			pendingInternals.settlementRetryDelayMs = 1;
			pendingInternals.maxSettlementRetryPasses = 3;
			await deliverCompletion(fx);
			await untilIdle();

			expect(passes).toBe(3);
			expect(readRecord(fx).coderSettlement?.state).toBe('settling');
		}, 120_000);

		test('a new timed-out attempt after the bound arms the timer again', async () => {
			const fx = await outage(true);
			setParkedCompletionReconcileRunner(fx.directory, async () => {});
			pendingInternals.settlementRetryDelayMs = 1;
			pendingInternals.maxSettlementRetryPasses = 2;
			await deliverCompletion(fx);
			await untilIdle();
			pendingInternals.settlementRetryDelayMs = settlementRetryDelayMs;

			await createMaintenance(fx)();

			expect(readRecord(fx).coderSettlement?.state).toBe('settling');
			expect(parkedCompletionReconcileTimerCountForTests()).toBe(1);
		}, 120_000);

		test('the disposer cancels the pending pass', async () => {
			const fx = await outage(true);
			const dispose = setParkedCompletionReconcileRunner(
				fx.directory,
				async () => {},
			);
			await deliverCompletion(fx);
			expect(parkedCompletionReconcileTimerCountForTests()).toBe(1);

			dispose();

			expect(parkedCompletionReconcileTimerCountForTests()).toBe(0);
		});
	});
});
