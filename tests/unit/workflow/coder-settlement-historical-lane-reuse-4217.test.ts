/**
 * #4217 follow-up (PR #4235 final critic): a historical self-healed ABORTED
 * settlement whose lane added no commits, while a directory has reappeared at
 * its lane path (a later dispatch of the same task) with live tracked changes.
 *
 * The recorded source is already on the target, so reporting
 * RECOVERABLE_ORPHAN_COMMIT ("apply it explicitly") would be untrue. The
 * outcome must say the source has nothing to apply, keep the backup ref, and
 * leave the WAL and the reused lane untouched. Once the lane is clean, a later
 * pass releases the backup ref.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	clearDeferredWarnings,
	getDeferredWarnings,
} from '../../../src/services/warning-buffer';
import {
	_internals,
	recordCoderMergeProvenance,
	recoverCoderSettlement,
} from '../../../src/workflow/coder-settlement';
import {
	begin,
	type Fixture,
	fixture,
	git,
	readWal,
	removeLane,
	sealWal,
	TASK,
	walPath,
} from '../../helpers/coder-settlement-3409';

const roots: string[] = [];
beforeEach(() => {
	clearDeferredWarnings();
	_internals.historicalOrphanAdvisoryAt.clear();
});
afterEach(() => {
	_internals.liveDispatches.clear();
	_internals.historicalOrphanAdvisoryAt.clear();
	clearDeferredWarnings();
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
});

function advisoriesWith(code: string): string[] {
	return getDeferredWarnings().filter((warning) => warning.includes(code));
}

function backupRefs(f: Fixture): string {
	return git(f.repo, [
		'for-each-ref',
		'--format=%(refname) %(objectname)',
		'refs/swarm/coder-settlements/',
	]);
}

/** A pre-upgrade self-healed ABORTED settlement of an EMPTY lane. */
async function historicalEmptyLaneAbort(f: Fixture): Promise<string> {
	await begin(f);
	const base = git(f.repo, ['rev-parse', 'HEAD']);
	await recordCoderMergeProvenance({
		directory: f.repo,
		taskId: TASK,
		transitionId: f.transitionId,
		provenance: {
			operationId: f.transitionId,
			sourceHead: base,
			targetHeadBefore: base,
			branchName: f.branch,
			strategy: 'merge',
		},
		observedFiles: [],
	});
	removeLane(f);
	fs.writeFileSync(
		walPath(f),
		JSON.stringify({
			...readWal(f),
			state: 'ABORTED',
			abortReason:
				'CODER_SETTLEMENT_SELF_HEALED_MISSING_WORKTREE: legacy false absence',
			// The self-heal marks its cleanup complete; an incomplete one is
			// retried by recovery before this check and is a different path.
			cleanupComplete: true,
		}),
	);
	sealWal(f);
	return base;
}

describe('#4217 historical self-healed settlement whose lane path is reused', () => {
	test('a reused, dirty lane path is reported truthfully: nothing to apply, backup kept, lane untouched', async () => {
		const f = await fixture('historical-lane-reuse');
		roots.push(f.root);
		const base = await historicalEmptyLaneAbort(f);
		const abortedWal = fs.readFileSync(walPath(f), 'utf8');
		// A later dispatch re-provisions the same lane path and branch.
		git(f.repo, ['worktree', 'add', '-b', f.branch, f.lane]);
		fs.writeFileSync(path.join(f.lane, 'source.txt'), 'later work\n');

		await expect(recoverCoderSettlement(f.repo, TASK)).resolves.toBeNull();

		expect(advisoriesWith('RECOVERABLE_ORPHAN_COMMIT')).toEqual([]);
		const inUse = advisoriesWith('HISTORICAL_SETTLEMENT_LANE_PATH_IN_USE');
		expect(inUse).toHaveLength(1);
		expect(inUse[0]).toContain(`source ${base} is already on the target`);
		expect(inUse[0]).toContain('nothing to apply');
		expect(inUse[0]).toContain(f.lane);
		expect(inUse[0]).toContain('The settlement remains ABORTED');
		// The underlying refusal is carried so the operator sees which check fired.
		expect(inUse[0]).toContain('EMPTY_LANE_UNMERGED_WORK');
		expect(backupRefs(f)).toBe(`refs/swarm/coder-settlements/${base} ${base}`);
		expect(fs.readFileSync(walPath(f), 'utf8')).toBe(abortedWal);
		expect(fs.readFileSync(path.join(f.lane, 'source.txt'), 'utf8')).toBe(
			'later work\n',
		);

		// Once the reused lane is clean, the next pass releases the backup ref.
		git(f.lane, ['checkout', '--', 'source.txt']);
		await expect(recoverCoderSettlement(f.repo, TASK)).resolves.toBeNull();
		expect(backupRefs(f)).toBe('');
		expect(advisoriesWith('RECOVERABLE_ORPHAN_COMMIT')).toEqual([]);
		expect(fs.existsSync(f.lane)).toBe(true);
	});
});
