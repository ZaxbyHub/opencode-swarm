import type { ToolContext, ToolDefinition } from '@opencode-ai/plugin/tool';
import { z } from 'zod';
import { stripKnownSwarmPrefix } from '../config/schema.js';
import { recallProof } from '../hooks/knowledge-receipt-capacity.js';
import {
	backfillMembershipPhaseIds,
	type HostSessionState,
	type RepairKnowledgeReceiptLedgerInput,
	releaseRepairBlock,
	repairKnowledgeReceiptLedger,
} from '../hooks/knowledge-receipt-ledger.js';
import { swarmState } from '../state.js';
import { withTimeoutSignal } from '../utils/timeout.js';
import { createSwarmTool } from './create-tool.js';
import { resolveWorkingDirectory } from './resolve-working-directory.js';

const OPERATIONS = [
	'repair',
	'backfill_phase_id',
	'release_ended_session',
] as const;

type RepairToolArgs = RepairKnowledgeReceiptLedgerInput & {
	working_directory?: string;
	operation?: (typeof OPERATIONS)[number];
};

/** Longest wait for the answer of the host about one session. */
const HOST_LOOKUP_TIMEOUT_MS = 1_000;

interface SessionGetResult {
	data?: { time?: { updated?: unknown } } | null;
	error?: unknown;
}

/** Ask OpenCode about a session. Only a clear answer is not `unknown`. */
async function askHostAboutSession(
	directory: string,
	sessionId: string,
): Promise<HostSessionState> {
	const session = swarmState.opencodeClient?.session as
		| { get?: (args: unknown) => Promise<SessionGetResult | undefined> }
		| undefined;
	if (typeof session?.get !== 'function') {
		return { kind: 'unknown', detail: 'no connection to OpenCode' };
	}
	try {
		const result = await withTimeoutSignal(
			async (signal) =>
				session.get?.({
					path: { id: sessionId },
					query: { directory },
					signal,
				}),
			HOST_LOOKUP_TIMEOUT_MS,
			new Error('the session lookup timed out'),
		);
		if (result?.error != null) {
			// The v1 client has the error `NotFoundError`, the v2 host the other.
			const { name, _tag } = result.error as { name?: unknown; _tag?: unknown };
			return [name, _tag].some(
				(kind) => kind === 'NotFoundError' || kind === 'SessionNotFoundError',
			)
				? { kind: 'not_found' }
				: { kind: 'unknown', detail: 'the session lookup failed' };
		}
		const updated = result?.data?.time?.updated;
		return typeof updated === 'number' && Number.isFinite(updated)
			? { kind: 'found', last_active_ms: updated }
			: { kind: 'unknown', detail: 'the answer has no time of last activity' };
	} catch {
		return { kind: 'unknown', detail: 'the session lookup failed' };
	}
}

/** End the repair block of another session that has ended (#4386). */
async function releaseEndedSession(
	args: RepairToolArgs,
	directory: string,
	releasedBy: string,
) {
	const result = await releaseRepairBlock(directory, {
		phase: args.phase,
		session_id: args.session_id,
		released_by: releasedBy,
		reason: args.reason,
		host: await askHostAboutSession(directory, args.session_id),
	});
	if (!result.ok) {
		return {
			success: false,
			message: 'repair_knowledge_receipt_ledger release_ended_session failed',
			errors: [result.detail],
			code: result.code,
		};
	}
	return {
		success: true,
		message:
			'repair block released. No check of the directives that the repair dropped for this phase and session will follow, also not if the session is opened again, unless a later repair of a corrupt journal brings the block back. Only a violation that a repair kept in the journal still needs a later answer "applied" or an authorized override. The receipt journal keeps the audit entry',
		releases: result.releases,
	};
}

const recallStep = (block: Parameters<typeof recallProof>[0]): string =>
	`run knowledge_recall with a comprehensive query and repair_re_evaluation ${recallProof(block)}`;

