/**
 * Tool Before Handler Factory
 *
 * Extracted from guardrails/index.ts (task 1.4 / FR-005).
 * Creates the toolBefore handler used by createGuardrailsHooks.
 * The factory receives shared configuration and closures from the
 * guardrails hooks factory, so the handler can enforce destructive
 * command blocking, file authority, scope, self-coding gates, write
 * target checks, and circuit breaker limits.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { recordPrReviewBudgetExhaustion } from '../../background/pending-delegations.js';
import { HUMAN_ONLY_SWARM_COMMANDS } from '../../commands/tool-policy.js';
import {
	OPENCODE_NATIVE_AGENTS,
	ORCHESTRATOR_NAME,
} from '../../config/constants';
import {
	type AuthorityConfig,
	type GuardrailsConfig,
	resolveGuardrailsConfig,
	stripKnownSwarmPrefix,
} from '../../config/schema';
import { recordFullAutoSevereEvidenceEvent } from '../../full-auto/severe-result.js';
import { setMacOSSandboxPolicy } from '../../sandbox/executor';
import { resolveScopePaths } from '../../sandbox/scope-resolver';
import {
	clearSandboxWrapOutcome,
	recordSandboxWrapOutcome,
} from '../../sandbox/skip-state';
import {
	isPathIdentityWithin,
	pathIdentitiesEqual,
	sanitizeDiagnosticText,
} from '../../scope/path-identity';
import type { ScopeLeaseCandidateInput } from '../../scope/scope-lease-renewal';
import {
	resolveAuthorizedScopeBindingDetailed,
	resolveAuthorizedScopeBindingForSessionDetailed,
} from '../../scope/scope-persistence';
import { formatScopeResolutionDiagnostic } from '../../scope/scope-resolution-diagnostic';
import {
	classifyCommand,
	getSharedClassifierGuardrailBlock,
} from '../../security/command-classifier.js';
import { isPolicyProtectedPath } from '../../security/protected-path-policy.js';
import {
	beginInvocation,
	ensureAgentSession,
	getActiveWindow,
	getModifiedFilesForTask,
	type InvocationWindow,
	isSwarmOwnedSession,
	recordModifiedFileForTask,
	recordReviewerScopeGenerationFile,
	resetModifiedFilesForTask,
	resolveSessionWorkspaceDirectory,
	swarmState,
} from '../../state';
import { telemetry } from '../../telemetry.js';
import { criticalWarn, warn } from '../../utils';
import { normalizePatchIndentation } from '../../utils/patch-dedent';
import { isPathUnderSwarmWorktreeBase } from '../../worktree/core.js';
import { detectLoop } from '../loop-detector';
import { isTaskToolId, normalizeToolName } from '../normalize-tool-name';
import {
	CMD_WRAPPER_DECLARATION,
	declaresWindowsWrapperLoose,
	getObservedHostShell,
	hostShellGrammarFamily,
	hostShellIsCmd,
} from '../shell-executor-context';
import {
	classifyWriteParseFailure,
	DETECTOR_UNWRAP_PARANOID_BOUND,
	describeWriteParseFailure,
	detectInteractiveSession,
	detectPosixWrites,
	detectWindowsWrites,
	isPowerShellReadOnlyPipeline,
	isPowerShellShaped,
	mergeWriteAnalyses,
	neutralizeQuotedHeredocBodies,
	resolveWriteTargets,
	setDetectionOptionsOverride,
	type WriteAnalysis,
} from '../shell-write-detect';
import {
	PATCH_PAYLOAD_KEYS,
	resolveWriteTargets as resolveFileWriteTargets,
} from '../write-target-resolver';
import { appendGuardrailDecision, redactPath } from './audit-log';
import { dcCmdWriteAnalysisCommand } from './cmd-delete-grammar';
import {
	DC_SH_C_WITHDRAW_LAYERS_LABEL,
	DC_UNWRAP_PARANOID_BOUND,
	dcAnalyzeLauncherUncertainty,
	dcCheckJunctionCreation,
	dcCheckJunctionCreationBacktickForm,
	dcCollectSegmentOccurrences,
	dcEvaluateRecursiveDeleteTargets,
	dcExtractPowerShellTargets,
	dcExtractRecursiveRmTargets,
	dcNormalizeCommand,
	dcParseWindowsRecursiveDelete,
	dcPreprocessWrappers,
	dcRelocateDestructiveTarget,
	dcSegmentVerbMatch,
	dcShellFlagClusterUncertain,
	dcUnwrapWrappersBounded,
} from './destructive-command';
import {
	enforceExecutionStallDenial,
	observeExecutionStallToolCall,
} from './execution-stall';
import type { AgentRule, AuthorityDecision } from './file-authority';
import {
	AUTHORITY_ROLE_CAPABILITIES,
	checkFileAuthorityWithRules,
	checkWriteTargetForSymlink,
	hashArgs,
	matchesAuthorityDenyPrefix,
} from './file-authority';
import { enforceSpecDriftGate } from './index';
import { enforceInternalsGuard } from './internals-guard';
import {
	assertNonTransientCircuitAllowsTool,
	forgetToolExecution,
	markToolExecutionSandboxWrapped,
	nonTransientHardStopMessage,
	recordNonTransientFailure,
	rememberToolExecution,
} from './nontransient-circuit';
import { setStoredInputArgs } from './stored-input-args';

// ---- Types ----

/**
 * Shared context passed from createGuardrailsHooks to the toolBefore factory.
 */
export interface ToolBeforeContext {
	/** Resolved working directory for the guardrails hooks */
	effectiveDirectory: string;
	/** Resolved guardrails configuration */
	cfg: GuardrailsConfig;
	/** Pre-computed per-agent authority rules */
	precomputedAuthorityRules: Record<string, AgentRule>;
	/** Global deny prefixes — apply to all agents regardless of per-agent rules */
	universalDenyPrefixes: string[];
	/** Whether shell audit logging is enabled */
	shellAuditEnabled: boolean;
	/** Agents allowed to use bash/shell interpreter (undefined = all allowed) */
	interpreterAllowedAgents: string[] | undefined;
	/** Authority config (for verifier config paths) */
	authorityConfig: AuthorityConfig | undefined;
	/** Shared consecutiveNoToolTurns Map (also used by messagesTransform) */
	consecutiveNoToolTurns: Map<string, number>;
	/**
	 * Configured swarm worktree-dir override(s), if any. Treated as additional
	 * trusted roots when exempting `git worktree remove --force` (issue #1708).
	 */
	worktreeBaseDirOverrides?: string[];
	/** Sandbox executor getter seam for tests and platform-specific overrides. */
	getSandboxExecutor: typeof import('../../sandbox/executor').getExecutor;
	/** Sandbox capability assessment seam for deterministic cross-platform tests. */
	assessSandboxEnforcement: typeof import('../../sandbox/executor').assessSandboxEnforcement;
	/** Hold exact child-write provenance until the matching after-hook succeeds. */
	rememberReviewerScopeWrite?: (input: {
		callID: string;
		parentSessionID: string;
		taskId: string;
		coderCallID: string;
		file: string;
	}) => void;
	/** Snapshot an exact authorized write for success-only lease renewal. */
	rememberScopeLeaseCandidate?: (input: ScopeLeaseCandidateInput) => void;
	/**
	 * Issue #2664: whether OPTIONAL policy enforcement is active. When false
	 * (guardrails.enabled=false), every policy denial below is skipped while
	 * all mandatory lifecycle bookkeeping (gate correlation in the wrapper,
	 * lease candidates, modified-file/reviewer-scope tracking) keeps running.
	 * Defaults to true — direct unit callers are unchanged. Structural
	 * fail-closed bounds (the 1 MiB patch-payload guard) stay active in both
	 * modes.
	 */
	enforcePolicy?: boolean;
}

// Shared helper functions extracted to helpers.ts (task 1.4 / FR-005)
import {
	hasTraversalSegments,
	isConfigFilePath,
	isInDeclaredScope,
	isOutsideSwarmDir,
	isSourceCodePath,
	isWriteTool,
	redactShellCommand,
} from './helpers';

let hasWarnedSandboxUnavailable = false;

// #3120 LEG 2: the verifier-config denial is owner policy for the verification
// system itself, so it is enforced even when the optional policy switch
// (guardrails.enabled=false / observe contexts) is off. Discriminated by the
// deny rule prefix the file-authority layer stamps on AUTHORITY_VERIFIER_CONFIG.
function isVerifierConfigDenial(
	decision: unknown,
): decision is Extract<AuthorityDecision, { allowed: false }> {
	const candidate = decision as { allowed?: unknown; rule?: unknown };
	return (
		candidate?.allowed === false &&
		typeof candidate.rule === 'string' &&
		candidate.rule.startsWith('verifier-config:')
	);
}

