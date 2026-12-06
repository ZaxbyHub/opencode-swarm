import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../src/config/schema.js';
import { createGuardrailsHooks } from '../../../src/hooks/guardrails/index.js';
import { getScopedModelSelectionSnapshot } from '../../../src/models/model-override-state.js';
import {
	advanceSessionFallbackSelection,
	resetTaskModelRoutingStateForTests,
} from '../../../src/models/task-model-routing.js';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state.js';

const config: GuardrailsConfig = {
	enabled: true,
	max_tool_calls: 200,
	max_duration_minutes: 30,
	max_repetitions: 10,
	max_consecutive_errors: 5,
	warning_threshold: 0.75,
	idle_timeout_minutes: 60,
};

async function setup(sessionID: string) {
	const hooks = createGuardrailsHooks('/test/project', config);
	const session = ensureAgentSession(sessionID, 'coder');
	swarmState.activeAgent.set(sessionID, 'coder');
	await hooks.toolBefore(
		{ tool: 'Task', sessionID, callID: 'init' } as never,
		{ args: { subagent_type: 'coder', prompt: 'setup' } } as never,
	);
	expect(
		advanceSessionFallbackSelection({
			sessionID,
			role: 'coder',
			primaryModel: 'anthropic/model-x',
			fallbackModels: ['openai/model-y', 'openai/model-z'],
		}).fallbackIndex,
	).toBe(1);
	return { hooks, session };
}

describe('guardrails provider-source boundary (#2103)', () => {
	function resetTestState() {
		resetSwarmState();
		resetTaskModelRoutingStateForTests();
	}
	beforeEach(resetTestState);
	afterEach(resetTestState);

	for (const quoted of [
		'rate limit 429',
		'503 temporarily unavailable',
		'quota exceeded',
		'context length exceeded',
		'content filter',
	]) {
		test(`tool output cannot advance model fallback: ${quoted}`, async () => {
			const sessionID = `session-${quoted.slice(0, 4)}`;
			const { hooks, session } = await setup(sessionID);
			const before = getScopedModelSelectionSnapshot();
			expect(before).toHaveLength(1);
			await hooks.toolAfter(
				{ tool: 'bash', sessionID, callID: 'call' } as never,
				{
					output: quoted,
					error: 'command failed',
					metadata: { exit: 2 },
				} as never,
			);
			expect(Object.values(session.windows)[0]?.consecutiveErrors).toBe(1);
			expect(getScopedModelSelectionSnapshot()).toEqual(before);
			expect(session.pendingAdvisoryMessages?.join('\n') ?? '').not.toContain(
				'MODEL FALLBACK',
			);
		});
	}

	test('a later successful exact tool action resets its local error state', async () => {
		const sessionID = 'session-success';
		const { hooks, session } = await setup(sessionID);
		const window = Object.values(session.windows)[0];
		await hooks.toolAfter(
			{ tool: 'bash', sessionID, callID: 'failure' } as never,
			{ output: 'failed', error: 'failed', metadata: { exit: 2 } } as never,
		);
		expect(window?.consecutiveErrors).toBe(1);
		await hooks.toolAfter(
			{ tool: 'bash', sessionID, callID: 'success' } as never,
			{ output: 'ok', metadata: { exit: 0 } } as never,
		);
		expect(window?.consecutiveErrors).toBe(0);
	});
});
