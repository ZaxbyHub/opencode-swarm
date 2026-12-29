import type * as fs from 'node:fs';

export const WINDOWS_LOCK_RM_RETRY_DELAYS_MS = [50, 150, 350] as const;

function isWindowsLockErrno(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	// EFAULT: Bun reports it when another process has the directory open and does
	// not share reading. Bun also reports it for an invalid name; that error is
	// rethrown after the waits.
	return (
		code === 'EBUSY' ||
		code === 'EPERM' ||
		code === 'ENOTEMPTY' ||
		code === 'EFAULT'
	);
}

/**
 * Seams used by {@link removeDirWithWindowsLockRetry}. Each caller passes its
 * own module `_internals` object so tests can stub the module they exercise.
 */
export interface WindowsLockRetryDeps {
	readonly platform: string;
	readonly rmSync: typeof fs.rmSync;
	readonly collectGarbageBestEffort: () => void;
	readonly sleep: (ms: number) => Promise<void>;
}

/**
 * Remove a directory with a bounded Windows lock-error retry that
 * runs a best-effort GC before each retry (issue #3932 F-a): evicted SQLite
 * Statement wrappers in Bun can briefly keep `.swarm/swarm.db` locked on
 * Windows even after `closeProjectDb`.
 *
 * `isStillTrusted` is re-checked before EVERY attempt, so a directory that
 * stops being a safe removal target between retries (containment or marker
 * change) is never removed; it throws `untrustedMessage` instead. Non-lock
 * errors, non-Windows hosts, and an exhausted retry budget rethrow the last
 * `rmSync` error. A caller that removes many directories can pass a shorter
 * `retryDelaysMs`; an empty list means one attempt.
 */
export async function removeDirWithWindowsLockRetry(
	dirPath: string,
	isStillTrusted: () => boolean,
	untrustedMessage: string,
	deps: WindowsLockRetryDeps,
	retryDelaysMs: readonly number[] = WINDOWS_LOCK_RM_RETRY_DELAYS_MS,
): Promise<void> {
	for (let attempt = 0; ; attempt += 1) {
		if (!isStillTrusted()) {
			throw new Error(untrustedMessage);
		}
		try {
			deps.rmSync(dirPath, { recursive: true, force: true });
			return;
		} catch (error) {
			const delay = retryDelaysMs[attempt];
			if (
				deps.platform !== 'win32' ||
				!isWindowsLockErrno(error) ||
				delay === undefined
			) {
				throw error;
			}
			deps.collectGarbageBestEffort();
			await deps.sleep(delay);
		}
	}
}
