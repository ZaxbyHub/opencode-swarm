import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
	BackgroundTaskChangeContext,
	BackgroundWorktreeDescriptor,
} from '../../src/background/pending-delegations';
import { captureWorkspaceSnapshotAsync } from '../../src/background/workspace-snapshot';
import { bunSpawn } from '../../src/utils/bun-compat';
import { resolveGitExecutable } from '../../src/utils/git-executable';
import {
	beginCoderSettlement,
	recordCoderMergeProvenance,
} from '../../src/workflow/coder-settlement';
import { commitWorkflowWalHead } from '../../src/workflow/workflow-wal-file';
import type { CoderSettlementWal } from '../../src/workflow/workflow-wal-schema';
import { canonicalTmpDir } from './tmpdir.js';

export const TASK = '1.1';
export function git(directory: string, args: string[]): string {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdio: ['ignore', 'pipe', 'pipe'],
		encoding: 'utf8',
		timeout: 10_000,
		maxBuffer: 256 * 1024,
		windowsHide: true,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
	return result.stdout.trim();
}

async function prepareGit(directory: string, args: string[]): Promise<void> {
	const proc = bunSpawn([resolveGitExecutable(), '-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore',
		timeout: 10_000,
	});
	try {
		const exit = await proc.exited;
		if (exit !== 0) throw new Error(`Fixture git ${args[0]} exited ${exit}`);
	} finally {
		try {
			proc.kill();
		} catch {
			// The child may have already exited.
		}
	}
}

// Windows Bun can report a synchronous Git timeout immediately after the
// preceding async admission test. Use bounded asynchronous setup per fixture.
export async function fixture(label: string) {
	const root = fs.realpathSync(
		fs.mkdtempSync(path.join(canonicalTmpDir(), `settlement-extra-${label}-`)),
	);
	const repo = path.join(root, 'repo');
	const lane = path.join(
		repo,
		'.swarm-worktrees',
		`session-${label}`,
		'lane-1',
	);
	fs.mkdirSync(repo);
	await prepareGit(repo, ['init', '--initial-branch=main']);
	await prepareGit(repo, ['config', 'user.email', 'test@example.invalid']);
	await prepareGit(repo, ['config', 'user.name', 'Tests']);
	await prepareGit(repo, ['config', 'core.autocrlf', 'false']);
	fs.writeFileSync(path.join(repo, 'source.txt'), 'base\n');
	await prepareGit(repo, ['add', '.']);
	await prepareGit(repo, ['commit', '-m', 'base']);
	const branch = `swarm-lane/session-${label}/lane-1`;
	fs.mkdirSync(path.dirname(lane), { recursive: true });
	await prepareGit(repo, ['worktree', 'add', '-b', branch, lane]);
	const transitionId = `coder:${label}`;
	const context: BackgroundTaskChangeContext = {
		declaredFiles: ['source.txt'],
		baseline: await captureWorkspaceSnapshotAsync(lane),
		workflowGeneration: 0,
	};
	const descriptor: BackgroundWorktreeDescriptor = {
		callID: `call-${label}`,
		parentSessionId: `parent-${label}`,
		taskId: TASK,
		planTaskId: TASK,
		worktreePath: lane,
		branchName: branch,
		worktreeId: 'lane-1',
		worktreeSessionId: `session-${label}`,
		mergeStrategy: 'merge',
		laneIndex: 1,
		worktreeDir: null,
	};
	return { root, repo, lane, branch, transitionId, context, descriptor };
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;
export function begin(f: Fixture): Promise<void> {
	return beginCoderSettlement({
		directory: f.repo,
		taskId: TASK,
		transitionId: f.transitionId,
		actor: 'architect',
		expectedGeneration: 0,
		context: f.context,
		worktree: f.descriptor,
	});
}
export function walPath(f: Fixture): string {
	return path.join(f.repo, '.swarm', 'coder-settlements', `${TASK}.json`);
}
export function readWal(f: Fixture): CoderSettlementWal {
	return JSON.parse(fs.readFileSync(walPath(f), 'utf8')) as CoderSettlementWal;
}
/**
 * #4240: re-seal the authenticated head over the WAL bytes currently on disk.
 * Tests that patch the settlement WAL after `begin()` must call this so the
 * fail-closed reader does not quarantine the patched fixture.
 */
export function sealWal(f: Fixture): void {
	commitWorkflowWalHead(
		'coder-settlement',
		walPath(f),
		TASK,
		fs.readFileSync(walPath(f)),
	);
}
export async function interrupted(f: Fixture): Promise<string> {
	await begin(f);
	fs.writeFileSync(path.join(f.lane, 'source.txt'), 'source change\n');
	git(f.lane, ['add', '.']);
	git(f.lane, ['commit', '-m', 'source']);
	const source = git(f.lane, ['rev-parse', 'HEAD']);
	await recordCoderMergeProvenance({
		directory: f.repo,
		taskId: TASK,
		transitionId: f.transitionId,
		provenance: {
			operationId: f.transitionId,
			sourceHead: source,
			targetHeadBefore: git(f.repo, ['rev-parse', 'HEAD']),
			branchName: f.branch,
			strategy: 'merge',
		},
		observedFiles: ['source.txt'],
	});
	return source;
}
export function removeLane(f: Fixture): void {
	git(f.repo, ['worktree', 'remove', '--force', f.lane]);
	git(f.repo, ['branch', '-D', f.branch]);
}
export function deferred() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