function normalizeSandboxMechanism(mechanism: string): string {
	return mechanism.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Mechanisms whose wrapCommand() is the plugin's own sandbox boundary and
 * consumes the envOverrides parameter. Only these are queried for declared
 * env hardening (#2236 F6b / #2259 / #2475). Host-equivalent executors
 * (#1875) own their environment themselves and must not be queried at all.
 *
 * This is an exact-match allowlist ON PURPOSE: a NEW plugin executor
 * mechanism will silently lose all declared env hardening (the
 * envOverrideBlock never reaches its child) unless it is registered here.
 * Any executor that adds a new mechanism string MUST extend this function
 * in the same change — pinned by tests/unit/hooks/guardrails-sandbox-env-wiring.test.ts.
 */
function pluginOwnsExecutorEnv(mechanism: string): boolean {
	if (mechanism.startsWith('native-runner/')) {
		return true;
	}
	switch (mechanism) {
		case 'sandbox-exec':
		case 'powershell-wrapper':
		case 'Bubblewrap':
			return true;
		default:
			return false;
	}
}

/** @internal test seam */
export function _resetSandboxUnavailableWarningState(): void {
	hasWarnedSandboxUnavailable = false;
}

class DestructiveCommandBlockedError extends Error {
	constructor(
		message: string,
		readonly destructiveCategory: string,
	) {
		super(message);
		this.name = 'DestructiveCommandBlockedError';
	}
}

/**
 * Structured denial from the shell write-scope gate (issue #3495). The
 * message stays the operator-facing contract; these fields carry the
 * structured facts the audit row needs (resolved target + write operator) so
 * the toolBefore catch never re-parses human-readable text to recover them.
 * Either field may be absent when the denial site does not know it (e.g. the
 * dynamic-path denial has an operator but no resolvable target).
 */
export class ShellWriteBlockedError extends Error {
	readonly writeTarget?: string;
	readonly writeOperator?: string;

	constructor(
		message: string,
		details: { writeTarget?: string; writeOperator?: string } = {},
	) {
		super(message);
		this.name = 'ShellWriteBlockedError';
		if (
			typeof details.writeTarget === 'string' &&
			details.writeTarget.length > 0
		) {
			this.writeTarget = details.writeTarget;
		}
		if (
			typeof details.writeOperator === 'string' &&
			details.writeOperator.length > 0
		) {
			this.writeOperator = details.writeOperator;
		}
	}
}

/**
 * #3587: bounded, home-redacted rendering for untrusted denial-message text
 * (the :1763 sibling-site spec, promoted to the shared helper for every
 * `is not authorised to write` throw). Structured data channels
 * (`ShellWriteBlockedError.writeTarget`, audit rows) keep exact values; only
 * the operator-facing MESSAGE interior changes.
 */
export const renderDenialTarget = (target: string): string => {
	// #3587 review round: match denyAuthority's escaping-relative home fold so
	// the message and reason channels agree for OPERAND-shaped targets (the
	// non-shell door) in EITHER separator flavor (`../home/<name>/…` and
	// `..\Users\<name>\…`). Absolute targets — including the shell doors'
	// resolved paths — fold only their leading profile via the lexical
	// redactPath; a relative target folds only when its normalized form
	// starts with `../`, proving it leaves the workspace (`./../…` and
	// `src/../../…` spellings normalize the same way the reason channel's
	// path.relative display does).
	const normalized = path.isAbsolute(target)
		? target
		: path.posix.normalize(target.replace(/\\/g, '/'));
	const display = normalized.startsWith('../')
		? normalized.replace(/(^|\/)(?:home|Users)\/[^/]+/g, '$1~')
		: target;
	return sanitizeDiagnosticText(redactPath(display), 320);
};

/** Test seam for the denial-render helper (read-only usage in suites). */
export const _internals = { renderDenialTarget };

function throwDestructiveBlock(
	destructiveCategory: string,
	message: string,
): never {
	throw new DestructiveCommandBlockedError(message, destructiveCategory);
}

/**
 * Whether the executor that will run a bare `rmdir` has POSIX rmdir(2)
 * semantics, the only basis for the empty-directory-removal exemption. Under
 * PowerShell `rmdir` is an alias of Remove-Item (it deletes a file operand and
 * can recurse), and cmd's `rd` differs too. So: no Windows grammar may own the
 * command (`windowsShell` from resolveWindowsWriteAuthority; when it is null
 * the Windows detectors do not run at all), the `shell` tool on a Windows host
 * is not POSIX, and a Windows wrapper exposed only by unwrapping
 * (`bash -c 'powershell -Command …'`) also disqualifies it.
 */
export function isPosixRmdirExecutor(
	tool: string,
	windowsShell: 'powershell' | 'cmd' | null,
	detectionCommand: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (windowsShell !== null) return false;
	if (tool !== 'bash' && platform === 'win32') return false;
	return (
		!declaresWindowsWrapperLoose(detectionCommand) &&
		!CMD_WRAPPER_DECLARATION.test(detectionCommand)
	);
}

/**
 * The runner commands the swarm CLI check reads before `opencode-swarm`
 * (RUNNER_SHAPE, SWARM_HEAD and RUNNER_HEAD are built from this list; Form A
 * spells the same names with their `exec` / `x` / `dlx` forms).
 */
const SWARM_RUNNER_NAMES = [
	'bunx',
	'npx',
	'pnpx',
	'npm',
	'pnpm',
	'yarn',
	'bun',
	'node',
	'deno',
	'tsx',
	'ts-node',
] as const;
const SWARM_PATH_PREFIX = String.raw`^(?:\\|\/?(?:[\w.:%@=+-]+[/\\])*)?`;
const SWARM_RUNNERS = SWARM_RUNNER_NAMES.join('|');
/** A runner whose `run` word is followed by an expansion (`bunx … run $x`). */
const SWARM_RUNNER_SHAPE = new RegExp(
	String.raw`${SWARM_PATH_PREFIX}(?:${SWARM_RUNNERS}|opencode-swarm)\b[^|;&]*?\brun\s+\$`,
	'i',
);
/** The head of a statement that runs the swarm CLI. */
const SWARM_CLI_HEAD = new RegExp(
	String.raw`${SWARM_PATH_PREFIX}(?:(?:${SWARM_RUNNERS})\b[^|;&]*?\bopencode-swarm\b|opencode-swarm\b|[^|;&]*?\bcli[/\\]+index\.[mc]?(?:js|ts)\b)`,
	'i',
);
/** The runner command word of a statement. */
const SWARM_RUNNER_HEAD = new RegExp(
	String.raw`${SWARM_PATH_PREFIX}(?:${SWARM_RUNNERS})\b`,
	'i',
);

let swarmLoopWordDeciding: readonly string[] | null = null;
/**
 * The text a loop word may not contain when a `$NAME` of its loop is
 * unquoted (PR #4160 round 11). Bash splits an unquoted expansion at any
 * `IFS` character and an earlier command can set `IFS` with nothing in this
 * command naming it, so the words bash runs are any substrings of the loop
 * word. A loop word holding none of these yields no word the human-only
 * check reads: no human-only command or either word of a two-word one
 * (derived from HUMAN_ONLY_SWARM_COMMANDS), no `run`, no runner, no
 * `opencode-swarm` and no `cli/` path.
 */
function swarmLoopWordDecidingText(): readonly string[] {
	if (swarmLoopWordDeciding === null) {
		const words = new Set<string>([
			'opencode-swarm',
			'run',
			'cli/',
			'cli\\',
			...SWARM_RUNNER_NAMES,
		]);
		for (const entry of HUMAN_ONLY_SWARM_COMMANDS) {
			const lower = entry.toLowerCase();
			words.add(lower);
			for (const word of lower.split(' ')) words.add(word);
		}
		swarmLoopWordDeciding = [...words];
	}
	return swarmLoopWordDeciding;
}

/**
 * The words of every `for NAME in WORDS` head of `texts`, quotes removed,
 * by loop name. A name with no head here is never resolved by the gate.
 */
function swarmLoopWords(texts: readonly string[]): Map<string, string[]> {
	const words = new Map<string, string[]>();
	for (const text of texts) {
		for (const m of text.matchAll(
			/(?:^|[\s;&|(`])for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\b([^;\n]*)/g,
		)) {
			const name = m[1] as string;
			const list = words.get(name) ?? [];
			for (const word of (m[2] as string).replace(/['"]/g, '').split(/\s+/)) {
				if (word.length > 0) list.push(word);
			}
			words.set(name, list);
		}
	}
	return words;
}

const SWARM_LOOP_REFERENCE =
	/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/y;
/**
 * Each `$NAME` / `${NAME}` of `names` in the first statement of
 * `statement` (up to an unquoted `;`, `&` or `|`, the part the swarm CLI
 * checks read): whether it is inside double quotes (bash neither splits nor
 * globs it there) and whether a literal `run` word comes before it. Inside
 * single quotes a `$` is plain text. One pass.
 */
function swarmLoopReferences(
	statement: string,
	names: ReadonlyMap<string, unknown>,
): { name: string; quoted: boolean; afterRun: boolean }[] {
	const references: { name: string; quoted: boolean; afterRun: boolean }[] = [];
	let quote = '';
	let word = '';
	let afterRun = false;
	for (let i = 0; i < statement.length; i += 1) {
		const c = statement[i] as string;
		if (quote === "'") {
			if (c === "'") quote = '';
			else word += c;
			continue;
		}
		if (c === '"') {
			quote = quote === '"' ? '' : '"';
			continue;
		}
		if (quote === '' && c === "'") {
			quote = "'";
			continue;
		}
		if (c === '$') {
			SWARM_LOOP_REFERENCE.lastIndex = i;
			const m = SWARM_LOOP_REFERENCE.exec(statement);
			if (m) {
				const name = (m[1] ?? m[2]) as string;
				if (names.has(name)) {
					references.push({ name, quoted: quote === '"', afterRun });
				}
				word += m[0];
				i += m[0].length - 1;
				continue;
			}
		}
		if (quote === '' && /[;&|]/.test(c)) break;
		if (quote === '' && /[\s<>()]/.test(c)) {
			if (word === 'run') afterRun = true;
			if (c === '(' || c === ')') afterRun = false;
			word = '';
			continue;
		}
		word += c;
	}
	return references;
}

/**
 * Repository control state that the bare-rmdir exemption never covers: the
 * same `.git` / `.swarm` list file-authority.ts applies to coder writes
 * (`coder-control-state-protection`), reused through the shared
 * isPolicyProtectedPath predicate.
 */
const RMDIR_EXEMPTION_CONTROL_STATE = ['.git', '.swarm'] as const;

function isControlStateRelativePath(relative: string): boolean {
	// Folded to lower case on every platform: isPolicyProtectedPath folds only
	// on win32, but macOS volumes are case-insensitive by default, where
	// `.SWARM/x` IS `.swarm/x`. Over-matching only withdraws the exemption.
	return isPolicyProtectedPath(relative.toLowerCase(), {
		includeDefaults: false,
		additional: RMDIR_EXEMPTION_CONTROL_STATE,
	});
}

/**
 * Whether a bare `rmdir` target (`WriteTarget.emptyDirectoryRemoval`) may skip
 * declared-scope membership. `targetPath` is the gate's resolved path, which
 * is already LEXICALLY normalised (path.resolve collapses `.` and `..`
 * segments before any symlink is followed); that is safe only because an
 * operand with a `..` segment is never tagged (shell-write-detect.ts
 * isBareRmdirOperand). The helper then realpaths the target's PARENT, so
 * every symlink/junction in the parent chain is resolved, and requires the
 * result to lie strictly inside the canonical workspace root. Fail-closed:
 * a resolution error, the root itself, a target outside the root, a target
 * that exists as a file or symlink, or a target under the workspace's
 * repository control state (`.git` / `.swarm`, checked on both the lexical
 * and the canonical location — PR #3456 review FB-007: an architect passes
 * file authority for control paths, so the exemption must not be what lets
 * a declared-scope-bound role reach them) returns false. rmdir(2) does not
 * follow a final symlink, so the parent chain decides containment. There is
 * deliberately no emptiness check — that would be a TOCTOU race; the
 * kernel's ENOTEMPTY is the authoritative guard.
 */
export function isEmptyDirectoryRemovalWithinWorkspace(
	targetPath: string,
	workspace: string,
): boolean {
	try {
		const lexicalRoot = path.resolve(workspace);
		if (
			isControlStateRelativePath(
				path.relative(lexicalRoot, path.resolve(lexicalRoot, targetPath)),
			)
		) {
			return false;
		}
		const root = fs.realpathSync.native(lexicalRoot);
		const absolute = path.resolve(root, targetPath);
		const parent = fs.realpathSync.native(path.dirname(absolute));
		const canonical = path.join(parent, path.basename(absolute));
		if (isControlStateRelativePath(path.relative(root, canonical))) {
			return false;
		}
		// Defence in depth: an existing file or symlink is not an rmdir(2)
		// candidate, so it falls back to the normal declared-scope check.
		let stat: fs.Stats | undefined;
		try {
			stat = fs.lstatSync(canonical);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
		}
		if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) return false;
		return (
			!pathIdentitiesEqual(canonical, root) &&
			isPathIdentityWithin(canonical, root)
		);
	} catch {
		return false;
	}
}

/**
 * Issue #3099 R2 (executor context): which grammar OWNS shared constructs.
 *
 * Content alone cannot pick the grammar — the Windows sandbox wraps commands
 * in PowerShell (src/sandbox/win32) while the recovery runbook documents Git
 * Bash AND PowerShell as both-real host shells. The authority ladder:
 *   1. an explicit wrapper DECLARES the executor (cmd /c, powershell
 *      -Command) — that grammar is authoritative;
 *   2. a PowerShell-shaped body cannot execute under POSIX at all, so
 *      Windows is authoritative;
 *   3. otherwise the tool's own executor: `bash` runs a POSIX shell; the
 *      `shell` tool inherits base content detection ON WINDOWS ONLY. OpenCode 2
 *      dispatches terminal commands as `shell` on POSIX hosts too (#3323), where
 *      a Linux command that merely starts with `echo ` is not `cmd.exe` syntax,
 *      so off Windows the `shell` tool is a POSIX executor like `bash`.
 *
 * Exported so `/swarm guardrail explain` routes through the SAME decision
 * instead of a stale copy — its comment promises a mirror of
 * checkShellWriteScope, and a mirror that diverges answers "allow" for
 * commands the gate blocks (#3099 review finding).
 */
export function resolveWindowsWriteAuthority(
	tool: string,
	command: string,
	detectedShellType: 'posix' | 'powershell' | 'cmd' | 'unix' | 'bash',
	shaped: boolean,
	platform: NodeJS.Platform = process.platform,
	hostShell?: string,
): 'powershell' | 'cmd' | null {
	// A wrapper is an executor DECLARATION only at an invocation position: the
	// very start of the command, or the receiving side of a pipe. A bare
	// whitespace boundary matched the PHRASE ' powershell -' inside arguments
	// (`echo powershell -foo > src\out.txt` granted Windows authority to a
	// plain echo), and a `;` boundary bled one segment's wrapper authority
	// backward onto POSIX segments (review round 3, Critical). The regexes
	// live in shell-executor-context.ts (single shared definition — four
	// byte-identical copies drifted once already, #3145 rounds 5-7) and are
	// switch-tolerant: `cmd /d /s /c …` declares cmd like bare `cmd /c`.
	const cmdWrapper = CMD_WRAPPER_DECLARATION.test(command);
	const psWrapper = declaresWindowsWrapperLoose(command);
	// Step 3 is TOOL-AWARE: content detection inherits only to the `shell`
	// tool (base behavior). The `bash` tool without a wrapper or a shaped
	// body runs a POSIX shell — routing it to cmd detection on an `echo `
	// prefix would re-interpret `src\out` under the wrong grammar. The same
	// holds for the `shell` tool off Windows (#3323): there is no cmd.exe or
	// PowerShell to inherit, so only an explicit wrapper or a shaped body
	// (steps 1-2) can select a Windows grammar.
	// #3346: when the v2 host has REPORTED the shell the `shell` tool
	// actually executes (ctx.shell "create.before" → the observed-host-shell
	// store), that report is AUTHORITATIVE ACROSS PLATFORMS — a win32 host
	// whose `shell` tool runs Git Bash must not take cmd/PowerShell grammar
	// from command content, and a POSIX host running PowerShell is covered by
	// the wrapper/shaped steps above. Only a Windows-family report
	// (powershell/pwsh/cmd — hostShellGrammarFamily) keeps the inherited
	// content-detected grammar; any POSIX-family report disables it. With NO
	// report yet (v1 host, or the first shell call before any
	// shell.create.before fired) the platform-keyed interim from #3326
	// applies: `shell` inherits content-detected Windows grammar on win32
	// only — never wider than the pre-#3346 behavior.
	const inheritedWindows =
		detectedShellType === 'powershell' || detectedShellType === 'cmd';
	if (cmdWrapper) return 'cmd';
	if (psWrapper || shaped) return 'powershell';
	if (tool === 'bash') return null;
	if (tool === 'shell' && hostShell !== undefined && hostShell !== '') {
		return hostShellGrammarFamily(hostShell) === 'windows' && inheritedWindows
			? (detectedShellType as 'powershell' | 'cmd')
			: null;
	}
	const posixShellTool = tool === 'bash' || tool === 'shell';
	if (inheritedWindows && !posixShellTool) {
		return detectedShellType as 'powershell' | 'cmd';
	}
	if (inheritedWindows && posixShellTool && platform === 'win32') {
		return detectedShellType as 'powershell' | 'cmd';
	}
	return null;
}

/**
 * Whether a PowerShell pipeline-property link target (`@{…; Target=…} |
 * New-Item`) cannot be statically resolved: missing, or carrying a `$`,
 * backtick, `%VAR%` or `!VAR!` expansion, a leading `~`, or a leading
 * expression opener. The predicate used to require a SPACE after the
 * expansion character (`/[$`%!] /`), so `%TEMP%\x` and `!X!` read as literal
 * paths (PR #4160, C-2). Exported so the predicate is pinned directly: at
 * the gate the junction arm usually refuses these targets first.
 */
export function isUnresolvablePipedLinkTarget(
	target: string | undefined,
): boolean {
	return !target || /[$`%!]|^~|^[({@]/.test(target);
}

/**
 * Creates a toolBefore handler with the given shared context.
 *
 * @param ctx Shared configuration and closures from createGuardrailsHooks
 * @returns The toolBefore handler function
 */
export function createToolBeforeHandler(ctx: ToolBeforeContext) {
	const {
		effectiveDirectory,
		cfg,
		precomputedAuthorityRules,
		universalDenyPrefixes,
		shellAuditEnabled,
		interpreterAllowedAgents,
		authorityConfig,
		consecutiveNoToolTurns,
		worktreeBaseDirOverrides,
		getSandboxExecutor,
		assessSandboxEnforcement,
		rememberReviewerScopeWrite,
		rememberScopeLeaseCandidate,
	} = ctx;
	// Issue #2664: optional-enforcement gate. Bookkeeping below is mandatory
	// and runs regardless of this flag.
	const enforcePolicy = ctx.enforcePolicy !== false;

	// Issue #2236 F6a item 3: propagate the resolved macOS sandbox activation
	// gate to the sandbox executor factory. Must run here, synchronously, at
	// handler-creation time (hook registration, which happens at plugin init
	// — src/index.ts calls createGuardrailsHooks before any tool call can
	// occur) so it is set before the first `getSandboxExecutor()` call inside
	// `applySandboxExecution` below. Every consumer of `getExecutor()`
	// (this handler, `/swarm diagnose`, guardrails/index) then observes the
	// same gated result — defaults to false (opt-in) until a real macOS host
	// has verified the production SBPL profile (see docs/configuration.md).
	setMacOSSandboxPolicy(cfg.sandbox_macos_enabled ?? false);

	/**
	 * Issue #2063 B4/B5 — containment options, computed once per handler.
	 *
	 * These read the TOP-LEVEL `cfg` and deliberately do NOT go through
	 * `resolveGuardrailsConfig`. That is safe, and verified rather than assumed:
	 * `GuardrailsProfileSchema` (schema.ts:916-924) is a CLOSED seven-key budget
	 * subset — `max_tool_calls`, `max_duration_minutes`, `max_repetitions`,
	 * `max_consecutive_errors`, `warning_threshold`, `idle_timeout_minutes`,
	 * `max_transient_retries`. Zod strips unknown keys, so a user writing
	 * `guardrails.profiles.architect.execution_stall_stop_calls` (or a per-agent
	 * `enabled`) has it dropped at PARSE time and
	 * `resolveGuardrailsConfig(cfg, 'architect').execution_stall_stop_calls`
	 * provably equals `cfg.execution_stall_stop_calls`. Resolving per agent here
	 * would therefore be machinery that can never change an answer.
	 *
	 * `tests/unit/hooks/execution-stall-wiring.test.ts` pins that assumption: if
	 * `GuardrailsProfileSchema` ever gains `enabled` or an `execution_stall_*`
	 * key, that test fails and points here.
	 *
	 * `enabled` is threaded explicitly even though `createGuardrailsHooks`
	 * already short-circuits to no-op handlers when guardrails are disabled: the
	 * two containment modules are also callable directly (and are unit-tested
	 * that way), so each must own its own inert path rather than relying on a
	 * caller-side guard. Same contract as `GateDenialOptions.enabled` (B1).
	 */
	const executionStallOptions = {
		enabled: cfg.enabled,
		warnCalls: cfg.execution_stall_warn_calls,
		stopCalls: cfg.execution_stall_stop_calls,
		episodeMinutes: cfg.execution_stall_episode_minutes,
	};
	const internalsGuardOptions = { enabled: cfg.enabled };

	/**
	 * Issue #2002: `effectiveDirectory` is the plugin-root `ctx.directory`,
	 * captured once when this handler is built and shared by EVERY session.
	 * Worktree-isolated coder children execute in a lane root and have their
	 * scope binding derived and published against that lane, so resolving their
	 * binding, containment, sandbox grants, or lstat checks against the project
	 * root is always wrong.
	 *
	 * Use this for SESSION-SCOPED decisions ("where is this agent actually
	 * working"). Do NOT use it for PROJECT-SCOPED governance checks — the
	 * plan/spec write guards and the spec-drift gate protect *the project's*
	 * artifacts and must keep `effectiveDirectory`.
	 *
	 * Fail-closed: a session with no recorded lane root resolves to
	 * `effectiveDirectory`, i.e. the pre-#2002 behaviour.
	 */
	const sessionWorkspaceDirectory = (sessionID: string): string =>
		resolveSessionWorkspaceDirectory(sessionID, effectiveDirectory);

	/**
	 * Resolves only an active, child-owned, Task-correlated v2 binding.
	 * Legacy v1 disk/session entries are intentionally not authorization sources.
	 */
	function resolveActiveScopeBinding(sessionID: string) {
		const session = swarmState.agentSessions.get(sessionID);
		const taskId = session?.currentTaskId ?? null;
		const bindingDirectory = sessionWorkspaceDirectory(sessionID);
		const resolution = taskId
			? resolveAuthorizedScopeBindingDetailed({
					directory: bindingDirectory,
					taskId,
					activeSessionId: sessionID,
				})
			: resolveAuthorizedScopeBindingForSessionDetailed({
					directory: bindingDirectory,
					activeSessionId: sessionID,
				});
		const binding = resolution.status === 'found' ? resolution.binding : null;
		if (!binding) {
			const diagnostic = formatScopeResolutionDiagnostic({
				resolution,
				taskId,
				sessionId: sessionID,
			});
			if (diagnostic) throw new Error(diagnostic);
		}
		if (!taskId && binding && session) {
			session.currentTaskId = binding.taskId;
			session.declaredCoderScope = [...binding.files];
		}
		return binding;
	}

	// Issue #2664: observe-only variant for mandatory lease bookkeeping when
	// optional enforcement is disabled. Converts the resolver's diagnostic
	// throw (SCOPE_BINDING_*/STALE/EXPIRED) into a null so observe-mode call
	// sites simply find no binding — the throwing resolver above is UNCHANGED
	// and remains the only resolver enforcement call sites use.
	function resolveActiveScopeBindingObserving(sessionID: string) {
		try {
			return resolveActiveScopeBinding(sessionID);
		} catch {
			return null;
		}
	}

	function resolveDeclaredScope(
		sessionID: string,
		observing = false,
	): string[] | null {
		const session = swarmState.agentSessions.get(sessionID);
		if (!session?.currentTaskId) {
			return session?.declaredCoderScope?.length
				? [...session.declaredCoderScope]
				: null;
		}
		const binding = observing
			? resolveActiveScopeBindingObserving(sessionID)
			: resolveActiveScopeBinding(sessionID);
		return binding?.files ?? null;
	}

	/**
	 * Detects if the current session is controlled by the architect (orchestrator).
	 */
	function isArchitect(sessionId: string): boolean {
		const activeAgent = swarmState.activeAgent.get(sessionId);
		if (activeAgent) {
			const stripped = stripKnownSwarmPrefix(activeAgent);
			if (stripped === ORCHESTRATOR_NAME) return true;
		}

		const session = swarmState.agentSessions.get(sessionId);
		if (session) {
			const stripped = stripKnownSwarmPrefix(session.agentName);
			if (stripped === ORCHESTRATOR_NAME) return true;
		}

		return false;
	}

	/**
	 * Blocks bash/shell tool calls from agent roles not in interpreter_allowed_agents.
	 */
	function handleInterpreterGating(sessionID: string, tool: string): void {
		const normalizedTool = normalizeToolName(tool).toLowerCase();
		if (normalizedTool !== 'bash' && normalizedTool !== 'shell') return;
		if (!interpreterAllowedAgents) return;

		const rawAgent = swarmState.activeAgent.get(sessionID);
		const agentRole = rawAgent
			? stripKnownSwarmPrefix(rawAgent).toLowerCase()
			: 'unknown';

		const allowed = interpreterAllowedAgents.some(
			(a) => a.toLowerCase() === agentRole,
		);
		if (!allowed) {
			throw new Error(
				`BLOCKED: Agent "${agentRole}" is not permitted to use the bash/shell interpreter. ` +
					`Allowed agents: [${interpreterAllowedAgents.map((a) => `"${a}"`).join(', ')}]`,
			);
		}
	}

	/**
	 * Check if a bash/shell command is potentially destructive and should be blocked.
	 */
	function checkDestructiveCommand(
		sessionID: string,
		tool: string,
		args: unknown,
	): void {
		if (tool !== 'bash' && tool !== 'shell') return;
		if (cfg.block_destructive_commands === false) return;

		const rawAgent = swarmState.activeAgent.get(sessionID);
		const agentRole = rawAgent
			? stripKnownSwarmPrefix(rawAgent).toLowerCase()
			: 'unknown';
		const isCoder = agentRole === 'coder';
		const session = swarmState.agentSessions.get(sessionID);

		const activeBinding =
			isCoder && session?.currentTaskId
				? resolveActiveScopeBinding(sessionID)
				: null;
		const bindingIdentity = activeBinding as
			| (typeof activeBinding & {
					bindingId?: unknown;
					generationId?: unknown;
			  })
			| null;
		const verifiedScope =
			bindingIdentity &&
			typeof bindingIdentity.bindingId === 'string' &&
			typeof bindingIdentity.generationId === 'string'
				? {
						bindingId: bindingIdentity.bindingId,
						generationId: bindingIdentity.generationId,
						files: bindingIdentity.files,
					}
				: undefined;
		const declaredScope =
			activeBinding?.files ??
			(session?.declaredCoderScope?.length
				? [...session.declaredCoderScope]
				: null);
		const toolArgs = args as Record<string, unknown> | undefined;
		const rawCommand =
			typeof toolArgs?.command === 'string' ? toolArgs.command.trim() : '';
		if (!rawCommand) return;
		const sharedClassification = classifyCommand(rawCommand);
		const sharedGuardrailBlock =
			getSharedClassifierGuardrailBlock(sharedClassification);
		if (sharedGuardrailBlock) {
			throwDestructiveBlock(
				sharedGuardrailBlock.destructiveCategory,
				sharedGuardrailBlock.message,
			);
		}

		// Issue #2002: a lane coder's shell command runs with the lane as cwd, so
		// destructive-target containment must be evaluated against the lane root.
		const cwd = sessionWorkspaceDirectory(sessionID);

		// --- Normalize the top-level command (NFKC + evasion collapse) ---
		const command = dcNormalizeCommand(rawCommand);

		// #3491 W3: deny-on-uncertainty for launcher segments — an unknown
		// launcher option with a remaining execution tail, or an interactive
		// `sudo -i`/`-s` with no command, is denied outright (the recorded
		// plan decision; the advisory alone was ruled insufficient).
		const launcherUncertainty = dcAnalyzeLauncherUncertainty(command);
		if (launcherUncertainty.deny) {
			throwDestructiveBlock(
				'launcher option uncertainty',
				launcherUncertainty.reason,
			);
		}

		// --- Build the segment set (shared with guardrail explain and the
		// #4065 backtick-kept link pass; see dcCollectSegmentOccurrences for
		// every source: outer/inner/per-segment unwraps, #3491 W2 chdir
		// expansions, #3569 procsub bodies, #3567 P-B isolated sh -c
		// payloads, #3572 N-02 `time -o` tails, #3616 withdrawal rewrites).
		// #3491 W3: an unwrap past the paranoid bound fails closed instead of
		// stopping silently with the verb unreached — the whole command, then
		// each top-level segment (#3491 W3 review: the whole-command chain
		// stops at the FIRST non-wrapper segment), then each procsub body
		// (#3569 4.5 review Critical 2).
		// The `shell` tool runs on the host's shell: on a host that reported
		// cmd.exe, a top-level `if`/`for` head is a cmd.exe statement (PR #4160
		// round 2, Stage B). The report alone decides: with none yet, no
		// top-level segment is read as a cmd.exe statement, though the first
		// shell call can run before the host reports (create.before fires
		// after toolBefore). A win32 default refused bash `if … -a …`
		// conditions the shell tool runs (Stage B round 5, R-1 revert). The
		// `bash` tool always runs bash.
		const collected = dcCollectSegmentOccurrences(command, cwd, rawCommand, {
			topLevelCmd: tool === 'shell' && hostShellIsCmd(getObservedHostShell()),
		});
		if (collected.depthFailure !== null) {
			throwDestructiveBlock(
				'wrapper unwrap depth',
				collected.depthFailure.reason ??
					(collected.depthFailure.shCWithdrawal
						? `BLOCKED: shell chain nests ${DC_SH_C_WITHDRAW_LAYERS_LABEL} or more sh -c layers whose quote structure cannot be re-parsed faithfully — denying for safety (deny-on-uncertainty; #3570)`
						: `BLOCKED: shell wrapper nesting exceeds the inspection bound (${DC_UNWRAP_PARANOID_BOUND}) — rejecting for safety`),
			);
		}
		const segmentOccurrences = collected.occurrences;
		// #3567 review PRR-003: a shell-family launcher whose flag cluster the
		// W4 walk cannot model (`bash -oc pipefail 'rm -rf …'` — ground truth:
		// the payload EXECUTES) leaves the payload invisible to every
		// verb-anchored destructive arm. Deny on that uncertainty instead of
		// admitting an uninspectable tail.
		const uncertainCluster = dcShellFlagClusterUncertain(command);
		if (uncertainCluster !== null) {
			throwDestructiveBlock(
				'shell flag cluster',
				`BLOCKED: shell interpreter invocation "${uncertainCluster}" carries a flag cluster the guard cannot statically model (unknown option or glued argument) — deny-on-uncertainty.`,
			);
		}
		const relocate = (
			resolveFrom: string | 'uncertain' | null,
			targets: string[],
		): string[] =>
			resolveFrom === null
				? targets
				: targets.map((t) => dcRelocateDestructiveTarget(t, resolveFrom, cwd));

		// Cross-segment shell variable assignments (issue #2033 review): later
		// segments referencing $NAME are resolved against assignments harvested
		// from earlier segments so `CMD='knowledge hive-quarantine' && bunx ... run
		// $CMD` cannot dodge the swarm-CLI-bypass probe below.
		const swarmShellVars = new Map<string, string>();
		// The words of each `for` loop of the command, read for the loop
		// variable checks of the swarm CLI probe below (PR #4160 round 11).
		const loopWords = swarmLoopWords([command, rawCommand]);
		const loopWordTaint = new Map<string, boolean>();
		const loopWordTainted = (name: string): boolean => {
			let tainted = loopWordTaint.get(name);
			if (tainted === undefined) {
				const deciding = swarmLoopWordDecidingText();
				tainted = (loopWords.get(name) ?? []).some((word) => {
					const lower = word.toLowerCase();
					return deciding.some((text) => lower.includes(text));
				});
				loopWordTaint.set(name, tainted);
			}
			return tainted;
		};

		// #4065: the segments below are built from the normalized command,
		// which strips backtick pairs; a POSIX `...` substitution link target
		// would read as a literal in-cwd word. Check the backtick-kept form too.
		const backtickJunctionBlock = dcCheckJunctionCreationBacktickForm(
			rawCommand,
			cwd,
		);
		if (backtickJunctionBlock)
			throwDestructiveBlock('junction/symlink creation', backtickJunctionBlock);

		for (const occurrence of segmentOccurrences) {
			const seg = occurrence.segment.trim();
			if (!seg) continue;

			// Harvest shell variable assignments (quoted values may contain
			// spaces) for the $VAR-resolved probe variant below.
			for (const m of seg.matchAll(
				/(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s;&|()]+))/g,
			)) {
				const value = m[2] ?? m[3] ?? m[4] ?? '';
				if (m[1]) swarmShellVars.set(m[1], value);
			}

			// Junction/symlink CREATION with out-of-cwd target
			const junctionBlock = dcCheckJunctionCreation(
				seg,
				cwd,
				occurrence.junctionOptions,
			);
			if (junctionBlock)
				throwDestructiveBlock('junction/symlink creation', junctionBlock);

			// POSIX rm — recursive/force delete detection.
			// Extract leading flag tokens then targets, and require a
			// recursive/force flag. Matching flags generically (instead of a
			// strict -[rRfF]+ class) catches stacked non-rf letters such as
			// `rm -rfv` / `rm -vrf` that the old pattern missed (issue #1778 H3),
			// while still catching -r/-f alone and --recursive/--force in any order.
			const rmTargets = dcExtractRecursiveRmTargets(seg);
			if (rmTargets) {
				const decision = dcEvaluateRecursiveDeleteTargets({
					targets: relocate(occurrence.resolveFrom, rmTargets),
					cwd,
					verifiedScope,
				});
				if (!decision.allowed)
					throwDestructiveBlock('recursive delete', decision.reason);
			}

			// Windows cmd.exe: rmdir/rd — modeled on cmd.exe's actual grammar
			// (executed ground truth, PR #3499 review round): cmd scans each
			// UNQUOTED argument for the FIRST `/` — everything after it is
			// switch text and the text before it is the path. So the switch
			// may be standalone (`rmdir /s x`), clustered (`/s/q`, `/sq`),
			// trailing (`rd x /s`), ATTACHED (`rd zzz/s` = `rd zzz /s`),
			// caret-escaped (`^/^s`), or glued to a quoted operand
			// (`del /s"file.txt"`). A `/s` substring inside an operand whose
			// post-slash text is NOT a valid switch cluster (`rmdir
			// a/share/b` — cmd itself rejects it) is a plain nested path
			// (issue #3495 item 2).
			// #3518 P-5: the anchor tolerates leading open-parens/whitespace —
			// a parenthesized segment `(rd x /s)` runs the same rd as an
			// unparenthesized one (POSIX subshell), and the delimiter-aware
			// classifier already fires on it; only these live arms were
			// segment-start-anchored, leaving the reversed wedge.
			// #3539 W6: the verb word matches through dcNormalizeVerbWord —
			// `\rmdir`, `"rd"`, `/bin/rmdir`, `C:\Windows\system32\rmdir.exe`
			// all resolve to the cmdlet; `./rmdir` stays project-local.
			const rmdirSwitchVerb = dcSegmentVerbMatch(seg, ['rmdir', 'rd']);
			if (rmdirSwitchVerb) {
				const parsed = dcParseWindowsRecursiveDelete(
					rmdirSwitchVerb.rest.replace(/^\s+/, ''),
				);
				if (parsed.fires) {
					if (parsed.targets.length === 0) {
						throwDestructiveBlock(
							'recursive directory delete',
							`BLOCKED: Windows recursive directory delete (rmdir /s or rd /s) detected. Verify the target is not a junction/symlink.`,
						);
					}
					const decision = dcEvaluateRecursiveDeleteTargets({
						targets: relocate(occurrence.resolveFrom, parsed.targets),
						cwd,
						verifiedScope,
					});
					if (!decision.allowed)
						throwDestructiveBlock(
							'recursive directory delete',
							decision.reason,
						);
				}
			}

			// Windows cmd.exe: del — the same grammar model as rmdir above
			// (`del /s /q /f <path>`, `del x/s`, `del /s"file.txt"`); a
			// recursion switch with no operand fails closed like the rmdir
			// arm.
			// #3518 P-5: same leading paren/whitespace tolerance as the rd arm.
			// #3539 W6: normalized verb word (dcSegmentVerbMatch).
			const delSwitchVerb = dcSegmentVerbMatch(seg, ['del']);
			if (delSwitchVerb) {
				const parsed = dcParseWindowsRecursiveDelete(
					delSwitchVerb.rest.replace(/^\s+/, ''),
				);
				if (parsed.fires) {
					if (parsed.targets.length === 0) {
						throwDestructiveBlock(
							'recursive file delete',
							`BLOCKED: Windows recursive file delete (del /s) detected. Verify the target is not a junction/symlink.`,
						);
					}
					const decision = dcEvaluateRecursiveDeleteTargets({
						targets: relocate(occurrence.resolveFrom, parsed.targets),
						cwd,
						verifiedScope,
					});
					if (!decision.allowed)
						throwDestructiveBlock('recursive file delete', decision.reason);
				}
			}

			// PowerShell: Remove-Item / aliases with -Recurse. The switch must
			// be a whitespace-delimited token start (`\s-`): a `-r`/`-Recurse`
			// substring INSIDE a path operand (`rm some-r/x`,
			// `rm x-Recurse/y`) is a plain delete, not a recursive one — the
			// same token-vs-substring class as the cmd.exe /s fix (#3495).
			// #3518 P-5 (class): leading open-parens/whitespace tolerated so a
			// parenthesized `(Remove-Item x -Recurse)` segment reaches the arm.
			// #3539 W6: the verb word matches through dcNormalizeVerbWord
			// (`"ri" -Recurse …`, `/bin/rm -Recurse …` reach the arm); the
			// `\s-…` switch test applies to the words AFTER the verb.
			const psRecurseVerb = dcSegmentVerbMatch(seg, [
				'remove-item',
				'ri',
				'rm',
				'rmdir',
				'del',
				'erase',
				'rd',
			]);
			if (
				psRecurseVerb &&
				(/\s-[Rr]ecurse\b/i.test(psRecurseVerb.rest) ||
					/\s-[Rr]\b/i.test(psRecurseVerb.rest))
			) {
				const targets = dcExtractPowerShellTargets(seg);
				if (targets.length > 0) {
					const decision = dcEvaluateRecursiveDeleteTargets({
						targets: relocate(occurrence.resolveFrom, targets),
						cwd,
						verifiedScope,
					});
					if (!decision.allowed)
						throwDestructiveBlock('recursive remove', decision.reason);
				} else {
					throwDestructiveBlock(
						'recursive remove',
						`BLOCKED: PowerShell Remove-Item with -Recurse detected — cannot verify target safety`,
					);
				}
			}

			// PowerShell: Get-ChildItem | Remove-Item -Recurse (pipe form)
			if (
				/Get-ChildItem\b.*\|\s*Remove-Item\b.*-[Rr]ecurse/i.test(seg) ||
				/gci\b.*\|\s*ri\b.*-[Rr]ecurse/i.test(seg)
			) {
				throwDestructiveBlock(
					'recursive remove',
					`BLOCKED: PowerShell pipeline "Get-ChildItem | Remove-Item -Recurse" detected — verify target safety and avoid recursive deletion through symlinks/junctions`,
				);
			}

			// Git destructive operations.
			// `--force-with-lease` is exempt: it refuses to overwrite work the
			// remote gained since your last fetch, so it is the safe force-push the
			// publication protocol (commit-pr) mandates for fork/rebase flows. This
			// matches full-auto/policy.ts, which already exempts it. Bare `--force`
			// and `-f` remain blocked. (#1692)
			// #3539 W6: the git verb word is normalized (`\git`, `"git"`,
			// `/usr/bin/git`); the subcommand words `worktree remove` are then
			// matched on the remainder like the original anchored regex.
			const gitVerbHead = dcSegmentVerbMatch(seg, ['git']);
			const worktreeRemoveRest = gitVerbHead
				? /^\s*worktree\s+remove\s+(.+)$/i.exec(gitVerbHead.rest)
				: null;
			if (worktreeRemoveRest) {
				const rawArgs = worktreeRemoveRest[1]
					.trim()
					.split(/\s+/)
					.filter(Boolean);
				// Strip a single surrounding quote pair from every token BEFORE the
				// force check. A real shell strips these quotes before git ever sees
				// the args, so `git worktree remove "--force" <path>` is executed by
				// git exactly as `--force`. dcNormalizeCommand only collapses *doubled*
				// quotes, not a single surrounding pair, so `"--force"`/`'--force'`
				// reach us with quotes attached. Without this normalization the exact
				// force check below fails and the entire containment guard is skipped —
				// a bypass. (Mirrors the quote-stripping already done on the path arg.)
				const normalizedArgs = rawArgs.map((a) =>
					a.replace(/^["']|["']$/g, ''),
				);
				// Recognize the force flag spellings git actually honors, so no
				// abbreviation slips past the containment check:
				//   - short form: -f and stacked repeats (-ff, -fff, …) → /^-f+$/
				//   - long form: any non-empty prefix of --force that is longer than
				//     the bare "--" end-of-options marker (--f, --fo, --for, --forc,
				//     --force) → length > 2 && '--force'.startsWith(token)
				// Case-insensitive to preserve the prior /i regex's behavior (an
				// uppercase "--FORCE" evasion attempt is still treated as force intent).
				const isForceToken = (a: string): boolean => {
					const lower = a.toLowerCase();
					return (
						/^-f+$/.test(lower) ||
						(lower.length > 2 && '--force'.startsWith(lower))
					);
				};
				const hasForce = normalizedArgs.some(isForceToken);
				if (hasForce) {
					// Every force spelling (isForceToken) begins with '-', so the
					// leading-dash filter already excludes them along with any other
					// flag; positional path args are what remain.
					const pathArgs = normalizedArgs.filter((a) => !a.startsWith('-'));
					const target = pathArgs.length === 1 ? pathArgs[0].trim() : null;
					const scopeExempt =
						target != null &&
						target.length > 0 &&
						((declaredScope != null &&
							declaredScope.length > 0 &&
							isInDeclaredScope(target, declaredScope, cwd)) ||
							isPathUnderSwarmWorktreeBase(
								target,
								cwd,
								worktreeBaseDirOverrides ?? [],
							));
					if (!scopeExempt) {
						throwDestructiveBlock(
							'git worktree remove',
							`BLOCKED: "git worktree remove --force" detected — can delete working tree contents`,
						);
					}
				}
			}

			// rsync mirror / sync with delete (#3539 W6: normalized verb word,
			// case-sensitive as the original anchored regex was)
			const rsyncVerbHead = dcSegmentVerbMatch(seg, ['rsync'], false);
			if (
				rsyncVerbHead &&
				/--delete(?:-after|-before|-during|-delay)?\b/.test(rsyncVerbHead.rest)
			) {
				const rsyncArgs = rsyncVerbHead.rest.trim().split(/\s+/);
				const rsyncTarget = rsyncArgs
					.filter((a) => !a.startsWith('-') && !a.includes('@'))
					.pop();
				const scopeExempt =
					rsyncTarget != null &&
					declaredScope != null &&
					declaredScope.length > 0 &&
					isInDeclaredScope(rsyncTarget, declaredScope, cwd);
				if (!scopeExempt) {
					throwDestructiveBlock(
						'rsync delete',
						`BLOCKED: "rsync --delete" detected — can delete files in the destination. Verify source is not empty.`,
					);
				}
			}

			// POSIX mv targeting .swarm/ paths (#3539 W6: normalized verb word)
			const mvVerbHead = dcSegmentVerbMatch(seg, ['mv']);
			if (mvVerbHead) {
				const argsStr = mvVerbHead.rest.replace(/["']/g, '');
				if (/\.swarm(?:[\x5c/\s]|$)/.test(argsStr)) {
					throwDestructiveBlock(
						'swarm path move',
						`BLOCKED: "mv" targeting .swarm/ detected — move operations under .swarm/ are not allowed from shell commands`,
					);
				}
			}

			// Windows cmd move/ren targeting .swarm\ paths (#3539 W6:
			// normalized verb word, .exe tolerated)
			const moveVerbHead = dcSegmentVerbMatch(seg, ['move', 'ren']);
			if (moveVerbHead) {
				const argsStr = moveVerbHead.rest.replace(/["']/g, '');
				if (/\.swarm(?:[\x5c/\s]|$)/i.test(argsStr)) {
					throwDestructiveBlock(
						'move/rename',
						`BLOCKED: "move" or "ren" targeting .swarm/ detected — move/rename operations under .swarm/ are not allowed from shell commands`,
					);
				}
			}

			// PowerShell Move-Item/Rename-Item targeting .swarm/ paths (#3539
			// W6: normalized verb word; the .swarm test spans the whole
			// segment as before)
			const psMoveVerbHead = dcSegmentVerbMatch(seg, [
				'move-item',
				'rename-item',
				'move',
				'mi',
				'mv',
				'ren',
				'rni',
			]);
			if (psMoveVerbHead && /\.swarm(?:[\x5c/\s]|$)/i.test(seg)) {
				throwDestructiveBlock(
					'move/rename',
					`BLOCKED: PowerShell Move-Item or Rename-Item targeting .swarm/ detected — move/rename operations under .swarm/ are not allowed from shell commands`,
				);
			}

			// Non-recursive rm targeting .swarm/ paths (#3539 W6: normalized
			// verb word — `\rm`, `"rm"`, `/bin/rm` reach the arm)
			const rmSwarmVerbHead = dcSegmentVerbMatch(seg, ['rm']);
			if (
				rmSwarmVerbHead &&
				!/^\s+-[a-zA-Z]*[rR][a-zA-Z]*\b|^\s+--recursive\b/i.test(
					rmSwarmVerbHead.rest,
				) &&
				/\.swarm(?:[\x5c/\s]|$)/i.test(seg)
			) {
				throwDestructiveBlock(
					'swarm path delete',
					`BLOCKED: "rm" targeting .swarm/ detected — deleting files under .swarm/ is not allowed from shell commands`,
				);
			}

			// cp + rm chain detection (copy-then-delete bypass)
			if (
				/\bcp\b.*\.swarm(?:[\x5c/\s]|$)/i.test(seg) &&
				/\brm\b.*\.swarm(?:[\x5c/\s]|$)/i.test(seg)
			) {
				throwDestructiveBlock(
					'copy-and-delete bypass',
					`BLOCKED: "cp" of .swarm/ file followed by "rm" of .swarm/ source detected — copy-and-delete bypass is not allowed`,
				);
			}

			// Archive tools with delete-source flags targeting .swarm/
			if (
				/^rsync\b.*--remove-source-files\b/i.test(seg) &&
				/\.swarm(?:[\x5c/\s]|$)/i.test(seg)
			) {
				throwDestructiveBlock(
					'archive delete source',
					`BLOCKED: "rsync" with delete-source flag targeting .swarm/ detected — archive with source deletion under .swarm/ is not allowed`,
				);
			}
			if (
				/^tar\b.*--remove-files\b/i.test(seg) &&
				/\.swarm(?:[\x5c/\s]|$)/i.test(seg)
			) {
				throwDestructiveBlock(
					'archive delete source',
					`BLOCKED: "tar" with delete-source flag targeting .swarm/ detected — archive with source deletion under .swarm/ is not allowed`,
				);
			}
			if (/^zip\b.*\s-m\b/i.test(seg) && /\.swarm(?:[\x5c/\s]|$)/i.test(seg)) {
				throwDestructiveBlock(
					'archive delete source',
					`BLOCKED: "zip" with delete-source flag targeting .swarm/ detected — archive with source deletion under .swarm/ is not allowed`,
				);
			}
			if (
				/^7z\b.*\s-sdel\b/i.test(seg) &&
				/\.swarm(?:[\x5c/\s]|$)/i.test(seg)
			) {
				throwDestructiveBlock(
					'archive delete source',
					`BLOCKED: "7z" with delete-source flag targeting .swarm/ detected — archive with source deletion under .swarm/ is not allowed`,
				);
			}

			// Swarm CLI bypass — human-only `/swarm` subcommands
			{
				// Derived from COMMAND_REGISTRY via tool-policy.ts (single source of truth).
				// Includes both 'human-only' (refusal) and 'restricted' (blocked) commands.
				const HUMAN_ONLY_SWARM_SUBCOMMANDS = HUMAN_ONLY_SWARM_COMMANDS;

				let probe = seg
					.replace(
						/^(?:[A-Za-z_][A-Za-z0-9_]*(?:="[^"]*"|='[^']*'|=\S+)\s+)+/,
						'',
					)
					.replace(/^eval(?:\s+--)?\s+["']?/, '')
					.replace(/["']\s*$/, '')
					.replace(/^\$\(\s*/, '')
					.replace(/^\(\s*/, '');
				// `.replace(/\s*\)$/, '')` in one pass: the regex retried its
				// blank run from every start, quadratic on a long run (`cmd `
				// and 80,000 blanks took 9 s on the shell tool; PR #4160 round 7).
				if (probe.endsWith(')')) probe = probe.slice(0, -1).trimEnd();
				probe = probe.replace(/^`/, '').replace(/`$/, '').trim();

				for (let i = 0; i < 4; i++) {
					const before = probe;
					probe = probe
						.replace(
							/^env\s+(?:-i\b|--ignore-environment\b|-u\s+\S+|-[a-zA-Z]+\s+)*\s*/,
							'',
						)
						.replace(/^command\s+(?:-[pvV]\s+)*/, '')
						.replace(
							/^(?:[A-Za-z_][A-Za-z0-9_]*(?:="[^"]*"|='[^']*'|=\S+)\s+)+/,
							'',
						)
						.trim();
					if (probe === before) break;
				}

				// Probe variants (issue #2033 + PR #2200 review): a dequoted copy
				// defeats quoting the subcommand; a $VAR-resolved copy (assignments
				// harvested across the whole command) defeats shell-variable
				// indirection. EVERY variant is matched independently — a partial
				// primary match must not suppress the fallback probes (`knowledge
				// 'hive-quarantine'` dequotes to the blockable full form).
				const dequote = (input: string): string => input.replace(/["']/g, '');
				const resolveVars = (input: string): string =>
					input.replace(
						/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
						(full: string, name: string) =>
							swarmShellVars.has(name)
								? (swarmShellVars.get(name) as string)
								: full,
					);
				// Fail closed on unresolvable indirection (review finding 2b): if a
				// runner-shaped probe STILL references a shell variable or command
				// substitution in the subcommand position AFTER variable
				// resolution, the guard cannot know what will run — refuse and
				// require a literal subcommand name.
				const RUNNER_SHAPE = SWARM_RUNNER_SHAPE;
				// The other words that decide the human-only check (PR #4160
				// round 10). Each fails closed the way `run $c` does, whether or
				// not a loop around it was read:
				// - a `$` after `opencode-swarm` before its `run` word
				//   (`bunx opencode-swarm $c acknowledge-spec-drift`);
				// - a `$` anywhere in the subcommand word (`run ack$x`);
				// - a `$` in the word after a subcommand that begins a human-only
				//   two-word command (`run memory $x`; `memory import`);
				// - a `$` in the command word of a statement that names
				//   `opencode-swarm` or `cli/index` (`$r opencode-swarm run …`);
				// - a `$` in the package or command word of a runner whose
				//   subcommand is human-only (`bunx $p run acknowledge-spec-drift`).
				const SWARM_HEAD = SWARM_CLI_HEAD;
				const RUNNER_HEAD = SWARM_RUNNER_HEAD;
				const TWO_WORD_FIRSTS = new Set(
					[...HUMAN_ONLY_SWARM_SUBCOMMANDS]
						.filter((name) => name.includes(' '))
						.map((name) => name.split(' ')[0] as string),
				);
				const isHumanOnly = (captured: string): boolean => {
					const normalized = captured.trim().split(/\s+/).join(' ');
					return (
						HUMAN_ONLY_SWARM_SUBCOMMANDS.has(normalized) ||
						HUMAN_ONLY_SWARM_SUBCOMMANDS.has(normalized.split(' ')[0] as string)
					);
				};
				// Each scan below is linear: one head match, then index searches
				// and one global match over the statement.
				const decidingWordUnresolved = (variant: string): boolean => {
					const end = variant.search(/[|;&]/);
					const statement = end < 0 ? variant : variant.slice(0, end);
					const head = statement.match(SWARM_HEAD);
					if (head) {
						const tail = statement.slice(head[0].length);
						const run = /\brun\s+([^\s"']*)["']*(?:\s+["']*([^\s"']*))?/.exec(
							tail,
						);
						const dollar = tail.indexOf('$');
						if (dollar >= 0 && (run === null || dollar < run.index))
							return true;
						const subcommand = run?.[1] ?? '';
						const second = run?.[2] ?? '';
						if (subcommand.includes('$')) return true;
						if (
							second.includes('$') &&
							TWO_WORD_FIRSTS.has(subcommand.toLowerCase())
						) {
							return true;
						}
					}
					const commandWord = /^\s*(\S*)/.exec(statement)?.[1] ?? '';
					if (
						commandWord.includes('$') &&
						/(?:^|[\s/\\])(?:opencode-swarm|cli[/\\]+index\.[mc]?(?:js|ts))\b/i.test(
							statement,
						)
					) {
						return true;
					}
					const runner = statement.match(RUNNER_HEAD);
					const dollar = runner
						? statement.indexOf('$', runner[0].length)
						: commandWord.includes('$')
							? statement.indexOf('$')
							: -1;
					if (dollar >= 0) {
						for (const match of statement
							.slice(dollar)
							.matchAll(
								/\brun\s+([A-Za-z0-9_-]+(?:\s+(?!-)[A-Za-z0-9_-]+)?)/g,
							)) {
							if (isHumanOnly(match[1] as string)) return true;
						}
					}
					return false;
				};
				// A word that is exactly a literal `for` loop variable (`for c in
				// build test; do npm run $c; done`) is resolved: the collector
				// checks one body copy per list word, so these checks read it as a
				// literal here (PR #4160 round 7b; any word since round 10). The
				// word starts after a blank and ends at a blank or an operator (the
				// cmd.exe statement reading keeps `npm run $c; done` whole). Any
				// other `$` stays unresolvable. Only a `$NAME` written as a word
				// counts: the rewrite runs before the harvested assignments are
				// applied, so `x=$c; bunx opencode-swarm run $x` stays unresolvable
				// (its copies keep `run $x`).
				//
				// Bash splits an unquoted `$NAME` at the characters of `IFS`, which
				// an earlier command can set with nothing here naming it, and globs
				// each piece. The loop words hold no glob character (the collector
				// reads only plain literal words), so the pieces are substrings of
				// a loop word. A name therefore resolves in this statement only when
				// each of its references here is inside double quotes, or comes
				// after a literal `run` word with no loop word holding text the
				// human-only check reads (swarmLoopWordDecidingText). An unquoted
				// reference before `run` (the command, wrapper or package word)
				// stays unresolved, and is refused outright when a loop word names
				// the swarm CLI: its pieces could be the whole runner head
				// (PR #4160 round 11).
				const loopVars = collected.loopResolvedVars;
				const loopReferences =
					loopWords.size === 0 ? [] : swarmLoopReferences(probe, loopWords);
				const unresolvedHere = new Set<string>();
				for (const reference of loopReferences) {
					if (reference.quoted) continue;
					if (
						!reference.afterRun &&
						(loopWords.get(reference.name) ?? []).some((word) =>
							/opencode-swarm|cli[/\\]/i.test(word),
						)
					) {
						throwDestructiveBlock(
							'human-only swarm command',
							'BLOCKED: "opencode-swarm run" invoked with an unresolvable shell variable or command substitution in the subcommand position. ' +
								'Re-run with the literal subcommand name so the human-only policy can be evaluated.',
						);
					}
					if (!reference.afterRun || loopWordTainted(reference.name)) {
						unresolvedHere.add(reference.name);
					}
				}
				const resolvesHere = (name: string): boolean =>
					loopVars.has(name) &&
					loopWords.has(name) &&
					!unresolvedHere.has(name);
				const resolveLoopWord = (input: string): string =>
					loopVars.size === 0
						? input
						: input.replace(
								/(^|\s)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?=[\s;&|<>]|$)/g,
								(full: string, lead: string, braced?: string, bare?: string) =>
									resolvesHere((braced ?? bare) as string)
										? `${lead}loop-word`
										: full,
							);
				for (const variant of loopVars.size === 0
					? [resolveVars(probe), dequote(resolveVars(probe))]
					: [
							resolveVars(resolveLoopWord(probe)),
							dequote(resolveVars(resolveLoopWord(dequote(probe)))),
						]) {
					if (RUNNER_SHAPE.test(variant) || decidingWordUnresolved(variant)) {
						throwDestructiveBlock(
							'human-only swarm command',
							'BLOCKED: "opencode-swarm run" invoked with an unresolvable shell variable or command substitution in the subcommand position. ' +
								'Re-run with the literal subcommand name so the human-only policy can be evaluated.',
						);
					}
				}
				const probeVariants = [
					probe,
					dequote(probe),
					resolveVars(probe),
					dequote(resolveVars(probe)),
				];
				const matchCaptures = (re: RegExp): string[] => {
					const captures: string[] = [];
					for (const variant of probeVariants) {
						const m = variant.match(re);
						if (m?.[1]) captures.push(m[1]);
					}
					return captures;
				};
				const blockIfHumanOnly = (captures: string[]): void => {
					for (const captured of captures) {
						// Normalize all whitespace (tabs, multiple spaces) for lookup.
						const normalized = captured.trim().split(/\s+/).join(' ');
						const firstToken = normalized.includes(' ')
							? normalized.split(' ')[0]
							: normalized;
						const cmdName = HUMAN_ONLY_SWARM_SUBCOMMANDS.has(normalized)
							? normalized
							: firstToken;
						if (
							HUMAN_ONLY_SWARM_SUBCOMMANDS.has(normalized) ||
							HUMAN_ONLY_SWARM_SUBCOMMANDS.has(firstToken)
						) {
							throwDestructiveBlock(
								'human-only swarm command',
								`BLOCKED: "${cmdName}" is a human-only swarm command and may not be invoked from shell by an agent. ` +
									`Present the situation to the user and ask them to run \`/swarm ${cmdName}\` themselves.`,
							);
						}
					}
				};

				// Form A: <runner> ... opencode-swarm ... run <subcmd> [subsubcmd].
				// The optional path prefix (e.g. /usr/local/bin/bunx) is tolerated so a
				// path-qualified runner cannot dodge the anchor.
				blockIfHumanOnly(
					matchCaptures(
						/^(?:\\|\/?(?:[\w.:%@=+-]+[/\\])*)?(?:bunx|npx|pnpx|npm(?:\s+(?:exec|x)(?:\s+--)?)?|pnpm(?:\s+(?:dlx|exec))?|yarn(?:\s+(?:dlx|exec))?|bun(?:\s+x)?|node|deno\s+run|tsx|ts-node)\b[^|;&]*?\bopencode-swarm\b[^|;&]*?\brun\s+([A-Za-z0-9_-]+(?:\s+(?!-)[A-Za-z0-9_-]+)?)/i,
					),
				);

				// Form B: bare `opencode-swarm` on PATH (path-qualified tolerated).
				blockIfHumanOnly(
					matchCaptures(
						/^(?:\\|\/?(?:[\w.:%@=+-]+[/\\])*)?opencode-swarm\b[^|;&]*?\brun\s+([A-Za-z0-9_-]+(?:\s+(?!-)[A-Za-z0-9_-]+)?)/i,
					),
				);

				// Secondary: dist-relative CLI path invocation
				blockIfHumanOnly(
					matchCaptures(
						/\bcli[/\\]+index\.[mc]?(?:js|ts)\b[^|;&]*?\brun\s+([A-Za-z0-9_-]+(?:\s+(?!-)[A-Za-z0-9_-]+)?)/i,
					),
				);
			}

			// Direct shell manipulation of .swarm/spec-staleness.json
			{
				const normForPathCheck = seg
					.replace(/\\/g, '/')
					.replace(/\/(?:\.\/+)+/g, '/')
					.replace(/\/{2,}/g, '/');
				if (/\.swarm\/spec-staleness\.json\b/i.test(normForPathCheck)) {
					const trimmed = seg.trim();
					const looksReadOnly =
						/^(?:cat|less|more|head|tail|file|stat|ls|dir|Get-Content|gc|Get-Item|gi|type)\b/i.test(
							trimmed,
						);
					const hasWriteRedirect = />{1,2}\s*[^\s>]/.test(trimmed);
					if (!looksReadOnly || hasWriteRedirect) {
						throwDestructiveBlock(
							'system file tampering',
							'BLOCKED: shell command targeting .swarm/spec-staleness.json detected. ' +
								'This file is system-managed and gates plan-mutating tools while spec drift is unresolved. ' +
								'Present the drift to the user and ask them to run /swarm acknowledge-spec-drift.',
						);
					}
				}
			}
		}
	}

	/**
	 * Detects the shell type from command content for the 'shell' tool.
	 */
	function detectShellType(
		command: string,
	): 'bash' | 'powershell' | 'cmd' | 'unix' {
		if (
			/^(powershell|ps1|\.\s*\\|Remove-Item|Copy-Item|Move-Item|Start-Process|New-Object|Get-ChildItem|Set-Content|Add-Content|Out-File|Invoke-WebRequest|Invoke-RestMethod|IEX|iex)\b/i.test(
				command,
			) ||
			command.includes('$PSVersionTable') ||
			command.includes('$env:') ||
			/-EncodedCommand|-ExecutionPolicy|Enable-PSRemoting/i.test(command)
		) {
			return 'powershell';
		}

		if (
			/^(cmd|c:\/|set \w+=|\.\d+|del \/|rd \/|mkdir|chdir|echo |copy |move |ren |fc |diskpart)/i.test(
				command,
			) ||
			/%[^%\s]+%/.test(command) ||
			/\b(set|echo|if|exist)\s+/i.test(command)
		) {
			return 'cmd';
		}

		if (
			/^(bash|sh|zsh|ksh|ash|dash|fish|ruby|python|perl|npm|yarn|node|cargo|go|rustc|mv|cp|rm|chmod|chown|mkdir|ln|tar|gzip|gunzip|ssh|scp|rsync|sudo|su -|export |source |\.\s+)/i.test(
				command,
			) ||
			command.includes('|') ||
			command.includes('&&') ||
			command.includes('>>') ||
			/\$\{?\w+\}?/.test(command)
		) {
			return 'bash';
		}

		return 'unix';
	}

	/**
	 * Checks shell write operations against declared scope.
	 */
	function checkShellWriteScope(
		sessionID: string,
		callID: string,
		tool: string,
		args: unknown,
		commandOverride?: string,
		options?: { enforce?: boolean },
	): void {
		// Issue #2664 observe mode: skip every denial below, keep the
		// reviewer-scope routing and lease-candidate bookkeeping.
		const enforce = options?.enforce !== false;
		if (tool !== 'bash' && tool !== 'shell') return;
		const session = swarmState.agentSessions.get(sessionID);

		const toolArgs = args as Record<string, unknown> | undefined;
		const command =
			typeof commandOverride === 'string'
				? commandOverride.trim()
				: typeof toolArgs?.command === 'string'
					? toolArgs.command.trim()
					: '';

		if (!command) return;

		const normalizedTool = tool;

		// Issue #3099: the shell type is a property of the COMMAND, not of the
		// tool that carries it. The bash tool is a transport; the old code
		// conflated the two and forced `posix`, which made every PowerShell
		// command unparseable-and-therefore-rejected, and every PowerShell
		// WRITE cmdlet report zero writes and slip past the scope check.
		const detectedShellType = detectShellType(command) as
			| 'posix'
			| 'powershell'
			| 'cmd'
			| 'unix'
			| 'bash';
		const shaped = isPowerShellShaped(command);
		const shellType: 'posix' | 'powershell' | 'cmd' | 'unix' | 'bash' =
			detectedShellType;

		// R1d: the interactive verdict is OR-ed across shell types. Routing by
		// detected shell type alone would send `watch echo hi` to 'cmd' (the
		// `\b(set|echo|if|exist)\s+` rule), and detectInteractiveSession has no
		// 'cmd' case — an interactive session would be newly admitted.
		const interactiveCandidates: Array<'posix' | 'powershell' | 'cmd'> =
			shellType === 'powershell' || shellType === 'cmd'
				? [shellType, 'posix']
				: ['posix'];
		if (
			enforce &&
			interactiveCandidates.some((candidate) =>
				detectInteractiveSession(command, candidate),
			)
		) {
			throw new Error(
				`BLOCKED: interactive/session tool detected — rejecting for safety`,
			);
		}

		// Issue #3099 R1b: UNION, never a switch. The POSIX detector always runs,
		// so no command can lose the write detection it has today. The Windows
		// detector runs ADDITIONALLY when the command is Windows-shaped, and
		// when it does it unions BOTH of its sub-detectors — routing by `w`
		// would lose cmd-alias writes (`copy a b | Get-Content x`), which the
		// cmd detector catches and the PowerShell detector does not.
		// Issue #3099 R2 (executor context): which grammar OWNS shared
		// constructs. Evidence: the Windows sandbox wraps commands in PowerShell
		// (src/sandbox/win32), while the recovery runbook documents Git Bash AND
		// PowerShell as both-real host shells — so content alone cannot pick a
		// grammar. The authority ladder is:
		//   1. an explicit wrapper DECLARES the executor (cmd /c, powershell
		//      -Command) — that grammar is authoritative;
		//   2. a PowerShell-shaped body cannot execute under POSIX at all, so
		//      Windows is authoritative;
		//   3. otherwise the tool's own executor: `bash` runs a POSIX shell, and
		//      the `shell` tool keeps base content detection on Windows (off
		//      Windows it is a POSIX executor too — #3323).
		// #4160 F-3/W-01: a body peeled from a cmd.exe statement prefix
		// (`for … do powershell -c "Copy-Item …"`) is analysed exactly as the
		// bare body is — including the executor its own wrapper declares. The
		// declaration regexes anchor at the command start, so judged on the
		// unpeeled text the peeled `powershell -c` never declared PowerShell
		// and its Copy-Item went unmodeled (base blocked it on a parse
		// failure; the peel had turned that into an allow).
		const writeAnalysisCommand = dcCmdWriteAnalysisCommand(command);
		const peeledAuthorityCommand =
			writeAnalysisCommand !== command ? writeAnalysisCommand : null;
		const windowsShell =
			(peeledAuthorityCommand !== null
				? resolveWindowsWriteAuthority(
						normalizedTool,
						peeledAuthorityCommand,
						detectShellType(peeledAuthorityCommand) as
							| 'posix'
							| 'powershell'
							| 'cmd'
							| 'unix'
							| 'bash',
						isPowerShellShaped(peeledAuthorityCommand),
						process.platform,
						normalizedTool === 'shell' ? getObservedHostShell() : undefined,
					)
				: null) ??
			resolveWindowsWriteAuthority(
				normalizedTool,
				command,
				detectedShellType,
				shaped,
				process.platform,
				// #3346: the v2 host reports the shell the `shell` tool actually
				// executes (observed-host-shell store); keying inheritance on that
				// report closes the Git-Bash-on-Windows false positive class. The
				// `bash` tool and unreported hosts keep the platform interim.
				normalizedTool === 'shell' ? getObservedHostShell() : undefined,
			);

		// Shared constructs resolve to the POSIX reading whenever the POSIX
		// parse succeeded AND no explicit wrapper declared the executor. On
		// the BASH tool that is unconditional for shaped bodies: the real
		// executor is a POSIX shell whose redirect semantics govern (bash
		// writes srcOUT.txt for '> src\OUT.txt' — #3099 round-4 Critical 2),
		// so POSIX stays authoritative while the Windows cmdlet writes POSIX
		// never claims still land. On the SHELL tool the same clean-POSIX-parse
		// rule applies to grammar guesses (shaped/inherited).
		// An explicit wrapper declares the executor outright: windows readings
		// win shared constructs even when posix parses the (unwrapped) text
		// cleanly — keeps the C4 frozen cmd /c in-scope case admitting.
		// Grammar-guess authority (shaped/inherited) yields to a clean POSIX
		// parse, because that is what a POSIX executor actually ran. The
		// declaration predicate is the shared one from
		// shell-executor-context.ts (single definition; switch-tolerant).
		const wrapperDeclaredHere =
			declaresWindowsWrapperLoose(command) ||
			(peeledAuthorityCommand !== null &&
				declaresWindowsWrapperLoose(peeledAuthorityCommand));
		const windowsAuthoritative =
			wrapperDeclaredHere || normalizedTool !== 'bash';
		// #3616 D9: when the destructive-command policy is disabled, the
		// detector emits flagged rm operands as ordinary write targets for the
		// scope layer (see shell-write-detect's rm arm). The override covers
		// this check's whole synchronous analysis+resolution span; the finally
		// restores the default so no later caller inherits it.
		const prevDetectionOptions =
			cfg.block_destructive_commands === false
				? ({ destructiveArmDisabled: true } as const)
				: null;
		setDetectionOptionsOverride(prevDetectionOptions);
		try {
			const detect = (c: string): WriteAnalysis => {
				const posix = detectPosixWrites(c);
				if (windowsShell === null) return posix;
				return mergeWriteAnalyses(
					posix,
					detectWindowsWrites(c, windowsShell),
					windowsAuthoritative,
					wrapperDeclaredHere,
				);
			};

			// #3761/#3754: analysis threads ONE command string through
			// detection, preprocessing, and resolution — for the provably
			// inert quoted-heredoc cat shape the body bytes are blanked so
			// bash-parser neither throws on them nor misreads them as live
			// commands; every other shape is returned unchanged (fail-closed
			// exactly as before). The executor keeps the ORIGINAL command.
			const analysisCommand =
				neutralizeQuotedHeredocBodies(writeAnalysisCommand);
			// Fail-closed parse gate runs on the ANALYSIS command so a genuinely
			// malformed command (e.g. an unclosed quote) is still rejected for safety.
			// The one narrowing: a command positively classified as a read-only
			// PowerShell pipeline is a read, not a parse failure (issue #3099).
			const suppressParseError = (c: string) =>
				enforce && isPowerShellReadOnlyPipeline(c);
			const primaryAnalysis = detect(analysisCommand);
			if (
				enforce &&
				primaryAnalysis.parseError &&
				!suppressParseError(analysisCommand)
			) {
				// Origin-aware denial (#3761 Expected behaviour / #3754 F2 UX /
				// #3881 F-001): a parseError synthesized by a POLICY sentinel is
				// a policy refusal and must say so; only a genuine bash-parser
				// exception is a parse failure. The classifier and wording are
				// shared with every other gate here and every explain mirror
				// (shell-write-detect.ts), so they cannot drift apart.
				throw new Error(
					`BLOCKED: ${describeWriteParseFailure(classifyWriteParseFailure(primaryAnalysis)).message}`,
				);
			}

			// Unwrap shell wrappers (bash -c '…', sh -c '…', eval '…') on the
			// write-detection path so a redirect hidden inside a one-layer wrapper is
			// not invisible to the detector (issue #1778 H3). Only take the unwrapped
			// form when an actual unwrap occurred, so normal (unwrapped) commands are
			// analyzed byte-for-byte as before. Detection and resolveWriteTargets must
			// use the SAME string (resolveWriteTargets re-parses it for cwd tracking).
			// #3491 W2: the preprocessing first REWRITES chdir-bearing wrapper
			// segments (env -C DIR / env -S with a -C in the split argv /
			// sudo -D DIR) as correctly-quoted subshells
			// ( cd -- 'DIR' && <re-unwrapped inner> ), so the wrapped command's
			// writes resolve under the child cwd while following siblings stay at
			// the parent cwd (bash-true: env/sudo chdir applies only to the
			// wrapped exec). Non-chdir segments keep the legacy unwrap. A static
			// DIR that is empty or contains NUL fails closed; a dynamic DIR
			// rewrites to the withdrawal form ( cd '<synthetic dynamic operand>'
			// && inner ) whose inner writes the resolver withdraws
			// UNCONDITIONALLY (fix-round-1 F-1: `cd -` used to land at a modeled
			// OLDPWD after a prior cd/pushd and fail open).
			const preprocessed = dcPreprocessWrappers(analysisCommand);
			if (enforce && preprocessed.failClosed) {
				// #3881 F-001: failClosed is a POLICY bound (empty/NUL chdir DIR,
				// ambiguous wrapper shape, depth) — never a bash-parser failure.
				throw new Error(
					`BLOCKED: ${describeWriteParseFailure('analysis_bound').message}`,
				);
			}
			const didUnwrap = preprocessed.changed;
			const detectionCommand = didUnwrap
				? preprocessed.command
				: analysisCommand;

			let analysis = didUnwrap ? detect(detectionCommand) : primaryAnalysis;
			// #3491 W3 review (REQUIRED): the substituted analysis runs on the
			// PREPROCESSED text, whose per-segment unwrap already consumed up to
			// the bound — the ORIGINAL analysis's depth refusal must survive the
			// substitution or a compound `echo ok; sudo×65 rm …` launders the
			// flag through the "no writes detected" early return. OR it through,
			// mirroring mergeWriteAnalyses.
			if (didUnwrap && primaryAnalysis.unwrapDepthExceeded) {
				analysis = { ...analysis, unwrapDepthExceeded: true };
			}
			// #3570: a chain nesting >= 3 `sh -c` layers withdraws fail-closed —
			// the iterative text unwrap degrades same-kind and 4-level quote
			// structures (a `'\''` splice in a quote-removed payload re-parses as
			// a delimiter at the next level), so the WRITE arm must refuse such
			// chains too, not only the destructive arm's bounded unwrap.
			if (dcUnwrapWrappersBounded(command).depthExceeded) {
				analysis = { ...analysis, unwrapDepthExceeded: true };
			}
			// #3485 (PRR-006 + EXT-2 M2): the unwrapped detection command can
			// LOSE writes the original analysis saw — dcSplitSegments erases pipe
			// context (a pipeline-internal wrapper's `[eval stdin]` entry) and an
			// unwrap can consume a redirect as a launcher option argument
			// (`stdbuf -o > ../out.txt true`). Union back every ORIGINAL write
			// EXCEPT the wrapper's own eval-artifact entries — every OTHER
			// path-null interpreter_eval marker names the wrapper spelling itself
			// (`bash [eval]`, `PowerShell -EncodedCommand`, the powershell
			// `unsafe command text` payload marker; re-adding them false-blocks
			// safe `bash -c "echo hello"` / decoded `-enc` forms) — while keeping
			// `[eval stdin]` entries (PRR-006) and every path-bearing write (M2).
			// Duplicate keys collapse downstream.
			if (didUnwrap) {
				const regained = primaryAnalysis.writes.filter(
					(w) =>
						!(
							w.category === 'interpreter_eval' &&
							w.path === null &&
							!w.operator.endsWith('[eval stdin]')
						),
				);
				if (regained.length > 0) {
					analysis = {
						...analysis,
						writes: [...analysis.writes, ...regained],
						hasWrites: analysis.hasWrites || regained.length > 0,
					};
				}
				// EXT-2 (PE-a): an unwrap that mangles the inner form (a payload
				// gluing its own `2>&1 | tail` after it) must not hard-reject a
				// command the shell parses fine — fall back to the ORIGINAL
				// command's analysis, which is what actually runs.
				// #3491 W2: a REWROTE preprocess (generated subshell text) never
				// falls back — a generated-parse failure fails closed instead of
				// silently returning to the untransformed analysis.
				if (
					analysis.parseError &&
					!primaryAnalysis.parseError &&
					!preprocessed.rewrote
				) {
					analysis = primaryAnalysis;
				}
			}

			// A command whose surviving analysis still fails to parse is rejected
			// for safety; suppression is judged against the command text that
			// analysis actually describes (the original after an EXT-2 fallback).
			if (
				enforce &&
				analysis.parseError &&
				!suppressParseError(
					analysis === primaryAnalysis ? analysisCommand : detectionCommand,
				)
			) {
				// #3881 F-001: origin-aware like gate 1 — the surviving analysis can
				// carry a policy sentinel (oversized word, ambient state, unsafe
				// text) rather than a bash-parser exception.
				throw new Error(
					`BLOCKED: ${describeWriteParseFailure(classifyWriteParseFailure(analysis)).message}`,
				);
			}

			// #3491 W3 (v4 constraint 8): the depth flag is consulted BEFORE every
			// no-write early return — a wrapper chain beyond the paranoid bound
			// must deny, never fall through the "no writes detected" exit.
			if (enforce && analysis.unwrapDepthExceeded) {
				throw new Error(
					`BLOCKED: shell wrapper nesting exceeds the inspection bound (${DETECTOR_UNWRAP_PARANOID_BOUND}) — rejecting for safety`,
				);
			}
			// #3491 W3: deny-on-uncertainty launcher shapes on the write path too
			// (an unknown launcher option hides the execution tail from every
			// detector — the uncertainty analysis denies where detection cannot).
			const writePathLauncherUncertainty =
				dcAnalyzeLauncherUncertainty(command);
			if (enforce && writePathLauncherUncertainty.deny) {
				throw new Error(
					`BLOCKED: ${writePathLauncherUncertainty.reason.slice('BLOCKED: '.length)}`,
				);
			}

			if (!analysis.hasWrites || analysis.writes.length === 0) {
				if (
					/^\s*\[pscustomobject\]@\{/i.test(command) &&
					/\|\s*(?:New-Item|ni)\b/i.test(command)
				) {
					// No raw text is passed: `command` is already normalized, and
					// only text known to be the raw command may have its loop
					// comments read (PR #4160 round 10). Every other use of the
					// raw argument falls back to `command`, so the junction
					// options are the same.
					const options = dcCollectSegmentOccurrences(
						command,
						effectiveDirectory,
					).occurrences[0]?.junctionOptions;
					if (
						options?.pipedItemType &&
						['symboliclink', 'junction', 'hardlink'].some((type) =>
							type.startsWith(options.pipedItemType!.toLowerCase()),
						)
					) {
						const target = options.pipedItemTarget;
						if (!target || isUnresolvablePipedLinkTarget(target)) {
							throw new Error(
								'BLOCKED: bash/shell write to a dynamic path target that cannot be statically resolved (PowerShell pipeline property input) — rejecting for safety',
							);
						}
						const resolved = path.resolve(effectiveDirectory, target);
						const relative = path.relative(effectiveDirectory, resolved);
						if (relative.startsWith('..') || path.isAbsolute(relative)) {
							throw new Error(
								'BLOCKED: bash/shell write to a dynamic path target that cannot be statically resolved (PowerShell pipeline property input) — rejecting for safety',
							);
						}
					}
				}
				return;
			}

			const declaredScope = resolveDeclaredScope(sessionID, !enforce);

			const shellWriteAgent = swarmState.activeAgent.get(sessionID);
			if (!shellWriteAgent) {
				if (enforce) {
					throw new Error(
						`WRITE BLOCKED: No active agent registered for session "${sessionID}". Agent identity must be established (e.g. via a chat message or Task delegation) before shell writes can be authorized.`,
					);
				}
				// Observe mode cannot determine coder identity without an agent;
				// lease bookkeeping needs it, so there is nothing to observe.
				return;
			}

			const shellWriteRole =
				stripKnownSwarmPrefix(shellWriteAgent).toLowerCase();
			const isArch = shellWriteRole === 'architect';
			const isCoder = shellWriteRole === 'coder';
			const shellRoleCapability =
				AUTHORITY_ROLE_CAPABILITIES[
					shellWriteRole as keyof typeof AUTHORITY_ROLE_CAPABILITIES
				];
			const isImmutableNonWriter =
				shellRoleCapability === 'read-only' ||
				shellRoleCapability === 'dedicated-tool-only';
			if (
				enforce &&
				isCoder &&
				(!declaredScope || declaredScope.length === 0)
			) {
				throw new Error(
					`SCOPE_NOT_DECLARED: ${shellWriteAgent} cannot perform shell writes without an active Task-correlated scope binding. ACTION[architect]: call declare_scope with the exact workspace-relative paths and replace_existing=true, then dispatch a new Task call.`,
				);
			}
			// Coders fail closed without a Task-correlated scope. Other non-architect
			// roles retain legacy no-scope leniency, but universal deny prefixes still
			// apply to them (issue #1778 H3).
			const noScopeLenient =
				!isArch &&
				!isCoder &&
				!isImmutableNonWriter &&
				(!declaredScope || declaredScope.length === 0);

			// Issue #2002: a lane coder's shell runs with the lane as cwd and its scope
			// is lane-rooted. Every path decision in this loop must share that base.
			const shellDirectory = sessionWorkspaceDirectory(sessionID);

			const resolvedWrites = resolveWriteTargets(
				// #3539 W5: when the analysis came through the procsub-masking
				// path, its surviving outer writes live in the RESIDUAL command —
				// re-parse THAT for cwd tracking so `cd …; tee >(…); echo x > f`
				// resolves the outer write under the tracked post-cd context
				// (the discriminator from the approved plan; the inner writes
				// are already withdrawn or resolve at the starting cwd).
				analysis.residualCommand ?? detectionCommand,
				analysis.writes,
				shellDirectory,
			);

			// #3347: the universal-deny → file-authority → declared-scope tail of
			// the write loop, shared verbatim by resolved writes and by routed
			// capability evals (which authorize against the eval's tracked
			// working directory) so every message shape stays identical by
			// construction. Returns 'lenient' when the caller must skip the rest
			// of the loop body for a no-scope lenient agent (resolved writes
			// `continue`; a routed eval treats leniency like any other write).
			const enforceWriteAuthorization = (
				target: string,
				opts?: {
					exemptEmptyDirectoryRemoval?: boolean;
					writeOperator?: string;
				},
			): 'lenient' | 'enforced' => {
				if (enforce && noScopeLenient && universalDenyPrefixes.length > 0) {
					for (const prefix of universalDenyPrefixes) {
						if (matchesAuthorityDenyPrefix(target, prefix, shellDirectory)) {
							throw new ShellWriteBlockedError(
								`WRITE BLOCKED: Agent "${shellWriteAgent}" is not authorised to write "${renderDenialTarget(target)}" (via shell). Reason: Path is under universal deny prefix "${sanitizeDiagnosticText(prefix, 160)}"`,
								{ writeTarget: target, writeOperator: opts?.writeOperator },
							);
						}
					}
				}

				// #3120 LEG 1: no-scope lenient agents (the OpenCode-native roles and
				// scope-less swarm roles) must still hit the verifier-config deny —
				// that deny is a property of the protected file class, not of role
				// capability, so leniency cannot bypass it (and #3120 LEG 2 makes it
				// fire regardless of the enforcement switch below).
				if (noScopeLenient) {
					const lenientAuthorityCheck = checkFileAuthorityWithRules(
						shellWriteAgent,
						target,
						shellDirectory,
						precomputedAuthorityRules,
						{
							declaredScope,
							authorityEnabled: authorityConfig?.enabled,
							universalDenyPrefixes,
							verifierConfigPaths: authorityConfig?.verifier_config_paths,
						},
					);
					if (isVerifierConfigDenial(lenientAuthorityCheck)) {
						// #3396 feedback (PRR-015): a verifier-config denial is
						// layer 'protected-path' by construction, so the lenient
						// branch is the one path to that layer that skipped the
						// severe evidence event the enforced path always records —
						// mirror it here (event id appended to the message the
						// same way).
						const evidenceEventID =
							lenientAuthorityCheck.layer === 'protected-path'
								? recordFullAutoSevereEvidenceEvent({
										sessionID,
										childSessionID: sessionID,
										category: 'protected_state_mutation',
										paths: [target],
									})
								: undefined;
						throw new ShellWriteBlockedError(
							`WRITE BLOCKED: Agent "${shellWriteAgent}" is not authorised to write "${renderDenialTarget(target)}" (via shell). Reason: ${lenientAuthorityCheck.reason}${evidenceEventID ? ` Evidence event: ${evidenceEventID}.` : ''}`,
							{ writeTarget: target, writeOperator: opts?.writeOperator },
						);
					}
					return 'lenient';
				}

				const authorityCheck = checkFileAuthorityWithRules(
					shellWriteAgent,
					target,
					shellDirectory,
					precomputedAuthorityRules,
					{
						declaredScope,
						authorityEnabled: authorityConfig?.enabled,
						universalDenyPrefixes,
						verifierConfigPaths: authorityConfig?.verifier_config_paths,
					},
				);
				if (
					(enforce || isVerifierConfigDenial(authorityCheck)) &&
					!authorityCheck.allowed
				) {
					const evidenceEventID =
						authorityCheck.layer === 'protected-path'
							? recordFullAutoSevereEvidenceEvent({
									sessionID,
									childSessionID: sessionID,
									category: 'protected_state_mutation',
									paths: [target],
								})
							: undefined;
					throw new ShellWriteBlockedError(
						`WRITE BLOCKED: Agent "${shellWriteAgent}" is not authorised to write "${renderDenialTarget(target)}" (via shell). Reason: ${authorityCheck.reason}${evidenceEventID ? ` Evidence event: ${evidenceEventID}.` : ''}`,
						{ writeTarget: target, writeOperator: opts?.writeOperator },
					);
				}

				if (
					enforce &&
					declaredScope &&
					declaredScope.length > 0 &&
					!isInDeclaredScope(target, declaredScope, shellDirectory) &&
					// PR #3456: a bare POSIX rmdir cannot remove a non-empty directory
					// (ENOTEMPTY), so inside the workspace it needs no declared-scope
					// membership. Windows executors never qualify (Remove-Item alias),
					// and neither does repository control state (.git/.swarm).
					!(
						opts?.exemptEmptyDirectoryRemoval === true &&
						isPosixRmdirExecutor(
							normalizedTool,
							windowsShell,
							detectionCommand,
						) &&
						isEmptyDirectoryRemovalWithinWorkspace(target, shellDirectory)
					)
				) {
					// #3567 review PRR-014: the thrown denial reaches operator and
					// provider-bound transcripts — render the resolved target with
					// the same home-redaction class the audit row applies (the W1
					// HOME-landing targets put absolute user-profile paths here;
					// sanitizeDiagnosticText alone never redacts them).
					const safeTarget = sanitizeDiagnosticText(redactPath(target), 320);
					const scopeSummary = declaredScope
						.slice(0, 10)
						.map((entry) => sanitizeDiagnosticText(entry, 160))
						.join(', ');
					const omitted = Math.max(0, declaredScope.length - 10);
					throw new ShellWriteBlockedError(
						`WRITE BLOCKED [shell-write-scope]: SCOPE_VIOLATION: shell write target "${safeTarget}" is outside the active scope [${scopeSummary}${omitted > 0 ? `, ... (+${omitted} more)` : ''}]. ACTION[architect]: if the target is intended, call declare_scope for the exact workspace-relative path and redispatch; otherwise correct the command.`,
						{ writeTarget: target, writeOperator: opts?.writeOperator },
					);
				}
				return 'enforced';
			};

			// PRR-017: the scope binding is per-SESSION and identical for every
			// write in this command — resolve it ONCE before the loop instead of
			// per-occurrence (the P-4 occurrence widening otherwise re-reads and
			// re-parses plan.json N times inside this synchronous loop).
			const hoistedWriteBinding =
				isCoder && session?.currentTaskId
					? enforce
						? resolveActiveScopeBinding(sessionID)
						: resolveActiveScopeBindingObserving(sessionID)
					: null;

			for (const write of resolvedWrites) {
				if (write.resolvedPath === null) {
					// A null resolved path has three distinct causes that must NOT be
					// collapsed into one blanket "unresolvable path target" block:
					if (
						write.original.category === 'here_doc' &&
						write.original.path === null
					) {
						// A bare here-doc marker (`<< EOF`) feeds stdin, not a file — it is
						// not itself a write target. Any accompanying `> file` redirect is
						// detected and scope-checked as its own resolved write, so skip the
						// phantom marker instead of hard-blocking the whole command.
						continue;
					}
					if (enforce && write.original.category === 'interpreter_eval') {
						// Inline code (`python -c`, `node -e`, …) can write to arbitrary
						// files whose targets are not statically knowable. The OPAQUE
						// classes (PowerShell -EncodedCommand, nested script blocks,
						// dynamic `&`/IEX invocation — the writes WITHOUT the
						// capability flag) stay blanket-blocked: their payloads cannot
						// be inspected at all.
						// #3347/#1902 SCOPE-GATED ROUTING for the inspectable
						// capability class (detectInterpreterEval): read-only /
						// dedicated-tool-only roles route through file authority at
						// the eval's working directory (the denial names the role),
						// and agents WITH a declared scope route through the same
						// universal-deny/authority/declared-scope checks as any
						// other write, with the cd-tracked working directory as the
						// target — an in-scope cwd admits the eval, an out-of-scope
						// one rejects with the declared-scope error. Scope-less
						// write-capable roles (architect, reviewer, the lenient
						// general/build/plan class) KEEP the fail-closed block: no
						// scope exists to verify the eval's unbounded write
						// capability against (#3347 AC3 keeps the eval-block pins
						// green; widening for orchestrator roles is the issue's open
						// maintainer decision).
						// #3491 W1: a WITHDRAWN eval (unresolved marker — the
						// directory-state walk could not stand behind any working
						// directory) denies BEFORE the routing above and before any
						// `evalDirectory ?? shellDirectory` fallback.
						if (
							write.original.capability === true &&
							write.unresolved !== true &&
							(isImmutableNonWriter ||
								(declaredScope !== null &&
									declaredScope !== undefined &&
									declaredScope.length > 0))
						) {
							enforceWriteAuthorization(write.evalDirectory ?? shellDirectory, {
								writeOperator: write.original.operator,
							});
							continue;
						}
						throw new ShellWriteBlockedError(
							`BLOCKED: ${write.original.operator} evaluates inline code whose write targets cannot be verified against the declared scope — rejecting for safety. Write files with the write/edit tools or a checked-in script, and invoke installed tools directly (e.g. \`pytest\`, \`ruff\`) instead of an inline \`python -c\` / \`node -e\` eval. If the intent is read-only (field/record extraction), use the \`grep\` or \`read\` tool on the input and parse the field from the returned record client-side — that route needs no write authority.`,
							{ writeOperator: write.original.operator },
						);
					}
					// #3120 LEG 3b: a patch_apply write whose RESOLUTION produced no
					// targets — stdin patch, unsupported option (the detector's
					// closed set), or an unreadable/undecodable patch — arrives as
					// this null-path entry (the resolver expands named targets into
					// ordinary resolved writes). Fail closed: never authorize blind.
					if (
						enforce &&
						write.original.category === 'patch_apply' &&
						write.resolvedPath === null
					) {
						throw new ShellWriteBlockedError(
							`BLOCKED: ${write.original.operator} modifies files whose targets cannot be statically verified (stdin patch, unsupported option, or unreadable patch) — rejecting for safety. Apply the patch with an explicit patch file and supported options, or use the write/edit tools.`,
							{ writeOperator: write.original.operator },
						);
					}
					// A concrete redirect/builtin target that resolved to null because it
					// uses a shell variable or command substitution ($VAR, $(cmd)) —
					// genuinely unverifiable, so keep failing closed. Observe mode
					// skips this write target; the aggregate lease candidate below
					// is not remembered (targets must be provable, issue #2664).
					if (enforce) {
						// #3491 W8 final-critic advisory: for a brace-refused
						// dynamic write the message renders the user's SOURCE
						// word (`src/{a..e}`, `src/{a,$(echo b)}`) — the branch
						// text the expansion would substitute was never typed
						// verbatim.
						// #3568 review F-10: the user's SOURCE word is untrusted
						// text — sanitize control characters and bound its length
						// before it reaches the operator-facing denial.
						// FB-017 (#3689 review): an ABSOLUTE-shaped source word
						// (POSIX /, drive C:/ or C:\, UNC \\) additionally goes
						// through redactPath so a home/profile prefix renders
						// folded like the sibling SCOPE_VIOLATION sink — the
						// xargs arm stores the raw verb word and
						// `xargs /home/alice/bin/cp` used to leak the profile
						// path. RELATIVE words (the #3491 source-word rendering
						// contract, `src/{a,../esc}`, `src/ok.txt`) stay
						// BYTE-VERBATIM: redactPath normalizes separators and
						// broke the slash-shaped pins (CI-equivalent importers
						// brace-3491/brace-sites-3491/launcher-3616).
						const dynamicRawWord =
							write.original.path ?? write.original.dynamicSourceWord ?? '';
						const dynamicTargetLabel = sanitizeDiagnosticText(
							/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(dynamicRawWord)
								? redactPath(dynamicRawWord)
								: dynamicRawWord,
							160,
						);
						// #3616 D14 (item 15): class-accurate deny reasons. The
						// origin is set at the DECISION SITE when the write record
						// carries one (loop withdrawal, directory-state
						// withdrawal, wrapper-chdir backstop); tilde is derived
						// here (textual); everything else keeps the legacy
						// dynamic-text wording.
						const originText = write.original.path ?? '';
						// #3616 feedback round (PR #3651 review PRR-006): when the
						// denial command carries the withdrawal-rewrite sentinel,
						// the write came from a wrapper-chdir withdrawal (sudo
						// -D/-i, env -C) whose rewrite re-derived the record —
						// a generic directory-withdrawal stamp here would name
						// popd/cd -/reassignment, which the shape does not have.
						const origin =
							write.original.denialOrigin === 'directory-withdrawal' &&
							preprocessed.command.includes('$__swarm_unresolved_chdir')
								? 'wrapper-chdir'
								: (write.original.denialOrigin ??
									(originText === '~' || originText.startsWith('~/')
										? 'tilde'
										: 'dynamic-text'));
						const originReason: Record<string, string> = {
							tilde:
								'tilde target expands against the invoking user home directory — not statically resolvable',
							'loop-landing':
								'the loop landing directory is unresolved (withdrawn loop state) — rejecting for safety',
							'directory-withdrawal':
								'the directory context was withdrawn (popd/cd -/reassignment) — rejecting for safety',
							'wrapper-chdir':
								'wrapper chdir context could not be resolved (sudo -D/-i, env -C) — rejecting for safety',
							'unverifiable-path':
								'could not be verified on the filesystem (symlink resolution failed or exceeded the link-hop limit) — rejecting for safety',
							'dynamic-text':
								'cannot be statically resolved (shell variable or command substitution) — rejecting for safety',
						};
						throw new ShellWriteBlockedError(
							`BLOCKED: bash/shell write to a dynamic path target${
								dynamicTargetLabel ? ` "${dynamicTargetLabel}"` : ''
							} that ${originReason[origin] ?? originReason['dynamic-text']}`,
							{ writeOperator: write.original.operator },
						);
					}
					// Observe mode: an unprovable target cannot participate in
					// exact-bound lease bookkeeping — skip it (issue #2664).
					continue;
				}

				// #3347: the universal-deny → authority → declared-scope tail now
				// lives in the shared enforceWriteAuthorization closure (defined
				// above the loop) so routed capability evals and resolved writes
				// produce byte-identical message shapes. PR #3456: a tagged bare
				// rmdir carries its declared-scope exemption through the same
				// closure (opts thread), so both features share one check order.
				if (
					enforceWriteAuthorization(write.resolvedPath, {
						exemptEmptyDirectoryRemoval:
							write.original.emptyDirectoryRemoval === true,
						writeOperator: write.original.operator,
					}) === 'lenient'
				) {
					continue;
				}
				if (isCoder && session?.currentTaskId) {
					const writeBinding = hoistedWriteBinding;
					if (
						writeBinding?.activation === 'active' &&
						writeBinding.parentOwnerSessionId &&
						writeBinding.parentCallId
					) {
						const relativeTarget = path
							.relative(
								path.resolve(shellDirectory),
								path.resolve(shellDirectory, write.resolvedPath),
							)
							.replace(/\\/g, '/');
						const routed = recordReviewerScopeGenerationFile({
							parentSessionID: writeBinding.parentOwnerSessionId,
							taskId: writeBinding.taskId,
							coderCallID: writeBinding.parentCallId,
							file: relativeTarget,
						});
						if (routed) {
							rememberReviewerScopeWrite?.({
								callID,
								parentSessionID: writeBinding.parentOwnerSessionId,
								taskId: writeBinding.taskId,
								coderCallID: writeBinding.parentCallId,
								file: relativeTarget,
							});
						}
					}
				}
			}
			if (isCoder && session?.currentTaskId) {
				const binding = enforce
					? resolveActiveScopeBinding(sessionID)
					: resolveActiveScopeBindingObserving(sessionID);
				if (binding) {
					rememberScopeLeaseCandidate?.({
						callID,
						sessionID,
						tool,
						directory: shellDirectory,
						binding,
						targets: resolvedWrites.flatMap((write) =>
							write.resolvedPath === null
								? []
								: [path.resolve(shellDirectory, write.resolvedPath)],
						),
						args,
					});
				}
			}
		} finally {
			// #3616 D9 (review round 1): the reset MUST run on every exit path —
			// the parse gate and every write-authorization throw above occur with
			// the override set; a bare sequential reset leaked the flag on those
			// exceptions.
			setDetectionOptionsOverride(null);
		}
	}

	/**
	 * True when the command's first word is bwrap (bare name or a /bin,
	 * /usr/bin or /usr/local/bin path), optionally behind `exec`/`env` (also
	 * /bin/env, /usr/bin/env) with env options or VAR=value assignments, so
	 * wrapping it would nest two sandboxes. Wrappers such as sudo, command,
	 * `env -u VAR`, env values containing whitespace, shells (`sh -c`),
	 * `cd x && bwrap` and pipelines are NOT detected here; they continue
	 * through the rest of the pipeline (normally the wrap, where they fail at
	 * runtime as before).
	 */
	function isSandboxWrapperInvocation(raw: string): boolean {
		const head = raw.replace(
			/^\s*(?:(?:exec|(?:\/(?:usr\/)?bin\/)?env)(?:\s+(?:-\S+|[A-Za-z_]\w*=\S*))*\s+)*/,
			'',
		);
		return /^(?:\/(?:usr\/(?:local\/)?)?bin\/)?bwrap(?:\s|$)/.test(head);
	}

	/**
	 * OS-native sandbox wrapper for bash/shell commands.
	 */
	async function applySandboxExecution(
		sessionID: string,
		callID: string,
		tool: string,
		args: unknown,
		agent: string,
		command: string,
		auditEnabled: boolean,
	): Promise<void> {
		if (tool !== 'bash' && tool !== 'shell') return;

		const toolArgs = args as Record<string, unknown> | undefined;
		const rawCommand =
			typeof toolArgs?.command === 'string' ? toolArgs.command.trim() : '';
		if (!rawCommand || !toolArgs) return;
		const executor = await getSandboxExecutor();
		const sandboxConfig = cfg.sandbox;
		const originalCommandHash = hashArgs({ command: rawCommand });
		const commandIdentity = `cmd=${originalCommandHash}`;
		const assessment = await assessSandboxEnforcement(
			sandboxConfig
				? {
						mode: sandboxConfig.mode,
						require_filesystem: sandboxConfig.require_filesystem,
						require_network: sandboxConfig.require_network,
						require_process: sandboxConfig.require_process,
						network_mode: sandboxConfig.network_mode,
						network_allowlist: sandboxConfig.network_allowlist,
						writable_roots: sandboxConfig.writable_roots,
					}
				: undefined,
		);
		const capabilityIdentity = `cap=${assessment.capability.identity}`;
		const recordOutcome = (
			outcome: Omit<
				import('../../sandbox/skip-state').SandboxWrapOutcome,
				| 'sessionID'
				| 'callID'
				| 'originalCommandHash'
				| 'originalCommand'
				| 'assessmentCacheKey'
				| 'executorMechanism'
				| 'capabilityMechanism'
			>,
		): void =>
			recordSandboxWrapOutcome({
				...outcome,
				sessionID,
				callID,
				originalCommandHash,
				originalCommand: rawCommand,
				assessmentCacheKey: assessment.cacheKey,
				executorMechanism: executor?.mechanism ?? 'none',
				capabilityMechanism: assessment.capability.mechanism,
			});
		const clearRecordedOutcome = (): void => {
			clearSandboxWrapOutcome(sessionID, callID);
		};
		if (sandboxConfig?.mode === 'required') {
			const assessmentSupported = assessment.supported !== false;
			const assessmentUnsupported = assessment.unsupported ?? [];
			const missing =
				!executor || !executor.isAvailable()
					? ['executor']
					: assessment.missing;
			if (
				!executor ||
				!executor.isAvailable() ||
				!assessmentSupported ||
				!assessment.satisfied
			) {
				const missingOrUnsupported = assessmentSupported
					? missing.join(', ')
					: assessmentUnsupported.join(', ');
				const skipReason =
					missing[0] === 'executor'
						? `required sandbox executor unavailable [${commandIdentity} ${capabilityIdentity}]`
						: !assessmentSupported
							? `required sandbox policy unsupported (${missingOrUnsupported}) [${commandIdentity} ${capabilityIdentity}]`
							: `required sandbox capability unsatisfied (${missingOrUnsupported}) [${commandIdentity} ${capabilityIdentity}]`;
				recordOutcome({
					finalCommandHash: originalCommandHash,
					wrapped: false,
					capabilityIdentity: assessment.capability.identity,
					reason: skipReason,
				});
				clearRecordedOutcome();
				void appendGuardrailDecision(
					{
						type: 'sandbox_skip',
						ts: new Date().toISOString(),
						sessionID,
						agent,
						tool,
						command,
						executorMechanism: executor?.mechanism ?? 'none',
						skipReason,
					},
					{ directory: effectiveDirectory, enabled: auditEnabled },
				);
				throw new Error(
					`[sandbox] BLOCKED: Required sandbox policy unsatisfied (${missingOrUnsupported}). [${commandIdentity} ${capabilityIdentity}] Command will not be executed unsandboxed.`,
				);
			}
		}

		if (!executor || !executor.isAvailable()) {
			recordOutcome({
				finalCommandHash: originalCommandHash,
				wrapped: false,
				capabilityIdentity: assessment.capability.identity,
				reason: 'executor not available',
			});
			if (!hasWarnedSandboxUnavailable) {
				hasWarnedSandboxUnavailable = true;
				// Issue #2475: unsandboxed execution in advisory mode is a
				// security-relevant downgrade — always visible, not debug-gated.
				criticalWarn(
					'[guardrails] sandbox executor unavailable; shell commands will run unsandboxed. Run /swarm diagnose for details.',
				);
			}
			void appendGuardrailDecision(
				{
					type: 'sandbox_skip',
					ts: new Date().toISOString(),
					sessionID,
					agent,
					tool,
					command,
					executorMechanism: executor?.mechanism ?? 'none',
					skipReason: 'executor not available',
				},
				{ directory: effectiveDirectory, enabled: auditEnabled },
			);
			return;
		}

		const declaredPaths = resolveDeclaredScope(sessionID, !enforcePolicy);
		if (!declaredPaths || declaredPaths.length === 0) {
			recordOutcome({
				finalCommandHash: originalCommandHash,
				wrapped: false,
				capabilityIdentity: assessment.capability.identity,
				reason: 'no declared scope',
			});
			if (sandboxConfig?.mode === 'required') {
				clearRecordedOutcome();
				throw new Error(
					'[sandbox] BLOCKED: Required sandbox policy needs a declared writable scope; command will not execute unsandboxed.',
				);
			}
			return;
		}

		// Issue #2002: these become the filesystem paths the OS sandbox is allowed
		// to touch. For a lane command they must be lane-rooted, or the sandbox is
		// granted project-root paths the command will never write and denied the
		// lane paths it actually needs.
		const resolved = resolveScopePaths(
			declaredPaths,
			sessionWorkspaceDirectory(sessionID),
		);
		const configuredWritableRoots = resolveScopePaths(
			sandboxConfig?.writable_roots ?? [],
			sessionWorkspaceDirectory(sessionID),
		);
		if (configuredWritableRoots.rejected.length > 0) {
			recordOutcome({
				finalCommandHash: originalCommandHash,
				wrapped: false,
				capabilityIdentity: assessment.capability.identity,
				reason: `configured writable_roots rejected (${configuredWritableRoots.rejected.map((item) => item.path).join(', ')})`,
			});
			if (sandboxConfig?.mode === 'required') {
				clearRecordedOutcome();
				throw new Error(
					'[sandbox] BLOCKED: Required sandbox policy contains writable_roots outside the session workspace; command will not execute unsandboxed.',
				);
			}
			return;
		}
		if (resolved.paths.length === 0) {
			recordOutcome({
				finalCommandHash: originalCommandHash,
				wrapped: false,
				capabilityIdentity: assessment.capability.identity,
				reason: 'resolved scope empty',
			});
			if (sandboxConfig?.mode === 'required') {
				clearRecordedOutcome();
				throw new Error(
					'[sandbox] BLOCKED: Required sandbox policy resolved no writable scope; command will not execute unsandboxed.',
				);
			}
			return;
		}
		const writablePaths = [
			...new Set([...resolved.paths, ...configuredWritableRoots.paths]),
		];

		// A command that already invokes bwrap would be wrapped in a second
		// bwrap, and the inner one fails with "No permissions to create new
		// namespace" (a user namespace cannot be created inside the outer
		// sandbox). Agents do this because the wrapped command is what the host
		// stores as their own tool input, so they copy it. Refuse it with the
		// remedy instead of running a command that can only fail. Placed after
		// every early return above, so it fires only when this call really is
		// about to be wrapped, and only for the Bubblewrap executor.
		if (
			normalizeSandboxMechanism(executor.mechanism) === 'bubblewrap' &&
			isSandboxWrapperInvocation(rawCommand)
		) {
			recordOutcome({
				finalCommandHash: originalCommandHash,
				wrapped: false,
				capabilityIdentity: assessment.capability.identity,
				reason: 'command already invokes the sandbox wrapper',
			});
			clearRecordedOutcome();
			throw new Error(
				`[sandbox] BLOCKED: the command already invokes bwrap. Every bash call is sandboxed by the harness (${executor.mechanism}); a nested wrapper fails with "No permissions to create new namespace". Re-issue the plain command without the bwrap prefix.`,
			);
		}
		// The read-only root is canonicalized like the scope paths
		// (scope-resolver realpaths them), so a symlinked checkout mounts the
		// workspace at the same real path as its writable scope binds.
		const workspaceRoot = sessionWorkspaceDirectory(sessionID);
		let readonlyWorkspaceRoot = workspaceRoot;
		try {
			readonlyWorkspaceRoot = fs.realpathSync(workspaceRoot);
		} catch {
			// The workspace could not be canonicalized; keep the logical path.
			// Reachable when an in-memory `declaredCoderScope` outlives a
			// deleted or moved workspace — `resolveDeclaredScope` returns that
			// scope with no disk check once `currentTaskId` is null (task-evidence
			// invalidation nulls it without clearing the scope), and the scope
			// resolver treats an unresolvable path as a warning rather than a
			// rejection. The fallback is safe: wrapCommand only builds a string,
			// so bwrap fails at runtime with `Can't find source path` and the
			// command does not run. It is neither a wrap-time error nor counted by
			// the sandbox circuit, which arms only when wrapCommand itself throws,
			// and nothing runs unsandboxed.
		}

		try {
			// Issues #2236 F6b / #2259 / #2475 / #2590: bake every PLUGIN-OWNED
			// executor's declared env hardening into the wrapped command via
			// wrapCommand's 4th parameter:
			//   - macOS sandbox-exec applies the overrides inside the wrapped
			//     bash command (unset/export before the user command) — SBPL
			//     cannot mutate the sandboxed process's environment, and its
			//     non-existent setenv/unsetenv ops made every profile
			//     unparseable until #2590 removed that emission.
			//   - Windows native-runner policies carry strings in env_overrides
			//     and nulls in env_unsets (removed from the allowlist); the
			//     runner's managed PATH/TEMP/TMP rewrites keep ordinary commands
			//     working while the parent's verbatim values never pass through.
			//   - Windows powershell-wrapper applies overrides first, then its
			//     own scoped TEMP/safe PATH assignments.
			//   - Linux Bubblewrap declares {} (bwrap enforces via CLI flags),
			//     so the pass-through is a no-op for it today.
			// Host-equivalent executors (issue #1875) are deliberately NOT
			// queried: when the host wrapper owns the environment, the plugin
			// must not ask for env overrides at all — the throw-probe test in
			// guardrails-sandbox-circuit.test.ts pins that contract.
			const envOverrides = pluginOwnsExecutorEnv(executor.mechanism)
				? executor.getEnvOverrides()
				: undefined;
			const wrappedCommand = executor.wrapCommand(
				rawCommand,
				writablePaths,
				undefined,
				envOverrides,
				{
					network_mode: sandboxConfig?.network_mode ?? 'off',
					network_allowlist: sandboxConfig?.network_allowlist ?? [],
					writable_roots: configuredWritableRoots.paths,
					// The whole session workspace is readable inside the sandbox;
					// only the scope paths above are writable. Without this a
					// coder could not load the modules its tests exercise.
					readonly_roots: [readonlyWorkspaceRoot],
				},
			);
			if (wrappedCommand.trim() === rawCommand) {
				recordOutcome({
					finalCommandHash: originalCommandHash,
					wrapped: false,
					capabilityIdentity: assessment.capability.identity,
					reason: 'sandbox wrapper returned the original command unchanged',
				});
				clearRecordedOutcome();
				throw new Error(
					`[sandbox] BLOCKED: ${executor.mechanism} returned the original command unchanged. [${commandIdentity} ${capabilityIdentity}] Command will not be executed unsandboxed.`,
				);
			}
			if (
				normalizeSandboxMechanism(executor.mechanism) !==
				normalizeSandboxMechanism(assessment.capability.mechanism)
			) {
				recordOutcome({
					finalCommandHash: originalCommandHash,
					wrapped: false,
					capabilityIdentity: assessment.capability.identity,
					reason:
						'sandbox executor mechanism no longer matches the assessed capability',
				});
				clearRecordedOutcome();
				throw new Error(
					`[sandbox] BLOCKED: sandbox executor mechanism drifted from the assessed capability (${executor.mechanism} != ${assessment.capability.mechanism}). [${commandIdentity} ${capabilityIdentity}]`,
				);
			}
			toolArgs.command = wrappedCommand;
			recordOutcome({
				finalCommandHash: hashArgs({ command: wrappedCommand }),
				wrapped: true,
				capabilityIdentity: assessment.capability.identity,
				reason: 'wrapped',
			});
			markToolExecutionSandboxWrapped(sessionID, callID);

			void appendGuardrailDecision(
				{
					type: 'sandbox_wrap',
					ts: new Date().toISOString(),
					sessionID,
					agent,
					tool,
					command: rawCommand,
					executorMechanism: executor.mechanism,
				},
				{ directory: effectiveDirectory, enabled: auditEnabled },
			);
		} catch (err) {
			recordOutcome({
				finalCommandHash: originalCommandHash,
				wrapped: false,
				capabilityIdentity: assessment.capability.identity,
				reason: err instanceof Error ? err.message : String(err),
			});
			clearRecordedOutcome();
			forgetToolExecution(sessionID, callID);
			const message =
				`[sandbox] BLOCKED: Failed to wrap command with ${executor.mechanism}: ${err}. ` +
				'Command will not be executed unsandboxed.';
			const circuit = recordNonTransientFailure(
				sessionID,
				'sandbox_wrapper_failure',
				message,
				{ tool, args: { command: rawCommand }, armAttempt: true },
			);
			if (circuit?.hardStop) {
				throw new Error(nonTransientHardStopMessage(circuit));
			}
			throw new Error(message);
		}
	}

	/**
	 * Checks gate limits (hard limits, idle timeout, soft warnings).
	 */
	async function checkGateLimits(params: {
		sessionID: string;
		window: InvocationWindow;
		agentConfig: GuardrailsConfig;
		elapsedMinutes: number;
		repetitionCount: number;
	}): Promise<void> {
		const { sessionID, window, agentConfig, elapsedMinutes, repetitionCount } =
			params;

		if (
			agentConfig.max_tool_calls > 0 &&
			window.toolCalls >= agentConfig.max_tool_calls
		) {
			await recordPrReviewBudgetExhaustion(
				effectiveDirectory,
				sessionID,
				'tool_calls',
			);
			window.hardLimitHit = true;
			telemetry.hardLimitHit(
				sessionID,
				window.agentName,
				'tool_calls',
				window.toolCalls,
			);
			warn('Circuit breaker: tool call limit hit', {
				sessionID,
				agentName: window.agentName,
				invocationId: window.id,
				windowKey: `${window.agentName}:${window.id}`,
				resolvedMaxCalls: agentConfig.max_tool_calls,
				currentCalls: window.toolCalls,
			});
			throw new Error(
				`🛑 LIMIT REACHED: Tool calls exhausted (${window.toolCalls}/${agentConfig.max_tool_calls}). Finish the current operation and return your progress summary.`,
			);
		}

		if (
			agentConfig.max_duration_minutes > 0 &&
			elapsedMinutes >= agentConfig.max_duration_minutes
		) {
			await recordPrReviewBudgetExhaustion(
				effectiveDirectory,
				sessionID,
				'duration',
			);
			window.hardLimitHit = true;
			telemetry.hardLimitHit(
				sessionID,
				window.agentName,
				'duration',
				elapsedMinutes,
			);
			warn('Circuit breaker: duration limit hit', {
				sessionID,
				agentName: window.agentName,
				invocationId: window.id,
				windowKey: `${window.agentName}:${window.id}`,
				resolvedMaxMinutes: agentConfig.max_duration_minutes,
				elapsedMinutes: Math.floor(elapsedMinutes),
			});
			throw new Error(
				`🛑 LIMIT REACHED: Duration exhausted (${Math.floor(elapsedMinutes)}/${agentConfig.max_duration_minutes} min). Finish the current operation and return your progress summary.`,
			);
		}

		if (repetitionCount >= agentConfig.max_repetitions) {
			window.hardLimitHit = true;
			telemetry.hardLimitHit(
				sessionID,
				window.agentName,
				'repetition',
				repetitionCount,
			);
			throw new Error(
				`🛑 LIMIT REACHED: Repeated the same tool call ${repetitionCount} times. This suggests a loop. Return your progress summary.`,
			);
		}

		if (window.consecutiveErrors >= agentConfig.max_consecutive_errors) {
			window.hardLimitHit = true;
			telemetry.hardLimitHit(
				sessionID,
				window.agentName,
				'consecutive_errors',
				window.consecutiveErrors,
			);
			throw new Error(
				`🛑 LIMIT REACHED: ${window.consecutiveErrors} consecutive tool errors detected. Return your progress summary with details of what went wrong. Run /swarm reset-session to clear the circuit breaker without restarting your session.`,
			);
		}

		// Check IDLE timeout
		const idleMinutes = (Date.now() - window.lastSuccessTimeMs) / 60000;
		if (idleMinutes >= agentConfig.idle_timeout_minutes) {
			window.hardLimitHit = true;
			telemetry.hardLimitHit(
				sessionID,
				window.agentName,
				'idle_timeout',
				idleMinutes,
			);
			warn('Circuit breaker: idle timeout hit', {
				sessionID,
				agentName: window.agentName,
				invocationId: window.id,
				windowKey: `${window.agentName}:${window.id}`,
				idleTimeoutMinutes: agentConfig.idle_timeout_minutes,
				idleMinutes: Math.floor(idleMinutes),
			});
			throw new Error(
				`🛑 LIMIT REACHED: No successful tool call for ${Math.floor(idleMinutes)} minutes (idle timeout: ${agentConfig.idle_timeout_minutes} min). This suggests the agent may be stuck. Return your progress summary.`,
			);
		}

		// Check SOFT limits (only if warning not already issued)
		if (!window.warningIssued) {
			const toolPct =
				agentConfig.max_tool_calls > 0
					? window.toolCalls / agentConfig.max_tool_calls
					: 0;
			const durationPct =
				agentConfig.max_duration_minutes > 0
					? elapsedMinutes / agentConfig.max_duration_minutes
					: 0;
			const repPct = repetitionCount / agentConfig.max_repetitions;
			const errorPct =
				window.consecutiveErrors / agentConfig.max_consecutive_errors;

			const reasons: string[] = [];
			if (
				agentConfig.max_tool_calls > 0 &&
				toolPct >= agentConfig.warning_threshold
			) {
				reasons.push(
					`tool calls ${window.toolCalls}/${agentConfig.max_tool_calls}`,
				);
			}
			if (durationPct >= agentConfig.warning_threshold) {
				reasons.push(
					`duration ${Math.floor(elapsedMinutes)}/${agentConfig.max_duration_minutes} min`,
				);
			}
			if (repPct >= agentConfig.warning_threshold) {
				reasons.push(
					`repetitions ${repetitionCount}/${agentConfig.max_repetitions}`,
				);
			}
			if (errorPct >= agentConfig.warning_threshold) {
				reasons.push(
					`errors ${window.consecutiveErrors}/${agentConfig.max_consecutive_errors}`,
				);
			}

			if (reasons.length > 0) {
				window.warningIssued = true;
				window.warningReason = reasons.join(', ');
			}
		}
	}

	/**
	 * Handles delegated write tracking and coder delegation reset.
	 * MUST be called first — before any exemptions.
	 */
	function handleDelegatedWriteTracking(
		sessionID: string,
		tool: string,
		args: unknown,
	): void {
		const currentSession = swarmState.agentSessions.get(sessionID);
		if (!currentSession?.delegationActive && isArchitect(sessionID)) {
			const coderDelegArgs = args as Record<string, unknown> | undefined;
			const coderDeleg = isAgentDelegation(tool, coderDelegArgs);
			if (coderDeleg.isDelegation && coderDeleg.targetAgent === 'coder') {
				const coderSession = swarmState.agentSessions.get(sessionID);
				if (coderSession) {
					const taskId =
						coderSession.currentTaskId ??
						coderSession.lastCoderDelegationTaskId ??
						`${sessionID}:unknown`;
					coderSession.currentTaskId = taskId;
					resetModifiedFilesForTask(coderSession, taskId);
					if (!coderSession.revisionLimitHit) {
						coderSession.coderRevisions = 0;
					}
				}
			}
		}
	}

	/**
	 * Detects if a tool call is an agent delegation.
	 */
	function isAgentDelegation(
		toolName: string,
		args: unknown,
	): { isDelegation: boolean; targetAgent: string | null } {
		if (!isTaskToolId(toolName)) {
			return { isDelegation: false, targetAgent: null };
		}

		const argsObj = args as Record<string, unknown> | undefined;
		if (!argsObj) {
			return { isDelegation: false, targetAgent: null };
		}

		const subagentType = argsObj.subagent_type;
		if (typeof subagentType === 'string') {
			return {
				isDelegation: true,
				targetAgent: stripKnownSwarmPrefix(subagentType),
			};
		}

		return { isDelegation: false, targetAgent: null };
	}

	/**
	 * Detects and breaks delegation loops for native task tool calls.
	 * The host's tool id is lowercase `task` (issue #2507 / HOOKS-2); the
	 * shared normalizer also strips namespace prefixes, so the legacy
	 * capitalised spelling keeps working.
	 */
	function handleLoopDetection(
		sessionID: string,
		tool: string,
		args: unknown,
	): void {
		if (!isTaskToolId(tool)) return;

		const loopArgs = args as Record<string, unknown> | undefined;
		const loopResult = detectLoop(sessionID, tool, loopArgs);

		if (loopResult.count >= 5) {
			throw new Error(
				`CIRCUIT BREAKER: Delegation loop detected (${loopResult.count} identical patterns). Further identical delegations are blocked. Diagnose or rescope the task before retrying.`,
			);
		} else if (loopResult.count >= 3 && loopResult.count < 5) {
			const agentName =
				typeof loopArgs?.subagent_type === 'string'
					? loopArgs.subagent_type
					: 'agent';
			const loopSession = swarmState.agentSessions.get(sessionID);
			if (loopSession) {
				const loopPattern = loopResult.pattern;
				const modifiedFiles = loopSession.currentTaskId
					? getModifiedFilesForTask(loopSession, loopSession.currentTaskId)
					: [];
				const accomplishmentSummary =
					modifiedFiles.length > 0
						? `Modified ${modifiedFiles.length} file(s): ${modifiedFiles.slice(0, 3).join(', ')}${modifiedFiles.length > 3 ? '...' : ''}`
						: 'No files modified yet';

				const alternativeSuggestions: Record<string, string> = {
					coder:
						'Try a different task spec, simplify the constraint, or escalate to user',
					reviewer: 'Try a different review dimension or escalate to user',
					test_engineer: 'Run a specific test file with targeted scope',
					explorer: 'Narrow the search scope or check a specific file directly',
				};
				const cleanAgent = stripKnownSwarmPrefix(agentName).toLowerCase();
				const suggestion =
					alternativeSuggestions[cleanAgent] ??
					'Try a different agent, different instructions, or escalate to the user';

				loopSession.loopWarningPending = {
					agent: agentName,
					message: [
						`LOOP DETECTED: Pattern "${loopPattern}" repeated 3 times.`,
						`Agent: ${agentName}`,
						`Accomplished: ${accomplishmentSummary}`,
						`Suggested action: ${suggestion}`,
						`If still stuck after trying alternatives, escalate to the user.`,
					].join('\n'),
					timestamp: Date.now(),
				};
			}
		}
	}

	/**
	 * Blocks full test suite execution without a specific file argument.
	 */
	function handleTestSuiteBlocking(tool: string, args: unknown): void {
		if (tool !== 'bash' && tool !== 'shell') return;

		const bashArgs = args as Record<string, unknown> | undefined;
		const cmd = (
			typeof bashArgs?.command === 'string' ? bashArgs.command : ''
		).trim();
		const testRunnerPrefixPattern =
			/^(bun\s+test|npm\s+test|npx\s+vitest|bunx\s+vitest)\b/;
		if (testRunnerPrefixPattern.test(cmd)) {
			const tokens = cmd.split(/\s+/);
			const runnerTokenCount =
				tokens[0] === 'npx' || tokens[0] === 'bunx' ? 3 : 2;
			const remainingTokens = tokens.slice(runnerTokenCount);
			const hasFileArg = remainingTokens.some(
				(token) =>
					token.length > 0 &&
					!token.startsWith('-') &&
					(token.includes('/') ||
						token.includes('\\') ||
						token.endsWith('.ts') ||
						token.endsWith('.js') ||
						token.endsWith('.tsx') ||
						token.endsWith('.jsx') ||
						token.endsWith('.mts') ||
						token.endsWith('.mjs')),
			);
			if (!hasFileArg) {
				throw new Error(
					'BLOCKED: Full test suite execution is not allowed in-session. Run a specific test file instead: bun test path/to/file.test.ts',
				);
			}
		}
	}

	/**
	 * Collects every patch-payload field that an apply_patch / patch tool
	 * invocation might carry.
	 */
	function extractAllPatchPayloads(args: unknown): string[] {
		const toolArgs = args as Record<string, unknown> | undefined;
		if (!toolArgs) return [];
		const out: string[] = [];
		for (const key of PATCH_PAYLOAD_KEYS) {
			const v = toolArgs[key];
			if (typeof v === 'string' && v.length > 0) out.push(v);
		}
		const cmd = toolArgs.cmd;
		if (Array.isArray(cmd)) {
			for (const entry of cmd) {
				if (typeof entry === 'string' && entry.length > 0) out.push(entry);
			}
		}
		return out;
	}

	/**
	 * Builds a regex alternation from the registry-derived human-only command
	 * set. Longer alternatives are listed first to avoid partial prefix matches
	 * (e.g. "acknowledge-spec-drift" before "acknowledge").
	 */
	function getHumanOnlyAlternation(): string {
		return [...HUMAN_ONLY_SWARM_COMMANDS]
			.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
			.sort((a, b) => b.length - a.length)
			.join('|');
	}

	/**
	 * Returns true if any of the apply_patch / patch payloads contain an
	 * invocation of a human-only swarm CLI subcommand.
	 */
	function patchPayloadHasHumanOnlyInvocation(args: unknown): boolean {
		const payloads = extractAllPatchPayloads(args);
		if (payloads.length === 0) return false;
		const alternation = getHumanOnlyAlternation();
		const re = new RegExp(
			`\\bopencode-swarm\\b[\\s\\S]*?\\brun\\s+(${alternation})\\b`,
			'i',
		);
		return payloads.some((p) => re.test(p));
	}

	/**
	 * Extracts target file paths from apply_patch / swarm_apply_patch / patch tool arguments.
	 * For native apply_patch (no files[] arg), extracts paths from the patch text itself.
	 * For swarm_apply_patch, the files[] arg is required and is the primary source.
	 */
	function extractPatchTargetPaths(tool: string, args: unknown): string[] {
		if (
			tool !== 'apply_patch' &&
			tool !== 'swarm_apply_patch' &&
			tool !== 'patch'
		)
			return [];
		const toolArgs = args as Record<string, unknown> | undefined;

		// For swarm_apply_patch, the files[] arg is the declared scope — include it
		// as the primary source of target paths (it is required by the tool schema).
		// For native apply_patch, files[] may not be present; fall back to patch text.
		const paths = new Set<string>();
		if (Array.isArray(toolArgs?.files)) {
			for (const f of toolArgs.files as unknown[]) {
				if (typeof f === 'string' && f.length > 0 && f !== '/dev/null') {
					paths.add(f);
				}
			}
		}

		// Resolve the patch payload field, preserving the historical precedence
		// (`input` > `patch` > `diff`) before the additional aliases added for
		// issue #2059, and falling back to `cmd[1]` last. `PATCH_PAYLOAD_KEYS`
		// is the single source of truth for the recognized field set, but its
		// declared order is not the legacy precedence, so we check the legacy
		// three explicitly first.
		let patchText: string | undefined;
		for (const key of ['input', 'patch', 'diff'] as const) {
			const v = toolArgs?.[key];
			if (typeof v === 'string') {
				patchText = v;
				break;
			}
		}
		if (patchText === undefined) {
			for (const key of PATCH_PAYLOAD_KEYS) {
				if (key === 'patch' || key === 'input' || key === 'diff') continue;
				const v = toolArgs?.[key];
				if (typeof v === 'string') {
					patchText = v;
					break;
				}
			}
		}
		if (patchText === undefined && Array.isArray(toolArgs?.cmd)) {
			patchText = toolArgs.cmd[1] as string | undefined;
		}
		if (typeof patchText !== 'string') return Array.from(paths);
		if (patchText.length > 1_000_000) {
			throw new Error(
				'WRITE BLOCKED: Patch payload exceeds 1 MB — authority cannot be verified for all modified paths. Split into smaller patches.',
			);
		}
		// #2206: strip a uniform leading indentation block (models emit diffs
		// indented inside fenced/YAML blocks) so the column-0 anchored patterns
		// below resolve the real target paths. A column-0 patch is a byte-identical
		// no-op, so hunk context lines whose file content itself starts with `---`
		// can never gain a phantom match.
		const normalizedPatchText = normalizePatchIndentation(patchText);
		const patchPathPattern = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)/gi;
		const diffPathPattern = /\+\+\+\s+b\/(.+)/gm;
		const gitDiffPathPattern = /^diff --git a\/(.+?) b\/(.+?)$/gm;
		const minusPathPattern = /^---\s+a\/(.+)$/gm;
		const traditionalMinusPattern = /^---\s+([^\s].+?)(?:\t.*)?$/gm;
		const traditionalPlusPattern = /^\+\+\+\s+([^\s].+?)(?:\t.*)?$/gm;
		for (const match of normalizedPatchText.matchAll(patchPathPattern))
			paths.add(match[1].trim());
		for (const match of normalizedPatchText.matchAll(diffPathPattern)) {
			const p = match[1].trim();
			if (p !== '/dev/null') paths.add(p);
		}
		for (const match of normalizedPatchText.matchAll(gitDiffPathPattern)) {
			const aPath = match[1].trim();
			const bPath = match[2].trim();
			if (aPath !== '/dev/null') paths.add(aPath);
			if (bPath !== '/dev/null') paths.add(bPath);
		}
		for (const match of normalizedPatchText.matchAll(minusPathPattern)) {
			const p = match[1].trim();
			if (p !== '/dev/null') paths.add(p);
		}
		for (const match of normalizedPatchText.matchAll(traditionalMinusPattern)) {
			const p = match[1].trim();
			if (p !== '/dev/null' && !p.startsWith('a/') && !p.startsWith('b/'))
				paths.add(p);
		}
		for (const match of normalizedPatchText.matchAll(traditionalPlusPattern)) {
			const p = match[1].trim();
			if (p !== '/dev/null' && !p.startsWith('a/') && !p.startsWith('b/'))
				paths.add(p);
		}
		return Array.from(paths);
	}

	/**
	 * Protects plan state files and detects architect direct writes.
	 */
	function handlePlanAndScopeProtection(
		sessionID: string,
		tool: string,
		args: unknown,
	): void {
		const toolArgs = args as Record<string, unknown> | undefined;
		const targetPath =
			toolArgs?.filePath ??
			toolArgs?.path ??
			toolArgs?.file ??
			toolArgs?.target;

		if (
			tool === 'apply_patch' ||
			tool === 'swarm_apply_patch' ||
			tool === 'patch'
		) {
			if (patchPayloadHasHumanOnlyInvocation(args)) {
				throw new Error(
					'BLOCKED: apply_patch/swarm_apply_patch would introduce a script invoking a human-only swarm CLI subcommand. ' +
						'Present the situation to the user and ask them to run the command themselves.',
				);
			}
		}

		if (typeof targetPath === 'string' && targetPath.length > 0) {
			const resolvedTarget = path
				.resolve(effectiveDirectory, targetPath)
				.toLowerCase();
			const planMdPath = path
				.resolve(effectiveDirectory, '.swarm', 'plan.md')
				.toLowerCase();
			const planJsonPath = path
				.resolve(effectiveDirectory, '.swarm', 'plan.json')
				.toLowerCase();
			if (resolvedTarget === planMdPath || resolvedTarget === planJsonPath) {
				throw new Error(
					'PLAN STATE VIOLATION: Direct writes to .swarm/plan.md and .swarm/plan.json are blocked. ' +
						'plan.md is auto-regenerated from plan.json by PlanSyncWorker. ' +
						'Use save_plan for ALL structural plan changes (adding/removing tasks, updating descriptions, dependencies, or phase names). ' +
						'Use update_task_status() for task status only. ' +
						'Use phase_complete() for phase transitions only.',
				);
			}
			const specStalenessPath = path
				.resolve(effectiveDirectory, '.swarm', 'spec-staleness.json')
				.toLowerCase();
			if (resolvedTarget === specStalenessPath) {
				throw new Error(
					'SPEC_DRIFT_VIOLATION: Direct writes to .swarm/spec-staleness.json are blocked. ' +
						'This file is system-managed and gates plan-mutating tools while spec drift is unresolved. ' +
						'Present the drift to the user and ask them to run /swarm acknowledge-spec-drift.',
				);
			}
			const content =
				toolArgs?.content ??
				toolArgs?.text ??
				toolArgs?.new_string ??
				toolArgs?.newText;
			if (
				typeof content === 'string' &&
				new RegExp(
					`\\bopencode-swarm\\b[\\s\\S]*?\\brun\\s+(${getHumanOnlyAlternation()})\\b`,
					'i',
				).test(content)
			) {
				throw new Error(
					'BLOCKED: write/edit tool would create a script invoking a human-only swarm CLI subcommand. ' +
						'Present the situation to the user and ask them to run the command themselves.',
				);
			}
		}

		if (
			!targetPath &&
			(tool === 'apply_patch' ||
				tool === 'swarm_apply_patch' ||
				tool === 'patch')
		) {
			for (const p of extractPatchTargetPaths(tool, args)) {
				const resolvedP = path.resolve(effectiveDirectory, p);
				const planMdPath = path
					.resolve(effectiveDirectory, '.swarm', 'plan.md')
					.toLowerCase();
				const planJsonPath = path
					.resolve(effectiveDirectory, '.swarm', 'plan.json')
					.toLowerCase();
				const specStalenessPath = path
					.resolve(effectiveDirectory, '.swarm', 'spec-staleness.json')
					.toLowerCase();
				if (
					resolvedP.toLowerCase() === planMdPath ||
					resolvedP.toLowerCase() === planJsonPath
				) {
					throw new Error(
						'PLAN STATE VIOLATION: Direct writes to .swarm/plan.md and .swarm/plan.json are blocked. ' +
							'plan.md is auto-regenerated from plan.json by PlanSyncWorker. ' +
							'Use save_plan for ALL structural plan changes (adding/removing tasks, updating descriptions, dependencies, or phase names). ' +
							'Use update_task_status() for task status only. ' +
							'Use phase_complete() for phase transitions only.',
					);
				}
				if (resolvedP.toLowerCase() === specStalenessPath) {
					throw new Error(
						'SPEC_DRIFT_VIOLATION: Direct writes to .swarm/spec-staleness.json are blocked. ' +
							'This file is system-managed and gates plan-mutating tools while spec drift is unresolved. ' +
							'Present the drift to the user and ask them to run /swarm acknowledge-spec-drift.',
					);
				}
				if (
					isOutsideSwarmDir(p, effectiveDirectory) &&
					(isSourceCodePath(p) || hasTraversalSegments(p))
				) {
					const session = swarmState.agentSessions.get(sessionID);
					if (session) {
						session.architectWriteCount++;
						warn('Architect direct code edit detected via patch tool', {
							tool,
							sessionID,
							targetPath: p,
							writeCount: session.architectWriteCount,
						});
					}
					break;
				}
			}
		}

		if (
			typeof targetPath === 'string' &&
			targetPath.length > 0 &&
			isOutsideSwarmDir(targetPath, effectiveDirectory) &&
			isSourceCodePath(
				path.relative(
					effectiveDirectory,
					path.resolve(effectiveDirectory, targetPath),
				),
			)
		) {
			const session = swarmState.agentSessions.get(sessionID);
			if (session) {
				session.architectWriteCount++;
				warn('Architect direct code edit detected', {
					tool,
					sessionID,
					targetPath,
					writeCount: session.architectWriteCount,
				});

				if (
					session.lastGateFailure &&
					Date.now() - session.lastGateFailure.timestamp < 120_000
				) {
					const failedGate = session.lastGateFailure.tool;
					const failedTaskId = session.lastGateFailure.taskId;
					warn('Self-fix after gate failure detected', {
						failedGate,
						failedTaskId,
						currentTool: tool,
						sessionID,
					});
					session.selfFixAttempted = true;
				}
			}
		}
	}

	/**
	 * Resolves session, checks architect exemptions, initializes invocation window.
	 */
	function resolveSessionAndWindow(sessionID: string): {
		agentConfig: GuardrailsConfig;
		window: InvocationWindow;
	} | null {
		const rawActiveAgent = swarmState.activeAgent.get(sessionID);
		const strippedAgent = rawActiveAgent
			? stripKnownSwarmPrefix(rawActiveAgent)
			: undefined;
		if (strippedAgent === ORCHESTRATOR_NAME) return null;
		if (strippedAgent && isNativeOpencodeAgent(strippedAgent)) return null;

		const existingSession = swarmState.agentSessions.get(sessionID);
		if (existingSession) {
			const sessionAgent = stripKnownSwarmPrefix(existingSession.agentName);
			if (sessionAgent === ORCHESTRATOR_NAME) return null;
			if (isNativeOpencodeAgent(sessionAgent)) return null;
		}

		const agentName =
			swarmState.activeAgent.get(sessionID) ?? ORCHESTRATOR_NAME;
		const session = ensureAgentSession(sessionID, agentName);

		const resolvedName = stripKnownSwarmPrefix(session.agentName);
		if (resolvedName === ORCHESTRATOR_NAME) return null;
		if (isNativeOpencodeAgent(resolvedName)) return null;

		const agentConfig = resolveGuardrailsConfig(cfg, session.agentName);

		if (
			agentConfig.max_duration_minutes === 0 &&
			agentConfig.max_tool_calls === 0
		) {
			return null;
		}

		if (!getActiveWindow(sessionID)) {
			const fallbackAgent =
				swarmState.activeAgent.get(sessionID) ?? session.agentName;
			const stripped = stripKnownSwarmPrefix(fallbackAgent);
			if (stripped !== ORCHESTRATOR_NAME) {
				beginInvocation(sessionID, fallbackAgent);
			}
		}

		const window = getActiveWindow(sessionID);
		if (!window) return null;

		return { agentConfig, window };
	}

	/**
	 * Returns true when agentName is one of opencode's built-in native agents.
	 */
	function isNativeOpencodeAgent(agentName: string): boolean {
		return OPENCODE_NATIVE_AGENTS.has(agentName.toLowerCase() as never);
	}

	/**
	 * Tracks tool calls in the invocation window and computes repetition metrics.
	 */
	function trackToolCall(
		window: InvocationWindow,
		tool: string,
		args: unknown,
	): { repetitionCount: number; elapsedMinutes: number } {
		if (window.hardLimitHit) {
			throw new Error(
				'🛑 CIRCUIT BREAKER: Agent blocked. Hard limit was previously triggered. Stop making tool calls and return your progress summary.',
			);
		}

		window.toolCalls++;

		const hash = hashArgs(args);
		window.recentToolCalls.push({
			tool,
			argsHash: hash,
			timestamp: Date.now(),
		});
		if (window.recentToolCalls.length > 20) {
			window.recentToolCalls.shift();
		}

		let repetitionCount = 0;
		if (window.recentToolCalls.length > 0) {
			const lastEntry =
				window.recentToolCalls[window.recentToolCalls.length - 1];
			for (let i = window.recentToolCalls.length - 1; i >= 0; i--) {
				const entry = window.recentToolCalls[i];
				if (
					entry.tool === lastEntry.tool &&
					entry.argsHash === lastEntry.argsHash
				) {
					repetitionCount++;
				} else {
					break;
				}
			}
		}

		const elapsedMinutes = (Date.now() - window.startedAtMs) / 60000;
		return { repetitionCount, elapsedMinutes };
	}

	// ---- Return the toolBefore handler ----

	return async (
		input: { tool: string; sessionID: string; callID: string },
		output: { args: unknown },
	): Promise<void> => {
		if (enforcePolicy) {
			assertNonTransientCircuitAllowsTool(input.sessionID, {
				tool: input.tool,
				args: output.args,
			});
		}
		// Establish the lazy fallback invocation before recording this tool's
		// before/after correlation. Beginning it later would clear the command we
		// just stored, losing whether a parser error came from the sandbox wrapper.
		const hasKnownSession =
			swarmState.agentSessions.has(input.sessionID) ||
			swarmState.activeAgent.has(input.sessionID);
		const resolvedSessionWindow = hasKnownSession
			? resolveSessionAndWindow(input.sessionID)
			: null;
		const session = swarmState.agentSessions.get(input.sessionID);
		const rawAgentForScope = swarmState.activeAgent.get(input.sessionID);
		const isCoder =
			rawAgentForScope !== undefined &&
			stripKnownSwarmPrefix(rawAgentForScope).toLowerCase() === 'coder';

		// v6.35.1: Runaway output detector — reset counter on any tool call
		consecutiveNoToolTurns.set(input.sessionID, 0);

		// Issue #2063 B5 — execution-stall OBSERVATION. Deliberately the first
		// thing after the runaway-counter reset and BEFORE every guardrails POLICY
		// gate that can throw (`handleLoopDetection`'s CIRCUIT BREAKER,
		// `handleTestSuiteBlocking`, interpreter gating, file authority, …).
		//
		// It is NOT the first throwable thing in this handler:
		// `assertNonTransientCircuitAllowsTool` runs above it. That is deliberate
		// and harmless — a non-transient hard stop is a terminal invocation-owned
		// failure that only a verified new invocation/session can clear
		// (AGENTS.md invariant 9), so there is no retry loop left for an episode
		// to contain, and arming one would be bookkeeping for a session that is
		// already stopped.
		//
		// The spec requires an episode to arm on an ATTEMPTED dispatch even when
		// a later gate denies it — the motivating loop is exactly a `Task` that
		// `delegation-gate` rejects — so the observation cannot sit behind any
		// throw. It never throws itself; the matching DENIAL is a separate call
		// in the handler tail so budget/circuit accounting still runs first
		// (same argument as C3's PRM-hard-stop placement).
		observeExecutionStallToolCall({
			sessionID: input.sessionID,
			tool: input.tool,
			args: output.args,
			callID: input.callID,
			options: executionStallOptions,
		});

		// v6.12: Self-coding detection — MUST be first, before any exemptions
		handleDelegatedWriteTracking(input.sessionID, input.tool, output.args);

		// v6.29: Loop detection for Task tool delegations
		if (enforcePolicy) {
			handleLoopDetection(input.sessionID, input.tool, output.args);
		}

		// Block full test suite execution without file argument.
		// #3320: swarm-only enforcement — scoped to swarm-owned sessions
		// (architect + registered swarm agents). Native agents (build/plan/
		// general) keep their own tool authority; destructive-command,
		// containment, and symlink checks below stay universal.
		if (enforcePolicy && isSwarmOwnedSession(input.sessionID)) {
			handleTestSuiteBlocking(input.tool, output.args);
		}

		const rawShellCommand = (() => {
			const bashArgs = output.args as Record<string, unknown> | undefined;
			return typeof bashArgs?.command === 'string' ? bashArgs.command : '';
		})();

		// Shell audit log
		const normalizedAuditTool = normalizeToolName(input.tool).toLowerCase();
		if (normalizedAuditTool === 'bash' || normalizedAuditTool === 'shell') {
			void appendGuardrailDecision(
				{
					type: 'shell',
					ts: new Date().toISOString(),
					sessionID: input.sessionID,
					agent: (() => {
						const rawAgent = swarmState.activeAgent.get(input.sessionID);
						return rawAgent ? stripKnownSwarmPrefix(rawAgent) : 'unknown';
					})(),
					tool: input.tool,
					command: (() => {
						const bashArgs = output.args as Record<string, unknown> | undefined;
						const rawCmd =
							typeof bashArgs?.command === 'string' ? bashArgs.command : '';
						return redactShellCommand(rawCmd);
					})(),
				},
				{
					directory: effectiveDirectory,
					enabled: shellAuditEnabled,
				},
			);
		}

		// Interpreter gating
		if (enforcePolicy) {
			handleInterpreterGating(input.sessionID, input.tool);
		}

		// Block destructive shell commands
		try {
			if (enforcePolicy) {
				checkDestructiveCommand(input.sessionID, input.tool, output.args);
			}
		} catch (err) {
			const destructiveCategory =
				err instanceof DestructiveCommandBlockedError
					? err.destructiveCategory
					: 'destructive shell command';
			void appendGuardrailDecision(
				{
					type: 'destructive_block',
					ts: new Date().toISOString(),
					sessionID: input.sessionID,
					agent: (() => {
						const rawAgent = swarmState.activeAgent.get(input.sessionID);
						return rawAgent ? stripKnownSwarmPrefix(rawAgent) : 'unknown';
					})(),
					tool: input.tool,
					command: (() => {
						const bashArgs = output.args as Record<string, unknown> | undefined;
						const rawCmd =
							typeof bashArgs?.command === 'string' ? bashArgs.command : '';
						return rawCmd;
					})(),
					destructiveCategory,
				},
				{
					directory: effectiveDirectory,
					enabled: shellAuditEnabled,
				},
			);
			throw err;
		}

		// Shell write scope enforcement. Issue #2664: ALWAYS runs — the
		// observe half (reviewer-scope routing + lease candidate) is mandatory
		// bookkeeping; only the denials inside are enforcement-gated.
		try {
			checkShellWriteScope(
				input.sessionID,
				input.callID,
				input.tool,
				output.args,
				rawShellCommand,
				{ enforce: enforcePolicy },
			);
		} catch (err) {
			const toolArgs = output.args as Record<string, unknown> | undefined;
			// Diagnostics for an in-flight denial must never throw their own
			// binding diagnostics over the original error: observing mode.
			const declaredScope = resolveDeclaredScope(input.sessionID, true);
			const declaredScopeText =
				declaredScope != null && declaredScope.length > 0
					? declaredScope.join(', ')
					: '';
			const resolvedScopeText =
				declaredScope != null && declaredScope.length > 0
					? resolveScopePaths(
							declaredScope,
							sessionWorkspaceDirectory(input.sessionID),
						).paths.join(', ')
					: '';
			const pathMatch = /[^\s]+/.exec(
				err instanceof Error ? err.message : String(err),
			);
			// Issue #3495: a structured shell-write denial carries the resolved
			// target and the write operator as data, so the row never depends on
			// re-parsing the human-readable message.
			const structuredWrite =
				err instanceof ShellWriteBlockedError ? err : undefined;
			const targetPath = (() => {
				const p =
					toolArgs?.filePath ??
					toolArgs?.path ??
					toolArgs?.file ??
					toolArgs?.target;
				if (typeof p === 'string' && p.length > 0) return p;

				if (structuredWrite?.writeTarget) return structuredWrite.writeTarget;

				const rawMessage = err instanceof Error ? err.message : String(err);

				// Extract the violating write target from known guardrail error
				// formats first — the quoted target in the two canonical denial
				// shapes — before trying generic label-colon heuristics, whose
				// first match on a `WRITE BLOCKED: …` message is otherwise the
				// next bare token (`SCOPE_VIOLATION:`, `Agent`), never the target.
				const extracted =
					/shell write target "([^"]+)"/.exec(rawMessage) ??
					/is not authorised to write "([^"]+)"/.exec(rawMessage) ??
					/(?:write|target|file|path|scope|prefix)[^:]*:\s*(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(
						rawMessage,
					) ??
					/(?:write|target|file|path)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(
						rawMessage,
					);

				const rawCandidate =
					extracted != null
						? (extracted[1] ??
							extracted[2] ??
							extracted[3] ??
							extracted[4] ??
							extracted[5] ??
							extracted[6])
						: null;
				// #3567 review P-R5: strip the quoting the regex fallback can
				// carry into the audit row (`> "$V:src/ok.ts"` recorded
				// `src/ok.ts"`) before persisting the extracted target.
				const candidate = rawCandidate?.replace(/^['"]+|['"]+$/g, '');

				if (candidate && candidate.length > 0 && candidate.length < 200) {
					return candidate;
				}

				if (pathMatch) return pathMatch[0];
				return '<shell write>';
			})();
			const agentName = (() => {
				const rawAgent = swarmState.activeAgent.get(input.sessionID);
				return rawAgent ? stripKnownSwarmPrefix(rawAgent) : 'unknown';
			})();
			void appendGuardrailDecision(
				{
					type: 'scope_violation',
					ts: new Date().toISOString(),
					sessionID: input.sessionID,
					agent: agentName,
					tool: input.tool,
					path: targetPath,
					declaredScope: declaredScopeText,
					resolvedScope: resolvedScopeText,
					action: 'bash',
					...(structuredWrite?.writeOperator
						? { operator: structuredWrite.writeOperator }
						: {}),
				},
				{
					directory: effectiveDirectory,
					enabled: shellAuditEnabled,
				},
			);
			throw err;
		}

		// Apply sandbox wrapping / advisories for shell tools after guardrail
		// checks have inspected the original command text.
		const agentNameForSandbox = (() => {
			const rawAgent = swarmState.activeAgent.get(input.sessionID);
			return rawAgent ? stripKnownSwarmPrefix(rawAgent) : 'unknown';
		})();
		rememberToolExecution(
			input.sessionID,
			input.callID,
			input.tool,
			rawShellCommand,
		);
		if (enforcePolicy) {
			await applySandboxExecution(
				input.sessionID,
				input.callID,
				input.tool,
				output.args,
				agentNameForSandbox,
				rawShellCommand,
				shellAuditEnabled,
			);
		}

		// Issue #853 Layer B: structural spec-drift block
		if (enforcePolicy) {
			enforceSpecDriftGate(effectiveDirectory, input.tool);
		}

		// Preserve architect plan/config protection even when a malformed payload
		// cannot be fully resolved for the universal guard pass below.
		if (
			enforcePolicy &&
			isArchitect(input.sessionID) &&
			isWriteTool(input.tool)
		) {
			handlePlanAndScopeProtection(input.sessionID, input.tool, output.args);
		}

		// Issue #2664: the patch-payload size bound is STRUCTURAL, not policy —
		// authority/observation cannot be verified over an unbounded write set,
		// so it fails closed in BOTH modes (independent of enforcePolicy above,
		// which only gates the architect-scoped plan/config checks). Resolves
		// the payload with the same legacy precedence as extractPatchTargetPaths
		// (input > patch > diff > aliases > cmd[1]) so every recognized field
		// carries the bound, not just args.patch (implementation-review MINOR 4).
		if (
			input.tool === 'apply_patch' ||
			input.tool === 'swarm_apply_patch' ||
			input.tool === 'patch'
		) {
			const patchArgs = output.args as Record<string, unknown> | undefined;
			let structuralPatch: string | undefined =
				typeof patchArgs?.input === 'string'
					? patchArgs.input
					: typeof patchArgs?.patch === 'string'
						? patchArgs.patch
						: typeof patchArgs?.diff === 'string'
							? patchArgs.diff
							: undefined;
			if (structuralPatch === undefined) {
				for (const key of PATCH_PAYLOAD_KEYS) {
					const value = patchArgs?.[key];
					if (typeof value === 'string') {
						structuralPatch = value;
						break;
					}
				}
			}
			if (
				structuralPatch === undefined &&
				Array.isArray(patchArgs?.cmd) &&
				typeof (patchArgs.cmd as unknown[])[1] === 'string'
			) {
				structuralPatch = (patchArgs.cmd as unknown[])[1] as string;
			}
			if (structuralPatch === undefined && typeof patchArgs?.cmd === 'string') {
				// Mirrors write-target-resolver: a plain-string cmd is a patch
				// payload shape, not an argv array.
				structuralPatch = patchArgs.cmd;
			}
			if ((structuralPatch ?? '').length > 1_000_000) {
				throw new Error(
					'WRITE BLOCKED: Patch payload exceeds 1 MB — authority cannot be verified for all modified paths. Split into smaller patches.',
				);
			}
		}

		// Issue #1875: resolve the complete write set once, before any authority,
		// lstat, universal-deny, scope, or tracking decision. Non-architect write
		// shapes that cannot be proven are blocked rather than becoming bypasses.
		// Issue #2002: every path decision for this write — target resolution,
		// lstat, universal deny, authority, containment, audit — must share ONE
		// base, and for a worktree-isolated coder that base is the lane root, not
		// the plugin-root `ctx.directory` this handler was built with. A partial
		// re-root would produce a split base and silent false-allows/false-denies.
		const writeDirectory = sessionWorkspaceDirectory(input.sessionID);

		let resolvedFileTargets: string[] | null = null;
		if (isWriteTool(input.tool)) {
			const resolution = resolveFileWriteTargets(
				normalizeToolName(input.tool),
				output.args,
				{ directory: writeDirectory },
			);
			if (resolution.status === 'unverifiable') {
				// Universal deny, containment, and lstat checks cannot be proven when
				// the complete write set is unknown. This is unsafe for every role,
				// including architect; plan/config guards remain additional checks.
				// Issue #2664: with enforcement off the write proceeds, but exact
				// lease maintenance still requires provable targets — no candidate.
				if (enforcePolicy) {
					throw new Error(`WRITE TARGET UNVERIFIABLE: ${resolution.reason}`);
				}
			} else {
				resolvedFileTargets = resolution.paths;
			}
			const writeBinding =
				session?.currentTaskId && isCoder
					? enforcePolicy
						? resolveActiveScopeBinding(input.sessionID)
						: resolveActiveScopeBindingObserving(input.sessionID)
					: null;
			if (writeBinding) {
				rememberScopeLeaseCandidate?.({
					callID: input.callID,
					sessionID: input.sessionID,
					tool: input.tool,
					directory: writeDirectory,
					binding: writeBinding,
					targets: (resolvedFileTargets ?? []).map((target) =>
						path.resolve(writeDirectory, target),
					),
					args: output.args,
				});
			}
		}

		// Authority + lstat + universal-deny checks for ALL agents on Write/Edit
		if (isWriteTool(input.tool)) {
			for (const targetPath of resolvedFileTargets ?? []) {
				const agentName = swarmState.activeAgent.get(input.sessionID);
				if (!agentName) {
					if (!enforcePolicy) continue;
					throw new Error(
						`WRITE BLOCKED: No active agent registered for session "${input.sessionID}". Call startAgentSession before issuing write tool calls.`,
					);
				}
				// lstat: block writes through symlinks. The decision is RECORDED in
				// both modes (observe-mode audit stays active per issue #2664); only
				// the denial itself is enforcement-gated.
				const lstatBlock = checkWriteTargetForSymlink(
					targetPath,
					writeDirectory,
				);
				if (lstatBlock) {
					void appendGuardrailDecision(
						{
							type: 'file_write',
							ts: new Date().toISOString(),
							sessionID: input.sessionID,
							agent: agentName,
							tool: input.tool,
							path: targetPath,
							reason: lstatBlock,
							resolvedScope: (() => {
								const scope = resolveDeclaredScope(
									input.sessionID,
									!enforcePolicy,
								);
								return scope != null && scope.length > 0
									? scope.join(', ')
									: '';
							})(),
						},
						{
							directory: effectiveDirectory,
							enabled: shellAuditEnabled,
						},
					);
					if (enforcePolicy) {
						throw new Error(lstatBlock);
					}
				}

				// Per-agent authority check
				const writeBinding =
					session?.currentTaskId && isCoder
						? enforcePolicy
							? resolveActiveScopeBinding(input.sessionID)
							: resolveActiveScopeBindingObserving(input.sessionID)
						: null;
				const writeDeclaredScope = writeBinding?.files ?? null;

				const authorityCheck = checkFileAuthorityWithRules(
					agentName,
					targetPath,
					writeDirectory,
					precomputedAuthorityRules,
					{
						declaredScope: writeDeclaredScope,
						authorityEnabled: authorityConfig?.enabled,
						universalDenyPrefixes,
						verifierConfigPaths: authorityConfig?.verifier_config_paths,
					},
				);
				if (!authorityCheck.allowed) {
					const evidenceEventID =
						authorityCheck.layer === 'protected-path'
							? recordFullAutoSevereEvidenceEvent({
									sessionID: input.sessionID,
									childSessionID: input.sessionID,
									category: 'protected_state_mutation',
									paths: [targetPath],
								})
							: undefined;
					void appendGuardrailDecision(
						{
							type: 'file_write',
							ts: new Date().toISOString(),
							sessionID: input.sessionID,
							agent: agentName,
							tool: input.tool,
							path: targetPath,
							reason: authorityCheck.reason,
							resolvedScope: (() => {
								const scope = writeDeclaredScope;
								return scope != null && scope.length > 0
									? scope.join(', ')
									: '';
							})(),
						},
						{
							directory: effectiveDirectory,
							enabled: shellAuditEnabled,
						},
					);
					// #3120 LEG 2: verifier-config protection is owner policy for the
					// verification system itself, so its denial fires even when the
					// optional enforcement switch (guardrails.enabled=false) is off.
					// Every other authority layer keeps the switchable skip.
					if (!enforcePolicy && !isVerifierConfigDenial(authorityCheck)) {
						continue;
					}
					throw new Error(
						`WRITE BLOCKED: Agent "${sanitizeDiagnosticText(agentName, 96)}" is not authorised to write "${renderDenialTarget(targetPath)}". Reason: ${authorityCheck.reason}${evidenceEventID ? ` Evidence event: ${evidenceEventID}.` : ''}`,
					);
				}

				const trackingSession = swarmState.agentSessions.get(input.sessionID);
				// Preserve the public audit taxonomy while sharing one target resolver.
				const auditContext = trackingSession?.delegationActive
					? 'delegated'
					: 'direct';
				const auditOperation = [
					'apply_patch',
					'swarm_apply_patch',
					'patch',
				].includes(normalizeToolName(input.tool))
					? 'patch'
					: 'write';

				// Log config file write attempts
				if (
					isConfigFilePath(
						targetPath,
						writeDirectory,
						authorityConfig?.verifier_config_paths,
					)
				) {
					const normalizedPath = path
						.relative(
							path.resolve(writeDirectory),
							path.resolve(writeDirectory, targetPath),
						)
						.replace(/\\/g, '/');
					const logEntry: Record<string, unknown> = {
						agent: agentName,
						path: normalizedPath,
						allowed: authorityCheck.allowed,
						type: `${auditContext}_${auditOperation}`,
					};
					if (!authorityCheck.allowed && 'reason' in authorityCheck) {
						logEntry.reason = (
							authorityCheck as { allowed: false; reason: string }
						).reason;
					}
					warn('Config file write attempt', logEntry);
				}

				if (trackingSession?.delegationActive) {
					const taskId =
						trackingSession.currentTaskId ??
						trackingSession.lastCoderDelegationTaskId ??
						`${input.sessionID}:unknown`;
					trackingSession.currentTaskId = taskId;
					recordModifiedFileForTask(
						trackingSession,
						taskId,
						targetPath,
						writeDirectory,
					);
				}
				if (
					writeBinding?.activation === 'active' &&
					writeBinding.parentOwnerSessionId &&
					writeBinding.parentCallId
				) {
					const relativeTarget = path
						.relative(
							path.resolve(writeDirectory),
							path.resolve(writeDirectory, targetPath),
						)
						.replace(/\\/g, '/');
					const routed = recordReviewerScopeGenerationFile({
						parentSessionID: writeBinding.parentOwnerSessionId,
						taskId: writeBinding.taskId,
						coderCallID: writeBinding.parentCallId,
						file: relativeTarget,
					});
					if (routed) {
						rememberReviewerScopeWrite?.({
							callID: input.callID,
							parentSessionID: writeBinding.parentOwnerSessionId,
							taskId: writeBinding.taskId,
							coderCallID: writeBinding.parentCallId,
							file: relativeTarget,
						});
					}
				}
			}
		}

		// Resolve session — null when the session is architect-exempt (no window).
		const resolved = resolvedSessionWindow;

		// (1) Budget / circuit-breaker accounting. Issue #2063 C3: this now runs
		// BEFORE the PRM hard stop. Previously the hard stop threw first, so the
		// call that tripped it — and every call after it until the flag was
		// consumed — never reached `trackToolCall`/`checkGateLimits`. A session
		// wedged behind a hard stop therefore stopped accruing tool-call, duration
		// and repetition budget, i.e. the circuit breaker went blind at exactly
		// the moment containment mattered most.
		if (resolved) {
			const { agentConfig, window } = resolved;
			const { repetitionCount, elapsedMinutes } = trackToolCall(
				window,
				input.tool,
				output.args,
			);

			if (enforcePolicy) {
				await checkGateLimits({
					sessionID: input.sessionID,
					window,
					agentConfig,
					elapsedMinutes,
					repetitionCount,
				});
			}
		}

		// (2) v6.29 / issue #2063 C2+C3: PRM hard stop — DENY once.
		//
		// Deliberately OUTSIDE the `if (resolved)` block and ABOVE the
		// `if (!resolved) return` below. Simply moving these lines beneath the
		// early return would fail-open the hard stop for every null-window
		// (architect-exempt) session — the containment would silently not exist
		// for the sessions that have no budget window. The conditional-block
		// shape above is the only arrangement with both properties: accounting
		// runs when there IS a window, and the denial runs regardless.
		//
		// One-shot: the token is cleared before throwing, so the NEXT tool call
		// proceeds. The stop is a directive to report progress, not a permanent
		// wedge — and `EscalationTracker` re-arms both tokens on any further
		// detection at count >= 3, so a session that ignores it is stopped again.
		if (enforcePolicy) {
			const prmSession = swarmState.agentSessions.get(input.sessionID);
			if (prmSession?.prmHardStopPending) {
				prmSession.prmHardStopPending = false;
				// Delivery observability is the `prm_hard_stop_delivered` event
				// emitted just below — it already carries sessionID, pattern, level,
				// and count. A `prmHardStopDeliveredAt` session field used to be
				// stamped here too; it had no readers and was not serialized, so it
				// was removed (reviewer round-4 REQUIRED 3).
				const patternType =
					prmSession.prmLastPatternDetected?.pattern ?? 'unknown';
				telemetry.prmHardStopDelivered(
					input.sessionID,
					patternType,
					prmSession.prmEscalationLevel,
					prmSession.prmPatternCounts?.get(patternType) ?? 0,
				);
				throw new Error(
					'🛑 PRM HARD STOP: Pattern escalation maximum reached. Stop tool calls and return progress summary.',
				);
			}
		}

		// (2b) Issue #2063 B4 — plugin-internals read guard, and B5 — execution
		// stall hard rung.
		//
		// Both sit here for the SAME reason the PRM hard stop above does: the
		// architect session is precisely the `resolved === null` case
		// (`resolveSessionAndWindow` returns null for ORCHESTRATOR_NAME), so a
		// denial placed below the early return would silently not exist for the
		// only session B5 targets, and would miss every architect read for B4.
		// Placing them AFTER block (1) keeps the C3 property that a denied call
		// still accrues tool-call/duration/repetition budget — the circuit
		// breaker must not go blind at the moment containment matters most.
		//
		// B4 runs first: it is unconditional and its guidance is the more
		// specific of the two ("the plugin's files are never the fix"), so when
		// a stalled architect starts spelunking the installed package it reads
		// the message that names the actual mistake.
		enforceInternalsGuard({
			sessionID: input.sessionID,
			tool: input.tool,
			args: output.args,
			directory: effectiveDirectory,
			options: internalsGuardOptions,
		});
		enforceExecutionStallDenial({
			sessionID: input.sessionID,
			tool: input.tool,
			options: executionStallOptions,
		});

		// (3) Nothing below this point applies to a windowless session.
		if (!resolved) return;

		// (4) v6.12: Store input args for delegation detection in toolAfter
		setStoredInputArgs(input.callID, output.args);
	};
}
