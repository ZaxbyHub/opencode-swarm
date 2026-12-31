import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	findByCorrelationId,
	recordPendingDelegation,
} from '../../src/background/pending-delegations';
import { drainKnowledgeInjectionWrites } from '../../src/hooks/knowledge-injector';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../src/state';
import {
	bootKnowledgeHost,
	createKnowledgeProject,
} from '../helpers/knowledge-real-host';
import { safeRmRecursive } from '../helpers/safe-test-dir';

function textOf(messages: Array<{ parts: Array<{ text?: string }> }>): string {
	return messages
		.flatMap((message) => message.parts)
		.map((part) => part.text ?? '')
		.join('\n');
}

describe('durable background advisory delivery', () => {
	let directory = '';

	beforeEach(() => {
		resetSwarmState();
		directory = createKnowledgeProject();
	});

	afterEach(async () => {
		await drainKnowledgeInjectionWrites(directory);
		resetSwarmState();
		safeRmRecursive(directory);
	});

	test('text that comes back in a later request delivers after one offer', async () => {
		const plugin = await bootKnowledgeHost(directory, {
			hooks: { background_subagents: true },
		});
		const session = ensureAgentSession('parent', 'architect', directory);
		swarmState.activeAgent.set('parent', 'architect');
		await recordPendingDelegation(directory, {
			correlationId: 'explorer-session',
			jobId: 'explorer-job',
			subagentSessionId: 'explorer-session',
			parentSessionId: 'parent',
			callID: 'explorer-call',
			normalizedAgent: 'explorer',
			swarmPrefixedAgent: 'explorer',
			planTaskId: null,
			evidenceTaskId: null,
		});

		await plugin.hooks.event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'parent',
						text:
							'<task id="explorer-session" state="completed">\n' +
							'<task_result>done</task_result>\n</task>',
					},
				},
			},
		});
		expect(
			findByCorrelationId(directory, 'explorer-session')?.advisoryInbox?.state,
		).toBe('pending');
		// 2026-12-03: the session queue is no longer the delivery vehicle for
		// durable advisories (the durable transform injects them directly), so
		// the completion event leaves the queue empty.
		expect(session.pendingAdvisoryMessages).toHaveLength(0);

		const output = {
			messages: [
				{
					info: {
						role: 'user',
						agent: 'architect',
						sessionID: 'parent',
					},
					parts: [{ type: 'text', text: 'continue' }],
				},
			],
		};
		await plugin.hooks['experimental.chat.messages.transform']({}, output);

		const deliveredText = output.messages
			.flatMap((message) => message.parts)
			.map((part) => part.text ?? '')
			.join('\n');
		expect(deliveredText).toContain('[BACKGROUND COMPLETION');
		expect(deliveredText).toContain('explorer task unknown completed');
		expect(session.pendingAdvisoryMessages).toEqual([]);
		expect(
			findByCorrelationId(directory, 'explorer-session')?.advisoryInbox?.state,
		).toBe('pending');

		// A host that stores the injected text gives a receipt: the same array
		// again. Current hosts do not; see index-background-advisory-offers-4331.
		await plugin.hooks['experimental.chat.messages.transform']({}, output);
		expect(
			findByCorrelationId(directory, 'explorer-session')?.advisoryInbox?.state,
		).toBe('delivered');
	});

	test('2026-12-03 field incident: injects WITHOUT an in-memory agentSessions entry', async () => {
		// The incident arc (session 4cf2e1b2): a v2-host main session whose
		// seeding events were never observed by the plugin process has NO
		// agentSessions entry — the old injection path (session queue +
		// guardrails architect drain) silently dropped every durable advisory
		// and the parent only learned of lost verdicts by polling
		// check_gate_status. The durable record itself proves the session is a
		// swarm parent; the direct injection must deliver regardless.
		const plugin = await bootKnowledgeHost(directory, {
			hooks: { background_subagents: true },
		});
		// NOTE: deliberately NO ensureAgentSession('orphan-parent', …) — the
		// session state does not exist, exactly like the incident session.
		expect(swarmState.agentSessions.get('orphan-parent')).toBeUndefined();
		await recordPendingDelegation(directory, {
			correlationId: 'orphan-child',
			jobId: 'orphan-job',
			subagentSessionId: 'orphan-child',
			parentSessionId: 'orphan-parent',
			callID: 'orphan-call',
			normalizedAgent: 'test_engineer',
			swarmPrefixedAgent: 'test_engineer',
			planTaskId: '3.21',
			evidenceTaskId: '3.21',
		});

		await plugin.hooks.event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'orphan-parent',
						text:
							'<task id="orphan-child" state="completed">\n' +
							'<task_result>[TESTED] | 3.21 | PASS | ok</task_result>\n</task>',
					},
				},
			},
		});
		const record = findByCorrelationId(directory, 'orphan-child');
		expect(record?.advisoryInbox?.state).toBe('pending');
		expect(record?.advisoryInbox?.message).toContain('test_engineer task 3.21');

		// This terminal has two notices, and one request carries one of them. The
		// host rebuilds the messages from its history, without injected text.
		const request = async () => {
			const output = {
				messages: [
					{
						info: {
							role: 'user',
							// No agent classification either — the incident session was
							// never identified as the architect in memory.
							sessionID: 'orphan-parent',
						},
						parts: [{ type: 'text', text: 'status?' }],
					},
				],
			};
			await plugin.hooks['experimental.chat.messages.transform']({}, output);
			// The injected block rides a user-role guidance carrier (the #2526
			// host contract), not a role:'system' entry.
			const carrier = output.messages.find(
				(message) =>
					typeof message.info?.id === 'string' &&
					message.info.id.startsWith('swarm-guidance:background-advisories'),
			);
			expect(carrier?.info?.role).toBe('user');
			return textOf(output.messages);
		};
		// Oldest first: the pipeline notice was stored before the completion.
		expect(await request()).toContain('[PIPELINE]');
		const deliveredText = await request();
		expect(deliveredText).toContain('[ADVISORIES]');
		expect(deliveredText).toContain('[BACKGROUND COMPLETION');
		expect(deliveredText).toContain('test_engineer task 3.21');
		// One offer is not delivery; the second one is (#4331).
		expect(
			findByCorrelationId(directory, 'orphan-child')?.advisoryInbox?.state,
		).toBe('pending');
		await request();
		await request();
		expect(
			findByCorrelationId(directory, 'orphan-child')?.advisoryInbox?.state,
		).toBe('delivered');
	});

	test('a parent session with a non-architect identity still receives its advisories', async () => {
		// The guardrails drain discards non-transient advisories for
		// non-architect sessions; the direct injection must not inherit that
		// classification dependency.
		const plugin = await bootKnowledgeHost(directory, {
			hooks: { background_subagents: true },
		});
		ensureAgentSession('build-parent', 'build', directory);
		swarmState.activeAgent.set('build-parent', 'build');
		await recordPendingDelegation(directory, {
			correlationId: 'build-child',
			jobId: 'build-job',
			subagentSessionId: 'build-child',
			parentSessionId: 'build-parent',
			callID: 'build-call',
			normalizedAgent: 'reviewer',
			swarmPrefixedAgent: 'reviewer',
			planTaskId: '1.1',
			evidenceTaskId: '1.1',
		});

		await plugin.hooks.event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'build-parent',
						text:
							'<task id="build-child" state="completed">\n' +
							'<task_result>[REVIEWED] | 1.1 | APPROVED | fine</task_result>\n</task>',
					},
				},
			},
		});
		let deliveredText = '';
		for (let turn = 0; turn < 2; turn += 1) {
			const output = {
				messages: [
					{
						info: {
							role: 'user',
							agent: 'build',
							sessionID: 'build-parent',
						},
						parts: [{ type: 'text', text: 'continue' }],
					},
				],
			};
			await plugin.hooks['experimental.chat.messages.transform']({}, output);
			deliveredText += textOf(output.messages);
		}
		expect(deliveredText).toContain('reviewer task 1.1');
	});
});
