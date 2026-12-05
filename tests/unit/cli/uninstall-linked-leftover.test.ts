/**
 * uninstall --clean when live and legacy prompts directories are linked.
 *
 * These links connect two user-owned fixture paths. Cleanup must remove the
 * shared prompts target once and leave neither path present.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, symlinkSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliChildEnv } from '../../helpers/cli-child-env';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';
import {
	shortPathOf,
	tempVolumeHasShortNames,
} from '../../helpers/win-short-path';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const CLI_TIMEOUT_MS = 30_000;
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
const SHORT_NAMES_SUPPORTED = await tempVolumeHasShortNames();

async function runCLI(
	args: string[],
	env: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const childEnv = cliChildEnv(env);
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

describe('CLI uninstall --clean — linked live and leftover prompts', () => {
	let xdgHome: string;
	let hostDir: string;
	let pluginDir: string;

	beforeEach(async () => {
		xdgHome = canonicalMkdtemp('opencode-swarm-linked-xdg-');
		hostDir = canonicalMkdtemp('opencode-swarm-linked-host-');
		pluginDir = join(xdgHome, 'opencode');
		await mkdir(pluginDir, { recursive: true });
	});

	afterEach(() => {
		for (const dir of [xdgHome, hostDir]) {
			removeTreeWithRetry(dir);
		}
	});

	function env(): Record<string, string> {
		return {
			XDG_CONFIG_HOME: xdgHome,
			XDG_CACHE_HOME: join(xdgHome, 'cache'),
			OPENCODE_CONFIG_DIR: hostDir,
		};
	}

	function paths() {
		return {
			live: join(pluginDir, 'opencode-swarm'),
			leftover: join(hostDir, 'opencode-swarm'),
		};
	}

	test('live link to leftover prompts removes the shared target and link', async () => {
		// Before the fix, the live-path safety check refused this linked target;
		// the legacy pass removed it and left the live link dangling.
		const p = paths();
		await mkdir(p.leftover, { recursive: true });
		await writeFile(join(p.leftover, 'architect.md'), '# prompts\n');
		symlinkSync(p.leftover, p.live, DIR_LINK_TYPE);

		const result = await runCLI(['uninstall', '--clean'], env());

		expect(result.exitCode).toBe(0);
		expect(result.stdout).not.toContain('Refused to remove custom prompts');
		expect(existsSync(p.leftover)).toBe(false);
		expect(() => lstatSync(p.live)).toThrow();
	});

	test('reverse link from leftover to live prompts removes the target and link', async () => {
		// Before the fix, the live pass removed its directory and the legacy pass
		// skipped the now-dangling link, leaving it behind.
		const p = paths();
		await mkdir(p.live, { recursive: true });
		await writeFile(join(p.live, 'architect.md'), '# prompts\n');
		symlinkSync(p.live, p.leftover, DIR_LINK_TYPE);

		const result = await runCLI(['uninstall', '--clean'], env());

		expect(result.exitCode).toBe(0);
		expect(result.stdout).not.toContain('Refused to remove');
		expect(existsSync(p.live)).toBe(false);
		expect(() => lstatSync(p.leftover)).toThrow();
	});

	test.skipIf(!SHORT_NAMES_SUPPORTED)(
		'pairs a junction when the host root uses a short path',
		async () => {
			const p = paths();
			await mkdir(p.leftover, { recursive: true });
			await writeFile(join(p.leftover, 'architect.md'), '# prompts\n');
			symlinkSync(p.leftover, p.live, DIR_LINK_TYPE);
			const shortHost = await shortPathOf(hostDir);
			expect(shortHost.toLowerCase()).not.toBe(hostDir.toLowerCase());

			const result = await runCLI(['uninstall', '--clean'], {
				...env(),
				OPENCODE_CONFIG_DIR: shortHost,
			});

			expect(result.exitCode).toBe(0);
			expect(result.stdout).not.toContain('Refused to remove');
			expect(() => lstatSync(p.leftover)).toThrow();
			expect(() => lstatSync(p.live)).toThrow();
		},
	);
});
