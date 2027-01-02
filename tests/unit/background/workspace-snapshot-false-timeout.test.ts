/**
 * #4396: Bun for Windows subtracts the time since the last synchronous spawn
 * from the limit of the next one. A snapshot Git call must still get its full
 * limit of 3 s, and a call that uses that limit fails once.
 *
 * Real processes and real waiting: the waits are the cause of the defect. The
 * injected spawn only replaces Git with a child of a known duration and keeps
 * the options of the call.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	_internals,
	resolveCurrentGitHead,
} from '../../../src/background/workspace-snapshot';

const realSpawnSync = _internals.spawnSync;
const realResolveGit = _internals.resolveGitExecutable;
const HEAD = 'a'.repeat(40);

afterEach(() => {
	_internals.spawnSync = realSpawnSync;
	_internals.resolveGitExecutable = realResolveGit;
});

function sleep(ms: number): string {
	return `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms})`;
}

/** Each Git call becomes a child that answers with HEAD after `ms`. */
function gitTakes(ms: number): { calls: number } {
	const seen = { calls: 0 };
	_internals.resolveGitExecutable = () => 'git';
	_internals.spawnSync = ((_file: string, _args: string[], options: object) => {
		seen.calls++;
		return realSpawnSync(
			process.execPath,
			['-e', `${sleep(ms)}; process.stdout.write('${HEAD}')`],
			options,
		);
	}) as unknown as typeof _internals.spawnSync;
	return seen;
}

/** No synchronous spawn for `ms`, counted from now. */
function pauseAfterSpawn(ms: number): void {
	// A large limit: the defect cannot shorten it enough to end this spawn.
	spawnSync(process.execPath, ['--version'], {
		stdio: 'ignore',
		timeout: 600_000,
	});
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

describe.skipIf(process.platform !== 'win32')(
	'workspace snapshot: the limit after a pause',
	() => {
		test('is full after a pause shorter than the limit', () => {
			// Without the refresh 200 ms of the 3 s are left; with it the child
			// has 2.3 s for its start.
			const seen = gitTakes(700);
			pauseAfterSpawn(2800);

			expect(resolveCurrentGitHead('.')).toBe(HEAD);
			expect(seen.calls).toBe(1);
		}, 30_000);

		test('is full after a pause longer than the limit', () => {
			const seen = gitTakes(200);
			pauseAfterSpawn(3200);

			expect(resolveCurrentGitHead('.')).toBe(HEAD);
			expect(seen.calls).toBe(1);
		}, 30_000);

		test('ends a call that hangs at its limit, without a second try', () => {
			const seen = gitTakes(20_000);
			pauseAfterSpawn(2000);

			const start = performance.now();
			expect(resolveCurrentGitHead('.')).toBeNull();
			const elapsed = performance.now() - start;

			expect(seen.calls).toBe(1);
			expect(elapsed).toBeGreaterThan(2900);
			expect(elapsed).toBeLessThan(10_000);
		}, 30_000);
	},
);
