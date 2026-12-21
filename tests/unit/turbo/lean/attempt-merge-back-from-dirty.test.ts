import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	_internals,
	attemptMergeBackFromDirty,
} from '../../../../src/turbo/lean/merge-back';
import { _internals as worktreeInternals } from '../../../../src/turbo/lean/worktree';
import type { BunCompatSubprocess } from '../../../../src/utils/bun-compat';
import { SpawnCwdMissingError } from '../../../../src/utils/bun-compat';
import { cleanMergeOverlapSnapshot } from '../../../helpers/merge-overlap-fixture';

const realBunSpawn = _internals.bunSpawn;

function mockProc(
	exitCode: number,
	stdout = '',
	stderr = '',
): BunCompatSubprocess {
	return {
		exited: Promise.resolve(exitCode),
		exitCode,
		stdout: {
			text: () => Promise.resolve(stdout),
		} as unknown as BunCompatSubprocess['stdout'],
		stderr: {
			text: () => Promise.resolve(stderr),
		} as unknown as BunCompatSubprocess['stderr'],
		kill: () => {},
	} as BunCompatSubprocess;
}
describe('attemptMergeBackFromDirty', () => {
	const fakeWorktree = 'C:\\project-root\\.swarm-worktrees\\session-1\\lane-1';
	const fakeBranch = 'swarm-lane/session-1/lane-1';
	const fakePrimary = 'C:\\project-root';

	let savedWorktreeSpawn: typeof worktreeInternals.bunSpawn;
	let savedOverlapSnapshot: typeof _internals.captureMergeOverlapSnapshot;

	beforeEach(() => {
		savedWorktreeSpawn = worktreeInternals.bunSpawn;
		savedOverlapSnapshot = _internals.captureMergeOverlapSnapshot;
		_internals.captureMergeOverlapSnapshot = async () =>
			cleanMergeOverlapSnapshot;
	});

	afterEach(() => {
		// Restore both DI seams
		_internals.bunSpawn = realBunSpawn;
		_internals.captureMergeOverlapSnapshot = savedOverlapSnapshot;
		worktreeInternals.bunSpawn = savedWorktreeSpawn;
	});

	/** Helper: configure worktree + merge git seams for dirty merge-back tests. */
	function setupMocks(opts: {
		/** git add exit code (autoCommitDirty step 1) */
		commitAddExit?: number;
		/** git commit exit code (autoCommitDirty step 2) */
		commitCommitExit?: number;
		/** git commit stderr (for "nothing to commit" detection) */
		commitStderr?: string;
		/** git commit stdout (for "nothing to commit" detection) */
		commitStdout?: string;
		/** git clean exit code (cleanUntrackedFiles) */
		cleanExit?: number;
		/** git clean stderr */
		cleanStderr?: string;
		/** merge exit code */
		mergeExit?: number;
		/** merge stderr */
		mergeStderr?: string;
	}) {
		const {
			commitAddExit = 0,
			commitCommitExit = 0,
			commitStderr = '',
			commitStdout = '',
			cleanExit = 0,
			cleanStderr = '',
			mergeExit = 0,
			mergeStderr = '',
		} = opts;

		// Configure worktree's bunSpawn (for autoCommitDirty and cleanUntrackedFiles)
		// Args-aware (not call-count) so early exits in autoCommitDirty don't
		// shift which mock response cleanUntrackedFiles receives.
		worktreeInternals.bunSpawn = (args: string[]) => {
			if (args.includes('add')) {
				// git add -A (autoCommitDirty step 1)
				return mockProc(commitAddExit, '', commitStderr);
			}
			if (args.includes('commit')) {
				// git commit -m ... (autoCommitDirty step 2)
				return mockProc(commitCommitExit, commitStdout, commitStderr);
			}
			if (args.includes('clean')) {
				// git clean -fd (cleanUntrackedFiles)
				return mockProc(cleanExit, '', cleanStderr);
			}
			return mockProc(0, '', '');
		};

		const laneHead = 'a'.repeat(40);
		const worktreeList = [
			`worktree ${fakePrimary}`,
			`HEAD ${laneHead}`,
			'branch refs/heads/main',
			'',
			`worktree ${fakeWorktree}`,
			`HEAD ${laneHead}`,
			`branch refs/heads/${fakeBranch}`,
			'',
		].join('\n');
		_internals.bunSpawn = (args, options) => {
			if (
				args.includes('rev-parse') &&
				args.includes('--git-dir') &&
				options?.cwd === fakeWorktree
			) {
				const spawnError = new SpawnCwdMissingError(
					fakeWorktree,
					'missing',
					args[0] ?? 'git',
				);
				return {
					...mockProc(1, '', spawnError.message),
					spawnError,
				};
			}
			if (args.includes('worktree') && args.includes('list')) {
				return mockProc(0, worktreeList, '');
			}
			if (args.includes('symbolic-ref')) {
				return mockProc(0, `refs/heads/${fakeBranch}\n`, '');
			}
			if (args.includes('rev-parse')) {
				return mockProc(0, `${laneHead}\n`, '');
			}
			if (args.includes('status')) return mockProc(0, '', '');
			if (args.includes('--abort')) return mockProc(0, '', '');
			if (
				args.includes('merge') ||
				args.includes('rebase') ||
				args.includes('cherry-pick')
			) {
				return mockProc(mergeExit, '', mergeStderr);
			}
			return mockProc(0, '', '');
		};
	}

	test('dirty worktree auto-committed + cleaned + merged → { merged: true, autoCommitted: true, cleaned: true }', async () => {
		setupMocks({
			commitAddExit: 0,
			commitCommitExit: 0,
			cleanExit: 0,
			mergeExit: 0,
		});

		const result = await attemptMergeBackFromDirty(
			fakeWorktree,
			fakeBranch,
			fakePrimary,
			'merge',
			{ commitLanding: true },
		);

		expect(result).toEqual({
			merged: true,
			strategy: 'merge',
			autoCommitted: true,
			cleaned: true,
		});
	});

	test('clean worktree (nothing to commit) + cleaned + merged → { merged: true, autoCommitted: false, cleaned: true }', async () => {
		setupMocks({
			commitAddExit: 0,
			commitCommitExit: 1,
			commitStderr: 'nothing to commit, working tree clean',
			cleanExit: 0,
			mergeExit: 0,
		});

		const result = await attemptMergeBackFromDirty(
			fakeWorktree,
			fakeBranch,
			fakePrimary,
			'merge',
			{ commitLanding: true },
		);

		expect(result).toEqual({
			merged: true,
			strategy: 'merge',
			autoCommitted: false,
			cleaned: true,
		});
	});

	test('auto-commit failure still merges without claiming cleanup', async () => {
		setupMocks({
			commitAddExit: 1,
			commitStderr: 'fatal: git add failed',
			cleanExit: 0,
			mergeExit: 0,
		});

		const result = await attemptMergeBackFromDirty(
			fakeWorktree,
			fakeBranch,
			fakePrimary,
			'merge',
			{ commitLanding: true },
		);

		expect(result).toEqual({
			merged: true,
			strategy: 'merge',
			autoCommitted: false,
			cleaned: false,
		});
	});

	test('clean failure stops merge and preserves the lane', async () => {
		setupMocks({
			commitAddExit: 0,
			commitCommitExit: 0,
			cleanExit: 1,
			cleanStderr: 'fatal: git clean failed',
			mergeExit: 0,
		});

		const result = await attemptMergeBackFromDirty(
			fakeWorktree,
			fakeBranch,
			fakePrimary,
			'merge',
			{ commitLanding: true },
		);

		expect(result).toMatchObject({ failed: true, stage: 'cleanup' });
	});

	test('merge has conflicts → { partial: true, stage: "merge" }', async () => {
		setupMocks({
			mergeExit: 1,
			mergeStderr: 'CONFLICT (content): Merge conflict in src/file.ts',
		});

		const result = await attemptMergeBackFromDirty(
			fakeWorktree,
			fakeBranch,
			fakePrimary,
			'merge',
			{ commitLanding: true },
		);

		expect(result).toMatchObject({
			partial: true,
			stage: 'merge',
			autoCommitted: true,
			cleaned: true,
			message: expect.stringContaining('CONFLICT'),
		});
	});

	test('merge fails (non-conflict error) → { failed: true, stage: "merge" }', async () => {
		setupMocks({
			commitAddExit: 0,
			commitCommitExit: 0,
			cleanExit: 0,
			mergeExit: 128,
			mergeStderr: 'fatal: not a git repository',
		});

		const result = await attemptMergeBackFromDirty(
			fakeWorktree,
			fakeBranch,
			fakePrimary,
			'merge',
			{ commitLanding: true },
		);

		expect(result).toEqual({
			failed: true,
			stage: 'merge',
			message: 'fatal: not a git repository',
		});
	});

	test('auto-commit failure skips cleanup even when clean would fail', async () => {
		setupMocks({
			commitAddExit: 1,
			commitStderr: 'fatal: git add failed',
			cleanExit: 1,
			cleanStderr: 'fatal: git clean failed',
		});

		const result = await attemptMergeBackFromDirty(
			fakeWorktree,
			fakeBranch,
			fakePrimary,
			'merge',
			{ commitLanding: true },
		);

		expect(result).toEqual({
			merged: true,
			strategy: 'merge',
			autoCommitted: false,
			cleaned: false,
		});
	});
});
