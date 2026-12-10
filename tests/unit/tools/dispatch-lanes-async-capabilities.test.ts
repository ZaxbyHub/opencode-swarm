import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { findByBatchId } from '../../../src/background/pending-delegations.js';
import {
	_internals as dispatchInternals,
	executeDispatchLanesAsync,
	type SessionOps,
} from '../../../src/tools/dispatch-lanes.js';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

/**
 * restore-v2-explorer-dispatch task 1.1 — `executeDispatchLanesAsync` must
 * distinguish three host shapes:
 *
 *  1. No session client at all → the existing `no_client` refusal. The AC7
 *     pin in tests/unit/pr-review/procedural-host-boundary-2586.test.ts keeps
 *     asserting that exact class + message; leg 1 pins the same shape here as
 *     the compatibility anchor for the split.
 *  2. A connected client that lacks `promptAsync` (the v2 session shim's
 *     exposed surface: create/prompt/abort/delete, no promptAsync) → a
 *     DISTINCT capability refusal that names the missing operation without
 *     claiming the whole client is unavailable. Nothing is created and no
 *     blocking substitute is launched.
 *  3. A connected client WITH `promptAsync` → a real launch call plus the
 *     pending receipt, with read-only lane permissions intact and no
 *     downgrade to the blocking prompt.
 *
 * Fake-host pattern follows the 2586 suite (shallow `_internals` seam
 * snapshot, restored in afterEach) and the `asyncOps` shape from
 * tests/unit/tools/dispatch-lanes-create-retry.test.ts.
 */

const CHILD_SESSION_ID = 'async-capabilities-explorer-child';
const LANE = { id: 'evidence', agent: 'explorer', prompt: 'Inspect the lane.' };

/** Shallow seam snapshot; afterEach restores every key so overrides cannot leak. */
const originalDispatch = { ...dispatchInternals };
let directory = '';

/**
 * The v2 session shim's exposed surface (src/host/v2/session-client.ts):
 * connected and blocking-capable, deliberately WITHOUT `promptAsync`.
 * `prompt` throws if called — a blocking substitute for the async route is
 * exactly what this suite must prove never happens.
 */
function connectedShimHost(): {
	session: SessionOps;
	calls: { create: number; prompt: number };
} {
	const calls = { create: 0, prompt: 0 };
	const session: SessionOps = {
		create: async () => {
			calls.create += 1;
			return { data: { id: CHILD_SESSION_ID } };
		},
		prompt: async () => {
			calls.prompt += 1;
			throw new Error('blocking prompt must not substitute for promptAsync');
		},
		abort: async () => undefined,
		delete: async () => undefined,
	};
	return { session, calls };
}

/** A connected host that DOES support async lane launch. */
function asyncCapableHost(): {
	session: SessionOps;
	calls: {
		create: number;
		prompt: number;
		promptAsync: number;
		promptAsyncArgs: Array<{
			path: { id: string };
			query?: { directory?: string };
			body: {
				agent: string;
				tools: Record<string, boolean>;
				parts: Array<{ type: string; text?: string }>;
			};
		}>;
	};
} {
	const calls = {
		create: 0,
		prompt: 0,
		promptAsync: 0,
		promptAsyncArgs: [] as Array<{
			path: { id: string };
			query?: { directory?: string };
			body: {
				agent: string;
				tools: Record<string, boolean>;
				parts: Array<{ type: string; text?: string }>;
			};
		}>,
	};
	const session: SessionOps = {
		create: async () => {
			calls.create += 1;
			return { data: { id: CHILD_SESSION_ID } };
		},
		prompt: async () => {
			calls.prompt += 1;
			throw new Error('blocking prompt must not substitute for promptAsync');
		},
		promptAsync: async (args) => {
			calls.promptAsync += 1;
			calls.promptAsyncArgs.push(
				args as (typeof calls)['promptAsyncArgs'][number],
			);
			return { data: { accepted: true } };
		},
		delete: async () => undefined,
	};
	return { session, calls };
}

/**
 * Bounded poll for an asynchronously-scheduled effect: the async launch
 * prompt is queued on a microtask after the receipt is returned, so the
 * assertion waits for the spy to observe it (an assertion bound, not
 * synchronization — the effect is expected within milliseconds).
 */
