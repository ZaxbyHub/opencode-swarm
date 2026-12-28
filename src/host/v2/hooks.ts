/**
 * v2 lifecycle hook adapters — tool execute.before/after, session compaction,
 * session prompt (issue #3004 / #2910).
 *
 * Each adapter wraps the SAME v1 handler functions with payload translation:
 *
 *   - `tool.execute.before`: v2 `{tool, sessionID, agent, messageID, id,
 *     input}` → v1 `{tool, sessionID, callID, agent}` + mutable output
 *     `{args}`; the v1 chain's `output.args` mutation is applied back onto
 *     `event.input` in place.
 *   - `tool.execute.after`: v1 `{title, output, metadata}` mutable output is
 *     fed a best-effort translation of the v2 completed/error result.
 *     (v2 has no title surface; the translation targets the fields the v1
 *     toolAfter chain reads.)
 *   - `compaction`: translated session/model identity; the v1 customizer's
 *     directive output has no v1→v2 mapping yet — the turn-generation advance
 *     and the customizer still run (inventory row).
 *   - `prompt`: the v1 `chat.message` chain (model fallback preflight,
 *     delegation ledger, cache-cohort seeding) runs against a translated
 *     envelope. The #2989 chat-boundary model override writes
 *     `output.message.model`, which the v2 SessionPrompt has no field for —
 *     v1-only for now (inventory row).
 *
 * Denial semantics: a v1 hook throw propagates as the v2 hook error
 * (fail-closed preserved; documented v2 delta in the inventory).
 */

import { loadFullAutoRunState } from '../../full-auto/state';
import {
	clearCodeModeWrapperCall,
	recordCodeModeWrapperCall,
} from '../../hooks/code-mode-wrapper';
import { verifiedWorktreeChildForV2Call } from '../../hooks/delegation-gate/worktree-isolation';
import { normalizeToolNameLowerCase } from '../../hooks/normalize-tool-name';
import { recordObservedHostShell } from '../../hooks/shell-executor-context';
import { addDeferredWarning } from '../../services/warning-buffer';
import { log } from '../../utils';
import { withTimeout } from '../../utils/timeout';
import { noteDispatchRunning } from './delegation-trace';
import { markForegroundTransientError } from './foreground-transient-error.js';
import { resolveV2ToolBeforeBudgetMs } from './hook-budget';
import {
	rememberVerifiedNativeChild,
	type V2SubagentDialect,
} from './native-async-mode';
import { normalizeV2AgentRef, seedV1SessionState } from './setup';
import { recordV2SessionTiming, recordV2ToolTiming } from './timing-trace';
import type {
	V1HooksSubset,
	V2PluginContext,
	V2Registration,
	V2SessionCompactionEvent,
	V2SessionPromptEvent,
	V2ToolHookInput,
} from './types';

const V2_HOOK_TIMEOUT_MS = 60_000;

/**
 * v2 delegation-tool identity translation (issue #3169 Phase 1 / #3165 §D).
 *
 * OpenCode 2 renamed the native subagent tool: v1 `task` (args `subagent_type`,
 * `task_id`) became v2 `subagent` (args `agent`, `sessionID`), and its result
 * text is wrapped as `<subagent sessionID="…" state="…">…</subagent>` (OpenCode
 * 2.4+ renders `<background-result kind="subagent" sessionID="…" state="…">…
 * </background-result>` instead) rather than the v1
 * `<task id="…" state="…"><task_result>…</task_result></task>` envelope
 * (live-verified on @opencode/cli 2.0.26 — issue #3169 Phase 0). The v1 chain (delegation gate, ack collectors, residue commit) recognizes only
 * the v1 names, so the adapter translates at this boundary and Epic/gate code
 * stays untouched.
 */

/** Mirrors `isTaskToolId`'s shape (dotted SDK form OR normalized base name).
 * Exported for the event pump's progress-event gating (issue #3401). */
export function isV2SubagentToolId(
	toolName: string | null | undefined,
): boolean {
	if (!toolName) return false;
	if (toolName.includes('.')) {
		return /^tool\.[^.:]+\.subagent$/i.test(toolName);
	}
	return normalizeToolNameLowerCase(toolName) === 'subagent';
}

/**
 * True for the host's Code Mode wrapper (#3446): the host-owned `execute`
 * tool whose input is a JS program. The host id is matched exactly (no
 * namespace stripping), and the call must carry a string `code` program.
 */
export function isV2CodeModeWrapper(event: {
	readonly tool: string;
	readonly input?: unknown;
}): boolean {
	return (
		event.tool === 'execute' &&
		isPlainObject(event.input) &&
		typeof (event.input as Record<string, unknown>).code === 'string'
	);
}

/**
 * Any recognized v2 subagent id (bare, namespace-prefixed, or dotted) is handed
 * to the v1 chain as the bare v1 id `task`. The v1 host reports the native tool
 * bare, and six collectors compare the name literally
 * (`tool === 'Task' || tool === 'task'`), so a prefixed/dotted output would
 * keep them dead — every recognized form collapses to `task`.
 */

