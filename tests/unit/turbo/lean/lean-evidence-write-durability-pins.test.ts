/**
 * Pins for the Lean Turbo evidence writer's durability and failure contract
 * (PR #4180 Stage B mutation pass). The sibling evidence-atomic-write test
 * covers the temp name and the Windows retry; these cover what it leaves
 * unobserved:
 *
 *  - the temp is created exclusively (`wx`) and is fsync'd BEFORE the rename
 *    publishes it;
 *  - the temp lives in the destination's own directory;
 *  - a successful write drops any cached text/parsed entry for the target;
 *  - a failed publish rejects, leaves the old destination intact, and leaves
 *    no temp residue;
 *  - a write failure closes the temp handle and removes the temp.
 *
 * #4240: writeLaneEvidence publishes through the canonical any-root atomic
 * writer (src/utils/atomic-write.ts) via writeAuthenticatedRecord. That writer
 * uses synchronous fds (fs.openSync 'wx' + _internals.writeSync/fsyncSync +
 * renameSyncWithRetry) instead of a FileHandle, and commits a second
 * hive-resident head write. The pins below observe the canonical seams.
 *
 * Seams: atomic-write.ts `_internals.{writeSync,fsyncSync,renameSync}`,
 * `node:fs` openSync/closeSync (spy). All restored in afterEach. No mock.module.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import {
	type LaneEvidence,
	readLaneEvidence,
	writeLaneEvidence,
} from '../../../../src/turbo/lean/evidence';
import { _internals as atomicWriteInternals } from '../../../../src/utils/atomic-write';
import {
	getSwarmArtifactCacheStats,
	readCachedTextFile,
	resetSwarmArtifactCache,
} from '../../../../src/utils/swarm-artifact-cache';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';

const PHASE = 1;
const evidence = (task: string): LaneEvidence => ({
	laneId: 'lane-pin',
	taskIds: [task],
	files: [],
	status: 'completed',
});

function dirFor(root: string): string {
	return path.join(root, '.swarm', 'evidence', String(PHASE), 'lean-turbo');
}

describe('Lean evidence writer durability pins', () => {
	let tmpDir: string;
	const realRename = atomicWriteInternals.renameSync;

	beforeEach(() => {
		resetSwarmArtifactCache();
		tmpDir = canonicalMkdtemp('lean-evidence-pin-');
	});

	afterEach(() => {
		atomicWriteInternals.renameSync = realRename;
		resetSwarmArtifactCache();
		safeRmRecursive(tmpDir);
	});

	test('temp is created with the exclusive wx flag', async () => {
		const openSpy = spyOn(fs, 'openSync');
		try {
			await writeLaneEvidence(tmpDir, PHASE, evidence('t1'));
			const wxOpens = openSpy.mock.calls
				.map(([p, flag]) => ({ path: String(p), flag }))
				.filter((c) => c.flag === 'wx');
			// The lane record and its authenticated head are each published from
			// an exclusively-created temp; the record temp sits in the evidence
			// directory and is derived from the destination basename.
			expect(wxOpens.length).toBeGreaterThanOrEqual(1);
			const recordTemp = wxOpens
				.map((c) => c.path)
				.find((p) => p.startsWith(path.join(dirFor(tmpDir), 'lane-pin.json.')));
			expect(recordTemp).toBeDefined();
		} finally {
			openSpy.mockRestore();
		}
	});

	test('the temp is flushed to disk before the rename and lives beside its destination', async () => {
		const events: string[] = [];
		const realFsync = atomicWriteInternals.fsyncSync;
		let renameSrc = '';
		let renameDest = '';
		atomicWriteInternals.fsyncSync = ((fd: number) => {
			events.push('fsync');
			return realFsync(fd);
		}) as typeof atomicWriteInternals.fsyncSync;
		atomicWriteInternals.renameSync = ((src: string, dest: string) => {
			events.push('rename');
			if (!renameSrc) {
				renameSrc = src;
				renameDest = dest;
			}
			return realRename(src, dest);
		}) as typeof atomicWriteInternals.renameSync;
		try {
			await writeLaneEvidence(tmpDir, PHASE, evidence('t1'));
		} finally {
			atomicWriteInternals.fsyncSync = realFsync;
			atomicWriteInternals.renameSync = realRename;
		}
		// The record's fsync (durability) precedes its rename publication.
		expect(events[0]).toBe('fsync');
		expect(events).toContain('rename');
		expect(path.dirname(renameSrc)).toBe(path.dirname(renameDest));
		expect(path.dirname(renameDest)).toBe(dirFor(tmpDir));
	});

	test('a successful write drops the cached text entry for the target', async () => {
		await writeLaneEvidence(tmpDir, PHASE, evidence('before'));
		const target = path.join(dirFor(tmpDir), 'lane-pin.json');
		const cachedBefore = await readCachedTextFile(target, () =>
			fsp.readFile(target, 'utf-8'),
		);
		expect(cachedBefore).toContain('before');
		expect(getSwarmArtifactCacheStats().textEntryCount).toBe(1);

		await writeLaneEvidence(tmpDir, PHASE, evidence('after'));

		expect(getSwarmArtifactCacheStats().textEntryCount).toBe(0);
	});

	test('a failed publish rejects, keeps the old destination, and leaves no temp', async () => {
		await writeLaneEvidence(tmpDir, PHASE, evidence('original'));
		atomicWriteInternals.renameSync = (() => {
			throw Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' });
		}) as typeof atomicWriteInternals.renameSync;

		await expect(
			writeLaneEvidence(tmpDir, PHASE, evidence('replacement')),
		).rejects.toThrow('simulated disk full');

		atomicWriteInternals.renameSync = realRename;
		expect(fs.readdirSync(dirFor(tmpDir))).toEqual(['lane-pin.json']);
		expect(
			(await readLaneEvidence(tmpDir, PHASE, 'lane-pin'))?.taskIds,
		).toEqual(['original']);
	});

	test('a write failure closes the temp handle and removes the temp', async () => {
		const realWrite = atomicWriteInternals.writeSync;
		const realClose = fs.closeSync;
		let closes = 0;
		const closeSpy = spyOn(fs, 'closeSync').mockImplementation(((
			fd: number,
		) => {
			closes++;
			return realClose(fd);
		}) as typeof fs.closeSync);
		atomicWriteInternals.writeSync = (() => {
			throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
		}) as typeof atomicWriteInternals.writeSync;
		try {
			await expect(
				writeLaneEvidence(tmpDir, PHASE, evidence('t1')),
			).rejects.toThrow('simulated EIO');
		} finally {
			atomicWriteInternals.writeSync = realWrite;
			closeSpy.mockRestore();
		}
		// The failed write closed its temp fd and cleaned up its own temp; nothing
		// was published into the evidence directory.
		expect(closes).toBeGreaterThanOrEqual(1);
		expect(fs.readdirSync(dirFor(tmpDir))).toEqual([]);
	});
});
