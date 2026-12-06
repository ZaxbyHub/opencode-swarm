/**
 * Source review regressions for issue #3927.
 * Exercises pre-resume history timestamps and exact architect fallback scope via the real guardrails hook.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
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
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PRIMARY_MODEL = 'anthropic/model-x';
const FALLBACK_MODEL = 'openai/model-y';
const { dir: TEST_DIRECTORY, cleanup: cleanupTestDirectory } =
	createSafeTestDir('model-divergence-review-');
afterAll(cleanupTestDirectory);

function guardrailsConfig(): GuardrailsConfig {
	return {
		enabled: true,
		max_tool_calls: 200,
		max_duration_minutes: 30,
		idle_timeout_minutes: 60,
		max_repetitions: 10,
		max_consecutive_errors: 5,
		warning_threshold: 0.75,
		profiles: undefined,
	};
}
function setArchitectConfig(): void {
	getAgentConfigs({
		agents: { architect: { model: PRIMARY_MODEL } },
	} as unknown as PluginConfig);
}
function session(sessionID: string) {
	const current = ensureAgentSession(sessionID, 'local_architect');
	swarmState.activeAgent.set(sessionID, 'local_architect');
	return current;
}
function assistant(
	sessionID: string,
	modelID: string,
	created: number | undefined,
) {
	return {
		info: {
			role: 'assistant' as const,
			sessionID,
			providerID: modelID === 'model-y' ? 'openai' : 'anthropic',
			modelID,
			...(created === undefined ? {} : { time: { created } }),
		},
		parts: [{ type: 'text' as const, text: 'ok' }],
	};
}
function userPrompt(
	sessionID: string,
	created: number,
	agent: string | null = 'local_architect',
) {
	return {
		info: {
			role: 'user' as const,
			sessionID,
			...(agent ? { agent } : {}),
			time: { created },
		},
		parts: [{ type: 'text' as const, text: 'Continue.' }],
	};
}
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
type ResolvedAgentFallback = {
	role: string;
	swarmID?: string;
	primaryModel?: string;
	fallbackModels: readonly string[];
} | null;
function resolveArchitectFallback(
	fallbackModels: readonly string[] = [FALLBACK_MODEL],
): (agentName: string) => ResolvedAgentFallback {
	return (agentName) => {
		expect(agentName).toBe('local_architect');
		return {
			role: 'architect',
			swarmID: 'local',
			primaryModel: PRIMARY_MODEL,
			fallbackModels,
		};
	};
}
function hooksWithCurrentArchitectFallback(
	resolveAgentFallback: (agentName: string) => ResolvedAgentFallback,
) {
	return createGuardrailsHooks(
		TEST_DIRECTORY,
		guardrailsConfig(),
		undefined,
		undefined,
		undefined,
		undefined,
		resolveAgentFallback,
	);
}

beforeEach(() => {
	resetSwarmState();
	resetTaskModelRoutingStateForTests();
	setArchitectConfig();
});

describe('model divergence source-review regressions (#3927)', () => {
	it.each([
		50,
		undefined,
	])('keeps the resume comparison armed for historical assistant time %s', async (createdAt) => {
		const sessionID = 'resume-history-window';
		const current = session(sessionID);
		current.sessionRehydratedAt = 100;
		current.lastObservedModel = PRIMARY_MODEL;
		const hooks = hooksWithCurrentArchitectFallback(() => null);
		const preResumeHistory = [
			assistant(sessionID, 'model-x', createdAt),
			userPrompt(sessionID, 120),
		];
		await hooks.messagesTransform({}, { messages: preResumeHistory });
		expect(current.resumeModelAdvisoryDone).toBeUndefined();
		expect(advisoryText(preResumeHistory)).not.toContain(
			'MODEL CHANGED ACROSS RESUME',
		);
		const postResumeHistory = [
			assistant(sessionID, 'model-x', createdAt),
			userPrompt(sessionID, 120),
			{
				...assistant(sessionID, 'model-y', 150),
				info: {
					...assistant(sessionID, 'model-y', 150).info,
					agent: 'local_architect',
				},
			},
		];
		await hooks.messagesTransform({}, { messages: postResumeHistory });
		expect(advisoryText(postResumeHistory)).toContain(
			'MODEL CHANGED ACROSS RESUME',
		);
		expect(current.resumeModelAdvisoryDone).toBe(true);
	});

	it('does not let a same-session fallback for another role suppress the architect config note', async () => {
		const sessionID = 'fallback-other-role';
		expect(
			advanceSessionFallbackSelection({
				sessionID,
				role: 'coder',
				swarmID: 'local',
				primaryModel: PRIMARY_MODEL,
				fallbackModels: [FALLBACK_MODEL],
			}).fallbackIndex,
		).toBeGreaterThan(0);
		const resolvedNames: string[] = [];
		const hooks = hooksWithCurrentArchitectFallback((agentName) => {
			resolvedNames.push(agentName);
			return resolveArchitectFallback()(agentName);
		});
		session(sessionID);
		const messages = [
			userPrompt(sessionID, 100, 'local_coder'),
			assistant(sessionID, 'model-y', 200),
			userPrompt(sessionID, 210, null),
		];
		await hooks.messagesTransform({}, { messages });
		expect(resolvedNames).toContain('local_architect');
		expect(advisoryText(messages)).toContain('MODEL CONFIG NOTE');
	});

	it('does not let a same-session fallback for another swarm suppress the architect config note', async () => {
		const sessionID = 'fallback-other-swarm';
		expect(
			advanceSessionFallbackSelection({
				sessionID,
				role: 'architect',
				swarmID: 'mega',
				primaryModel: PRIMARY_MODEL,
				fallbackModels: [FALLBACK_MODEL],
			}).fallbackIndex,
		).toBeGreaterThan(0);
		const hooks = hooksWithCurrentArchitectFallback(resolveArchitectFallback());
		session(sessionID);
		const messages = [
			assistant(sessionID, 'model-y', 200),
			userPrompt(sessionID, 210),
		];
		await hooks.messagesTransform({}, { messages });
		expect(advisoryText(messages)).toContain('MODEL CONFIG NOTE');
	});

	it('does not let a stale model-chain signature suppress the architect config note', async () => {
		const sessionID = 'fallback-stale-chain';
		expect(
			advanceSessionFallbackSelection({
				sessionID,
				role: 'architect',
				swarmID: 'local',
				primaryModel: PRIMARY_MODEL,
				fallbackModels: [FALLBACK_MODEL],
			}).fallbackIndex,
		).toBeGreaterThan(0);
		const hooks = hooksWithCurrentArchitectFallback(
			resolveArchitectFallback(['openai/model-z']),
		);
		session(sessionID);
		const messages = [
			assistant(sessionID, 'model-y', 200),
			userPrompt(sessionID, 210),
		];
		await hooks.messagesTransform({}, { messages });
		expect(advisoryText(messages)).toContain('MODEL CONFIG NOTE');
	});

	it.each([
		['assistant agent', 'local_coder', true],
		['parent user agent', 'local_coder', false],
		['parent user swarm', 'mega_architect', false],
		['an unresolved parent agent', null, false],
	] as const)('waits for the current architect response when history relates via %s', async (label, previousAgent, explicit) => {
		const sessionID = `resume-agent-${label}`;
		const current = session(sessionID);
		current.sessionRehydratedAt = 100;
		current.lastObservedModel = PRIMARY_MODEL;
		const hooks = hooksWithCurrentArchitectFallback(() => null);
		const previousPrompt = userPrompt(sessionID, 120, previousAgent);
		const previousResponse = assistant(sessionID, 'model-y', 140);
		const currentPrompt = userPrompt(sessionID, 150);
		const history = [
			{
				...previousPrompt,
				info: { ...previousPrompt.info, id: 'previous-user' },
			},
			{
				...previousResponse,
				info: {
					...previousResponse.info,
					parentID: 'previous-user',
					...(explicit ? { agent: previousAgent } : {}),
				},
			},
			{
				...currentPrompt,
				info: { ...currentPrompt.info, id: 'architect-user' },
			},
		];
		const first = [...history];
		await hooks.messagesTransform({}, { messages: first });
		expect(advisoryText(first)).not.toContain('MODEL CHANGED ACROSS RESUME');
		expect(advisoryText(first)).not.toContain('MODEL CONFIG NOTE');
		expect(current.resumeModelAdvisoryDone).toBeUndefined();
		expect(current.lastObservedModel).toBe(PRIMARY_MODEL);

		const response = assistant(sessionID, 'model-y', 160);
		const second = [
			...history,
			{
				...response,
				info: {
					...response.info,
					parentID: 'architect-user',
					...(explicit ? { agent: 'local_architect' } : {}),
				},
			},
		];
		await hooks.messagesTransform({}, { messages: second });
		expect(advisoryText(second)).toContain('MODEL CHANGED ACROSS RESUME');
		expect(current.resumeModelAdvisoryDone).toBe(true);
	});

	it('defers the resume comparison and config note until the response is attributable', async () => {
		const sessionID = 'resume-with-unattributed-response';
		const current = session(sessionID);
		current.sessionRehydratedAt = 100;
		current.lastObservedModel = PRIMARY_MODEL;
		const hooks = hooksWithCurrentArchitectFallback(() => null);
		const response = assistant(sessionID, 'model-y', 140);
		const first = [response];
		await hooks.messagesTransform({}, { messages: first });
		expect(advisoryText(first)).not.toContain('MODEL CHANGED ACROSS RESUME');
		expect(advisoryText(first)).not.toContain('MODEL CONFIG NOTE');
		expect(current.resumeModelAdvisoryDone).toBeUndefined();
		expect(current.configModelAdvisoryDone).toBeUndefined();
		expect(current.lastObservedModel).toBe(PRIMARY_MODEL);

		const second = [
			{ ...response, info: { ...response.info, agent: 'local_architect' } },
		];
		await hooks.messagesTransform({}, { messages: second });
		expect(advisoryText(second)).toContain('MODEL CHANGED ACROSS RESUME');
		expect(advisoryText(second)).toContain('MODEL CONFIG NOTE');
		expect(current.resumeModelAdvisoryDone).toBe(true);
		expect(current.configModelAdvisoryDone).toBe(true);
		expect(current.lastObservedModel).toBe(FALLBACK_MODEL);
	});

	it('preserves model advisories while the cached role cannot deliver them', async () => {
		const sessionID = 'architect-advisory-pending';
		const current = session(sessionID);
		current.sessionRehydratedAt = 100;
		current.lastObservedModel = PRIMARY_MODEL;
		swarmState.activeAgent.set(sessionID, 'local_coder');
		const hooks = hooksWithCurrentArchitectFallback(() => null);
		const prompt = userPrompt(sessionID, 120);
		const response = assistant(sessionID, 'model-y', 150);
		const history = [
			{ ...prompt, info: { ...prompt.info, id: 'architect-user' } },
			{ ...response, info: { ...response.info, parentID: 'architect-user' } },
		];
		const skipped = [...history];
		await hooks.messagesTransform({}, { messages: skipped });
		expect(advisoryText(skipped)).not.toContain('MODEL CHANGED ACROSS RESUME');
		expect(current.resumeModelAdvisoryDone).toBeUndefined();
		expect(current.configModelAdvisoryDone).toBeUndefined();
		expect(current.lastObservedModel).toBe(PRIMARY_MODEL);

		swarmState.activeAgent.set(sessionID, 'local_architect');
		const delivered = [...history];
		await hooks.messagesTransform({}, { messages: delivered });
		expect(advisoryText(delivered)).toContain('MODEL CHANGED ACROSS RESUME');
		expect(advisoryText(delivered)).toContain('MODEL CONFIG NOTE');
		expect(current.resumeModelAdvisoryDone).toBe(true);
		expect(current.configModelAdvisoryDone).toBe(true);
	});
});
