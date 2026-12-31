/** Issue #4331 AC3 (control): a really unproven attribution never merges. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	CODER_BYTES,
	createFixture,
	createMaintenance,
	type DispatchOptions,
	deliverCompletion,
	dispatchCoder,
	EXHAUSTING_PASSES,
	type Fixture,
	type GitFault,
	git,
	laneFile,
	mainFile,
	readRecord,
} from './_settlement-git-timeout-4331-helpers';

const UNPROVEN: Array<{
	name: string;
	dispatch: DispatchOptions;
	fault: GitFault;
}> = [
	{
		name: 'baseline with unknown changed files',
		dispatch: { baselineChangedFiles: null },
		fault: 'healthy',
	},
	{
		name: 'dirty baseline',
		dispatch: { dirtyBeforeBaseline: true },
		fault: 'healthy',
	},
	{ name: 'git failing with status 128', dispatch: {}, fault: 'fail' },
];

describe('#4331 unproven attribution stays fail-closed', () => {
	let fixture: Fixture | undefined;

	afterEach(() => {
		fixture?.dispose();
		fixture = undefined;
	});

	for (const { name, dispatch, fault } of UNPROVEN) {
		test(`worktree lane, ${name}: never merges and ends preserved`, async () => {
			const fx = createFixture({ worktree: true });
			fixture = fx;
			await dispatchCoder(fx, { wal: true, ...dispatch });
			fx.setGit(fault);
			await deliverCompletion(fx);
			await createMaintenance(fx)(EXHAUSTING_PASSES);

			if (fault === 'fail') expect(fx.faultHits()).toBeGreaterThan(0);
			const settlement = readRecord(fx).coderSettlement;
			expect(settlement).toMatchObject({
				state: 'preserved',
				outcome: { kind: 'standard-worktree', result: 'failed' },
			});
			expect(settlement?.outcome?.reason).not.toMatch(/identity/i);
			expect(fx.mergeCount()).toBe(0);
			expect(mainFile(fx)).toBeNull();
			expect(laneFile(fx)).toBe(CODER_BYTES);
		});
	}

	test('shared root, a real out-of-scope commit: still reports that HEAD changed', async () => {
		const fx = createFixture({ worktree: false });
		fixture = fx;
		await dispatchCoder(fx);
		git(fx.directory, ['add', 'src']);
		fs.writeFileSync(path.join(fx.directory, 'external.txt'), 'external\n');
		git(fx.directory, ['add', 'external.txt']);
		git(fx.directory, ['commit', '-m', 'test: out-of-scope commit']);

		await deliverCompletion(fx);
		await createMaintenance(fx)(EXHAUSTING_PASSES);

		const record = readRecord(fx);
		expect(record.coderSettlement).toMatchObject({
			state: 'preserved',
			outcome: {
				kind: 'shared-root',
				result: 'failed',
				reason: 'shared-root HEAD changed before coder completion',
			},
		});
		expect(record.status).toBe('stale');
	});
});
