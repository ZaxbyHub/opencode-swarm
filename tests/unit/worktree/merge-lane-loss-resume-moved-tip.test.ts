import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from './_merge-empty-lane-4217-helpers';
import {
	reconcileLandedMerge,
	type MergeOperationProvenance,
} from '../../../src/worktree/merge';

afterEach(() => {
	cleanupLaneFixtures4217();
});

function expectActionableRefusal(
	result: Awaited<ReturnType<typeof reconcileLandedMerge>>,
): void {
	if (result.landed) {
		throw new Error('expected reconciliation to refuse the landed source');
	}
	const error = result.error?.trim() ?? '';
	expect(error).not.toBe('');
	expect(error).toMatch(
		/merge|reset|discard|commit|stash|preserv|retry|inspect/i,
	);
}

function makeProvenance(
	operationId: string,
	sourceHead: string,
	targetHeadBefore: string,
	branchName: string,
): MergeOperationProvenance {
	return {
		operationId,
		sourceHead,
		targetHeadBefore,
		branchName,
		strategy: 'merge',
	};
}

describe('reconcileLandedMerge preserves work added after a non-empty lane landing', () => {
	test('refuses a moved lane tip whose later commit is not on the target', async () => {
		const { root, worktreePath, branchName } = createLaneFixture4217('merge', {
			laneCommit: true,
			label: 'resume-moved-tip',
		});
		const targetHeadBefore = git(root, 'rev-parse', 'HEAD');
		const sourceHead = git(worktreePath, 'rev-parse', 'HEAD');
		git(root, 'merge', '--no-edit', sourceHead);
		const primaryHeadAfterLanding = git(root, 'rev-parse', 'HEAD');
		const primaryBytesBefore = fs.readFileSync(
			path.join(root, 'result.txt'),
			'utf8',
		);

		fs.writeFileSync(
			path.join(worktreePath, 'result.txt'),
			'later lane commit\n',
		);
		git(worktreePath, 'add', 'result.txt');
		git(worktreePath, 'commit', '-m', 'lane work after recorded landing');
		const laneTipBefore = git(worktreePath, 'rev-parse', 'HEAD');
		const laneBytesBefore = fs.readFileSync(
			path.join(worktreePath, 'result.txt'),
			'utf8',
		);
		expect(laneTipBefore).not.toBe(sourceHead);

		const result = await reconcileLandedMerge(
			root,
			makeProvenance(
				'operation-resume-moved-tip',
				sourceHead,
				targetHeadBefore,
				branchName,
			),
			{ laneWorktreePath: worktreePath },
		);

		expectActionableRefusal(result);
		expect(git(root, 'rev-parse', 'HEAD')).toBe(primaryHeadAfterLanding);
		expect(fs.readFileSync(path.join(root, 'result.txt'), 'utf8')).toBe(
			primaryBytesBefore,
		);
		expect(git(root, 'rev-parse', 'refs/heads/' + branchName)).toBe(
			laneTipBefore,
		);
		expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(laneTipBefore);
		expect(fs.readFileSync(path.join(worktreePath, 'result.txt'), 'utf8')).toBe(
			laneBytesBefore,
		);
	});

	test('accepts a moved lane tip after that tip is also on the target', async () => {
		const { root, worktreePath, branchName } = createLaneFixture4217('merge', {
			laneCommit: true,
			label: 'resume-moved-tip-landed',
		});
		const targetHeadBefore = git(root, 'rev-parse', 'HEAD');
		const sourceHead = git(worktreePath, 'rev-parse', 'HEAD');
		git(root, 'merge', '--no-edit', sourceHead);

		const laterLaneBytes = 'later lane commit landed\n';
		fs.writeFileSync(path.join(worktreePath, 'later-lane.txt'), laterLaneBytes);
		git(worktreePath, 'add', 'later-lane.txt');
		git(worktreePath, 'commit', '-m', 'later lane commit');
		const laneTip = git(worktreePath, 'rev-parse', 'HEAD');
		git(root, 'merge', '--no-edit', laneTip);

		const result = await reconcileLandedMerge(
			root,
			makeProvenance(
				'operation-resume-moved-tip-landed',
				sourceHead,
				targetHeadBefore,
				branchName,
			),
			{ laneWorktreePath: worktreePath },
		);

		expect(result).toMatchObject({ landed: true, method: 'ancestry' });
		expect(git(root, 'show', 'HEAD:later-lane.txt')).toBe(
			laterLaneBytes.trimEnd(),
		);
	});

	test('refuses staged and unstaged lane edits without changing either copy', async () => {
		const { root, worktreePath, branchName } = createLaneFixture4217('merge', {
			laneCommit: true,
			label: 'resume-dirty-lane',
		});
		const targetHeadBefore = git(root, 'rev-parse', 'HEAD');
		const sourceHead = git(worktreePath, 'rev-parse', 'HEAD');
		git(root, 'merge', '--no-edit', sourceHead);
		const primaryHeadAfterLanding = git(root, 'rev-parse', 'HEAD');
		const primaryBytesBefore = fs.readFileSync(
			path.join(root, 'result.txt'),
			'utf8',
		);

		fs.writeFileSync(
			path.join(worktreePath, 'result.txt'),
			'staged lane edit\n',
		);
		git(worktreePath, 'add', 'result.txt');
		fs.writeFileSync(
			path.join(worktreePath, 'result.txt'),
			'unstaged lane edit\n',
		);
		const laneHeadBefore = git(worktreePath, 'rev-parse', 'HEAD');
		const laneRefBefore = git(root, 'rev-parse', 'refs/heads/' + branchName);
		const laneBytesBefore = fs.readFileSync(
			path.join(worktreePath, 'result.txt'),
			'utf8',
		);
		const laneIndexBlobBefore = git(worktreePath, 'rev-parse', ':result.txt');
		const stagedDiffBefore = git(
			worktreePath,
			'diff',
			'--cached',
			'--',
			'result.txt',
		);
		const unstagedDiffBefore = git(worktreePath, 'diff', '--', 'result.txt');
		expect(stagedDiffBefore).not.toBe('');
		expect(unstagedDiffBefore).not.toBe('');

		const result = await reconcileLandedMerge(
			root,
			makeProvenance(
				'operation-resume-dirty-lane',
				sourceHead,
				targetHeadBefore,
				branchName,
			),
			{ laneWorktreePath: worktreePath },
		);

		expectActionableRefusal(result);
		expect(git(root, 'rev-parse', 'HEAD')).toBe(primaryHeadAfterLanding);
		expect(fs.readFileSync(path.join(root, 'result.txt'), 'utf8')).toBe(
			primaryBytesBefore,
		);
		expect(git(root, 'rev-parse', 'refs/heads/' + branchName)).toBe(
			laneRefBefore,
		);
		expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(laneHeadBefore);
		expect(fs.readFileSync(path.join(worktreePath, 'result.txt'), 'utf8')).toBe(
			laneBytesBefore,
		);
		expect(git(worktreePath, 'rev-parse', ':result.txt')).toBe(
			laneIndexBlobBefore,
		);
		expect(git(worktreePath, 'diff', '--cached', '--', 'result.txt')).toBe(
			stagedDiffBefore,
		);
		expect(git(worktreePath, 'diff', '--', 'result.txt')).toBe(
			unstagedDiffBefore,
		);
	});
});
