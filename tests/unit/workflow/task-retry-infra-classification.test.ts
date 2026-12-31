/**
 * Task retry-circuit infrastructure classification (consumer field series
 * 2026-12-08/09).
 *
 * The retry circuit guards CONTENT quality: a dispatch that produced no
 * accepted mutation because the provider/network died (context.infraFailure,
 * set only by the background completion observer from host-authored
 * <task_error> text) is not a content verdict. Pinned reducer semantics:
 *  - an infra-classified dispatch_no_mutation records history, consumes no
 *    budget, for at most INFRA_EXEMPT_ROUND_LIMIT consecutive rounds;
 *  - beyond the bound it counts like any no-mutation dispatch (the ladder
 *    stays reachable during a persistent outage);
 *  - a content no-mutation / a stage failure resets the streak;
 *  - accepted_mutation + settlementFailed (cancelled-with-diff, empty-scope
 *    mutation, ...) keeps BASE counting: the reducer does not exempt it.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeTaskEvidencePairSync } from '../../../src/evidence/authenticated-file';
import {
	getTaskWorkflowSnapshot,
	INFRA_EXEMPT_ROUND_LIMIT,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

async function snapshot(directory: string, taskId: string) {
	return getTaskWorkflowSnapshot(await readTaskEvidence(directory, taskId));
}

async function noMutation(
	directory: string,
	taskId: string,
	n: number,
	infra: boolean,
) {
	return transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'dispatch_no_mutation',
		agentType: 'coder',
		...(infra ? { context: { infraFailure: true } } : {}),
		expectedGeneration: 0,
		transitionId: `no-mutation-${n}`,
	});
}

describe('task retry circuit infrastructure classification', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('retry-infra-'));
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	});

	afterEach(() => {
		resetSwarmState();
		cleanup();
	});

	test('an infra-classified dispatch records history but consumes no retry budget', async () => {
		await noMutation(directory, '2.1', 1, true);
		expect(await snapshot(directory, '2.1')).toMatchObject({
			retryCount: 0,
			retryHistory: ['dispatch_no_mutation'],
			lastOutcome: 'dispatch_no_mutation',
		});
	});

	test('a content dispatch_no_mutation counts exactly as before', async () => {
		await noMutation(directory, '2.2', 1, false);
		expect(await snapshot(directory, '2.2')).toMatchObject({
			retryCount: 1,
			retryHistory: ['dispatch_no_mutation'],
		});
	});

	test('infra rounds are exempt only up to the bound, then count normally', async () => {
		expect(INFRA_EXEMPT_ROUND_LIMIT).toBe(3);
		for (let i = 1; i <= INFRA_EXEMPT_ROUND_LIMIT; i++) {
			await noMutation(directory, '2.3', i, true);
			expect((await snapshot(directory, '2.3')).retryCount).toBe(0);
		}
		expect((await snapshot(directory, '2.3')).infraExemptStreak).toBe(3);
		await noMutation(directory, '2.3', 4, true);
		expect((await snapshot(directory, '2.3')).retryCount).toBe(1);
		await noMutation(directory, '2.3', 5, true);
		await noMutation(directory, '2.3', 6, true);
		const wf = await snapshot(directory, '2.3');
		expect(wf.retryCount).toBe(3);
		expect(wf.retryHistory).toHaveLength(3);
	});

	test('a content outcome resets the exempt streak; dispatch_attempted preserves it', async () => {
		await noMutation(directory, '2.7', 1, true);
		await noMutation(directory, '2.7', 2, true);
		await transitionTaskWorkflowEvidence(directory, '2.7', {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'attempt-3',
		});
		expect((await snapshot(directory, '2.7')).infraExemptStreak).toBe(2);
		await noMutation(directory, '2.7', 4, false);
		const wf = await snapshot(directory, '2.7');
		expect(wf.infraExemptStreak).toBeUndefined();
		expect(wf.retryCount).toBe(1);
	});

	test('an accepted mutation (success/rotation) resets the exempt streak so the full bound is available again', async () => {
		for (let i = 1; i <= INFRA_EXEMPT_ROUND_LIMIT; i++) {
			await noMutation(directory, '2.10', i, true);
		}
		expect((await snapshot(directory, '2.10')).infraExemptStreak).toBe(
			INFRA_EXEMPT_ROUND_LIMIT,
		);
		await transitionTaskWorkflowEvidence(directory, '2.10', {
			type: 'accepted_mutation',
			agentType: 'coder',
			context: { testEngineerExempt: false },
			expectedGeneration: 0,
			transitionId: 'accepted-after-infra',
		});
		const afterSuccess = await snapshot(directory, '2.10');
		expect(afterSuccess.infraExemptStreak).toBeUndefined();
		expect(afterSuccess.generation).toBe(1);
		// A fresh outage after the success is exempt again (streak restarted at 1,
		// not saturated at the bound): a leaked streak would count on round 1.
		await transitionTaskWorkflowEvidence(directory, '2.10', {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			context: { infraFailure: true },
			expectedGeneration: 1,
			transitionId: 'infra-after-success',
		});
		const wf = await snapshot(directory, '2.10');
		expect(wf.infraExemptStreak).toBe(1);
		expect(wf.retryCount).toBe(afterSuccess.retryCount);
	});

	test('legacy evidence without infraExemptStreak parses and behaves as streak 0', async () => {
		await noMutation(directory, '2.8', 1, true);
		const file = path.join(directory, '.swarm', 'evidence', '2.8.json');
		const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
		delete raw.workflow.infraExemptStreak;
		// #4240: re-seal the authenticated pair after patching the evidence bytes.
		const chainPath = path.join(
			directory,
			'.swarm',
			'evidence',
			'task-gate-requirements',
			'2.8.jsonl',
		);
		writeTaskEvidencePairSync(
			directory,
			'2.8',
			Buffer.from(JSON.stringify(raw)),
			fs.existsSync(chainPath) ? fs.readFileSync(chainPath) : null,
		);
		await noMutation(directory, '2.8', 2, true);
		expect((await snapshot(directory, '2.8')).infraExemptStreak).toBe(1);
	});

	test('mixed sequences count only content failures toward the threshold', async () => {
		await noMutation(directory, '2.4', 1, false);
		await noMutation(directory, '2.4', 2, true);
		await noMutation(directory, '2.4', 3, false);
		expect((await snapshot(directory, '2.4')).retryCount).toBe(2);
		await noMutation(directory, '2.4', 4, false);
		const wf = await snapshot(directory, '2.4');
		expect(wf.retryCount).toBe(3);
		expect(wf.retryHistory).toHaveLength(3);
	});

	test('accepted_mutation with settlementFailed keeps base counting (cancelled-with-diff / empty-scope)', async () => {
		await noMutation(directory, '2.5', 1, false);
		await transitionTaskWorkflowEvidence(directory, '2.5', {
			type: 'accepted_mutation',
			agentType: 'coder',
			context: { testEngineerExempt: false, settlementFailed: true },
			expectedGeneration: 0,
			transitionId: 'accepted-settlement-failed',
		});
		const wf = await snapshot(directory, '2.5');
		expect(wf.retryCount).toBe(2);
		expect(wf.state).toBe('rework_required');
		expect(wf.generation).toBe(1);
		expect(wf.retryHistory).toEqual([
			'dispatch_no_mutation',
			'accepted_mutation_failed',
		]);
	});

	test('infraFailure on accepted_mutation is ignored (only dispatch_no_mutation is exempt)', async () => {
		await transitionTaskWorkflowEvidence(directory, '2.9', {
			type: 'accepted_mutation',
			agentType: 'coder',
			context: {
				testEngineerExempt: false,
				settlementFailed: true,
				infraFailure: true,
			},
			expectedGeneration: 0,
			transitionId: 'accepted-infra-flag',
		});
		expect((await snapshot(directory, '2.9')).retryCount).toBe(1);
	});

	test('accepted_mutation without settlementFailed is unchanged', async () => {
		await transitionTaskWorkflowEvidence(directory, '2.6', {
			type: 'accepted_mutation',
			agentType: 'coder',
			context: { testEngineerExempt: false },
			expectedGeneration: 0,
			transitionId: 'accepted-clean',
		});
		const wf = await snapshot(directory, '2.6');
		expect(wf.retryCount).toBe(0);
		expect(wf.state).toBe('coder_delegated');
		expect(wf.generation).toBe(1);
	});
});
