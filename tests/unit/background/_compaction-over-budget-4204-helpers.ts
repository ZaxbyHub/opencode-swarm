/**
 * Shared fixtures for the #4204 acceptance suites (underscore-prefixed so bun
 * does not treat this as a test file).
 *
 * Words (from the issue summary): LIVE = a record the store must keep in full;
 * CLOSED = every other record; YOUNG = updatedAt less than 72 h ago; OLD = 72 h
 * or more; HELD = old closed record that still owes a closeout advisory or a
 * closeout step, for less than 14 days.
 *
 * Seeding: a small ledger, one real mutation (imports it into the database),
 * then the large rows directly in the database (so that no setup step can run
 * the pass under test), then one ordinary read, which rewrites the ledger
 * projection from the database and so takes it over the 1 MiB trigger.
 */

import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as pd from '../../../src/background/pending-delegations';
import {
	listCoordinationStates,
	transitionCoordinationState,
	withCoordinationTransaction,
} from '../../../src/db/coordination-store';
import { closeAllProjectDbs, getProjectDb } from '../../../src/db/project-db';
import {
	createSafeTestDir,
	safeRmRecursive,
} from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock.js';

export { closeAllProjectDbs, fs, getProjectDb, path, pd };

export const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
const NAMESPACE = 'background.pending-delegation';
export const PARENT = 'sess_parent';

export type Rec = pd.BackgroundDelegationRecord;

// --- clock -------------------------------------------------------------------

let restore: (() => void) | null = null;
export function setNow(ms: number): void {
	restore?.();
	restore = freezeClock({ fixedNow: ms });
}
export function restoreNow(): void {
	restore?.();
	restore = null;
}

// --- temp store --------------------------------------------------------------

export function makeStore(prefix: string): {
	readonly dir: string;
	reset: () => void;
	dispose: () => void;
} {
	// A new directory per test: nothing a pass remembers about one test's
	// directory can reach the next test.
	const made: Array<() => void> = [];
	let dir = '';
	return {
		get dir() {
			return dir;
		},
		reset: () => {
			closeAllProjectDbs();
			const next = createSafeTestDir(prefix);
			made.push(next.cleanup);
			dir = next.dir;
			fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
			fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
		},
		dispose: () => {
			closeAllProjectDbs();
			for (const cleanup of made.splice(0)) cleanup();
		},
	};
}

export const swarmPath = (dir: string, name: string): string =>
	path.join(dir, '.swarm', name);
export const ledgerPath = (dir: string): string =>
	swarmPath(dir, pd.BACKGROUND_DELEGATIONS_FILE);
export const checkpointPath = (dir: string): string =>
	swarmPath(dir, pd.BACKGROUND_DELEGATIONS_CHECKPOINT_FILE);
export const manifestPath = (dir: string): string =>
	swarmPath(dir, pd.BACKGROUND_DELEGATIONS_MANIFEST_FILE);

// --- record builders ---------------------------------------------------------

export const sha = (s: string): string =>
	createHash('sha256').update(s).digest('hex');

export function body(n: number, c: string) {
	const text = c.repeat(n);
	return { text, chars: n, truncated: false, digest: sha(text) };
}

export function base(id: string, at: number) {
	return {
		schemaVersion: 1 as const,
		correlationId: id,
		jobId: null,
		subagentSessionId: id,
		parentSessionId: PARENT,
		callID: `call_${id}`,
		normalizedAgent: 'reviewer',
		swarmPrefixedAgent: 'reviewer',
		planTaskId: null,
		evidenceTaskId: null,
		createdAt: at,
		updatedAt: at,
	};
}

/** Live: a running (non-terminal) delegation with a large prompt. */
export function running(id: string, promptChars: number, at = NOW - HOUR): Rec {
	return {
		...base(id, at),
		status: 'running',
		prompt: body(promptChars, 'p'),
	};
}

export function advisory(
	eventId: string,
	createdAt: number,
	state: 'pending' | 'delivered' = 'pending',
	chars = 200,
) {
	return {
		eventId,
		parentSessionId: PARENT,
		state,
		message: 'm'.repeat(chars),
		createdAt,
		...(state === 'delivered' ? { deliveredAt: createdAt } : {}),
	};
}

/** Live: terminal record with a pending advisory-inbox slot (field shape). */
export function pinned(id: string, at = NOW - DAY, promptChars = 5_000): Rec {
	return {
		...base(id, at),
		schemaVersion: 3,
		status: 'completed',
		completedAt: at,
		prompt: body(promptChars, 'p'),
		result: body(4_000, 'r'),
		terminalResult: {
			eventId: `bgc1:${id}`,
			status: 'completed',
			recordedAt: at,
			result: body(4_000, 't'),
		},
		advisoryInbox: advisory(`bgc1:${id}`, at, 'pending', 3_500),
	};
}

/** Closed: consumed record that still carries its large bodies. */
export function closed(
	id: string,
	updatedAt: number,
	extra: Partial<Rec> = {},
): Rec {
	return {
		...base(id, updatedAt),
		status: 'consumed',
		completedAt: updatedAt,
		prompt: body(3_000, 'p'),
		result: body(2_000, 'r'),
		...extra,
	};
}

