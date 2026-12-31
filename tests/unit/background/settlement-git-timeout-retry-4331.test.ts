/** Issue #4331 AC1 (first half): a transient git timeout is retried and settles once. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	CODER_BYTES,
	createFixture,
	createMaintenance,
	deliverCompletion,
	dispatchCoder,
	type Fixture,
	laneFile,
	mainFile,
	readRecord,
} from './_settlement-git-timeout-4331-helpers';

describe('#4331 git timeout at completion, git healthy at the next pass', () => {
	let fixture: Fixture | undefined;

	afterEach(() => {
		fixture?.dispose();
		fixture = undefined;
	});

	async function completeDuringOutage(worktree: boolean): Promise<Fixture> {
		fixture = createFixture({ worktree });
		await dispatchCoder(fixture, { wal: worktree });
		fixture.setGit('timeout');
		await deliverCompletion(fixture);
		expect(fixture.faultHits()).toBeGreaterThan(0);
		return fixture;
	}

	for (const worktree of [true, false]) {
		const arm = worktree ? 'worktree lane' : 'shared root';

		test(`${arm}: while the retry is pending the settlement is not final and the parent hears nothing`, async () => {
			const fx = await completeDuringOutage(worktree);

			const pending = readRecord(fx);
			expect(fx.mergeCount()).toBe(0);
			expect(laneFile(fx)).toBe(CODER_BYTES);
			expect({
				settlementIsFinal: pending.coderSettlement?.state === 'preserved',
				status: pending.status,
				notice: pending.advisoryInbox?.message,
			}).toEqual({
				settlementIsFinal: false,
				status: 'completed',
				notice: undefined,
			});
		});

		test(`${arm}: the next maintenance pass settles it with no operator action`, async () => {
			const fx = await completeDuringOutage(worktree);
			const maintain = createMaintenance(fx);

			fx.setGit('healthy');
			await maintain();

			const settled = readRecord(fx);
			const notice = settled.advisoryInbox?.message ?? '';
			const afterRetry = {
				state: settled.coderSettlement?.state,
				kind: settled.coderSettlement?.outcome?.kind,
				result: settled.coderSettlement?.outcome?.result,
				status: settled.status,
				merges: fx.mergeCount(),
				file: mainFile(fx),
				successNotice: /completed and (settled|merged)/.test(notice),
				failureNotice: /preserved|timed out|stale|HEAD changed/i.test(notice),
			};
			await maintain(2);

			expect({
				...afterRetry,
				mergesLater: fx.mergeCount(),
				fileLater: mainFile(fx),
				statusLater: readRecord(fx).status,
			}).toEqual({
				state: 'settled',
				kind: worktree ? 'standard-worktree' : 'shared-root',
				result: worktree ? 'merged' : 'ready',
				status: 'consumed',
				merges: worktree ? 1 : 0,
				file: CODER_BYTES,
				successNotice: true,
				failureNotice: false,
				mergesLater: worktree ? 1 : 0,
				fileLater: CODER_BYTES,
				statusLater: 'consumed',
			});
		});
	}
});
