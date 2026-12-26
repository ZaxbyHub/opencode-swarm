/**
 * A migration holds its lock with a stale limit of 30 s, but an ordinary writer
 * takes a lock over that was not refreshed for 5 s. The migration must refresh
 * often enough to see such a takeover before it writes the next files. With the
 * library default (half of the stale limit) it reported success and the row of
 * the writer was lost.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import properLockfile, { type LockOptions } from 'proper-lockfile';
import { transactKnowledge } from '../../../src/hooks/knowledge-store';
import { migrateKnowledgeFamily } from '../../../src/knowledge/family-migration';
import { MEMORY_FAMILY } from '../../../src/memory/memory-family-manifest';
import { migrateMemoryFamily } from '../../../src/memory/memory-family-migration';
import type { VettedMemoryRoot } from '../../../src/memory/storage-root';
import { _internals as atomicWrite } from '../../../src/utils/atomic-write';
import { lockfile } from '../../../src/utils/safe-lockfile';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const WRITER_STALE_MS = 5_000;
/** Longer than a 2 s refresh, much shorter than half of the 30 s stale limit. */
const BUSY_MS = 2_500;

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

const rootOf = (name: string): VettedMemoryRoot => ({
	kind: 'local',
	root: path.join(root, name, '.swarm'),
	directory: path.join(root, name),
});
const memoryDir = (name: string): string =>
	path.join(root, name, '.swarm', 'memory');

const entry = (id: string, lesson: string): object => ({
	id,
	tier: 'swarm',
	lesson,
	category: 'process',
	tags: [],
	scope: 'global',
	confidence: 0.5,
	status: 'candidate',
	confirmed_by: [],
	retrieval_outcomes: {},
	schema_version: 2,
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-01-01T00:00:00.000Z',
});

function append(file: string, row: object): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

const idsOf = (file: string): string[] =>
	fs
		.readFileSync(file, 'utf-8')
		.split('\n')
		.filter(Boolean)
		.map((line) => (JSON.parse(line) as { id: string }).id)
		.sort();

/** Blocks the event loop like a long synchronous merge does. */
const block = (ms: number): void => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Run `migrate`. When it saves its first file, the event loop is busy for
 * BUSY_MS, and a second holder then takes the lock over with the real library,
 * runs `peer` and releases. Returns the files that the migration saved.
 */
async function takenOverAtFirstWrite(
	destination: string,
	migrate: () => Promise<unknown>,
	peer: () => void,
): Promise<{ saved: string[]; error: unknown }> {
	const rename = atomicWrite.renameSync;
	const saved: string[] = [];
	let error: unknown;
	atomicWrite.renameSync = (from, to) => {
		rename(from, to);
		saved.push(path.basename(to));
		if (saved.length > 1) {
			// Time for the refresh `stat`, whose result comes from another thread.
			block(20);
			return;
		}
		block(BUSY_MS);
		// Not refreshed for longer than the writer waits.
		const old = new Date('2020-01-01T00:00:00.000Z');
		fs.utimesSync(`${destination}.lock`, old, old);
		const release = lockfile.lockSync(destination, {
			stale: WRITER_STALE_MS,
			realpath: false,
		});
		peer();
		release();
	};
	try {
		await migrate().catch((reason) => {
			error = reason;
		});
	} finally {
		atomicWrite.renameSync = rename;
	}
	return { saved, error };
}

describe('a writer takes the lock of a busy migration over', () => {
	test('the knowledge migration stops and the row of the writer stays', async () => {
		const destination = path.join(root, 'shared');
		const source = path.join(root, 'local');
		const store = path.join(destination, 'knowledge.jsonl');
		append(store, entry('dest', 'Pin the compiler version in every build.'));
		append(
			path.join(source, 'knowledge.jsonl'),
			entry('src', 'Rotate access tokens after an incident.'),
		);

		const { saved, error } = await takenOverAtFirstWrite(
			destination,
			() => migrateKnowledgeFamily(destination, source),
			() => append(store, entry('peer', 'Measure latency before tuning.')),
		);

		expect(idsOf(store)).toEqual(['dest', 'peer']);
		expect(error).toMatchObject({ code: 'ECOMPROMISED' });
		expect(saved).not.toContain('knowledge.jsonl');

		// `/swarm link` keeps the old pointer after a failure and can run again.
		await migrateKnowledgeFamily(destination, source);
		expect(idsOf(store)).toEqual(['dest', 'peer', 'src']);
	}, 30_000);

	test('the memory migration stops before the last file', async () => {
		const files = MEMORY_FAMILY.filter(
			(member) => member.mergeStrategy === 'append-union',
		).map((member) => member.filename);
		for (const file of files) {
			append(path.join(memoryDir('local'), file), { id: `src-${file}` });
		}

		const { saved, error } = await takenOverAtFirstWrite(
			memoryDir('shared'),
			() => migrateMemoryFamily(rootOf('shared'), rootOf('local')),
			() => {},
		);

		expect(error).toMatchObject({ code: 'ECOMPROMISED' });
		expect(saved[0]).toBe(files[0]);
		expect(saved).not.toContain(files.at(-1));
	}, 30_000);
});

test('each migration lock is refreshed before an ordinary writer can take it', async () => {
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
	expect(requested.get('writer')?.stale).toBe(WRITER_STALE_MS);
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
