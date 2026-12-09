/**
 * Native-2.3 subagent completions survive every one-shot drop point (#4094
 * AC1-AC3, plus the 2026-12-08 field variant — task 3.10 Teil-2b).
 *
 * Field incident, ledger-proven (2026-12-08 21:00-21:45Z, production v7.207.1
 * on OpenCode 2.4.6): a coder child completed successfully (18/18 tests,
 * commit 901377b, result delivered to the parent) while its delegation row
 * existed and the child was verified — yet the row stayed `pending` with no
 * terminal result, no closeout, and no advisory, and the settlement WAL
 * stayed DISPATCHED until a human ran `/swarm recover --force`. The live
 * application path is one-shot with no durable capture and no replay for a
 * completion that never claimed.
 *
 * These integration tests pin the widened contract end-to-end (store-level
 * bounds are pinned in pending-completions-store.test.ts):
 *  - AC1: a completion that arrives BEFORE the pending delegation row is
 *    recorded (drop point A) is parked durably by the observer and applied
 *    exactly once once the row exists — without waiting for the stale sweep;
 *  - AC2: a completion for a child that is NOT yet verified (drop point B,
 *    dropped by the v2 mapping before the observer ever runs) is parked by
 *    the pump capture and applied once the row exists; the mapping's live
 *    verified-child gate itself stays closed;
 *  - AC3: a coder settlement WAL leaves DISPATCHED when the parked
 *    completion is applied, so the next dispatch is not refused with
 *    CODER_DISPATCH_IN_PROGRESS;
 *  - field variant C: a parked completion whose row existed all along (the
 *    Teil-2b shape) self-heals through the maintenance reconcile, and the
 *    application is exactly-once across repeated passes.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import { createParkedCompletionApplier } from '../../../src/background/parked-completion-applier';
import {
	listPendingCompletions,
	reconcilePendingCompletions,
	recordPendingCompletion,
} from '../../../src/background/pending-completions';
import {
	findDelegationForCompletion,
	maintainBackgroundDelegations,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import type { PluginConfig } from '../../../src/config';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { resetStandardWorktreeIsolationState } from '../../../src/hooks/delegation-gate/worktree-isolation';
import {
	mapV2NativeSubagentCompletion,
	parseV2NativeSubagentCompletion,
} from '../../../src/host/v2/events';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { releaseCoderDispatchOwnership } from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PARENT = 'ses_native23_parent001';
const CHILD = 'ses_native23_child0001';
const CODER_CHILD = 'ses_native23_coder0001';

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf-8',
		timeout: 5_000,
		maxBuffer: 128 * 1024,
	});
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

function envelopeText(
	child: string,
	state: 'completed' | 'error' | 'cancelled',
	body: string,
): string {
	return `<task id="${child}" state="${state}">\n${body}\n</task>`;
}

function completionEvent(parent: string, text: string) {
	return {
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: parent,
					text,
				},
			},
		},
	};
}

/** The row view the reconcile needs (mirrors the Phase D adapter). */
async function findRowView(
	directory: string,
	child: string,
): Promise<
	{ status: string; terminalStatus: string | null } | null | 'uncertain'
> {
	const lookup = await findDelegationForCompletion(directory, child);
	if (!lookup) return null;
	if (lookup.source === 'uncertain') return 'uncertain';
	return {
		status: lookup.record.status,
		terminalStatus: lookup.record.terminalResult?.status ?? null,
	};
}

/** The production applier src/index.ts wires into maintainBackgroundDelegations. */
function makeApplier(
	directory: string,
	observer: ReturnType<typeof createBackgroundCompletionObserver>,
) {
	return createParkedCompletionApplier({ observer, directory });
}

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: {
		delegation_gate: true,
		background_subagents: true,
		background_pending_timeout_minutes: 30,
	},
	worktree: { policy: 'disabled' },
} as PluginConfig;

