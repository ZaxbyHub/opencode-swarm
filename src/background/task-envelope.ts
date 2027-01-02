/**
 * Background subagent task-envelope parsing (issue #1151, PR 2 Stage A).
 *
 * OpenCode background subagents (v1.16.2) render task dispatch/completion as a stable
 * XML-ish envelope via the upstream `renderOutput`:
 *
 *   <task id="<subagentSessionID>" state="running|completed|error|cancelled">
 *   <summary>...</summary>
 *   <task_result>...</task_result>   (or <task_error> for terminal failure)
 *   </task>
 *
 * - The dispatch tool result carries `state="running"` and the subagent session id.
 * - The deferred completion arrives as a synthetic parent message part whose text is the
 *   same envelope with `state="completed"`, `state="error"`, or `state="cancelled"`.
 *
 * These parsers are intentionally pure and defensive — they never throw — so they can be
 * used both at dispatch (tool.execute.after output) and at completion observation time.
 */

export type TaskEnvelopeState = 'running' | 'completed' | 'error' | 'cancelled';

export interface TaskEnvelope {
	/** The subagent session id from `<task id="...">` — the cross-event correlation key. */
	sessionId: string;
	state: TaskEnvelopeState;
	summary?: string;
	resultText?: string;
	errorText?: string;
	/**
	 * True only when `errorText` came from the host-authored `<task_error>` tag.
	 * When the text fell back to `<task_result>` (model/subagent-authored
	 * content) this is absent: it must never be trusted as an infra signal.
	 */
	errorTextHostAuthored?: boolean;
	resultChars?: number;
	/**
	 * True when the text was cut to the size limit, or when its end is not
	 * certain (see {@link extractResult}). Do not read it as a whole answer.
	 */
	resultTruncated?: boolean;
}

// Anchored to the opening tag only; tolerant of arbitrary body/whitespace after it.
// `id` is captured non-greedily and must be non-empty; `state` is constrained to the
// known set so unrelated `<task ...>` text cannot masquerade as an envelope.
const TASK_ENVELOPE_RE =
	/<task\s+id="([^"]+)"\s+state="(running|completed|error|cancelled|canceled)"\s*>/;
const MAX_TASK_ENVELOPE_TEXT_CHARS = 20_000;

/**
 * Parse a task envelope from arbitrary text. Returns null when the text does not contain
 * a well-formed opening `<task id="..." state="...">` tag. Never throws.
 */
export function parseTaskEnvelope(text: unknown): TaskEnvelope | null {
	if (typeof text !== 'string' || text.length === 0) return null;
	const match = text.match(TASK_ENVELOPE_RE);
	if (!match) return null;
	const sessionId = match[1];
	const rawState = match[2];
	const state = (
		rawState === 'canceled' ? 'cancelled' : rawState
	) as TaskEnvelopeState;
	if (!sessionId) return null;
	const failed = state === 'error' || state === 'cancelled';
	// The host writes the summary directly after the head, then one result.
	let rest = text.slice((match.index ?? 0) + match[0].length);
	const header = /^\s*<summary>([\s\S]*?)<\/summary>/.exec(rest);
	const summary = header?.[1];
	if (header) rest = rest.slice(header[0].length);
	const result = extractResult(
		rest,
		failed ? /<(task_error|task_result)>/ : /<(task_result)>/,
	);
	const bounded = boundEnvelopeText(result?.text, result?.endUnclear);
	return {
		sessionId,
		state,
		...(summary !== undefined ? { summary } : {}),
		...(failed
			? {
					...(bounded
						? {
								errorText: bounded.text,
								...(result?.tag === 'task_error'
									? { errorTextHostAuthored: true }
									: {}),
								resultChars: bounded.chars,
								resultTruncated: bounded.truncated,
							}
						: {}),
				}
			: {}),
		...(!failed && bounded
			? {
					resultText: bounded.text,
					resultChars: bounded.chars,
					resultTruncated: bounded.truncated,
				}
			: {}),
	};
}

