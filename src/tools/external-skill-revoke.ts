/**
 * external_skill_revoke — Revoke a previously promoted external skill.
 *
 * Atomically retires the SKILL.md from `.opencode/skills/generated/<slug>/`
 * and stamps the candidate with evaluation_verdict: 'revoked'.  The candidate
 * stays in quarantine for forensic audit.
 *
 * Uses an `_internals` DI seam for testability — no `mock.module` leakage.
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { loadPluginConfig } from '../config/loader.js';
import type {
	ExternalSkillCandidate,
	ExternalSkillsConfig,
} from '../config/schema.js';
import { SKILL_FRONTMATTER_READ_BYTES } from '../hooks/skill-scoring.js';
import {
	computeArtifactDigest,
	PROMOTED_ARTIFACT_MAX_BYTES,
} from '../services/external-skill-identity.js';
import type { ExternalSkillStore } from '../services/external-skill-store.js';
import {
	CandidateVerdictMismatchError,
	createExternalSkillStore,
} from '../services/external-skill-store.js';
import { createSwarmTool } from './create-tool.js';

// ---------------------------------------------------------------------------
// DI Seam — _internals
// ---------------------------------------------------------------------------

export const _internals = {
	loadConfig: (directory: string): ExternalSkillsConfig | undefined => {
		const pluginConfig = loadPluginConfig(directory);
		return pluginConfig.external_skills;
	},
	getTimestamp: (): string => new Date().toISOString(),
	/**
	 * Probe the promoted path with lstat (does NOT follow the final component).
	 * FB-210 — only 'missing' (ENOENT) authorizes the idempotent-success path;
	 * 'error' (any non-ENOENT inspection failure) and 'other' (non-regular
	 * file) must refuse the revoke.
	 */
	lstatTarget: async (
		filePath: string,
	): Promise<
		| { kind: 'file' }
		| { kind: 'symlink' }
		| { kind: 'other' }
		| { kind: 'missing' }
		| { kind: 'error'; code?: string }
	> => {
		try {
			const st = await fsp.lstat(filePath);
			if (st.isSymbolicLink()) return { kind: 'symlink' };
			if (st.isFile()) return { kind: 'file' };
			return { kind: 'other' };
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === 'ENOENT') return { kind: 'missing' };
			return { kind: 'error', code };
		}
	},
	retireSkillFile: async (
		filePath: string,
		options?: { expectedDigest?: string | null; expectedCandidateId?: string },
	): Promise<boolean> => {
		const { unlink } = await import('node:fs/promises');
		// Identity guard AT the destructive step (#3951 AC6): the caller's
		// earlier digest verification can be stale by the time the unlink
		// lands (a concurrent revoke can vacate the slug and a different
		// approved candidate can be promoted into it through the normal
		// exclusive-create path). When an expected digest is supplied, the
		// bounded read + hash happens immediately before the unlink and a
		// mismatch refuses the removal — the replacement file stays in place.
		// The success-path result contract is unchanged (true = removed,
		// false = was-missing/ENOENT); the refusal is a typed error, so
		// existing boolean wrappers keep compiling and forwarding wrappers
		// let it propagate. The residual hash→unlink gap inside this helper
		// remains honestly non-atomic (same stance as the in-code comment at
		// the call site — narrowed, not eliminated).
		if (typeof options?.expectedDigest === 'string') {
			// FB-210 semantics: only a MISSING file skips the digest check —
			// and under the guard, absence is TERMINAL (round-3 review): an
			// absent observation must not authorize a later unlink, because a
			// replacement created after the probe would be deleted unverified.
			// The idempotent false is returned directly; true stays reserved
			// for a verified removal.
			const probe = await _internals.lstatTarget(filePath);
			if (probe.kind === 'file') {
				const guard = await readTargetBounded(
					filePath,
					PROMOTED_ARTIFACT_MAX_BYTES,
				);
				if (!guard.ok) {
					throw new SkillFileDigestMismatchError(
						`Refusing to remove the promoted skill file at ${filePath}: it could not be read for the pre-removal identity check (${guard.reason}). File left in place; candidate left at its recorded verdict.`,
						{ observed: `<${guard.reason}>`, expected: options.expectedDigest },
					);
				}
				const digest = computeArtifactDigest(guard.content);
				if (digest !== options.expectedDigest) {
					throw new SkillFileDigestMismatchError(
						`Refusing to remove the promoted skill file at ${filePath}: its content no longer matches the recorded promoted digest (a replacement may have been promoted into the vacated slug). File left in place; candidate left at its recorded verdict.`,
						{ observed: digest, expected: options.expectedDigest },
					);
				}
			} else if (probe.kind === 'missing') {
				return false;
			} else {
				throw new SkillFileDigestMismatchError(
					`Refusing to remove the promoted skill file at ${filePath}: the pre-removal identity check found ${probe.kind === 'error' ? `an inspection error (${probe.code ?? 'unknown'})` : `a ${probe.kind}`} instead of a regular file. File left in place; candidate left at its recorded verdict.`,
					{ observed: `<${probe.kind}>`, expected: options.expectedDigest },
				);
			}
		}
		if (typeof options?.expectedCandidateId === 'string') {
			const probe = await _internals.lstatTarget(filePath);
			if (probe.kind === 'missing') return false;
			if (probe.kind !== 'file') {
				throw new SkillFileDigestMismatchError(
					`Refusing to remove legacy skill file at ${filePath}: its identity could not be checked. File left in place.`,
					{
						observed: `<${probe.kind}>`,
						expected: options.expectedCandidateId,
					},
				);
			}
			const read = await readTargetBounded(
				filePath,
				PROMOTED_ARTIFACT_MAX_BYTES,
			);
			if (
				!read.ok ||
				!hasLegacyCandidateIdentity(read.content, options.expectedCandidateId)
			) {
				throw new SkillFileDigestMismatchError(
					`Refusing to remove legacy skill file at ${filePath}: frontmatter does not identify candidate ${options.expectedCandidateId}. File left in place.`,
					{
						observed: '<unverified owner>',
						expected: options.expectedCandidateId,
					},
				);
			}
		}
		try {
			await unlink(filePath);
			return true;
		} catch (err: unknown) {
			const error = err as NodeJS.ErrnoException;
			if (error?.code === 'ENOENT') return false;
			throw err;
		}
	},
};

