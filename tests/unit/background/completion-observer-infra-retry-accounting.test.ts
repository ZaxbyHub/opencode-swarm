/**
 * Completion-observer infra classification of failed coder terminals
 * (consumer field incident 2026-12-09 ~08:45Z: the 3.10 Anbindung round died
 * mid-work with `ECONNREFUSED: Unable to connect` — a provider/network
 * transient — and the failed-coder retry booking consumed the task's bounded
 * retry budget as if the content had been rejected).
 *
 * The observer now classifies the host's terminal error text with the shared
 * provider-error classifier before booking `dispatch_no_mutation`:
 *  - an infra-classified ERROR terminal records the attempt in the retry
 *    history but does not increment retryCount;
 *  - a content ERROR terminal counts exactly as before (issue #2098 parity);
 *  - a CANCELLED terminal keeps counting (classification is error-only);
 *  - only host-authored <task_error> text is classified: <task_result>-only
 *    text, permanent errors (model not found, quota) and content text that
 *    merely contains numbers all keep counting;
 *  - the exemption is bounded (INFRA_EXEMPT_ROUND_LIMIT consecutive rounds).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	findByCorrelationId,
	type RecordPendingInput,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import {
	getTaskWorkflowSnapshot,
	INFRA_EXEMPT_ROUND_LIMIT,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

let taskSeq = 0;

function pendingInput(directory: string): RecordPendingInput {
	const taskId = `1.${++taskSeq}`;
	const child = `child-infra-${taskSeq}`;
	return {
		correlationId: child,
		jobId: `job-${child}`,
		subagentSessionId: child,
		parentSessionId: 'parent',
		callID: `call-${child}`,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: taskId,
		evidenceTaskId: taskId,
		taskChangeContext: {
			declaredFiles: [`src/${child}.ts`],
			workflowGeneration: 0,
			baseline: {
				directory,
				gitHead: null,
				dirtyHash: null,
				changedFiles: [],
				prHeadSha: null,
				scope: taskId,
			},
		},
	};
}

function errorTerminal(child: string, errorText: string) {
	return {
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: 'parent',
					text: `<task id="${child}" state="error">\n<task_error>${errorText}</task_error>\n</task>`,
				},
			},
		},
	};
}

describe('failed coder terminal infra classification (retry budget)', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('bg-infra-retry-'));
		fs.mkdirSync(path.join(directory, '.git'), { recursive: true });
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	});

	afterEach(() => {
		resetSwarmState();
		cleanup();
	});

	for (const [label, errorText] of [
		[
			'ECONNREFUSED',
			'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
		],
		['gateway timeout', 'HTTP 504: gateway timeout while streaming'],
		['rate limit', 'rate limit exceeded (429), retry later'],
		['overloaded', 'The model is overloaded, temporarily unavailable'],
	] as const) {
		test(`${label} terminal records history but consumes no retry budget`, async () => {
			const input = pendingInput(directory);
			await recordPendingDelegation(directory, input);
			const observer = createBackgroundCompletionObserver({
				config: { enabled: true },
				directory,
			});

			await observer.event(errorTerminal(input.subagentSessionId, errorText));
			const wf = getTaskWorkflowSnapshot(
				await readTaskEvidence(directory, input.planTaskId!),
			);
			expect(wf).toMatchObject({
				retryCount: 0,
				lastOutcome: 'dispatch_no_mutation',
			});
			expect(wf.retryHistory).toContain('dispatch_no_mutation');
			expect(findByCorrelationId(directory, input.correlationId)?.status).toBe(
				'error',
			);
		});
	}

	test('a content error terminal still consumes budget (#2098 parity)', async () => {
		const input = pendingInput(directory);
		await recordPendingDelegation(directory, input);
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});

		await observer.event(
			errorTerminal(
				input.subagentSessionId,
				'Stage A pre-check failed: ruff reported 12 violations in src/foo.py',
			),
		);
		const wf = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, input.planTaskId!),
		);
		expect(wf).toMatchObject({
			retryCount: 1,
			lastOutcome: 'dispatch_no_mutation',
		});
	});

	test('a cancelled terminal is not infra-classified and still counts', async () => {
		const input = pendingInput(directory);
		await recordPendingDelegation(directory, input);
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});

		await observer.event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'parent',
						text: `<task id="${input.subagentSessionId}" state="cancelled">\n<task_error>ECONNREFUSED</task_error>\n</task>`,
					},
				},
			},
		});
		const wf = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, input.planTaskId!),
		);
		expect(wf).toMatchObject({
			retryCount: 1,
			lastOutcome: 'dispatch_no_mutation',
		});
	});
	for (const [label, errorText] of [
		['model not found', 'Error: model not found: gpt-9 (404)'],
		['model unavailable', 'Model unavailable: claude-retired'],
		['quota exhausted', 'insufficient credits: 402 payment required'],
		['numbers in prose', 'expected 5000 rows but ruff reported 500 violations'],
	] as const) {
		test(`negative control: ${label} still consumes budget`, async () => {
			const input = pendingInput(directory);
			await recordPendingDelegation(directory, input);
			const observer = createBackgroundCompletionObserver({
				config: { enabled: true },
				directory,
			});
			await observer.event(errorTerminal(input.subagentSessionId, errorText));
			const wf = getTaskWorkflowSnapshot(
				await readTaskEvidence(directory, input.planTaskId!),
			);
			expect(wf.retryCount).toBe(1);
		});
	}

	test('negative control: <task_result>-only error text is never infra-classified', async () => {
		const input = pendingInput(directory);
		await recordPendingDelegation(directory, input);
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'parent',
						text: `<task id="${input.subagentSessionId}" state="error">\n<task_result>ECONNREFUSED: Unable to connect</task_result>\n</task>`,
					},
				},
			},
		});
		const wf = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, input.planTaskId!),
		);
		expect(wf.retryCount).toBe(1);
	});

	test('bound: after INFRA_EXEMPT_ROUND_LIMIT exempt rounds the next infra terminal counts', async () => {
		const taskId = pendingInput(directory).planTaskId!;
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		for (let i = 0; i <= INFRA_EXEMPT_ROUND_LIMIT; i++) {
			const input = {
				...pendingInput(directory),
				planTaskId: taskId,
				evidenceTaskId: taskId,
			};
			await recordPendingDelegation(directory, input);
			await observer.event(
				errorTerminal(
					input.subagentSessionId,
					`ECONNREFUSED: Unable to connect (attempt ${i})`,
				),
			);
			const wf = getTaskWorkflowSnapshot(
				await readTaskEvidence(directory, taskId),
			);
			expect(wf.retryCount).toBe(i < INFRA_EXEMPT_ROUND_LIMIT ? 0 : 1);
		}
	});
});
