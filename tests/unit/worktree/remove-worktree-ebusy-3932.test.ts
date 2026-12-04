/**
 * Issue #3932 F-a: Windows lane-teardown EBUSY recovery (GC-assisted bounded
 * retry in `removeWorktree` and `removeOwnedWorktreeDir`) plus an end-to-end
 * `reclaimDeadLanes` regression proving lane teardown leaves no retained
 * directory after ≥25 `db.query` statements and unfinalized `db.prepare`.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import {
	closeAllProjectDbs,
	getProjectDb,
} from '../../../src/db/project-db.js';
import {
	listDeadLaneReclaims,
	reclaimDeadLanes,
	recordDeadLaneReclaim,
} from '../../../src/hooks/delegation-gate/dead-lane-reclaim.js';
import {
	_internals as coreInternals,
	removeWorktree,
} from '../../../src/worktree/core.js';
import {
	_internals as ownershipInternals,
	removeOwnedWorktreeDir,
} from '../../../src/worktree/ownership.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const coreOriginals = {
	platform: coreInternals.platform,
	sleep: coreInternals.sleep,
	bunSpawn: coreInternals.bunSpawn,
	withSettlementArtifactLifecycle:
		coreInternals.withSettlementArtifactLifecycle,
	assertSettlementArtifactsRemovable:
		coreInternals.assertSettlementArtifactsRemovable,
	clearLiveLaneOwner: coreInternals.clearLiveLaneOwner,
	collectGarbageBestEffort: coreInternals.collectGarbageBestEffort,
	rmSync: coreInternals.rmSync,
};

const ownershipOriginals = {
	platform: ownershipInternals.platform,
	sleep: ownershipInternals.sleep,
	rmSync: ownershipInternals.rmSync,
	collectGarbageBestEffort: ownershipInternals.collectGarbageBestEffort,
};

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
	const err = new Error(message) as NodeJS.ErrnoException;
	err.code = code;
	return err;
}

function makeSpawnResult(exitCode: number, stderr = '') {
	return {
		exited: Promise.resolve(exitCode),
		exitCode,
		stdout: {
			text: () => Promise.resolve(''),
			bytes: () => Promise.resolve(new Uint8Array()),
			getReader: () => new ReadableStream<Uint8Array>().getReader(),
		},
		stderr: {
			text: () => Promise.resolve(stderr),
			bytes: () => Promise.resolve(new Uint8Array()),
			getReader: () => new ReadableStream<Uint8Array>().getReader(),
		},
		kill: () => {},
	};
}

function git(cwd: string, args: string[]): string {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 30_000,
	});
}

describe('worktree teardown — regression: Windows EBUSY GC-assisted retry leaves no retained directory (F-a)', () => {
	let rootDir: string;

	beforeEach(() => {
		rootDir = canonicalMkdtemp('wt-ebusy-3932-');
	});

	afterEach(() => {
		Object.assign(coreInternals, coreOriginals);
		Object.assign(ownershipInternals, ownershipOriginals);
		closeAllProjectDbs();
		if (existsSync(rootDir)) {
			removeTreeWithRetry(rootDir);
		}
	});

	test('removeWorktree triggers GC before retrying Windows EBUSY from git worktree remove', async () => {
		// Previous code slept between Windows EBUSY retries without triggering
		// GC, so evicted SQLite Statement wrappers kept swarm.db locked across
		// retries.
		const lanePath = path.join(rootDir, '.swarm-worktrees', 'ses-1', 'lane-1');
		coreInternals.platform = 'win32';
		coreInternals.sleep = async () => {};
		coreInternals.withSettlementArtifactLifecycle = async (_root, fn) => fn();
		coreInternals.assertSettlementArtifactsRemovable = async () => {};
		coreInternals.clearLiveLaneOwner = () => {};

		let gcCalls = 0;
		coreInternals.collectGarbageBestEffort = () => {
			gcCalls += 1;
		};

		let spawnAttempts = 0;
		coreInternals.bunSpawn = (() => {
			spawnAttempts += 1;
			if (gcCalls === 0) {
				return makeSpawnResult(
					128,
					"fatal: failed to delete 'swarm.db': EBUSY",
				);
			}
			return makeSpawnResult(0);
		}) as unknown as typeof coreInternals.bunSpawn;

		const result = await removeWorktree(lanePath, rootDir);

		expect(result).toEqual({ success: true });
		expect(gcCalls).toBe(1);
		expect(spawnAttempts).toBe(2);
	});

	test('removeWorktree residual directory cleanup retries Windows EBUSY with GC and removes directory', async () => {
		// Previous code called fs.rmSync once with no GC or retry when git
		// unregistered the worktree but left a residual directory holding
		// swarm.db on Windows.
		const lanePath = path.join(rootDir, '.swarm-worktrees', 'ses-1', 'lane-2');
		mkdirSync(path.join(lanePath, '.swarm'), { recursive: true });
		writeFileSync(path.join(lanePath, '.swarm', 'swarm.db'), 'lock-sim');

		coreInternals.platform = 'win32';
		coreInternals.sleep = async () => {};
		coreInternals.withSettlementArtifactLifecycle = async (_root, fn) => fn();
		coreInternals.assertSettlementArtifactsRemovable = async () => {};
		coreInternals.clearLiveLaneOwner = () => {};
		coreInternals.bunSpawn = (() =>
			makeSpawnResult(0)) as unknown as typeof coreInternals.bunSpawn;

		let gcCalls = 0;
		let rmAttempts = 0;
		coreInternals.collectGarbageBestEffort = () => {
			gcCalls += 1;
		};
		coreInternals.rmSync = ((target, options) => {
			rmAttempts += 1;
			if (gcCalls === 0) {
				throw makeErrno('EBUSY', 'EBUSY: resource busy or locked');
			}
			coreOriginals.rmSync(target, options);
		}) as typeof coreOriginals.rmSync;

		const result = await removeWorktree(lanePath, rootDir);

		expect(result).toEqual({ success: true });
		expect(gcCalls).toBe(1);
		expect(rmAttempts).toBe(2);
		expect(existsSync(lanePath)).toBe(false);
	});

	test('removeOwnedWorktreeDir retries Windows EBUSY with GC for .git-less remnant', async () => {
		// Previous code ran a single unretried rmSync on .git-less remnants
		// inside the project worktree base, returning skipped on Windows EBUSY.
		const remnantPath = path.join(
			rootDir,
			'.swarm-worktrees',
			'ses-1',
			'remnant',
		);
		mkdirSync(path.join(remnantPath, '.swarm'), { recursive: true });
		writeFileSync(path.join(remnantPath, '.swarm', 'swarm.db'), 'lock-sim');

		let gcCalls = 0;
		let rmAttempts = 0;
		ownershipInternals.platform = 'win32';
		ownershipInternals.sleep = async () => {};
		ownershipInternals.collectGarbageBestEffort = () => {
			gcCalls += 1;
		};
		ownershipInternals.rmSync = ((target, options) => {
			rmAttempts += 1;
			if (gcCalls === 0) {
				throw makeErrno('EBUSY', 'EBUSY: resource busy or locked');
			}
			ownershipOriginals.rmSync(target, options);
		}) as typeof ownershipOriginals.rmSync;

		const outcome = await removeOwnedWorktreeDir(remnantPath, rootDir);

		expect(outcome).toEqual({ status: 'removed' });
		expect(gcCalls).toBe(1);
		expect(rmAttempts).toBe(2);
		expect(existsSync(remnantPath)).toBe(false);
	});

	test('real lane teardown via reclaimDeadLanes leaves no retained directory after >=25 queries and db.prepare', async () => {
		const repoDir = path.join(rootDir, 'repo');
		mkdirSync(repoDir, { recursive: true });
		git(repoDir, ['init']);
		git(repoDir, ['config', 'user.email', 'swarm-test@example.local']);
		git(repoDir, ['config', 'user.name', 'Swarm Test']);
		writeFileSync(path.join(repoDir, 'README.md'), '# test\n');
		writeFileSync(
			path.join(repoDir, '.gitignore'),
			'.swarm/\n.swarm-worktrees/\n',
		);
		git(repoDir, ['add', '.']);
		git(repoDir, ['commit', '-m', 'init']);

		const lanePath = path.join(
			repoDir,
			'.swarm-worktrees',
			'ses-dead',
			'task-1',
		);
		mkdirSync(path.dirname(lanePath), { recursive: true });
		git(repoDir, [
			'worktree',
			'add',
			'-b',
			'swarm/lane/ses-dead/task-1',
			lanePath,
		]);

		const laneDb = getProjectDb(lanePath);
		for (let i = 0; i < 25; i += 1) {
			expect(laneDb.query<{ v: number }, []>(`SELECT ${i} AS v`).get()?.v).toBe(
				i,
			);
		}
		(() => {
			const prepared = laneDb.prepare<{ v: number }, []>('SELECT 42 AS v');
			expect(prepared.get()?.v).toBe(42);
		})();

		recordDeadLaneReclaim(repoDir, {
			lanePath,
			branchName: 'swarm/lane/ses-dead/task-1',
			parentSessionId: 'ses-dead',
			taskId: 'task-1',
			reason: 'EBUSY: simulated prior strand',
		});

		const reclaimResult = await reclaimDeadLanes(repoDir);

		expect(reclaimResult.reclaimed).toEqual([lanePath]);
		expect(reclaimResult.retained).toEqual([]);
		expect(listDeadLaneReclaims(repoDir)).toEqual([]);
		expect(existsSync(lanePath)).toBe(false);
	}, 60_000);
});
