/**
 * Shared plan-critic approval recording (issues #2012, #2002 async parity).
 *
 * ONE approval implementation serves BOTH Task transports:
 *
 *  - the synchronous `tool.execute.after` path in the delegation gate (the
 *    critic child returned inline), and
 *  - the native async completion path (OpenCode 2.3 background subagents),
 *    where the trusted terminal result is delivered later through the
 *    background completion observer.
 *
 * Both callers must establish, BEFORE calling
 * {@link recordVerifiedPlanCriticApproval}, that the verdict text comes from a
 * host-verified critic child whose durable dispatch identity (parent session,
 * call id, role) is known. This module never trusts ambient session state —
 * every identity field is passed explicitly and embedded in the approval
 * audit metadata.
 *
 * Safety contract (fail-closed):
 *  - Only an `APPROVED` verdict ({@link extractPlanCriticVerdict}) records a
 *    snapshot. `NEEDS_REVISION`, `REJECTED`, missing, or unparseable verdicts
 *    never approve anything.
 *  - r14 audit repair (P1-6.3): a MISSING pre-execution binding
 *    (`dispatchPlanStructureHash` absent) records NOTHING — an unproven
 *    automatic approval is refused; the audited manual escape hatch
 *    (approve_plan_critic) remains the only alternative.
 *  - When the caller supplies `dispatchPlanStructureHash` (the async
 *    transport, captured at dispatch time and persisted on the delegation
 *    record), the CURRENT plan's structural hash must still equal it. A plan
 *    edited after the critic was dispatched cannot be approved by the old
 *    verdict — the caller is told to re-run the critic instead.
 *  - r14 audit repair (P1-6.2): the plan IDENTITY (`dispatchPlanId`) and the
 *    dispatch prompt payload digest (`dispatchPromptDigest` vs
 *    `observedPromptDigest`) are verified when the dispatch binding carries
 *    them; a mismatch or an unobservable payload is a final refusal.
 *  - Replay safety: before writing, the ledger is scanned for an existing
 *    `plan_critic_gate` approval snapshot bound to the same `call_id`. A
 *    replay of the same terminal (crash recovery, duplicate completion event)
 *    is a no-op, so a terminal can never approve twice.
 *  - The snapshot itself is written through the single existing choke point
 *    `takeSnapshotEvent` (`source: 'critic_approved'`, structural-hash
 *    payload) — the exact shape `assertPlanCriticApprovedForExecution` and
 *    `loadLastPlanCriticApprovedSnapshot` already verify. No competing
 *    approval implementation exists.
 *
 * HONEST guarantee statement (r14 P1-6.2 — no guarantee is claimed beyond
 * what the code proves): the binding chain proves (a) WHICH plan content the
 * critic was dispatched against (structure hash + plan id, re-verified at
 * approval and again inside the ledger write fence), and (b) — when the
 * dispatch stored a prompt digest — that the prompt payload bound at
 * dispatch matches the observed approval-time payload. It does NOT and
 * cannot prove that the child model read that prompt and no other copy of
 * the plan: the child's internal attention is unprovable by construction.
 * A legacy binding without a prompt digest proceeds on the structure-hash
 * fence alone.
 */

import type { Plan } from '../config/plan-schema';
import { log, warn } from '../utils/logger';
import {
	computePlanStructureHash,
	readLedgerEventsWithIntegrity,
	takeSnapshotEvent,
} from './ledger';
import { loadPlanJsonOnly } from './manager';
import { derivePlanId } from './utils';

/**
 * Substrings that, in a dispatch to `subagent_type: 'critic'`, mark it as a
 * plan critic-gate review. Kept lowercase (text is lowercased before
 * matching).
 */
export const PLAN_CRITIC_TASK_SIGNALS = [
	'critic-gate', // "MODE: CRITIC-GATE", "critic-gate protocol/review"
	'plan critic',
	'review plan',
	'review the plan',
	'plan.md', // critic-gate/SKILL.md: "Send the full plan.md content"
	'approve the plan',
	'plan approval',
	// Issue #2012: realistic architect phrasings that the original 7 signals
	// silently missed, wedging the ratchet-tighter critic_pre_plan gate with
	// no recovery. These are safe to add: the caller already narrows to
	// `subagent_type === 'critic'` (a target the trusted architect controls),
	// so a false positive is low-risk, while a false negative silently blocks
	// ALL EXECUTE-phase coder work with no auto-recovery.
	'pre-implementation review',
	'evaluate this plan',
	'evaluate the plan',
	'assess this plan',
	'assess the plan',
	'plan soundness',
	'before implementation',
	'review the plan below',
] as const;

