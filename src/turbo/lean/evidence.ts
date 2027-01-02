/**
 * Lean Turbo Lane Evidence Module.
 *
 * Writes and reads lane-level and phase-level evidence for Lean Turbo executions.
 * Evidence files are stored under `.swarm/evidence/{phase}/lean-turbo/`:
 *
 * - `{laneId}.json` — per-lane evidence
 * - `lean-turbo-phase.json` — aggregated phase evidence
 *
 * All writes use atomic temp+rename to prevent partial-file artifacts on failure.
 */

import * as syncFs from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
	evidenceRecordBinding,
	readAuthenticatedRecord,
	writeAuthenticatedRecord,
} from '../../evidence/authenticated-file';
import { invalidateCachedArtifact } from '../../utils/swarm-artifact-cache';

/**
 * Evidence record for a single lane.
 */
export interface LaneEvidence {
	laneId: string;
	taskIds: string[];
	files: string[];
	status: 'pending' | 'running' | 'completed' | 'failed' | 'blocked';
	startedAt?: string;
	completedAt?: string;
	error?: string;
	/**
	 * #3728 feedback: bounded provider diagnostic retained when a real-output
	 * lane settles `completed` despite a provider refusal (no-text refusals take
	 * the failed branch and use `error` instead).
	 */
	providerError?: string;
	agent?: string;
	sessionId?: string;
	mergeBackFailure?: {
		laneId: string;
		branchName?: string;
		worktreePath: string;
		status: 'failed' | 'partial' | 'conflict';
		reason: string;
		committedHash?: string;
		conflictFiles?: string[];
	};
}

import type { LeanTurboConfig } from '../../config/schema';

export interface ValidationArtifact {
	status: 'unknown' | 'passed' | 'failed';
	command?: string;
	stdoutTail?: string;
	stderrTail?: string;
	summary?: string;
}

/**
 * Aggregated evidence for an entire Lean Turbo phase.
 */
export interface PhaseEvidence {
	phase: number;
	planId: string;
	lanes: LaneEvidence[];
	degradedTasks: { taskId: string; reason: string }[];
	startedAt: string;
	completedAt?: string;
	status: 'running' | 'completed' | 'failed';
	/** Paths to lane evidence files (e.g., `.swarm/evidence/{phase}/lean-turbo/{laneId}.json`) */
	evidencePaths?: string[];
	/** Summary of integrated diff across all lanes */
	integratedDiffSummary?: string;
	/** Integrated reviewer verdict */
	reviewerVerdict?: 'APPROVED' | 'NEEDS_REVISION' | 'REJECTED';
	/** Critic verdict */
	criticVerdict?:
		| 'APPROVED'
		| 'NEEDS_REVISION'
		| 'REJECTED'
		| 'ESCALATE_TO_HUMAN';
	/** Bounded raw validation artifacts for reviewer/critic evidence packages */
	validationArtifacts?: {
		build?: ValidationArtifact;
		test?: ValidationArtifact;
		lint?: ValidationArtifact;
	};
	/** Snapshot of lean turbo config used for this phase */
	configSnapshot?: LeanTurboConfig;
	/** ISO timestamp when phase evidence was written (distinct from startedAt/completedAt) */
	timestamp?: string;
}

/**
 * Derives the lean-turbo evidence directory for a given phase.
 */
function leanTurboEvidenceDir(directory: string, phase: number): string {
	return path.join(
		directory,
		'.swarm',
		'evidence',
		String(phase),
		'lean-turbo',
	);
}

/**
 * Validates a laneId to prevent path traversal attacks.
 *
 * Rejects laneIds that:
 * - Contain path separators (/ or \\)
 * - Contain .. segments
 * - Are absolute paths (starting with / or drive letters like C:)
 * - Are empty strings
 * - Exceed 128 characters
 *
 * @throws Error with descriptive message if laneId is invalid
 */
