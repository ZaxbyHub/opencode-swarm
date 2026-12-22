import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	provisionWorktree,
} from '../../../../src/turbo/lean/worktree';
import type { BunCompatSubprocess } from '../../../../src/utils/bun-compat';
import * as artifactAdmission from '../../../helpers/artifact-admission-stub';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';

const branch = 'swarm-lane/ses_strict/lane-1';
const originalSpawn = _internals.bunSpawn;
const originalStat = _internals.statExistingLane;

function mockProcess(exitCode: number, stdout = ''): BunCompatSubprocess {
	return {
		exited: Promise.resolve(exitCode),
		exitCode,
		stdout: {
			text: () => Promise.resolve(stdout),
		} as unknown as BunCompatSubprocess['stdout'],
		stderr: {
			text: () => Promise.resolve(''),
		} as unknown as BunCompatSubprocess['stderr'],
		kill: () => {},
	} as BunCompatSubprocess;
}

describe('Lean worktree provisioning preserves occupied lanes', () => {
	let scratch: string;
	let directory: string;
	let worktreeDir: string;
	let commands: string[][];

	beforeEach(() => {
		scratch = canonicalMkdtemp('swarm-lean-strict-');
		directory = path.join(scratch, 'repo');
		worktreeDir = path.join(scratch, 'worktrees');
		fs.mkdirSync(directory);
		commands = [];
		artifactAdmission.install(_internals);
	});

	afterEach(() => {
		_internals.bunSpawn = originalSpawn;
		_internals.statExistingLane = originalStat;
		artifactAdmission.restore(_internals);
		fs.rmSync(scratch, { recursive: true, force: true });
	});

	function respondToGit(refExit: number, worktrees = ''): void {
		_internals.bunSpawn = (argv: string[]) => {
			commands.push(argv);
			if (argv.includes('show-ref')) return mockProcess(refExit);
			if (argv.includes('worktree') && argv.includes('list')) {
				return mockProcess(0, worktrees);
			}
			return mockProcess(0);
		};
	}

	function requestedLanePath(): string {
		return path.join(worktreeDir, 'ses_strict', 'lane-1');
	}

	function provision() {
		return provisionWorktree(directory, 'lane-1', 'ses_strict', {
			worktree_dir: worktreeDir,
		});
	}

	function expectReadOnlyQueries(): void {
		const mutations = commands.filter(
			(argv) =>
				(argv.includes('worktree') &&
					argv.some((arg) => ['add', 'prune', 'remove'].includes(arg))) ||
				(argv.includes('branch') &&
					argv.some((arg) => ['-d', '-D'].includes(arg))),
		);
		expect(mutations).toEqual([]);
	}

	test('keeps the diagnostic for an active branch in another worktree', async () => {
		const elsewhere = path.join(scratch, 'elsewhere');
		respondToGit(0, `worktree ${elsewhere}\nbranch refs/heads/${branch}\n`);

		expect(await provision()).toEqual({
			error: `Branch already exists and worktree is active: ${branch} (owned by another session)`,
		});
		expectReadOnlyQueries();
	});

	test.each([
		'leftover branch',
		'prunable checkout',
	])('preserves a %s before reconciling a reusable lane name', async (state) => {
		const registered =
			state === 'prunable checkout'
				? `worktree ${requestedLanePath()}\nbranch refs/heads/${branch}\nprunable gitdir file points to non-existent location\n`
				: '';
		respondToGit(0, registered);

		expect(await provision()).toEqual({
			error: expect.stringContaining(
				`Existing or unverifiable lane ${branch} was preserved`,
			),
		});
		expectReadOnlyQueries();
	});

	test('preserves an existing lane directory when its branch is absent', async () => {
		respondToGit(1);
		const lane = requestedLanePath();
		fs.mkdirSync(lane, { recursive: true });
		const retainedFile = path.join(lane, 'recovery.txt');
		fs.writeFileSync(retainedFile, 'preserve the old lane');

		expect(await provision()).toEqual({
			error: expect.stringContaining(
				`Existing or unverifiable lane ${branch} was preserved`,
			),
		});
		expect(fs.readFileSync(retainedFile, 'utf8')).toBe('preserve the old lane');
		expectReadOnlyQueries();
	});

	test('refuses when the Git branch status is uncertain', async () => {
		respondToGit(128);

		expect(await provision()).toEqual({
			error: expect.stringContaining(
				`Existing or unverifiable lane ${branch} was preserved`,
			),
		});
		expectReadOnlyQueries();
	});

	test('refuses a stat error other than an absent lane', async () => {
		respondToGit(1);
		_internals.statExistingLane = () => {
			throw Object.assign(new Error('lane access denied'), { code: 'EACCES' });
		};

		expect(await provision()).toEqual({
			error: 'Cannot verify the lane path is unused: lane access denied',
		});
		expectReadOnlyQueries();
	});

	test('provisions when both the branch and the lane path are absent', async () => {
		respondToGit(1);

		expect(await provision()).toEqual({
			worktreePath: requestedLanePath(),
			branchName: branch,
		});
		expect(
			commands.find(
				(argv) => argv.includes('worktree') && argv.includes('add'),
			),
		).toContain(requestedLanePath());
	});
});
