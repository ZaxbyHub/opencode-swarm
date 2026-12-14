import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Plan } from '../../../src/config/plan-schema';
import {
	closeAllProjectDbs,
	listCoordinationStateRowsRaw,
	transitionCoordinationState,
} from '../../../src/db';
import { getProjectDb } from '../../../src/db/project-db';
import {
	clearScopeBindings,
	createScopeBinding,
	MAX_SCOPE_BINDING_AGE_MS,
	type ScopeBinding,
} from '../../../src/scope/scope-binding';
import {
	_scopePersistenceInternals,
	persistAndRegisterScopeBinding,
	refreshScopeBindingLease,
	resolveAuthorizedScopeBindingDetailed,
	tombstoneScopeBinding,
} from '../../../src/scope/scope-persistence';
import { safeRmAllRecursive } from '../../helpers/safe-test-dir';
import {
	createClock,
	makeProject,
	NOW,
	patchDurableBinding,
	TASK,
} from '../background/scope-binding-renewal-fixtures';

const HOUR = 60 * 60 * 1000;
const roots: string[] = [];
const clock = createClock();
let directory = '';
let plan: Plan;

function binding(owner = 'owner'): ScopeBinding {
	const value = createScopeBinding({
		directory,
		plan,
		taskId: TASK,
		files: ['src/a.ts'],
		ownerSessionId: owner,
		ownerMessageId: 'dispatch-call',
		dispatchCallId: 'dispatch-call',
		activation: 'active',
		source: 'plan',
	});
	if (!value) throw new Error('binding fixture failed');
	return {
		...value,
		childSessionId: owner,
		parentOwnerSessionId: 'parent',
		parentCallId: 'dispatch-call',
	};
}

function ledgerEntries(): Record<string, Record<string, unknown>> {
	const payload = listCoordinationStateRowsRaw(
		directory,
		'scope-binding-deny',
		10,
	).find((row) => row.entityKey === 'deny-ledger')?.payload;
	return payload
		? (
				JSON.parse(payload) as {
					entries: Record<string, Record<string, unknown>>;
				}
			).entries
		: {};
}

/** Replace the deny ledger with exactly these entries (F-019 fixture). */
function seedDenyLedger(entries: Record<string, unknown>): void {
	const existing = listCoordinationStateRowsRaw(
		directory,
		'scope-binding-deny',
		10,
	).find((row) => row.entityKey === 'deny-ledger');
	const result = transitionCoordinationState(directory, {
		namespace: 'scope-binding-deny',
		entityKey: 'deny-ledger',
		expectedRevision: existing?.revision ?? null,
		generation: (existing?.generation ?? 0) + 1,
		status: 'active',
		payload: JSON.stringify({ version: 1, entries }),
	});
	if (result.outcome !== 'applied') throw new Error('deny-ledger seed failed');
}

function resolution(owner = 'owner') {
	return resolveAuthorizedScopeBindingDetailed({
		directory,
		taskId: TASK,
		activeSessionId: owner,
	});
}

/** Bump the durable revision without changing the in-memory caller snapshot. */
function bumpDurableRevision(value: ScopeBinding): void {
	const result = _scopePersistenceInternals.transitionScopeBindingState(
		directory,
		{
			...value,
			revision: value.revision + 1,
			updatedAt: NOW,
			expiresAt: NOW + HOUR,
		},
		value.revision,
	);
	if (!result.ok) throw new Error(result.message);
}

beforeEach(() => {
	clock.set(NOW);
	({ dir: directory, plan } = makeProject());
	// Register the fixture dir: the afterEach root drain previously ran against
	// an empty array and leaked one project dir per test (F-012).
	roots.push(directory);
}, 120_000);

afterEach(() => {
	clock.restore();
	clearScopeBindings();
	closeAllProjectDbs();
	// safeRmAllRecursive attempts EVERY drained target before aggregating
	// failures, so one EBUSY throw cannot strand the remaining roots (F-004);
	// each target keeps the safeRmRecursive budget, covering the Windows
	// EBUSY class the 4×25 ms removeTreeWithRetry budget cannot (F-013).
	safeRmAllRecursive(roots.splice(0));
}, 120_000);

