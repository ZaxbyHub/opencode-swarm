/**
 * #4217 follow-up (PR #4235 round 2): every branch of the empty-lane probe
 * (`probeEmptyLaneWork`) and of the landing check (`emptyLaneLandingRefusal`),
 * driven through the exported `mergeLaneBranch` (empty cherry-pick range) and
 * `reconcileLandedMerge`. Git failures are injected through
 * `_internals.bunSpawn`; path resolution through `_internals.realpath`, and the
 * Windows case fold through `_internals.platform`, so every leg runs on every
 * host. Every refusal must also name how to continue.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	type MergeOperationProvenance,
	mergeLaneBranch,
	reconcileLandedMerge,
	recoverMergeBackFromImmutableCoordinates,
} from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	type LaneFixture,
} from './_merge-empty-lane-4217-helpers';

const CODE = 'EMPTY_LANE_UNMERGED_WORK';
const PROBE_ERROR_HINT = 'Fix the git error above';
const realBunSpawn = _internals.bunSpawn;
const realRealpath = _internals.realpath;
const realPlatform = _internals.platform;

afterEach(() => {
	_internals.bunSpawn = realBunSpawn;
	_internals.realpath = realRealpath;
	_internals.platform = realPlatform;
	cleanupLaneFixtures4217();
});

/** Fail (exit 128) every git call whose argv matches; pass the rest through. */
function failGitWhen(match: (args: string[]) => boolean): void {
	_internals.bunSpawn = ((cmd: string[], opts: never) => {
		if (!match(cmd.slice(1))) return realBunSpawn(cmd as never, opts);
		return {
			exited: Promise.resolve(128),
			stdout: new Response('').body,
			stderr: new Response('fatal: forced failure').body,
		};
	}) as typeof _internals.bunSpawn;
}

function argvIs(args: string[], expected: string[]): boolean {
	return (
		args.length === expected.length && args.every((a, i) => a === expected[i])
	);
}

function emptyLane(label: string): LaneFixture {
	return createLaneFixture4217('cherry-pick', { laneCommit: false, label });
}

function provenance(
	f: LaneFixture,
	sourceHead: string,
	targetHeadBefore: string,
): MergeOperationProvenance {
	return {
		operationId: `op-${f.dispatch.callID}`,
		sourceHead,
		targetHeadBefore,
		branchName: f.branchName,
		strategy: 'cherry-pick',
	};
}

/**
 * The lane path as git records it. A temp root under an 8.3 short name
 * (Windows CI: `RUNNER~1`) differs from git's long path; tests that stub
 * `_internals.realpath` must start from the long form, as production
 * `realpath` would.
 */
function longPath(p: string): string {
	return fs.realpathSync.native(p);
}

async function emptyCherryPick(
	f: LaneFixture,
	laneWorktreePath = f.worktreePath,
): Promise<string> {
	const result = await mergeLaneBranch(
		f.root,
		f.branchName,
		'cherry-pick',
		undefined,
		{ laneWorktreePath },
	);
	return 'error' in result ? result.error : `merged=${'merged' in result}`;
}

