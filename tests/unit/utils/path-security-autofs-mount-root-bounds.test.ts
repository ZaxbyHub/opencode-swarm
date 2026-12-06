import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	isCanonicalPathWithinRoot,
	validateSymlinkBoundary,
} from '../../../src/utils/path-security.js';
import { _internals as resolverInternals } from '../../../src/utils/realpath-without-automount-hang.js';
import {
	AUTO_HOME_ROOT,
	createSyntheticAutoHomeFilesystem,
	hasAutoHomeMount,
	runBoundedBunChild,
	sourceModuleUrl,
} from '../../helpers/autofs-mount-root';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const HAS_AUTO_HOME_MOUNT = hasAutoHomeMount();

describe.skipIf(!HAS_AUTO_HOME_MOUNT)(
	'path security on the macOS auto_home mount root (issue #3970)',
	() => {
		test('validateSymlinkBoundary settles for a missing target below /home', async () => {
			const source = `
const { validateSymlinkBoundary } = await import(${JSON.stringify(sourceModuleUrl('src/utils/path-security.ts'))});
process.stdout.write('READY\\n');
let outcome;
try {
			validateSymlinkBoundary(${JSON.stringify(`${AUTO_HOME_ROOT}/swarm-3970-never-created/target`)}, '/tmp');
  outcome = { kind: 'returned' };
} catch (error) {
  outcome = { kind: 'threw', message: String(error?.message ?? error) };
}
await new Promise((resolve) => process.stdout.write(JSON.stringify(outcome) + '\\n', resolve));
process.exit(0);
`;
			const result = await runBoundedBunChild(source);

			expect(result.ready, result.stderr).toBe(true);
			expect(result.timedOut, result.stdout).toBe(false);
			expect(result.exitCode, result.stderr).toBe(0);
			expect(result.elapsedAfterReadyMs).toBeLessThanOrEqual(5_000);
			const outcome = JSON.parse(
				result.stdout.split('\n').filter(Boolean).at(-1) ?? 'null',
			) as { kind?: string; message?: string };
			expect(outcome.kind, result.stdout).toBe('threw');
			expect(outcome.message, result.stdout).toMatch(
				/^Symlink resolution escaped boundary: (path could not be resolved safely$|.+ is not within .+$)/,
			);
		});
	},
);

test.skipIf(process.platform !== 'win32')(
	'runBoundedBunChild kills descendants holding inherited pipes on timeout (B)',
	async () => {
		// Before the fix, killing the root child left its descendant holding the
		// output handles, so runBoundedBunChild never observed close or settled.
		const source = [
			`const { spawn } = await import('node:child_process');`,
			`const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });`,
			`process.stdout.write('DESCENDANT_PID=' + descendant.pid + '\\nREADY\\n');`,
			`setTimeout(() => {}, 30000);`,
		].join('\n');
		const result = await runBoundedBunChild(source, 100);
		expect(result.timedOut).toBe(true);
		expect(result.ready).toBe(true);
		const descendantPid = Number(
			result.stdout.match(/DESCENDANT_PID=(\d+)/)?.[1],
		);
		expect(Number.isSafeInteger(descendantPid)).toBe(true);
		expect(() => process.kill(descendantPid, 0)).toThrow();
	},
);

test.skipIf(process.platform === 'win32')(
	'portable POSIX fixture preserves missing-tail containment through aliases',
	() => {
		const fixture = canonicalMkdtemp('path-security-autofs-alias-');
		const workspace = path.join(fixture, 'workspace');
		const outside = path.join(fixture, 'outside');
		const alias = path.join(fixture, 'workspace-alias');
		const nestedAlias = path.join(fixture, 'nested-alias');
		try {
			fs.mkdirSync(workspace);
			fs.mkdirSync(outside);
			fs.symlinkSync(workspace, alias, 'dir');
			const nested = path.join(workspace, 'nested');
			fs.mkdirSync(nested);
			fs.symlinkSync(nested, nestedAlias, 'dir');

			// Keep the parent segment so the filesystem resolver sees the alias first.
			expect(
				isCanonicalPathWithinRoot(`${nestedAlias}/../new-file`, workspace),
			).toBe(true);

			expect(() =>
				validateSymlinkBoundary(
					path.join(alias, 'missing', 'new-file'),
					workspace,
				),
			).not.toThrow();

			fs.symlinkSync(outside, path.join(workspace, 'escape'), 'dir');
			expect(() =>
				validateSymlinkBoundary(
					path.join(workspace, 'escape', 'missing', 'new-file'),
					workspace,
				),
			).toThrow(' is not within ');
		} finally {
			fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
		}
	},
);

test('synthetic POSIX mount alias resolves missing descendants without realpath', () => {
	const fixture = createSyntheticAutoHomeFilesystem();
	const resolved = resolverInternals.resolvePosixPath(
		`${AUTO_HOME_ROOT}/agent/.swarm/new-file`,
		true,
		fixture.filesystem,
	);

	expect(resolved).toBe('/System/Volumes/Data/home/agent/.swarm/new-file');
	expect(fixture.calls.readlink).toContain(AUTO_HOME_ROOT);
	expect(fixture.forbiddenRealpathCalls).toBe(0);
});