/** Plain-object shape guard (arrays/instances rejected); exported for the
 * event pump's progress-metadata validation (issue #3401 / PR #3402). */
export function isPlainObject(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * OpenCode 2.3 `sessionID` is the CHILD session to resume, not a Swarm
 * plan-task identifier like `1.1`. The older v2 wrapper dialect treated it
 * as v1 `task_id`, so retain that behavior ONLY outside verified 2.3.x hosts.
 *
 * In native async mode `sessionID` stays an opaque resume token for OpenCode;
 * v1 plan scope is resolved from the task envelope and declared plan instead.
 */
export function mapV2SubagentArgsToV1(
	input: unknown,
	nativeAsync = false,
): unknown {
	if (!isPlainObject(input)) return input;
	const mapped: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		if (key === 'agent') mapped.subagent_type = value;
		else if (key === 'sessionID' && !nativeAsync) mapped.task_id = value;
		else mapped[key] = value;
	}
	return mapped;
}

/**
 * Inverse bridge for the legacy host. Native OpenCode 2.3 never accepts
 * a plan `task_id` as `sessionID`. The ONLY exception is a host-created
 * worktree child with verified parent/call ownership, explicitly passed by
 * the bridge (not derived from model-controlled text).
 */
export function mapV1TaskArgsToV2(
	args: unknown,
	nativeAsync = false,
	verifiedWorktreeSessionID: string | null = null,
): unknown {
	if (!isPlainObject(args)) return args;
	const mapped: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args)) {
		if (key === 'subagent_type') mapped.agent = value;
		else if (key === 'task_id' && !nativeAsync) mapped.sessionID = value;
		else if (key === 'task_id' && nativeAsync) continue;
		else mapped[key] = value;
	}
	if (nativeAsync && verifiedWorktreeSessionID !== null) {
		if (
			!/^ses_[A-Za-z0-9_-]{1,252}$/.test(verifiedWorktreeSessionID) ||
			args.task_id !== verifiedWorktreeSessionID
		) {
			throw new Error(
				'SWARM_V2_WORKTREE_CHILD_IDENTITY_MISMATCH: the gate did not provide its verified lane child',
			);
		}
		// Resume the exact session for which the gate published a lane scope.
		// Override any unrelated native sessionID in the original tool input.
		mapped.sessionID = verifiedWorktreeSessionID;
	}
	return mapped;
}

/**
 * Anchored to the START of the (leading-whitespace-trimmed) content, so the
 * OUTERMOST element decides identity: a 2.4 wrapper whose body quotes an old
 * `<subagent sessionID="ses_X" …>` opener, or a `kind="shell"` result that
 * embeds one, can never be attributed to the quoted session. Tolerant of
 * arbitrary body and of additional trailing attributes (the completion pump
 * renders a three-attribute wrapper; session/subagent-completion.ts on host
 * 2.0.26) — mirroring `TASK_ENVELOPE_RE`'s discipline in
 * `src/background/task-envelope.ts`. `state` stays constrained so unrelated
 * `<subagent …>` text cannot masquerade as a wrapper. OpenCode 2.4+ renamed
 * the element to `<background-result kind="subagent" …>`; both renderer
 * generations are accepted, and the 2.4 form is gated on `kind="subagent"` so
 * a `kind="shell"` background result can never parse as a subagent wrapper.
 */
const V2_SUBAGENT_WRAPPER_RES = [
	{
		re: /^<subagent\s+sessionID="([^"]+)"\s+state="(running|completed|error|cancelled|canceled)"[^>]*>/,
		closer: '</subagent>',
		otherCloser: '</background-result>',
	},
	{
		re: /^<background-result\s+kind="subagent"\s+sessionID="([^"]+)"\s+state="(running|completed|error|cancelled|canceled)"[^>]*>/,
		closer: '</background-result>',
		otherCloser: '</subagent>',
	},
] as const;

/** Matches `MAX_TASK_ENVELOPE_TEXT_CHARS` in task-envelope.ts (same bound class). */
const MAX_V2_WRAPPER_INNER_CHARS = 20_000;

interface V2SubagentWrapper {
	sessionID: string;
	state: 'running' | 'completed' | 'error' | 'cancelled';
	inner: string;
}

