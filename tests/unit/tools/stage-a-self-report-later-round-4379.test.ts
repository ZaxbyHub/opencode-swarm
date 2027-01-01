/**
 * #4379 (P4): which other record of a task stops the Stage A repair of a coder
 * round that was settled wrongly. Before the fix a newer `updatedAt` decided. A
 * notice lease raises `updatedAt`, so the notice of an older, finished round
 * refused a correct repair, and a lease on the round itself hid a newer round.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { reportToolSideStageA } from '../../../src/tools/stage-a-self-report';
import { fixtureGit } from '../../helpers/fixture-git';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const TASK = '4.1';
const ROUND = 'ses-round';
const DISPATCHED = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;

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
			files_scanned: 1,
			incomplete_files: 0,
			incomplete_paths: [],
		},
	},
	sast_scan: { ran: true, duration_ms: 1, result: { verdict: 'pass' } },
	quality_budget: { ran: false, duration_ms: 0 },
});

/** Minutes relative to the dispatch of the round under repair. */
interface OtherRecord {
	agent: string;
	status: string;
	created: number;
	updated: number;
	/** End of the run; omitted while the run is open. */
	finished?: number;
}

describe('#4379: the record that stops a Stage A repair', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('stage-a-later-round-'));
	});

	afterEach(() => {
		resetSwarmState();
		closeAllProjectDbs();
		cleanup();
	});

	function delegation(child: string, other: OtherRecord) {
		const at = (minutes: number): number => DISPATCHED + minutes * MINUTE;
		return {
			schemaVersion: 3,
			correlationId: child,
			jobId: null,
			subagentSessionId: child,
			parentSessionId: 'architect-parent',
			callID: `call-${child}`,
			normalizedAgent: other.agent,
			swarmPrefixedAgent: other.agent,
			planTaskId: TASK,
			evidenceTaskId: TASK,
			status: other.status,
			createdAt: at(other.created),
			updatedAt: at(other.updated),
			...(other.finished === undefined
				? {}
				: {
						terminalResult: {
							eventId: `bgc1:${child}`,
							status: 'completed',
							recordedAt: at(other.finished),
							result: { chars: 0, truncated: false, digest: '0'.repeat(64) },
						},
					}),
		};
	}

	/**
	 * A round that ran from minute 0 to minute 10, changed a file in its scope and
	 * was booked as `dispatch_no_mutation`, beside one other record of the task.
	 */
	async function repairWith(
		other: OtherRecord,
		roundUpdated = 10,
	): Promise<boolean> {
		for (const args of [
			['init', '-b', 'main'],
			['config', 'user.email', 't@example.com'],
			['config', 'user.name', 'Tests'],
		]) {
			fixtureGit(directory, args, 5_000);
		}
		const file = path.join(directory, 'feature.ts');
		fs.writeFileSync(file, 'export const v = 1;\n');
		fixtureGit(directory, ['add', 'feature.ts'], 5_000);
		fixtureGit(directory, ['commit', '-m', 'fixture'], 5_000);
		const baseline = captureWorkspaceSnapshot(directory);
		fs.writeFileSync(file, 'export const v = 2;\n');
		const round = {
			...delegation(ROUND, {
				agent: 'coder',
				status: 'consumed',
				created: 0,
				updated: roundUpdated,
				finished: 10,
			}),
			taskChangeContext: { baseline, declaredFiles: ['feature.ts'] },
		};
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		fs.writeFileSync(
			path.join(directory, '.swarm', 'background-delegations.jsonl'),
			`${[round, delegation('ses-other', other)].map((r) => JSON.stringify(r)).join('\n')}\n`,
		);
		await transitionTaskWorkflowEvidence(directory, TASK, {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: `background-coder:${ROUND}`,
		});

		ensureAgentSession('architect').currentTaskId = TASK;
		await reportToolSideStageA({
			sessionID: 'architect',
			directory,
			serializedResult: PASS_PAYLOAD,
			files: undefined,
			toolCallId: 'self:4379',
		});
		const snapshot = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, TASK),
		);
		return snapshot.lastOutcome === 'stage_a_passed';
	}

	test('the late notice of an older, finished round does not refuse the repair', async () => {
		const other = { agent: 'coder', status: 'consumed', created: -20 };
		expect(await repairWith({ ...other, finished: -10, updated: 30 })).toBe(
			true,
		);
	});

	test('a newer round refuses the repair, also when a lease made the repaired round look newer', async () => {
		const other = { agent: 'coder', status: 'consumed', created: 11 };
		expect(await repairWith({ ...other, finished: 12, updated: 12 }, 30)).toBe(
			false,
		);
	});

	test('a round with the same dispatch time refuses the repair', async () => {
		const other = { agent: 'coder', status: 'consumed', created: 0 };
		expect(await repairWith({ ...other, finished: 5, updated: 5 })).toBe(false);
	});

	test('a closed record without a terminal result refuses the repair by its last update', async () => {
		const other = { agent: 'docs', status: 'consumed', created: -5 };
		expect(await repairWith({ ...other, updated: 15 })).toBe(false);
	});

	for (const agent of ['test_engineer', 'docs', 'designer']) {
		test(`an older ${agent} run that finished after the round refuses the repair`, async () => {
			const other = { agent, status: 'consumed', created: -5 };
			expect(
				await repairWith({ ...other, finished: 15, updated: 15 }, 30),
			).toBe(false);
		});

		test(`an older ${agent} run that is still open refuses the repair`, async () => {
			const other = { agent, status: 'running', created: -5, updated: -5 };
			expect(await repairWith(other)).toBe(false);
		});
	}

	test('an older finished round whose ingestion must be retried is not an open run', async () => {
		const other = { agent: 'docs', status: 'ingestion_error', created: -20 };
		expect(await repairWith({ ...other, finished: -10, updated: 30 })).toBe(
			true,
		);
	});
});
