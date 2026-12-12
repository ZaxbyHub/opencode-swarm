/**
 * #4166: the mis-settled background completion reconciliation must also heal
 * the TERMINAL-BOOKING shape — a background coder round whose terminal landed
 * as stale/error AFTER real committed work.
 *
 * The completion observer's failed/stale-terminal arm books the retry
 * accounting (`dispatch_no_mutation`, transition id
 * `background-coder-terminal:<eventId>`), but the ingestion-side settlement
 * (which would classify the round's attributed files) never ran. Until this
 * fix the task wedged exactly like the pre-fix mis-settled shape, with the
 * harsher tail: no coderSettlement, no requirements receipt, WAL retired by
 * the ownership transfer — human-only /swarm recover.
 *
 * Field shape (2026-12-12 task 3.6.1): commit landed (real work), record
 * terminal `stale` with its own eventId, workflow idle/gen-0 with
 * `background-coder-terminal:bgc1:…` as the last transition. The next green
 * pre_check_batch must reconcile the accepted mutation from the record's
 * launch baseline and record stage_a_passed in the same gate run.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readCoreEvents } from '../../../src/events/core-events';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { STAGE_A_ROUTE_EVENT_TYPE } from '../../../src/hooks/guardrails/stage-a-route';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { reportToolSideStageA } from '../../../src/tools/stage-a-self-report';
import { freezeClock, type Restore } from '../../helpers/test-clock.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const PASS_PAYLOAD = JSON.stringify({
	gates_passed: true,
	total_duration_ms: 1,
	batch_status: 'completed',
	lint: { ran: true, duration_ms: 1 },
	secretscan: {
		ran: true,
		duration_ms: 1,
		result: {
			count: 0,
			findings: [],
			files_scanned: 5,
			incomplete_files: 0,
			incomplete_paths: [],
		},
	},
	sast_scan: { ran: true, duration_ms: 1, result: { verdict: 'pass' } },
	quality_budget: { ran: false, duration_ms: 0 },
});

let directory: string;
let restoreClock: Restore;

beforeEach(() => {
	restoreClock = freezeClock({ fixedNow: Date.now() });
	directory = canonicalMkdtemp('swarm-terminal-reconcile-');
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	resetSwarmState();
});

afterEach(() => {
	restoreClock();
	resetSwarmState();
	fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
});

function report(
	payload: string,
	options: { sessionTaskId?: string; callId?: string } = {},
): Promise<void> {
	const session = ensureAgentSession('architect');
	if ('sessionTaskId' in options) {
		session.currentTaskId = options.sessionTaskId;
	}
	return reportToolSideStageA({
		sessionID: 'architect',
		directory,
		serializedResult: payload,
		files: undefined,
		toolCallId: options.callId ?? 'self:test:1',
	});
}

function routeEvents(directory: string): Array<{ route: string }> {
	const read = readCoreEvents(directory);
	const events: Array<{ route: string }> = [];
	for (const line of read.text.split('\n')) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as Record<string, unknown>;
			if (parsed.type === STAGE_A_ROUTE_EVENT_TYPE) {
				events.push(parsed as unknown as { route: string });
			}
		} catch {
			// skip non-JSON manifest line
		}
	}
	return events;
}

/**
 * Build the #4166 field shape: a git fixture, a delegation record whose
 * terminal is `stale` with its own eventId and whose launch baseline predates
 * the coder's real in-scope change, and a workflow wedged at idle with the
 * terminal booking as the last transition.
 */