export async function executeRepairKnowledgeReceiptLedger(
	args: RepairToolArgs,
	directory: string,
	_ctx?: ToolContext,
) {
	try {
		if (
			_ctx &&
			stripKnownSwarmPrefix(_ctx.agent ?? '').toLowerCase() !== 'architect'
		) {
			return {
				success: false,
				message: 'Only the architect may repair the knowledge receipt ledger.',
				errors: ['RECEIPT_REPAIR_ARCHITECT_ONLY'],
			};
		}
		const releases = args.operation === 'release_ended_session';
		if (releases && !_ctx?.sessionID) {
			return {
				success: false,
				message:
					'release_ended_session needs the session that runs it, for the audit entry.',
				errors: ['RECEIPT_RELEASE_SESSION_REQUIRED'],
			};
		}
		if (releases && args.task_id !== undefined) {
			return {
				success: false,
				message:
					'release_ended_session takes no task_id, because it ends each repair block of the phase and session. Nothing was released. Run it again without task_id.',
				errors: ['RECEIPT_RELEASE_TASK_ID_NOT_SUPPORTED'],
			};
		}
		if (!releases && _ctx?.sessionID && args.session_id !== _ctx.sessionID) {
			return {
				success: false,
				message:
					'repair_knowledge_receipt_ledger session_id must match the invoking tool context.',
				errors: ['RECEIPT_REPAIR_SESSION_MISMATCH'],
			};
		}
		const resolved = resolveWorkingDirectory(args.working_directory, directory);
		if (!resolved.success) {
			return {
				success: false,
				message: resolved.message,
				errors: [resolved.message],
			};
		}
		if (releases) {
			return await releaseEndedSession(
				args,
				resolved.directory,
				_ctx?.sessionID as string,
			);
		}
		// #2947: explicit, on-demand phase_id backfill (the same journaled
		// operation /swarm doctor --fix applies) for stores whose lock was busy
		// at doctor time or that are repaired headlessly.
		if (args.operation === 'backfill_phase_id') {
			const backfill = await backfillMembershipPhaseIds(resolved.directory);
			if (!backfill.ok) {
				return {
					success: false,
					message: 'repair_knowledge_receipt_ledger backfill_phase_id failed',
					errors: [backfill.detail],
					code: backfill.code,
				};
			}
			return {
				success: true,
				message: `phase_id backfill complete: ${backfill.backfilled} membership(s) backfilled, ${backfill.skipped.length} skipped (unparsable label), ${backfill.journal_records} journal record(s) appended. Stored labels are never rewritten.`,
				// Bounded response: the full skipped list can be large on a big
				// legacy store; the count plus the first 20 rows suffice.
				backfilled: backfill.backfilled,
				skipped: backfill.skipped.slice(0, 20),
				skipped_total: backfill.skipped.length,
				journal_records: backfill.journal_records,
			};
		}
		const result = await repairKnowledgeReceiptLedger(resolved.directory, args);
		if (!result.ok) {
			return {
				success: false,
				message: 'repair_knowledge_receipt_ledger failed',
				errors: [result.detail],
				code: result.code,
			};
		}
		const { repair_id, phase, task_id } = result;
		const recall =
			repair_id && phase
				? `as architect, ${recallStep({ repair_id, phase, task_id })}`
				: '';
		const { other_blocks = [], other_blocks_total = 0 } = result;
		const others =
			other_blocks.length > 0
				? `This session has ${other_blocks_total} ${repair_id ? 'more repair block(s)' : 'repair block(s) of other phases'}. For each of them, as architect, run its recall too: ${other_blocks.map(recallStep).join('; ')}${other_blocks_total > other_blocks.length ? '. Run this tool again after that for the blocks that this text does not list' : ''}`
				: '';
		const message =
			result.status === 'validated_projection'
				? 'knowledge receipt projection validated'
				: result.status === 'recovered_oversized'
					? `knowledge receipt journal was large and is now smaller: ${result.archived_receipts ?? 0} receipt(s) moved to the archive files, none lost${result.next_step || others ? '' : '. If an action was blocked, retry it.'}`
					: result.status === 'pending_re_evaluation'
						? `knowledge receipt ledger still pending re-evaluation; ${recall}`
						: `knowledge receipt ledger repaired and blocked pending re-evaluation; ${recall}`;
		return {
			success: true,
			message: [message, others, result.salvage_note, result.next_step]
				.filter(Boolean)
				.join('. '),
			...result,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			success: false,
			message: 'repair_knowledge_receipt_ledger failed',
			errors: [message],
		};
	}
}

export const repair_knowledge_receipt_ledger: ToolDefinition = createSwarmTool({
	description:
		'Architect-only repair and validation for the authoritative knowledge receipt ledger. Default operation repairs: rebuilds the derived projection when authority is readable, moves history out of an oversized journal into the archive files without losing a receipt, or keeps an exact copy of a corrupt journal in a quarantine file, salvages only the validated prefix, and blocks the phase (same label or same phase number) for the exact session until a fresh re-evaluation is committed. It also blocks each other phase and session whose open critical directives, or older repair block, were in the dropped lines that it can still read: each of those sessions runs this tool for its phase and then the recall that it names. operation release_ended_session ends such a block for a session that can make no recall any more: session_id is then the ended session and reason is kept in an audit entry. It is refused for the own session, for a session with activity in the last 7 days (for a session that OpenCode does not know, also within 7 days after the block or after a later repair of a corrupt journal), and when OpenCode gives no clear answer about the session. operation backfill_phase_id durably stamps the stable numeric phase_id on live memberships that lack one across the WHOLE ledger (phase/session_id are not used to scope the backfill; labels never rewritten). A failed repair precondition (generic reason, phase without a number, quarantine at capacity) reports code receipt_policy_rejected: it is a deterministic rejection, not a transient store failure, so an identical retry fails. Fix the input; a full quarantine needs an operator to move the quarantine index and its capture files together. When next_step is present, the journal is still full: it names the step, or says that none exists. A missing or damaged archive file cannot be repaired; the error names the file to restore.',
	args: {
		phase: z
			.string()
			.min(1)
			.max(256)
			.describe(
				'Phase number, or a label that starts with "Phase" and the number, for example "2" or "Phase 2"',
			),
		session_id: z
			.string()
			.min(1)
			.describe(
				'The invoking session. For release_ended_session: the ended session that has the repair block',
			),
		task_id: z
			.string()
			.min(1)
			.max(256)
			.optional()
			.describe(
				'The task of the repair block, if it is for one task. release_ended_session refuses it',
			),
		reason: z
			.string()
			.min(1)
			.max(2000)
			.describe(
				'A substantive reason. The audit entry of release_ended_session keeps at most 500 characters',
			),
		operation: z.enum(OPERATIONS).optional(),
		grace_days: z.number().int().min(0).optional(),
		working_directory: z.string().optional(),
	},
	execute: async (args: unknown, directory: string, ctx?: ToolContext) =>
		JSON.stringify(
			await executeRepairKnowledgeReceiptLedger(
				args as RepairToolArgs,
				directory,
				ctx,
			),
			null,
			2,
		),
});
