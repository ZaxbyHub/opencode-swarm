/**
 * #4217 follow-up (PR #4235 round 2, HIGH): the recovery-claim arm of
 * `finishStandardWorktreeDispatch` lands a claimed lane from its immutable
 * coordinates. When the lane contributed no commits (sourceBase ===
 * sourceHead), every strategy is a no-op that reports merged, and the success
 * cleanup force-removes the claimed lane worktree with whatever the recovery
 * child left there. The claim arm must refuse with EMPTY_LANE_UNMERGED_WORK,
 * preserve the lane and release (not finalize) the claim.
 *
 * Real git, real `recoverMergeBackFromImmutableCoordinates`, real
 * `removeWorktree` / `postMergeCleanup`; only the durable claim-authority
 * store calls are counted stubs (as in
 * worktree-isolation-recovery-claim-landing.test.ts). The lane sits in the
 * trusted `.swarm-worktrees` base, so a wrong "merged" answer reaches the real
 * `--force` removal.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals as _wti,
	finishStandardWorktreeDispatch,
	resetStandardWorktreeIsolationState,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import type { MergeStrategy } from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	type LaneFixture,
} from '../worktree/_merge-empty-lane-4217-helpers';

const CLAIM_TEST_TIMEOUT_MS = 30_000;
type ClaimStrategy = Exclude<MergeStrategy, 'squash-unstaged'>;

interface ClaimRun {
	result: { outcome: string; stage?: string; message?: string };
	finalize: number;
	release: number;
}

afterEach(() => {
	cleanupLaneFixtures4217();
	resetSwarmState();
});

/** An empty lane (no commits beyond base), claimed by a same-task redispatch. */
function claimedEmptyLane(strategy: ClaimStrategy, label: string): LaneFixture {
	resetSwarmState();
	resetStandardWorktreeIsolationState();
	const f = createLaneFixture4217(strategy, {
		laneCommit: false,
		label: `claim-${label}`,
		trustedBase: true,
	});
	ensureAgentSession(f.dispatch.parentSessionID);
	const base = git(f.root, 'rev-parse', 'HEAD');
	(f.dispatch as unknown as Record<string, unknown>).recoveryClaim = {
		authorityDigest: `digest-${f.dispatch.callID}`,
		claimRevision: 1,
		rawToken: `tok-${f.dispatch.callID}`,
		coordinates: {
			sourceBaseOid: base,
			sourceHeadOid: base,
			targetHeadOid: base,
			strategy,
		},
	};
	return f;
}

/** Drive the real claim arm; the authority store calls are counted stubs. */
async function settleClaim(f: LaneFixture): Promise<ClaimRun> {
	const originals = {
		renew: _wti.renewWorktreeRecoveryClaim,
		release: _wti.releaseWorktreeRecoveryClaim,
		finalize: _wti.finalizeWorktreeRecoveryAuthority,
		attemptDirty: _wti.attemptMergeBackFromDirty,
		epic: _wti.epicCommitLandingFor,
	};
	const authority = {
		schemaVersion: 2,
		authorityDigest: `digest-${f.dispatch.callID}`,
	};
	const counts = { finalize: 0, release: 0 };
	_wti.renewWorktreeRecoveryClaim = (() => ({ ok: true, authority })) as never;
	_wti.releaseWorktreeRecoveryClaim = (() => {
		counts.release += 1;
		return { ok: true, authority };
	}) as never;
	_wti.finalizeWorktreeRecoveryAuthority = (() => {
		counts.finalize += 1;
		return { ok: true, authority: { ...authority, status: 'finalized' } };
	}) as never;
	_wti.attemptMergeBackFromDirty = (async () => {
		throw new Error('claim path must not call attemptMergeBackFromDirty');
	}) as never;
	_wti.epicCommitLandingFor = (() => undefined) as never;
	try {
		const result = (await finishStandardWorktreeDispatch(
			f.root,
			f.dispatch,
			undefined,
			f.dispatch.callID,
			// merge: a committed landing (`git merge` of an up-to-date head is a
			// no-op). rebase / cherry-pick ignore the landing shape.
			{ commitLanding: true },
		)) as ClaimRun['result'];
		return { result, ...counts };
	} finally {
		Object.assign(_wti, {
			renewWorktreeRecoveryClaim: originals.renew,
			releaseWorktreeRecoveryClaim: originals.release,
			finalizeWorktreeRecoveryAuthority: originals.finalize,
			attemptMergeBackFromDirty: originals.attemptDirty,
			epicCommitLandingFor: originals.epic,
		});
	}
}

