/**
 * #4240: seal a council-evidence record through the authenticated boundary
 * with the SAME binding the fail-closed council gate derives (phase,
 * recordFamily, relativePath). Shared so the phase/final council test files
 * do not each carry a local copy — over-cap test files must not grow
 * (FR-006 ratchet).
 */
import {
	evidenceRecordBinding,
	writeAuthenticatedRecordSync,
} from '../../src/evidence/authenticated-file';

export function sealCouncilRecord(
	dir: string,
	phase: string,
	recordFamily: string,
	rel: string,
	content: string,
): void {
	writeAuthenticatedRecordSync(
		evidenceRecordBinding(dir, {
			phase,
			recordFamily,
			relativePath: rel,
		}),
		rel,
		Buffer.from(content),
	);
}
