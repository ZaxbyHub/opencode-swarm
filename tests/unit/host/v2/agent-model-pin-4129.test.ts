/**
 * #4129 — explicit `agents.<role>.model` pins must reach v2 host agent
 * registration for primary roles.
 *
 * Base defect: `getAgentConfigs` deletes `model` for every primary agent (a v1
 * "the orchestrator/UI selects the primary model" rule), and the v2
 * registration path consumes that same table, so `mapV1AgentToV2` never sees a
 * pinned primary. Subagents keep their models, which is why only the primary
 * (parent) session showed the symptom.
 *
 * The fix carries explicit pins in the per-owner registration snapshot, applies
 * them in the transform, includes them in refresh change detection, and clears
 * only a model the plugin itself wrote when a pin disappears.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { getAgentConfigs } from '../../../../src/agents/index';
import {
	buildAgentModelPins,
	resolveConfiguredAgentModel,
} from '../../../../src/config/agent-model';
import {
	deferredV2RefreshRegistrations,
	registerV2AgentsAndCommands,
	registerV2ConfigRebuildSource,
	resetV2OperatorWarningState,
} from '../../../../src/host/v2/agents-commands';
import {
	clearDeferredWarnings,
	getDeferredWarnings,
} from '../../../../src/services/warning-buffer';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

type CapturedModel = { providerID: string; id: string; variant?: string };
type Captured = { id: string; model?: CapturedModel };

const tempDirs: string[] = [];

function trackedMkdtemp(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	tempDirs.push(dir);
	return dir;
}

/**
 * Host-shaped create-or-update editor: an existing record survives an update
 * that does not set a field, which is exactly the shape that hides a stale
 * plugin-applied model.
 */
function makeHarness(seed: Captured[] = []) {
	const agents = new Map<string, Captured>(seed.map((a) => [a.id, { ...a }]));
	let transform: ((editor: unknown) => void) | undefined;
	let reloads = 0;
	const registration = { dispose: async () => {} };
	const editor = {
		update(id: string, fn: (agent: Captured) => void) {
			const existing = agents.get(id) ?? { id };
			fn(existing);
			agents.set(id, existing);
		},
		remove(id: string) {
			agents.delete(id);
		},
		list: () => [...agents.values()],
		get: (id: string) => agents.get(id),
		default: () => {},
	};
	const ctx = {
		agent: {
			transform: async (cb: (editor: unknown) => void) => {
				transform = cb;
				cb(editor);
				return registration;
			},
			reload: async () => {
				reloads += 1;
			},
		},
		command: {
			transform: async (cb: (e: { add(d: unknown): void }) => void) => {
				cb({ add: () => {} });
				return registration;
			},
			reload: async () => {},
		},
		session: { hook: async () => registration, prompt: async () => {} },
	};
	return {
		ctx,
		agent: (id: string) => agents.get(id),
		setModel: (id: string, model: CapturedModel) => {
			const existing = agents.get(id) ?? { id };
			existing.model = { ...model };
			agents.set(id, existing);
		},
		replayTransform: () => transform?.(editor),
		reloads: () => reloads,
	};
}

function tableFor(config: unknown, directory: string) {
	return getAgentConfigs(config as never, directory, 'test-4129', undefined);
}

