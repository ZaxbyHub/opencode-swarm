import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	removeLandedWorktree,
	resolveWorktreeBaseDir,
} from '../../../src/worktree/core';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from './_merge-empty-lane-4217-helpers';

const ORIGINAL = { ..._internals };
const roots: string[] = [];
const laneBranch = 'swarm-lane/test/lane-0';
const laneTip = 'a'.repeat(40);

function tempRoot(): string {
	const root = canonicalMkdtemp('landed-worktree-safe-');
	roots.push(root);
	return root;
}

function stream(text: string): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	return new ReadableStream<Uint8Array>({
		start(controller) {
			if (bytes.byteLength > 0) controller.enqueue(bytes);
			controller.close();
		},
	});
}

function installGitStub(
	projectRoot: string,
	worktreePath: string,
	options: { untracked?: string[]; ignored?: string[] } = {},
): {
	calls: string[][];
	getRegistered: () => boolean;
	getBranchExists: () => boolean;
} {
	let registered = true;
	let registeredWorktreePath = worktreePath;
	let branchExists = true;
	const calls: string[][] = [];
	_internals.withSettlementArtifactLifecycle = (async (_root, operation) =>
		operation()) as typeof _internals.withSettlementArtifactLifecycle;
	_internals.assertSettlementArtifactsRemovable = (async () =>
		undefined) as typeof _internals.assertSettlementArtifactsRemovable;
	_internals.clearLiveLaneOwner = (() =>
		undefined) as typeof _internals.clearLiveLaneOwner;
	_internals.bunSpawn = ((argv: string[], spawnOptions: { cwd?: string }) => {
		const args = argv.slice(1);
		calls.push(args);
		let stdout = '';
		let stderr = '';
		let exitCode = 0;
		if (args[0] === 'check-ref-format') {
			stdout = laneBranch;
		} else if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
			stdout =
				spawnOptions.cwd === projectRoot ? projectRoot : registeredWorktreePath;
		} else if (args[0] === 'worktree' && args[1] === 'list') {
			stdout =
				'worktree ' +
				projectRoot +
				'\nHEAD ' +
				'b'.repeat(40) +
				'\nbranch refs/heads/main\n\n' +
				(registered
					? 'worktree ' +
						registeredWorktreePath +
						'\nHEAD ' +
						laneTip +
						'\nbranch refs/heads/' +
						laneBranch +
						'\n\n'
					: '');
		} else if (args[0] === 'symbolic-ref') {
			stdout = laneBranch;
		} else if (args[0] === 'rev-parse' && args.includes('--verify')) {
			stdout = branchExists ? laneTip : '';
			if (!branchExists) exitCode = 1;
		} else if (args[0] === 'status') {
			stdout = '';
		} else if (args[0] === 'ls-files') {
			const entries = args.includes('--ignored')
				? (options.ignored ?? [])
				: (options.untracked ?? []);
			stdout = entries
				.filter((entry) =>
					fs.existsSync(path.join(registeredWorktreePath, entry)),
				)
				.join('\u0000');
			if (stdout) stdout += '\u0000';
		} else if (args[0] === 'worktree' && args[1] === 'move') {
			const sourcePath = args[2];
			const destinationPath = args[3];
			if (
				!registered ||
				sourcePath !== registeredWorktreePath ||
				!destinationPath ||
				fs.existsSync(destinationPath)
			) {
				exitCode = 1;
				stderr = 'worktree move did not match the registered path';
			} else {
				fs.renameSync(sourcePath, destinationPath);
				registeredWorktreePath = destinationPath;
			}
		} else if (args[0] === 'worktree' && args[1] === 'remove') {
			if (!registered || args[2] !== registeredWorktreePath) {
				exitCode = 1;
				stderr = 'worktree removal did not match the registered path';
			} else {
				registered = false;
				fs.rmSync(registeredWorktreePath, { recursive: true, force: true });
			}
		} else if (args[0] === 'update-ref') {
			if (args[2] !== 'refs/heads/' + laneBranch || args[3] !== laneTip) {
				exitCode = 1;
				stderr = 'compare-and-delete did not match';
			} else {
				branchExists = false;
			}
		} else {
			exitCode = 2;
			stderr = 'unexpected git command: ' + args.join(' ');
		}
		return {
			exited: Promise.resolve(exitCode),
			stdout: stream(stdout),
			stderr: stream(stderr),
			kill: () => undefined,
		} as unknown as ReturnType<typeof _internals.bunSpawn>;
	}) as unknown as typeof _internals.bunSpawn;
	return {
		calls,
		getRegistered: () => registered,
		getBranchExists: () => branchExists,
	};
}

