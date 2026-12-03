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
import { existsSync, symlinkSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliChildEnv } from '../../helpers/cli-child-env';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const CLI_TIMEOUT_MS = 30_000;
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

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

		test('a plugin-dir prompts link into the host dir is refused (no cross-root binding)', async () => {
			const p = paths();
			await mkdir(p.legacyPrompts, { recursive: true });
			await writeFile(join(p.legacyPrompts, 'keep.md'), '# keep\n');
			// <plugin dir>/opencode-swarm -> <host dir>/opencode-swarm: a valid
			// prompts dir, but under the WRONG root for the plugin-dir target.
			symlinkSync(p.legacyPrompts, p.prompts, DIR_LINK_TYPE);

			const result = await runCLI(['uninstall', '--clean'], env());

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain('Refused to remove custom prompts');
			// The legacy pass then removes the real host-dir directory under its
			// own root, which is the correct binding for it.
			expect(result.stdout).toContain('Removed legacy custom prompts');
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
});
