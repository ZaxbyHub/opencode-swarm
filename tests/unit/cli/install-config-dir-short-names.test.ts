/**
 * `install` under OPENCODE_CONFIG_DIR when a path is a Windows 8.3 short-name
 * alias (e.g. `OPCA06~1`) of the real directory.
 *
 * The JS realpath keeps a short name as given, so a short alias of the plugin
 * dir compared unequal to its long form: install then reported the LIVE
 * plugin config as a leftover that "has no effect" and told the user to move
 * it, and the release notes told them to delete it. isSameConfigDir and
 * isSameExistingPath must compare the native (expanded) canonical forms.
 * Windows only, and only on a temp volume that generates short names.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { symlinkSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliChildEnv } from '../../helpers/cli-child-env';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';
import {
	shortPathOf,
	tempVolumeHasShortNames,
} from '../../helpers/win-short-path';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const CLI_TIMEOUT_MS = 30_000;
// Every legacy-artifact warning variant ends with this line.
const LEGACY_NOTICE = 'The installer did not change or move it';
const SHORT_NAMES_SUPPORTED = await tempVolumeHasShortNames();

async function runInstall(
	env: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn([process.execPath, 'run', CLI_PATH, 'install'], {
		cwd: REPO_ROOT,
		env: cliChildEnv(env),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: CLI_TIMEOUT_MS,
	});
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		return { exitCode, stdout, stderr };
	} finally {
		try {
			proc.kill();
		} catch {}
	}
}

/** The short form of `target`, asserted to differ from it. */
async function shortAlias(target: string): Promise<string> {
	const short = await shortPathOf(target);
	expect(short.toLowerCase()).not.toBe(target.toLowerCase());
	return short;
}

describe.skipIf(!SHORT_NAMES_SUPPORTED)(
	'regression: 8.3 short-name aliases compared unequal to their long form',
	() => {
		let xdgHome: string;
		let hostDir: string;
		let homeDir: string;
		let pluginDir: string;

		beforeEach(async () => {
			xdgHome = canonicalMkdtemp('opencode-swarm-short-xdg-');
			hostDir = canonicalMkdtemp('opencode-swarm-short-host-');
			homeDir = canonicalMkdtemp('opencode-swarm-short-home-');
			pluginDir = join(xdgHome, 'opencode');
			await mkdir(join(pluginDir, 'opencode-swarm'), { recursive: true });
			await writeFile(join(pluginDir, 'opencode-swarm.json'), '{}\n');
			await writeFile(
				join(pluginDir, 'opencode-swarm', 'architect.md'),
				'# live\n',
			);
		});

		afterEach(async () => {
			for (const dir of [xdgHome, hostDir, homeDir]) {
				await rm(dir, { recursive: true, force: true });
			}
		});

		function env(override: string): Record<string, string> {
			return {
				XDG_CONFIG_HOME: xdgHome,
				XDG_CACHE_HOME: join(xdgHome, 'cache'),
				HOME: homeDir,
				USERPROFILE: homeDir,
				OPENCODE_CONFIG_DIR: override,
			};
		}

		test('an override that is the short alias of the plugin dir reports nothing (isSameConfigDir + isSameExistingPath)', async () => {
			// Previous code warned "Found a plugin config at: <short>\...\
			// opencode-swarm.json" for the live config itself.
			const result = await runInstall(env(await shortAlias(pluginDir)));

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain('Found a plugin config at');
			expect(result.stderr).not.toContain(LEGACY_NOTICE);
		});

		test('a leftover linked to the short alias of the live prompts dir is not reported (isSameExistingPath)', async () => {
			// A junction whose stored target is the short form: the JS realpath
			// returns that short target, the native one the long live path.
			const livePrompts = join(pluginDir, 'opencode-swarm');
			symlinkSync(
				await shortAlias(livePrompts),
				join(hostDir, 'opencode-swarm'),
				'junction',
			);

			const result = await runInstall(env(hostDir));

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain(LEGACY_NOTICE);
		});

		test('the short alias of ~/.opencode is the home tree, not a project dir (isSameConfigDir)', async () => {
			// Previous code classed <short home>\.opencode as a project dir, so
			// its leftover plugin config was never reported.
			const homeOpencode = join(homeDir, '.opencode');
			await mkdir(homeOpencode, { recursive: true });
			await writeFile(join(homeOpencode, 'opencode-swarm.json'), '{}\n');
			const override = join(await shortAlias(homeDir), '.opencode');

			const result = await runInstall(env(override));

			expect(result.exitCode).toBe(0);
			expect(result.stderr).toContain(
				`Found a plugin config at: ${join(override, 'opencode-swarm.json')}`,
			);
			expect(result.stderr).toContain(
				'It still applies as a project config when OpenCode runs from your home directory.',
			);
		});
	},
);
