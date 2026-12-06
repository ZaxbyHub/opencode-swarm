/**
 * Issue #1896 (sub-issue 2): architect/primary model-divergence detection.
 *
 * The architect's model is UI-driven by design (its configured `model` is
 * intentionally stripped), so "config != UI" is the normal state. The genuine
 * defects surfaced here are: (a) a model that SILENTLY changed across an
 * interrupt/resume, and (b) a configured architect model the UI has overridden
 * (expected, but worth one clarifying note). Detection is scoped to the architect
 * session (primary-session fallback is tracked in a separate session-scoped model-override store) and the observed model is
 * persisted through snapshots so the cross-interrupt compare is like-with-like.
 */

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { getAgentConfigs } from '../../../src/agents/index';
import type { PluginConfig } from '../../../src/config';
import type { GuardrailsConfig } from '../../../src/config/schema';
import { createGuardrailsHooks } from '../../../src/hooks/guardrails';
import { isGuidanceCarrier } from '../../../src/hooks/system-guidance-carrier';
import {
	getScopedModelSelectionSnapshot,
	SCOPED_MODEL_OVERRIDE_TTL_MS,
} from '../../../src/models/model-override-state';
import {
	advancePendingTaskModelRoute,
	advanceSessionFallbackSelection,
	bindPendingTaskModelRouteChild,
	registerPendingTaskModelRoute,
	resetTaskModelRoutingStateForTests,
} from '../../../src/models/task-model-routing';
import {
	deserializeAgentSession,
	TRANSIENT_SESSION_FIELDS,
} from '../../../src/session/snapshot-reader';
import { serializeAgentSession } from '../../../src/session/snapshot-writer';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { withFrozenClockAsync } from '../../helpers/test-clock';

const { dir: TEST_DIRECTORY, cleanup: cleanupTestDirectory } =
	createSafeTestDir('model-divergence-');
afterAll(cleanupTestDirectory);

