/**
 * Agent Activity Tracking Hooks
 *
 * Tracks tool usage through tool.execute.before and tool.execute.after hooks.
 * Records timing, success/failure, and periodically flushes aggregated stats.
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as nodePath from 'node:path';
import type { PluginConfig } from '../config/schema';
import { atomicWriteFile } from '../evidence/task-file';
import { sanitizeFailureEvidenceDisplay } from '../failures/invocation-failure';
import type { ToolAggregate, ToolCallEntry } from '../state';
import { swarmState } from '../state';
import { criticalWarn, warn } from '../utils';
import { recordRealtimeLearningToolCall } from './realtime-learning-nudge';
import { readSwarmFileAsync } from './utils';

/**
 * An `activeToolCalls` entry as this hook writes it. `agentRole` is the
 * session's agent at tool.execute.before (its activeAgent entry, else its
 * agentName), so the stale-claim liveness guard (coder-settlement.ts
 * findLiveCoderActivity, #4200) still sees a coder call in flight after the
 * session is swept and re-bootstrapped under another agent. It lives on the
 * entry, so it is bounded by and removed with it.
 */
export interface InFlightToolCallEntry extends ToolCallEntry {
	agentRole?: string;
}

/**
 * Bounds on ToolAggregate.failureReasons (issue #2349 follow-up): the error
 * channel (`output.error`) was previously read only to answer a boolean
 * question and its value discarded. We now forward a sanitized reason, but
 * bounded — this repo requires bounded growth for any per-tool accumulator.
 */
const MAX_TOOL_FAILURE_REASONS = 5;
const MAX_TOOL_FAILURE_REASON_LENGTH = 200;

/**
 * Extracts a bounded, human-readable failure reason from a tool's `error`
 * output. Returns undefined when no usable reason can be derived (e.g. an
 * empty string or an object with no message), so callers never store an
 * empty/noise entry.
 */
function extractFailureReason(error: unknown): string | undefined {
	let raw: string | undefined;
	if (error instanceof Error) {
		raw = error.message;
	} else if (typeof error === 'string') {
		raw = error;
	} else if (error && typeof error === 'object') {
		const maybeMessage = (error as { message?: unknown }).message;
		raw = typeof maybeMessage === 'string' ? maybeMessage : undefined;
	}
	if (!raw) return undefined;
	// PR #2363 review: `output.error` is frequently colored shell stderr
	// (cargo/npm/tsc/git/pytest), and any provider/tool text could carry a
	// bearer token, API key, or URL. It is rendered unescaped at three
	// session-reflection.ts surfaces (the LLM prompt, the always-printed
	// signals block, and the deterministic report written to
	// .swarm/session-reflection.md). Route through the canonical
	// sanitizeFailureEvidenceDisplay (URL/secret redaction + control-char
	// strip) rather than a narrower ad-hoc strip. This is best-effort
	// defense-in-depth, not a security boundary (see that function's doc
	// comment) — it closes the ANSI-escape and common-keyword-secret cases
	// but is not a guarantee against every adversarial encoding.
	const trimmed = sanitizeFailureEvidenceDisplay(raw).trim();
	if (!trimmed) return undefined;
	return trimmed.length > MAX_TOOL_FAILURE_REASON_LENGTH
		? `${trimmed.slice(0, MAX_TOOL_FAILURE_REASON_LENGTH)}...`
		: trimmed;
}

/**
 * Records `reason` onto `aggregate.failureReasons`, bounded to
 * MAX_TOOL_FAILURE_REASONS DISTINCT entries (issue #2349 follow-up). A
 * repeat of an already-recorded reason is a no-op — this is a small sample
 * of WHY a tool fails, not a full failure log.
 */
function recordFailureReason(aggregate: ToolAggregate, reason: string): void {
	if (!aggregate.failureReasons) {
		aggregate.failureReasons = [];
	}
	if (aggregate.failureReasons.includes(reason)) return;
	if (aggregate.failureReasons.length >= MAX_TOOL_FAILURE_REASONS) return;
	aggregate.failureReasons.push(reason);
}

