/**
 * A migration reads the destination, merges, and then replaces the files. A
 * writer that takes the lock over in between must not lose its row: the
 * migration looks at the lock folder directly before each rename and stops.
 * No test here depends on the time of a refresh.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { KNOWLEDGE_FAMILY } from '../../../src/knowledge/family-manifest';
import { migrateKnowledgeFamily } from '../../../src/knowledge/family-migration';
import { MEMORY_FAMILY } from '../../../src/memory/memory-family-manifest';
import {
	_internals as memoryMigration,
	migrateMemoryFamily,
} from '../../../src/memory/memory-family-migration';
import type { VettedMemoryRoot } from '../../../src/memory/storage-root';
import { _internals as atomicWrite } from '../../../src/utils/atomic-write';
import { refreshInOneStep, takeOverLock } from '../../helpers/lock-takeover';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const LOST = { code: 'ECOMPROMISED' };
const PEER_ROW = '{"id":"peer"}\n';

/** The file that adds counters up is saved last and is not checked, on purpose. */
const KNOWLEDGE_FILES = [
	...KNOWLEDGE_FAMILY.filter(({ mergeStrategy }) =>
		mergeStrategy.startsWith('append'),
	).map(({ filename }) => filename),
	'knowledge.jsonl',
];
const MEMORY_FILES = MEMORY_FAMILY.filter(
	({ mergeStrategy }) => mergeStrategy === 'append-union',
).map(({ filename }) => filename);

let root: string;
let consoleWarn: ReturnType<typeof spyOn>;
let restoreRefresh: () => void;
const { randomSuffix, renameSync } = atomicWrite;
const { lockfile: memoryLockfile } = memoryMigration;

beforeEach(() => {
	root = canonicalMkdtemp('migration-owned-');
	consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
	restoreRefresh = refreshInOneStep();
});

