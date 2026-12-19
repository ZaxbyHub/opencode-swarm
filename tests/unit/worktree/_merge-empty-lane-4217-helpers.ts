/**
 * Shared git fixture for the issue #4217 frozen acceptance checks (empty
 * cherry-pick lanes). Mirrors createDispatchFixture of
 * tests/unit/worktree/merge-settlement-reconciliation.test.ts: a primary repo
 * on `main` with one base commit and a lane worktree on its own branch under
 * `.swarm/worktrees/session/<strategy>` (or the production base
 * `.swarm-worktrees/session/<strategy>` with `trustedBase`), registered in
 * awaitingMergeByCallID.
 * `laneCommit: false` leaves the lane with zero commits beyond its base.
 *
 * Hermetic: the fixture git runs without the developer's global or system
 * gitconfig and without inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE.
 * The production `runGit` under test still inherits the process env, so the
 * repo-local `commit.gpgsign=false` and empty `core.hooksPath` set here are
 * what keep a developer's signing or hooks out of the code under test.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	awaitingMergeByCallID,
	finishStandardWorktreeDispatch,
	resetStandardWorktreeIsolationState,
	type StandardWorktreeDispatch,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import type {
	MergeOperationProvenance,
	MergeStrategy,
} from '../../../src/worktree/merge';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 1024 * 1024;
/** Fixed queue timestamp: the merge path never compares it with the clock. */
const QUEUED_AT = 1_767_225_600_000;

const tempRoots: string[] = [];

/**
 * Inherited variables that would redirect git away from the fixture repo or
 * inject config the fixture did not write.
 */
const STRIPPED_GIT_ENV = new Set([
	'GIT_DIR',
	'GIT_WORK_TREE',
	'GIT_INDEX_FILE',
	'GIT_COMMON_DIR',
	'GIT_OBJECT_DIRECTORY',
	'GIT_ALTERNATE_OBJECT_DIRECTORIES',
	'GIT_NAMESPACE',
	'GIT_CEILING_DIRECTORIES',
	'GIT_CONFIG_PARAMETERS',
	'GIT_CONFIG_COUNT',
]);
/** `git -c`-style env config pairs: GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n>. */
const STRIPPED_GIT_CONFIG_PAIR = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

/** Exported for the hermeticity pin; `name` is compared upper-cased. */
export function isStrippedGitEnvName(name: string): boolean {
	// Windows env names are case-insensitive: compare upper-cased.
	const upper = name.toUpperCase();
	return STRIPPED_GIT_ENV.has(upper) || STRIPPED_GIT_CONFIG_PAIR.test(upper);
}

function hermeticGitEnv(root: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!isStrippedGitEnvName(key)) env[key] = value;
	}
	// Never created: git treats a missing global config file as empty.
	env.GIT_CONFIG_GLOBAL = path.join(root, '.git', 'absent-global.gitconfig');
	env.GIT_CONFIG_NOSYSTEM = '1';
	return env;
}

