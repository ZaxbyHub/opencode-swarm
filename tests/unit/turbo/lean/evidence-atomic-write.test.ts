/**
 * Tests for the Lean Turbo evidence writer's atomic temp+rename path.
 *
 * Split from evidence.test.ts (FR-006 500-line cap). Real temp directories;
 * the only seam is `atomic-write.ts:_internals.renameSync`, restored in
 * `finally`. No mock.module usage.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	type LaneEvidence,
	readLaneEvidence,
	writeLaneEvidence,
} from '../../../../src/turbo/lean/evidence';
import {
	_internals as atomicWriteInternals,
	matchTempGrammar,
	parseTargetBasename,
} from '../../../../src/utils/atomic-write';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';

const PHASE = 1;

/** The exact temp basename the lean writer produces:
 *  `.tmp.<pid>.<epoch-ms>.<24 hex chars>.tmp` (randomBytes(12) as hex). */
const LEAN_TEMP_NAME = /^\.tmp\.\d+\.\d+\.[0-9a-f]{24}\.tmp$/;

function evidenceDir(root: string): string {
	return path.join(root, '.swarm', 'evidence', String(PHASE), 'lean-turbo');
}

/** Records the source basename of every rename the writer performs. */
function captureRenames(): { names: string[]; restore: () => void } {
	const names: string[] = [];
	const realRename = atomicWriteInternals.renameSync;
	atomicWriteInternals.renameSync = ((src: string, dest: string) => {
		names.push(path.basename(src));
		return realRename(src, dest);
	}) as typeof atomicWriteInternals.renameSync;
	return {
		names,
		restore: () => {
			atomicWriteInternals.renameSync = realRename;
		},
	};
}

describe('Lean evidence atomic write', () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), 'lean-evidence-atomic-')),
		);
	});

	afterEach(() => {
		safeRmRecursive(tmpDir);
	});

	test('evidence temp basename matches its registered residue grammar', async () => {
		const evidence: LaneEvidence = {
			laneId: 'lane-grammar',
			taskIds: [],
			files: [],
			status: 'completed',
			startedAt: '2025-01-01T00:00:00.000Z',
			completedAt: '2025-01-01T00:01:00.000Z',
			agent: 'coder',
			sessionId: 'sess-grammar',
		};
		const renames = captureRenames();
		try {
			await writeLaneEvidence(tmpDir, PHASE, evidence);
		} finally {
			renames.restore();
		}
		expect(renames.names).toHaveLength(1);
		expect(renames.names[0]).toMatch(LEAN_TEMP_NAME);
		expect(matchTempGrammar(renames.names[0]!)?.id).toBe(
			'dot-numeric-instance-tmp',
		);
		expect(parseTargetBasename(renames.names[0]!)).toBeNull();
	});

	test('concurrent writers use distinct temps that do not lengthen a deep destination and leave no residue', async () => {
		const evidence: LaneEvidence = {
			laneId: 'a'.repeat(128),
			taskIds: ['task-1'],
			files: [],
			status: 'completed',
		};
		const destinationBasename = `${evidence.laneId}.json`;
		const renames = captureRenames();
		try {
			const first = writeLaneEvidence(tmpDir, PHASE, evidence);
			// The first atomic rename has not necessarily happened yet; the
			// second writer must not collide with the first writer's temp.
			await expect(
				writeLaneEvidence(tmpDir, PHASE, evidence),
			).resolves.toBeUndefined();
			await expect(first).resolves.toBeUndefined();
		} finally {
			renames.restore();
		}
		await expect(
			readLaneEvidence(tmpDir, PHASE, evidence.laneId),
		).resolves.toEqual(evidence);

		// Both writers renamed a temp of the producer's exact shape, and the
		// two temps are distinct (per-attempt random suffix + 'wx' create).
		expect(renames.names).toHaveLength(2);
		for (const name of renames.names) {
			expect(name).toMatch(LEAN_TEMP_NAME);
			// The temp name is fixed-length and never embeds the destination,
			// so it is shorter than this deep destination basename.
			expect(name).not.toContain(evidence.laneId);
			expect(name.length).toBeLessThan(destinationBasename.length);
		}
		expect(new Set(renames.names).size).toBe(2);

		// Non-vacuous residue check: the filter is the producer's real shape,
		// and the directory listing holds exactly the destination.
		const entries = fs.readdirSync(evidenceDir(tmpDir));
		expect(entries.filter((name) => LEAN_TEMP_NAME.test(name))).toEqual([]);
		expect(entries).toEqual([destinationBasename]);
	});

	test('retries a transient Windows target lock without losing the new evidence', async () => {
		const original: LaneEvidence = {
			laneId: 'lane-retry',
			taskIds: ['task-before'],
			files: [],
			status: 'completed',
		};
		await writeLaneEvidence(tmpDir, PHASE, original);
		const replacement = { ...original, taskIds: ['task-after'] };
		const realRename = atomicWriteInternals.renameSync;
		let attempts = 0;
		atomicWriteInternals.renameSync = (from, to) => {
			attempts++;
			if (attempts === 1) {
				throw Object.assign(new Error('simulated Windows target lock'), {
					code: 'EPERM',
				});
			}
			return realRename(from, to);
		};
		try {
			await expect(
				writeLaneEvidence(tmpDir, PHASE, replacement),
			).resolves.toBeUndefined();
		} finally {
			atomicWriteInternals.renameSync = realRename;
		}
		expect(attempts).toBe(2);
		await expect(
			readLaneEvidence(tmpDir, PHASE, original.laneId),
		).resolves.toEqual(replacement);
		expect(
			fs.readdirSync(evidenceDir(tmpDir)).filter((n) => LEAN_TEMP_NAME.test(n)),
		).toEqual([]);
	});
});
