/**
 * Tests for the Lean Turbo evidence writer's atomic temp+rename path.
 *
 * Split from evidence.test.ts (FR-006 500-line cap). Real temp directories;
 * the only seam is `atomic-write.ts:_internals.renameSync`, restored in
 * `finally`. No mock.module usage.
 *
 * #4240: writeLaneEvidence now publishes through the canonical any-root atomic
 * writer (src/utils/atomic-write.ts) via writeAuthenticatedRecord, so the temp
 * grammar is the canonical `<target>.<32 hex>.tmp` shape and each write performs
 * TWO renames — one for the lane record, one for its authenticated head (which
 * lives in the user-scoped hive, outside the workspace). The assertions below
 * filter renames to the lane-evidence directory so they keep observing the
 * record's own temp+rename contract.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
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
import { canonicalMkdtemp } from '../../../helpers/tmpdir';

const PHASE = 1;

/** The canonical atomic-write temp basename: `<target>.<32 hex chars>.tmp`. */
const CANONICAL_TEMP_NAME = /.+\.[0-9a-f]{32}\.tmp$/;

function evidenceDir(root: string): string {
	return path.join(root, '.swarm', 'evidence', String(PHASE), 'lean-turbo');
}

/** Records the source and destination of every rename the writer performs. */
function captureRenames(): {
	renames: { src: string; dest: string }[];
	restore: () => void;
} {
	const renames: { src: string; dest: string }[] = [];
	const realRename = atomicWriteInternals.renameSync;
	atomicWriteInternals.renameSync = ((src: string, dest: string) => {
		renames.push({ src, dest });
		return realRename(src, dest);
	}) as typeof atomicWriteInternals.renameSync;
	return {
		renames,
		restore: () => {
			atomicWriteInternals.renameSync = realRename;
		},
	};
}

/** Renames whose destination lives in the lean evidence directory (the record,
 *  not the hive-resident head). */
function evidenceRenames(
	renames: { src: string; dest: string }[],
	root: string,
): { src: string; dest: string }[] {
	const dir = evidenceDir(root);
	return renames.filter((r) => path.dirname(r.dest) === dir);
}

describe('Lean evidence atomic write', () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = canonicalMkdtemp('lean-evidence-atomic-');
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
		const { renames, restore } = captureRenames();
		try {
			await writeLaneEvidence(tmpDir, PHASE, evidence);
		} finally {
			restore();
		}
		const record = evidenceRenames(renames, tmpDir);
		expect(record).toHaveLength(1);
		const name = path.basename(record[0]!.src);
		expect(name).toMatch(CANONICAL_TEMP_NAME);
		expect(matchTempGrammar(name)?.id).toBe('canonical-v1');
		expect(parseTargetBasename(name)).toBe('lane-grammar.json');
	});

	test('concurrent writers use distinct temps in the destination directory and leave no residue', async () => {
		const evidence: LaneEvidence = {
			laneId: 'a'.repeat(128),
			taskIds: ['task-1'],
			files: [],
			status: 'completed',
		};
		const destinationBasename = `${evidence.laneId}.json`;
		const { renames, restore } = captureRenames();
		try {
			const first = writeLaneEvidence(tmpDir, PHASE, evidence);
			// The first atomic rename has not necessarily happened yet; the
			// second writer must not collide with the first writer's temp.
			await expect(
				writeLaneEvidence(tmpDir, PHASE, evidence),
			).resolves.toBeUndefined();
			await expect(first).resolves.toBeUndefined();
		} finally {
			restore();
		}
		await expect(
			readLaneEvidence(tmpDir, PHASE, evidence.laneId),
		).resolves.toEqual(evidence);

		// Both writers renamed a temp of the producer's exact shape, and the
		// two temps are distinct (per-attempt random suffix + 'wx' create).
		const record = evidenceRenames(renames, tmpDir);
		expect(record).toHaveLength(2);
		const names = record.map((r) => path.basename(r.src));
		for (const name of names) {
			expect(name).toMatch(CANONICAL_TEMP_NAME);
			// The canonical temp shares the destination's directory by
			// construction, so it never deepens the path.
			expect(name).not.toContain(path.sep);
		}
		for (const r of record) {
			expect(path.dirname(r.dest)).toBe(evidenceDir(tmpDir));
		}
		expect(new Set(names).size).toBe(2);

		// Non-vacuous residue check: the filter is the producer's real shape,
		// and the directory listing holds exactly the destination.
		const entries = fs.readdirSync(evidenceDir(tmpDir));
		expect(entries.filter((name) => CANONICAL_TEMP_NAME.test(name))).toEqual(
			[],
		);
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
			// Only the record rename (destined for the evidence dir) is under
			// test; the hive-resident head rename is passed through.
			if (path.dirname(to) === evidenceDir(tmpDir)) {
				attempts++;
				if (attempts === 1) {
					throw Object.assign(new Error('simulated Windows target lock'), {
						code: 'EPERM',
					});
				}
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
			fs
				.readdirSync(evidenceDir(tmpDir))
				.filter((n) => CANONICAL_TEMP_NAME.test(n)),
		).toEqual([]);
	});
});
