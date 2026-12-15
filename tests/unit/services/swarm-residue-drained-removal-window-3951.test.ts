import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	quarantineSwarmResidue,
	rollbackResidueQuarantine,
} from '../../../src/services/swarm-residue.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

test('a late foreign file survives drained-batch cleanup', async () => {
	const source = fs.readFileSync(
		new URL('../../../src/services/swarm-residue.ts', import.meta.url),
		'utf8',
	);
	// This guard fails on the base before any cleanup fixture runs. A benign
	// drain alone cannot distinguish a recursive sweep from owned-name cleanup.
	expect(source).not.toMatch(
		/\bfs\.(?:rmSync|rmdirSync)\([^;]*?\{[^}]*?\brecursive:\s*true\b/,
	);

	const realQueryTracked = _internals.queryTracked;
	const realRemoveDrainedBatch = _internals.removeDrainedBatch;
	const project = canonicalMkdtemp('swarm-residue-late-file-');
	try {
		const swarm = path.join(project, '.swarm');
		fs.mkdirSync(path.join(swarm, 'quarantine'), { recursive: true });
		_internals.queryTracked = () => ({ tracked: new Set() });
		fs.writeFileSync(path.join(swarm, 'plan.json'), '{}');
		const residue = path.join(swarm, 'plan.json.' + 'c'.repeat(32) + '.tmp');
		fs.writeFileSync(residue, 'recoverable residue');
		const old = 1;
		fs.utimesSync(residue, old, old);
		const quarantined = await quarantineSwarmResidue(project);
		expect(quarantined.quarantined).toBe(1);
		let inserted = false;
		let foreign = '';
		_internals.removeDrainedBatch = (batch) => {
			foreign = path.join(batch, 'operator-note.txt');
			fs.writeFileSync(foreign, 'keep these bytes');
			inserted = true;
			realRemoveDrainedBatch(batch);
		};
		const restored = await rollbackResidueQuarantine(
			project,
			path.basename(quarantined.batchRelDir!),
		);
		expect(inserted).toBe(true);
		expect(restored.drained).toBe(true);
		expect(restored.batchDirRetained).toBe(true);
		expect(restored.batchDirRetentionReason).toBe('foreign-content');
		expect(fs.readFileSync(foreign, 'utf8')).toBe('keep these bytes');
		expect(fs.readFileSync(residue, 'utf8')).toBe('recoverable residue');
	} finally {
		_internals.queryTracked = realQueryTracked;
		_internals.removeDrainedBatch = realRemoveDrainedBatch;
		fs.rmSync(project, { recursive: true, force: true });
	}
});