export function taskLooksLikePlanCritic(
	args: Record<string, unknown>,
): boolean {
	const text = [
		args.prompt,
		args.task,
		args.description,
		args.message,
		args.input,
	]
		.filter((value): value is string => typeof value === 'string')
		.join('\n')
		.toLowerCase();
	if (!text) return false;
	// Broad-recall-biased on purpose: the caller already narrows to
	// `subagent_type === 'critic'` (a target the trusted architect controls), so
	// a false positive is low-risk, while a false negative silently blocks ALL
	// EXECUTE-phase coder work with no auto-recovery. Any single signal below —
	// drawn from the phrasings the critic-gate/plan skills tell the architect to
	// send — is therefore sufficient; no AND-pairing.
	return PLAN_CRITIC_TASK_SIGNALS.some((signal) => text.includes(signal));
}

/**
 * Signals that carry EXPLICIT plan-gate intent. The critic-gate protocol
 * (`.opencode/skills/critic-gate/SKILL.md`) instructs the architect to mark
 * the dispatch with `MODE: CRITIC-GATE`; the substring `critic-gate` covers
 * every documented variant of that marker. This is deliberately much
 * narrower than {@link PLAN_CRITIC_TASK_SIGNALS}: an ordinary critic review
 * that merely mentions `plan.md` or "review the plan" is NOT a plan-gate
 * review and must never auto-approve the `critic_pre_plan` gate (audit
 * P2-1 — a false positive releases the coder gate on an unverified review).
 */
export const PLAN_CRITIC_GATE_INTENT_SIGNALS = ['critic-gate'] as const;

/**
 * Whether a critic dispatch carries EXPLICIT plan-gate intent. Only a
 * dispatch classified here may create the durable plan-critic dispatch
 * binding (`BackgroundPlanCriticDispatch` in
 * `src/background/pending-delegations.ts`) whose existence is the
 * precondition for ANY automatic approval recording. The broad
 * {@link taskLooksLikePlanCritic} heuristic remains for non-security
 * classification only — it is never sufficient for an auto-approval.
 */
export function taskIsExplicitPlanCriticGate(
	args: Record<string, unknown>,
): boolean {
	const text = [
		args.prompt,
		args.task,
		args.description,
		args.message,
		args.input,
	]
		.filter((value): value is string => typeof value === 'string')
		.join('\n')
		.toLowerCase();
	if (!text) return false;
	return PLAN_CRITIC_GATE_INTENT_SIGNALS.some((signal) =>
		text.includes(signal),
	);
}

function outputText(output: unknown): string {
	if (typeof output === 'string') return output;
	if (typeof output === 'number' || typeof output === 'boolean') {
		return String(output);
	}
	if (Array.isArray(output)) {
		return output.map(outputText).filter(Boolean).join('\n');
	}
	if (output && typeof output === 'object') {
		const record = output as Record<string, unknown>;
		const preferred = ['output', 'text', 'content', 'message', 'result'];
		const parts: string[] = [];
		for (const key of preferred) {
			if (key in record) parts.push(outputText(record[key]));
		}
		if (parts.length > 0) return parts.filter(Boolean).join('\n');
		try {
			return JSON.stringify(output);
		} catch {
			return '';
		}
	}
	return '';
}

/**
 * A fully valid, unambiguous `VERDICT:` line. The label, the colon, and
 * EXACTLY ONE verdict token that ends the line — no alternatives list (`|`,
 * `/`, `,`), no trailing prose, no partial prefix. The label (with or without
 * its colon), the token, or both can be markdown-bold, in closed pairs of `**`
 * (issue #4390). Case-insensitive; CRLF is normalized before matching.
 */
const VERDICT_LINE =
	/^[ \t]*(?:VERDICT[ \t]*:|\*\*VERDICT[ \t]*:\*\*|\*\*VERDICT\*\*[ \t]*:)[ \t]*(?<bold>\*\*|)(?<token>APPROVED|NEEDS_REVISION|REJECTED)\k<bold>[ \t]*$/i;

/** The same line with one pair of bold marks around all of it. */
const BOLD_VERDICT_LINE =
	/^[ \t]*\*\*VERDICT[ \t]*:[ \t]*(?<token>APPROVED|NEEDS_REVISION|REJECTED)\*\*[ \t]*$/i;

/** A `## Verdict`-style heading (the verdict section specifically). */
const VERDICT_HEADING = /^#{1,6}[ \t]*Verdict[ \t]*$/i;

/** A bare verdict token as the ONLY content of a line. */
const BARE_VERDICT_LINE = /^[ \t]*(APPROVED|NEEDS_REVISION|REJECTED)[ \t]*$/i;

// Issue #4390: the patterns below only find verdicts that CONTRADICT an
// approval. They run on `plainVerdictText` and can never prove a verdict.

/** A verdict label at the start of a line, also "Final verdict:". */
const VERDICT_LABEL = /^(?:(?:FINAL|OVERALL)\s+)?VERDICT\s*:/i;

/** A line that is only a verdict heading, also "Final Verdict". */
const VERDICT_TITLE = /^(?:(?:FINAL|OVERALL)\s+)?VERDICT$/i;

