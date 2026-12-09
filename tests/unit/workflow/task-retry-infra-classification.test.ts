/**
 * Task retry-circuit infrastructure classification (consumer field series
 * 2026-12-08/09, tasks 3.10 Teil-2b / R1 / HG1 / HG2+HG3 / Anbindung).
 *
 * The retry circuit guards CONTENT quality: a dispatch that produced no
 * accepted mutation because the provider/network died (ECONNREFUSED,
 * timeouts, 5xx/rate-limit vocabulary) is not a content verdict, and an
 * ACCEPTED mutation whose settlement (the plugin's own landing machinery)
 * failed is not a content rejection. Before this fix both classes consumed
 * the bounded retry budget: five content-clean rounds escalated a task to
 * sounding-board + user-escalation purely on infrastructure failures.
 *
 * These tests pin the reducer semantics:
 *  - infra-classified dispatch_no_mutation records history, consumes no budget;
 *  - content dispatch_no_mutation counts exactly as before;
 *  - repeated infra dispatches never reach the escalation threshold;
 *  - mixed sequences count only the content failures toward the threshold;
 *  - accepted_mutation + settlementFailed keeps state/generation rotation but
 *    consumes no budget (the wedge class);
 *  - accepted_mutation without settlementFailed is unchanged.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	getTaskWorkflowSnapshot,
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

	test('repeated infra dispatches never reach the escalation threshold', async () => {
		for (let i = 1; i <= 4; i++) {
			await noMutation(directory, '2.3', i, true);
		}
		const wf = await snapshot(directory, '2.3');
		expect(wf.retryCount).toBe(0);
		expect(wf.retryHistory).toEqual([
			'dispatch_no_mutation',
			'dispatch_no_mutation',
			'dispatch_no_mutation',
		]);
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

	test('accepted_mutation with settlementFailed rotates generation but consumes no budget (wedge class)', async () => {
		await noMutation(directory, '2.5', 1, false);
		await transitionTaskWorkflowEvidence(directory, '2.5', {
			type: 'accepted_mutation',
			agentType: 'coder',
			context: { testEngineerExempt: false, settlementFailed: true },
			expectedGeneration: 0,
			transitionId: 'accepted-settlement-failed',
		});
		const wf = await snapshot(directory, '2.5');
		expect(wf.retryCount).toBe(1);
		expect(wf.state).toBe('rework_required');
		expect(wf.generation).toBe(1);
		expect(wf.retryHistory).toEqual([
			'dispatch_no_mutation',
			'accepted_mutation_failed',
		]);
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