/**
 * Typed refusal thrown by the identity-guarded unlink (#3951 AC6). Throwing
 * (rather than returning a result union) keeps `_internals.retireSkillFile`'s
 * `Promise<boolean>` contract intact for every existing caller and test
 * double, while letting seam wrappers forward the refusal untouched.
 */
export class SkillFileDigestMismatchError extends Error {
	readonly observedDigest: string;
	readonly expectedDigest: string;
	constructor(
		message: string,
		digests: { observed: string; expected: string },
	) {
		super(message);
		this.name = 'SkillFileDigestMismatchError';
		this.observedDigest = digests.observed;
		this.expectedDigest = digests.expected;
	}
}

// ---------------------------------------------------------------------------
// Disabled message (shared across all external-skill stubs)
// ---------------------------------------------------------------------------

const DISABLED_MESSAGE =
	'External skill curation is not enabled. Set external_skills.curation_enabled to true in your opencode config.';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Slug validation — matches the sanitization output of external-skill-promote. */
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** SHA-256 shape accepted for structured promotion hashes. */
const HEX64_RE = /^[a-f0-9]{64}$/;

/** Windows paths compare case-insensitively. */
const IS_WIN = process.platform === 'win32';

function pathKey(p: string): string {
	return IS_WIN ? p.toLowerCase() : p;
}

/**
 * Legacy recovery requires an unambiguous owner in generated frontmatter. The
 * frontmatter window matches the bound promote enforces when it writes the
 * artifact, so any owner promote could write is recognizable here.
 */
