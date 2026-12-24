import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { computePhaseEvidenceSnapshot } from '../../../src/tools/phase-complete/snapshot-identity';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('phase evidence snapshot identity', () => {
	test('changes for evidence bytes but ignores lock artifacts', () => {
		const fixture = createSafeTestDir('phase-snapshot-');
		cleanups.push(fixture.cleanup);
		const evidence = path.join(fixture.dir, '.swarm', 'evidence', '1');
		fs.mkdirSync(evidence, { recursive: true });
		fs.writeFileSync(path.join(evidence, 'gate.json'), '{"pass":true}');
		const first = computePhaseEvidenceSnapshot(fixture.dir);

		fs.mkdirSync(path.join(fixture.dir, '.swarm', 'locks'), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(fixture.dir, '.swarm', 'locks', 'plan.lock'),
			'',
		);
		expect(computePhaseEvidenceSnapshot(fixture.dir)).toBe(first);

		fs.writeFileSync(path.join(evidence, 'gate.json'), '{"pass":false}');
		expect(computePhaseEvidenceSnapshot(fixture.dir)).not.toBe(first);
	});

	test('fails closed on redirected evidence inputs', () => {
		const fixture = createSafeTestDir('phase-snapshot-link-');
		cleanups.push(fixture.cleanup);
		const outside = path.join(fixture.dir, 'outside');
		fs.mkdirSync(path.join(fixture.dir, '.swarm'), { recursive: true });
		fs.mkdirSync(outside, { recursive: true });
		try {
			fs.symlinkSync(
				outside,
				path.join(fixture.dir, '.swarm', 'evidence'),
				process.platform === 'win32' ? 'junction' : 'dir',
			);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'EPERM' || code === 'EACCES') return;
			throw error;
		}
		expect(() => computePhaseEvidenceSnapshot(fixture.dir)).toThrow(
			'PHASE_SNAPSHOT_UNSAFE_PATH',
		);
	});
});

describe('snapshot limit attribution (#4270)', () => {
	const runSnapshot = (dir: string): string => {
		try {
			computePhaseEvidenceSnapshot(dir);
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		return '';
	};

	test('PHASE_SNAPSHOT_BYTE_LIMIT names budget, actual, and per-root bytes', () => {
		const fixture = createSafeTestDir('phase-snapshot-byte-');
		cleanups.push(fixture.cleanup);
		fs.mkdirSync(path.join(fixture.dir, '.swarm', 'evidence', '1'), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(fixture.dir, '.swarm', 'evidence', '1', 'gate.json'),
			'x',
		);
		fs.writeFileSync(path.join(fixture.dir, '.swarm', 'spec.md'), '0123456789');
		// A single append-only ledger file over the whole byte budget: the
		// field shape of issue #4270 (27.45 MiB receipts journal vs 16 MiB).
		fs.writeFileSync(
			path.join(fixture.dir, '.swarm', 'knowledge-receipts-v2.jsonl'),
			Buffer.alloc(16 * 1024 * 1024 + 1),
		);
		const message = runSnapshot(fixture.dir);
		expect(message).not.toBe('');
		expect(message).toContain('PHASE_SNAPSHOT_BYTE_LIMIT');
		expect(message).toContain('16777216');
		expect(message).toContain('16777228');
		expect(message).toContain(
			'.swarm/evidence=1/1/2; .swarm/spec.md=10/1/0; ' +
				'.swarm/knowledge-receipts-v2.jsonl=16777217/1/0 (bytes/files/entries); ' +
				'partial totals: walk stopped at first breach, later inputs not scanned',
		);
	});

	test('PHASE_SNAPSHOT_FILE_LIMIT names budget, actual, and per-root files', () => {
		const fixture = createSafeTestDir('phase-snapshot-file-');
		cleanups.push(fixture.cleanup);
		const dir = path.join(fixture.dir, '.swarm', 'evidence', '1');
		fs.mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 513; i++) {
			fs.writeFileSync(path.join(dir, `f${i}.json`), 'x');
		}
		const message = runSnapshot(fixture.dir);
		expect(message).not.toBe('');
		expect(message).toContain('PHASE_SNAPSHOT_FILE_LIMIT');
		expect(message).toContain('512-file budget at 513 files');
		expect(message).toContain('.swarm/evidence=513/513/514');
	});

	test('a refused single-file input is listed in the breakdown', () => {
		const fixture = createSafeTestDir('phase-snapshot-refused-');
		cleanups.push(fixture.cleanup);
		const dir = path.join(fixture.dir, '.swarm', 'evidence', '1');
		fs.mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 512; i++) {
			fs.writeFileSync(path.join(dir, `f${i}.json`), 'x');
		}
		fs.writeFileSync(path.join(fixture.dir, '.swarm', 'spec.md'), '0123456789');
		const message = runSnapshot(fixture.dir);
		expect(message).toContain('512-file budget at 513 files');
		expect(message).toContain(
			'.swarm/evidence=512/512/513; .swarm/spec.md=10/1/0',
		);
		expect(message).toContain('later inputs not scanned');
	});

	test('PHASE_SNAPSHOT_ENTRY_LIMIT names budget, actual, and per-root entries', () => {
		const fixture = createSafeTestDir('phase-snapshot-entry-');
		cleanups.push(fixture.cleanup);
		const dir = path.join(fixture.dir, '.swarm', 'evidence');
		fs.mkdirSync(dir, { recursive: true });
		// 2049 empty directories: entries exceed the budget while files stay
		// far below the file budget, so the entry limit is the binding one.
		for (let i = 0; i < 2049; i++) {
			fs.mkdirSync(path.join(dir, `d${i}`));
		}
		const message = runSnapshot(fixture.dir);
		expect(message).not.toBe('');
		expect(message).toContain('PHASE_SNAPSHOT_ENTRY_LIMIT');
		expect(message).toContain('2048-directory-entry budget at 2049 entries');
		expect(message).toContain('.swarm/evidence=0/0/2049');
		expect(message).toContain('later inputs not scanned');
	});
});
