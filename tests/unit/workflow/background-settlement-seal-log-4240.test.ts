import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	buildBackgroundCompletionEventId,
	claimCoderSettlement,
	claimTerminalResult,
	findLatestSettledBackgroundCoderSettlement,
	type RecordPendingInput,
	recordPendingDelegation,
	updateCoderSettlement,
} from '../../../src/background/pending-delegations';
import { resolveHiveDataDir } from '../../../src/knowledge/hive-paths';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock, type Restore } from '../../helpers/test-clock.js';

// #4240 R21: the seal-log indeterminate-state guard. Kept in its own file
// because the sibling head-reject file is at the 500-line test-file cap.
let directory = '';
let cleanupProject = (): void => {};
let restoreClock: Restore;

beforeEach(() => {
	restoreClock = freezeClock({ fixedNow: Date.now() });
	resetSwarmState();
	({ dir: directory, cleanup: cleanupProject } = createSafeTestDir(
		'bg-settlement-seal-log-',
	));
	fs.mkdirSync(path.join(directory, '.git'));
});

afterEach(() => {
	restoreClock();
	resetSwarmState();
	cleanupProject();
});

async function seedClaimedBackgroundRound(taskId: string): Promise<{
	correlationId: string;
	eventId: string;
}> {
	const correlationId = `ses-bg-${taskId}`;
	const input: RecordPendingInput = {
		correlationId,
		jobId: null,
		subagentSessionId: correlationId,
		parentSessionId: 'ses-arch-bg',
		callID: `call-bg-${taskId}`,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'astra_coder',
		planTaskId: taskId,
		evidenceTaskId: taskId,
		taskChangeContext: {
			declaredFiles: ['src/credit.ts'],
			baseline: {
				directory,
				gitHead: 'b8c8890c1dbe828089be9f378e418950fcdd5c91',
				dirtyHash: 'clean',
				changedFiles: [],
				prHeadSha: null,
				scope: taskId,
			},
			workflowGeneration: 0,
		},
	};
	const recorded = await recordPendingDelegation(directory, input);
	expect(recorded).not.toBeNull();
	const eventId = buildBackgroundCompletionEventId({
		correlationId,
		jobId: null,
		status: 'completed',
		resultDigest: 'digest',
	});
	const terminal = await claimTerminalResult(directory, correlationId, {
		eventId,
		status: 'completed',
		recordedAt: Date.now(),
		result: { chars: 14, truncated: false, digest: 'digest' },
	});
	expect(terminal).not.toBeNull();
	const claim = await claimCoderSettlement(directory, correlationId, eventId);
	expect(claim?.disposition).toBe('claimed');
	return { correlationId, eventId };
}

function findSettlementHead(): string {
	const headDir = path.join(resolveHiveDataDir(), 'stage-b-evidence-heads');
	for (const name of fs.readdirSync(headDir)) {
		if (!name.endsWith('.json')) continue;
		const file = path.join(headDir, name);
		const head = JSON.parse(fs.readFileSync(file, 'utf8')) as {
			binding?: { projectRoot?: string; recordFamily?: string };
		};
		if (
			head.binding?.projectRoot === fs.realpathSync(directory) &&
			head.binding.recordFamily === 'background-coder-settlement'
		) {
			return file;
		}
	}
	throw new Error('settlement head not found');
}

// The durable seal log (#4240 R18) for this fixture's project root.
function settlementSealLogFile(): string {
	const rootTag = createHash('sha256')
		.update(fs.realpathSync(directory))
		.digest('hex')
		.slice(0, 16);
	return path.join(
		resolveHiveDataDir(),
		'stage-b-settlement-seal-log',
		`${rootTag}.jsonl`,
	);
}

describe('background settlement seal-log indeterminate state (R21/R22)', () => {
	test('an existing but unreadable seal log fails closed', async () => {
		const taskId = '4240.10';
		const { correlationId, eventId } = await seedClaimedBackgroundRound(taskId);
		// Make the seal-log path an existing directory: the log is present but
		// unreadable, so its state is indeterminate — not a proven absence.
		fs.mkdirSync(path.dirname(settlementSealLogFile()), { recursive: true });
		fs.mkdirSync(settlementSealLogFile());
		// The settle crashes at the seal-log append (EISDIR): a live 'intent'
		// marker, no head, and an indeterminate log.
		const crashed = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		expect(crashed).toBeNull();
		// The retry must NOT authorize recovery from the surviving intent: an
		// indeterminate log is not proof that no seal was logged.
		const retried = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		expect(retried?.coderSettlement?.state).toBe('settled');
		expect(() => findSettlementHead()).toThrow();
		expect(
			findLatestSettledBackgroundCoderSettlement(directory, taskId),
		).toEqual({ status: 'ok', settlement: null });
	});

	test('R22: a malformed later log line fails closed', async () => {
		const taskId = '4240.11';
		const { correlationId, eventId } = await seedClaimedBackgroundRound(taskId);
		// A clean settle logs the valid seal entry and consumes the marker.
		const settled = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		expect(settled?.coderSettlement?.state).toBe('settled');
		// Append a malformed line AFTER the valid entry: the latest seal for the
		// correlation is now indeterminate.
		fs.appendFileSync(settlementSealLogFile(), '{not-json\n');
		// Lose the head. Neither proof branch may authorize: the log-proof branch
		// fails closed on the malformed line, and the intent-only branch sees an
		// indeterminate log (and a consumed marker).
		fs.unlinkSync(findSettlementHead());
		const retried = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		expect(retried?.coderSettlement?.state).toBe('settled');
		expect(() => findSettlementHead()).toThrow();
		expect(
			findLatestSettledBackgroundCoderSettlement(directory, taskId),
		).toEqual({ status: 'ok', settlement: null });
	});
});
