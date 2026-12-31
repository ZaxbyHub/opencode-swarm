/** Issue #4331 part C: `/swarm recover` finishes the work while the settlement is open. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	abandonUnclaimableCoderSettlements,
	closeRecoveredCoderSettlement,
	_internals as delegationInternals,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	noteTerminalCloseoutRedriveAttempt,
	putPendingBackgroundAdvisory,
} from '../../../src/background/pending-delegations';
import {
	recoverStaleCoderSettlements,
	settleCoderDispatch,
} from '../../../src/workflow/coder-settlement';
import {
	CODER_BYTES,
	CODER_FILE,
	CORRELATION_ID,
	createFixture,
	createMaintenance,
	deliverCompletion,
	dispatchCoder,
	EXHAUSTING_PASSES,
	type Fixture,
	mainFile,
	PARENT,
	readRecord,
	reserveOtherTask,
	TASK_ID,
	TRANSITION_ID,
} from './_settlement-git-timeout-4331-helpers';

describe.each([
	['worktree lane', true],
	['shared root', false],
])('#4331 recovery while the settlement is open (%s)', (_name, worktree) => {
	let fixture: Fixture | undefined;

	afterEach(() => {
		delegationInternals.resetCoderSettlementRetryReasons();
		fixture?.dispose();
		fixture = undefined;
	});

	async function openSettlement(chargedReplays: number) {
		const fx = createFixture({ worktree });
		fixture = fx;
		await dispatchCoder(fx, { wal: true, reservation: true });
		fx.setGit('timeout');
		await deliverCompletion(fx);
		const maintain = createMaintenance(fx);
		await maintain(chargedReplays);
		expect(readRecord(fx).coderSettlement?.state).toBe('settling');
		return { fx, maintain };
	}

	async function recover(fx: Fixture) {
		fx.setGit('healthy');
		const { results } = await recoverStaleCoderSettlements(fx.directory, {
			taskIds: [TASK_ID],
			force: true,
		});
		expect(results).toMatchObject([{ outcome: 'recovered', accepted: true }]);
		expect(mainFile(fx)).toBe(CODER_BYTES);
	}

	async function expectClosedAsRecovered(fx: Fixture) {
		const record = readRecord(fx);
		expect(record.status).toBe('stale');
		expect(record.coderSettlement?.state).toBe('preserved');
		expect(record.advisoryInbox?.message).toMatch(/already recovered/);
		expect(record.advisoryInbox?.message).not.toMatch(
			/not merged|not settled|MISMATCH|timed out/,
		);
		expect(await reserveOtherTask(fx, 'recovered')).toBe('granted');
	}

	test('the next replay closes the record with a true notice', async () => {
		const { fx, maintain } = await openSettlement(1);
		await recover(fx);

		await maintain();

		await expectClosedAsRecovered(fx);
	});

	test('an earlier notice in the inbox does not hide the close notice', async () => {
		const { fx, maintain } = await openSettlement(1);
		const { terminalResult } = readRecord(fx);
		await putPendingBackgroundAdvisory(fx.directory, CORRELATION_ID, {
			eventId: terminalResult?.eventId ?? '',
			parentSessionId: PARENT,
			message: 'interim notice',
		});
		await recover(fx);

		await maintain();

		const record = readRecord(fx);
		expect(record.status).toBe('stale');
		expect(record.advisoryInbox?.message).toBe('interim notice');
		expect(record.closeoutAdvisories?.map((entry) => entry.message)).toEqual([
			expect.stringMatching(/already recovered/),
		]);
	});

	test('the close is one write: settlement, status and notice together', async () => {
		const { fx } = await openSettlement(1);
		const operationId = readRecord(fx).coderSettlement?.operationId ?? '';

		expect(
			await closeRecoveredCoderSettlement(
				fx.directory,
				CORRELATION_ID,
				'another-operation',
				'reason',
			),
		).toBeNull();
		expect(readRecord(fx).coderSettlement?.state).toBe('settling');

		const closed = await closeRecoveredCoderSettlement(
			fx.directory,
			CORRELATION_ID,
			operationId,
			'reason',
		);
		expect(closed?.status).toBe('stale');
		expect(closed?.coderSettlement?.state).toBe('preserved');
		expect(closed?.advisoryInbox?.message).toMatch(/closed: reason/);
	});

	test('the give-up reports a recovery that landed before its charge', async () => {
		const { fx } = await openSettlement(MAX_CLOSEOUT_REDRIVE_ATTEMPTS - 1);
		await recover(fx);

		const lastReplay = readRecord(fx).closeout?.lastRedriveAt ?? 0;
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.directory, CORRELATION_ID, {
				now: lastReplay + 61_000,
			}),
		).toBe('exhausted');

		await expectClosedAsRecovered(fx);
	});
});

describe('#4331 recovery that recorded no change in the declared files', () => {
	test('worktree lane: the notice does not say that the work was not merged', async () => {
		const fx = createFixture({ worktree: true });
		try {
			await dispatchCoder(fx, { wal: true, reservation: true });
			fs.unlinkSync(path.join(fx.workdir, CODER_FILE));
			fs.rmdirSync(path.dirname(path.join(fx.workdir, CODER_FILE)));
			fs.writeFileSync(path.join(fx.workdir, 'base.txt'), 'other change\n');
			fx.setGit('timeout');
			await deliverCompletion(fx);
			fx.setGit('healthy');
			const { results } = await recoverStaleCoderSettlements(fx.directory, {
				taskIds: [TASK_ID],
				force: true,
			});
			expect(results).toMatchObject([
				{ outcome: 'recovered', accepted: false },
			]);
			expect(fs.existsSync(fx.workdir)).toBe(false);

			await createMaintenance(fx)();

			const record = readRecord(fx);
			expect(record.status).toBe('stale');
			expect(record.advisoryInbox?.message).toMatch(
				/recorded no change in the declared files/,
			);
			expect(record.advisoryInbox?.message).not.toMatch(/not merged/);
			expect(await reserveOtherTask(fx, 'no-change')).toBe('granted');
		} finally {
			delegationInternals.resetCoderSettlementRetryReasons();
			fx.dispose();
		}
	});
});

describe('#4331 shared root: the settlement WAL is already committed', () => {
	async function replayAfterCommit(outcome: {
		accepted: boolean;
		settlementFailed: boolean;
	}) {
		const fx = createFixture({ worktree: false });
		await dispatchCoder(fx, { wal: true });
		fx.setGit('timeout');
		await deliverCompletion(fx);
		fx.setGit('healthy');
		await settleCoderDispatch({
			directory: fx.directory,
			taskId: TASK_ID,
			transitionId: TRANSITION_ID,
			testEngineerExempt: false,
			...outcome,
		});
		await createMaintenance(fx)();
		return fx;
	}

	function cleanUp(fx: Fixture) {
		delegationInternals.resetCoderSettlementRetryReasons();
		fx.dispose();
	}

	test('no accepted change: the replay still settles', async () => {
		const fx = await replayAfterCommit({
			accepted: false,
			settlementFailed: false,
		});
		try {
			expect(readRecord(fx).coderSettlement?.state).toBe('settled');
			expect(readRecord(fx).status).toBe('consumed');
		} finally {
			cleanUp(fx);
		}
	});

	test.each([
		['shared root', false],
		['worktree', true],
	] as const)('%s: an unreadable recovery record is retried, and the notice names it', async (_arm, worktree) => {
		const fx = createFixture({ worktree });
		try {
			await dispatchCoder(fx, { wal: true });
			fx.setGit('timeout');
			await deliverCompletion(fx);
			fx.setGit('healthy');
			const wal = path.join(
				fx.directory,
				'.swarm',
				'coder-settlements',
				`${TASK_ID}.json`,
			);
			fs.writeFileSync(wal, '{ not valid json');
			const maintain = createMaintenance(fx);
			await maintain();
			expect(readRecord(fx).coderSettlement?.state).toBe('settling');

			await maintain(EXHAUSTING_PASSES);
			const record = readRecord(fx);
			expect(record.status).toBe('stale');
			expect(record.coderSettlement?.state).toBe('preserved');
			for (const text of [
				record.coderSettlement?.outcome?.reason,
				record.advisoryInbox?.message,
			]) {
				expect(text).toContain(
					`coder-settlements/${TASK_ID}.json could not be`,
				);
				expect(text).not.toContain('timed out');
			}
		} finally {
			cleanUp(fx);
		}
	});

	test('rework is named, also when the old record is removed later', async () => {
		const fx = await replayAfterCommit({
			accepted: true,
			settlementFailed: true,
		});
		try {
			expect(readRecord(fx).advisoryInbox?.message).toMatch(/needs rework/);

			await createMaintenance(fx)(EXHAUSTING_PASSES);
			await abandonUnclaimableCoderSettlements(fx.directory, {
				now: readRecord(fx).updatedAt + 60 * 86_400_000,
			});
			const messages = (readRecord(fx).closeoutAdvisories ?? []).map(
				(entry) => entry.message,
			);
			expect(messages).toEqual([expect.stringMatching(/needs rework/)]);
			expect(messages.join()).not.toMatch(/swarm recover|reset-session/);
		} finally {
			cleanUp(fx);
		}
	});
});
