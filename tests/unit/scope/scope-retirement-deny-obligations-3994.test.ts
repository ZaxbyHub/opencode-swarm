import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Plan } from '../../../src/config/plan-schema';
import {
	closeAllProjectDbs,
	listCoordinationStateRowsRaw,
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
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';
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
}, 120_000);

afterEach(() => {
	clock.restore();
	clearScopeBindings();
	closeAllProjectDbs();
	for (const root of roots.splice(0)) removeTreeWithRetry(root);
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
});
