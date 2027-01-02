/**
 * #4240 — shared test helpers for driving the authenticated evidence boundary.
 *
 * The Stage-B fix made the evidence and workflow-WAL readers fail closed on a
 * missing or mismatched authenticated head. Tests that patch record bytes must
 * therefore re-seal the head, and the success-path phase tests must also seal
 * the reviewer/critic verdict records the phase-ready gate now reads. These
 * helpers keep that re-seal logic out of the individual (several already
 * over-cap) test files so those files stop growing.
 */

import { mock } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	evidenceRecordBinding,
	writeAuthenticatedRecordSync,
	writeTaskEvidencePairSync,
} from '../../src/evidence/authenticated-file';
import { commitWorkflowWalHead } from '../../src/workflow/workflow-wal-file';

/**
 * Publish a flat task-evidence record through the authenticated boundary so the
 * fail-closed reader treats it as authoritative. A headless flat write is legacy
 * and is not rehydrated.
 */
export function writeEvidenceRaw(
	projectRoot: string,
	taskId: string,
	text: string,
): void {
	writeTaskEvidencePairSync(projectRoot, taskId, Buffer.from(text), null);
}

/**
 * Publish a flat task-evidence record through the authenticated boundary,
 * carrying over any existing chain file so the fail-closed reader does not
 * quarantine the patched fixture.
 */
export function writeEvidencePairAutoChain(
	projectRoot: string,
	taskId: string,
	text: string,
): void {
	const chainPath = path.join(
		projectRoot,
		'.swarm',
		'evidence',
		'task-gate-requirements',
		`${taskId}.jsonl`,
	);
	writeTaskEvidencePairSync(
		projectRoot,
		taskId,
		Buffer.from(text),
		fs.existsSync(chainPath) ? fs.readFileSync(chainPath) : null,
	);
}

/**
 * Re-seal a workflow WAL head over whatever bytes are currently on disk for
 * `filePath`. Use after a test mutates WAL bytes in place.
 */
export function sealDiskWalHead(
	kind: Parameters<typeof commitWorkflowWalHead>[0],
	filePath: string,
	taskId: string,
): void {
	commitWorkflowWalHead(kind, filePath, taskId, fs.readFileSync(filePath));
}

/**
 * Re-seal a workflow WAL head over the exact bytes just written to `filePath`.
 * Returns the bytes so callers can write once and seal the same buffer.
 */
export function writeAndSealWal(
	kind: Parameters<typeof commitWorkflowWalHead>[0],
	filePath: string,
	taskId: string,
	text: string,
): void {
	const bytes = Buffer.from(text);
	fs.writeFileSync(filePath, bytes);
	commitWorkflowWalHead(kind, filePath, taskId, bytes);
}

/**
 * Serialize `wal`, write it to `filePath`, and re-seal the head over those exact
 * bytes — the common "patch a WAL record in a fixture" shape, in one call.
 */
export function sealWalObject(
	kind: Parameters<typeof commitWorkflowWalHead>[0],
	filePath: string,
	taskId: string,
	wal: unknown,
): void {
	writeAndSealWal(kind, filePath, taskId, JSON.stringify(wal));
}

/**
 * #4240 R1: seal APPROVED reviewer + critic records for a phase. The phase-ready
 * gate reads verdicts from authenticated evidence, so success-path tests need
 * these or the reviewer/critic gates block first.
 */
export function writeReviewerAndCriticEvidence(
	projectRoot: string,
	phase: number,
): void {
	for (const family of ['lean-turbo-reviewer', 'lean-turbo-critic']) {
		const rel = `.swarm/evidence/${phase}/${family}.json`;
		writeAuthenticatedRecordSync(
			evidenceRecordBinding(projectRoot, {
				phase: String(phase),
				recordFamily: family,
				relativePath: rel,
			}),
			rel,
			Buffer.from(JSON.stringify({ phase, verdict: 'APPROVED', reason: null })),
		);
	}
}

