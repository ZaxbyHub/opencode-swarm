/** Issue #4331 part C: `/swarm recover` finishes the work while the settlement is open. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals as delegationInternals,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	noteTerminalCloseoutRedriveAttempt,
} from '../../../src/background/pending-delegations';
import { recoverStaleCoderSettlements } from '../../../src/workflow/coder-settlement';
import {
	CODER_BYTES,
	CODER_FILE,
	CORRELATION_ID,
	createFixture,
	createMaintenance,
	deliverCompletion,
	dispatchCoder,
	type Fixture,
	mainFile,
	readRecord,
	reserveOtherTask,
	TASK_ID,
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
