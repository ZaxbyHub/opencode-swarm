import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	RESIDUE_SCAN_DEPTH,
} from '../../../src/services/swarm-residue.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

// This fixture crosses the production depth bound; it avoids changing process-global fs APIs.
test('owned batch cleanup leaves over-depth contents untouched', () => {
	const root = canonicalMkdtemp('swarm-residue-cleanup-depth-');
	const batch = path.join(root, 'batch');
	try {
		let current = batch;
		fs.mkdirSync(current);
		for (let depth = 1; depth <= RESIDUE_SCAN_DEPTH + 1; depth += 1) {
			current = path.join(current, 'level-' + depth);
			fs.mkdirSync(current);
		}
		const payload = path.join(current, 'keep.txt');
		fs.writeFileSync(payload, 'keep');
		expect(() => _internals.removeDrainedBatch(batch)).toThrow(
			'Residue cleanup depth exceeded',
		);
		expect(fs.readFileSync(payload, 'utf8')).toBe('keep');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