/** Data-loss assertions first, so a regression reports the lost lane. */
function expectRefusedAndPreserved(
	f: LaneFixture,
	run: ClaimRun,
	detail: string,
	hint: string,
): void {
	expect(fs.existsSync(f.worktreePath)).toBe(true);
	expect(run.finalize).toBe(0);
	expect(run.release).toBe(1);
	expect(run.result.outcome).toBe('failed');
	expect(run.result.stage).toBe('recovery');
	expect(run.result.message).toContain('EMPTY_LANE_UNMERGED_WORK');
	expect(run.result.message).toContain(detail);
	expect(run.result.message).toContain(hint);
	// The failure advisory ends the hint sentence once ("retry.", not "retry..").
	const advisories = ensureAgentSession(
		f.dispatch.parentSessionID,
	).pendingAdvisoryMessages;
	const advisory = advisories?.find((m) =>
		m.includes('STANDARD_WORKTREE_MERGE_FAILED'),
	);
	expect(advisory).toContain('EMPTY_LANE_UNMERGED_WORK');
	expect(advisory?.endsWith('then retry.')).toBe(true);
}

describe('#4217 recovery claim of an empty lane', () => {
	for (const strategy of ['cherry-pick', 'rebase', 'merge'] as const) {
		it(
			`${strategy}: staged work left in the claimed lane is refused and preserved, not force-removed`,
			async () => {
				const f = claimedEmptyLane(strategy, 'staged');
				fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), 'child\n');
				git(f.worktreePath, 'add', 'result.txt');

				const run = await settleClaim(f);

				expectRefusedAndPreserved(
					f,
					run,
					'holds uncommitted tracked or staged changes',
					'Discard those changes, or commit them and merge lane branch',
				);
				expect(git(f.worktreePath, 'diff', '--cached', '--name-only')).toBe(
					'result.txt',
				);
				expect(
					fs.readFileSync(path.join(f.worktreePath, 'result.txt'), 'utf8'),
				).toBe('child\n');
			},
			CLAIM_TEST_TIMEOUT_MS,
		);
	}

	it(
		'cherry-pick: a commit on a detached lane HEAD is refused and preserved',
		async () => {
			const f = claimedEmptyLane('cherry-pick', 'detached');
			git(f.worktreePath, 'checkout', '--detach');
			fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), 'detached\n');
			git(f.worktreePath, 'commit', '-am', 'detached work');
			const detachedHead = git(f.worktreePath, 'rev-parse', 'HEAD');

			const run = await settleClaim(f);

			expectRefusedAndPreserved(
				f,
				run,
				'is not on lane branch',
				`Check out lane branch "${f.branchName}"`,
			);
			expect(git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(detachedHead);
		},
		CLAIM_TEST_TIMEOUT_MS,
	);

	it(
		'cherry-pick: a lane branch the recovery child advanced is refused (the coordinates do not carry its commits)',
		async () => {
			const f = claimedEmptyLane('cherry-pick', 'advanced');
			fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), 'child\n');
			git(f.worktreePath, 'commit', '-am', 'recovery child work');
			const childHead = git(f.worktreePath, 'rev-parse', 'HEAD');

			const run = await settleClaim(f);

			expectRefusedAndPreserved(
				f,
				run,
				'moved from the recorded source',
				`Merge lane branch "${f.branchName}" into the target`,
			);
			expect(git(f.root, 'rev-parse', `refs/heads/${f.branchName}`)).toBe(
				childHead,
			);
		},
		CLAIM_TEST_TIMEOUT_MS,
	);

	it(
		'cherry-pick: a clean empty claimed lane still settles merged and is removed',
		async () => {
			const f = claimedEmptyLane('cherry-pick', 'clean');

			const run = await settleClaim(f);

			expect(run.result.outcome).toBe('merged');
			expect(run.finalize).toBe(1);
			expect(run.release).toBe(0);
			expect(fs.existsSync(f.worktreePath)).toBe(false);
		},
		CLAIM_TEST_TIMEOUT_MS,
	);
});
