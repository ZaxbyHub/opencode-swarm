/**
 * Skill propagation gate — warns when the architect delegates to a
 * skill-capable agent without providing a SKILLS field.
 *
 * Two integration points:
 *
 *   1. `tool.execute.before` — when the architect delegates via the Task
 *      tool to a skill-capable agent (coder, reviewer, test_engineer, sme,
 *      docs, designer) and the SKILLS field is missing or "none" while
 *      skills exist in the project, appends a warning event to
 *      `.swarm/events.jsonl`. Missing skills are a soft warning by default;
 *      malformed, escaping, unreadable, or audience-ineligible explicit
 *      `SKILLS:` references always block. Also records skill delegation entries
 *      to `.swarm/skill-usage.jsonl` for auditability.
 *
 *   2. `experimental.chat.messages.transform` — scans reviewer output
 *      for SKILL_COMPLIANCE verdicts and records compliance outcomes
 *      to `.swarm/skill-usage.jsonl`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundledProjectSkillFileReference } from '../config/bundled-skills.js';
import { stripKnownSwarmPrefix } from '../config/schema.js';
import { appendCoreEventSync } from '../events/core-events.js';
import { sanitizeDiagnosticText } from '../scope/path-identity.js';
import {
	verifyPromotedExternalSkillSync,
	withPromotionRecordIndex,
} from '../services/external-skill-identity.js';
import { atomicWriteSwarmFileSync } from '../utils/atomic-write.js';
import { criticalWarn, warn } from '../utils/logger.js';
import { refreshGeneratedContextSection } from './context-generated-sections.js';
import type { MessageWithParts } from './knowledge-types.js';
import {
	loadPlanTaskIdContext,
	toTaskIdPlanContextOptions,
} from './plan-task-id-context.js';
import {
	computeSkillRelevanceScore,
	formatSkillIndexWithContext,
	isSkillAudienceMatch,
	readSkillMetadata,
	type SkillAudienceContext,
	type SkillMetadata,
} from './skill-scoring.js';
import {
	appendSkillUsageEntry,
	readSkillUsageEntries,
	readSkillUsageEntriesTail,
} from './skill-usage-log.js';
import { isGuidanceCarrier } from './system-guidance-carrier.js';
import { resolveTaskId } from './task-id-resolver.js';

// ============================================================================
// YAML parsing — inline implementation to avoid external dependency
// ============================================================================

/**
 * Simple YAML parser for skill-routing.yaml structure.
 * Supports the specific format:
 * ```yaml
 * routing:
 *   coder:
 *     - path: .claude/skills/writing-tests/SKILL.md
 *       keywords: ["test", "testing"]
 * ```
 * Returns undefined on any parsing error.
 */
function parseSimpleYaml(content: string): unknown {
	const lines = content.split('\n');
	const result: Record<string, unknown> = {};
	let _currentSection: string | null = null;
	let currentSubSection: string | null = null;
	let currentList: unknown[] = [];
	let currentListItem: Record<string, unknown> | null = null;

	for (const line of lines) {
		// Skip empty lines and comments
		if (!line.trim() || line.trim().startsWith('#')) continue;

		// Check indentation level
		const indent = line.search(/\S/);
		const trimmed = line.trim();

		// Top-level key (no indentation)
		if (indent === 0 && trimmed.endsWith(':')) {
			if (_currentSection && currentSubSection && currentList.length > 0) {
				if (!result[_currentSection]) {
					(result as Record<string, unknown>)[_currentSection] = {};
				}
				(result[_currentSection] as Record<string, unknown>)[
					currentSubSection
				] = currentList;
			} else if (currentSubSection && currentList.length > 0) {
				result[currentSubSection] = currentList;
			}
			_currentSection = trimmed.slice(0, -1);
			currentSubSection = null;
			currentList = [];
			currentListItem = null;
			continue;
		}

		// Second-level key (2 spaces indentation)
		if (indent === 2 && trimmed.endsWith(':')) {
			if (_currentSection && currentSubSection && currentList.length > 0) {
				if (!result[_currentSection]) {
					(result as Record<string, unknown>)[_currentSection] = {};
				}
				(result[_currentSection] as Record<string, unknown>)[
					currentSubSection
				] = currentList;
			} else if (currentSubSection && currentList.length > 0) {
				result[currentSubSection] = currentList;
			}
			currentSubSection = trimmed.slice(0, -1);
			currentList = [];
			currentListItem = null;
			continue;
		}

		// List item start (- path: value)
		if (trimmed.startsWith('- ')) {
			currentListItem = null;
			const rest = trimmed.slice(2);
			if (rest.includes(':')) {
				const colonIndex = rest.indexOf(':');
				const key = rest.slice(0, colonIndex).trim();
				const value = rest.slice(colonIndex + 1).trim();
				currentListItem = { [key]: parseYamlValue(value) };
			} else {
				currentListItem = { path: trimmed.slice(2) };
			}
			currentList.push(currentListItem);
			continue;
		}

		// List item property continuation (4+ spaces: key: value)
		if (indent >= 4 && currentListItem) {
			if (trimmed.includes(':')) {
				const colonIndex = trimmed.indexOf(':');
				const key = trimmed.slice(0, colonIndex).trim();
				const value = trimmed.slice(colonIndex + 1).trim();
				(currentListItem as Record<string, unknown>)[key] =
					parseYamlValue(value);
			}
		}
	}

	// Save final pending section under _currentSection
	if (currentSubSection && currentList.length > 0) {
		if (_currentSection) {
			if (!result[_currentSection]) {
				(result as Record<string, unknown>)[_currentSection] = {};
			}
			(result[_currentSection] as Record<string, unknown>)[currentSubSection] =
				currentList;
		} else {
			result[currentSubSection] = currentList;
		}
	}

	return result;
}

function parseYamlValue(value: string): unknown {
	// Remove quotes if present
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1);
	}

	// Parse array [a, b, c]
	if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
		const inner = trimmed.slice(1, -1);
		if (!inner.trim()) return [];
		return inner.split(',').map((s) => s.trim().replace(/^["']|["']$/g, ''));
	}

	// Boolean
	if (trimmed.toLowerCase() === 'true') return true;
	if (trimmed.toLowerCase() === 'false') return false;

	// Number
	if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
		return trimmed.includes('.') ? parseFloat(trimmed) : parseInt(trimmed, 10);
	}

	return trimmed;
}

// ============================================================================
// Companion routing file loader
// ============================================================================

/**
 * Load routing skills from .opencode/skill-routing.yaml for a target agent.
 * Returns array of skill paths that are explicitly routed for the agent.
 * Best-effort: returns empty array on any error or if file doesn't exist.
 */
export function loadRoutingSkills(
	directory: string,
	targetAgent: string,
): string[] {
	const routingPath = path.join(directory, '.opencode', 'skill-routing.yaml');
	if (!_internals.existsSync(routingPath)) return [];

	try {
		const content = _internals.readFileSync(routingPath, 'utf-8');
		const config = parseSimpleYaml(content) as Record<string, unknown>;
		if (!config?.routing) return [];

		const routing = config.routing as Record<string, unknown>;
		const routingEntries = routing[targetAgent] as
			| Array<{ path: string; keywords?: string[] }>
			| undefined;
		if (!routingEntries || routingEntries.length === 0) return [];

		return routingEntries.map((entry) => entry.path);
	} catch {
		return []; // File not found or parse error — fall back to scoring-only
	}
}

// ============================================================================
// Constants
// ============================================================================

/** Agents that should receive skill context in delegations. */
export const SKILL_CAPABLE_AGENTS = new Set([
	'coder',
	'reviewer',
	'test_engineer',
	'sme',
	'docs',
	'designer',
]);

/**
 * Skill root directories to scan for SKILL.md files.
 *
 * Exported because `src/config/lane-permissions.ts` resolves these same
 * project-relative roots to absolute directories when building the
 * `external_directory` allowlist for a worktree-lane instance. Keeping one
 * definition means a new skill root cannot be added here and silently become
 * an unanswerable permission prompt inside a lane.
 */
export const SKILL_SEARCH_ROOTS = [
	'.opencode/skills',
	'.opencode/skills/generated',
	'.claude/skills',
];

/**
 * Maximum number of session-scoped skill-usage tail entries to process for
 * skill scoring. This applies to the bounded tail-read window only.
 */
