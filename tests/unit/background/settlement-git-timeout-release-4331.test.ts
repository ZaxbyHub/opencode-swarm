/** Issue #4331 AC1 (second half): when every retry times out, free the slot and keep the work. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { isUnsettledWorktreeOwner } from '../../../src/background/pending-delegations';
import {
	CODER_BYTES,
	createFixture,
	createMaintenance,
	deliverCompletion,
	dispatchCoder,
	EXHAUSTING_PASSES,
	type Fixture,
	laneFile,
	mainFile,
	readRecord,
	reserveOtherTask,
} from './_settlement-git-timeout-4331-helpers';

const ARMS = [
	{ name: 'worktree lane with a settlement WAL', worktree: true, wal: true },
	{ name: 'worktree lane without a WAL', worktree: true, wal: false },
	{ name: 'shared root', worktree: false, wal: false },
];

describe('#4331 git times out on every attempt', () => {
	let fixture: Fixture | undefined;

	afterEach(() => {
		fixture?.dispose();
		fixture = undefined;
	});

	for (const { name, worktree, wal } of ARMS) {
		test(`${name}: the slot is free after the last retry and the work is kept`, async () => {
			const fx = createFixture({ worktree });
			fixture = fx;
			await dispatchCoder(fx, { wal, reservation: true });
			fx.setGit('timeout');
			await deliverCompletion(fx);
			expect(fx.faultHits()).toBeGreaterThan(0);
			const maintain = createMaintenance(fx);

			// A completed shared-root owner holds no slot at any time: admission
			// counts only a lane as a resource that is still in use.
			if (worktree) {
				expect(await reserveOtherTask(fx, 'before-retry')).toBe('capacity');
				await maintain();
				expect(await reserveOtherTask(fx, 'mid-retry')).toBe('capacity');
			}

			await maintain(EXHAUSTING_PASSES);

			expect(fx.mergeCount()).toBe(0);
			expect(fs.existsSync(fx.workdir)).toBe(true);
			expect(laneFile(fx)).toBe(CODER_BYTES);
			const record = readRecord(fx);
			expect(record.coderSettlement?.state).toBe('preserved');
			expect(record.status).toBe('stale');
			if (worktree) {
				expect(mainFile(fx)).toBeNull();
				expect(isUnsettledWorktreeOwner(record)).toBe(true);
			}
			expect(await reserveOtherTask(fx, 'exhausted')).toBe('granted');
		});
	}
});
