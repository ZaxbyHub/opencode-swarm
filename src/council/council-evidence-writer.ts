/**
 * Work Complete Council — evidence writer.
 *
 * Stamps the council synthesis result into `.swarm/evidence/{taskId}.json`
 * under `gates.council`, matching the shape other gate writers use and the
 * shape that `check_gate_status` and `update_task_status` consume (they read
 * `evidence.gates[gateName]`). Council-specific fields (verdict, vetoedBy,
 * roundNumber, allCriteriaMet) are stored alongside the standard GateInfo
 * fields (sessionId, timestamp, agent); existing consumers only check
 * `gates.council != null`, so the extras are compatible.
 *
 * Existing fields in the evidence file — top-level keys AND other `gates[*]`
 * entries — are preserved across the write. The raw taskId is used as the
 * filename; defense-in-depth regex validation rejects malformed IDs before
 * any filesystem op.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
	readAuthenticatedFiles,
	taskEvidenceBinding,
	taskEvidencePairPaths,
	writeAuthenticatedFiles,
} from '../evidence/authenticated-file.js';
import {
	taskEvidencePath,
	withTaskEvidenceLock,
} from '../evidence/task-file.js';
import {
	assertTaskEvidenceWriteAllowed,
	getTaskWorkflowSnapshot,
	parseTaskEvidence,
} from '../gate-evidence.js';
// #3915 AC3: the council gate entry's sessionId mirrors the model-authored
// synthesis swarmId, so it crosses the durable boundary redacted (below).
import { redactEvidenceText } from '../security/evidence-redaction';
import { assertProjectRoot } from '../utils/project-boundary.js';
import type { CouncilReviewIdentity } from './council-review-identity';
import { councilIdentityEvidenceFields } from './council-review-identity';
import type { CouncilSynthesis } from './types';

const EVIDENCE_DIR = '.swarm/evidence';
// Validates raw taskId for evidence file paths — must match check_gate_status and gate-evidence
// which both use `${taskId}.json` (no sanitization). This differs intentionally from
// criteria-store.ts which uses safeId() for .swarm/council/ filenames (dots → underscores).
// Leading zeros (e.g., "01.1") are accepted — matches the canonical STRICT_TASK_ID_PATTERN in src/validation/task-id.ts.
const VALID_TASK_ID = /^\d+\.\d+(\.\d+)*$/;
const COUNCIL_GATE_NAME = 'council';
const COUNCIL_AGENT_ID = 'architect';
// Lenient read-before-merge schema: accepts any non-null object to validate
// that the evidence file contains a valid JSON object before merging.
// Rejects primitive root values (null, arrays, strings, numbers) that would
// indicate file corruption. Field-level validation is NOT performed here — the
// read-before-merge pattern must accept output from any gate writer.
// The real defense-in-depth against prototype pollution is the
// safeAssignOwnProps/FORBIDDEN_KEYS filtering applied after parsing (below).
const EvidenceFileSchema = z.record(z.string(), z.unknown());

/**
 * Dependency-injection seam for testing. Tests can temporarily replace
 * `withTaskEvidenceLock` to exercise error paths (e.g. EvidenceLockTimeoutError)
 * without mock.module leakage. Restore the entry in afterEach.
 */
export const _internals = {
	withTaskEvidenceLock,
};

