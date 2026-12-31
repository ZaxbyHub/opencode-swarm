/** Issue #4331, owner decision: a git failure that is not a timeout is retried too. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	BRANCH,
	CODER_BYTES,
	createFixture,
	createMaintenance,
	type DispatchOptions,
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

	function start(worktree: boolean, unborn = false): Fixture {
		fixture = createFixture({ worktree, unborn });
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

	test('shared root without a commit at launch: retried, then settled', async () => {
		const fx = start(false, true);
		await dispatchCoder(fx);
		fx.setGit('fail');
		await deliverCompletion(fx);
		expect(readRecord(fx).coderSettlement?.state).toBe('settling');

		fx.setGit('healthy');
		await createMaintenance(fx)();
		expect(readRecord(fx).coderSettlement?.state).toBe('settled');
	});

	const NEVER_ATTRIBUTABLE: Array<[string, DispatchOptions]> = [
		['an empty declared scope', { declaredFiles: [] }],
		['unknown files at launch', { baselineChangedFiles: null }],
	];
	for (const [name, options] of NEVER_ATTRIBUTABLE) {
		test.each([
			'fail',
			'timeout',
		] as const)(`shared root, ${name}: final at once, git fault: %s`, async (fault) => {
			const fx = start(false);
			await dispatchCoder(fx, options);
			fx.setGit(fault);
			await deliverCompletion(fx);
			expect(fx.faultHits()).toBeGreaterThan(0);
			const record = readRecord(fx);
			expect(record.coderSettlement?.state).toBe('preserved');
			expect(record.status).toBe('stale');
			const reason = record.coderSettlement?.outcome?.reason ?? '';
			expect(reason).toContain('could not be');
			expect(reason.includes('timed out')).toBe(fault === 'timeout');
		});
	}

	/**
	 * The upstream read fails for real; every other git call works. The gate
	 * records no PR head for a coder today, but the settlement supports one.
	 */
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

	test('worktree lane: a dirty baseline is final on the first attempt', async () => {
		const fx = start(true);
		await dispatchCoder(fx, { wal: true, dirtyBeforeBaseline: true });
		await deliverCompletion(fx);
		expect(readRecord(fx).coderSettlement?.state).toBe('preserved');
		expect(fx.mergeCount()).toBe(0);
	});
});
