/** Regression for issue #3927 AC2: the first post-rehydrate comparison consumes the resume check. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { GuardrailsConfig } from '../../../src/config/schema';
import { createGuardrailsHooks } from '../../../src/hooks/guardrails';
import { isGuidanceCarrier } from '../../../src/hooks/system-guidance-carrier';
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
		info?: unknown;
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
function assistant(sessionID: string, modelID: string, created = 2) {
	return {
		info: {
			role: 'assistant' as const,
			sessionID,
			agent: 'architect',
			providerID: 'anthropic',
			modelID,
			time: { created },
		},
		parts: [{ type: 'text' as const, text: 'ok' }],
	};
}

describe('model divergence — #3927 AC2 resume advisory disarm', () => {
	beforeEach(() => {
		directory = canonicalMkdtemp('divergence-resume-');
		resetSwarmState();
	});
	afterEach(() => removeTreeWithRetry(directory));
	it('does not call a later deliberate model switch a change across resume', async () => {
		const session = ensureAgentSession('resume-disarm', 'architect');
		swarmState.activeAgent.set('resume-disarm', 'architect');
		session.sessionRehydratedAt = 1;
		session.lastObservedModel = 'anthropic/model-x';
		const hooks = createGuardrailsHooks(directory, guardrailsConfig);
		const unchanged = [assistant('resume-disarm', 'model-x')];
		await hooks.messagesTransform({}, { messages: unchanged });
		expect(advisoryText(unchanged)).not.toContain(
			'MODEL CHANGED ACROSS RESUME',
		);
		const initialComparisonDone = session.resumeModelAdvisoryDone;
		const switched = [assistant('resume-disarm', 'model-y')];
		await hooks.messagesTransform({}, { messages: switched });
		expect(advisoryText(switched)).not.toContain('MODEL CHANGED ACROSS RESUME');
		expect(initialComparisonDone).toBe(true);
	});

	it('establishes a baseline only once when the snapshot had no model observation', async () => {
		const sessionID = 'resume-with-no-baseline';
		const session = ensureAgentSession(sessionID, 'architect');
		session.sessionRehydratedAt = 1;
		swarmState.activeAgent.set(sessionID, 'architect');
		const hooks = createGuardrailsHooks(directory, guardrailsConfig);

		const initial = [assistant(sessionID, 'model-x')];
		await hooks.messagesTransform({}, { messages: initial });
		expect(advisoryText(initial)).not.toContain('MODEL CHANGED ACROSS RESUME');
		expect(session.lastObservedModel).toBe('anthropic/model-x');
		expect(session.resumeModelAdvisoryDone).toBe(true);

		const switched = [assistant(sessionID, 'model-y')];
		await hooks.messagesTransform({}, { messages: switched });
		expect(advisoryText(switched)).not.toContain('MODEL CHANGED ACROSS RESUME');
	});

	it.each([
		['model-x', 'model-y', false],
		['model-y', 'model-x', true],
	] as const)('compares the first resumed model %s and records the latest %s', async (firstModel, lastModel, changed) => {
		const sessionID = 'resume-history-model-switch';
		const session = ensureAgentSession(sessionID, 'architect');
		swarmState.activeAgent.set(sessionID, 'architect');
		session.sessionRehydratedAt = 1;
		session.lastObservedModel = 'anthropic/model-x';
		const hooks = createGuardrailsHooks(directory, guardrailsConfig);
		const history = [
			assistant(sessionID, firstModel, 2),
			assistant(sessionID, lastModel, 3),
		];

		await hooks.messagesTransform({}, { messages: history });

		expect(advisoryText(history).includes('MODEL CHANGED ACROSS RESUME')).toBe(
			changed,
		);
		expect(session.resumeModelAdvisoryDone).toBe(true);
		expect(session.lastObservedModel).toBe(`anthropic/${lastModel}`);
	});
});
