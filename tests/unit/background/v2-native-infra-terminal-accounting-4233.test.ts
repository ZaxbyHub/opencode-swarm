/**
 * Issues #4233/#4248: a real OpenCode v2 background failure has two durable
 * signals: the parent's synthetic subagent error and the child's typed
 * provider.internal 503 failure. The synthetic error must carry infra
 * classification into the terminal ledger so a later terminal replay does not
 * charge the content retry budget. Legacy terminals without the optional flag
 * retain the prior content-failure behavior.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	type BackgroundTerminalResult,
	claimTerminalResult,
	findByCorrelationId,
	type RecordPendingInput,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import {
	mapV2EventToV1,
	mapV2NativeSubagentCompletion,
} from '../../../src/host/v2/events';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PARENT = 'ses_retry_parent4233';
const CHILD = 'ses_retry_child4233';
const TASK = '1.4233';

let directory = '';
let cleanup = (): void => {};

function pendingInput(): RecordPendingInput {
	return {
		correlationId: CHILD,
		jobId: 'job-retry-4233',
		subagentSessionId: CHILD,
		parentSessionId: PARENT,
		callID: 'call-retry-4233',
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: TASK,
		evidenceTaskId: TASK,
		taskChangeContext: {
			declaredFiles: ['src/retry-4233.ts'],
			workflowGeneration: 0,
			baseline: {
				directory,
				gitHead: null,
				dirtyHash: null,
				changedFiles: [],
				prHeadSha: null,
				scope: TASK,
			},
		},
	};
}

function inboxErrorEvent(error: string) {
	return {
		type: 'session.inbox.enqueued',
		data: {
			sessionID: PARENT,
			item: {
				type: 'synthetic',
				payload: {
					metadata: { source: 'subagent', childID: CHILD, state: 'error' },
					text:
						'<subagent sessionID="' +
						CHILD +
						'" state="error">\n' +
						error +
						'\n</subagent>',
				},
			},
		},
	};
}

async function workflow() {
	return getTaskWorkflowSnapshot(await readTaskEvidence(directory, TASK));
}

function storedErrorTerminal(error: string, transientProviderClass = false) {
	const result = {
		error,
		chars: error.length,
		truncated: false,
		digest: createHash('sha256').update(error).digest('hex'),
		...(transientProviderClass
			? {
					terminalErrorClass: {
						kind: 'provider' as const,
						category: 'provider.transient',
					},
				}
			: {}),
	};
	const terminal = {
		eventId: 'stored-error-terminal-4233',
		status: 'error' as const,
		recordedAt: 1,
		result,
	};
	return terminal as BackgroundTerminalResult;
}

beforeEach(() => {
	resetSwarmState();
	({ dir: directory, cleanup } = createSafeTestDir('v2-infra-terminal-4233-'));
	fs.mkdirSync(path.join(directory, '.git'), { recursive: true });
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
});

afterEach(() => {
	resetSwarmState();
	cleanup();
});

describe('v2 native background provider terminal retry accounting (#4233/#4248 AC2+AC3)', () => {
	test('verified host inbox error is infra-classified and consumes no content retry', async () => {
		const input = pendingInput();
		await recordPendingDelegation(directory, input);
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});

		// Preserving control: the typed child failure keeps its provider.internal
		// / 503 payload through the v2-to-v1 adapter. This test exercises it
		// separately; infra classification below relies on the verified native
		// error notice and does not infer from a disconnected typed event.
		const typedFailure = mapV2EventToV1({
			type: 'session.execution.failed',
			data: {
				sessionID: CHILD,
				error: {
					type: 'provider.internal',
					status: 503,
					message: 'Service Unavailable',
				},
			},
		});
		expect(typedFailure).toMatchObject({
			type: 'session.error',
			properties: {
				sessionID: CHILD,
				error: {
					type: 'provider.internal',
					status: 503,
					message: 'Service Unavailable',
				},
			},
		});

		// session.inbox.enqueued is not a generic v1 event. The production pump
		// parses it, checks the host-verified child-to-parent binding, and bridges
		// it into the observer's synthetic completion shape.
		const mapped = mapV2NativeSubagentCompletion(
			inboxErrorEvent('Service Unavailable'),
			(child) => (child === CHILD ? PARENT : undefined),
		);
		expect(mapped).toMatchObject({
			type: 'message.part.updated',
			properties: {
				part: { type: 'text', synthetic: true, sessionID: PARENT },
			},
		});
		await observer.event({ event: mapped });

		const stored = findByCorrelationId(directory, CHILD);
		expect(stored?.terminalResult).toMatchObject({
			status: 'error',
			result: {
				terminalErrorClass: {
					kind: 'provider',
					category: 'provider.transient',
				},
			},
		});
		expect((await workflow()).retryCount).toBe(0);
	});

	test('stored terminal re-drive honors an explicit transient provider class', async () => {
		const input = pendingInput();
		await recordPendingDelegation(directory, input);
		const terminal = storedErrorTerminal('Service Unavailable', true);
		expect(
			await claimTerminalResult(directory, input.correlationId, terminal),
		).not.toBeNull();
		const stored = findByCorrelationId(directory, CHILD);
		expect(stored?.terminalResult).toMatchObject({
			status: 'error',
			result: {
				terminalErrorClass: {
					kind: 'provider',
					category: 'provider.transient',
				},
			},
		});

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.reconcilePending(stored!);
		expect((await workflow()).retryCount).toBe(0);
	});

	test('legacy stored terminal without a provider class still counts', async () => {
		const input = pendingInput();
		await recordPendingDelegation(directory, input);
		const terminal = storedErrorTerminal('Service Unavailable');
		expect(
			await claimTerminalResult(directory, input.correlationId, terminal),
		).not.toBeNull();
		const stored = findByCorrelationId(directory, input.correlationId);
		expect(stored?.terminalResult).toBeDefined();
		expect(stored?.terminalResult?.result).not.toHaveProperty(
			'terminalErrorClass',
		);
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.reconcilePending(stored!);
		expect((await workflow()).retryCount).toBe(1);
	});

	test('legacy v1 host-authored transient error keeps its established exemption', async () => {
		const input = pendingInput();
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
						sessionID: PARENT,
						text:
							'<task id="' +
							CHILD +
							'" state="error">\\n' +
							'<task_error>Service Unavailable</task_error>\\n</task>',
					},
				},
			},
		});
		expect((await workflow()).retryCount).toBe(0);
	});

	test('error completion without host error text still consumes content retry', async () => {
		const input = pendingInput();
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
						sessionID: PARENT,
						text:
							'<task id="' +
							CHILD +
							'" state="error">\\n' +
							'<task_result>Service Unavailable</task_result>\\n</task>',
					},
				},
			},
		});
		expect((await workflow()).retryCount).toBe(1);
	});
});
