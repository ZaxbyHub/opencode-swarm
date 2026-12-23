import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals as atomicWrite } from '../../../src/utils/atomic-write';
import {
	_internals,
	LANDED_CLEANUP_SIBLING_LIMIT,
	removeLandedWorktree,
} from '../../../src/worktree/core';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	type LaneFixture,
} from './_merge-empty-lane-4217-helpers';

const ORIGINAL = { ..._internals };
const ORIGINAL_UNLINK = atomicWrite.unlinkSync;
afterEach(() => {
	Object.assign(_internals, ORIGINAL);
	atomicWrite.unlinkSync = ORIGINAL_UNLINK;
	cleanupLaneFixtures4217();
});

function fixture(label: string): LaneFixture {
	return createLaneFixture4217('merge', {
		laneCommit: false,
		label,
		trustedBase: true,
	});
}

function remover(lane: LaneFixture) {
	const expectedTip = git(lane.worktreePath, 'rev-parse', 'HEAD');
	return () =>
		removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});
}

const busy = () => Object.assign(new Error('busy'), { code: 'EBUSY' });

describe('landed cleanup refusals and retries (#4239)', () => {
	test('unregisters the stage when escrow removal fails, so a retry succeeds', async () => {
		const lane = fixture('escrow');
		const remove = remover(lane);
		const parent = path.dirname(lane.worktreePath);
		_internals.rmdirSync = (directory) => {
			ORIGINAL.rmdirSync(directory);
			if (path.basename(directory).startsWith('.swarm-landed-cleanup-')) {
				const escrow = fs
					.readdirSync(parent)
					.find((name) => name.startsWith('.swarm-landed-files-')) as string;
				fs.appendFileSync(path.join(parent, escrow, 'entry-0'), 'late\n');
			}
		};
		const first = await remove();
		expect('error' in first && first.error).toContain(
			'changed in cleanup escrow',
		);
		expect(git(lane.root, 'worktree', 'list', '--porcelain')).not.toContain(
			'.swarm-landed-stage-',
		);
		_internals.rmdirSync = ORIGINAL.rmdirSync;
		expect(await remove()).toEqual({ success: true });
	});

	test.skipIf(process.platform === 'win32')(
		'detects a same-size rewrite whose mtime was restored',
		async () => {
			const lane = fixture('ctime');
			const file = path.join(lane.worktreePath, 'result.txt');
			const stamp = new Date(1_700_000_000_000);
			fs.utimesSync(file, stamp, stamp);
			const remove = remover(lane);
			let rewritten = false;
			_internals.renameLandedWorktreePath = (source, destination) => {
				if (!rewritten && destination.includes('.swarm-landed-cleanup-')) {
					rewritten = true;
					Bun.sleepSync(30);
					fs.writeFileSync(path.join(source, 'result.txt'), 'BASE\n');
					fs.utimesSync(path.join(source, 'result.txt'), stamp, stamp);
				}
				ORIGINAL.renameLandedWorktreePath(source, destination);
			};
			const result = await remove();
			expect(rewritten).toBe(true);
			expect('error' in result && result.error).toContain(
				'tracked worktree file changed during staged cleanup: result.txt',
			);
			expect(fs.readFileSync(file, 'utf8')).toBe('BASE\n');
		},
	);

	test('retries a transiently locked unlink and rmdir', async () => {
		const lane = fixture('busy');
		const remove = remover(lane);
		let unlinks = 0;
		let rmdirs = 0;
		atomicWrite.unlinkSync = (target) => {
			if (++unlinks === 1) throw busy();
			ORIGINAL_UNLINK(target);
		};
		_internals.rmdirSync = (directory) => {
			if (++rmdirs === 1) throw busy();
			ORIGINAL.rmdirSync(directory);
		};
		expect(await remove()).toEqual({ success: true });
		expect(unlinks).toBeGreaterThan(1);
		expect(rmdirs).toBeGreaterThan(1);
	});

	test('refuses an absent lane whose branch another worktree claims', async () => {
		const lane = fixture('claimed-absent');
		const remove = remover(lane);
		git(lane.root, 'worktree', 'remove', lane.worktreePath);
		const other = path.join(lane.root, '.git', 'other-lane');
		git(lane.root, 'worktree', 'add', other, lane.branchName);
		expect(await remove()).toEqual({
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: branch is claimed by another registered worktree',
		});
		expect(git(lane.root, 'branch', '--list', lane.branchName)).not.toBe('');
	});

	test('keeps a branch claimed after the worktree was removed', async () => {
		const lane = fixture('claimed-late');
		const remove = remover(lane);
		const other = path.join(lane.root, '.git', 'other-lane');
		let removed = false;
		let claimed = false;
		_internals.bunSpawn = (...args) => {
			const command = args[0].slice(1).join(' ');
			if (removed && !claimed && command.startsWith('worktree list')) {
				claimed = true;
				git(lane.root, 'worktree', 'add', other, lane.branchName);
			}
			if (command.startsWith('worktree remove')) removed = true;
			return ORIGINAL.bunSpawn(...args);
		};
		expect(await remove()).toEqual({
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: branch became claimed after worktree removal',
		});
		expect(git(lane.root, 'branch', '--list', lane.branchName)).not.toBe('');
	});

	test('refuses to add another sibling past the retention limit', async () => {
		const lane = fixture('siblings');
		const parent = path.dirname(lane.worktreePath);
		for (let index = 0; index < LANDED_CLEANUP_SIBLING_LIMIT; index++) {
			fs.mkdirSync(path.join(parent, `.swarm-landed-files-${index}`));
		}
		const result = await remover(lane)();
		expect('error' in result && result.error).toContain(
			'retained .swarm-landed-* cleanup directories already exist',
		);
		expect(fs.existsSync(lane.worktreePath)).toBe(true);
		fs.rmdirSync(path.join(parent, '.swarm-landed-files-0'));
		expect(await remover(lane)()).toEqual({ success: true });
	});
});
