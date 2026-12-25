/**
 * PR 4254: retained `.swarm-landed-*` cleanup directories are not worktree
 * lanes, so `/swarm reset-session` must not reclaim them.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { handleResetSessionCommand } from '../../../src/commands/reset-session';
import { closeProjectDb } from '../../../src/db/project-db.js';
import { resetSwarmState } from '../../../src/state';
import { writeRecoveryRecord } from '../../../src/turbo/lean/recovery';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

let root = '';
let repo = '';

const git = (...args: string[]) =>
	execFileSync('git', args, { cwd: repo, stdio: 'ignore', timeout: 60_000 });

beforeEach(() => {
	resetSwarmState();
	root = canonicalMkdtemp('reset-landed-');
	repo = path.join(root, 'repo');
	mkdirSync(path.join(repo, '.swarm', 'session'), { recursive: true });
	git('init');
	git('config', 'user.email', 'swarm-test@example.local');
	git('config', 'user.name', 'Swarm Test');
	writeFileSync(path.join(repo, 'README.md'), '# test\n');
	git('add', 'README.md');
	git('commit', '-m', 'init');
});

afterEach(() => {
	resetSwarmState();
	closeProjectDb(repo);
	rmSync(root, { recursive: true, force: true });
});

describe('reset-session and retained landed-cleanup directories', () => {
	test('keeps siblings at session and lane level', async () => {
		const base = path.join(repo, '.swarm-worktrees');
		const kept = [
			path.join(base, 'ses-a', '.swarm-landed-lane', 'file.txt'),
			path.join(base, '.swarm-landed-ses', 'lane', 'file.txt'),
		];
		for (const file of kept) {
			mkdirSync(path.dirname(file), { recursive: true });
			writeFileSync(file, 'retained\n');
		}

		await handleResetSessionCommand(repo, [], 'ses_op');

		for (const file of kept) expect(existsSync(file)).toBe(true);
	}, 120_000);
});

describe('reset-session and recorded Lean recovery lanes', () => {
	test('keeps a lane whose only leftover is an ignored file', async () => {
		writeFileSync(
			path.join(repo, '.gitignore'),
			'.env\n.swarm/\n.swarm-worktrees/\n',
		);
		git('add', '.gitignore');
		git('commit', '-m', 'ignore');
		const lane = path.join(repo, '.swarm-worktrees', 'ses-a', 'lane-1');
		git('worktree', 'add', '-b', 'swarm-lane/ses-a/lane-1', lane);
		writeFileSync(path.join(lane, '.env'), 'secret\n');
		writeRecoveryRecord(repo, {
			laneId: 'lane-1',
			sessionId: 'ses-a',
			branchName: 'swarm-lane/ses-a/lane-1',
			worktreePath: lane,
			status: 'partial',
			reason: 'preserved',
		});

		const output = await handleResetSessionCommand(repo, [], 'ses_op');

		expect(existsSync(path.join(lane, '.env'))).toBe(true);
		expect(output).toContain('lane-1');
	}, 120_000);
});
