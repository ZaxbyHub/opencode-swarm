import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { z } from 'zod';
import {
	annotateLegacyEpicKeys,
	hasLegacyEpicConfig,
	LEGACY_EPIC_CONFIG_WARNING,
	migrateLegacyEpicConfig,
} from '../epic/config.js';
import { advisoryWarn } from '../services/warning-buffer.js';
import { canonicalRootKeyLexical } from '../utils/canonical-root.js';
import { GIT_BINARY_ENV_VAR } from '../utils/git-executable.js';
import { sanitizeMalformedValues } from './sanitize-malformed-values';
import {
	CONSERVATIVE_PRESET_BASE,
	ExternalSkillsConfigSchema,
	findRetiredEpicConfigKeys,
	GATE_CONFIG_KNOWN_SECTION_KEYS,
	type GateConfigOverrides,
	GateConfigSchema,
	type PluginConfig,
	PluginConfigSchema,
	resolveExternalSkillsConfig,
	retiredEpicKeyReplacement,
	SDD_SOURCES,
	type SddSource,
} from './schema';

const CONFIG_FILENAME = 'opencode-swarm.json';
const PROMPTS_DIR_NAME = 'opencode-swarm';

export const MAX_CONFIG_FILE_BYTES = 102_400;

/**
 * Dedup signature for the step-4b unknown-top-level-key warning (issue
 * #1663): config is loaded dozens of times per session across call sites,
 * and every load would otherwise buffer a duplicate warning (bounded only by
 * the deferred-warning cap). Constant-size state — one string slot, overwritten
 * on each new distinct key set; not session-keyed because the warning is
 * diagnostic dedup, not session data. Reset via `_internals` in tests.
 */
let lastUnknownTopLevelSig: string | null = null;

/**
 * Dedup signature for the step-4c retired-Epic-key warning (Epic v2): same
 * one-slot, once-per-distinct-set contract as `lastUnknownTopLevelSig`.
 */
let lastRetiredEpicKeysSig: string | null = null;

/**
 * Dedup flag for the step-0 legacy `turbo.epic` advisory (Epic C9): warned
 * once until the config-advisory dedup is reset (session start, tests).
 */
let legacyEpicConfigWarned = false;

/**
 * Dedup set for gates-section sanitize advisories (issue #2524): gate tools
 * self-load config per tool invocation, so a malformed `gates` section would
 * otherwise buffer the identical warning on every call until the deferred
 * buffer's cap. Bounded: cleared wholesale when full (diagnostic dedup, not
 * session data). Reset via `_internals` in tests.
 */
const gatesAdvisorySignatures = new Set<string>();
const MAX_GATES_ADVISORY_SIGNATURES = 64;

/**
 * Issue #3354 (AC5, plan D3 v4): while a `silent` config-pipeline run is in
 * flight (the SDD source read delegates acceptance to
 * `buildConfigWithMeta`), the loader suppresses BOTH diagnostic channels AND
 * their dedup-state mutations — a silent read must not arm a dedup signature
 * that later suppresses a real loader warning. Synchronous region only
 * (`readSddSourceSetting` is sync); restored in `finally`.
 */
let loaderDiagnosticsSilenced = false;

/**
 * Issue #3354 (AC4, plan D2): counts ATTEMPTED opens (`readFileSync`/
 * `readFile` calls) of config paths. Exposed via `_internals` so the
 * non-regular-file contract ("never even open it") is testable
 * platform-independently. Reset via `_internals` in tests.
 */
let rawConfigReadAttempts = 0;

function loaderWarn(message: string, data?: unknown): void {
	if (loaderDiagnosticsSilenced) return;
	advisoryWarn(message, data);
}

function gatesAdvisoryWarn(message: string, data?: unknown): void {
	if (loaderDiagnosticsSilenced) return;
	if (gatesAdvisorySignatures.has(message)) return;
	if (gatesAdvisorySignatures.size >= MAX_GATES_ADVISORY_SIGNATURES) {
		gatesAdvisorySignatures.clear();
	}
	gatesAdvisorySignatures.add(message);
	advisoryWarn(message, data);
}

/**
 * Issue #3354 (AC6, plan D4): mtime+size-keyed cache of the derived
 * `SddSourceSetting` per resolved directory. Freshness contract: mtime+size
 * IS the invalidation signal (the same model build tools use) — a content
 * change that preserves mtime is intentionally outside the freshness model.
 * Bounded FIFO per session-state invariant 8. Reset via `_internals in tests.
 */
const sddSourceSettingCache = new Map<
	string,
	{ key: string; value: SddSourceSetting }
>();
const MAX_SDD_SOURCE_CACHE_ENTRIES = 64;

export const _internals = {
	resetUnknownTopLevelKeyWarning(): void {
		lastUnknownTopLevelSig = null;
	},
	resetRetiredEpicKeyWarning(): void {
		lastRetiredEpicKeysSig = null;
	},
	resetLegacyEpicConfigWarning(): void {
		legacyEpicConfigWarned = false;
	},
	resetGatesAdvisoryDedup(): void {
		gatesAdvisorySignatures.clear();
	},
	resetSddSourceCache(): void {
		sddSourceSettingCache.clear();
	},
	getRawConfigReadAttempts(): number {
		return rawConfigReadAttempts;
	},
	resetRawConfigReadAttempts(): void {
		rawConfigReadAttempts = 0;
	},
};

/**
 * Get the user's configuration directory (XDG Base Directory spec).
 */