export const MAX_SCORING_SESSION_ENTRIES = 500;

// ============================================================================
// Types
// ============================================================================

export interface SkillGateInput {
	tool: unknown;
	agent?: unknown;
	sessionID?: unknown;
	args?: unknown;
}

export interface SkillPropagationConfig {
	enabled: boolean;
	/** When true, blocks delegations missing SKILLS field instead of warning. */
	enforce?: boolean;
	/** Project/domain audience tokens accepted by this repository. */
	audiences?: readonly string[];
}

// ============================================================================
// DI seam — fs stubs declared before functions that reference them;
// function references assigned after their declarations at end of file.
// ============================================================================

export const _internals: {
	readdirSync: typeof fs.readdirSync;
	existsSync: typeof fs.existsSync;
	statSync: typeof fs.statSync;
	lstatSync: typeof fs.lstatSync;
	realpathSync: typeof fs.realpathSync;
	appendFileSync: typeof fs.appendFileSync;
	readFileSync: typeof fs.readFileSync;
	atomicWriteSwarmFileSync: typeof atomicWriteSwarmFileSync;
	skillPropagationGateBefore: typeof skillPropagationGateBefore;
	skillPropagationTransformScan: typeof skillPropagationTransformScan;
	SKILL_CAPABLE_AGENTS: Set<string>;
	MAX_SCORING_SESSION_ENTRIES: number;
	writeWarnEvent: typeof writeWarnEvent;
	discoverAvailableSkills: typeof discoverAvailableSkills;
	parseDelegationArgs: typeof parseDelegationArgs;
	appendSkillUsageEntry: typeof appendSkillUsageEntry;
	readSkillUsageEntries: typeof readSkillUsageEntries;
	readSkillUsageEntriesTail: typeof readSkillUsageEntriesTail;
	parseSkillPaths: typeof parseSkillPaths;
	extractFileSkillReferences: typeof extractFileSkillReferences;
	validateSkillReference: typeof validateSkillReference;
	extractTaskIdFromPrompt: typeof extractTaskIdFromPrompt;
	extractSkillsFieldFromPrompt: typeof extractSkillsFieldFromPrompt;
	computeSkillRelevanceScore: typeof computeSkillRelevanceScore;
	readSkillMetadata: typeof readSkillMetadata;
	formatSkillIndexWithContext: typeof formatSkillIndexWithContext;
	loadRoutingSkills: typeof loadRoutingSkills;
} = {
	readdirSync: fs.readdirSync.bind(fs),
	existsSync: fs.existsSync.bind(fs),
	statSync: fs.statSync.bind(fs),
	lstatSync: fs.lstatSync.bind(fs),
	realpathSync: fs.realpathSync.bind(fs),
	appendFileSync: fs.appendFileSync.bind(fs),
	readFileSync: fs.readFileSync.bind(fs),
	atomicWriteSwarmFileSync,
	// Function references assigned after declaration (see end of file)
	skillPropagationGateBefore:
		null as unknown as typeof skillPropagationGateBefore,
	skillPropagationTransformScan:
		null as unknown as typeof skillPropagationTransformScan,
	SKILL_CAPABLE_AGENTS,
	MAX_SCORING_SESSION_ENTRIES,
	writeWarnEvent: null as unknown as typeof writeWarnEvent,
	discoverAvailableSkills: null as unknown as typeof discoverAvailableSkills,
	parseDelegationArgs: null as unknown as typeof parseDelegationArgs,
	appendSkillUsageEntry,
	readSkillUsageEntries,
	readSkillUsageEntriesTail,
	parseSkillPaths: null as unknown as typeof parseSkillPaths,
	extractFileSkillReferences:
		null as unknown as typeof extractFileSkillReferences,
	validateSkillReference: null as unknown as typeof validateSkillReference,
	extractTaskIdFromPrompt: null as unknown as typeof extractTaskIdFromPrompt,
	extractSkillsFieldFromPrompt:
		null as unknown as typeof extractSkillsFieldFromPrompt,
	computeSkillRelevanceScore,
	readSkillMetadata,
	formatSkillIndexWithContext,
	loadRoutingSkills: null as unknown as typeof loadRoutingSkills,
};

// ============================================================================
// Skill discovery
// ============================================================================

/**
 * Scans project for available skill SKILL.md files.
 * Returns array of relative skill paths (e.g., '.claude/skills/writing-tests/SKILL.md').
 * Best-effort: returns empty array on any error.
 */
