/**
 * Store-level bounds and retirement semantics of the pending-completions
 * parking lot (#4094 + the 2026-12-08 field variant). The end-to-end
 * application contract (AC1-AC3) lives in native23-early-completion.test.ts;
 * these tests pin the store itself:
 *  - capture is first-write-wins and capacity/text-bounded;
 *  - a parked completion with no row expires after the no-row TTL (audited);
 *  - repeated application failures saturate the attempt bound and are audited
 *    ONCE (exhaustion), but the entry — the only replay copy — is retained
 *    until the row terminalizes or a later pass applies it;
 *  - a superseded or already-applied row retires the entry without applying;
 *  - an unreadable row store (or a throwing lookup) is not evidence: the entry
 *    is retained unconsumed and no attempt is counted.
 * Corrupt-entry reaping, capture-refusal audits, the capture lock bound, and
 * the single-flight reconcile live in pending-completions-hardening.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	listPendingCompletions,
	pendingCompletionsInternals,
	reconcilePendingCompletions,
	recordPendingCompletion,
} from '../../../src/background/pending-completions';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PARENT = 'ses_native23_parent001';
const CHILD = 'ses_native23_child0001';
const OTHER_CHILD = 'ses_native23_child0002';
/** Fixed reconcile instant: every test passes `now` explicitly (no wall clock). */
const NOW = 1_800_000_000_000;

function envelopeText(child: string): string {
	return `<task id="${child}" state="error">\n<task_error>x</task_error>\n</task>`;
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

function coreEvents(directory: string): string {
	return fs.readFileSync(
		path.join(directory, '.swarm', 'events.jsonl'),
		'utf8',
	);
}

/** Number of pending_completion core events with the given action. */
function eventCount(directory: string, action: string): number {
	const file = path.join(directory, '.swarm', 'events.jsonl');
	if (!fs.existsSync(file)) return 0;
	return coreEvents(directory)
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { type?: string; action?: string })
		.filter((e) => e.type === 'pending_completion' && e.action === action)
		.length;
}