/** Parse the v2 result-text wrapper; null when the text is not the wrapper. */
function parseV2SubagentWrapper(content: unknown): V2SubagentWrapper | null {
	if (typeof content !== 'string') return null;
	const text = content.trimStart();
	let match: RegExpMatchArray | null = null;
	let dialect: (typeof V2_SUBAGENT_WRAPPER_RES)[number] | undefined;
	for (const d of V2_SUBAGENT_WRAPPER_RES) {
		const m = text.match(d.re);
		if (m) {
			match = m;
			dialect = d;
			break;
		}
	}
	if (!match || !dialect) return null;
	const sessionID = match[1];
	// Charset guard: the sessionID is interpolated into the re-rendered v1
	// envelope attributes verbatim, so markup characters would corrupt the
	// envelope shape the v1 parser reads.
	if (sessionID.includes('<') || sessionID.includes('>')) return null;
	const rawState = match[2];
	// inner is everything after the (tolerant) opening tag; strip a trailing
	// closing tag so canonical wrappers re-render byte-equivalent envelopes
	// to v1, while truncated/drifted bodies still parse. Only the closer that
	// pairs with the opener's generation is stripped; a trailing closer of the
	// OTHER generation is a mixed pair and fails closed (same as events.ts).
	const rest = text.slice(match[0].length);
	if (rest.trimEnd().endsWith(dialect.otherCloser)) return null;
	const trimmedRest = rest.trimEnd();
	const inner = trimmedRest.endsWith(dialect.closer)
		? trimmedRest.slice(0, -dialect.closer.length).trimEnd()
		: rest;
	return {
		sessionID,
		state:
			rawState === 'canceled'
				? 'cancelled'
				: (rawState as V2SubagentWrapper['state']),
		inner,
	};
}

/**
 * OpenCode 2.3.0 subagent results are structured, not XML wrappers:
 *   result.output = { sessionID: "ses_...", status: "running", output: "..." }
 *   result.content = [{ type: "text", text: "The subagent is working..." }]
 * The outer execute.after status is `completed` because launching the child
 * succeeded; it says nothing about the child's state. The session ID/status
 * from the native subagent output, not model-generated prose, are authoritative.
 *
 * Strict validation is deliberate: an unexpected/malformed payload must not
 * keep a coder write lease alive. Prior text-wrapper support stays available.
 */
function parseV2StructuredSubagentResult(
	value: unknown,
): V2SubagentWrapper | null {
	if (!isPlainObject(value)) return null;
	const sessionID = value.sessionID;
	const status = value.status;
	const inner = value.output;
	if (
		typeof sessionID !== 'string' ||
		sessionID.length > 256 ||
		!/^ses_[A-Za-z0-9_-]+$/.test(sessionID) ||
		typeof inner !== 'string'
	)
		return null;
	if (
		status !== 'running' &&
		status !== 'completed' &&
		status !== 'error' &&
		status !== 'cancelled' &&
		status !== 'canceled'
	)
		return null;
	return {
		sessionID,
		state: status === 'canceled' ? 'cancelled' : status,
		inner,
	};
}

/**
 * Matches the tag sequences `parseTaskEnvelope` gives structural meaning
 * (result/error/summary open+close). Inside the re-rendered envelope these
 * must only exist where WE put them, or the non-greedy extraction truncates
 * and the task_error-over-result preference can be hijacked by crafted inner
 * text. Neutralized forms stay readable (display-only corruption of the tag
 * token; model content preserved verbatim otherwise).
 */
const V2_WRAPPER_STRUCTURAL_TAG_RE = /<\/?(?:task_result|task_error|summary)>/g;

/**
 * Re-render the v2 wrapper as the v1 task envelope so every tool.execute.after
 * consumer (`parseTaskEnvelope`, `extractDispatchIds`, receipts, residue)
 * keeps working unchanged. Non-wrapper text passes through as-is; never throws
 * (same discipline as `src/background/task-envelope.ts`).
 */
export function renderV1TaskEnvelopeFromV2(wrapper: V2SubagentWrapper): string {
	// Length-bounded at the render site: the raw inner is otherwise copied
	// ~3x (parse match, this template, the downstream envelope re-parse).
	let inner = wrapper.inner;
	if (inner.length > MAX_V2_WRAPPER_INNER_CHARS) {
		const omitted = inner.length - MAX_V2_WRAPPER_INNER_CHARS;
		inner = `${inner.slice(0, MAX_V2_WRAPPER_INNER_CHARS)}\n[... ${omitted} chars truncated by v2 task translation ...]`;
	}
	inner = inner.replace(V2_WRAPPER_STRUCTURAL_TAG_RE, (tag) =>
		tag.replace('<', '<\\'),
	);
	return `<task id="${wrapper.sessionID}" state="${wrapper.state}"><task_result>${inner}</task_result></task>`;
}

/** Is a Full-Auto run active (not idle) for this session? Fail-safe to false. */
function isFullAutoRunActive(directory: string, sessionID: string): boolean {
	try {
		const status = loadFullAutoRunState(directory, sessionID)?.status;
		return status !== undefined && status !== 'idle';
	} catch {
		return false;
	}
}

