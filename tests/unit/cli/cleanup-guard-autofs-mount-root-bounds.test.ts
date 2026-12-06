import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	isSafeInstallBackupPath,
	isSafePluginConfigPath,
	isSafePromptsDir,
} from '../../../src/cli/index.js';
import { _internals as resolverInternals } from '../../../src/utils/realpath-without-automount-hang.js';
import {
	AUTO_HOME_ROOT,
	createSyntheticAutoHomeFilesystem,
	hasAutoHomeMount,
	runBoundedBunChild,
	sourceModuleUrl,
} from '../../helpers/autofs-mount-root';

const HAS_AUTO_HOME_MOUNT = hasAutoHomeMount();

describe.skipIf(!HAS_AUTO_HOME_MOUNT)(
	'CLI cleanup guards on the macOS auto_home mount root (issue #3970)',
	() => {
		test('all canonicalizing guards settle and refuse /home', async () => {
			const source = `
const {
  isSafePromptsDir,
  isSafePluginConfigPath,
  isSafeInstallBackupPath,
} = await import(${JSON.stringify(sourceModuleUrl('src/cli/index.ts'))});
process.stdout.write('READY\\n');
const results = {
  prompts: isSafePromptsDir(${JSON.stringify(AUTO_HOME_ROOT)}),
  pluginConfig: isSafePluginConfigPath(${JSON.stringify(AUTO_HOME_ROOT)}),
  installBackup: isSafeInstallBackupPath(${JSON.stringify(AUTO_HOME_ROOT)}),
};
await new Promise((resolve) => process.stdout.write(JSON.stringify(results) + '\\n', resolve));
process.exit(0);
`;
			const result = await runBoundedBunChild(source);

			expect(result.ready, result.stderr).toBe(true);
			expect(result.timedOut, result.stdout).toBe(false);
			expect(result.exitCode, result.stderr).toBe(0);
			expect(result.elapsedAfterReadyMs).toBeLessThanOrEqual(5_000);
			const outcome = JSON.parse(
				result.stdout.split('\n').filter(Boolean).at(-1) ?? 'null',
			) as Record<string, unknown>;
			expect(outcome).toEqual({
				prompts: false,
				pluginConfig: false,
				installBackup: false,
			});
		});
	},
);

test('synthetic POSIX mount root reaches the cleanup canonicalization dependency without realpath', () => {
	const fixture = createSyntheticAutoHomeFilesystem();
	const canonicalHome = resolverInternals.resolvePosixPath(
		AUTO_HOME_ROOT,
		false,
		fixture.filesystem,
	);

	// Dependency coverage for AC3: on the qualifying Mac, the bounded child
	// test above exercises the exported guards. This portable synthetic case
	// verifies their canonicalization dependency resolves the auto_home alias
	// without calling realpath on its trigger.
	expect(canonicalHome).toBe('/System/Volumes/Data/home');
	expect(fixture.calls.readlink).toContain(AUTO_HOME_ROOT);
	expect(fixture.forbiddenRealpathCalls).toBe(0);
});

test('exported cleanup guards settle and refuse an ordinary temporary directory', () => {
	const temporaryDirectory = fs.mkdtempSync(
		path.join(os.tmpdir(), 'cleanup-guard-autofs-'),
	);
	try {
		expect(isSafePromptsDir(temporaryDirectory)).toBe(false);
		expect(isSafePluginConfigPath(temporaryDirectory)).toBe(false);
		expect(isSafeInstallBackupPath(temporaryDirectory)).toBe(false);
	} finally {
		fs.rmSync(temporaryDirectory, {
			recursive: true,
			force: true,
			maxRetries: 5,
		});
	}
});
