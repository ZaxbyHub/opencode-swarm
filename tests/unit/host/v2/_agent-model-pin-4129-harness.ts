/**
 * Shared harness for the #4129 agent-model-pin regression family
 * (`agent-model-pin-4129.test.ts` and `agent-model-pin-transitions-4129.test.ts`).
 *
 * Kept out of the test files so each stays under the repository's 500-line
 * test-file cap (AGENTS.md invariant 7 / FR-006).
 */

import { getAgentConfigs } from '../../../../src/agents/index';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

export type CapturedModel = {
	providerID: string;
	id: string;
	variant?: string;
};
export type Captured = { id: string; model?: CapturedModel };

const tempDirs: string[] = [];

export function trackedMkdtemp(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	tempDirs.push(dir);
	return dir;
}

export async function cleanupTempDirs(): Promise<void> {
	for (const dir of tempDirs.splice(0)) {
		await removeTreeWithRetry(dir);
	}
}

/**
 * Host-shaped create-or-update editor: an existing record survives an update
 * that does not set a field, which is exactly the shape that hides a stale
 * plugin-applied model.
 */
export function makeHarness(seed: Captured[] = []) {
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
		// A replay only means something if registration actually installed a
		// transform. Optional-calling it here would make every replay-based test
		// pass vacuously whenever the transform went missing (review F-13).
		replayTransform: () => {
			if (!transform) {
				throw new Error(
					'harness: replayTransform() found no installed agent transform - registration never installed one, so the replay would have been a no-op',
				);
			}
			transform(editor);
		},
		reloads: () => reloads,
	};
}

export function tableFor(config: unknown, directory: string) {
	return getAgentConfigs(config as never, directory, 'test-4129', undefined);
}
