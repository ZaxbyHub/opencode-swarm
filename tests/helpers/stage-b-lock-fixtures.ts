import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

// #4240 R49: shared helpers for the SQLite held-transaction lock tests. The
// lock is a per-binding SQLite database; mutual exclusion is proven by driving
// the real wrappers from a second process (a child bun process inherits the
// isolated env, so it resolves the same lock database) and by holding a
// transaction open across an awaitable gate.

/** Absolute path to the authenticated-file module, for child-process scripts. */
export function authenticatedFileTs(): string {
	return path.resolve(
		import.meta.dirname,
		'../../src/evidence/authenticated-file.ts',
	);
}

/** Write a child lock script under `dir` and return its path. */
export function writeLockChild(
	dir: string,
	name: string,
	body: string,
): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, body);
	return file;
}

/** Run a bun child synchronously under the current (isolated) env. */
export function runLockChildSync(
	file: string,
	args: string[],
	timeoutMs = 15_000,
): { status: number | null; stdout: string; stderr: string } {
	const r = spawnSync(process.execPath, [file, ...args], {
		env: { ...process.env },
		timeout: timeoutMs,
		encoding: 'utf8',
	});
	return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Minimal child handle the reaping helpers operate on. */
export interface LockChild {
	exitCode: number | null;
	signalCode: string | null;
	kill(): void;
	once(ev: 'exit' | 'error', cb: () => void): void;
	/**
	 * #4240 R50: the spawn 'error' already emitted, if any. Retained so a cleanup
	 * path that registers its listener AFTER the error fired still observes it.
	 */
	spawnError(): Error | null;
}

/**
 * Spawn a bun child asynchronously under the current (isolated) env, BOUNDED: a
 * kill timer fires after `timeoutMs` so a stuck child cannot outlive the test,
 * and the timer is cleared when the child exits. A spawn failure is RETAINED on
 * the handle (spawnError) instead of crashing the test as an unhandled event, so
 * awaitChildExit/terminateChild observe it even if it fired before they
 * registered. Callers must still `terminateChild` in a `finally` so a failed
 * assertion cannot leak the child.
 */
export function spawnLockChild(
	file: string,
	args: string[],
	timeoutMs = 10_000,
): LockChild {
	const child = spawn(process.execPath, [file, ...args], {
		env: { ...process.env },
		stdio: 'ignore',
	});
	const timer = setTimeout(() => child.kill(), timeoutMs);
	timer.unref();
	let spawnError: Error | null = null;
	child.once('error', (error) => {
		spawnError = error;
		clearTimeout(timer);
	});
	child.once('exit', () => clearTimeout(timer));
	return {
		get exitCode() {
			return child.exitCode;
		},
		get signalCode() {
			return child.signalCode;
		},
		kill: () => child.kill(),
		once: (ev, cb) => child.once(ev, cb),
		spawnError: () => spawnError,
	};
}

/**
 * Await a child's termination, bounded. Resolves true if the child exited, false
 * (after killing it) on timeout or a spawn 'error' — including an error that was
 * already emitted before this call registered its listener. Safe to call when
 * the child already exited.
 */
export async function awaitChildExit(
	child: LockChild,
	timeoutMs = 5_000,
): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	if (child.spawnError() !== null) return false;
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			child.kill();
			resolve(false);
		}, timeoutMs);
		timer.unref();
		child.once('exit', () => {
			clearTimeout(timer);
			resolve(true);
		});
		child.once('error', () => {
			clearTimeout(timer);
			resolve(false);
		});
	});
}

/**
 * Terminate and REAP a child, bounded: kill it (if still running) then await its
 * termination so cleanup never races ahead of the process dying. Throws if the
 * child is still alive (or a spawn error was emitted) after the bound, so a
 * cleanup path can never silently succeed without observing termination. Safe on
 * the success path (a child that already exited returns immediately).
 */
export async function terminateChild(
	child: LockChild,
	timeoutMs = 2_000,
): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill();
	const terminated = await awaitChildExit(child, timeoutMs);
	if (!terminated) {
		const spawnError = child.spawnError();
		throw new Error(
			spawnError
				? `terminateChild: spawn failed: ${spawnError.message}`
				: 'terminateChild: child did not terminate within the bound',
		);
	}
}

/** Poll until `predicate` is true or the deadline passes; throws on timeout. */
export async function waitFor(
	predicate: () => boolean,
	timeoutMs = 8_000,
	stepMs = 20,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, stepMs));
	}
	throw new Error('waitFor: timed out');
}