/** The sentinel: old, closed, owes nothing. A completed pass removes it. */
export const SENTINEL = 'sentinel-old';
export const sentinel = (): Rec => closed(SENTINEL, NOW - 30 * DAY);

/** Terminal record with a closeout journal (a step pending by default). */
export function closeoutRec(
	id: string,
	options: {
		updatedAt: number;
		recordedAt: number;
		journal?: 'pending' | 'completed' | 'none' | 'orphaned' | 'exhausted';
		extra?: Partial<Rec>;
	},
): Rec {
	const { updatedAt, recordedAt, journal = 'pending', extra = {} } = options;
	const eventId = `bgc1:${id}`;
	// The journal/step stamps are deliberately misleading: the 14-day age must
	// come from terminalResult.recordedAt only.
	const stamp = NOW - HOUR;
	const step =
		journal === 'completed'
			? { state: 'completed' as const, completedAt: stamp, updatedAt: stamp }
			: { state: 'pending' as const, updatedAt: stamp };
	return {
		...base(id, updatedAt),
		schemaVersion: 3,
		status: 'completed',
		completedAt: recordedAt,
		prompt: body(3_000, 'p'),
		result: body(2_000, 'r'),
		terminalResult: {
			eventId,
			status: 'completed',
			recordedAt,
			result: body(2_000, 't'),
		},
		...(journal === 'none'
			? {}
			: {
					closeout: {
						schemaVersion: 1,
						terminalEventId:
							journal === 'orphaned' ? 'bgc1:superseded' : eventId,
						steps: { parent_advisory: step },
						...(journal === 'exhausted'
							? { redriveAttempts: pd.MAX_CLOSEOUT_REDRIVE_ATTEMPTS }
							: {}),
						updatedAt: stamp,
					},
				}),
		...extra,
	};
}

export function pendingInput(id: string): pd.RecordPendingInput {
	const {
		createdAt: _c,
		updatedAt: _u,
		schemaVersion: _s,
		...rest
	} = base(id, 0);
	return rest;
}

// --- database ----------------------------------------------------------------

export interface Row {
	record: Rec;
	revision: number;
	payload: string;
	updatedAt: string;
}

export function rows(dir: string): Map<string, Row> {
	getProjectDb(dir);
	return new Map(
		listCoordinationStates(dir, NAMESPACE, 10_000).map((row) => [
			row.entityKey,
			{
				record: JSON.parse(row.payload ?? '{}') as Rec,
				revision: row.revision,
				payload: row.payload ?? '',
				updatedAt: String(row.updatedAt),
			},
		]),
	);
}

/** Setup only: insert or replace rows without running any store code. */
export function putRows(dir: string, records: readonly Rec[]): void {
	const current = rows(dir);
	withCoordinationTransaction(dir, () => {
		for (const record of records) {
			const result = transitionCoordinationState(dir, {
				namespace: NAMESPACE,
				entityKey: record.correlationId,
				expectedRevision: current.get(record.correlationId)?.revision ?? null,
				generation: Math.max(record.generation ?? 1, 1),
				status: record.status,
				payload: JSON.stringify(record),
			});
			if (result.outcome !== 'applied') {
				throw new Error(
					`seed ${record.correlationId} failed: ${result.outcome}`,
				);
			}
		}
	});
}

export function writeLedger(dir: string, records: readonly Rec[]): void {
	fs.writeFileSync(
		ledgerPath(dir),
		records.map((r) => `${JSON.stringify(r)}\n`).join(''),
	);
}

export const SEED_MUTATION = 'seed-mutation';

/** Ids whose stored row differs from the seeded record (ids only: bodies are huge). */
export function differing(dir: string, records: readonly Rec[]): string[] {
	const stored = rows(dir);
	return records
		.filter(
			(r) => !Bun.deepEquals(stored.get(r.correlationId)?.record, r, true),
		)
		.map((r) => r.correlationId);
}

/**
 * Build a store whose records are all in the database, then arm it (ledger over
 * the 1 MiB trigger). Returns nothing: assertions read the database.
 */
export async function seedStore(
	dir: string,
	input: { ledger?: Rec[]; rows: Rec[]; arm?: boolean },
): Promise<void> {
	const ledger = input.ledger ?? [sentinel()];
	writeLedger(dir, ledger);
	expect(
		(await pd.recordPendingDelegation(dir, pendingInput(SEED_MUTATION)))
			?.correlationId,
	).toBe(SEED_MUTATION);
	putRows(dir, input.rows);
	const seeded = [...ledger, ...input.rows];
	expect(differing(dir, seeded)).toEqual([]);
	expect(rows(dir).size).toBe(seeded.length + 1);
	if (input.arm === false) return;
	expect(pd.readDelegations(dir).length).toBe(seeded.length + 1);
	expect(fs.statSync(ledgerPath(dir)).size).toBeGreaterThan(
		pd.DELEGATION_COMPACTION_HIGH_WATER_BYTES,
	);
	expect(differing(dir, seeded)).toEqual([]);
}