/** adapter for tool.execute.before */
async function onV2ToolBefore(
	event: V2ToolHookInput,
	hooks: V1HooksSubset,
	directory: string,
	dialect: V2SubagentDialect,
): Promise<void> {
	recordV2ToolTiming(event, 'tool_before_begin');
	let beforeSucceeded = false;
	const handler = hooks['tool.execute.before'];
	if (typeof handler !== 'function') {
		recordV2ToolTiming(event, 'tool_before_end');
		return;
	}
	seedV1SessionState(event.sessionID, event.agent, directory);
	const isSubagent = isV2SubagentToolId(event.tool);
	// The host's Code Mode wrapper (#3446): only this adapter sees the host's
	// real tool id, so it marks the call for the Full-Auto classifier and the
	// delegation gate's completion check. Nested `tools.<name>()` calls arrive
	// as their own events under their own names.
	// Those hooks only read the mark (a non-destructive check) inside this
	// before chain, so it is cleared in `finally` — a rejected or timed-out chain
	// must not leave it behind (the after hook may never fire for a rejected before).
	const wrapperMarked = isV2CodeModeWrapper(event);
	if (wrapperMarked) {
		recordCodeModeWrapperCall(event.sessionID, event.id);
	}
	try {
		// PR 3922: the dialect was resolved ONCE per plugin setup from the host
		// version and closed over at registration — no per-directory registry.
		const nativeAsyncSubagent = isSubagent && dialect === 'native-2.3';
		const argsForV1 = isSubagent
			? mapV2SubagentArgsToV1(event.input, nativeAsyncSubagent)
			: event.input;
		if (nativeAsyncSubagent && isPlainObject(argsForV1)) {
			// Internal v1 semantics only: the native v2 schema has no `background`
			// parameter. All of its subagents nevertheless run asynchronously.
			argsForV1.background = true;
		}
		const output = { args: argsForV1 };
		const budgetMs = resolveV2ToolBeforeBudgetMs(
			isFullAutoRunActive(directory, event.sessionID),
			directory,
		);
		await withTimeout(
			Promise.resolve(
				handler(
					{
						tool: isSubagent ? 'task' : event.tool,
						// Preserve the native tool identity across the Task alias. This
						// belongs to the hook envelope, never to the host's arguments.
						...(isSubagent ? { v2NativeSubagent: true } : {}),
						sessionID: event.sessionID,
						callID: event.id,
						agent: normalizeV2AgentRef(event.agent),
						messageID: event.messageID,
					},
					output,
				),
			),
			budgetMs,
			new Error(
				`[opencode-swarm] v2: tool.execute.before exceeded budget (${budgetMs} ms; set full_auto.oversight.hook_timeout_ms to change)`,
			),
		);
		if (isSubagent) {
			const verifiedLaneChild =
				nativeAsyncSubagent && isPlainObject(output.args)
					? verifiedWorktreeChildForV2Call({
							callID: event.id,
							parentSessionID: event.sessionID,
							agent: output.args.subagent_type,
						})
					: null;
			// Write back IN PLACE onto the retained original input object: the v2
			// host may hold its own reference to the event payload (the v1
			// invariant-10 class), so reassignment could be invisible to it.
			const mapped = mapV1TaskArgsToV2(
				output.args,
				nativeAsyncSubagent,
				verifiedLaneChild,
			);
			if (verifiedLaneChild && process.env.SWARM_SCOPE_REVOKE_TRACE === '1') {
				process.stderr.write(
					'[SWARM_SCOPE_REVOKE_TRACE] ' +
						JSON.stringify({
							at: new Date().toISOString(),
							origin: 'v2_before_worktree_resume',
							callID: event.id,
							verifiedWorktreeChild: true,
						}) +
						'\n',
				);
			}
			if (nativeAsyncSubagent && isPlainObject(mapped)) {
				delete mapped.background; // never send an invented host argument
			}
			if (isPlainObject(event.input) && isPlainObject(mapped)) {
				for (const key of Object.keys(event.input)) {
					delete (event.input as Record<string, unknown>)[key];
				}
				Object.assign(event.input as Record<string, unknown>, mapped);
			}
		} else {
			event.input = output.args;
		}
		beforeSucceeded = true;
	} finally {
		recordV2ToolTiming(
			event,
			beforeSucceeded ? 'tool_before_end' : 'tool_before_error',
		);
		if (wrapperMarked) clearCodeModeWrapperCall(event.sessionID, event.id);
	}
}

