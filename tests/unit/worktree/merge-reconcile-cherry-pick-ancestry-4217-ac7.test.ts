/**
 * Issue #4217 AC7 (frozen acceptance check C7).
 *
 * WHEN `reconcileLandedMerge` runs for the cherry-pick strategy and the lane's
 * source head is already an ancestor of the target head before the merge, it
 * must report the operation as landed (via ancestry), for both
 *  - sourceHead == targetHeadBefore (an empty lane), and
 *  - sourceHead a STRICT ancestor of targetHeadBefore (the target moved on
 *    after the lane was cut and the lane added nothing).
 *
 * RED at base, GREEN after the fix: at base the cherry-pick path only searches
 * `<targetHeadBefore>..HEAD` for the `-x` trailer, finds nothing and returns
 * `{ landed: false }` forever (failure output: Expected: true, Received: false).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { reconcileLandedMerge } from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from './_merge-empty-lane-4217-helpers';

afterEach(() => {
	cleanupLaneFixtures4217();
});

describe('#4217 AC7: cherry-pick reconcile recognises an already-landed source by ancestry', () => {
	test('sourceHead == targetHeadBefore reconciles as landed', async () => {
		const fixture = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'ac7-equal',
		});
		const head = git(fixture.root, 'rev-parse', 'HEAD');
		const sourceHead = git(fixture.root, 'rev-parse', fixture.branchName);
		expect(sourceHead).toBe(head);

		const reconciled = await reconcileLandedMerge(fixture.root, {
			operationId: 'op-4217-ac7-equal',
			sourceHead,
			targetHeadBefore: head,
			branchName: fixture.branchName,
			strategy: 'cherry-pick',
		});

		expect(reconciled.landed).toBe(true);
		expect(reconciled.error).toBeUndefined();
	});

	test('sourceHead a strict ancestor of targetHeadBefore reconciles as landed', async () => {
		const fixture = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'ac7-ancestor',
		});
		const sourceHead = git(fixture.root, 'rev-parse', fixture.branchName);
		// The target advances after the lane was cut; the lane adds nothing.
		fs.writeFileSync(path.join(fixture.root, 'other.txt'), 'target moved\n');
		git(fixture.root, 'add', 'other.txt');
		git(fixture.root, 'commit', '-m', 'target moves on');
		const targetHeadBefore = git(fixture.root, 'rev-parse', 'HEAD');
		expect(targetHeadBefore).not.toBe(sourceHead);
		expect(git(fixture.root, 'merge-base', targetHeadBefore, sourceHead)).toBe(
			sourceHead,
		);

		const reconciled = await reconcileLandedMerge(fixture.root, {
			operationId: 'op-4217-ac7-ancestor',
			sourceHead,
			targetHeadBefore,
			branchName: fixture.branchName,
			strategy: 'cherry-pick',
		});

		expect(reconciled.landed).toBe(true);
		expect(reconciled.error).toBeUndefined();
	});
});