function hasLegacyCandidateIdentity(
	content: string,
	candidateId: string,
): boolean {
	const lines = content.slice(0, SKILL_FRONTMATTER_READ_BYTES).split(/\r?\n/);
	if (lines[0] !== '---') return false;
	const end = lines.findIndex((line, index) => index > 0 && line === '---');
	if (end < 0) return false;
	const origin = lines
		.slice(1, end)
		.filter((line) => line.startsWith('promoted_from:'));
	const owners = lines
		.slice(1, end)
		.filter((line) => line.startsWith('candidate_id:'));
	return (
		origin.length === 1 &&
		origin[0] === 'promoted_from: external-skill-candidate' &&
		owners.length === 1 &&
		owners[0] === `candidate_id: ${candidateId}`
	);
}

/** Strictly-inside containment (a target EQUAL to the root is not inside). */
function isStrictlyInside(root: string, candidate: string): boolean {
	if (pathKey(candidate) === pathKey(root)) return false;
	return pathKey(candidate).startsWith(`${pathKey(root)}${path.sep}`);
}

/** Lexical generated-skill root every revoke target must live under. */
function generatedSkillRoot(directory: string): string {
	return path.resolve(directory, '.opencode', 'skills', 'generated');
}

interface StructuredPromotionTarget {
	targetPath: string;
	promotedContentHash: string | null;
}

/** Result of the single bounded fd-based verification read (RP-003). */
type BoundedRead =
	| { ok: true; content: string }
	| { ok: false; reason: 'oversize' | 'unreadable' };

/**
 * RP-003 — read the verification target through ONE file handle: open once,
 * fstat the handle, read at most limit+1 bytes, and refuse anything longer.
 * Reading the cap+1 byte detects a file that grew between the fstat and the
 * read (the old stat-then-readFile pair could read an unbounded file in that
 * window). The handle is always closed in finally.
 */
