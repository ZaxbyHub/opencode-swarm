/**
 * Agent Activity Tracking Hooks
 *
 * Tracks tool usage through tool.execute.before and tool.execute.after hooks.
 * Records timing, success/failure, and periodically flushes aggregated stats.
 */

import * as fsPromises from 'node:fs/promises';
import * as nodePath from 'node:path';
import type { PluginConfig } from '../config/schema';
import { atomicWriteFile } from '../evidence/task-file';
import { sanitizeFailureEvidenceDisplay } from '../failures/invocation-failure';
import type { ToolAggregate, ToolCallEntry } from '../state';
import { swarmState } from '../state';
import { warn } from '../utils';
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

			// If we have enough pending events, trigger flush (fire-and-forget)
			if (swarmState.pendingEvents >= 20) {
				flushActivityToFile(directory).catch((err) =>
					warn('Agent activity flush trigger failed:', err),
				);
			}
		},
	};
}

// Flush promise to ensure only one flush operation runs at a time
let flushPromise: Promise<void> | null = null;

/**
 * Flushes activity data to context.md file
 * Ensures only one flush operation runs at a time
 * @param directory Project directory path
 */
async function flushActivityToFile(directory: string): Promise<void> {
	if (flushPromise) {
		// Queue behind current flush
		flushPromise = flushPromise
			.then(() => doFlush(directory))
			.catch((err) => {
				warn('Queued agent activity flush failed:', err);
			});
		return flushPromise;
	}

	flushPromise = doFlush(directory);
	try {
		await flushPromise;
	} finally {
		flushPromise = null;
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
 * the real `node:fs/promises`.stat. Restore in afterEach via the saved
 * original reference.
 */
export const _internals = {
	stat: fsPromises.stat,
};

/** Returned by {@link statStampOrNull} when the guard cannot vouch for context.md: a non-ENOENT stat error or a non-regular file. */
const STAT_FAILED = Symbol('context-md-stat-failed');

/**
 * Stamps context.md for the lost-update guard. Three outcomes:
 * - a stamp: context.md exists as a regular file;
 * - `null`: the stat failed with code ENOENT exactly, so the file is absent
 *   and the flush proceeds and creates it (first-file creation);
 * - `STAT_FAILED`: any other stat error (EACCES, EIO, EMFILE, a code-less
 *   error), or an entry that is not a regular file (a directory would fail
 *   the rename on every trigger; a FIFO or socket would be silently
 *   replaced). The guard cannot vouch for the file, so the flush is skipped
 *   with a debug-mode warning (`warn()` emits only under
 *   OPENCODE_SWARM_DEBUG=1) and pendingEvents is left for the next trigger.
 *   Mapping these to `null` would let `null === null` read as "unchanged"
 *   (#4209 review K6, F2).
 */
async function statStampOrNull(
	path: string,
): Promise<ContextStatStamp | null | typeof STAT_FAILED> {
	try {
		const s = await _internals.stat(path);
		if (!s.isFile()) {
			warn(
				'[agent-activity] flush skipped: context.md is not a regular file, so the lost-update guard cannot vouch for it (issue #4209)',
			);
			return STAT_FAILED;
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
async function doFlush(directory: string): Promise<void> {
	try {
		const path = nodePath.join(directory, '.swarm', 'context.md');
		for (let attempt = 0; ; attempt++) {
			// Stamp BEFORE the read — the artifact cache's stamp validation
			// makes the read itself fresh, but the read→write span is otherwise
			// unguarded against a concurrent external write (host edit tool).
			const stampBefore = await statStampOrNull(path);
			if (stampBefore === STAT_FAILED) return;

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
			// This NARROWS the race; it does not close it. A write that lands
			// after this last stamp — during atomicWriteFile's setImmediate
			// yield, its temp write, fsync or rename — is still overwritten.
			// The mtimeMs/ctimeMs/size stamp also misses a same-size rewrite
			// within one filesystem timestamp tick (the same accepted limit
			// as swarm-artifact-cache). Issue #4212 tracks the residual
			// window.
			const stampAfterRead = await statStampOrNull(path);
			if (stampAfterRead === STAT_FAILED) return;
			if (!sameContextStatStamp(stampBefore, stampAfterRead)) {
				if (attempt >= MAX_FLUSH_CONFLICT_RETRIES) {
					warn(
						'[agent-activity] flush skipped: context.md changed concurrently (lost-update guard, issue #4209)',
					);
					return;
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
				return;
			}

			// Capture pending count before write (new events may arrive during I/O)
			const flushedCount = swarmState.pendingEvents;

			// Write back (atomic: write to temp then rename; invalidates the swarm
			// artifact cache after a successful rename so the next read-modify-write
			// of context.md — this function's own read — never observes stale
			// content, issue #1729)
			await atomicWriteFile(path, updated);

			// Subtract flushed count (preserves events that arrived during write)
			swarmState.pendingEvents = Math.max(
				0,
				swarmState.pendingEvents - flushedCount,
			);
			return;
		}
	} catch (error) {
		warn('Agent activity flush failed:', error);
		// Don't reset pendingEvents — will retry on next trigger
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