async function buildTerminalBookingWedge(
	taskId: string,
	options: { withInScopeChange: boolean },
): Promise<string> {
	const { spawnSync } = await import('node:child_process');
	const git = (...args: string[]) => {
		const result = spawnSync('git', args, {
			cwd: directory,
			stdio: 'ignore',
			timeout: 5_000,
			windowsHide: true,
		});
		if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
	};
	git('init', '-b', 'main');
	git('config', 'user.email', 'test@example.com');
	git('config', 'user.name', 'Test');
	fs.mkdirSync(path.join(directory, 'context'), { recursive: true });
	fs.writeFileSync(path.join(directory, 'context/entry-a.md'), 'v1\n');
	git('add', 'context/entry-a.md');
	git('commit', '-m', 'fixture');
	const { captureWorkspaceSnapshot } = await import(
		'../../../src/background/workspace-snapshot'
	);
	const baseline = captureWorkspaceSnapshot(directory);
	if (options.withInScopeChange) {
		// The coder's real (uncommitted) change under the declared scope.
		fs.writeFileSync(path.join(directory, 'context/entry-a.md'), 'v2\n');
	}

	const correlationId = 'child-terminal-1';
	const terminalEventId = 'bgc1:fixture-terminal-1';
	fs.writeFileSync(
		path.join(directory, '.swarm', 'background-delegations.jsonl'),
		`${JSON.stringify({
			schemaVersion: 3,
			correlationId,
			jobId: null,
			subagentSessionId: correlationId,
			parentSessionId: 'architect-parent',
			callID: 'call-terminal-1',
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'astra_coder',
			planTaskId: taskId,
			evidenceTaskId: taskId,
			status: 'stale',
			createdAt: Date.now() - 120_000,
			updatedAt: Date.now() - 60_000,
			taskChangeContext: {
				baseline,
				declaredFiles: ['context'],
			},
			terminalResult: {
				eventId: terminalEventId,
				status: 'stale',
				recordedAt: Date.now() - 60_000,
				result: { chars: 0, truncated: false, digest: '0'.repeat(64) },
			},
		})}\n`,
	);

	// The wedge: idle with the observer's terminal booking as the last
	// transition (the failed/stale arm's retry accounting).
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: `coder:setup-${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: `pre-check:setup-${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'task_blocked',
		expectedGeneration: 1,
		transitionId: `blocked:setup-${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'repair_idle',
		expectedGeneration: 1,
		transitionId: `repair:setup-${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'dispatch_no_mutation',
		agentType: 'coder',
		expectedGeneration: 2,
		transitionId: `background-coder-terminal:${terminalEventId}`,
	});
	return terminalEventId;
}

describe('stage-a-self-report terminal-booking reconciliation (#4166)', () => {
	test('a stale terminal booking over real in-scope work reconciles on the next green gate run', async () => {
		await buildTerminalBookingWedge('9.1', { withInScopeChange: true });

		await report(PASS_PAYLOAD, { sessionTaskId: '9.1' });

		const snapshot = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, '9.1'),
		);
		expect(snapshot.state).toBe('pre_check_passed');
		expect(snapshot.lastOutcome).toBe('stage_a_passed');
		const session = ensureAgentSession('architect');
		const advisory = session.pendingAdvisoryMessages?.find((m) =>
			m.includes('STAGE A RECONCILED'),
		);
		expect(advisory).toBeDefined();
		expect(advisory).toContain('9.1');
		expect(
			routeEvents(directory).some((event) => event.route === 'valid_pass'),
		).toBe(true);
	});

	test('a genuinely unchanged tree does not reconcile — the recover remediation stays', async () => {
		await buildTerminalBookingWedge('9.2', { withInScopeChange: false });

		await report(PASS_PAYLOAD, { sessionTaskId: '9.2' });

		// No accepted mutation may be fabricated: the round truly changed
		// nothing under the declared scope, so the workflow stays at idle
		// and the mutation-required advisory names the recover remediation.
		const snapshot = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, '9.2'),
		);
		expect(snapshot.state).toBe('idle');
		expect(snapshot.lastOutcome).toBe('dispatch_no_mutation');
		const session = ensureAgentSession('architect');
		const reconciled = session.pendingAdvisoryMessages?.find((m) =>
			m.includes('STAGE A RECONCILED'),
		);
		expect(reconciled).toBeUndefined();
		const mutationRequired = session.pendingAdvisoryMessages?.find((m) =>
			m.includes(
				'STAGE A WRITE FAILED (TASK_WORKFLOW_CODER_MUTATION_REQUIRED)',
			),
		);
		expect(mutationRequired).toBeDefined();
		expect(mutationRequired).toContain('/swarm recover 9.2');
	});
});
