/** Issue #4331, owner decision: a git failure that is not a timeout is retried too. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	BRANCH,
	CODER_BYTES,
	createFixture,
	createMaintenance,
	deliverCompletion,
	dispatchCoder,
	EXHAUSTING_PASSES,
	type Fixture,
	git,
	laneFile,
	mainFile,
	readRecord,
	reserveOtherTask,
} from './_settlement-git-timeout-4331-helpers';

describe('#4331 git fails without a timeout on the first attempt', () => {
	let fixture: Fixture | undefined;

	afterEach(() => {
		fixture?.dispose();
		fixture = undefined;
	});

	function start(worktree: boolean): Fixture {
		fixture = createFixture({ worktree });
		return fixture;
	}

	for (const worktree of [true, false]) {
		const arm = worktree ? 'worktree lane' : 'shared root';

		test(`${arm}: the settlement stays open, then settles once`, async () => {
			const fx = start(worktree);
			await dispatchCoder(fx, { wal: worktree });
			fx.setGit('fail');
			await deliverCompletion(fx);
			expect(fx.faultHits()).toBeGreaterThan(0);
			expect(readRecord(fx).coderSettlement?.state).toBe('settling');
			expect(readRecord(fx).advisoryInbox).toBeUndefined();

			fx.setGit('healthy');
			await createMaintenance(fx)(2);
			expect(readRecord(fx).coderSettlement?.state).toBe('settled');
			expect(mainFile(fx)).toBe(CODER_BYTES);
			expect(fx.mergeCount()).toBe(worktree ? 1 : 0);
		});

		test(`${arm}: the last failed retry frees the slot and keeps the work`, async () => {
			const fx = start(worktree);
			await dispatchCoder(fx, { wal: worktree, reservation: true });
			fx.setGit('fail');
			await deliverCompletion(fx);
			if (worktree)
				expect(await reserveOtherTask(fx, 'before-retry')).toBe('capacity');
			await createMaintenance(fx)(EXHAUSTING_PASSES);

			const record = readRecord(fx);
			expect(record.status).toBe('stale');
			expect(record.coderSettlement?.state).toBe('preserved');
			const notice = record.advisoryInbox?.message ?? '';
			expect(notice).toContain('git failed');
			expect(notice).not.toContain('timed out');
			if (worktree) expect(notice).toContain(BRANCH);
			expect(laneFile(fx)).toBe(CODER_BYTES);
			expect(fx.mergeCount()).toBe(0);
			expect(await reserveOtherTask(fx, 'exhausted')).toBe('granted');
		});
	}

	/** The upstream read fails for real; every other git call works. */
	async function loseUpstream(dirtyBeforeBaseline: boolean): Promise<Fixture> {
		const fx = start(false);
		git(fx.directory, ['branch', 'tracked']);
		git(fx.directory, ['branch', '--set-upstream-to=tracked']);
		await dispatchCoder(fx, { trackPrHead: true, dirtyBeforeBaseline });
		git(fx.directory, ['branch', '--unset-upstream']);
		await deliverCompletion(fx);
		return fx;
	}

	test('shared root: an unreadable PR head is retried', async () => {
		const fx = await loseUpstream(false);
		expect(readRecord(fx).coderSettlement?.state).toBe('settling');
	});

	test('shared root: a dirty baseline stays final when another git call fails', async () => {
		const fx = await loseUpstream(true);
		expect(readRecord(fx).coderSettlement?.state).toBe('preserved');
		expect(readRecord(fx).status).toBe('stale');
	});

	test('worktree lane: a dirty baseline stays final when git fails', async () => {
		const fx = start(true);
		await dispatchCoder(fx, { wal: true, dirtyBeforeBaseline: true });
		fx.setGit('fail');
		await deliverCompletion(fx);
		expect(readRecord(fx).coderSettlement?.state).toBe('preserved');
		expect(fx.mergeCount()).toBe(0);
	});
});
