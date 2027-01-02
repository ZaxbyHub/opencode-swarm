/**
 * Shared fixture helper for Lean Turbo phase-level evidence (issue #2954).
 *
 * Writes the integrated-diff evidence artifact that the phase-readiness
 * check 7 reads (src/turbo/lean/phase-ready.ts): `.swarm/evidence/<phase>/
 * lean-turbo/lean-turbo-phase.json` with a truthy `integratedDiffSummary` —
 * the same path the runner's writePhaseEvidence writes in production.
 * Since the `integrated_diff_required` default flipped to true (projected
 * from DEFAULT_LEAN_TURBO_CONFIG), no-config test fixtures must satisfy
 * check 7 to keep asserting their actual subject (checks 1-6, 8, 9).
 *
 * #4240: the phase-readiness reader authenticates this record before trusting
 * it, so the fixture is sealed through the authenticated boundary with the
 * SAME binding the reader derives (phase, recordFamily 'lean-turbo-phase',
 * relativePath). A headless fixture would be quarantined and check 7 would
 * read it as missing.
 */
import {
	evidenceRecordBinding,
	writeAuthenticatedRecordSync,
} from '../../src/evidence/authenticated-file';

export function writeLeanDiffEvidence(dir: string, phase: number): void {
	// writeAuthenticatedRecordSync creates the parent directory itself.
	const rel = `.swarm/evidence/${phase}/lean-turbo/lean-turbo-phase.json`;
	writeAuthenticatedRecordSync(
		evidenceRecordBinding(dir, {
			phase: String(phase),
			recordFamily: 'lean-turbo-phase',
			relativePath: rel,
		}),
		rel,
		Buffer.from(
			JSON.stringify({
				phase,
				integratedDiffSummary: 'fixture integrated diff summary',
			}),
		),
	);
}

/**
 * #4240: seal an arbitrary lean-turbo record through the authenticated
 * boundary with the SAME binding the fail-closed reader derives (phase,
 * recordFamily, relativePath, and taskId for lane records). Shared so the
 * lean test files do not each carry a local copy — over-cap test files must
 * not grow (FR-006 ratchet).
 */
export function sealLeanRecord(
	dir: string,
	phase: number,
	recordFamily: string,
	rel: string,
	content: string,
	taskId?: string,
): void {
	writeAuthenticatedRecordSync(
		evidenceRecordBinding(dir, {
			phase: String(phase),
			recordFamily,
			relativePath: rel,
			...(taskId !== undefined ? { taskId } : {}),
		}),
		rel,
		Buffer.from(content),
	);
}
