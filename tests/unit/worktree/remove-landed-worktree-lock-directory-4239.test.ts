import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals as filesystemIdentity } from '../../../src/utils/filesystem-identity';
import { _internals, removeLandedWorktree } from '../../../src/worktree/core';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from './_merge-empty-lane-4217-helpers';

const ORIGINAL = { ..._internals };
const ORIGINAL_NATIVE_REALPATH = filesystemIdentity.realpathSyncNative;
afterEach(() => {
	Object.assign(_internals, ORIGINAL);
	filesystemIdentity.realpathSyncNative = ORIGINAL_NATIVE_REALPATH;
	cleanupLaneFixtures4217();
});

function ignoreLaneState(root: string): void {
	const commonDir = git(root, 'rev-parse', '--git-common-dir');
	fs.appendFileSync(
		path.resolve(root, commonDir, 'info', 'exclude'),
		'\n.swarm/\n',
	);
}

function preservedState(root: string): string {
	const storageRoot = path.join(root, '.swarm', 'landed-lane-state');
	const slots = fs.readdirSync(storageRoot);
	expect(slots).toHaveLength(1);
	return path.join(storageRoot, slots[0], 'state');
}

describe('removeLandedWorktree lane state preservation (#4239)', () => {
	test('uses native filesystem identity when Git and the repository root use different path aliases', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'root-alias-4239',
			trustedBase: true,
		});
		const alias = path.join(lane.root, '.git', 'runner-root-alias');
		fs.mkdirSync(alias);
		const aliasSpelling = fs.realpathSync(alias);
		filesystemIdentity.realpathSyncNative = (candidate) =>
			candidate === aliasSpelling
				? ORIGINAL_NATIVE_REALPATH(lane.root)
				: ORIGINAL_NATIVE_REALPATH(candidate);
		let injected = false;
		_internals.bunSpawn = (...args) => {
			if (
				!injected &&
				args[0].slice(1).join(' ') === 'rev-parse --show-toplevel'
			) {
				injected = true;
				return {
					exited: Promise.resolve(0),
					stdout: new Blob([`${aliasSpelling}\n`]).stream(),
					stderr: new Blob([]).stream(),
					kill: () => undefined,
				} as unknown as ReturnType<typeof _internals.bunSpawn>;
			}
			return ORIGINAL.bunSpawn(...args);
		};
		const expectedTip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		const result = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});
		expect(injected).toBe(true);
		expect(result).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
	});

	test('preserves the whole ignored state tree before removing a landed lane', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'whole-state-4239',
			trustedBase: true,
		});
		ignoreLaneState(lane.root);
		const state = path.join(lane.worktreePath, '.swarm');
		fs.mkdirSync(path.join(state, 'locks'), { recursive: true });
		fs.mkdirSync(path.join(state, 'scopes'), { recursive: true });
		fs.writeFileSync(
			path.join(state, 'plan-ledger.jsonl'),
			'{"task":"retained"}\n',
		);
		fs.writeFileSync(
			path.join(state, 'scopes', 'scope.json'),
			'unknown bytes\n',
		);
		const expectedTip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		const result = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});
		expect(result).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
		const preserved = preservedState(lane.root);
		expect(
			fs.readFileSync(path.join(preserved, 'plan-ledger.jsonl'), 'utf8'),
		).toBe('{"task":"retained"}\n');
		expect(
			fs.readFileSync(path.join(preserved, 'scopes', 'scope.json'), 'utf8'),
		).toBe('unknown bytes\n');
		expect(fs.readdirSync(path.join(preserved, 'locks'))).toEqual([]);
	});

	test('keeps an occupied lock directory in the live lane', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'occupied-lock-4239',
			trustedBase: true,
		});
		ignoreLaneState(lane.root);
		const locks = path.join(lane.worktreePath, '.swarm', 'locks');
		fs.mkdirSync(locks, { recursive: true });
		fs.writeFileSync(path.join(locks, 'lock.json'), 'owner bytes\n');
		const expectedTip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		const result = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});
		expect('error' in result).toBe(true);
		expect(fs.readFileSync(path.join(locks, 'lock.json'), 'utf8')).toBe(
			'owner bytes\n',
		);
		expect(
			fs.existsSync(path.join(lane.root, '.swarm', 'landed-lane-state')),
		).toBe(false);
	});

	test('reconciles the exact preservation slot after cleanup fails once', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'state-retry-4239',
			trustedBase: true,
		});
		ignoreLaneState(lane.root);
		const state = path.join(lane.worktreePath, '.swarm');
		fs.mkdirSync(state);
		fs.writeFileSync(path.join(state, 'plan-ledger.jsonl'), 'retry bytes\n');
		const expectedTip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		const originalRename = _internals.renameLandedWorktreePath;
		let refusedOnce = false;
		_internals.renameLandedWorktreePath = (source, destination) => {
			if (!refusedOnce && source.includes('swarm-landed-stage-')) {
				refusedOnce = true;
				throw new Error('injected cleanup failure');
			}
			originalRename(source, destination);
		};
		const first = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});
		expect('error' in first).toBe(true);
		expect(refusedOnce).toBe(true);
		expect(
			fs.readFileSync(
				path.join(preservedState(lane.root), 'plan-ledger.jsonl'),
				'utf8',
			),
		).toBe('retry bytes\n');
		_internals.renameLandedWorktreePath = originalRename;
		const second = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});
		expect(second).toEqual({ success: true });
		expect(
			fs.readFileSync(
				path.join(preservedState(lane.root), 'plan-ledger.jsonl'),
				'utf8',
			),
		).toBe('retry bytes\n');
	});

	test.each([
		'before inventory',
		'during staging',
	] as const)('refuses to delete an ignored state tree recreated %s', (timing) =>
		checkLateLaneState(timing));

	async function checkLateLaneState(
		timing: 'before inventory' | 'during staging',
	) {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'late-state-4239',
			trustedBase: true,
		});
		ignoreLaneState(lane.root);
		const state = path.join(lane.worktreePath, '.swarm');
		fs.mkdirSync(state);
		fs.writeFileSync(path.join(state, 'plan-ledger.jsonl'), 'original bytes\n');
		const originalRename = _internals.renameLandedWorktreePath;
		let injected = false;
		const writeLateState = (checkout: string) => {
			const lateState = path.join(checkout, '.swarm');
			fs.mkdirSync(lateState);
			fs.writeFileSync(
				path.join(lateState, '.plan-write-marker'),
				'late bytes\n',
			);
			injected = true;
		};
		if (timing === 'before inventory') {
			_internals.preserveLandedSwarmState = (...args) => {
				ORIGINAL.preserveLandedSwarmState(...args);
				writeLateState(lane.worktreePath);
			};
		} else {
			_internals.renameLandedWorktreePath = (source, destination) => {
				if (!injected && source.includes('swarm-landed-stage-')) {
					writeLateState(source);
				}
				originalRename(source, destination);
			};
		}
		const expectedTip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		const result = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});
		expect(injected).toBe(true);
		expect('error' in result).toBe(true);
		expect(
			fs.readFileSync(path.join(state, '.plan-write-marker'), 'utf8'),
		).toBe('late bytes\n');
		expect(
			fs.readFileSync(
				path.join(preservedState(lane.root), 'plan-ledger.jsonl'),
				'utf8',
			),
		).toBe('original bytes\n');
		expect(fs.existsSync(lane.worktreePath)).toBe(true);
	}
});