/**
 * OpenCode 1 does not escape the answer, so the answer can quote these tags
 * (#4391). The host writes the first opening tag and the last closing tag. The
 * end is unclear when a closing tag is missing, when text follows the first
 * closing tag that has `</task>` after it, or when the answer quotes an envelope
 * with a result: then the closing tags can be those of the quoted one.
 */
function extractResult(
	text: string,
	opening: RegExp,
): { tag: string; text: string; endUnclear: boolean } | undefined {
	const open = opening.exec(text);
	if (!open) return undefined;
	const body = text.slice(open.index + open[0].length);
	const end = body.lastIndexOf(`</${open[1]}>`);
	if (end < 0) return { tag: open[1], text: body, endUnclear: true };
	const answer = body.slice(0, end);
	const closed = /<\/task_(?:result|error)>\s*<\/task>/.exec(body);
	const quoted = TASK_ENVELOPE_RE.exec(answer);
	return {
		tag: open[1],
		text: answer,
		endUnclear:
			!closed ||
			body.slice(closed.index + closed[0].length).trim() !== '' ||
			(quoted !== null &&
				/<task_(?:result|error)>/.test(answer.slice(quoted.index))),
	};
}

function boundEnvelopeText(
	text: string | undefined,
	endUnclear = false,
): { text: string; chars: number; truncated: boolean } | undefined {
	if (text === undefined) return undefined;
	if (text.length <= MAX_TASK_ENVELOPE_TEXT_CHARS) {
		return { text, chars: text.length, truncated: endUnclear };
	}
	const omitted = text.length - MAX_TASK_ENVELOPE_TEXT_CHARS;
	const suffix = `\n[... ${omitted} chars truncated by task-envelope ...]`;
	const maxContent = Math.max(0, MAX_TASK_ENVELOPE_TEXT_CHARS - suffix.length);
	return {
		text: `${text.slice(0, maxContent)}${suffix}`,
		chars: text.length,
		truncated: true,
	};
}

/**
 * Extract the subagent session id and (optional) jobId from a background `Task` dispatch
 * result (the `tool.execute.after` output object `{ title, output, metadata }`).
 *
 * - `subagentSessionId` is parsed from the rendered `output` envelope `<task id="...">`.
 * - `jobId` is read defensively from `metadata.jobId` (the installed plugin SDK types this
 *   field as `any`; upstream sets `{ background: true, jobId }`). Absent → null.
 *
 * Both are best-effort; either may be null.
 */
export function extractDispatchIds(output: unknown): {
	subagentSessionId: string | null;
	jobId: string | null;
} {
	let subagentSessionId: string | null = null;
	let jobId: string | null = null;

	if (typeof output === 'object' && output !== null) {
		const o = output as Record<string, unknown>;

		// jobId from structured metadata (trusted, not free text).
		const metadata = o.metadata;
		if (typeof metadata === 'object' && metadata !== null) {
			const rawJobId = (metadata as Record<string, unknown>).jobId;
			if (typeof rawJobId === 'string' && rawJobId.length > 0) {
				jobId = rawJobId;
			}
		}

		// subagent session id from the rendered dispatch envelope.
		const rendered = o.output;
		const envelope = parseTaskEnvelope(
			typeof rendered === 'string' ? rendered : undefined,
		);
		if (envelope && envelope.state === 'running') {
			subagentSessionId = envelope.sessionId;
		}
	} else if (typeof output === 'string') {
		// Some runtimes may surface the rendered string directly.
		const envelope = parseTaskEnvelope(output);
		if (envelope && envelope.state === 'running') {
			subagentSessionId = envelope.sessionId;
		}
	}

	// Fall back to jobId as the correlation id when the envelope is unavailable but the
	// structured jobId is present (upstream treats them as equivalent identifiers).
	if (!subagentSessionId && jobId) {
		subagentSessionId = jobId;
	}

	return { subagentSessionId, jobId };
}
