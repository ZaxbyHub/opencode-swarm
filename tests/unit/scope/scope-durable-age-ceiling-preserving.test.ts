/**
 * AC3 (#3992) — the in-window generation keeps renewing through file-mutation
 * lease renewal.
 *
 * PRESERVING: GREEN at base and GREEN after the fix.
 *
 * The declaration-age ceiling must not touch an ordinary live round: a
 * generation younger than MAX_SCOPE_BINDING_AGE_MS keeps renewing through the
 * FILE-MUTATION lease renewal path (`createScopeLeaseRenewalTracker`, the
 * only production importer of the shared refresh CAS), advancing its revision
 * and its lease deadline while keeping its original `declaredAt`.
 *
 * The tracker is driven for real: `remember` fingerprints a real temp file
 * that does not exist yet, the file is then written with the exact content the
 * call announced, and `consume` observes the change and performs the real
 * renewal through the real `refreshScopeBindingLease` (no mock.module, no
 * injected refresh function).
 *
 * The second test is the anti-vacuity control: a file mutation that changed
 * nothing must NOT renew the lease — so the renewal observed above can only
 * come from a verified in-scope file mutation.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { clearScopeBindings } from '../../../src/scope/scope-binding';
import { createScopeLeaseRenewalTracker } from '../../../src/scope/scope-lease-renewal';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import {
	authoritativeRow,
	CHILD,
	createClock,
	MINUTE,
	makeProject,
	NOW,
	seedClaimedBinding,
	seedLiveRound,
	seedPendingRecord,
	TASK,
} from '../background/scope-binding-renewal-fixtures';

/** The default durable lease TTL (DEFAULT_SCOPE_BINDING_TTL_MS). */
const LEASE_TTL_MS = 60 * MINUTE;
const TEST_TIMEOUT_MS = 20_000;
const FILE_CONTENT = 'export const scopeLeaseRenewal = 1;\n';

describe('durable scope-binding declaration age ceiling — in-window renewal (AC3)', () => {
	let dir = '';
	let plan: Plan;
	const clock = createClock();

	beforeEach(() => {
		clock.set(NOW);
		({ dir, plan } = makeProject());
	});

	afterEach(() => {
		clearScopeBindings();
		clock.restore();
		closeAllProjectDbs();
		safeRmRecursive(dir);
	});

	async function seedClaimedGeneration() {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		return claimed;
	}

	test(
		'AC3: a live generation younger than the cap renews through file-mutation lease renewal',
		async () => {
			const claimed = await seedClaimedGeneration();
			// Move the clock forward so the renewed lease deadline is observably
			// LATER than the deadline the generation started with.
			const now = NOW + 10 * MINUTE;
			clock.set(now);

			const target = path.join(dir, 'src', 'a.ts');
			fs.mkdirSync(path.dirname(target), { recursive: true });

			const tracker = createScopeLeaseRenewalTracker();
			tracker.remember({
				callID: 'call_write_1',
				sessionID: CHILD,
				tool: 'write',
				directory: dir,
				binding: claimed,
				targets: [target],
				args: { content: FILE_CONTENT },
			});
			// The verified in-scope file mutation.
			fs.writeFileSync(target, FILE_CONTENT);

			const renewed = await tracker.consume({
				callID: 'call_write_1',
				sessionID: CHILD,
				tool: 'write',
				output: { output: 'Wrote file successfully.' },
			});

			expect(
				renewed?.ok,
				'AC3: a verified in-scope file mutation must still renew an in-window generation',
			).toBe(true);
			if (!renewed?.ok) throw new Error('AC3: expected a renewal');
			expect(
				renewed.value.revision,
				'AC3: the file-mutation renewal must advance the durable revision',
			).toBe(claimed.revision + 1);
			expect(
				renewed.value.expiresAt,
				'AC3: the file-mutation renewal must extend the durable lease deadline',
			).toBe(now + LEASE_TTL_MS);
			expect(
				renewed.value.declaredAt,
				'AC3: the file-mutation renewal must keep the original declaration time',
			).toBe(claimed.declaredAt);

			const row = authoritativeRow(dir, claimed.generationId);
			expect(
				row?.revision,
				'AC3: the durable row must carry the advanced revision',
			).toBe(claimed.revision + 1);
			expect(
				row?.expiresAt,
				'AC3: the durable row must carry the extended lease deadline',
			).toBe(now + LEASE_TTL_MS);
			expect(
				row?.declaredAt,
				'AC3: the durable row must keep the original declaration time',
			).toBe(claimed.declaredAt);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'AC3 control: a file mutation that changed nothing does not renew the lease',
		async () => {
			const claimed = await seedClaimedGeneration();
			const now = NOW + 10 * MINUTE;
			clock.set(now);

			const target = path.join(dir, 'src', 'b.ts');
			fs.mkdirSync(path.dirname(target), { recursive: true });

			const tracker = createScopeLeaseRenewalTracker();
			tracker.remember({
				callID: 'call_write_2',
				sessionID: CHILD,
				tool: 'write',
				directory: dir,
				binding: claimed,
				targets: [target],
				args: { content: FILE_CONTENT },
			});
			// The announced write never happened — the target is still missing.

			const renewed = await tracker.consume({
				callID: 'call_write_2',
				sessionID: CHILD,
				tool: 'write',
				output: { output: 'Wrote file successfully.' },
			});

			expect(
				renewed,
				'AC3 control: an unverified file mutation must not renew the lease',
			).toBeNull();
			expect(
				authoritativeRow(dir, claimed.generationId)?.revision,
				'AC3 control: the durable revision must stay untouched',
			).toBe(claimed.revision);
		},
		TEST_TIMEOUT_MS,
	);
});