afterEach(async () => {
	resetV2OperatorWarningState();
	registerV2ConfigRebuildSource(undefined);
	for (const dir of tempDirs.splice(0)) {
		await removeTreeWithRetry(dir);
	}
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

describe('#4129 pin resolution and transitions', () => {
	test('buildAgentModelPins returns explicit pins only', () => {
		const config = {
			agents: { architect: { model: 'acme/pinned-arch' } },
		} as never;
		const pins = buildAgentModelPins(config, ['architect', 'coder']);
		expect(pins).toEqual({ architect: 'acme/pinned-arch' });
		expect(resolveConfiguredAgentModel(config, 'coder')).toBeUndefined();
	});

	test('blank pins resolve to no pin; embedded variants are stripped to provider/model', () => {
		const config = {
			agents: {
				architect: { model: '   ' },
				coder: { model: 'acme/pinned-coder/high' },
			},
		} as never;
		expect(buildAgentModelPins(config, ['architect', 'coder'])).toEqual({
			coder: 'acme/pinned-coder',
		});
	});

	test('multi-swarm prefixed names resolve their own pin', () => {
		const config = {
			swarms: {
				local: { agents: { architect: { model: 'acme/local-arch' } } },
				mega: { agents: { architect: { model: 'acme/mega-arch' } } },
			},
		} as never;
		const pins = buildAgentModelPins(config, [
			'local_architect',
			'mega_architect',
		]);
		expect(pins).toEqual({
			local_architect: 'acme/local-arch',
			mega_architect: 'acme/mega-arch',
		});
	});

	test('pin removal converges on the newly mapped value for primaries and subagents', async () => {
		const dir = trackedMkdtemp('swarm-4129-removal-');
		const pinned = {
			agents: {
				architect: { model: 'acme/pinned-arch' },
				coder: { model: 'acme/pinned-coder' },
			},
		};
		const unpinned = { agents: {} };
		const pinnedTable = tableFor(pinned, dir);
		const unpinnedTable = tableFor(unpinned, dir);
		const coderDefault = (unpinnedTable.coder as { model?: string }).model;
		expect(typeof coderDefault).toBe('string');

		const h = makeHarness();
		const hooks = {
			config: async (cfg: Record<string, unknown>) => {
				cfg.agent = pinnedTable;
			},
			agentModelPins: buildAgentModelPins(
				pinned as never,
				Object.keys(pinnedTable),
			),
		};
		registerV2ConfigRebuildSource(async () => ({
			agentTable: unpinnedTable,
			commandTable: {},
			agentModelPins: {},
		}));
		await registerV2AgentsAndCommands(h.ctx as never, hooks as never, dir, []);
		expect(h.agent('architect')?.model?.id).toBe('pinned-arch');

		await deferredV2RefreshRegistrations(
			h.ctx as never,
			hooks as never,
			dir,
			[],
		);
		h.replayTransform();

		// Primary: cleared (host selection restored).
		expect(h.agent('architect')?.model).toBeUndefined();
		// Subagent: the table default is restored, never erased.
		const sep = String(coderDefault).indexOf('/');
		expect(h.agent('coder')?.model).toEqual({
			providerID: String(coderDefault).slice(0, sep),
			id: String(coderDefault).slice(sep + 1),
		});
	});

	test('an unmappable pin clears a plugin-applied model but not a host-owned one', async () => {
		const dir = trackedMkdtemp('swarm-4129-unmappable-');
		const pinned = { agents: { architect: { model: 'acme/pinned-arch' } } };
		const table = tableFor(pinned, dir);

		const applied = makeHarness();
		const hooks = {
			config: async (cfg: Record<string, unknown>) => {
				cfg.agent = table;
			},
			agentModelPins: { architect: 'acme/pinned-arch' },
		};
		registerV2ConfigRebuildSource(async () => ({
			agentTable: table,
			commandTable: {},
			agentModelPins: { architect: 'modelonly' },
		}));
		await registerV2AgentsAndCommands(
			applied.ctx as never,
			hooks as never,
			dir,
			[],
		);
		await deferredV2RefreshRegistrations(
			applied.ctx as never,
			hooks as never,
			dir,
			[],
		);
		applied.replayTransform();
		expect(applied.agent('architect')?.model).toBeUndefined();

		const hostOwned = makeHarness([
			{ id: 'architect', model: { providerID: 'host', id: 'host-pick' } },
		]);
		await registerV2AgentsAndCommands(
			hostOwned.ctx as never,
			{
				config: async (cfg: Record<string, unknown>) => {
					cfg.agent = table;
				},
				agentModelPins: { architect: 'modelonly' },
			} as never,
			dir,
			[],
		);
		expect(hostOwned.agent('architect')?.model).toEqual({
			providerID: 'host',
			id: 'host-pick',
		});
	});

	test('an unmappable pin warns instead of silently dropping the configured value', async () => {
		const dir = trackedMkdtemp('swarm-4129-unmappable-warn-');
		const table = tableFor({ agents: {} }, dir);
		clearDeferredWarnings();

		const h = makeHarness();
		await registerV2AgentsAndCommands(
			h.ctx as never,
			{
				config: async (cfg: Record<string, unknown>) => {
					cfg.agent = table;
				},
				agentModelPins: { explorer: 'modelonly' },
			} as never,
			dir,
			[],
		);

		const warnings = getDeferredWarnings();
		expect(
			warnings.some(
				(w) =>
					w.includes("agent 'explorer'") &&
					w.includes('modelonly') &&
					w.includes('provider/model'),
			),
		).toBe(true);
		expect(h.agent('architect')?.model).toBeUndefined();
	});
	test('unmappable-pin warnings are per owner and per value, not per name', async () => {
		const dir = trackedMkdtemp('swarm-4129-warn-dedupe-');
		const table = tableFor({ agents: {} }, dir);
		const register = async (
			ownerToken: string,
			pin: string,
		): Promise<string[]> => {
			clearDeferredWarnings();
			const h = makeHarness();
			await registerV2AgentsAndCommands(
				h.ctx as never,
				{
					config: async (cfg: Record<string, unknown>) => {
						cfg.agent = table;
					},
					agentModelPins: { explorer: pin },
				} as never,
				dir,
				[],
				ownerToken,
			);
			return getDeferredWarnings();
		};

		// First owner, first value: warns.
		expect((await register('owner-a', 'modelonly')).length).toBe(1);
		// Same owner, same value: deduped (bounded).
		expect((await register('owner-a', 'modelonly')).length).toBe(0);
		// Different owner, same value: must warn for that owner.
		expect((await register('owner-b', 'modelonly')).length).toBe(1);
		// Same owner, CHANGED value: the new configured value must be visible.
		expect((await register('owner-a', 'othermodelonly')).length).toBe(1);
	});
	test('a pin removal leaves a host-rebuilt model untouched', async () => {
		const dir = trackedMkdtemp('swarm-4129-rebuild-');
		const pinned = { agents: { architect: { model: 'acme/pinned-arch' } } };
		const table = tableFor(pinned, dir);
		const h = makeHarness();
		const hooks = {
			config: async (cfg: Record<string, unknown>) => {
				cfg.agent = table;
			},
			agentModelPins: { architect: 'acme/pinned-arch' },
		};
		registerV2ConfigRebuildSource(async () => ({
			agentTable: table,
			commandTable: {},
			agentModelPins: {},
		}));
		await registerV2AgentsAndCommands(h.ctx as never, hooks as never, dir, []);
		expect(h.agent('architect')?.model?.id).toBe('pinned-arch');

		// The host rebuilt the agent from its base and replayed transforms with
		// the host's own model: the pin removal must not wipe it.
		h.setModel('architect', { providerID: 'host', id: 'host-pick' });
		await deferredV2RefreshRegistrations(
			h.ctx as never,
			hooks as never,
			dir,
			[],
		);
		h.replayTransform();

		expect(h.agent('architect')?.model).toEqual({
			providerID: 'host',
			id: 'host-pick',
		});
	});

	test('a host-rebuilt model with IDENTICAL fields still survives a pin removal', async () => {
		const dir = trackedMkdtemp('swarm-4129-identical-rebuild-');
		const pinned = { agents: { architect: { model: 'acme/pinned-arch' } } };
		const table = tableFor(pinned, dir);
		const h = makeHarness();
		const hooks = {
			config: async (cfg: Record<string, unknown>) => {
				cfg.agent = table;
			},
			agentModelPins: { architect: 'acme/pinned-arch' },
		};
		registerV2ConfigRebuildSource(async () => ({
			agentTable: table,
			commandTable: {},
			agentModelPins: {},
		}));
		await registerV2AgentsAndCommands(h.ctx as never, hooks as never, dir, []);
		expect(h.agent('architect')?.model?.id).toBe('pinned-arch');

		// The host rebuilds its own model object with the SAME provider/id: the
		// value matches the former pin, but it is not the object we assigned.
		h.setModel('architect', { providerID: 'acme', id: 'pinned-arch' });
		await deferredV2RefreshRegistrations(
			h.ctx as never,
			hooks as never,
			dir,
			[],
		);
		h.replayTransform();

		expect(h.agent('architect')?.model).toEqual({
			providerID: 'acme',
			id: 'pinned-arch',
		});
	});
	test('a pin with an empty provider or model id is unmappable and warned', async () => {
		const dir = trackedMkdtemp('swarm-4129-empty-id-');
		const table = tableFor({ agents: {} }, dir);
		for (const pin of ['/gpt-4o', 'acme/']) {
			clearDeferredWarnings();
			const h = makeHarness();
			await registerV2AgentsAndCommands(
				h.ctx as never,
				{
					config: async (cfg: Record<string, unknown>) => {
						cfg.agent = table;
					},
					agentModelPins: { explorer: pin },
				} as never,
				dir,
				[],
			);
			expect(h.agent('explorer')?.model).toBeUndefined();
			expect(
				getDeferredWarnings().some((w) => w.includes('unmappable model pin')),
			).toBe(true);
		}
	});
	test('a pin-only change reloads once and applies the new pin; a no-op does not reload', async () => {
		const dir = trackedMkdtemp('swarm-4129-refresh-');
		const config = { agents: { architect: { model: 'acme/first-pin' } } };
		const table = tableFor(config, dir);

		const h = makeHarness();
		const hooks = {
			config: async (cfg: Record<string, unknown>) => {
				cfg.agent = table;
			},
			agentModelPins: { architect: 'acme/first-pin' },
		};
		let rebuildPins: Record<string, string> = { architect: 'acme/first-pin' };
		registerV2ConfigRebuildSource(async () => ({
			agentTable: table,
			commandTable: {},
			agentModelPins: rebuildPins,
		}));
		await registerV2AgentsAndCommands(h.ctx as never, hooks as never, dir, []);

		rebuildPins = { architect: 'acme/second-pin' };
		await deferredV2RefreshRegistrations(
			h.ctx as never,
			hooks as never,
			dir,
			[],
		);
		h.replayTransform();
		expect(h.agent('architect')?.model?.id).toBe('second-pin');
		expect(h.reloads()).toBe(1);

		await deferredV2RefreshRegistrations(
			h.ctx as never,
			hooks as never,
			dir,
			[],
		);
		expect(h.reloads()).toBe(1);
	});
});
