import type { AgentDefinition } from '../agents/index.js';
import {
	BUNDLED_PROJECT_SKILL_ROOT,
	type BundledProjectSkill,
	bundledWorkflowRefusalText,
	ensureBundledWorkflowReady,
	syncBundledProjectSkillsIfMissingAsync,
} from '../config/bundled-skills.js';
import { loadPluginConfig } from '../config/loader.js';
import {
	type AutoReviewConfig,
	type PluginConfig,
	stripKnownSwarmPrefix,
} from '../config/schema.js';
import type { EvaluationModelDispatcher } from '../evaluation/model-dispatcher.js';
import {
	activatePrWorkflow,
	type PrWorkflowLaneLivenessOptions,
	type PrWorkflowMode,
	transitionPrReviewToFeedback,
} from '../hooks/pr-workflow-gate.js';
import {
	detectForgeFromUrl,
	type ForgeContext,
	resolveForgeContextFromPluginConfig,
} from '../providers/forge-provider.js';
import type { ReviewModelDispatcher } from '../review/contracts.js';
import type { ReviewAgentModelRegistry } from '../review/runtime.js';
import { warn } from '../utils/logger.js';
import { detectGitRemote } from './_shared/url-security.js';
import { handleAbortPrWorkflowCommand } from './abort-pr-workflow.js';
import { handleAcknowledgeSpecDriftCommand } from './acknowledge-spec-drift.js';
import { handleAgentsCommand } from './agents.js';
import { handleAnalyzeCommand } from './analyze.js';
import { handleApprovePlanCriticCommand } from './approve-plan-critic.js';
import { handleApproveWriteCommand } from './approve-write.js';
import { handleArchiveCommand } from './archive.js';
import { handleAttestCommand } from './attest.js';
import { handleAutoProceedCommand } from './auto-proceed.js';
import { handleBenchmarkCommand } from './benchmark.js';
import { handleBrainstormCommand } from './brainstorm.js';
import { handleCheckpointCommand } from './checkpoint.js';
import { handleCiCommand } from './ci.js';
import { handleCiMonitorCommand } from './ci-monitor.js';
import { handleCiSimulateCommand } from './ci-simulate.js';
import { handleClarifyCommand } from './clarify.js';
import { handleCloseCommand } from './close.js';
import { handleCodebaseReviewCommand } from './codebase-review.js';
import { handleConcurrencyCommand } from './concurrency.js';
import { handleConfigCommand } from './config.js';
import { handleConfigRestoreCommand } from './config-restore.js';
import { handleConsolidateCommand } from './consolidate.js';
import { handleContextMapStatsCommand } from './context-map-stats.js';
import { handleCostsCommand } from './costs.js';
import { handleCouncilCommand } from './council.js';
import { handleCouplingCommand } from './coupling.js';
import { handleCurateCommand } from './curate.js';
import { handleDarkMatterCommand } from './dark-matter.js';
import { handleDashboardCommand } from './dashboard.js';
import {
	handleDatasetConsentCommand,
	handleDatasetExportCommand,
	handleDatasetWithdrawCommand,
} from './dataset.js';
import { handleDeepDiveCommand } from './deep-dive.js';
import { handleDeepResearchCommand } from './deep-research.js';
import { handleDesignDocsCommand } from './design-docs.js';
import { handleDiagnoseCommand } from './diagnose.js';
import { handleDoctorCommand, handleDoctorToolsCommand } from './doctor.js';
import { handleEpicCommand } from './epic.js';
import {
	handleEvidenceCommand,
	handleEvidenceSummaryCommand,
} from './evidence.js';
import { handleExportCommand } from './export.js';
import { handleFullAutoCommand } from './full-auto.js';
import { handleGateAuditCommand } from './gate-audit.js';
import { handleGateStatsCommand } from './gate-stats.js';
import { handleHandoffCommand } from './handoff.js';
import {
	handleBlueprintCurrentCommand,
	handleBlueprintDiffCommand,
	handleBlueprintExportCommand,
	handleBlueprintHistoryCommand,
	handleBlueprintValidateCommand,
	handleHarnessCandidateDiffCommand,
	handleHarnessCandidateShowCommand,
	handleHarnessCandidateValidateCommand,
} from './harness.js';
import {
	handleHarnessOptCompare,
	handleHarnessOptHistory,
	handleHarnessOptPlan,
	handleHarnessOptRun,
	handleHarnessOptStatus,
	handleHarnessOptStop,
} from './harness-opt.js';
import { handleHistoryCommand } from './history.js';
import { handleKnowledgeHiveQuarantineCommand } from './hive-quarantine.js';
import { handleIssueCommand } from './issue.js';
import {
	handleKnowledgeListCommand,
	handleKnowledgeMigrateCommand,
	handleKnowledgeQuarantineCommand,
	handleKnowledgeRestoreCommand,
	handleKnowledgeRetryHardeningCommand,
	handleKnowledgeUnactionableCommand,
} from './knowledge.js';
import { handleLanesCommand } from './lanes.js';
import { handleLearningCommand } from './learning.js';
import { handleLinkCommand } from './link.js';
import { handleLoopCommand } from './loop.js';
import {
	handleMemoryAuditVerifyCommand,
	handleMemoryCommand,
	handleMemoryCompactCommand,
	handleMemoryConsolidationLogCommand,
	handleMemoryEvaluateCommand,
	handleMemoryExportCommand,
	handleMemoryImportCommand,
	handleMemoryMigrateCommand,
	handleMemoryPendingCommand,
	handleMemoryRecallLogCommand,
	handleMemoryStaleCommand,
	handleMemoryStatusCommand,
	handleMemoryValueLogCommand,
} from './memory.js';
import {
	handleMemoryLinkCommand,
	handleMemoryUnlinkCommand,
} from './memory-link.js';
import { handlePlanCommand } from './plan.js';
import { handlePostMortemCommand } from './post-mortem.js';
import {
	handlePrFeedbackCommand,
	parsePrFeedbackCommandInput,
} from './pr-feedback.js';
import { handlePrFeedbackLoopCommand } from './pr-feedback-loop.js';
import { handlePrMonitorStatusCommand } from './pr-monitor-status.js';
import { handlePrReviewCommand } from './pr-review.js';
import { handlePrSubscribeCommand } from './pr-subscribe.js';
import { handlePrUnsubscribeCommand } from './pr-unsubscribe.js';
import { handlePreflightCommand } from './preflight.js';
import { handlePromoteCommand } from './promote.js';
import { handleQaGatesCommand } from './qa-gates.js';
import { handleReceiptCommand } from './receipt.js';
import { handleRecoverCommand } from './recover.js';
import { handleReportCommand } from './report.js';
import { handleResetCommand } from './reset.js';
import { handleResetSessionCommand } from './reset-session.js';
import { handleRetrieveCommand } from './retrieve.js';
import { handleReviewCommand } from './review.js';
import { handleRollbackCommand } from './rollback.js';
import {
	handleSddCommand,
	handleSddProjectCommand,
	handleSddStatusCommand,
	handleSddValidateCommand,
} from './sdd.js';
import { handleSimulateCommand } from './simulate.js';
import {
	handleSkillOptApprove,
	handleSkillOptDiff,
	handleSkillOptHistory,
	handleSkillOptPlan,
	handleSkillOptReject,
	handleSkillOptRollback,
	handleSkillOptRun,
	handleSkillOptStatus,
} from './skill-opt.js';
import { handleSpecifyCommand } from './specify.js';
import { handleStatusCommand } from './status.js';
import { handleSyncPlanCommand } from './sync-plan.js';
import { handleTurboCommand } from './turbo.js';
import { TURBO_BYPASS_DISCLOSURE } from './turbo-constants.js';
import { handleUnlinkCommand } from './unlink.js';
import { handleWriteRetroCommand } from './write-retro.js';

// Inline help handler to avoid circular dependency with index.ts
// Uses registry's own VALID_COMMANDS and COMMAND_REGISTRY
function levenshteinDistance(a: string, b: string): number {
	const matrix: number[][] = [];
	for (let i = 0; i <= b.length; i++) {
		matrix[i] = [i];
	}
	for (let j = 0; j <= a.length; j++) {
		matrix[0][j] = j;
	}
	for (let i = 1; i <= b.length; i++) {
		for (let j = 1; j <= a.length; j++) {
			if (b.charAt(i - 1) === a.charAt(j - 1)) {
				matrix[i][j] = matrix[i - 1][j - 1];
			} else {
				matrix[i][j] = Math.min(
					matrix[i - 1][j - 1] + 1,
					matrix[i][j - 1] + 1,
					matrix[i - 1][j] + 1,
				);
			}
		}
	}
	return matrix[b.length][a.length];
}

function findSimilarCommands(query: string): string[] {
	const q = query.toLowerCase();
	// Early rejection for oversized queries — prevents DoS via pathological inputs
	if (q.length > 500) {
		return [];
	}

	const scored = VALID_COMMANDS.map((cmd) => {
		const cmdLower = cmd.toLowerCase();

		// (a) Full command levenshtein distance
		const fullScore = _internals.levenshteinDistance(q, cmdLower);

		// (b) Token-by-token scoring for compound commands
		let tokenScore = Infinity;
		if (cmd.includes(' ') || cmd.includes('-')) {
			const qTokens = q.split(/[\s-]+/);
			const cmdTokens = cmdLower.split(/[\s-]+/);
			let totalTokenDist = 0;
			for (const qt of qTokens) {
				if (qt.length === 0) continue;
				let minDist = Infinity;
				for (const ct of cmdTokens) {
					if (ct.length === 0) continue;
					const dist = _internals.levenshteinDistance(qt, ct);
					if (dist < minDist) minDist = dist;
				}
				totalTokenDist += minDist;
			}
			tokenScore = totalTokenDist;
		}

		// (c) Dash-stripped comparison
		const dashStrippedQ = q.replace(/-/g, '');
		const dashStrippedCmd = cmdLower.replace(/-/g, '');
		const dashScore = _internals.levenshteinDistance(
			dashStrippedQ,
			dashStrippedCmd,
		);

		// Use minimum across all scoring methods
		const score = Math.min(fullScore, tokenScore, dashScore);

		return { cmd, score };
	});

	scored.sort((a, b) => a.score - b.score);
	// Relevance cutoff (#1646 item 4 via #2493): without it, ANY query — pure
	// gibberish included — yields three confident "Did you mean" suggestions
	// that can steer agents toward unintended commands. Commands farther than
	// max(2, ceil(queryLength/3)) edits away are not plausible typos.
	const cutoff = Math.max(2, Math.ceil(q.length / 3));
	return scored
		.filter((s) => s.score <= cutoff)
		.slice(0, 3)
		.map((s) => s.cmd);
}

function emitValidationWarnings(
	prefix: string,
	warnings: readonly string[],
): void {
	if (warnings.length === 0) return;
	warn(`${prefix}:\n${warnings.join('\n')}`);
}

function buildDetailedHelp(commandName: string, entry: CommandEntry): string {
	const lines: string[] = [];
	lines.push(`## /swarm ${commandName}`, '');
	lines.push(entry.description, '');
	const usage = `/swarm ${commandName}`;
	lines.push(`**Usage:** \`${usage}\``, '');
	const argsDisplay = entry.args || 'None';
	lines.push(`**Args:** ${argsDisplay}`, '');
	lines.push('**Description:**');
	if (entry.details) {
		lines.push(entry.details);
	} else {
		lines.push(entry.description);
	}
	lines.push('');
	return lines.join('\n');
}

export async function handleHelpCommand(ctx: CommandContext): Promise<string> {
	const targetCommand = ctx.args.join(' ');

	if (!targetCommand) {
		// Return full help - but we need to import buildHelpText from index
		// Since we can't, return a simple message pointing to no-arg usage
		// The actual full help is returned by default when command not found
		const { buildHelpText } = await import('./index.js');
		return buildHelpText();
	}

	// Split targetCommand to tokens for resolveCommand
	const tokens = targetCommand.split(/\s+/);
	const resolved = _internals.resolveCommand(tokens);

	if (resolved) {
		const detailed = _internals.buildDetailedHelp(resolved.key, resolved.entry);
		// #2493 review F-08: resolveCommand returns the DEREFERENCED canonical
		// entry, so `/swarm help plan` printed the alias key as the title with
		// the canonical command's description/details and no hint they differ.
		// When the typed key is itself a pure alias, say so explicitly.
		const originalEntry = COMMAND_REGISTRY[
			resolved.key as keyof typeof COMMAND_REGISTRY
		] as CommandEntry | undefined;
		const aliasTarget = originalEntry?.handler
			? undefined
			: originalEntry?.aliasOf;
		return aliasTarget
			? `${detailed}\n\n> Note: \`/swarm ${resolved.key}\` is a deprecated alias for \`/swarm ${aliasTarget}\`.`
			: detailed;
	}

	// Command not found - suggest similar commands
	const similar = _internals.findSimilarCommands(targetCommand);
	const { buildHelpText: fullHelp } = await import('./index.js');
	if (similar.length > 0) {
		return (
			`Command '/swarm ${targetCommand}' not found.\n` +
			`\n` +
			`Did you mean:\n` +
			similar.map((cmd) => `  - \`/swarm ${cmd}\``).join('\n') +
			`\n` +
			`\n` +
			`Showing full help:\n` +
			`\n` +
			fullHelp()
		);
	}

	return (
		`Command '/swarm ${targetCommand}' not found.\n` +
		`\n` +
		`Showing full help:\n` +
		`\n` +
		fullHelp()
	);
}

export type CommandContext = {
	directory: string;
	args: string[];
	sessionID: string;
	agents: Record<string, AgentDefinition>;
	config?: PluginConfig;
	packageRoot?: string;
	/**
	 * Dispatch path identifier. Issue #890: forensic audit trail for
	 * commands that need to distinguish "user typed /swarm <cmd>" (chat)
	 * from "user ran bunx opencode-swarm run <cmd>" (cli). Handlers that
	 * don't care can ignore this field. Optional for backwards-compatibility
	 * with existing callers.
	 */
	source?: 'cli' | 'chat';
	evaluationModelDispatcher?: EvaluationModelDispatcher;
	reviewModelDispatcher?: ReviewModelDispatcher;
	autoReviewConfig?: AutoReviewConfig;
	activeAgentName?: string;
	reviewAgentModelRegistry?: ReviewAgentModelRegistry;
	backgroundSubagents?: boolean;
};

/**
 * Issue #2493 (#1646 item 3): opt-in structured failure channel. A handler
 * may return a plain string (ok — CLI exits 0, chat prints it verbatim) or
 * this shape to signal failure; the CLI maps `ok: false` to `exitCode ?? 1`
 * while the chat path displays `text` unchanged (chat has no exit codes).
 */
export type CommandFailure = {
	/** User-facing failure text (also what the chat path displays). */
	text: string;
	ok: false;
	/** CLI exit code; defaults to 1 when omitted. */
	exitCode?: number;
};

export type CommandResult = Promise<string | CommandFailure>;

/** Type guard for the CommandFailure half of the CommandResult union. */
export function isCommandFailure(
	value: string | CommandFailure,
): value is CommandFailure {
	return (
		typeof value === 'object' &&
		value !== null &&
		(value as CommandFailure).ok === false
	);
}

/**
 * Readiness gate (ensure-bundled-workflows-ready) shared by every bundled
 * mode command: returns a typed, actionable refusal when the requested
 * workflow cannot be made readable, or null when the mode may proceed. The
 * mode must report why it cannot proceed rather than emit an unusable signal;
 * unrelated host registration and commands remain available.
 */
async function bundledWorkflowRefusal(
	directory: string,
	packageRoot: string,
	slug: BundledProjectSkill,
): Promise<CommandFailure | null> {
	const readiness = await ensureBundledWorkflowReady(
		directory,
		packageRoot,
		slug,
	);
	const text = bundledWorkflowRefusalText(slug, readiness);
	return text === null ? null : { ok: false, exitCode: 1, text };
}

/** Appended to the registry `details` of every bundled-mode command. */
const BUNDLED_WORKFLOW_REFUSAL_NOTE =
	' Refuses with a recovery message if its bundled workflow cannot be restored.';