/** adapter for tool.execute.after */
async function onV2ToolAfter(
	event: V2ToolHookInput,
	hooks: V1HooksSubset,
	directory: string,
	dialect: V2SubagentDialect,
): Promise<void> {
	recordV2ToolTiming(event, 'tool_after_begin');
	// The Code Mode wrapper mark is only read by the before chain; drop it now
	// the call has completed, whether or not an after handler is registered.
	clearCodeModeWrapperCall(event.sessionID, event.id);
	const handler = hooks['tool.execute.after'];
	if (typeof handler !== 'function') {
		recordV2ToolTiming(event, 'tool_after_end');
		return;
	}
	seedV1SessionState(event.sessionID, event.agent, directory);
	const isSubagent = isV2SubagentToolId(event.tool);
	// Same per-setup closed-over dialect as the before adapter (PR 3922).
	const nativeAsyncSubagent = isSubagent && dialect === 'native-2.3';
	const v1AfterArgs = isSubagent
		? mapV2SubagentArgsToV1(event.input, nativeAsyncSubagent)
		: undefined;
	if (nativeAsyncSubagent && isPlainObject(v1AfterArgs))
		v1AfterArgs.background = true;
	const output = translateV2ResultToV1Output(
		event,
		isSubagent,
		nativeAsyncSubagent,
	);
	const expectedWorktreeChild =
		nativeAsyncSubagent && isPlainObject(event.input)
			? verifiedWorktreeChildForV2Call({
					callID: event.id,
					parentSessionID: event.sessionID,
					agent: event.input.agent,
				})
			: null;
	// If the native host ignored sessionID and spawned a fresh child, its
	// unscoped session MUST NOT be promoted to a successfully delegated coder.
	if (expectedWorktreeChild && output.state !== 'error') {
		const actualID = isPlainObject(event.result?.output)
			? event.result.output.sessionID
			: undefined;
		if (actualID !== expectedWorktreeChild) {
			output.state = 'error';
			output.title = 'error';
			output.output =
				'SWARM_V2_WORKTREE_CHILD_SESSION_MISMATCH: host did not resume the precreated scoped worktree child';
		}
	}
	// A host-validated *running* structured result also proves the child ID.
	// This recovers correlation if the ephemeral tool.progress event was lost;
	// neither text content nor an invalid result can register child identity.
	if (
		nativeAsyncSubagent &&
		output.state === 'running' &&
		isPlainObject(event.result?.output) &&
		event.result.output.status === 'running' &&
		typeof event.result.output.sessionID === 'string'
	) {
		if (
			rememberVerifiedNativeChild(
				event.result.output.sessionID,
				event.sessionID,
			)
		) {
			recordV2SessionTiming(
				event.result.output.sessionID,
				'native_child_verified',
			);
		}
		// r17 §8: open the delegation critical-path window at the `running`
		// report (the status-chatter hypothesis: parent turns inside this
		// window with no real tool work are wasted-turn candidates).
		noteDispatchRunning(event.sessionID, event.id);
	}
	if (isSubagent && process.env.SWARM_SCOPE_REVOKE_TRACE === '1') {
		// Opt-in metadata only: never log model-generated content or tool inputs.
		const structured = isPlainObject(event.result?.output)
			? event.result.output
			: null;
		process.stderr.write(
			'[SWARM_SCOPE_REVOKE_TRACE] ' +
				JSON.stringify({
					at: new Date().toISOString(),
					origin: 'v2_tool_after',
					callID: event.id,
					parentSessionID: event.sessionID,
					eventStatus: event.status ?? null,
					translatedState: output.state,
					contentKind: Array.isArray(event.result?.content)
						? 'array'
						: typeof event.result?.content,
					outputKind: typeof event.result?.output,
					structuredStatus:
						typeof structured?.status === 'string'
							? [
									'running',
									'completed',
									'error',
									'cancelled',
									'canceled',
								].includes(structured.status)
								? structured.status
								: 'unexpected'
							: null,
					structuredSessionPresent: typeof structured?.sessionID === 'string',
					worktreeChildExpected: expectedWorktreeChild !== null,
					worktreeChildMatched: expectedWorktreeChild
						? structured?.sessionID === expectedWorktreeChild
						: null,
				}) +
				'\n',
		);
	}
	const hostMessage =
		event.status === 'error' ? event.error?.message : undefined;
	if (isSubagent && !nativeAsyncSubagent && typeof hostMessage === 'string') {
		markForegroundTransientError(output, hostMessage);
	}
	await withTimeout(
		Promise.resolve(
			handler(
				{
					tool: isSubagent ? 'task' : event.tool,
					sessionID: event.sessionID,
					callID: event.id,
					agent: normalizeV2AgentRef(event.agent),
					messageID: event.messageID,
					// The v1 after chain reads `input.args` as the authoritative
					// arg source (delegation-gate.ts); the adapter previously
					// omitted it entirely on v2 (fidelity gap closed by #3169).
					...(isSubagent ? { args: v1AfterArgs } : {}),
				},
				output,
			),
		),
		V2_HOOK_TIMEOUT_MS,
		new Error('[opencode-swarm] v2: tool.execute.after exceeded budget'),
	)
		.catch((err: unknown) => {
			log('v2 tool.execute.after failed (non-fatal)', {
				tool: event.tool,
				error: err instanceof Error ? err.message : String(err),
			});
		})
		.finally(() =>
			recordV2ToolTiming(event, 'tool_after_end', {
				translatedState: output.state,
			}),
		);
}