/** One ordinary mutation through the production path. */
export async function mutate(dir: string, id: string): Promise<void> {
	const record = await pd.recordPendingDelegation(dir, pendingInput(id));
	expect(record?.correlationId).toBe(id);
}

export function has(dir: string, id: string): boolean {
	return rows(dir).has(id);
}

/** Large bodies a closed record must not keep (unless held for a closeout step). */
export function largeBodies(record: Rec | undefined): string[] {
	if (!record) return [];
	const found: string[] = [];
	if (record.prompt?.text !== undefined) found.push('prompt.text');
	if (record.taskChangeContext !== undefined) found.push('taskChangeContext');
	if (record.result?.text !== undefined) found.push('result.text');
	if (record.result?.error !== undefined) found.push('result.error');
	if (record.terminalResult?.result.text !== undefined) {
		found.push('terminalResult.result.text');
	}
	if (record.terminalResult?.result.error !== undefined) {
		found.push('terminalResult.result.error');
	}
	return found;
}

/** `<id>:<body>` entries for stored closed records that still carry bodies. */
export function unshed(dir: string, ids: readonly string[]): string[] {
	const stored = rows(dir);
	return ids.flatMap((id) =>
		largeBodies(stored.get(id)?.record).map((b) => `${id}:${b}`),
	);
}

/** The ids from `ids` that have no row. */
export function missing(dir: string, ids: readonly string[]): string[] {
	const stored = rows(dir);
	return ids.filter((id) => !stored.has(id));
}

/** The ids from `ids` that still have a row. */
export function present(dir: string, ids: readonly string[]): string[] {
	const stored = rows(dir);
	return ids.filter((id) => stored.has(id));
}

export const ids = (records: readonly Rec[]): string[] =>
	records.map((r) => r.correlationId);

/** Bodies of a held closeout record that no longer match the seeded ones. */
export function lostBodies(dir: string, records: readonly Rec[]): string[] {
	const stored = rows(dir);
	return records.flatMap((r) => {
		const now = stored.get(r.correlationId)?.record;
		const lost: string[] = [];
		if (now?.prompt?.text !== r.prompt?.text) lost.push('prompt.text');
		if (now?.result?.text !== r.result?.text) lost.push('result.text');
		if (now?.terminalResult?.result.text !== r.terminalResult?.result.text) {
			lost.push('terminalResult.result.text');
		}
		return lost.map((b) => `${r.correlationId}:${b}`);
	});
}

// --- files -------------------------------------------------------------------

export function deleteDb(dir: string): void {
	closeAllProjectDbs();
	for (const suffix of ['', '-wal', '-shm']) {
		safeRmRecursive(swarmPath(dir, `swarm.db${suffix}`));
	}
}

/** Store files (not the health artifact, not temp files): content and mtime. */
export function storeFiles(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of fs.readdirSync(path.join(dir, '.swarm')).sort()) {
		if (!name.startsWith('background-delegations')) continue;
		if (name.includes('health') || name.includes('.tmp-')) continue;
		const file = swarmPath(dir, name);
		const stat = fs.statSync(file, { bigint: true });
		if (!stat.isFile()) continue;
		out[name] = `${stat.mtimeNs}:${sha(fs.readFileSync(file, 'utf-8'))}`;
	}
	return out;
}

/** True when the published checkpoint holds every record the database holds. */
export function checkpointIsComplete(dir: string): boolean {
	if (!fs.existsSync(manifestPath(dir))) return false;
	if (!fs.existsSync(checkpointPath(dir))) return false;
	const checkpoint = JSON.parse(
		fs.readFileSync(checkpointPath(dir), 'utf-8'),
	) as { records: Rec[]; closed: Rec[] };
	const published = new Set(
		[...checkpoint.records, ...checkpoint.closed].map((r) => r.correlationId),
	);
	const stored = [...rows(dir).keys()];
	return stored.length > 0 && stored.every((id) => published.has(id));
}

/** Copy `.swarm` aside; `loadSwarm` puts it back in the same directory. */
export function saveSwarm(dir: string, target: string): void {
	closeAllProjectDbs();
	safeRmRecursive(target);
	fs.cpSync(path.join(dir, '.swarm'), target, { recursive: true });
}
export function loadSwarm(dir: string, source: string): void {
	closeAllProjectDbs();
	const swarm = path.join(dir, '.swarm');
	safeRmRecursive(swarm);
	fs.cpSync(source, swarm, { recursive: true });
}

/** Old, young and held closed records used by the crash fixtures. */
export function commonClosed(): {
	old: Rec[];
	young: Rec[];
	held: Rec[];
} {
	return {
		old: Array.from({ length: 5 }, (_, i) =>
			closed(`old-${i}`, NOW - 4 * DAY - i * HOUR),
		),
		young: [closed('young-0', NOW - HOUR), closed('young-1', NOW - DAY)],
		held: [
			closeoutRec('held-step', {
				updatedAt: NOW - 5 * DAY,
				recordedAt: NOW - 2 * DAY,
			}),
			closed('held-adv', NOW - 5 * DAY, {
				closeoutAdvisories: [advisory('bgc1:held-adv', NOW - 2 * DAY)],
			}),
		],
	};
}
