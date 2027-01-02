import { z } from 'zod';
import { forceRecordRetrySoundingBoardApproval } from '../hooks/delegation-gate.js';
import { createSwarmTool } from './create-tool.js';

const ApproveRetrySoundingBoardArgsSchema = z
	.object({
		task_id: z
			.string()
			.trim()
			.min(1)
			.describe(
				'Exact plan task id of the wedged task (e.g. "2.1"). Must exist in the current plan. Its newest stored background critic_sounding_board answer must be a complete APPROVED answer of the current retry epoch. The sounding_board_consultation escalation alone is not proof.',
			),
		reason: z
			.string()
			.trim()
			.min(1)
			.max(500)
			.describe(
				'Why a manual approval is being recorded (e.g. "the background sounding board returned APPROVED but the generation changed while it ran"). Audited to .swarm/events.jsonl.',
			),
	})
	.strict();

export async function executeApproveRetrySoundingBoard(
	args: unknown,
	directory: string,
	context: { sessionID?: string } = {},
): Promise<string> {
	const parsed = ApproveRetrySoundingBoardArgsSchema.safeParse(args);
	if (!parsed.success) {
		return JSON.stringify({
			success: false,
			message: `Invalid approve_retry_sounding_board call: ${parsed.error.issues
				.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
				.join('; ')}`,
		});
	}
	if (!context.sessionID?.trim()) {
		return JSON.stringify({
			success: false,
			message: 'approve_retry_sounding_board requires an active sessionID',
		});
	}
	try {
		// Agent-initiated path: the audit event's action value
		// (sounding_board_manual_approval) is the trail that distinguishes this
		// from a mechanical recording. The evidence write itself is the same
		// gate_recorded transition the toolAfter recorder performs.
		const summary = await forceRecordRetrySoundingBoardApproval(
			directory,
			context.sessionID,
			{
				taskId: parsed.data.task_id,
				reason: parsed.data.reason,
			},
		);
		return JSON.stringify({
			success: true,
			task_id: summary.taskId,
			generation: summary.generation,
			retry_epoch: summary.retryEpoch,
			recorded_at: summary.recordedAt,
			audit_event_recorded: summary.auditEventRecorded,
			method: 'manual_override',
			user_confirmed: false,
			message: summary.auditEventRecorded
				? 'Recorded a manual critic_sounding_board gate entry for the coder retry ' +
					'circuit breaker. The next coder dispatch for this task passes the ' +
					'TASK_RETRY_CRITIC_REQUIRED critic check (one bounded simplified retry). ' +
					'An audit event (action sounding_board_manual_approval) was appended to ' +
					'.swarm/events.jsonl.'
				: 'Recorded a manual critic_sounding_board gate entry for the coder retry ' +
					'circuit breaker. The next coder dispatch for this task passes the ' +
					'TASK_RETRY_CRITIC_REQUIRED critic check (one bounded simplified retry). ' +
					'WARNING: the audit event could NOT be appended to .swarm/events.jsonl ' +
					'(see the plugin log); the gate evidence itself records the override via ' +
					'the retry-sb-manual transition id.',
		});
	} catch (error) {
		return JSON.stringify({
			success: false,
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

export const approve_retry_sounding_board: ReturnType<typeof createSwarmTool> =
	createSwarmTool({
		description:
			'Record a MANUAL critic_sounding_board gate entry to unblock the coder retry circuit-breaker gate (TASK_RETRY_CRITIC_REQUIRED) when a BACKGROUND sounding board answered APPROVED in the current retry epoch but the gate is missing: it was not recorded because the generation changed while the board ran, or a later code change cleared it (issues #2703, #4391). Scoped to the exact plan task id. The newest answered background run of the task decides: its stored answer must be complete and read as APPROVED. A newer stored answer that is rejected, stale or truncated is refused, and so is an answer of an earlier retry epoch. A second background run of the same board session is not stored, so its answer is not seen, also when it is REJECTED. An approval counts for the whole retry epoch, also after a code change. The sounding_board_consultation escalation alone is not proof, because the retry refusal writes it. An uncertain ledger is refused as APPROVE_RETRY_LEDGER_UNCERTAIN. A foreground answer is not stored, so this tool does not see it: run the sounding board again in a new session, with a prompt line that contains only "TASK: <id>", and an APPROVED answer records the gate itself. The audit event (action sounding_board_manual_approval) names the answer that was the proof. Architect-only: the active session must be the architect. Prefer re-dispatching the sounding board first; use this only as an escape hatch when the gate of a legitimate APPROVED verdict is missing. A reason is required and audited to .swarm/events.jsonl.',
		args: {
			task_id: ApproveRetrySoundingBoardArgsSchema.shape.task_id,
			reason: ApproveRetrySoundingBoardArgsSchema.shape.reason,
		},
		execute: executeApproveRetrySoundingBoard,
	});