afterEach(() => {
	Object.assign(_internals, ORIGINAL);
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
	cleanupLaneFixtures4217();
});

describe('removeLandedWorktree supplemental safety', () => {
	test('without a landing tip, real Git preserves an unlanded lane commit', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: true,
			label: 'no-landing-tip',
			trustedBase: true,
		});
		const sourceHead = git(lane.worktreePath, 'rev-parse', 'HEAD');
		expect(sourceHead).not.toBe(git(lane.root, 'rev-parse', 'HEAD'));

		const result = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
		});

		expect('error' in result).toBe(true);
		expect(fs.existsSync(lane.worktreePath)).toBe(true);
		expect(git(lane.root, 'rev-parse', lane.branchName)).toBe(sourceHead);
	});

	test('refuses ignored source and leaves the registered lane intact', async () => {
		const projectRoot = path.join(tempRoot(), 'project');
		fs.mkdirSync(projectRoot, { recursive: true });
		const worktreePath = path.join(
			resolveWorktreeBaseDir(projectRoot),
			'lane-0',
		);
		fs.mkdirSync(worktreePath, { recursive: true });
		const sourcePath = path.join(worktreePath, 'src', 'debug.log');
		fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
		fs.writeFileSync(sourcePath, 'export const keepMe = true;\n');
		const git = installGitStub(projectRoot, worktreePath, {
			ignored: ['src/debug.log'],
		});

		const result = await removeLandedWorktree(worktreePath, projectRoot, {
			branchName: laneBranch,
			expectedTip: laneTip,
		});

		expect('error' in result).toBe(true);
		expect(fs.existsSync(sourcePath)).toBe(true);
		expect(git.getRegistered()).toBe(true);
		expect(git.getBranchExists()).toBe(true);
		expect(
			git.calls.some((args) => args[0] === 'worktree' && args[1] === 'remove'),
		).toBe(false);
	});

	test('preserves non-ignored work under a generated directory', async () => {
		const lane = createLaneFixture4217('merge', {
			label: 'non-ignored-build-file',
			trustedBase: true,
		});
		const sourceHead = git(lane.worktreePath, 'rev-parse', 'HEAD');
		const generatedRoot = path.join(lane.worktreePath, 'build');
		fs.mkdirSync(generatedRoot);
		const sourcePath = path.join(generatedRoot, 'helper.ts');
		const source = 'export const laneWork = true;\n';
		fs.writeFileSync(sourcePath, source);

		const result = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip: sourceHead,
		});

		expect(result).toEqual({
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: untracked source or credential must be preserved: build/helper.ts',
		});
		expect(fs.readFileSync(sourcePath, 'utf8')).toBe(source);
		expect(git(lane.root, 'rev-parse', lane.branchName)).toBe(sourceHead);
	});

	test.each([
		'copy',
		'link',
	] as const)('keeps a %s dependency tree intact and settles once it is preserved elsewhere', async (strategy) => {
		const lane = createLaneFixture4217('merge', {
			label: `landed-deps-${strategy}`,
			trustedBase: true,
		});
		const commonDir = git(lane.root, 'rev-parse', '--git-common-dir');
		fs.appendFileSync(
			path.resolve(lane.root, commonDir, 'info', 'exclude'),
			'\nnode_modules\n',
		);
		const hostDependencies = path.join(lane.root, 'node_modules');
		const laneDependencies = path.join(lane.worktreePath, 'node_modules');
		const file = 'dependency.js';
		const contents = 'export const keep = true;\n';
		fs.mkdirSync(hostDependencies);
		fs.writeFileSync(path.join(hostDependencies, file), contents);
		if (strategy === 'copy') {
			fs.cpSync(hostDependencies, laneDependencies, { recursive: true });
		} else {
			fs.symlinkSync(
				hostDependencies,
				laneDependencies,
				process.platform === 'win32' ? 'junction' : 'dir',
			);
		}

		const removal = {
			branchName: lane.branchName,
			expectedTip: git(lane.worktreePath, 'rev-parse', 'HEAD'),
		};
		const result = await removeLandedWorktree(
			lane.worktreePath,
			lane.root,
			removal,
		);
		expect(result).toEqual({
			error: expect.stringContaining(
				'LANDED_WORKTREE_REMOVAL_REFUSED: untracked source or credential must be preserved: node_modules',
			),
		});
		expect(fs.readFileSync(path.join(laneDependencies, file), 'utf8')).toBe(
			contents,
		);
		expect(fs.lstatSync(laneDependencies).isSymbolicLink()).toBe(
			strategy === 'link',
		);

		const preserved = path.join(lane.root, 'preserved-dependencies');
		fs.renameSync(laneDependencies, preserved);
		expect(
			await removeLandedWorktree(lane.worktreePath, lane.root, removal),
		).toEqual({ success: true });
		expect(fs.readFileSync(path.join(preserved, file), 'utf8')).toBe(contents);
		expect(fs.readFileSync(path.join(hostDependencies, file), 'utf8')).toBe(
			contents,
		);
	});

	test('removes a recognized generated file, then non-force removes and compare-deletes the branch', async () => {
		const projectRoot = path.join(tempRoot(), 'project');
		fs.mkdirSync(projectRoot, { recursive: true });
		const worktreePath = path.join(
			resolveWorktreeBaseDir(projectRoot),
			'lane-0',
		);
		const generatedPath = path.join(worktreePath, '.turbo', 'cache.bin');
		fs.mkdirSync(path.dirname(generatedPath), { recursive: true });
		fs.writeFileSync(generatedPath, 'generated output\n');
		fs.writeFileSync(
			path.join(worktreePath, '.git'),
			'gitdir: fake-worktree\n',
		);
		const git = installGitStub(projectRoot, worktreePath, {
			ignored: ['.turbo/cache.bin'],
		});

		const result = await removeLandedWorktree(worktreePath, projectRoot, {
			branchName: laneBranch,
			expectedTip: laneTip,
		});

		expect(result).toEqual({ success: true });
		expect(fs.existsSync(generatedPath)).toBe(false);
		expect(git.getRegistered()).toBe(false);
		expect(git.getBranchExists()).toBe(false);
		expect(
			git.calls.some(
				(args) =>
					args[0] === 'worktree' &&
					args[1] === 'remove' &&
					!args.includes('--force'),
			),
		).toBe(true);
		expect(
			git.calls.some((args) => args[0] === 'update-ref' && args[1] === '-d'),
		).toBe(true);
	});

	test('preserves a late file added under a recognized generated directory', async () => {
		const projectRoot = path.join(tempRoot(), 'project');
		fs.mkdirSync(projectRoot, { recursive: true });
		const worktreePath = path.join(
			resolveWorktreeBaseDir(projectRoot),
			'lane-0',
		);
		const generatedPath = path.join(worktreePath, '.turbo', 'cache.bin');
		const latePath = path.join(worktreePath, '.turbo', 'late.bin');
		fs.mkdirSync(path.dirname(generatedPath), { recursive: true });
		fs.writeFileSync(generatedPath, 'generated output\n');
		fs.writeFileSync(
			path.join(worktreePath, '.git'),
			'gitdir: fake-worktree\n',
		);
		const git = installGitStub(projectRoot, worktreePath, {
			ignored: ['.turbo/cache.bin'],
		});
		let lateFileAdded = false;
		_internals.renameLandedWorktreePath = (sourcePath, destinationPath) => {
			ORIGINAL.renameLandedWorktreePath(sourcePath, destinationPath);
			if (!lateFileAdded) {
				lateFileAdded = true;
				fs.writeFileSync(
					path.join(destinationPath, '.turbo', 'late.bin'),
					'late user write\n',
				);
			}
		};

		const result = await removeLandedWorktree(worktreePath, projectRoot, {
			branchName: laneBranch,
			expectedTip: laneTip,
		});

		expect('error' in result).toBe(true);
		if ('error' in result) {
			expect(result.error).toContain(
				'unrecognized worktree path must be preserved: .turbo/late.bin',
			);
		}
		expect(fs.existsSync(worktreePath)).toBe(true);
		expect(fs.existsSync(generatedPath)).toBe(false);
		expect(fs.readFileSync(latePath, 'utf8')).toBe('late user write\n');
		expect(git.getRegistered()).toBe(true);
		expect(git.getBranchExists()).toBe(true);
		expect(
			git.calls.some((args) => args[0] === 'worktree' && args[1] === 'remove'),
		).toBe(false);
		expect(
			git.calls.some((args) => args[0] === 'update-ref' && args[1] === '-d'),
		).toBe(false);
	});
});