export function translateV2ResultToV1Output(
	event: V2ToolHookInput,
	isSubagent: boolean,
	nativeAsync = false,
): {
	title: string;
	state: 'running' | 'error' | 'completed' | 'cancelled';
	output: string;
	metadata: Record<string, unknown>;
} {
	if (event.status === 'error') {
		const message =
			event.error && typeof event.error.message === 'string'
				? event.error.message
				: 'tool error';
		// Terminal precedence on BOTH channels (#3169 review round 3): an
		// error result keeps the error-message text — no envelope re-render,
		// so a stale running wrapper inside an error result can never be
		// re-rendered into a correlatable running envelope for the
		// text-parsing consumers (task-envelope.ts extractDispatchIds).
		return { title: 'error', state: 'error', output: message, metadata: {} };
	}
	const result = event.result;
	const content =
		typeof result?.content === 'string'
			? result.content
			: Array.isArray(result?.content)
				? (result?.content as Array<{ type: string; text?: string }>)
						.filter((p) => p.type === 'text' && typeof p.text === 'string')
						.map((p) => p.text)
						.join('\n')
				: '';
	// OpenCode v2 exposes both `content` and `output` on Tool.Result.
	// Some hosts carry the authoritative subagent wrapper in `output` only.
	// Ignoring it misclassifies a running child as completed and causes the
	// v1 delegation gate to revoke the child's one-hour scope immediately.
	const outputFallback =
		isSubagent && typeof result?.output === 'string' ? result.output : '';
	if (isSubagent) {
		// OpenCode 2.3.0 returns structured output with a running child,
		// while the tool call itself has event.status === 'completed'. Prefer
		// this host-produced state over legacy text wrappers (which may contain
		// child-produced text); neither plain prose nor execute.after completion
		// may be used to conclude that a child has finished.
		// If the host supplied a structured result, it is authoritative.
		// Do not fall back to a spoofable textual running wrapper when the
		// structured object itself fails validation (fail closed).
		const wrapper = isPlainObject(result?.output)
			? parseV2StructuredSubagentResult(result.output)
			: nativeAsync
				? // In the verified OpenCode 2.3 dialect only the structured host
					// result is proof of child identity/state. Legacy markup can be
					// model-authored, so it cannot grant a running scope lease.
					null
				: (parseV2SubagentWrapper(content) ??
					parseV2SubagentWrapper(outputFallback));
		if (wrapper) {
			// 'cancelled' keeps its own structured state (v1 parity): the
			// spawn-failure circuit counts only state === 'error'
			// (index.ts), and delegation-gate's terminal-failure predicate
			// already treats 'cancelled' as the distinct neutral terminal.
			const structuredState: 'running' | 'completed' | 'error' | 'cancelled' =
				wrapper.state === 'running'
					? 'running'
					: wrapper.state === 'completed'
						? 'completed'
						: wrapper.state === 'error'
							? 'error'
							: 'cancelled';
			return {
				title: '',
				state: structuredState,
				output: renderV1TaskEnvelopeFromV2(wrapper),
				metadata: (result?.metadata as Record<string, unknown>) ?? {},
			};
		}
		if (isPlainObject(result?.output)) {
			// The host asserted a structured result, but not one we can verify.
			// Never invent a terminal SUCCESS or allow stale XML fallback:
			// that could mark an unexecuted coder/reviewer as completed.
			return {
				title: 'invalid subagent protocol',
				state: 'error',
				output:
					'SWARM_V2_SUBAGENT_PROTOCOL_INVALID: invalid structured subagent result; no completion evidence accepted',
				metadata: {},
			};
		}
		if (nativeAsync) {
			// OpenCode 2.3.x contract: the host, not model-produced text,
			// supplies the child identity and running state as a structured
			// result. A missing structure is a protocol failure, not evidence
			// that the Coder (or Critic) finished successfully.
			return {
				title: 'missing native subagent result',
				state: 'error',
				output:
					'SWARM_V2_SUBAGENT_PROTOCOL_INVALID: native OpenCode 2.3 subagent returned no verifiable structured result',
				metadata: {},
			};
		}
		// Only the subagent wrapper generations count; a `kind="shell"`
		// background-result is a different (non-wrapper) result, not drift.
		const looksLikeWrapper = (value: string): boolean =>
			value.includes('<subagent') ||
			/<background-result\s+kind="subagent"/.test(value);
		if (looksLikeWrapper(content) || looksLikeWrapper(outputFallback)) {
			// The text looks like the wrapper but did not parse (attribute
			// drift). Bounded debug note — never chat-visible noise — instead
			// of a silent completed classification.
			log('v2 subagent wrapper not recognized; passing result text through', {
				chars: Math.max(content.length, outputFallback.length),
			});
		}
	}
	return {
		title: '',
		state: 'completed',
		output: content || outputFallback,
		metadata: (result?.metadata as Record<string, unknown>) ?? {},
	};
}

