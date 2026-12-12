/**
 * #4129 — explicit `agents.<role>.model` pins must reach v2 host agent
 * registration for primary roles (registration half of the family).
 *
 * Base defect: `getAgentConfigs` deletes `model` for every primary agent (a v1
 * "the orchestrator/UI selects the primary model" rule), and the v2
 * registration path consumes that same table, so `mapV1AgentToV2` never sees a
 * pinned primary. Subagents keep their models, which is why only the primary
 * (parent) session showed the symptom.
 *
 * The fix carries explicit pins in the per-owner registration snapshot, applies
 * them in the transform, includes them in refresh change detection, and clears
 * only a model object the plugin itself assigned when a pin disappears.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { buildAgentModelPins } from '../../../../src/config/agent-model';
import { registerV2AgentsAndCommands } from '../../../../src/host/v2/agents-commands';
import {
	cleanupTempDirs,
	makeHarness,
	tableFor,
	trackedMkdtemp,
} from './_agent-model-pin-4129-harness';

afterEach(async () => {
	await cleanupTempDirs();
});

describe('#4129 v2 registration carries explicit agent model pins', () => {
	test('a pinned primary surfaces its pin on the registered v2 agent', async () => {
		const dir = trackedMkdtemp('swarm-4129-pin-');
		const config = {
			agents: { architect: { model: 'acme/pinned-arch' } },
		};
		const table = tableFor(config, dir);
		const h = makeHarness();
		await registerV2AgentsAndCommands(
			h.ctx as never,
			{
				config: async (cfg: Record<string, unknown>) => {
					cfg.agent = table;
				},
				agentModelPins: buildAgentModelPins(
					config as never,
					Object.keys(table),
				),
			} as never,
			dir,
			[],
		);

		expect(h.agent('architect')?.model).toEqual({
			providerID: 'acme',
			id: 'pinned-arch',
		});
	});

	test('an unpinned primary keeps no registered model (host selection preserved)', async () => {
		const dir = trackedMkdtemp('swarm-4129-unpinned-');
		const config = { agents: {} };
		const table = tableFor(config, dir);
		// v1 contract unchanged: the emitted table never carries a primary model.
		expect(
			(table.architect as { model?: unknown } | undefined)?.model,
		).toBeUndefined();

		const h = makeHarness();
		await registerV2AgentsAndCommands(
			h.ctx as never,
			{
				config: async (cfg: Record<string, unknown>) => {
					cfg.agent = table;
				},
				agentModelPins: {},
			} as never,
			dir,
			[],
		);

		expect(h.agent('architect')?.model).toBeUndefined();
	});

	test('a subagent pin still maps (no regression)', async () => {
		const dir = trackedMkdtemp('swarm-4129-subagent-');
		const config = { agents: { coder: { model: 'acme/pinned-coder' } } };
		const table = tableFor(config, dir);
		const h = makeHarness();
		await registerV2AgentsAndCommands(
			h.ctx as never,
			{
				config: async (cfg: Record<string, unknown>) => {
					cfg.agent = table;
				},
			} as never,
			dir,
			[],
		);

		expect(h.agent('coder')?.model).toEqual({
			providerID: 'acme',
			id: 'pinned-coder',
		});
	});

	test('the effective variant reaches Agent.Info.model (explicit and embedded)', async () => {
		const dir = trackedMkdtemp('swarm-4129-variant-');
		const explicit = {
			agents: { architect: { model: 'acme/pinned-arch', variant: 'high' } },
		};
		const embedded = {
			agents: { architect: { model: 'acme/pinned-arch/high' } },
		};

		for (const config of [explicit, embedded]) {
			const table = tableFor(config, dir);
			const h = makeHarness();
			await registerV2AgentsAndCommands(
				h.ctx as never,
				{
					config: async (cfg: Record<string, unknown>) => {
						cfg.agent = table;
					},
					agentModelPins: buildAgentModelPins(
						config as never,
						Object.keys(table),
					),
				} as never,
				dir,
				[],
			);
			expect(h.agent('architect')?.model).toEqual({
				providerID: 'acme',
				id: 'pinned-arch',
				variant: 'high',
			});
		}
	});
});