describe('native 2.3 early/dropped subagent completions are durable (#4094)', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		({ dir: directory, cleanup } = createSafeTestDir('native23-early-'));
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	});

	afterEach(() => {
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		cleanup();
	});

	async function seedReviewerRow(
		childSessionId: string,
		taskId: string,
	): Promise<void> {
		const parent = ensureAgentSession(PARENT, 'architect', directory);
		parent.taskWorkflowStates.set(taskId, 'coder_delegated');
		await recordPendingDelegation(directory, {
			correlationId: childSessionId,
			jobId: `job-${childSessionId}`,
			subagentSessionId: childSessionId,
			parentSessionId: PARENT,
			callID: `call-${childSessionId}`,
			normalizedAgent: 'reviewer',
			swarmPrefixedAgent: 'reviewer',
			planTaskId: taskId,
			evidenceTaskId: taskId,
			workspace: captureWorkspaceSnapshot(directory),
		});
	}

	test('AC1: an error completion before the row is parked and applied once the row exists', async () => {
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		// Drop point A: the notice arrives while the row does not exist yet.
		await observer.event(
			completionEvent(
				PARENT,
				envelopeText(
					CHILD,
					'error',
					'<task_error>Model unavailable: opencode/nemotron-3-ultra-free</task_error>',
				),
			),
		);
		const parked = await listPendingCompletions(directory);
		expect(parked).toHaveLength(1);
		expect(parked[0]?.childSessionId).toBe(CHILD);
		expect(parked[0]?.source).toBe('observer');

		// The dispatch after-hook writes the row afterwards.
		await seedReviewerRow(CHILD, '2.1');

		const summary = await reconcilePendingCompletions(directory, {
			findRow: (child) => findRowView(directory, child),
			applyCompletion: makeApplier(directory, observer),
		});
		expect(summary.applied).toBe(1);
		expect(await listPendingCompletions(directory)).toHaveLength(0);

		const lookup = await findDelegationForCompletion(directory, CHILD);
		expect(lookup?.record.terminalResult).toBeDefined();
		expect(lookup?.record.terminalResult?.status).toBe('error');
		expect(lookup?.record.terminalResult?.result.error).toContain(
			'Model unavailable',
		);
	});

	test('AC2: an unverified child is parked by the pump capture; the mapping gate itself stays closed', async () => {
		const rawEnvelope = {
			type: 'session.inbox.enqueued',
			data: {
				sessionID: PARENT,
				item: {
					type: 'synthetic',
					payload: {
						metadata: { source: 'subagent', childID: CHILD, state: 'error' },
						text: `<subagent sessionID="${CHILD}" state="error">Model unavailable: opencode/nemotron-3-ultra-free</subagent>`,
					},
				},
			},
		};
		// Drop point B: the mapping refuses the unverified child...
		expect(mapV2NativeSubagentCompletion(rawEnvelope as never)).toBeUndefined();
		// ...but the pump capture parses and parks it.
		const parsed = parseV2NativeSubagentCompletion(rawEnvelope as never);
		expect(parsed?.child).toBe(CHILD);
		expect(parsed?.parent).toBe(PARENT);
		expect(parsed?.state).toBe('error');
		expect(
			await recordPendingCompletion(directory, {
				childSessionId: parsed!.child,
				parentSessionId: parsed!.parent,
				state: parsed!.state,
				text: parsed!.normalized,
				source: 'pump',
			}),
		).toBe(true);

		await seedReviewerRow(CHILD, '2.2');
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		const summary = await reconcilePendingCompletions(directory, {
			findRow: (child) => findRowView(directory, child),
			applyCompletion: makeApplier(directory, observer),
		});
		expect(summary.applied).toBe(1);
		const lookup = await findDelegationForCompletion(directory, CHILD);
		expect(lookup?.record.terminalResult?.status).toBe('error');
	});

	test('field variant 2.4: a background-result-wrapped completion parks and applies (HG1 shape)', async () => {
		// OpenCode 2.4 renamed the completion wrapper element to
		// <background-result kind="subagent" …>; until the dual-dialect parser
		// shipped, this envelope parsed as nothing and the field completion
		// (2026-12-09 00:21Z, task 3.10 HG1) wedged its settlement until a
		// human /swarm recover.
		const rawEnvelope = {
			type: 'session.inbox.enqueued',
			data: {
				sessionID: PARENT,
				item: {
					type: 'synthetic',
					payload: {
						metadata: {
							source: 'subagent',
							childID: CHILD,
							state: 'completed',
							agent: 'astra_coder',
						},
						text: `<background-result kind="subagent" sessionID="${CHILD}" state="completed" description="3.10 HG1 native Hygiene">\nDONE: all files ruff 0\n</background-result>`,
					},
				},
			},
		};
		// Unverified child: the live mapping gate stays closed...
		expect(mapV2NativeSubagentCompletion(rawEnvelope as never)).toBeUndefined();
		// ...but the pump capture parses the 2.4 wrapper and parks it.
		const parsed = parseV2NativeSubagentCompletion(rawEnvelope as never);
		expect(parsed?.child).toBe(CHILD);
		expect(parsed?.parent).toBe(PARENT);
		expect(parsed?.state).toBe('completed');
		expect(parsed?.normalized).toContain(
			`<task id="${CHILD}" state="completed">`,
		);
		expect(
			await recordPendingCompletion(directory, {
				childSessionId: parsed!.child,
				parentSessionId: parsed!.parent,
				state: parsed!.state,
				text: parsed!.normalized,
				source: 'pump',
			}),
		).toBe(true);

		await seedReviewerRow(CHILD, '2.4');
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		const summary = await reconcilePendingCompletions(directory, {
			findRow: (child) => findRowView(directory, child),
			applyCompletion: makeApplier(directory, observer),
		});
		expect(summary.applied).toBe(1);
		const lookup = await findDelegationForCompletion(directory, CHILD);
		expect(lookup?.record.terminalResult?.status).toBe('completed');
	});

	test('AC3 + field variant C: a parked coder completion releases the DISPATCHED settlement (Teil-2b shape)', async () => {
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
		git(directory, ['add', 'base.txt']);
		git(directory, ['commit', '-m', 'test: seed repository']);
		fs.appendFileSync(
			path.join(directory, '.git', 'info', 'exclude'),
			'\n.swarm/\n',
		);
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['src/feature.ts'] },
		]);
		const session = ensureAgentSession(PARENT, 'architect', directory);
		session.currentTaskId = '1.1';
		session.lastCoderDelegationTaskId = '1.1';
		const hook = createDelegationGateHook(config, directory);
		const args = {
			subagent_type: 'coder',
			task_id: '1.1',
			prompt: 'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: implemented',
		};
		await hook.toolBefore(
			{ tool: 'Task', sessionID: PARENT, callID: 'coder-call' },
			{ args },
		);
		const walPath = path.join(
			directory,
			'.swarm',
			'coder-settlements',
			'1.1.json',
		);
		expect(
			(JSON.parse(fs.readFileSync(walPath, 'utf8')) as { state: string }).state,
		).toBe('DISPATCHED');
		await hook.toolAfter(
			{ tool: 'Task', sessionID: PARENT, callID: 'coder-call', args },
			{
				state: 'running',
				output: `<task id="${CODER_CHILD}" state="running">Background task started</task>`,
				metadata: { background: true, jobId: 'coder-job' },
			},
		);
		// The child does its in-scope work...
		fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
		fs.writeFileSync(path.join(directory, 'src', 'feature.ts'), 'feature\n');
		// ...and its completion is LOST on the one-shot live path (field variant
		// C: row existed, child verified, application never landed). Only the
		// parked envelope survives.
		expect(
			await recordPendingCompletion(directory, {
				childSessionId: CODER_CHILD,
				parentSessionId: PARENT,
				state: 'completed',
				text: envelopeText(
					CODER_CHILD,
					'completed',
					'<task_result>done</task_result>',
				),
				source: 'pump',
			}),
		).toBe(true);

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		const summary = await reconcilePendingCompletions(directory, {
			findRow: (child) => findRowView(directory, child),
			applyCompletion: makeApplier(directory, observer),
		});
		expect(summary.applied).toBe(1);
		const lookup = await findDelegationForCompletion(directory, CODER_CHILD);
		expect(lookup?.record.terminalResult).toBeDefined();
		const wal = JSON.parse(fs.readFileSync(walPath, 'utf8')) as {
			state: string;
		};
		expect(wal.state).not.toBe('DISPATCHED');
	});

	test('application is exactly-once across repeated reconcile passes', async () => {
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await recordPendingCompletion(directory, {
			childSessionId: CHILD,
			parentSessionId: PARENT,
			state: 'error',
			text: envelopeText(CHILD, 'error', '<task_error>x</task_error>'),
			source: 'pump',
		});
		await seedReviewerRow(CHILD, '2.3');
		const realApply = makeApplier(directory, observer);
		let applyCalls = 0;
		const apply: typeof realApply = (entry) => {
			applyCalls++;
			return realApply(entry);
		};
		const first = await reconcilePendingCompletions(directory, {
			findRow: (child) => findRowView(directory, child),
			applyCompletion: apply,
		});
		expect(first.applied).toBe(1);
		const second = await reconcilePendingCompletions(directory, {
			findRow: (child) => findRowView(directory, child),
			applyCompletion: apply,
		});
		expect(second.applied).toBe(0);
		expect(second.appliedElsewhere).toBe(0);
		expect(second.discarded).toBe(0);
		// The second pass found nothing to apply: exactly one apply overall.
		expect(applyCalls).toBe(1);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	test('maintainBackgroundDelegations threads the reconcile (Phase D)', async () => {
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await recordPendingCompletion(directory, {
			childSessionId: CHILD,
			parentSessionId: PARENT,
			state: 'error',
			text: envelopeText(CHILD, 'error', '<task_error>x</task_error>'),
			source: 'pump',
		});
		await seedReviewerRow(CHILD, '2.4');
		const result = await maintainBackgroundDelegations(directory, {
			reason: 'test',
			lockTimeoutMs: 2_000,
			onPendingCompletion: makeApplier(directory, observer),
		});
		expect(result.pendingCompletions?.applied).toBe(1);
		const lookup = await findDelegationForCompletion(directory, CHILD);
		expect(lookup?.record.terminalResult).toBeDefined();
	});
});