function validateLaneId(laneId: string): void {
	if (laneId.length === 0) {
		throw new Error(`Invalid laneId: empty string is not allowed`);
	}
	if (laneId.length > 128) {
		throw new Error(
			`Invalid laneId: exceeds maximum length of 128 characters (got ${laneId.length})`,
		);
	}
	if (laneId.includes('/') || laneId.includes('\\')) {
		throw new Error(
			`Invalid laneId: path separators are not allowed (got "${laneId}")`,
		);
	}
	if (laneId.includes('..')) {
		throw new Error(
			`Invalid laneId: parent-directory references are not allowed (got "${laneId}")`,
		);
	}
	// Check for absolute paths (starting with / or drive letter like C:)
	if (laneId.startsWith('/') || /^[a-zA-Z]:/i.test(laneId)) {
		throw new Error(
			`Invalid laneId: absolute paths are not allowed (got "${laneId}")`,
		);
	}
}

/**
 * Derives the lane evidence file path for a given lane.
 *
 * @throws Error if laneId fails validation
 */
function laneEvidencePath(
	directory: string,
	phase: number,
	laneId: string,
): string {
	validateLaneId(laneId);

	const expectedDir = leanTurboEvidenceDir(directory, phase);
	const resolvedPath = path.resolve(path.join(expectedDir, `${laneId}.json`));
	const resolvedDir = path.resolve(expectedDir);

	// Ensure the resolved path is actually contained within the expected directory
	if (
		!resolvedPath.startsWith(resolvedDir + path.sep) &&
		resolvedPath !== resolvedDir
	) {
		throw new Error(
			`Invalid laneId: path traversal detected (got "${laneId}")`,
		);
	}

	return resolvedPath;
}

/**
 * Derives the phase evidence file path.
 */
function phaseEvidencePath(directory: string, phase: number): string {
	return path.join(
		leanTurboEvidenceDir(directory, phase),
		'lean-turbo-phase.json',
	);
}

/**
 * #4240: authenticated binding for a lean-turbo record. Lane records are keyed
 * by laneId; the phase aggregate and reviewer/critic records are keyed by their
 * record family. The head lives in the user-scoped hive, never in the workspace.
 */
function leanBinding(
	directory: string,
	phase: number,
	recordFamily: string,
	relativePath: string,
	taskId?: string,
) {
	return evidenceRecordBinding(directory, {
		phase: String(phase),
		recordFamily,
		relativePath,
		taskId,
	});
}

function laneRelativePath(phase: number, laneId: string): string {
	return `.swarm/evidence/${phase}/lean-turbo/${laneId}.json`;
}

function phaseRelativePath(phase: number): string {
	return `.swarm/evidence/${phase}/lean-turbo/lean-turbo-phase.json`;
}

