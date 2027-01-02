/** #4396: the refresh itself, on every system, through its injected spawn. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import {
	_internals,
	refreshSyncSpawnClock,
} from '../../../src/utils/sync-spawn-clock';

const original = { ..._internals };

afterEach(() => {
	Object.assign(_internals, original);
});

type Call = [string, string[], { cwd: string; timeout: number }];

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

		refreshSyncSpawnClock();

		expect(calls).toHaveLength(1);
		const [file, args, options] = calls[0];
		expect(path.win32.isAbsolute(file)).toBe(true);
		expect(path.win32.basename(file)).toBe('cmd.exe');
		expect(args).toEqual(['/d', '/c', 'exit 0']);
		expect(options.timeout).toBe(1);
		expect(options.cwd).toBe(path.win32.dirname(file));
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