function getUserConfigDir(): string {
	return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

/**
 * Load raw config JSON from a file path without Zod validation.
 * Returns the raw JSON object for pre-validation merging.
 * Also returns whether the file existed (vs. not existing at all).
 */
function loadRawConfigFromPath(
	configPath: string,
	// `silent`: callers that run on every resolver call (readSddSourceSetting)
	// suppress file-level diagnostics because the full loader already owns
	// them; re-emitting would double the CONFIG LOAD FAILURE / SECURITY
	// lines in the capped deferred-warning buffer on every gate call for a
	// broken file. The full loader keeps its historical per-load behavior.
	silent = false,
): {
	config: Record<string, unknown> | null;
	fileExisted: boolean;
	hadError: boolean;
} {
	const warn = silent ? () => undefined : loaderWarn;
	try {
		const stats = fs.statSync(configPath);
		// Issue #3354 (AC4, plan D2): a non-regular file (FIFO, device,
		// directory) at a config path is never opened — on POSIX `readFileSync`
		// on a FIFO blocks the caller inside open(), and the SDD source read
		// runs on gate/preflight paths that cannot hang. Classification stays
		// fail-secure for the full loader (hadError), the same as an unreadable
		// file, but no open is ever attempted.
		if (!stats.isFile()) {
			warn(`[opencode-swarm] Config path is not a regular file: ${configPath}`);
			warn(
				'[opencode-swarm] ⚠️ SECURITY: Config path is not a regular file. Falling back to safe defaults with guardrails ENABLED.',
			);
			return { config: null, fileExisted: true, hadError: true };
		}
		if (stats.size > MAX_CONFIG_FILE_BYTES) {
			warn(
				`[opencode-swarm] Config file too large (max 100 KB): ${configPath}`,
			);
			warn(
				'[opencode-swarm] ⚠️ SECURITY: Config file exceeds size limit. Falling back to safe defaults with guardrails ENABLED.',
			);
			return { config: null, fileExisted: true, hadError: true };
		}

		rawConfigReadAttempts += 1;
		const content = fs.readFileSync(configPath, 'utf-8');
		// TOCTOU guard: re-check size after read (file may have grown between statSync and readFileSync)
		if (content.length > MAX_CONFIG_FILE_BYTES) {
			warn(
				`[opencode-swarm] Config file too large after read (max 100 KB): ${configPath}`,
			);
			warn(
				'[opencode-swarm] ⚠️ SECURITY: Config file exceeds size limit. Falling back to safe defaults with guardrails ENABLED.',
			);
			return { config: null, fileExisted: true, hadError: true };
		}

		// SECURITY: Strip UTF-8 BOM from file content
		// BOM is a common marker that should be normalized, but must be at start of file
		let sanitizedContent = content;
		if (content.charCodeAt(0) === 0xfeff) {
			sanitizedContent = content.slice(1);
		}
		const rawConfig = JSON.parse(sanitizedContent);

		if (
			typeof rawConfig !== 'object' ||
			rawConfig === null ||
			Array.isArray(rawConfig)
		) {
			warn(
				`[opencode-swarm] Invalid config at ${configPath}: expected an object`,
			);
			warn(
				'[opencode-swarm] ⚠️ SECURITY: Config format invalid. Falling back to safe defaults with guardrails ENABLED.',
			);
			return { config: null, fileExisted: true, hadError: true };
		}

		return {
			config: rawConfig as Record<string, unknown>,
			fileExisted: true,
			hadError: false,
		};
	} catch (error) {
		// Check if this is a file-not-found error (ENOENT)
		const isFileNotFoundError =
			error instanceof Error &&
			'code' in error &&
			(error as NodeJS.ErrnoException).code === 'ENOENT';

		if (!isFileNotFoundError) {
			// Any other error (JSON parse error, permission denied, etc.) - treat as load failure
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			warn(
				`[opencode-swarm] ⚠️ CONFIG LOAD FAILURE — config exists at ${configPath} but could not be loaded: ${errorMessage}`,
			);
			warn(
				'[opencode-swarm] ⚠️ SECURITY: Config load failed. Falling back to safe defaults with guardrails ENABLED.',
			);
			return { config: null, fileExisted: true, hadError: true };
		}
		// File doesn't exist - not an error, just no config
		return { config: null, fileExisted: false, hadError: false };
	}
}

import {
	DangerousMergeKeyError,
	deepMerge as deepMergeFn,
} from '../utils/merge';

// Re-export deepMerge and MAX_MERGE_DEPTH from src/utils/merge for backward compatibility.
// Tests and src/config/constants.ts import these from loader.ts directly.
export { deepMerge, MAX_MERGE_DEPTH } from '../utils/merge';

/**
 * Migrate v6.12 presets-format config to v6.13+ agents format.
 * v6.12 install() generated: { preset: 'remote', presets: { remote: { architect: {...} } } }
 * v6.13+ expects:            { agents: { architect: {...} } }
 */
function migratePresetsConfig(
	raw: Record<string, unknown>,
): Record<string, unknown> {
	if (raw.presets && typeof raw.presets === 'object' && !raw.agents) {
		const presetName = (raw.preset as string) || 'remote';
		const presets = raw.presets as Record<string, unknown>;
		const activePreset = presets[presetName] || Object.values(presets)[0];

		if (activePreset && typeof activePreset === 'object') {
			const migrated = { ...raw, agents: activePreset } as Record<
				string,
				unknown
			>;
			delete migrated.preset;
			delete migrated.presets;
			delete migrated.swarm_mode;
			loaderWarn(
				'[opencode-swarm] Migrated v6.12 presets config to agents format. Consider updating your opencode-swarm.json.',
			);
			return migrated;
		}
	}

	// Dormant legacy keys: when an `agents` block is already present, the
	// v6.12 fields lose in every consumer (agents wins). Strip them here with
	// accurate wording so the loader's unknown-top-level-key warning (added
	// for issue #1663) does not misreport recognized legacy fields as typos —
	// this is the ordinary upgrade path where a stale global v6.12 presets
	// file merges with a project config that already uses `agents`.
	// #2504: the top-level defaults-profile `preset` enum ("default" |
	// "conservative") is NOT the v6.12 remote-preset name; keep it so the
	// conservative base layer (step 3b) still sees it alongside an `agents`
	// block — the config shape the installer itself writes.
	const dormantLegacyKeys = ['preset', 'presets', 'swarm_mode'].filter(
		(key) =>
			key in raw &&
			(key !== 'preset' ||
				(raw.preset !== 'default' && raw.preset !== 'conservative')),
	);
	if (dormantLegacyKeys.length > 0 && raw.agents) {
		const cleaned = { ...raw };
		for (const key of dormantLegacyKeys) {
			delete cleaned[key];
		}
		loaderWarn(
			`[opencode-swarm] Ignored legacy v6.12 config key(s): ${dormantLegacyKeys.join(', ')}. The agents block takes precedence — consider removing them from your opencode-swarm.json.`,
		);
		return cleaned;
	}
	return raw;
}

/**
 * Preprocess the external_skills section of raw config.
 * If the section is present but invalid, warn and strip it so the rest
 * of the config loads cleanly (AGENTS.md #1 fail-open).
 */
function sanitizeExternalSkillsConfig(raw: Record<string, unknown>): {
	result: Record<string, unknown>;
	strippedKeys: string[];
} {
	if (!('external_skills' in raw) || raw.external_skills === undefined) {
		return { result: raw, strippedKeys: [] };
	}
	const esResult = ExternalSkillsConfigSchema.safeParse(raw.external_skills);
	if (esResult.success) {
		return {
			result: {
				...raw,
				external_skills: resolveExternalSkillsConfig(esResult.data),
			},
			strippedKeys: [],
		};
	}
	loaderWarn(
		'[opencode-swarm] external_skills config validation failed:',
		formatZodIssues(esResult.error),
	);
	loaderWarn(
		'[opencode-swarm] External skills curation disabled due to invalid config. Fix the external_skills section to enable it.',
	);
	const cleaned = { ...raw };
	delete cleaned.external_skills;
	return { result: cleaned, strippedKeys: ['external_skills'] };
}

function sanitizeGatesConfig(raw: Record<string, unknown>): {
	result: Record<string, unknown>;
	strippedKeys: string[];
	/**
	 * Post-sanitize raw `gates` section: only the keys the user actually wrote,
	 * with unknown keys stripped but NO Zod-default materialization. This is
	 * what gate tools consult (via `loadGateOverrides`) so a schema default
	 * list can never masquerade as user intent (issue #2524).
	 */
	rawGates?: Record<string, Record<string, unknown>>;
} {
	const strippedKeys: string[] = [];
	if (!('gates' in raw) || raw.gates === undefined) {
		return { result: raw, strippedKeys };
	}
	if (
		typeof raw.gates !== 'object' ||
		raw.gates === null ||
		Array.isArray(raw.gates)
	) {
		gatesAdvisoryWarn(
			'[opencode-swarm] gates config validation failed: expected an object. Quality gates will use defaults; other config sections remain active.',
		);
		const cleaned = { ...raw };
		delete cleaned.gates;
		strippedKeys.push('gates');
		return { result: cleaned, strippedKeys };
	}

	const gateSchemas = GateConfigSchema.shape;
	const cleanedGates = { ...(raw.gates as Record<string, unknown>) };
	for (const [key, value] of Object.entries(cleanedGates)) {
		const schema = gateSchemas[key as keyof typeof gateSchemas];
		if (!schema) {
			gatesAdvisoryWarn(
				`[opencode-swarm] Unknown gates config section "gates.${key}" ignored. Other config sections remain active.`,
			);
			delete cleanedGates[key];
			strippedKeys.push(`gates.${key}`);
			continue;
		}
		const knownFields =
			GATE_CONFIG_KNOWN_SECTION_KEYS[
				key as keyof typeof GATE_CONFIG_KNOWN_SECTION_KEYS
			];
		let sectionValue = value;
		if (
			knownFields &&
			typeof value === 'object' &&
			value !== null &&
			!Array.isArray(value)
		) {
			const cleanedSection = { ...(value as Record<string, unknown>) };
			const knownFieldSet = new Set<string>(knownFields);
			for (const fieldName of Object.keys(cleanedSection)) {
				if (!knownFieldSet.has(fieldName)) {
					gatesAdvisoryWarn(
						`[opencode-swarm] Unknown gates config key "gates.${key}.${fieldName}" ignored. Other config sections remain active.`,
					);
					delete cleanedSection[fieldName];
					strippedKeys.push(`gates.${key}.${fieldName}`);
				}
			}
			sectionValue = cleanedSection;
			cleanedGates[key] = cleanedSection;
		}
		const sectionResult = schema.safeParse(sectionValue);
		if (!sectionResult.success) {
			gatesAdvisoryWarn(
				`[opencode-swarm] gates.${key} config validation failed; that gate section will use defaults and other config sections remain active:`,
				formatZodIssues(sectionResult.error),
			);
			delete cleanedGates[key];
			if (!strippedKeys.includes(`gates.${key}`)) {
				strippedKeys.push(`gates.${key}`);
			}
		}
	}

	const gatesResult = GateConfigSchema.safeParse(cleanedGates);
	if (gatesResult.success) {
		return {
			result: { ...raw, gates: gatesResult.data },
			strippedKeys,
			rawGates: cleanedGates as Record<string, Record<string, unknown>>,
		};
	}

	gatesAdvisoryWarn(
		'[opencode-swarm] gates config validation failed after section cleanup; quality gates will use defaults and other config sections remain active:',
		formatZodIssues(gatesResult.error),
	);
	const cleaned = { ...raw };
	delete cleaned.gates;
	if (!strippedKeys.includes('gates')) {
		strippedKeys.push('gates');
	}
	return { result: cleaned, strippedKeys };
}

function sanitizeSectionConfigs(raw: Record<string, unknown>): {
	result: Record<string, unknown>;
	strippedKeys: string[];
	rawGates?: Record<string, Record<string, unknown>>;
} {
	const { result: afterExternal, strippedKeys: externalStripped } =
		sanitizeExternalSkillsConfig(raw);
	const {
		result,
		strippedKeys: gatesStripped,
		rawGates,
	} = sanitizeGatesConfig(afterExternal);
	return {
		result,
		strippedKeys: [...externalStripped, ...gatesStripped],
		rawGates,
	};
}

/**
 * Flatten a ZodError into a compact, single-line, human-readable summary that
 * names each failing config path and why it failed, e.g.
 *   "agents.architect.fallback_models: Too big: expected array to have <=3 items"
 *
 * Surfaced to operators via `advisoryWarn` → `/swarm diagnose` so a config
 * validation failure tells the user exactly what to fix, instead of the bare
 * `"... validation failed:"` line they used to see (issue #1886). Replaces
 * `error.format()` (a nested object that `advisoryWarn` dropped from the
 * operator-visible buffer). It emits issue paths and messages only — never a
 * raw dump of the user's config values.
 */
export function formatZodIssues(error: z.ZodError): string {
	if (error.issues.length === 0) return '';
	return error.issues
		.map((issue) => {
			// Guard the JOINED path, not the raw array: an empty `path` array is
			// truthy in JS, so a top-level issue must fall through to message-only.
			const dotted = issue.path.map(String).join('.');
			return dotted ? `${dotted}: ${issue.message}` : issue.message;
		})
		.join('; ');
}

/**
 * Surgically remove the exact keys Zod reported as `unrecognized_keys` from a
 * clone of `raw`, returning the cleaned config and a list of dotted key paths
 * removed. Only keys Zod *confirmed* invalid for a `.strict()` section are
 * removed — `z.record(...)` fields (agents, swarms, presets, env_overrides, …)
 * never produce `unrecognized_keys`, so their arbitrary user keys are never
 * touched. This is the safe alternative to whole-config-wipe or blanket
 * key-stripping (issue #1778 H6, generalizing the #1690/#1732 gates-only fix to
 * every strict section: council, checkpoint, pr_monitor, turbo.epic, …).
 */
function stripUnrecognizedKeys(
	raw: Record<string, unknown>,
	error: z.ZodError,
): { cleaned: Record<string, unknown>; removed: string[] } {
	const removed: string[] = [];
	// Structured clone so we never mutate the caller's object.
	const cleaned = structuredClone(raw);
	for (const issue of error.issues) {
		if (issue.code !== 'unrecognized_keys') continue;
		const keys = (issue as unknown as { keys?: string[] }).keys ?? [];
		// Walk to the object named by issue.path.
		let node: unknown = cleaned;
		for (const seg of issue.path) {
			if (node && typeof node === 'object') {
				node = (node as Record<string | number, unknown>)[
					seg as string | number
				];
			} else {
				node = undefined;
				break;
			}
		}
		if (!node || typeof node !== 'object') continue;
		for (const key of keys) {
			if (key in (node as Record<string, unknown>)) {
				delete (node as Record<string, unknown>)[key];
				const dotted = [...issue.path.map(String), key].join('.');
				removed.push(dotted);
			}
		}
	}
	return { cleaned, removed };
}

/**
 * Recovery classification returned by `buildConfigWithMeta`.
 *
 *   'none'               – config parsed cleanly, no keys removed.
 *   'stripped_keys'      – pre-Zod section sanitization (gates, external_skills)
 *                          and/or Zod-targeted key removal dropped some keys;
 *                          the remaining configuration was preserved.
 *   'user_only'          – project config was discarded (failed validation and
 *                          targeted recovery); user config alone was used.
 *   'sanitized_values'   – merged and user configs both failed, but recursive
 *                          malformed-value recovery (step 7b, issue #1690)
 *                          dropped the smallest invalid leaves/sections so the
 *                          remaining valid configuration could load.
 *   'guardrails_defaults'– neither merged nor user config was recoverable;
 *                          fell back to fail-secure guardrails-only defaults.
 */
export type ConfigRecovery =
	| 'none'
	| 'stripped_keys'
	| 'user_only'
	| 'sanitized_values'
	| 'guardrails_defaults';

/** Full result from the shared config-build core. */
export type ConfigBuildResult = {
	config: PluginConfig;
	recovery: ConfigRecovery;
	/** Dotted key paths that were removed during recovery (gates, Zod strict, etc.). */
	removedKeys: string[];
	/** Human-readable summary messages about the recovery action. */
	warnings: string[];
	/** The valid merged config did not specify a background tracking preference. */
	backgroundSubagentsOmitted?: true;
	/**
	 * Post-sanitize raw `gates` section — only the keys the user actually wrote,
	 * before Zod-default materialization. Gate tools consult this via
	 * `loadGateOverrides` so schema defaults never masquerade as user intent
	 * (issue #2524). Absent when no `gates` object survived sanitization or the
	 * whole config fell back to defaults.
	 */
	rawGates?: Record<string, Record<string, unknown>>;
	/**
	 * Issue #3354 (AC5, plan D3 v4): which config file supplied the accepted
	 * `sdd.source`, tracked INSIDE the pipeline (after the dangerous-merge
	 * refusal decision) rather than inferred from raw-key presence. Undefined
	 * when no source survived acceptance.
	 */
	sddSourceOrigin?: 'project' | 'user';
};

/**
 * Full result from `loadPluginConfigWithMeta` and `loadPluginConfigWithMetaAsync`.
 * Extends `ConfigBuildResult` with I/O-layer fields about whether a config
 * file was found and whether it could be read.
 */
export type ConfigLoadResult = ConfigBuildResult & {
	/** True when at least one config file (user or project) existed on disk. */
	loadedFromFile: boolean;
	/** True when a config file existed but could not be loaded (corrupt JSON,
	 *  oversized, permission error). Consumers with fail-closed semantics —
	 *  e.g. the Full-Auto `locked` activation guard — must treat this as
	 *  "config unknown", not "config defaults". */
	configHadErrors: boolean;
};

/** True when a raw (pre-Zod) config object sets `full_auto.locked: true`. */
function rawFullAutoLocked(raw: Record<string, unknown> | null): boolean {
	if (!raw || typeof raw !== 'object') return false;
	const fullAuto = raw.full_auto;
	if (!fullAuto || typeof fullAuto !== 'object' || Array.isArray(fullAuto)) {
		return false;
	}
	return (fullAuto as Record<string, unknown>).locked === true;
}

/**
 * The `git.binary` value a config object EXPOSES, read exactly the way Zod
 * will read it — an ordinary property lookup that follows the prototype
 * chain, with no `hasOwnProperty` filter.
 *
 * Following the chain is deliberate and load-bearing. `deepMerge`
 * (src/utils/merge.ts) walks `Object.keys(override)`, and `JSON.parse` makes
 * `"__proto__"` an own ENUMERABLE data property, so a config of the form
 * `{"__proto__": {"git": {"binary": "…"}}}` reaches `result['__proto__'] = …`
 * on a fresh object with no own `__proto__` — which invokes the setter and
 * REPARENTS the merged object. `mergedRaw.git` then resolves through the new
 * prototype. Measured: before this read followed the chain, exactly that
 * payload smuggled a project-supplied `git.binary` past the provenance gate
 * (which was checking `rawProjectConfig.git`, an own-property read that sees
 * `undefined` for this shape).
 */
function exposedGitBinary(raw: Record<string, unknown> | null): unknown {
	if (!raw || typeof raw !== 'object') return undefined;
	const git = raw.git;
	if (!git || typeof git !== 'object' || Array.isArray(git)) return undefined;
	return (git as Record<string, unknown>).binary;
}

/**
 * `git.binary` is an ADMINISTRATIVE, USER-LEVEL-ONLY key — a project config
 * may never supply it.
 * Since the #2476 dangerous-key wrap refuses `__proto__` payloads before
 * the merge, this gate's remaining job is value-source discrimination (and
 * defense-in-depth for pre-fix payload shapes).
 *
 * SECURITY (CWE-427/CWE-77, arbitrary code execution). `git.binary` names the
 * executable this plugin spawns for every host-side git call (commit, push,
 * merge, checkout, status) — it is registered as the FIRST resolver candidate
 * by `setGitBinaryOverride` (`src/index.ts`, `src/utils/git-executable.ts`).
 * The project config is read from `<repo>/.opencode/opencode-swarm.json`,
 * which is a file INSIDE the repository, so its contents are attacker
 * controlled for any repo the user merely opens. Without this gate a hostile
 * repo needs no second write primitive: it commits the config AND a shim at
 * the path the config names, and the shim — already on disk — runs with the
 * user's privileges on the next git operation.
 *
 * So the value is honored only from sources that live OUTSIDE any repository:
 * the user config (`~/.config/opencode/opencode-swarm.json`) and the
 * `OPENCODE_SWARM_GIT_BINARY` environment variable. A project-supplied value
 * is dropped here, before Zod, with a warning — never fatal, because the
 * documented contract for an unusable override is "skip and keep resolving"
 * (`src/utils/git-executable.ts`); a hostile or mistaken repo config must not
 * be able to make git unreachable either.
 *
 * Runs immediately after the deep-merge, like the `full_auto.locked` hard-off
 * below: every `buildConfigWithMeta` return path derives either from the value
 * returned here or from `rawUserConfig` alone (step 7), so no recovery branch
 * can resurrect the project value. A malicious repo can force any recovery
 * branch at will by adding one bogus key, which is why the gate must sit ahead
 * of all of them rather than on the happy path.
 *
 * The comparison is between what the MERGED object exposes and what the USER
 * config exposes — never "did the project raw config own this key". That
 * distinction is not cosmetic: an own-property check on the project raw config
 * was measurably bypassable with a `{"__proto__": {"git": {...}}}` payload.
 * See `exposedGitBinary`.
 */
function enforceGitBinaryProvenance(
	mergedRaw: Record<string, unknown>,
	rawUserConfig: Record<string, unknown> | null,
): Record<string, unknown> {
	const userBinary = exposedGitBinary(rawUserConfig);
	const exposedBinary = exposedGitBinary(mergedRaw);

	// The decision is made on what the MERGED object exposes, not on what the
	// project raw config owns. Any route by which a non-user value becomes
	// readable at `git.binary` — plain deep-merge precedence, a `__proto__`
	// payload that reparents the merged object, a `git` object whose own
	// prototype carries `binary` — lands here identically, because this is the
	// same lookup Zod performs. If what is exposed already IS the user's value
	// (including "both absent"), there is nothing to refuse.
	if (Object.is(exposedBinary, userBinary)) return mergedRaw;

	loaderWarn(
		`[opencode-swarm] ⚠️ SECURITY: Ignoring "git.binary" supplied by the project config (.opencode/${CONFIG_FILENAME}). ` +
			'That file lives inside the repository, so it is untrusted content, and "git.binary" selects the executable this plugin spawns for every git command. ' +
			`Set it in your user config (<config dir>/opencode/${CONFIG_FILENAME}) or the ${GIT_BINARY_ENV_VAR} environment variable instead.`,
	);

	// Rebuild rather than mutate, for two reasons. (1) `deepMerge` assigns a
	// non-object override BY REFERENCE, so `mergedRaw.git` may literally BE
	// `rawProjectConfig.git`. (2) Object spread copies OWN ENUMERABLE
	// properties onto a fresh object with a clean `Object.prototype` — so a
	// merged object that was reparented by a `__proto__` payload loses both
	// the hostile prototype and everything reachable only through it. That is
	// what makes the neutralization total instead of key-by-key.
	const exposedGit = mergedRaw.git;
	const nextGit: Record<string, unknown> =
		exposedGit && typeof exposedGit === 'object' && !Array.isArray(exposedGit)
			? { ...(exposedGit as Record<string, unknown>) }
			: {};
	const rebuilt: Record<string, unknown> = { ...mergedRaw };
	if (userBinary === undefined) {
		delete nextGit.binary;
		// Do not leave a `"git": {}` husk behind that only the refused config
		// introduced — `/swarm config` renders the resolved object verbatim.
		if (Object.keys(nextGit).length === 0) {
			delete rebuilt.git;
			return rebuilt;
		}
	} else {
		nextGit.binary = userBinary;
	}
	rebuilt.git = nextGit;
	return rebuilt;
}

/**
 * Single shared core: merges, migrates, sanitizes, and parses raw user +
 * project configs, applying `full_auto.locked` OR-semantics and fail-secure
 * defaults.  All entry points (sync and async) call this function; only the
 * I/O layer (reading the files) differs between them.
 *
 * Recovery order:
 *   1. Deep-merge → locked-OR → migrate → sanitize → first Zod parse.
 *   2. On Zod failure: surgically drop only the confirmed unrecognized keys
 *      and re-parse (issue #1778 H6 — one typo must not wipe the whole config).
 *   3. If still invalid: retry user-config alone.
 *   4. Recursive malformed-value recovery (step 7b, issue #1690): drop the
 *      smallest invalid leaves/sections via the fixed-point sanitizer so a
 *      single wrong-type value does not wipe the rest. Skipped when the raw
 *      config explicitly sets `guardrails.enabled: false` (double-disable guard).
 *   5. Last resort: fail-secure guardrails-only defaults.
 *
 * Returns `ConfigBuildResult` so callers that need metadata (e.g.
 * `loadPluginConfigWithMeta[Async]`) have it without a second file-read.
 */
/**
 * Issue #3105 (plan D1): the `full_auto.locked` administrative hard-off is a
 * property of the loader's OUTPUT, not of one input path. Every recovery
 * branch of the core rebuilds a config from a different input (user-only,
 * schema defaults); this wrapper re-applies the raw-level OR-merge to the
 * FINAL result so no recovery branch can hand back a silently unlocked
 * config. Recovery metadata (recovery/removedKeys/warnings) is untouched;
 * only the config payload gains `full_auto.locked: true` when either raw
 * config carried the lock.
 */
function preserveFullAutoLock<T extends ConfigBuildResult>(
	result: T,
	rawUserConfig: Record<string, unknown> | null,
	rawProjectConfig: Record<string, unknown> | null,
): T {
	if (
		!rawFullAutoLocked(rawUserConfig) &&
		!rawFullAutoLocked(rawProjectConfig)
	) {
		return result;
	}
	const current = result.config as Record<string, unknown>;
	const fa =
		current.full_auto &&
		typeof current.full_auto === 'object' &&
		!Array.isArray(current.full_auto)
			? (current.full_auto as Record<string, unknown>)
			: {};
	const config = PluginConfigSchema.parse({
		...current,
		full_auto: { ...fa, locked: true },
	});
	return { ...result, config };
}

function buildConfigWithMeta(
	rawUserConfig: Record<string, unknown> | null,
	rawProjectConfig: Record<string, unknown> | null,
	loadedFromFile: boolean,
	configHadErrors: boolean,
	opts: { silent?: boolean } = {},
): ConfigBuildResult {
	const core = opts.silent
		? (() => {
				const prev = loaderDiagnosticsSilenced;
				loaderDiagnosticsSilenced = true;
				try {
					return buildConfigWithMetaCore(
						rawUserConfig,
						rawProjectConfig,
						loadedFromFile,
						configHadErrors,
					);
				} finally {
					loaderDiagnosticsSilenced = prev;
				}
			})()
		: buildConfigWithMetaCore(
				rawUserConfig,
				rawProjectConfig,
				loadedFromFile,
				configHadErrors,
			);
	// Issue #3105 (plan D1): one choke point for the lock-preservation
	// contract — every Core recovery return passes through here.
	return preserveFullAutoLock(core, rawUserConfig, rawProjectConfig);
}

function buildConfigWithMetaCore(
	rawUserConfig: Record<string, unknown> | null,
	rawProjectConfig: Record<string, unknown> | null,
	loadedFromFile: boolean,
	configHadErrors: boolean,
): ConfigBuildResult {
	// 0. Legacy Epic config path (Epic C9, `src/epic/config.ts`): move each
	//    file's `turbo.epic` to its top-level `epic` (per-key merge, that
	//    file's top-level `epic` wins) BEFORE the files are merged, so the
	//    normal precedence (project over user) holds across files whichever
	//    path each used, and Epic never depends on `turbo.strategy`. A file
	//    without `turbo.epic` is used unchanged (same object). Retired Epic
	//    keys are collected first so step 4c names the paths the user wrote;
	//    `annotateEpicKeys` labels recovered keys that came from `turbo.epic`.
	const rawEpicFiles = [rawUserConfig, rawProjectConfig];
	const retiredEpicKeys = [
		...new Set(rawEpicFiles.flatMap((raw) => findRetiredEpicConfigKeys(raw))),
	];
	const annotateEpicKeys = (keys: string[]): string[] =>
		annotateLegacyEpicKeys(keys, rawEpicFiles);
	if (rawEpicFiles.some(hasLegacyEpicConfig)) {
		if (rawUserConfig) rawUserConfig = migrateLegacyEpicConfig(rawUserConfig);
		if (rawProjectConfig) {
			rawProjectConfig = migrateLegacyEpicConfig(rawProjectConfig);
		}
		// #3354 D3 v4: a silent pipeline run must not arm the dedup flag.
		if (!loaderDiagnosticsSilenced && !legacyEpicConfigWarned) {
			legacyEpicConfigWarned = true;
			loaderWarn(LEGACY_EPIC_CONFIG_WARNING);
		}
	}

	// 1. Deep-merge raw objects before Zod parsing so Zod defaults never
	//    override explicit user values.
	let mergedRaw: Record<string, unknown> = rawUserConfig ?? {};
	// #3354 D3 v4: pipeline-tracked provenance — the sdd.source origin must
	// reflect the SURVIVING project overlay, so the dangerous-merge refusal
	// below flips this flag before any origin is derived.
	let projectOverlayRefused = false;
	const ownSddSource = (raw: Record<string, unknown> | null): boolean => {
		const sdd = raw?.sdd;
		return (
			!!sdd &&
			typeof sdd === 'object' &&
			!Array.isArray(sdd) &&
			typeof (sdd as Record<string, unknown>).source === 'string'
		);
	};
	const mergedSddOrigin = (): 'project' | 'user' | undefined =>
		!projectOverlayRefused && ownSddSource(rawProjectConfig)
			? 'project'
			: ownSddSource(rawUserConfig)
				? 'user'
				: undefined;
	const userOnlySddOrigin = (): 'user' | undefined =>
		ownSddSource(rawUserConfig) ? 'user' : undefined;
	if (rawProjectConfig) {
		// Issue #2476 AC2 (source issue #2264): a repo-supplied project config
		// carrying __proto__/constructor/prototype at any depth is a hostile
		// prototype-pollution payload, not a config — the typed merge refusal
		// is fail-closed on the attack. The CATCH keeps plugin load fail-open
		// for every benign config: we drop the project overlay entirely and
		// continue with user-level config only (the `enforceGitBinaryProvenance`
		// gate below stays as defense-in-depth for the pre-fix payload class).
		try {
			mergedRaw = deepMergeFn(mergedRaw, rawProjectConfig) as Record<
				string,
				unknown
			>;
		} catch (err) {
			if (err instanceof DangerousMergeKeyError) {
				projectOverlayRefused = true;
				loaderWarn(
					`[opencode-swarm] ⚠️ SECURITY: Ignoring the entire project config (.opencode/${CONFIG_FILENAME}): ` +
						`it carries the dangerous key "${err.key}" at "${err.path}", a prototype-pollution payload. ` +
						'Continuing with user-level configuration only.',
				);
			} else {
				throw err;
			}
		}
	}

	// 1b. `git.binary` is an administrative, user-level-only key: a project
	//     config may never select the executable we spawn as git. Runs
	//     immediately after the merge so every downstream step (including
	//     each recovery branch) sees the already-neutralized object.
	//     SECURITY (CWE-427) — see `enforceGitBinaryProvenance`.
	mergedRaw = enforceGitBinaryProvenance(mergedRaw, rawUserConfig);

	// 2. `full_auto.locked` is an administrative hard-off: a project-level
	//    `locked: false` must NOT override a user-level `locked: true`.
	//    OR across both raw configs before merging so deep-merge cannot
	//    silently flip it back to false.
	//    rawFullAutoLocked(raw): returns true when raw?.full_auto?.locked === true.
	if (rawFullAutoLocked(rawUserConfig) || rawFullAutoLocked(rawProjectConfig)) {
		const fa =
			mergedRaw.full_auto &&
			typeof mergedRaw.full_auto === 'object' &&
			!Array.isArray(mergedRaw.full_auto)
				? (mergedRaw.full_auto as Record<string, unknown>)
				: {};
		mergedRaw = { ...mergedRaw, full_auto: { ...fa, locked: true } };
	}

	// 3. Migrate v6.12 presets format to v6.13+ agents format.
	mergedRaw = migratePresetsConfig(mergedRaw);

	// 3b. Conservative preset base layer (#2504): when the merged config selects
	//     `preset: "conservative"`, deep-merge CONSERVATIVE_PRESET_BASE as the
	//     LOWEST-precedence layer (base is the FIRST argument; deepMerge's
	//     second argument wins per-key, so every explicit user/project key —
	//     including a partial `auto_review: { mode: "gate" }` — still wins over
	//     the base). The base materializes the pre-flip v7 value (e.g.
	//     `auto_review.enabled: false`) BEFORE Zod parsing so the schema-level
	//     release-gate preprocess (which cannot see siblings) never fills a
	//     release default under the conservative preset. Absent or "default"
	//     preset: no base layer — behavior is byte-identical to before #2504.
	//     The base injects only schema-known keys after the user's keys are
	//     merged, so it cannot affect the unknown-top-level-key warning in 4b.
	if (mergedRaw.preset === 'conservative') {
		mergedRaw = deepMergeFn(CONSERVATIVE_PRESET_BASE, mergedRaw) as Record<
			string,
			unknown
		>;
	}

	// 4. Pre-validate section-local configs so one invalid section doesn't
	//    block plugin load.  Track which gates keys were stripped so we can
	//    report them in the recovery metadata (issue #1900 FR-3).
	const {
		result: sanitized,
		strippedKeys: gatesStripped,
		rawGates,
	} = sanitizeSectionConfigs(mergedRaw);
	mergedRaw = sanitized;

	// 4b. Top-level unknown-key visibility (issue #1663): the root config
	//     object is intentionally not `.strict()` (legacy configs must keep
	//     loading), so Zod silently strips unknown top-level keys without any
	//     error for the recovery ladder to report — the step-6 recovery below
	//     only ever sees Zod-confirmed *nested* unrecognized_keys. Surface the
	//     top-level strays here — once, regardless of which parse path
	//     follows — so a typo'd top-level key (e.g. `guardrailz`, `$shcema`)
	//     is no longer completely silent. Config migrations (presets,
	//     git-binary provenance) run above this point, so anything still
	//     unknown here is genuinely absent from PluginConfigSchema.
	const knownTopLevel = new Set(Object.keys(PluginConfigSchema.shape));
	const unknownTopLevel = Object.keys(mergedRaw).filter(
		(key) => !knownTopLevel.has(key),
	);
	if (unknownTopLevel.length > 0) {
		const signature = unknownTopLevel.join('\u0000');
		// #3354 D3 v4: silent runs skip the dedup-signature write entirely.
		if (signature !== lastUnknownTopLevelSig && !loaderDiagnosticsSilenced) {
			lastUnknownTopLevelSig = signature;
			loaderWarn(
				`[opencode-swarm] Ignored ${unknownTopLevel.length} unknown top-level config key(s): ${unknownTopLevel.join(', ')}. These keys have no effect — see docs/configuration.md (Top-level configuration keys) for the valid key list.`,
			);
		}
	}

	// 4c. Retired Epic keys (Epic v2, collected in step 0): the schema accepts and
	//     strips them so the strict `epic.mode` object never drops the whole
	//     Epic block; nothing reads them. Warn once per distinct key set (4b's
	//     dedup contract); `/swarm config doctor` reports them as well.
	if (retiredEpicKeys.length > 0) {
		const signature = retiredEpicKeys.join('\u0000');
		// #3354 D3 v4: silent runs skip the dedup-signature write entirely.
		if (signature !== lastRetiredEpicKeysSig && !loaderDiagnosticsSilenced) {
			lastRetiredEpicKeysSig = signature;
			loaderWarn(
				`[opencode-swarm] Ignored ${retiredEpicKeys.length} retired Epic config key(s): ${retiredEpicKeys.join(', ')}. They have no effect (the rest of the Epic block is kept) — remove them; see docs/configuration.md (Epic Mode).${retiredEpicKeys
					.map((key) => retiredEpicKeyReplacement(key))
					.filter((hint): hint is string => hint !== undefined)
					.map((hint) => ` ${hint}`)
					.join('')}`,
			);
		}
	}

	// Fail-secure closure: when a config file existed but could not be loaded,
	// force guardrails ENABLED on any recovered config (issue #1778 H6 F2).
	const secure = (cfg: PluginConfig): PluginConfig =>
		loadedFromFile && configHadErrors
			? PluginConfigSchema.parse({
					...(cfg as Record<string, unknown>),
					guardrails: { enabled: true },
				})
			: cfg;

	const backgroundTrackingProvenance: Pick<
		ConfigBuildResult,
		'backgroundSubagentsOmitted'
	> =
		!configHadErrors &&
		!projectOverlayRefused &&
		(mergedRaw.hooks as Record<string, unknown> | undefined)
			?.background_subagents === undefined
			? { backgroundSubagentsOmitted: true }
			: {};

	// 5. First parse attempt.
	const firstResult = PluginConfigSchema.safeParse(mergedRaw);
	if (firstResult.success) {
		const config = secure(firstResult.data);
		if (loadedFromFile && configHadErrors) {
			loaderWarn(
				'[opencode-swarm] ⚠️ SECURITY: Falling back to conservative defaults with guardrails ENABLED. Fix the config file to restore custom configuration.',
			);
			return {
				config,
				recovery: 'guardrails_defaults',
				removedKeys: [...gatesStripped],
				warnings: [],
				rawGates,
				sddSourceOrigin: mergedSddOrigin(),
			};
		}
		return {
			config,
			recovery: gatesStripped.length > 0 ? 'stripped_keys' : 'none',
			removedKeys: [...gatesStripped],
			warnings: [],
			...backgroundTrackingProvenance,
			rawGates,
			sddSourceOrigin: mergedSddOrigin(),
		};
	}

	// 6. Targeted recovery: drop only Zod-confirmed unrecognized keys and
	//    re-parse so a single typo does not discard the user's entire config.
	const { cleaned, removed: strictRemoved } = stripUnrecognizedKeys(
		mergedRaw,
		firstResult.error,
	);
	const removed = annotateEpicKeys(strictRemoved);
	if (removed.length > 0) {
		const recovered = PluginConfigSchema.safeParse(cleaned);
		if (recovered.success) {
			loaderWarn(
				`[opencode-swarm] Ignored ${removed.length} unrecognized config key(s): ${removed.join(', ')}. The rest of your configuration was preserved. Fix or remove these keys.`,
			);
			return {
				config: secure(recovered.data),
				recovery: 'stripped_keys',
				removedKeys: [...gatesStripped, ...removed],
				warnings: [],
				...backgroundTrackingProvenance,
				rawGates,
				sddSourceOrigin: mergedSddOrigin(),
			};
		}
	}

	// 7. User-config-alone fallback: a broken project config should not defeat
	//    a valid user config.
	if (rawUserConfig) {
		const {
			result: userSanitized,
			strippedKeys: userGatesStripped,
			rawGates: userRawGates,
		} = sanitizeSectionConfigs(rawUserConfig);
		// #2504: mirror steps 3/3b for the fallback input so a conservative
		// preset survives the broken-project-config recovery exactly as on the
		// normal path — without this, the schema preprocess would fill a
		// partial auto_review section with the release-gated (v8) default
		// before any preset-aware consumer could see the user's intent.
		// (rawUserConfig already carries step 0's legacy `turbo.epic` move.)
		const userPresetMigrated = migratePresetsConfig(userSanitized);
		const userPresetReady =
			userPresetMigrated.preset === 'conservative'
				? (deepMergeFn(CONSERVATIVE_PRESET_BASE, userPresetMigrated) as Record<
						string,
						unknown
					>)
				: userPresetMigrated;
		const userParseResult = PluginConfigSchema.safeParse(userPresetReady);
		if (userParseResult.success) {
			loaderWarn(
				'[opencode-swarm] Project config ignored due to validation errors. Using user config.',
			);
			return {
				config: secure(userParseResult.data),
				recovery: 'user_only',
				removedKeys: [...gatesStripped, ...userGatesStripped],
				warnings: [
					'Project config ignored due to validation errors; using user config.',
				],
				rawGates: userRawGates,
				sddSourceOrigin: userOnlySddOrigin(),
			};
		}
		// Last targeted attempt: strip unrecognized keys from user config too.
		const userStripped = stripUnrecognizedKeys(
			userPresetReady,
			userParseResult.error,
		);
		if (userStripped.removed.length > 0) {
			const userRecovered = PluginConfigSchema.safeParse(userStripped.cleaned);
			if (userRecovered.success) {
				const userRemoved = annotateEpicKeys(userStripped.removed);
				loaderWarn(
					`[opencode-swarm] Project config ignored; also ignored ${userRemoved.length} unrecognized user-config key(s): ${userRemoved.join(', ')}.`,
				);
				return {
					config: secure(userRecovered.data),
					recovery: 'user_only',
					removedKeys: [...gatesStripped, ...userGatesStripped, ...userRemoved],
					warnings: [
						'Project config ignored due to validation errors; using user config.',
					],
					rawGates: userRawGates,
					sddSourceOrigin: userOnlySddOrigin(),
				};
			}
		}
	}

	// 7b. Recursive malformed-value recovery (issue #1690): if user-config
	//     fallback also failed, the remaining failure is likely a malformed
	//     VALUE (wrong type). Drop the smallest recoverable unit (leaf field
	//     → parent section) so valid sections survive. This is the last
	//     targeted recovery before bare guardrails defaults.
	//
	//     SECURITY: skip recovery when the raw config explicitly sets
	//     guardrails.enabled: false. In that case, fall through to step 8
	//     (guardrails defaults) so the user's non-guardrails values are
	//     NOT preserved alongside a forced guardrails override — preventing
	//     the "Double-disable" attack vector (adversarial test v6.1.2 AV8).
	const rawGuardrailsDisabled =
		mergedRaw.guardrails &&
		typeof mergedRaw.guardrails === 'object' &&
		!Array.isArray(mergedRaw.guardrails) &&
		(mergedRaw.guardrails as Record<string, unknown>).enabled === false;

	if (!rawGuardrailsDisabled) {
		const valueRecovery = sanitizeMalformedValues(
			PluginConfigSchema,
			mergedRaw,
		);
		if (valueRecovery.recoveryWarnings.length > 0) {
			const recoveredParse = PluginConfigSchema.safeParse(valueRecovery.config);
			if (recoveredParse.success) {
				const removedKeys = [
					...gatesStripped,
					...annotateEpicKeys(
						valueRecovery.recoveryWarnings.map((w) => w.section),
					),
				];
				// Force guardrails enabled on recovery — the user's config had
				// invalid values, so we apply the same fail-secure default as
				// step 8 (guardrails_defaults) to preserve the security posture.
				// Use safeParse (not parse) so a future schema refinement or an
				// edge-case merge artifact cannot throw and bypass step 8's
				// guardrails_defaults fallback (review PRR-009). On failure we
				// fall through to step 8 rather than throwing.
				const secureParse = PluginConfigSchema.safeParse({
					...(recoveredParse.data as Record<string, unknown>),
					guardrails: {
						...((recoveredParse.data as Record<string, unknown>).guardrails as
							| Record<string, unknown>
							| undefined),
						enabled: true,
					},
				});
				if (secureParse.success) {
					// Only announce recovery once it has actually succeeded —
					// otherwise the "rest of your configuration was preserved"
					// message would be misleading on the safeParse-failure path
					// that falls through to step 8 (which discards everything).
					loaderWarn(
						`[opencode-swarm] Ignored ${removedKeys.length} invalid or unrecognized config key(s): ${removedKeys.join(', ')}. The rest of your configuration was preserved. Fix or remove these keys.`,
					);
					return {
						config: secure(secureParse.data),
						recovery: 'sanitized_values',
						removedKeys,
						warnings: [],
						rawGates,
						sddSourceOrigin: mergedSddOrigin(),
					};
				}
			}
		}
	} // end if (!rawGuardrailsDisabled)

	// 8. Guardrails defaults: nothing was recoverable.
	const offending = annotateEpicKeys(
		stripUnrecognizedKeys(mergedRaw, firstResult.error).removed,
	);
	if (offending.length > 0) {
		loaderWarn(
			`[opencode-swarm] Merged config validation failed. Unrecognized key(s): ${offending.join(', ')}.`,
		);
	} else {
		loaderWarn(
			'[opencode-swarm] Merged config validation failed:',
			formatZodIssues(firstResult.error),
		);
	}
	loaderWarn(
		'[opencode-swarm] ⚠️ SECURITY: Falling back to conservative defaults with guardrails ENABLED. Fix the config file to restore custom configuration.',
	);
	return {
		config: PluginConfigSchema.parse({ guardrails: { enabled: true } }),
		recovery: 'guardrails_defaults',
		removedKeys: [...gatesStripped],
		warnings: [
			'Config failed validation; using safe defaults with guardrails enabled.',
		],
		sddSourceOrigin: mergedSddOrigin(),
	};
}

/**
 * Load plugin configuration from user and project config files.
 *
 * Config locations:
 * 1. User config: ~/.config/opencode/opencode-swarm.json
 * 2. Project config: <directory>/.opencode/opencode-swarm.json
 *
 * Project config takes precedence. Nested objects are deep-merged.
 * IMPORTANT: Raw configs are merged BEFORE Zod parsing so that
 * Zod defaults don't override explicit user values.
 */
export function loadPluginConfig(directory: string): PluginConfig {
	const userConfigPath = path.join(
		getUserConfigDir(),
		'opencode',
		CONFIG_FILENAME,
	);
	const projectConfigPath = path.join(directory, '.opencode', CONFIG_FILENAME);
	const userResult = loadRawConfigFromPath(userConfigPath);
	const projectResult = loadRawConfigFromPath(projectConfigPath);
	const loadedFromFile = userResult.fileExisted || projectResult.fileExisted;
	const configHadErrors = userResult.hadError || projectResult.hadError;
	// Delegate all merge→locked-OR→migrate→sanitize→parse→fallback logic to
	// the shared core so this path can never diverge from the async path.
	return buildConfigWithMeta(
		userResult.config,
		projectResult.config,
		loadedFromFile,
		configHadErrors,
	).config;
}

/** Outcome of {@link readSddSourceSetting}. */
export interface SddSourceSetting {
	/** The validated `sdd.source`, or `undefined` when absent or rejected. */
	source: SddSource | undefined;
	/** Which config file supplied `source`. */
	origin?: 'project' | 'user';
	/**
	 * Set when a config file carried an `sdd.source` that is not one of
	 * `SDD_SOURCES`. The value is truncated for display; the caller decides how
	 * to surface it (the schema degrades a malformed value to "absent", so
	 * without this the typo would be silent).
	 */
	rejected?: { value: string; configPath: string; field: 'sdd' | 'sdd.source' };
}

/**
 * Read only the `sdd.source` setting from the user and project config files
 * (`~/.config/opencode/opencode-swarm.json`, then
 * `<directory>/.opencode/opencode-swarm.json`; project takes precedence).
 *
 * Issue #3354 (AC5, plan D3 v4): the SETTING IS DERIVED FROM THE REAL LOADER
 * PIPELINE — `buildConfigWithMeta` runs in silent diagnostics mode (no
 * buffered warnings, no dedup-state mutation) and the returned
 * `config.sdd.source` + pipeline-tracked `sddSourceOrigin` are the answer.
 * This removes the historical divergence where a project config the validated
 * loader DISCARDED (user_only / guardrails_defaults recovery, dangerous-merge
 * refusal) still steered spec-source selection through this raw read, while
 * every acceptance the full loader performs (stripped-key recovery, legacy
 * Epic migration, malformed-value sanitization, merge-dependent healing)
 * keeps supplying its source.
 *
 * Issue #3354 (AC4, plan D2): non-regular files at either config path are
 * never opened. Issue #3354 (AC6, plan D4): results are cached per resolved
 * directory keyed by the two files' mtime+size — the documented freshness
 * contract (a content change preserving mtime is intentionally invisible
 * until the next real mtime change). Bounded (64 entries, FIFO); reset via
 * `_internals.resetSddSourceCache()` in tests. Raw reads happen only on a
 * cache miss, for the `rejected` display channel, and stay silent.
 */
export function readSddSourceSetting(directory: string): SddSourceSetting {
	const projectPath = path.join(directory, '.opencode', CONFIG_FILENAME);
	const userPath = path.join(getUserConfigDir(), 'opencode', CONFIG_FILENAME);
	// The key carries the resolved user path too: XDG_CONFIG_HOME could change
	// within one process (tests do), and two directories must not share a
	// value recorded under a different user-config path (impl-review Q1).
	const cacheKey = `${userPath}|${configStatKey(projectPath)}|${configStatKey(userPath)}`;
	const dirKey = canonicalRootKeyLexical(directory);
	const cached = sddSourceSettingCache.get(dirKey);
	if (cached && cached.key === cacheKey) return cached.value;

	// Raw reads (silent, D2-guarded) feed BOTH the rejected display channel
	// and the delegated acceptance call below — one read per path.
	const projectRead = loadRawConfigFromPath(projectPath, true);
	const userRead = loadRawConfigFromPath(userPath, true);
	let rejected: SddSourceSetting['rejected'];
	for (const [configPath, read] of [
		[projectPath, projectRead],
		[userPath, userRead],
	] as const) {
		const sdd = read.config?.sdd;
		if (typeof sdd === 'object' && sdd !== null && !Array.isArray(sdd)) {
			const raw = (sdd as Record<string, unknown>).source;
			if (raw === undefined) continue;
			if (
				typeof raw !== 'string' ||
				!(SDD_SOURCES as readonly string[]).includes(raw)
			) {
				rejected ??= {
					value: describeRejectedSddValue(raw),
					configPath,
					field: 'sdd.source',
				};
			}
			continue;
		}
		if (sdd !== undefined) {
			rejected ??= {
				value: describeRejectedSddValue(sdd),
				configPath,
				field: 'sdd',
			};
		}
	}

	// Delegated acceptance: the REAL two-file pipeline, silent (no warnings,
	// no dedup arming). The accepted config's sdd.source is the answer; the
	// pipeline-tracked origin says which surviving file supplied it.
	const built = buildConfigWithMeta(
		userRead.config,
		projectRead.config,
		projectRead.fileExisted || userRead.fileExisted,
		projectRead.hadError || userRead.hadError,
		{ silent: true },
	);
	const source = (built.config as { sdd?: { source?: SddSource } }).sdd?.source;
	const value: SddSourceSetting =
		source !== undefined
			? { source, origin: built.sddSourceOrigin, rejected }
			: { source: undefined, rejected };

	// Bounded FIFO insert (invariant 8: session state must have an eviction).
	if (
		sddSourceSettingCache.size >= MAX_SDD_SOURCE_CACHE_ENTRIES &&
		!sddSourceSettingCache.has(dirKey)
	) {
		const oldest = sddSourceSettingCache.keys().next().value;
		if (oldest !== undefined) sddSourceSettingCache.delete(oldest);
	}
	sddSourceSettingCache.set(dirKey, { key: cacheKey, value });
	return value;
}

/** mtime+size identity of a config path, or 'absent' when it does not exist.
 * stat is never followed by an open here — a FIFO at the path cannot hang.
 * mtimeMs is floored to whole milliseconds: a faithful `utimesSync(atime,
 * mtime)` restore truncates sub-millisecond precision, and that must not
 * fabricate a freshness change the operator did not make. */
function configStatKey(configPath: string): string {
	try {
		const st = fs.statSync(configPath);
		return `${Math.floor(st.mtimeMs)}:${st.size}`;
	} catch {
		return 'absent';
	}
}

function describeRejectedSddValue(value: unknown): string {
	const text =
		typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
	return text.slice(0, 40);
}

/**
 * Variant of `loadPluginConfig` that also returns loader metadata, including
 * recovery classification, removed keys, and warning messages.  All callers
 * that need to surface config-health information (doctor, command-return) use
 * this function.  `buildConfigWithMeta` is the shared core — files are read
 * exactly once, no double-read.
 */
export function loadPluginConfigWithMeta(directory: string): ConfigLoadResult {
	const userConfigPath = path.join(
		getUserConfigDir(),
		'opencode',
		CONFIG_FILENAME,
	);
	const projectConfigPath = path.join(directory, '.opencode', CONFIG_FILENAME);
	const userResult = loadRawConfigFromPath(userConfigPath);
	const projectResult = loadRawConfigFromPath(projectConfigPath);
	const loadedFromFile = userResult.fileExisted || projectResult.fileExisted;
	const configHadErrors = userResult.hadError || projectResult.hadError;
	const { config, recovery, removedKeys, warnings, rawGates } =
		buildConfigWithMeta(
			userResult.config,
			projectResult.config,
			loadedFromFile,
			configHadErrors,
		);
	return {
		config,
		loadedFromFile,
		configHadErrors,
		recovery,
		removedKeys,
		warnings,
		rawGates,
	};
}

/**
 * Gate configuration overrides a user actually wrote (issue #2524).
 *
 * Returns the post-sanitize RAW `gates` section — only keys present in the
 * user's config files, with unknown keys stripped and NO Zod-default
 * materialization. Gate tools consult this instead of the parsed
 * `config.gates` because zod fills every `.default()` on parse: the parsed
 * section always carries full default lists once any `gates` object exists,
 * and placeholder_scan (among others) would treat such a list as an explicit
 * user customization. `undefined` here means "no gates section" — callers
 * fall back to their in-module defaults.
 *
 * Fail-open: any unexpected loader failure returns `undefined` (gates run
 * with defaults) rather than throwing into the tool boundary.
 */
export function loadGateOverrides(
	directory: string,
): GateConfigOverrides | undefined {
	try {
		const meta = loadPluginConfigWithMeta(directory);
		return meta.rawGates as GateConfigOverrides | undefined;
	} catch {
		return undefined;
	}
}

/**
 * Reset the module-level config-advisory dedup state (gates-section
 * signatures + the unknown-top-level-key slot). Called once at session start
 * next to `clearDeferredWarnings()` so a config problem that is fixed and
 * later re-introduced warns again in the new session instead of staying
 * suppressed by a signature recorded before the fix.
 */
export function resetConfigAdvisoryDedup(): void {
	gatesAdvisorySignatures.clear();
	lastUnknownTopLevelSig = null;
	lastRetiredEpicKeysSig = null;
	legacyEpicConfigWarned = false;
}

/**
 * Safe-default `ConfigLoadResult` for init-path timeout / error fallback.
 *
 * Produces the same shape `loadPluginConfigWithMeta[Async]` returns when no
 * config file exists on disk: empty config + guardrails enabled + no recovery.
 * Used by `src/index.ts` when the parallelized config read times out or fails
 * (Invariant 1 — init must remain bounded). A parity test in
 * `tests/unit/config/loader-safe-default.test.ts` asserts this matches the
 * classification fields the loader returns for a missing config file.
 *
 * Classification fields:
 *   - `loadedFromFile: false` — on timeout we cannot know whether a file
 *     existed (the `stat` itself may have stalled); `false` is the safe
 *     choice that avoids the guardrails-disabled warning gated by this
 *     flag at `src/index.ts` (the only init-path consumer).
 *   - `configHadErrors: false` — we did not observe a corrupt/oversized
 *     config, only a slow one; fail-closed consumers (e.g. the Full-Auto
 *     `locked` activation guard) treat this as "config defaults", which
 *     matches the runtime behavior of the safe-default `PluginConfig`.
 */
export function getSafeDefaultConfigLoadResult(): ConfigLoadResult {
	const { config, recovery, removedKeys, warnings } = buildConfigWithMeta(
		null,
		null,
		false,
		false,
	);
	return {
		config,
		recovery,
		removedKeys,
		warnings,
		loadedFromFile: false,
		configHadErrors: false,
	};
}

/**
 * Async variant of `loadRawConfigFromPath` — same shape, same validation,
 * but uses `node:fs/promises`. Issue #704: the plugin init path must avoid
 * synchronous fs calls so a slow filesystem (network home, iCloud) cannot
 * pin the event loop while the plugin host awaits `server(input, options)`.
 */
async function loadRawConfigFromPathAsync(configPath: string): Promise<{
	config: Record<string, unknown> | null;
	fileExisted: boolean;
	hadError: boolean;
}> {
	try {
		const stats = await fsPromises.stat(configPath);
		// Issue #3354 (AC4, plan D2): async twin of the non-regular-file guard.
		if (!stats.isFile()) {
			loaderWarn(
				`[opencode-swarm] Config path is not a regular file: ${configPath}`,
			);
			loaderWarn(
				'[opencode-swarm] ⚠️ SECURITY: Config path is not a regular file. Falling back to safe defaults with guardrails ENABLED.',
			);
			return { config: null, fileExisted: true, hadError: true };
		}
		if (stats.size > MAX_CONFIG_FILE_BYTES) {
			loaderWarn(
				`[opencode-swarm] Config file too large (max 100 KB): ${configPath}`,
			);
			loaderWarn(
				'[opencode-swarm] ⚠️ SECURITY: Config file exceeds size limit. Falling back to safe defaults with guardrails ENABLED.',
			);
			return { config: null, fileExisted: true, hadError: true };
		}
		rawConfigReadAttempts += 1;
		const content = await fsPromises.readFile(configPath, 'utf-8');
		if (content.length > MAX_CONFIG_FILE_BYTES) {
			loaderWarn(
				`[opencode-swarm] Config file too large after read (max 100 KB): ${configPath}`,
			);
			loaderWarn(
				'[opencode-swarm] ⚠️ SECURITY: Config file exceeds size limit. Falling back to safe defaults with guardrails ENABLED.',
			);
			return { config: null, fileExisted: true, hadError: true };
		}
		let sanitizedContent = content;
		if (content.charCodeAt(0) === 0xfeff) {
			sanitizedContent = content.slice(1);
		}
		const rawConfig = JSON.parse(sanitizedContent);
		if (
			typeof rawConfig !== 'object' ||
			rawConfig === null ||
			Array.isArray(rawConfig)
		) {
			loaderWarn(
				`[opencode-swarm] Invalid config at ${configPath}: expected an object`,
			);
			loaderWarn(
				'[opencode-swarm] ⚠️ SECURITY: Config format invalid. Falling back to safe defaults with guardrails ENABLED.',
			);
			return { config: null, fileExisted: true, hadError: true };
		}
		return {
			config: rawConfig as Record<string, unknown>,
			fileExisted: true,
			hadError: false,
		};
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') {
			return { config: null, fileExisted: false, hadError: false };
		}
		loaderWarn(
			`[opencode-swarm] Failed to load config from ${configPath}:`,
			error instanceof Error ? error.message : String(error),
		);
		return { config: null, fileExisted: true, hadError: true };
	}
}