/**
 * Creates agent activity tracking hooks
 * @param config Plugin configuration
 * @param directory Project directory path
 * @returns Tool before and after hook handlers
 */
export function createAgentActivityHooks(
	config: PluginConfig,
	directory: string,
): {
	toolBefore: (
		input: { tool: string; sessionID: string; callID: string },
		output: { args: unknown },
	) => Promise<void>;
	toolAfter: (
		input: { tool: string; sessionID: string; callID: string },
		output: {
			title?: string;
			output?: unknown;
			metadata?: unknown;
			error?: unknown;
			success?: boolean;
		},
	) => Promise<void>;
} {
	// If agent activity tracking is disabled, return no-op handlers
	if (config.hooks?.agent_activity === false) {
		return {
			toolBefore: async () => {},
			toolAfter: async () => {},
		};
	}

	const automaticFlush = {
		eventsSinceSubmission: 0,
		inFlight: false,
		consecutiveSkips: 0,
		lastWarningAt: 0,
	};

	const recordAutomaticOutcome = (outcome: FlushOutcome): void => {
		if (outcome.status === 'success') {
			automaticFlush.consecutiveSkips = 0;
			automaticFlush.lastWarningAt = 0;
			return;
		}

		automaticFlush.consecutiveSkips = Math.min(
			MAX_CONSECUTIVE_FLUSH_SKIPS,
			automaticFlush.consecutiveSkips + 1,
		);
		if (automaticFlush.consecutiveSkips < MAX_CONSECUTIVE_FLUSH_SKIPS) return;

		const now = Date.now();
		if (
			automaticFlush.lastWarningAt > 0 &&
			now - automaticFlush.lastWarningAt < FLUSH_WARNING_COOLDOWN_MS
		) {
			return;
		}
		criticalWarn(
			`[agent-activity] automatic context.md flush skipped at least ${MAX_CONSECUTIVE_FLUSH_SKIPS} consecutive times. Latest cause: ${describeFlushSkip(outcome.cause)}. Activity is retained and will be retried after another batch of tool events.`,
		);
		automaticFlush.lastWarningAt = now;
	};

	const submitAutomaticFlush = (): void => {
		if (
			automaticFlush.inFlight ||
			automaticFlush.eventsSinceSubmission < AUTOMATIC_FLUSH_EVENT_BATCH
		) {
			return;
		}
		automaticFlush.eventsSinceSubmission = 0;
		automaticFlush.inFlight = true;

		void (async () => {
			try {
				recordAutomaticOutcome(await flushActivityToFile(directory));
			} catch (error) {
				warn('Agent activity flush trigger failed:', error);
				recordAutomaticOutcome({ status: 'skipped', cause: 'write_failed' });
			} finally {
				automaticFlush.inFlight = false;
				submitAutomaticFlush();
			}
		})().catch((error) => {
			warn('Agent activity flush trigger failed:', error);
		});
	};

	return {
		/**
		 * Records the start of a tool call
		 */
		toolBefore: async (input) => {
			const agentRole =
				swarmState.activeAgent.get(input.sessionID) ??
				swarmState.agentSessions.get(input.sessionID)?.agentName;
			const entry: InFlightToolCallEntry = {
				tool: input.tool,
				sessionID: input.sessionID,
				callID: input.callID,
				startTime: Date.now(),
				...(typeof agentRole === 'string' ? { agentRole } : {}),
			};
			swarmState.activeToolCalls.set(input.callID, entry);
		},

		/**
		 * Records the completion of a tool call and updates aggregates
		 */
		toolAfter: async (input, output) => {
			// Look up the start entry
			const entry = swarmState.activeToolCalls.get(input.callID);

			// If no entry found, return gracefully (orphaned after without before)
			if (!entry) return;

			// #4200 round 14: record the completion on the session before the
			// in-flight entry goes, so the coder-settlement liveness guard is
			// never left with neither (guardrails stamps its window later in
			// tool.execute.after, after this hook).
			const session = swarmState.agentSessions.get(entry.sessionID);
			if (session) session.lastToolCompletionTime = Date.now();

			// Delete the entry from activeToolCalls
			swarmState.activeToolCalls.delete(input.callID);

			// Compute duration
			const duration = Date.now() - entry.startTime;

			// Some tools succeed without populating output.output. Only count a failure when
			// the hook receives an explicit failure signal.
			const explicitSuccess =
				typeof output.success === 'boolean' ? output.success : undefined;
			const explicitFailure = explicitSuccess === false || !!output.error;
			const success = !explicitFailure;

			// Update toolAggregates
			const key = entry.tool;
			const existing: ToolAggregate = swarmState.toolAggregates.get(key) ?? {
				tool: key,
				count: 0,
				successCount: 0,
				failureCount: 0,
				totalDuration: 0,
			};

			existing.count++;
			if (success) {
				existing.successCount++;
			} else {
				existing.failureCount++;
				// Forward WHY the tool failed (bounded, deduplicated) instead of
				// discarding output.error after reading it only as a boolean
				// (issue #2349 follow-up).
				const reason = extractFailureReason(output.error);
				if (reason) recordFailureReason(existing, reason);
			}
			existing.totalDuration += duration;

			swarmState.toolAggregates.set(key, existing);
			recordRealtimeLearningToolCall(entry.sessionID);

			// Increment pending events counter
			swarmState.pendingEvents++;

			automaticFlush.eventsSinceSubmission = Math.min(
				AUTOMATIC_FLUSH_EVENT_BATCH,
				automaticFlush.eventsSinceSubmission + 1,
			);
			submitAutomaticFlush();
		},
	};
}

