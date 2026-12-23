/** Issue #4239: landed-cleanup stage and escrow siblings are never reclaimed. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	runInitOrphanRecovery,
} from '../../../src/hooks/init-orphan-recovery';
import { resetSwarmState } from '../../../src/state';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const ORIGINAL = { ..._internals };
let root: string;

beforeEach(() => {
	resetSwarmState();
	root = canonicalMkdtemp('iorec-4239-');
	// Lock seams only: no cross-process lock, no-op release.
	_internals.isLocked = () => null;
	_internals.listActiveLocks = () => [];
	_internals.tryAcquireLock = async () => ({
		acquired: true as const,
		lock: {
			filePath: '.swarm/locks/init-orphan-recovery.lock',
			agent: 'init-orphan-recovery',
			taskId: 'init',
			timestamp: '2026-01-01T00:00:00.000Z',
			expiresAt: 0,
			_release: async () => {},
		},
	});
});

afterEach(() => {
	Object.assign(_internals, ORIGINAL);
	resetSwarmState();
	fs.rmSync(root, { recursive: true, force: true });
});

describe('init orphan recovery and landed-cleanup siblings (#4239)', () => {
	test('reclaims an ordinary remnant but keeps .swarm-landed-* siblings', async () => {
		execFileSync('git', ['init'], {
			cwd: root,
			stdio: 'ignore',
			timeout: 30_000,
		});
		const session = path.join(root, '.swarm-worktrees', 'ses_gone');
		const remnant = path.join(session, 'lane-1');
		const siblings = ['files', 'stage', 'cleanup'].map((kind) =>
			path.join(session, `.swarm-landed-${kind}-abc`),
		);
		siblings.push(
			path.join(root, '.swarm-worktrees', '.swarm-landed-files-top', 'x'),
		);
		for (const directory of [remnant, ...siblings]) {
			fs.mkdirSync(directory, { recursive: true });
			fs.writeFileSync(path.join(directory, 'entry-0'), 'preserved\n');
		}

		const result = await runInitOrphanRecovery(root);

		expect(result.removedWorktrees).toEqual([remnant]);
		for (const sibling of siblings) {
			expect(fs.readFileSync(path.join(sibling, 'entry-0'), 'utf8')).toBe(
				'preserved\n',
			);
		}
	});
});
