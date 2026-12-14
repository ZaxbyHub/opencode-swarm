import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	listCoordinationStateRowsRaw,
	transitionCoordinationState,
} from '../../../src/db/coordination-store';
import { createScopeGuardHook } from '../../../src/hooks/scope-guard';
import { flushScopeBindingMaintenance } from '../../../src/scope/scope-persistence';
import {
	ensureAgentSession,
	recordSessionWorkspaceRoot,
	resetSwarmState,
} from '../../../src/state';
import { installActiveScopeBinding } from '../../helpers/active-scope-binding';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock';

describe('issue #2096 direct scope diagnostic advisories', () => {
	let directory = '';
	let cleanup = () => {};
	let advisories: string[] = [];

	beforeEach(() => {
		resetSwarmState();
		const created = createSafeTestDir('scope-diagnostic-advisory-2096-');
		directory = created.dir;
		cleanup = created.cleanup;
		advisories = [];
		ensureAgentSession('architect-session', 'architect', directory);
	});

	afterEach(() => {
		resetSwarmState();
		cleanup();
	});

	function hook() {
		return createScopeGuardHook(
			{ enabled: true },
			directory,
			(_sessionId, message) => advisories.push(message),
		);
	}

	test('missing binding names architect recovery and injects the same advisory', async () => {
		const coder = ensureAgentSession('coder-missing', 'coder', directory);
		coder.currentTaskId = '1.1';
		const operation = hook().toolBefore(
			{ tool: 'write', sessionID: 'coder-missing', callID: 'missing' },
			{ args: { path: 'src/a.ts', content: 'x' } },
		);
		await expect(operation).rejects.toThrow(
			/SCOPE_NOT_DECLARED.*ACTION\[architect\].*declare_scope.*new Task call/i,
		);
		expect(advisories).toHaveLength(1);
		expect(advisories[0]).toContain('SCOPE_NOT_DECLARED');
	});

	test('expired durable generation reports when and injects recovery advisory', async () => {
		ensureAgentSession('coder-expired', 'coder', directory);
		installActiveScopeBinding({
			directory,
			childSessionId: 'coder-expired',
			taskId: '1.1',
			files: ['src/a.ts'],
		});
		const scopes = path.join(directory, '.swarm', 'scopes');
		const bindingPath = fs
			.readdirSync(scopes)
			.map((name) => path.join(scopes, name))
			.find((candidate) => path.basename(candidate).startsWith('binding-'));
		if (!bindingPath) throw new Error('durable fixture missing');
		const persisted = JSON.parse(fs.readFileSync(bindingPath, 'utf8'));
		transitionCoordinationState(directory, {
			namespace: 'scope-binding',
			entityKey: persisted.generationId,
			expectedRevision: null,
			generation: 1,
			status: persisted.lifecycleState,
			payload: JSON.stringify(persisted),
		});
		// Issue #3889: an explicit terminal tombstone now collects the
		// generation at once (immediate collection, no row retention floor),
		// so the durable expiry is produced the way production meets it — a
		// live row whose lease lapsed beyond the idle-revival window
		// (issue #2271) and can therefore no longer be revived. A fixed past
		// instant is enough for that: the resolver classifies expiry only by
		// "lapsed beyond the window", never by how long ago, so no clock is read.
		// Such a row is necessarily over the declaration age cap too (the lease
		// cannot end before the declaration), so the diagnostic names the age
		// cap as the cause — F-021 (swarm-pr-review): a future-timestamped
		// "expired while idle" no longer contradicts itself here.
		const expiresAt = 1_700_000_000_000; // 2023-11-14T22:13:20Z
		const seededRevision = listCoordinationStateRowsRaw(
			directory,
			'scope-binding',
			10,
		).find((row) => row.entityKey === persisted.generationId)?.revision;
		if (seededRevision === undefined)
			throw new Error('durable fixture row missing');
		transitionCoordinationState(directory, {
			namespace: 'scope-binding',
			entityKey: persisted.generationId,
			expectedRevision: seededRevision,
			generation: 1,
			status: 'live',
			payload: JSON.stringify({
				...persisted,
				revision: seededRevision + 1,
				// All three lease timestamps move together: a declaredAt that
				// postdates the lapsed lease is the "future declaredAt" row
				// shape AC4 classifies as store_unreadable.
				declaredAt: expiresAt - 60 * 60 * 1000,
				leaseStartedAt: expiresAt - 60 * 60 * 1000,
				updatedAt: expiresAt,
				expiresAt,
			}),
		});
		const operation = hook().toolBefore(
			{ tool: 'write', sessionID: 'coder-expired', callID: 'expired' },
			{ args: { path: 'src/a.ts', content: 'x' } },
		);
		await expect(operation).rejects.toThrow(
			/SCOPE_BINDING_EXPIRED.*exceeded the declaration age cap.*leaseExpiresAt=.*ACTION\[architect\]/,
		);
		expect(advisories).toHaveLength(1);
		expect(advisories[0]).toContain('SCOPE_BINDING_EXPIRED');

		// Disclosed bound (issue #3889 AC2): once maintenance has collected
		// the past-window row there is no generation left to describe, and
		// the generic recovery text replaces the expiry report.
		await flushScopeBindingMaintenance(directory);
		await expect(
			hook().toolBefore(
				{ tool: 'write', sessionID: 'coder-expired', callID: 'collected' },
				{ args: { path: 'src/a.ts', content: 'x' } },
			),
		).rejects.toThrow(/SCOPE_NOT_DECLARED.*ACTION\[architect\]/);
		expect(advisories).toHaveLength(2);
		expect(advisories[1]).toContain('SCOPE_NOT_DECLARED');
	});

	// F-021 (swarm-pr-review): the expired diagnostic has two causes — the
	// declaration age cap (pinned above; every beyond-window lapse is
	// necessarily over-age) and the plain idle expiry. This fixture pins the
	// OTHER branch: a lease lapsed minutes ago, a declaration well inside the
	// cap, revival refused by admission-pending deny evidence — so the
	// message must read "expired while idle" with its own timestamp.
	test('lapsed in-window generation with a pending deny reports the idle expiry', async () => {
		// Frozen so the fixture's "5 minutes ago / an hour before that"
		// arithmetic is exact: every Date.now() in this file — the fixture
		// stamps and the formatter's own now — reads the same fixed instant.
		// check:test-clock passes on the freezeClock reference, not on an
		// absence of clock reads (F-016).
		const restoreClock = freezeClock({ fixedNow: 1_800_000_000_000 });
		try {
			ensureAgentSession('coder-idle', 'coder', directory);
			installActiveScopeBinding({
				directory,
				childSessionId: 'coder-idle',
				taskId: '1.1',
				files: ['src/a.ts'],
			});
			const scopes = path.join(directory, '.swarm', 'scopes');
			const bindingPath = fs
				.readdirSync(scopes)
				.map((name) => path.join(scopes, name))
				.find((candidate) => path.basename(candidate).startsWith('binding-'));
			if (!bindingPath) throw new Error('durable fixture missing');
			const persisted = JSON.parse(fs.readFileSync(bindingPath, 'utf8'));
			// installActiveScopeBinding only writes the shadow file; the durable
			// coordination row is seeded here, then patched to the lapsed shape.
			const created = transitionCoordinationState(directory, {
				namespace: 'scope-binding',
				entityKey: persisted.generationId,
				expectedRevision: null,
				generation: 1,
				status: persisted.lifecycleState,
				payload: JSON.stringify(persisted),
			});
			expect(created.outcome, 'fixture row must be created').toBe('applied');
			const seeded = listCoordinationStateRowsRaw(
				directory,
				'scope-binding',
				10,
			).find((row) => row.entityKey === persisted.generationId);
			if (!seeded) throw new Error('durable fixture row missing');
			const now = Date.now();
			const lapsedAt = now - 5 * 60 * 1000;
			const patched = transitionCoordinationState(directory, {
				namespace: 'scope-binding',
				entityKey: persisted.generationId,
				expectedRevision: seeded.revision,
				generation: seeded.generation + 1,
				status: 'live',
				payload: JSON.stringify({
					...persisted,
					revision: seeded.revision + 1,
					// Lapsed 5 minutes ago (inside the idle-revival window),
					// declared an hour before the lapse — far inside the cap.
					declaredAt: lapsedAt - 60 * 60 * 1000,
					leaseStartedAt: lapsedAt - 60 * 60 * 1000,
					updatedAt: lapsedAt,
					expiresAt: lapsedAt,
				}),
			});
			expect(patched.outcome, 'fixture patch must apply').toBe('applied');
			// Revival must refuse so the resolution stays expired: an
			// admission-pending ledger entry for exactly this generation.
			const denyExisting = listCoordinationStateRowsRaw(
				directory,
				'scope-binding-deny',
				10,
			).find((row) => row.entityKey === 'deny-ledger');
			const denySeed = transitionCoordinationState(directory, {
				namespace: 'scope-binding-deny',
				entityKey: 'deny-ledger',
				expectedRevision: denyExisting?.revision ?? null,
				generation: (denyExisting?.generation ?? 0) + 1,
				status: 'active',
				payload: JSON.stringify({
					version: 1,
					entries: {
						[persisted.generationId]: {
							bindingId: persisted.bindingId,
							kind: 'admission-pending',
							revision: seeded.revision + 1,
							at: now,
							rowExpiresAt: lapsedAt + 60 * 60 * 1000,
						},
					},
				}),
			});
			expect(denySeed.outcome, 'deny seed must apply').toBe('applied');
			const operation = hook().toolBefore(
				{ tool: 'write', sessionID: 'coder-idle', callID: 'idle' },
				{ args: { path: 'src/a.ts', content: 'x' } },
			);
			await expect(operation).rejects.toThrow(
				/SCOPE_BINDING_EXPIRED.*expired while idle; expiredAt=.*ACTION\[architect\]/,
			);
			expect(advisories).toHaveLength(1);
			expect(advisories[0]).toContain('SCOPE_BINDING_EXPIRED');
		} finally {
			restoreClock();
		}
	});

	test('lane root escape reports a detected safe relative retry and advisory', async () => {
		const lane = path.join(directory, 'lane-a');
		fs.mkdirSync(lane, { recursive: true });
		ensureAgentSession('coder-lane', 'coder', lane);
		recordSessionWorkspaceRoot('coder-lane', lane);
		installActiveScopeBinding({
			directory: lane,
			childSessionId: 'coder-lane',
			taskId: '1.1',
			files: ['src/a.ts'],
		});
		const attempted = path.join(directory, 'src', 'a.ts');
		const operation = hook().toolBefore(
			{ tool: 'write', sessionID: 'coder-lane', callID: 'root-escape' },
			{ args: { path: attempted, content: 'x' } },
		);
		await expect(operation).rejects.toThrow(
			/SCOPE_ROOT_ESCAPE.*attempted target.*active root.*detected workspace-relative path "src\/a\.ts".*retry exactly/i,
		);
		expect(advisories).toHaveLength(1);
		expect(advisories[0]).toContain('ACTION[architect]');
	});

	test('wrong gate root emits workspace mismatch and architect advisory (FB-007)', async () => {
		const lane = path.join(directory, 'lane-mismatch');
		fs.mkdirSync(lane, { recursive: true });
		ensureAgentSession('coder-mismatch', 'coder', directory);
		installActiveScopeBinding({
			directory: lane,
			childSessionId: 'coder-mismatch',
			taskId: '1.1',
			files: ['src/a.ts'],
		});
		const operation = hook().toolBefore(
			{ tool: 'write', sessionID: 'coder-mismatch', callID: 'mismatch' },
			{ args: { path: 'src/a.ts', content: 'x' } },
		);
		await expect(operation).rejects.toThrow(
			/SCOPE_WORKSPACE_MISMATCH.*rooted at.*gate resolved.*ACTION\[architect\]/i,
		);
		expect(advisories).toHaveLength(1);
		expect(advisories[0]).toContain('SCOPE_WORKSPACE_MISMATCH');
	});
});
