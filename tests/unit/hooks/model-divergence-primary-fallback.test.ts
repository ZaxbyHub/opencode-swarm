/** Regression for issue #3927 AC1: primary-session fallback must suppress the config-vs-UI note. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { getAgentConfigs } from '../../../src/agents/index';
import type { PluginConfig } from '../../../src/config';
import type { GuardrailsConfig } from '../../../src/config/schema';
import { createGuardrailsHooks } from '../../../src/hooks/guardrails';
import { isGuidanceCarrier } from '../../../src/hooks/system-guidance-carrier';
import {
	advanceSessionFallbackSelection,
	resetTaskModelRoutingStateForTests,
} from '../../../src/models/task-model-routing';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';

import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

let directory: string;

const guardrailsConfig: GuardrailsConfig = {
	enabled: true,
	max_tool_calls: 200,
	max_duration_minutes: 30,
	idle_timeout_minutes: 60,
	max_repetitions: 10,
	max_consecutive_errors: 5,
	warning_threshold: 0.75,
	profiles: undefined,
};
function advisoryText(
	messages: Array<{
		info?: { id?: string };
		parts?: Array<{ type?: string; text?: unknown }>;
	}>,
): string {
	return messages
		.filter((message) => isGuidanceCarrier(message))
		.flatMap((message) => message.parts ?? [])
		.filter((part) => part.type === 'text')
		.map((part) => String(part.text ?? ''))
		.join('\n');
}

describe('model divergence — #3927 AC1 primary fallback', () => {
	beforeEach(() => {
		directory = canonicalMkdtemp('divergence-fallback-');
		resetSwarmState();
		resetTaskModelRoutingStateForTests();
	});
	afterEach(() => {
		resetTaskModelRoutingStateForTests();
		removeTreeWithRetry(directory);
	});

	it('suppresses MODEL CONFIG NOTE after the architect advances from X to fallback Y', async () => {
		const configured = 'anthropic/model-x';
		const fallback = 'openai/model-y';
		const advanced = advanceSessionFallbackSelection({
			sessionID: 'primary-fallback',
			role: 'architect',
			primaryModel: configured,
			fallbackModels: [fallback],
		});
		expect(advanced.accepted).toBe(true);
		expect(advanced.modelString).toBe(fallback);
		const config = {
			agents: { architect: { model: configured } },
		} as unknown as PluginConfig;
		getAgentConfigs(config);
		const session = ensureAgentSession('primary-fallback', 'architect');
		swarmState.activeAgent.set('primary-fallback', 'architect');
		const messages = [
			{
				info: {
					role: 'assistant' as const,
					sessionID: 'primary-fallback',
					providerID: 'openai',
					modelID: 'model-y',
				},
				parts: [{ type: 'text' as const, text: 'ok' }],
			},
		];
		const hooks = createGuardrailsHooks(
			directory,
			undefined,
			guardrailsConfig,
			undefined,
			undefined,
			undefined,
			() => ({
				role: 'architect',
				primaryModel: configured,
				fallbackModels: [fallback],
			}),
		);
		await hooks.messagesTransform({}, { messages });
		expect(advisoryText(messages)).not.toContain('MODEL CONFIG NOTE');
		expect(session.configModelAdvisoryDone).toBeUndefined();
	});
});