// Flush promise to ensure only one flush operation runs at a time
let flushPromise: Promise<FlushOutcome> | null = null;

const AUTOMATIC_FLUSH_EVENT_BATCH = 20;
const MAX_CONSECUTIVE_FLUSH_SKIPS = 3;
const FLUSH_WARNING_COOLDOWN_MS = 60_000;

type FlushSkipCause =
	| 'context_changed'
	| 'context_not_regular'
	| 'context_stat_failed'
	| 'context_truncated'
	| 'context_unreadable'
	| 'write_failed';

type FlushOutcome =
	| { status: 'success' }
	| { status: 'skipped'; cause: FlushSkipCause };

function describeFlushSkip(cause: FlushSkipCause): string {
	switch (cause) {
		case 'context_changed':
			return 'context.md changed concurrently';
		case 'context_not_regular':
			return 'context.md is not a regular file';
		case 'context_stat_failed':
			return 'context.md could not be inspected';
		case 'context_truncated':
			return 'context.md was truncated during the flush';
		case 'context_unreadable':
			return 'context.md exists but could not be read';
		case 'write_failed':
			return 'the atomic context.md write failed';
	}
}

class TerminalFlushSkip extends Error {
	constructor(readonly skipCause: FlushSkipCause) {
		super(skipCause);
	}
}

class LateFlushConflict extends Error {}

/**
 * Flushes activity data to context.md file
 * Ensures only one flush operation runs at a time
 * @param directory Project directory path
 */
async function flushActivityToFile(directory: string): Promise<FlushOutcome> {
	const previous = flushPromise;
	const queued = previous
		? previous.then(
				() => doFlush(directory),
				(error) => {
					warn('Queued agent activity flush failed:', error);
					return doFlush(directory);
				},
			)
		: doFlush(directory);
	const owned = queued.catch((error) => {
		warn('Agent activity flush failed:', error);
		return { status: 'skipped', cause: 'write_failed' } as const;
	});
	flushPromise = owned;
	try {
		return await owned;
	} finally {
		if (flushPromise === owned) flushPromise = null;
	}
}

/**
 * Stat stamp shape for the lost-update guard — deliberately identical to the
 * swarm-artifact-cache stamp (mtimeMs + ctimeMs + size) so both surfaces
 * discriminate rewrites the same way.
 */
interface ContextStatStamp {
	mtimeMs: number;
	ctimeMs: number;
	size: number;
}

