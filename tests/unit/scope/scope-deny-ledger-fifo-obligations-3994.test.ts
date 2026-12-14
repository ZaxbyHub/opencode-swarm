import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import {
	closeAllProjectDbs,
	transitionCoordinationState,
	withCoordinationTransaction,
} from '../../../src/db';
import { getCoordinationStateRaw } from '../../../src/db/coordination-store';
import { getProjectDb } from '../../../src/db/project-db';
import {
	clearScopeBindings,
	createScopeBinding,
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
import { freezeClock, type Restore } from '../../helpers/test-clock';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const NOW = 1_800_000_000_000;
const CAP = 2048;
const READ_BUDGET = 256;
const HOUR = 60 * 60 * 1000;
const roots: string[] = [];
let restoreClock: Restore | undefined;

const plan: Plan = {
	schema_version: '1.0.0',
	title: 'deny-ledger-fifo-obligations',
	swarm: 'test',
	current_phase: 1,
	phases: [
		{
			id: 1,
			name: 'P',
			status: 'in_progress',
			tasks: [
				{
					id: '1.1',
					phase: 1,
					status: 'pending',
					size: 'small',
					description: 'd',
					depends: [],
					files_touched: ['src/a.ts'],
				},
			],
		},
	],
};

type Entry = {
	bindingId: string;
	kind: 'terminal' | 'admission-pending';
	revision: number;
	at: number;
	rowExpiresAt: number;
	rowLive?: unknown;
};
type Snapshot = { revision: number; entries: Record<string, Entry> };
type Stats = { flagged: number; evicted: number; reads: number };

function fixture(label: string): string {
	const directory = canonicalMkdtemp(`scope-deny-fifo-3994-${label}-`);
	roots.push(directory);
	return directory;
}

function binding(directory: string, owner: string): ScopeBinding {
	// Dispatch-correlated and active, so the per-task reader can resolve it
	// (a plain declaration binding never resolves and a denial cannot show).
	const value = createScopeBinding({
		directory,
		plan,
		taskId: '1.1',
		files: ['src/a.ts'],
		ownerSessionId: owner,
		ownerMessageId: `dispatch-${owner}`,
		dispatchCallId: `dispatch-${owner}`,
		activation: 'active',
		source: 'plan',
	});
	if (!value) throw new Error(`Could not create binding ${owner}`);
	return {
		...value,
		childSessionId: owner,
		parentOwnerSessionId: 'parent',
		parentCallId: `dispatch-${owner}`,
	};
}

function seedRow(
	directory: string,
	value: ScopeBinding,
	payload = JSON.stringify(value),
): void {
	const result = transitionCoordinationState(directory, {
		namespace: 'scope-binding',
		entityKey: value.generationId,
		generation: 1,
		status: 'live',
		payload,
	});
	if (result.outcome !== 'applied') throw new Error('Could not seed scope row');
}

function entry(at: number, bindingId: string): Entry {
	return {
		bindingId,
		kind: 'terminal',
		revision: 2,
		at,
		rowExpiresAt: NOW + HOUR,
	};
}

function rowlessId(prefix: string, index: number): string {
	return `${prefix}-${String(index).padStart(5, '0')}`;
}

function snapshot(directory: string): Snapshot {
	const row = getCoordinationStateRaw(
		directory,
		'scope-binding-deny',
		'deny-ledger',
	);
	if (!row) throw new Error('Expected deny-ledger row');
	return {
		revision: row.revision,
		entries: (JSON.parse(row.payload) as { entries: Record<string, Entry> })
			.entries,
	};
}

function seedLedger(directory: string, entries: Record<string, Entry>): void {
	const old = getCoordinationStateRaw(
		directory,
		'scope-binding-deny',
		'deny-ledger',
	);
	const result = transitionCoordinationState(directory, {
		namespace: 'scope-binding-deny',
		entityKey: 'deny-ledger',
		expectedRevision: old?.revision ?? null,
		generation: (old?.generation ?? 0) + 1,
		status: 'active',
		payload: JSON.stringify({ version: 1, entries }),
	});
	if (result.outcome !== 'applied')
		throw new Error('Could not seed deny ledger');
}

function seedRowless(
	directory: string,
	prefix: string,
	count: number,
): string[] {
	if (!getCoordinationStateRaw(directory, 'scope-binding-deny', 'deny-ledger'))
		seedLedger(directory, {});
	const entries = snapshot(directory).entries;
	const ids = Array.from({ length: count }, (_, index) =>
		rowlessId(prefix, index),
	);
	for (let index = 0; index < count; index += 1)
		entries[ids[index]!] = entry(NOW + index + 1, `binding-${ids[index]}`);
	seedLedger(directory, entries);
	return ids;
}

function terminalCount(entries: Record<string, Entry>): number {
	return Object.values(entries).filter((item) => item.kind === 'terminal')
		.length;
}

function flaggedCount(entries: Record<string, Entry>): number {
	return Object.values(entries).filter(
		(item) => item.kind === 'terminal' && item.rowLive === true,
	).length;
}

function protectedPresent(
	entries: Record<string, Entry>,
	bindings: readonly ScopeBinding[],
): boolean {
	return bindings.every(
		(item) => entries[item.generationId]?.kind === 'terminal',
	);
}

function writeStats(directory: string, write: () => void): Stats {
	const before = snapshot(directory);
	write();
	const after = snapshot(directory);
	expect(after.revision).toBe(before.revision + 1);
	let flagged = 0;
	let evicted = 0;
	for (const [id, item] of Object.entries(after.entries)) {
		if (
			item.kind === 'terminal' &&
			item.rowLive === true &&
			before.entries[id]?.rowLive !== true
		)
			flagged += 1;
	}
	for (const [id, item] of Object.entries(before.entries)) {
		if (item.kind === 'terminal' && !(id in after.entries)) evicted += 1;
	}
	const reads = flagged + evicted;
	expect(reads).toBeLessThanOrEqual(READ_BUDGET);
	return { flagged, evicted, reads };
}

function noopWrite(directory: string): Stats {
	return writeStats(directory, () =>
		_scopePersistenceInternals.releaseAdmissionPending(
			directory,
			'no-pending-fifo-obligation',
			1,
		),
	);
}

function protectedRows(
	directory: string,
	count: number,
	prefix: string,
): ScopeBinding[] {
	const rows: ScopeBinding[] = [];
	const entries: Record<string, Entry> = {};
	for (let index = 0; index < count; index += 1) {
		const value = binding(directory, `${prefix}-${index}`);
		seedRow(directory, value);
		rows.push(value);
		entries[value.generationId] = entry(NOW - 10_000 + index, value.bindingId);
	}
	seedLedger(directory, entries);
	return rows;
}

function resolution(directory: string, owner: string) {
	return resolveAuthorizedScopeBindingDetailed({
		directory,
		taskId: '1.1',
		activeSessionId: owner,
	});
}

function seedPlan(directory: string): void {
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(directory, '.swarm', 'plan.json'),
		JSON.stringify(plan),
	);
}