/** The verdicts that contradict APPROVED, from the critic prompts. */
const OTHER_VERDICT =
	'NEEDS[_ ]REVISION|REJECTED|UNNECESSARY|REPHRASE|RESOLVE|BLOCKED';
const KNOWN_VERDICT = new RegExp(`^(?:APPROVED|${OTHER_VERDICT})$`, 'i');
const OTHER_VERDICT_LINE = new RegExp(`^(${OTHER_VERDICT})[.!]?$`, 'i');

/**
 * A line that starts with another verdict ("REJECTED - gaps"). Upper case
 * only, except for the two plan verdicts: "Resolve the naming first" is prose.
 */
const OTHER_VERDICT_START = new RegExp(
	`^(${OTHER_VERDICT}|[Rr]ejected|[Nn]eeds[_ ][Rr]evision)\\b`,
);

// The task envelope around a foreground answer. The OpenCode 2 adapter
// (src/host/v2/hooks.ts) writes it without line breaks and marks an answer
// that it cut; a test runs its real renderer against these patterns.
const ENVELOPE_OPEN =
	/^\s*<task\s+id="[^"<>]*"\s+state="([a-z]+)"\s*>(\s*<task_result>)?/;
const ENVELOPE_END = /<\/task_result>\s*<\/task>/;
const ENVELOPE_CLOSE = /<\/task_result>\s*<\/task>\s*$/;
const ENVELOPE_CUT =
	/\n\[\.\.\. \d+ chars truncated by v2 task translation \.\.\.\]$/;

/**
 * The critic's answer without its task envelope, so that the first and the
 * last line are read like every other line (issue #4390). Null when the task
 * did not complete or the answer was cut (by the adapter, or by a host whose
 * output limit removed a closing tag): neither can prove a verdict. A cut
 * answer that quotes both closing tags together is not detected. Text around
 * an envelope, or more result tags in it, leave the text as it is: an answer
 * can quote envelopes, and the adapter escapes quoted tags.
 */
function unwrapTaskEnvelope(text: string): string | null {
	const open = ENVELOPE_OPEN.exec(text);
	if (!open) return text;
	if (open[1] !== 'completed') return null;
	if (open[2] && !ENVELOPE_END.test(text)) return null;
	const close = ENVELOPE_CLOSE.exec(text);
	if (!open[2] || !close) return text;
	const answer = text.slice(open[0].length, close.index);
	if (/<\/?task_result>/.test(answer)) return text;
	return ENVELOPE_CUT.test(answer) ? null : answer;
}

/**
 * Opening fence marker: at least three backticks or tildes at line start
 * (an info string may follow for an opening backtick fence).
 */
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})/;

/**
 * r14 audit repair (P1-6.1): the leading indent of a line in CommonMark
 * column terms — a tab advances to the next 4-space stop.
 */
function leadingIndentColumns(line: string): number {
	let columns = 0;
	for (const char of line) {
		if (char === ' ') columns += 1;
		else if (char === '\t') columns += 4 - (columns % 4);
		else break;
	}
	return columns;
}

/**
 * Replace every line that can never carry the authoritative verdict with
 * `null`, so that a label above it does not take a later line as its value:
 * fenced code blocks (``` and ~~~ with proper open/close marker pairing),
 * INDENTED lines (r14 audit repair P1-6.1: any line indented by ≥4 columns
 * — the CommonMark indented-code threshold — is excluded: an "Example:"
 * template with an indented `VERDICT: APPROVED` line, whether it follows a
 * blank line (a true indented code block) or a prose line (a lazy
 * continuation), can never carry the critic's own verdict. This is
 * deliberately MORE conservative than CommonMark: a critic that indents
 * its real verdict ≥4 columns fails closed (no approval, re-run the gate)
 * — a missed approval is recoverable, a false one is not. Shallow indents
 * (<4 columns) and nested-list headers keep working), and markdown
 * blockquote lines. Lines with `|` stay: they never prove a verdict, but
 * they can contradict one (issue #4390).
 *
 * Closing-fence pairing follows the CommonMark rule: a closing fence must
 * use the same marker character and be at least as long as the opening
 * fence, so a 4-backtick block containing a 3-backtick snippet does not
 * close early and leak its content as real verdict text.
 */
