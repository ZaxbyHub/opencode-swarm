import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	quarantineSwarmResidue,
	rollbackResidueQuarantine,
} from '../../../src/services/swarm-residue.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

test('a file added at final batch removal remains recoverable', async () => {
	const realQueryTracked = _internals.queryTracked;
	const realBeforeFinal = _internals.beforeFinalBatchRmdir;
	const project = canonicalMkdtemp('swarm-residue-final-rmdir-');
	try {
		const swarm = path.join(project, '.swarm');
		fs.mkdirSync(path.join(swarm, 'quarantine'), { recursive: true });
		_internals.queryTracked = () => ({ tracked: new Set() });
		fs.writeFileSync(path.join(swarm, 'plan.json'), '{}');
		const residue = path.join(swarm, 'plan.json.' + 'd'.repeat(32) + '.tmp');
		fs.writeFileSync(residue, 'recoverable payload');
		fs.utimesSync(residue, 1, 1);
		const quarantined = await quarantineSwarmResidue(project);
		expect(quarantined.quarantined).toBe(1);
		let foreign = '';
		_internals.beforeFinalBatchRmdir = (batch) => {
			foreign = path.join(batch, 'operator-late.txt');
			fs.writeFileSync(foreign, 'late bytes');
		};
		const restored = await rollbackResidueQuarantine(
			project,
			path.basename(quarantined.batchRelDir!),
		);
		expect(restored.drained).toBe(true);
		expect(restored.batchDirRetained).toBe(true);
		expect(restored.batchDirRetentionReason).toBe('foreign-content');
		expect(fs.readFileSync(foreign, 'utf8')).toBe('late bytes');
		expect(fs.readFileSync(residue, 'utf8')).toBe('recoverable payload');
		expect(
			fs.existsSync(path.join(path.dirname(foreign), 'rollback.drained')),
		).toBe(true);
	} finally {
		_internals.queryTracked = realQueryTracked;
		_internals.beforeFinalBatchRmdir = realBeforeFinal;
		fs.rmSync(project, { recursive: true, force: true });
	}
});