async function handleModeCommandWithBundledSkills(
	ctx: CommandContext,
	handler: (directory: string, args: string[]) => string | CommandResult,
	mechanicalMode?: PrWorkflowMode,
	activationOptions?: Parameters<typeof activatePrWorkflow>[3],
	slug?: BundledProjectSkill,
): CommandResult {
	if (ctx.packageRoot) {
		// Backstop for projects that predate init-time materialization (the
		// primary sync now runs at plugin init; see src/index.ts). Missing-only
		// and fail-open, so it self-heals legacy projects without regression.
		//
		// Pass quiet=true unconditionally: this runs inside an active chat turn
		// (the user just invoked a /swarm command), so the host bubbletea TUI
		// owns the terminal and any raw stderr write corrupts the display
		// (issue #1249 class). CommandContext does not carry a quiet flag, and
		// command-path emission must never reach stderr regardless of the user's
		// config.quiet setting. Success is already debug-gated in the callee; a
		// failure here is routed to the deferred-warning buffer (visible in
		// /swarm diagnose) instead of stderr.
		await syncBundledProjectSkillsIfMissingAsync(
			ctx.directory,
			ctx.packageRoot,
			true,
		);
		// Readiness gate (ensure-bundled-workflows-ready): a settled
		// 'materialized' registry entry is NOT trusted — the sync is
		// missing-only and fail-open, so an install that cannot supply the
		// static workflow assets (the Homebrew staged layout) settles
		// 'materialized' after copying only the generated skill it CAN supply.
		// The mode contract is binary: make the requested workflow readable
		// before the signal, or report why the mode cannot proceed. A non-ready
		// workflow therefore refuses with a typed, actionable error instead of
		// an unusable [MODE: ...] signal. Host registration and unrelated
		// commands are unaffected (this only guards the specific mode entry).
		if (slug) {
			const refusal = await bundledWorkflowRefusal(
				ctx.directory,
				ctx.packageRoot,
				slug,
			);
			if (refusal) return refusal;
		}
	}
	const result = await Promise.resolve(handler(ctx.directory, ctx.args));
	// MODE banners only exist on the string half of the CommandResult union.
	if (
		typeof result === 'string' &&
		/^\s*\[MODE:\s*[A-Z][A-Z0-9_-]*\b/.test(result)
	) {
		if (mechanicalMode) {
			await activatePrWorkflow(ctx.directory, ctx.sessionID, mechanicalMode, {
				requireCheckoutPreflight: true,
				...activationOptions,
			});
		}
	}
	return result;
}

export function parseReleaseReviewArgs(args: string[]) {
	const [url, flag, head] = args;
	if (
		args.length !== 3 ||
		flag !== '--release-head' ||
		!url ||
		!head ||
		!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/.test(
			url,
		) ||
		!/^[a-f0-9]{40}$/.test(head)
	) {
		return null;
	}
	return { url, head };
}

/**
 * #2882 AC5: resolve the configured forge context for a user-supplied
 * PR/MR URL on the command path — the same two-step resolution pr-subscribe
 * uses (#2733): URL shape detection first, then the plugin-config-declared
 * forge context (base_url/host) via the git remote. Undefined when shape
 * detection answers or nothing is declared (fail-closed downstream).
 */
function resolveCommandForgeContext(
	directory: string,
	prUrl: string,
): ForgeContext | undefined {
	if (detectForgeFromUrl(prUrl)) return undefined;
	try {
		const config = loadPluginConfig(directory);
		const remote = detectGitRemote(directory, undefined);
		const remotes = remote ? [remote] : [];
		return resolveForgeContextFromPluginConfig(config, remotes) ?? undefined;
	} catch {
		return undefined;
	}
}

async function handlePrFeedbackCommandWithTransition(
	ctx: CommandContext,
): CommandResult {
	if (ctx.packageRoot) {
		await syncBundledProjectSkillsIfMissingAsync(
			ctx.directory,
			ctx.packageRoot,
			true,
		);
		// Readiness gate (ensure-bundled-workflows-ready): the PR_FEEDBACK
		// workflow must be readable before the mode is entered — an
		// incomplete install refuses with a typed, actionable error.
		const refusal = await bundledWorkflowRefusal(
			ctx.directory,
			ctx.packageRoot,
			'swarm-pr-feedback',
		);
		if (refusal) return refusal;
	}
	const parsed = parsePrFeedbackCommandInput(ctx.directory, ctx.args);
	if (parsed.error) {
		return handlePrFeedbackCommand(ctx.directory, ctx.args);
	}
	if (parsed.continuation) {
		const exactCommand = parsed.prUrl
			? `/swarm pr-feedback ${parsed.prUrl} continue from ${parsed.continuation.handoffPath}`
			: `/swarm pr-feedback continue from ${parsed.continuation.handoffPath}`;
		// Issue #2506 review round 2: the PR_REVIEW→PR_FEEDBACK continuation is
		// a third settlement entry point, so it resolves the watchdog policy
		// exactly like the abort/complete tools (a config-read failure keeps
		// the watchdog off — the explicit opt-out semantics, independent of
		// the schema default) and threads it through — the ONE effective
		// horizon covers this path too.
		let laneLiveness: PrWorkflowLaneLivenessOptions | undefined;
		try {
			const config = loadPluginConfig(ctx.directory);
			const hooks = (
				config as { hooks?: { background_pending_timeout_minutes?: number } }
			).hooks;
			laneLiveness = {
				laneLivenessWatchdog: config.lane_liveness_watchdog,
				backgroundPendingTimeoutMs:
					hooks?.background_pending_timeout_minutes !== undefined
						? hooks.background_pending_timeout_minutes * 60_000
						: undefined,
			};
		} catch {
			// Config read failure must not block the continuation. The
			// fallback keeps the watchdog off (the explicit opt-out
			// semantics), independent of the schema's default.
		}
		await transitionPrReviewToFeedback(ctx.directory, ctx.sessionID, {
			runId: parsed.continuation.runId,
			handoffPath: parsed.continuation.handoffPath,
			prUrl: parsed.prUrl,
			exactCommand,
			confirmedByUser: true,
			...(laneLiveness ? { laneLiveness } : {}),
		});
	} else {
		await activatePrWorkflow(ctx.directory, ctx.sessionID, 'PR_FEEDBACK', {
			requireCheckoutPreflight: true,
			...(parsed.prUrl ? { prUrl: parsed.prUrl } : {}),
			// #2882 AC5: a declared generic self-hosted GitLab MR target needs
			// its configured context for the activation canonicalization gate.
			...(parsed.prUrl
				? { forge: resolveCommandForgeContext(ctx.directory, parsed.prUrl) }
				: {}),
		});
	}
	return handlePrFeedbackCommand(ctx.directory, ctx.args);
}

export type CommandCategory =
	| 'core'
	| 'agent'
	| 'config'
	| 'diagnostics'
	| 'utility';

export type CommandEntry = {
	/**
	 * Command handler. OPTIONAL on pure alias entries (#1646 via #2493): an
	 * entry without a handler MUST carry a valid `aliasOf` (enforced by
	 * validateAliases) and `resolveCommand` dereferences to the canonical
	 * entry — new aliases never redeclare the canonical handler.
	 */
	handler?: (ctx: CommandContext) => CommandResult;
	/** Human-readable description shown in /swarm help and CLI --help */
	description: string;
	/** If true, this command is only accessible as a sub-key of a parent command */
	subcommandOf?: string;
	/**
	 * 2-3 line behavioral summary: what the command does step-by-step,
	 * side effects, and safety guarantees.
	 */
	details?: string;
	/**
	 * Documents flags and positional arguments. Format: flags comma-separated with
	 * double-dash prefix, positional args in angle brackets.
	 * Example: args: '--dry-run, --confirm, <phase-number>'
	 */
	args?: string;
	/** Functional category for organization and filtering */
	category?: CommandCategory;
	/** Canonical command name this entry redirects to */
	aliasOf?: string;
	/** Whether this entry is deprecated — prefer aliasOf target instead */
	deprecated?: boolean;
	/** If set, this command shares a name with a Claude Code built-in slash command */
	clashesWithNativeCcCommand?: string;
	/**
	 * How the swarm_command chat tool treats this command.
	 * - 'agent' — agent-callable: in the tool allowlist AND the z.enum schema (agent runs it).
	 * - 'human-only' — in the z.enum AND HUMAN_ONLY set: agent may attempt via the tool and receives an "ask the user" refusal.
	 * - 'restricted' — in HUMAN_ONLY set only, NOT in the z.enum: Zod rejects the input before classifySwarmCommandToolUse runs (most safety-sensitive human-only commands).
	 * - 'none' (or absent) — not in any tool surface; must be run via CLI or chat.
	 * This field is the single source of truth from which SWARM_COMMAND_TOOL_ALLOWLIST, HUMAN_ONLY_SWARM_COMMANDS, and the SWARM_COMMAND_TOOL_COMMANDS z.enum are derived (see src/commands/tool-policy.ts).
	 */
	toolPolicy?: 'agent' | 'human-only' | 'restricted' | 'none';
	/**
	 * When true, the swarm_command tool rejects any arguments passed to this command
	 * (replaces membership in the hand-maintained NO_ARGS set in tool-policy.ts).
	 * Only meaningful for toolPolicy: 'agent' or 'human-only' commands.
	 */
	toolNoArgs?: boolean;
};

// The registry is the single source of truth.
// Adding a command here automatically makes it available in both
// the in-session hook AND the standalone CLI run() entry point.
export const COMMAND_REGISTRY = {
	'blueprint validate': {
		handler: (ctx) =>
			handleBlueprintValidateCommand(ctx.directory, ctx.args, {
				config: ctx.config,
			}),
		description:
			'Validate a declarative harness blueprint or atomic blueprint patch',
		args: '<project-relative-json>',
		category: 'utility',
		toolPolicy: 'none',
	},
	'blueprint current': {
		handler: (ctx) =>
			handleBlueprintCurrentCommand(ctx.directory, ctx.agents, {
				config: ctx.config,
			}),
		description: 'Show the ledger-derived current harness blueprint projection',
		args: '',
		category: 'utility',
		toolPolicy: 'none',
	},
	'blueprint history': {
		handler: (ctx) =>
			handleBlueprintHistoryCommand(ctx.directory, ctx.args, {
				config: ctx.config,
			}),
		description: 'Show bounded hash-verified harness version history',
		args: '[--limit <1..100>]',
		category: 'utility',
		toolPolicy: 'none',
	},
	'blueprint diff': {
		handler: (ctx) =>
			handleBlueprintDiffCommand(ctx.directory, ctx.args, {
				config: ctx.config,
			}),
		description: 'Compare two stored harness blueprint versions',
		args: '<from-version> <to-version>',
		category: 'utility',
		toolPolicy: 'none',
	},
	'blueprint export': {
		handler: (ctx) =>
			handleBlueprintExportCommand(ctx.directory, ctx.args, {
				config: ctx.config,
			}),
		description: 'Export a canonical stored harness blueprint',
		args: '[version]',
		category: 'utility',
		toolPolicy: 'none',
	},
	'harness candidate validate': {
		handler: (ctx) =>
			handleHarnessCandidateValidateCommand(ctx.directory, ctx.args, {
				config: ctx.config,
			}),
		description: 'Validate an inert harness candidate manifest',
		args: '<project-relative-json>',
		category: 'utility',
		toolPolicy: 'none',
	},
	'harness candidate show': {
		handler: (ctx) =>
			handleHarnessCandidateShowCommand(ctx.directory, ctx.args, {
				config: ctx.config,
			}),
		description:
			'Show bounded harness candidate metadata without raw patch content',
		args: '<candidate-id>',
		category: 'utility',
		toolPolicy: 'none',
	},
	'harness candidate diff': {
		handler: (ctx) =>
			handleHarnessCandidateDiffCommand(ctx.directory, ctx.args, {
				config: ctx.config,
			}),
		description:
			'Show candidate file and blueprint-change metadata without raw patch content',
		args: '<candidate-id>',
		category: 'utility',
		toolPolicy: 'none',
	},
	'blueprint-validate': {
		description: 'TUI shortcut alias for blueprint validate',
		category: 'utility',
		aliasOf: 'blueprint validate',
		deprecated: true,
	},
	'blueprint-current': {
		description: 'TUI shortcut alias for blueprint current',
		category: 'utility',
		aliasOf: 'blueprint current',
		deprecated: true,
	},
	'blueprint-history': {
		description: 'TUI shortcut alias for blueprint history',
		category: 'utility',
		aliasOf: 'blueprint history',
		deprecated: true,
	},
	'blueprint-diff': {
		description: 'TUI shortcut alias for blueprint diff',
		category: 'utility',
		aliasOf: 'blueprint diff',
		deprecated: true,
	},
	'blueprint-export': {
		description: 'TUI shortcut alias for blueprint export',
		category: 'utility',
		aliasOf: 'blueprint export',
		deprecated: true,
	},
	'harness-candidate-validate': {
		description: 'TUI shortcut alias for harness candidate validate',
		category: 'utility',
		aliasOf: 'harness candidate validate',
		deprecated: true,
	},
	'harness-candidate-show': {
		description: 'TUI shortcut alias for harness candidate show',
		category: 'utility',
		aliasOf: 'harness candidate show',
		deprecated: true,
	},
	'harness-candidate-diff': {
		description: 'TUI shortcut alias for harness candidate diff',
		category: 'utility',
		aliasOf: 'harness candidate diff',
		deprecated: true,
	},
	'acknowledge-spec-drift': {
		handler: (ctx) =>
			handleAcknowledgeSpecDriftCommand(
				ctx.directory,
				ctx.args,
				ctx.source === 'cli'
					? 'cli'
					: ctx.source === 'chat'
						? 'user'
						: 'unknown',
			),
		description:
			'Acknowledge that the spec has drifted from the plan and suppress further warnings',
		args: '',
		category: 'diagnostics',
		toolPolicy: 'restricted',
	},
	'approve-write': {
		handler: (ctx) =>
			handleApproveWriteCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Issue a one-shot session/action/candidate/hash-bound write approval',
		args: '<target-session-id> skill_improve <candidate-id> <candidate-content-hash> [--generation <n>] [--allowed-path-digest <sha256>]',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	status: {
		handler: async (ctx) =>
			ctx.backgroundSubagents === undefined
				? handleStatusCommand(ctx.directory, ctx.agents, ctx.sessionID)
				: handleStatusCommand(ctx.directory, ctx.agents, ctx.sessionID, {
						backgroundSubagents: ctx.backgroundSubagents,
					}),
		description:
			'Show current swarm state, including background-work health when tracking is active',
		category: 'core',
		clashesWithNativeCcCommand: '/status',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	'context-map stats': {
		handler: async (ctx) => handleContextMapStatsCommand(ctx.directory),
		description: 'Show aggregated context-capsule telemetry stats',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	// Alias for the hyphenated form '/swarm context-map-stats'. Without it,
	// resolveCommand(['context-map-stats']) returns null and the TUI shows
	// "command not found". Mirrors the 'doctor-tools' alias above.
	'context-map-stats': {
		description: 'Show aggregated context-capsule telemetry stats',
		category: 'diagnostics',
		aliasOf: 'context-map stats',
		deprecated: true,
	},
	'show-plan': {
		handler: (ctx) => handlePlanCommand(ctx.directory, ctx.args),
		description: 'Show current plan (optionally filter by phase number)',
		category: 'core',
		args: '[phase-number]',
		toolPolicy: 'agent',
	},
	plan: {
		description: 'Show current plan (deprecated alias for /swarm show-plan)',
		category: 'core',
		clashesWithNativeCcCommand: '/plan',
		aliasOf: 'show-plan',
		deprecated: true,
	},
	agents: {
		// handleAgentsCommand is synchronous — wrap in Promise.resolve
		handler: (ctx) =>
			Promise.resolve(handleAgentsCommand(ctx.agents, undefined)),
		description: 'List registered agents',
		category: 'core',
		clashesWithNativeCcCommand: '/agents',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	help: {
		handler: (ctx) => _internals.handleHelpCommand(ctx),
		description: 'Show help for swarm commands',
		category: 'core',
		args: '[command]',
		details:
			'Without argument, shows full command listing. With argument, shows detailed help for a specific command.',
		toolPolicy: 'agent',
	},
	history: {
		handler: (ctx) => handleHistoryCommand(ctx.directory, ctx.args),
		description: 'Show completed phases summary',
		category: 'utility',
		clashesWithNativeCcCommand: '/history',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	config: {
		handler: (ctx) => handleConfigCommand(ctx.directory, ctx.args),
		description: 'Show current resolved configuration',
		category: 'config',
		clashesWithNativeCcCommand: '/config',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	'config restore': {
		handler: (ctx) => handleConfigRestoreCommand(ctx.directory, ctx.args),
		description: 'Restore project configuration from a config doctor backup',
		args: '<config-backup-<digits>.json>',
		subcommandOf: 'config',
		category: 'config',
		toolPolicy: 'human-only',
	},
	'config doctor': {
		handler: (ctx) => handleDoctorCommand(ctx.directory, ctx.args),
		description: 'Run config doctor checks',
		args: '--fix, -f, --integrity, --quarantine-residue, --rollback-residue-quarantine[=<batch>] (none available through swarm_command; run the CLI)',
		subcommandOf: 'config',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	// Alias for TUI shortcut 'swarm-config-doctor' which extracts subcommand as 'config-doctor' (dash).
	// Without this alias the shortcut resolves to null and shows help text instead of running the command.
	'config-doctor': {
		description: 'Run config doctor checks',
		subcommandOf: 'config',
		category: 'diagnostics',
		aliasOf: 'config doctor',
		deprecated: true,
	},
	'doctor tools': {
		handler: (ctx) => handleDoctorToolsCommand(ctx.directory, ctx.args),
		description: 'Run tool registration coherence check',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	// Pure alias for the hyphenated form '/swarm doctor-tools' (canonical:
	// 'doctor tools'). Without it, resolveCommand(['doctor-tools']) returns
	// null and the TUI shows "command not found". #2493 converted this entry
	// to aliasOf with NO handler — resolveRegistryEntry dereferences the alias
	// chain to the canonical handler-bearing entry (mirrors the 'config-doctor'
	// alias above).
	'doctor-tools': {
		description: 'Run tool registration coherence check',
		category: 'diagnostics',
		aliasOf: 'doctor tools',
		deprecated: true,
	},
	diagnose: {
		handler: (ctx) =>
			handleDiagnoseCommand(ctx.directory, ctx.args, ctx.sessionID),
		description: 'Run health check on swarm state',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	// Alias: users commonly type 'diagnosis' — route to the same handler as 'diagnose'.
	diagnosis: {
		description: 'Run health check on swarm state',
		category: 'diagnostics',
		aliasOf: 'diagnose',
		deprecated: true,
	},
	'guardrail explain': {
		handler: async (ctx) => {
			const { handleGuardrailExplain } = await import('./guardrail-explain.js');
			return handleGuardrailExplain(ctx.directory, ctx.args);
		},
		description:
			'Dry-run: show what the guardrails would do to a command or write target (executes nothing)',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: false,
	},
	'guardrail reset': {
		handler: async (ctx) => {
			const { handleGuardrailReset } = await import('./guardrail-reset.js');
			return handleGuardrailReset(ctx.args, ctx.sessionID);
		},
		description:
			'Reset one exact active invocation/action circuit after repair',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	// Pure alias for TUI shortcut 'swarm-guardrail-explain' which extracts the
	// subcommand as the single dash token 'guardrail-explain' (canonical:
	// 'guardrail explain'). Without this alias resolveCommand
	// (['guardrail-explain']) returns null and the TUI shows "command not
	// found" (mirrors the 'config-doctor'/'doctor-tools' pattern). #2493
	// converted this entry to aliasOf with NO handler — resolveRegistryEntry
	// dereferences to the canonical handler-bearing entry.
	'guardrail-explain': {
		description:
			'Dry-run: show what the guardrails would do to a command or write target (executes nothing)',
		category: 'diagnostics',
		aliasOf: 'guardrail explain',
		deprecated: true,
	},
	// Alias for the TUI shortcut 'swarm-guardrail-reset'. The dash-joined
	// shortcut resolves to this one-token form, while the canonical command is
	// the two-token 'guardrail reset' entry above.
	'guardrail-reset': {
		description:
			'Reset one exact active invocation/action circuit after repair',
		category: 'diagnostics',
		aliasOf: 'guardrail reset',
		deprecated: true,
	},
	'guardrail-log': {
		handler: async (ctx) => {
			const { handleGuardrailLog } = await import('./guardrail-log.js');
			return handleGuardrailLog(ctx.directory, ctx.args);
		},
		description:
			'Read the guardrail decision log (use --blocks-only for blocks)',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: false,
	},
	preflight: {
		handler: (ctx) => handlePreflightCommand(ctx.directory, ctx.args),
		description: 'Run preflight automation checks',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	lanes: {
		handler: (ctx) =>
			Promise.resolve(handleLanesCommand(ctx.directory, ctx.args)),
		description: 'List active, awaiting-merge, and conflicted worktree lanes',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	'sync-plan': {
		handler: (ctx) => handleSyncPlanCommand(ctx.directory, ctx.args),
		description: 'Ensure plan.json and plan.md are synced',
		args: '',
		category: 'config',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	benchmark: {
		handler: (ctx) => handleBenchmarkCommand(ctx.directory, ctx.args),
		description:
			'Show performance metrics [--cumulative] [--ci-gate] [--max-cost-usd <n>] [--gate-audit-run <id>]',
		args: '--cumulative, --ci-gate, --max-cost-usd <n>, --gate-audit-run <id>',
		details:
			'Exit codes (#2493 review F-14): with --ci-gate, the process exits 0 only when every quality check passes and 1 on any failure, budget breach, or missing evidence — CI-safe by construction. Without --ci-gate the command is informational and always exits 0.',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	'gate-audit': {
		handler: (ctx) =>
			handleGateAuditCommand(ctx.directory, ctx.args, {
				packageRoot: ctx.packageRoot,
				dispatcher: ctx.evaluationModelDispatcher,
				parentSessionId: ctx.sessionID,
			}),
		description:
			'Run the bounded Tier-1 reviewer/test/SAST/mutation/quality gate matrix',
		args: '--model <id>, --swarm <id>, --gates <csv>, --tasks <csv>, --runs <n>, --max-concurrency <n>, --max-retries <n>, --max-time-ms <n>, --max-cost-usd <n>, --seed <value>, --run-id <id>, --json',
		details:
			'Runs immutable curated defects only in disposable copies, records unavailable data honestly, and writes versioned results below .swarm/evidence/gate-audit/. Container tasks are unsupported until a safe array-form runner exists.',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	'gate-stats': {
		handler: (ctx) => handleGateStatsCommand(ctx.directory, ctx.args),
		description:
			'Show offline per-model gate catch, false-reject, retry, cost, and reviewer fallback statistics',
		args: '--json, --min-samples <n>',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	'skill-opt': {
		handler: (ctx) =>
			handleSkillOptPlan(ctx.directory, ctx.args, {
				config: ctx.config?.skill_opt,
				dispatcher: ctx.evaluationModelDispatcher,
				parentSessionId: ctx.sessionID,
			}),
		description:
			'Governed single-skill optimizer (issue #1822). Proposes, validates, and activates one allowlisted SKILL.md candidate at a time with durable lifecycle, serial control, and manual approval.',
		args: 'plan|run|status|diff|approve|reject|rollback|history <slug> [candidateId] [--json] [--confirm] [--expected-content-hash <hash>] [--models <csv>] [--dry-run]',
		details:
			'Disabled/proposal-only by default. `run` requires skill_opt.enabled=true AND --confirm (consumes a held-out test set). approve/activate/reject/rollback are human-only and require --expected-content-hash to refuse a stale base. Stores append-only lifecycle under .swarm/evolution/skills/<slug>/<candidateId>/.',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'skill-opt plan': {
		handler: (ctx) =>
			handleSkillOptPlan(ctx.directory, ctx.args, {
				config: ctx.config?.skill_opt,
				dispatcher: ctx.evaluationModelDispatcher,
				parentSessionId: ctx.sessionID,
			}),
		description:
			'Propose an optimization round (dry-run; no mutation, no validation)',
		subcommandOf: 'skill-opt',
		args: '<slug> [--json] [--models <csv>]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'skill-opt run': {
		handler: (ctx) =>
			handleSkillOptRun(ctx.directory, ctx.args, {
				config: ctx.config?.skill_opt,
				dispatcher: ctx.evaluationModelDispatcher,
				parentSessionId: ctx.sessionID,
			}),
		description:
			'Execute the optimization loop (draft→smoke→validate; held-out set is single-use so at most one validation per run). Requires skill_opt.enabled=true and --confirm.',
		subcommandOf: 'skill-opt',
		args: '<slug> --confirm [--json] [--models <csv>]',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'skill-opt status': {
		handler: (ctx) => handleSkillOptStatus(ctx.directory, ctx.args),
		description: 'Show the current candidate lifecycle state',
		subcommandOf: 'skill-opt',
		args: '<slug> <candidateId> [--json]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'skill-opt diff': {
		handler: (ctx) => handleSkillOptDiff(ctx.directory, ctx.args),
		description: 'Show baseline-vs-candidate diff summary for a candidate',
		subcommandOf: 'skill-opt',
		args: '<slug> <candidateId> [--json]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'skill-opt approve': {
		handler: (ctx) => handleSkillOptApprove(ctx.directory, ctx.args),
		description:
			'Activate a pending candidate (human-only; requires --expected-content-hash)',
		subcommandOf: 'skill-opt',
		args: '<slug> <candidateId> --expected-content-hash <hash> [--json]',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'skill-opt reject': {
		handler: (ctx) => handleSkillOptReject(ctx.directory, ctx.args),
		description:
			'Record a rejection for a candidate (no active-skill mutation)',
		subcommandOf: 'skill-opt',
		args: '<slug> <candidateId> [--json]',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'skill-opt rollback': {
		handler: (ctx) => handleSkillOptRollback(ctx.directory, ctx.args),
		description:
			'Restore the pre-activation snapshot (appends a rolled_back event)',
		subcommandOf: 'skill-opt',
		args: '<slug> <candidateId> [--json]',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'skill-opt history': {
		handler: (ctx) => handleSkillOptHistory(ctx.directory, ctx.args),
		description: 'Show the append-only lifecycle event log for a candidate',
		subcommandOf: 'skill-opt',
		args: '<slug> <candidateId> [--json]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'harness-opt': {
		handler: (ctx) =>
			handleHarnessOptPlan(ctx.directory, ctx.args, {
				parentSessionId: ctx.sessionID,
			}),
		description:
			'Governed HarnessOpt capstone (issue #2503). Freezes the comparative task set and drives isolated, approved, reversible optimization rounds through the evaluation substrate.',
		args: 'plan|run|status|stop|history [--tasks <json>] [--split train|validation|test] [--seed <s>] [--confirm] [--json] [--reason <text>]',
		details:
			'Disabled by default. `run` requires harness_opt.enabled=true AND --confirm, executes one governed round in a disposable worktree (a test split consumes the held-out set exactly once, substrate-enforced), and records durable lineage with task-cost accounting (unknown-not-zero). Activation/rollback stay on /swarm approve-write + the harness store; the controller never mutates the live harness.',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'harness-opt plan': {
		handler: (ctx) =>
			handleHarnessOptPlan(ctx.directory, ctx.args, {
				parentSessionId: ctx.sessionID,
			}),
		description:
			'Freeze the comparative task set and report loop status (dry-run)',
		subcommandOf: 'harness-opt',
		args: '--tasks <json> [--split train|validation|test] [--seed <s>] [--json]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'harness-opt run': {
		handler: (ctx) =>
			handleHarnessOptRun(ctx.directory, ctx.args, {
				config: ctx.config?.harness_opt,
				dispatcher: ctx.evaluationModelDispatcher,
				parentSessionId: ctx.sessionID,
			}),
		description:
			'Execute ONE governed optimization round in a disposable worktree. Requires harness_opt.enabled=true and --confirm; a test split consumes the held-out set exactly once.',
		subcommandOf: 'harness-opt',
		args: '--tasks <json> --confirm [--split train|validation|test] [--seed <s>] [--json]',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'harness-opt status': {
		handler: (ctx) => handleHarnessOptStatus(ctx.directory, ctx.args),
		description: 'Show loop status and the latest round lineage summary',
		subcommandOf: 'harness-opt',
		args: '[--json]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'harness-opt stop': {
		handler: (ctx) => handleHarnessOptStop(ctx.directory, ctx.args),
		description:
			'Human-only operator stop: halt governed rounds with a recorded reason',
		subcommandOf: 'harness-opt',
		args: '[--reason <text>] [--json]',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'harness-opt compare': {
		handler: (ctx) =>
			handleHarnessOptCompare(ctx.directory, ctx.args, {
				config: ctx.config?.harness_opt,
				dispatcher: ctx.evaluationModelDispatcher,
				parentSessionId: ctx.sessionID,
			}),
		description:
			'Separately executable comparative evaluation (issue #2503): baseline, ablation, and simple-agent arms on one frozen task population with an independently validated manifest, the independent oracle verdict, and a retained pilot-graduation record.',
		subcommandOf: 'harness-opt',
		args: '--tasks <json> --confirm [--manifest <json>] [--seed <s>] [--lower-ci <n>] [--json]',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'harness-opt history': {
		handler: (ctx) => handleHarnessOptHistory(ctx.directory, ctx.args),
		description: 'List durable round lineage records (bounded to the last 20)',
		subcommandOf: 'harness-opt',
		args: '[--json]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	review: {
		handler: handleReviewCommand,
		description: 'Run the independent review model against a selected Git diff',
		args: '--base <ref>, --range <from..to|from...to>, --working-tree, --json',
		details:
			'Collects one bounded canonical diff, dispatches the configured reviewer in a fresh read-only session, optionally validates eligible HIGH/CRITICAL findings when configured or required by gate mode, and persists the receipt and evidence. With no selector, reviews the default merge-base plus working-tree scope.',
		category: 'diagnostics',
		toolPolicy: 'human-only',
	},
	costs: {
		handler: (ctx) => handleCostsCommand(ctx.directory, ctx.args),
		description: 'Show per-agent and per-task token/cost telemetry [--json]',
		args: '--json',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	report: {
		handler: (ctx) => handleReportCommand(ctx.directory, ctx.args),
		description:
			'Report swarm observability events from the SQLite query authority [--task <id>] [--session <id>] [--trace <id>] [--run <batchId>] [--since <ISO-8601>] [--json]',
		args: '--task <id>, --session <id>, --trace <id>, --run <batchId>, --since <ISO-8601>, --json',
		details:
			'Bounded, deterministic query over the observability events store in .swarm/swarm.db (the first run performs a bounded, idempotent legacy-import into the local sink). --run filters the lane/dispatch batch axis (workflow.batchId). Unmatched delegation begins are disclosed, never fabricated into ends. Includes a Task attempts (cohort) section (issue #2676): execution-attempt records folded through a snapshot-qualified cohort with per-class counts, known/unavailable cost split, uncertainty, and an explicit causal-rate qualification line. --json emits a schemaVersion-tagged block (schema v2 adds the taskAttempts cohort field).',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	dashboard: {
		handler: (ctx) => handleDashboardCommand(ctx.directory, ctx.args),
		description:
			'Show the opt-in local mission-control dashboard URL and status (issue #2509)',
		details:
			'Read-only status for the opt-in loopback dashboard over durable swarm state (gates & circuits, delegation age bands, lane liveness, task board, activity timeline). Disabled by default; enable with dashboard.port > 0 in opencode-swarm.json. Never starts or stops the listener — lifecycle belongs to plugin init; the dashboard itself performs no mutations.',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	learning: {
		handler: (ctx) => handleLearningCommand(ctx.directory, ctx.args),
		description: 'Show learning metrics and violation trends',
		args: '--json, --phase <N>',
		details:
			'Computes aggregate learning metrics from knowledge events: violation-rate trends, directive application rates, escalation frequency, per-entry ROI, and never-applied entries. Surfaces a learning summary for the curator digest.',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	export: {
		handler: (ctx) => handleExportCommand(ctx.directory, ctx.args),
		description: 'Export plan and context as JSON',
		args: '',
		details:
			'Exports the current plan and context as JSON to stdout. Useful for piping to external tools or debugging swarm state.',
		category: 'utility',
		clashesWithNativeCcCommand: '/export',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	'dataset consent': {
		handler: (ctx) => handleDatasetConsentCommand(ctx.directory, ctx.args),
		description:
			'Human-only grant/revoke of the training-content consent record (two-step confirm token)',
		args: '[--confirm=<token>] [--revoke] [--max-bytes N] [--max-records N] [--retention-days N]',
		details:
			'Issue #2486 (D7). Training-content capture is OFF by default and cannot be enabled by config, env, agents, or tools — only by this durable, project-bound consent record under .swarm/training/v1/consent.json. Bare invocation prints the consent terms (purpose, content classes, redaction, hard quota ceilings) and issues a 15-minute confirmation token; --confirm=<token> writes the grant (quotas clamp to the ceilings, never above); --revoke stops capture immediately (physical deletion is /swarm dataset withdraw). Since #3840 the redaction version is informational redactor provenance, not a consent-terms boundary: the consent terms (purpose, content classes, quotas, retention, expiry) are the authorization surface, so a consent granted under an older redactor stays valid and capture continues — the running redactor only removes more content before storage. The preview prints the running version. Remediation for already-stored pre-v2 content: docs/training-vault-remediation.md.',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'dataset withdraw': {
		handler: (ctx) => handleDatasetWithdrawCommand(ctx.directory, ctx.args),
		description:
			'Human-only destructive withdrawal: purge vault content, tombstone, revoke exports',
		args: '[--confirm=<token>]',
		details:
			'Issue #2486 (D7). Preview-first: the bare command shows exactly what would be deleted (records, bytes, exports to revoke) and issues a 15-minute confirmation token. --confirm=<token> physically empties the vault records file, appends a durable withdrawal tombstone (never deleted by any later operation), writes REVOKED.json revocation manifests into every export still under plugin control, and marks the consent withdrawn.',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'dataset export': {
		handler: (ctx) => handleDatasetExportCommand(ctx.directory, ctx.args),
		description:
			'Human-only governed dataset export (deterministic bundle + manifest, two-step confirm token)',
		args: '[--kind <k>[,<k>]] [--session <id>] [--task <id>] [--since <ISO>] [--validation-ratio <0..0.5>] [--confirm=<token>]',
		details:
			'Issue #2486 (D7). Side-effect-free preview by default: export id, record counts (train/validation split, quarantined excluded), estimated size, destination, and a 15-minute confirmation token. --confirm=<token> writes the deterministic bundle (records.jsonl, train.jsonl, validation.jsonl, manifest.json with sha256 checksums, schema version, echoed filters, and a session-coherent split) under .swarm/training/v1/exports/<export-id>/; identical re-exports are idempotent. Since #3840 every exported record is re-redacted by the running redactor, so the manifest reports the source redaction versions represented separately from the verified floor, and an export that cannot safely redact a record publishes nothing. The existing /swarm export (plan+context JSON) is unchanged.',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	// Aliases for the TUI shortcuts 'swarm-dataset-{consent,withdraw,export}',
	// which normalize to the single dash tokens 'dataset-consent' etc. Without
	// these aliases resolveCommand(['dataset-consent']) returns null and the TUI
	// reports "command not found" (src/commands/shortcut-resolution.test.ts).
	// Mirrors the 'pr-subscribe' alias pattern; each alias inherits the
	// canonical human-only tool policy via canonicalCommandKey (aliasOf).
	'dataset-consent': {
		description:
			'Human-only grant/revoke of the training-content consent record (two-step confirm token)',
		aliasOf: 'dataset consent',
		deprecated: true,
	},
	'dataset-withdraw': {
		description:
			'Human-only destructive withdrawal: purge vault content, tombstone, revoke exports',
		aliasOf: 'dataset withdraw',
		deprecated: true,
	},
	'dataset-export': {
		description:
			'Human-only governed dataset export (deterministic bundle + manifest, two-step confirm token)',
		aliasOf: 'dataset export',
		deprecated: true,
	},
	evidence: {
		handler: (ctx) => handleEvidenceCommand(ctx.directory, ctx.args),
		description: 'Show evidence bundles [taskId]',
		args: '<taskId>',
		details:
			'Displays review results, test verdicts, and other evidence bundles for the given task ID (e.g., "2.1").',
		category: 'utility',
		toolPolicy: 'agent',
	},
	receipt: {
		handler: (ctx) => handleReceiptCommand(ctx.directory, ctx.args),
		description:
			'Emit or verify verification receipts <task|phase> <id> [--export] | --verify <bundle>',
		args: '<task|phase> <id> [--export] | --verify <bundle>',
		details:
			'Emits a portable, hash-backed record of the durably recorded gate outcomes for a task or phase (JSON + Markdown under .swarm/evidence/receipts/; --export writes a PR-attachable bundle under .swarm/plan-export/, reaped at close). --verify re-checks every recorded hash in a bundle on any machine (including a fresh clone) and exits nonzero on any mismatch with a typed failure (corrupt_json, unsupported_format_version, schema_mismatch, receipt_hash_mismatch, missing_artifact, digest_mismatch, path_escape).',
		category: 'utility',
		// Intentional asymmetry (PR #3550 disposition, critic-reviewed): the
		// command is agent-reachable while the receipt TOOL's agents list
		// (src/tools/tool-metadata.ts) names only architect/reviewer/
		// critic_finding_validator. Receipt content derives solely from
		// durable state plus emitter constants — the caller cannot influence
		// what a receipt attests — so broader call-path reachability cannot
		// forge content, and stamping an emitter identity would be equally
		// forgeable without an attestation key. Do not narrow the tool's
		// agents list or the command's toolPolicy (or add an emitter field)
		// without first deciding emitter authority and the out-of-band
		// report anchor (trigger: the first consumer that gates on receipt
		// authenticity). Known attestation gaps tracked separately:
		// task-arm outcome fidelity — issue #3560.
		toolPolicy: 'agent',
	},
	'evidence summary': {
		handler: (ctx) => handleEvidenceSummaryCommand(ctx.directory),
		description: 'Generate evidence summary with completion ratio and blockers',
		subcommandOf: 'evidence',
		args: '',
		details:
			'Generates a summary showing completion ratio across all tasks, lists blockers, and identifies missing evidence.',
		category: 'utility',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	// Alias for TUI shortcut 'swarm-evidence-summary' which extracts subcommand as 'evidence-summary' (dash).
	// Without this alias the shortcut resolves to null and shows help text instead of running the command.
	'evidence-summary': {
		description: 'Generate evidence summary with completion ratio and blockers',
		subcommandOf: 'evidence',
		args: '',
		details:
			'Generates a summary showing completion ratio across all tasks, lists blockers, and identifies missing evidence.',
		category: 'utility',
		aliasOf: 'evidence summary',
		deprecated: true,
	},
	// Deprecation aliases for confusing command names
	doctor: {
		description: 'Run config doctor checks',
		category: 'diagnostics',
		aliasOf: 'config doctor',
		deprecated: true,
		clashesWithNativeCcCommand: '/doctor',
	},
	info: {
		description:
			'Show current swarm state, including background-work health when tracking is active',
		category: 'core',
		aliasOf: 'status',
		deprecated: true,
	},
	'list-agents': {
		description: 'List registered agents',
		category: 'core',
		aliasOf: 'agents',
		deprecated: true,
	},
	health: {
		description: 'Run health check on swarm state',
		category: 'diagnostics',
		aliasOf: 'diagnose',
		deprecated: true,
	},
	check: {
		description: 'Run preflight automation checks',
		category: 'diagnostics',
		aliasOf: 'preflight',
		deprecated: true,
	},
	clear: {
		description:
			'Clear session state while preserving plan, evidence, and knowledge',
		category: 'utility',
		aliasOf: 'reset-session',
		deprecated: true,
	},
	archive: {
		handler: (ctx) => handleArchiveCommand(ctx.directory, ctx.args),
		description: 'Archive old evidence bundles [--dry-run]',
		details:
			'Archives evidence bundles older than max_age_days (config, default 90) or beyond max_bundles cap (config, default 1000). --dry-run previews which bundles would be archived without deleting them. Applies two-tier retention: age-based first, then count-based on oldest remaining.',
		args: '--dry-run',
		category: 'utility',
		toolPolicy: 'none',
	},
	curate: {
		handler: (ctx) =>
			handleCurateCommand(ctx.directory, ctx.args, {
				sessionID: ctx.sessionID,
			}),
		description: 'Run knowledge curation and hive promotion review',
		args: '',
		category: 'utility',
		toolPolicy: 'none',
	},
	consolidate: {
		handler: (ctx) =>
			handleConsolidateCommand(ctx.directory, ctx.args, {
				sessionID: ctx.sessionID,
			}),
		description:
			'Run quota-bounded skill-improver consolidation and stage skill proposals',
		details:
			'Runs the same consolidation pass used by scheduled skill_improver trigger points: queue hardening, skill-improver proposal writing, and optional draft-skill generation. It never auto-activates skills. Use --respect-interval to obey the configured cadence instead of forcing a run.',
		args: '--force, --respect-interval, --evaluate',
		category: 'utility',
		toolPolicy: 'restricted',
	},
	coupling: {
		handler: (ctx) => handleCouplingCommand(ctx.directory, ctx.args),
		description:
			'Measure plan coupling (p) and rank modules driving conflicts (Epic mode preview)',
		details:
			"Computes the coupling coefficient p = (conflicting task pairs) / (total task pairs) over the current plan, using Epic mode's combined path + co-change conflict signal. Surfaces per-module contention and a ranked decoupling roadmap. Declared scopes come from live `declare_scope` bindings (falling back to plan `files_touched`). Read-only and usable without Epic Mode on, but the co-change signal is included only when `epic.cochange.enabled` is true — otherwise p reflects path conflicts only and the report says the signal is disabled by config. `--suggest` adds Epic plan shaping for the whole plan (the advisory save_plan returns as `epic_shaping` when Epic is on): the plan's epic sizing and up to 5 suggestions — scope advice (declare-scope, narrow-scope) first, then by their effective-speedup gain: extract-prerequisite, isolate-hot-file, split-task, merge-tasks, each with a concrete save_plan patch. Read-only; bounded by a work budget (skipped-budget beyond it).",
		args: '--phase <n>, --threshold <-1..1>, --min-co-changes <n>, --format markdown|json, --persist, --suggest',
		category: 'diagnostics',
		toolPolicy: 'none',
	},
	epic: {
		handler: (ctx) => handleEpicCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Open, inspect, and close a plan-scoped epic (coupling-aware parallel execution of the current plan)',
		details:
			'An epic is bound to ONE plan: `start` opens it for the current plan, `close` ends it. Requires `epic.mode.enabled: true` in config (top-level `epic` block; no `turbo` block needed — the legacy `turbo.epic` path is still accepted and migrated). `start [--force]` refuses, in order: epic-disabled-by-config, host-unsupported (the host gives the plugin no OpenCode SDK client; on OpenCode 2 the v2 adapter ships one, so this refusal does not fire there — Epic is startable on OpenCode 2 via the native v2 /swarm command dispatch, #3169 Phase 4), no-plan / plan-ledger-unreadable, epic-already-open (idempotent for the same plan) / epic-open-for-other-plan, turbo-active (config turbo_mode, a session with Turbo on, or a running Lean run — Epic enables neither Lean nor Turbo and never waives per-task QA), dirty-baseline (git: uncommitted changes outside .swarm/), detached-head / epic-branch-exists (epic-branch policy), in-flight-coders (any coder dispatch, background delegation, unsettled settlement, or preserved/recovery lane), not-epic-sized (too few pending tasks, insufficient scope coverage, or insufficient effective speedup — run it in Balanced, or reshape it with the plan-shaping suggestions shown; `--force` overrides and is recorded). Non-git projects run an epic serially (one task per wave). Git epics default to `epic.commit_policy: "epic-branch"`: start checks out `swarm/epic/<epicKey>` and every Epic commit goes there (epic_next_wave blocks with epic-branch-mismatch, and no landing or residue is committed, while HEAD is elsewhere); `current-branch` keeps commits on the starting branch. In a git epic every coder runs in an isolated worktree (refused EPIC_ISOLATION_DEGRADED when isolation is unavailable) and lands as a `swarm(task <id>): …` merge commit; main-tree files a non-coder writer (test_engineer, docs) wrote for a task are committed as residue of that task; update_task_status writes nothing to git; wave close records the commit of each task as `refs/swarm/epics/<epicKey>/tasks/<id>` (deleted at close unless `epic.retain_refs`; never pushed by default). While open, the architect calls epic_next_wave and does what its status says: it issues one wave at a time (tasks with non-conflicting declared scopes — exclusive tasks alone, at most one task per densely coupled component; phases strictly in order), the architect dispatches one Task per taskId in ONE message and runs per-task QA (pre_check_batch → reviewer + test_engineer → update_task_status(completed)), and the next epic_next_wave closes the wave (recording outcomes and declared-vs-actual divergence) and issues the next; when a phase is done it returns phase-ready-for-review → epic_phase_review → phase_complete. `close [--abandon] [--land squash|merge|none]` refuses while tasks are pending (or the epic is orphaned / unreadable) unless `--abandon`, refuses a dirty tree before landing, writes a close report (epic-report-v2, embedding the epic scorecard) to .swarm/epic/reports/ and .swarm/epic-prior/reports/ (newest 50 kept), and lands the epic branch onto the original branch: squash (default — staged, uncommitted changes for you to review and commit), merge (a --no-ff merge commit), or none (switch back only). The epic branch is kept (remove it with `git branch -D` once committed). A landing conflict is rolled back (the attempted squash or merge is undone) and the epic stays closing — rerun close to resume. `--abandon` never lands; it switches back to the original branch when the tree is clean. `status [--repair-refs]` (also bare /swarm epic) shows the epic, its waves, phases, the task components recorded with the latest wave and recorded divergence, orphan detection (plan renamed or replaced), sentinel/row repair, recorded worktree merge failures, and retires legacy Epic v1 session state once; `--repair-refs` re-adopts task commits a rebase or amend made unreachable from HEAD. `report [<key>|last] [--format json]` shows the epic scorecard: live for the open epic (bare `report`), else from the close report of a past epic in .swarm/epic-prior/reports/ (`last` = newest; `<key>` = a report or epic key) — tasks completed in the epic, waves (count, width), time over closed waves (wave span, task issue→resolve time, and their ratio, a concurrency factor that is NOT a speedup: it includes queueing behind serialized QA), conflicts (merge-back failures, undeclared writes), rework (extra generations, reopens), first-pass gate rates (upper bounds: the failure history is bounded), forced/sizing at start and learned hot files. Epics learn from their outcomes: undeclared writes teach learned co-writes (a task declaring D that also wrote f makes later tasks declaring D conflict with tasks on f — planner analysis only, never write authorization) and incidents (undeclared writes, merge conflicts, Stage B failures, rework, reopens) in excess of clean exposures make a file hot (a task declaring it runs alone) — undeclared writes its strongest learned co-writer explains are discounted (expansion already separates them), so one declarer writing a file is not heat; an empty history learns nothing (neutral start). Each wave close updates the posterior of the epic; close merges it into the project prior .swarm/epic-prior/learning.json (decayed per epic and by age; kept across /swarm close; `epic.learning.*`). `learning` shows what the planner learned and uses now; `prior [show]` shows the project prior; `prior reset` previews and prints a single-use confirm token (15 minutes); `prior reset --confirm=<token>` clears it. Also: clear-merge-failure <taskId> [--confirm]. The former `on` / `off` toggles, the `decide` / `last` subcommands and `calibration` (renamed `learning`) were removed.',
		args: 'start [--force] | close [--abandon] [--land squash|merge|none] | status [--repair-refs] | report [<key>|last] [--format json] | learning | prior [show|reset [--confirm=<token>]] | clear-merge-failure <taskId> [--confirm]',
		category: 'diagnostics',
		// #3169: schema-visible as human-only so swarm_command returns the
		// ask-the-user refusal instead of a Zod enum rejection on hosts where
		// /swarm slash routing is unavailable (OpenCode 2 headless); an epic is
		// opened by the user, never by the agent itself.
		toolPolicy: 'human-only',
	},
	'dark-matter': {
		handler: (ctx) => handleDarkMatterCommand(ctx.directory, ctx.args),
		description: 'Detect hidden file couplings via co-change NPMI analysis',
		args: '--threshold <number>, --min-commits <number>',
		category: 'diagnostics',
		toolPolicy: 'none',
	},
	finalize: {
		handler: (ctx) =>
			handleCloseCommand(ctx.directory, ctx.args, {
				sessionID: ctx.sessionID,
			}),
		description:
			'Use /swarm finalize to finalize the swarm project and archive evidence',
		details:
			'Idempotent 4-stage terminal finalization: (1) finalize writes retrospectives for in-progress phases, (2) archive creates timestamped bundle of swarm artifacts and evidence, (3) clean removes active-state files for a clean slate, (4) align performs aggressive git reset --hard to the default remote branch, discarding uncommitted changes and gitignored build artifacts (user-created untracked files are preserved); falls back to a cautious reset that preserves uncommitted changes when the aggressive path cannot proceed. Alignment re-verifies the tracked tree immediately before its destructive reset and aborts fail-closed (leaving alignment undone) when tracked files changed after the close gate was verified or the status cannot be re-read (#2953). WARNING: alignment discards local changes and gitignored files. Resets agent sessions, delegation chains, and active-agent mappings. Reads .swarm/close-lessons.md for explicit lessons and runs curation. Cleanup: knowledge.jsonl is preserved; plan.json, plan.md, events.jsonl, handoff.*, run-memory.jsonl, and summaries/ are removed. An open epic (Epic Mode) is first closed as abandoned-by-swarm-close (it never lands; its close report is archived); .swarm/epic/ is cleaned, while .swarm/epic-prior/ (learning prior and past epic reports) is preserved. Use --skill-review to run the quota-bounded skill_improver in proposal mode. Use --dry-run to preview what finalize would archive, clean, and align without taking the lock or changing anything.',
		args: '--prune-branches, --skill-review, --dry-run',
		category: 'core',
		toolPolicy: 'none',
	},
	close: {
		description:
			'Use /swarm close (deprecated alias) to finalize and archive swarm state',
		details:
			'Deprecated alias for /swarm finalize. Preserved for backward compatibility. Supports the same flags, including --dry-run.',
		args: '--prune-branches, --skill-review, --dry-run',
		category: 'core',
		aliasOf: 'finalize',
		deprecated: true,
	},
	'post-mortem': {
		handler: (ctx) =>
			handlePostMortemCommand(ctx.directory, ctx.args, {
				sessionID: ctx.sessionID,
			}),
		description:
			'Run the post-mortem agent: project-end synthesis, queue triage, and final curation pass',
		details:
			'Reads .swarm/ evidence (knowledge entries, events, curator digests, proposals, retrospectives, drift reports) and produces a post-mortem report at .swarm/post-mortem-{planId}.md. Idempotent: re-runs skip if report exists unless --force is passed. Use --scope session to limit knowledge event aggregation to the current session; project scope is the default.',
		args: '--force, --scope session|project',
		category: 'core',
		toolPolicy: 'agent',
	},
	concurrency: {
		handler: (ctx) =>
			handleConcurrencyCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Manage runtime concurrency override for plan execution [set|status|reset]',
		args: 'set <N|preset>, status, reset',
		details:
			'Sets, queries, or clears a session-scoped concurrency override for max_concurrent_tasks during plan execution.\n' +
			"When set, the override takes precedence over the plan's locked execution_profile.max_concurrent_tasks.\n" +
			'The override is session-scoped — it does not modify the plan and is cleared on session reset.\n' +
			'While an epic is open (Epic Mode), the override is not consulted: the epic wave width (turbo.lean.max_parallel_coders, default 4) governs.\n' +
			'\n' +
			'Subcommands:\n' +
			'  concurrency set <N>          — Set session concurrency to N (1-64)\n' +
			'  concurrency set <preset>      — Set to preset: min (1), medium (3), max (8)\n' +
			'  concurrency status            — Show effective concurrency (override, plan baseline, operational effective)\n' +
			'  concurrency reset             — Clear the session concurrency override\n' +
			'\n' +
			'Session-scoped — resets on new session.',
		category: 'utility',
		toolPolicy: 'none',
	},
	simulate: {
		handler: (ctx) => handleSimulateCommand(ctx.directory, ctx.args),
		description:
			'Dry-run hidden coupling analysis with configurable thresholds',
		args: '--threshold <number>, --min-commits <number>',
		category: 'diagnostics',
		toolPolicy: 'none',
	},
	sdd: {
		handler: (ctx) => handleSddCommand(ctx.directory, ctx.args),
		description:
			'Manage OpenSpec-compatible SDD artifacts and effective spec projection',
		args: 'status|validate|project [--json] [--change <id>] [--dry-run] [--source <provider>] [--feature <id>|all] [--overwrite]',
		details:
			'Parent command for spec-driven development artifacts. Use sdd status to inspect .swarm/spec.md plus openspec/ artifacts, sdd validate to validate OpenSpec-compatible deltas, and sdd project to materialize the effective spec into .swarm/spec.md for planning. Spec-Kit: sdd project projects ALL features with feature-scoped ids (featureId/FR-nnn) when several exist; --feature <id> selects one (v1 bare-id output); --feature all is the explicit multi-feature alias (project only). Provider selection precedence: --source <provider> beats SWARM_SDD_SOURCE, which beats sdd.source in the config (.opencode/opencode-swarm.json or the user config), which beats auto-detection; a selection from any non-flag source is final and /swarm sdd status reports where it came from.',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'sdd status': {
		handler: (ctx) => handleSddStatusCommand(ctx.directory, ctx.args),
		description:
			'Show OpenSpec-compatible SDD status and effective spec source',
		subcommandOf: 'sdd',
		args: '[--json]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'sdd validate': {
		handler: (ctx) => handleSddValidateCommand(ctx.directory, ctx.args),
		description:
			'Validate OpenSpec-compatible artifacts and effective spec projection',
		subcommandOf: 'sdd',
		args: '[--json] [--change <id>]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'sdd project': {
		handler: (ctx) => handleSddProjectCommand(ctx.directory, ctx.args),
		description:
			'Materialize the OpenSpec-compatible effective spec into .swarm/spec.md',
		subcommandOf: 'sdd',
		args: '[--dry-run] [--overwrite] [--json] [--change <id>]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	// Aliases for the TUI shortcuts 'swarm-sdd-status' / 'swarm-sdd-validate' /
	// 'swarm-sdd-project', which normalize to single dash tokens. See the
	// 'pr-subscribe' alias note above. Each inherits its canonical tool policy
	// (sdd project is now agent-invocable; overwriting an existing native
	// .swarm/spec.md requires --overwrite — consent is obtained by the SKILL
	// layer, not the command) via canonicalCommandKey (aliasOf).
	'sdd-status': {
		description:
			'Show OpenSpec-compatible SDD status and effective spec source',
		aliasOf: 'sdd status',
		deprecated: true,
	},
	'sdd-validate': {
		description:
			'Validate OpenSpec-compatible artifacts and effective spec projection',
		aliasOf: 'sdd validate',
		deprecated: true,
	},
	'sdd-project': {
		description:
			'Materialize the OpenSpec-compatible effective spec into .swarm/spec.md',
		aliasOf: 'sdd project',
		deprecated: true,
	},
	analyze: {
		handler: (ctx) => handleAnalyzeCommand(ctx.directory, ctx.args),
		description: 'Analyze spec.md vs plan.md for requirement coverage gaps',
		args: '',
		category: 'agent',
		toolPolicy: 'none',
	},
	clarify: {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleClarifyCommand,
				undefined,
				undefined,
				'clarify-spec',
			),
		description: 'Clarify and refine an existing feature specification',
		args: '[description-text]',
		details: BUNDLED_WORKFLOW_REFUSAL_NOTE.trim(),
		category: 'agent',
		toolPolicy: 'none',
	},
	specify: {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleSpecifyCommand,
				undefined,
				undefined,
				'specify',
			),
		description: 'Generate or import a feature specification [description]',
		args: '[description-text]',
		details: BUNDLED_WORKFLOW_REFUSAL_NOTE.trim(),
		category: 'agent',
		toolPolicy: 'none',
	},
	brainstorm: {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleBrainstormCommand,
				undefined,
				undefined,
				'brainstorm',
			),
		description:
			'Enter architect MODE: BRAINSTORM — structured seven-phase planning workflow [topic]',
		args: '[topic-text]',
		details:
			'Triggers the architect to run the brainstorm workflow: CONTEXT SCAN, single-question DIALOGUE, APPROACHES, DESIGN SECTIONS, SPEC WRITE + SELF-REVIEW, QA GATE SELECTION, TRANSITION. Use for new plans where requirements need to be drawn out before writing spec.md / plan.md.' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	loop: {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleLoopCommand,
				undefined,
				undefined,
				'loop',
			),
		description:
			'Enter architect MODE: LOOP — compound-engineering loop: brainstorm → plan → build → review → improve, iterating until done [objective]',
		args: '<objective> [--max-cycles 1..5] [--autonomy checkpoint|auto] [--depth standard|exhaustive] [--resume]',
		details:
			`Triggers the architect to run the compound-engineering loop defined in ${BUNDLED_PROJECT_SKILL_ROOT}/loop/SKILL.md: BRAINSTORM (requirements) → PLAN (+ critic gate) → BUILD (execute) → REVIEW (independent reviewer + critic on the diff, report-only) → IMPROVE (phase-wrap retrospective + compounding learning capture), then evaluate stop conditions and loop for another improvement cycle if the objective is unmet and budget remains. Generator and reviewer/critic run in separate contexts; failing assertions must be fixed at the root cause, never weakened, mocked, or skipped. Defense-in-depth stop conditions: objective met, --max-cycles budget (default 3), no-progress/plateau, oscillation, unrecoverable error, or explicit user stop. --autonomy auto (default) runs unattended with hard stops still enforced; --autonomy checkpoint pauses at phase gates for user approval. --depth exhaustive widens exploration. --resume continues an existing loop run from durable .swarm/loop/ state. Distinct from full-auto (a critic gate that intercepts phase completions and high-risk actions for review — it never plans, delegates, or executes; the architect retains all delegation duty) and turbo (parallel lanes within a phase): loop is a user-initiated, gated, compounding workflow.` +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	council: {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleCouncilCommand,
				undefined,
				undefined,
				'council',
			),
		description:
			'Enter architect MODE: COUNCIL — multi-model deliberation [question] [--spec-review]',
		args: '<question> [--spec-review]',
		details:
			'Triggers the architect to convene a three-agent General Council: ' +
			'Generalist (reviewer model), Skeptic (critic model), and Domain Expert (SME model). ' +
			'The architect first runs 1–3 targeted web searches and passes a compiled RESEARCH CONTEXT ' +
			'to all three agents before dispatching them in parallel. ' +
			'Agents deliberate using the NSED peer-review protocol (Round 1 independent, ' +
			'Round 2 MAINTAIN/CONCEDE/NUANCE for disagreements). ' +
			'The architect synthesizes the final answer from convene_general_council output. ' +
			'--spec-review switches to single-pass advisory mode. ' +
			'Requires council.general.enabled and a search key (Keenable: none; env: SPECSTREAM_API_KEY, SEARCHAPI_API_KEY; Tavily/Brave: searchApiKey or env) in the resolved config: global ~/.config/opencode/opencode-swarm.json, project .opencode/opencode-swarm.json overrides.' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	'abort-pr-workflow': {
		handler: (ctx) =>
			handleAbortPrWorkflowCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Clear a stuck PR_REVIEW/PR_FEEDBACK mechanical gate and stop the auto-resume loop [mode] [reason] or PR_FEEDBACK --cancel-publication <reason...> (cancelled_without_publication)',
		args: '[PR_REVIEW|PR_FEEDBACK] [reason...] | PR_FEEDBACK --cancel-publication <reason...>',
		details:
			'Human-only escape hatch for an unrecoverable PR_REVIEW or PR_FEEDBACK mechanical gate. When the architect cannot reach complete_pr_workflow — for example a compound `git fetch && git checkout` was rejected as read-only shell syntax, the PR head cannot be fetched, or the working tree is on the wrong branch — running this clears the durable gate state for the current session and stops the auto-resume loop without depending on the trapped model. The agent itself cannot run this command; it must call the abort_pr_workflow tool (or ask you to run this command). Both paths funnel into the same fail-closed abortPrWorkflow hook, which refuses while the workflow is armed for publication or while PR workflow lanes are still in flight. To cancel an armed PR_FEEDBACK publication without publishing, use the exact human syntax `PR_FEEDBACK --cancel-publication <reason...>`; it requires a non-empty reason, records the terminal `cancelled_without_publication` status with the observed remote head, and never grants push authority. A plain recovery or force abort never clears an armed window. This human-only force path has exactly one exception to the lane refusal (issue #2251): when the ONLY lanes still blocking are ones past the 30-minute staleness horizon that the liveness probe reports as still running — a lane nothing will ever settle on a schedule — it clears the gate anyway, names exactly which lanes it overrode, and finalizes their delegation records so the session can start a new PR workflow. Those sessions are NOT stopped and their output is NOT collected. A lane with a fresh updatedAt still blocks even under force, and any delegation record that still keeps the session blocked is named in the warning. When checkout preparation preserved a stash, the result instructs the caller to run prepare_pr_workflow_checkout operation=restore after the clear. An audit event is appended to .swarm/events.jsonl.',
		category: 'utility',
		toolPolicy: 'restricted',
	},
	'pr-feedback-loop': {
		handler: (ctx) =>
			handlePrFeedbackLoopCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Stop the autonomous PR babysitting settling loop for this session [stop] [reason...]',
		args: 'stop <reason...>',
		details:
			'Human-only stop for the #2502 settling loop (triple opt-in: pr_monitor.enabled + pr_monitor.auto_pr_feedback + pr_feedback_loop.enabled). stop cancels any armed publication generation via the audited #2584 no-publish route (fail-open when nothing is armed), records a terminal cancelled state with the operator-visible reason, clears claimed-but-unsettled monitor events from the session queue via the sanctioned queue-clear primitive, and writes an atomic cleanup receipt under .swarm/pr-feedback-loop-cleanups/. Idempotent: re-running returns the same terminal without duplicating effects. Never issues new wakes; a wake already in flight may still surface in the session, but the workflow gate refuses pushes against a cancelled generation. The reason is mandatory.',
		category: 'utility',
		toolPolicy: 'restricted',
	},
	'approve-plan-critic': {
		handler: (ctx) =>
			handleApprovePlanCriticCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Record a MANUAL plan-critic approval to unblock the critic_pre_plan execution gate [reason...]',
		args: '[reason...]',
		details:
			'Human-only escape hatch for the ratchet-tighter critic_pre_plan execution gate (issue #2012). When the critic already returned APPROVED but the mechanical snapshot recorder failed to persist it (verdict-format mismatch, dispatch-signal miss, or a plan.json read race), an enabled critic_pre_plan gate blocks coder delegation. Running this records a manual plan_critic_gate approval snapshot so the gate unblocks, with a distinct method: "manual_override" audit marker. The agent itself cannot run this command; it must call the approve_plan_critic tool (or ask you to run this command). Both paths funnel into the same forceRecordPlanCriticApproval hook, which requires an active architect session. An audit event is appended to .swarm/events.jsonl. Prefer re-running MODE: CRITIC-GATE first; use this only as an escape hatch when a legitimate APPROVED was lost.',
		category: 'utility',
		toolPolicy: 'restricted',
	},
	'pr-review': {
		handler: async (ctx) => {
			if (ctx.args.includes('--release-head')) {
				const releaseReview = parseReleaseReviewArgs(ctx.args);
				if (
					stripKnownSwarmPrefix(ctx.activeAgentName ?? '') !== 'architect' ||
					!releaseReview
				) {
					return 'BLOCKED: release review requires the architect, a GitHub PR URL, and an exact head.';
				}
				return handleModeCommandWithBundledSkills(
					ctx,
					(directory) => {
						const { url, head } = releaseReview;
						const signal = handlePrReviewCommand(directory, [url]);
						if (signal !== `[MODE: PR_REVIEW pr="${url}" council=false]`) {
							return 'BLOCKED: release review requires a canonical GitHub PR URL.';
						}
						return `${signal} Release review requires checkout and binding to ${head}. Complete the native review and submit it before resuming merge admission.`;
					},
					'PR_REVIEW',
					{ releaseReview },
					'swarm-pr-review',
				);
			}
			return handleModeCommandWithBundledSkills(
				ctx,
				handlePrReviewCommand,
				'PR_REVIEW',
				{ releaseReview: null },
				'swarm-pr-review',
			);
		},
		description:
			'Launch deep PR review with multi-lane analysis [url] [--council]',
		args: '<pr-url|owner/repo#N|N> [--council] | <GitHub PR URL> --release-head <full SHA>',
		details:
			'Launches a structured PR review: preserves dirty state, verifies and binds an exact detached PR head, reconstructs PR intent via obligation extraction cascade, computes a depth tier (S/M/L) from the bound merge-base diff, launches the base explorer wave through dispatch_lanes_async (all 6 review dimensions covered on every PR — six singleton lanes at tier L, consolidated owned_workflow_lanes partitions at tiers S/M) while the architect keeps doing non-dependent work, and polls collect_lane_results incrementally. It evaluates an exact 11-row repository-agnostic risk-family ledger, records applicable rows as MATCHED and concretely inapplicable rows as provenance-free NOT_TRIGGERED, always keeps unclassified-risk MATCHED, and dispatches micro work only for MATCHED families (dedicated lanes at tier L, consolidated sweeps at S/M). It then validates findings through independent reviewer confirmation, applies critic challenge to HIGH/CRITICAL findings, and synthesizes only after matched coverage is closed. Failed obligations retry through the same structured async mode and exact PR head; blocking or direct-Task dispatch is not provenance-equivalent, so unclosed matched coverage leaves the review BLOCKED rather than degraded. --council variant fires adversarial multi-model review. Supports full GitHub URL, owner/repo#N shorthand, or bare PR number (resolves against origin remote). For release admission, the architect uses the full GitHub PR URL and exact head SHA.' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'agent',
	},
	'pr-feedback': {
		handler: (ctx) => handlePrFeedbackCommandWithTransition(ctx),
		description:
			'Ingest and close known PR feedback (review comments, CI failures, conflicts) [pr] [instructions]',
		args: '[url|owner/repo#N|N] [instructions...]',
		details:
			'Triggers MODE: PR_FEEDBACK — ingests existing pull-request feedback (review threads, requested changes, CI/check failures, merge conflicts, stale branch state, pasted notes), verifies every claim against source, clusters related problems, fixes confirmed items, validates the branch, and reports closure status for every ledger item. Distinct from /swarm pr-review, which discovers new findings. On a PR the default run continues to green CI and a monitored merge, then a session retrospective and the memory closeout. It merges only when your own words ask for the merge (for example "/swarm pr-feedback 123 and merge"; a question or mention never counts) or you answer yes to its merge question. "Fixes only" skips CI and the merge; "no merge" skips only the merge. The PR reference is optional: with none, the architect builds the ledger from the current PR/branch; text after the reference is forwarded as extra instructions. Supports full GitHub URL, owner/repo#N shorthand, or bare PR number (resolved against origin).' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	ci: {
		handler: (ctx) => handleCiCommand(ctx),
		description:
			'Advisory headless CI: evaluate the repo gate/evidence state read-only with machine exit codes [--timeout-ms <n>] [--json]',
		args: '--timeout-ms <n>, --json',
		details:
			'Host-decoupled, read-only evaluation of the checked-out repo (#2497): per-task required gates (tri-state evidence), plan-critic approval, and evidence-quality thresholds, composed from the authoritative readers. Exits 0 only when every evaluated gate passes; 1 on any violation, no-data, corrupt evidence, or a missing plan; 2 on cancellation (SIGINT/SIGTERM); 3 on deadline/internal error. Emits a Markdown report plus a [SWARM_CI_JSON] machine block. Never writes to .swarm and cannot satisfy or bypass any gate; runs with no TTY and no OpenCode host.',
		category: 'diagnostics',
		toolPolicy: 'none',
	},
	'ci-monitor': {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleCiMonitorCommand,
				undefined,
				undefined,
				'swarm-ci-monitor',
			),
		description:
			'Drive an already-reviewed, approved PR to green and merged (monitor CI, fix, merge) [pr]',
		args: '<pr-url|owner/repo#N|N>',
		details:
			'Triggers MODE: CI_MONITOR — takes an already human-reviewed, approved PR, exhaustively researches every CI failure, fixes it end-to-end, iterates until all required checks are green (max 5 fix cycles), then merges via `gh pr merge` (no strategy flag on a merge-queue base; the allowed method on a direct base). Invoke only after human review is complete; the skill re-verifies reviewDecision: APPROVED and mergeable state before doing anything destructive. Distinct from /swarm pr-subscribe, which passively watches a PR without a merge terminal. Supports full GitHub URL, owner/repo#N shorthand, or bare PR number (resolved against origin).' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	'pr subscribe': {
		handler: (ctx) =>
			handlePrSubscribeCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Subscribe the current session to PR state-change notifications',
		args: '<pr-url|owner/repo#N|N>',
		details:
			'Subscribes the current session to PR state-change events for the specified PR. When pr_monitor.enabled is true, the background polling worker detects CI failures, new comments, review state changes (changes requested / approved), merge conflicts and conflict resolutions, and merge/close events — each gated by its pr_monitor notify_* config flag (notify_ci_success defaults to false). Delivery follows pr_monitor.event_delivery: "prompt" (default) wakes the subscribed session with a structured <pr-activity> message; "advisory" queues session-scoped advisories with dedup tokens for the next turn. Subscriptions are idempotent, capped by pr_monitor.max_subscriptions, and agent-callable. Supports full GitHub URL, owner/repo#N shorthand, or bare PR number (resolved against origin). Requires pr_monitor.enabled: true in config.',
		category: 'agent',
		toolPolicy: 'agent',
	},
	// Alias for the TUI shortcut 'swarm-pr-subscribe', which normalizes to the
	// single dash token 'pr-subscribe'. Without this alias
	// resolveCommand(['pr-subscribe']) returns null and the TUI reports
	// "command not found" instead of running the command. Mirrors the
	// 'config-doctor'/'doctor-tools' alias pattern. The alias inherits the
	// canonical agent tool policy via canonicalCommandKey (aliasOf).
	'pr-subscribe': {
		description:
			'Subscribe the current session to PR state-change notifications',
		aliasOf: 'pr subscribe',
		deprecated: true,
	},
	'pr unsubscribe': {
		handler: (ctx) =>
			handlePrUnsubscribeCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Unsubscribe the current session from PR state-change notifications',
		args: '<pr-url|owner/repo#N|N>',
		details:
			'Unsubscribes the current session from PR state-change events for the specified PR. Removes the active subscription record (idempotent; agent-callable). Supports full GitHub URL, owner/repo#N shorthand, or bare PR number (resolved against origin).',
		category: 'agent',
		toolPolicy: 'agent',
	},
	// Alias for the TUI shortcut 'swarm-pr-unsubscribe' (normalizes to
	// 'pr-unsubscribe'). See the 'pr-subscribe' alias note above.
	'pr-unsubscribe': {
		description:
			'Unsubscribe the current session from PR state-change notifications',
		aliasOf: 'pr unsubscribe',
		deprecated: true,
	},
	'pr status': {
		handler: (ctx) =>
			handlePrMonitorStatusCommand(
				ctx.directory,
				ctx.args,
				ctx.sessionID,
				ctx.source,
			),
		description: 'Show PR monitor subscription status for the current session',
		args: '',
		details:
			'Displays all active PR subscriptions for the current session. Shows PR URL, last checked time, watching status, and error count per subscription. Also shows total active subscriptions across all sessions.',
		category: 'agent',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	// Alias for the TUI shortcut 'swarm-pr-status' (normalizes to 'pr-status').
	// See the 'pr-subscribe' alias note above.
	'pr-status': {
		description: 'Show PR monitor subscription status for the current session',
		aliasOf: 'pr status',
		deprecated: true,
	},
	'ci-simulate': {
		handler: (ctx) => handleCiSimulateCommand(ctx.directory, ctx.args),
		description:
			'Create a temporary merge-result worktree and run CI before merge queue entry',
		args: '[pr-ref] [--base <ref>]',
		details:
			'Creates a detached temporary worktree under the OS temp dir (swarm-ci-simulate) from the base — an explicit validated --base <ref> when given (stacked/release-branch PRs), otherwise the detected default remote branch (origin/HEAD, init.defaultBranch, origin/main, origin/master, verified to exist) — merges the given PR ref (or the current ref), runs fixed local CI gates (typecheck, lint, build, test), then removes the worktree non-force and prunes metadata. Worktree removal is fail-closed: a blocked or dirty worktree is surfaced, never force-deleted. Intended as a pre-queue merge_group simulation helper.',
		category: 'agent',
		toolPolicy: 'agent',
	},
	'deep-dive': {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleDeepDiveCommand,
				undefined,
				undefined,
				'deep-dive',
			),
		description:
			'Launch deep codebase audit with parallel explorer waves, dual reviewers, and critic challenge [scope]',
		args: '<scope> [--profile standard|security|ux|architecture|full] [--max-explorers 1..8] [--json] [--skip-update] [--allow-dirty]',
		details:
			'Runs a read-only deep audit of the specified scope using parallel explorer waves (8-file cap per mission, ~3500 line guardrail), always 2 parallel reviewers for verification, and sequential critic challenge on HIGH/CRITICAL findings. Profiles select explorer lanes: standard (5 lanes), security, ux, architecture, full (all 8 lanes). Emits a structured findings report without mutating source code.' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	'deep dive': {
		description: 'Alias for /swarm deep-dive — launch deep codebase audit',
		args: '<scope> [--profile standard|security|ux|architecture|full] [--max-explorers 1..8] [--json] [--skip-update] [--allow-dirty]',
		category: 'agent',
		aliasOf: 'deep-dive',
	},
	'deep-research': {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleDeepResearchCommand,
				undefined,
				undefined,
				'deep-research',
			),
		description:
			'Launch a multi-source, fact-checked deep research pass and synthesize a cited report [question]',
		args: '<question> [--depth standard|exhaustive] [--max-researchers 1..6] [--rounds 1..4] [--brief]',
		details:
			'Runs the orchestrator-worker deep-research protocol: the architect decomposes the question into subtopics, gathers evidence with web_search and web_fetch across up to N iterative rounds, dispatches parallel sme synthesis workers, verifies every claim against cited sources with dual reviewers, challenges high-stakes claims with the critic, and presents a cited report in chat. Read-only — does not mutate source code, delegate to coder, or call declare_scope. Requires council.general.enabled and a search key (Keenable: none; env: SPECSTREAM_API_KEY, SEARCHAPI_API_KEY; Tavily/Brave: council.general.searchApiKey or env).' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	'deep research': {
		description:
			'Alias for /swarm deep-research — launch a cited deep research pass',
		args: '<question> [--depth standard|exhaustive] [--max-researchers 1..6] [--rounds 1..4] [--brief]',
		category: 'agent',
		aliasOf: 'deep-research',
	},
	'codebase-review': {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleCodebaseReviewCommand,
				undefined,
				undefined,
				'codebase-review-swarm',
			),
		description:
			'Launch codebase-review-swarm for a quote-grounded full-repo or large-subsystem audit',
		args: '[scope] [--mode phase0|complete|defect|security|correctness|testing|ui|performance|ai-slop|enhancements|custom] [--tracks <list>] [--continue <run-id>] [--json] [--skip-update] [--allow-dirty]',
		details:
			'Runs the codebase-review-swarm workflow: Phase 0 inventory, selected-track depth planning, non-diluting review passes, coverage closure, reviewer validation, critic challenge, and .swarm/review-v8 artifacts. Materializes the bundled skill package if missing, then emits a MODE signal; the architect workflow must not mutate source files.' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	'codebase review': {
		description:
			'Alias for /swarm codebase-review - launch codebase-review-swarm',
		args: '[scope] [--mode phase0|complete|defect|security|correctness|testing|ui|performance|ai-slop|enhancements|custom] [--tracks <list>] [--continue <run-id>] [--json] [--skip-update] [--allow-dirty]',
		category: 'agent',
		aliasOf: 'codebase-review',
	},
	'design-docs': {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleDesignDocsCommand,
				undefined,
				undefined,
				'design-docs',
			),
		description:
			'Generate or sync language-agnostic design docs (domain, technical-spec, behavior-spec, reference/) for the project under build [description]',
		args: '<description> [--out <dir>] [--lang <name>] [--update]',
		details:
			'Triggers the architect to enter MODE: DESIGN_DOCS — delegates to the docs_design agent to author/sync docs/domain.md, docs/technical-spec.md, docs/behavior-spec.md, and docs/reference/* (plus reference/traceability.json and design-changelog.md). Normative docs are 100% language-agnostic; all framework-specific material is quarantined under reference/. --update syncs existing docs to current code/spec instead of generating fresh. Requires design_docs.enabled: true.' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	'design docs': {
		description: 'Alias for /swarm design-docs — generate or sync design docs',
		args: '<description> [--out <dir>] [--lang <name>] [--update]',
		category: 'agent',
		aliasOf: 'design-docs',
	},
	issue: {
		handler: (ctx) =>
			handleModeCommandWithBundledSkills(
				ctx,
				handleIssueCommand,
				undefined,
				undefined,
				'issue-ingest',
			),
		description:
			'Ingest a GitHub issue into the swarm workflow [url] [--plan] [--trace] [--no-repro]',
		args: '<issue-url|owner/repo#N|N> [--plan] [--trace] [--no-repro]',
		details:
			'Triggers the architect to enter MODE: ISSUE_INGEST — ingests a GitHub issue, restructures it into a normalized intake note, localizes root cause through hypothesis-driven tracing, and outputs a resolution spec. --plan transitions to plan creation after spec generation. --trace runs the fix workflow end-to-end (implies --plan); compose commit-pr to publish. --no-repro skips the reproduction step. Supports full GitHub URL, owner/repo#N shorthand, or bare issue number (resolves against origin remote).' +
			BUNDLED_WORKFLOW_REFUSAL_NOTE,
		category: 'agent',
		toolPolicy: 'none',
	},
	'qa-gates': {
		handler: (ctx) =>
			handleQaGatesCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'View or modify QA gate profile for the current plan [enable|override <gate>...]',
		args: '[show|enable|override] <gate>...',
		details:
			'show: display spec-level, session-override, and effective QA gates for the current plan. enable: persist gate(s) into the locked-once profile (architect; rejected after critic approval lock). override: session-only ratchet-tighter enable. Valid gates: reviewer, test_engineer, council_mode, sme_enabled, critic_pre_plan, hallucination_guard, sast_enabled, mutation_test, phase_council, drift_check, final_council.',
		category: 'config',
		toolPolicy: 'none',
	},
	link: {
		handler: (ctx) => handleLinkCommand(ctx.directory, ctx.args),
		description: 'Tie this worktree to a shared swarm knowledge store [name]',
		details:
			'Links the current worktree to a shared knowledge store so multiple swarms working on the same project (e.g. separate git worktrees) pool their lessons instead of each keeping an isolated .swarm/knowledge.jsonl. With no name, ties all worktrees of the same repo via the project hash; with a name, ties any worktrees/repos that use the same name. Existing local lessons are merged (deduped) into the shared store. Use `/swarm link status` to inspect.',
		args: '[<name> | status]',
		category: 'utility',
		toolPolicy: 'none',
	},
	'link status': {
		handler: (ctx) => handleLinkCommand(ctx.directory, ['status']),
		description: 'Show whether this worktree shares knowledge via a link',
		subcommandOf: 'link',
		category: 'utility',
		toolPolicy: 'none',
	},
	unlink: {
		handler: (ctx) => handleUnlinkCommand(ctx.directory, ctx.args),
		description: 'Stop sharing swarm knowledge for this worktree [--no-copy]',
		details:
			'Unlinks the current worktree from its shared knowledge store and returns it to a local .swarm/knowledge.jsonl. By default the shared lessons are copied back into the local store (deduped) so nothing is lost; pass --no-copy to skip the copy-back.',
		args: '[--no-copy]',
		category: 'utility',
		toolPolicy: 'none',
	},
	promote: {
		handler: (ctx) => handlePromoteCommand(ctx.directory, ctx.args),
		description:
			'Manually promote lesson to hive knowledge (policy-gated; --force --reason overrides with audit)',
		details:
			'Promotes a lesson to hive knowledge directly (--category) or via an existing swarm lesson (--from-swarm), in one cross-process policy transaction (#1847). A policy failure blocks promotion unless --force --reason "<why>" is given (audited); an entry id alone is not authorization. Requires direct text or --from-swarm. An actionability floor (#1821) needs at least one predicate flag and one scope flag (see args), unless knowledge.promotion_require_actionable=false.',
		args: '--category <category>, --from-swarm <lesson-id>, --applies-to-tools <a,b>, --applies-to-agents <a,b>, --required-actions <a,b>, --forbidden-actions <a,b>, --verification-checks <a,b>, --force --reason <why>, <lesson-text>',
		category: 'utility',
		toolPolicy: 'none',
	},
	reset: {
		handler: (ctx) => handleResetCommand(ctx.directory, ctx.args),
		description: 'Clear swarm state files [--confirm]',
		details:
			'DELETES plan.md, plan.json, context.md, events.jsonl, run-memory.jsonl, and summaries/ from .swarm/. Stops background automation and clears in-memory queues. SAFETY: requires --confirm flag — without it, displays a warning and tips to export first. Before deleting, auto-backs up the state it removes to .swarm/reset-backups/<timestamp>/ (newest 5 kept) so it can be restored by copying the files back.',
		args: '--confirm (required)',
		category: 'utility',
		clashesWithNativeCcCommand: '/reset',
		toolPolicy: 'restricted',
	},
	'reset-session': {
		handler: (ctx) =>
			handleResetSessionCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Clear session state while preserving plan, evidence, and knowledge',
		details:
			"Deletes .swarm/session/state.json plus other session files; clears in-memory sessions, chains, and active-agent maps. Preserves plan, evidence, and knowledge; releases this session's pending knowledge-gate obligations (#2398); recovers coder settlements wedged on CODER_DISPATCH_IN_PROGRESS (#2268); backs up to .swarm/reset-backups/ (newest 5 kept). If a cleanup step fails, the closing guard stays closed by design, writes pause (an advisory says why), and a reset re-run or restart recovers.",
		args: '--confirm=<token> (purge dirty/live lanes)',
		category: 'utility',
		toolPolicy: 'restricted',
	},
	attest: {
		handler: (ctx) =>
			handleAttestCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Verify a git-external deliverable with pinned anchors <task_id>',
		details:
			"Runs the task's pinned read-only git evidence_anchors (issue #3422) inside the project root and records the durable external-evidence bundle that admits completion — the in-machine exit for tasks whose deliverable (commit/push, gh ops) can never produce a coder settlement. Fail-closed: the plan task must declare evidence_class external_git with 1..16 anchors (expect exact / expect_prefix non-empty), every anchor runs as a bounded no-shell argv spawn (stdin ignored, 10s per anchor, 30s total; output over the 4096-char evidence bound refuses the anchor rather than truncating it), and only positively-known read-only git subcommands/flags (rev-list, log, rev-parse, show, diff) are admitted. Undeclared tasks, mismatched anchors, and non-read-only commands refuse exactly as the completion gate does. Declaration changes revoke stale proofs (a fresh attest is then required). See docs/commands.md and docs/plan-durability.md.",
		args: '<task_id>',
		category: 'utility',
		toolPolicy: 'agent',
	},
	recover: {
		handler: (ctx) =>
			handleRecoverCommand(ctx.directory, ctx.args, ctx.sessionID),
		description: 'Recover wedged coder settlements [task_id] [--force]',
		details:
			"Settles stale coder-settlement WALs in .swarm/coder-settlements/ — the CODER_DISPATCH_IN_PROGRESS wedge where a dispatch's completion never fired (issue #2268). Safe mode recovers settlements whose owner process is gone, and reclaims an ownership key held by this process once its WAL is older than the stale-claim TTL (issue #4199: the longest coder guardrails max_duration_minutes of any project or worktree lane loaded in this process plus 30 minutes, at least 2 hours, from the config loaded at plugin startup; each worktree-lane dispatch registers its own, and its settings keep counting until OpenCode restarts even after that project or lane is closed (at the 256-registration cap the oldest unclaimed one is dropped and its settings carry over to a newer one; if every registration holds a claim, the oldest is dropped and its claims fall back to --force); a worktree lane whose plugin init never registered has no hooks, so its coder is invisible to this check; disabled when that limit is 0, a coder idle_timeout_minutes is above 120 (the process drops a session after 2 hours without activity, so a longer quiet period cannot be honoured), guardrails are off or agent_activity is off, in this project or in any other project or worktree lane loaded in this process; kept while a coder session in this process has a tool call in flight younger than the longest stale-claim TTL registered in this process, or activity within the liveness quiet period (the longest coder idle_timeout_minutes of any project or worktree lane loaded in this process, at least 30 minutes; any coder session, not only this task's); a coder that resumes after more than 2 hours of complete silence is no longer recognised as a coder until its next agent message, so it does not keep the claim; checked when a recovery runs, which any tool call naming the task triggers, not on a timer), audited as a stale-ttl release in .swarm/events.jsonl. --force also releases every other ownership key held by this process (younger than the stale-claim TTL, past it with the reclaim vetoed, or with automatic reclaim disabled): use only when no dispatch is genuinely running (a late completion then records nothing: it reports CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT, CODER_SETTLEMENT_WAL_REPLACED or CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN, with a CODER_SETTLEMENT_ALREADY_SETTLED advisory, or replays silently; edits made after the recovery are not attributed to the task; the same applies after a stale-ttl reclaim). Never interrupts another live OpenCode process. Also repairs tasks wedged at coder_delegated with unattributed green pre_check evidence — the post-reset TASK_WORKFLOW_STAGE_A_REQUIRED wedge — and the settlement-wedge class (issue #2828): a task whose workflow drifted to idle or blocked while a COMMITTED accepted coder settlement and green post-settlement pre-check evidence still justify Stage A gets the missing stage_a_passed written directly, with a settlementRecovery marker and a stage_a_repair audit event in .swarm/events.jsonl; the architect-side audited escape hatch for the same receipts is the recover_stage_a_task tool. Both recovery surfaces also refresh the invoking session's in-memory task workflow view, so a blocked-start wedge does not survive the recovery in the session that ran it (#3043). Note that --force affects only in-process settlement-WAL ownership and does not override Stage A wedge-classification refusals. Pass [task_id] to scope both phases to one task. Diagnose and repair emit per-category status explanations (missing/stale/ambiguous/corrupt/live_wedge/settlement_wedge) with shell-correct invocation guidance per host — see docs/troubleshooting/recovery-runbook.md (#2665). Human-only.",
		args: '[task_id] [--force]',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	rollback: {
		handler: (ctx) => handleRollbackCommand(ctx.directory, ctx.args),
		description: 'Restore swarm state or project files to a checkpoint',
		details:
			'Restores legacy .swarm/ phase checkpoints from checkpoints/phase-<N> when present; otherwise named git checkpoints from .swarm/checkpoints.json. SAFETY (#2946): a restore that would DESTROY uncommitted work previews first and issues a 15-minute --confirm token; re-run with that token (or --yes) to execute. Every executing restore backs up the destroyed bytes to .swarm/rollback-backups/ (newest 5). Clean trees stay single-call. Bare invocation lists checkpoints.',
		args: '<phase-number|label|list-number> [--confirm <token>] [--yes]',
		category: 'utility',
		toolPolicy: 'restricted',
	},
	retrieve: {
		handler: (ctx) => handleRetrieveCommand(ctx.directory, ctx.args),
		description: 'Retrieve full output from a summary <id>',
		args: '<summary-id>',
		details:
			'Loads the full tool output that was previously summarized (referenced by IDs like S1, S2). Use when you need the complete output instead of the truncated summary.',
		category: 'utility',
		toolPolicy: 'agent',
	},
	handoff: {
		handler: (ctx) =>
			handleHandoffCommand(ctx.directory, ctx.args, ctx.sessionID),
		description: 'Prepare state for clean model switch (new session)',
		args: '',
		details:
			'Generates handoff.md with full session state snapshot, including plan progress, recent decisions, and agent delegation history. Prepended to the next session prompt for seamless model switches.',
		category: 'core',
		toolPolicy: 'none',
	},
	turbo: {
		handler: (ctx) =>
			handleTurboCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Toggle Turbo Mode strategy for the active session [on|off|lean|standard|status]',
		args: 'on, off, lean, standard, status',
		details:
			'Toggles Turbo Mode for the current session. Supports two strategies:\n' +
			'\n' +
			`**Standard turbo** — ${TURBO_BYPASS_DISCLOSURE}\n` +
			`**Lean turbo** — parallel lane execution with per-lane reviewer gates and file-lock conflict detection. ${TURBO_BYPASS_DISCLOSURE}\n` +
			'\n' +
			'Subcommands:\n' +
			'  turbo on           — enable turbo (uses lean when config turbo.strategy is "lean", otherwise standard)\n' +
			'  turbo off          — disable all turbo modes\n' +
			'  turbo lean on      — enable Lean Turbo explicitly\n' +
			'  turbo lean off     — disable Lean Turbo\n' +
			'  turbo lean         — toggle Lean Turbo on/off\n' +
			'  turbo standard on  — force standard turbo (disables lean even if config says lean)\n' +
			'  turbo standard off — disable all turbo modes (standard + lean)\n' +
			'  turbo status       — show detailed status including active strategy and lanes\n' +
			'\n' +
			'Epic Mode is not a Turbo strategy: start it with `/swarm epic start` (it enables neither Lean nor Turbo, and per-task QA is never waived). `turbo epic [on|off]` replies with that redirect and changes nothing. While an epic is open, every Turbo-enabling subcommand is refused (`epic-open`) until `/swarm epic close`; turning Turbo off always works.\n' +
			'\n' +
			'Session-scoped — resets on new session.',
		category: 'utility',
		toolPolicy: 'none',
	},
	'full-auto': {
		handler: (ctx) =>
			handleFullAutoCommand(ctx.directory, ctx.args, ctx.sessionID),
		description:
			'Control Full-Auto Mode for the active session [on [mode]|off|exit|status|retry-oversight|resume|abort]',
		args: 'on [assisted|supervised|strict], off|exit, status, retry-oversight, resume, abort',
		details:
			'First-class toggle for Full-Auto Mode — a critic gate reviewing escalations on your behalf (the architect still plans and delegates; it never executes tasks itself). No config-level enablement is required: "on" activates immediately (unless full_auto.locked is true in config), "off" disarms the run (back to interactive operation), "status" reports the durable run state. ' +
			'An optional mode after "on" overrides full_auto.mode for this run (the override holds until the run pauses or ends; `resume` re-derives from live config, so `on strict` resumes supervised under default config): assisted (critic on policy escalations only), supervised (default — risky/high-impact actions reviewed), strict (ALL plan mutations reviewed). ' +
			'While active, the critic answers architect questions and reviews phase boundaries, delegations, and risky actions; only ESCALATE_TO_HUMAN verdicts halt for your input. ' +
			'`retry-oversight` performs a transport-only health probe for an infrastructure/deadline pause; it never replays the denied action. `resume` runs the same `on` preflight (readable config; `full_auto.locked` refuses), then requires a recent matching probe and no active recovery blockers. `abort` terminates the durable run immediately. ' +
			'Run state is durable (.swarm/full-auto-state.json) and survives restarts; a bare toggle flips the current state. ' +
			'Composes with an open epic (Epic Mode): both the Full-Auto phase approval and the epic_phase_readiness gate apply at phase_complete.',
		category: 'utility',
		// An agent running under Full-Auto must not be able to disable its own
		// oversight with `/swarm full-auto off`.
		toolPolicy: 'human-only',
	},
	'auto-proceed': {
		handler: (ctx: CommandContext) =>
			handleAutoProceedCommand(ctx.directory, ctx.args, ctx.sessionID),
		description: 'Toggle or set auto-proceed override for the active session',
		args: '[on|off]',
		category: 'config',
		details:
			'Without argument, toggles auto-proceed mode. With "on" or "off", sets the state explicitly.',
		toolPolicy: 'agent',
	},
	'write-retro': {
		handler: (ctx) => handleWriteRetroCommand(ctx.directory, ctx.args),
		description:
			'Write a retrospective evidence bundle for a completed phase <json>',
		details:
			'Writes retrospective evidence bundle to .swarm/evidence/retro-{phase}/evidence.json. Required JSON: phase, summary, task_count, task_complexity, total_tool_calls, coder_revisions, reviewer_rejections, test_failures, security_findings, integration_issues. Optional: lessons_learned (max 5), top_rejection_reasons, task_id, metadata.',
		args: '<json: {phase, summary, task_count, task_complexity, ...}>',
		category: 'utility',
		toolPolicy: 'none',
	},
	'knowledge migrate': {
		handler: (ctx) => handleKnowledgeMigrateCommand(ctx.directory, ctx.args),
		description: 'Migrate knowledge entries to the current format',
		subcommandOf: 'knowledge',
		details:
			'One-time migration from .swarm/context.md SME cache to .swarm/knowledge.jsonl. Skips if sentinel file .swarm/.knowledge-migrated exists, if context.md is absent, or if context.md is empty. Reports entries migrated, dropped (validation/dedup), and total processed.',
		args: '<directory>',
		category: 'utility',
	},
	'knowledge quarantine': {
		handler: (ctx) => handleKnowledgeQuarantineCommand(ctx.directory, ctx.args),
		description: 'Move a knowledge entry to quarantine <id> [reason]',
		subcommandOf: 'knowledge',
		details:
			'Moves a knowledge entry to quarantine with optional reason string (defaults to "Quarantined via /swarm knowledge quarantine command"). Validates entry ID format (1-64 alphanumeric/hyphen/underscore). Quarantined entries are excluded from knowledge queries.',
		args: '<entry-id> [reason]',
		category: 'utility',
	},
	'knowledge restore': {
		handler: (ctx) => handleKnowledgeRestoreCommand(ctx.directory, ctx.args),
		description: 'Restore a quarantined or archived knowledge entry <id>',
		subcommandOf: 'knowledge',
		details:
			"Restores a quarantined or archived knowledge entry back to the active knowledge store by ID. Dispatches by current status: an 'archived' entry is restored to its pre-archive status; a 'quarantined' entry is restored from the quarantine sidecar. Validates entry ID format (1-64 alphanumeric/hyphen/underscore).",
		args: '<entry-id>',
		category: 'utility',
	},
	'knowledge hive-quarantine': {
		handler: (ctx) =>
			handleKnowledgeHiveQuarantineCommand(ctx.directory, ctx.args),
		description:
			'Human-only exact-ID quarantine of hive-store entries with backup and rollback',
		subcommandOf: 'knowledge',
		details:
			'Issue #2033 operator maintenance for the machine-global hive knowledge store. ' +
			'`preview <id>[,<id>...]` shows exact candidate IDs with per-line hashes, provenance, status, and a store fingerprint, and issues a short-lived confirmation token. ' +
			'`commit --token <t> [--reason <text>]` writes and hash-verifies a complete backup plus manifest BEFORE any mutation (outside the hive lock), then re-verifies the live store against that backup inside one fast transaction (any drift — concurrent append, entry change, version bump, or duplicate-id ambiguity — aborts with no mutation and cleans up the orphaned backup), moving EXACTLY the selected entries to shared-learnings-quarantined.jsonl, with counts verified afterwards and an honestly-reported automatic restore on failure. ' +
			'`rollback --token <token12> | --latest` restores the exact original bytes idempotently. ' +
			'Selection is exact-ID only — never by text, substring, cohort, age, or blacklist, and never in bulk. ' +
			'Human-only: refused for agents via swarm_command, chat fallback, and the shell guardrail.',
		args: '<preview|commit|rollback|status> ...',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'knowledge unactionable': {
		handler: (ctx) =>
			handleKnowledgeUnactionableCommand(ctx.directory, ctx.args),
		description: 'List unactionable knowledge entries pending hardening',
		subcommandOf: 'knowledge',
		details:
			'Lists entries from .swarm/knowledge-unactionable.jsonl that failed the actionability gate. Shows pending entries (awaiting next hardening pass) and retire candidates (hardening failed). Use `/swarm knowledge retry-hardening` to reset retire candidates.',
		category: 'utility',
	},
	'knowledge retry-hardening': {
		handler: (ctx) =>
			handleKnowledgeRetryHardeningCommand(ctx.directory, ctx.args),
		description: 'Reset retire candidates for re-hardening [id]',
		subcommandOf: 'knowledge',
		details:
			'Resets the retire_candidate flag on unactionable entries so the next scheduled hardening pass re-attempts LLM enrichment. Without arguments, resets all retire candidates. With an ID prefix, resets only the matching entry.',
		args: '[entry-id]',
		category: 'utility',
	},
	knowledge: {
		handler: (ctx) => handleKnowledgeListCommand(ctx.directory, ctx.args),
		description: 'List knowledge entries',
		category: 'utility',
		toolPolicy: 'agent',
	},
	memory: {
		handler: (ctx) => handleMemoryCommand(ctx.directory, ctx.args),
		description: 'Show Swarm memory commands',
		category: 'utility',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	'memory status': {
		handler: (ctx) => handleMemoryStatusCommand(ctx.directory, ctx.args),
		description: 'Show Swarm memory provider, JSONL, and migration status',
		subcommandOf: 'memory',
		args: '',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	'memory pending': {
		handler: (ctx) => handleMemoryPendingCommand(ctx.directory, ctx.args),
		description: 'Show pending Swarm memory proposals and rejection reasons',
		subcommandOf: 'memory',
		args: '--limit <n>',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	'memory recall-log': {
		handler: (ctx) => handleMemoryRecallLogCommand(ctx.directory, ctx.args),
		description: 'Summarize Swarm memory recall usage',
		subcommandOf: 'memory',
		args: '--limit <n>',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	'memory value-log': {
		handler: (ctx) => handleMemoryValueLogCommand(ctx.directory, ctx.args),
		description: 'Show Swarm memory Q-value and reward updates',
		subcommandOf: 'memory',
		args: '--limit <n>',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	'memory compact': {
		handler: (ctx) => handleMemoryCompactCommand(ctx.directory, ctx.args),
		description: 'Compact deleted, superseded, and expired scratch memories',
		subcommandOf: 'memory',
		args: '--confirm',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'memory stale': {
		handler: (ctx) => handleMemoryStaleCommand(ctx.directory, ctx.args),
		description: 'List stale and low-utility Swarm memories',
		subcommandOf: 'memory',
		args: '--limit <n>',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	'memory export': {
		handler: (ctx) => handleMemoryExportCommand(ctx.directory, ctx.args),
		description: 'Export current Swarm memory to JSONL files',
		subcommandOf: 'memory',
		args: '',
		category: 'utility',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	'memory evaluate': {
		handler: (ctx) => handleMemoryEvaluateCommand(ctx.directory, ctx.args),
		description: 'Run golden Swarm memory recall evaluation fixtures',
		subcommandOf: 'memory',
		args: '--json, --instruction-pairing, --fixtures <directory>, --profiles <list>, --manifest <file>',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	'memory audit-verify': {
		handler: (ctx) => handleMemoryAuditVerifyCommand(ctx.directory, ctx.args),
		description: 'Verify the memory audit-log hash chain (tamper detection)',
		subcommandOf: 'memory',
		args: '--json',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	'memory import': {
		handler: (ctx) => handleMemoryImportCommand(ctx.directory, ctx.args),
		description: 'Import legacy JSONL memory into SQLite',
		subcommandOf: 'memory',
		args: '',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'memory migrate': {
		handler: (ctx) => handleMemoryMigrateCommand(ctx.directory, ctx.args),
		description: 'Run the one-time legacy JSONL to SQLite migration',
		subcommandOf: 'memory',
		args: '',
		category: 'utility',
		toolPolicy: 'human-only',
	},
	'memory consolidation-log': {
		handler: (ctx) =>
			handleMemoryConsolidationLogCommand(ctx.directory, ctx.args),
		description: 'Summarize recent memory consolidation passes and metrics',
		subcommandOf: 'memory',
		args: '--limit <n>',
		category: 'diagnostics',
		toolPolicy: 'agent',
	},
	// #1850: cohort memory sharing commands (distinct from knowledge link).
	'memory link': {
		handler: (ctx) => handleMemoryLinkCommand(ctx.directory, ctx.args),
		description:
			'Share this worktree memory across linked sibling worktrees via the cohort identity (requires memory.link.enabled). Independently opt-in from /swarm link.',
		subcommandOf: 'memory',
		args: '[name]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	'memory link status': {
		handler: (ctx) => handleMemoryLinkCommand(ctx.directory, ['status']),
		description: 'Show whether this worktree shares memory via a cohort link',
		subcommandOf: 'memory',
		args: '',
		category: 'diagnostics',
		toolPolicy: 'agent',
		toolNoArgs: true,
	},
	'memory unlink': {
		handler: (ctx) => handleMemoryUnlinkCommand(ctx.directory, ctx.args),
		description:
			'Stop sharing memory; copies the cohort memory family back to local .swarm/memory/. The cohort store is never deleted.',
		subcommandOf: 'memory',
		args: '[--no-copy]',
		category: 'utility',
		toolPolicy: 'agent',
	},
	// Aliases for the TUI shortcuts 'swarm-memory-status' / 'swarm-memory-export'
	// / 'swarm-memory-import' / 'swarm-memory-migrate', which normalize to single
	// dash tokens. See the 'pr-subscribe' alias note above. Each inherits its
	// canonical tool policy (import/migrate are human-only) via
	// canonicalCommandKey (aliasOf).
	'memory-status': {
		description: 'Show Swarm memory provider, JSONL, and migration status',
		aliasOf: 'memory status',
		deprecated: true,
	},
	'memory-export': {
		description: 'Export current Swarm memory to JSONL files',
		aliasOf: 'memory export',
		deprecated: true,
	},
	'memory-import': {
		description: 'Import legacy JSONL memory into SQLite',
		aliasOf: 'memory import',
		deprecated: true,
	},
	'memory-migrate': {
		description: 'Run the one-time legacy JSONL to SQLite migration',
		aliasOf: 'memory migrate',
		deprecated: true,
	},
	checkpoint: {
		handler: (ctx) => handleCheckpointCommand(ctx.directory, ctx.args),
		description:
			'Manage project checkpoints [save|restore|delete|list] <label>',
		details:
			'save: creates named git checkpoint. restore: hard-resets tracked files to the checkpoint; when uncommitted tracked work would be destroyed it previews first and requires the --confirm token from that preview (or --yes to confirm in one step); destroyed bytes are backed up to .swarm/rollback-backups/ (#2946). delete: removes checkpoint metadata. list: shows all checkpoints with timestamps. All subcommands require a label except list.',
		args: '<save|restore|delete|list> <label> [--confirm <token>] [--yes]',
		category: 'utility',
		clashesWithNativeCcCommand: '/checkpoint',
		toolPolicy: 'restricted',
	},
} as const satisfies Record<string, CommandEntry>;

export type RegisteredCommand = keyof typeof COMMAND_REGISTRY;

export const VALID_COMMANDS = Object.keys(
	COMMAND_REGISTRY,
) as RegisteredCommand[];

/**
 * Validates alias configuration in COMMAND_REGISTRY.
 * Checks for:
 * - aliasOf pointing to an existing command
 * - circular alias chains (A → B → C → A)
 *
 * Duplicate aliases to the same canonical command are intentional in this repo
 * (for example, dash-joined TUI shortcuts and legacy compatibility names), so
 * they are not reported as warnings.
 */
export function validateAliases(): {
	valid: boolean;
	errors: string[];
	warnings: string[];
} {
	const errors: string[] = [];
	const warnings: string[] = [];

	for (const [name, entry] of Object.entries(COMMAND_REGISTRY)) {
		const cmdEntry = entry as CommandEntry;
		// #1646 via #2493: a handler-less entry is a pure alias and MUST
		// redirect through aliasOf to a handler-bearing target.
		if (!cmdEntry.handler && !cmdEntry.aliasOf) {
			errors.push(
				`Command '${name}' has no handler and no aliasOf — pure aliases must dereference to a canonical entry`,
			);
			continue;
		}
		if (cmdEntry.aliasOf) {
			const target = cmdEntry.aliasOf;

			// Check if alias target exists
			if (!Object.hasOwn(COMMAND_REGISTRY, target)) {
				errors.push(
					`Alias '${name}' points to non-existent command '${target}'`,
				);
				continue;
			}
			// Check for circular aliases
			const visited = new Set<string>();
			const path: string[] = [];
			let current: string = target;
			while (current) {
				// Cast to CommandEntry to avoid type narrowing issues from `as const satisfies`
				const currentEntry = COMMAND_REGISTRY[
					current as RegisteredCommand
				] as CommandEntry;
				if (!currentEntry) break;

				if (visited.has(current)) {
					// Report full chain: start → ... → cycle_point → ...
					const cycleStart = path.indexOf(current);
					const fullChain = [
						name,
						...path.slice(0, cycleStart > 0 ? cycleStart : path.length),
						current,
					].join(' → ');
					errors.push(`Circular alias detected: ${fullChain}`);
					break;
				}
				visited.add(current);
				path.push(current);
				current = currentEntry.aliasOf || '';
			}
		}
	}

	return { valid: errors.length === 0, errors, warnings };
}

/**
 * Validates that every standalone command (no aliasOf, no subcommandOf) has
 * a toolPolicy field. Warns for any that are missing — the module still loads
 * successfully (fail-open per AGENTS.md invariant #1).
 *
 * Subcommands inherit their parent's tool policy and are not checked here.
 */
export function validateToolPolicy(): {
	valid: boolean;
	warnings: string[];
} {
	const warnings: string[] = [];

	for (const [name, entry] of Object.entries(COMMAND_REGISTRY)) {
		const cmdEntry = entry as CommandEntry;
		// Skip aliases and subcommands — they inherit from their parent
		if (cmdEntry.aliasOf || cmdEntry.subcommandOf) continue;

		if (cmdEntry.toolPolicy === undefined) {
			warnings.push(
				`Command '${name}' has no toolPolicy field — it will not be available through the swarm_command tool. Add toolPolicy: 'agent' | 'human-only' | 'restricted' | 'none'.`,
			);
		}
	}

	return { valid: warnings.length === 0, warnings };
}

/**
 * DI seam for testability. Contains all test-mocked exports.
 * Internal calls should use _internals.fn() instead of fn() directly.
 */
export const _internals: {
	handleHelpCommand: typeof handleHelpCommand;
	validateAliases: typeof validateAliases;
	validateToolPolicy: typeof validateToolPolicy;
	emitValidationWarnings: typeof emitValidationWarnings;
	resolveCommand: typeof resolveCommand;
	levenshteinDistance: typeof levenshteinDistance;
	findSimilarCommands: typeof findSimilarCommands;
	buildDetailedHelp: typeof buildDetailedHelp;
} = {
	handleHelpCommand,
	validateAliases,
	validateToolPolicy,
	emitValidationWarnings,
	resolveCommand,
	levenshteinDistance,
	findSimilarCommands,
	buildDetailedHelp,
} as const;

// Validate at module load time — throw if invalid, log warnings
const validation = _internals.validateAliases();
if (!validation.valid) {
	throw new Error(
		`COMMAND_REGISTRY alias validation failed:\n${validation.errors.join('\n')}`,
	);
}
_internals.emitValidationWarnings(
	'COMMAND_REGISTRY alias warnings',
	validation.warnings,
);

// Non-fatal toolPolicy validation: warn for any standalone command missing toolPolicy,
// but do NOT throw — fail-open per AGENTS.md invariant #1.
try {
	const toolPolicyValidation = _internals.validateToolPolicy();
	_internals.emitValidationWarnings(
		'COMMAND_REGISTRY toolPolicy warnings',
		toolPolicyValidation.warnings,
	);
} catch (e) {
	// Validation itself must not block module load; log and continue.
	warn(
		`COMMAND_REGISTRY toolPolicy validation failed (non-fatal): ${(e as Error).message}`,
	);
}

/**
 * Resolves compound commands like "evidence summary" and "config doctor".
 * Tries a two-token compound key first, then falls back to a single-token key.
 * Returns a warning if the resolved command is a deprecated alias.
 */
export function resolveCommand(tokens: string[]): {
	entry: CommandEntry & { handler: (ctx: CommandContext) => CommandResult };
	remainingArgs: string[];
	key: string;
	warning?: string;
} | null {
	if (tokens.length === 0) return null;

	// Try the longest supported compound key first.
	// Use Object.hasOwn to avoid prototype pollution via keys like "__proto__"
	if (tokens.length >= 3) {
		const compound =
			`${tokens[0]} ${tokens[1]} ${tokens[2]}` as RegisteredCommand;
		if (Object.hasOwn(COMMAND_REGISTRY, compound)) {
			return {
				...resolveRegistryEntry(compound),
				remainingArgs: tokens.slice(3),
			};
		}
	}
	// Try two-token compound key (e.g. "evidence summary")
	if (tokens.length >= 2) {
		const compound = `${tokens[0]} ${tokens[1]}` as RegisteredCommand;
		if (Object.hasOwn(COMMAND_REGISTRY, compound)) {
			return {
				...resolveRegistryEntry(compound),
				remainingArgs: tokens.slice(2),
			};
		}
	}

	// Fall back to single-token key
	const key = tokens[0] as RegisteredCommand;
	if (Object.hasOwn(COMMAND_REGISTRY, key)) {
		return {
			...resolveRegistryEntry(key),
			remainingArgs: tokens.slice(1),
		};
	}

	return null;
}

/**
 * Resolve a registry key to its executable entry (#1646 via #2493): pure
 * aliases (entries without their own handler) dereference through `aliasOf`
 * — validateAliases guarantees the chain is acyclic and lands on a
 * handler-bearing canonical entry — so the canonical handler runs with the
 * ALIAS deprecation warning. The returned entry type carries a guaranteed
 * handler so callers never re-implement alias dereferencing (the old CLI
 * tool-policy fallback was exactly such a re-implementation).
 */
function resolveRegistryEntry(key: RegisteredCommand): {
	entry: CommandEntry & { handler: (ctx: CommandContext) => CommandResult };
	key: string;
	warning?: string;
} {
	let entry = COMMAND_REGISTRY[key] as CommandEntry;
	const warning = entry.deprecated
		? `⚠️ "/swarm ${key}" is deprecated. Use "/swarm ${entry.aliasOf}" instead.`
		: undefined;

	while (!entry.handler && entry.aliasOf) {
		const target = COMMAND_REGISTRY[
			entry.aliasOf as RegisteredCommand
		] as CommandEntry;
		if (!target) break;
		entry = target;
	}

	const handler = entry.handler;
	if (!handler) {
		// Unreachable post-validateAliases (module-load validation fails the
		// build first); kept as a typed, explicit failure for safety.
		throw new Error(`Command '${key}' resolves to no handler`);
	}
	// Return the registry's own entry object (not a copy) so identity-based
	// round-trip checks against COMMAND_REGISTRY values keep holding.
	return {
		entry: entry as CommandEntry & {
			handler: (ctx: CommandContext) => CommandResult;
		},
		key,
		warning,
	};
}
