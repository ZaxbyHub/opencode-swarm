import { spawn, spawnSync } from 'node:child_process';
import type * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPOSITORY_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../..',
);

export const AUTO_HOME_ROOT = '/home';

/**
 * The CI Mac pool is the only known host with the auto_home trigger. Inspect
 * the mount table without resolving or traversing /home, which could activate
 * the very mount these tests cover. A missing mount is an ordinary skip. An
 * unreadable or timed-out probe is an error so it cannot masquerade as a skip.
 */
export function hasAutoHomeMount(): boolean {
	const requireMount =
		process.env.SWARM_REQUIRE_AUTO_HOME === '1' ||
		(process.platform === 'darwin' && process.env.CI === 'true');
	if (process.platform !== 'darwin') {
		if (requireMount) {
			throw new Error('Expected a macOS runner with the auto_home mount');
		}
		return false;
	}

	const result = spawnSync('/sbin/mount', [], {
		cwd: REPOSITORY_ROOT,
		encoding: 'utf8',
		maxBuffer: 64 * 1024,
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 5_000,
	});
	if (result.error) {
		throw new Error(
			`Could not inspect the autofs mount table: ${result.error.message}`,
		);
	}
	if (result.status !== 0) {
		throw new Error(
			`Could not inspect the autofs mount table (exit ${result.status}): ${result.stderr.slice(0, 512)}`,
		);
	}

	const found = result.stdout.split('\n').some((line) => {
		return (
			line.includes('auto_home') &&
			/\bon (?:\/home|\/System\/Volumes\/Data\/home) \(autofs(?:,|\))/.test(
				line,
			)
		);
	});
	if (!found && requireMount) {
		throw new Error('Expected the auto_home mount on the self-hosted Mac pool');
	}
	return found;
}

export function sourceModuleUrl(relativePath: string): string {
	return pathToFileURL(path.join(REPOSITORY_ROOT, relativePath)).href;
}

type SyntheticEntry =
	| { kind: 'directory' }
	| { kind: 'file' }
	| { kind: 'symlink'; target: string };

export function createSyntheticAutoHomeFilesystem() {
	const entries = new Map<string, SyntheticEntry>([
		['/', { kind: 'directory' }],
		['/System', { kind: 'directory' }],
		['/System/Volumes', { kind: 'directory' }],
		['/System/Volumes/Data', { kind: 'directory' }],
		['/System/Volumes/Data/home', { kind: 'directory' }],
		['/System/Volumes/Data/home/agent', { kind: 'directory' }],
		['/System/Volumes/Data/home/agent/ordinary-file', { kind: 'file' }],
		['/home', { kind: 'symlink', target: '/System/Volumes/Data/home' }],
	]);
	const calls = { lstat: [] as string[], readlink: [] as string[] };
	let forbiddenRealpathCalls = 0;
	const base = {
		lstatSync(input: fs.PathLike) {
			const name = String(input);
			calls.lstat.push(name);
			const entry = entries.get(name);
			if (!entry) {
				const error = Object.assign(new Error(`ENOENT: ${name}`), {
					code: 'ENOENT',
				});
				throw error;
			}
			return {
				isDirectory: () => entry.kind === 'directory',
				isSymbolicLink: () => entry.kind === 'symlink',
			} as fs.Stats;
		},
		readlinkSync(input: fs.PathLike) {
			const name = String(input);
			calls.readlink.push(name);
			const entry = entries.get(name);
			if (entry?.kind !== 'symlink') {
				const error = Object.assign(new Error(`EINVAL: ${name}`), {
					code: 'EINVAL',
				});
				throw error;
			}
			return entry.target;
		},
	};
	const filesystem = new Proxy(base, {
		get(target, property, receiver) {
			if (property === 'realpathSync' || property === 'realpathSyncNative') {
				forbiddenRealpathCalls++;
				throw new Error('realpath is forbidden for the synthetic automount');
			}
			return Reflect.get(target, property, receiver);
		},
	}) as unknown as Pick<typeof fs, 'lstatSync' | 'readlinkSync'>;

	return {
		filesystem,
		calls,
		get forbiddenRealpathCalls() {
			return forbiddenRealpathCalls;
		},
	};
}

export interface BoundedChildResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	ready: boolean;
	elapsedAfterReadyMs: number | null;
}