describe('#4217 empty-lane probe: lane worktree identity', () => {
	test('a non-ENOENT realpath error falls back to the lexical path and still matches the registered lane', async () => {
		const f = emptyLane('realpath-eacces');
		// Detached, so only a path match (not the lane-branch records) can
		// reach this worktree.
		git(f.worktreePath, 'checkout', '--detach');
		_internals.realpath = async () => {
			throw Object.assign(new Error('EACCES: permission denied'), {
				code: 'EACCES',
			});
		};

		const lanePath = longPath(f.worktreePath);
		const message = await emptyCherryPick(f, lanePath);

		// Matched by the lexical key against git's record for the same path.
		expect(message).toContain(CODE);
		expect(message).toContain(
			`lane worktree "${lanePath}" is not on lane branch "${f.branchName}" (detached HEAD)`,
		);
		expect(message).not.toContain('is not a registered worktree');
		expect(message).not.toContain('could not resolve');
	});

	test('the lexical fallback fails closed for an unregistered directory, with a hint', async () => {
		const f = emptyLane('realpath-unregistered');
		const stray = path.join(f.root, '.swarm', 'stray-lane');
		fs.mkdirSync(stray, { recursive: true });
		_internals.realpath = async () => {
			throw Object.assign(new Error('EPERM: operation not permitted'), {
				code: 'EPERM',
			});
		};

		const result = await mergeLaneBranch(
			f.root,
			f.branchName,
			'cherry-pick',
			undefined,
			{ laneWorktreePath: stray },
		);
		const message = 'error' in result ? result.error : '';

		expect(message).toContain(CODE);
		expect(message).toContain('is not a registered worktree');
		expect(message).toContain(
			`Inspect "${stray}"; if it holds nothing you need, delete it, then retry.`,
		);
	});

	test('win32 case-folds the lane path against git; other platforms do not', async () => {
		const f = emptyLane('casefold');
		// The caller spells the lane path in a different letter case than git,
		// and the resolver does not canonicalise case (identity), so only the
		// platform fold can make the two agree.
		const lanePath = longPath(f.worktreePath);
		const caseVariant = path.join(
			path.dirname(lanePath),
			path.basename(lanePath).toUpperCase(),
		);
		expect(caseVariant).not.toBe(lanePath);
		_internals.realpath = async (candidate: string) => candidate;
		const mergeWithVariant = async (): Promise<string> => {
			const result = await mergeLaneBranch(
				f.root,
				f.branchName,
				'cherry-pick',
				undefined,
				{ laneWorktreePath: caseVariant },
			);
			return 'error' in result ? result.error : `merged=${'merged' in result}`;
		};

		_internals.platform = 'win32';
		expect(await mergeWithVariant()).toBe('merged=true');

		_internals.platform = 'linux';
		const message = await mergeWithVariant();
		expect(message).toContain(CODE);
		expect(message).toContain('is not a registered worktree');
	});

	test('a lane worktree on another branch is refused with a check-out hint', async () => {
		const f = emptyLane('other-branch');
		git(f.worktreePath, 'checkout', '-b', 'side-work');

		const message = await emptyCherryPick(f);

		expect(message).toContain(CODE);
		expect(message).toContain(
			`is not on lane branch "${f.branchName}" (it has refs/heads/side-work checked out)`,
		);
		expect(message).toContain(
			`Check out lane branch "${f.branchName}" in "${f.worktreePath}"`,
		);
	});

	test('a failed lane status read is refused with the probe-error hint', async () => {
		const f = emptyLane('status-error');
		failGitWhen((args) => args.includes('status'));

		const message = await emptyCherryPick(f);

		expect(message).toContain(CODE);
		expect(message).toContain('could not inspect lane worktree');
		expect(message).toContain(PROBE_ERROR_HINT);
	});
});

