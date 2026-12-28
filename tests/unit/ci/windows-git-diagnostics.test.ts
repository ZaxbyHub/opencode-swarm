import { expect, spyOn, test } from 'bun:test';
import { git } from '../../../scripts/ci/windows-container/run-suite';

test('directory inventory reports bounded metadata without retrying or exposing output', () => {
	const fixture = Bun.spawnSync([process.execPath, '-e', 'process.exit(7)'], {
		timeout: 30_000,
	});
	const spawn = spyOn(Bun, 'spawnSync').mockReturnValue({
		...fixture,
		stderr: Buffer.from('PRIVATE'.repeat(1000)),
	});
	try {
		const args = ['ls-files', '-z', '--', 'tests/security/*.test.ts'];
		expect(() => git(...args)).toThrow(
			/^Git inventory failed: operation=security exit=7 signal=none timeout=false elapsedMs=\d+ deadlineMs=30000 stdoutBytes=0 stderrBytes=7000$/,
		);
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(spawn).toHaveBeenCalledWith(['git', ...args], {
			cwd: process.cwd(),
			timeout: 30_000,
		});
	} finally {
		spawn.mockRestore();
	}
});

test('reports a runtime timeout independently from elapsed time', () => {
	const fixture = Bun.spawnSync(
		[process.execPath, '-e', 'Bun.sleepSync(5000)'],
		{ timeout: 80 },
	);
	expect(fixture.exitedDueToTimeout).toBe(true);
	const spawn = spyOn(Bun, 'spawnSync').mockReturnValue(fixture);
	try {
		expect(() => git('ls-files', '-z', '--', 'tests/smoke/*.test.ts')).toThrow(
			/operation=smoke exit=\S+ signal=\S+ timeout=true elapsedMs=\d+ deadlineMs=30000/,
		);
		expect(spawn).toHaveBeenCalledTimes(1);
	} finally {
		spawn.mockRestore();
	}
});

test('does not echo thrown exceptions or arbitrary paths', () => {
	const spawn = spyOn(Bun, 'spawnSync').mockImplementation(() => {
		throw new Error('PRIVATE');
	});
	try {
		expect(() => git('ls-files', '-z', '--', 'PRIVATE')).toThrow(
			/^Git inventory failed: operation=inventory spawn=threw elapsedMs=\d+ deadlineMs=30000$/,
		);
		expect(spawn).toHaveBeenCalledTimes(1);
	} finally {
		spawn.mockRestore();
	}
});

test('real Git successful inventory stays NUL-delimited', () => {
	expect(
		git('ls-files', '-z', '--', 'scripts/ci/windows-container/run-suite.ts'),
	).toBe('scripts/ci/windows-container/run-suite.ts\0');
});
