/**
 * Installer vs plugin-reader config directories under OPENCODE_CONFIG_DIR.
 *
 * `opencode.json` belongs to the OpenCode HOST, which honors
 * OPENCODE_CONFIG_DIR (issue #2493). The plugin's own config
 * (`opencode-swarm.json`) and custom prompts directory are read only from
 * `$XDG_CONFIG_HOME/opencode` by src/config/loader.ts. These tests pin that
 * the installer writes each file where its reader looks, and that legacy
 * plugin files found in the override dir (where older installers wrote them)
 * are reported, not moved.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadAgentPrompt, loadPluginConfig } from '../../../src/config/loader';
import { cliChildEnv } from '../../helpers/cli-child-env';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const CLI_TIMEOUT_MS = 30_000;
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
// Every legacy-artifact warning variant ends with this line, so its absence
// proves no such warning was printed.
const LEGACY_NOTICE = 'The installer did not change or move it';

/** File symlinks need a privilege on Windows (EPERM without it). */
function canCreateFileSymlink(): boolean {
	const dir = canonicalMkdtemp('opencode-swarm-split-symprobe-');
	try {
		writeFileSync(join(dir, 'target'), '');
		symlinkSync(join(dir, 'target'), join(dir, 'link'), 'file');
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
		throw error;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const FILE_SYMLINKS_SUPPORTED = canCreateFileSymlink();

async function runCLI(
	args: string[],
	env: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const childEnv = cliChildEnv(env);
	// Never inherit an ambient override from the developer's shell.
	if (env.OPENCODE_CONFIG_DIR === undefined) {
		delete childEnv.OPENCODE_CONFIG_DIR;
	}
	const proc = Bun.spawn([process.execPath, 'run', CLI_PATH, ...args], {
		cwd: REPO_ROOT,
		env: childEnv,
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

/** Run `fn` with the given env keys set, restoring the prior values after. */
function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
	const saved = new Map<string, string | undefined>();
	for (const key of Object.keys(vars)) saved.set(key, process.env[key]);
	try {
		for (const [key, value] of Object.entries(vars)) process.env[key] = value;
		return fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function printedPath(stdout: string, label: string): string | undefined {
	const line = stdout
		.split(/\r?\n/)
		.find((candidate) => candidate.trimStart().startsWith(label));
	return line?.slice(line.indexOf(label) + label.length).trim();
}

describe('CLI install — host vs plugin config directories', () => {
	let xdgHome: string;
	let hostDir: string;
	let projectDir: string;
	let pluginDir: string;

	beforeEach(async () => {
		xdgHome = canonicalMkdtemp('opencode-swarm-split-xdg-');
		hostDir = canonicalMkdtemp('opencode-swarm-split-host-');
		projectDir = canonicalMkdtemp('opencode-swarm-split-project-');
		pluginDir = join(xdgHome, 'opencode');
	});

	afterEach(async () => {
		for (const dir of [xdgHome, hostDir, projectDir]) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	function env(withOverride: boolean): Record<string, string> {
		const base: Record<string, string> = {
			XDG_CONFIG_HOME: xdgHome,
			XDG_CACHE_HOME: join(xdgHome, 'cache'),
		};
		return withOverride ? { ...base, OPENCODE_CONFIG_DIR: hostDir } : base;
	}

	test('override unset: every installer file lands in $XDG_CONFIG_HOME/opencode', async () => {
		const result = await runCLI(['install'], env(false));

		expect(result.exitCode).toBe(0);
		expect(existsSync(join(pluginDir, 'opencode.json'))).toBe(true);
		expect(existsSync(join(pluginDir, 'opencode-swarm.json'))).toBe(true);
		expect(existsSync(join(pluginDir, 'opencode-swarm'))).toBe(true);
		expect(existsSync(join(hostDir, 'opencode.json'))).toBe(false);
		expect(result.stderr).not.toContain(LEGACY_NOTICE);
		expect(printedPath(result.stdout, 'OpenCode config:')).toBe(
			join(pluginDir, 'opencode.json'),
		);
		expect(printedPath(result.stdout, 'Plugin config:')).toBe(
			join(pluginDir, 'opencode-swarm.json'),
		);
	});

	describe('regression: installer wrote plugin config the loader never reads (OPENCODE_CONFIG_DIR)', () => {
		test('opencode.json goes to the override dir, plugin config and prompts to the XDG dir', async () => {
			// Previous code joined PLUGIN_CONFIG_PATH and PROMPTS_DIR onto the
			// OPENCODE_CONFIG_DIR override, so the installer created
			// <override>/opencode-swarm.json while every reader looked in
			// $XDG_CONFIG_HOME/opencode and found nothing.
			const result = await runCLI(['install'], env(true));

			expect(result.exitCode).toBe(0);
			expect(existsSync(join(hostDir, 'opencode.json'))).toBe(true);
			expect(existsSync(join(pluginDir, 'opencode.json'))).toBe(false);
			expect(existsSync(join(pluginDir, 'opencode-swarm.json'))).toBe(true);
			expect(existsSync(join(pluginDir, 'opencode-swarm'))).toBe(true);
			expect(existsSync(join(hostDir, 'opencode-swarm.json'))).toBe(false);
			expect(existsSync(join(hostDir, 'opencode-swarm'))).toBe(false);

			expect(printedPath(result.stdout, 'OpenCode config:')).toBe(
				join(hostDir, 'opencode.json'),
			);
			expect(printedPath(result.stdout, 'Plugin config:')).toBe(
				join(pluginDir, 'opencode-swarm.json'),
			);
			expect(printedPath(result.stdout, 'Custom prompts:')).toBe(
				`${join(pluginDir, 'opencode-swarm')}/`,
			);
			expect(printedPath(result.stdout, 'Global config:')).toBe(
				join(pluginDir, 'opencode-swarm.json'),
			);
		});

		test('the loader reads the exact plugin config and prompts the installer wrote', async () => {
			const result = await runCLI(['install'], env(true));
			expect(result.exitCode).toBe(0);

			const installedPath = printedPath(result.stdout, 'Plugin config:');
			expect(installedPath).toBeDefined();
			const installed = JSON.parse(
				await readFile(installedPath as string, 'utf8'),
			) as Record<string, unknown>;
			// A value the schema never defaults, so reading it back proves the
			// loader opened the installer's file rather than falling to defaults.
			installed.max_iterations = 7;
			await writeFile(installedPath as string, JSON.stringify(installed));
			const promptsDir = (
				printedPath(result.stdout, 'Custom prompts:') as string
			).replace(/[\\/]$/, '');
			await writeFile(
				join(promptsDir, 'architect_append.md'),
				'split-dir marker\n',
			);

			const loaded = withEnv(
				{ XDG_CONFIG_HOME: xdgHome, OPENCODE_CONFIG_DIR: hostDir },
				() => ({
					config: loadPluginConfig(projectDir),
					prompt: loadAgentPrompt('architect'),
				}),
			);

			expect(loaded.config.auto_select_architect).toBe(true);
			expect(loaded.config.max_iterations).toBe(7);
			expect(loaded.prompt.appendPrompt).toBe('split-dir marker\n');
		});
	});

	test('the install backup stays next to opencode.json in the override dir', async () => {
		const hostConfig = '{\n  "plugin": ["other-plugin"]\n}\n';
		await writeFile(join(hostDir, 'opencode.json'), hostConfig);

		const result = await runCLI(['install'], env(true));

		expect(result.exitCode).toBe(0);
		const backupPath = join(hostDir, 'opencode.swarm-install-backup.json');
		expect(await readFile(backupPath, 'utf8')).toBe(hostConfig);
		expect(
			existsSync(join(pluginDir, 'opencode.swarm-install-backup.json')),
		).toBe(false);
		expect(result.stdout).toContain(
			`Backed up existing config to ${backupPath}`,
		);
	});

	test('the legacy config.json migration reads the override dir', async () => {
		await writeFile(
			join(hostDir, 'config.json'),
			'{"theme":"legacy-theme","plugin":["other-plugin"]}',
		);

		const result = await runCLI(['install'], env(true));

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain('Migrating existing config');
		const migrated = JSON.parse(
			await readFile(join(hostDir, 'opencode.json'), 'utf8'),
		) as { theme: string; plugin: string[] };
		expect(migrated.theme).toBe('legacy-theme');
		expect(migrated.plugin).toEqual(['other-plugin', 'opencode-swarm']);
	});

	describe('legacy plugin files left in the override dir', () => {
		test('are reported with both paths and are not moved, copied, or edited', async () => {
			const legacyConfig = join(hostDir, 'opencode-swarm.json');
			const legacyPrompts = join(hostDir, 'opencode-swarm');
			const legacyBytes = '{"max_iterations":3,"custom":"keep-me"}\n';
			await writeFile(legacyConfig, legacyBytes);
			await mkdir(legacyPrompts, { recursive: true });
			await writeFile(join(legacyPrompts, 'architect.md'), '# legacy\n');

			const result = await runCLI(['install'], env(true));

			expect(result.exitCode).toBe(0);
			// The installer cannot tell who created these, so it must not claim
			// an older installer did (P29-03).
			expect(result.stderr).not.toContain('older installer');
			expect(result.stderr).toContain(
				`Found a plugin config at: ${legacyConfig}`,
			);
			expect(result.stderr).toContain(
				'does not read its global plugin config from OPENCODE_CONFIG_DIR',
			);
			expect(result.stderr).not.toContain('runs from your home directory');
			expect(result.stderr).toContain(
				`move or merge it into: ${join(pluginDir, 'opencode-swarm.json')}`,
			);
			expect(result.stderr).toContain(
				`Found a custom prompts directory at: ${legacyPrompts}`,
			);
			expect(result.stderr).toContain(
				`reads custom prompts only from: ${join(pluginDir, 'opencode-swarm')}`,
			);

			// Untouched in place, and nothing copied across.
			expect(await readFile(legacyConfig, 'utf8')).toBe(legacyBytes);
			expect(await readFile(join(legacyPrompts, 'architect.md'), 'utf8')).toBe(
				'# legacy\n',
			);
			const created = JSON.parse(
				await readFile(join(pluginDir, 'opencode-swarm.json'), 'utf8'),
			) as Record<string, unknown>;
			expect(created.custom).toBeUndefined();
			expect(
				existsSync(join(pluginDir, 'opencode-swarm', 'architect.md')),
			).toBe(false);
		});

		test('a non-prompts directory named opencode-swarm is not called a prompts directory', async () => {
			// E.g. a repository clone when the override is a projects folder.
			const clone = join(hostDir, 'opencode-swarm');
			await mkdir(join(clone, '.git'), { recursive: true });
			await writeFile(join(clone, 'README.md'), '# clone\n');

			const result = await runCLI(['install'], env(true));

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain('Found a custom prompts directory');
			expect(result.stderr).toContain(
				`Found a directory named opencode-swarm at: ${clone}`,
			);
			expect(result.stderr).toContain('uninstall --clean leaves it in place');
			expect(await readFile(join(clone, 'README.md'), 'utf8')).toBe(
				'# clone\n',
			);
		});

		test('no warning when the override names the plugin dir itself', async () => {
			await mkdir(pluginDir, { recursive: true });
			await writeFile(join(pluginDir, 'opencode-swarm.json'), '{}\n');

			const result = await runCLI(['install'], {
				...env(false),
				OPENCODE_CONFIG_DIR: pluginDir,
			});

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain(LEGACY_NOTICE);
			expect(existsSync(join(pluginDir, 'opencode.json'))).toBe(true);
		});

		test('no warning when the override is a directory link to the plugin dir', async () => {
			await mkdir(pluginDir, { recursive: true });
			await writeFile(join(pluginDir, 'opencode-swarm.json'), '{}\n');
			const alias = join(hostDir, 'plugin-dir-alias');
			symlinkSync(pluginDir, alias, DIR_LINK_TYPE);

			const result = await runCLI(['install'], {
				...env(false),
				OPENCODE_CONFIG_DIR: alias,
			});

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain(LEGACY_NOTICE);
		});

		test('an empty leftover prompts directory is not reported', async () => {
			await mkdir(join(hostDir, 'opencode-swarm'), { recursive: true });

			const result = await runCLI(['install'], env(true));

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain(LEGACY_NOTICE);
		});

		test('a project .opencode override: its live config is not reported, its unread prompts are', async () => {
			const projectOpencode = join(projectDir, '.opencode');
			await mkdir(join(projectOpencode, 'opencode-swarm'), { recursive: true });
			await writeFile(join(projectOpencode, 'opencode-swarm.json'), '{}\n');
			await writeFile(
				join(projectOpencode, 'opencode-swarm', 'architect.md'),
				'# project\n',
			);

			const result = await runCLI(['install'], {
				...env(false),
				OPENCODE_CONFIG_DIR: projectOpencode,
			});

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain('Found a plugin config at');
			expect(result.stderr).toContain(
				`Found a custom prompts directory at: ${join(projectOpencode, 'opencode-swarm')}`,
			);
			expect(
				await readFile(join(projectOpencode, 'opencode-swarm.json'), 'utf8'),
			).toBe('{}\n');
		});

		test('a leftover the live path already links to is not reported', async () => {
			const legacyPrompts = join(hostDir, 'opencode-swarm');
			await mkdir(legacyPrompts, { recursive: true });
			await writeFile(join(legacyPrompts, 'architect.md'), '# linked\n');
			await mkdir(pluginDir, { recursive: true });
			symlinkSync(
				legacyPrompts,
				join(pluginDir, 'opencode-swarm'),
				DIR_LINK_TYPE,
			);

			const result = await runCLI(['install'], env(true));

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain(LEGACY_NOTICE);
		});

		// P29-18: the file half of the link suppression. Skipped where file
		// symlinks need a privilege the runner lacks (Windows EPERM).
		test.skipIf(!FILE_SYMLINKS_SUPPORTED)(
			'a leftover plugin config file that links to the live one is not reported',
			async () => {
				await mkdir(pluginDir, { recursive: true });
				const live = join(pluginDir, 'opencode-swarm.json');
				await writeFile(live, '{}\n');
				symlinkSync(live, join(hostDir, 'opencode-swarm.json'), 'file');

				const result = await runCLI(['install'], env(true));

				expect(result.exitCode).toBe(0);
				expect(result.stdout).toContain('Plugin config already exists at:');
				expect(result.stderr).not.toContain('Found a plugin config at');
			},
		);
	});

	describe('regression: ~/.opencode override classified as a project dir (P29-02, P29-16)', () => {
		// The child's home is pinned per test, so <home>/.opencode is the
		// user-level tree, whose opencode-swarm.json is a leftover, not a live
		// project config. Previous code compared only the lexical path, so a
		// link alias named .opencode was treated as a project dir and its
		// leftover plugin config was never reported.
		let homeDir: string;
		let homeOpencode: string;

		beforeEach(async () => {
			homeDir = canonicalMkdtemp('opencode-swarm-split-home-');
			homeOpencode = join(homeDir, '.opencode');
			await mkdir(homeOpencode, { recursive: true });
			await writeFile(join(homeOpencode, 'opencode-swarm.json'), '{}\n');
		});

		afterEach(async () => {
			await rm(homeDir, { recursive: true, force: true });
		});

		for (const viaAlias of [false, true]) {
			test(`${viaAlias ? 'a link alias of' : 'the lexical'} ~/.opencode: its plugin config is reported`, async () => {
				let override = homeOpencode;
				if (viaAlias) {
					override = join(hostDir, '.opencode');
					symlinkSync(homeOpencode, override, DIR_LINK_TYPE);
				}

				const result = await runCLI(['install'], {
					...env(false),
					HOME: homeDir,
					USERPROFILE: homeDir,
					OPENCODE_CONFIG_DIR: override,
				});

				expect(result.exitCode).toBe(0);
				expect(result.stderr).toContain(
					`Found a plugin config at: ${join(override, 'opencode-swarm.json')}`,
				);
				// P29-04: it is still read when OpenCode runs from home.
				expect(result.stderr).toContain(
					'It still applies as a project config when OpenCode runs from your home directory.',
				);
			});
		}
	});
});
