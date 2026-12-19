/**
 * Issue #4217 AC8 (frozen acceptance check C8, preserving).
 *
 * The fix for empty cherry-pick lanes must keep every neighbouring behaviour:
 *  - empty merge and rebase lanes still settle `merged` on the first pass and
 *    reconcile as landed via `ancestry`;
 *  - a NON-empty cherry-pick lane still merges normally (its change lands on
 *    the target with the `-x` provenance trailer) and reconcile still finds
 *    it through that trailer (`cherry-pick-trailer`);
 *  - a cherry-pick lane whose commits were NOT landed still reconciles as
 *    `{ landed: false }`.
 *
 * GREEN at base and must stay GREEN after the fix. The not-landed leg has
 * `targetHeadBefore` as a strict ancestor of `sourceHead`, so it fails a fix
 * that returns landed:true unconditionally for cherry-pick, and also a fix
 * that runs the ancestry test with its operands reversed
 * (`merge-base --is-ancestor <targetHeadBefore> <sourceHead>`).
 */
import { afterEach, describe, expect, test } from 'bun:test';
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

describe('#4217 AC8: neighbouring lane settlement behaviour is preserved', () => {
	for (const strategy of ['merge', 'rebase'] as const) {
		test(`empty ${strategy} lane settles merged and reconciles via ancestry`, async () => {
			const fixture = createLaneFixture4217(strategy, {
				laneCommit: false,
				label: 'ac8-empty',
			});
			const head = git(fixture.root, 'rev-parse', 'HEAD');
			const sourceHead = git(fixture.root, 'rev-parse', fixture.branchName);
			expect(sourceHead).toBe(head);

			const { result } = await mergeBack4217(fixture);
			expect(result.outcome).toBe('merged');

			const reconciled = await reconcileLandedMerge(fixture.root, {
				operationId: `op-4217-ac8-empty-${strategy}`,
				sourceHead,
				targetHeadBefore: head,
				branchName: fixture.branchName,
				strategy,
			});
			expect(reconciled).toEqual({ landed: true, method: 'ancestry' });
		});
	}

	test('non-empty cherry-pick lane merges with the -x trailer and reconciles via the trailer', async () => {
		const fixture = createLaneFixture4217('cherry-pick', {
			laneCommit: true,
			label: 'ac8-real',
		});
		const targetHeadBefore = git(fixture.root, 'rev-parse', 'HEAD');
		const sourceHead = git(fixture.root, 'rev-parse', fixture.branchName);
		expect(sourceHead).not.toBe(targetHeadBefore);

		const { result, provenance } = await mergeBack4217(fixture);
		expect(result.outcome).toBe('merged');
		expect(provenance).toBeDefined();
		expect(provenance?.strategy).toBe('cherry-pick');
		expect(provenance?.sourceHead).toBe(sourceHead);
		expect(provenance?.targetHeadBefore).toBe(targetHeadBefore);

		// The lane's change landed on the target as a new commit carrying the
		// exact provenance trailer.
		const mainHead = git(fixture.root, 'rev-parse', 'main');
		expect(mainHead).not.toBe(targetHeadBefore);
		expect(git(fixture.root, 'show', 'main:result.txt')).toBe('cherry-pick');
		expect(git(fixture.root, 'log', '-1', '--format=%B', 'main')).toContain(
			`(cherry picked from commit ${sourceHead})`,
		);

		const reconciled = await reconcileLandedMerge(fixture.root, provenance!);
		expect(reconciled).toEqual({
			landed: true,
			method: 'cherry-pick-trailer',
		});
	});

	test('cherry-pick lane whose commits were not landed reconciles as not landed', async () => {
		const fixture = createLaneFixture4217('cherry-pick', {
			laneCommit: true,
			label: 'ac8-unlanded',
		});
		const targetHeadBefore = git(fixture.root, 'rev-parse', 'HEAD');
		const sourceHead = git(fixture.root, 'rev-parse', fixture.branchName);
		// targetHeadBefore is a strict ancestor of sourceHead; nothing merged.
		expect(sourceHead).not.toBe(targetHeadBefore);
		expect(git(fixture.root, 'merge-base', targetHeadBefore, sourceHead)).toBe(
			targetHeadBefore,
		);

		const reconciled = await reconcileLandedMerge(fixture.root, {
			operationId: 'op-4217-ac8-unlanded',
			sourceHead,
			targetHeadBefore,
			branchName: fixture.branchName,
			strategy: 'cherry-pick',
		});
		expect(reconciled).toEqual({ landed: false });
		expect(git(fixture.root, 'rev-parse', 'main')).toBe(targetHeadBefore);
	});
});