describe('#4217 empty-lane landing check: lane branch tip and target', () => {
	test('target moved on: a failed "did the lane contribute commits" check is refused', async () => {
		const f = emptyLane('ancestor-error');
		const base = git(f.root, 'rev-parse', 'HEAD');
		fs.writeFileSync(path.join(f.root, 'other.txt'), 'main moved\n');
		git(f.root, 'add', 'other.txt');
		git(f.root, 'commit', '-m', 'main moved');
		const moved = git(f.root, 'rev-parse', 'HEAD');
		failGitWhen((args) =>
			argvIs(args, ['merge-base', '--is-ancestor', base, moved]),
		);

		const landed = await reconcileLandedMerge(
			f.root,
			provenance(f, base, moved),
			{ laneWorktreePath: f.worktreePath },
		);

		expect(landed.landed).toBe(false);
		const error = landed.landed ? '' : (landed.error ?? '');
		expect(error).toContain(CODE);
		expect(error).toContain('could not determine whether lane branch');
		expect(error).toContain(PROBE_ERROR_HINT);
	});

	test('target moved on: a "did the lane contribute commits" check that cannot start is refused, not read as "contributed"', async () => {
		const f = emptyLane('ancestor-spawn');
		const base = git(f.root, 'rev-parse', 'HEAD');
		fs.writeFileSync(path.join(f.root, 'other.txt'), 'main moved\n');
		git(f.root, 'add', 'other.txt');
		git(f.root, 'commit', '-m', 'main moved');
		const moved = git(f.root, 'rev-parse', 'HEAD');
		_internals.bunSpawn = ((cmd: string[], opts: never) => {
			if (!argvIs(cmd.slice(1), ['merge-base', '--is-ancestor', base, moved]))
				return realBunSpawn(cmd as never, opts);
			throw new Error('spawn EACCES');
		}) as typeof _internals.bunSpawn;

		const landed = await reconcileLandedMerge(
			f.root,
			provenance(f, base, moved),
			{ laneWorktreePath: f.worktreePath },
		);

		expect(landed.landed).toBe(false);
		const error = landed.landed ? '' : (landed.error ?? '');
		expect(error).toContain(CODE);
		expect(error).toContain('could not determine whether lane branch');
		expect(error).toContain('could not start');
		expect(error).toContain(PROBE_ERROR_HINT);
	});

	test('a deleted lane branch (worktree removed) is landed', async () => {
		const f = emptyLane('tip-absent');
		const base = git(f.root, 'rev-parse', 'HEAD');
		git(f.root, 'worktree', 'remove', f.worktreePath);
		git(f.root, 'branch', '-D', f.branchName);
		const branchRef = `refs/heads/${f.branchName}`;
		let absenceProofs = 0;
		_internals.bunSpawn = ((cmd: string[], opts: never) => {
			const args = cmd.slice(1);
			if (
				argvIs(args, [
					'rev-parse',
					'--verify',
					'--quiet',
					`${branchRef}^{commit}`,
				])
			) {
				return {
					exited: Promise.resolve(128),
					stdout: new Response('').body,
					stderr: new Response('fatal: Needed a single revision').body,
				};
			}
			if (
				argvIs(args, ['show-ref', '--verify', '--quiet', branchRef])
			) {
				absenceProofs += 1;
				return {
					exited: Promise.resolve(1),
					stdout: new Response('').body,
					stderr: new Response('').body,
				};
			}
			return realBunSpawn(cmd as never, opts);
		}) as typeof _internals.bunSpawn;

		const landed = await reconcileLandedMerge(
			f.root,
			provenance(f, base, base),
			{
				laneWorktreePath: f.worktreePath,
			},
		);

		expect(landed).toEqual({ landed: true, method: 'ancestry' });
		expect(absenceProofs).toBeGreaterThan(0);
	});

	test('an existing lane ref that cannot peel to a commit is refused without a lane worktree', async () => {
		const f = emptyLane('tip-non-commit');
		const base = git(f.root, 'rev-parse', 'HEAD');
		git(f.root, 'worktree', 'remove', f.worktreePath);
		const branchRef = `refs/heads/${f.branchName}`;
		let commitPeelProbes = 0;
		let existingRefProofs = 0;
		_internals.bunSpawn = ((cmd: string[], opts: never) => {
			const args = cmd.slice(1);
			if (
				argvIs(args, [
					'rev-parse',
					'--verify',
					'--quiet',
					`${branchRef}^{commit}`,
				])
			) {
				commitPeelProbes += 1;
				return {
					exited: Promise.resolve(128),
					stdout: new Response('').body,
					stderr: new Response('fatal: Needed a single revision').body,
				};
			}
			if (argvIs(args, ['show-ref', '--verify', '--quiet', branchRef])) {
				existingRefProofs += 1;
			}
			return realBunSpawn(cmd as never, opts);
		}) as typeof _internals.bunSpawn;

		const landed = await reconcileLandedMerge(
			f.root,
			provenance(f, base, base),
			{ laneWorktreePath: f.worktreePath },
		);

		expect(commitPeelProbes).toBeGreaterThan(0);
		expect(existingRefProofs).toBeGreaterThan(0);
		expect(landed).toMatchObject({ landed: false });
		expect(JSON.stringify(landed)).toContain('could not read lane branch');
	});

	test('a failed lane branch read is refused with the probe-error hint', async () => {
		const f = emptyLane('tip-error');
		const base = git(f.root, 'rev-parse', 'HEAD');
		failGitWhen((args) =>
			argvIs(args, [
				'rev-parse',
				'--verify',
				'--quiet',
				`refs/heads/${f.branchName}^{commit}`,
			]),
		);

		const landed = await reconcileLandedMerge(
			f.root,
			provenance(f, base, base),
			{
				laneWorktreePath: f.worktreePath,
			},
		);

		const error = landed.landed ? '' : (landed.error ?? '');
		expect(error).toContain(CODE);
		expect(error).toContain(`could not read lane branch "${f.branchName}"`);
		expect(error).toContain(PROBE_ERROR_HINT);
	});

	test('a failed "is the moved tip on the target" check is refused with the probe-error hint', async () => {
		const f = emptyLane('tip-landed-error');
		const base = git(f.root, 'rev-parse', 'HEAD');
		fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), 'later\n');
		git(f.worktreePath, 'commit', '-am', 'later lane commit');
		const tip = git(f.worktreePath, 'rev-parse', 'HEAD');
		failGitWhen((args) =>
			argvIs(args, ['merge-base', '--is-ancestor', tip, 'HEAD']),
		);

		const landed = await reconcileLandedMerge(
			f.root,
			provenance(f, base, base),
			{
				laneWorktreePath: f.worktreePath,
			},
		);

		const error = landed.landed ? '' : (landed.error ?? '');
		expect(error).toContain(CODE);
		expect(error).toContain(
			`could not determine whether moved lane branch "${f.branchName}" (${tip}) is on the target`,
		);
		expect(error).toContain(PROBE_ERROR_HINT);
	});
});

