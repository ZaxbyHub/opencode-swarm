/**
 * Installer vs plugin-reader config directories under OPENCODE_CONFIG_DIR.
 *
 * `opencode.json` belongs to the OpenCode HOST, which honors
 * OPENCODE_CONFIG_DIR (issue #2493). The plugin's own config
 * (`opencode-swarm.json`) and custom prompts directory are read only from
 * `$XDG_CONFIG_HOME/opencode` by src/config/loader.ts. These tests pin that
 * the installer writes each file where its reader looks, and that legacy
 * plugin files an older installer left in the override dir are reported, not
 * moved.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, symlinkSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadAgentPrompt, loadPluginConfig } from '../../../src/config/loader';
import { cliChildEnv } from '../../helpers/cli-child-env';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const CLI_TIMEOUT_MS = 30_000;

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
		expect(result.stderr).not.toContain('older installer');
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
			expect(result.stderr).toContain(
				`Found a plugin config left by an older installer at: ${legacyConfig}`,
			);
			expect(result.stderr).toContain(
				'does not read plugin config from OPENCODE_CONFIG_DIR',
			);
			expect(result.stderr).toContain(
				`move or merge it into: ${join(pluginDir, 'opencode-swarm.json')}`,
			);
			expect(result.stderr).toContain(
				`Found a custom prompts directory left by an older installer at: ${legacyPrompts}`,
			);
			expect(result.stderr).toContain(
				`move its files into: ${join(pluginDir, 'opencode-swarm')}`,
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

		test('no warning when the override names the plugin dir itself', async () => {
			await mkdir(pluginDir, { recursive: true });
			await writeFile(join(pluginDir, 'opencode-swarm.json'), '{}\n');

			const result = await runCLI(['install'], {
				...env(false),
				OPENCODE_CONFIG_DIR: pluginDir,
			});

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain('older installer');
			expect(existsSync(join(pluginDir, 'opencode.json'))).toBe(true);
		});

		test('no warning when the override is a directory link to the plugin dir', async () => {
			await mkdir(pluginDir, { recursive: true });
			await writeFile(join(pluginDir, 'opencode-swarm.json'), '{}\n');
			const alias = join(hostDir, 'plugin-dir-alias');
			symlinkSync(
				pluginDir,
				alias,
				process.platform === 'win32' ? 'junction' : 'dir',
			);

			const result = await runCLI(['install'], {
				...env(false),
				OPENCODE_CONFIG_DIR: alias,
			});

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain('older installer');
		});

		test('an empty leftover prompts directory is not reported', async () => {
			await mkdir(join(hostDir, 'opencode-swarm'), { recursive: true });

			const result = await runCLI(['install'], env(true));

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain('custom prompts directory left by');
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
			expect(result.stderr).not.toContain('plugin config left by');
			expect(result.stderr).toContain(
				`custom prompts directory left by an older installer at: ${join(projectOpencode, 'opencode-swarm')}`,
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
				process.platform === 'win32' ? 'junction' : 'dir',
			);

			const result = await runCLI(['install'], env(true));

			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toContain('custom prompts directory left by');
		});
	});
});