function markVerdictExclusionZones(text: string): (string | null)[] {
	const lines = text.split(/\r?\n/);
	let fenceChar: '`' | '~' | null = null;
	let fenceLength = 0;
	return lines.map((line) => {
		const fenceMatch = FENCE_OPEN.exec(line);
		if (fenceChar !== null) {
			if (fenceMatch && fenceMatch[1][0] === fenceChar) {
				const rest = line.slice(fenceMatch[0].length);
				// Closing fence: same marker, at least the opening length, and
				// nothing but that marker (+ whitespace) on the line.
				if (fenceMatch[1].length >= fenceLength && /^[ \t]*$/.test(rest)) {
					fenceChar = null;
					fenceLength = 0;
				}
			}
			// Any other line inside the fence is excluded too.
			return null;
		}
		if (fenceMatch) {
			fenceChar = fenceMatch[1][0] as '`' | '~';
			fenceLength = fenceMatch[1].length;
			return null;
		}
		// r14 (P1-6.1): deep-indented lines (≥4 columns) never carry the
		// authoritative verdict — indented examples/code are excluded.
		if (leadingIndentColumns(line) >= 4) return null;
		// Markdown blockquote (incl. nested `>>`) — quoted output templates.
		if (/^[ \t]*>/.test(line)) return null;
		return line;
	});
}

/**
 * The line without its markup: task-envelope tags that were not unwrapped,
 * emphasis, code and escape marks, and leading heading or list marks.
 * Underscores inside a word stay.
 */