function quarantineHeadlessMember(
	directory: string,
	relativePath: string,
): void {
	const member = path.join(directory, ...relativePath.split('/'));
	try {
		syncFs.renameSync(member, `${member}.legacy-quarantined`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}

/**
 * Writes a single lane's evidence to disk.
 *
 * Uses atomic write (temp file + rename) so readers never see a partial file.
 *
 * @param directory - Project root directory
 * @param phase - Phase number
 * @param evidence - Lane evidence to persist
 * @throws Error if laneId fails validation
 */
export async function writeLaneEvidence(
	directory: string,
	phase: number,
	evidence: LaneEvidence,
): Promise<void> {
	const targetPath = laneEvidencePath(directory, phase, evidence.laneId);
	const rel = laneRelativePath(phase, evidence.laneId);
	const binding = leanBinding(
		directory,
		phase,
		'lean-turbo-lane',
		rel,
		evidence.laneId,
	);
	await writeAuthenticatedRecord(
		binding,
		rel,
		Buffer.from(JSON.stringify(evidence, null, 2)),
	);
	invalidateCachedArtifact(targetPath);
}

/**
 * Reads a single lane's evidence from disk.
 *
 * @param directory - Project root directory
 * @param phase - Phase number
 * @param laneId - Lane identifier
 * @returns Parsed LaneEvidence, or null if file does not exist or is invalid
 * @throws Error if laneId fails validation
 */
export async function readLaneEvidence(
	directory: string,
	phase: number,
	laneId: string,
): Promise<LaneEvidence | null> {
	// #4240: authenticate the lane record before trusting it. A missing head or
	// a byte mismatch throws (fail closed); an authenticated absence returns null.
	// Validate the laneId first so a traversal-shaped id is rejected before it can
	// shape the record path (mirrors writeLaneEvidence's laneEvidencePath guard).
	validateLaneId(laneId);
	const rel = laneRelativePath(phase, laneId);
	const binding = leanBinding(directory, phase, 'lean-turbo-lane', rel, laneId);
	let bytes: Buffer | null;
	try {
		bytes = readAuthenticatedRecord(binding, rel);
	} catch (error) {
		const message = String(error);
		if (
			!message.includes('missing authenticated head') &&
			!message.includes('missing authentication key')
		)
			throw error;
		quarantineHeadlessMember(directory, rel);
		return null;
	}
	if (bytes === null) return null;
	try {
		return JSON.parse(bytes.toString('utf-8')) as LaneEvidence;
	} catch {
		// Invalid JSON under a valid head — treat as missing
		return null;
	}
}

/**
 * Writes phase-level aggregated evidence to disk.
 *
 * Uses atomic write (temp file + rename).
 *
 * @param directory - Project root directory
 * @param evidence - Phase evidence to persist
 */
export async function writePhaseEvidence(
	directory: string,
	evidence: PhaseEvidence,
): Promise<void> {
	const targetPath = phaseEvidencePath(directory, evidence.phase);
	const rel = phaseRelativePath(evidence.phase);
	const binding = leanBinding(
		directory,
		evidence.phase,
		'lean-turbo-phase',
		rel,
	);
	await writeAuthenticatedRecord(
		binding,
		rel,
		Buffer.from(JSON.stringify(evidence, null, 2)),
	);
	invalidateCachedArtifact(targetPath);
}

/**
 * Reads phase-level aggregated evidence from disk.
 *
 * @param directory - Project root directory
 * @param phase - Phase number
 * @returns Parsed PhaseEvidence, or null if file does not exist or is invalid
 */
export async function readPhaseEvidence(
	directory: string,
	phase: number,
): Promise<PhaseEvidence | null> {
	// #4240: authenticate the phase aggregate before trusting it.
	const rel = phaseRelativePath(phase);
	const binding = leanBinding(directory, phase, 'lean-turbo-phase', rel);
	let bytes: Buffer | null;
	try {
		bytes = readAuthenticatedRecord(binding, rel);
	} catch (error) {
		if (!String(error).includes('missing authenticated head')) throw error;
		quarantineHeadlessMember(directory, rel);
		return null;
	}
	if (bytes === null) return null;
	try {
		return JSON.parse(bytes.toString('utf-8')) as PhaseEvidence;
	} catch {
		return null;
	}
}

/**
 * Lists all lane evidence files for a given phase.
 *
 * Reads every `.json` file in the lean-turbo evidence directory and returns
 * parsed LaneEvidence objects. Files that cannot be read or parsed are skipped.
 *
 * @param directory - Project root directory
 * @param phase - Phase number
 * @returns Array of LaneEvidence, skipping any invalid files
 */
export async function listLaneEvidence(
	directory: string,
	phase: number,
): Promise<LaneEvidence[]> {
	const evidenceDir = leanTurboEvidenceDir(directory, phase);

	let entries: string[];
	try {
		entries = await fs.readdir(evidenceDir);
	} catch (error) {
		// Directory doesn't exist — return empty list
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') {
			return [];
		}
		throw error;
	}
	// fs.readdir returns entries in filesystem-dependent order (ext4 vs APFS
	// differ), which made laneSummaries[0].laneId nondeterministic across OSes
	// (issue #1729 merge_group: macOS returned lane-2 before lane-1). Sort for
	// deterministic cross-platform lane ordering.
	entries.sort();

	const lanes: LaneEvidence[] = [];

	for (const entry of entries) {
		if (!entry.endsWith('.json')) {
			continue;
		}
		// Skip the phase-level file
		if (entry === 'lean-turbo-phase.json') {
			continue;
		}

		const laneId = entry.slice(0, -'.json'.length);
		const rel = laneRelativePath(phase, laneId);
		let bytes: Buffer | null;
		try {
			// #4240: only authenticated lane records are listed; a headless or
			// mismatched file is non-authoritative and is skipped.
			bytes = readAuthenticatedRecord(
				leanBinding(directory, phase, 'lean-turbo-lane', rel, laneId),
				rel,
			);
		} catch {
			continue;
		}
		if (bytes === null) continue;

		try {
			const parsed = JSON.parse(bytes.toString('utf-8')) as LaneEvidence;
			lanes.push(parsed);
		} catch {}
	}

	return lanes;
}
