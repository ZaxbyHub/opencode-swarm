import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import type {
	BackgroundTaskChangeContext,
	BackgroundWorktreeDescriptor,
} from '../background/pending-delegations.js';
import {
	captureWorkspaceSnapshotAsync,
	changedFilesSinceSnapshotAsync,
} from '../background/workspace-snapshot.js';
import {
	type GuardrailsConfig,
	resolveGuardrailsConfig,
	stripKnownSwarmPrefix,
} from '../config/schema.js';
import { appendCoreEventSync } from '../events/core-events.js';
import {
	ensureTaskGateRequirementsReceiptForSettledTransition,
	getTaskWorkflowSnapshot,
	type TaskEvidence,
	type TaskWorkflowTransitionEvent,
	transitionAlreadySettled,
	withTaskEvidenceTransaction,
} from '../gate-evidence.js';
import { isMarkdownOnlyTaskChange } from '../gate-evidence-classification.js';
import type { InFlightToolCallEntry } from '../hooks/agent-activity.js';
import { removeWorktreeProvisioningOwner } from '../hooks/delegation-gate/worktree-provisioning-owner.js';
import {
	retireWorktreeRecoveryAuthorityForCommittedSettlement,
	scanWorktreeRecoveryAuthoritiesForRecovery,
	type WorktreeRecoverySettlementRetirementIdentity,
} from '../hooks/delegation-gate/worktree-recovery-authority.js';
import { validateSwarmPath } from '../hooks/utils.js';
import { tryAcquireLock } from '../parallel/file-locks.js';
import { isPathWithinDeclaredScope } from '../scope/path-identity.js';
import { advisoryWarn } from '../services/warning-buffer.js';
import {
	type AgentSessionState,
	getActiveWindow,
	STALE_SESSION_TTL_MS,
	swarmState,
} from '../state.js';
import { agentChildEnvOverrides } from '../utils/agent-shell-marker.js';
import { mergeEnvForChild } from '../utils/bun-compat.js';
import { canonicalRootKeyFresh } from '../utils/canonical-root.js';
import { resolveGitExecutable } from '../utils/git-executable.js';
import * as logger from '../utils/logger.js';
import {
	EMPTY_LANE_UNMERGED_WORK,
	GIT_OBJECT_ID_PATTERN,
	type MergeOperationProvenance,
	reconcileLandedMerge,
	SOURCE_WORKTREE_GONE_STAGE,
} from '../worktree/merge.js';
import { withSettlementArtifactLifecycle } from '../worktree/settlement-artifact-lifecycle.js';
import {
	preserveSettlementSource,
	probeSettlementSource,
	releaseSettlementSource,
	validateSettlementLane,
} from '../worktree/settlement-source-recovery.js';
import {
	readWorkflowWalFile,
	writeWorkflowWalFile,
} from './workflow-wal-file.js';
import type { CoderSettlementWal } from './workflow-wal-schema.js';

export interface CoderSettlementResult {
	evidence: TaskEvidence;
	accepted: boolean;
	alreadyApplied: boolean;
	/**
	 * Issue #4233 AC3: the WAL was already COMMITTED and the task evidence
	 * records this transition as settled, but a later event rewrote the
	 * workflow tail. Nothing was written; callers must not re-apply the
	 * accepted session effects.
	 */
	ackOnly?: true;
}

/**
 * Operator hint appended to a CODER_DISPATCH_IN_PROGRESS refusal when the
 * owning WAL records an untracked background launch (issue #4234).
 */
export function untrackedAsyncCoderHint(taskId: string): string {
	return `This coder was launched as an untracked background subagent. Set \`hooks.background_subagents: true\` in the opencode-swarm config and restart OpenCode, then ask the user to run \`/swarm recover ${taskId}\` (a human-only command; without --force it reclaims the claim only after the stale-claim TTL, the longest coder max_duration_minutes plus 30 minutes and at least 2 hours, and only while no coder activity is seen). When no coder is still running, the user can run \`/swarm recover ${taskId} --force\` to release it now.`;
}

const LIVE_DISPATCHES_SYMBOL = Symbol.for(
	'opencode-swarm.workflow.coder-settlement.live-dispatches',
);
const globalRegistry = globalThis as typeof globalThis & {
	[LIVE_DISPATCHES_SYMBOL]?: Set<string>;
};
if (!globalRegistry[LIVE_DISPATCHES_SYMBOL]) {
	globalRegistry[LIVE_DISPATCHES_SYMBOL] = new Set<string>();
}
const liveDispatches = globalRegistry[LIVE_DISPATCHES_SYMBOL];
const runtimeId = randomUUID();
const MAX_LIVE_DISPATCHES = 512;
/**
 * Stale in-process ownership reclaim (#4199, 2026-12-15 field incident: a
 * background coder completion lost to a capacity-refused pending-completion
 * capture left its DISPATCHED WAL and in-process ownership key forever,
 * wedging every later dispatch with CODER_DISPATCH_IN_PROGRESS).
 *
 * Two checks gate the reclaim without --force:
 *
 * 1. Age heuristic: the WAL's `recordedAt` (written once, at dispatch) is
 *    older than the TTL from {@link computeCoderDispatchStaleTtlMs}: the
 *    guardrails coder `max_duration_minutes` plus a 30-minute margin, with a
 *    2 h floor. It does NOT bound a live coder. The duration limit runs per
 *    invocation window, and a window restarts on every agent-bearing
 *    chat.message, lazily when none exists, and on snapshot rehydration; an
 *    agent-less turn re-owns a session to the architect, which has no limit;
 *    and the limit is checked only at the coder's next tool call, so one long
 *    native bash/MCP call overruns it. When the limit is 0 (unlimited) or
 *    guardrails are disabled, automatic reclaim is OFF entirely.
 * 2. Liveness guard (findLiveCoderActivity): even past the TTL, the claim is
 *    kept (CODER_DISPATCH_IN_PROGRESS, the pre-#4199 behaviour) while any
 *    coder session in this process has a tool call in flight that started
 *    less than the longest stale-claim TTL registered in this process ago,
 *    or showed activity within the liveness quiet
 *    period (computeCoderLivenessQuietMs: the longest coder
 *    `idle_timeout_minutes`, at least 30 minutes). A coder that resumes
 *    after more than 2 h of complete silence is no longer recognised as a
 *    coder until its next agent message (the idle-session sweep dropped its
 *    session, and on a host that does not name the agent on each tool call
 *    its next call is seeded as the architect's), so it does not keep the
 *    claim. The WAL names the dispatching (parent) session, not the coder
 *    child, so the guard looks at every coder session, of any project: a worktree-lane coder is keyed
 *    to its lane path, not to the project (#4200 round 5). A lane is its own
 *    plugin instance with its own guardrails, so the quiet period is the
 *    longest one registered by any project or lane in this process, so is
 *    the TTL (#4200 round 12), and any registration that turned reclaim off
 *    turns it off for every claim (resolveStaleClaimPolicy, #4200 round 11).
 *    A registration's settings keep counting until OpenCode restarts, even
 *    after that project or lane is closed (at the MAX_STALE_TTL_ROOTS cap
 *    the evicted entry's settings fold into the newcomer), and each
 *    worktree-lane dispatch registers its own lane path. A lane whose plugin init never registered has no hooks, so
 *    its coder is invisible to both the guard and the policy. The main
 *    over-veto is a
 *    sibling: with parallelization, another task's lane coder of the same
 *    project keeps this claim until coders are quiet process-wide for the
 *    quiet period. Over-vetoing only falls back to
 *    --force, which is correct when the named session belongs to another
 *    task.
 *
 * Only an operator --force releases a vetoed or TTL-disabled claim. A
 * foreign live pid is never auto-released. Automatic reclaim is OFF when
 * the claim's root has no registration, or when any project or lane in this
 * process registered it off: a coder duration limit of 0, guardrails or
 * agent_activity off, a coder idle timeout the guard cannot read, or one
 * longer than the idle-session sweep's 2 h TTL (STALE_SESSION_TTL_MS, #4200
 * round 15), which the guard could not honour.
 *
 * The TTL comes from the SAME parsed guardrails object the duration limit is
 * enforced with: plugin init registers it per project root
 * ({@link registerCoderDispatchStaleTtl}); recovery never re-reads the config
 * file, so a config edit made mid-session cannot shorten the TTL below what
 * the running guardrails hooks actually enforce (#4200 review NF2).
 */
export const CODER_DISPATCH_STALE_TTL_FLOOR_MS = 2 * 60 * 60_000;
/** Overrun margin added to the coder duration limit (see above). */
export const CODER_DISPATCH_STALE_TTL_MARGIN_MS = 30 * 60_000;
/**
 * Floor of the liveness quiet period (see computeCoderLivenessQuietMs), and
 * the period when no root is registered. That fallback never decides a
 * production reclaim: an unregistered claim root has no TTL, so it is never
 * reclaimed automatically; only a test that injects a TTL through the seam
 * reaches it.
 */
export const CODER_LIVENESS_QUIET_MS = CODER_DISPATCH_STALE_TTL_MARGIN_MS;
/**
 * How long a session's `lastToolCompletionTime` counts as activity for the
 * liveness guard (#4200 round 14). agent-activity stamps it just before it
 * clears a call's in-flight entry; guardrails stamps the window's
 * `lastSuccessTimeMs` later in the same tool.execute.after, after other
 * awaited hooks. The bridge covers that gap and is otherwise short, so a
 * completion guardrails counts as a failure keeps a claim no longer than
 * guardrails keeps the coder.
 */
export const CODER_COMPLETION_BRIDGE_MS = 5 * 60_000;

/**
 * Every coder variant the config can produce: the canonical `coder` plus
 * each `guardrails.profiles` key whose canonical role is `coder` (a
 * multi-swarm `mega_coder` profile resolves through its own key first in
 * resolveGuardrailsConfig).
 */
function coderProfileNames(guardrails: GuardrailsConfig): Set<string> {
	const names = new Set<string>(['coder']);
	for (const name of Object.keys(guardrails.profiles ?? {})) {
		if (stripKnownSwarmPrefix(name) === 'coder') names.add(name);
	}
	return names;
}

/**
 * Quiet period the liveness guard requires before a stale claim is
 * reclaimed: no coder session in this process may have shown activity
 * (see findLiveCoderActivity) within it (#4200 round 10). It is
 * max(CODER_LIVENESS_QUIET_MS, the longest coder `idle_timeout_minutes`) of
 * one guardrails config; the reclaim uses the longest of every project and
 * lane registered in this process (resolveStaleClaimPolicy, #4200 round 11).
 * A coder that guardrails still treats as live (quiet for less than its idle
 * timeout, for example in a provider backoff or a long generation) is
 * therefore not reclaimed by this guard. A quiet period longer than the
 * idle-session sweep's TTL (STALE_SESSION_TTL_MS, 2 h) could not be honoured,
 * since the sweep then drops the session the guard reads, so
 * registerCoderDispatchStaleTtl registers such a config as disabled (#4200
 * round 15). A coder inside one long tool call is
 * caught by the in-flight check instead, but only while that call is younger
 * than the longest stale-claim TTL registered in this process: a single tool
 * call older than that, which guardrails cannot trip until that call
 * returns, is presumed dead and does not keep the claim.
 *
 * Returns `null` (automatic reclaim off) when any coder idle timeout is not
 * a positive finite number. The schema requires 5 to 240 minutes and has no
 * "disabled" value, so only a hand-built config object can carry one; the
 * fail-closed reading is that the coder is never presumed idle.
 */
function computeCoderLivenessQuietMs(
	guardrails: GuardrailsConfig,
): number | null {
	let longestMinutes = 0;
	for (const name of coderProfileNames(guardrails)) {
		const minutes = resolveGuardrailsConfig(
			guardrails,
			name,
		).idle_timeout_minutes;
		if (!(Number.isFinite(minutes) && minutes > 0)) return null;
		longestMinutes = Math.max(longestMinutes, minutes);
	}
	return Math.max(CODER_LIVENESS_QUIET_MS, longestMinutes * 60_000);
}

/**
 * Pure TTL derivation for the stale in-process ownership reclaim. Returns
 * `null` (automatic reclaim disabled) when guardrails are disabled or any
 * coder profile has an unlimited (0) duration; otherwise
 * max(FLOOR, longest coder duration + MARGIN).
 *
 * The WAL records the dispatching session, not the agent name, so the
 * duration is the most permissive one across every coder variant the config
 * can produce (coderProfileNames).
 */
export function computeCoderDispatchStaleTtlMs(
	guardrails: GuardrailsConfig,
): number | null {
	if (guardrails.enabled === false) return null;
	let longestMinutes = 0;
	for (const name of coderProfileNames(guardrails)) {
		const minutes = resolveGuardrailsConfig(
			guardrails,
			name,
		).max_duration_minutes;
		if (!(minutes > 0)) return null;
		longestMinutes = Math.max(longestMinutes, minutes);
	}
	return Math.max(
		CODER_DISPATCH_STALE_TTL_FLOOR_MS,
		longestMinutes * 60_000 + CODER_DISPATCH_STALE_TTL_MARGIN_MS,
	);
}

const STALE_TTL_BY_ROOT_SYMBOL = Symbol.for(
	'opencode-swarm.workflow.coder-settlement.stale-ttl-by-root',
);
/**
 * What plugin init registered for a root: the stale-claim TTL (`null`:
 * automatic reclaim off) and the liveness quiet period, both from the same
 * guardrails object.
 */
interface StaleClaimPolicy {
	ttlMs: number | null;
	quietMs: number;
}
const ttlRegistry = globalThis as typeof globalThis & {
	[STALE_TTL_BY_ROOT_SYMBOL]?: Map<string, StaleClaimPolicy>;
};
if (!ttlRegistry[STALE_TTL_BY_ROOT_SYMBOL]) {
	ttlRegistry[STALE_TTL_BY_ROOT_SYMBOL] = new Map<string, StaleClaimPolicy>();
}
/**
 * Stale-claim policy per canonical project root, as registered by plugin
 * init. On globalThis (like `liveDispatches`) so a claim made by one loaded
 * copy of the plugin is judged by the policy that copy registered.
 */
const staleTtlByRoot = ttlRegistry[STALE_TTL_BY_ROOT_SYMBOL];
/**
 * Bound on registered roots. An evicted root falls back to "disabled", and
 * its entry is folded into the registering root's (see
 * registerCoderDispatchStaleTtl) so the process-wide rule still fails closed.
 */
const MAX_STALE_TTL_ROOTS = 256;
/**
 * Reserved registry key a failed registration writes (#4200 round 12). A
 * canonical root key never starts with NUL, so it cannot collide with a
 * root. Its value has an unexpected shape on purpose: readStaleClaimPolicy
 * reads it as malformed, so every claim in the process resolves to disabled
 * until OpenCode restarts. It is written without eviction, so the map can
 * hold MAX_STALE_TTL_ROOTS + 1 entries; if it is later evicted, the eviction
 * fold carries the disabled state into the newer entry.
 */
const STALE_TTL_REGISTRATION_FAILED_KEY = '\u0000registration-failed';
const STALE_TTL_REGISTRATION_FAILED = 'registration-failed';

/**
 * A registry entry, or `null` when it is missing or has an unexpected shape
 * (the map is shared by every loaded copy of the plugin): read as disabled.
 */
function readStaleClaimPolicy(value: unknown): StaleClaimPolicy | null {
	if (typeof value !== 'object' || value === null) return null;
	const { ttlMs, quietMs } = value as Partial<StaleClaimPolicy>;
	if (!(typeof quietMs === 'number' && Number.isFinite(quietMs))) return null;
	if (ttlMs !== null && !(typeof ttlMs === 'number' && Number.isFinite(ttlMs)))
		return null;
	return { ttlMs, quietMs };
}

/**
 * Register the stale-claim TTL for a project root from the guardrails config
 * plugin init parsed — the object `createGuardrailsHooks` enforces the coder
 * duration limit with. Called once per plugin init (src/index.ts).
 *
 * A second registration for the same root (a re-initialised plugin in the
 * same process, whose older hooks may still be enforcing the older config)
 * merges conservatively: disabled if either is disabled, else the longer
 * TTL, and always the longer quiet period.
 * A re-registration also makes the root the newest entry; so does taking a
 * coder dispatch claim under it (refreshStaleClaimRoot).
 * Never throws: a failure records the process-wide
 * STALE_TTL_REGISTRATION_FAILED_KEY marker, which resolves every claim to
 * "disabled" (the merge-base --force-only behaviour) until OpenCode
 * restarts (#4200 round 12).
 *
 * At MAX_STALE_TTL_ROOTS the oldest root that holds no live in-process claim
 * is evicted (staleTtlEvictionVictim; it then resolves to disabled), and its
 * entry is folded into the new root's: a disabled or malformed evicted entry
 * makes the new entry disabled, otherwise the new entry keeps the longer
 * TTL, and it always keeps the longer quiet period. Every root counts in
 * resolveStaleClaimPolicy, so without the fold an eviction could drop the
 * one disabled registration, the longest TTL or the longest quiet period
 * and loosen the reclaim for the roots that remain (#4200 rounds 11-12).
 *
 * `toolCallsTracked: false` (the agent-activity hook is off, so
 * `swarmState.activeToolCalls` stays empty) registers "disabled": the
 * liveness guard could not see a coder inside one long tool call. So does a
 * coder idle timeout the guard cannot honour: one that is not a positive
 * finite number, or a quiet period longer than STALE_SESSION_TTL_MS (an
 * `idle_timeout_minutes` above 120), after which the idle-session sweep has
 * dropped the coder's session (#4200 round 15).
 */
