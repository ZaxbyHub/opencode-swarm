import * as fs from 'node:fs';
import * as path from 'node:path';

export interface SeedRecord {
	correlationId: string;
	subagentSessionId: string;
	normalizedAgent: string;
	swarmPrefixedAgent: string;
	planTaskId: string | null;
	/** Defaults to planTaskId; pass null explicitly for an absent evidence id. */
	evidenceTaskId?: string | null;
	status: string;
}

/** Append one background-delegation ledger row (fixed timestamps, no clock). */
export function seedDelegationRecord(directory: string, e: SeedRecord): void {
	const line = JSON.stringify({
		schemaVersion: 3,
		correlationId: e.correlationId,
		jobId: null,
		subagentSessionId: e.subagentSessionId,
		parentSessionId: 'architect-parent',
		callID: `call-${e.correlationId}`,
		normalizedAgent: e.normalizedAgent,
		swarmPrefixedAgent: e.swarmPrefixedAgent,
		planTaskId: e.planTaskId,
		evidenceTaskId:
			e.evidenceTaskId === undefined ? e.planTaskId : e.evidenceTaskId,
		status: e.status,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_060_000,
	});
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	fs.appendFileSync(
		path.join(directory, '.swarm', 'background-delegations.jsonl'),
		`${line}\n`,
	);
}

/** Seed a test_engineer round for the given plan task. */
export function seedTeRound(
	directory: string,
	sessionId: string,
	taskId: string | null,
	status = 'running',
	evidenceTaskId?: string | null,
): void {
	seedDelegationRecord(directory, {
		correlationId: `te-${sessionId}`,
		subagentSessionId: sessionId,
		normalizedAgent: 'test_engineer',
		swarmPrefixedAgent: 'astra_test_engineer',
		planTaskId: taskId,
		evidenceTaskId,
		status,
	});
}
