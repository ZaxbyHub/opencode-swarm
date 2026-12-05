/**
 * `uninstall --clean` under OPENCODE_CONFIG_DIR.
 *
 * The live plugin config and prompts directory live in the plugin dir
 * (`$XDG_CONFIG_HOME/opencode`); the install backup lives next to
 * `opencode.json` in the host dir (the override). Older installers also left
 * `opencode-swarm.json` / `opencode-swarm/` in the host dir. Every deletion
 * must stay bound to the exact canonical root its artifact belongs to.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliChildEnv } from '../../helpers/cli-child-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';
import {
	shortPathOf,
	tempVolumeHasShortNames,
} from '../../helpers/win-short-path';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const CLI_TIMEOUT_MS = 30_000;
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

const SHORT_NAMES_SUPPORTED = await tempVolumeHasShortNames();

function canCreateFileSymlink(): boolean {
	if (process.platform !== 'win32') return true;
	const dir = canonicalMkdtemp('opencode-swarm-unsplit-symlink-');
	try {
		const target = join(dir, 'target');
		writeFileSync(target, '');
		try {
			symlinkSync(target, join(dir, 'link'), 'file');
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'EPERM' || code === 'EACCES') return false;
			throw error;
		}
	} finally {
		safeRmRecursive(dir);
	}
}

const FILE_SYMLINKS_SUPPORTED = canCreateFileSymlink();

async function runCLI(
	args: string[],
	env: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const childEnv = cliChildEnv(env);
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

describe('CLI uninstall --clean — host vs plugin config directories', () => {
	let xdgHome: string;
	let hostDir: string;
	let outsideDir: string;
	let pluginDir: string;

	beforeEach(async () => {
		xdgHome = canonicalMkdtemp('opencode-swarm-unsplit-xdg-');
		hostDir = canonicalMkdtemp('opencode-swarm-unsplit-host-');
		outsideDir = canonicalMkdtemp('opencode-swarm-unsplit-outside-');
		pluginDir = join(xdgHome, 'opencode');
		await mkdir(pluginDir, { recursive: true });
	});

	afterEach(async () => {
		for (const dir of [xdgHome, hostDir, outsideDir]) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	/** `null` means OPENCODE_CONFIG_DIR is unset; omitted means the host dir. */
	function env(override?: string | null): Record<string, string> {
		const base: Record<string, string> = {
			XDG_CONFIG_HOME: xdgHome,
			XDG_CACHE_HOME: join(xdgHome, 'cache'),
		};
		if (override === null) return base;
		return { ...base, OPENCODE_CONFIG_DIR: override ?? hostDir };
	}

	function paths() {
		return {
			plugin: join(pluginDir, 'opencode-swarm.json'),
			prompts: join(pluginDir, 'opencode-swarm'),
			legacyPlugin: join(hostDir, 'opencode-swarm.json'),
			legacyPrompts: join(hostDir, 'opencode-swarm'),
			backup: join(hostDir, 'opencode.swarm-install-backup.json'),
		};
	}

	// Windows file symlinks require Developer Mode or elevated privileges.
	for (const direction of ['live', 'legacy'] as const) {
		test.skipIf(!FILE_SYMLINKS_SUPPORTED)(
			`removes the ${direction} plugin config link and its counterpart`,
			async () => {
				const p = paths();
				const [alias, target] =
					direction === 'live'
						? [p.plugin, p.legacyPlugin]
						: [p.legacyPlugin, p.plugin];
				await writeFile(target, '{}\n');
				symlinkSync(target, alias, 'file');

				const result = await runCLI(['uninstall', '--clean'], env());

				expect(result.exitCode).toBe(0);
				expect(result.stdout).not.toContain('Refused to remove');
				expect(() => lstatSync(alias)).toThrow();
				expect(() => lstatSync(target)).toThrow();
			},
		);
	}

	test('preserves a linked prompts pair when the target has unrelated files', async () => {
		const p = paths();
		await mkdir(p.prompts, { recursive: true });
		const marker = join(p.prompts, 'keep.txt');
		await writeFile(marker, 'keep');
		symlinkSync(p.prompts, p.legacyPrompts, DIR_LINK_TYPE);

		const result = await runCLI(['uninstall', '--clean'], env());

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain('not a prompts directory');
		expect(lstatSync(p.legacyPrompts).isSymbolicLink()).toBe(true);
		expect(await readFile(marker, 'utf8')).toBe('keep');
	});

	async function writeAllArtifacts() {
		const p = paths();
		await writeFile(p.plugin, '{"max_iterations":4}\n');
		await mkdir(p.prompts, { recursive: true });
		await writeFile(join(p.prompts, 'architect.md'), '# live\n');
		await writeFile(p.legacyPlugin, '{"max_iterations":3}\n');
		await mkdir(p.legacyPrompts, { recursive: true });
		await writeFile(join(p.legacyPrompts, 'architect.md'), '# legacy\n');
		await writeFile(p.backup, '{"plugin":["opencode-swarm"]}\n');
		return p;
	}

	describe('regression: uninstall --clean missed the plugin-dir files (OPENCODE_CONFIG_DIR)', () => {
		test('removes the plugin-dir files, the legacy host-dir copies, and the backup', async () => {
			// Previous code bound every cleanup target to the override dir, so
			// with OPENCODE_CONFIG_DIR set the plugin config and prompts the
			// plugin actually reads ($XDG_CONFIG_HOME/opencode) survived.
			const p = await writeAllArtifacts();

			const result = await runCLI(['uninstall', '--clean'], env());

			expect(result.exitCode).toBe(0);
			expect(result.stdout).not.toContain('Refused to remove');
			expect(result.stdout).toContain(`Removed plugin config: ${p.plugin}`);
			expect(result.stdout).toContain(`Removed custom prompts: ${p.prompts}`);
			expect(result.stdout).toContain(
				`Removed legacy plugin config: ${p.legacyPlugin}`,
			);
			expect(result.stdout).toContain(
				`Removed legacy custom prompts: ${p.legacyPrompts}`,
			);
			expect(result.stdout).toContain(`Removed install backup: ${p.backup}`);
			for (const target of Object.values(p)) {
				expect({ target, exists: existsSync(target) }).toEqual({
					target,
					exists: false,
				});
			}
		});
	});

	test('a second clean run reports nothing to clean', async () => {
		await writeAllArtifacts();
		await runCLI(['uninstall', '--clean'], env());

		const second = await runCLI(['uninstall', '--clean'], env());

		expect(second.exitCode).toBe(0);
		expect(second.stdout).toContain('No config files to clean up');
		expect(second.stdout).not.toContain('Removed');
	});

	test('without the override only the shared dir is cleaned and nothing is "legacy"', async () => {
		const p = paths();
		await writeFile(p.plugin, '{}\n');
		await writeFile(p.legacyPlugin, 'unrelated host-dir file\n');

		const result = await runCLI(['uninstall', '--clean'], env(null));

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain('Removed plugin config');
		expect(result.stdout).not.toContain('legacy');
		expect(existsSync(p.plugin)).toBe(false);
		// hostDir is not a config dir when the override is unset.
		expect(await readFile(p.legacyPlugin, 'utf8')).toBe(
			'unrelated host-dir file\n',
		);
	});

	test('an override that names the plugin dir cleans each file once, never as legacy', async () => {
		const p = paths();
		await writeFile(p.plugin, '{}\n');
		await mkdir(p.prompts, { recursive: true });

		const result = await runCLI(['uninstall', '--clean'], env(pluginDir));

		expect(result.exitCode).toBe(0);
		expect(result.stdout).not.toContain('legacy');
		expect(result.stdout).not.toContain('Refused');
		expect(existsSync(p.plugin)).toBe(false);
		expect(existsSync(p.prompts)).toBe(false);
	});

	describe('refuses targets that resolve outside their bound root', () => {
		test('legacy host-dir links to an outside directory are refused and the outside survives', async () => {
			const p = paths();
			const outsidePrompts = join(outsideDir, 'opencode-swarm');
			await mkdir(outsidePrompts, { recursive: true });
			await writeFile(join(outsidePrompts, 'keep.md'), '# keep\n');
			const outsideMarker = join(outsideDir, 'must-survive.txt');
			await writeFile(outsideMarker, 'keep\n');
			// Same-basename prompts link: only the canonical-parent binding to
			// the host dir can reject it.
			symlinkSync(outsidePrompts, p.legacyPrompts, DIR_LINK_TYPE);
			// A plugin-config name that resolves to an outside directory.
			symlinkSync(outsideDir, p.legacyPlugin, DIR_LINK_TYPE);

			const result = await runCLI(['uninstall', '--clean'], env());

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain('Refused to remove legacy plugin config');
			expect(result.stdout).toContain(
				'Refused to remove legacy custom prompts',
			);
			expect(await readFile(join(outsidePrompts, 'keep.md'), 'utf8')).toBe(
				'# keep\n',
			);
			expect(await readFile(outsideMarker, 'utf8')).toBe('keep\n');
		});

		test('refuses a plugin-dir prompts link to a different host-dir entry', async () => {
			const p = paths();
			await mkdir(p.legacyPrompts, { recursive: true });
			await writeFile(join(p.legacyPrompts, 'legacy.md'), '# legacy\n');
			const unrelatedPrompts = join(hostDir, 'unrelated', 'opencode-swarm');
			await mkdir(unrelatedPrompts, { recursive: true });
			const marker = join(unrelatedPrompts, 'keep.md');
			await writeFile(marker, '# keep\n');
			symlinkSync(unrelatedPrompts, p.prompts, DIR_LINK_TYPE);

			const result = await runCLI(['uninstall', '--clean'], env());

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain('Refused to remove custom prompts');
			expect(result.stdout).toContain('Removed legacy custom prompts');
			expect(existsSync(p.legacyPrompts)).toBe(false);
			expect(lstatSync(p.prompts).isSymbolicLink()).toBe(true);
			expect(await readFile(marker, 'utf8')).toBe('# keep\n');
		});
	});

	test('a project .opencode override keeps its live config and cleans its unread prompts', async () => {
		const projectOpencode = join(hostDir, '.opencode');
		await mkdir(join(projectOpencode, 'opencode-swarm'), { recursive: true });
		await writeFile(join(projectOpencode, 'opencode-swarm.json'), '{}\n');
		await writeFile(
			join(projectOpencode, 'opencode-swarm', 'architect.md'),
			'# project\n',
		);

		const result = await runCLI(['uninstall', '--clean'], env(projectOpencode));

		expect(result.exitCode).toBe(0);
		expect(result.stdout).not.toContain('legacy plugin config');
		expect(result.stdout).toContain('Removed legacy custom prompts');
		expect(existsSync(join(projectOpencode, 'opencode-swarm.json'))).toBe(true);
		expect(existsSync(join(projectOpencode, 'opencode-swarm'))).toBe(false);
	});

	test('refuses to delete a prompts directory holding an override named like "..cfg"', async () => {
		const p = paths();
		const nestedHost = join(p.prompts, '..cfg');
		await mkdir(nestedHost, { recursive: true });
		await writeFile(
			join(nestedHost, 'opencode.json'),
			'{"plugin":["opencode-swarm"]}\n',
		);

		const result = await runCLI(['uninstall', '--clean'], env(nestedHost));

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(
			'Refused to remove custom prompts (contains a config directory)',
		);
		expect(existsSync(join(nestedHost, 'opencode.json'))).toBe(true);
	});

	test('refuses to delete a prompts directory that contains the override dir', async () => {
		const p = paths();
		const nestedHost = join(p.prompts, 'host');
		await mkdir(nestedHost, { recursive: true });
		await writeFile(
			join(nestedHost, 'opencode.json'),
			'{"plugin":["opencode-swarm"]}\n',
		);

		const result = await runCLI(['uninstall', '--clean'], env(nestedHost));

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(
			'Refused to remove custom prompts (contains a config directory)',
		);
		expect(existsSync(join(nestedHost, 'opencode.json'))).toBe(true);
	});

	describe('regression: legacy prompts delete took any dir named opencode-swarm (P29-03)', () => {
		test('a non-prompts directory (a repository clone) is refused and survives', async () => {
			// Previous code recursively deleted <override>/opencode-swarm after
			// only name/depth/parent checks, so a repository clone there (e.g.
			// override = a projects folder) was destroyed by --clean.
			const p = paths();
			await mkdir(join(p.legacyPrompts, '.git'), { recursive: true });
			await writeFile(join(p.legacyPrompts, '.git', 'HEAD'), 'ref: main\n');
			await writeFile(join(p.legacyPrompts, 'README.md'), '# clone\n');

			const result = await runCLI(['uninstall', '--clean'], env());

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain(
				`Refused to remove legacy custom prompts (not a prompts directory): ${p.legacyPrompts}`,
			);
			expect(
				await readFile(join(p.legacyPrompts, '.git', 'HEAD'), 'utf8'),
			).toBe('ref: main\n');
			expect(await readFile(join(p.legacyPrompts, 'README.md'), 'utf8')).toBe(
				'# clone\n',
			);
		});

		test('an empty legacy prompts directory is still removed', async () => {
			const p = paths();
			await mkdir(p.legacyPrompts, { recursive: true });

			const result = await runCLI(['uninstall', '--clean'], env());

			expect(result.stdout).toContain(
				`Removed legacy custom prompts: ${p.legacyPrompts}`,
			);
			expect(existsSync(p.legacyPrompts)).toBe(false);
		});
	});

	test('regression: refuses legacy prompts that contain the plugin dir (P29-17)', async () => {
		// Only the PLUGIN_CONFIG_DIR half of the containment check covers this:
		// XDG_CONFIG_HOME=<host>/opencode-swarm puts the live plugin dir inside
		// the legacy prompts directory.
		const p = paths();
		const xdgInside = p.legacyPrompts;
		const livePluginDir = join(xdgInside, 'opencode');
		await mkdir(livePluginDir, { recursive: true });
		await writeFile(join(livePluginDir, 'keep.txt'), 'keep\n');

		const result = await runCLI(['uninstall', '--clean'], {
			...env(),
			XDG_CONFIG_HOME: xdgInside,
		});

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(
			`Refused to remove legacy custom prompts (contains a config directory): ${p.legacyPrompts}`,
		);
		expect(await readFile(join(livePluginDir, 'keep.txt'), 'utf8')).toBe(
			'keep\n',
		);
	});

	// P29-15: the JS realpath keeps 8.3 short names, so a short-form override
	// nested in the prompts dir escaped the containment check and its
	// opencode.json was deleted with the prompts directory.
	test.skipIf(!SHORT_NAMES_SUPPORTED)(
		'regression: refuses a prompts directory holding an 8.3 short-name override (P29-15)',
		async () => {
			const p = paths();
			await mkdir(join(p.prompts, 'host'), { recursive: true });
			await writeFile(
				join(p.prompts, 'host', 'opencode.json'),
				'{"plugin":["opencode-swarm"]}\n',
			);
			const shortPrompts = await shortPathOf(p.prompts);
			expect(shortPrompts.toLowerCase()).not.toBe(p.prompts.toLowerCase());

			const result = await runCLI(
				['uninstall', '--clean'],
				env(join(shortPrompts, 'host')),
			);

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain(
				'Refused to remove custom prompts (contains a config directory)',
			);
			expect(existsSync(join(p.prompts, 'host', 'opencode.json'))).toBe(true);
		},
	);

	describe('regression: ~/.opencode override classified as a project dir (P29-02, P29-16)', () => {
		// <home>/.opencode is OpenCode's user-level tree, so its
		// opencode-swarm.json is a leftover that --clean removes. Previous code
		// compared only the lexical path, so a link alias named .opencode was
		// treated as a project dir and its plugin config was left behind.
		let homeDir: string;
		let homeOpencode: string;

		beforeEach(async () => {
			homeDir = canonicalMkdtemp('opencode-swarm-unsplit-home-');
			homeOpencode = join(homeDir, '.opencode');
			await mkdir(homeOpencode, { recursive: true });
			await writeFile(join(homeOpencode, 'opencode-swarm.json'), '{}\n');
		});

		afterEach(async () => {
			await rm(homeDir, { recursive: true, force: true });
		});

		for (const viaAlias of [false, true]) {
			test(`${viaAlias ? 'a link alias of' : 'the lexical'} ~/.opencode: --clean removes its plugin config`, async () => {
				let override = homeOpencode;
				if (viaAlias) {
					override = join(hostDir, '.opencode');
					symlinkSync(homeOpencode, override, DIR_LINK_TYPE);
				}

				const result = await runCLI(['uninstall', '--clean'], {
					...env(override),
					HOME: homeDir,
					USERPROFILE: homeDir,
				});

				expect(result.exitCode).toBe(0);
				expect(result.stdout).toContain(
					`Removed legacy plugin config: ${join(homeOpencode, 'opencode-swarm.json')}`,
				);
				expect(existsSync(join(homeOpencode, 'opencode-swarm.json'))).toBe(
					false,
				);
			});
		}
	});
});
