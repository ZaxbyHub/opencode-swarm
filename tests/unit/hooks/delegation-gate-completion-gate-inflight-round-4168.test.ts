/**
 * #4168: the completion gate must not block the tool calls of a gate round
 * that is STILL RUNNING for the awaiting task.
 *
 * Live shape (2026-12-12, task 3.6.1, route 2xR+2xTE): the T1 round's pass
 * receipt completed the required set mid-round, the gate armed at
 * `tests_run`, and the still-running T2 round's execution tools (shell,
 * swarm_command, knowledge_receipt) were denied with
 * TASK_COMPLETION_GATE_VIOLATION — the 2026-11-25 dispatch allowance's own
 * dispatch became a trap. The fix exempts tool calls whose calling session
 * is an ACTIVE (non-terminal) gate-agent delegation record for exactly the
 * awaiting task.
 *
 * Pins: the exemption itself, and the four boundaries — coder rounds stay
 * blocked (post-verification mutation prohibition untouched), terminal
 * rounds lose the exemption, rounds for a different task do not qualify,
 * and callers without a session id keep the pre-#4168 verdicts.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canRunWhileTaskAwaitsCompletion } from '../../../src/hooks/delegation-gate';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

let directory: string;

beforeEach(() => {
	directory = canonicalMkdtemp('completion-inflight-4168-');
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
});

afterEach(() => {
	fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
});

function seedRecord(entry: {
	correlationId: string;
	subagentSessionId: string;
	normalizedAgent: string;
	swarmPrefixedAgent: string;
	planTaskId: string;
	status: string;
}): void {
	const line = JSON.stringify({
		schemaVersion: 3,
		correlationId: entry.correlationId,
		jobId: null,
		subagentSessionId: entry.subagentSessionId,
		parentSessionId: 'architect-parent',
		callID: `call-${entry.correlationId}`,
		normalizedAgent: entry.normalizedAgent,
		swarmPrefixedAgent: entry.swarmPrefixedAgent,
		planTaskId: entry.planTaskId,
		evidenceTaskId: entry.planTaskId,
		status: entry.status,
		createdAt: Date.now() - 120_000,
		updatedAt: Date.now() - 60_000,
	});
	fs.appendFileSync(
		path.join(directory, '.swarm', 'background-delegations.jsonl'),
		`${line}\n`,
	);
}

function decide(
	tool: string,
	sessionID?: string,
	requestedTaskId: string | null = null,
): boolean {
	return canRunWhileTaskAwaitsCompletion({
		directory,
		normalizedTool: tool,
		args: {},
		awaitingTaskId: '1.1',
		requestedTaskId,
		...(sessionID !== undefined ? { sessionID } : {}),
	});
}

describe('completion gate in-flight gate-round exemption (#4168)', () => {
	test('an active test_engineer round for the awaiting task keeps its execution tools', async () => {
		seedRecord({
			correlationId: 'te-live-1',
			subagentSessionId: 'ses-te-live',
			normalizedAgent: 'test_engineer',
			swarmPrefixedAgent: 'astra_test_engineer',
			planTaskId: '1.1',
			status: 'running',
		});

		// The exact tools the field round lost mid-protocol.
		expect(decide('shell', 'ses-te-live')).toBe(true);
		expect(decide('swarm_command', 'ses-te-live')).toBe(true);
		expect(decide('knowledge_receipt', 'ses-te-live')).toBe(true);
	});

	test('an active reviewer round qualifies the same way (both Stage-B roles)', async () => {
		seedRecord({
			correlationId: 'rev-live-1',
			subagentSessionId: 'ses-rev-live',
			normalizedAgent: 'reviewer',
			swarmPrefixedAgent: 'astra_reviewer',
			planTaskId: '1.1',
			status: 'pending',
		});
		expect(decide('shell', 'ses-rev-live')).toBe(true);
	});

	test('a coder round for the awaiting task stays blocked', async () => {
		seedRecord({
			correlationId: 'coder-live-1',
			subagentSessionId: 'ses-coder-live',
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'astra_coder',
			planTaskId: '1.1',
			status: 'running',
		});
		// The post-verification mutation prohibition is untouched.
		expect(decide('shell', 'ses-coder-live')).toBe(false);
		expect(decide('write', 'ses-coder-live')).toBe(false);
	});

	test('a terminal gate round loses the exemption', async () => {
		seedRecord({
			correlationId: 'te-done-1',
			subagentSessionId: 'ses-te-done',
			normalizedAgent: 'test_engineer',
			swarmPrefixedAgent: 'astra_test_engineer',
			planTaskId: '1.1',
			status: 'completed',
		});
		expect(decide('shell', 'ses-te-done')).toBe(false);
	});

	test('a gate round for a different task does not qualify', async () => {
		seedRecord({
			correlationId: 'te-other-1',
			subagentSessionId: 'ses-te-other',
			normalizedAgent: 'test_engineer',
			swarmPrefixedAgent: 'astra_test_engineer',
			planTaskId: '2.2',
			status: 'running',
		});
		expect(decide('shell', 'ses-te-other')).toBe(false);
	});

	test('callers without a session id keep the pre-#4168 verdicts', async () => {
		seedRecord({
			correlationId: 'te-live-2',
			subagentSessionId: 'ses-te-live-2',
			normalizedAgent: 'test_engineer',
			swarmPrefixedAgent: 'astra_test_engineer',
			planTaskId: '1.1',
			status: 'running',
		});
		// No session id: the exemption cannot apply, shell stays blocked —
		// and the read-only allowlist keeps working independent of it.
		expect(decide('shell')).toBe(false);
		expect(decide('read')).toBe(true);
	});
});