/**
 * Run a small Bun child, beginning the acceptance clock at its READY marker.
 * The child is isolated in its own process group so timeout cleanup kills the
 * entire test process tree and the helper waits for its close event.
 */
export function runBoundedBunChild(
	source: string,
	deadlineMs = 5_000,
): Promise<BoundedChildResult> {
	const child = spawn(process.execPath, ['-e', source], {
		cwd: REPOSITORY_ROOT,
		detached: process.platform !== 'win32',
		stdio: ['ignore', 'pipe', 'pipe'],
		windowsHide: true,
	});

	return new Promise((resolve) => {
		let stdout = '';
		let stderr = '';
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let readyAt: number | null = null;
		let timedOut = false;
		let outputExceeded = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let settleTimer: ReturnType<typeof setTimeout> | undefined;
		let settled = false;
		let terminating = false;
		let observedExitCode: number | null = null;
		let observedSignal: NodeJS.Signals | null = null;

		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (settleTimer) clearTimeout(settleTimer);
			if (timedOut || outputExceeded) {
				child.stdout.destroy();
				child.stderr.destroy();
			}
			resolve({
				stdout: outputExceeded
					? `${stdout.slice(0, 16 * 1024)}\nOUTPUT_LIMIT_EXCEEDED`
					: stdout,
				stderr: stderr.slice(0, 16 * 1024),
				exitCode: outputExceeded ? null : observedExitCode,
				signal: observedSignal,
				timedOut,
				ready: readyAt !== null,
				elapsedAfterReadyMs: readyAt === null ? null : Date.now() - readyAt,
			});
		};

		const terminateChildGroup = () => {
			if (terminating) return;
			terminating = true;
			try {
				if (process.platform === 'win32' && child.pid !== undefined) {
					const result = spawnSync(
						'taskkill.exe',
						['/PID', String(child.pid), '/T', '/F'],
						{
							cwd: REPOSITORY_ROOT,
							stdio: ['ignore', 'pipe', 'pipe'],
							encoding: 'utf8',
							timeout: 2_000,
							maxBuffer: 16 * 1024,
							windowsHide: true,
						},
					);
					if (result.error && result.error.code !== 'ETIMEDOUT') {
						stderr = `${stderr}\n${result.error.message}`.slice(0, 16 * 1024);
					}
					// Do not wait indefinitely for close if a descendant retained a pipe.
					settleTimer = setTimeout(finish, 1_000);
				} else if (child.pid !== undefined) {
					process.kill(-child.pid, 'SIGKILL');
				}
			} catch {
				// The child may have exited between the deadline and this signal.
				if (process.platform === 'win32') {
					settleTimer = setTimeout(finish, 1_000);
				}
			}
			try {
				child.kill('SIGKILL');
			} catch {
				// The child may have exited during tree cleanup.
			}
		};

		const armTimer = (milliseconds: number) => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				timedOut = true;
				terminateChildGroup();
			}, milliseconds);
		};

		const append = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
			if (stream === 'stdout') {
				stdoutBytes += chunk.byteLength;
				if (stdoutBytes <= 16 * 1024) stdout += chunk.toString('utf8');
			} else {
				stderrBytes += chunk.byteLength;
				if (stderrBytes <= 16 * 1024) stderr += chunk.toString('utf8');
			}
			if (stdoutBytes > 16 * 1024 || stderrBytes > 16 * 1024) {
				outputExceeded = true;
				terminateChildGroup();
			}
		};

		child.stdout.on('data', (chunk: Buffer) => {
			append('stdout', chunk);
			if (readyAt === null && stdout.includes('READY\n')) {
				readyAt = Date.now();
				armTimer(deadlineMs);
			}
		});
		child.stderr.on('data', (chunk: Buffer) => append('stderr', chunk));
		armTimer(15_000);
		child.once('exit', (exitCode, signal) => {
			observedExitCode = exitCode;
			observedSignal = signal;
		});
		child.once('close', (exitCode, signal) => {
			observedExitCode = exitCode;
			observedSignal = signal;
			finish();
		});
		child.once('error', (error) => {
			stderr = `${stderr}\n${error.message}`.slice(0, 16 * 1024);
			terminateChildGroup();
		});
	});
}
