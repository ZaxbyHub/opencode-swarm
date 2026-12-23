import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	provisionWorktree,
	removeLandedWorktree,
} from '../../../src/worktree/core';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	type LaneFixture,
} from './_merge-empty-lane-4217-helpers';

afterEach(cleanupLaneFixtures4217);

function write(root: string, relative: string, body = 'x\n'): string {
	const file = path.join(root, relative);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, body);
	return file;
}

function fixture(label: string, ignores: string[]): LaneFixture {
	const lane = createLaneFixture4217('merge', {
		laneCommit: false,
		label,
		trustedBase: true,
	});
	fs.appendFileSync(
		path.join(lane.root, '.git', 'info', 'exclude'),
		`\n.swarm/\n.swarm-worktrees/\n${ignores.join('\n')}\n`,
	);
	return lane;
}

const remove = (lane: LaneFixture) =>
	removeLandedWorktree(lane.worktreePath, lane.root, {
		branchName: lane.branchName,
		expectedTip: git(lane.worktreePath, 'rev-parse', 'HEAD'),
	});

/** A real lane provisioned with a deps_strategy, plus its host dependencies. */
async function provisioned(
	label: string,
	depsStrategy: 'copy' | 'link',
	ignore: string,
): Promise<{ host: string; lane: LaneFixture }> {
	const base = fixture(label, [ignore]);
	const host = write(base.root, 'node_modules/js-tokens/index.js', 'host\n');
	write(base.root, 'node_modules/postcss/lib/tokenize.js');
	write(base.root, 'node_modules/certifi/cacert.pem');
	const handle = await provisionWorktree(base.root, 'lane-1', 'ses_4239abc', {
		purpose: 'lane',
		depsStrategy,
	});
	if ('error' in handle) throw new Error(handle.error);
	return {
		host,
		lane: {
			...base,
			worktreePath: handle.worktreePath,
			branchName: handle.branchName,
		},
	};
}

describe('landed cleanup inventory (#4239)', () => {
	test('refuses a non-ignored file under a generated root and keeps .swarm', async () => {
		const lane = fixture('nonignored', []);
		const source = write(lane.worktreePath, 'build/helper.ts', 'keep\n');
		const state = write(lane.worktreePath, '.swarm/plan-ledger.jsonl');
		const result = await remove(lane);
		expect(result).toEqual({
			error:
				'LANDED_WORKTREE_REMOVAL_REFUSED: untracked source or credential must be preserved: build/helper.ts',
		});
		expect(fs.readFileSync(source, 'utf8')).toBe('keep\n');
		expect(fs.existsSync(state)).toBe(true);
	});

	test('removes ignored generated roots', async () => {
		const lane = fixture('ignored-roots', ['build/', 'dist/']);
		write(lane.worktreePath, 'build/out/a.js');
		write(lane.worktreePath, 'dist/b.js');
		expect(await remove(lane)).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
	});

	test('removes a deps_strategy copy lane', async () => {
		const { host, lane } = await provisioned('copy', 'copy', 'node_modules/');
		expect(await remove(lane)).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
		expect(fs.readFileSync(host, 'utf8')).toBe('host\n');
	});

	// `node_modules/` does not match a symlink; `node_modules` does.
	test.each([
		'node_modules/',
		'node_modules',
	])('unlinks a deps_strategy link lane without following it (ignore %s)', async (pattern) => {
		const { host, lane } = await provisioned('link', 'link', pattern);
		const laneDeps = path.join(lane.worktreePath, 'node_modules');
		expect(fs.lstatSync(laneDeps).isSymbolicLink()).toBe(true);
		expect(await remove(lane)).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
		expect(fs.readFileSync(host, 'utf8')).toBe('host\n');
	});

	test('refuses a non-ignored node_modules link to anywhere else', async () => {
		const lane = fixture('foreign-link', []);
		const foreign = path.join(lane.root, '.swarm', 'foreign');
		const kept = write(foreign, 'keep.txt');
		fs.symlinkSync(
			foreign,
			path.join(lane.worktreePath, 'node_modules'),
			'junction',
		);
		const result = await remove(lane);
		expect('error' in result && result.error).toContain(
			'must be preserved: node_modules',
		);
		expect(fs.existsSync(kept)).toBe(true);
	});

	test('dependency trees do not count against the 5000 path cap', async () => {
		const lane = fixture('large', ['node_modules/']);
		for (let index = 0; index < 5100; index++) {
			write(lane.worktreePath, `node_modules/p${index % 20}/f${index}.js`);
		}
		expect(await remove(lane)).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
	}, 60_000);

	test('removes lane-side installs and caches, unlinking inner links', async () => {
		const trees = [
			'__pycache__',
			'.venv',
			'venv',
			'target',
			'.next',
			'.pytest_cache',
			'.mypy_cache',
			'.ruff_cache',
			'.gradle',
			'node_modules',
		];
		const lane = fixture(
			'install',
			trees.map((name) => `${name}/`),
		);
		for (const name of trees) write(lane.worktreePath, `${name}/a/file.bin`);
		write(lane.worktreePath, 'pkg/sub/__pycache__/m.pyc');
		const outside = write(lane.root, '.swarm/outside.txt', 'outside\n');
		fs.symlinkSync(
			path.dirname(outside),
			path.join(lane.worktreePath, '.venv', 'escape'),
			'junction',
		);
		expect(await remove(lane)).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
		expect(fs.readFileSync(outside, 'utf8')).toBe('outside\n');
	});

	test.each([
		['node_modules/pkg/.env', 'must be preserved: node_modules/pkg/.env'],
		['node_modules/pkg/.git/HEAD', 'nested repository must be preserved'],
		['targets/out.bin', 'must be preserved: targets/out.bin'],
	])('keeps ignored %s', async (relative, message) => {
		const lane = fixture('kept', ['node_modules/', 'targets/']);
		const kept = write(lane.worktreePath, relative);
		const result = await remove(lane);
		expect('error' in result && result.error).toContain(message);
		expect(fs.existsSync(kept)).toBe(true);
	});
});