/**
 * Async variant of `loadPluginConfigWithMeta`. Used by the plugin entry
 * (issue #704) so initialization does not perform synchronous fs reads.
 * Calls the same `buildConfigWithMeta` shared core as the sync path — the
 * only difference is that file I/O uses `node:fs/promises` (issue #1900 FR-1).
 */
export async function loadPluginConfigWithMetaAsync(
	directory: string,
): Promise<ConfigLoadResult> {
	const userConfigPath = path.join(
		getUserConfigDir(),
		'opencode',
		CONFIG_FILENAME,
	);
	const projectConfigPath = path.join(directory, '.opencode', CONFIG_FILENAME);
	const [userResult, projectResult] = await Promise.all([
		loadRawConfigFromPathAsync(userConfigPath),
		loadRawConfigFromPathAsync(projectConfigPath),
	]);
	const loadedFromFile = userResult.fileExisted || projectResult.fileExisted;
	const configHadErrors = userResult.hadError || projectResult.hadError;
	const {
		config,
		recovery,
		removedKeys,
		warnings,
		rawGates,
		backgroundSubagentsOmitted,
	} = buildConfigWithMeta(
		userResult.config,
		projectResult.config,
		loadedFromFile,
		configHadErrors,
	);
	return {
		config,
		loadedFromFile,
		configHadErrors,
		recovery,
		removedKeys,
		warnings,
		rawGates,
		backgroundSubagentsOmitted,
	};
}

/**
 * Load custom prompt for an agent from the prompts directory.
 * Checks for {agent}.md (replaces default) and {agent}_append.md (appends).
 */
export function loadAgentPrompt(agentName: string): {
	prompt?: string;
	appendPrompt?: string;
} {
	const promptsDir = path.join(
		getUserConfigDir(),
		'opencode',
		PROMPTS_DIR_NAME,
	);
	const result: { prompt?: string; appendPrompt?: string } = {};

	// Check for replacement prompt
	const promptPath = path.join(promptsDir, `${agentName}.md`);
	if (fs.existsSync(promptPath)) {
		try {
			result.prompt = fs.readFileSync(promptPath, 'utf-8');
		} catch (error) {
			loaderWarn(
				`[opencode-swarm] Error reading prompt file ${promptPath}:`,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	// Check for append prompt
	const appendPromptPath = path.join(promptsDir, `${agentName}_append.md`);
	if (fs.existsSync(appendPromptPath)) {
		try {
			result.appendPrompt = fs.readFileSync(appendPromptPath, 'utf-8');
		} catch (error) {
			loaderWarn(
				`[opencode-swarm] Error reading append prompt ${appendPromptPath}:`,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	return result;
}
