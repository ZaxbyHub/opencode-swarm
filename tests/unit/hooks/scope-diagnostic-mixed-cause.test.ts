import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	listCoordinationStateRowsRaw,
	transitionCoordinationState,
} from '../../../src/db/coordination-store';
import { createScopeGuardHook } from '../../../src/hooks/scope-guard';
import type { DurableScopeBindingResolution } from '../../../src/scope/scope-persistence';
import { formatScopeResolutionDiagnostic } from '../../../src/scope/scope-resolution-diagnostic';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { installActiveScopeBinding } from '../../helpers/active-scope-binding';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock';

/** A valid scope-binding identity derived from a base (8-hex prefix swap). */
function derivedIdentity(base: string, tag: number): string {
	return `${(0xa0000000 + tag).toString(16)}${base.slice(8)}`;
}

describe('issue #2096 mixed-cause scope diagnostic advisories', () => {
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
	// F-001/F-007 (swarm-pr-review): a MIXED expired set — one over-age
	// candidate beside an idle-lapsed one — must not attribute the age-cap
	// cause (or the over-age candidate's lease) to the whole result, and must
	// not fall back to a self-contradicting idle message either. The
	// resolver threads full-set ageCaps (F-014); the formatter names the
	// subset with ITS lease.
	test('mixed expired set names the age-cap subset with its own lease', async () => {
		const restoreClock = freezeClock({ fixedNow: 1_800_000_000_000 });
		try {
			ensureAgentSession('coder-mixed', 'coder', directory);
			installActiveScopeBinding({
				directory,
				childSessionId: 'coder-mixed',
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
			// Primary row: idle-lapsed, declared well inside the cap.
			const idleAt = now - 5 * 60 * 1000;
			const patched = transitionCoordinationState(directory, {
				namespace: 'scope-binding',
				entityKey: persisted.generationId,
				expectedRevision: seeded.revision,
				generation: seeded.generation + 1,
				status: 'live',
				payload: JSON.stringify({
					...persisted,
					revision: seeded.revision + 1,
					declaredAt: now - 2 * 60 * 60 * 1000,
					leaseStartedAt: now - 2 * 60 * 60 * 1000,
					updatedAt: now - 10 * 60 * 1000,
					expiresAt: idleAt,
				}),
			});
			expect(patched.outcome, 'idle row patch must apply').toBe('applied');
			// Second candidate for the SAME task + owner: over-age with a
			// future lease (the age cap fires before expiresAt). Identities
			// must keep the UUID shape isScopeBindingIdentity enforces.
			const overAgeLease = now + 30 * 60 * 1000;
			const declaredAt = now - 25 * 60 * 60 * 1000;
			const overAgeGeneration = derivedIdentity(persisted.generationId, 1);
			const extra = transitionCoordinationState(directory, {
				namespace: 'scope-binding',
				entityKey: overAgeGeneration,
				expectedRevision: null,
				generation: 1,
				status: 'live',
				payload: JSON.stringify({
					...persisted,
					generationId: overAgeGeneration,
					bindingId: derivedIdentity(persisted.bindingId, 2),
					revision: 1,
					declaredAt,
					leaseStartedAt: declaredAt,
					updatedAt: now,
					expiresAt: overAgeLease,
				}),
			});
			expect(extra.outcome, 'over-age row seed must apply').toBe('applied');
			// Third candidate: admission-pending with a FUTURE lease LARGER
			// than the over-age one. The whole-set maximum therefore belongs
			// to THIS candidate — a formatter that printed the global max
			// (the pre-fix F-007 behavior) would show this lease instead of
			// the over-age subset's, so the assertions below discriminate
			// the attribution fix, not just the wording.
			const pendingLease = now + 2 * 60 * 60 * 1000;
			const pendingGeneration = derivedIdentity(persisted.generationId, 3);
			const pendingRow = transitionCoordinationState(directory, {
				namespace: 'scope-binding',
				entityKey: pendingGeneration,
				expectedRevision: null,
				generation: 1,
				status: 'live',
				payload: JSON.stringify({
					...persisted,
					generationId: pendingGeneration,
					bindingId: derivedIdentity(persisted.bindingId, 4),
					revision: 1,
					declaredAt: now - 60 * 60 * 1000,
					leaseStartedAt: now - 60 * 60 * 1000,
					updatedAt: now,
					expiresAt: pendingLease,
				}),
			});
			expect(pendingRow.outcome, 'pending row seed must apply').toBe('applied');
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
						[pendingGeneration]: {
							bindingId: derivedIdentity(persisted.bindingId, 4),
							kind: 'admission-pending',
							revision: 1,
							at: now,
							rowExpiresAt: pendingLease,
						},
					},
				}),
			});
			expect(denySeed.outcome, 'deny seed must apply').toBe('applied');
			const operation = hook().toolBefore(
				{ tool: 'write', sessionID: 'coder-mixed', callID: 'mixed' },
				{ args: { path: 'src/a.ts', content: 'x' } },
			);
			await expect(operation).rejects.toThrow(
				/SCOPE_BINDING_EXPIRED.*1 of 3 candidates exceeded the declaration age cap/,
			);
			expect(advisories).toHaveLength(1);
			// The printed lease must be the OVER-AGE candidate's lease — NOT
			// the pending candidate's larger whole-set maximum (the pre-fix
			// F-007 behavior) and NOT the idle candidate's past one — and the
			// whole-result idle wording must not appear.
			expect(advisories[0]).toContain(
				`leaseExpiresAt=${new Date(overAgeLease).toISOString()}`,
			);
			expect(advisories[0]).not.toContain(
				`leaseExpiresAt=${new Date(pendingLease).toISOString()}`,
			);
			expect(advisories[0]).not.toContain('expired while idle');
		} finally {
			restoreClock();
		}
	});

	// F-012 (swarm-pr-review): an admission-pending candidate keeps a LIVE
	// row with a FUTURE lease yet resolves as expired — "expired while idle"
	// with a future timestamp contradicts itself. The formatter must name
	// the active-lease denial instead.
	test('future-lease admission-pending candidate reports an active-lease denial, not idle expiry', async () => {
		const restoreClock = freezeClock({ fixedNow: 1_800_000_000_000 });
		try {
			ensureAgentSession('coder-pending', 'coder', directory);
			installActiveScopeBinding({
				directory,
				childSessionId: 'coder-pending',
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
			// Live row, in-window declaration, FUTURE lease — expired only
			// because of the admission-pending deny entry seeded below.
			const futureLease = now + 30 * 60 * 1000;
			const patched = transitionCoordinationState(directory, {
				namespace: 'scope-binding',
				entityKey: persisted.generationId,
				expectedRevision: seeded.revision,
				generation: seeded.generation + 1,
				status: 'live',
				payload: JSON.stringify({
					...persisted,
					revision: seeded.revision + 1,
					declaredAt: now - 60 * 60 * 1000,
					leaseStartedAt: now - 60 * 60 * 1000,
					updatedAt: now,
					expiresAt: futureLease,
				}),
			});
			expect(patched.outcome, 'future-lease row patch must apply').toBe(
				'applied',
			);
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
							rowExpiresAt: futureLease,
						},
					},
				}),
			});
			expect(denySeed.outcome, 'deny seed must apply').toBe('applied');
			const operation = hook().toolBefore(
				{ tool: 'write', sessionID: 'coder-pending', callID: 'pending' },
				{ args: { path: 'src/a.ts', content: 'x' } },
			);
			await expect(operation).rejects.toThrow(
				/SCOPE_BINDING_EXPIRED.*denied while its lease is still active.*leaseExpiresAt=/,
			);
			expect(advisories).toHaveLength(1);
			expect(advisories[0]).not.toContain('expired while idle');
			expect(advisories[0]).toContain(
				`leaseExpiresAt=${new Date(futureLease).toISOString()}`,
			);
		} finally {
			restoreClock();
		}
	});

	// F-014 (swarm-pr-review): the resolver truncates candidates to the
	// first 8 shown, but age classification must run over the FULL expired
	// set. Nine over-age rows make the slice-derived count 8 (never equal
	// to total 9) — only the threaded full-set ageCaps can produce the
	// all-over-age wording here; a slice fallback would render "8 of 9".
	test('age-cap classification uses the full expired set, not the shown slice', async () => {
		const restoreClock = freezeClock({ fixedNow: 1_800_000_000_000 });
		try {
			ensureAgentSession('coder-slice', 'coder', directory);
			installActiveScopeBinding({
				directory,
				childSessionId: 'coder-slice',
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
			const futureLease = now + 30 * 60 * 1000;
			const declaredAt = now - 25 * 60 * 60 * 1000;
			// Primary row over-age as well.
			const patched = transitionCoordinationState(directory, {
				namespace: 'scope-binding',
				entityKey: persisted.generationId,
				expectedRevision: seeded.revision,
				generation: seeded.generation + 1,
				status: 'live',
				payload: JSON.stringify({
					...persisted,
					revision: seeded.revision + 1,
					declaredAt,
					leaseStartedAt: declaredAt,
					updatedAt: now,
					expiresAt: futureLease,
				}),
			});
			expect(patched.outcome, 'primary patch must apply').toBe('applied');
			// Eight more over-age rows: nine expired in total, so the shown
			// slice (8) can never equal totalCandidates (9). Identities keep
			// the UUID shape isScopeBindingIdentity enforces.
			for (let index = 0; index < 8; index += 1) {
				const generationId = derivedIdentity(
					persisted.generationId,
					10 + index,
				);
				const extra = transitionCoordinationState(directory, {
					namespace: 'scope-binding',
					entityKey: generationId,
					expectedRevision: null,
					generation: 1,
					status: 'live',
					payload: JSON.stringify({
						...persisted,
						generationId,
						bindingId: derivedIdentity(persisted.bindingId, 20 + index),
						revision: 1,
						declaredAt,
						leaseStartedAt: declaredAt,
						updatedAt: now,
						expiresAt: futureLease,
					}),
				});
				expect(extra.outcome, `over-age row ${index} seed must apply`).toBe(
					'applied',
				);
			}
			const operation = hook().toolBefore(
				{ tool: 'write', sessionID: 'coder-slice', callID: 'slice' },
				{ args: { path: 'src/a.ts', content: 'x' } },
			);
			await expect(operation).rejects.toThrow(
				/SCOPE_BINDING_EXPIRED.*exceeded the declaration age cap/,
			);
			expect(advisories).toHaveLength(1);
			// Slice-derived counting would say "8 of 9" and take the mixed
			// branch; the full-set count (9 of 9) must take the all-over-age
			// branch instead.
			expect(advisories[0]).not.toContain('of 9');
		} finally {
			restoreClock();
		}
	});

	// F-014 formatter contract: when the resolution carries full-set
	// ageCaps, the formatter must count from THEM — the shown candidates
	// here contain no over-age row at all, so a slice fallback would take
	// the idle/pending branch and this assertion would fail.
	test('formatter counts age caps from the threaded full-set facts', () => {
		const shown = Array.from({ length: 8 }, (_, index) => ({
			bindingId: `b${index}`,
			generationId: `g${index}`,
			revision: 1,
		}));
		const maxLease = 1_800_000_300_000;
		const resolution = {
			status: 'expired',
			candidates: shown,
			totalCandidates: 9,
			ageCaps: { count: 3, maxLeaseExpiresAt: maxLease },
		} as unknown as DurableScopeBindingResolution;
		const message = formatScopeResolutionDiagnostic({
			resolution,
			taskId: '1.1',
			sessionId: 'coder-formatter',
		});
		expect(message).toContain(
			'3 of 9 candidates exceeded the declaration age cap (MAX_SCOPE_BINDING_AGE_MS)',
		);
		expect(message).toContain(
			`leaseExpiresAt=${new Date(maxLease).toISOString()}`,
		);
		expect(message).not.toContain('expired while idle');
	});
});