function plainVerdictText(line: string): string {
	return line
		.replace(/<\/?task(?:_result)?\b[^<>]*>|\\/g, '')
		.replace(/[*`]|(?<![A-Z])_|_(?![A-Z])/gi, '')
		.replace(/^[\s#+-]*(?:\d{1,9}[.)])?[\s#+-]*/, '')
		.trimEnd();
}

/**
 * The output template (`APPROVED | NEEDS_REVISION | REJECTED`), not a
 * decision. Only verdicts, and APPROVED is one of them: `REJECTED |
 * CONFIDENCE: HIGH` is a decision.
 */
function isVerdictTemplate(plain: string): boolean {
	const parts = plain.split('|').map((part) => part.trim());
	return (
		parts.length > 1 &&
		parts.every((part) => KNOWN_VERDICT.test(part)) &&
		parts.some((part) => part.toUpperCase() === 'APPROVED')
	);
}

/**
 * The statements that contradict an approval (issue #4390): the value of a
 * verdict label that is not exactly APPROVED, a line under a verdict heading
 * that starts with another verdict, and a line in `tail` that is only another
 * verdict. An unreadable label value is returned as it is, so it agrees with
 * no verdict.
 */
function collectOtherVerdicts(
	answer: readonly (string | null)[],
	tail: readonly string[],
): string[] {
	const found: string[] = [];

	// Bottom-up, so `below` is the next non-blank line when a label is empty
	// (only its value, when that line is a label too).
	let below = '';
	for (let i = answer.length - 1; i >= 0; i--) {
		const line = answer[i];
		if (line === null) {
			below = '(excluded)';
			continue;
		}
		const plain = plainVerdictText(line);
		if (!plain) continue;
		const label = VERDICT_LABEL.exec(plain);
		let value = plain;
		if (label) {
			value = plain.slice(label[0].length).trim() || below;
			if (!isVerdictTemplate(value)) found.push(value.toUpperCase());
		}
		below = value;
	}

	let underHeading = false;
	for (const line of answer) {
		if (line === null) continue;
		const plain = plainVerdictText(line);
		if (underHeading && !isVerdictTemplate(plain)) {
			const match =
				OTHER_VERDICT_START.exec(plain) ?? OTHER_VERDICT_LINE.exec(plain);
			if (match) found.push(match[1].toUpperCase());
		}
		if (VERDICT_TITLE.test(plain)) underHeading = true;
		else if (/^[ \t]*#{1,6}[ \t]/.test(line)) underHeading = false;
	}

	for (const line of tail) {
		const match = OTHER_VERDICT_LINE.exec(plainVerdictText(line));
		if (match) found.push(match[1].toUpperCase());
	}

	return found.filter((verdict) => verdict !== 'APPROVED');
}

/**
 * The critic's verdict, or null when the answer has none, or has one that
 * cannot be read, or has two that do not agree. Three formats can prove a
 * verdict (below); a contradiction counts in more formats
 * ({@link collectOtherVerdicts}), because a missed approval only costs a new
 * run and a false one opens a gate.
 */
export function extractPlanCriticVerdict(
	output: unknown,
): 'APPROVED' | 'NEEDS_REVISION' | 'REJECTED' | null {
	const rawText = outputText(output);
	if (!rawText) return null;
	const text = unwrapTaskEnvelope(rawText);
	if (text === null) return null;

	const answer = markVerdictExclusionZones(text);
	// A line with `|` (table row, output template) never proves a verdict.
	const lines = answer.filter(
		(line): line is string => line !== null && !line.includes('|'),
	);

	type VerdictToken = 'APPROVED' | 'NEEDS_REVISION' | 'REJECTED';
	const candidates: VerdictToken[] = [];

	// Primary signal: fully valid `VERDICT: <TOKEN>` lines OUTSIDE code
	// fences, quotes, and tables. Multiple verdict lines are only accepted
	// when they are unanimous — contradictory verdicts (e.g. an "Example:"
	// template followed by the real negative verdict) are ambiguous and
	// fail closed (audit P0-1 case C).
	const strictTokens: VerdictToken[] = [];
	for (const line of lines) {
		const match = VERDICT_LINE.exec(line) ?? BOLD_VERDICT_LINE.exec(line);
		if (match?.groups) {
			strictTokens.push(match.groups.token.toUpperCase() as VerdictToken);
		}
	}
	if (strictTokens.length > 0) {
		const first = strictTokens[0];
		if (!strictTokens.every((token) => token === first)) return null;
		candidates.push(first);
	}

	// Fallback 1: a `## Verdict` heading followed (within 3 lines) by a line
	// whose only content is the verdict token. Runs on the kept lines, so
	// a token inside a fence/quote/table under the heading is never read.
	for (let i = 0; i < lines.length; i++) {
		if (!VERDICT_HEADING.test(lines[i])) continue;
		const window = lines.slice(i + 1, i + 4);
		for (const nextLine of window) {
			const match = BARE_VERDICT_LINE.exec(nextLine);
			if (match) {
				candidates.push(match[1].toUpperCase() as VerdictToken);
				break;
			}
		}
		break;
	}

	// Fallback 2: a BARE verdict token on its own line, only in the final
	// few kept lines of the output — recovers the "the critic just
	// wrote APPROVED at the end" case (issue #2012) while a mid-review
	// mention cannot trigger it.
	const tail = lines.slice(-6);
	for (const line of tail) {
		const match = BARE_VERDICT_LINE.exec(line);
		if (match) candidates.push(match[1].toUpperCase() as VerdictToken);
	}

	// Agreement: every recovered candidate, and every contradicting statement
	// ({@link collectOtherVerdicts}), must be the same verdict.
	if (candidates.length === 0) return null;
	const verdict = candidates[0];
	if (!candidates.every((token) => token === verdict)) return null;
	const others = collectOtherVerdicts(answer, tail);
	return others.every((other) => other === verdict) ? verdict : null;
}

/** Which Task transport produced the approval request (audit metadata). */
export type PlanCriticApprovalTransport = 'sync_task' | 'async_completion';

export interface PlanCriticApprovalRequest {
	/** Dispatching (parent) session id — embedded in the approval audit. */
	parentSessionId: string;
	/** Tool call id of the critic dispatch — the replay-dedup key. */
	callId: string;
	/**
	 * The critic child's result text. Callers must have established that this
	 * text is the host-verified terminal result of the critic child bound to
	 * `(parentSessionId, callId)` — never raw model text from an unverified
	 * source.
	 */
	verdictText: unknown;
	/**
	 * True when the host delivered the terminal result TRUNCATED (the
	 * envelope's resultTruncated flag). A truncated text cannot prove a
	 * final verdict — the authoritative `VERDICT:` line may be cut off —
	 * so no approval is ever recorded (audit P0-1 item 10).
	 */
	verdictTruncated?: boolean;
	/**
	 * Structural hash of the plan captured at DISPATCH time and persisted on
	 * the delegation record (async transport). When present, the current plan
	 * must still match it; a plan edited after the dispatch cannot be approved
	 * by the old verdict.
	 *
	 * r14 audit repair (P1-6.3): when ABSENT, no automatic approval is
	 * recorded at all — an unproven pre-execution binding fails closed
	 * (outcome `skipped`/`unbound_dispatch`); the audited manual escape hatch
	 * (approve_plan_critic) remains the only alternative.
	 */
	dispatchPlanStructureHash?: string;
	/**
	 * r14 audit repair (P1-6.2): the plan identity (`derivePlanId`) captured
	 * at dispatch time. When present, the plan being approved must still
	 * carry the same identity — a re-created plan under the same structure
	 * hash is refused.
	 */
	dispatchPlanId?: string;
	/**
	 * r14 audit repair (P1-6.2): sha256 of the FULL dispatch prompt captured
	 * at dispatch time (the payload handed to the critic child), or null when
	 * the dispatch stored no digest (legacy bindings). When present, the
	 * approval-time prompt observation must match it.
	 */
	dispatchPromptDigest?: string | null;
	/**
	 * r14 audit repair (P1-6.2): the sha256 of the prompt payload OBSERVED at
	 * approval time (the delegation record's stored prompt snapshot digest,
	 * or the tool args' prompt re-hash on the sync path), or null when no
	 * prompt payload is observable. Verification proves the durable binding
	 * chain is consistent — it does NOT prove the child's attention (which is
	 * unprovable by construction and never claimed).
	 */
	observedPromptDigest?: string | null;
	transport: PlanCriticApprovalTransport;
}

export type PlanCriticApprovalRecording =
	| { outcome: 'recorded'; planId: string }
	/** The verdict is not an approval (or absent) — nothing to record. */
	| { outcome: 'not_approved'; reason: string }
	/**
	 * A verified approval exists already (replay, `alreadyRecorded`), the
	 * plan changed concurrently (`conflict`), or — r14 audit repair
	 * (P1-6.3) — the dispatch carried no provable pre-execution plan binding
	 * (`unbound_dispatch`): an unproven automatic approval is refused.
	 * Nothing is recorded.
	 */
	| {
			outcome: 'skipped';
			reason: string;
			reasonCode?: 'already_recorded' | 'conflict' | 'unbound_dispatch';
	  }
	/**
	 * The approval could not be persisted; the gate stays blocked. A
	 * `ledger_unreadable` reasonCode distinguishes a broken ledger from a
	 * plain write failure (audit P1-1 diagnosis fix).
	 */
	| {
			outcome: 'failed';
			reason: string;
			reasonCode?: 'ledger_unreadable' | 'plan_unreadable' | 'write_failed';
	  };

/** Durable replay-fence probe result for one dispatch (call id). */
export type PlanCriticApprovalSnapshotPresence =
	| { status: 'absent' }
	| { status: 'present' }
	| { status: 'unreadable'; reason: string };

/**
 * Durable replay fence with an EXPLICIT read diagnosis: `present` (an
 * approval snapshot for this call id exists), `absent` (provably none), or
 * `unreadable` (the ledger could not be read — absence is NOT proven). The
 * legacy boolean wrapper below maps `unreadable` to `true` (conservative),
 * but recording decisions use this tri-state so a broken ledger is never
 * silently conflated with an existing approval.
 */
export async function inspectPlanCriticApprovalSnapshotForCall(
	directory: string,
	callId: string,
): Promise<PlanCriticApprovalSnapshotPresence> {
	if (!callId) return { status: 'absent' };
	try {
		// failClosedOnReadError: an approval fence must never mistake an
		// unreadable ledger (EACCES/EIO/EISDIR/…) for a provably empty one —
		// a present approval or a poison line could hide behind the read
		// error. Missing ledgers are still a clean `absent`.
		const integrity = await readLedgerEventsWithIntegrity(directory, {
			failClosedOnReadError: true,
		});
		for (let i = integrity.events.length - 1; i >= 0; i--) {
			const event = integrity.events[i];
			if (event.event_type !== 'snapshot') continue;
			if (event.source !== 'critic_approved') continue;
			const payload = event.payload as
				| (Record<string, unknown> & {
						approval?: Record<string, unknown>;
				  })
				| undefined;
			if (payload?.approval?.source !== 'plan_critic_gate') continue;
			if (payload.approval.call_id === callId) return { status: 'present' };
		}
		return { status: 'absent' };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		warn(
			`[plan-critic-approval] ledger read failed while checking for prior approval of call ${callId}: ${reason}`,
		);
		return { status: 'unreadable', reason };
	}
}

/**
 * Typed pre-commit fence failures. Thrown INSIDE the ledger evidence lock
 * (via takeSnapshotEvent's preCommitCheck) so a concurrent writer can never
 * interleave a check-then-write cycle; the recorder maps each code to a
 * distinct typed outcome.
 *
 * r15 audit repair (P4): `plan_unreadable` is DISTINCT from `conflict` — a
 * null/unreadable plan.json at the fence (e.g. a concurrent save_plan's
 * atomic tmp→rename swap) is an unclear storage state, NOT a proven plan
 * change. It fails closed (nothing is written) but stays retryable so
 * recovery re-drives the recorder instead of durably destroying a valid
 * APPROVED verdict.
 */
class PlanCriticApprovalFenceError extends Error {
	readonly code:
		| 'already_recorded'
		| 'conflict'
		| 'ledger_unreadable'
		| 'plan_unreadable';
	constructor(
		code:
			| 'already_recorded'
			| 'conflict'
			| 'ledger_unreadable'
			| 'plan_unreadable',
		message: string,
	) {
		super(message);
		this.name = 'PlanCriticApprovalFenceError';
		this.code = code;
	}
}

/**
 * Record the plan-critic approval snapshot for a verified critic child
 * completion. See the module docstring for the full safety contract. Never
 * throws — every failure is a typed outcome so both transports can surface it
 * without breaking their own error containment.
 *
 * Concurrency contract (audit P1-1): the existence check and the snapshot
 * commit run under ONE serialization boundary — the ledger evidence lock —
 * via takeSnapshotEvent's `preCommitCheck`. Two racing recorders for the
 * same dispatch cannot both pass the check: the lock serializes them, and
 * the loser's fence re-scan observes the winner's committed snapshot and
 * aborts with `already_recorded`. The same fence re-verifies the plan's
 * structural hash immediately before the commit, so a plan edited between
 * the outer check and the commit aborts with `conflict` instead of writing
 * a stale approval.
 */
export async function recordVerifiedPlanCriticApproval(
	directory: string,
	request: PlanCriticApprovalRequest,
): Promise<PlanCriticApprovalRecording> {
	if (request.verdictTruncated === true) {
		// A truncated terminal text cannot prove a final verdict — the
		// authoritative VERDICT line may be cut off mid-token.
		return {
			outcome: 'not_approved',
			reason:
				'terminal result truncated — an APPROVED verdict is not provable from a cut-off result',
		};
	}
	if (extractPlanCriticVerdict(request.verdictText) !== 'APPROVED') {
		return { outcome: 'not_approved', reason: 'verdict is not APPROVED' };
	}

	// r14 audit repair (P1-6.3): fail-closed pre-execution binding. Without
	// the dispatch-time plan-structure hash there is NO proof which plan the
	// critic reviewed — the recorder must not fall back to the CURRENT plan
	// hash (a post-hoc edited plan could then be approved by a stale verdict).
	// The audited manual escape hatch (approve_plan_critic) remains.
	if (request.dispatchPlanStructureHash === undefined) {
		return {
			outcome: 'skipped',
			reasonCode: 'unbound_dispatch',
			reason:
				'no pre-execution plan binding: the dispatch-time plan-structure hash is missing, so an unproven automatic approval is refused (fail-closed) — re-dispatch the critic gate, or record a manual approval via approve_plan_critic with a reason',
		};
	}

	// Issue #2012: a critic APPROVED verdict that fails to record a snapshot
	// permanently wedges the ratchet-tighter critic_pre_plan gate (no escape
	// hatch). loadPlanJsonOnly can transiently return null if the critic
	// dispatch landed microseconds before a concurrent save_plan flush. The
	// architect skill ordering (save_plan → CRITIC-GATE) is the primary
	// guarantee; this bounded retry is cheap insurance against the race so a
	// legitimate APPROVED is not silently dropped. Keep attempts tiny — the
	// common path resolves on the first read.
	let plan: Plan | null = await loadPlanJsonOnly(directory);
	if (!plan) {
		for (let attempt = 0; attempt < 2 && !plan; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 150));
			plan = await loadPlanJsonOnly(directory);
		}
	}
	if (!plan) {
		return {
			outcome: 'failed',
			reason: 'plan.json not readable after retry',
		};
	}

	// Async-transport staleness fence: the critic reviewed the plan as it was
	// at DISPATCH time (hash persisted on the delegation record). If the plan
	// changed since, this APPROVED verdict is stale — it must not approve the
	// edited plan. The architect must re-run the critic (or use the audited
	// manual escape hatch).
	const expectedStructureHash = request.dispatchPlanStructureHash;
	if (computePlanStructureHash(plan) !== expectedStructureHash) {
		return {
			outcome: 'skipped',
			reasonCode: 'conflict',
			reason:
				'plan structure changed since the critic dispatch — the APPROVED verdict no longer covers the current plan; re-run the critic gate',
		};
	}

	// r14 audit repair (P1-6.2): bind the plan IDENTITY, not only the
	// content — the plan being approved must be the same plan (same
	// derivePlanId) the critic was dispatched against.
	if (
		request.dispatchPlanId !== undefined &&
		derivePlanId(plan) !== request.dispatchPlanId
	) {
		return {
			outcome: 'skipped',
			reasonCode: 'conflict',
			reason:
				'plan identity changed since the critic dispatch — the APPROVED verdict is bound to a different plan; re-run the critic gate',
		};
	}

	// r14 audit repair (P1-6.2): verify the dispatch prompt payload binding.
	// When the dispatch stored a prompt digest, the approval-time observation
	// must match it; a mismatch means the durable binding chain is
	// inconsistent and the approval is refused (final, deterministic). When
	// the dispatch stored a digest but NO payload is observable at approval
	// time, the binding is incomplete — fail closed rather than guess. A
	// legacy binding without a digest proceeds on the structure-hash fence
	// alone (documented weaker guarantee — see the module docstring).
	if (request.dispatchPromptDigest != null) {
		if (
			request.observedPromptDigest == null ||
			request.observedPromptDigest !== request.dispatchPromptDigest
		) {
			return {
				outcome: 'skipped',
				reasonCode: 'conflict',
				reason:
					'dispatch prompt binding mismatch: the critic dispatch prompt digest does not match the observed payload (or no payload is observable) — the approval is refused; re-dispatch the critic gate',
			};
		}
	}

	// Fast-path replay fence (diagnostic only — the authoritative dedup runs
	// inside the ledger lock below). An unreadable ledger is a DISTINCT
	// failure (not "already recorded"): the caller can surface a broken
	// ledger instead of a phantom prior approval.
	const presence = await inspectPlanCriticApprovalSnapshotForCall(
		directory,
		request.callId,
	);
	if (presence.status === 'present') {
		return {
			outcome: 'skipped',
			reasonCode: 'already_recorded',
			reason: 'an approval snapshot for this dispatch already exists',
		};
	}
	if (presence.status === 'unreadable') {
		return {
			outcome: 'failed',
			reasonCode: 'ledger_unreadable',
			reason: `ledger unreadable while checking for prior approval: ${presence.reason}`,
		};
	}

	try {
		// Store the STRUCTURAL hash (status-excluded) as the snapshot's
		// payload_hash so `assertPlanCriticApprovedForExecution` can match this
		// approval after the architect flips the current task to `in_progress`
		// before delegating its coder. This MUST be the same hash function the
		// gate compares against (`computePlanStructureHash`), or the staleness
		// check would never match.
		//
		// preCommitCheck runs INSIDE the ledger evidence lock, immediately
		// before the append, and re-verifies BOTH fence conditions against
		// the then-current durable state (audit P1-1):
		//  1. no approval snapshot for this call id exists yet, and
		//  2. the current plan still hashes to the structure the verdict
		//     covers. A concurrent plan edit between the outer check and the
		//     commit aborts with `conflict` — a stale approval can never land.
		await takeSnapshotEvent(directory, plan, {
			source: 'critic_approved',
			approvalMetadata: {
				verdict: 'APPROVED',
				source: 'plan_critic_gate',
				session_id: request.parentSessionId,
				call_id: request.callId,
				approved_at: new Date().toISOString(),
				transport: request.transport,
			},
			payloadHashOverride: expectedStructureHash,
			preCommitCheck: async () => {
				// Deterministic fault-injection seam for the exact race
				// point (between the outer checks and the in-lock fence).
				// Production leaves this null; tests use it to mutate the
				// plan (or the store) while the writer holds the lock.
				if (_internals.onPreCommitFence) {
					await _internals.onPreCommitFence(directory, request.callId);
				}
				// (1) durable replay fence — re-scan under the lock.
				const current = await inspectPlanCriticApprovalSnapshotForCall(
					directory,
					request.callId,
				);
				if (current.status === 'present') {
					throw new PlanCriticApprovalFenceError(
						'already_recorded',
						'an approval snapshot for this dispatch was committed concurrently',
					);
				}
				if (current.status === 'unreadable') {
					throw new PlanCriticApprovalFenceError(
						'ledger_unreadable',
						`ledger unreadable under the write lock: ${current.reason}`,
					);
				}
				// (2) plan-structure fence — the plan the verdict covers
				// must still be the current plan at commit time.
				// r15 (P4): a null read here is an UNREADABLE plan, not a
				// proven change — `conflict` is reserved for a provably
				// different structure/identity. Unreadable fails closed
				// (this throw aborts the commit) but maps to a retryable
				// outcome so recovery re-drives the recorder.
				const planNow = await loadPlanJsonOnly(directory);
				if (!planNow) {
					throw new PlanCriticApprovalFenceError(
						'plan_unreadable',
						'plan.json unreadable at the approval commit fence (unclear storage state, not a proven plan change); nothing was written — retryable',
					);
				}
				if (computePlanStructureHash(planNow) !== expectedStructureHash) {
					throw new PlanCriticApprovalFenceError(
						'conflict',
						'plan structure changed before the approval commit — the APPROVED verdict no longer covers the current plan; re-run the critic gate',
					);
				}
			},
		});
		return { outcome: 'recorded', planId: derivePlanId(plan) };
	} catch (error) {
		if (
			error instanceof PlanCriticApprovalFenceError &&
			error.code === 'already_recorded'
		) {
			return {
				outcome: 'skipped',
				reasonCode: 'already_recorded',
				reason: error.message,
			};
		}
		if (
			error instanceof PlanCriticApprovalFenceError &&
			error.code === 'conflict'
		) {
			return {
				outcome: 'skipped',
				reasonCode: 'conflict',
				reason: error.message,
			};
		}
		if (
			error instanceof PlanCriticApprovalFenceError &&
			error.code === 'ledger_unreadable'
		) {
			return {
				outcome: 'failed',
				reasonCode: 'ledger_unreadable',
				reason: error.message,
			};
		}
		if (
			error instanceof PlanCriticApprovalFenceError &&
			error.code === 'plan_unreadable'
		) {
			// r15 (P4): retryable — the plan was unreadable at the fence, NOT
			// provably changed. Fail-closed held (nothing was written); the
			// step stays pending and recovery re-drives the recorder.
			return {
				outcome: 'failed',
				reasonCode: 'plan_unreadable',
				reason: error.message,
			};
		}
		log(
			`[plan-critic-approval] snapshot write failed: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return {
			outcome: 'failed',
			reasonCode: 'write_failed',
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Test-only dependency seam (repo `_internals` DI convention — no
 * mock.module). `onPreCommitFence` runs INSIDE the pre-commit fence, under
 * the ledger evidence lock, right before the dedup/plan-hash checks — the
 * exact point a concurrent mutation would interleave in production.
 */
export const _internals: {
	onPreCommitFence:
		| null
		| ((directory: string, callId: string) => Promise<void> | void);
} = {
	onPreCommitFence: null,
};