/** adapter for session compaction */
async function onV2Compaction(
	event: V2SessionCompactionEvent,
	hooks: V1HooksSubset,
	directory: string,
): Promise<void> {
	const handler = hooks['experimental.session.compacting'];
	if (typeof handler !== 'function') return;
	recordV2SessionTiming(event.sessionID, 'compaction_begin');
	seedV1SessionState(event.sessionID, event.agent, directory);
	const model = event.model as { id?: string; providerID?: string } | undefined;
	const output: Record<string, unknown> = {};
	await withTimeout(
		Promise.resolve(
			handler(
				{
					sessionID: event.sessionID,
					providerID:
						typeof model?.providerID === 'string'
							? model.providerID
							: 'unknown',
					modelID: typeof model?.id === 'string' ? model.id : 'unknown',
				},
				output,
			),
		),
		V2_HOOK_TIMEOUT_MS,
		new Error('[opencode-swarm] v2: compaction hook exceeded budget'),
	)
		.catch((err: unknown) => {
			log('v2 compaction hook failed (non-fatal)', {
				error: err instanceof Error ? err.message : String(err),
			});
		})
		.finally(() => recordV2SessionTiming(event.sessionID, 'compaction_end'));
	// The v1 customizer's directive fields have no v2 mapping yet (inventory row).
}

/** adapter for session prompt (v1 chat.message chain) */
async function onV2Prompt(
	event: V2SessionPromptEvent,
	hooks: V1HooksSubset,
): Promise<void> {
	const handler = hooks['chat.message'];
	if (typeof handler !== 'function') return;
	recordV2SessionTiming(event.sessionID, 'prompt_begin');
	const text = event.prompt?.text ?? '';
	const message = {
		id: event.messageID,
		role: 'user',
		sessionID: event.sessionID,
	};
	const parts = [{ type: 'text', text }];
	// #3320 review round (PRR-006/010/016): the v1 chat.message chain's
	// agent-less branch already restores the session's PRIMARY owner (the
	// delegation tracker reads the record directly), so the prompt event must
	// NOT synthesize an `agent` field — doing so routed v2 prompts through the
	// tracker's NAMED branch, which flipped `delegationActive` to true for
	// native build/plan sessions and armed the PRM detector, the trajectory
	// logger, and the chat-visible non-architect advisory on surfaces this PR
	// exists to leave alone. An agent-less prompt keeps the named-branch side
	// effects off while the owner restore preserves the native identity.
	const input = {
		sessionID: event.sessionID,
		message: { ...message },
		parts: [...parts],
	};
	const output = { message: { ...message }, parts: [...parts] };
	await withTimeout(
		Promise.resolve(handler(input, output)),
		V2_HOOK_TIMEOUT_MS,
		new Error('[opencode-swarm] v2: prompt hook exceeded budget'),
	)
		.catch((err: unknown) => {
			log('v2 prompt (chat.message) hook failed (non-fatal)', {
				error: err instanceof Error ? err.message : String(err),
			});
		})
		.finally(() => recordV2SessionTiming(event.sessionID, 'prompt_end'));
	// The v1 chain mutates output.message/output.parts in place; the v2
	// SessionPrompt's own fields stay authoritative (model override is
	// v1-only until an equivalent v2 surface is confirmed — inventory row).
	if (typeof event.prompt === 'object' && event.prompt !== null) {
		const rewritten = (
			output.parts as Array<{ type: string; text?: string }>
		).find((p) => p.type === 'text' && typeof p.text === 'string');
		if (
			rewritten &&
			typeof rewritten.text === 'string' &&
			rewritten.text !== text
		) {
			event.prompt.text = rewritten.text;
		}
	}
}

/**
 * Surface one v2 host-registration failure (#3352): a deferred warning naming
 * the hook/domain and the error (the operator-reachable channel; log() is
 * OPENCODE_SWARM_DEBUG-gated) plus the debug log. Never throws.
 */
function warnV2HookRegistrationFailure(label: string, err: unknown): void {
	const message = err instanceof Error ? err.message : String(err);
	log(`v2 ${label} registration failed (non-fatal)`, { error: message });
	addDeferredWarning(
		`[opencode-swarm] v2: ${label} registration failed (${message}); the hook was not installed on this host.`,
	);
}

/**
 * Register the tool hooks (execute.before/after).
 *
 * PR 3922: `dialect` is this SETUP's resolved subagent dialect
 * (`resolveV2SubagentDialect(ctx.app?.version)` in setup.ts), closed over by
 * both adapter callbacks so a mid-flight registry mutation can never flip the
 * mode. Optional for direct callers (tests); omission is the explicit legacy
 * selection (foreground semantics).
 *
 * #3352: BOTH registrations of the pair are attempted independently — a
 * rejection of the first never skips its sibling. Each failure records a
 * deferred warning naming the hook + error; the function resolves when at
 * least one registration landed and rejects only if both failed (setup's
 * runRegistration wrapper isolates that rejection with its own warning).
 */
