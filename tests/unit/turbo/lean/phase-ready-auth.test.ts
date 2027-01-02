/**
 * #4240 — Lean Turbo phase-readiness authentication coverage.
 *
 * phase-ready.test.ts mocks the lane/reviewer/critic readers to exercise the
 * gate LOGIC. This file drives the REAL authenticated readers
 * (listLaneEvidenceSync / readReviewerEvidence / readCriticEvidence, which all
 * route through readAuthenticatedRecord) against sealed fixtures, so the
 * fail-closed trust boundary is what is under test:
 *
 *  - a lane whose record is headless (legacy / forged) is NOT authoritative and
 *    reads as missing evidence;
 *  - a lane / reviewer / critic record whose bytes were forged after sealing
 *    (head MAC mismatch) is rejected;
 *  - an authenticated REJECTED reviewer verdict still blocks the phase;
 *  - a fully sealed, APPROVED fixture passes.
 *
 * Only readPersisted / listActiveLocks / readPlanJson are mocked (they are not
 * the trust boundary); the evidence readers are left real.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	evidenceRecordBinding,
	writeAuthenticatedRecordSync,
} from '../../../../src/evidence/authenticated-file';
import {
	_internals,
	verifyLeanTurboPhaseReady,
} from '../../../../src/turbo/lean/phase-ready';
import type {
	LeanTurboLane,
	LeanTurboPersistedState,
} from '../../../../src/turbo/lean/state';
import { writeLeanDiffEvidence } from '../../../helpers/lean-phase-evidence';
import { freezeClock, type Restore } from '../../../helpers/test-clock.js';
import { canonicalMkdtemp } from '../../../helpers/tmpdir.js';

const _originalListActiveLocks = _internals.listActiveLocks;
const _originalReadPersisted = _internals.readPersisted;
const _originalReadPlanJson = _internals.readPlanJson;
const _originalListLaneEvidenceSync = _internals.listLaneEvidenceSync;
const _originalReadReviewerEvidence = _internals.readReviewerEvidence;
const _originalReadCriticEvidence = _internals.readCriticEvidence;

function mkdtemp(): string {
	const dir = canonicalMkdtemp('lean-phase-auth-test-');
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	// Sealed integrated-diff phase evidence (integrated_diff_required defaults
	// true, #2954) so step 7 passes and the lane/verdict gates are what we test.
	writeLeanDiffEvidence(dir, 1);
	return dir;
}

function writeTurboState(dir: string, state: LeanTurboPersistedState): void {
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(dir, '.swarm', 'turbo-state.json'),
		JSON.stringify(state),
		'utf-8',
	);
}

function makeLeanState(
	sessionID: string,
	lanes: LeanTurboLane[],
	phase = 1,
): LeanTurboPersistedState {
	return {
		version: 1,
		updatedAt: new Date().toISOString(),
		sessions: {
			[sessionID]: {
				status: 'running',
				sessionID,
				strategy: 'lean',
				phase,
				maxParallelCoders: 2,
				lanes,
				degradedTasks: [],
				counters: {
					lanesPlanned: lanes.length,
					lanesStarted: lanes.length,
					lanesCompleted: lanes.filter((l) => l.status === 'completed').length,
					lanesFailed: lanes.filter((l) => l.status === 'failed').length,
					tasksSerialized: 0,
					tasksDegraded: 0,
				},
			},
		},
	};
}

function laneRel(phase: number, laneId: string): string {
	return `.swarm/evidence/${phase}/lean-turbo/${laneId}.json`;
}

function reviewerRel(phase: number): string {
	return `.swarm/evidence/${phase}/lean-turbo-reviewer.json`;
}

function criticRel(phase: number): string {
	return `.swarm/evidence/${phase}/lean-turbo-critic.json`;
}

/** Seal a lane record through the authenticated boundary. */
function sealLane(dir: string, phase: number, laneId: string, body: object) {
	writeAuthenticatedRecordSync(
		evidenceRecordBinding(dir, {
			phase: String(phase),
			recordFamily: 'lean-turbo-lane',
			relativePath: laneRel(phase, laneId),
			taskId: laneId,
		}),
		laneRel(phase, laneId),
		Buffer.from(JSON.stringify(body)),
	);
}

/** Seal a reviewer/critic verdict record through the authenticated boundary. */
function sealVerdict(
	dir: string,
	family: 'lean-turbo-reviewer' | 'lean-turbo-critic',
	phase: number,
	rel: string,
	verdict: string,
) {
	writeAuthenticatedRecordSync(
		evidenceRecordBinding(dir, {
			phase: String(phase),
			recordFamily: family,
			relativePath: rel,
		}),
		rel,
		Buffer.from(
			JSON.stringify({
				phase,
				verdict,
				reason: null,
				timestamp: new Date().toISOString(),
			}),
		),
	);
}