export function registerCoderDispatchStaleTtl(
	directory: string,
	guardrails: GuardrailsConfig,
	options: { toolCallsTracked?: boolean } = {},
): number | null {
	try {
		const key = canonicalRootKeyFresh(directory);
		const quietMs = computeCoderLivenessQuietMs(guardrails);
		// #4200 round 15: a quiet period longer than the idle-session sweep's
		// TTL cannot be honoured (the sweep drops the session the guard reads
		// after STALE_SESSION_TTL_MS without activity), so it turns automatic
		// reclaim off, like an idle timeout the guard cannot read. The sweep
		// evicts only once `now - activity > STALE_SESSION_TTL_MS`, so a quiet
		// period of exactly that length is still honoured.
		const ttlMs =
			options.toolCallsTracked === false ||
			quietMs === null ||
			quietMs > STALE_SESSION_TTL_MS
				? null
				: computeCoderDispatchStaleTtlMs(guardrails);
		let merged = ttlMs;
		let mergedQuietMs = quietMs ?? CODER_LIVENESS_QUIET_MS;
		if (staleTtlByRoot.has(key)) {
			const previous = readStaleClaimPolicy(staleTtlByRoot.get(key));
			merged =
				previous === null || previous.ttlMs === null || ttlMs === null
					? null
					: Math.max(previous.ttlMs, ttlMs);
			if (previous !== null)
				mergedQuietMs = Math.max(previous.quietMs, mergedQuietMs);
			staleTtlByRoot.delete(key);
		} else if (staleTtlByRoot.size >= MAX_STALE_TTL_ROOTS) {
			const victim = staleTtlEvictionVictim();
			if (victim !== undefined) {
				const evicted = readStaleClaimPolicy(staleTtlByRoot.get(victim));
				if (evicted === null || evicted.ttlMs === null) merged = null;
				else if (merged !== null) merged = Math.max(evicted.ttlMs, merged);
				if (evicted !== null)
					mergedQuietMs = Math.max(evicted.quietMs, mergedQuietMs);
				staleTtlByRoot.delete(victim);
			}
		}
		staleTtlByRoot.set(key, { ttlMs: merged, quietMs: mergedQuietMs });
		return merged;
	} catch (error) {
		// #4200 round 12: a registration that cannot complete leaves a process-
		// wide marker of unexpected shape, so resolveStaleClaimPolicy reads
		// every claim as disabled: this plugin instance's coders run under a
		// guardrails config the policy never saw.
		try {
			staleTtlByRoot.set(
				STALE_TTL_REGISTRATION_FAILED_KEY,
				STALE_TTL_REGISTRATION_FAILED as unknown as StaleClaimPolicy,
			);
		} catch {
			// The map itself is unusable; nothing more can be recorded.
		}
		logger.warn(
			`[coder-settlement] stale-claim TTL not registered for ${
				typeof directory === 'string'
					? JSON.stringify(directory)
					: `an invalid (${typeof directory}) directory`
			}; automatic reclaim disabled for every claim in this process: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return null;
	}
}

/**
 * The root key a coder-dispatch claim key (dispatchKey) was made under: the
 * canonical root key before the first NUL.
 */
function claimRootKey(claimKey: string): string {
	const end = claimKey.indexOf('\u0000');
	return end === -1 ? claimKey : claimKey.slice(0, end);
}

/**
 * The registry entry to evict at MAX_STALE_TTL_ROOTS (#4200 round 12): the
 * oldest root that holds no live in-process claim, so a project whose
 * dispatches are claimed keeps its registration however many worktree lanes
 * register after it (each lane dispatch registers its own lane path). Only
 * when every registered root holds a claim is the oldest one evicted; its
 * claims then resolve to disabled, which only ever keeps a claim.
 */
function staleTtlEvictionVictim(): string | undefined {
	const claimed = new Set<string>();
	for (const claimKey of liveDispatches) claimed.add(claimRootKey(claimKey));
	let oldest: string | undefined;
	for (const key of staleTtlByRoot.keys()) {
		if (oldest === undefined) oldest = key;
		if (!claimed.has(key)) return key;
	}
	return oldest;
}

/**
 * Make an already-registered root the newest registry entry (same value),
 * when a coder dispatch claim is taken under it (#4200 round 12), so the
 * root a project is actively dispatching from is the last one evicted. Never
 * creates an entry and never throws: the claim path must not fail on it.
 */
function refreshStaleClaimRoot(rootKey: string): void {
	try {
		if (!staleTtlByRoot.has(rootKey)) return;
		const value = staleTtlByRoot.get(rootKey) as StaleClaimPolicy;
		staleTtlByRoot.delete(rootKey);
		staleTtlByRoot.set(rootKey, value);
	} catch {
		// Recency only orders eviction; a failure here never loosens reclaim.
	}
}

/**
 * The stale-claim policy that decides a reclaim of a claim made under
 * `directory`, over EVERY root registered in this process (#4200 round 11).
 * The liveness guard (findLiveCoderActivity) looks at every coder session in
 * the process, and a worktree lane is its own plugin instance with its own
 * guardrails registered under its lane path, so the policy must cover every
 * registration too:
 *
 * - `quietMs`: the longest quiet period of any registered root (the claim's
 *   included), at least CODER_LIVENESS_QUIET_MS. A lane coder is reclaimed
 *   only once it has been quiet for its own lane's idle timeout.
 * - `ttlMs`: `null` (automatic reclaim off) if the claim's root has no
 *   valid registration, or if ANY registered root is disabled (for example a
 *   lane with `hooks.agent_activity` off, whose coders' tool calls the
 *   in-flight check cannot see) or has an entry of unexpected shape (another
 *   loaded copy, or a failed registration's marker); otherwise the longest
 *   TTL of every registered root (#4200 round 12). It is both the age a WAL
 *   must reach and the in-flight window findLiveCoderActivity applies, so a
 *   lane coder whose own guardrails allow a longer duration keeps the claim
 *   for that lane's TTL.
 *
 * No disk read and no diagnostics, so it is safe on per-tool-call paths. A
 * root with no registration (a process that never initialised the plugin
 * for it — the CLI, a test — or any key failure) is disabled: such a process
 * cannot know which duration limit the dispatching process enforces, and an
 * in-process claim only exists where the plugin's delegation gate ran, i.e.
 * after init registered the root. Any failure reads as disabled.
 */
function resolveStaleClaimPolicy(directory: string): StaleClaimPolicy {
	try {
		const own = readStaleClaimPolicy(
			staleTtlByRoot.get(canonicalRootKeyFresh(directory)),
		);
		let disabled = own === null || own.ttlMs === null;
		let ttlMs = 0;
		let quietMs = CODER_LIVENESS_QUIET_MS;
		for (const value of staleTtlByRoot.values()) {
			const policy = readStaleClaimPolicy(value);
			if (policy === null) {
				disabled = true;
				continue;
			}
			if (policy.ttlMs === null) disabled = true;
			else ttlMs = Math.max(ttlMs, policy.ttlMs);
			quietMs = Math.max(quietMs, policy.quietMs);
		}
		return { ttlMs: disabled ? null : ttlMs, quietMs };
	} catch {
		return { ttlMs: null, quietMs: CODER_LIVENESS_QUIET_MS };
	}
}

/**
 * The stale-claim TTL that decides a reclaim of a claim made under this
 * project root: resolveStaleClaimPolicy's `ttlMs` (`null`: automatic reclaim
 * off). Recovery and the listing both read it through
 * `_internals.resolveDispatchStaleTtlMs`.
 */
function resolveCoderDispatchStaleTtlMs(directory: string): number | null {
	return resolveStaleClaimPolicy(directory).ttlMs;
}

/**
 * The liveness quiet period for a reclaim of a claim made under this project
 * root: resolveStaleClaimPolicy's `quietMs`, the longest of every registered
 * root (CODER_LIVENESS_QUIET_MS when none is registered; such a claim root
 * has no TTL, so production never automatically reclaims it).
 */
function resolveCoderLivenessQuietMs(directory: string): number {
	return resolveStaleClaimPolicy(directory).quietMs;
}

/**
 * Age of an in-process claim's WAL when it is past the stale TTL, else
 * `null`. A missing/unparseable `recordedAt`, or a disabled TTL, is never
 * stale. A future-dated `recordedAt` (clock skew) has a negative age and is
 * never stale either: reclaim only ever errs towards keeping the claim.
 */
function staleClaimAgeMs(
	recordedAt: string | undefined,
	ttlMs: number | null,
): number | null {
	if (ttlMs === null || typeof recordedAt !== 'string') return null;
	const recorded = Date.parse(recordedAt);
	if (Number.isNaN(recorded)) return null;
	const ageMs = _internals.now() - recorded;
	return ageMs >= ttlMs ? ageMs : null;
}

/** Why the liveness guard kept a stale claim (see findLiveCoderActivity). */
export interface LiveCoderActivity {
	sessionId: string;
	reason: 'tool-call-in-flight' | 'recent-activity';
	/** Milliseconds since the in-flight call started or the last activity. */
	sinceMs: number;
}

const isCoderName = (name: unknown): boolean =>
	typeof name === 'string' && stripKnownSwarmPrefix(name) === 'coder';

/** Newest finite stamp; a non-finite one (NaN, Infinity) is ignored. */
function newestFiniteStamp(...stamps: Array<number | undefined>): number {
	let newest = 0;
	for (const stamp of stamps) {
		if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp > newest)
			newest = stamp;
	}
	return newest;
}

/** The session ran a coder at least once (its invocation history). */
function hasCoderHistory(session: AgentSessionState | undefined): boolean {
	return (session?.lastInvocationIdByAgent?.coder ?? 0) > 0;
}

/**
 * The session's current agent is a coder, or the session ran a coder at
 * least once. A coder session re-owned by an agent-less turn keeps its
 * invocation history, so it still counts (#4200 round 6). The history never
 * expires, so this says nothing about whether the session is active: the
 * recency arm of findLiveCoderActivity applies the quiet-period bound, and
 * an in-flight call is bounded by the claim's TTL (#4200 round 8: the bound
 * lives only there).
 */
function isCoderSession(
	sessionId: string,
	session: AgentSessionState | undefined,
): boolean {
	return (
		isCoderName(swarmState.activeAgent.get(sessionId)) ||
		isCoderName(session?.agentName) ||
		hasCoderHistory(session)
	);
}

/**
 * Liveness guard for the stale in-process reclaim (#4200 review R1). Returns
 * the first coder session in this process that has a tool call in flight
 * (agent-activity's `activeToolCalls`: set at tool.execute.before, cleared
 * at .after) which started less than `inFlightWindowMs` ago, or whose last
 * activity is within `quietMs` (the longest quiet period registered
 * by any root in this process, see resolveStaleClaimPolicy and
 * computeCoderLivenessQuietMs); `null` when there is none. Activity is
 * the newest of four stamps:
 * - `lastToolCallTime`, set by every ensureAgentSession call: guardrails
 *   tool-before at the START of each tool call, and every chat.message
 *   (delegation-tracker, with or without an agent);
 * - `lastAgentEventTime`, set by an agent-less chat.message
 *   (delegation-tracker updateAgentEventTime), a v2 seeding event, a Task
 *   handoff, and when ensureAgentSession changes the session's agent;
 * - the active guardrails invocation window's `lastSuccessTimeMs` (#4200
 *   round 13), the clock guardrails' own idle timeout reads: set when the
 *   window begins and on every tool completion guardrails toolAfter does
 *   not classify as a failure (a `success` or `neutral` outcome). Without
 *   it, a coder whose long call has just returned is invisible to both arms
 *   until its next call, while guardrails still treats it as live;
 * - `lastToolCompletionTime` (#4200 round 14), set by agent-activity's
 *   toolAfter for any outcome just before it clears the in-flight entry, but
 *   counted only for CODER_COMPLETION_BRIDGE_MS: it bridges the gap until
 *   guardrails' later after-hook stamps the window.
 * Snapshot rehydration resets the first three to the rehydration instant
 * (the fourth is not persisted). The guard reads only sessions still in
 * memory: the idle-session sweep (state.ts sweepStaleSessions) drops a
 * session 2 h after its newest activity. A quiet period longer than that
 * turns reclaim off (registerCoderDispatchStaleTtl), so the drop never cuts
 * a quiet period short. A coder that resumes after the drop is seeded as the
 * architect on a host that does not name the agent on each tool call, and is
 * not seen as a coder until its next agent message.
 *
 * - Every project counts (#4200 round 5): a worktree-lane coder session is
 *   keyed to its lane path, so a project filter would drop it.
 * - An in-flight call counts as a coder's when the agent the hook recorded
 *   at tool.execute.before (`agentRole`) is a coder, so a session swept and
 *   re-bootstrapped under another agent mid-call still counts, or when its
 *   session ever ran a coder (invocation history, #4200 round 7): an
 *   agent-less chat.message re-owns a coder child to the architect, and
 *   its later calls then record 'architect'. Otherwise a recorded agent is
 *   trusted over the session's state (#4200 round 6): a recorded
 *   non-coder on a session with no coder history does not count. Only an
 *   entry with no recorded agent falls back to the session: a coder session
 *   now, or no session known at all. In production every entry records an
 *   agent, so that fallback is not reached there: the tool.execute.before
 *   handler in index.ts seeds activeAgent for an unmapped session before any
 *   hook runs, and agent-activity records that agent (not because of hook
 *   order; agent-activity runs last).
 * - The dispatch that triggers the delegation gate's reclaim is not in flight
 *   yet: index.ts runs the delegation gate's toolBefore before
 *   agent-activity's toolBefore registers the call (#4200 round 8), so the
 *   triggering call cannot veto its own reclaim through the in-flight arm.
 *   A dispatching session with coder history still vetoes through the
 *   recency arm while it was active within the quiet period (each turn's
 *   chat.message refreshes one of its stamps), and through any other call of it
 *   still in flight, until the TTL or --force.
 * - `inFlightWindowMs` is the claim's stale TTL, the longest one registered
 *   in this process (resolveStaleClaimPolicy): toolAfter is the only
 *   thing that clears an entry, and a killed or aborted coder may never fire
 *   it, so an unbounded in-flight veto would wedge the claim again (#4199).
 *   A single tool call that has run for a whole TTL is presumed dead. If
 *   that coder does complete later, its settlement is already recovered and
 *   its WAL is not changed: the completion records nothing (a replay, or
 *   CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT, CODER_SETTLEMENT_WAL_REPLACED or
 *   CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN), edits it made after the
 *   reclaim are not attributed to the task, and a lane's checkout may
 *   already be removed.
 * - A non-finite stamp (NaN) is ignored rather than read as now, so it can
 *   neither wedge the claim nor hide a fresh finite stamp.
 *
 * The guard is read-only: it never removes an entry. Any failure reads as
 * live: the guard only ever errs towards keeping a claim.
 */
function findLiveCoderActivity(
	inFlightWindowMs: number,
	quietMs: number,
): LiveCoderActivity | null {
	try {
		const nowMs = _internals.now();
		for (const call of swarmState.activeToolCalls.values()) {
			const startedMs = call.startTime;
			if (
				!Number.isFinite(startedMs) ||
				!(nowMs - startedMs < inFlightWindowMs)
			)
				continue;
			const session = swarmState.agentSessions.get(call.sessionID);
			const unknownSession =
				session === undefined && !swarmState.activeAgent.has(call.sessionID);
			const agentRole = (call as InFlightToolCallEntry).agentRole;
			if (
				isCoderName(agentRole) ||
				hasCoderHistory(session) ||
				(agentRole === undefined &&
					(unknownSession || isCoderSession(call.sessionID, session)))
			) {
				return {
					sessionId: call.sessionID,
					reason: 'tool-call-in-flight',
					sinceMs: nowMs - startedMs,
				};
			}
		}
		for (const [sessionId, session] of swarmState.agentSessions) {
			if (!isCoderSession(sessionId, session)) continue;
			// #4200 round 13: lastToolCallTime is stamped when a call STARTS;
			// guardrails measures idle from the active invocation window's last
			// successful completion, so a coder whose long call just returned
			// is live to guardrails and must be live here too.
			// #4200 round 14: the completion stamp counts only for the bridge
			// until guardrails stamps the window, so a failed completion does
			// not keep a claim any longer than guardrails keeps the coder.
			const completion = session.lastToolCompletionTime;
			const lastActivity = newestFiniteStamp(
				session.lastToolCallTime,
				session.lastAgentEventTime,
				getActiveWindow(sessionId)?.lastSuccessTimeMs,
				typeof completion === 'number' &&
					nowMs - completion < CODER_COMPLETION_BRIDGE_MS
					? completion
					: undefined,
			);
			if (nowMs - lastActivity < quietMs) {
				return {
					sessionId,
					reason: 'recent-activity',
					sinceMs: nowMs - lastActivity,
				};
			}
		}
		return null;
	} catch {
		return { sessionId: 'unknown', reason: 'recent-activity', sinceMs: 0 };
	}
}

/** Operator-facing description of a liveness veto. */
export function describeLiveCoderActivity(
	activity: LiveCoderActivity,
	quietMs: number,
): string {
	const minutes = Math.max(0, Math.round(activity.sinceMs / 60_000));
	const quiet = Math.round(quietMs / 60_000);
	// #4200 round 6: the guard looks at every coder session in the process,
	// so the named one may be a sibling task's lane coder.
	const who = `coder session ${activity.sessionId} (not necessarily this task's coder)`;
	return activity.reason === 'tool-call-in-flight'
		? `${who} has a tool call in flight (started ${minutes} min ago); the veto lifts when that call ends and no coder session is then active for ${quiet} minutes, or once the call is older than the stale-claim TTL`
		: `${who} was active ${minutes} min ago (the veto lifts once no coder session in this process has been active for ${quiet} minutes)`;
}

function dispatchKey(
	directory: string,
	taskId: string,
	transitionId: string,
): string {
	return `${canonicalRootKeyFresh(directory)}\u0000${taskId}\u0000${transitionId}`;
}

function walPath(directory: string, taskId: string): string {
	return validateSwarmPath(directory, `coder-settlements/${taskId}.json`);
}

async function readWal(
	filePath: string,
	taskId: string,
): Promise<CoderSettlementWal | null> {
	return readWorkflowWalFile('coder-settlement', filePath, taskId);
}

async function withSettlementLock<T>(
	directory: string,
	taskId: string,
	actor: string,
	operation: () => Promise<T>,
): Promise<T> {
	const target = `coder-settlements/${taskId}.json`;
	const lock = await tryAcquireLock(
		directory,
		target,
		actor,
		`coder-settlement-${taskId}-${Date.now()}`,
	);
	if (!lock.acquired) {
		throw new Error(`CODER_SETTLEMENT_LOCKED: task ${taskId}`);
	}
	try {
		return await operation();
	} finally {
		await lock.lock._release?.().catch(() => undefined);
	}
}

async function writeWal(
	filePath: string,
	wal: CoderSettlementWal,
): Promise<void> {
	await writeWorkflowWalFile('coder-settlement', filePath, wal);
}

/**
 * Best-effort settlement lifecycle audit event (issue #2214 expected behavior:
 * settlement dispatch/settle/abort must be observable in events.jsonl). Never
 * throws — the WAL and evidence files remain the authoritative state; this is
 * the human-readable trail, matching the plan-critic audit-event precedent.
 * Appends go through the canonical `appendCoreEventSync` seam, which owns
 * `.swarm` creation, lock retry, and torn-tail framing (its single atomic
 * append replaces the former Windows EBUSY/EPERM one-retry, PRR-003). Final
 * failure surfaces via criticalWarn — always visible, not debug-gated — because
 * a silently missing lifecycle event voids the observability claim.
 */
async function appendSettlementEvent(
	directory: string,
	action:
		| 'dispatched'
		| 'settled'
		| 'aborted'
		| 'recovered'
		| 'recovery-failed',
	wal: Pick<CoderSettlementWal, 'taskId' | 'transitionId' | 'actor'>,
	extra?: Record<string, unknown>,
): Promise<void> {
	try {
		appendCoreEventSync(directory, {
			type: 'coder_settlement',
			action,
			timestamp: new Date().toISOString(),
			taskId: wal.taskId,
			transitionId: wal.transitionId,
			actor: wal.actor,
			...(extra ?? {}),
		});
	} catch (error) {
		logger.criticalWarn(
			`[coder-settlement] lifecycle event write failed (${action} ${wal.taskId}): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

/**
 * True when a launch baseline can never support mutation attribution, no
 * matter how many recovery attempts run: a non-git baseline (gitHead null) or
 * a baseline that was already dirty at dispatch (pre-existing uncommitted or
 * untracked paths). `changedFiles === null` with a gitHead present is a
 * capture failure, which may be transient — it is deliberately NOT doomed
 * (issue #2214: distinguish structural failure from retryable failure).
 */
function baselineAttributionDoomed(baseline: {
	gitHead: string | null;
	changedFiles?: string[] | null;
}): boolean {
	if (baseline.gitHead === null) return true;
	return (
		Array.isArray(baseline.changedFiles) && baseline.changedFiles.length > 0
	);
}

/**
 * An empty declared scope cannot distinguish a coder mutation from an
 * out-of-scope workspace change. Such a change must not be reduced to the
 * empty scoped observation that powers the generation-0 read-only exception.
 */
export function hasUnattributedEmptyScopeMutation(
	declaredFiles: readonly string[] | null | undefined,
	rawObservedFiles: readonly string[] | null | undefined,
): boolean {
	return (
		Array.isArray(declaredFiles) &&
		declaredFiles.length === 0 &&
		Array.isArray(rawObservedFiles) &&
		rawObservedFiles.length > 0
	);
}

function doomedReason(baseline: {
	gitHead: string | null;
	changedFiles?: string[] | null;
}): string {
	if (baseline.gitHead === null)
		return 'launch workspace has no git baseline (not a git repository, or git unavailable at dispatch)';
	return `launch baseline was dirty with ${String(baseline.changedFiles?.length ?? 0)} pre-existing uncommitted/untracked change(s)`;
}

function isProcessAlive(processId: number): boolean {
	if (processId === process.pid) return true;
	try {
		process.kill(processId, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

// Async (PRR-004 / #2472): recoverCoderSettlement is awaited from the
// delegation gate's hook-reachable recovery path (delegation-gate.ts), so its
// mutation-attribution helper must route through the bounded async twin — the
// sync twin internally spawnSynces a workspace capture/diff and would block
// the host event loop.
async function scopedObservedFiles(
	directory: string,
	context: BackgroundTaskChangeContext,
): Promise<string[] | null> {
	const baseline = { ...context.baseline, directory };
	const observed = await changedFilesSinceSnapshotAsync(directory, baseline);
	if (!observed || !context.declaredFiles) return null;
	if (hasUnattributedEmptyScopeMutation(context.declaredFiles, observed)) {
		// Preserve the raw observation so recovery can record a failed rework
		// settlement rather than silently reducing an empty-scope mutation to a
		// no-op proof (issue #2763).
		return observed;
	}
	return observed.filter((filePath) =>
		isPathWithinDeclaredScope(filePath, context.declaredFiles ?? [], directory),
	);
}

function settlementTransitionEvent(
	wal: CoderSettlementWal,
): TaskWorkflowTransitionEvent {
	return wal.accepted
		? {
				type: 'accepted_mutation',
				agentType: 'coder',
				context: {
					testEngineerExempt: wal.testEngineerExempt === true,
					settlementFailed: wal.settlementFailed === true,
				},
				expectedGeneration: wal.expectedGeneration,
				transitionId: wal.transitionId,
			}
		: {
				type: 'dispatch_no_mutation',
				agentType: 'coder',
				context: {
					declaredFiles: wal.context.declaredFiles,
					settlementTransitionId: wal.transitionId,
					// Issue #4233 (v1 foreground): a host-authored infra
					// <task_error> rides only the no-mutation arm (R3-8).
					...(wal.infraFailure === true ? { infraFailure: true } : {}),
				},
				expectedGeneration: wal.expectedGeneration,
				transitionId: wal.transitionId,
			};
}

/**
 * #2508: stamp the squash-unstaged landing shape onto the WAL's worktree
 * descriptor so every later cleanup pass (completeCoderSettlementCleanup and
 * the recovery scans) retains the lane branch — the recovery backup for the
 * unstaged bytes — instead of deleting it as residue.
 */
function withLandedUnstaged(
	worktree: BackgroundWorktreeDescriptor | undefined,
	landedUnstaged: boolean | undefined,
): BackgroundWorktreeDescriptor | undefined {
	if (worktree === undefined || landedUnstaged === undefined) return worktree;
	return { ...worktree, landedUnstaged };
}

async function commitPrepared(
	directory: string,
	wal: CoderSettlementWal,
	options?: { landedUnstaged?: boolean },
): Promise<CoderSettlementResult> {
	return withTaskEvidenceTransaction(
		directory,
		wal.taskId,
		wal.actor,
		async (transaction) => {
			let lockedWal = await readWal(walPath(directory, wal.taskId), wal.taskId);
			if (lockedWal === null) throw new Error('CODER_SETTLEMENT_WAL_MISSING');
			if (lockedWal.transitionId !== wal.transitionId) {
				throw new Error('CODER_SETTLEMENT_WAL_REPLACED');
			}
			const transitionEvent = settlementTransitionEvent(lockedWal);
			const snapshot = getTaskWorkflowSnapshot(transaction.read());
			const evidenceAlreadySettled =
				lockedWal.accepted === true
					? snapshot.authoritative &&
						snapshot.state ===
							(lockedWal.settlementFailed === true
								? 'rework_required'
								: 'coder_delegated') &&
						snapshot.generation === lockedWal.expectedGeneration + 1 &&
						snapshot.lastOutcome ===
							(lockedWal.settlementFailed === true
								? 'accepted_mutation_failed'
								: 'accepted_mutation') &&
						snapshot.lastTransitionId === lockedWal.transitionId
					: snapshot.authoritative &&
						snapshot.generation === lockedWal.expectedGeneration &&
						(lockedWal.context.declaredFiles?.length === 0
							? snapshot.noMutationSettlement?.transitionId ===
								lockedWal.transitionId
							: snapshot.lastOutcome === 'dispatch_no_mutation' &&
								snapshot.lastTransitionId === lockedWal.transitionId);
			if (evidenceAlreadySettled) {
				const evidence = transaction.read() as TaskEvidence;
				if (lockedWal.accepted === true) {
					await ensureTaskGateRequirementsReceiptForSettledTransition(
						directory,
						lockedWal.taskId,
						evidence,
						transitionEvent,
					);
				}
				if (lockedWal.state !== 'COMMITTED') {
					lockedWal = {
						...lockedWal,
						state: 'COMMITTED',
						cleanupComplete: lockedWal.worktree === undefined,
						worktree: withLandedUnstaged(
							lockedWal.worktree,
							options?.landedUnstaged,
						),
					};
					await writeWal(walPath(directory, wal.taskId), lockedWal);
					await appendSettlementEvent(directory, 'settled', lockedWal, {
						resumed: true,
					});
				}
				return {
					evidence,
					accepted: lockedWal.accepted === true,
					alreadyApplied: true,
				};
			}
			// Issue #4233 AC3: a COMMITTED settlement whose transition the
			// evidence already records as settled is acked without a write,
			// even after a later event rewrote the tail the predicate above
			// reads. This runs before the NOT_PREPARED refusal and the #2763
			// re-apply of a COMMITTED no-mutation WAL at idle. It is reachable
			// only from a COMMITTED WAL: while a coder WAL is DISPATCHED or
			// PREPARED, the evidence write fence (assertTaskEvidenceWriteAllowed)
			// admits only that WAL's own transition, so the tail cannot move.
			if (
				lockedWal.state === 'COMMITTED' &&
				snapshot.authoritative &&
				transitionAlreadySettled(snapshot, lockedWal.transitionId)
			) {
				return {
					evidence: transaction.read() as TaskEvidence,
					accepted: lockedWal.accepted === true,
					alreadyApplied: true,
					ackOnly: true,
				};
			}
			if (
				lockedWal.state !== 'PREPARED' &&
				!(
					lockedWal.state === 'COMMITTED' &&
					lockedWal.accepted !== true &&
					snapshot.state === 'idle'
				)
			) {
				throw new Error('CODER_SETTLEMENT_NOT_PREPARED');
			}
			const evidence = await transaction.transition(transitionEvent);
			lockedWal = {
				...lockedWal,
				state: 'COMMITTED',
				cleanupComplete: lockedWal.worktree === undefined,
				worktree: withLandedUnstaged(
					lockedWal.worktree,
					options?.landedUnstaged,
				),
			};
			await writeWal(walPath(directory, wal.taskId), lockedWal);
			await appendSettlementEvent(directory, 'settled', lockedWal);
			return {
				evidence,
				accepted: lockedWal.accepted === true,
				alreadyApplied: false,
			};
		},
		// Issue #2525: the WAL transition must survive a receipt-append
		// failure so the settlement replay (alreadyApplied) can re-publish
		// the missing receipt; route-publication flows keep the default
		// compensating (all-or-nothing) behavior.
		{ preserveEvidenceOnReceiptAppendFailure: true },
	);
}

export async function beginCoderSettlement(options: {
	directory: string;
	taskId: string;
	transitionId: string;
	actor: string;
	expectedGeneration: number;
	context: BackgroundTaskChangeContext;
	worktree?: BackgroundWorktreeDescriptor;
}): Promise<void> {
	// Issue #2271 bug 1: a launch baseline with no git HEAD produced by an
	// OBSERVATION DIRECTORY that is not a git repository (an unregistered
	// worktree lane) can never support mutation attribution:
	// baselineAttributionDoomed would abort it at settle time only AFTER the
	// coder's work is already unreachable. Fail the dispatch up front with an
	// actionable error instead.
	//
	// Scoped to the lane case: when the PROJECT ROOT itself is not a git
	// repository (a supported non-git project flow), the #2214 contract keeps
	// dispatch allowed and aborts cleanly at settle — coder work still lands
	// in the tree, only attribution gives up. The extra root probe only runs
	// on the already-failing (null HEAD) path, so healthy dispatches pay
	// nothing. A transient capture failure (changedFiles null while gitHead
	// is present) is deliberately NOT blocked here — issue #2214 keeps that
	// class retryable at settle time.
	if (options.context.baseline.gitHead === null) {
		// Async (issue #2472 W11/R-3): this dispatch-approval-path probe used the
		// sync capture twin; it now routes through the bounded async twin so the
		// delegation gate's dispatch approval never blocks the host event loop.
		const rootBaseline = await captureWorkspaceSnapshotAsync(options.directory);
		if (rootBaseline.gitHead !== null) {
			throw new Error(
				`CODER_SETTLEMENT_BASELINE_UNAVAILABLE: the launch baseline for task ${options.taskId} has no git HEAD — the observation directory (${options.context.baseline.directory}) is not a git repository or git is unavailable there. ` +
					'An unregistered worktree lane (a lane directory that git worktree list does not know) produces exactly this. ' +
					'The task was not dispatched and no settlement state was created; retry the dispatch, or set worktree.policy "disabled" to run coders in the primary tree.',
			);
		}
	}
	const filePath = walPath(options.directory, options.taskId);
	let ownsActiveDispatch = false;
	await withSettlementLock(
		options.directory,
		options.taskId,
		options.actor,
		() =>
			withTaskEvidenceTransaction(
				options.directory,
				options.taskId,
				options.actor,
				async (transaction) => {
					const snapshot = getTaskWorkflowSnapshot(transaction.read());
					if (snapshot.generation !== options.expectedGeneration) {
						throw new Error(
							`TASK_WORKFLOW_GENERATION_MISMATCH: expected ${options.expectedGeneration}, found ${snapshot.generation}`,
						);
					}
					// readWal forwards options.taskId as expectedTaskId, so
					// parseCoderSettlementWal already raised
					// CODER_SETTLEMENT_WAL_TASK_MISMATCH (with path and remediation) for a
					// foreign WAL. A caller-side re-check here would be unreachable.
					const existing = await readWal(filePath, options.taskId);
					if (existing !== null) {
						if (
							(existing.state === 'DISPATCHED' ||
								existing.state === 'PREPARED') &&
							existing.transitionId !== options.transitionId
						) {
							throw new Error(
								`CODER_SETTLEMENT_IN_PROGRESS: transition ${existing.transitionId} owns task ${options.taskId}, so transition ${options.transitionId} cannot dispatch it (${filePath}, state ${existing.state}). Wait for the owning transition to settle or run /swarm recover ${options.taskId} (or /swarm reset-session), then retry; do not remove the WAL by hand.`,
							);
						}
						if (existing.transitionId === options.transitionId) {
							const immutableMatches =
								existing.actor === options.actor &&
								existing.expectedGeneration === options.expectedGeneration &&
								JSON.stringify(existing.context) ===
									JSON.stringify(options.context) &&
								JSON.stringify(existing.worktree) ===
									JSON.stringify(options.worktree);
							if (!immutableMatches) {
								throw new Error('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
							}
							if (existing.state === 'ABORTED') {
								throw new Error('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
							}
							ownsActiveDispatch =
								existing.state === 'DISPATCHED' &&
								existing.runtimeId === runtimeId;
							return;
						}
					}
					const publish = async () => {
						if (options.worktree) {
							if (
								canonicalRootKeyFresh(options.context.baseline.directory) !==
									canonicalRootKeyFresh(options.worktree.worktreePath) ||
								options.context.baseline.gitHead === null
							) {
								throw new Error('CODER_SETTLEMENT_DISPATCH_ARTIFACT_CHANGED');
							}
							await _internals.validateSettlementLane(
								options.worktree.worktreePath,
								options.worktree.branchName,
								options.context.baseline.gitHead,
							);
						}
						await transaction.transition({
							type: 'dispatch_attempted',
							agentType: 'coder',
							expectedGeneration: options.expectedGeneration,
							transitionId: options.transitionId,
						});
						await writeWal(filePath, {
							version: 1,
							state: 'DISPATCHED',
							taskId: options.taskId,
							transitionId: options.transitionId,
							actor: options.actor,
							processId: process.pid,
							runtimeId,
							expectedGeneration: options.expectedGeneration,
							context: options.context,
							...(options.worktree ? { worktree: options.worktree } : {}),
							recordedAt: new Date().toISOString(),
						});
						ownsActiveDispatch = true;
						await appendSettlementEvent(options.directory, 'dispatched', {
							taskId: options.taskId,
							transitionId: options.transitionId,
							actor: options.actor,
						});
					};
					if (options.worktree) {
						await _internals.withSettlementArtifactLifecycle(
							options.directory,
							publish,
						);
					} else {
						await publish();
					}
				},
			),
	);
	if (ownsActiveDispatch) {
		const key = dispatchKey(
			options.directory,
			options.taskId,
			options.transitionId,
		);
		if (
			!liveDispatches.has(key) &&
			liveDispatches.size >= MAX_LIVE_DISPATCHES
		) {
			throw new Error('CODER_SETTLEMENT_CAPACITY_EXCEEDED');
		}
		liveDispatches.add(key);
		refreshStaleClaimRoot(claimRootKey(key));
	}
}

export async function settleCoderDispatch(options: {
	directory: string;
	taskId: string;
	transitionId: string;
	accepted: boolean;
	testEngineerExempt: boolean;
	settlementFailed?: boolean;
	/** Raw workspace changes used to prevent empty-scope no-mutation proofs. */
	observedFiles?: readonly string[] | null;
	/** #2508: landed via squash-unstaged — retain the lane branch at cleanup. */
	landedUnstaged?: boolean;
	/**
	 * Issue #4233 (v1 hosts only): the foreground dispatch ended in a
	 * host-authored, infra-classified `<task_error>`. Recorded on a fresh
	 * no-mutation PREPARED WAL only; ignored for accepted settlements.
	 */
	infraFailure?: boolean;
}): Promise<CoderSettlementResult> {
	return withSettlementLock(
		options.directory,
		options.taskId,
		'coder-settlement',
		async () => {
			const filePath = walPath(options.directory, options.taskId);
			const wal = await readWal(filePath, options.taskId);
			if (wal === null) throw new Error('CODER_SETTLEMENT_WAL_MISSING');
			// Task-id mismatch is owned by parseCoderSettlementWal (see readWal above).
			if (wal.transitionId !== options.transitionId) {
				throw new Error('CODER_SETTLEMENT_WAL_REPLACED');
			}
			const unattributedEmptyScopeMutation = hasUnattributedEmptyScopeMutation(
				wal.context.declaredFiles,
				options.observedFiles,
			);
			const accepted = options.accepted || unattributedEmptyScopeMutation;
			const settlementFailed =
				options.settlementFailed === true || unattributedEmptyScopeMutation;
			if (wal.state === 'COMMITTED') {
				if (
					wal.accepted !== accepted ||
					wal.testEngineerExempt !== options.testEngineerExempt ||
					wal.settlementFailed !== settlementFailed
				) {
					throw new Error('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
				}
				return commitPrepared(options.directory, wal, {
					landedUnstaged: options.landedUnstaged,
				});
			}
			if (wal.state === 'ABORTED') {
				throw new Error('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
			}
			if (
				wal.state === 'PREPARED' &&
				(wal.accepted !== accepted ||
					wal.testEngineerExempt !== options.testEngineerExempt ||
					wal.settlementFailed !== settlementFailed)
			) {
				throw new Error('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
			}
			const prepared: CoderSettlementWal = {
				...wal,
				state: 'PREPARED',
				accepted,
				testEngineerExempt: options.testEngineerExempt,
				settlementFailed,
				...(options.infraFailure === true && !accepted
					? { infraFailure: true }
					: {}),
			};
			if (wal.state !== 'PREPARED') await writeWal(filePath, prepared);
			liveDispatches.delete(
				dispatchKey(options.directory, options.taskId, options.transitionId),
			);
			try {
				return await commitPrepared(options.directory, prepared, {
					landedUnstaged: options.landedUnstaged,
				});
			} finally {
				const finalWal = await readWal(filePath, options.taskId);
				if (finalWal !== null && finalWal.state === 'COMMITTED') {
					liveDispatches.delete(
						dispatchKey(
							options.directory,
							options.taskId,
							options.transitionId,
						),
					);
				}
			}
		},
	);
}

/**
 * Abort a DISPATCHED settlement (issue #2214): the settlement's launch
 * baseline can never support attribution, so the dispatch must reach a
 * terminal state instead of wedging at DISPATCHED with an un-releasable
 * in-memory ownership key. Idempotent: an already-ABORTED WAL is a no-op;
 * PREPARED/COMMITTED WALs are recoverable/terminal and are left untouched.
 *
 * Callers already holding the settlement lock must use
 * `abortDispatchedWalUnderLock` instead — this entry point acquires the lock.
 */
export async function abortCoderSettlement(options: {
	directory: string;
	taskId: string;
	transitionId: string;
	reason: string;
}): Promise<'aborted' | 'not-dispatched' | 'already-aborted'> {
	const { outcome, worktree } = await withSettlementLock(
		options.directory,
		options.taskId,
		'coder-abort',
		async () =>
			abortDispatchedWalUnderLock(
				options.directory,
				options.taskId,
				options.transitionId,
				options.reason,
			),
	);
	// F-001 (PR #2223 review): an aborted worktree-carrying settlement must
	// not leak its git worktree and branch. recoverCoderSettlement
	// short-circuits on ABORTED before the worktree merge/cleanup branch, so
	// the abort path owns terminal cleanup. completeCoderSettlementCleanup
	// runs under its own lock acquisition — we are post-lock here — and is
	// best-effort: a cleanup failure must never un-abort the settlement.
	if (worktree && outcome !== 'not-dispatched') {
		try {
			await completeCoderSettlementCleanup(
				options.directory,
				options.taskId,
				options.transitionId,
			);
		} catch (error) {
			logger.criticalWarn(
				`[coder-settlement] aborted settlement worktree cleanup failed for task ${options.taskId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}
	return outcome;
}

/**
 * Retire a foreground coder-settlement WAL after the host has durably
 * reclassified the same Task call as background work.
 *
 * The background delegation record becomes the sole mutation and physical
 * worktree owner. `cleanupComplete: true` therefore means this legacy WAL has
 * no remaining cleanup responsibility; this function deliberately performs
 * no merge, deletion, or worktree cleanup itself.
 */
export async function transferCoderSettlementToBackground(options: {
	directory: string;
	taskId: string;
	transitionId: string;
}): Promise<'transferred' | 'missing' | 'already-terminal'> {
	return withSettlementLock(
		options.directory,
		options.taskId,
		'coder-background-transfer',
		async () => {
			const filePath = walPath(options.directory, options.taskId);
			const wal = await readWal(filePath, options.taskId);
			if (wal === null) return 'missing';
			if (
				wal.taskId !== options.taskId ||
				wal.transitionId !== options.transitionId
			) {
				throw new Error('CODER_SETTLEMENT_WAL_REPLACED');
			}
			if (wal.state === 'PREPARED') {
				throw new Error('CODER_SETTLEMENT_IN_PROGRESS');
			}
			if (wal.state !== 'DISPATCHED') {
				liveDispatches.delete(
					dispatchKey(options.directory, options.taskId, options.transitionId),
				);
				return 'already-terminal';
			}

			const reason = 'ownership transferred to durable background completion';
			await writeWal(filePath, {
				...wal,
				state: 'ABORTED',
				abortReason: reason,
				cleanupComplete: true,
			});
			liveDispatches.delete(
				dispatchKey(options.directory, options.taskId, options.transitionId),
			);
			await appendSettlementEvent(options.directory, 'aborted', wal, {
				reason,
				ownership: 'background-delegation',
			});
			return 'transferred';
		},
	);
}

/**
 * Issue #4234 fail-safe: record on the DISPATCHED WAL that its coder was
 * launched as an untracked background subagent (the host returned a
 * `running` placeholder while background tracking was off). The WAL stays
 * DISPATCHED and owned, so the task stays blocked; recovery refusals then
 * name the configuration fix. Returns false when the WAL is missing,
 * replaced, or no longer DISPATCHED (nothing is written then).
 */
export async function markCoderSettlementUntrackedAsync(options: {
	directory: string;
	taskId: string;
	transitionId: string;
}): Promise<boolean> {
	return withSettlementLock(
		options.directory,
		options.taskId,
		'coder-untracked-async',
		async () => {
			const filePath = walPath(options.directory, options.taskId);
			const wal = await readWal(filePath, options.taskId);
			if (
				wal === null ||
				wal.transitionId !== options.transitionId ||
				wal.state !== 'DISPATCHED'
			) {
				return false;
			}
			if (wal.untrackedAsync !== true) {
				await writeWal(filePath, { ...wal, untrackedAsync: true });
			}
			return true;
		},
	);
}

async function abortDispatchedWalUnderLock(
	directory: string,
	taskId: string,
	transitionId: string,
	reason: string,
): Promise<{
	outcome: 'aborted' | 'not-dispatched' | 'already-aborted';
	worktree: boolean;
}> {
	const filePath = walPath(directory, taskId);
	// readWal validates the taskId (expectedTaskId) and throws the shared
	// WAL_UNREADABLE/TASK_MISMATCH diagnostics on malformed content.
	const wal = await readWal(filePath, taskId);
	if (wal === null) throw new Error('CODER_SETTLEMENT_WAL_MISSING');
	if (wal.transitionId !== transitionId) {
		throw new Error('CODER_SETTLEMENT_WAL_REPLACED');
	}
	if (wal.state === 'ABORTED') {
		return { outcome: 'already-aborted', worktree: wal.worktree !== undefined };
	}
	if (wal.state !== 'DISPATCHED') {
		return { outcome: 'not-dispatched', worktree: false };
	}
	await writeWal(filePath, {
		...wal,
		state: 'ABORTED',
		abortReason: reason,
	});
	liveDispatches.delete(dispatchKey(directory, taskId, transitionId));
	await appendSettlementEvent(directory, 'aborted', wal, { reason });
	return { outcome: 'aborted', worktree: wal.worktree !== undefined };
}

/**
 * Abort a DISPATCHED settlement only when its own recorded launch baseline
 * was structurally attribution-doomed (non-git or dirty at dispatch — the
 * pre-fix #2214 wedge class). Transient capture failures (gitHead present)
 * stay recoverable and are NOT aborted. Returns the terminal outcome so
 * callers can distinguish a fresh abort, an already-terminal settlement, and
 * a WAL that must stay recoverable (PRR-009: the already-aborted case is
 * terminal, not a durability failure).
 */
export async function abortCoderSettlementIfDoomed(options: {
	directory: string;
	taskId: string;
	transitionId: string;
}): Promise<'aborted' | 'already-aborted' | 'not-doomed'> {
	const filePath = walPath(options.directory, options.taskId);
	let wal: CoderSettlementWal | null;
	try {
		wal = await readWal(filePath, options.taskId);
	} catch {
		// Unreadable WAL: cannot determine doomed-ness; leave it to recovery.
		return 'not-doomed';
	}
	if (wal === null) return 'not-doomed';
	if (wal.state === 'ABORTED') return 'already-aborted';
	if (wal.transitionId !== options.transitionId || wal.state !== 'DISPATCHED') {
		return 'not-doomed';
	}
	if (!baselineAttributionDoomed(wal.context.baseline)) return 'not-doomed';
	const outcome = await abortCoderSettlement({
		directory: options.directory,
		taskId: options.taskId,
		transitionId: options.transitionId,
		reason: doomedReason(wal.context.baseline),
	});
	// We re-verified state === 'DISPATCHED' above; a concurrent change can only
	// have come from this same locked flow, so not-dispatched is unreachable
	// here — map any residual case to not-doomed so callers stay recoverable.
	return outcome === 'aborted' || outcome === 'already-aborted'
		? outcome
		: 'not-doomed';
}

/** How a failed coder settle was superseded; see below. */
export interface SupersededCoderCompletion {
	/** The WAL now belongs to another transition (the task was dispatched again). */
	replaced: boolean;
	/** Operator-facing clause, for example "its settlement WAL is already COMMITTED (accepted false)". */
	detail: string;
}

/**
 * Why a failed coder settle has nothing fenced (#4200 round 6): this
 * transition's WAL is already COMMITTED (typically settled by a stale-ttl
 * reclaim or /swarm recover before the coder completed), or the WAL now
 * belongs to another transition. Returns `null` when the WAL is missing,
 * unreadable, ABORTED, or still in flight for this transition, so a genuine
 * durability failure keeps its advisory.
 */
export async function describeSupersededCoderCompletion(options: {
	directory: string;
	taskId: string;
	transitionId: string;
}): Promise<SupersededCoderCompletion | null> {
	let wal: CoderSettlementWal | null;
	try {
		wal = await readWal(
			walPath(options.directory, options.taskId),
			options.taskId,
		);
	} catch {
		return null;
	}
	if (wal === null || wal.state === 'ABORTED') return null;
	if (wal.transitionId !== options.transitionId) {
		return {
			replaced: true,
			detail: `its settlement WAL now belongs to transition ${wal.transitionId} (state ${wal.state})`,
		};
	}
	return wal.state === 'COMMITTED'
		? {
				replaced: false,
				detail: `its settlement WAL is already COMMITTED (accepted ${wal.accepted === true})`,
			}
		: null;
}

export async function recordCoderMergeProvenance(options: {
	directory: string;
	taskId: string;
	transitionId: string;
	provenance: MergeOperationProvenance;
	observedFiles: string[];
}): Promise<void> {
	await withSettlementLock(
		options.directory,
		options.taskId,
		'coder-merge-provenance',
		async () => {
			const filePath = walPath(options.directory, options.taskId);
			const wal = await readWal(filePath, options.taskId);
			if (wal === null) throw new Error('CODER_SETTLEMENT_WAL_MISSING');
			if (
				wal.taskId !== options.taskId ||
				wal.transitionId !== options.transitionId
			) {
				throw new Error('CODER_SETTLEMENT_WAL_REPLACED');
			}
			if (wal.state !== 'DISPATCHED') {
				const sameProvenance =
					JSON.stringify(wal.mergeProvenance) ===
						JSON.stringify(options.provenance) &&
					JSON.stringify(wal.observedFiles) ===
						JSON.stringify(options.observedFiles);
				if (!sameProvenance)
					throw new Error('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
				return;
			}
			await writeWal(filePath, {
				...wal,
				mergeProvenance: options.provenance,
				observedFiles: [...options.observedFiles],
			});
		},
	);
}

/**
 * Does the lane branch still exist in the primary repository?
 *
 * Throws rather than guessing when git cannot answer: an INDETERMINATE result
 * must never be read as "gone". The #2236 self-heal decides whether to mark a
 * settlement terminal on this answer, and marking terminal while the branch
 * survives strands the coder's commits on an orphan branch.
 */
type BranchExistsProbe = (
	directory: string,
	branchName: string,
) => boolean | Promise<boolean>;

async function probeBranchExists(
	directory: string,
	branchName: string,
): Promise<boolean> {
	let proc: ReturnType<typeof spawn> | undefined;
	try {
		const spawnedProc = spawn(
			resolveGitExecutable(),
			[
				'-C',
				directory,
				'show-ref',
				'--verify',
				'--quiet',
				`refs/heads/${branchName}`,
			],
			{
				cwd: directory,
				stdio: ['ignore', 'ignore', 'ignore'],
				timeout: 15_000,
				windowsHide: true,
			},
		);
		proc = spawnedProc;
		const status = await new Promise<number | null>((resolve, reject) => {
			spawnedProc.once('error', reject);
			spawnedProc.once('close', (code) => resolve(code));
		});
		if (status === 0) return true;
		if (status === 1) return false;
		throw new Error(
			`CODER_SETTLEMENT_CLEANUP_UNCERTAIN: git show-ref exited with status ${String(status)}`,
		);
	} finally {
		try {
			proc?.kill();
		} catch {
			// The process may already have exited.
		}
	}
}

const WORKTREE_AUTHORITY_RETIREMENT_ADVISORY_COOLDOWN_MS = 10 * 60_000;
const MAX_WORKTREE_AUTHORITY_RETIREMENT_ADVISORIES = 256;
const worktreeAuthorityRetirementAdvisoryAt = new Map<string, number>();

type WorktreeAuthorityRetirementAdvisoryClass =
	| 'legacy store'
	| 'uncertain store'
	| 'store busy'
	| 'identity mismatch'
	| 'ambiguous authority'
	| 'active claim';

function shouldEmitWorktreeAuthorityRetirementAdvisory(key: string): boolean {
	const now = Date.now();
	const last = worktreeAuthorityRetirementAdvisoryAt.get(key);
	if (
		last !== undefined &&
		now - last >= 0 &&
		now - last < WORKTREE_AUTHORITY_RETIREMENT_ADVISORY_COOLDOWN_MS
	) {
		return false;
	}
	worktreeAuthorityRetirementAdvisoryAt.delete(key);
	worktreeAuthorityRetirementAdvisoryAt.set(key, now);
	while (
		worktreeAuthorityRetirementAdvisoryAt.size >
		MAX_WORKTREE_AUTHORITY_RETIREMENT_ADVISORIES
	) {
		const oldest = worktreeAuthorityRetirementAdvisoryAt.keys().next().value;
		if (oldest === undefined) break;
		worktreeAuthorityRetirementAdvisoryAt.delete(oldest);
	}
	return true;
}

function worktreeAuthorityRetirementAdvisoryClass(
	code:
		| 'unsupported_legacy'
		| 'busy'
		| 'identity_mismatch'
		| 'ambiguous_authority'
		| 'active_claim'
		| 'uncertain_store',
): WorktreeAuthorityRetirementAdvisoryClass {
	switch (code) {
		case 'unsupported_legacy':
			return 'legacy store';
		case 'busy':
			return 'store busy';
		case 'identity_mismatch':
			return 'identity mismatch';
		case 'ambiguous_authority':
			return 'ambiguous authority';
		case 'active_claim':
			return 'active claim';
		default:
			return 'uncertain store';
	}
}

function matchesSettlementCleanupDescriptor(
	left: BackgroundWorktreeDescriptor,
	right: BackgroundWorktreeDescriptor,
): boolean {
	return (
		left.callID === right.callID &&
		left.parentSessionId === right.parentSessionId &&
		left.taskId === right.taskId &&
		left.worktreePath === right.worktreePath &&
		left.branchName === right.branchName &&
		left.mergeStrategy === right.mergeStrategy &&
		left.reservationId === right.reservationId &&
		left.generation === right.generation &&
		left.canonicalBranch === right.canonicalBranch &&
		left.canonicalPath === right.canonicalPath
	);
}

/** Exit status and capped stdout of one bounded git call; null status = failed. */
async function runSettlementGit(
	directory: string,
	args: string[],
): Promise<{ status: number | null; stdout: string }> {
	let proc: ReturnType<typeof spawn> | undefined;
	let stdout = '';
	try {
		const spawnedProc = spawn(
			resolveGitExecutable(),
			['-C', directory, ...args],
			{
				cwd: directory,
				stdio: ['ignore', 'pipe', 'ignore'],
				timeout: 15_000,
				windowsHide: true,
				env: mergeEnvForChild(undefined, agentChildEnvOverrides()),
			},
		);
		proc = spawnedProc;
		spawnedProc.stdout?.on('data', (chunk: Buffer | string) => {
			if (stdout.length < 4096) stdout += chunk.toString();
		});
		const status = await new Promise<number | null>((resolve, reject) => {
			spawnedProc.once('error', reject);
			spawnedProc.once('close', (code) => resolve(code));
		});
		return { status, stdout: stdout.trim() };
	} catch {
		return { status: null, stdout: '' };
	} finally {
		try {
			proc?.kill();
		} catch {
			// The process may already have exited.
		}
	}
}

const MAX_COVERED_AUTHORITY_HEADS = 32;

/**
 * Preserved authority heads of this lane that the landed source head already
 * contains: a recovery claimant that committed on top of the preserved head.
 */
async function coveredAuthorityHeads(
	directory: string,
	taskId: string,
	lanePath: string,
	sourceHead: string,
): Promise<string[]> {
	const scanned = scanWorktreeRecoveryAuthoritiesForRecovery(directory);
	if (scanned.status !== 'ok') return [];
	const heads = new Set(
		scanned.authorities
			.filter(
				({ immutable, status }) =>
					status !== 'finalized' &&
					immutable.taskId === taskId &&
					immutable.lanePath === lanePath &&
					immutable.sourceHeadOid !== sourceHead &&
					GIT_OBJECT_ID_PATTERN.test(immutable.sourceHeadOid),
			)
			.map(({ immutable }) => immutable.sourceHeadOid),
	);
	const covered: string[] = [];
	for (const head of [...heads].slice(0, MAX_COVERED_AUTHORITY_HEADS)) {
		const { status } = await runSettlementGit(directory, [
			'merge-base',
			'--is-ancestor',
			head,
			sourceHead,
		]);
		if (status === 0) covered.push(head);
	}
	return covered;
}

/**
 * Tag a lane branch tip that HEAD does not contain, so deleting the lane branch
 * of a non-accepted settlement cannot lose it. False = could not be proven.
 */
async function preserveUnmergedLaneTip(
	directory: string,
	branchName: string,
	callID: string,
): Promise<boolean> {
	const tip = await runSettlementGit(directory, [
		'rev-parse',
		'--verify',
		`refs/heads/${branchName}^{commit}`,
	]);
	if (tip.status !== 0 || !GIT_OBJECT_ID_PATTERN.test(tip.stdout)) return false;
	const merged = await runSettlementGit(directory, [
		'merge-base',
		'--is-ancestor',
		tip.stdout,
		'HEAD',
	]);
	if (merged.status === 0) return true;
	if (merged.status !== 1) return false;
	const sanitized = callID.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
	const tagged = await runSettlementGit(directory, [
		'tag',
		// tag.gpgSign would demand a message and fail the lightweight tag.
		'--no-sign',
		'-f',
		`swarm-preserved-${sanitized}-${tip.stdout.slice(0, 8)}`,
		tip.stdout,
	]);
	return tagged.status === 0;
}

async function hasCommittedSettlementLanding(
	directory: string,
	wal: CoderSettlementWal,
): Promise<boolean> {
	if (wal.state !== 'COMMITTED') return false;
	if (wal.accepted === true) return true;
	if (!wal.worktree || !wal.mergeProvenance) return false;
	// An empty verified landing can commit with accepted=false. Conversely,
	// a denied settlement can commit without landing any of its lane work.
	const landing = await reconcileLandedMerge(directory, wal.mergeProvenance, {
		laneWorktreePath: wal.worktree.worktreePath,
	});
	return landing.landed;
}

async function deriveCommittedSettlementAuthorityIdentity(
	directory: string,
	wal: CoderSettlementWal,
	cleanupDescriptor: BackgroundWorktreeDescriptor,
): Promise<WorktreeRecoverySettlementRetirementIdentity | undefined> {
	const descriptor = wal.worktree;
	const provenance = wal.mergeProvenance;
	if (
		wal.state !== 'COMMITTED' ||
		!descriptor ||
		!provenance ||
		wal.taskId !== descriptor.taskId ||
		!matchesSettlementCleanupDescriptor(descriptor, cleanupDescriptor) ||
		provenance.operationId !== wal.transitionId ||
		provenance.branchName !== descriptor.branchName ||
		provenance.strategy !== descriptor.mergeStrategy
	) {
		return undefined;
	}

	const descriptorSnapshot = { ...descriptor };
	const cleanupDescriptorSnapshot = { ...cleanupDescriptor };
	const provenanceSnapshot = { ...provenance };
	const walTaskId = wal.taskId;
	const walTransitionId = wal.transitionId;
	const MAX_MERGE_BASE_OUTPUT_BYTES = 64 * 1024;
	// WAL provenance reaches Git argv; reject malformed revisions before spawn.
	if (
		!GIT_OBJECT_ID_PATTERN.test(provenanceSnapshot.targetHeadBefore) ||
		!GIT_OBJECT_ID_PATTERN.test(provenanceSnapshot.sourceHead)
	) {
		return undefined;
	}
	let proc: ReturnType<typeof spawn> | undefined;
	let stdout = '';
	let stdoutBytes = 0;
	let stdoutOverflow = false;
	let sourceBaseOid = '';
	try {
		const spawnedProc = spawn(
			resolveGitExecutable(),
			[
				'-C',
				directory,
				'merge-base',
				provenanceSnapshot.targetHeadBefore,
				provenanceSnapshot.sourceHead,
			],
			{
				cwd: directory,
				stdio: ['ignore', 'pipe', 'ignore'],
				timeout: 15_000,
				windowsHide: true,
			},
		);
		proc = spawnedProc;
		if (!spawnedProc.stdout) return undefined;
		spawnedProc.stdout.on('data', (chunk: Buffer | string) => {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			const nextByteCount = stdoutBytes + bytes.byteLength;
			if (nextByteCount > MAX_MERGE_BASE_OUTPUT_BYTES) {
				stdoutOverflow = true;
				try {
					spawnedProc.kill();
				} catch {
					// The child may already have exited.
				}
				return;
			}
			stdoutBytes = nextByteCount;
			stdout += bytes.toString('utf8');
		});
		const status = await new Promise<number | null>((resolve, reject) => {
			spawnedProc.once('error', reject);
			spawnedProc.once('close', (code) => resolve(code));
		});
		if (stdoutOverflow || status !== 0) return undefined;
		sourceBaseOid = stdout.trim();
	} catch {
		return undefined;
	} finally {
		try {
			proc?.kill();
		} catch {
			// The process may already have exited.
		}
	}
	if (!GIT_OBJECT_ID_PATTERN.test(sourceBaseOid)) return undefined;
	const coveredSourceHeadOids = await coveredAuthorityHeads(
		directory,
		walTaskId,
		descriptorSnapshot.worktreePath,
		provenanceSnapshot.sourceHead,
	);
	if (
		wal.state !== 'COMMITTED' ||
		wal.taskId !== walTaskId ||
		wal.transitionId !== walTransitionId ||
		wal.worktree !== descriptor ||
		wal.mergeProvenance !== provenance ||
		!matchesSettlementCleanupDescriptor(descriptor, descriptorSnapshot) ||
		!matchesSettlementCleanupDescriptor(
			cleanupDescriptor,
			cleanupDescriptorSnapshot,
		) ||
		provenance.operationId !== provenanceSnapshot.operationId ||
		provenance.branchName !== provenanceSnapshot.branchName ||
		provenance.strategy !== provenanceSnapshot.strategy ||
		provenance.targetHeadBefore !== provenanceSnapshot.targetHeadBefore ||
		provenance.sourceHead !== provenanceSnapshot.sourceHead
	) {
		return undefined;
	}

	const identity: WorktreeRecoverySettlementRetirementIdentity = {
		reservationId:
			descriptorSnapshot.reservationId ??
			descriptorSnapshot.provisioningOwner?.reservationId ??
			`worktree:${descriptorSnapshot.parentSessionId}:${walTaskId}`,
		generation:
			descriptorSnapshot.generation ??
			descriptorSnapshot.provisioningOwner?.generation ??
			1,
		coveredSourceHeadOids,
		canonicalBranch:
			descriptorSnapshot.canonicalBranch ?? descriptorSnapshot.branchName,
		canonicalPath:
			descriptorSnapshot.canonicalPath ?? descriptorSnapshot.worktreePath,
		laneBranch: descriptorSnapshot.branchName,
		lanePath: descriptorSnapshot.worktreePath,
		expectedPrimaryHead: provenanceSnapshot.targetHeadBefore,
		sourceBaseOid,
		sourceHeadOid: provenanceSnapshot.sourceHead,
		strategy: provenanceSnapshot.strategy,
	};
	return Object.freeze(identity);
}

async function retireCommittedSettlementAuthority(
	directory: string,
	wal: CoderSettlementWal,
	cleanupDescriptor: BackgroundWorktreeDescriptor,
	landingVerified?: boolean,
): Promise<boolean> {
	// Without merge provenance nothing was merged back under this WAL, so no
	// authority is proven landed: retire nothing and do not block cleanup.
	if (wal.state === 'COMMITTED' && !wal.mergeProvenance) return true;
	const descriptorSnapshot = { ...cleanupDescriptor };
	const walState = wal.state;
	const walTaskId = wal.taskId;
	const walTransitionId = wal.transitionId;
	const walWorktree = wal.worktree;
	const walWorktreeSnapshot = walWorktree ? { ...walWorktree } : undefined;
	const walMergeProvenance = wal.mergeProvenance;
	const walMergeProvenanceSnapshot = walMergeProvenance
		? { ...walMergeProvenance }
		: undefined;
	if (
		!(landingVerified ?? (await hasCommittedSettlementLanding(directory, wal)))
	)
		return true;
	const identity = await deriveCommittedSettlementAuthorityIdentity(
		directory,
		wal,
		descriptorSnapshot,
	);
	if (
		wal.state !== walState ||
		wal.taskId !== walTaskId ||
		wal.transitionId !== walTransitionId ||
		wal.worktree !== walWorktree ||
		wal.mergeProvenance !== walMergeProvenance ||
		(walWorktreeSnapshot &&
			!matchesSettlementCleanupDescriptor(
				wal.worktree!,
				walWorktreeSnapshot,
			)) ||
		(walMergeProvenanceSnapshot &&
			(wal.mergeProvenance?.operationId !==
				walMergeProvenanceSnapshot.operationId ||
				wal.mergeProvenance?.branchName !==
					walMergeProvenanceSnapshot.branchName ||
				wal.mergeProvenance?.strategy !== walMergeProvenanceSnapshot.strategy ||
				wal.mergeProvenance?.targetHeadBefore !==
					walMergeProvenanceSnapshot.targetHeadBefore ||
				wal.mergeProvenance?.sourceHead !==
					walMergeProvenanceSnapshot.sourceHead)) ||
		!matchesSettlementCleanupDescriptor(cleanupDescriptor, descriptorSnapshot)
	) {
		return false;
	}
	const result = retireWorktreeRecoveryAuthorityForCommittedSettlement(
		directory,
		{
			originalCallID: descriptorSnapshot.callID,
			parentSessionId: descriptorSnapshot.parentSessionId,
			taskId: walTaskId,
		},
		() => identity,
	);
	if (result.ok) return true;

	const advisoryClass = worktreeAuthorityRetirementAdvisoryClass(result.code);
	const rootDigest = createHash('sha256')
		.update(canonicalRootKeyFresh(directory))
		.digest('hex');
	const advisoryKey = `${rootDigest}\0${wal.taskId}\0${wal.transitionId}\0${advisoryClass}`;
	if (shouldEmitWorktreeAuthorityRetirementAdvisory(advisoryKey)) {
		advisoryWarn(
			`[coder-settlement] cleanup remains pending for task ${wal.taskId} transition ${wal.transitionId}: worktree recovery authority retirement was refused (${advisoryClass}). Inspect /swarm lanes and the WAL/authority evidence, then inspect the lane and Git refs before any manual action. See docs/coder-settlement-recovery.md.`,
		);
	}
	return false;
}

async function cleanupRecoveredWorktree(
	directory: string,
	descriptor: BackgroundWorktreeDescriptor,
	/**
	 * #2508: when the recovered settlement landed via the squash-unstaged
	 * shape, the lane BRANCH is intentionally retained as the recovery backup
	 * for the unstaged bytes — its existence is expected, not residue, and
	 * must not re-throw CODER_SETTLEMENT_WORKTREE_CLEANUP_UNVERIFIED forever.
	 * Defaults from the WAL descriptor's durable landedUnstaged stamp so every
	 * cleanup pass (completeCoderSettlementCleanup, recovery scans, resume)
	 * retains consistently; an explicit option overrides.
	 */
	options?: {
		retainBranch?: boolean;
		/** COMMITTED WAL whose authority should be retired after lane cleanup. */
		committedSettlementWal?: CoderSettlementWal;
		/**
		 * #3888 r7: G1 runs fail-closed dirty-work preservation only for
		 * denied/cancelled. The ABORTED-recovery retry passes 'cancelled' so a
		 * lane that was left dirty by an uncertain first attempt is preserved
		 * (or the retry aborts) rather than force-removed unpreserved.
		 */
		cleanupReason?: 'success' | 'cancelled';
	},
): Promise<'completed' | 'skipped-uncertain'> {
	const settlement = options?.committedSettlementWal;
	const landed =
		settlement !== undefined &&
		(await hasCommittedSettlementLanding(directory, settlement));
	const retainBranch =
		options?.retainBranch ?? descriptor.landedUnstaged === true;
	const branchExists = async (): Promise<boolean> =>
		await _internals.branchExists(directory, descriptor.branchName);
	const hasResidue =
		existsSync(descriptor.worktreePath) || (await branchExists());
	const {
		awaitingMergeByCallID,
		cleanupStandardWorktreeForCallId,
		standardWorktreeByCallID,
	} = await import('../hooks/delegation-gate/worktree-isolation.js');
	standardWorktreeByCallID.delete(descriptor.callID);
	if (hasResidue)
		awaitingMergeByCallID.set(descriptor.callID, {
			callID: descriptor.callID,
			parentSessionID: descriptor.parentSessionId,
			taskId: descriptor.taskId,
			...(descriptor.planTaskId ? { planTaskId: descriptor.planTaskId } : {}),
			branch: descriptor.branchName,
			worktreePath: descriptor.worktreePath,
			mergeStrategy: descriptor.mergeStrategy,
			queuedAt: Date.now(),
		});
	// A denied dispatch also commits its WAL (accepted false), and an empty
	// verified landing can too: `landed` above is the only landing proof.
	let cleanupReason = options?.cleanupReason ?? 'success';
	if (hasResidue) {
		if (settlement?.state === 'COMMITTED' && !landed) {
			if (
				!retainBranch &&
				(await branchExists()) &&
				!(await preserveUnmergedLaneTip(
					directory,
					descriptor.branchName,
					descriptor.callID,
				))
			) {
				return 'skipped-uncertain';
			}
			// Preserve dirty work while the lane directory still exists; with it
			// gone there is nothing to preserve and the branch cleanup proceeds.
			cleanupReason = existsSync(descriptor.worktreePath)
				? 'cancelled'
				: 'success';
		}
		const cleanupResult = await cleanupStandardWorktreeForCallId(
			descriptor.callID,
			cleanupReason,
			directory,
			descriptor.worktreeDir ?? undefined,
			{
				retainBranch,
				...(landed ? { landed: true as const } : {}),
				expectedTip: landed
					? settlement?.mergeProvenance?.sourceHead
					: undefined,
			},
		);
		if (
			cleanupResult.skippedOwnershipUncertain ||
			cleanupResult.landedCleanupPending
		) {
			// #3888: the ownership inventory was unreadable, so destruction was
			// skipped and the tracking entry retained. Leave the WAL incomplete
			// (retryable) and return before both the UNVERIFIED throw and the
			// marker/cleanupComplete completion below.
			return 'skipped-uncertain';
		}
		if (!cleanupResult.skippedReprovisioned) {
			if (
				existsSync(descriptor.worktreePath) ||
				((await branchExists()) && !retainBranch)
			) {
				throw new Error('CODER_SETTLEMENT_WORKTREE_CLEANUP_UNVERIFIED');
			}
		}
		// #3888 confirmed supersession: the surviving lane/branch belongs to a
		// LIVE dispatch — not this WAL's verification debt. Fall through to
		// marker removal + cleanupComplete.
	} else if (
		existsSync(descriptor.worktreePath) ||
		((await branchExists()) && !retainBranch)
	) {
		throw new Error('CODER_SETTLEMENT_WORKTREE_CLEANUP_UNVERIFIED');
	}
	if (
		landed &&
		settlement &&
		!(await retireCommittedSettlementAuthority(
			directory,
			settlement,
			descriptor,
			landed,
		))
	) {
		// The lane was already removed (or superseded) but authority retirement
		// could not be proven. Keep the WAL retryable without touching a claim.
		return 'skipped-uncertain';
	}
	const provisioningOwner =
		descriptor.provisioningOwner ??
		(descriptor.reservationId !== undefined &&
		descriptor.generation !== undefined
			? {
					reservationId: descriptor.reservationId,
					generation: descriptor.generation,
					branchName: descriptor.branchName,
				}
			: undefined);
	if (
		!_internals.removeWorktreeProvisioningOwner(
			directory,
			descriptor.callID,
			provisioningOwner,
		)
	) {
		throw new Error('CODER_SETTLEMENT_OWNER_CLEANUP_FAILED');
	}
	return 'completed';
}

/**
 * Cooldown for the historical RECOVERABLE_ORPHAN_COMMIT advisory (AGENTS.md
 * §8: repeated advisory behaviour needs a cooldown, module-level state needs
 * eviction). Recovery runs on every update_task_status, re-dispatch and close,
 * so without it one legacy record would re-print a CRITICAL-WARN on every call
 * and crowd other advisories out of the bounded /swarm diagnose buffer.
 */
const HISTORICAL_ORPHAN_ADVISORY_COOLDOWN_MS = 10 * 60_000;
const MAX_HISTORICAL_ORPHAN_ADVISORIES = 256;
const historicalOrphanAdvisoryAt = new Map<string, number>();

function shouldEmitHistoricalOrphanAdvisory(key: string): boolean {
	const now = Date.now();
	const last = historicalOrphanAdvisoryAt.get(key);
	if (
		last !== undefined &&
		now - last >= 0 &&
		now - last < HISTORICAL_ORPHAN_ADVISORY_COOLDOWN_MS
	)
		return false;
	// Re-insert so Map iteration order stays least-recently-emitted first.
	historicalOrphanAdvisoryAt.delete(key);
	historicalOrphanAdvisoryAt.set(key, now);
	while (historicalOrphanAdvisoryAt.size > MAX_HISTORICAL_ORPHAN_ADVISORIES) {
		const oldest = historicalOrphanAdvisoryAt.keys().next().value;
		if (oldest === undefined) break;
		historicalOrphanAdvisoryAt.delete(oldest);
	}
	return true;
}

/**
 * Pre-upgrade releases could self-heal a lane to ABORTED while its recorded
 * source commit still existed. Pin that commit under the settlement backup ref
 * and report it — the report is ADVISORY ONLY. The settlement stays ABORTED
 * and nothing here throws for the orphan itself: throwing would re-wedge
 * update_task_status, re-dispatch and close on every call with no exit, which
 * is the deadlock the self-heal exists to remove. Failures to establish the
 * facts (CODER_SETTLEMENT_SOURCE_UNCERTAIN from the source probe, ref
 * uncertainty or an occupied backup ref while preserving) still throw: work
 * that cannot be proven safe is never silently dropped.
 *
 * Returns 'orphan' when the retained source is reported, or when the source
 * is already on the target but its lane path is in use by later work (#4217
 * follow-up; callers must leave the terminal WAL untouched), 'none' otherwise.
 */
async function preserveHistoricalSelfHealedSource(
	directory: string,
	wal: CoderSettlementWal,
): Promise<'orphan' | 'none'> {
	if (
		wal.state !== 'ABORTED' ||
		!wal.abortReason?.startsWith(
			'CODER_SETTLEMENT_SELF_HEALED_MISSING_WORKTREE',
		) ||
		!wal.mergeProvenance ||
		(await probeSettlementSource(directory, wal.mergeProvenance.sourceHead)) !==
			'present'
	)
		return 'none';
	const source = wal.mergeProvenance.sourceHead;
	const backup = await preserveSettlementSource(directory, source);
	// #4217 follow-up: the self-healed lane directory is gone, so its path key
	// is absent unless a directory has since reappeared there.
	const landed = await reconcileLandedMerge(directory, wal.mergeProvenance, {
		laneWorktreePath: wal.worktree?.worktreePath,
	});
	if (landed.landed && landed.method !== 'worktree-match') {
		await releaseSettlementSource(directory, source);
		return 'none';
	}
	if (!landed.landed && landed.error?.startsWith(EMPTY_LANE_UNMERGED_WORK)) {
		// The empty-lane gate runs only after the source proved reachable from
		// HEAD, so the source is already on the target and there is nothing to
		// apply. The lane path (or a worktree on the lane branch) is in use by
		// later work, so keep the backup ref, leave the WAL and that directory
		// untouched, and say exactly that. A later pass releases the ref once the
		// path is free.
		if (
			shouldEmitHistoricalOrphanAdvisory(
				`${canonicalRootKeyFresh(directory)}\0${wal.taskId}\0${source}\0lane-in-use`,
			)
		) {
			const message = `HISTORICAL_SETTLEMENT_LANE_PATH_IN_USE: historical aborted task ${wal.taskId} source ${source} is already on the target, so there is nothing to apply. Its backup ref ${backup} is kept, and its lane path "${wal.worktree?.worktreePath ?? '(unknown)'}" and lane branch "${wal.mergeProvenance.branchName}" are left untouched, because the empty-lane check refused to treat that lane as settled (it may belong to a later dispatch of this task): ${landed.error} Once that is resolved, a later recovery pass releases the backup ref. The settlement remains ABORTED. This report is advisory: task status, dispatch and close are not blocked by it.`;
			logger.criticalWarn(message);
			advisoryWarn(message);
		}
		return 'orphan';
	}
	if (
		shouldEmitHistoricalOrphanAdvisory(
			`${canonicalRootKeyFresh(directory)}\0${wal.taskId}\0${source}`,
		)
	) {
		const message = `RECOVERABLE_ORPHAN_COMMIT: historical aborted task ${wal.taskId} source ${source} is retained at ${backup}; apply it explicitly after reviewing the current task generation. The settlement remains ABORTED. This report is advisory: task status, dispatch and close are not blocked by it.`;
		logger.criticalWarn(message);
		advisoryWarn(message);
	}
	return 'orphan';
}

export async function completeCoderSettlementCleanup(
	directory: string,
	taskId: string,
	transitionId: string,
): Promise<void> {
	await withSettlementLock(directory, taskId, 'coder-cleanup', async () => {
		const filePath = walPath(directory, taskId);
		const wal = await readWal(filePath, taskId);
		if (wal === null) throw new Error('CODER_SETTLEMENT_WAL_MISSING');
		if (wal.taskId !== taskId || wal.transitionId !== transitionId) {
			throw new Error('CODER_SETTLEMENT_WAL_REPLACED');
		}
		if (wal.state !== 'COMMITTED' && wal.state !== 'ABORTED') {
			throw new Error('CODER_SETTLEMENT_NOT_COMMITTED');
		}
		// A reported historical orphan leaves the terminal WAL byte-for-byte
		// untouched: its lane is already gone and the source is pinned, so there
		// is nothing for cleanup to do that could not disturb a later generation.
		if ((await preserveHistoricalSelfHealedSource(directory, wal)) === 'orphan')
			return;
		if (!wal.worktree) return;
		if (wal.cleanupComplete === true) {
			if (
				wal.state === 'COMMITTED' &&
				!(await retireCommittedSettlementAuthority(
					directory,
					wal,
					wal.worktree,
				))
			) {
				await writeWal(filePath, { ...wal, cleanupComplete: false });
			}
			return;
		}
		if (
			(await cleanupRecoveredWorktree(directory, wal.worktree, {
				committedSettlementWal: wal,
				// #3888 r8: an ABORTED settlement's retryable cleanup must use
				// fail-closed dirty-work preservation (G1 runs preservation only
				// for denied/cancelled); COMMITTED settlements keep the landed
				// 'success' semantics. Covers every entry point into this
				// function (abortCoderSettlement retry included).
				cleanupReason: wal.state === 'ABORTED' ? 'cancelled' : 'success',
			})) === 'skipped-uncertain'
		) {
			// #3888: ownership was uncertain — destruction skipped, lane and
			// tracking retained. Do NOT mark cleanupComplete: a later retry
			// re-runs this pass once the inventory is readable again.
			return;
		}
		await writeWal(filePath, { ...wal, cleanupComplete: true });
	});
}

/**
 * #2236 F0b: self-heal a DISPATCHED settlement whose lane worktree directory
 * AND lane branch are both gone.
 *
 * HARD INVARIANT, enforced here at the mutation site rather than trusted from
 * the caller's stage string: **the WAL is never marked terminal while the lane
 * branch exists or its existence is INDETERMINATE.** Violating it strands the
 * coder's committed work on a branch nobody has a pointer to. `branchExists`
 * throws on an indeterminate answer, and that throw is deliberately allowed to
 * propagate — "cannot tell" fails closed exactly like `cwd-unreadable`.
 *
 * Caller must already hold the settlement lock; every write below is
 * lock-internal (`withSettlementLock` is not reentrant).
 *
 * Returns true when the settlement was healed to terminal, false when it must
 * stay recoverable.
 */
async function selfHealMissingLaneWorktree(
	directory: string,
	filePath: string,
	taskId: string,
	transitionId: string,
	descriptor: BackgroundWorktreeDescriptor,
	detail: string,
): Promise<boolean> {
	if (existsSync(descriptor.worktreePath)) return false;
	// Throws CODER_SETTLEMENT_CLEANUP_UNCERTAIN (or the raw spawn error) when
	// git cannot answer — intentionally NOT caught.
	if (await _internals.branchExists(directory, descriptor.branchName))
		return false;
	const currentWal = await readWal(filePath, taskId);
	if (currentWal?.mergeProvenance) {
		const source = currentWal.mergeProvenance.sourceHead;
		if ((await probeSettlementSource(directory, source)) === 'present') {
			const backup = await preserveSettlementSource(directory, source);
			throw new Error(
				`RECOVERABLE_ORPHAN_COMMIT: task ${taskId} source ${source} is retained at ${backup}; settlement remains pending.`,
			);
		}
	}

	const reason = `CODER_SETTLEMENT_SELF_HEALED_MISSING_WORKTREE: ${detail}`;
	const aborted = await abortDispatchedWalUnderLock(
		directory,
		taskId,
		transitionId,
		reason,
	);
	if (aborted.outcome === 'not-dispatched') return false;

	// Best-effort, mirroring abortCoderSettlement: a cleanup failure must never
	// un-abort the settlement, and must never re-wedge update_task_status —
	// re-wedging is exactly the deadlock this change removes.
	try {
		if (
			(await cleanupRecoveredWorktree(directory, descriptor)) ===
			'skipped-uncertain'
		) {
			// #3888: ownership uncertain - do NOT mark cleanup complete; the
			// next recovery pass retries once the inventory is readable.
			return false;
		}
		const healedWal = await readWal(filePath, taskId);
		if (healedWal !== null) {
			await writeWal(filePath, { ...healedWal, cleanupComplete: true });
		}
	} catch (error) {
		logger.criticalWarn(
			`[coder-settlement] self-healed task ${taskId} but residual cleanup failed: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}

	const message =
		`STALE_CODER_SETTLEMENT_SELF_HEALED: task ${taskId} was blocked by a coder settlement whose lane worktree ` +
		`"${descriptor.worktreePath}" and lane branch "${descriptor.branchName}" no longer exist. ` +
		`Nothing was recoverable, so the write-ahead log at "${filePath}" was marked terminal (ABORTED) and the task was unblocked. ` +
		'Re-dispatch the task if its work still needs doing.';
	logger.criticalWarn(message);
	advisoryWarn(message);
	return true;
}

export async function recoverCoderSettlement(
	directory: string,
	taskId: string,
): Promise<CoderSettlementResult | null> {
	return withSettlementLock(directory, taskId, 'coder-recovery', async () => {
		const filePath = walPath(directory, taskId);
		const existingWal = await readWal(filePath, taskId);
		if (existingWal === null) return null;
		let wal: CoderSettlementWal = existingWal;
		if (wal.state === 'ABORTED') {
			// #3888 r3: a self-healed abort may still carry an INCOMPLETE worktree
			// cleanup (ownership was uncertain at heal time). Retry it here —
			// completion only when cleanup actually ran; uncertainty leaves the
			// WAL retryable again rather than stranding the lane teardown.
			// Only retry when residue is actually present: an uncertain skip
			// always LEFT THE LANE ON DISK, while a historical self-healed WAL
			// (its lane long gone) must stay byte-stable (#3409 contract).
			if (
				wal.worktree &&
				wal.cleanupComplete !== true &&
				existsSync(wal.worktree.worktreePath)
			) {
				// #3903 FB-002: cleanup of an ABORTED settlement is best-effort.
				// cleanupRecoveredWorktree throws when a preserved lane or branch
				// survives (preservation commit rejected, Windows EBUSY, ...); an
				// uncaught throw here wedges update_task_status, close-terminal and
				// every later re-dispatch — the same deadlock
				// selfHealMissingLaneWorktree already avoids. Record the failure,
				// leave cleanupComplete unset (retryable), and continue to null.
				let abortedCleanupCompleted = false;
				try {
					abortedCleanupCompleted =
						(await cleanupRecoveredWorktree(directory, wal.worktree, {
							cleanupReason: 'cancelled',
						})) !== 'skipped-uncertain';
				} catch (error) {
					logger.criticalWarn(
						`[coder-settlement] aborted task ${taskId} retry cleanup failed; settlement stays retryable: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
				if (abortedCleanupCompleted) {
					const abortedWal = await readWal(filePath, taskId);
					if (abortedWal !== null) {
						await writeWal(filePath, {
							...abortedWal,
							cleanupComplete: true,
						});
					}
				}
			}
			// Earlier releases could declare a missing lane unrecoverable while its
			// persisted source object survived. Preserve that historical work without
			// reviving a stale task generation or automatically applying its changes.
			// The orphan report is advisory: recovery still resolves null so the
			// terminal settlement never blocks the task again.
			await preserveHistoricalSelfHealedSource(directory, wal);
			return null;
		}
		if (wal.state === 'COMMITTED') {
			if (wal.worktree) {
				if (wal.cleanupComplete === true) {
					if (
						!(await retireCommittedSettlementAuthority(
							directory,
							wal,
							wal.worktree,
						))
					) {
						await writeWal(filePath, {
							...wal,
							cleanupComplete: false,
						});
					}
					return null;
				}
				if (
					(await cleanupRecoveredWorktree(directory, wal.worktree, {
						committedSettlementWal: wal,
						// #3903 FB-001: this is a RETRY of an incomplete WAL, not the
						// original successful landing. 'success' would skip FR-001c
						// dirty-work preservation and force-remove a failed/cancelled
						// lane plus branch -D; retries must fail closed instead.
						cleanupReason: 'cancelled',
					})) === 'skipped-uncertain'
				) {
					// #3888: ownership uncertain — leave the WAL retryable.
					return null;
				}
				await writeWal(filePath, { ...wal, cleanupComplete: true });
			}
			return null;
		}
		const key = dispatchKey(directory, taskId, wal.transitionId);
		// #4199 (2026-12-15 field incident): when a background coder completion
		// is lost (capacity-refused pending-completion capture), nothing ever
		// settles the WAL — this guard wedged the task forever until a human
		// ran --force. An in-process claim older than the stale TTL (coder
		// duration limit + margin, see CODER_DISPATCH_STALE_TTL_FLOOR_MS; off
		// when that limit is unbounded) with no live coder session (the
		// liveness guard) is reclaimed: released here, audited, and the WAL
		// falls through to the normal recovery below. Every caller (any tool
		// call naming the task through the delegation gate, close-terminal,
		// /swarm recover) shares this one reclaim point. A foreign live pid is
		// never released.
		const claimedInProcess = liveDispatches.has(key);
		const ttlMs = claimedInProcess
			? _internals.resolveDispatchStaleTtlMs(directory)
			: null;
		const staleAgeMs = claimedInProcess
			? staleClaimAgeMs(wal.recordedAt, ttlMs)
			: null;
		// #4200 review R1: the TTL is an age heuristic, not a bound on a live
		// coder, so a live coder session in this process vetoes the reclaim.
		const quietMs =
			staleAgeMs !== null && ttlMs !== null
				? _internals.resolveLivenessQuietMs(directory)
				: CODER_LIVENESS_QUIET_MS;
		const liveCoder =
			staleAgeMs !== null && ttlMs !== null
				? _internals.findLiveCoderActivity(ttlMs, quietMs)
				: null;
		// Issue #4234: an untracked background launch names the config fix.
		const untrackedHint =
			wal.untrackedAsync === true ? ` ${untrackedAsyncCoderHint(taskId)}` : '';
		if (liveCoder !== null) {
			throw new Error(
				`CODER_DISPATCH_IN_PROGRESS: transition ${wal.transitionId} still owns task ${taskId} (${filePath}, state ${wal.state}, pid ${wal.processId}). Its WAL is past the stale-claim TTL, but the reclaim is vetoed while a coder may still be running: ${describeLiveCoderActivity(liveCoder, quietMs)}. Wait for that, or run /swarm recover ${taskId} --force if this task's coder is not running (for example, the named session belongs to another task); do not remove the WAL by hand.${untrackedHint}`,
			);
		}
		if (
			(claimedInProcess && staleAgeMs === null) ||
			(wal.processId !== process.pid && isProcessAlive(wal.processId))
		) {
			throw new Error(
				`CODER_DISPATCH_IN_PROGRESS: transition ${wal.transitionId} still owns task ${taskId} (${filePath}, state ${wal.state}, pid ${wal.processId}). Wait for that dispatch to settle or run /swarm recover ${taskId} (or /swarm reset-session) to unwedge it; do not remove the WAL by hand.${untrackedHint}`,
			);
		}
		if (claimedInProcess) {
			// Release before recovery so every exit below (settled, self-healed,
			// uncertain throw) leaves no leaked key, and a retry after a failed
			// recovery is not re-audited as a second reclaim. A late completion
			// of the reclaimed dispatch records nothing: settleCoderDispatch
			// replays a matching COMMITTED WAL, or refuses with
			// CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT / _WAL_REPLACED, and a lane
			// completion fails attribution once the lane is removed. Edits made
			// after the reclaim are not attributed to the task.
			releaseCoderDispatchOwnership(directory, taskId, wal.transitionId);
			await appendSettlementEvent(
				directory,
				'recovered',
				{
					taskId,
					transitionId: wal.transitionId,
					actor: 'swarm-recovery',
				},
				{
					forced: true,
					stage: 'ownership-release',
					mode: 'stale-ttl',
					ageMs: staleAgeMs,
					ttlMs,
				},
			);
		}
		if (wal.state === 'DISPATCHED') {
			if (wal.worktree) {
				const worktree = wal.worktree;
				const sourceState = wal.mergeProvenance
					? await probeSettlementSource(
							directory,
							wal.mergeProvenance.sourceHead,
						)
					: undefined;
				if (
					sourceState === 'absent' &&
					(await selfHealMissingLaneWorktree(
						directory,
						filePath,
						taskId,
						wal.transitionId,
						worktree,
						'the recorded source object, lane branch and checkout are absent',
					))
				)
					return null;
				const observed =
					wal.observedFiles ??
					(await scopedObservedFiles(worktree.worktreePath, wal.context));
				if (observed === null) {
					throw new Error(
						`CODER_SETTLEMENT_RECOVERY_UNCERTAIN: transition ${wal.transitionId} for isolated task ${taskId} could not attribute worktree changes to the declared scope (${filePath}, state ${wal.state}). Run /swarm recover ${taskId} (or /swarm reset-session), then retry; do not remove the WAL by hand.`,
					);
				}
				const unattributedEmptyScopeMutation =
					hasUnattributedEmptyScopeMutation(
						wal.context.declaredFiles,
						observed,
					);
				const accepted = observed.length > 0 || unattributedEmptyScopeMutation;
				const settlementFailed =
					wal.settlementFailed === true || unattributedEmptyScopeMutation;
				if (wal.mergeProvenance && sourceState !== 'absent') {
					// #4217 follow-up (F1): the lane path lets reconciliation refuse
					// an empty lane whose worktree still holds work the branch lacks,
					// so this landed arm never force-removes it.
					const landed = await reconcileLandedMerge(
						directory,
						wal.mergeProvenance,
						{ laneWorktreePath: worktree.worktreePath },
					);
					if (landed.landed) {
						// #2508: a worktree-match reconciliation means the recorded
						// merge attempt already landed as squash-unstaged — the WAL
						// stamp and branch retention must reflect that landing shape,
						// not the legacy committed-merge cleanup.
						const landedUnstaged = landed.method === 'worktree-match';
						if (landedUnstaged) {
							await preserveSettlementSource(
								directory,
								wal.mergeProvenance.sourceHead,
							);
						} else {
							await releaseSettlementSource(
								directory,
								wal.mergeProvenance.sourceHead,
							);
						}
						wal = {
							...wal,
							state: 'PREPARED',
							observedFiles: observed,
							accepted,
							settlementFailed,
							testEngineerExempt: isMarkdownOnlyTaskChange(
								wal.context.declaredFiles,
								observed,
							),
						};
						await writeWal(filePath, wal);
						const committed = await commitPrepared(directory, wal, {
							landedUnstaged,
						});
						const committedForCleanup = await readWal(filePath, taskId);
						if (
							committedForCleanup === null ||
							committedForCleanup.state !== 'COMMITTED' ||
							committedForCleanup.transitionId !== wal.transitionId
						) {
							throw new Error('CODER_SETTLEMENT_WAL_REPLACED');
						}
						if (
							(await cleanupRecoveredWorktree(directory, worktree, {
								retainBranch: landedUnstaged,
								committedSettlementWal: committedForCleanup,
							})) === 'skipped-uncertain'
						) {
							// #3888: ownership uncertain — return the committed
							// settlement WITHOUT marking cleanup complete; the
							// WAL stays retryable for a later pass.
							return committed;
						}
						// Re-read before the terminal write so commitPrepared's
						// durable landedUnstaged stamp is not clobbered by this
						// spread of the older in-memory wal (mirrors the resume
						// path below).
						const reconciledWal = await readWal(filePath, taskId);
						if (reconciledWal === null) {
							throw new Error('CODER_SETTLEMENT_WAL_MISSING');
						}
						await writeWal(filePath, {
							...reconciledWal,
							cleanupComplete: true,
						});
						return committed;
					}
					await preserveSettlementSource(
						directory,
						wal.mergeProvenance.sourceHead,
					);
					if (landed.error) {
						// #4217 follow-up: an empty-lane refusal repeats on every
						// retry until the lane is resolved, so name that step first.
						const next = landed.error.startsWith(EMPTY_LANE_UNMERGED_WORK)
							? ` First resolve the lane as described above; /swarm recover ${taskId} and every retry refuse again until then`
							: `. Run /swarm recover ${taskId} (or /swarm reset-session), then retry`;
						throw new Error(
							`CODER_SETTLEMENT_RECOVERY_UNCERTAIN: transition ${wal.transitionId} for task ${taskId} could not reconcile the landed merge (${filePath}, state ${wal.state}): ${landed.error}${next}; do not remove the WAL by hand.`,
						);
					}
				}

				const {
					awaitingMergeByCallID,
					finishStandardWorktreeDispatch,
					standardWorktreeByCallID,
				} = await import('../hooks/delegation-gate/worktree-isolation.js');
				const descriptor = wal.worktree;
				const reconstructedDispatch = {
					callID: descriptor.callID,
					parentSessionID: descriptor.parentSessionId,
					taskId: descriptor.taskId,
					...(descriptor.planTaskId
						? { planTaskId: descriptor.planTaskId }
						: {}),
					handle: {
						worktreePath: descriptor.worktreePath,
						branchName: descriptor.branchName,
						purpose: 'lane' as const,
						id: descriptor.worktreeId,
						sessionId: descriptor.worktreeSessionId,
					},
					mergeStrategy: descriptor.mergeStrategy,
					laneIndex: descriptor.laneIndex,
					...(descriptor.worktreeDir
						? { worktree_dir: descriptor.worktreeDir }
						: {}),
				};
				standardWorktreeByCallID.delete(descriptor.callID);
				awaitingMergeByCallID.set(descriptor.callID, {
					callID: descriptor.callID,
					parentSessionID: descriptor.parentSessionId,
					taskId: descriptor.taskId,
					...(descriptor.planTaskId
						? { planTaskId: descriptor.planTaskId }
						: {}),
					branch: descriptor.branchName,
					worktreePath: descriptor.worktreePath,
					mergeStrategy: descriptor.mergeStrategy,
					queuedAt: Date.now(),
				});
				let recovered: CoderSettlementResult | null = null;
				const mergeResult = await finishStandardWorktreeDispatch(
					directory,
					reconstructedDispatch,
					undefined,
					descriptor.callID,
					{
						operationId: wal.transitionId,
						...(wal.mergeProvenance ? { resume: wal.mergeProvenance } : {}),
						onBeforeMerge: async (provenance) => {
							wal = {
								...wal,
								mergeProvenance: provenance,
								observedFiles: observed,
							};
							await writeWal(filePath, wal);
						},
						onMerged: async (mergedResult) => {
							wal = {
								...wal,
								state: 'PREPARED',
								accepted,
								settlementFailed,
								testEngineerExempt: isMarkdownOnlyTaskChange(
									wal.context.declaredFiles,
									observed,
								),
							};
							await writeWal(filePath, wal);
							recovered = await commitPrepared(directory, wal, {
								// #2508: stamp the landing shape so the WAL's later
								// cleanup passes retain the lane branch durably.
								landedUnstaged: mergedResult.strategy === 'squash-unstaged',
							});
						},
					},
				);
				if (mergeResult.outcome !== 'merged' || recovered === null) {
					// #2236 F0b: the lane worktree directory is gone AND the lane
					// branch is gone, so nothing is recoverable and there is nothing
					// to strand. Self-heal the WAL to terminal instead of wedging
					// this task on every future update_task_status.
					if (
						mergeResult.outcome === 'failed' &&
						mergeResult.stage === SOURCE_WORKTREE_GONE_STAGE &&
						(await selfHealMissingLaneWorktree(
							directory,
							filePath,
							taskId,
							wal.transitionId,
							descriptor,
							mergeResult.message,
						))
					) {
						return null;
					}
					// #2202: enriched to match the seven #2195 state-conflict errors —
					// task, transition, WAL path, state, merge outcome and the exact
					// recovery command (never WAL deletion advice).
					throw new Error(
						`CODER_SETTLEMENT_MERGE_RECOVERY_REQUIRED: transition ${wal.transitionId} for task ${taskId} worktree merge-back did not reach merged (${filePath}, state ${wal.state}, outcome ${mergeResult.outcome}${mergeResult.outcome === 'failed' && mergeResult.message ? `: ${mergeResult.message}` : ''}). Run /swarm recover ${taskId} (or /swarm reset-session), then retry; do not remove the WAL by hand.`,
					);
				}
				const committedForCleanup = await readWal(filePath, taskId);
				if (
					committedForCleanup === null ||
					committedForCleanup.state !== 'COMMITTED' ||
					committedForCleanup.transitionId !== wal.transitionId
				) {
					throw new Error('CODER_SETTLEMENT_WAL_REPLACED');
				}
				if (
					(await cleanupRecoveredWorktree(directory, descriptor, {
						// #2508: a squash-unstaged landing intentionally keeps the lane
						// branch as the backup for the unstaged bytes.
						retainBranch: mergeResult.strategy === 'squash-unstaged',
						committedSettlementWal: committedForCleanup,
					})) === 'skipped-uncertain'
				) {
					// #3888: ownership uncertain — WAL stays retryable.
					return recovered;
				}
				const committedWal = await readWal(filePath, taskId);
				if (committedWal === null) {
					throw new Error('CODER_SETTLEMENT_WAL_MISSING');
				}
				await writeWal(filePath, {
					...committedWal,
					cleanupComplete: true,
				});
				return recovered;
			}

			// Mirror the shared-root settle semantics: a dispatch with no declared
			// scope settles as no-mutation (observed = []) rather than wedging on
			// scopedObservedFiles' declaredFiles requirement. A structurally
			// doomed baseline (non-git or dirty at dispatch — the pre-#2214-fix
			// wedge class) can never be attributed: abort so the task becomes
			// repairable instead of throwing RECOVERY_UNCERTAIN forever. A clean
			// baseline whose current capture fails stays retryable. Async twin per
			// PRR-004 (same rationale as scopedObservedFiles above).
			const rawObserved = await changedFilesSinceSnapshotAsync(
				directory,
				wal.context.baseline,
			);
			const unattributedEmptyScopeMutation = hasUnattributedEmptyScopeMutation(
				wal.context.declaredFiles,
				rawObserved,
			);
			let observed: string[] | null;
			if (rawObserved === null) {
				if (baselineAttributionDoomed(wal.context.baseline)) {
					// recoverCoderSettlement already holds the settlement lock.
					// Positional invariant (F-001 review): this doomed-abort is
					// reachable only for NON-worktree WALs — every worktree-carrying
					// DISPATCHED WAL was consumed by the `if (wal.worktree)` branch
					// above, which fails closed with CODER_SETTLEMENT_RECOVERY_UNCERTAIN
					// for a doomed baseline. So aborted.worktree is always false here
					// and no worktree cleanup is needed on this path; the
					// abortCoderSettlement entry point owns worktree cleanup.
					const aborted = await abortDispatchedWalUnderLock(
						directory,
						taskId,
						wal.transitionId,
						doomedReason(wal.context.baseline),
					);
					if (
						aborted.outcome === 'aborted' ||
						aborted.outcome === 'already-aborted'
					) {
						return null;
					}
				}
				observed = null;
			} else if (wal.context.declaredFiles === null) {
				observed = [];
			} else {
				observed = unattributedEmptyScopeMutation
					? rawObserved
					: rawObserved.filter((filePath) =>
							isPathWithinDeclaredScope(
								filePath,
								wal.context.declaredFiles ?? [],
								directory,
							),
						);
			}
			if (observed === null) {
				throw new Error(
					`CODER_SETTLEMENT_RECOVERY_UNCERTAIN: transition ${wal.transitionId} for task ${taskId} workspace changes could not be attributed to the declared scope (${filePath}, state ${wal.state}). Run /swarm recover ${taskId} (or /swarm reset-session), then retry; do not remove the WAL by hand.`,
				);
			}
			wal = {
				...wal,
				state: 'PREPARED',
				accepted: observed.length > 0,
				settlementFailed:
					wal.settlementFailed === true || unattributedEmptyScopeMutation,
				testEngineerExempt: isMarkdownOnlyTaskChange(
					wal.context.declaredFiles,
					observed,
				),
			};
			await writeWal(filePath, wal);
		}
		const committed = await commitPrepared(directory, wal);
		if (wal.worktree) {
			const committedForCleanup = await readWal(filePath, taskId);
			if (
				committedForCleanup === null ||
				committedForCleanup.state !== 'COMMITTED' ||
				committedForCleanup.transitionId !== wal.transitionId
			) {
				throw new Error('CODER_SETTLEMENT_WAL_REPLACED');
			}
			if (
				(await cleanupRecoveredWorktree(directory, wal.worktree, {
					committedSettlementWal: committedForCleanup,
				})) === 'skipped-uncertain'
			) {
				// #3888: ownership uncertain — WAL stays retryable.
				return committed;
			}
			const committedWal = await readWal(filePath, taskId);
			if (committedWal === null) {
				throw new Error('CODER_SETTLEMENT_WAL_MISSING');
			}
			await writeWal(filePath, { ...committedWal, cleanupComplete: true });
		}
		return committed;
	});
}

export function releaseCoderDispatchOwnership(
	directory: string,
	taskId: string,
	transitionId: string,
): void {
	liveDispatches.delete(dispatchKey(directory, taskId, transitionId));
}

export async function assertNoUnsettledCoderDispatch(
	directory: string,
	taskId: string,
): Promise<void> {
	const filePath = walPath(directory, taskId);
	const wal = await readWal(filePath, taskId);
	if (wal === null) return;
	if (wal.state === 'DISPATCHED' || wal.state === 'PREPARED') {
		throw new Error(
			`CODER_SETTLEMENT_RECOVERY_REQUIRED: transition ${wal.transitionId} must settle before task ${taskId} can change plan status (${filePath}, state ${wal.state}). Run /swarm recover ${taskId} (or /swarm reset-session), then retry.`,
		);
	}
}

const MAX_SETTLEMENT_WAL_SCAN = 200;
const SETTLEMENT_WAL_FILE_PATTERN = /^[\w.\-:]+\.json$/;

export interface CoderSettlementWalState {
	taskId: string;
	state: CoderSettlementWal['state'] | 'unreadable';
	transitionId?: string;
	processId?: number;
	recordedAt?: string;
	/**
	 * Whether the settlement attributed an accepted mutation. Only meaningful
	 * on COMMITTED WALs — the parser enforces the boolean only for PREPARED
	 * state (workflow-wal-schema.ts), so consumers must compare `=== true`.
	 */
	accepted?: boolean;
	/**
	 * The file paths the dispatch declared it would change, as recorded on the
	 * WAL at dispatch time. `null`/absent means no scope was declared. Used to
	 * bind durable Stage-A attribution to the files a gate-tool call actually
	 * scanned, rather than attributing on task-state cardinality alone.
	 */
	declaredFiles?: string[] | null;
	/**
	 * The in-process ownership registry still holds this dispatch (toolAfter
	 * never drained it) AND the claim is not reclaimable — i.e. a coder may
	 * still be running here: its WAL is younger than the stale TTL, or past it
	 * while the liveness guard vetoes the reclaim (`staleReclaimVeto` then
	 * says why), or stale reclaim is disabled (`inProcessClaimTtlMs` is
	 * `null`) so only --force releases it. A claim past the TTL with no active coder session is reported
	 * by `staleInProcessClaim` instead: every recovery caller reclaims it
	 * without --force, so it must not block anything that waits for live
	 * coders.
	 */
	ownedInProcess: boolean;
	/**
	 * The in-process registry holds this dispatch, its WAL is older than the
	 * stale TTL (#4199) and no coder session in this process is active (the
	 * liveness guard, #4200 review R1): recoverCoderSettlement reclaims it
	 * without --force. Absent/false otherwise.
	 */
	staleInProcessClaim?: boolean;
	/**
	 * Stale-claim TTL resolved for this project, present only when the
	 * in-process registry holds this dispatch: milliseconds (the longest TTL
	 * registered by any project or lane in this process), or `null` when
	 * stale reclaim is disabled (coder duration unlimited, a coder idle timeout
	 * above 120 minutes, guardrails off or agent_activity off in any project
	 * or lane loaded in this process, a
	 * failed registration, or no TTL registered by plugin init for this root)
	 * and only --force releases the claim.
	 */
	inProcessClaimTtlMs?: number | null;
	/**
	 * Present when the claim's WAL is past the stale TTL but the liveness
	 * guard keeps it (#4200 review R1): why, for operator output. Such a
	 * claim is reported as `ownedInProcess`, so only --force releases it.
	 */
	staleReclaimVeto?: string;
	/** A different, still-alive host process owns the dispatch. Never force-releasable from here. */
	ownedByLiveForeignPid: boolean;
	/**
	 * Generation fence the dispatch declared on its WAL (issue #2665): the
	 * workflow generation the owning transition expected to CAS against.
	 * Retained through recovery status so a stale-generation receipt is
	 * visible without re-reading the WAL bytes.
	 */
	expectedGeneration?: number;
}

/**
 * Bounded inventory of durable coder-settlement WALs for diagnostics and
 * recovery surfaces (/swarm diagnose, /swarm recover, /swarm reset-session).
 * Ownership predicates mirror recoverCoderSettlement's refusal guard exactly:
 * `ownedInProcess` means this process's liveDispatches registry holds the
 * dispatch and the claim is younger than the stale TTL, or past it while the
 * liveness guard sees an active coder session (its completion may still be
 * pending), or stale reclaim is disabled (TTL `null`); `staleInProcessClaim` means the registry holds it, the WAL is past
 * the TTL and no coder session is active, so recovery reclaims it without
 * --force (#4199).
 * A foreign live pid can never be released from this process by construction.
 *
 * `truncated` is true when the directory held more matching files than
 * MAX_SETTLEMENT_WAL_SCAN — consumers MUST surface that so a wedge sorted
 * past the cap is not silently invisible (issue #2268 review, PRR-011).
 */
export async function listCoderSettlementWalStates(
	directory: string,
): Promise<{ states: CoderSettlementWalState[]; truncated: boolean }> {
	let entries: string[];
	try {
		const dirPath = validateSwarmPath(directory, 'coder-settlements');
		entries = await readdir(dirPath);
	} catch {
		// Missing directory or unreadable path: no settlements to report.
		return { states: [], truncated: false };
	}
	const matching = entries.filter((entry) =>
		SETTLEMENT_WAL_FILE_PATTERN.test(entry),
	);
	const states: CoderSettlementWalState[] = [];
	// Resolved at most once per listing, and only when a claim needs it.
	let ttlResolved = false;
	let ttlMs: number | null = null;
	let quietMs = CODER_LIVENESS_QUIET_MS;
	for (const entry of matching.sort().slice(0, MAX_SETTLEMENT_WAL_SCAN)) {
		const taskId = entry.slice(0, -'.json'.length);
		try {
			const wal = await readWal(walPath(directory, taskId), taskId);
			if (wal === null) continue;
			const claimed = liveDispatches.has(
				dispatchKey(directory, taskId, wal.transitionId),
			);
			if (claimed && !ttlResolved) {
				ttlMs = _internals.resolveDispatchStaleTtlMs(directory);
				quietMs = _internals.resolveLivenessQuietMs(directory);
				ttlResolved = true;
			}
			const pastTtl =
				claimed && staleClaimAgeMs(wal.recordedAt, ttlMs) !== null;
			// Same liveness guard as recoverCoderSettlement: a vetoed claim is
			// still owned in process (so --force applies to it), not stale.
			const liveCoder =
				pastTtl && ttlMs !== null
					? _internals.findLiveCoderActivity(ttlMs, quietMs)
					: null;
			const staleClaim = pastTtl && liveCoder === null;
			states.push({
				taskId,
				state: wal.state,
				transitionId: wal.transitionId,
				processId: wal.processId,
				recordedAt: wal.recordedAt,
				accepted: wal.accepted === true ? true : undefined,
				declaredFiles: wal.context?.declaredFiles ?? null,
				expectedGeneration: wal.expectedGeneration,
				ownedInProcess: claimed && !staleClaim,
				...(claimed
					? { staleInProcessClaim: staleClaim, inProcessClaimTtlMs: ttlMs }
					: {}),
				...(liveCoder !== null
					? {
							staleReclaimVeto: describeLiveCoderActivity(liveCoder, quietMs),
						}
					: {}),
				ownedByLiveForeignPid:
					wal.processId !== process.pid && isProcessAlive(wal.processId),
			});
		} catch {
			states.push({
				taskId,
				state: 'unreadable',
				ownedInProcess: false,
				ownedByLiveForeignPid: false,
			});
		}
	}
	return { states, truncated: matching.length > MAX_SETTLEMENT_WAL_SCAN };
}

/**
 * How an in-process ownership claim was released before recovery:
 * `operator-force` — /swarm recover --force or /swarm reset-session asserted
 * no coder is running; `stale-ttl` — the claim's WAL was past the stale TTL
 * and recoverCoderSettlement reclaimed it without --force when that recovery
 * ran (#4199; there is no timer).
 */
export type CoderDispatchReleaseMode = 'operator-force' | 'stale-ttl';

export type StaleSettlementRecoveryOutcome =
	| {
			taskId: string;
			outcome: 'recovered';
			accepted: boolean;
			/** An in-process ownership release was necessary (see releaseMode). */
			forced: boolean;
			/** Present exactly when `forced` is true. */
			releaseMode?: CoderDispatchReleaseMode;
	  }
	| {
			taskId: string;
			outcome: 'already_terminal';
			state: 'ABORTED' | 'COMMITTED';
	  }
	| {
			taskId: string;
			outcome: 'owned_in_process';
			transitionId: string;
			/**
			 * Stale-claim TTL in ms after which recovery reclaims this claim
			 * without --force, or `null` when automatic reclaim is disabled.
			 */
			staleTtlMs: number | null;
			/** The claim is past the TTL but a live coder vetoes the reclaim. */
			staleReclaimVeto?: string;
	  }
	| {
			taskId: string;
			outcome: 'owned_by_live_foreign_pid';
			processId: number;
	  }
	| { taskId: string; outcome: 'unreadable_wal' }
	| { taskId: string; outcome: 'error'; message: string };

/**
 * Issue #2268: the user-facing settlement recovery entry point. Settles every
 * non-terminal coder-settlement WAL via the same recoverCoderSettlement
 * transition the internal sinks (update_task_status, /swarm close preflight,
 * Stage-B ingestion) already use — no new states, no schema change.
 *
 * `force` releases THIS process's ownership registry keys before recovery.
 * That is safe only as an explicit operator assertion (human-only /swarm
 * recover --force, /swarm reset-session): if the dispatch was genuinely still
 * in flight, its late completion records nothing against the
 * already-recovered WAL (see findLiveCoderActivity for the outcomes).
 * Without `force`, a claim whose WAL is past the stale TTL (#4199: coder
 * duration limit + margin, never when that limit is unbounded) is reclaimed
 * by recoverCoderSettlement itself, which audits it as `mode: "stale-ttl"`,
 * unless the liveness guard sees a coder session still active in this
 * process (then it stays `owned_in_process`, with `staleReclaimVeto`).
 * A foreign live pid is NEVER forced — its dispatch lives in another process.
 */
export async function recoverStaleCoderSettlements(
	directory: string,
	options?: { taskIds?: string[]; force?: boolean },
): Promise<{
	results: StaleSettlementRecoveryOutcome[];
	truncated: boolean;
}> {
	const { states: listed, truncated } =
		await listCoderSettlementWalStates(directory);
	const filter = options?.taskIds ? new Set(options.taskIds) : undefined;
	const results: StaleSettlementRecoveryOutcome[] = [];
	for (const entry of listed) {
		if (filter && !filter.has(entry.taskId)) continue;
		if (entry.state === 'unreadable') {
			results.push({ taskId: entry.taskId, outcome: 'unreadable_wal' });
			continue;
		}
		if (entry.state === 'ABORTED' || entry.state === 'COMMITTED') {
			// Idempotent: completes pending COMMITTED worktree cleanup, else no-op.
			try {
				await _internals.recoverCoderSettlement(directory, entry.taskId);
				results.push({
					taskId: entry.taskId,
					outcome: 'already_terminal',
					state: entry.state,
				});
			} catch (error) {
				results.push({
					taskId: entry.taskId,
					outcome: 'error',
					message: error instanceof Error ? error.message : String(error),
				});
			}
			continue;
		}
		// Non-terminal (DISPATCHED/PREPARED). A stale in-process claim
		// (#4199) is not `ownedInProcess`: recoverCoderSettlement below
		// reclaims and audits it as `stale-ttl`, so it needs no --force here.
		if (entry.ownedInProcess && options?.force !== true) {
			results.push({
				taskId: entry.taskId,
				outcome: 'owned_in_process',
				transitionId: entry.transitionId ?? '',
				staleTtlMs: entry.inProcessClaimTtlMs ?? null,
				...(entry.staleReclaimVeto !== undefined
					? { staleReclaimVeto: entry.staleReclaimVeto }
					: {}),
			});
			continue;
		}
		if (entry.ownedByLiveForeignPid) {
			results.push({
				taskId: entry.taskId,
				outcome: 'owned_by_live_foreign_pid',
				processId: entry.processId ?? -1,
			});
			continue;
		}
		const operatorForced = entry.ownedInProcess && options?.force === true;
		const releaseMode: CoderDispatchReleaseMode | undefined = operatorForced
			? 'operator-force'
			: entry.staleInProcessClaim === true
				? 'stale-ttl'
				: undefined;
		const forced = releaseMode !== undefined;
		// `force` is established at this ownership-release layer only —
		// recoverCoderSettlement below is the normal recovery path (and the
		// single stale-ttl reclaim point); `forced` in the result reports that
		// a release was necessary, `releaseMode` which kind.
		if (operatorForced && entry.transitionId) {
			releaseCoderDispatchOwnership(
				directory,
				entry.taskId,
				entry.transitionId,
			);
			await appendSettlementEvent(
				directory,
				'recovered',
				{
					taskId: entry.taskId,
					transitionId: entry.transitionId,
					actor: 'swarm-recovery',
				},
				{
					forced: true,
					stage: 'ownership-release',
					mode: 'operator-force',
				},
			);
		}
		try {
			const recovered = await _internals.recoverCoderSettlement(
				directory,
				entry.taskId,
			);
			if (recovered === null) {
				// A concurrent completion may have settled the WAL between our
				// listing and the recovery attempt — that is success, not an
				// error. Only a genuinely missing (or newly unreadable) WAL
				// stays an error.
				let current: CoderSettlementWal | null = null;
				try {
					current = await readWal(
						walPath(directory, entry.taskId),
						entry.taskId,
					);
				} catch {
					current = null;
				}
				if (
					current &&
					(current.state === 'COMMITTED' || current.state === 'ABORTED')
				) {
					results.push({
						taskId: entry.taskId,
						outcome: 'already_terminal',
						state: current.state,
					});
					continue;
				}
				results.push({
					taskId: entry.taskId,
					outcome: 'error',
					message: 'settlement WAL disappeared during recovery',
				});
				continue;
			}
			await appendSettlementEvent(
				directory,
				'recovered',
				{
					taskId: entry.taskId,
					transitionId: entry.transitionId ?? '',
					actor: 'swarm-recovery',
				},
				{
					forced,
					...(releaseMode ? { releaseMode } : {}),
					accepted: recovered.accepted,
					// Issue #2665: the recovered receipt names its predecessor —
					// the wedged dispatch's transition, its pre-recovery state,
					// and the generation fence it CAS'd against — so status,
					// recovery, and repair stay bound to the same receipt.
					previousTransitionId: entry.transitionId ?? '',
					previousState: entry.state,
					...(typeof entry.expectedGeneration === 'number'
						? { expectedGeneration: entry.expectedGeneration }
						: {}),
				},
			);
			results.push({
				taskId: entry.taskId,
				outcome: 'recovered',
				accepted: recovered.accepted,
				forced,
				...(releaseMode ? { releaseMode } : {}),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// Reviewer finding: a forced ownership-release event without a
			// matching outcome leaves the audit trail inconsistent — record the
			// failure so events.jsonl explains a still-non-terminal WAL. The
			// failure carries its own top-level action so analytics can filter
			// it without inspecting the extras.
			await appendSettlementEvent(
				directory,
				'recovery-failed',
				{
					taskId: entry.taskId,
					transitionId: entry.transitionId ?? '',
					actor: 'swarm-recovery',
				},
				{ forced, error: message },
			);
			results.push({
				taskId: entry.taskId,
				outcome: 'error',
				message,
			});
		}
	}
	return { results, truncated };
}

export const _internals = {
	liveDispatches,
	// Test seam: ownership key shape (canonical root key, not the raw
	// directory string) so assertions stay independent of path resolution.
	dispatchKey,
	// Test seams for the #4199 stale in-process reclaim: the clock every TTL
	// comparison reads, and the per-project TTL resolver (config-derived;
	// tests inject a fixed TTL or null instead of reading real config).
	now: (): number => Date.now(),
	resolveDispatchStaleTtlMs: resolveCoderDispatchStaleTtlMs,
	// The liveness quiet period for a claim (#4200 round 10: from the coder
	// idle timeout; round 11: the longest of every registered root), and its
	// pure derivation from the guardrails config. Both resolvers read
	// resolveStaleClaimPolicy, so recovery and the listing agree.
	resolveLivenessQuietMs: resolveCoderLivenessQuietMs,
	computeCoderLivenessQuietMs,
	// Liveness guard (#4200 review R1); a seam so mutants and tests reach it.
	findLiveCoderActivity,
	staleTtlByRoot,
	withSettlementArtifactLifecycle,
	validateSettlementLane,
	// Test seam: owner cleanup is a mutation boundary whose failure must leave
	// the settlement recoverable rather than being reported as successful.
	removeWorktreeProvisioningOwner,
	/**
	 * Test seam for the lane-branch existence probe. Production reads it here,
	 * so the #2236 fail-closed invariants — never mark a WAL terminal while the
	 * branch exists, and never mark it terminal on an INDETERMINATE answer —
	 * are drivable without a second git fixture whose `.git` is unusable (which
	 * would break every other git call and never reach the guard).
	 */
	branchExists: probeBranchExists as BranchExistsProbe,
	// Test seam: recoverStaleCoderSettlements routes its per-task recovery
	// through here so tests can deterministically simulate the
	// listed-non-terminal → recovered-atomically race window (a concurrent
	// completion) and recovery failures without real interleaving.
	recoverCoderSettlement,
	// Test seam: the per-process cooldown ledger for the advisory-only historical
	// RECOVERABLE_ORPHAN_COMMIT report, so tests can pin emit-once / suppress.
	historicalOrphanAdvisoryAt,
};
