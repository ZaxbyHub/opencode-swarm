import { afterAll, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { closeAllProjectDbs } from '../../../../src/db/project-db';
import { registerV2AgentsAndCommands } from '../../../../src/host/v2/agents-commands';
import OpenCodeSwarm, {
	buildV2RegistrationTables,
} from '../../../../src/index';
import { resetSwarmState } from '../../../../src/state';
import {
	canonicalMkdtemp,
	removeTreeWithRetry,
} from '../../../../tests/helpers/tmpdir';

/**
 * Issue #4129 review finding F-1 — WIRING, not unit behaviour.
 *
 * The other two `*-4129` files inject `agentModelPins` by hand, so a refactor
 * that drops the map from either production producer (`server()` hooks or the
 * `buildV2RegistrationTables` rebuild source) leaves them green while #4129
 * silently returns. These two assertions sit on the real producers instead:
 *
 *  1. the plugin's `server()` manifest -> the REAL `registerV2AgentsAndCommands`;
 *  2. the exported `buildV2RegistrationTables` rebuild source.
 *
 * Deleting `agentModelPins` from (1) turns the first test red; deleting it from
 * (2) turns the second test red. Deleting both from `src/index.ts` turns both
 * red. That is the discrimination this file exists to provide.
 */

const savedEnv = new Map<string, string | undefined>();
const ENV_KEYS = [
	'XDG_CONFIG_HOME',
	'XDG_DATA_HOME',
	'XDG_CACHE_HOME',
	'APPDATA',
	'LOCALAPPDATA',
] as const;
const roots: string[] = [];

function ctxFor(directory: string) {
	return {
		client: {},
		project: {} as unknown,
		directory,
		worktree: directory,
		serverUrl: new URL('http://localhost:3000'),
		$: {} as unknown,
	} as never;
}

type Captured = { id: string; model?: { providerID: string; id: string } };

function recordingCtx(updates: Captured[]) {
	const registration = { dispose: async () => {} };
	return {
		agent: {
			transform: async (
				cb: (editor: {
					update(id: string, fn: (agent: Captured) => void): void;
					remove(id: string): void;
					list(): Captured[];
					get(id: string): Captured | undefined;
					default(id: string | undefined): void;
				}) => void,
			) => {
				cb({
					update(id, fn) {
						const record: Captured = { id };
						fn(record);
						updates.push(record);
					},
					remove() {},
					list: () => [],
					get: () => undefined,
					default: () => {},
				});
				return registration;
			},
			reload: async () => {},
		},
		command: {
			transform: async (cb: (editor: { add(d: unknown): void }) => void) => {
				cb({ add: () => {} });
				return registration;
			},
			reload: async () => {},
		},
		session: { hook: async () => registration, prompt: async () => {} },
	};
}

/** A project whose config pins a PRIMARY role, plus isolated platform roots. */
async function pinnedProject(): Promise<string> {
	const envRoot = canonicalMkdtemp('swarm-4129-wiring-env-');
	roots.push(envRoot);
	for (const key of ENV_KEYS) {
		if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
		process.env[key] = envRoot;
	}
	const project = canonicalMkdtemp('swarm-4129-wiring-project-');
	roots.push(project);
	await mkdir(path.join(project, '.opencode'), { recursive: true });
	await writeFile(
		path.join(project, '.opencode', 'opencode-swarm.json'),
		JSON.stringify({ agents: { architect: { model: 'acme/pinned-arch' } } }),
		'utf8',
	);
	return project;
}

afterAll(async () => {
	resetSwarmState();
	await closeAllProjectDbs();
	for (const key of ENV_KEYS) {
		const value = savedEnv.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of roots.splice(0)) {
		await removeTreeWithRetry(dir);
	}
});

test('server() hooks carry the explicit pin and the real v2 registration applies it', async () => {
	const project = await pinnedProject();
	const manifest = (await OpenCodeSwarm.server(ctxFor(project))) as Record<
		string,
		unknown
	>;

	// Fails if src/index.ts stops returning `agentModelPins` from `server()`.
	expect(manifest.agentModelPins).toEqual({ architect: 'acme/pinned-arch' });

	// Fails if the real transform stops applying the snapshot's pin map, or if
	// the map never reaches the registration snapshot.
	const updates: Captured[] = [];
	await registerV2AgentsAndCommands(
		recordingCtx(updates) as never,
		manifest as never,
		project,
		[],
	);
	const architect = updates.find((a) => a.id === 'architect');
	expect(architect?.model).toEqual({
		providerID: 'acme',
		id: 'pinned-arch',
	});

	await (manifest as { dispose?: () => Promise<void> }).dispose?.();
});

test('the rebuild source re-derives the same pin map for the same config', async () => {
	const project = await pinnedProject();

	// Fails if the rebuild builder stops returning `agentModelPins` — the
	// refresh path would then read the absent map as "keep the live pins",
	// which is exactly the silent-freeze case the DI comment warns about.
	const tables = await buildV2RegistrationTables(project);
	expect(tables.agentModelPins).toEqual({ architect: 'acme/pinned-arch' });

	// Boundary control: the v1-derived table still strips the primary model, so
	// the pin can only be reaching v2 through the dedicated channel.
	const architect = tables.agentTable.architect as
		| { model?: unknown }
		| undefined;
	expect(architect).toBeDefined();
	expect(architect?.model).toBeUndefined();
});
