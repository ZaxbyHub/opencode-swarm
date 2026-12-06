/** Regression for issue #3927 AC5: old snapshots remain readable without restoring deleted fields. */
import { beforeEach, describe, expect, it } from 'bun:test';
import { rehydrateState } from '../../../src/session/snapshot-reader';
import type { SnapshotData } from '../../../src/session/snapshot-writer';
import { resetSwarmState, swarmState } from '../../../src/state';

describe('legacy snapshot fallback fields — #3927 AC5', () => {
	beforeEach(() => resetSwarmState());
	it('rehydrates a legacy session and drops its retired fallback fields', async () => {
		const legacySession = {
			agentName: 'architect',
			lastToolCallTime: 1,
			lastAgentEventTime: 1,
			delegationActive: false,
			model_fallback_index: 1,
			modelFallbackExhausted: true,
		};
		const snapshot = {
			version: 3,
			writtenAt: 1,
			toolAggregates: {},
			activeAgent: {},
			delegationChains: {},
			agentSessions: { 'legacy-session': legacySession },
		} as unknown as SnapshotData;
		await expect(rehydrateState(snapshot)).resolves.toEqual({ applied: true });
		const restored = swarmState.agentSessions.get(
			'legacy-session',
		) as unknown as Record<string, unknown>;
		expect(restored).toBeDefined();
		expect(Object.hasOwn(restored, 'model_fallback_index')).toBe(false);
		expect(Object.hasOwn(restored, 'modelFallbackExhausted')).toBe(false);
	});
});
