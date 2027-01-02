/**
 * #4396: on Bun for Windows a synchronous Git call can report a timeout after
 * a few milliseconds. The workspace snapshot must try such a call once more,
 * and must not retry a timeout that used its limit.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
	_internals,
	readGitTextAtRevision,
	resolveCurrentGitHead,
} from '../../../src/background/workspace-snapshot';
import { fixtureGit } from '../../helpers/fixture-git';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const realSpawnSync = _internals.spawnSync;
const realResolveGit = _internals.resolveGitExecutable;
const HEAD = 'a'.repeat(40);

afterEach(() => {
	_internals.spawnSync = realSpawnSync;
	_internals.resolveGitExecutable = realResolveGit;
});

function timedOut() {
	return {
		error: Object.assign(new Error('spawnSync git ETIMEDOUT'), {
			code: 'ETIMEDOUT',
		}),
		status: null,
		stdout: '',
	};
}

/** Answer each call with the next outcome and keep the limit of each call. */
function injectSpawn(outcomes: Array<() => unknown>): number[] {
	const limits: number[] = [];
	_internals.resolveGitExecutable = () => 'git';
	_internals.spawnSync = ((_file: string, _args: string[], options: object) => {
		limits.push((options as { timeout: number }).timeout);
		return outcomes[Math.min(limits.length, outcomes.length) - 1]();
	}) as unknown as typeof _internals.spawnSync;
	return limits;
}

const success = (stdout: string) => () => ({ status: 0, stdout });

describe('workspace snapshot: a timeout long before its limit', () => {
	test('is tried once more and the second result is used', () => {
		const limits = injectSpawn([timedOut, success(`${HEAD}\n`)]);

		expect(resolveCurrentGitHead('repo')).toBe(HEAD);
		expect(limits).toHaveLength(2);
		// Both calls stay within the limit of the first one.
		expect(limits[0]).toBe(3000);
		expect(limits[1]).toBeLessThanOrEqual(3000);
	});

	test('is tried only once more', () => {
		const limits = injectSpawn([timedOut]);

		expect(resolveCurrentGitHead('repo')).toBeNull();
		expect(limits).toHaveLength(2);
	});

	test('is also tried once more when reading a file at a revision', () => {
		const limits = injectSpawn([timedOut, success('content')]);

		expect(readGitTextAtRevision('repo', HEAD, 'a.txt')).toBe('content');
		expect(limits).toHaveLength(2);
	});
});

describe('workspace snapshot: a timeout that used its limit', () => {
	test('is reported without a second try', () => {
		let now = 1000;
		const clock = spyOn(performance, 'now').mockImplementation(() => now);
		try {
			const limits = injectSpawn([
				() => {
					now += 3000;
					return timedOut();
				},
				success(`${HEAD}\n`),
			]);

			expect(resolveCurrentGitHead('repo')).toBeNull();
			expect(limits).toHaveLength(1);
		} finally {
			clock.mockRestore();
		}
	});
});

describe.skipIf(process.platform !== 'win32')(
	'workspace snapshot: real Git on Windows',
	() => {
		// The wait is the cause of the defect: it must pass the 3 s limit.
		test('resolves HEAD when the last synchronous spawn is older than the limit', () => {
			const { dir, cleanup } = createSafeTestDir('swarm-4396-');
			try {
				fixtureGit(dir, ['init', '-q'], 20_000);
				fixtureGit(
					dir,
					[
						'-c',
						'user.name=t',
						'-c',
						'user.email=t@example.invalid',
						'commit',
						'-q',
						'--allow-empty',
						'-m',
						'init',
					],
					20_000,
				);
				resolveCurrentGitHead(dir); // resolve the Git binary first
				const head = fixtureGit(dir, ['rev-parse', 'HEAD'], 20_000).trim();
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3100);

				expect(resolveCurrentGitHead(dir)).toBe(head);
			} finally {
				cleanup();
			}
		}, 30_000);
	},
);
