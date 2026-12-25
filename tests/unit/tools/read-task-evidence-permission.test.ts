import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	readTaskEvidenceRaw,
	type TaskEvidence,
} from '../../../src/gate-evidence';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

describe('readTaskEvidenceRaw', () => {
	let tempDir: string;
	let originalCwd: string;

	beforeEach(() => {
		tempDir = canonicalMkdtemp('read-task-evidence-raw-test-');
		originalCwd = process.cwd();
		fs.mkdirSync(path.join(tempDir, '.git'));
		process.chdir(tempDir);
		// Create .swarm/evidence directory
		fs.mkdirSync(path.join(tempDir, '.swarm', 'evidence'), { recursive: true });
	});

	afterEach(() => {
		process.chdir(originalCwd);
		safeRmRecursive(tempDir);
	});

	test('5. throws on permission error (re-throws, does not return null)', () => {
		const evidencePath = path.join(tempDir, '.swarm', 'evidence', '1.1.json');
		const evidence: TaskEvidence = {
			taskId: '1.1',
			required_gates: ['reviewer'],
			gates: {},
		};
		fs.writeFileSync(evidencePath, JSON.stringify(evidence));
		const validResult = readTaskEvidenceRaw(tempDir, '1.1');
		expect(validResult).not.toBeNull();

		// chmod cannot reliably deny reads on Windows or under elevated users.
		const denied = Object.assign(new Error('permission denied'), {
			code: 'EACCES',
		});
		const read = fs.readFileSync;
		const spy = spyOn(fs, 'readFileSync').mockImplementation(((
			target: fs.PathOrFileDescriptor,
			options: Parameters<typeof read>[1],
		) => {
			if (target === evidencePath) throw denied;
			return read(target, options);
		}) as typeof read);
		let caught: unknown;
		try {
			readTaskEvidenceRaw(tempDir, '1.1');
		} catch (error) {
			caught = error;
		} finally {
			spy.mockRestore();
		}
		expect(caught).toBe(denied);
	});
});
