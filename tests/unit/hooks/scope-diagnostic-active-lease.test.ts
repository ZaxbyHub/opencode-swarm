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

describe('issue #2096 active-lease (future-lease) diagnostic branches', () => {
	let directory = '';
	let cleanup = () => {};
	let advisories: string[] = [];

	beforeEach(() => {
		resetSwarmState();
		const created = createSafeTestDir('scope-diagnostic-active-lease-');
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

	function readBindingPath(): string {
		const scopes = path.join(directory, '.swarm', 'scopes');
		const bindingPath = fs
			.readdirSync(scopes)
			.map((name) => path.join(scopes, name))
			.find((candidate) => path.basename(candidate).startsWith('binding-'));
		if (!bindingPath) throw new Error('durable fixture missing');
		return bindingPath;
	}

	// F-012/R1 (swarm-pr-review): the active-lease classification must run
	// over the FULL expired set, not the shown slice. Nine future-lease,
	// in-window candidates make the slice-derived count 8 (never equal to
	// total 9) — only the threaded full-set activeLeases can produce the
	// whole-set active-lease wording here; a slice fallback would render
	// "8 of 9 candidates still hold an active lease".
	test('active-lease classification uses the full expired set, not the shown slice', async () => {
		const restoreClock = freezeClock({ fixedNow: 1_800_000_000_000 });
		try {
			ensureAgentSession('coder-active', 'coder', directory);
			installActiveScopeBinding({
				directory,
				childSessionId: 'coder-active',
				taskId: '1.1',
				files: ['src/a.ts'],
			});
			const persisted = JSON.parse(fs.readFileSync(readBindingPath(), 'utf8'));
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
				20,
			).find((row) => row.entityKey === persisted.generationId);
			if (!seeded) throw new Error('durable fixture row missing');
			const now = Date.now();
			const futureLease = now + 30 * 60 * 1000;
			const declaredAt = now - 60 * 60 * 1000;
			// Primary row: live, in-window, FUTURE lease.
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
			// Eight more future-lease, in-window rows: nine expired in total,
			// so the shown slice (8) can never equal totalCandidates (9).
			const generations = [persisted.generationId];
			for (let index = 0; index < 8; index += 1) {
				const generationId = derivedIdentity(
					persisted.generationId,
					10 + index,
				);
				generations.push(generationId);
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
				expect(extra.outcome, `future-lease row ${index} seed must apply`).toBe(
					'applied',
				);
			}
			// Admission-pending deny for every generation: that is what puts
			// a live, future-lease row into the expired set at all. Each
			// entry mirrors its row's bindingId and revision.
			const entries: Record<string, unknown> = {};
			for (const [index, generationId] of generations.entries()) {
				entries[generationId] = {
					bindingId:
						index === 0
							? persisted.bindingId
							: derivedIdentity(persisted.bindingId, 20 + index),
					kind: 'admission-pending',
					revision: index === 0 ? seeded.revision + 1 : 1,
					at: now,
					rowExpiresAt: futureLease,
				};
			}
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
				payload: JSON.stringify({ version: 1, entries }),
			});
			expect(denySeed.outcome, 'deny seed must apply').toBe('applied');
			const operation = hook().toolBefore(
				{ tool: 'write', sessionID: 'coder-active', callID: 'active' },
				{ args: { path: 'src/a.ts', content: 'x' } },
			);
			await expect(operation).rejects.toThrow(
				/SCOPE_BINDING_EXPIRED.*denied while its lease is still active.*leaseExpiresAt=/,
			);
			expect(advisories).toHaveLength(1);
			// Slice-derived counting would say "8 of 9" and take the mixed
			// branch; the full-set count (9 of 9) must take the whole-set
			// active-lease branch instead.
			expect(advisories[0]).not.toContain('of 9');
			expect(advisories[0]).not.toContain('expired while idle');
		} finally {
			restoreClock();
		}
	});

	// F-012/R1 formatter contract: when the resolution carries full-set
	// activeLeases, the formatter must count from THEM — the shown
	// candidates here are all past-lease, so a slice fallback would take
	// the idle branch and this assertion would fail. Also pins the mixed
	// active wording (3 of 9), not a whole-set attribution.
	test('formatter counts active leases from the threaded full-set facts', () => {
		const shown = Array.from({ length: 8 }, (_, index) => ({
			bindingId: `b${index}`,
			generationId: `g${index}`,
			revision: 1,
			expiresAt: 1_700_000_000_000,
		}));
		const maxLease = 1_800_001_800_000;
		const resolution = {
			status: 'expired',
			candidates: shown,
			totalCandidates: 9,
			ageCaps: { count: 0, maxLeaseExpiresAt: Number.NaN },
			activeLeases: { count: 3, maxLeaseExpiresAt: maxLease },
		} as unknown as DurableScopeBindingResolution;
		const message = formatScopeResolutionDiagnostic({
			resolution,
			taskId: '1.1',
			sessionId: 'coder-formatter',
		});
		expect(message).toContain(
			'3 of 9 candidates still hold an active lease (deny-ledger entry)',
		);
		expect(message).toContain(
			`leaseExpiresAt=${new Date(maxLease).toISOString()}`,
		);
		expect(message).not.toContain('expired while idle');
		expect(message).not.toContain('denied while its lease is still active; ');
	});
});
