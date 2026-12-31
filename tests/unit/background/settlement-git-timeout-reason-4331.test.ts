/** Issue #4331 AC2: the stored reason and the parent notice tell the truth. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	BRANCH,
	createFixture,
	createMaintenance,
	deliverCompletion,
	dispatchCoder,
	EXHAUSTING_PASSES,
	type Fixture,
	type GitFault,
	git,
	readRecord,
} from './_settlement-git-timeout-4331-helpers';

const slashes = (value: string): string => value.replace(/\\+/g, '/');

const NAMES_THE_TIMEOUT = {
	reasonNamesTimeout: true,
	reasonSaysHeadChanged: false,
	noticeNamesTimeout: true,
	noticeSaysHeadChanged: false,
};

function timeoutFacts(reason: string, notice: string) {
	return {
		reasonNamesTimeout: /timed out/i.test(reason),
		reasonSaysHeadChanged: reason.includes('HEAD changed'),
		noticeNamesTimeout: /timed out/i.test(notice),
		noticeSaysHeadChanged: notice.includes('HEAD changed'),
	};
}

describe('#4331 settlement reason after every attempt failed', () => {
	let fixture: Fixture | undefined;

	afterEach(() => {
		fixture?.dispose();
		fixture = undefined;
	});

	async function exhaust(worktree: boolean, fault: GitFault) {
		const fx = createFixture({ worktree });
		fixture = fx;
		await dispatchCoder(fx, { wal: worktree });
		const headBefore = git(fx.directory, ['rev-parse', 'HEAD']);
		fx.setGit(fault);
		await deliverCompletion(fx);
		await createMaintenance(fx)(EXHAUSTING_PASSES);
		expect(fx.faultHits()).toBeGreaterThan(0);
		expect(git(fx.directory, ['rev-parse', 'HEAD'])).toBe(headBefore);
		const record = readRecord(fx);
		return {
			fx,
			reason: record.coderSettlement?.outcome?.reason ?? '',
			notice: record.advisoryInbox?.message ?? '',
		};
	}

	test('worktree lane: names the timeout, the lane, the branch, and that nothing merged', async () => {
		const { fx, reason, notice } = await exhaust(true, 'timeout');

		expect({
			...timeoutFacts(reason, notice),
			noticeNamesLane: slashes(notice).includes(slashes(fx.workdir)),
			noticeNamesBranch: notice.includes(BRANCH),
			// `/swarm recover` is a human-only command.
			noticeAsksTheUser: notice.includes('ask the user to run /swarm recover'),
			noticeSaysNotMerged:
				/\bnot\b[^.]{0,40}\bmerged\b|\bunmerged\b|\bwithout merging\b|\bnothing\b[^.]{0,20}\bmerged\b/i.test(
					notice,
				),
		}).toEqual({
			...NAMES_THE_TIMEOUT,
			noticeNamesLane: true,
			noticeNamesBranch: true,
			noticeAsksTheUser: true,
			noticeSaysNotMerged: true,
		});
	});

	test('shared root: names the timeout and never claims HEAD changed', async () => {
		const { reason, notice } = await exhaust(false, 'timeout');

		expect(timeoutFacts(reason, notice)).toEqual(NAMES_THE_TIMEOUT);
	});

	test('shared root: a git failure that is not a timeout does not claim HEAD changed', async () => {
		const { reason, notice } = await exhaust(false, 'fail');

		// Non-empty first, so the negative assertions cannot pass vacuously.
		expect(reason.length).toBeGreaterThan(0);
		expect(notice.length).toBeGreaterThan(0);
		expect({
			reasonSaysHeadChanged: reason.includes('HEAD changed'),
			noticeSaysHeadChanged: notice.includes('HEAD changed'),
		}).toEqual({ reasonSaysHeadChanged: false, noticeSaysHeadChanged: false });
	});
});