describe('#4217 empty-lane guard of the immutable recovery primitive', () => {
	test('a failed current-HEAD read fails closed before any landing or lane probe', async () => {
		const f = emptyLane('guard-head-error');
		const base = git(f.root, 'rev-parse', 'HEAD');
		// The two overlap snapshots read HEAD first; the guard's read is the
		// third `rev-parse --verify HEAD^0`.
		let headReads = 0;
		let callsAfterFailure = 0;
		_internals.bunSpawn = ((cmd: string[], opts: never) => {
			const args = cmd.slice(1);
			if (headReads >= 3) callsAfterFailure += 1;
			if (argvIs(args, ['rev-parse', '--verify', 'HEAD^0'])) {
				headReads += 1;
				if (headReads === 3) {
					return {
						exited: Promise.resolve(128),
						stdout: new Response('').body,
						stderr: new Response('fatal: forced failure').body,
					};
				}
			}
			return realBunSpawn(cmd as never, opts);
		}) as typeof _internals.bunSpawn;

		const result = await recoverMergeBackFromImmutableCoordinates(
			f.root,
			{
				sourceBaseOid: base,
				sourceHeadOid: base,
				targetHeadOid: base,
				strategy: 'cherry-pick',
			},
			{
				emptyLaneGuard: {
					branchName: f.branchName,
					laneWorktreePath: f.worktreePath,
				},
			},
		);

		expect(headReads).toBe(3);
		expect(result).toEqual({
			error:
				'Unable to verify current primary HEAD before the empty-lane check for overlap preflight',
		});
		// No lane probe, cherry-pick or other git call after the failed read.
		expect(callsAfterFailure).toBe(0);
	});
});
