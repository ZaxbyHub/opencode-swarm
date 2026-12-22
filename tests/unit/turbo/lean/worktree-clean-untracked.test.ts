import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	clearDeferredWarnings,
	getDeferredWarnings,
} from '../../../../src/services/warning-buffer';
import {
	_internals,
	cleanUntrackedFiles,
} from '../../../../src/turbo/lean/worktree';
import type { BunCompatSubprocess } from '../../../../src/utils/bun-compat';

const realBunSpawn = _internals.bunSpawn;

function mockProc(
	exitCode: number,
	stdout = '',
	stderr = '',
): BunCompatSubprocess {
	return {
		exited: Promise.resolve(exitCode),
		exitCode,
		stdout: {
			text: () => Promise.resolve(stdout),
		} as unknown as BunCompatSubprocess['stdout'],
		stderr: {
			text: () => Promise.resolve(stderr),
		} as unknown as BunCompatSubprocess['stderr'],
		kill: () => {},
	} as BunCompatSubprocess;
}

afterEach(() => {
	_internals.bunSpawn = realBunSpawn;
});
describe('cleanUntrackedFiles', () => {
	const fakePath = 'C:\\worktrees\\ses_abc\\lane-1';

	beforeEach(() => {
		clearDeferredWarnings();
	});

	afterEach(() => {
		clearDeferredWarnings();
	});

	test('returns { cleaned: true } when dry-run is empty and clean succeeds', async () => {
		// First call: dry-run (empty → nothing to clean), second call: actual clean
		let callCount = 0;
		_internals.bunSpawn = () => {
			callCount++;
			if (callCount === 1) return mockProc(0, '', ''); // dry-run: empty
			return mockProc(0, '', ''); // clean: success
		};

		const result = await cleanUntrackedFiles(fakePath);

		expect(result).toEqual({ cleaned: true });
		expect(callCount).toBe(2);
	});

	test('returns { cleaned: true } when dry-run shows only safe-to-clean files', async () => {
		let callCount = 0;
		_internals.bunSpawn = () => {
			callCount++;
			if (callCount === 1) {
				// dry-run: only generated/temp files
				return mockProc(
					0,
					'Would remove dist/bundle.js\nWould remove debug.log\nWould remove coverage/lcov.info\n',
					'',
				);
			}
			return mockProc(0, '', ''); // clean: success
		};

		const result = await cleanUntrackedFiles(fakePath);

		expect(result).toEqual({ cleaned: true });
		expect(callCount).toBe(2);
	});

	test('skips clean and returns error when dry-run shows source files', async () => {
		let callCount = 0;
		_internals.bunSpawn = () => {
			callCount++;
			// dry-run shows a .ts file (source code)
			return mockProc(
				0,
				'Would remove src/new-feature.ts\nWould remove debug.log\n',
				'',
			);
		};

		const result = await cleanUntrackedFiles(fakePath);

		expect(result).toEqual({
			cleaned: false,
			error:
				'untracked source files detected — skipping clean to prevent data loss',
		});
		// Actual clean should NOT have been called
		expect(callCount).toBe(1);
		// Warning should have been logged via advisoryWarn (deferred warning buffer)
		const warnings = getDeferredWarnings();
		const allWarnings = warnings.join('\n');
		expect(warnings.length).toBe(1);
		expect(allWarnings).toContain('src/new-feature.ts');
		expect(allWarnings).toContain('Skipping clean');
	});

	test('refuses to clean when dry-run fails (fail-closed)', async () => {
		let callCount = 0;
		_internals.bunSpawn = () => {
			callCount++;
			if (callCount === 1) return mockProc(1, '', 'dry-run error'); // dry-run fails
			return mockProc(0, '', ''); // clean must not run
		};

		const result = await cleanUntrackedFiles(fakePath);

		expect(result).toEqual({
			cleaned: false,
			error: 'git clean dry run failed; refusing to clean: dry-run error',
		});
		expect(callCount).toBe(1);
	});

	test('returns { cleaned: false, error } when actual clean fails', async () => {
		let callCount = 0;
		_internals.bunSpawn = () => {
			callCount++;
			if (callCount === 1) return mockProc(0, '', ''); // dry-run: empty
			return mockProc(1, '', 'fatal: could not read logical configuration'); // clean fails
		};

		const result = await cleanUntrackedFiles(fakePath);

		expect(result).toEqual({
			cleaned: false,
			error: 'fatal: could not read logical configuration',
		});
	});

	test('does not run clean after a partly understood dry-run', async () => {
		let callCount = 0;
		_internals.bunSpawn = () => {
			callCount++;
			return mockProc(
				0,
				'Would remove dist/bundle.js\nWould skip repository nested\n',
			);
		};

		expect(await cleanUntrackedFiles(fakePath)).toEqual({
			cleaned: false,
			error: 'git clean dry run returned malformed output; refusing to clean',
		});
		expect(callCount).toBe(1);
	});

	test('skips clean when dry-run shows mixed safe and unsafe files', async () => {
		let callCount = 0;
		_internals.bunSpawn = () => {
			callCount++;
			return mockProc(
				0,
				'Would remove src/utils/helper.ts\nWould remove build/output.js\nWould remove .tmp/cache.tmp\n',
				'',
			);
		};

		const result = await cleanUntrackedFiles(fakePath);

		expect(result).toEqual({
			cleaned: false,
			error:
				'untracked source files detected — skipping clean to prevent data loss',
		});
		// Actual clean should NOT have been called
		expect(callCount).toBe(1);
	});

	test('refuses to clean when a dry-run line is not a "Would remove" line', async () => {
		let callCount = 0;
		_internals.bunSpawn = () => {
			callCount++;
			return mockProc(
				0,
				'Would remove dist/bundle.js\nWould skip repository vendor/x\n',
				'',
			);
		};

		const result = await cleanUntrackedFiles(fakePath);

		expect(result).toEqual({
			cleaned: false,
			error: 'git clean dry run returned malformed output; refusing to clean',
		});
		expect(callCount).toBe(1);
	});
});
