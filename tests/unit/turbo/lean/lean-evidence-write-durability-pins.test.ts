/**
 * Pins for the Lean Turbo evidence writer's durability and failure contract
 * (PR #4180 Stage B mutation pass). The sibling evidence-atomic-write test
 * covers the temp name and the Windows retry; these cover what it leaves
 * unobserved:
 *
 *  - the temp is created exclusively (`wx`) and is flushed (FileHandle.sync)
 *    BEFORE the rename publishes it;
 *  - the temp lives in the destination's own directory;
 *  - a successful write drops any cached text/parsed entry for the target;
 *  - a failed publish rejects, leaves the old destination intact, and leaves
 *    no temp residue;
 *  - a handle whose sync throws is closed by the failure path.
 *
 * Seams: atomic-write.ts `_internals.renameSync`, `node:fs/promises`
 * writeFile (spy) and the FileHandle prototype (spy). All restored in
 * afterEach. No mock.module.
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
		const spy = spyOn(fsp, 'writeFile');
		try {
			await writeLaneEvidence(tmpDir, PHASE, evidence('t1'));
			const tempWrites = spy.mock.calls.filter(([p]) =>
				path.basename(String(p)).startsWith('.tmp.'),
			);
			expect(tempWrites).toHaveLength(1);
			expect((tempWrites[0]?.[2] as { flag?: string }).flag).toBe('wx');
		} finally {
			spy.mockRestore();
		}
	});

	test('the temp is flushed to disk before the rename and lives beside its destination', async () => {
		const probe = await fsp.open(path.join(tmpDir, 'probe'), 'w');
		const proto = Object.getPrototypeOf(probe) as {
			sync: () => Promise<void>;
		};
		await probe.close();
		const events: string[] = [];
		const syncSpy = spyOn(proto, 'sync').mockImplementation(
			async function (this: { sync: unknown }) {
				events.push('sync');
			} as never,
		);
		let renameSrc = '';
		let renameDest = '';
		atomicWriteInternals.renameSync = ((src: string, dest: string) => {
			events.push('rename');
			renameSrc = src;
			renameDest = dest;
			return realRename(src, dest);
		}) as typeof atomicWriteInternals.renameSync;
		try {
			await writeLaneEvidence(tmpDir, PHASE, evidence('t1'));
		} finally {
			syncSpy.mockRestore();
		}
		expect(events).toEqual(['sync', 'rename']);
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

	test('a handle whose sync throws is closed and its temp removed', async () => {
		const probe = await fsp.open(path.join(tmpDir, 'probe'), 'w');
		const proto = Object.getPrototypeOf(probe) as {
			sync: () => Promise<void>;
			close: () => Promise<void>;
		};
		await probe.close();
		const realClose = proto.close;
		let closes = 0;
		const syncSpy = spyOn(proto, 'sync').mockImplementation((async () => {
			throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
		}) as never);
		const closeSpy = spyOn(proto, 'close').mockImplementation(function (
			this: unknown,
		) {
			closes++;
			return realClose.call(this);
		} as never);
		try {
			await expect(
				writeLaneEvidence(tmpDir, PHASE, evidence('t1')),
			).rejects.toThrow('simulated EIO');
		} finally {
			syncSpy.mockRestore();
			closeSpy.mockRestore();
		}
		expect(closes).toBe(1);
		expect(fs.readdirSync(dirFor(tmpDir))).toEqual([]);
	});
});
