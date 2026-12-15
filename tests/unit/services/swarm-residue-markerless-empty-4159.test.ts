import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	quarantineSwarmResidue,
	rollbackResidueQuarantine,
} from '../../../src/services/swarm-residue.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

async function createMarkerlessGeneratedBatch() {
	const project = canonicalMkdtemp('swarm-residue-markerless-4159-');
	const realQueryTracked = _internals.queryTracked;
	const realBeforeFinal = _internals.beforeFinalBatchRmdir;
	try {
		const swarm = path.join(project, '.swarm');
		fs.mkdirSync(path.join(swarm, 'quarantine'), { recursive: true });
		_internals.queryTracked = () => ({ tracked: new Set() });
		fs.writeFileSync(path.join(swarm, 'plan.json'), '{}');
		const residue = path.join(swarm, `plan.json.${'f'.repeat(32)}.tmp`);
		fs.writeFileSync(residue, 'recoverable payload');
		fs.utimesSync(residue, 1, 1);

		const quarantined = await quarantineSwarmResidue(project);
		expect(quarantined.quarantined).toBe(1);
		expect(quarantined.batchRelDir).toBeDefined();
		const batchRelDir = quarantined.batchRelDir!;
		const batchAbs = path.join(swarm, batchRelDir);
		const batchId = path.basename(batchAbs);
		const marker = path.join(batchAbs, 'rollback.drained');
		const lateContent = path.join(batchAbs, 'operator-late.txt');

		// Force the cleanup path after its manifests and marker are unlinked.
		// The injected failure makes cleanup restore the drained marker; removing
		// that marker below models a crash/failure during marker restoration.
		_internals.beforeFinalBatchRmdir = () => {
			fs.writeFileSync(lateContent, 'late bytes');
			throw Object.assign(new Error('simulated final rmdir failure'), {
				code: 'EBUSY',
			});
		};
		const first = await rollbackResidueQuarantine(project, batchId);
		expect(first.drained).toBe(true);
		expect(fs.existsSync(marker)).toBe(true);
		expect(fs.existsSync(path.join(batchAbs, 'manifest.json'))).toBe(false);
		_internals.beforeFinalBatchRmdir = realBeforeFinal;

		fs.rmSync(lateContent);
		fs.rmSync(marker);
		return { project, batchAbs, batchRelDir };
	} catch (error) {
		fs.rmSync(project, { recursive: true, force: true });
		throw error;
	} finally {
		_internals.queryTracked = realQueryTracked;
		_internals.beforeFinalBatchRmdir = realBeforeFinal;
	}
}

describe('markerless generated batch cleanup — regression (F-2)', () => {
	test('default rollback finishes an empty generated batch after marker loss', async () => {
		// Before the fix, the empty generated batch had no readable manifest and
		// default rollback threw instead of completing interrupted cleanup.
		const { project, batchAbs, batchRelDir } =
			await createMarkerlessGeneratedBatch();
		try {
			const retried = await rollbackResidueQuarantine(project);
			expect(retried).toMatchObject({
				batchRelDir,
				drained: true,
				nothingToRestore: true,
				batchDirRetained: false,
			});
			expect(fs.existsSync(batchAbs)).toBe(false);
		} finally {
			fs.rmSync(project, { recursive: true, force: true });
		}
	});

	test('default rollback preserves a nonempty markerless batch', async () => {
		const { project, batchAbs } = await createMarkerlessGeneratedBatch();
		try {
			const foreign = path.join(batchAbs, 'operator-late.txt');
			fs.writeFileSync(foreign, 'preserve these bytes');
			await expect(rollbackResidueQuarantine(project)).rejects.toThrow(
				'no readable manifest surface',
			);
			expect(fs.readFileSync(foreign, 'utf8')).toBe('preserve these bytes');
			expect(fs.existsSync(batchAbs)).toBe(true);
		} finally {
			fs.rmSync(project, { recursive: true, force: true });
		}
	});

	test('default rollback preserves a corrupt manifest in a markerless batch', async () => {
		const { project, batchAbs } = await createMarkerlessGeneratedBatch();
		try {
			const manifest = path.join(batchAbs, 'manifest.json');
			fs.writeFileSync(manifest, '{ corrupt manifest');
			await expect(rollbackResidueQuarantine(project)).rejects.toThrow(
				'no readable manifest surface',
			);
			expect(fs.readFileSync(manifest, 'utf8')).toBe('{ corrupt manifest');
			expect(fs.existsSync(batchAbs)).toBe(true);
		} finally {
			fs.rmSync(project, { recursive: true, force: true });
		}
	});

	test('default rollback preserves a corrupt parent recovery manifest', async () => {
		const { project, batchAbs } = await createMarkerlessGeneratedBatch();
		try {
			const batchId = path.basename(batchAbs);
			const sibling = path.join(
				path.dirname(batchAbs),
				`${batchId}.recovery.json`,
			);
			fs.writeFileSync(sibling, '{ corrupt sibling recovery');
			await expect(rollbackResidueQuarantine(project)).rejects.toThrow(
				'no readable manifest surface',
			);
			expect(fs.readFileSync(sibling, 'utf8')).toBe(
				'{ corrupt sibling recovery',
			);
			expect(fs.existsSync(batchAbs)).toBe(true);
			expect(fs.readdirSync(batchAbs)).toEqual([]);
		} finally {
			fs.rmSync(project, { recursive: true, force: true });
		}
	});

	test('default rollback preserves content added after the empty probe', async () => {
		const { project, batchAbs } = await createMarkerlessGeneratedBatch();
		const realRemoveDrainedBatch = _internals.removeDrainedBatch;
		const lateContent = path.join(batchAbs, 'operator-late.txt');
		try {
			_internals.removeDrainedBatch = (batch) => {
				expect(batch).toBe(batchAbs);
				fs.writeFileSync(lateContent, 'late bytes');
				realRemoveDrainedBatch(batch);
			};
			const retried = await rollbackResidueQuarantine(project);
			expect(retried).toMatchObject({
				drained: true,
				nothingToRestore: true,
				batchDirRetained: true,
				batchDirRetentionReason: 'foreign-content',
				batchDirCleanupFailed: true,
			});
			expect(fs.readFileSync(lateContent, 'utf8')).toBe('late bytes');
			expect(fs.existsSync(batchAbs)).toBe(true);
		} finally {
			_internals.removeDrainedBatch = realRemoveDrainedBatch;
			fs.rmSync(project, { recursive: true, force: true });
		}
	});

	test('default rollback rejects an empty non-generated directory', async () => {
		const project = canonicalMkdtemp('swarm-residue-markerless-foreign-4159-');
		const batchAbs = path.join(project, '.swarm', 'quarantine', 'manual-batch');
		try {
			fs.mkdirSync(batchAbs, { recursive: true });
			await expect(rollbackResidueQuarantine(project)).rejects.toThrow(
				'no readable manifest surface',
			);
			expect(fs.existsSync(batchAbs)).toBe(true);
			expect(fs.readdirSync(batchAbs)).toEqual([]);
		} finally {
			fs.rmSync(project, { recursive: true, force: true });
		}
	});
});
