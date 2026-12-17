import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	_noteChildSessionEventAtForTesting,
	_resetChildActivityForTesting,
} from '../../../src/background/child-activity';
import { maintainBackgroundDelegations } from '../../../src/background/pending-delegations';
import type { Plan } from '../../../src/config/plan-schema';
import {
	listCoordinationStateRowsRaw,
	transitionCoordinationState,
} from '../../../src/db';
import { closeAllProjectDbs as closeProjectDbs } from '../../../src/db/project-db';
import {
	clearScopeBindings,
	createClaimedScopeBinding,
	createPrFeedbackScopeBinding,
	createScopeBinding,
	getActiveScopeBindingsForSession,
	getAuthorizedPrFeedbackScopeBinding,
	MAX_SCOPE_BINDING_AGE_MS,
	type ScopeBinding,
} from '../../../src/scope/scope-binding';
import {
	_scopePersistenceInternals,
	claimScopeBindingForChildDurably,
	persistAndRegisterScopeBinding,
	refreshScopeBindingLease,
	renewClaimedScopeBindingForDelegation,
	resolveAuthorizedPrFeedbackScopeBindingFromDisk,
	resolveAuthorizedScopeBindingDetailed,
	resolveAuthorizedScopeBindingForSessionDetailed,
} from '../../../src/scope/scope-persistence';
import { safeRmAllRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import {
	CALL,
	CHILD,
	createClock,
	makeProject,
	NOW,
	patchDurableBinding,
	seedClaimedBinding,
	seedLiveRound,
	seedPendingRecord,
	TASK,
} from '../background/scope-binding-renewal-fixtures';

const HOUR = 60 * 60 * 1000;
const roots: string[] = [];
const clock = createClock();
const originalBeforeIdleRevivalRecheck =
	_scopePersistenceInternals.beforeIdleRevivalRecheck;
let directory = '';
let plan: Plan;

function fixture(): string {
	const value = canonicalMkdtemp('scope-age-obligations-3992-');
	roots.push(value);
	return value;
}

function binding(owner: string, message: string): ScopeBinding {
	const value = createScopeBinding({
		directory,
		plan,
		taskId: TASK,
		files: ['src/a.ts'],
		ownerSessionId: owner,
		ownerMessageId: message,
		source: 'declare_scope',
	});
	if (!value) throw new Error('binding fixture failed');
	return value;
}

function seed(row: ScopeBinding): void {
	const result = transitionCoordinationState(directory, {
		namespace: 'scope-binding',
		entityKey: row.generationId,
		generation: 1,
		status: row.lifecycleState,
		payload: JSON.stringify(row),
	});
	if (result.outcome !== 'applied') throw new Error('scope row seed failed');
}

function durable(generationId: string): ScopeBinding {
	const row = listCoordinationStateRowsRaw(
		directory,
		'scope-binding',
		100,
	).find((item) => item.entityKey === generationId);
	if (!row) throw new Error('durable binding missing');
	return JSON.parse(row.payload) as ScopeBinding;
}

function ledgerPayload(): string | undefined {
	return listCoordinationStateRowsRaw(directory, 'scope-binding-deny', 10).find(
		(row) => row.entityKey === 'deny-ledger',
	)?.payload;
}

beforeEach(() => {
	clock.set(NOW);
	_resetChildActivityForTesting();
	({ dir: directory, plan } = makeProject());
	// Register the fixture dir: without this the afterEach root drain ran
	// against an empty array and one project dir leaked per test (F-011).
	roots.push(directory);
}, 120_000);

afterEach(() => {
	_scopePersistenceInternals.beforeIdleRevivalRecheck =
		originalBeforeIdleRevivalRecheck;
	clearScopeBindings();
	_resetChildActivityForTesting();
	clock.restore();
	closeProjectDbs();
	// safeRmAllRecursive attempts EVERY drained target before aggregating
	// failures, so one EBUSY throw cannot strand the remaining roots (F-004);
	// each target keeps the safeRmRecursive ≈15 s + GC budget, covering the
	// Windows EBUSY class removeTreeWithRetry's 4×25 ms budget cannot (F-013).
	safeRmAllRecursive(roots.splice(0));
}, 120_000);

describe('durable declaration age ceiling obligations (#3992)', () => {
	test('O1: maintenance leaves over-age live rows unchanged and claimed renewal refuses', async () => {
		const claimed = await seedClaimedBinding(directory, plan);
		const reservationId = await seedLiveRound(directory);
		await seedPendingRecord(directory, reservationId);
		const declaredAt = NOW - MAX_SCOPE_BINDING_AGE_MS - 1;
		patchDurableBinding(directory, claimed.generationId, {
			declaredAt,
			updatedAt: NOW,
			leaseStartedAt: NOW,
			expiresAt: NOW + HOUR,
		});

		_noteChildSessionEventAtForTesting(CHILD, 'event', NOW);
		await maintainBackgroundDelegations(directory, {
			staleTimeoutMs: 30 * 60 * 1000,
		});
		const afterMaintenance = durable(claimed.generationId);
		expect(afterMaintenance.revision).toBe(claimed.revision);
		expect(afterMaintenance.expiresAt).toBe(NOW + HOUR);
		expect(afterMaintenance.declaredAt).toBe(declaredAt);

		const refreshed = await renewClaimedScopeBindingForDelegation({
			directory,
			childSessionId: CHILD,
			taskId: TASK,
			dispatchCallId: CALL,
		});
		expect(refreshed).toMatchObject({
			ok: false,
			code: 'SCOPE_BINDING_EXPIRED',
		});
		expect(durable(claimed.generationId)).toEqual(afterMaintenance);
	}, 120_000);

	test.each([
		[
			'unexpired',
			(row: ScopeBinding) => ({
				...row,
				declaredAt: NOW - 25 * HOUR,
				expiresAt: NOW + HOUR,
			}),
		],
		[
			'lapsed-inside-revival-window',
			(row: ScopeBinding) => ({
				...row,
				declaredAt: NOW - 25 * HOUR,
				updatedAt: NOW - 5 * 60_000,
				leaseStartedAt: NOW - 5 * 60_000,
				expiresAt: NOW - 5 * 60_000,
			}),
		],
	])(
		'O2: session-restart reader returns expired for over-age %s rows',
		async (_shape, makeRow) => {
			const claimed = await seedClaimedBinding(directory, plan);
			const row = makeRow(durable(claimed.generationId));
			patchDurableBinding(directory, claimed.generationId, row);
			clearScopeBindings();
			closeProjectDbs();
			const resolution = resolveAuthorizedScopeBindingForSessionDetailed({
				directory,
				activeSessionId: CHILD,
			});
			expect(resolution.status).toBe('expired');
			expect(durable(claimed.generationId).revision).toBe(claimed.revision);
			expect(durable(claimed.generationId).expiresAt).toBe(row.expiresAt);
		},
		120_000,
	);

	test('O2 guardrail: revival re-read refuses a row that became over-age after the initial check', async () => {
		const claimed = await seedClaimedBinding(directory, plan);
		patchDurableBinding(directory, claimed.generationId, {
			declaredAt: NOW - 23 * HOUR,
			updatedAt: NOW - 5 * 60_000,
			leaseStartedAt: NOW - 5 * 60_000,
			expiresAt: NOW - 5 * 60_000,
		});
		_scopePersistenceInternals.beforeIdleRevivalRecheck = () => {
			patchDurableBinding(directory, claimed.generationId, {
				declaredAt: NOW - 25 * HOUR,
			});
		};
		clearScopeBindings();

		const resolution = resolveAuthorizedScopeBindingDetailed({
			directory,
			taskId: TASK,
			activeSessionId: CHILD,
		});

		expect(resolution.status).toBe('expired');
		expect(durable(claimed.generationId)).toMatchObject({
			revision: claimed.revision,
			declaredAt: NOW - 25 * HOUR,
			expiresAt: NOW - 5 * 60_000,
		});
	}, 120_000);

	test('O3: PR-feedback durable reader refuses an over-age unexpired row but admits an in-window control', async () => {
		const old = createPrFeedbackScopeBinding({
			directory,
			taskId: TASK,
			files: ['src/a.ts'],
			ownerSessionId: 'feedback-child',
			ownerMessageId: 'feedback-call',
			workflowSessionId: 'feedback-parent',
			workflowRevisionDigest: 'digest',
			dispatchCallId: 'feedback-call',
			activation: 'active',
		});
		if (!old) throw new Error('PR-feedback binding fixture failed');
		const persisted = await persistAndRegisterScopeBinding(directory, {
			...old,
			parentOwnerSessionId: 'feedback-parent',
			parentCallId: 'feedback-call',
		});
		expect(persisted.ok).toBe(true);
		if (!persisted.ok) throw new Error(persisted.message);
		patchDurableBinding(directory, old.generationId, {
			declaredAt: NOW - MAX_SCOPE_BINDING_AGE_MS - 1,
			expiresAt: NOW + HOUR,
		});
		closeProjectDbs();
		clearScopeBindings();
		closeProjectDbs();
		expect(
			resolveAuthorizedPrFeedbackScopeBindingFromDisk({
				directory,
				activeSessionId: 'feedback-child',
				taskId: TASK,
			}),
		).toBeNull();
		expect(
			getAuthorizedPrFeedbackScopeBinding({
				directory,
				activeSessionId: 'feedback-child',
				taskId: TASK,
			}),
		).toBeNull();

		const control = createPrFeedbackScopeBinding({
			directory,
			taskId: TASK,
			files: ['src/a.ts'],
			ownerSessionId: 'control-child',
			ownerMessageId: 'control-call',
			workflowSessionId: 'control-parent',
			workflowRevisionDigest: 'control-digest',
			dispatchCallId: 'control-call',
			activation: 'active',
		});
		if (!control) throw new Error('PR-feedback control fixture failed');
		const controlPersisted = await persistAndRegisterScopeBinding(directory, {
			...control,
			parentOwnerSessionId: 'control-parent',
			parentCallId: 'control-call',
		});
		expect(controlPersisted.ok).toBe(true);
		clearScopeBindings();
		closeProjectDbs();
		expect(
			resolveAuthorizedPrFeedbackScopeBindingFromDisk({
				directory,
				activeSessionId: 'control-child',
				taskId: TASK,
			})?.generationId,
		).toBe(control.generationId);
	}, 120_000);

	test('O4(a): same-child re-claim after restart refuses an over-age successor without admission', async () => {
		const predecessor = binding('parent', CALL);
		const successor: ScopeBinding = {
			...predecessor,
			generationId: 'aaaa0000-0000-4000-a000-000000000001',
			bindingId: 'bbbb0000-0000-4000-a000-000000000001',
			ownerSessionId: 'child',
			childSessionId: 'child',
			ownerMessageId: CALL,
			dispatchCallId: CALL,
			parentOwnerSessionId: 'parent',
			parentCallId: CALL,
			activation: 'active',
			predecessorGenerationId: predecessor.generationId,
			declaredAt: NOW - MAX_SCOPE_BINDING_AGE_MS - 1,
			expiresAt: NOW + HOUR,
		};
		seed(successor);
		seed(predecessor);
		clearScopeBindings();
		closeProjectDbs();
		const result = await claimScopeBindingForChildDurably({
			directory,
			parentSessionId: 'parent',
			childSessionId: 'child',
			dispatchCallId: CALL,
		});
		expect(result).toMatchObject({ ok: false, code: 'SCOPE_BINDING_EXPIRED' });
		expect(
			getActiveScopeBindingsForSession({ directory, activeSessionId: 'child' }),
		).toHaveLength(0);
		expect(durable(successor.generationId)).toEqual(successor);
	}, 120_000);

	test('O4(b): already-claimed transaction branch refuses over-age successor without writing', async () => {
		// A live pending predecessor sends the claim into the transaction; the
		// successor it finds there is the already-claimed branch (b).
		const predecessor = createScopeBinding({
			directory,
			plan,
			taskId: TASK,
			files: ['src/a.ts'],
			ownerSessionId: 'parent',
			ownerMessageId: CALL,
			dispatchCallId: CALL,
			activation: 'pending_child',
			source: 'plan',
		});
		if (!predecessor) throw new Error('pending predecessor fixture failed');
		const successor: ScopeBinding = {
			...createClaimedScopeBinding(predecessor, {
				parentSessionId: 'parent',
				childSessionId: 'child',
				dispatchCallId: CALL,
			}),
			declaredAt: NOW - MAX_SCOPE_BINDING_AGE_MS - 1,
		};
		expect(successor).toMatchObject({
			bindingId: predecessor.bindingId,
			activation: 'active',
			ownerSessionId: 'child',
			parentOwnerSessionId: 'parent',
			parentCallId: CALL,
			predecessorGenerationId: predecessor.generationId,
			expiresAt: NOW + HOUR,
			declaredAt: NOW - MAX_SCOPE_BINDING_AGE_MS - 1,
		});
		expect(typeof successor.generationId).toBe('string');
		expect(successor.generationId).not.toBe(predecessor.generationId);
		seed(predecessor);
		seed(successor);
		const beforeLedger = ledgerPayload();
		clearScopeBindings();
		const beforeSuccessor = durable(successor.generationId);
		closeProjectDbs();
		const result = await claimScopeBindingForChildDurably({
			directory,
			parentSessionId: 'parent',
			childSessionId: 'child',
			dispatchCallId: CALL,
		});
		expect(result).toMatchObject({ ok: false, code: 'SCOPE_BINDING_EXPIRED' });
		expect(durable(successor.generationId)).toEqual(beforeSuccessor);
		expect(durable(predecessor.generationId)).toEqual(predecessor);
		expect(ledgerPayload()).toBe(beforeLedger);
	}, 120_000);

	test('O4(c): patched over-age predecessor refuses claim without successor write', async () => {
		const predecessor = createScopeBinding({
			directory,
			plan,
			taskId: TASK,
			files: ['src/a.ts'],
			ownerSessionId: 'parent',
			ownerMessageId: CALL,
			dispatchCallId: CALL,
			activation: 'pending_child',
			source: 'plan',
		});
		if (!predecessor) throw new Error('pending predecessor fixture failed');
		const overAge = {
			...predecessor,
			declaredAt: NOW - MAX_SCOPE_BINDING_AGE_MS - 1,
			expiresAt: NOW + HOUR,
		};
		expect(overAge).toMatchObject({
			lifecycleState: 'live',
			activation: 'pending_child',
			ownerSessionId: 'parent',
			ownerMessageId: CALL,
			dispatchCallId: CALL,
			expiresAt: NOW + HOUR,
			declaredAt: NOW - MAX_SCOPE_BINDING_AGE_MS - 1,
		});
		seed(overAge);
		expect(durable(predecessor.generationId)).toEqual(overAge);
		clearScopeBindings();
		closeProjectDbs();
		const result = await claimScopeBindingForChildDurably({
			directory,
			parentSessionId: 'parent',
			childSessionId: 'child',
			dispatchCallId: CALL,
		});
		expect(result).toMatchObject({ ok: false, code: 'SCOPE_BINDING_EXPIRED' });
		expect(durable(predecessor.generationId)).toEqual(overAge);
		expect(
			listCoordinationStateRowsRaw(directory, 'scope-binding', 100),
		).toHaveLength(1);
		expect(ledgerPayload()).toBeUndefined();
	}, 120_000);
});
