/**
 * Issue #4217 AC6 (frozen acceptance check C6).
 *
 * WHEN a cherry-pick lane has no commits beyond its base, the real merge-back
 * (`finishStandardWorktreeDispatch`) must settle the dispatch as `merged` (an
 * explicit no-op) on the FIRST pass, and its result must never carry git's
 * `empty commit set passed` failure.
 *
 * RED at base, GREEN after the fix: at base the cherry-pick arm runs
 * `git cherry-pick <mergeBase>..<branch> -x` on the empty range and settles as
 * `failed` with "error: empty commit set passed / fatal: cherry-pick failed"
 * (failure output: Received: "failed").
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	mergeBack4217,
} from './_merge-empty-lane-4217-helpers';

afterEach(() => {
	cleanupLaneFixtures4217();
});

describe('#4217 AC6: empty cherry-pick lane settles as merged', () => {
	test('first-pass merge-back of a lane with zero commits beyond base is merged, never "empty commit set passed"', async () => {
		const fixture = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'ac6',
		});
		const mainBefore = git(fixture.root, 'rev-parse', 'HEAD');
		// Precondition: the lane really is empty.
		expect(git(fixture.root, 'rev-parse', fixture.branchName)).toBe(mainBefore);

		const { result } = await mergeBack4217(fixture);
		const serialized = JSON.stringify(result);

		expect(result.outcome).toBe('merged');
		expect(serialized).not.toContain('empty commit set passed');
		// A no-op settlement must not rewrite the target branch.
		expect(git(fixture.root, 'rev-parse', 'main')).toBe(mainBefore);
	});
});