describe('scope retirement deny obligations (#3994)', () => {
	test.each([
		'superseded',
		'revoked',
	] as const)('O5: stale deliberate %s retirement records a terminal deny', async (reason) => {
		const original = binding();
		const persisted = await persistAndRegisterScopeBinding(directory, original);
		expect(persisted.ok).toBe(true);
		if (!persisted.ok) throw new Error(persisted.message);
		bumpDurableRevision(persisted.value);
		expect(resolution().status).toBe('found');
		_scopePersistenceInternals.releaseAdmissionPending(
			directory,
			original.generationId,
			persisted.value.revision,
		);
		closeAllProjectDbs();
		const retired = await tombstoneScopeBinding(
			directory,
			persisted.value,
			reason,
		);
		expect(retired).toMatchObject({ ok: false, code: 'SCOPE_BINDING_STALE' });
		if (retired.ok) throw new Error('stale retirement unexpectedly succeeded');
		expect(ledgerEntries()[original.generationId]).toMatchObject({
			kind: 'terminal',
		});
		expect(retired.message).toContain('durable retirement deny was recorded');
		expect(resolution().status).not.toBe('found');
	}, 120_000);

	test('O6: stale expired retirement remains a plain stale result without a deny', async () => {
		const original = binding();
		const persisted = await persistAndRegisterScopeBinding(directory, original);
		expect(persisted.ok).toBe(true);
		if (!persisted.ok) throw new Error(persisted.message);
		bumpDurableRevision(persisted.value);
		expect(resolution().status).toBe('found');

		const retired = await tombstoneScopeBinding(
			directory,
			persisted.value,
			'expired',
		);
		expect(retired).toMatchObject({
			ok: false,
			code: 'SCOPE_BINDING_STALE',
			message: 'Tombstone CAS revision is stale.',
		});
		expect(ledgerEntries()[original.generationId]).toBeUndefined();
		expect(resolution().status).toBe('found');
	}, 120_000);

	test('O7: stale deny-ledger write fault returns persistence failure and installs an in-memory deny', async () => {
		const original = binding();
		const persisted = await persistAndRegisterScopeBinding(directory, original);
		expect(persisted.ok).toBe(true);
		if (!persisted.ok) throw new Error(persisted.message);
		bumpDurableRevision(persisted.value);
		expect(resolution().status).toBe('found');
		_scopePersistenceInternals.releaseAdmissionPending(
			directory,
			original.generationId,
			persisted.value.revision,
		);

		const db = getProjectDb(directory);
		db.run(
			`CREATE TRIGGER fail_deny_ledger BEFORE UPDATE ON coordination_state
				 WHEN OLD.namespace = 'scope-binding-deny' AND OLD.entity_key = 'deny-ledger'
				 BEGIN SELECT RAISE(ABORT, 'injected deny-ledger fault'); END`,
		);
		const retired = await tombstoneScopeBinding(
			directory,
			persisted.value,
			'revoked',
		);
		db.run('DROP TRIGGER fail_deny_ledger');
		expect(retired).toMatchObject({
			ok: false,
			code: 'SCOPE_BINDING_PERSISTENCE_FAILED',
		});
		expect(ledgerEntries()[original.generationId]).toBeUndefined();
		expect(resolution().status).not.toBe('found');
	}, 120_000);

	test('O8: a later revision cannot escape a recorded stale-revision deny', async () => {
		const original = binding();
		const persisted = await persistAndRegisterScopeBinding(directory, original);
		expect(persisted.ok).toBe(true);
		if (!persisted.ok) throw new Error(persisted.message);
		bumpDurableRevision(persisted.value);
		expect(resolution().status).toBe('found');
		_scopePersistenceInternals.releaseAdmissionPending(
			directory,
			original.generationId,
			persisted.value.revision,
		);
		closeAllProjectDbs();
		const stale = await tombstoneScopeBinding(
			directory,
			persisted.value,
			'superseded',
		);
		expect(stale).toMatchObject({ ok: false, code: 'SCOPE_BINDING_STALE' });

		const refreshed = await refreshScopeBindingLease({
			directory,
			bindingId: original.bindingId,
			generationId: original.generationId,
			expectedRevision: original.revision + 1,
			activeSessionId: original.ownerSessionId,
			taskId: original.taskId,
		});
		expect(refreshed).toMatchObject({ ok: false });
		expect(resolution().status).not.toBe('found');
		expect(ledgerEntries()[original.generationId]).toMatchObject({
			kind: 'terminal',
		});
	}, 120_000);

	test('O11: TTL removes a stale deny only after the age ceiling already refuses the generation', async () => {
		const original = binding();
		const persisted = await persistAndRegisterScopeBinding(directory, original);
		expect(persisted.ok).toBe(true);
		if (!persisted.ok) throw new Error(persisted.message);
		bumpDurableRevision(persisted.value);
		expect(resolution().status).toBe('found');
		_scopePersistenceInternals.releaseAdmissionPending(
			directory,
			original.generationId,
			persisted.value.revision,
		);
		const stale = await tombstoneScopeBinding(
			directory,
			persisted.value,
			'revoked',
		);
		expect(stale).toMatchObject({ ok: false, code: 'SCOPE_BINDING_STALE' });
		expect(ledgerEntries()[original.generationId]).toMatchObject({
			kind: 'terminal',
		});

		clock.set(NOW + MAX_SCOPE_BINDING_AGE_MS + 1);
		_scopePersistenceInternals.releaseAdmissionPending(
			directory,
			'no-pending-entry',
			1,
		);
		expect(ledgerEntries()[original.generationId]).toBeUndefined();
		expect(resolution().status).toBe('expired');
	}, 120_000);

	// F-019 (swarm-pr-review): the sink's ledger write prunes while the row
	// it is about to delete still exists. Under FIFO pressure that prune used
	// to mark the retiring generation rowLive — a marker that outlives the
	// row it protects and holds the entry FIFO-protected until its 24 h TTL.
	// The write now names the generation whose row dies in the same
	// transaction; the prune keeps the entry but never marks it, so it
	// follows normal dead-row eviction instead.
	test('O12: a successful retire under FIFO pressure leaves an unmarked, evictable dead-row entry', async () => {
		const original = binding();
		const persisted = await persistAndRegisterScopeBinding(directory, original);
		expect(persisted.ok).toBe(true);
		if (!persisted.ok) throw new Error(persisted.message);
		_scopePersistenceInternals.releaseAdmissionPending(
			directory,
			original.generationId,
			persisted.value.revision,
		);
		// 2048 already-marked terminals plus one UNMARKED dead-row filler
		// plus the fresh terminal each ledger write records for the target =
		// 2050 > 2048, so every write's prune runs its FIFO pass with both
		// unmarked entries inside it — the dead filler (oldest, no row) is
		// the first evictable victim, which exercises victim selection
		// instead of leaving the target as the sole candidate (F-009).
		const fillers: Record<string, unknown> = {};
		for (let index = 0; index < 2048; index += 1) {
			fillers[`filler-${String(index).padStart(5, '0')}`] = {
				bindingId: `filler-${index}`,
				kind: 'terminal',
				revision: 1,
				at: NOW - 10_000,
				rowExpiresAt: NOW + HOUR,
				rowLive: true,
			};
		}
		fillers['dead-filler-00000'] = {
			bindingId: 'dead-filler',
			kind: 'terminal',
			revision: 1,
			at: NOW - 20_000,
			rowExpiresAt: NOW + HOUR,
		};
		seedDenyLedger(fillers);
		const retired = await tombstoneScopeBinding(
			directory,
			persisted.value,
			'revoked',
		);
		expect(retired.ok).toBe(true);
		const row = listCoordinationStateRowsRaw(
			directory,
			'scope-binding',
			100,
		).find((item) => item.entityKey === original.generationId);
		expect(
			row,
			'premise: the successful retire deletes the durable row',
		).toBeUndefined();
		const entry = ledgerEntries()[original.generationId];
		expect(
			entry,
			'the terminal deny for the deleted row stays recorded',
		).toMatchObject({ kind: 'terminal' });
		expect(
			entry?.rowLive,
			'the rowLive marker must not outlive the row it protects (F-019)',
		).toBeUndefined();
		expect(
			ledgerEntries()['dead-filler-00000'],
			'the oldest unmarked dead-row entry is evicted as the FIFO victim (F-009)',
		).toBeUndefined();
		// One more pressured ledger write: a dead-row entry is evictable
		// under the FIFO cap instead of staying protected until its TTL.
		_scopePersistenceInternals.releaseAdmissionPending(
			directory,
			'no-such-generation',
			1,
		);
		expect(
			ledgerEntries()[original.generationId],
			'a dead-row entry must be evictable under FIFO pressure',
		).toBeUndefined();
	}, 120_000);
});