/** Overwrite a sealed record's bytes WITHOUT re-sealing (content forgery). */
function forgeBytes(dir: string, rel: string, body: object) {
	const target = path.join(dir, rel);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, JSON.stringify(body), 'utf-8');
}

/** Write a record with NO head (legacy / forged provenance). */
function writeHeadless(dir: string, rel: string, body: object) {
	const target = path.join(dir, rel);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, JSON.stringify(body), 'utf-8');
}

const NO_VERDICT_GATES = { phase_reviewer: false, phase_critic: false };

describe('verifyLeanTurboPhaseReady — #4240 authenticated evidence', () => {
	let dir: string;
	let restoreClock: Restore;

	beforeEach(() => {
		restoreClock = freezeClock({ fixedNow: Date.now() });
		dir = mkdtemp();
		// readPersisted / locks / plan are NOT the trust boundary; mock them.
		_internals.readPersisted = mock((d: string) => {
			const filePath = path.join(d, '.swarm', 'turbo-state.json');
			if (!fs.existsSync(filePath)) return null;
			try {
				return JSON.parse(
					fs.readFileSync(filePath, 'utf-8'),
				) as LeanTurboPersistedState;
			} catch {
				return null;
			}
		});
		_internals.listActiveLocks = mock(() => []);
		_internals.readPlanJson = mock((d: string) => {
			const planPath = path.join(d, '.swarm', 'plan.json');
			if (!fs.existsSync(planPath)) return null;
			try {
				return JSON.parse(fs.readFileSync(planPath, 'utf-8'));
			} catch {
				return null;
			}
		});
		// listLaneEvidenceSync / readReviewerEvidence / readCriticEvidence stay
		// REAL so the authenticated boundary is exercised.
	});

	afterEach(() => {
		restoreClock();
		_internals.listActiveLocks = _originalListActiveLocks;
		_internals.readPersisted = _originalReadPersisted;
		_internals.readPlanJson = _originalReadPlanJson;
		_internals.listLaneEvidenceSync = _originalListLaneEvidenceSync;
		_internals.readReviewerEvidence = _originalReadReviewerEvidence;
		_internals.readCriticEvidence = _originalReadCriticEvidence;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	// ── 1. Fully sealed, APPROVED fixture passes ───────────────────────────
	test('sealed lane + sealed APPROVED reviewer/critic → ok: true', () => {
		sealLane(dir, 1, 'lane-1', { laneId: 'lane-1', status: 'completed' });
		sealVerdict(dir, 'lean-turbo-reviewer', 1, reviewerRel(1), 'APPROVED');
		sealVerdict(dir, 'lean-turbo-critic', 1, criticRel(1), 'APPROVED');
		writeTurboState(
			dir,
			makeLeanState('test-session', [
				{ laneId: 'lane-1', taskIds: ['t-1'], files: [], status: 'completed' },
			]),
		);
		const result = verifyLeanTurboPhaseReady(dir, 1, 'test-session');
		expect(result.ok).toBe(true);
		expect(result.evidence?.lanes).toContain('lane-1');
	});

	// ── 2. Headless (legacy/forged) lane record is not authoritative ───────
	test('headless lane record reads as missing evidence → ok: false', () => {
		writeHeadless(dir, laneRel(1, 'lane-1'), {
			laneId: 'lane-1',
			status: 'completed',
		});
		writeTurboState(
			dir,
			makeLeanState('test-session', [
				{ laneId: 'lane-1', taskIds: ['t-1'], files: [], status: 'completed' },
			]),
		);
		const result = verifyLeanTurboPhaseReady(dir, 1, 'test-session', {
			...NO_VERDICT_GATES,
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain('lane evidence file is missing');
	});

	// ── 3. Content-forged lane record (head MAC mismatch) is rejected ──────
	test('content-forged lane record is rejected → ok: false', () => {
		sealLane(dir, 1, 'lane-1', { laneId: 'lane-1', status: 'completed' });
		// Forge: overwrite the sealed bytes without re-sealing.
		forgeBytes(dir, laneRel(1, 'lane-1'), {
			laneId: 'lane-1',
			status: 'completed',
			forged: true,
		});
		writeTurboState(
			dir,
			makeLeanState('test-session', [
				{ laneId: 'lane-1', taskIds: ['t-1'], files: [], status: 'completed' },
			]),
		);
		const result = verifyLeanTurboPhaseReady(dir, 1, 'test-session', {
			...NO_VERDICT_GATES,
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain('lane evidence file is missing');
	});

	// ── 4. Missing lane record entirely ────────────────────────────────────
	test('missing lane record → ok: false', () => {
		writeTurboState(
			dir,
			makeLeanState('test-session', [
				{ laneId: 'lane-1', taskIds: ['t-1'], files: [], status: 'completed' },
			]),
		);
		const result = verifyLeanTurboPhaseReady(dir, 1, 'test-session', {
			...NO_VERDICT_GATES,
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain('lane evidence file is missing');
	});

	// ── 5. Headless reviewer verdict is treated as missing (fail closed) ───
	test('headless reviewer record → approval missing → ok: false', () => {
		sealLane(dir, 1, 'lane-1', { laneId: 'lane-1', status: 'completed' });
		writeHeadless(dir, reviewerRel(1), { phase: 1, verdict: 'APPROVED' });
		writeTurboState(
			dir,
			makeLeanState('test-session', [
				{ laneId: 'lane-1', taskIds: ['t-1'], files: [], status: 'completed' },
			]),
		);
		const result = verifyLeanTurboPhaseReady(dir, 1, 'test-session', {
			phase_critic: false,
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain('Integrated reviewer approval missing');
	});

	// ── 6. Content-forged reviewer verdict is rejected ─────────────────────
	test('content-forged reviewer record → approval missing → ok: false', () => {
		sealLane(dir, 1, 'lane-1', { laneId: 'lane-1', status: 'completed' });
		sealVerdict(dir, 'lean-turbo-reviewer', 1, reviewerRel(1), 'APPROVED');
		// Forge an APPROVED verdict over the sealed record.
		forgeBytes(dir, reviewerRel(1), {
			phase: 1,
			verdict: 'APPROVED',
			forged: true,
		});
		writeTurboState(
			dir,
			makeLeanState('test-session', [
				{ laneId: 'lane-1', taskIds: ['t-1'], files: [], status: 'completed' },
			]),
		);
		const result = verifyLeanTurboPhaseReady(dir, 1, 'test-session', {
			phase_critic: false,
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain('Integrated reviewer approval missing');
	});

	// ── 7. Authenticated REJECTED reviewer verdict blocks the phase ────────
	test('sealed REJECTED reviewer verdict → ok: false', () => {
		sealLane(dir, 1, 'lane-1', { laneId: 'lane-1', status: 'completed' });
		sealVerdict(dir, 'lean-turbo-reviewer', 1, reviewerRel(1), 'REJECTED');
		writeTurboState(
			dir,
			makeLeanState('test-session', [
				{ laneId: 'lane-1', taskIds: ['t-1'], files: [], status: 'completed' },
			]),
		);
		const result = verifyLeanTurboPhaseReady(dir, 1, 'test-session', {
			phase_critic: false,
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain('Integrated reviewer approval missing');
	});

	// ── 8. Legacy quarantine: headless reviewer AND critic both fail closed ─
	test('headless reviewer + critic records → ok: false', () => {
		sealLane(dir, 1, 'lane-1', { laneId: 'lane-1', status: 'completed' });
		writeHeadless(dir, reviewerRel(1), { phase: 1, verdict: 'APPROVED' });
		writeHeadless(dir, criticRel(1), { phase: 1, verdict: 'APPROVED' });
		writeTurboState(
			dir,
			makeLeanState('test-session', [
				{ laneId: 'lane-1', taskIds: ['t-1'], files: [], status: 'completed' },
			]),
		);
		const result = verifyLeanTurboPhaseReady(dir, 1, 'test-session');
		expect(result.ok).toBe(false);
		expect(result.reason).toContain('Integrated reviewer approval missing');
	});

	// ── 9. Content-forged critic verdict is rejected ───────────────────────
	test('content-forged critic record → approval missing → ok: false', () => {
		sealLane(dir, 1, 'lane-1', { laneId: 'lane-1', status: 'completed' });
		sealVerdict(dir, 'lean-turbo-reviewer', 1, reviewerRel(1), 'APPROVED');
		sealVerdict(dir, 'lean-turbo-critic', 1, criticRel(1), 'APPROVED');
		forgeBytes(dir, criticRel(1), {
			phase: 1,
			verdict: 'APPROVED',
			forged: true,
		});
		writeTurboState(
			dir,
			makeLeanState('test-session', [
				{ laneId: 'lane-1', taskIds: ['t-1'], files: [], status: 'completed' },
			]),
		);
		const result = verifyLeanTurboPhaseReady(dir, 1, 'test-session', {
			phase_reviewer: false,
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain('Integrated critic approval missing');
	});
});
