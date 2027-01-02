/** #4396: the refresh itself, on every system, through its injected spawn. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	_internals,
	refreshSyncSpawnClock,
} from '../../../src/utils/sync-spawn-clock';

const original = { ..._internals };
const systemRoot = process.env.SystemRoot;

afterEach(() => {
	Object.assign(_internals, original);
	if (systemRoot === undefined) delete process.env.SystemRoot;
	else process.env.SystemRoot = systemRoot;
});

type Options = {
	cwd: string;
	timeout: number;
	windowsHide: boolean;
	stdio: string;
};
type Call = [string, string[], Options];

function record(platform: NodeJS.Platform, bunVersion: string | undefined) {
	const calls: Call[] = [];
	_internals.platform = platform;
	_internals.bunVersion = bunVersion;
	_internals.spawnSync = ((...call: Call) => {
		calls.push(call);
		return {};
	}) as never;
	return calls;
}

describe('refreshSyncSpawnClock', () => {
	test('starts cmd.exe from the system root with a limit of 1 ms', () => {
		const calls = record('win32', '1.3.14');
		process.env.SystemRoot = 'D:\\FixedRoot';

		refreshSyncSpawnClock();

		expect(calls).toEqual([
			[
				'D:\\FixedRoot\\System32\\cmd.exe',
				['/d', '/c', 'exit 0'],
				{
					cwd: 'D:\\FixedRoot\\System32',
					windowsHide: true,
					stdio: 'ignore',
					timeout: 1,
				},
			],
		]);
	});

	test.each([
		['win32', undefined],
		['linux', '1.3.14'],
		['darwin', '1.3.14'],
	] as const)('does nothing on %s with Bun %s', (platform, bunVersion) => {
		const calls = record(platform, bunVersion);

		refreshSyncSpawnClock();

		expect(calls).toHaveLength(0);
	});

	test('ignores a spawn that throws', () => {
		record('win32', '1.3.14');
		_internals.spawnSync = (() => {
			throw new Error('EPERM');
		}) as never;

		expect(() => refreshSyncSpawnClock()).not.toThrow();
	});
});