afterEach(() => {
	Object.assign(atomicWrite, { randomSuffix, renameSync });
	memoryMigration.lockfile = memoryLockfile;
	restoreRefresh();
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

function seed(file: string, row: object): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(row)}\n`);
}

const idsOf = (file: string): string[] =>
	fs
		.readFileSync(file, 'utf-8')
		.split('\n')
		.filter(Boolean)
		.map((line) => (JSON.parse(line) as { id: string }).id)
		.sort();

/**
 * A second holder takes the lock over when the migration starts to write the
 * file number `count`: it has read the destination and passed the first check.
 * It adds a row to this file, and with `keep` it still has the lock at the end.
 * Returns what the migration saved and started.
 */
async function takenOverBeforeRename(
	count: number,
	destination: string,
	migrate: () => Promise<unknown>,
	{ keep = false }: { keep?: boolean } = {},
): Promise<{
	saved: string[];
	started: number;
	error: unknown;
	releasePeer: () => void;
}> {
	let releasePeer = (): void => {};
	const files = destination.endsWith('memory') ? MEMORY_FILES : KNOWLEDGE_FILES;
	const file = path.join(destination, files[count - 1]);
	const saved: string[] = [];
	let started = 0;
	let error: unknown;
	atomicWrite.randomSuffix = () => {
		if (++started === count) {
			releasePeer = takeOverLock(
				destination,
				() => fs.appendFileSync(file, PEER_ROW),
				{ keep },
			);
		}
		return randomSuffix();
	};
	atomicWrite.renameSync = (from, to) => {
		renameSync(from, to);
		saved.push(path.basename(to));
	};
	await migrate().catch((reason) => {
		error = reason;
	});
	Object.assign(atomicWrite, { randomSuffix, renameSync });
	return { saved, started, error, releasePeer };
}

describe('a knowledge migration', () => {
	const entry = (id: string, lesson: string): object => ({ id, lesson });
	let destination: string;
	let source: string;
	beforeEach(() => {
		destination = path.join(root, 'shared');
		source = path.join(root, 'local');
		seed(
			path.join(destination, 'knowledge.jsonl'),
			entry('dest', 'Pin the compiler version in every build.'),
		);
		seed(
			path.join(source, 'knowledge.jsonl'),
			entry('src', 'Rotate access tokens after an incident.'),
		);
	});

	test.each(
		KNOWLEDGE_FILES,
	)('does not replace %s after a takeover', async (filename) => {
		const count = KNOWLEDGE_FILES.indexOf(filename) + 1;
		const { saved, error } = await takenOverBeforeRename(
			count,
			destination,
			() => migrateKnowledgeFamily(destination, source),
		);
		expect(error).toMatchObject(LOST);
		expect(saved).toEqual(KNOWLEDGE_FILES.slice(0, count - 1));
		expect(
			fs.readFileSync(path.join(destination, filename), 'utf-8'),
		).toEndWith(PEER_ROW);
		expect(
			fs.readdirSync(destination).filter((name) => name.endsWith('.tmp')),
		).toEqual([]);
	});

	// Above, the lock folder is gone again. Here only its stamp shows the loss.
	test('stops while the second holder still has the lock', async () => {
		const { saved, error, releasePeer } = await takenOverBeforeRename(
			1,
			destination,
			() => migrateKnowledgeFamily(destination, source),
			{ keep: true },
		);
		expect(error).toMatchObject(LOST);
		expect(saved).toEqual([]);
		expect(
			fs.readFileSync(path.join(destination, KNOWLEDGE_FILES[0]), 'utf-8'),
		).toBe(PEER_ROW);
		expect(fs.existsSync(`${destination}.lock`)).toBe(true);
		releasePeer();
	});

	test('does not start the next file after a takeover', async () => {
		let started = 0;
		atomicWrite.randomSuffix = () => {
			started++;
			return randomSuffix();
		};
		atomicWrite.renameSync = (from, to) => {
			renameSync(from, to);
			takeOverLock(destination);
		};
		await expect(
			migrateKnowledgeFamily(destination, source),
		).rejects.toMatchObject(LOST);
		expect(started).toBe(1);
	});

	test('can run again and then has the rows of both', async () => {
		const store = path.join(destination, 'knowledge.jsonl');
		await takenOverBeforeRename(KNOWLEDGE_FILES.length, destination, () =>
			migrateKnowledgeFamily(destination, source),
		);
		// The short row of the peer has no lesson, which the store needs.
		fs.writeFileSync(
			store,
			fs
				.readFileSync(store, 'utf-8')
				.replace(
					PEER_ROW,
					`${JSON.stringify(entry('peer', 'Measure latency first.'))}\n`,
				),
		);
		await migrateKnowledgeFamily(destination, source);
		expect(idsOf(store)).toEqual(['dest', 'peer', 'src']);
	});
});

describe('a memory migration', () => {
	const row = (id: string): object => ({
		id,
		memoryId: `memory-of-${id}`,
		generation: 'one',
		outcome: { outcome: 'useful', at: '2026-01-01T00:00:00.000Z' },
		anchors: [],
	});
	const migrate = () => migrateMemoryFamily(rootOf('shared'), rootOf('local'));
	let destination: string;
	beforeEach(() => {
		destination = memoryDir('shared');
		for (const filename of MEMORY_FILES) {
			seed(path.join(destination, filename), row('dest'));
			seed(path.join(memoryDir('local'), filename), row('src'));
		}
	});

	test.each(
		MEMORY_FILES,
	)('does not replace %s after a takeover', async (filename) => {
		const count = MEMORY_FILES.indexOf(filename) + 1;
		const { saved, error } = await takenOverBeforeRename(
			count,
			destination,
			migrate,
		);
		expect(error).toMatchObject(LOST);
		expect(saved).toEqual(MEMORY_FILES.slice(0, count - 1));
		expect(idsOf(path.join(destination, filename))).toEqual(['dest', 'peer']);
	});

	test('does not start a member after a takeover', async () => {
		// `memory.db` is the first member and has no check after its start.
		fs.writeFileSync(path.join(memoryDir('local'), 'memory.db'), '');
		memoryMigration.lockfile = {
			lock: async (target, options) => {
				const release = await memoryLockfile.lock(target, options);
				takeOverLock(target);
				return release;
			},
		};
		const before = fs.readdirSync(destination);
		await expect(migrate()).rejects.toMatchObject(LOST);
		expect(fs.readdirSync(destination)).toEqual(before);
	});

	test('without a takeover saves every file', async () => {
		await migrate();
		for (const filename of MEMORY_FILES) {
			expect(idsOf(path.join(destination, filename))).toEqual(['dest', 'src']);
		}
	});
});
