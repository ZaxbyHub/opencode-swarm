/**
 * #4396 call sites: a read runs again after a false timeout, and a command that
 * changes something runs once.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { _internals as discoveryInternals } from '../../../src/build/discovery';
import {
	detectGitRemote,
	_internals as urlInternals,
} from '../../../src/commands/_shared/url-security';
import { gitExecOnce, gitProbeExitCode } from '../../../src/epic/git-once';
import { _internals as gitInternals } from '../../../src/git/branch';

const realGitSpawn = gitInternals.spawnSync;
const realResolveGit = gitInternals.resolveGitExecutable;
const realUrlSpawn = urlInternals.spawnSync;
const realDiscoverySpawn = discoveryInternals.spawnSyncImpl;

afterEach(() => {
	gitInternals.spawnSync = realGitSpawn;
	gitInternals.resolveGitExecutable = realResolveGit;
	urlInternals.spawnSync = realUrlSpawn;
	discoveryInternals.spawnSyncImpl = realDiscoverySpawn;
	discoveryInternals.clearToolchainCache();
});

const timedOut = {
	error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
	status: null,
};

/** The first call times out at once, each later call succeeds. */
function falseTimeoutThen<T>(success: T) {
	const calls = { count: 0 };
	const spawn = () => (++calls.count === 1 ? timedOut : success);
	return { calls, spawn: spawn as never };
}

describe('call sites after a false timeout', () => {
	test('gitProbeExitCode asks again', () => {
		const fake = falseTimeoutThen({ status: 1, stdout: '', stderr: '' });
		gitInternals.resolveGitExecutable = () => 'git';
		gitInternals.spawnSync = fake.spawn;

		expect(gitProbeExitCode(['merge-base'], 'repo')).toBe(1);
		expect(fake.calls.count).toBe(2);
	});

	test('gitExecOnce does not run a command a second time', () => {
		const fake = falseTimeoutThen({ status: 0, stdout: '', stderr: '' });
		gitInternals.resolveGitExecutable = () => 'git';
		gitInternals.spawnSync = fake.spawn;

		expect(() => gitExecOnce(['commit'], 'repo')).toThrow('ETIMEDOUT');
		expect(fake.calls.count).toBe(1);
	});

	test('detectGitRemote reads the remote again', () => {
		const url = 'https://github.com/owner/repo.git';
		const fake = falseTimeoutThen({ status: 0, stdout: `${url}\n` });
		urlInternals.spawnSync = fake.spawn;

		expect(detectGitRemote('repo')).toBe(url);
		expect(fake.calls.count).toBe(2);
	});

	test('isCommandAvailable does not cache a false "unavailable"', () => {
		let count = 0;
		discoveryInternals.spawnSyncImpl = (() =>
			++count === 1
				? { success: false, exitCode: null, exitedDueToTimeout: true }
				: { success: true, exitCode: 0 }) as never;
		discoveryInternals.clearToolchainCache();

		expect(discoveryInternals.isCommandAvailable('tool-4396')).toBe(true);
		expect(count).toBe(2);
	});
});