/**
 * #4240 R1: read a verdict field out of the first session of a persisted
 * Lean Turbo run-state fixture. Used by {@link bridgeLeanVerdictReaders}.
 */
function runStateVerdict(
	statePath: string,
	field: 'lastReviewerVerdict' | 'lastCriticVerdict',
): string | undefined {
	if (!fs.existsSync(statePath)) return undefined;
	try {
		const state = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as {
			sessions: Record<string, Record<string, unknown>>;
		};
		const session = Object.values(state.sessions)[0];
		const value = session?.[field];
		return typeof value === 'string' ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * #4240 R1: bridge the authenticated reviewer/critic verdict readers to a
 * Lean Turbo run-state fixture for the duration of a test. Returns a restore
 * function. Unit tests drive verdicts through run-state; production verdicts
 * still come from the real authenticated records.
 */
export function bridgeLeanVerdictReaders(
	internals: Record<string, unknown>,
): () => void {
	const origReviewer = internals.readReviewerEvidence;
	const origCritic = internals.readCriticEvidence;
	internals.readReviewerEvidence = mock((d: string, phase: number) => {
		const verdict = runStateVerdict(
			`${d}/.swarm/turbo-state.json`,
			'lastReviewerVerdict',
		);
		return verdict
			? { phase, verdict, timestamp: new Date().toISOString() }
			: null;
	});
	internals.readCriticEvidence = mock((d: string, phase: number) => {
		const verdict = runStateVerdict(
			`${d}/.swarm/turbo-state.json`,
			'lastCriticVerdict',
		);
		return verdict
			? { phase, verdict, timestamp: new Date().toISOString() }
			: null;
	});
	return () => {
		internals.readReviewerEvidence = origReviewer;
		internals.readCriticEvidence = origCritic;
	};
}

/**
 * #4240 R1: mock the authenticated reviewer + critic verdict readers to a fixed
 * APPROVED for the duration of a test. Returns a restore function. Use in
 * success-path conformance tests that do not drive verdicts through run-state.
 */
export function mockLeanVerdictsApproved(
	internals: Record<string, unknown>,
	phase: number,
): () => void {
	const origReviewer = internals.readReviewerEvidence;
	const origCritic = internals.readCriticEvidence;
	const approved = () => ({
		phase,
		verdict: 'APPROVED',
		reason: null,
		timestamp: new Date().toISOString(),
	});
	internals.readReviewerEvidence = mock(approved);
	internals.readCriticEvidence = mock(approved);
	return () => {
		internals.readReviewerEvidence = origReviewer;
		internals.readCriticEvidence = origCritic;
	};
}

/**
 * #4240: build + seal a phase-council verdict record through the authenticated
 * boundary. The record shape lives here so the (over-cap) phase-council test
 * file does not grow (FR-006 ratchet).
 */
export function writePhaseCouncilRecord<
	T extends {
		version: string;
		reviewHash: string;
		policyDigest: string;
		identityDigest: string;
	},
>(
	projectRoot: string,
	opts: { phaseNumber: number; verdict: string; quorumSize: number },
	identity: T,
	ts: string,
): void {
	const rel = '.swarm/evidence/1/phase-council.json';
	writeAuthenticatedRecordSync(
		evidenceRecordBinding(projectRoot, {
			phase: '1',
			recordFamily: 'phase-council',
			relativePath: rel,
		}),
		rel,
		Buffer.from(
			JSON.stringify({
				schema_version: '1.0.0',
				task_id: 'phase-1',
				created_at: ts,
				updated_at: ts,
				entries: [
					{
						type: 'phase-council',
						phase_number: opts.phaseNumber,
						scope: 'phase',
						timestamp: ts,
						verdict: opts.verdict,
						quorumSize: opts.quorumSize,
						requiredFixes: [],
						advisoryNotes: [],
						advisoryFindings: [],
						roundNumber: 1,
						allCriteriaMet: true,
						identity_version: identity.version,
						review_hash: identity.reviewHash,
						policy_digest: identity.policyDigest,
						identity_digest: identity.identityDigest,
					},
				],
			}),
		),
	);
}