export function discoverAvailableSkills(directory: string): string[] {
	const results: string[] = [];

	for (const root of SKILL_SEARCH_ROOTS) {
		const rootPath = path.join(directory, root);
		if (!_internals.existsSync(rootPath)) continue;

		let entries: string[];
		try {
			entries = _internals.readdirSync(rootPath);
		} catch {
			continue;
		}

		for (const entry of entries) {
			if (entry.startsWith('.')) continue;
			const skillDir = path.join(rootPath, entry);
			// Skip retired or stale skills
			if (
				_internals.existsSync(path.join(skillDir, 'retired.marker')) ||
				_internals.existsSync(path.join(skillDir, 'stale.marker'))
			)
				continue;
			const skillFile = path.join(skillDir, 'SKILL.md');
			try {
				if (
					_internals.statSync(skillDir).isDirectory() &&
					_internals.existsSync(skillFile)
				) {
					results.push(path.join(root, entry, 'SKILL.md').replace(/\\/g, '/'));
				}
			} catch (err) {
				warn(
					`[skill-propagation-gate] failed to stat skill directory ${entry}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	return [...new Set(results)];
}

// ============================================================================
// Delegation parsing
// ============================================================================

/**
 * Parse delegation args to extract target agent name and SKILLS field.
 * Returns { targetAgent, skillsField } or null if not parseable.
 *
 * The args for Task tool are a JSON object with a "subagent_type" field
 * (e.g., "mega_coder") which is the authoritative target agent name, and
 * a "prompt" field containing the delegation text. The SKILLS: line from
 * the prompt (if present) provides the skills field value.
 */
export function parseDelegationArgs(
	args: unknown,
): { targetAgent: string; skillsField: string } | null {
	if (!args || typeof args !== 'object') return null;
	const record = args as Record<string, unknown>;

	// Prefer subagent_type from args — it is the authoritative target agent
	const subagentType =
		typeof record.subagent_type === 'string' ? record.subagent_type : '';

	const prompt = typeof record.prompt === 'string' ? record.prompt : '';

	// We need at least one source of agent identity
	if (!subagentType && !prompt) return null;

	// Determine target agent: subagent_type takes priority, fallback to first
	// non-empty prompt line for backward compatibility
	let targetAgent = subagentType;
	if (!targetAgent && prompt) {
		const lines = prompt.split('\n');
		for (const line of lines) {
			const trimmed = line.trim();
			if (trimmed) {
				targetAgent = trimmed;
				break;
			}
		}
	}
	if (!targetAgent) return null;

	// Extract SKILLS: field value from prompt text only
	const skillsField = prompt
		? _internals.extractSkillsFieldFromPrompt(prompt)
		: '';

	return { targetAgent, skillsField };
}

/**
 * Extracts the value of a SKILLS field from a delegation prompt. Supports both
 * legacy one-line fields (`SKILLS: file:...`) and description-rich blocks:
 *
 *   SKILLS:
 *   - file:.claude/skills/writing-tests/SKILL.md - test conventions
 *   - file:.claude/skills/react/SKILL.md - React UI patterns
 */
export function extractSkillsFieldFromPrompt(prompt: string): string {
	const lines = prompt.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i].trim();
		if (!/^SKILLS\s*:/i.test(trimmed)) continue;

		const firstLine = trimmed.replace(/^SKILLS\s*:/i, '').trim();
		const collected: string[] = [];
		if (firstLine) collected.push(firstLine);

		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j];
			const nextTrimmed = next.trim();
			if (!nextTrimmed) {
				if (collected.length === 0) continue;
				break;
			}
			if (/^[A-Z][A-Z0-9_ -]{1,40}\s*:/i.test(nextTrimmed)) break;
			if (/^(?:-|\*|\d+\.)\s+/.test(nextTrimmed) || /^\s+/.test(next)) {
				collected.push(nextTrimmed);
				continue;
			}
			if (collected.length === 0) collected.push(nextTrimmed);
			break;
		}

		return collected.join('\n').trim();
	}

	return '';
}

// ============================================================================
// Warning event writer
// ============================================================================

/** Write a warning event to .swarm/events.jsonl (sync, best-effort). */
export function writeWarnEvent(
	directory: string,
	record: Record<string, unknown>,
): void {
	try {
		appendCoreEventSync(directory, record);
	} catch (err) {
		warn(
			`[skill-propagation-gate] failed to write warning event: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

// ============================================================================
// Skill usage recording helpers
// ============================================================================

/**
 * Parse a SKILLS or SKILLS_USED_BY_CODER field value into individual skill paths.
 * Handles comma-separated paths and strips surrounding whitespace.
 * Returns empty array for empty, "none", or unparseable values.
 */
export function parseSkillPaths(fieldValue: string): string[] {
	if (!fieldValue || typeof fieldValue !== 'string') return [];
	const trimmed = fieldValue.trim();
	if (trimmed.toLowerCase() === 'none' || trimmed === '') return [];

	// Try comma-separated first (legacy format)
	const commaParts = trimmed
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s.length > 0);

	// If comma split produced a single item that looks like a list item
	// (starts with "- "), it's likely newline-separated — split by newlines instead
	if (commaParts.length === 1 && commaParts[0].startsWith('- ')) {
		const newlineParts = trimmed
			.split('\n')
			.map((s) => s.trim())
			.filter((s) => s.startsWith('- '))
			.map((s) => s.slice(2).trim()); // Strip "- " prefix

		return newlineParts
			.map((s) => {
				// Strip parenthetical: "file:path (-- desc)" → "file:path"
				const parenIndex = s.indexOf('(--');
				const pathOnly = parenIndex !== -1 ? s.slice(0, parenIndex).trim() : s;
				// Also strip inline description after path: "file:path - desc" or "file:path -- desc"
				const dashIndex = pathOnly.search(/\s+[-–—]\s+/);
				return dashIndex !== -1
					? pathOnly.slice(0, dashIndex).trim()
					: pathOnly;
			})
			.filter((s) => s.length > 0);
	}

	return commaParts
		.map((s) => {
			// Strip optional parenthetical description: "file:path (-- desc)" → "file:path"
			const parenIndex = s.indexOf('(--');
			return parenIndex !== -1 ? s.slice(0, parenIndex).trim() : s;
		})
		.filter((s) => s.length > 0);
}

/** Return only authoritative file references; all other content is inline. */
export function extractFileSkillReferences(fieldValue: string): string[] {
	return parseSkillPaths(fieldValue).filter((reference) =>
		reference.startsWith('file:'),
	);
}

/** Bound synchronous filesystem validation driven by model-authored fields. */
export const MAX_EXPLICIT_SKILL_REFERENCES = 16;
export const MAX_PROVENANCE_SKILL_REFERENCES_PER_TRANSFORM = 64;

/**
 * Historical retired generated-skill slugs → named replacement (issue #2966).
 *
 * The values use the CONSUMER-STABLE bundled reference form
 * (`file:.swarm/bundled-skills/<slug>/SKILL.md`): repository `.opencode`
 * natives do not exist in consumer projects, where the shipped canons are
 * materialized under `.swarm/bundled-skills/`. This map is a frozen static
 * constant on purpose — it must never be derived from the repo tree at
 * runtime because the gate ships to consumer projects whose generated trees
 * differ. `pr-review-fix` names its successor in its own retirement marker.
 */
export const RETIRED_SKILL_REPLACEMENTS: Readonly<Record<string, string>> = {
	'gate-attribution': bundledProjectSkillFileReference('gate-attribution'),
	'merge-queue-readiness': bundledProjectSkillFileReference(
		'merge-queue-readiness',
	),
	'skill-edit-validation': bundledProjectSkillFileReference(
		'skill-edit-validation',
	),
	'worktree-retry-cleanup': bundledProjectSkillFileReference(
		'worktree-retry-cleanup',
	),
	'pr-review-fix': bundledProjectSkillFileReference('swarm-pr-feedback'),
	// pr-readiness was likewise a legacy shim naming swarm-pr-feedback as its
	// successor (its deleted SKILL.md: "Use swarm-pr-feedback skill instead").
	'pr-readiness': bundledProjectSkillFileReference('swarm-pr-feedback'),
};

/** Bound on marker-derived text entering architect-visible refusal reasons. */
const RETIREMENT_REASON_MAX_CHARS = 160;

/** Byte cap before reading a repository-controlled marker file (#2966 review: cap-before-read, like MAX_SKILL_BYTES). */
const MAX_MARKER_BYTES = 8_192;

type RetirementMarker = 'retired' | 'stale';

/**
 * Marker presence via lstat: a DANGLING symlinked marker still counts as
 * present (fail closed — review LO/RB-06), and a live symlinked marker counts
 * as present for the blocking decision while its content is refused for the
 * detail read (#2966 review PRR-005: never read through a symlink).
 */
function readRetirementMarker(skillDir: string): RetirementMarker | null {
	for (const kind of ['retired', 'stale'] as const) {
		try {
			const st = _internals.lstatSync(path.join(skillDir, `${kind}.marker`));
			if (st.isFile() || st.isSymbolicLink()) return kind;
		} catch {
			// ENOENT and unreadable alike — try the next kind, then no marker.
		}
	}
	return null;
}

/**
 * Best-effort marker payload for the refusal message: `{retiredAt, reason}`
 * JSON for retired markers, free text for stale ones. Content is never read
 * through a symlink and never beyond a small byte cap (cap-before-read, the
 * repo's convention for repo-controlled files); rendered through the canonical
 * `sanitizeDiagnosticText` (C0+C1+bidi flattened, single line) and bounded
 * once on the AGGREGATE. An unreadable/refused marker yields undefined — the
 * refusal still fails closed with the generic message.
 */
function readMarkerDetail(
	skillDir: string,
	marker: RetirementMarker,
): string | undefined {
	const file = path.join(
		skillDir,
		marker === 'retired' ? 'retired.marker' : 'stale.marker',
	);
	try {
		const st = _internals.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MARKER_BYTES) {
			return undefined;
		}
		const raw = _internals.readFileSync(file, 'utf-8');
		if (marker === 'retired') {
			try {
				const parsed = JSON.parse(raw) as {
					retiredAt?: unknown;
					reason?: unknown;
				};
				const parts: string[] = [];
				if (
					typeof parsed.reason === 'string' &&
					parsed.reason.trim().length > 0
				) {
					parts.push(parsed.reason);
				}
				if (
					typeof parsed.retiredAt === 'string' &&
					parsed.retiredAt.trim().length > 0
				) {
					parts.push(`retired ${parsed.retiredAt}`);
				}
				if (parts.length > 0) {
					return sanitizeDiagnosticText(
						parts.join(', '),
						RETIREMENT_REASON_MAX_CHARS,
					);
				}
			} catch {
				// Non-JSON payload — fall through to the sanitized raw text.
			}
		}
		const flat = sanitizeDiagnosticText(raw, RETIREMENT_REASON_MAX_CHARS);
		return flat.length > 0 ? flat : undefined;
	} catch {
		return undefined;
	}
}

function retirementMessage(
	slug: string,
	marker: RetirementMarker,
	detail: string | undefined,
): string {
	const state = marker === 'retired' ? 'retired' : 'stale';
	const detailText = detail === undefined ? '' : ` (${detail})`;
	const safeSlug = sanitizeDiagnosticText(slug, 120);
	// Own-property lookup only: a skill directory named `constructor` or
	// `toString` must not resolve inherited Object.prototype members into the
	// guidance (#2966 review PRR-004/LO-11).
	const replacement = Object.hasOwn(RETIRED_SKILL_REPLACEMENTS, slug)
		? RETIRED_SKILL_REPLACEMENTS[slug]
		: undefined;
	const guidance =
		replacement === undefined
			? 'regenerate via skill_generate or pick a live skill with skill_inspect'
			: `use "${replacement}" instead`;
	return `skill "${safeSlug}" is ${state}${detailText}: ${guidance} — do not delegate with retired skills`;
}

interface SkillReferenceValidation {
	valid: boolean;
	reason: string | null;
	skillPath?: string;
	metadata?: SkillMetadata;
}

/** Build the OpenCode plugin's active audience context. */
export function resolveSkillAudienceContext(
	config: SkillPropagationConfig,
): SkillAudienceContext {
	return {
		runner: 'opencode',
		audiences: [...new Set(['swarm-plugin', ...(config.audiences ?? [])])],
	};
}

function isWithinRoot(root: string, candidate: string): boolean {
	return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * Validate a repo-relative skill reference without trusting its frontmatter.
 * Explicit and discovered loads require a real, readable SKILL.md. Legacy
 * frontmatter-less skills remain compatible and have match-all audience;
 * malformed or unreadable frontmatter fails closed.
 */
export function validateSkillReference(
	directory: string,
	reference: string,
	context: SkillAudienceContext,
	options: { enforceAudience: boolean; requireFilePrefix?: boolean },
): SkillReferenceValidation {
	const raw = reference.trim();
	if (options.requireFilePrefix !== false && !raw.startsWith('file:')) {
		return { valid: false, reason: 'SKILLS entries must use file: paths' };
	}

	const withoutPrefix = raw
		.replace(/^file:/, '')
		.replace(/\\/g, '/')
		.trim();
	if (
		!withoutPrefix ||
		path.posix.basename(withoutPrefix) !== 'SKILL.md' ||
		path.isAbsolute(withoutPrefix) ||
		path.win32.isAbsolute(withoutPrefix) ||
		withoutPrefix.split('/').includes('..')
	) {
		return {
			valid: false,
			reason: 'skill path must name an in-project SKILL.md',
		};
	}

	try {
		const root = _internals.realpathSync(directory);
		const lexicalPath = path.resolve(root, withoutPrefix);
		if (!isWithinRoot(root, lexicalPath)) {
			return {
				valid: false,
				reason: 'skill path resolves outside the project',
			};
		}
		if (
			!_internals.existsSync(lexicalPath) ||
			!_internals.statSync(lexicalPath).isFile()
		) {
			return { valid: false, reason: 'skill file does not exist' };
		}

		const realPath = _internals.realpathSync(lexicalPath);
		if (!isWithinRoot(root, realPath)) {
			return {
				valid: false,
				reason: 'skill symlink resolves outside the project',
			};
		}

		// Issue #2966: retirement/staleness markers fail the explicit-reference
		// gate. Discovery and routing already skip marker'd directories; this
		// check closes the remaining injectability hole for explicit
		// `SKILLS: file:` references (a retired fork passes every path-shape
		// check above). Both the realpath's directory and the lexical path's
		// directory are checked — a marker on either side of a symlink blocks
		// (conservative lifecycle policy). Marker STATE wins over which side it
		// sits on: a `retired` marker on EITHER side beats a `stale` marker on
		// the other (#2966 review PRR-001); a same-state tie prefers the
		// realpath side. When both directories are the same (no symlink), the
		// second probe is skipped.
		const realSkillDir = path.dirname(realPath);
		const lexicalSkillDir = path.dirname(lexicalPath);
		const realMarker = readRetirementMarker(realSkillDir);
		const lexicalMarker =
			realSkillDir === lexicalSkillDir
				? null
				: readRetirementMarker(lexicalSkillDir);
		const retirement =
			realMarker === 'retired' || lexicalMarker === 'retired'
				? 'retired'
				: (realMarker ?? lexicalMarker);
		if (retirement !== null) {
			const slug = path.basename(lexicalSkillDir);
			// The detail comes from the side that supplied the winning marker
			// state (a same-state tie prefers the realpath side).
			const winnerIsReal = realMarker === retirement;
			const detail = readMarkerDetail(
				winnerIsReal ? realSkillDir : lexicalSkillDir,
				retirement,
			);
			return {
				valid: false,
				reason: retirementMessage(slug, retirement, detail),
			};
		}

		const normalizedPath = withoutPrefix.replace(/^\.\//, '');
		// Read metadata from the path whose realpath was already containment-
		// checked. Reopening the lexical path here would allow a symlink swap
		// between validation and frontmatter parsing.
		const validatedMetadataPath = path
			.relative(root, realPath)
			.replace(/\\/g, '/');
		const metadata = _internals.readSkillMetadata(validatedMetadataPath, root);
		if (
			metadata.frontmatterStatus !== 'valid' &&
			metadata.frontmatterStatus !== 'absent'
		) {
			return {
				valid: false,
				reason: `skill frontmatter is ${metadata.frontmatterStatus ?? 'invalid'}`,
			};
		}
		if (options.enforceAudience && !isSkillAudienceMatch(metadata, context)) {
			return {
				valid: false,
				reason:
					metadata.audience?.status === 'invalid'
						? 'skill audience metadata is invalid'
						: 'skill audience does not match the active project and runner',
			};
		}

		// #3822 K1: promoted external skills are digest-bound to their
		// promotion record in the structured candidate store. The lookup is
		// PATH-FIRST — an artifact under the generated-skill root resolves
		// its record by canonical path, so deleting skill_origin/candidate_id
		// frontmatter cannot disguise a promoted artifact as an ordinary
		// generated skill. Artifacts with no record and no promoted-external
		// provenance claim keep validating as ordinary generated skills; the
		// legacy ASK-2 rule inside the verifier keeps pre-#3822 promotions
		// loadable. See src/services/external-skill-identity.ts.
		const generatedRoot = path.join(root, '.opencode', 'skills', 'generated');
		let canonicalGeneratedRoot = generatedRoot;
		try {
			if (_internals.existsSync(generatedRoot)) {
				canonicalGeneratedRoot = _internals.realpathSync(generatedRoot);
			}
		} catch {
			// Keep the lexical root — the containment tests below stay lexical.
		}
		// Stage B review (gate lexical/real split, FB-112): verifying only the
		// RESOLVED path let a lexical reference under the generated root whose
		// SKILL.md was replaced by a symlink to a tampered in-project file
		// OUTSIDE the root skip identity verification entirely. Verify when
		// EITHER spelling is inside the generated root, and pass the in-root
		// LEXICAL path: the promotion record's target_path is the in-root
		// spelling, and pathIdentityKeys (external-skill-identity.ts) covers
		// both the lexical and resolved identities of the artifact and the
		// recorded target. Reads through the lexical path follow a replaced
		// symlink, so the digest comparison runs on the bytes the gate will
		// actually load.
		const lexicalInGeneratedRoot =
			lexicalPath !== generatedRoot && isWithinRoot(generatedRoot, lexicalPath);
		const realInGeneratedRoot =
			realPath !== canonicalGeneratedRoot &&
			isWithinRoot(canonicalGeneratedRoot, realPath);
		if (lexicalInGeneratedRoot || realInGeneratedRoot) {
			const promoted = verifyPromotedExternalSkillSync(
				directory,
				lexicalInGeneratedRoot ? lexicalPath : realPath,
			);
			if (!promoted.ok) {
				return { valid: false, reason: promoted.reason };
			}
		}

		return {
			valid: true,
			reason: null,
			skillPath: normalizedPath,
			metadata,
		};
	} catch {
		return { valid: false, reason: 'skill file is unreadable' };
	}
}

/**
 * Mandatory explicit-reference integrity gate. This is intentionally separate
 * from optional recommendation/scoring behavior and must run even when
 * `skillPropagation.enabled` is false.
 */
export async function validateExplicitSkillReferencesBefore(
	directory: string,
	input: SkillGateInput,
	config: SkillPropagationConfig,
): Promise<{
	blocked: boolean;
	reason: string | null;
	validatedSkillPaths?: string[];
}> {
	const toolName = typeof input.tool === 'string' ? input.tool : '';
	if (toolName !== 'task' && toolName !== 'Task') {
		return { blocked: false, reason: null };
	}
	const agentRaw = typeof input.agent === 'string' ? input.agent : '';
	if (!agentRaw || stripKnownSwarmPrefix(agentRaw) !== 'architect') {
		return { blocked: false, reason: null };
	}

	const parsed = _internals.parseDelegationArgs(input.args);
	if (!parsed) return { blocked: false, reason: null };
	const targetBase = stripKnownSwarmPrefix(parsed.targetAgent);
	if (!_internals.SKILL_CAPABLE_AGENTS.has(targetBase)) {
		return { blocked: false, reason: null };
	}

	const skillsValue = parsed.skillsField.trim();
	if (!skillsValue || skillsValue.toLowerCase() === 'none') {
		return { blocked: false, reason: null };
	}
	const fileReferences = _internals.extractFileSkillReferences(skillsValue);
	// Inline skill bodies are an established recovery path when a recipient
	// cannot load a file reference. They contain no path authority to validate.
	if (fileReferences.length === 0) {
		return { blocked: false, reason: null, validatedSkillPaths: [] };
	}
	if (fileReferences.length > MAX_EXPLICIT_SKILL_REFERENCES) {
		return {
			blocked: true,
			reason: `Blocked SKILLS field with ${fileReferences.length} file references; maximum is ${MAX_EXPLICIT_SKILL_REFERENCES}`,
		};
	}

	const context = resolveSkillAudienceContext(config);
	const validatedSkillPaths: string[] = [];
	let blockedReference: string | null = null;
	// RP-002: every generated-root reference validated in this loop shares ONE
	// bounded candidate-store scan (the promotion-record index is built lazily
	// on the first lookup and discarded when the loop finishes).
	withPromotionRecordIndex(directory, () => {
		for (const reference of fileReferences) {
			const result = _internals.validateSkillReference(
				directory,
				reference,
				context,
				{
					enforceAudience: true,
				},
			);
			if (!result.valid) {
				blockedReference = `Blocked invalid SKILLS reference "${reference}": ${result.reason}`;
				return;
			}
			if (result.skillPath) validatedSkillPaths.push(result.skillPath);
		}
	});
	if (blockedReference !== null) {
		return { blocked: true, reason: blockedReference };
	}

	return { blocked: false, reason: null, validatedSkillPaths };
}

/**
 * Extract a task ID from a delegation prompt string.
 * Looks for patterns like "taskId: <id>" or "TASK: <id>" (case-insensitive).
 * Returns "unknown" when no pattern is found.
 */
export function extractTaskIdFromPrompt(
	prompt: string,
	knownPlanTaskIds?: ReadonlySet<string>,
	planContextOverLimit = false,
): string {
	if (!prompt || typeof prompt !== 'string') return 'unknown';
	const result = resolveTaskId(
		{ prompt },
		{ policy: 'attribution', knownPlanTaskIds, planContextOverLimit },
	);
	return result.status === 'resolved' ? result.taskId : 'unknown';
}

// ============================================================================
// Before-tool hook
// ============================================================================

class SkillContextConflict extends Error {}

function sameSkillContextIdentity(
	a: fs.Stats | null,
	b: fs.Stats | null,
): boolean {
	if (a === null || b === null) return a === b;
	return (
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeMs === b.mtimeMs &&
		a.ctimeMs === b.ctimeMs &&
		a.mode === b.mode &&
		a.uid === b.uid &&
		a.gid === b.gid
	);
}

/**
 * Re-render only our section when another context writer wins publication.
 * An existing empty file may be an editor's in-progress save. Leave it in place
 * so the editor can finish writing through its open file handle.
 */
function refreshSkillContext(directory: string, formattedIndex: string): void {
	const contextPath = path.join(directory, '.swarm', 'context.md');
	// Remember presence across retries so a deleted file stays deleted.
	let observedPresent = false;
	const statContext = (): fs.Stats | null => {
		let stat: fs.Stats;
		try {
			stat = _internals.lstatSync(contextPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
			if (observedPresent)
				throw new Error('context.md was deleted during refresh');
			return null;
		}
		if (!stat.isFile()) throw new Error('context.md is not a regular file');
		observedPresent = true;
		if (stat.size === 0) throw new Error('context.md is empty');
		return stat;
	};
	const readSnapshot = (): { content: string; stat: fs.Stats | null } => {
		const before = statContext();
		const content = before ? _internals.readFileSync(contextPath, 'utf-8') : '';
		const after = statContext();
		if (!sameSkillContextIdentity(before, after)) {
			throw new SkillContextConflict('context.md changed during read');
		}
		return { content, stat: after };
	};
	// One initial attempt plus two conflict retries. Other failures skip this
	// optional refresh and are caught by the hook's existing fail-open warning.
	for (let attempt = 0; attempt <= 2; attempt++) {
		try {
			const snapshot = readSnapshot();
			if (snapshot.stat) {
				// Rename can replace a read-only POSIX file when its directory
				// is writable. Windows exposes the read-only flag in stat.mode.
				if (process.platform === 'win32') {
					if ((snapshot.stat.mode & 0o200) === 0)
						throw new Error('context.md is read-only');
				} else {
					fs.accessSync(contextPath, fs.constants.W_OK);
				}
			}
			const updated = refreshGeneratedContextSection(
				snapshot.content,
				'skills',
				formattedIndex,
			);
			_internals.atomicWriteSwarmFileSync(contextPath, updated, {
				posixMetadata: snapshot.stat ?? undefined,
				validateBeforeRename: () => {
					// Repeated for transient rename retries too. An external writer
					// can still race the final synchronous check-to-rename interval.
					const latest = readSnapshot();
					if (
						latest.content !== snapshot.content ||
						!sameSkillContextIdentity(latest.stat, snapshot.stat)
					) {
						throw new SkillContextConflict('context.md changed before rename');
					}
				},
			});
			return;
		} catch (error) {
			if (!(error instanceof SkillContextConflict) || attempt === 2)
				throw error;
		}
	}
}

/**
 * Pre-tool gate. When the architect delegates via Task tool to a skill-capable
 * agent and the SKILLS field is missing or 'none' while skills exist in the
 * project, logs a warning event to events.jsonl and returns a warning string
 * for visible injection into the architect prompt. When config.enforce is true,
 * blocks the delegation entirely instead of merely warning.
 *
 * Also records skill delegation entries to `.swarm/skill-usage.jsonl` when
 * the architect delegates to a skill-capable agent with a non-empty, non-"none"
 * SKILLS field.
 *
 * @returns { blocked: boolean; reason: string | null; recommendedSkills?: Array<{ skillPath: string; score: number; usageCount: number }> }
 *          `recommendedSkills` is populated (possibly `[]`) on both the happy path (SKILLS present)
 *          and the warn path (SKILLS missing or 'none'). It is `undefined` only on early-exit returns
 *          (unsupported tool/agent/target, no available skills in project, or enforce-blocked).
 */
export async function skillPropagationGateBefore(
	directory: string,
	input: SkillGateInput,
	config: SkillPropagationConfig,
): Promise<{
	blocked: boolean;
	reason: string | null;
	recommendedSkills?: Array<{
		skillPath: string;
		score: number;
		usageCount: number;
	}>;
}> {
	const explicitIntegrity = await validateExplicitSkillReferencesBefore(
		directory,
		input,
		config,
	);
	if (explicitIntegrity.blocked) {
		return {
			blocked: true,
			reason: explicitIntegrity.reason,
			recommendedSkills: undefined,
		};
	}
	if (!config.enabled)
		return { blocked: false, reason: null, recommendedSkills: undefined };

	const toolName = typeof input.tool === 'string' ? input.tool : '';
	if (toolName !== 'task' && toolName !== 'Task')
		return { blocked: false, reason: null, recommendedSkills: undefined };

	const agentRaw = typeof input.agent === 'string' ? input.agent : '';
	if (!agentRaw)
		return { blocked: false, reason: null, recommendedSkills: undefined };
	const baseAgent = stripKnownSwarmPrefix(agentRaw);
	if (baseAgent !== 'architect')
		return { blocked: false, reason: null, recommendedSkills: undefined };

	// Parse delegation to find target agent and SKILLS field
	const parsed = _internals.parseDelegationArgs(input.args);
	if (!parsed)
		return { blocked: false, reason: null, recommendedSkills: undefined };

	// Only process skill-capable target agents
	const targetBase = stripKnownSwarmPrefix(parsed.targetAgent);
	if (!_internals.SKILL_CAPABLE_AGENTS.has(targetBase))
		return { blocked: false, reason: null, recommendedSkills: undefined };

	const sessionID =
		typeof input.sessionID === 'string' ? input.sessionID : 'unknown';

	// --- Discover available skills early (used by scoring and warning blocks) ---
	const audienceContext = resolveSkillAudienceContext(config);
	const availableSkills: string[] = [];
	const metadataBySkillPath = new Map<string, SkillMetadata>();
	// RP-002: one bounded candidate-store scan for the whole discovery loop
	// (lazily, only if a generated-root artifact is actually validated).
	withPromotionRecordIndex(directory, () => {
		for (const skillPath of _internals.discoverAvailableSkills(directory)) {
			const validation = _internals.validateSkillReference(
				directory,
				skillPath,
				audienceContext,
				{ enforceAudience: true, requireFilePrefix: false },
			);
			if (!validation.valid || !validation.skillPath) continue;
			availableSkills.push(validation.skillPath);
			if (validation.metadata) {
				metadataBySkillPath.set(validation.skillPath, validation.metadata);
			}
		}
	});

	// --- Record skill delegation usage (best-effort, never block) ---
	const skillsValue = parsed.skillsField.trim();
	if (skillsValue && skillsValue.toLowerCase() !== 'none') {
		const prompt =
			typeof (input.args as Record<string, unknown>)?.prompt === 'string'
				? String((input.args as Record<string, unknown>).prompt)
				: '';
		const planTaskIdOptions = toTaskIdPlanContextOptions(
			await loadPlanTaskIdContext(directory),
		);
		const taskId = _internals.extractTaskIdFromPrompt(
			prompt,
			planTaskIdOptions.knownPlanTaskIds,
			planTaskIdOptions.planContextOverLimit,
		);

		// Parse SKILLS field for primary skill paths
		const skillPaths = explicitIntegrity.validatedSkillPaths ?? [];

		// Also parse SKILLS_USED_BY_CODER from prompt if present
		let coderSkillPaths: string[] = [];
		if (prompt) {
			for (const line of prompt.split('\n')) {
				const trimmed = line.trim();
				if (trimmed.startsWith('SKILLS_USED_BY_CODER:')) {
					const fieldVal = trimmed.slice('SKILLS_USED_BY_CODER:'.length).trim();
					coderSkillPaths = _internals.parseSkillPaths(fieldVal);
					break;
				}
			}
		}

		// Combine and deduplicate all skill paths
		const safeCoderSkillPaths = withPromotionRecordIndex(directory, () =>
			coderSkillPaths.flatMap((skillPath) => {
				const validation = _internals.validateSkillReference(
					directory,
					skillPath,
					audienceContext,
					{ enforceAudience: false },
				);
				return validation.valid && validation.skillPath
					? [validation.skillPath]
					: [];
			}),
		);

		// Primary SKILLS paths were already integrity/audience validated. Historical
		// SKILLS_USED_BY_CODER is provenance only and is recorded only when safe.
		const allPaths = [...new Set([...skillPaths, ...safeCoderSkillPaths])];

		for (const skillPath of allPaths) {
			try {
				_internals.appendSkillUsageEntry(directory, {
					skillPath,
					agentName: targetBase,
					taskID: taskId,
					complianceVerdict: 'not_checked',
					sessionID,
					timestamp: new Date().toISOString(),
				});
			} catch (err) {
				warn(
					`[skill-propagation-gate] failed to record skill usage entry: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	// --- Skill scoring: rank available skills by relevance to the task ---
	// Best-effort: errors in scoring never block the hook.
	// Bounded: skip scoring when session has too many entries to avoid
	// unbounded file reads stalling every delegated Task call.
	// Uses ONLY pre-loaded session entries — no additional file reads.
	let scoringSkipped = false;
	let scored: Array<{ skillPath: string; score: number; usageCount: number }> =
		[];
	if (skillsValue.toLowerCase() !== 'none' && availableSkills.length > 0) {
		try {
			const sessionEntries = _internals.readSkillUsageEntriesTail(directory, {
				sessionID,
			});
			if (sessionEntries.length > _internals.MAX_SCORING_SESSION_ENTRIES) {
				scoringSkipped = true;
				warn(
					`[skill-propagation-gate] skipping scoring — tail window has ${sessionEntries.length} session entries (limit: ${_internals.MAX_SCORING_SESSION_ENTRIES})`,
				);
			} else {
				const prompt =
					typeof (input.args as Record<string, unknown>)?.prompt === 'string'
						? String((input.args as Record<string, unknown>).prompt)
						: '';
				// Score each available skill using pre-loaded session entries (no additional file reads)
				scored = availableSkills
					.map((skillPath) => {
						const skillEntries = sessionEntries.filter(
							(e) => e.skillPath === skillPath,
						);
						const metadata =
							metadataBySkillPath.get(skillPath) ??
							_internals.readSkillMetadata(skillPath, directory);
						const score = _internals.computeSkillRelevanceScore(
							skillPath,
							prompt,
							skillEntries,
							metadata,
						);
						return { skillPath, score, usageCount: skillEntries.length };
					})
					.sort((a, b) => b.score - a.score || b.usageCount - a.usageCount);
				if (scored.length > 0) {
					const topSkills = scored
						.slice(0, 5)
						.map(
							(r) =>
								`  ${r.skillPath} (score: ${r.score.toFixed(3)}, used: ${r.usageCount})`,
						)
						.join('\n');
					warn(
						`[skill-propagation-gate] Skill recommendations for task: ${topSkills}`,
					);
				}
			}
		} catch (err) {
			warn(
				`[skill-propagation-gate] skill scoring failed (non-blocking): ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	// --- Load companion routing file and merge with scored recommendations ---
	// Check for .opencode/skill-routing.yaml and merge agent-bound skills
	// into the scored array with a boosted score (0.9) for explicit routing.
	try {
		const routingPaths = _internals.loadRoutingSkills(directory, targetBase);
		if (routingPaths.length > 0) {
			// Create a set of existing paths for fast lookup
			const existingPaths = new Set(scored.map((s) => s.skillPath));
			// RP-002: one bounded candidate-store scan for the routing merge.
			withPromotionRecordIndex(directory, () => {
				for (const routingPath of routingPaths) {
					const validation = _internals.validateSkillReference(
						directory,
						routingPath,
						audienceContext,
						{ enforceAudience: true, requireFilePrefix: false },
					);
					if (!validation.valid || !validation.skillPath) continue;
					const eligibleRoutingPath = validation.skillPath;
					if (validation.metadata) {
						metadataBySkillPath.set(eligibleRoutingPath, validation.metadata);
					}
					// Skip retired or stale skills (marker in containing directory)
					const routedSkillDir = path.dirname(
						path.join(directory, eligibleRoutingPath),
					);
					if (
						_internals.existsSync(
							path.join(routedSkillDir, 'retired.marker'),
						) ||
						_internals.existsSync(path.join(routedSkillDir, 'stale.marker'))
					)
						continue;
					if (!existingPaths.has(eligibleRoutingPath)) {
						scored.push({
							skillPath: eligibleRoutingPath,
							score: 0.9, // High score for explicitly routed skills
							usageCount: 0,
						});
						existingPaths.add(eligibleRoutingPath);
					}
				}
			});
			// Re-sort by score descending
			scored.sort((a, b) => b.score - a.score || b.usageCount - a.usageCount);
		}
	} catch {
		// Non-blocking: silently fall back to scoring-only
	}

	// --- Skill index auto-population for context.md ---
	// Writes/updates ## Available Skills section in .swarm/context.md so the
	// architect can read available skills without needing to discover them.
	// Runs once per delegation (but is idempotent — replaces existing section).
	// Fail-open: never throws; any error (including formatSkillIndexWithContext
	// throwing) is logged and swallowed.
	if (availableSkills.length > 0) {
		try {
			// When scoring was skipped (budget exceeded), sort skills alphabetically
			// as a stable fallback ordering instead of filesystem discovery order.
			let skillsForIndex = availableSkills;
			if (scoringSkipped) {
				skillsForIndex = [...availableSkills].sort((a, b) => {
					const nameA = path.basename(path.dirname(a));
					const nameB = path.basename(path.dirname(b));
					return nameA.localeCompare(nameB);
				});
			} else if (typeof scored !== 'undefined' && scored.length > 0) {
				skillsForIndex = scored.map((r) => r.skillPath);
			}
			const formattedIndex = _internals.formatSkillIndexWithContext(
				skillsForIndex,
				directory,
				metadataBySkillPath,
			);
			if (formattedIndex.length > 0) {
				refreshSkillContext(directory, formattedIndex);
			}
		} catch (err) {
			warn(
				`[skill-propagation-gate] failed to write skill index to context.md: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	// --- SKILLS_USED_BY_CODER forwarding check ---
	// When delegating to reviewer after coder, warn if SKILLS_USED_BY_CODER is missing
	// AND the coder had skills (skillsValue is non-empty and not "none").
	// Non-blocking: always returns warning, never blocks.
	// targetBase is already declared above (line 339)
	if (targetBase === 'reviewer') {
		const prompt =
			typeof (input.args as Record<string, unknown>)?.prompt === 'string'
				? String((input.args as Record<string, unknown>).prompt)
				: '';
		const hasSkillsUsedByCoder = /SKILLS_USED_BY_CODER\s*:/i.test(prompt);
		const coderHadSkills =
			skillsValue.length > 0 && skillsValue.toLowerCase() !== 'none';
		if (!hasSkillsUsedByCoder && coderHadSkills) {
			const message =
				`SKILLS_USED_BY_CODER warning: Delegating to reviewer without SKILLS_USED_BY_CODER field. ` +
				`Add SKILLS_USED_BY_CODER with the skills the coder received for this task.`;
			return { blocked: false, reason: message, recommendedSkills: undefined };
		}
	}

	// --- Skill propagation warning ---
	// Check if skills exist in the project
	if (availableSkills.length === 0)
		return { blocked: false, reason: null, recommendedSkills: undefined };

	// Check if SKILLS field is present and not 'none'
	const skillsLower = skillsValue.toLowerCase();
	if (skillsValue && skillsLower !== 'none') {
		// A present SKILLS value that validated zero file references took the
		// inline-body recovery path (no path authority to validate) — record
		// a bounded trace so a present-but-unmatched-looking SKILLS value
		// leaves a distinguishable event instead of nothing at all.
		if ((explicitIntegrity.validatedSkillPaths ?? []).length === 0) {
			try {
				_internals.writeWarnEvent(directory, {
					type: 'skill_propagation_inline',
					timestamp: new Date().toISOString(),
					tool: toolName,
					agent: agentRaw,
					target_agent: parsed.targetAgent,
					sessionID,
					skills_field: 'inline_or_non_file',
					inline_recovery: true,
					available_skills: availableSkills,
				});
			} catch {
				/* never block the tool path on the trace event */
			}
		}
		return { blocked: false, reason: null, recommendedSkills: scored };
	}

	// Derive human-readable skill names from paths
	const skillNames = availableSkills.map((p) => {
		// e.g. '.claude/skills/writing-tests/SKILL.md' -> 'writing-tests'
		const parts = p.split('/');
		return parts[parts.length - 2] ?? p;
	});

	// Build the visible warning message
	const warningMsg =
		`Skill propagation warning: Delegating to ${targetBase} without SKILLS field. ` +
		`Available skills: ${skillNames.join(', ')}`;

	// Log warning event to events.jsonl (best-effort, never throw)
	// writeWarnEvent is sync and internally catches its own errors
	try {
		_internals.writeWarnEvent(directory, {
			type: 'skill_propagation_warn',
			timestamp: new Date().toISOString(),
			tool: toolName,
			agent: agentRaw,
			target_agent: parsed.targetAgent,
			sessionID,
			skills_missing: true,
			// Distinguish the two omission flavors: the dispatch carried no
			// SKILLS field at all ('omitted') vs. an explicit 'none'
			// declaration ('none'). Referenced-but-invalid file references
			// block earlier (validateExplicitSkillReferencesBefore), so this
			// event never means "referenced skill failed to match".
			skills_field: skillsValue ? 'none' : 'omitted',
			available_skills: availableSkills,
		});
	} catch {
		/* never block tool path — redundant safety since writeWarnEvent
		   already catches internally, but keeps the async contract clean */
	}

	// When enforce mode is active, block the delegation instead of warning
	if (config.enforce) {
		const blockedMsg =
			`Blocked by skill propagation gate: Delegating to ${targetBase} without SKILLS field. ` +
			`Available skills: ${skillNames.join(', ')}. ` +
			`Add a SKILLS: field or set enforce: false in config.`;
		return { blocked: true, reason: blockedMsg, recommendedSkills: undefined };
	}

	return { blocked: false, reason: warningMsg, recommendedSkills: scored };
}

// ============================================================================
// Chat messages transform hook
// ============================================================================

/** Compliance verdict pattern: SKILL_COMPLIANCE: COMPLIANT|PARTIAL|VIOLATED [— notes] */
const COMPLIANCE_PATTERN =
	/SKILL_COMPLIANCE\s*:\s*(COMPLIANT|PARTIAL|VIOLATED)(?:\s*(?:—|-)\s*(.*))?\s*$/i;

/** Skill path pattern: SKILLS_USED_BY_CODER: <path> */
const CODER_SKILLS_PATTERN = /SKILLS_USED_BY_CODER\s*:\s*(.+)/i;

/**
 * Chat messages transform hook. Scans reviewer output for SKILL_COMPLIANCE
 * verdicts and records compliance outcomes to `.swarm/skill-usage.jsonl`.
 * Also scans architect messages for skill delegation patterns.
 *
 * Best-effort: never throws; never mutates the messages array.
 */
export async function skillPropagationTransformScan(
	directory: string,
	output: { messages?: MessageWithParts[] },
	sessionID?: string,
	config: SkillPropagationConfig = { enabled: true },
): Promise<void> {
	if (!output?.messages) return;
	if (!sessionID) return;

	const messages = output.messages;
	const planTaskIdOptions = toTaskIdPlanContextOptions(
		await loadPlanTaskIdContext(directory),
	);
	const audienceContext = resolveSkillAudienceContext(config);
	let remainingProvenanceValidationBudget =
		MAX_PROVENANCE_SKILL_REFERENCES_PER_TRANSFORM;
	const validatedProvenancePaths = (fieldValue: string): string[] => {
		if (remainingProvenanceValidationBudget <= 0) return [];
		const references = _internals
			.parseSkillPaths(fieldValue)
			.slice(0, remainingProvenanceValidationBudget);
		remainingProvenanceValidationBudget -= references.length;
		return references.flatMap((reference) => {
			const validation = _internals.validateSkillReference(
				directory,
				reference,
				audienceContext,
				{ enforceAudience: true },
			);
			return validation.valid && validation.skillPath
				? [validation.skillPath]
				: [];
		});
	};

	// --- Build dedup set from existing entries for this session ---
	// Prevents duplicate entries when the same message is scanned on
	// repeated messagesTransform calls.
	let dedupKeys = new Set<string>();
	let existingEntries: ReturnType<typeof _internals.readSkillUsageEntriesTail> =
		[];
	const buildDedupKey = ({
		skillPath,
		agentName,
		taskID,
		complianceVerdict,
		reviewerNotes,
	}: {
		skillPath: string;
		agentName: string;
		taskID: string;
		complianceVerdict?: string;
		reviewerNotes?: string;
	}): string =>
		taskID === 'unknown'
			? [
					skillPath,
					agentName,
					taskID,
					complianceVerdict ?? '',
					reviewerNotes ?? '',
				].join('|')
			: [skillPath, agentName, taskID].join('|');
	try {
		existingEntries = _internals.readSkillUsageEntriesTail(directory, {
			sessionID,
		});
		dedupKeys = new Set<string>(
			existingEntries.map((entry) => buildDedupKey(entry)),
		);
	} catch (err) {
		warn(
			`[skill-propagation-gate] dedup preload failed, continuing without dedup: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	/**
	 * Check whether an entry with the given key already exists in the log
	 * for this session. Returns true if the entry is a duplicate and should
	 * be skipped.
	 */
	function isDuplicate(
		skillPath: string,
		agentName: string,
		taskID: string,
		complianceVerdict?: string,
		reviewerNotes?: string,
	): boolean {
		const key = buildDedupKey({
			skillPath,
			agentName,
			taskID,
			complianceVerdict,
			reviewerNotes,
		});
		if (dedupKeys.has(key)) return true;
		dedupKeys.add(key);
		return false;
	}

	// --- Scan reviewer messages for SKILL_COMPLIANCE verdicts ---
	// RP-002: the whole synchronous reviewer scan shares ONE bounded
	// candidate-store scan (built lazily on the first generated-root
	// reference validated by validatedProvenancePaths).
	withPromotionRecordIndex(directory, () => {
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i];
			// Issue #2526: skip guidance carriers — injected directives must never
			// be parsed as reviewer skill-compliance output.
			if (isGuidanceCarrier(m)) continue;
			const agent = m.info?.agent;
			if (
				typeof agent !== 'string' ||
				stripKnownSwarmPrefix(agent) !== 'reviewer'
			) {
				continue;
			}

			const text = (m.parts ?? [])
				.map((p) => (typeof p.text === 'string' ? p.text : ''))
				.join('\n');
			if (!text) continue;

			// Extract SKILLS_USED_BY_CODER paths from the reviewer text
			const skillPaths: string[] = [];
			for (const line of text.split('\n')) {
				const trimmed = line.trim();
				const coderMatch = trimmed.match(CODER_SKILLS_PATTERN);
				if (coderMatch) {
					const parsed = validatedProvenancePaths(coderMatch[1]);
					skillPaths.push(...parsed);
				}
			}

			const taskResolution = resolveTaskId(
				{ prompt: text },
				{
					policy: 'attribution',
					...planTaskIdOptions,
				},
			);
			const resolvedTaskID =
				taskResolution.status === 'resolved'
					? taskResolution.taskId
					: 'unknown';
			if (existingEntries.length > 0) {
				// Only populate skillPaths as fallback when reviewer didn't echo
				// SKILLS_USED_BY_CODER. Prefer shared-resolver attribution when present.
				if (skillPaths.length === 0 && resolvedTaskID !== 'unknown') {
					const delegatedPaths = existingEntries
						.filter(
							(e) =>
								e.agentName !== 'reviewer' &&
								e.skillPath !== '__overall__' &&
								e.taskID === resolvedTaskID,
						)
						.map((e) => e.skillPath);
					if (delegatedPaths.length > 0) {
						skillPaths.push(...new Set(delegatedPaths));
					}
				}
			}

			// Extract SKILL_COMPLIANCE verdict
			for (const line of text.split('\n')) {
				const complianceMatch = line.trim().match(COMPLIANCE_PATTERN);
				if (!complianceMatch) continue;

				const verdict = complianceMatch[1].toLowerCase();
				const notes = (complianceMatch[2] ?? '').trim();

				// Record an entry per skill path; if no skill paths found,
				// record a single entry with the verdict
				const paths = skillPaths.length > 0 ? skillPaths : ['__overall__'];

				// PR #2347 Stage-B review: each remaining skill path is still
				// attempted independently (`continue`, never `break`) — a contended
				// enqueue lock is not guaranteed to still be held by the time the
				// NEXT path's own internal lock-retry runs (`appendSkillUsageEntry`
				// retries the lock for ~40 ms per call), so an earlier failure must
				// not preclude a later path's genuinely successful recording. The
				// added latency is bounded by the number of skill paths on ONE
				// message (small in practice), traded deliberately against
				// correctness: dropping an attempt that would have succeeded is
				// worse than a bounded extra stall. Per-path detail is debug-gated
				// (`warn`); one ungated `criticalWarn` summary after the loop keeps
				// total log volume O(1) per verdict regardless of how many paths
				// failed, instead of the old `break`'s single silent-batch-loss.
				let recordingFailureCount = 0;
				for (const skillPath of paths) {
					if (
						isDuplicate(
							skillPath,
							'reviewer',
							resolvedTaskID,
							verdict,
							notes || undefined,
						)
					) {
						continue;
					}
					try {
						_internals.appendSkillUsageEntry(directory, {
							skillPath,
							agentName: 'reviewer',
							taskID: resolvedTaskID,
							complianceVerdict: verdict,
							reviewerNotes: notes || undefined,
							sessionID,
							timestamp: new Date().toISOString(),
						});
					} catch (err) {
						recordingFailureCount += 1;
						warn(
							`[skill-propagation-gate] transform-scan compliance recording failed for ${skillPath}: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
				}
				if (recordingFailureCount > 0) {
					criticalWarn(
						`[skill-propagation-gate] transform-scan: ${recordingFailureCount} of ${paths.length} skill path(s) failed compliance recording`,
					);
				}

				break; // only process the first compliance verdict per message
			}

			// Only scan the most recent reviewer message
			break;
		}
	});

	// --- Scan architect messages for skill delegation patterns ---
	// PR #2347 Stage-B review, round 2: this used to `return` early whenever
	// the reviewer-verdict loop above failed to record anything, silently
	// skipping the ENTIRE delegation scan below — even for an unrelated
	// architect message whose own recording would have succeeded. That
	// contradicted the "attempt every skill path independently" property the
	// per-path fix in each loop establishes, just one level up (one loop's
	// failure blocking the other's independent success). Removed: each loop
	// is now genuinely independent, with its own local failure counter and
	// its own bounded summary warning.
	// RP-002: same one-scan-per-invocation scope for the architect delegation
	// scan below (see the reviewer loop above).
	withPromotionRecordIndex(directory, () => {
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i];
			// Issue #2526: skip guidance carriers — injected directives must never
			// be parsed as reviewer skill-compliance output.
			if (isGuidanceCarrier(m)) continue;
			const agent = m.info?.agent;
			if (
				typeof agent !== 'string' ||
				stripKnownSwarmPrefix(agent) !== 'architect'
			) {
				continue;
			}

			const text = (m.parts ?? [])
				.map((p) => (typeof p.text === 'string' ? p.text : ''))
				.join('\n');
			if (!text) continue;

			// Look for delegation patterns containing SKILLS: field
			let currentTargetAgent = '';
			let skillsField = '';

			for (const line of text.split('\n')) {
				const trimmed = line.trim();

				// Detect delegation to a skill-capable agent
				if (
					trimmed.match(
						/TO\s+(coder|reviewer|test_engineer|sme|docs|designer)/i,
					)
				) {
					const agentMatch = trimmed.match(
						/TO\s+(coder|reviewer|test_engineer|sme|docs|designer)/i,
					);
					if (agentMatch) currentTargetAgent = agentMatch[1].toLowerCase();
				}

				if (trimmed.startsWith('SKILLS:')) {
					skillsField = trimmed.slice('SKILLS:'.length).trim();
				}

				// When we have both, record and reset
				if (
					currentTargetAgent &&
					skillsField &&
					skillsField.toLowerCase() !== 'none'
				) {
					const skillPaths = validatedProvenancePaths(skillsField);
					const taskId = _internals.extractTaskIdFromPrompt(
						text,
						planTaskIdOptions.knownPlanTaskIds,
						planTaskIdOptions.planContextOverLimit,
					);

					// PR #2347 Stage-B review (same reasoning as the reviewer-verdict
					// loop above): attempt every skillPath independently rather than
					// `break`ing the batch on the first failure, and keep per-path
					// log volume bounded to one ungated summary line.
					let delegationFailureCount = 0;
					for (const skillPath of skillPaths) {
						if (isDuplicate(skillPath, currentTargetAgent, taskId)) continue;
						try {
							_internals.appendSkillUsageEntry(directory, {
								skillPath,
								agentName: currentTargetAgent,
								taskID: taskId,
								complianceVerdict: 'not_checked',
								sessionID,
								timestamp: new Date().toISOString(),
							});
						} catch (err) {
							delegationFailureCount += 1;
							warn(
								`[skill-propagation-gate] transform-scan delegation recording failed for ${skillPath}: ${err instanceof Error ? err.message : String(err)}`,
							);
						}
					}
					if (delegationFailureCount > 0) {
						criticalWarn(
							`[skill-propagation-gate] transform-scan: ${delegationFailureCount} of ${skillPaths.length} delegation skill path(s) failed recording`,
						);
					}
					currentTargetAgent = '';
					skillsField = '';
				}
			}

			// Only scan the most recent architect message
			break;
		}
	});
}

// ============================================================================
// Populate function references on DI seam (functions now declared above)
// ============================================================================

_internals.skillPropagationGateBefore = skillPropagationGateBefore;
_internals.skillPropagationTransformScan = skillPropagationTransformScan;
_internals.writeWarnEvent = writeWarnEvent;
_internals.discoverAvailableSkills = discoverAvailableSkills;
_internals.parseDelegationArgs = parseDelegationArgs;
_internals.parseSkillPaths = parseSkillPaths;
_internals.extractFileSkillReferences = extractFileSkillReferences;
_internals.validateSkillReference = validateSkillReference;
_internals.extractTaskIdFromPrompt = extractTaskIdFromPrompt;
_internals.extractSkillsFieldFromPrompt = extractSkillsFieldFromPrompt;
_internals.formatSkillIndexWithContext = formatSkillIndexWithContext;
_internals.loadRoutingSkills = loadRoutingSkills;