export async function registerV2ToolHooks(
	ctx: V2PluginContext,
	hooks: V1HooksSubset,
	directory: string,
	registrations: V2Registration[],
	dialect: V2SubagentDialect = 'legacy',
): Promise<void> {
	const before = await withTimeout(
		ctx.tool.hook('execute.before', async (event: unknown) => {
			return onV2ToolBefore(
				event as V2ToolHookInput,
				hooks,
				directory,
				dialect,
			);
		}),
		V2_HOOK_TIMEOUT_MS,
		new Error(
			'[opencode-swarm] v2: execute.before registration exceeded budget',
		),
	).catch((err: unknown) => {
		warnV2HookRegistrationFailure('execute.before', err);
		return undefined;
	});
	if (before !== undefined) registrations.push(before);
	const after = await withTimeout(
		ctx.tool.hook('execute.after', async (event: unknown) => {
			return onV2ToolAfter(event as V2ToolHookInput, hooks, directory, dialect);
		}),
		V2_HOOK_TIMEOUT_MS,
		new Error(
			'[opencode-swarm] v2: execute.after registration exceeded budget',
		),
	).catch((err: unknown) => {
		warnV2HookRegistrationFailure('execute.after', err);
		return undefined;
	});
	if (after !== undefined) registrations.push(after);
	if (before === undefined && after === undefined) {
		throw new Error(
			'[opencode-swarm] v2: execute.before and execute.after registrations both failed',
		);
	}
}

/**
 * Register the compaction + prompt session hooks.
 *
 * #3352: same pair-independence contract as registerV2ToolHooks — a
 * rejecting 'compaction' registration still attempts 'prompt', each failure
 * warns, and only a double failure rejects.
 */
export async function registerV2SessionHooks(
	ctx: V2PluginContext,
	hooks: V1HooksSubset,
	directory: string,
	registrations: V2Registration[],
): Promise<void> {
	const compaction = await withTimeout(
		ctx.session.hook('compaction', (async (event: unknown) => {
			return onV2Compaction(
				event as V2SessionCompactionEvent,
				hooks,
				directory,
			);
		}) as never),
		V2_HOOK_TIMEOUT_MS,
		new Error('[opencode-swarm] v2: compaction registration exceeded budget'),
	).catch((err: unknown) => {
		warnV2HookRegistrationFailure('compaction', err);
		return undefined;
	});
	if (compaction !== undefined) registrations.push(compaction);
	const prompt = await withTimeout(
		ctx.session.hook('prompt', (async (event: unknown) => {
			return onV2Prompt(event as V2SessionPromptEvent, hooks);
		}) as never),
		V2_HOOK_TIMEOUT_MS,
		new Error('[opencode-swarm] v2: prompt registration exceeded budget'),
	).catch((err: unknown) => {
		warnV2HookRegistrationFailure('prompt', err);
		return undefined;
	});
	if (prompt !== undefined) registrations.push(prompt);
	if (compaction === undefined && prompt === undefined) {
		throw new Error(
			'[opencode-swarm] v2: compaction and prompt registrations both failed',
		);
	}
}

/**
 * Register the shell-executor observer hook (#3346).
 *
 * The v2 host reports the shell a `shell`-tool command will actually execute
 * through `ctx.shell` "create.before" (payload carries the resolved `shell`
 * path). Recording it in the observed-host-shell store lets the write gate
 * and `/swarm guardrail explain` key cmd/powershell grammar inheritance on
 * the real executor instead of the platform — closing the Git-Bash-on-Windows
 * false-positive class from #3323/#3346.
 *
 * Contract (mirrors registerV2SessionHooks' bounded registration, with a
 * softer failure mode): a host without the shell domain (pre-2.0.29-era
 * hosts; the vendored member is optional) is a SKIP, not a failure — the
 * gate falls back to the platform-keyed interim, never wider than today. A
 * present-but-REJECTING registration warns through the shared
 * warnV2HookRegistrationFailure path and is likewise non-fatal; a successful
 * registration lands in the disposal sink. Authoritative hook observations
 * only — this module performs no environment probing (plan-critic r2).
 */
export async function registerV2ShellHooks(
	ctx: V2PluginContext,
	registrations: V2Registration[],
): Promise<void> {
	const shellDomain = ctx.shell;
	if (!shellDomain || typeof shellDomain.hook !== 'function') {
		return;
	}
	const registration = await withTimeout(
		Promise.resolve(
			shellDomain.hook('create.before', (invocation) => {
				const shell =
					invocation && typeof invocation.shell === 'string'
						? invocation.shell
						: '';
				recordObservedHostShell(shell);
			}) as Promise<unknown>,
		),
		V2_HOOK_TIMEOUT_MS,
		new Error(
			'[opencode-swarm] v2: shell.create.before registration exceeded budget',
		),
	).catch((err: unknown) => {
		warnV2HookRegistrationFailure('shell.create.before', err);
		return undefined;
	});
	if (registration !== undefined && registration !== null) {
		registrations.push(registration as V2Registration);
	}
}
