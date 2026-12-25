import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { commitDisplayedMembership } from '../../../src/hooks/knowledge-receipt-ledger';
import {
	computePhaseEvidenceSnapshot,
	computePhaseEvidenceSnapshotWithReceipt,
} from '../../../src/tools/phase-complete/snapshot-identity';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const cleanups: Array<() => void> = [];
const RECEIPT_IDENTITY = 'a'.repeat(64);

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('phase evidence snapshot identity', () => {
	test('binds the digest to the receipt identity and the evidence schema version', () => {
		const fixture = createSafeTestDir('phase-snapshot-version-');
		cleanups.push(fixture.cleanup);
		const legacyDigest = createHash('sha256')
			.update(JSON.stringify({ schemaVersion: 1, entries: [] }))
			.digest('hex');
		const current = computePhaseEvidenceSnapshotWithReceipt(
			fixture.dir,
			RECEIPT_IDENTITY,
		);
		expect(current).not.toBe(legacyDigest);
		expect(
			computePhaseEvidenceSnapshotWithReceipt(fixture.dir, 'b'.repeat(64)),
		).not.toBe(current);
	});

	test('reads the authority without modifying journal, archive, or snapshot files', async () => {
		const fixture = createSafeTestDir('phase-snapshot-read-only-');
		cleanups.push(fixture.cleanup);
		fs.mkdirSync(path.join(fixture.dir, '.git'));
		const result = await commitDisplayedMembership(fixture.dir, {
			trace_id: 'phase-snapshot-read-only',
			session_id: 'phase-snapshot-session',
			phase: 'read-only',
			entries: [{ entry_id: 'snapshot-control', critical: true }],
		});
		expect(result.ok).toBe(true);

		const swarmDirectory = path.join(fixture.dir, '.swarm');
		fs.writeFileSync(
			path.join(swarmDirectory, 'knowledge-receipts-v2-archive.jsonl'),
			'',
		);
		const artifacts = [
			'knowledge-receipts-v2.jsonl',
			'knowledge-receipts-v2-archive.jsonl',
			'knowledge-receipts-v2.snapshot.json',
		].map((file) => path.join(swarmDirectory, file));
		for (const artifact of artifacts) {
			fs.utimesSync(artifact, 1_700_000_000, 1_700_000_000);
		}
		const capture = () =>
			artifacts.map((artifact) => ({
				bytes: fs.readFileSync(artifact),
				modifiedAt: fs.statSync(artifact).mtimeMs,
			}));
		const before = capture();

		expect(await computePhaseEvidenceSnapshot(fixture.dir)).toMatch(
			/^[0-9a-f]{64}$/,
		);
		expect(capture()).toEqual(before);
	});

	test('changes for evidence bytes but ignores lock artifacts', () => {
		const fixture = createSafeTestDir('phase-snapshot-');
		cleanups.push(fixture.cleanup);
		const evidence = path.join(fixture.dir, '.swarm', 'evidence', '1');
		fs.mkdirSync(evidence, { recursive: true });
		fs.writeFileSync(path.join(evidence, 'gate.json'), '{"pass":true}');
		const first = computePhaseEvidenceSnapshotWithReceipt(
			fixture.dir,
			RECEIPT_IDENTITY,
		);

		fs.mkdirSync(path.join(fixture.dir, '.swarm', 'locks'), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(fixture.dir, '.swarm', 'locks', 'plan.lock'),
			'',
		);
		expect(
			computePhaseEvidenceSnapshotWithReceipt(fixture.dir, RECEIPT_IDENTITY),
		).toBe(first);

		fs.writeFileSync(path.join(evidence, 'gate.json'), '{"pass":false}');
		expect(
			computePhaseEvidenceSnapshotWithReceipt(fixture.dir, RECEIPT_IDENTITY),
		).not.toBe(first);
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
		expect(() =>
			computePhaseEvidenceSnapshotWithReceipt(fixture.dir, RECEIPT_IDENTITY),
		).toThrow('PHASE_SNAPSHOT_UNSAFE_PATH');
	});
});

describe('snapshot limit attribution (#4270)', () => {
	const runSnapshot = (dir: string): string => {
		try {
			computePhaseEvidenceSnapshotWithReceipt(dir, RECEIPT_IDENTITY);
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
		// A static root is still subject to its original budget.
		fs.mkdirSync(path.join(fixture.dir, 'specs'));
		fs.writeFileSync(
			path.join(fixture.dir, 'specs', 'large.md'),
			Buffer.alloc(16 * 1024 * 1024 + 1),
		);
		const message = runSnapshot(fixture.dir);
		expect(message).not.toBe('');
		expect(message).toContain('PHASE_SNAPSHOT_BYTE_LIMIT');
		expect(message).toContain('16777216');
		expect(message).toContain('16777228');
		expect(message).toContain(
			'.swarm/evidence=1/1/2; .swarm/spec.md=10/1/0; ' +
				'specs=16777217/1/1 (bytes/files/entries); ' +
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
