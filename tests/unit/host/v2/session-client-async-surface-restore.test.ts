/**
 * restore-v2-explorer-dispatch 2.2 — the v2 session shim's EXPOSED surface is
 * a structural guarantee of the installed-route capability contract:
 *
 *  - a CONNECTED v2 host (the shim) exposes the blocking v1 lane surface
 *    (create/prompt/abort/delete/get) and NOTHING else;
 *  - it deliberately OMITS `promptAsync`, which is exactly what makes a
 *    connected v2 host `async_unsupported` (not `no_client`) for
 *    `dispatch_lanes_async` — pinned behaviourally by
 *    tests/unit/tools/dispatch-lanes-async-capabilities.test.ts.
 *
 * If a future shim change adds `promptAsync` (or drops a blocking member),
 * the capability contract observed by the dispatcher changes silently; this
 * test fails first.
 *
 * bun:test, fakes only (no mock.module).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	clearV2SessionClientState,
	createV2SessionClient,
} from '../../../../src/host/v2/session-client';
import type { V2PluginContext } from '../../../../src/host/v2/types';

/** Minimal v2 context whose session domain satisfies the shim's capability precheck. */
function makeBareCtx(): V2PluginContext {
	const noopAsync = async () => undefined;
	const registration = { dispose: noopAsync };
	return {
		app: { name: 'opencode', version: 'test', channel: 'test' },
		location: {
			directory: '/scratch',
			workspaceID: 'w',
			project: { id: 'p', directory: '/scratch', canonical: '/scratch' },
		},
		options: {},
		tool: {
			transform: async () => registration,
			hook: async () => registration,
		},
		agent: { transform: async () => registration },
		command: { transform: async () => registration },
		session: {
			create: noopAsync,
			get: noopAsync,
			remove: noopAsync,
			prompt: noopAsync,
			wait: noopAsync,
			context: async () => [],
			interrupt: noopAsync,
			hook: async () => registration,
		},
		event: { subscribe: () => (async function* () {})() },
	} as never;
}

describe('v2 session-client shim surface (restore-v2-explorer-dispatch 2.2)', () => {
	afterEach(() => {
		clearV2SessionClientState();
	});

	test('exposes exactly the blocking v1 lane surface: create/prompt/abort/delete/get', () => {
		const client = createV2SessionClient(makeBareCtx()) as unknown as {
			session: Record<string, unknown>;
		};
		expect(client).toBeDefined();
		for (const member of ['create', 'prompt', 'abort', 'delete', 'get']) {
			expect(typeof client.session[member]).toBe('function');
		}
	});

	test('deliberately omits promptAsync: a connected shim host is async-unsupported, not absent', () => {
		const client = createV2SessionClient(makeBareCtx()) as unknown as {
			session: Record<string, unknown>;
		};
		expect(client).toBeDefined();
		// The `async_unsupported` refusal in dispatch-lanes keys on this
		// absence for a CONNECTED client. Adding promptAsync here would turn
		// every connected v2 host into an async-capable one and void the
		// 1.1 capability distinction.
		expect('promptAsync' in client.session).toBe(false);
		expect(client.session.promptAsync).toBeUndefined();
	});
});
