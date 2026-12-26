/**
 * A workspace snapshot gives git 3 s, and a busy machine needs more. A git call
 * that runs out of time changes the outcome of a settlement handoff.
 */
import { _internals } from '../../../src/background/workspace-snapshot';

const LIMIT_MS = 30_000;

/** Raise the time limit of the sync and async snapshot git calls. */
export function raiseSnapshotGitLimit(): () => void {
	const { spawnSync, gitTimeoutMs } = _internals;
	_internals.gitTimeoutMs = LIMIT_MS;
	_internals.spawnSync = ((command, args, options) =>
		spawnSync(command, args, {
			...options,
			timeout: LIMIT_MS,
		})) as typeof spawnSync;
	return () => {
		_internals.spawnSync = spawnSync;
		_internals.gitTimeoutMs = gitTimeoutMs;
	};
}
