/**
 * Windows 8.3 short-name helpers for tests that need a short-form alias of a
 * real path (e.g. `C:\Users\X\AppData\Local\Temp\OPCA06~1\opencode`).
 *
 * The JS `fs.realpathSync` keeps a short name as given while
 * `fs.realpathSync.native` expands it, so code that compares canonical paths
 * must be exercised with a short alias to prove it uses the native form.
 * Short names are a per-volume setting that is often disabled, so callers
 * skip on `tempVolumeHasShortNames() === false`.
 */
import { rmSync } from 'node:fs';
import { canonicalMkdtemp } from './tmpdir';

/**
 * The 8.3 short form of an existing path via cmd's `%~s` modifier. The path
 * is passed through the environment, never spliced into the command line.
 * Throws when cmd fails, times out or prints nothing, so a broken probe
 * fails the suite instead of silently skipping it. Async on purpose:
 * node:child_process spawnSync reported a spurious ETIMEDOUT under Bun once
 * other children had run in the same test process.
 */
export async function shortPathOf(target: string): Promise<string> {
	if (process.platform !== 'win32') return target;
	const proc = Bun.spawn(
		[
			'cmd.exe',
			'/d',
			'/s',
			'/c',
			'"for %I in ("%SHORT_TARGET%") do @echo %~sI"',
		],
		{
			env: { ...process.env, SHORT_TARGET: target },
			windowsVerbatimArguments: true,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'ignore',
			timeout: 10_000,
		},
	);
	try {
		const [exitCode, stdout] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
		]);
		const short = stdout.trim();
		if (exitCode !== 0 || short === '') {
			throw new Error(
				`8.3 short-name probe failed for ${target} (cmd exit ${exitCode})`,
			);
		}
		return short;
	} finally {
		try {
			proc.kill();
		} catch {}
	}
}

/**
 * True when the temp volume generates 8.3 short names (Windows only). A probe
 * that cannot run throws (see shortPathOf) rather than reporting false.
 */
export async function tempVolumeHasShortNames(): Promise<boolean> {
	if (process.platform !== 'win32') return false;
	const dir = canonicalMkdtemp('opencode-swarm-8dot3-probe-');
	try {
		return (await shortPathOf(dir)).toLowerCase() !== dir.toLowerCase();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
