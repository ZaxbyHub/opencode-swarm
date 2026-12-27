/**
 * A migration holds its lock with a stale limit of 30 s, but an ordinary writer
 * takes a lock over that was not refreshed for 5 s. With the library default
 * (half of the stale limit) even a migration that only waits lost its lock.
 * What a migration does after a loss is tested in `migration-lock-owned`.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import properLockfile, { type LockOptions } from 'proper-lockfile';
import { transactKnowledge } from '../../../src/hooks/knowledge-store';
import { migrateKnowledgeFamily } from '../../../src/knowledge/family-migration';
import { migrateMemoryFamily } from '../../../src/memory/memory-family-migration';
import type { VettedMemoryRoot } from '../../../src/memory/storage-root';
import {
	lockfile,
	_internals as safeLockfile,
} from '../../../src/utils/safe-lockfile';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

let root: string;
let consoleWarn: ReturnType<typeof spyOn>;

beforeEach(() => {
	root = canonicalMkdtemp('migration-refresh-');
	consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	consoleWarn.mockRestore();
	removeTreeWithRetry(root);
});

test('the lock of a migration that waits is refreshed', async () => {
	const destination = path.join(root, 'shared');
	const source = path.join(root, 'local');
	fs.mkdirSync(source);
	// The migration holds the destination and tries for about 4 s to lock the
	// source. The first lock of a process also stamps its folder; this is it.
	const releaseSource = await lockfile.lock(source, { stale: 60_000 });
	const utimes = spyOn(safeLockfile.fs, 'utimes');
	try {
		await migrateKnowledgeFamily(destination, source);
		const refreshed = utimes.mock.calls.map(([folder]) => String(folder));
		expect(refreshed).toContain(`${destination}.lock`);
	} finally {
		utimes.mockRestore();
		await releaseSource();
	}
	expect(consoleWarn).not.toHaveBeenCalled();
}, 30_000);

test('each migration lock is refreshed before an ordinary writer can take it', async () => {
	const rootOf = (name: string): VettedMemoryRoot => ({
		kind: 'local',
		root: path.join(root, name, '.swarm'),
		directory: path.join(root, name),
	});
	const requested = new Map<string, LockOptions | undefined>();
	const lock = spyOn(properLockfile, 'lock').mockImplementation(
		async (target, options) => {
			requested.set(path.relative(root, target).replaceAll('\\', '/'), options);
			return async () => {};
		},
	);
	try {
		await migrateKnowledgeFamily(
			path.join(root, 'shared'),
			path.join(root, 'local'),
		);
		await migrateMemoryFamily(rootOf('shared-memory'), rootOf('local-memory'));
		await transactKnowledge(path.join(root, 'writer', 'k.jsonl'), () => null);
	} finally {
		lock.mockRestore();
	}

	// The limit that the refresh must stay below.
	expect(requested.get('writer')?.stale).toBe(5_000);
	requested.delete('writer');
	expect([...requested.keys()].sort()).toEqual([
		'local',
		'shared',
		'shared-memory/.swarm/memory',
	]);
	for (const [target, options] of requested) {
		expect({ target, stale: options?.stale, update: options?.update }).toEqual({
			target,
			stale: 30_000,
			update: 2_000,
		});
	}
});