async function readTargetBounded(
	filePath: string,
	limit: number,
): Promise<BoundedRead> {
	let handle: fsp.FileHandle;
	try {
		handle = await fsp.open(filePath, 'r');
	} catch {
		return { ok: false, reason: 'unreadable' };
	}
	try {
		const st = await handle.stat();
		if (st.size > limit) return { ok: false, reason: 'oversize' };
		const buffer = Buffer.alloc(limit + 1);
		let offset = 0;
		while (offset <= limit) {
			const remaining = limit + 1 - offset;
			const { bytesRead } = await handle.read(
				buffer,
				offset,
				Math.min(65_536, remaining),
				offset,
			);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		if (offset > limit) return { ok: false, reason: 'oversize' };
		return { ok: true, content: buffer.toString('utf-8', 0, offset) };
	} catch {
		return { ok: false, reason: 'unreadable' };
	} finally {
		await handle.close();
	}
}

/**
 * A structured target without a recorded hash is a legitimate legacy identity
 * (the identity service treats it the same way), but with no digest to pin the
 * bytes it must still name a generated skill artifact: `<slug>/SKILL.md` with
 * a safe slug directory. Containment under the generated root is enforced
 * separately for every target.
 */
function isHashlessSkillTarget(directory: string, targetPath: string): boolean {
	const resolved = path.resolve(directory, targetPath.trim());
	return (
		path.basename(resolved) === 'SKILL.md' &&
		SAFE_SLUG_RE.test(path.basename(path.dirname(resolved)))
	);
}

/**
 * Resolve every distinct structured promotion identity (#3967). Automatic
 * verdict entries lacking target fields do not describe artifacts. Hashed
 * targets take precedence over legacy target-only entries at the same path.
 */
function findStructuredPromotionEntries(
	history: ExternalSkillCandidate['evaluation_history'],
): StructuredPromotionTarget[] {
	const targets: StructuredPromotionTarget[] = [];
	const seen = new Set<string>();
	for (const hashedPass of [true, false]) {
		for (let i = history.length - 1; i >= 0; i--) {
			const entry = history[i];
			if (!entry || entry.verdict !== 'promoted') continue;
			const targetPath =
				typeof entry.target_path === 'string' ? entry.target_path.trim() : '';
			if (!targetPath) continue;
			const hash =
				typeof entry.promoted_content_hash === 'string' &&
				HEX64_RE.test(entry.promoted_content_hash)
					? entry.promoted_content_hash
					: null;
			if (
				hashedPass ? hash === null : entry.promoted_content_hash !== undefined
			)
				continue;
			const key = pathKey(targetPath);
			if (seen.has(key)) continue;
			seen.add(key);
			targets.push({ targetPath, promotedContentHash: hash });
		}
	}
	return targets;
}

/**
 * Extract all legacy promotion slugs from a candidate's evaluation_history.
 *
 * LEGACY FALLBACK (#3822 K2): only used for candidates promoted before the
 * structured `target_path` + `promoted_content_hash` fields existed. The
 * containment checks apply to this path exactly as they do to the structured
 * target.
 *
 * Looks for the 'promoted' entry whose `reason` contains the target path
 * pattern `.opencode/skills/generated/<slug>/SKILL.md` and returns the slug.
 *
 * The extracted slug is validated against SAFE_SLUG_RE to prevent path
 * traversal (e.g. backslashes or directory traversal characters in a
 * corrupted history entry).
 *
 * Returns an empty list if no legacy target is present, or `null` if a
 * parsed slug fails validation.
 */
function extractLegacySlugsFromHistory(
	history: ExternalSkillCandidate['evaluation_history'],
): string[] | null {
	const slugs: string[] = [];
	for (const entry of history) {
		if (!entry) continue;
		if (
			entry.verdict === 'promoted' &&
			typeof entry.reason === 'string' &&
			entry.reason &&
			entry.target_path === undefined &&
			entry.promoted_content_hash === undefined
		) {
			const match = entry.reason.match(
				/\.opencode\/skills\/generated\/([^/]+)\/SKILL\.md/,
			);
			if (match) {
				const slug = match[1];
				if (!SAFE_SLUG_RE.test(slug)) return null;
				if (!slugs.includes(slug)) slugs.push(slug);
			}
		}
	}
	return slugs;
}

/**
 * A vacated slug can later contain another promoted candidate's file. Only a
 * current, independently recorded promotion plus matching file identity may
 * turn that old target into an already-gone target for this candidate.
 */
async function isVerifiedForeignPromotion(
	store: ExternalSkillStore,
	directory: string,
	candidateId: string,
	targetPath: string,
	content: string,
): Promise<boolean> {
	const targetKey = pathKey(targetPath);
	const digest = computeArtifactDigest(content);
	for (const other of await store.list({ verdict: 'promoted' })) {
		if (
			other.id === candidateId ||
			!Array.isArray(other.evaluation_history) ||
			!hasLegacyCandidateIdentity(content, other.id)
		) {
			continue;
		}
		if (
			findStructuredPromotionEntries(other.evaluation_history).some(
				(entry) =>
					pathKey(path.resolve(directory, entry.targetPath)) === targetKey &&
					(entry.promotedContentHash === null ||
						entry.promotedContentHash === digest),
			)
		) {
			return true;
		}
		const legacySlugs = extractLegacySlugsFromHistory(other.evaluation_history);
		if (
			legacySlugs?.some(
				(slug) =>
					pathKey(
						path.resolve(
							directory,
							'.opencode',
							'skills',
							'generated',
							slug,
							'SKILL.md',
						),
					) === targetKey,
			)
		) {
			return true;
		}
	}
	return false;
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const external_skill_revoke: ReturnType<typeof createSwarmTool> =
	createSwarmTool({
		description:
			'Revoke a previously promoted external skill. Resolves the structured promotion identity (target_path + promoted_content_hash) from the candidate record, refuses targets outside .opencode/skills/generated/ or whose final path component is a symlink, retires the SKILL.md, and stamps the candidate as revoked. Structured promotion records are hash-verified before unlink; legacy records require matching candidate ownership in generated frontmatter. Returns a disabled message when external_skills.curation_enabled is false.',
		args: {
			candidate_id: z
				.string()
				.min(1)
				.describe('The UUID of the promoted candidate to revoke'),
			reason: z
				.string()
				.min(1)
				.describe('Human-readable reason for revocation'),
		},
		execute: async (args: unknown, directory: string): Promise<string> => {
			// Safe args extraction
			let candidateId: unknown;
			let reason: unknown;

			try {
				if (args && typeof args === 'object') {
					const obj = args as Record<string, unknown>;
					candidateId = obj.candidate_id;
					reason = obj.reason;
				}
			} catch {
				// Malicious getter threw
			}

			// Resolve config — if curation is not enabled, return disabled message
			let config: ExternalSkillsConfig | undefined;
			try {
				config = _internals.loadConfig(directory);
			} catch {
				return JSON.stringify({
					success: false,
					error: 'Failed to load plugin configuration',
				});
			}

			if (!config || !config.curation_enabled) {
				return DISABLED_MESSAGE;
			}

			// Validate required candidate_id
			if (typeof candidateId !== 'string' || candidateId.trim().length === 0) {
				return JSON.stringify({
					success: false,
					error: 'candidate_id is required and must be a non-empty string',
				});
			}

			// Validate required reason
			if (typeof reason !== 'string' || reason.trim().length === 0) {
				return JSON.stringify({
					success: false,
					error: 'reason is required and must be a non-empty string',
				});
			}

			// Create store
			const store = createExternalSkillStore(directory, {
				max_candidates: config.max_candidates,
			});

			try {
				// Get candidate by ID — verify it exists
				const candidate = await store.get(candidateId);

				if (!candidate) {
					return JSON.stringify({
						success: false,
						error: 'Candidate not found',
					});
				}

				if (
					candidate.evaluation_verdict === 'rejected' &&
					Array.isArray(candidate.evaluation_history) &&
					candidate.evaluation_history.some(
						(entry) =>
							!entry || typeof entry !== 'object' || Array.isArray(entry),
					)
				) {
					return JSON.stringify({
						success: false,
						error:
							'Cannot revoke: evaluation history contains malformed entries. Candidate and files left unchanged; manually inspect the candidate record and any related generated files before recovery.',
					});
				}

				// A historical promote-then-reject could strand an approved
				// artifact. Allow recovery only when promotion history exists.
				if (
					candidate.evaluation_verdict !== 'promoted' &&
					!(
						candidate.evaluation_verdict === 'rejected' &&
						Array.isArray(candidate.evaluation_history) &&
						candidate.evaluation_history.some(
							(entry) => entry.verdict === 'promoted',
						)
					)
				) {
					return JSON.stringify({
						success: false,
						error: 'Only promoted candidates can be revoked',
					});
				}

				// Refuse an incomplete structured identity rather than stamping
				// the candidate revoked while one recorded target remains live.
				// Rejected: an invalid/empty target_path, an invalid hash when one
				// is present, a hash with no target_path, and a hash-less target
				// that is not a <slug>/SKILL.md artifact. A target_path with no
				// hash is a valid legacy identity and stays revocable.
				const history: unknown = candidate.evaluation_history;
				if (!Array.isArray(history)) {
					return JSON.stringify({
						success: false,
						error: `Cannot revoke: promotion history is not a list. Candidate and files left unchanged; inspect .swarm/skills/candidates/${candidateId}.json and the generated skill file it names by hand.`,
					});
				}
				const malformedIdentity = candidate.evaluation_history.some((entry) => {
					if (!entry || typeof entry !== 'object') return true;
					if (entry.verdict !== 'promoted') return false;
					const hasPath = entry.target_path !== undefined;
					const hasHash = entry.promoted_content_hash !== undefined;
					if (
						!hasPath &&
						!hasHash &&
						entry.reason !== undefined &&
						typeof entry.reason !== 'string'
					) {
						return true;
					}
					if (hasPath) {
						if (
							typeof entry.target_path !== 'string' ||
							entry.target_path.trim().length === 0
						) {
							return true;
						}
						if (
							!hasHash &&
							!isHashlessSkillTarget(directory, entry.target_path)
						) {
							return true;
						}
					}
					return (
						hasHash &&
						(!hasPath ||
							typeof entry.promoted_content_hash !== 'string' ||
							!HEX64_RE.test(entry.promoted_content_hash))
					);
				});
				if (malformedIdentity) {
					return JSON.stringify({
						success: false,
						error:
							'Cannot revoke: promotion history contains an incomplete structured artifact identity. Candidate and files left unchanged.',
					});
				}
				// Include every legacy prose target as well as structured ones.
				// A mixed history can arise across an upgrade; neither kind may
				// disappear from the removal path.
				const structuredEntries = findStructuredPromotionEntries(
					candidate.evaluation_history,
				);
				const legacySlugs = extractLegacySlugsFromHistory(
					candidate.evaluation_history,
				);
				if (legacySlugs === null) {
					return JSON.stringify({
						success: false,
						error:
							'Cannot revoke: promotion history contains an invalid legacy skill slug. Candidate and files left unchanged.',
					});
				}
				const promotionTargets: StructuredPromotionTarget[] = [
					...structuredEntries,
				];
				const seenTargets = new Set(
					structuredEntries.map((entry) =>
						pathKey(path.resolve(directory, entry.targetPath)),
					),
				);
				for (const slug of legacySlugs) {
					const targetPath = path.resolve(
						directory,
						'.opencode',
						'skills',
						'generated',
						slug,
						'SKILL.md',
					);
					const key = pathKey(targetPath);
					if (seenTargets.has(key)) continue;
					seenTargets.add(key);
					promotionTargets.push({ targetPath, promotedContentHash: null });
				}
				if (promotionTargets.length === 0) {
					return JSON.stringify({
						success: false,
						error:
							'Cannot revoke: unable to determine the skill slug or target from promotion history. Candidate and files left unchanged.',
					});
				}
				const foreignOwnedPaths: string[] = [];
				const verifiedTargets: {
					lexicalTarget: string;
					recordedHash: string | null;
				}[] = [];
				for (const promotionTarget of promotionTargets) {
					const lexicalTarget = path.resolve(
						directory,
						promotionTarget.targetPath,
					);
					const recordedHash = promotionTarget.promotedContentHash;

					// Containment (lexical): outside absolute paths and traversal are
					// rejected even when the file is missing.
					const rootLexical = generatedSkillRoot(directory);
					if (!isStrictlyInside(rootLexical, lexicalTarget)) {
						return JSON.stringify({
							success: false,
							error: `Refusing to revoke: promotion target escapes the generated-skill root (${lexicalTarget})`,
						});
					}

					// Target inspection (F-003/FB-210). lstat does NOT follow the
					// final component, so a symlink sitting at the promoted path is
					// detected directly; only ENOENT authorizes the idempotent
					// "missing file" success — any other inspection error or a
					// non-regular file refuses the revoke (no unlink, verdict
					// unchanged).
					const targetProbe = await _internals.lstatTarget(lexicalTarget);
					if (targetProbe.kind === 'symlink') {
						return JSON.stringify({
							success: false,
							error: `Refusing to revoke: promotion target is a symlink (${lexicalTarget}). File and candidate left unchanged.`,
						});
					}
					if (targetProbe.kind === 'other') {
						return JSON.stringify({
							success: false,
							error: `Refusing to revoke: promotion target is not a regular file (${lexicalTarget}). File and candidate left unchanged.`,
						});
					}
					if (targetProbe.kind === 'error') {
						return JSON.stringify({
							success: false,
							error: `Refusing to revoke: promotion target could not be inspected (${targetProbe.code ?? 'unknown error'}). File and candidate left unchanged.`,
						});
					}
					const fileExists = targetProbe.kind === 'file';

					if (fileExists) {
						const realRoot = await fsp
							.realpath(rootLexical)
							.catch(() => rootLexical);
						let canonicalTarget: string;
						try {
							canonicalTarget = await fsp.realpath(lexicalTarget);
						} catch {
							return JSON.stringify({
								success: false,
								error: `Failed to revoke candidate: cannot resolve promotion target ${lexicalTarget}`,
							});
						}
						// Symlink/junction escapes resolve outside the generated root.
						if (!isStrictlyInside(realRoot, canonicalTarget)) {
							return JSON.stringify({
								success: false,
								error: `Refusing to revoke: promotion target resolves outside the generated-skill root (${canonicalTarget})`,
							});
						}
						// Refuse to unlink bytes that no longer match the recorded
						// promotion hash — the artifact may have been modified after
						// approval; the file AND the candidate verdict stay unchanged.
						if (recordedHash !== null) {
							const read = await readTargetBounded(
								lexicalTarget,
								PROMOTED_ARTIFACT_MAX_BYTES,
							);
							if (!read.ok && read.reason === 'oversize') {
								return JSON.stringify({
									success: false,
									error: `Refusing to revoke: promotion target exceeds the ${PROMOTED_ARTIFACT_MAX_BYTES}-byte verification bound`,
								});
							}
							if (!read.ok) {
								return JSON.stringify({
									success: false,
									error:
										'Failed to revoke candidate: promotion target is unreadable',
								});
							}
							const digest = computeArtifactDigest(read.content);
							if (digest !== recordedHash) {
								if (
									await isVerifiedForeignPromotion(
										store,
										directory,
										candidateId,
										lexicalTarget,
										read.content,
									)
								) {
									foreignOwnedPaths.push(lexicalTarget);
									continue;
								}
								return JSON.stringify({
									success: false,
									error:
										'Refusing to revoke: the file at the structured target does not match the recorded promoted content hash (possible post-approval modification). File left in place; candidate verdict unchanged. If a rejected candidate now owns this path, revoke that candidate first.',
								});
							}
						} else {
							const read = await readTargetBounded(
								lexicalTarget,
								PROMOTED_ARTIFACT_MAX_BYTES,
							);
							if (
								read.ok &&
								!hasLegacyCandidateIdentity(read.content, candidateId) &&
								(await isVerifiedForeignPromotion(
									store,
									directory,
									candidateId,
									lexicalTarget,
									read.content,
								))
							) {
								foreignOwnedPaths.push(lexicalTarget);
								continue;
							}
							if (
								!read.ok ||
								!hasLegacyCandidateIdentity(read.content, candidateId)
							) {
								return JSON.stringify({
									success: false,
									error:
										'Refusing to revoke: legacy promotion target does not identify this candidate. File and record left unchanged; inspect the generated skill owner and reconcile the stale candidate record manually.',
								});
							}
						}
					}

					verifiedTargets.push({ lexicalTarget, recordedHash });
				}

				// Validate every target before deleting any. The helper repeats the
				// identity check immediately before each unlink. The remaining
				// check-to-unlink window is non-atomic on supported filesystems.
				const removedPaths: string[] = [];
				for (const { lexicalTarget, recordedHash } of verifiedTargets) {
					try {
						const removed = await _internals.retireSkillFile(lexicalTarget, {
							expectedDigest: recordedHash,
							expectedCandidateId:
								recordedHash === null ? candidateId : undefined,
						});
						if (removed) removedPaths.push(lexicalTarget);
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						return JSON.stringify({
							success: false,
							candidate_id: candidateId,
							skill_file_removed: removedPaths.length > 0,
							removed_count: removedPaths.length,
							removed_paths: removedPaths.slice(0, 16),
							error: `Revoke stopped after removing ${removedPaths.length} skill file(s); candidate record left at '${candidate.evaluation_verdict}' for a retry. ${message}`,
						});
					}
				}
				// The foreign owner's file is deliberately retained. Recheck it
				// immediately before changing this record, so a replacement during
				// removal cannot silently become an orphaned former-owner artifact.
				for (const foreignPath of foreignOwnedPaths) {
					const probe = await _internals.lstatTarget(foreignPath);
					if (probe.kind === 'missing') continue;
					const read =
						probe.kind === 'file'
							? await readTargetBounded(
									foreignPath,
									PROMOTED_ARTIFACT_MAX_BYTES,
								)
							: null;
					if (
						!read?.ok ||
						!(await isVerifiedForeignPromotion(
							store,
							directory,
							candidateId,
							foreignPath,
							read.content,
						))
					) {
						return JSON.stringify({
							success: false,
							candidate_id: candidateId,
							skill_file_removed: removedPaths.length > 0,
							removed_count: removedPaths.length,
							removed_paths: removedPaths.slice(0, 16),
							error:
								'Foreign-owned promotion target changed during revoke. Candidate verdict unchanged; inspect the file before retrying.',
						});
					}
				}
				const skillFileRemoved = removedPaths.length > 0;

				// Build audit record
				const timestamp = _internals.getTimestamp();
				const historyEntry = {
					verdict: 'revoked' as const,
					timestamp,
					actor: 'user',
					reason: `Revoked: ${reason}. ${
						skillFileRemoved
							? foreignOwnedPaths.length > 0
								? 'Skill file removed; replacement owner skill file retained.'
								: 'Skill file removed.'
							: foreignOwnedPaths.length > 0
								? 'Replacement owner skill file retained.'
								: 'Skill file was already absent.'
					}`,
				};

				// Update candidate: set verdict to revoked and append history.
				// Partial-failure contract (#3951): the destructive unlink has
				// already happened, so an update failure here must surface an
				// honest partial state (file removed, record still promoted)
				// with a re-run remedy — never a silent loss and never a
				// blanket "failed" that hides what DID happen.
				let updated: ExternalSkillCandidate | null;
				try {
					updated = await store.update(
						candidateId,
						{
							evaluation_verdict: 'revoked',
							evaluation_history: [historyEntry],
						},
						{ expectedVerdict: candidate.evaluation_verdict },
					);
				} catch (updateErr) {
					if (updateErr instanceof CandidateVerdictMismatchError) {
						return JSON.stringify({
							success: false,
							candidate_id: candidateId,
							skill_file_removed: skillFileRemoved,
							removed_count: removedPaths.length,
							removed_paths: removedPaths.slice(0, 16),
							error: `Candidate verdict changed to '${updateErr.actualVerdict}' during revoke; inspect the current record before retrying. Skill file removal outcome: ${skillFileRemoved ? 'removed' : 'not removed'}.`,
						});
					}
					const updateMessage =
						updateErr instanceof Error ? updateErr.message : String(updateErr);
					return JSON.stringify({
						success: false,
						candidate_id: candidateId,
						// Round-3 review: report the OBSERVED removal outcome,
						// not an unconditional true — a refused/missing removal
						// that also fails its record update is a refusal state,
						// not a removed-file state.
						skill_file_removed: skillFileRemoved,
						error: `Skill file removal outcome: ${skillFileRemoved ? 'removed' : 'not removed (absent or refused)'}; the candidate record update failed: ${updateMessage}. Re-run revoke to complete the record update (the file removal is idempotent).`,
					});
				}
				if (updated === null) {
					// Round-3 review: the record vanished mid-revoke (concurrent
					// delete won). The file outcome stands; there is no record
					// left to stamp — report it honestly instead of
					// dereferencing null through the generic failure handler.
					return JSON.stringify({
						success: false,
						candidate_id: candidateId,
						skill_file_removed: skillFileRemoved,
						error: `Skill file removal outcome: ${skillFileRemoved ? 'removed' : 'not removed (absent or refused)'}; the candidate record no longer exists (concurrent deletion?) — no audit record to update.`,
					});
				}

				return JSON.stringify({
					success: true,
					candidate_id: updated.id,
					evaluation_verdict: 'revoked',
					skill_file_removed: skillFileRemoved,
					foreign_owned_files_retained: foreignOwnedPaths.length,
					foreign_owned_paths: foreignOwnedPaths.slice(0, 16),
				});
			} catch (err) {
				// Keep identity-guard refusals distinct from operational failures:
				// callers need the candidate id and actionable refusal without a
				// generic failure prefix.
				if (err instanceof SkillFileDigestMismatchError) {
					return JSON.stringify({
						success: false,
						candidate_id: candidateId,
						error: err.message,
					});
				}
				const message = err instanceof Error ? err.message : 'Unknown error';

				return JSON.stringify({
					success: false,
					error: `Failed to revoke candidate: ${message}`,
				});
			}
		},
	});
