import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mergeBackModule from '../../../../src/turbo/lean/merge-back';
import * as worktreeModule from '../../../../src/turbo/lean/worktree';
import { SpawnCwdMissingError } from '../../../../src/utils/bun-compat';
import { cleanMergeOverlapSnapshot } from '../../../helpers/merge-overlap-fixture';

let tmpDir: string;
const savedWorktreeInternals = { ...worktreeModule._internals };
const savedMergeBackInternals = { ...mergeBackModule._internals };

function restoreAllSeams() {
	Object.assign(worktreeModule._internals, savedWorktreeInternals);
	Object.assign(mergeBackModule._internals, savedMergeBackInternals);
}

beforeEach(() => {
	tmpDir = fs.realpathSync(
		fs.mkdtempSync(
			path.join(fs.realpathSync(os.tmpdir()), 'integration-wt-cleanup-'),
		),
	);
	mergeBackModule._internals.captureMergeOverlapSnapshot = async () =>
		cleanMergeOverlapSnapshot;
});

afterEach(() => {
	restoreAllSeams();
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('DD-7: git clean -fd in cleanup — untracked files cleaned', () => {
	test('attemptMergeBackFromDirty calls autoCommitDirty then cleanUntrackedFiles then merge', async () => {
		const callOrder: string[] = [];

		// Mock both worktree git helpers and merge-back git calls.
		worktreeModule._internals.bunSpawn = mock((args: string[]) => {
			if (args[1] === 'add' && args[2] === '-A') {
				callOrder.push('autoCommit:git-add');
			} else if (args[1] === 'commit') {
				callOrder.push('autoCommit:git-commit');
			} else if (args[1] === 'clean' && args[2] === '-fd') {
				callOrder.push('cleanUntracked:git-clean');
			}
			return {
				exited: Promise.resolve(0),
				exitCode: 0,
				stdout: { text: () => Promise.resolve('') },
				stderr: { text: () => Promise.resolve('') },
			};
		});
		const worktreePath = path.join(tmpDir, '.swarm-worktrees', 'lane-1');
		const branchName = 'swarm-lane/session-1/lane-1';
		const laneHead = 'a'.repeat(40);
		const worktreeList = [
			`worktree ${tmpDir}`,
			`HEAD ${laneHead}`,
			'branch refs/heads/main',
			'',
			`worktree ${worktreePath}`,
			`HEAD ${laneHead}`,
			`branch refs/heads/${branchName}`,
			'',
		].join('\n');
		mergeBackModule._internals.bunSpawn = mock(
			(
				args: string[],
				options?: Parameters<typeof mergeBackModule._internals.bunSpawn>[1],
			) => {
				if (
					args.includes('rev-parse') &&
					args.includes('--git-dir') &&
					options?.cwd === worktreePath
				) {
					const spawnError = new SpawnCwdMissingError(
						worktreePath,
						'missing',
						args[0] ?? 'git',
					);
					return {
						exited: Promise.resolve(1),
						exitCode: 1,
						stdout: { text: () => Promise.resolve('') },
						stderr: { text: () => Promise.resolve(spawnError.message) },
						spawnError,
					};
				}
				if (args.includes('worktree') && args.includes('list')) {
					return {
						exited: Promise.resolve(0),
						exitCode: 0,
						stdout: { text: () => Promise.resolve(worktreeList) },
						stderr: { text: () => Promise.resolve('') },
					};
				}
				if (args.includes('symbolic-ref')) {
					return {
						exited: Promise.resolve(0),
						exitCode: 0,
						stdout: {
							text: () => Promise.resolve(`refs/heads/${branchName}\n`),
						},
						stderr: { text: () => Promise.resolve('') },
					};
				}
				if (args.includes('rev-parse')) {
					return {
						exited: Promise.resolve(0),
						exitCode: 0,
						stdout: { text: () => Promise.resolve(`${laneHead}\n`) },
						stderr: { text: () => Promise.resolve('') },
					};
				}
				if (args[1] === 'merge') {
					callOrder.push('merge:git-merge');
				}
				return {
					exited: Promise.resolve(0),
					exitCode: 0,
					stdout: { text: () => Promise.resolve('') },
					stderr: { text: () => Promise.resolve('') },
				};
			},
		);

		const result = await mergeBackModule.attemptMergeBackFromDirty(
			worktreePath,
			branchName,
			tmpDir,
			// #2508: lean keeps committed landing — matches runner.ts.
			'merge',
			{ commitLanding: true },
		);

		restoreAllSeams();

		expect('merged' in result && result.merged).toBe(true);
		// Pipeline order: add → commit → clean → merge
		expect(callOrder).toContain('autoCommit:git-add');
		expect(callOrder.indexOf('autoCommit:git-add')).toBeLessThan(
			callOrder.indexOf('autoCommit:git-commit'),
		);
		expect(callOrder.indexOf('autoCommit:git-commit')).toBeLessThan(
			callOrder.indexOf('cleanUntracked:git-clean'),
		);
		expect(callOrder.indexOf('cleanUntracked:git-clean')).toBeLessThan(
			callOrder.indexOf('merge:git-merge'),
		);
	});
});
