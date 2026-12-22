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