/**
 * Bounds the lost-update retries in {@link doFlush}: when context.md changed
 * between a flush's first stamp and its re-stamp after the read (a concurrent
 * host tool edit — the 2026-12-16 field incident class, issue #4209), the
 * flush re-reads and re-applies its section. Past this bound it skips the
 * flush entirely (fail-open): the activity table is reconstructible in-memory
 * state the next trigger re-flushes, while concurrently written body content
 * is not reconstructible and must never be sacrificed.
 */
const MAX_FLUSH_CONFLICT_RETRIES = 2;

/**
 * Dependency-injection seam for the lost-update guard's stat stamps — the
 * same pattern as swarm-artifact-cache's `_internals`. Tests hook successive
 * stat calls to inject a concurrent write inside the guarded window, or
 * return synthetic stamps (agent-activity-lost-update-regression.test.ts and
 * agent-activity-lost-update-guard-states.test.ts); production always uses
 * the real async and synchronous stat implementations. Restore modified
 * members in afterEach via their saved original references.
 */
export const _internals = {
	stat: fsPromises.stat,
	statSync: fs.statSync,
};

/** Returned by {@link statStampOrNull} when the guard cannot vouch for context.md: a non-ENOENT stat error or a non-regular file. */
const STAT_FAILED = Symbol('context-md-stat-failed');
const STAT_NOT_REGULAR = Symbol('context-md-not-regular');

/**
 * Stamps context.md for the lost-update guard. Four outcomes:
 * - a stamp: context.md exists as a regular file;
 * - `null`: the stat failed with code ENOENT exactly, so the file is absent
 *   and the flush proceeds and creates it (first-file creation);
 * - `STAT_FAILED`: any other stat error (EACCES, EIO, EMFILE, a code-less error);
 * - `STAT_NOT_REGULAR`: an entry that is not a regular file (a directory would fail
 *   the rename on every trigger; a FIFO or socket would be silently
 *   replaced). The guard cannot vouch for the file, so the flush is skipped
 *   with a debug-mode warning (`warn()` emits only under
 *   OPENCODE_SWARM_DEBUG=1) and pendingEvents is left for the next trigger.
 *   Mapping these to `null` would let `null === null` read as "unchanged"
 *   (#4209 review K6, F2).
 */
async function statStampOrNull(
	path: string,
): Promise<
	ContextStatStamp | null | typeof STAT_FAILED | typeof STAT_NOT_REGULAR
> {
	try {
		const s = await _internals.stat(path);
		if (!s.isFile()) {
			warn(
				'[agent-activity] flush skipped: context.md is not a regular file, so the lost-update guard cannot vouch for it (issue #4209)',
			);
			return STAT_NOT_REGULAR;
		}
		return { mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, size: s.size };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
		warn(
			'[agent-activity] flush skipped: context.md stat failed, so the lost-update guard cannot verify the file (issue #4209):',
			error,
		);
		return STAT_FAILED;
	}
}

/** Synchronous baseline and pre-rename observation for the AnyRoot writer. */
function statStampSyncOrNull(
	path: string,
): ContextStatStamp | null | typeof STAT_FAILED | typeof STAT_NOT_REGULAR {
	try {
		const s = _internals.statSync(path);
		if (!s.isFile()) {
			warn(
				'[agent-activity] flush skipped: context.md is not a regular file, so the lost-update guard cannot vouch for it (issue #4212)',
			);
			return STAT_NOT_REGULAR;
		}
		return { mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, size: s.size };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
		warn(
			'[agent-activity] flush skipped: context.md synchronous stat failed, so the lost-update guard cannot verify the file (issue #4212):',
			error,
		);
		return STAT_FAILED;
	}
}

function sameContextStatStamp(
	a: ContextStatStamp | null,
	b: ContextStatStamp | null,
): boolean {
	if (a === null || b === null) return a === b;
	return (
		a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size
	);
}

/**
 * Actually performs the flush operation to update context.md
 * @param directory Project directory path
 */