function gitIn(root: string, cwd: string, args: string[]): string {
	return execFileSync('git', args, {
		cwd,
		env: hermeticGitEnv(root),
		encoding: 'utf8',
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: GIT_MAX_BUFFER,
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
}

/** Run git hermetically inside a fixture root created by this module. */
export function git(cwd: string, ...args: string[]): string {
	const resolved = path.resolve(cwd);
	const root = tempRoots.find(
		(candidate) =>
			resolved === candidate || resolved.startsWith(candidate + path.sep),
	);
	if (root === undefined) {
		throw new Error(`git() called outside a #4217 fixture root: ${cwd}`);
	}
	return gitIn(root, cwd, args);
}

/** Forward slashes: git config values are read back on every platform. */
export function toGitConfigPath(p: string): string {
	return p.split(path.sep).join('/');
}

/**
 * Repo-local (shared by the lane worktree) pre-commit hook that rejects every
 * commit, so `autoCommitDirty` leaves the lane work STAGED.
 */
export function installRejectingPreCommitHook(f: LaneFixture): void {
	const hooksDir = path.join(f.root, '.git', 'swarm-rejecting-hooks');
	fs.mkdirSync(hooksDir);
	const hook = path.join(hooksDir, 'pre-commit');
	// LF + sh shebang: Git for Windows runs hooks through its bundled sh.
	fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
	// POSIX git silently skips a non-executable hook.
	fs.chmodSync(hook, 0o755);
	git(f.root, 'config', 'core.hooksPath', toGitConfigPath(hooksDir));
}

export interface LaneFixture {
	root: string;
	worktreePath: string;
	branchName: string;
	dispatch: StandardWorktreeDispatch;
}

export function createLaneFixture4217(
	strategy: MergeStrategy,
	options: {
		laneCommit: boolean;
		label: string;
		/**
		 * Place the lane where `provisionWorktree` does
		 * (`<root>/.swarm-worktrees/<session>/<id>`). Only lanes inside that
		 * trusted base get the `removeWorktree` `--force` fallback, so a test
		 * that must observe a real force-removal (data loss) needs it.
		 */
		trustedBase?: boolean;
	},
): LaneFixture {
	const root = canonicalMkdtemp(`swarm-4217-${options.label}-${strategy}-`);
	tempRoots.push(root);
	git(root, 'init', '--initial-branch=main');
	// Inside .git so the primary checkout never sees it as untracked.
	const emptyHooks = path.join(root, '.git', 'swarm-empty-hooks');
	fs.mkdirSync(emptyHooks);
	git(root, 'config', 'commit.gpgsign', 'false');
	git(root, 'config', 'core.hooksPath', toGitConfigPath(emptyHooks));
	git(root, 'config', 'user.email', 'swarm-test@example.invalid');
	git(root, 'config', 'user.name', 'Swarm Test');
	fs.writeFileSync(path.join(root, 'result.txt'), 'base\n');
	git(root, 'add', 'result.txt');
	git(root, 'commit', '-m', 'base');

	const worktreePath = options.trustedBase
		? path.join(root, '.swarm-worktrees', 'session', strategy)
		: path.join(root, '.swarm', 'worktrees', 'session', strategy);
	fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
	const branchName = `swarm/lane/session/${strategy}`;
	git(root, 'worktree', 'add', '-b', branchName, worktreePath);
	if (options.laneCommit) {
		fs.writeFileSync(path.join(worktreePath, 'result.txt'), `${strategy}\n`);
		git(worktreePath, 'add', 'result.txt');
		git(worktreePath, 'commit', '-m', `lane ${strategy} change`);
	}

	const callID = `call-4217-${options.label}-${strategy}`;
	const dispatch: StandardWorktreeDispatch = {
		callID,
		parentSessionID: `parent-${strategy}`,
		taskId: `task-${strategy}`,
		handle: {
			worktreePath,
			branchName,
			purpose: 'lane',
			id: strategy,
			sessionId: 'session',
		},
		mergeStrategy: strategy,
		laneIndex: 0,
	};
	awaitingMergeByCallID.set(callID, {
		callID,
		parentSessionID: dispatch.parentSessionID,
		taskId: dispatch.taskId,
		branch: branchName,
		worktreePath,
		mergeStrategy: strategy,
		queuedAt: QUEUED_AT,
	});
	return { root, worktreePath, branchName, dispatch };
}

/**
 * Run the real merge-back once; capture the provenance it publishes.
 * `commitLanding: false` takes the default #2508 squash-unstaged landing of a
 * 'merge' dispatch.
 */
export async function mergeBack4217(
	fixture: LaneFixture,
	{ commitLanding = true }: { commitLanding?: boolean } = {},
): Promise<{
	result: Awaited<ReturnType<typeof finishStandardWorktreeDispatch>>;
	provenance: MergeOperationProvenance | undefined;
}> {
	let provenance: MergeOperationProvenance | undefined;
	const result = await finishStandardWorktreeDispatch(
		fixture.root,
		fixture.dispatch,
		undefined,
		fixture.dispatch.callID,
		{
			operationId: `op-${fixture.dispatch.callID}`,
			commitLanding,
			onBeforeMerge: async (record) => {
				provenance = record;
			},
			onMerged: async () => {},
		},
	);
	return { result, provenance };
}

export function cleanupLaneFixtures4217(): void {
	resetStandardWorktreeIsolationState();
	for (const root of tempRoots.splice(0)) {
		try {
			if (fs.existsSync(path.join(root, '.git'))) {
				gitIn(root, root, ['worktree', 'prune']);
			}
		} catch {
			// best-effort: the tree removal below is the cleanup of record
		}
		removeTreeWithRetry(root);
	}
}
