/**
 * #4168: the completion gate must not block the tool calls of a gate round
 * that is STILL RUNNING for the awaiting task.
 *
 * Live shape (2026-12-12, task 3.6.1, route 2xR+2xTE): the T1 round's pass
 * receipt completed the required set mid-round, the gate armed at
 * `tests_run`, and the still-running T2 round's execution tools (shell,
 * swarm_command, knowledge_receipt) were denied with
 * TASK_COMPLETION_GATE_VIOLATION — the 2026-11-25 dispatch allowance's own
 * dispatch became a trap. The fix exempts EXECUTION tool calls whose calling
 * session is an ACTIVE ('pending'/'running') gate-agent delegation record for
 * exactly the awaiting task (plan or evidence id). update_task_status,
 * save_plan, declare_scope and Task dispatch stay on their own narrowing rules.
 *
 * Pins: the exemption, its boundaries (coder, terminal/rejected/
 * ingestion_error, other task, no session id, uncertain store) and the
 * excluded mutators. Hook wiring lives in the sibling -hook-4168 test.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	type RecordPendingInput,
	readDelegationsDetailedForDecisions,
	recordPendingDelegationDetailed,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs, getProjectDb } from '../../../src/db/project-db';
import { canRunWhileTaskAwaitsCompletion } from '../../../src/hooks/delegation-gate';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';
import {
	type SeedRecord,
	seedDelegationRecord,
	seedTeRound,
} from './_inflight-round-4168-helpers';

let directory: string;

beforeEach(() => {
	directory = canonicalMkdtemp('completion-inflight-4168-');
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
});

afterEach(() => {
	closeAllProjectDbs();
	fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
});

const seedRecord = (e: SeedRecord) => seedDelegationRecord(directory, e);

function decide(
	tool: string,
	sessionID?: string,
	requestedTaskId: string | null = null,
	args: Record<string, unknown> = {},
): boolean {
	return canRunWhileTaskAwaitsCompletion({
		directory,
		normalizedTool: tool,
		args,
		awaitingTaskId: '1.1',
		requestedTaskId,
		...(sessionID !== undefined ? { sessionID } : {}),
	});
}

describe('completion gate in-flight gate-round exemption (#4168)', () => {
	test('an active test_engineer round for the awaiting task keeps its execution tools', () => {
		seedTeRound(directory, 'ses-te-live', '1.1');
		// The exact tools the field round lost mid-protocol.
		expect(decide('shell', 'ses-te-live')).toBe(true);
		expect(decide('swarm_command', 'ses-te-live')).toBe(true);
		expect(decide('knowledge_receipt', 'ses-te-live')).toBe(true);
	});

	test('an active reviewer round qualifies the same way (both Stage-B roles)', () => {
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

	test('a coder round for the awaiting task stays blocked', () => {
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

	test('a terminal (completed) gate round loses the exemption', () => {
		seedTeRound(directory, 'ses-te-done', '1.1', 'completed');
		expect(decide('shell', 'ses-te-done')).toBe(false);
	});

	test('rejected and ingestion_error rounds are not active and do not qualify', () => {
		seedTeRound(directory, 'ses-rejected', '1.1', 'rejected');
		seedTeRound(directory, 'ses-ingerr', '1.1', 'ingestion_error');
		expect(decide('shell', 'ses-rejected')).toBe(false);
		expect(decide('shell', 'ses-ingerr')).toBe(false);
	});

	test('a gate round for a different task does not qualify', () => {
		seedTeRound(directory, 'ses-te-other', '2.2');
		expect(decide('shell', 'ses-te-other')).toBe(false);
	});

	test('an evidenceTaskId-only match qualifies (plan id absent or different)', () => {
		seedTeRound(directory, 'ses-ev-only', null, 'running', '1.1');
		seedTeRound(directory, 'ses-ev-diff', '9.9', 'running', '1.1');
		expect(decide('shell', 'ses-ev-only')).toBe(true);
		expect(decide('shell', 'ses-ev-diff')).toBe(true);
	});

	test('a planTaskId-only match qualifies (evidence id absent)', () => {
		seedTeRound(directory, 'ses-plan-only', '1.1', 'running', null);
		expect(decide('shell', 'ses-plan-only')).toBe(true);
	});

	test('callers without a session id keep the pre-#4168 verdicts', () => {
		seedTeRound(directory, 'ses-te-live-2', '1.1');
		// No session id: the exemption cannot apply, shell stays blocked —
		// and the read-only allowlist keeps working independent of it.
		expect(decide('shell')).toBe(false);
		expect(decide('read')).toBe(true);
	});

	test('an uncertain delegation store keeps the block (fail closed)', async () => {
		const input = (id: string, updatedAt: number) =>
			({
				correlationId: id,
				jobId: null,
				subagentSessionId: id,
				parentSessionId: 'architect-parent',
				callID: `call-${id}`,
				normalizedAgent: 'test_engineer',
				swarmPrefixedAgent: 'astra_test_engineer',
				planTaskId: '1.1',
				evidenceTaskId: '1.1',
				generation: 1,
				updatedAt,
			}) as RecordPendingInput;
		await recordPendingDelegationDetailed(directory, input('ses-te-unc', 1000));
		expect(decide('shell', 'ses-te-unc')).toBe(true);
		// Drift a second row (unknown vocabulary) so the decision-grade read
		// converts the skip set into 'uncertain'.
		await recordPendingDelegationDetailed(directory, input('ses-drift', 2000));
		const db = getProjectDb(directory);
		const row = db
			.query<{ payload: string }, [string]>(
				`SELECT payload FROM coordination_state
				 WHERE namespace = 'background.pending-delegation' AND entity_key = ?`,
			)
			.get('ses-drift');
		if (!row) throw new Error('seed failed: coordination row missing');
		const payload = JSON.parse(row.payload) as Record<string, unknown>;
		payload.status = 'error';
		payload.result = {
			chars: 1,
			truncated: false,
			digest: 'a'.repeat(64),
			workflowLaneFailureClass: 'vocabulary-from-a-newer-release',
		};
		payload.completedAt = 2000;
		db.run(
			`UPDATE coordination_state SET status = 'error', payload = ?
			 WHERE namespace = 'background.pending-delegation' AND entity_key = ?`,
			[JSON.stringify(payload), 'ses-drift'],
		);
		expect(readDelegationsDetailedForDecisions(directory).status).toBe(
			'uncertain',
		);
		expect(decide('shell', 'ses-te-unc')).toBe(false);
	});

	test('plan/status/dispatch mutators are not newly allowed from an exempt session', () => {
		seedTeRound(directory, 'ses-te-mut', '1.1');
		const cases: Array<[string, string | null, Record<string, unknown>]> = [
			['update_task_status', '2.2', { task_id: '2.2', status: 'completed' }],
			['save_plan', null, {}],
			['declare_scope', null, {}],
			['task', null, { subagent_type: 'coder' }],
			['Task', '2.2', { subagent_type: 'reviewer', task_id: '2.2' }],
		];
		for (const [tool, requested, args] of cases) {
			const without = decide(tool, undefined, requested, args);
			const withSession = decide(tool, 'ses-te-mut', requested, args);
			expect([tool, withSession]).toEqual([tool, without]);
			expect(withSession).toBe(false);
		}
	});
});