async function doFlush(directory: string): Promise<FlushOutcome> {
	try {
		const path = nodePath.join(directory, '.swarm', 'context.md');
		// A retry is still part of this flush. Do not forget a nonempty file
		// when an editor truncates it between attempts (issue #4212, F1).
		let observedNonEmpty = false;
		const observeStamp = (stamp: ContextStatStamp | null): void => {
			if (stamp === null) return;
			if (stamp.size > 0) {
				observedNonEmpty = true;
			} else if (observedNonEmpty && stamp.size === 0) {
				warn(
					'[agent-activity] flush skipped: context.md was truncated during the flush; preserving pending events (issue #4212)',
				);
				throw new TerminalFlushSkip('context_truncated');
			}
		};
		for (let attempt = 0; ; attempt++) {
			// Keep the publication baseline in the real synchronous stat domain.
			// Async and sync comparisons stay separate; truncation memory spans both.
			const syncBaseline = statStampSyncOrNull(path);
			if (syncBaseline === STAT_FAILED)
				return { status: 'skipped', cause: 'context_stat_failed' };
			if (syncBaseline === STAT_NOT_REGULAR)
				return { status: 'skipped', cause: 'context_not_regular' };
			observeStamp(syncBaseline);

			// Stamp BEFORE the read — the artifact cache's stamp validation
			// makes the read itself fresh, but the read→write span is otherwise
			// unguarded against a concurrent external write (host edit tool).
			const stampBefore = await statStampOrNull(path);
			if (stampBefore === STAT_FAILED)
				return { status: 'skipped', cause: 'context_stat_failed' };
			if (stampBefore === STAT_NOT_REGULAR)
				return { status: 'skipped', cause: 'context_not_regular' };
			observeStamp(stampBefore);

			// Read existing context.md. `null` means absent OR unreadable;
			// the stamps below tell the two apart.
			const content = await readSwarmFileAsync(directory, 'context.md');
			const existing = content ?? '';

			// Build the Agent Activity section
			const activitySection = renderActivitySection();

			// Replace or append the ## Agent Activity section
			const updated = replaceOrAppendSection(
				existing,
				'## Agent Activity',
				activitySection,
			);

			// Lost-update guard (issue #4209): if anything wrote context.md
			// between the first stamp and now, writing `updated` would clobber
			// their content with our older body. Re-read and re-apply the
			// section instead (bounded); on persistent conflict skip the flush
			// entirely — the activity table is reconstructible in-memory state
			// the next trigger re-flushes, the concurrently-written body is not.
			//
			// The synchronous publication check below also covers edits during
			// the atomic writer's yield and temp-file fsync. Metadata comparisons
			// still miss same-size edits within one filesystem timestamp tick,
			// and an external process can write between the final check and rename.
			// A file already empty at every observation remains a supported empty
			// file, indistinguishable from an edit truncated before this flush.
			const stampAfterRead = await statStampOrNull(path);
			if (stampAfterRead === STAT_FAILED)
				return { status: 'skipped', cause: 'context_stat_failed' };
			if (stampAfterRead === STAT_NOT_REGULAR)
				return { status: 'skipped', cause: 'context_not_regular' };
			observeStamp(stampAfterRead);
			if (!sameContextStatStamp(stampBefore, stampAfterRead)) {
				if (attempt >= MAX_FLUSH_CONFLICT_RETRIES) {
					warn(
						'[agent-activity] flush skipped: context.md changed concurrently (lost-update guard, issue #4209)',
					);
					return { status: 'skipped', cause: 'context_changed' };
				}
				continue;
			}

			// The file existed and did not change, yet the read returned null:
			// readSwarmFileAsync maps every non-ENOENT read error (EIO, EMFILE,
			// exhausted EBUSY/EPERM/EACCES retries, a path-validation throw)
			// to null. Writing `'' + section` would erase the body, so skip
			// (debug-mode warning) and leave pendingEvents for the next
			// trigger. Checked AFTER the stamp compare so a delete between
			// stat and read retries instead.
			if (stampBefore !== null && content === null) {
				warn(
					'[agent-activity] flush skipped: context.md exists but could not be read; rewriting it would erase its body (issue #4209)',
				);
				return { status: 'skipped', cause: 'context_unreadable' };
			}

			// Capture pending count before write (new events may arrive during I/O)
			const flushedCount = swarmState.pendingEvents;

			// Write back (atomic: write to temp then rename; invalidates the swarm
			// artifact cache after a successful rename so the next read-modify-write
			// of context.md — this function's own read — never observes stale
			// content, issue #1729)
			const validateBeforeRename = (): void => {
				const latest = statStampSyncOrNull(path);
				if (latest === STAT_FAILED)
					throw new TerminalFlushSkip('context_stat_failed');
				if (latest === STAT_NOT_REGULAR)
					throw new TerminalFlushSkip('context_not_regular');
				observeStamp(latest);
				if (!sameContextStatStamp(syncBaseline, latest)) {
					throw new LateFlushConflict(
						'context.md changed before atomic rename',
					);
				}
			};

			try {
				await atomicWriteFile(path, updated, undefined, validateBeforeRename);
			} catch (error) {
				if (error instanceof TerminalFlushSkip) {
					return { status: 'skipped', cause: error.skipCause };
				}
				if (error instanceof LateFlushConflict) {
					if (attempt >= MAX_FLUSH_CONFLICT_RETRIES) {
						warn(
							'[agent-activity] flush skipped: context.md changed concurrently (lost-update guard, issue #4209)',
						);
						return { status: 'skipped', cause: 'context_changed' };
					}
					continue;
				}
				throw error;
			}

			// Subtract flushed count (preserves events that arrived during write)
			swarmState.pendingEvents = Math.max(
				0,
				swarmState.pendingEvents - flushedCount,
			);
			return { status: 'success' };
		}
	} catch (error) {
		if (error instanceof TerminalFlushSkip) {
			return { status: 'skipped', cause: error.skipCause };
		}
		warn('Agent activity flush failed:', error);
		// Don't reset pendingEvents — will retry on next trigger
		return { status: 'skipped', cause: 'write_failed' };
	}
}

