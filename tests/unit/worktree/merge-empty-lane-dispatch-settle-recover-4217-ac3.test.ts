/**
 * Issue #4217 AC3: exercise the empty cherry-pick lane through dispatch,
 * settlement, and recovery in one end-to-end regression.
 *
 * Before the #4217 fix, merge-back ran cherry-pick over an empty range and
 * returned `failed` with `empty commit set passed`. That left no successful
 * settlement for recovery to reconcile, so the dispatch could remain wedged.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { awaitingMergeByCallID } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { reconcileLandedMerge } from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	mergeBack4217,
} from './_merge-empty-lane-4217-helpers';

afterEach(() => {
	cleanupLaneFixtures4217();
});

describe('#4217 AC3 regression: empty cherry-pick lane dispatch, settle, and recover', () => {
	test('settles an empty cherry-pick dispatch and recovers it by ancestry', async () => {
		const fixture = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'ac3',
			trustedBase: true,
		});
		const mainHead = git(fixture.root, 'rev-parse', 'main');
		const sourceHead = git(fixture.root, 'rev-parse', fixture.branchName);
		expect(sourceHead).toBe(mainHead);
		expect(awaitingMergeByCallID.has(fixture.dispatch.callID)).toBe(true);

		const { result, provenance } = await mergeBack4217(fixture);
		const serialized = JSON.stringify(result);
		expect(result.outcome).toBe('merged');
		expect(serialized).not.toContain('empty commit set passed');
		expect(awaitingMergeByCallID.has(fixture.dispatch.callID)).toBe(false);
		expect(provenance).toBeDefined();
		if (!provenance) throw new Error('merge-back did not record provenance');

		const reconciled = await reconcileLandedMerge(fixture.root, provenance);
		expect(reconciled.landed).toBe(true);
		if (reconciled.landed) expect(reconciled.method).toBe('ancestry');

		// A repeated recovery probe stays successful; it must not leave the
		// dispatch pending for a later merge-recovery-required failure.
		const secondRecovery = await reconcileLandedMerge(fixture.root, provenance);
		expect(secondRecovery.landed).toBe(true);
		if (secondRecovery.landed) expect(secondRecovery.method).toBe('ancestry');
		expect(awaitingMergeByCallID.has(fixture.dispatch.callID)).toBe(false);
	});
});