describe('pending-completions store bounds and retirement (#4094)', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('pending-completions-'));
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	});

	afterEach(() => {
		resetSwarmState();
		closeAllProjectDbs();
		cleanup();
	});

	test('capture is first-write-wins: the earliest observation survives', async () => {
		expect(await park(directory, CHILD, 1_000)).toBe(true);
		expect(await park(directory, CHILD, 2_000)).toBe(false);
		const entries = await listPendingCompletions(directory);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.receivedAt).toBe(1_000);
	});

	test('a parked completion with no row expires after the TTL; fresh ones are retained', async () => {
		await park(directory, CHILD, NOW - 16 * 60_000);
		await park(directory, OTHER_CHILD, NOW - 60_000);
		const summary = await reconcilePendingCompletions(directory, {
			findRow: async () => null,
			applyCompletion: async () => false,
			now: NOW,
		});
		expect(summary.discarded).toBe(1);
		expect(summary.retained).toBe(1);
		const remaining = await listPendingCompletions(directory);
		expect(remaining).toHaveLength(1);
		expect(remaining[0]?.childSessionId).toBe(OTHER_CHILD);
		const events = coreEvents(directory);
		expect(events).toContain('"type":"pending_completion"');
		expect(events).toContain('"action":"no-row-expired"');
	});

	test('exhaustion is audited once and RETAINS the only replay copy until the row decides', async () => {
		await park(directory, CHILD, NOW);
		const max = pendingCompletionsInternals.maxAttempts;
		let calls = 0;
		const findRow = async () =>
			({ status: 'pending', terminalStatus: null }) as const;
		for (let i = 0; i < max + 2; i++) {
			const summary = await reconcilePendingCompletions(directory, {
				findRow,
				applyCompletion: async () => {
					calls++;
					return false;
				},
				now: NOW + i,
			});
			expect(summary.retained).toBe(1);
			expect(summary.discarded).toBe(0);
		}
		// Apply is still attempted after exhaustion (a later pass may succeed).
		expect(calls).toBe(max + 2);
		const kept = await listPendingCompletions(directory);
		expect(kept).toHaveLength(1);
		// Attempts saturate at the bound; they never grow past it.
		expect(kept[0]?.attempts).toBe(max);
		expect(eventCount(directory, 'exhausted')).toBe(1);

		// The row terminalizes elsewhere: the entry retires without applying.
		const retired = await reconcilePendingCompletions(directory, {
			findRow: async () => ({
				status: 'consumed',
				terminalStatus: 'completed',
			}),
			applyCompletion: async () => {
				calls++;
				return false;
			},
			now: NOW + max + 2,
		});
		expect(retired.appliedElsewhere).toBe(1);
		expect(calls).toBe(max + 2);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	test('a later successful pass applies an exhausted entry', async () => {
		await park(directory, CHILD, NOW);
		const max = pendingCompletionsInternals.maxAttempts;
		const findRow = async () =>
			({ status: 'running', terminalStatus: null }) as const;
		for (let i = 0; i < max; i++) {
			await reconcilePendingCompletions(directory, {
				findRow,
				applyCompletion: async () => false,
				now: NOW + i,
			});
		}
		expect(eventCount(directory, 'exhausted')).toBe(1);
		const summary = await reconcilePendingCompletions(directory, {
			findRow,
			applyCompletion: async () => true,
			now: NOW + max,
		});
		expect(summary.applied).toBe(1);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
		expect(eventCount(directory, 'applied')).toBe(1);
	});

	test('a superseded or already-applied row never resurrects: the entry is retired without applying', async () => {
		await park(directory, CHILD, NOW);
		let applyCalls = 0;
		const summary = await reconcilePendingCompletions(directory, {
			// The stale sweep writes a SYNTHETIC terminalResult: superseded, never
			// mistaken for a real application (`applied-elsewhere`).
			findRow: async () => ({ status: 'stale', terminalStatus: 'stale' }),
			applyCompletion: async () => {
				applyCalls++;
				return false;
			},
			now: NOW,
		});
		expect(summary.superseded).toBe(1);
		expect(summary.appliedElsewhere).toBe(0);
		expect(applyCalls).toBe(0);
		expect(await listPendingCompletions(directory)).toHaveLength(0);

		await park(directory, CHILD, NOW);
		const summaryNoTerminal = await reconcilePendingCompletions(directory, {
			findRow: async () => ({ status: 'cancelled', terminalStatus: null }),
			applyCompletion: async () => {
				applyCalls++;
				return false;
			},
			now: NOW,
		});
		expect(summaryNoTerminal.superseded).toBe(1);
		expect(applyCalls).toBe(0);

		await park(directory, OTHER_CHILD, NOW);
		const summary2 = await reconcilePendingCompletions(directory, {
			findRow: async () => ({
				status: 'consumed',
				terminalStatus: 'completed',
			}),
			applyCompletion: async () => {
				applyCalls++;
				return false;
			},
			now: NOW,
		});
		expect(summary2.appliedElsewhere).toBe(1);
		expect(applyCalls).toBe(0);
	});

	test('a post-claim stale flip keeps the real terminal: the entry retires as applied-elsewhere, not superseded', async () => {
		await park(directory, CHILD, NOW);
		let applyCalls = 0;
		const summary = await reconcilePendingCompletions(directory, {
			// completion-observer's Stage-B / coder staleness flip moves a CLAIMED
			// row to status 'stale' but keeps its real 'completed' terminal.
			findRow: async () => ({ status: 'stale', terminalStatus: 'completed' }),
			applyCompletion: async () => {
				applyCalls++;
				return false;
			},
			now: NOW,
		});
		expect(summary.appliedElsewhere).toBe(1);
		expect(summary.superseded).toBe(0);
		expect(applyCalls).toBe(0);
		expect(eventCount(directory, 'applied-elsewhere')).toBe(1);
		expect(eventCount(directory, 'superseded')).toBe(0);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	test('an unreadable row store or a throwing lookup retains the entry unconsumed with no attempt counted', async () => {
		await park(directory, CHILD, NOW);
		const max = pendingCompletionsInternals.maxAttempts;
		let applyCalls = 0;
		const lookups: Array<() => Promise<'uncertain'>> = [
			async () => 'uncertain',
			async () => {
				throw new Error('store read exploded');
			},
		];
		for (let i = 0; i < max + 1; i++) {
			for (const findRow of lookups) {
				const summary = await reconcilePendingCompletions(directory, {
					findRow,
					applyCompletion: async () => {
						applyCalls++;
						return true;
					},
					// Far past the no-row TTL: uncertainty must never age it out.
					now: NOW + 24 * 60 * 60_000,
				});
				expect(summary.retained).toBe(1);
				expect(summary.discarded).toBe(0);
			}
		}
		expect(applyCalls).toBe(0);
		const kept = await listPendingCompletions(directory);
		expect(kept).toHaveLength(1);
		expect(kept[0]?.attempts).toBe(0);
		expect(eventCount(directory, 'exhausted')).toBe(0);
	});

	test('capture bounds: over-cap text is rejected; capacity overflow is skipped', async () => {
		expect(
			await recordPendingCompletion(directory, {
				childSessionId: CHILD,
				parentSessionId: PARENT,
				state: 'error',
				text: 'x'.repeat(131_073),
				source: 'pump',
				now: NOW,
			}),
		).toBe(false);
		const realMax = pendingCompletionsInternals.maxEntries;
		pendingCompletionsInternals.maxEntries = 2;
		try {
			for (let i = 0; i < 3; i++) {
				await park(directory, `ses_native23_cap000${i}`, NOW + i);
			}
			expect(await listPendingCompletions(directory)).toHaveLength(2);
		} finally {
			pendingCompletionsInternals.maxEntries = realMax;
		}
	});

	test('listing is oldest-first by receivedAt, not by filename', async () => {
		// Filenames sort z..a opposite to receipt order.
		await park(directory, 'ses_native23_zzz', NOW);
		await park(directory, 'ses_native23_aaa', NOW + 1);
		const realMax = pendingCompletionsInternals.maxEntries;
		pendingCompletionsInternals.maxEntries = 1;
		try {
			const listed = await listPendingCompletions(directory);
			expect(listed.map((e) => e.childSessionId)).toEqual(['ses_native23_zzz']);
		} finally {
			pendingCompletionsInternals.maxEntries = realMax;
		}
	});
});
