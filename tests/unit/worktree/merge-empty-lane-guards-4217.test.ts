/**
 * Issue #4217 section D unit tests (beyond the frozen C6/C7/C8 checks):
 * fall-through behaviour of the empty-range guard in `mergeLaneBranch` and of
 * the ancestry short-circuit in `reconcileLandedMerge` (cherry-pick strategy).
 * Real temp git repos; only individual git invocations are overridden through
 * the `_internals.bunSpawn` seam (restored in afterEach).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	_internals,
	mergeLaneBranch,
	reconcileLandedMerge,
} from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from './_merge-empty-lane-4217-helpers';

const realBunSpawn = _internals.bunSpawn;
const UNRESOLVABLE_HEAD = 'b'.repeat(40);

type Override = { exitCode: number; stdout?: string; stderr?: string };

/** Wrap the real spawn; `override(args)` may replace one git invocation. */
function interceptGit(override: (args: string[]) => Override | undefined): {
	calls: string[][];
} {
	const calls: string[][] = [];
	_internals.bunSpawn = ((cmd: string[], opts: never) => {
		const args = cmd.slice(1);
		calls.push(args);
		const forced = override(args);
		if (!forced) {
			return realBunSpawn(cmd as never, opts);
		}
		return {
			exited: Promise.resolve(forced.exitCode),
			stdout: new Response(forced.stdout ?? '').body,
			stderr: new Response(forced.stderr ?? '').body,
		};
	}) as typeof _internals.bunSpawn;
	return { calls };
}

afterEach(() => {
	_internals.bunSpawn = realBunSpawn;
	cleanupLaneFixtures4217();
});

describe('#4217 D.1: empty-range guard falls through unless rev-list proves emptiness', () => {
	test('baseline: a real empty lane is a no-op merged result', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'd1-empty',
		});
		const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');
		expect(result).toEqual({ merged: true, strategy: 'cherry-pick' });
	});

	for (const [name, forced] of [
		['exit-128', { exitCode: 128, stderr: 'fatal: bad revision' }],
		['non-numeric-output', { exitCode: 0, stdout: 'not-a-number\n' }],
		['exit-1-with-zero-output', { exitCode: 1, stdout: '0\n' }],
	] as const) {
		test(`rev-list ${name} is not "empty": the existing cherry-pick path still runs and surfaces its failure`, async () => {
			const f = createLaneFixture4217('cherry-pick', {
				laneCommit: false,
				label: `d1-${name}`,
			});
			const head = git(f.root, 'rev-parse', 'HEAD');
			const { calls } = interceptGit((args) =>
				args[0] === 'rev-list' ? forced : undefined,
			);

			const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

			expect(calls.some((a) => a[0] === 'cherry-pick')).toBe(true);
			expect('merged' in result && result.merged).toBe(false);
			expect('error' in result).toBe(true);
			expect(git(f.root, 'rev-parse', 'HEAD')).toBe(head);
		});
	}

	test('rev-list is invoked with the count flag, the range, and a trailing `--`', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'd1-argv',
		});
		const { calls } = interceptGit(() => undefined);
		await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');
		const revList = calls.find((a) => a[0] === 'rev-list');
		expect(revList?.[1]).toBe('--count');
		expect(revList?.[2]).toMatch(
			new RegExp(`^[0-9a-f]{40}\\.\\.${f.branchName}$`),
		);
		expect(revList?.at(-1)).toBe('--');
	});
});

describe('#4217 D.2: ancestry short-circuit is purely additive', () => {
	test('equal SHA lands by ancestry', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'd2-equal',
		});
		const head = git(f.root, 'rev-parse', 'HEAD');
		const result = await reconcileLandedMerge(f.root, {
			operationId: 'op-d2-equal',
			sourceHead: head,
			targetHeadBefore: head,
			branchName: f.branchName,
			strategy: 'cherry-pick',
		});
		expect(result).toEqual({ landed: true, method: 'ancestry' });
	});

	test('strict ancestor lands by ancestry', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'd2-strict',
		});
		const sourceHead = git(f.root, 'rev-parse', 'HEAD');
		git(f.root, 'commit', '--allow-empty', '-m', 'target moves on');
		const result = await reconcileLandedMerge(f.root, {
			operationId: 'op-d2-strict',
			sourceHead,
			targetHeadBefore: git(f.root, 'rev-parse', 'HEAD'),
			branchName: f.branchName,
			strategy: 'cherry-pick',
		});
		expect(result).toEqual({ landed: true, method: 'ancestry' });
	});

	test('is-ancestor exit 1 after a successful verify still lands via the trailer', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: true,
			label: 'd2-trailer',
		});
		const sourceHead = git(f.root, 'rev-parse', f.branchName);
		const targetHeadBefore = git(f.root, 'rev-parse', 'HEAD');
		const merged = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');
		expect('merged' in merged && merged.merged).toBe(true);
		// The picked copy has a new SHA: the real lane tip is NOT an ancestor.
		const { calls } = interceptGit(() => undefined);

		const result = await reconcileLandedMerge(f.root, {
			operationId: 'op-d2-trailer',
			sourceHead,
			targetHeadBefore,
			branchName: f.branchName,
			strategy: 'cherry-pick',
		});

		expect(calls.some((a) => a.includes('--is-ancestor'))).toBe(true);
		expect(result).toEqual({ landed: true, method: 'cherry-pick-trailer' });
	});

	test('is-ancestor exit 128 after a successful verify still lands via the trailer', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: true,
			label: 'd2-128',
		});
		const sourceHead = git(f.root, 'rev-parse', f.branchName);
		const targetHeadBefore = git(f.root, 'rev-parse', 'HEAD');
		await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');
		interceptGit((args) =>
			args.includes('--is-ancestor')
				? { exitCode: 128, stderr: 'fatal: Not a valid commit name' }
				: undefined,
		);

		const result = await reconcileLandedMerge(f.root, {
			operationId: 'op-d2-128',
			sourceHead,
			targetHeadBefore,
			branchName: f.branchName,
			strategy: 'cherry-pick',
		});

		expect(result).toEqual({ landed: true, method: 'cherry-pick-trailer' });
	});

	test('unresolvable source head skips ancestry and goes to the trailer search', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'd2-unresolvable',
		});
		const { calls } = interceptGit(() => undefined);

		const result = await reconcileLandedMerge(f.root, {
			operationId: 'op-d2-unresolvable',
			sourceHead: UNRESOLVABLE_HEAD,
			targetHeadBefore: git(f.root, 'rev-parse', 'HEAD'),
			branchName: f.branchName,
			strategy: 'cherry-pick',
		});

		expect(calls.some((a) => a.includes('--is-ancestor'))).toBe(false);
		expect(calls.some((a) => a[0] === 'log')).toBe(true);
		expect(result).toEqual({ landed: false });
	});
});