/**
 * Renders the agent activity section as markdown
 * @returns Formatted markdown string
 */
function renderActivitySection(): string {
	const lines: string[] = ['## Agent Activity', ''];

	if (swarmState.toolAggregates.size === 0) {
		lines.push('No tool activity recorded yet.');
		return lines.join('\n');
	}

	// Table header
	lines.push('| Tool | Calls | Success | Failed | Avg Duration |');
	lines.push('|------|-------|---------|--------|--------------|');

	// Sort by call count descending
	const sorted = [...swarmState.toolAggregates.values()].sort(
		(a, b) => b.count - a.count,
	);

	for (const agg of sorted) {
		const avgDuration =
			agg.count > 0 ? Math.round(agg.totalDuration / agg.count) : 0;
		lines.push(
			`| ${agg.tool} | ${agg.count} | ${agg.successCount} | ${agg.failureCount} | ${avgDuration}ms |`,
		);
	}

	return lines.join('\n');
}

/**
 * Replaces or appends a section in markdown content
 * @param content Original markdown content
 * @param heading Section heading to replace
 * @param newSection New section content
 * @returns Updated markdown content
 */
function replaceOrAppendSection(
	content: string,
	heading: string,
	newSection: string,
): string {
	// Find the heading in the content
	const headingIndex = content.indexOf(heading);

	if (headingIndex === -1) {
		// Append at end with double newline separator
		return `${content.trimEnd()}\n\n${newSection}\n`;
	}

	// Find the next ## heading after this one (or end of content)
	const afterHeading = content.substring(headingIndex + heading.length);
	const nextHeadingMatch = afterHeading.match(/\n## /);

	if (nextHeadingMatch && nextHeadingMatch.index !== undefined) {
		// Replace from heading to next heading
		const endIndex = headingIndex + heading.length + nextHeadingMatch.index;
		return `${content.substring(0, headingIndex)}${newSection}\n${content.substring(endIndex + 1)}`;
	}

	// Replace from heading to end of file
	return `${content.substring(0, headingIndex)}${newSection}\n`;
}

// Export for testing purposes
export { flushActivityToFile as _flushForTesting };