async function waitForSignal(
	predicate: () => boolean,
	what: string,
): Promise<void> {
	const deadline = performance.now() + 2_000;
	while (!predicate()) {
		if (performance.now() > deadline) {
			throw new Error(`timed out waiting for ${what}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe('async dispatch host capability distinction (restore-v2-explorer-dispatch 1.1)', () => {
	beforeEach(() => {
		directory = canonicalMkdtemp('dispatch-async-capabilities-');
	});

	afterEach(() => {
		Object.assign(dispatchInternals, originalDispatch);
		safeRmRecursive(directory);
	});

	test('leg 1: an absent session client keeps the existing no_client refusal (2586 compatibility)', async () => {
		dispatchInternals.getSessionOps = () => null;
		const result = await executeDispatchLanesAsync(
			{
				batch_id: 'async-capabilities-absent',
				lanes: [LANE],
			},
			directory,
		);
		expect(result).toMatchObject({
			success: false,
			failure_class: 'no_client',
			message: 'OpenCode session promptAsync client is not available',
			batch_id: null,
			dispatched: 0,
			pending: 0,
			failed: 0,
			rejected: 0,
			lane_results: [],
		});
	});

	test('leg 2: a connected client without promptAsync is a distinct capability refusal, not a missing client', async () => {
		const { session, calls } = connectedShimHost();
		dispatchInternals.getSessionOps = () => session;
		const result = await executeDispatchLanesAsync(
			{
				batch_id: 'async-capabilities-no-prompt-async',
				lanes: [LANE],
			},
			directory,
		);
		// Distinct from the client-absent refusal, which the result must not
		// reuse now that the two host shapes are separable.
		expect(result.failure_class).not.toBe('no_client');
		expect(result).toMatchObject({
			success: false,
			failure_class: 'async_unsupported',
			batch_id: null,
			dispatched: 0,
			pending: 0,
			failed: 0,
			rejected: 0,
			lane_results: [],
		});
		// The diagnostic names the missing capability...
		expect(result.message).toContain('promptAsync');
		// ... and reports the client as connected, not unavailable.
		expect(result.message).not.toContain('not available');
		// No child is created and nothing is launched (no blocking substitute).
		expect(calls.create).toBe(0);
		expect(calls.prompt).toBe(0);
		// The refusal returns before any pending/delegation record is written.
		expect(
			findByBatchId(directory, 'async-capabilities-no-prompt-async'),
		).toEqual([]);
	});

	test('leg 2b: a truthy non-function promptAsync is still refused as async_unsupported', async () => {
		const { session, calls } = connectedShimHost();
		const malformed = {
			...session,
			promptAsync: {},
		} as unknown as typeof session;
		dispatchInternals.getSessionOps = () => malformed;
		const result = await executeDispatchLanesAsync(
			{
				batch_id: 'async-capabilities-non-function-prompt-async',
				lanes: [LANE],
			},
			directory,
		);
		expect(result).toMatchObject({
			success: false,
			failure_class: 'async_unsupported',
			dispatched: 0,
		});
		expect(calls.create).toBe(0);
		expect(calls.prompt).toBe(0);
		expect(
			findByBatchId(directory, 'async-capabilities-non-function-prompt-async'),
		).toEqual([]);
	});

	test('leg 3: a client with promptAsync launches the lane and returns the pending receipt', async () => {
		const { session, calls } = asyncCapableHost();
		dispatchInternals.getSessionOps = () => session;
		const result = await executeDispatchLanesAsync(
			{
				batch_id: 'async-capabilities-launch',
				lanes: [LANE],
				orientation: false,
			},
			directory,
		);
		expect(result).toMatchObject({
			success: true,
			batch_id: 'async-capabilities-launch',
			dispatched: 1,
			pending: 1,
			failed: 0,
			rejected: 0,
		});
		expect(result.lane_results).toHaveLength(1);
		expect(result.lane_results[0]).toMatchObject({
			id: 'evidence',
			agent: 'explorer',
			role: 'explorer',
			status: 'pending',
			session_id: CHILD_SESSION_ID,
		});
		expect(calls.create).toBe(1);
		// The launch prompt is scheduled on a microtask after the receipt.
		await waitForSignal(
			() => calls.promptAsync === 1,
			'the scheduled promptAsync launch',
		);
		const launch = calls.promptAsyncArgs[0]!;
		expect(launch.path.id).toBe(CHILD_SESSION_ID);
		expect(launch.query?.directory).toBe(directory);
		expect(launch.body.agent).toBe('explorer');
		expect(launch.body.parts[0]!.text).toContain(LANE.prompt);
		// Read-only lane permissions survive the launch.
		expect(launch.body.tools).toMatchObject({
			write: false,
			edit: false,
			patch: false,
		});
		// The async route never downgrades to the blocking prompt.
		expect(calls.prompt).toBe(0);
	});
});