function config(): GuardrailsConfig {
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

function hooksWithPrimaryChain(primaryModel: string, fallbackModel: string) {
	return createGuardrailsHooks(
		TEST_DIRECTORY,
		undefined,
		config(),
		undefined,
		undefined,
		undefined,
		() => ({
			role: 'architect',
			primaryModel,
			fallbackModels: [fallbackModel],
		}),
	);
}

function architectSession(sessionID: string) {
	const s = ensureAgentSession(sessionID, 'architect');
	swarmState.activeAgent.set(sessionID, 'architect');
	return s;
}

function assistantMsg(sessionID: string, modelID: string, providerID?: string) {
	return {
		info: {
			role: 'assistant' as const,
			sessionID,
			agent: 'architect',
			modelID,
			time: { created: 2 },
			...(providerID ? { providerID } : {}),
		},
		parts: [{ type: 'text' as const, text: 'ok' }],
	};
}

// Advisories are QUEUED then injected as a user-role guidance carrier within the
// same transform call (issue #2526 — the host drops role:'system' entries), so
// assert on the resulting carrier text.
function systemText(messages: ReturnType<typeof assistantMsg>[]): string {
	return messages
		.filter((m) => isGuidanceCarrier(m))
		.flatMap((m) => m.parts)
		.filter((p) => p.type === 'text')
		.map((p) => (p as { text: string }).text)
		.join('\n');
}

// ===========================================================================
// 2a — persistence across rehydration
// ===========================================================================

describe('lastObservedModel persistence (#1896)', () => {
	beforeEach(() => {
		resetSwarmState();
		resetTaskModelRoutingStateForTests();
	});

	it('round-trips through serialize -> deserialize', () => {
		const s = architectSession('persist-1');
		s.lastObservedModel = 'anthropic/kimi-k3';
		s.lastObservedProviderID = 'anthropic';
		const back = deserializeAgentSession(serializeAgentSession(s));
		expect(back.lastObservedModel).toBe('anthropic/kimi-k3');
		expect(back.lastObservedProviderID).toBe('anthropic');
	});

	it('is NOT a transient-reset field (survives rehydration)', () => {
		// The whole point: the pre-interrupt observation must survive the interrupt.
		const names = TRANSIENT_SESSION_FIELDS.map((f) => f.name);
		expect(names).not.toContain('lastObservedModel');
		expect(names).not.toContain('lastObservedProviderID');
	});
});

// ===========================================================================
// 2b — advisory behavior (via the guardrails messagesTransform handler)
// ===========================================================================

describe('model-divergence advisories (#1896)', () => {
	beforeEach(() => {
		resetSwarmState();
		resetTaskModelRoutingStateForTests();
	});

	it('fires a one-shot "MODEL CHANGED ACROSS RESUME" when the model silently changed', async () => {
		const hooks = createGuardrailsHooks(TEST_DIRECTORY, config());
		const s = architectSession('sess-resume');
		s.sessionRehydratedAt = 1; // rehydrated
		s.lastObservedModel = 'anthropic/old-model';

		const msgs1 = [assistantMsg('sess-resume', 'new-model', 'anthropic')];
		await hooks.messagesTransform({}, { messages: msgs1 });
		expect(systemText(msgs1)).toContain('MODEL CHANGED ACROSS RESUME');
		expect(s.lastObservedModel).toBe('anthropic/new-model');

		// One-shot: even a further model change does not re-fire this resume advisory.
		const msgs2 = [assistantMsg('sess-resume', 'third-model', 'anthropic')];
		await hooks.messagesTransform({}, { messages: msgs2 });
		expect(systemText(msgs2)).not.toContain('MODEL CHANGED ACROSS RESUME');
	});

	it('does NOT fire the resume advisory while a swarm fallback is in play', async () => {
		const hooks = hooksWithPrimaryChain(
			'anthropic/primary-model',
			'anthropic/fallback-model',
		);
		const s = architectSession('sess-fb');
		s.sessionRehydratedAt = 1;
		expect(
			advanceSessionFallbackSelection({
				sessionID: 'sess-fb',
				role: 'architect',
				primaryModel: 'anthropic/primary-model',
				fallbackModels: ['anthropic/fallback-model'],
			}).modelString,
		).toBe('anthropic/fallback-model');
		s.lastObservedModel = 'anthropic/old-model';

		const msgs = [assistantMsg('sess-fb', 'fallback-model', 'anthropic')];
		await hooks.messagesTransform({}, { messages: msgs });
		expect(systemText(msgs)).not.toContain('MODEL CHANGED ACROSS RESUME');
		expect(s.resumeModelAdvisoryDone).toBe(true);
	});

	it('does NOT fire the resume advisory when the model is unchanged', async () => {
		const hooks = createGuardrailsHooks(TEST_DIRECTORY, config());
		const s = architectSession('sess-same');
		s.sessionRehydratedAt = 1;
		s.lastObservedModel = 'anthropic/same-model';

		const msgs = [assistantMsg('sess-same', 'same-model', 'anthropic')];
		await hooks.messagesTransform({}, { messages: msgs });
		expect(systemText(msgs)).not.toContain('MODEL CHANGED ACROSS RESUME');
	});

	it('fires a one-shot "MODEL CONFIG NOTE" when configured architect model != active model', async () => {
		getAgentConfigs({
			agents: { architect: { model: 'kimi-k3' } },
		} as unknown as PluginConfig);
		const hooks = createGuardrailsHooks(TEST_DIRECTORY, config());
		architectSession('sess-cfg');

		const msgs = [assistantMsg('sess-cfg', 'nemotron-3', 'nvidia')];
		await hooks.messagesTransform({}, { messages: msgs });
		expect(systemText(msgs)).toContain('MODEL CONFIG NOTE');
	});

	it('does NOT fire the config note while a fallback is active (avoids reading a mutated model)', async () => {
		getAgentConfigs({
			agents: { architect: { model: 'kimi-k3' } },
		} as unknown as PluginConfig);
		const hooks = hooksWithPrimaryChain(
			'anthropic/model-x',
			'nvidia/nemotron-3',
		);
		const s = architectSession('sess-cfg-fb');
		expect(
			advanceSessionFallbackSelection({
				sessionID: 'sess-cfg-fb',
				role: 'architect',
				primaryModel: 'anthropic/model-x',
				fallbackModels: ['nvidia/nemotron-3'],
			}).modelString,
		).toBe('nvidia/nemotron-3');

		const msgs = [assistantMsg('sess-cfg-fb', 'nemotron-3', 'nvidia')];
		await hooks.messagesTransform({}, { messages: msgs });
		expect(systemText(msgs)).not.toContain('MODEL CONFIG NOTE');
	});

	it('does NOT fire divergence advisories on a subagent (non-architect) session', async () => {
		const hooks = createGuardrailsHooks(TEST_DIRECTORY, config());
		const s = ensureAgentSession('sess-coder', 'coder');
		swarmState.activeAgent.set('sess-coder', 'coder');
		s.sessionRehydratedAt = 1;
		s.lastObservedModel = 'anthropic/old-model';

		const msgs = [assistantMsg('sess-coder', 'new-model', 'anthropic')];
		await hooks.messagesTransform({}, { messages: msgs });
		expect(systemText(msgs)).not.toContain('MODEL CHANGED');
		// The subagent session's observation is not tracked for divergence.
		expect(s.lastObservedModel).toBe('anthropic/old-model');
	});
});

// ===========================================================================
// 2c — fallback scope, staleness, and non-touching inspection (#3927)
// ===========================================================================

describe('model-divergence fallback scope boundaries (#3927)', () => {
	beforeEach(() => {
		resetSwarmState();
		resetTaskModelRoutingStateForTests();
	});

	it('does NOT suppress the advisory for Task-only fallback state', async () => {
		getAgentConfigs({
			agents: { architect: { model: 'anthropic/model-x' } },
		} as unknown as PluginConfig);
		const hooks = hooksWithPrimaryChain('anthropic/model-x', 'openai/model-y');
		const sessionID = 'task-route-primary';
		registerPendingTaskModelRoute({
			parentSessionID: sessionID,
			invocationID: '42',
			callID: 'task-call',
			role: 'architect',
			actionDigest: 'task-digest',
			agentName: 'architect',
		});
		bindPendingTaskModelRouteChild({
			parentSessionID: sessionID,
			callID: 'task-call',
			childSessionID: 'task-child',
		});
		const advanced = advancePendingTaskModelRoute({
			childSessionID: 'task-child',
			role: 'architect',
			actionDigest: 'task-digest',
			primaryModel: 'anthropic/model-x',
			fallbackModels: ['openai/model-y'],
		});
		expect(advanced?.fallbackIndex).toBeGreaterThan(0);
		architectSession(sessionID);
		const msgs = [assistantMsg(sessionID, 'model-y', 'openai')];
		await hooks.messagesTransform({}, { messages: msgs });
		expect(systemText(msgs)).toContain('MODEL CONFIG NOTE');
	});

	it('does NOT suppress the advisory for a primary fallback belonging to another session', async () => {
		getAgentConfigs({
			agents: { architect: { model: 'anthropic/model-x' } },
		} as unknown as PluginConfig);
		advanceSessionFallbackSelection({
			sessionID: 'fallback-owner',
			role: 'architect',
			primaryModel: 'anthropic/model-x',
			fallbackModels: ['openai/model-y'],
		});
		const hooks = hooksWithPrimaryChain('anthropic/model-x', 'openai/model-y');
		architectSession('different-session');
		const msgs = [assistantMsg('different-session', 'model-y', 'openai')];
		await hooks.messagesTransform({}, { messages: msgs });
		expect(systemText(msgs)).toContain('MODEL CONFIG NOTE');
	});

	it('does NOT suppress the advisory for an expired primary fallback selection', () =>
		withFrozenClockAsync(
			async () => {
				getAgentConfigs({
					agents: { architect: { model: 'anthropic/model-x' } },
				} as unknown as PluginConfig);
				const expiredAt = Date.now() - SCOPED_MODEL_OVERRIDE_TTL_MS - 1;
				advanceSessionFallbackSelection({
					sessionID: 'expired-fallback',
					role: 'architect',
					primaryModel: 'anthropic/model-x',
					fallbackModels: ['openai/model-y'],
					now: expiredAt,
				});
				const hooks = hooksWithPrimaryChain(
					'anthropic/model-x',
					'openai/model-y',
				);
				architectSession('expired-fallback');
				const msgs = [assistantMsg('expired-fallback', 'model-y', 'openai')];
				await hooks.messagesTransform({}, { messages: msgs });
				expect(systemText(msgs)).toContain('MODEL CONFIG NOTE');
			},
			{ fixedNow: 1_700_000_000_000 },
		));

	it('suppresses the advisory without refreshing the fallback TTL timestamp', () =>
		withFrozenClockAsync(
			async () => {
				getAgentConfigs({
					agents: { architect: { model: 'anthropic/model-x' } },
				} as unknown as PluginConfig);
				const sessionID = 'passive-fallback-read';
				advanceSessionFallbackSelection({
					sessionID,
					role: 'architect',
					primaryModel: 'anthropic/model-x',
					fallbackModels: ['openai/model-y'],
					now: Date.now() - 60_000,
				});
				const entryBefore = getScopedModelSelectionSnapshot().find(
					(entry) =>
						entry.key.sessionID === sessionID && entry.key.invocationID === '',
				);
				expect(entryBefore?.fallbackIndex).toBeGreaterThan(0);
				const hooks = hooksWithPrimaryChain(
					'anthropic/model-x',
					'openai/model-y',
				);
				architectSession(sessionID);
				const msgs = [assistantMsg(sessionID, 'model-y', 'openai')];
				await hooks.messagesTransform({}, { messages: msgs });
				expect(systemText(msgs)).not.toContain('MODEL CONFIG NOTE');
				const entryAfter = getScopedModelSelectionSnapshot().find(
					(entry) =>
						entry.key.sessionID === sessionID && entry.key.invocationID === '',
				);
				expect(entryAfter?.updatedAt).toBe(entryBefore?.updatedAt);
			},
			{ fixedNow: 1_700_000_000_000 },
		));
});
