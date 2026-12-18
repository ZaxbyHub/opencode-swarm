/**
 * Capture-time stale reaping for the pending-completions parking lot
 * (2026-12-15 field incident: the 64-slot store saturated with valid-but-
 * never-consumed entries from a single subagent wave poisoned every later
 * background completion on the project with `capture-refused reason=capacity`
 * for days, because the capacity branch only reaped corrupt files and the
 * row-driven reconcile never ran for the stranded children).
 *
 * At capacity, the capture path reaps entries that are dead by entry-local
 * evidence — corrupt files (audited `corrupt-discarded`) and entries parked
 * more than the max-entry-age cap away from the capture instant, in either
 * direction (audited `stale-reaped`) — before refusing a fresh capture.
 * Fresh valid entries are never reaped, and neither are attempt-exhausted
 * ones: the reconcile still re-applies those while their row is live, so
 * each may be the only replay copy (#4200 review F4).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	listPendingCompletions,
	pendingCompletionsInternals,
	recordPendingCompletion,
} from '../../../src/background/pending-completions';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PARENT = 'ses_stale_reap_parent1';
const CHILD_A = 'ses_stale_reap_childaa';
const CHILD_B = 'ses_stale_reap_childbb';
const CHILD_C = 'ses_stale_reap_childcc';
const NEW_CHILD = 'ses_stale_reap_childdd';
/** Fixed capture instant: every test passes `now` explicitly (no wall clock). */
const NOW = 1_800_000_000_000;

function envelopeText(child: string): string {
	return `<task id="${child}" state="error">\n<task_error>x</task_error>\n</task>`;
}

function entryPath(directory: string, child: string): string {
	return path.join(directory, '.swarm', 'pending-completions', `${child}.json`);
}

function writeEntryFile(
	directory: string,
	child: string,
	receivedAt: number,
	attempts: number,
): void {
	const entry = {
		schemaVersion: 1,
		childSessionId: child,
		parentSessionId: PARENT,
		state: 'error',
		text: envelopeText(child),
		receivedAt,
		source: 'pump',
		attempts,
	};
	fs.mkdirSync(path.dirname(entryPath(directory, child)), { recursive: true });
	fs.writeFileSync(entryPath(directory, child), `${JSON.stringify(entry)}\n`);
}

async function park(
	directory: string,
	child: string,
	now: number,
): Promise<boolean> {
	return recordPendingCompletion(directory, {
		childSessionId: child,
		parentSessionId: PARENT,
		state: 'error',
		text: envelopeText(child),
		source: 'pump',
		now,
	});
}

type PendingEvent = {
	type?: string;
	action?: string;
	reason?: string;
	childSessionId?: string;
	parentSessionId?: string;
	receivedAt?: string;
	attempts?: number;
};

function pendingEvents(directory: string, action: string): PendingEvent[] {
	const file = path.join(directory, '.swarm', 'events.jsonl');
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as PendingEvent)
		.filter((e) => e.type === 'pending_completion' && e.action === action);
}

function reapEvents(directory: string): PendingEvent[] {
	return pendingEvents(directory, 'stale-reaped');
}

function captureRefusedCount(directory: string): number {
	const file = path.join(directory, '.swarm', 'events.jsonl');
	if (!fs.existsSync(file)) return 0;
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { type?: string; action?: string })
		.filter(
			(e) => e.type === 'pending_completion' && e.action === 'capture-refused',
		).length;
}

