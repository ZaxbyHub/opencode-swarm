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
	options: {
		withInScopeChange: boolean;
		terminalStatus?: string;
		withTaskChangeContext?: boolean;
		laterRecord?: boolean;
		outOfScopeOnly?: boolean;
		bookedEventId?: string;
		/** Keep this coder round open across the terminal booking (#4202). */
		openRoundId?: string;
	},
): Promise<string> {
	const terminalStatus = options.terminalStatus ?? 'stale';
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
	git('config', 'commit.gpgsign', 'false');
	git('config', 'core.autocrlf', 'false');
	fs.mkdirSync(path.join(directory, 'context'), { recursive: true });
	fs.writeFileSync(path.join(directory, 'context/entry-a.md'), 'v1\n');
	fs.mkdirSync(path.join(directory, 'other'), { recursive: true });
	fs.writeFileSync(path.join(directory, 'other/entry-b.md'), 'b1\n');
	git('add', 'context/entry-a.md', 'other/entry-b.md');
	git('commit', '-m', 'fixture');
	const { captureWorkspaceSnapshot } = await import(
		'../../../src/background/workspace-snapshot'
	);
	const baseline = captureWorkspaceSnapshot(directory);
	if (options.outOfScopeOnly) {
		// A real change, but outside the declared scope.
		fs.writeFileSync(path.join(directory, 'other/entry-b.md'), 'b2\n');
	}
	if (options.withInScopeChange) {
		// The coder's real (uncommitted) change under the declared scope.
		fs.writeFileSync(path.join(directory, 'context/entry-a.md'), 'v2\n');
	}

	const correlationId = 'child-terminal-1';
	const terminalEventId = 'bgc1:fixture-terminal-1';
	const record = {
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
		status: terminalStatus,
		createdAt: Date.now() - 120_000,
		updatedAt: Date.now() - 60_000,
		...(options.withTaskChangeContext === false
			? {}
			: {
					taskChangeContext: {
						baseline,
						declaredFiles: ['context'],
					},
				}),
		terminalResult: {
			eventId: terminalEventId,
			status: terminalStatus,
			recordedAt: Date.now() - 60_000,
			result: { chars: 0, truncated: false, digest: '0'.repeat(64) },
		},
	};
	const records = [record];
	if (options.laterRecord) {
		// A later delegation for the same task owns the working tree now.
		records.push({
			...record,
			correlationId: 'child-later-1',
			subagentSessionId: 'child-later-1',
			callID: 'call-later-1',
			status: 'running',
			updatedAt: Date.now() - 1_000,
			terminalResult: undefined as never,
		});
	}
	fs.writeFileSync(
		path.join(directory, '.swarm', 'background-delegations.jsonl'),
		records.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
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
	if (options.openRoundId) {
		await transitionTaskWorkflowEvidence(directory, taskId, {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 2,
			transitionId: options.openRoundId,
		});
	}
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'dispatch_no_mutation',
		agentType: 'coder',
		expectedGeneration: 2,
		transitionId: `background-coder-terminal:${options.bookedEventId ?? terminalEventId}`,
		// Settles a round that is NOT open, so an open round survives booking.
		...(options.openRoundId
			? { context: { settlesCoderDispatchId: 'coder:never-opened' } }
			: {}),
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

	test('an error terminal over real in-scope work also reconciles', async () => {
		await buildTerminalBookingWedge('9.3', {
			withInScopeChange: true,
			terminalStatus: 'error',
		});

		await report(PASS_PAYLOAD, { sessionTaskId: '9.3' });

		const snapshot = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, '9.3'),
		);
		expect(snapshot.state).toBe('pre_check_passed');
		expect(snapshot.lastOutcome).toBe('stage_a_passed');
	});

	test('a FAILING gate never reconciles — no accepted mutation is credited on a red run', async () => {
		await buildTerminalBookingWedge('9.4', { withInScopeChange: true });
		const failPayload = JSON.stringify({
			...JSON.parse(PASS_PAYLOAD),
			gates_passed: false,
		});

		await report(failPayload, { sessionTaskId: '9.4' });

		// Reconciliation is gated on verdict.kind === 'pass': a red gate must
		// leave the booking untouched (no STAGE A RECONCILED advisory, no
		// reconcile transition, no accepted mutation credited).
		const session = ensureAgentSession('architect');
		expect(
			session.pendingAdvisoryMessages?.some((m) =>
				m.includes('STAGE A RECONCILED'),
			),
		).not.toBe(true);
		const evidence = await readTaskEvidence(directory, '9.4');
		expect(JSON.stringify(evidence)).not.toContain(
			'background-coder-reconcile:',
		);
		const snapshot = getTaskWorkflowSnapshot(evidence);
		expect(snapshot.lastOutcome).not.toBe('stage_a_passed');
	});

	describe('negatives: the workflow stays idle and never reaches stage_a_passed', () => {
		const cases: Array<{
			name: string;
			options: Parameters<typeof buildTerminalBookingWedge>[1];
		}> = [
			{
				name: 'a cancelled terminal (deliberate abort) does not reconcile',
				options: { withInScopeChange: true, terminalStatus: 'cancelled' },
			},
			{
				name: 'a rejected terminal does not reconcile',
				options: { withInScopeChange: true, terminalStatus: 'rejected' },
			},
			{
				name: 'a booked eventId that matches no record terminal does not reconcile',
				options: {
					withInScopeChange: true,
					bookedEventId: 'bgc1:some-other-terminal',
				},
			},
			{
				name: 'a record without taskChangeContext does not reconcile',
				options: { withInScopeChange: true, withTaskChangeContext: false },
			},
			{
				name: 'a later delegation record for the task blocks reconciliation',
				options: { withInScopeChange: true, laterRecord: true },
			},
			{
				name: 'a change only outside the declared scope does not reconcile',
				options: { withInScopeChange: false, outOfScopeOnly: true },
			},
		];
		for (const [index, { name, options }] of cases.entries()) {
			test(name, async () => {
				const taskId = `9.${10 + index}`;
				await buildTerminalBookingWedge(taskId, options);

				await report(PASS_PAYLOAD, { sessionTaskId: taskId });

				const snapshot = getTaskWorkflowSnapshot(
					await readTaskEvidence(directory, taskId),
				);
				expect(snapshot.state).toBe('idle');
				expect(snapshot.lastOutcome).toBe('dispatch_no_mutation');
				expect(snapshot.lastOutcome).not.toBe('stage_a_passed');
				const session = ensureAgentSession('architect');
				expect(
					session.pendingAdvisoryMessages?.some((m) =>
						m.includes('STAGE A RECONCILED'),
					),
				).not.toBe(true);
			});
		}
	});

	describe('#4202 AC4: the reconcile names the coder dispatch it settles', () => {
		async function openRoundAfterReconcile(
			taskId: string,
			openRoundId: string,
		): Promise<string | undefined> {
			await buildTerminalBookingWedge(taskId, {
				withInScopeChange: true,
				openRoundId,
			});
			// Fixture control: the round is open and the booking is the tail.
			const seeded = getTaskWorkflowSnapshot(
				await readTaskEvidence(directory, taskId),
			);
			expect(seeded.openCoderDispatchId).toBe(openRoundId);
			expect(seeded.lastTransitionId).toStartWith('background-coder-terminal:');

			await report(PASS_PAYLOAD, { sessionTaskId: taskId });

			const snapshot = getTaskWorkflowSnapshot(
				await readTaskEvidence(directory, taskId),
			);
			expect(snapshot.state).toBe('pre_check_passed');
			return snapshot.openCoderDispatchId;
		}

		test('the open round that IS the reconciled record call is cleared', async () => {
			expect(
				await openRoundAfterReconcile('9.20', 'coder:call-terminal-1'),
			).toBeUndefined();
		});

		test('a different open coder round is left untouched', async () => {
			expect(await openRoundAfterReconcile('9.21', 'coder:other-round')).toBe(
				'coder:other-round',
			);
		});
	});
});