/**
 * Merge existing own properties into the target, skipping keys that would
 * pollute the prototype chain even though object spread does not linkify them.
 * We still filter these defensively so malicious evidence files cannot add
 * enumerable own-properties named `__proto__` / `constructor` / `prototype`
 * to the resulting JSON.
 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safeAssignOwnProps(
	target: Record<string, unknown>,
	source: Record<string, unknown>,
): Record<string, unknown> {
	for (const key of Object.keys(source)) {
		if (FORBIDDEN_KEYS.has(key)) continue;
		const value = source[key];
		if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
			const nested = Object.create(null);
			safeAssignOwnProps(nested, value as Record<string, unknown>);
			target[key] = nested;
		} else if (Array.isArray(value)) {
			target[key] = value.map((item) => {
				if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
					const nested = Object.create(null);
					safeAssignOwnProps(nested, item as Record<string, unknown>);
					return nested;
				}
				return item;
			});
		} else {
			target[key] = value;
		}
	}
	return target;
}

export async function writeCouncilEvidence(
	workingDir: string,
	synthesis: CouncilSynthesis,
	attemptId?: string,
	expectedGeneration?: number,
	identity?: CouncilReviewIdentity,
): Promise<void> {
	// Defense in depth — library-level writer should not trust upstream validation.
	if (!VALID_TASK_ID.test(synthesis.taskId)) {
		throw new Error(
			`writeCouncilEvidence: invalid taskId "${synthesis.taskId}" — must match N.M or N.M.P format`,
		);
	}

	const dir = join(workingDir, EVIDENCE_DIR);
	assertProjectRoot(workingDir);
	mkdirSync(dir, { recursive: true });

	// Acquire the shared evidence lock and write atomically so this
	// read-modify-write cannot interleave with the delegation-gate hook's
	// read-modify-write on the same {taskId}.json — otherwise the unlocked,
	// non-atomic write could clobber concurrently-recorded gate evidence
	// (lost update) or leave a torn file (#978).
	await _internals.withTaskEvidenceLock(
		workingDir,
		synthesis.taskId,
		COUNCIL_AGENT_ID,
		async () => {
			assertTaskEvidenceWriteAllowed(workingDir, synthesis.taskId);
			const binding = taskEvidenceBinding(workingDir, synthesis.taskId);
			const pairPaths = taskEvidencePairPaths(synthesis.taskId);
			const pair = readAuthenticatedFiles(binding, pairPaths);
			const flatBytes = pair[0]?.bytes ?? null;
			const chainBytes = pair[1]?.bytes ?? null;
			// Read existing evidence (if any) and start from a clean prototype-free object.
			const existingRoot: Record<string, unknown> = Object.create(null);
			if (flatBytes !== null) {
				try {
					const raw = flatBytes.toString('utf-8');
					if (expectedGeneration !== undefined) {
						const exactEvidence = parseTaskEvidence(raw, synthesis.taskId);
						const workflow = getTaskWorkflowSnapshot(exactEvidence);
						if (
							!workflow.authoritative ||
							workflow.generation !== expectedGeneration ||
							workflow.state !== 'pre_check_passed'
						) {
							throw new Error(
								`TASK_COUNCIL_GENERATION_MISMATCH: expected pre_check_passed@${expectedGeneration}, found ${workflow.state}@${workflow.generation}`,
							);
						}
					}
					const parsed = EvidenceFileSchema.parse(JSON.parse(raw));
					safeAssignOwnProps(existingRoot, parsed);
					// Arrays, nulls, or corrupt JSON all fall through to a fresh start.
				} catch (error) {
					if (expectedGeneration !== undefined) throw error;
					// Corrupted evidence file — start fresh rather than crashing.
				}
			} else if (expectedGeneration !== undefined) {
				throw new Error(
					`TASK_COUNCIL_GENERATION_MISMATCH: no exact evidence exists for generation ${expectedGeneration}`,
				);
			}

			// Preserve any prior gates entries alongside the council entry.
			const existingGatesRaw = existingRoot.gates;
			const mergedGates: Record<string, unknown> = Object.create(null);
			if (
				existingGatesRaw &&
				typeof existingGatesRaw === 'object' &&
				!Array.isArray(existingGatesRaw)
			) {
				safeAssignOwnProps(
					mergedGates,
					existingGatesRaw as Record<string, unknown>,
				);
			}

			mergedGates[COUNCIL_GATE_NAME] = {
				// Standard GateInfo fields so check_gate_status / update_task_status see it.
				// #3915 AC3 (pattern: write-hallucination-evidence.ts / PR #3905):
				// unlike the structural session ids other gate writers record, this
				// value is the model-authored synthesis swarmId — the ONLY
				// model-authored string in the council gate entry — so it is
				// redacted at the persisted boundary. Verified before wrapping:
				// every reader of gates.council.sessionId consumes presence or
				// other fields (verdict/quorumSize/workflowGeneration/
				// identity_digest/attemptId/roundNumber) and NONE compares it by
				// equality against a live session identity, so the redacted copy
				// cannot break a gate decision (see the #3915 trace, F1 step 3).
				sessionId: redactEvidenceText(synthesis.swarmId),
				timestamp: synthesis.timestamp,
				agent: COUNCIL_AGENT_ID,
				// Council-specific extras — safe to carry; existing readers only check presence.
				verdict: synthesis.overallVerdict,
				vetoedBy: synthesis.vetoedBy,
				roundNumber: synthesis.roundNumber,
				allCriteriaMet: synthesis.allCriteriaMet,
				// Quorum metadata — read by applyRehydrationCache and the council
				// fast-path to validate the APPROVE was recorded with sufficient
				// distinct members. Old evidence files (pre-quorum) lack this field
				// and are conservatively rehydrated as quorumSize: 1.
				quorumSize: synthesis.quorumSize,
				// Council review identity (issue #2102): binds this approval to the
				// exact review-relevant plan content + council policy. The
				// rehydration consumer validates identity_digest against the current
				// identity; evidence without these fields is legacy and fails closed
				// on the fast path after the cutover.
				...(identity ? councilIdentityEvidenceFields(identity) : {}),
				...(expectedGeneration !== undefined
					? { workflowGeneration: expectedGeneration }
					: {}),
				...(attemptId ? { attemptId } : {}),
			};

			const updated: Record<string, unknown> = Object.create(null);
			safeAssignOwnProps(updated, existingRoot);
			updated.gates = mergedGates;
			// Ensure TaskEvidence schema-required fields are always present.
			// readTaskEvidenceRaw validates against TaskEvidenceSchema (requires taskId +
			// required_gates); council-only writes omit them when no prior gate evidence
			// exists, causing ZodError → false "gate not run" block in checkCouncilGate.
			if (!updated.taskId) updated.taskId = synthesis.taskId;
			if (!Array.isArray(updated.required_gates)) updated.required_gates = [];

			await writeAuthenticatedFiles(binding, [
				{
					path: pairPaths[0]!,
					bytes: Buffer.from(JSON.stringify(updated, null, 2)),
				},
				{ path: pairPaths[1]!, bytes: chainBytes },
			]);
		},
	);
}

export function hasCouncilEvidenceAttempt(
	workingDir: string,
	taskId: string,
	attemptId: string,
	roundNumber: number,
): boolean {
	if (!VALID_TASK_ID.test(taskId)) return false;
	try {
		const parsed = EvidenceFileSchema.parse(
			JSON.parse(readFileSync(taskEvidencePath(workingDir, taskId), 'utf-8')),
		);
		const gates = parsed.gates as Record<string, unknown> | undefined;
		const council = gates?.[COUNCIL_GATE_NAME] as
			| { attemptId?: unknown; roundNumber?: unknown }
			| undefined;
		return (
			council?.attemptId === attemptId && council.roundNumber === roundNumber
		);
	} catch {
		return false;
	}
}