describe('pending-completions capacity-time stale reaping (2026-12-15 field incident)', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('pending-stale-reap-'));
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	});

	afterEach(() => {
		resetSwarmState();
		closeAllProjectDbs();
		cleanup();
	});

	test('corrupt and max-age entries are reaped to free capacity; a fresh exhausted entry is retained; the capture lands', async () => {
		const realMax = pendingCompletionsInternals.maxEntries;
		const realAge = pendingCompletionsInternals.maxEntryAgeMs;
		pendingCompletionsInternals.maxEntries = 3;
		pendingCompletionsInternals.maxEntryAgeMs = 24 * 60 * 60_000;
		try {
			fs.mkdirSync(path.dirname(entryPath(directory, CHILD_A)), {
				recursive: true,
			});
			// (a) corrupt file — audited as corrupt-discarded, not stale-reaped.
			fs.writeFileSync(entryPath(directory, CHILD_A), 'not json');
			// (b) attempt-exhausted but fresh: the reconcile still re-applies
			// it while its row is live, so it is the replay copy — RETAINED.
			writeEntryFile(
				directory,
				CHILD_B,
				NOW - 1000,
				pendingCompletionsInternals.maxAttempts,
			);
			// (c) fresh attempts but older than the max-entry-age cap.
			writeEntryFile(directory, CHILD_C, NOW - 25 * 60 * 60_000, 0);

			expect(await park(directory, NEW_CHILD, NOW)).toBe(true);

			const remaining = await listPendingCompletions(directory);
			expect(remaining.map((e) => e.childSessionId).sort()).toEqual(
				[CHILD_B, NEW_CHILD].sort(),
			);

			// Exactly one stale-reaped event, carrying the entry identity.
			expect(reapEvents(directory)).toEqual([
				expect.objectContaining({
					reason: 'max-age',
					childSessionId: CHILD_C,
					parentSessionId: PARENT,
					receivedAt: new Date(NOW - 25 * 60 * 60_000).toISOString(),
					attempts: 0,
				}),
			]);
			// The corrupt file keeps its own audit action, emitted once (the
			// capacity path scans the directory a single time).
			expect(pendingEvents(directory, 'corrupt-discarded')).toEqual([
				expect.objectContaining({
					childSessionId: CHILD_A,
					reason: 'unparseable-or-schema-invalid',
				}),
			]);
		} finally {
			pendingCompletionsInternals.maxEntries = realMax;
			pendingCompletionsInternals.maxEntryAgeMs = realAge;
		}
	});

	test('a future-dated entry past the cap is reaped; one inside the cap is not (absolute age)', async () => {
		const realMax = pendingCompletionsInternals.maxEntries;
		const realAge = pendingCompletionsInternals.maxEntryAgeMs;
		pendingCompletionsInternals.maxEntries = 2;
		pendingCompletionsInternals.maxEntryAgeMs = 24 * 60 * 60_000;
		try {
			// Clock skew: parked 25 h in the future relative to this capture.
			writeEntryFile(directory, CHILD_A, NOW + 25 * 60 * 60_000, 0);
			// 23 h in the future: inside the cap, must survive.
			writeEntryFile(directory, CHILD_B, NOW + 23 * 60 * 60_000, 0);

			expect(await park(directory, NEW_CHILD, NOW)).toBe(true);
			const remaining = await listPendingCompletions(directory);
			expect(remaining.map((e) => e.childSessionId).sort()).toEqual(
				[CHILD_B, NEW_CHILD].sort(),
			);
			expect(reapEvents(directory).map((e) => e.childSessionId)).toEqual([
				CHILD_A,
			]);
		} finally {
			pendingCompletionsInternals.maxEntries = realMax;
			pendingCompletionsInternals.maxEntryAgeMs = realAge;
		}
	});

	test('a full store of attempt-exhausted entries is not reaped: the capture is refused', async () => {
		const realMax = pendingCompletionsInternals.maxEntries;
		pendingCompletionsInternals.maxEntries = 2;
		try {
			const max = pendingCompletionsInternals.maxAttempts;
			writeEntryFile(directory, CHILD_A, NOW - 1000, max);
			writeEntryFile(directory, CHILD_B, NOW - 2000, max);
			expect(await park(directory, NEW_CHILD, NOW)).toBe(false);
			const remaining = await listPendingCompletions(directory);
			expect(remaining.map((e) => e.childSessionId).sort()).toEqual(
				[CHILD_A, CHILD_B].sort(),
			);
			expect(reapEvents(directory)).toHaveLength(0);
			expect(captureRefusedCount(directory)).toBe(1);
		} finally {
			pendingCompletionsInternals.maxEntries = realMax;
		}
	});

	test('a store full of fresh valid entries still refuses with capacity and reaps nothing', async () => {
		const realMax = pendingCompletionsInternals.maxEntries;
		pendingCompletionsInternals.maxEntries = 2;
		try {
			expect(await park(directory, CHILD_A, NOW - 2000)).toBe(true);
			expect(await park(directory, CHILD_B, NOW - 1000)).toBe(true);
			expect(await park(directory, NEW_CHILD, NOW)).toBe(false);

			const remaining = await listPendingCompletions(directory);
			expect(remaining.map((e) => e.childSessionId).sort()).toEqual(
				[CHILD_A, CHILD_B].sort(),
			);
			expect(captureRefusedCount(directory)).toBe(1);
			expect(reapEvents(directory)).toHaveLength(0);
		} finally {
			pendingCompletionsInternals.maxEntries = realMax;
		}
	});
});
