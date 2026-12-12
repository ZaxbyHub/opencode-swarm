import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isLocked, tryAcquireLock } from '../../../src/parallel/file-locks.js';
import {
	_internals,
	quarantineSwarmResidue,
	rollbackResidueQuarantine,
} from '../../../src/services/swarm-residue.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const realQueryTracked = _internals.queryTracked;
const realRenameResidueEntry = _internals.renameResidueEntry;
const realMkdirResidueParent = _internals.mkdirResidueParent;
const fixtures: string[] = [];

afterEach(() => {
	_internals.queryTracked = realQueryTracked;
	_internals.renameResidueEntry = realRenameResidueEntry;
	_internals.mkdirResidueParent = realMkdirResidueParent;
	for (const project of fixtures.splice(0)) {
		fs.rmSync(project, { recursive: true, force: true });
	}
});

function newProject(): string {
	const project = canonicalMkdtemp('swarm-residue-owner-');
	fixtures.push(project);
	fs.mkdirSync(path.join(project, '.swarm', 'quarantine'), { recursive: true });
	_internals.queryTracked = () => ({ tracked: new Set() });
	return project;
}

describe('residue mutation ownership (#3973)', () => {
	test('an active owner defers both write entry points, then release permits normal recovery', async () => {
		const project = newProject();
		const swarm = path.join(project, '.swarm');
		const residue = path.join(swarm, 'plan.json.' + 'a'.repeat(32) + '.tmp');
		fs.writeFileSync(path.join(swarm, 'plan.json'), '{}');
		fs.writeFileSync(residue, 'test residue');
		const old = 1;
		fs.utimesSync(residue, old, old);
		const firstBatch = await quarantineSwarmResidue(project);
		expect(firstBatch.quarantined).toBe(1);
		const secondResidue = path.join(
			swarm,
			'plan.json.' + 'b'.repeat(32) + '.tmp',
		);
		fs.writeFileSync(secondResidue, 'second residue');
		fs.utimesSync(secondResidue, old, old);

		const owner = await tryAcquireLock(
			project,
			path.join('.swarm', 'quarantine'),
			'residue-test',
			'test-active-owner',
		);
		if (!owner.acquired) throw new Error('fixture could not acquire the lock');
		try {
			await expect(rollbackResidueQuarantine(project)).rejects.toThrow(
				'Retry later',
			);
			await expect(quarantineSwarmResidue(project)).rejects.toThrow(
				'Retry later',
			);
			expect(fs.readdirSync(path.join(swarm, 'quarantine'))).toHaveLength(1);
			expect(fs.readFileSync(secondResidue, 'utf8')).toBe('second residue');
			expect(
				(await quarantineSwarmResidue(project, { dryRun: true })).inventory
					.summary.eligible,
			).toBe(1);
		} finally {
			await owner.lock._release?.();
		}

		let quarantineMoves = 0;
		let rollbackParents = 0;
		const target = path.join('.swarm', 'quarantine');
		_internals.renameResidueEntry = (from, to) => {
			expect(isLocked(project, target)).not.toBeNull();
			quarantineMoves++;
			realRenameResidueEntry(from, to);
		};
		_internals.mkdirResidueParent = (targetPath) => {
			expect(isLocked(project, target)).not.toBeNull();
			rollbackParents++;
			realMkdirResidueParent(targetPath);
		};
		const quarantined = await quarantineSwarmResidue(project);
		expect(quarantined.quarantined).toBe(1);
		expect(quarantineMoves).toBeGreaterThan(0);
		expect(fs.existsSync(secondResidue)).toBe(false);
		const restored = await rollbackResidueQuarantine(
			project,
			path.basename(quarantined.batchRelDir!),
		);
		const restoredFirst = await rollbackResidueQuarantine(
			project,
			path.basename(firstBatch.batchRelDir!),
		);
		expect(restored.drained).toBe(true);
		expect(rollbackParents).toBeGreaterThan(0);
		expect(restored.batchDirRetained).toBe(false);
		expect(restoredFirst.drained).toBe(true);
		expect(fs.readFileSync(residue, 'utf8')).toBe('test residue');
		expect(fs.readFileSync(secondResidue, 'utf8')).toBe('second residue');
	});
});
