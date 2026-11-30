/**
 * Shared fixtures for the maintenance scope-binding renewal suites
 * (background-maintenance-scope-binding-renewal*.test.ts, PR #3971).
 *
 * Real stores only (no mock.module): a temp project with a one-task plan, a
 * durably claimed child binding, a bound background-coder reservation and a
 * pending delegation record — the exact live-round shape maintenance renews.
 */
import { expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readDelegationHealthArtifact } from '../../../src/background/delegation-health';
import {
	type BackgroundWorktreeDescriptor,
	bindBackgroundCoderReservation,
	type RecordPendingInput,
	recordPendingDelegation,
	reserveBackgroundCoderSlot,
} from '../../../src/background/pending-delegations';
import type { Plan } from '../../../src/config/plan-schema';
import { getProjectDb } from '../../../src/db/project-db';
import {
	createScopeBinding,
	type ScopeBinding,
} from '../../../src/scope/scope-binding';
import {
	claimScopeBindingForChildDurably,
	persistAndRegisterScopeBinding,
} from '../../../src/scope/scope-persistence';
import { freezeClock, type Restore } from '../../helpers/test-clock';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

export const NOW = 1_000_000;
export const MINUTE = 60_000;
export const PARENT = 'parent_1';
export const CHILD = 'ses_a';
export const TASK = '1.1';
export const CALL = 'call_1';

/**
 * Sequential freeze/restore clock (test-clock forbids nested freezes). Both
 * layers — maintenance (`now` defaults to Date.now()) and the binding CAS
 * (`refreshScopeBindingLease` reads Date.now()) — observe the same instant.
 */
export function createClock(): {
	set: (at: number) => void;
	restore: () => void;
} {
	let restore: Restore | null = null;
	return {
		set(at: number) {
			restore?.();
			restore = freezeClock({ fixedNow: at });
		},
		restore() {
			restore?.();
			restore = null;
		},
	};
}

export function makeProject(): { dir: string; plan: Plan } {
	const dir = canonicalMkdtemp('scope-deleg-renew-');
	const plan: Plan = {
		schema_version: '1.0.0',
		title: 'Delegation renewal',
		swarm: 'test',
		current_phase: 1,
		phases: [
			{
				id: 1,
				name: 'Implementation',
				status: 'in_progress',
				tasks: [
					{
						id: TASK,
						phase: 1,
						status: 'pending',
						size: 'small',
						description: 'Long verification round',
						depends: [],
						files_touched: ['src/a.ts'],
					},
				],
			},
		],
	};
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	fs.writeFileSync(path.join(dir, '.swarm', 'plan.json'), JSON.stringify(plan));
	return { dir, plan };
}

export async function seedClaimedBinding(
	dir: string,
	plan: Plan,
	childSessionId: string = CHILD,
): Promise<ScopeBinding> {
	const declaration = createScopeBinding({
		directory: dir,
		plan,
		taskId: TASK,
		files: ['src/a.ts'],
		ownerSessionId: PARENT,
		ownerMessageId: CALL,
		dispatchCallId: CALL,
		activation: 'pending_child',
		source: 'plan',
	});
	if (!declaration) throw new Error('declaration fixture failed');
	expect(await persistAndRegisterScopeBinding(dir, declaration)).toMatchObject({
		ok: true,
	});
	const claim = await claimScopeBindingForChildDurably({
		directory: dir,
		parentSessionId: PARENT,
		childSessionId,
		dispatchCallId: CALL,
	});
	if (!claim.ok) throw new Error(claim.message);
	return claim.value.claimed;
}

/** Reserve a coder slot at NOW; bind it to CHILD unless `bind` is false. */
export async function seedLiveRound(
	dir: string,
	options: { bind?: boolean } = {},
): Promise<string> {
	const claim = await reserveBackgroundCoderSlot(dir, {
		parentSessionId: PARENT,
		planTaskId: TASK,
		callID: CALL,
		maxConcurrent: 4,
		generation: 1,
		now: NOW,
	});
	if (!claim.ok) throw new Error('reservation fixture failed');
	if (options.bind === false) return claim.reservation.reservationId;
	const bound = await bindBackgroundCoderReservation(dir, {
		reservationId: claim.reservation.reservationId,
		parentSessionId: PARENT,
		planTaskId: TASK,
		callID: CALL,
		correlationId: CHILD,
		generation: 1,
		now: NOW,
	});
	if (!bound) throw new Error('reservation bind fixture failed');
	return bound.reservationId;
}

export async function seedPendingRecord(
	dir: string,
	reservationId: string,
	extra: Partial<RecordPendingInput> = {},
): Promise<void> {
	const input: RecordPendingInput = {
		correlationId: CHILD,
		jobId: 'job_a',
		subagentSessionId: CHILD,
		parentSessionId: PARENT,
		callID: CALL,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: TASK,
		evidenceTaskId: TASK,
		coderReservationId: reservationId,
		...extra,
	};
	expect(await recordPendingDelegation(dir, input)).not.toBeNull();
}

/** Minimal valid standard-worktree descriptor (shape-only; never on disk). */
export function worktreeDescriptor(dir: string): BackgroundWorktreeDescriptor {
	const lanePath = path.join(dir, '.swarm', 'worktrees', 'lane-1');
	return {
		callID: CALL,
		parentSessionId: PARENT,
		taskId: TASK,
		planTaskId: TASK,
		worktreePath: lanePath,
		branchName: 'swarm/lane-1',
		worktreeId: 'wt-1',
		worktreeSessionId: CHILD,
		mergeStrategy: 'merge',
		laneIndex: 0,
		worktreeDir: lanePath,
	};
}

/** The AUTHORITATIVE coordination row for one generation (or null). */
export function authoritativeRow(
	dir: string,
	generationId: string,
): ScopeBinding | null {
	const row = getProjectDb(dir)
		.query(
			`SELECT payload FROM coordination_state
			 WHERE namespace = 'scope-binding' AND entity_key = ?`,
		)
		.get(generationId) as { payload: string } | null;
	return row ? (JSON.parse(row.payload) as ScopeBinding) : null;
}

/** Patch the authoritative row AND its shadow file (the #2271 suite shape). */
export function patchDurableBinding(
	dir: string,
	generationId: string,
	patch: Partial<ScopeBinding>,
): void {
	const current = authoritativeRow(dir, generationId);
	if (!current) throw new Error('durable binding not found');
	const next = { ...current, ...patch };
	getProjectDb(dir).run(
		`UPDATE coordination_state
		 SET status = ?, payload = ?, updated_at = CURRENT_TIMESTAMP
		 WHERE namespace = 'scope-binding' AND entity_key = ?`,
		[next.lifecycleState, JSON.stringify(next), generationId],
	);
	const scopesDir = path.join(dir, '.swarm', 'scopes');
	for (const entry of fs.readdirSync(scopesDir)) {
		if (!entry.endsWith('.json')) continue;
		const filePath = path.join(scopesDir, entry);
		const parsed = JSON.parse(
			fs.readFileSync(filePath, 'utf-8'),
		) as ScopeBinding;
		if (parsed.generationId === generationId) {
			fs.writeFileSync(filePath, JSON.stringify(next, null, 2));
		}
	}
}

/** `scope-binding-renewal` fact reasons recorded for one reservation. */
export function renewalReasons(dir: string, reservationId: string): string[] {
	return (readDelegationHealthArtifact(dir)?.maintenance?.facts ?? [])
		.filter(
			(fact) =>
				fact.kind === 'scope-binding-renewal' &&
				fact.reservationId === reservationId,
		)
		.map((fact) => fact.reason);
}
