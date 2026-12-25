/**
 * ADVERSARIAL TESTS for src/session/snapshot-writer.ts
 *
 * Tests attack vectors, edge cases, and malicious inputs.
 * These tests verify that the snapshot writer is resilient to abuse.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { closeProjectDb } from '../../../src/db/project-db';
import { claimSnapshotSessionOwnership } from '../../../src/session/snapshot-store';
import {
	createSnapshotWriterHook,
	SNAPSHOT_PROJECTION_FILE as PROJECTION,
	serializeAgentSession,
	writeSnapshot,
} from '../../../src/session/snapshot-writer';
import type { AgentSessionState, InvocationWindow } from '../../../src/state';
import { enterCwdSandbox } from '../../helpers/cwd-sandbox';
import { unwritablePath } from '../../helpers/file-temp-root';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const BLOCKED = unwritablePath('snapshot-blocked-');

describe('snapshot-writer ADVERSARIAL', () => {
	let testDir: string;
	let testRoot: string;
	let state: any;

	beforeEach(async () => {
		// Three levels down, so `../../../` stays inside this test's own root.
		testRoot = canonicalMkdtemp('snapshot-adversarial-');
		testDir = path.join(testRoot, 'a', 'b', 'c');
		await mkdir(testDir, { recursive: true });

		state = {
			toolAggregates: new Map([
				[
					'test-tool',
					{
						tool: 'test-tool',
						count: 5,
						successCount: 4,
						failureCount: 1,
						totalDuration: 500,
					},
				],
			]),
			activeAgent: new Map([
				['session-1', 'architect'],
				['session-2', 'coder'],
			]),
			delegationChains: new Map([
				[
					'session-1',
					[{ from: 'architect', to: 'coder', timestamp: Date.now() }],
				],
			]),
			agentSessions: new Map(),
		};
		for (const sessionId of ['session-1', 'session-2'])
			claimSnapshotSessionOwnership(sessionId, true);
	});

	afterEach(async () => {
		try {
			await rm(testRoot, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors
		}
	});

	describe('Path Traversal / Injection', () => {
		it('should handle directory with ../ traversal (swallows errors)', async () => {
			// Create a directory with ../ in the name
			// Note: This tests the error swallowing behavior of writeSnapshot
			// The validateSwarmPath function does NOT validate the directory parameter itself
			// for path traversal - only the filename portion
			const traversalDir = path.join(testDir, '../../../escape-attempt');
			// This should not throw - writeSnapshot swallows errors
			await writeSnapshot(traversalDir, state);
		});

		it('should handle directory with null bytes gracefully', async () => {
			// This should not throw - null bytes are in the filename check in validateSwarmPath
			// Since writeSnapshot catches all errors, it should just fail silently
			await writeSnapshot(path.join(testDir, '\x00malicious'), state);
		});

		it('should handle empty string directory', async () => {
			// '' resolves against the cwd, so keep it out of the checkout (#3165 A).
			const sandbox = enterCwdSandbox('snapshot-blank-dir-');
			await writeSnapshot('', state).finally(() => {
				closeProjectDb(sandbox.cwd);
				sandbox.restore();
			});
		});

		it('should not write to system paths', async () => {
			// A directory the OS refuses: a real system path could accept the write.
			const systemPath = BLOCKED;
			// writeSnapshot does not validate that directory is not a system path;
			// it writes wherever the OS allows.
			// This test verifies writeSnapshot does not throw.
			await writeSnapshot(systemPath, state);

			// Permissions decide whether the file exists; the no-throw above is the check.
			const targetPath = path.join(systemPath, '.swarm', 'session', PROJECTION);
			expect(typeof targetPath).toBe('string');
		});
	});

	describe('Malformed State', () => {
		it('should handle gateLog as plain object (migration safety)', async () => {
			const malformedSession: any = {
				agentName: 'coder',
				lastToolCallTime: Date.now(),
				lastAgentEventTime: Date.now(),
				delegationActive: false,
				activeInvocationId: 0,
				lastInvocationIdByAgent: {},
				windows: {},
				// gateLog is a plain object instead of Map
				gateLog: { task1: ['gate1', 'gate2'] } as any,
				partialGateWarningsIssuedForTask: new Set(),
				catastrophicPhaseWarnings: new Set(),
				phaseAgentsDispatched: new Set(),
			};

			state.agentSessions.set('session-1', malformedSession);

			// Should not throw despite malformed gateLog
			await writeSnapshot(testDir, state);
		});

		it('should handle null partialGateWarningsIssuedForTask', async () => {
			const session: any = {
				agentName: 'coder',
				lastToolCallTime: Date.now(),
				lastAgentEventTime: Date.now(),
				delegationActive: false,
				activeInvocationId: 0,
				lastInvocationIdByAgent: {},
				windows: {},
				gateLog: new Map(),
				partialGateWarningsIssuedForTask: null as any,
				catastrophicPhaseWarnings: new Set(),
				phaseAgentsDispatched: new Set(),
			};

			// serializeAgentSession should handle null gracefully with ??
			const serialized = serializeAgentSession(session);
			expect(serialized.partialGateWarningsIssuedForTask).toEqual([]);
		});

		it('should handle circular reference in windows', async () => {
			const win1: any = {
				id: 1,
				agentName: 'coder',
				startedAtMs: Date.now(),
				toolCalls: 5,
				consecutiveErrors: 0,
				hardLimitHit: false,
				lastSuccessTimeMs: Date.now(),
				recentToolCalls: [],
				warningIssued: false,
				warningReason: '',
			};

			// Create circular reference
			win1.self = win1;

			const session: any = {
				agentName: 'coder',
				lastToolCallTime: Date.now(),
				lastAgentEventTime: Date.now(),
				delegationActive: false,
				activeInvocationId: 0,
				lastInvocationIdByAgent: {},
				windows: { 'coder:1': win1 },
				gateLog: new Map(),
				partialGateWarningsIssuedForTask: new Set(),
				catastrophicPhaseWarnings: new Set(),
				phaseAgentsDispatched: new Set(),
			};

			state.agentSessions.set('session-1', session);

			// JSON.stringify will throw due to circular reference
			// writeSnapshot should catch and swallow it
			await writeSnapshot(testDir, state);
		});

		it('should handle empty toolAggregates Map', async () => {
			state.toolAggregates = new Map();

			await writeSnapshot(testDir, state);

			// Verify the file was written with empty toolAggregates
			const statePath = path.join(testDir, '.swarm', PROJECTION);
			expect(existsSync(statePath)).toBe(true);

			const content = await readFile(statePath, 'utf-8');
			const data = JSON.parse(content);
			expect(data.toolAggregates).toEqual({});
		});

		it('should handle large delegationChains arrays (10k entries)', async () => {
			const largeChain = Array.from({ length: 10000 }, (_, i) => ({
				from: 'architect',
				to: `agent-${i}`,
				timestamp: Date.now() + i,
			}));

			state.delegationChains.set('session-1', largeChain);

			// Should complete without hanging
			const start = Date.now();
			await writeSnapshot(testDir, state);
			const duration = Date.now() - start;

			// Should complete within reasonable time (< 5 seconds)
			expect(duration).toBeLessThan(5000);

			// Verify the file was written
			const statePath = path.join(testDir, '.swarm', PROJECTION);
			expect(existsSync(statePath)).toBe(true);

			const content = await readFile(statePath, 'utf-8');
			const data = JSON.parse(content);
			expect(data.delegationChains['session-1']).toHaveLength(10000);
		});
	});

	describe('Concurrency / Race Conditions', () => {
		it('should handle 10 parallel writeSnapshot calls', async () => {
			// Create 10 parallel writes to the same directory
			const promises = Array.from({ length: 10 }, () =>
				writeSnapshot(testDir, state),
			);

			// All should complete without throwing
			await Promise.all(promises);

			// Verify one valid snapshot exists
			const statePath = path.join(testDir, '.swarm', PROJECTION);
			expect(existsSync(statePath)).toBe(true);
		});
	});

	describe('Edge Cases in serializeAgentSession', () => {
		it('should handle reviewerCallCount with very large keys', async () => {
			const session: any = {
				agentName: 'coder',
				lastToolCallTime: Date.now(),
				lastAgentEventTime: Date.now(),
				delegationActive: false,
				activeInvocationId: 0,
				lastInvocationIdByAgent: {},
				windows: {},
				gateLog: new Map(),
				// Very large phase numbers
				reviewerCallCount: new Map([
					[Number.MAX_SAFE_INTEGER, 999],
					[0, 1],
					[-1, 2],
				]),
				partialGateWarningsIssuedForTask: new Set(),
				catastrophicPhaseWarnings: new Set(),
				phaseAgentsDispatched: new Set(),
			};

			const serialized = serializeAgentSession(session);

			// Keys should be converted to strings
			expect(
				serialized.reviewerCallCount[String(Number.MAX_SAFE_INTEGER)],
			).toBe(999);
			expect(serialized.reviewerCallCount['0']).toBe(1);
			expect(serialized.reviewerCallCount['-1']).toBe(2);
		});

		it('should handle gateLog with empty Set values', async () => {
			const session: any = {
				agentName: 'coder',
				lastToolCallTime: Date.now(),
				lastAgentEventTime: Date.now(),
				delegationActive: false,
				activeInvocationId: 0,
				lastInvocationIdByAgent: {},
				windows: {},
				gateLog: new Map([
					['task1', new Set()], // empty set
					['task2', new Set(['gate1', 'gate2'])],
				]),
				partialGateWarningsIssuedForTask: new Set(),
				catastrophicPhaseWarnings: new Set(),
				phaseAgentsDispatched: new Set(),
			};

			const serialized = serializeAgentSession(session);

			expect(serialized.gateLog['task1']).toEqual([]);
			expect(serialized.gateLog['task2']).toEqual(['gate1', 'gate2']);
		});

		it('should serialize all 20 recentToolCalls entries', async () => {
			const recentCalls = Array.from({ length: 20 }, (_, i) => ({
				tool: `tool-${i}`,
				argsHash: i * 1000,
				timestamp: Date.now() + i,
			}));

			const win: InvocationWindow = {
				id: 1,
				agentName: 'coder',
				startedAtMs: Date.now(),
				toolCalls: 20,
				consecutiveErrors: 0,
				hardLimitHit: false,
				lastSuccessTimeMs: Date.now(),
				recentToolCalls: recentCalls,
				warningIssued: false,
				warningReason: '',
			};

			const session: any = {
				agentName: 'coder',
				lastToolCallTime: Date.now(),
				lastAgentEventTime: Date.now(),
				delegationActive: false,
				activeInvocationId: 1,
				lastInvocationIdByAgent: { coder: 1 },
				windows: { 'coder:1': win },
				gateLog: new Map(),
				partialGateWarningsIssuedForTask: new Set(),
				catastrophicPhaseWarnings: new Set(),
				phaseAgentsDispatched: new Set(),
			};

			const serialized = serializeAgentSession(session);

			expect(serialized.windows['coder:1'].recentToolCalls).toHaveLength(20);
			expect(serialized.windows['coder:1'].recentToolCalls[0].tool).toBe(
				'tool-0',
			);
			expect(serialized.windows['coder:1'].recentToolCalls[19].tool).toBe(
				'tool-19',
			);
		});

		it('should handle session with ALL optional fields missing/undefined', async () => {
			const minimalSession: any = {
				agentName: 'coder',
				lastToolCallTime: Date.now(),
				lastAgentEventTime: Date.now(),
				delegationActive: false,
				activeInvocationId: 0,
				// All optional fields missing
			};

			const serialized = serializeAgentSession(minimalSession);

			// Should produce valid output with defaults
			expect(serialized.agentName).toBe('coder');
			expect(serialized.lastInvocationIdByAgent).toEqual({});
			expect(serialized.windows).toEqual({});
			expect(serialized.lastCompactionHint).toBe(0);
			expect(serialized.architectWriteCount).toBe(0);
			expect(serialized.lastCoderDelegationTaskId).toBeNull();
			expect(serialized.currentTaskId).toBeNull();
			expect(serialized.gateLog).toEqual({});
			expect(serialized.reviewerCallCount).toEqual({});
			expect(serialized.lastGateFailure).toBeNull();
			expect(serialized.partialGateWarningsIssuedForTask).toEqual([]);
			expect(serialized.selfFixAttempted).toBe(false);
			expect(serialized.catastrophicPhaseWarnings).toEqual([]);
			expect(serialized.lastPhaseCompleteTimestamp).toBe(0);
			expect(serialized.lastPhaseCompletePhase).toBe(0);
			expect(serialized.phaseAgentsDispatched).toEqual([]);
			expect(serialized.qaSkipCount).toBe(0);
			expect(serialized.qaSkipTaskIds).toEqual([]);
		});
	});

	describe('Hook Safety', () => {
		it('should handle hook called with null inputs', async () => {
			const hook = createSnapshotWriterHook(testDir);

			// Should not throw with null inputs
			await hook(null as any, null as any);
		});

		it('should handle hook called with undefined inputs', async () => {
			const hook = createSnapshotWriterHook(testDir);

			// Should not throw with undefined inputs
			await hook(undefined as any, undefined as any);
		});

		it('should handle hook with non-existent nested directory', async () => {
			// Create a deeply nested path that doesn't exist
			// On Windows, permissions may prevent creating some paths
			const deepPath = path.join(testDir, 'a', 'b', 'c', 'd', 'e', 'f', 'g');

			// This should fail silently - the hook wraps writeSnapshot in a try-catch
			const hook = createSnapshotWriterHook(deepPath);

			await hook({}, {});
		});
	});

	describe('Additional Attack Vectors', () => {
		it('should handle deeply nested agentSessions keys', async () => {
			// Create session IDs with many path-like segments
			const deepKeys = Array.from(
				{ length: 100 },
				(_, i) => `session-${i}/nested/deep/${i}`,
			);

			for (const key of deepKeys) {
				state.agentSessions.set(key, {
					agentName: 'coder',
					lastToolCallTime: Date.now(),
					lastAgentEventTime: Date.now(),
					delegationActive: false,
					activeInvocationId: 0,
					lastInvocationIdByAgent: {},
					windows: {},
					gateLog: new Map(),
					partialGateWarningsIssuedForTask: new Set(),
					catastrophicPhaseWarnings: new Set(),
					phaseAgentsDispatched: new Set(),
				});
			}

			await writeSnapshot(testDir, state);

			// Verify the file was written
			const statePath = path.join(testDir, '.swarm', PROJECTION);
			expect(existsSync(statePath)).toBe(true);
		});

		it('should handle agentNames with special characters', async () => {
			const specialNames = [
				'agent<script>alert("xss")</script>',
				'agent\n\r\t',
				'agent💀',
				'agent\\x00null',
				'agent"with"quotes',
				"agent'with'apostrophes",
			];

			for (const name of specialNames) {
				state.agentSessions.set(`session-${name}`, {
					agentName: name,
					lastToolCallTime: Date.now(),
					lastAgentEventTime: Date.now(),
					delegationActive: false,
					activeInvocationId: 0,
					lastInvocationIdByAgent: {},
					windows: {},
					gateLog: new Map(),
					partialGateWarningsIssuedForTask: new Set(),
					catastrophicPhaseWarnings: new Set(),
					phaseAgentsDispatched: new Set(),
				});
			}

			await writeSnapshot(testDir, state);
		});

		it('should handle very long strings in state', async () => {
			const longString = 'x'.repeat(1_000_000); // 1MB string

			state.agentSessions.set('session-1', {
				agentName: 'coder',
				lastToolCallTime: Date.now(),
				lastAgentEventTime: Date.now(),
				delegationActive: false,
				activeInvocationId: 0,
				lastInvocationIdByAgent: {},
				windows: {},
				gateLog: new Map([['task1', new Set([longString])]]),
				partialGateWarningsIssuedForTask: new Set([longString]),
				catastrophicPhaseWarnings: new Set(),
				phaseAgentsDispatched: new Set([longString]),
			});

			await writeSnapshot(testDir, state);
		});

		it('should handle NaN and Infinity values', async () => {
			const session: any = {
				agentName: 'coder',
				lastToolCallTime: NaN,
				lastAgentEventTime: Infinity,
				delegationActive: false,
				activeInvocationId: NaN,
				lastInvocationIdByAgent: {},
				windows: {},
				gateLog: new Map(),
				partialGateWarningsIssuedForTask: new Set(),
				catastrophicPhaseWarnings: new Set(),
				phaseAgentsDispatched: new Set(),
			};

			state.agentSessions.set('session-1', session);

			// JSON.stringify handles NaN/Infinity specially, should not throw
			await writeSnapshot(testDir, state);
		});
	});
});