beforeEach(() => {
	restoreClock = freezeClock({ fixedNow: NOW });
}, 120_000);

afterEach(() => {
	restoreClock?.();
	restoreClock = undefined;
	clearScopeBindings();
	closeAllProjectDbs();
	// safeRmAllRecursive attempts EVERY drained target before aggregating
	// failures, so one EBUSY throw cannot strand the remaining roots (F-004);
	// each target keeps the safeRmRecursive ≈15 s + GC budget instead of
	// removeTreeWithRetry's 4×25 ms — persistAndRegisterScopeBinding
	// schedules background maintenance this afterEach does not drain, and a
	// later coordination read can reopen the DB (F-013).
	safeRmAllRecursive(roots.splice(0));
}, 120_000);

describe('live-row-aware scope deny-ledger FIFO obligations (#3994 O10)', () => {
	test('O10(a) failed-delete and stale-revision denies survive 3001 rowless entries and restart', async () => {
		for (const mode of ['failed-delete', 'stale-revision'] as const) {
			const directory = fixture(mode);
			seedPlan(directory);
			const value = binding(directory, `${mode}-owner`);
			const persisted = await persistAndRegisterScopeBinding(directory, value);
			expect(persisted.ok).toBe(true);
			if (!persisted.ok) throw new Error(persisted.message);
			// Premise: the generation is authorized before its retirement.
			expect(resolution(directory, value.ownerSessionId).status).toBe('found');
			if (mode === 'failed-delete') {
				const db = getProjectDb(directory);
				db.run(
					`CREATE TRIGGER fail_scope_retirement BEFORE DELETE ON coordination_state WHEN OLD.namespace = 'scope-binding' BEGIN SELECT RAISE(ABORT, 'injected retirement fault'); END`,
				);
				const retired = await tombstoneScopeBinding(
					directory,
					persisted.value,
					'revoked',
				);
				db.run('DROP TRIGGER fail_scope_retirement');
				expect(retired.ok).toBe(false);
			} else {
				const bumped = await refreshScopeBindingLease({
					directory,
					bindingId: value.bindingId,
					generationId: value.generationId,
					expectedRevision: value.revision,
					activeSessionId: value.ownerSessionId,
					taskId: value.taskId,
				});
				expect(bumped.ok).toBe(true);
				const stale = await tombstoneScopeBinding(
					directory,
					persisted.value,
					'revoked',
				);
				expect(stale).toMatchObject({ ok: false, code: 'SCOPE_BINDING_STALE' });
			}
			const rowless = seedRowless(directory, `${mode}-rowless`, 3001);
			const write = noopWrite(directory);
			const state = snapshot(directory);
			expect(state.entries[value.generationId]?.kind).toBe('terminal');
			expect(state.entries[value.generationId]?.rowLive).toBe(true);
			expect(write.reads).toBeLessThanOrEqual(READ_BUDGET);
			clearScopeBindings();
			closeAllProjectDbs();
			expect(resolution(directory, value.ownerSessionId).status).not.toBe(
				'found',
			);
			expect(
				rowless.filter((id) => state.entries[id]?.kind === 'terminal').length,
			).toBeLessThan(3001);
		}
	}, 120_000);

	test('O10(b): 257 protected rows cannot starve rowless FIFO eviction', () => {
		const directory = fixture('257-protected');
		const protectedSet = protectedRows(directory, 257, 'protected');
		const rowless = seedRowless(directory, 'rowless', 3000);
		let drained = false;
		for (let write = 1; write <= 6; write += 1) {
			noopWrite(directory);
			const state = snapshot(directory);
			expect(protectedPresent(state.entries, protectedSet)).toBe(true);
			const remaining = rowless.filter(
				(id) => state.entries[id]?.kind === 'terminal',
			).length;
			if (flaggedCount(state.entries) === 257 && remaining <= CAP)
				drained = true;
		}
		expect(drained).toBe(true);
		for (let index = 0; index < 20; index += 1) {
			const value = binding(directory, `extra-${index}`);
			seedRow(directory, value);
			writeStats(directory, () => {
				withCoordinationTransaction(directory, () => {
					const failure =
						_scopePersistenceInternals.retireScopeBindingGenerationWithinTransaction(
							directory,
							value,
							'revoked',
						);
					if (failure) throw new Error(failure.message);
				});
			});
			const entries = snapshot(directory).entries;
			expect(protectedPresent(entries, protectedSet)).toBe(true);
			expect(terminalCount(entries)).toBeLessThanOrEqual(CAP + 258);
		}
	}, 120_000);

	test('O10(c): 256/255 protected boundary spends at most 256 reads', () => {
		const dir256 = fixture('256-protected');
		const protected256 = protectedRows(dir256, 256, 'p256');
		seedRowless(dir256, 'r256', CAP + 1);
		const first256 = noopWrite(dir256);
		expect(first256.flagged).toBe(256);
		expect(first256.evicted).toBe(0);
		expect(protectedPresent(snapshot(dir256).entries, protected256)).toBe(true);
		expect(noopWrite(dir256).evicted).toBeGreaterThan(0);

		const dir255 = fixture('255-protected');
		const protected255 = protectedRows(dir255, 255, 'p255');
		seedRowless(dir255, 'r255', CAP + 1);
		const first255 = noopWrite(dir255);
		expect(first255.flagged).toBe(255);
		expect(first255.evicted).toBe(1);
		expect(first255.reads).toBe(256);
		expect(protectedPresent(snapshot(dir255).entries, protected255)).toBe(true);
	}, 120_000);

	test('O10(d): a legacy entry without rowLive is flagged when its row is live', () => {
		const directory = fixture('legacy-payload');
		const [value] = protectedRows(directory, 1, 'legacy-live');
		if (!value) throw new Error('missing protected row');
		seedRowless(directory, 'legacy-rowless', CAP);
		expect(
			snapshot(directory).entries[value.generationId]?.rowLive,
		).toBeUndefined();
		noopWrite(directory);
		expect(snapshot(directory).entries[value.generationId]?.rowLive).toBe(true);
	}, 120_000);

	test('O10(e): an unparseable existing scope row is conservatively kept live', () => {
		const directory = fixture('malformed-row');
		const value = binding(directory, 'malformed');
		seedRow(directory, value, '{"malformed":true}');
		seedLedger(directory, {
			[value.generationId]: entry(NOW - 1, value.bindingId),
		});
		seedRowless(directory, 'malformed-rowless', CAP);
		noopWrite(directory);
		expect(snapshot(directory).entries[value.generationId]?.rowLive).toBe(true);
	}, 120_000);

	test('O10(f): a terminal-sink rewrite clears rowLive and makes the entry evictable', () => {
		const directory = fixture('sink-rewrite');
		const [value] = protectedRows(directory, 1, 'rewrite');
		if (!value) throw new Error('missing protected row');
		seedRowless(directory, 'rewrite-rowless', CAP);
		noopWrite(directory);
		expect(snapshot(directory).entries[value.generationId]?.rowLive).toBe(true);
		const current = { ...value, revision: value.revision + 1 };
		const transitioned = _scopePersistenceInternals.transitionScopeBindingState(
			directory,
			current,
			value.revision,
		);
		expect(transitioned.ok).toBe(true);
		if (!transitioned.ok) throw new Error(transitioned.message);
		writeStats(directory, () => {
			withCoordinationTransaction(directory, () => {
				const failure =
					_scopePersistenceInternals.retireScopeBindingGenerationWithinTransaction(
						directory,
						transitioned.value,
						'revoked',
					);
				if (failure) throw new Error(failure.message);
			});
		});
		expect(
			snapshot(directory).entries[value.generationId]?.rowLive,
		).toBeUndefined();
		const entries = snapshot(directory).entries;
		entries['rewrite-new-rowless'] = entry(NOW + 100_000, 'binding-new');
		seedLedger(directory, entries);
		noopWrite(directory);
		expect(snapshot(directory).entries[value.generationId]).toBeUndefined();
	}, 120_000);

	test('O10(g): rowless entries keep the 2048 terminal FIFO cap', () => {
		const directory = fixture('rowless-control');
		seedRowless(directory, 'only-rowless', CAP + 1);
		const pruned = noopWrite(directory);
		expect(terminalCount(snapshot(directory).entries)).toBe(CAP);
		expect(pruned.evicted).toBe(1);
		expect(pruned.flagged).toBe(0);
	}, 120_000);
});
