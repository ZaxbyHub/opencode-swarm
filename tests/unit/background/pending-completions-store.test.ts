/**
 * Store-level bounds and retirement semantics of the pending-completions
 * parking lot (#4094 + the 2026-12-08 field variant). The end-to-end
 * application contract (AC1-AC3) lives in native23-early-completion.test.ts;
 * these tests pin the store itself:
 *  - capture is first-write-wins and capacity/text-bounded;
 *  - a parked completion with no row expires after the no-row TTL (audited);
 *  - repeated application failures are bounded and audited (exhaustion);
 *  - a superseded or already-applied row retires the entry without applying;
 *  - an unreadable row store burns bounded patience, then discards.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	listPendingCompletions,
	pendingCompletionsInternals,
	recordPendingCompletion,
	reconcilePendingCompletions,
} from '../../../src/background/pending-completions';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PARENT = 'ses_native23_parent001';
const CHILD = 'ses_native23_child0001';
const OTHER_CHILD = 'ses_native23_child0002';

function envelopeText(child: string): string {
	return `<task id="${child}" state="error">\n<task_error>x</task_error>\n</task>`;
}

async function park(
	directory: string,
	child: string,
	now?: number,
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
		await park(directory, CHILD, Date.now() - 16 * 60_000);
		await park(directory, OTHER_CHILD);
		const summary = await reconcilePendingCompletions(directory, {
			findRow: async () => null,
			applyCompletion: async () => false,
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

	test('repeated application failures are bounded and audited (exhaustion)', async () => {
		await park(directory, CHILD);
		let calls = 0;
		const findRow = async () =>
			({ status: 'pending', hasTerminalResult: false }) as const;
		for (let i = 0; i < pendingCompletionsInternals.maxAttempts; i++) {
			const summary = await reconcilePendingCompletions(directory, {
				findRow,
				applyCompletion: async () => {
					calls++;
					return false;
				},
			});
			expect(summary.retained + summary.discarded).toBe(1);
		}
		expect(calls).toBe(pendingCompletionsInternals.maxAttempts);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
		expect(coreEvents(directory)).toContain('"action":"exhausted"');
	});

	test('a superseded or already-applied row never resurrects: the entry is retired without applying', async () => {
		await park(directory, CHILD);
		let applyCalls = 0;
		const summary = await reconcilePendingCompletions(directory, {
			findRow: async () => ({ status: 'stale', hasTerminalResult: false }),
			applyCompletion: async () => {
				applyCalls++;
				return false;
			},
		});
		expect(summary.superseded).toBe(1);
		expect(applyCalls).toBe(0);
		expect(await listPendingCompletions(directory)).toHaveLength(0);

		await park(directory, OTHER_CHILD);
		const summary2 = await reconcilePendingCompletions(directory, {
			findRow: async () => ({ status: 'consumed', hasTerminalResult: true }),
			applyCompletion: async () => {
				applyCalls++;
				return false;
			},
		});
		expect(summary2.appliedElsewhere).toBe(1);
		expect(applyCalls).toBe(0);
	});

	test('an unreadable row store burns bounded patience, then discards', async () => {
		await park(directory, CHILD);
		for (let i = 0; i < pendingCompletionsInternals.maxAttempts; i++) {
			await reconcilePendingCompletions(directory, {
				findRow: async () => 'uncertain',
				applyCompletion: async () => false,
			});
		}
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	test('capture bounds: over-cap text is rejected; capacity overflow is skipped', async () => {
		expect(
			await recordPendingCompletion(directory, {
				childSessionId: CHILD,
				parentSessionId: PARENT,
				state: 'error',
				text: 'x'.repeat(131_073),
				source: 'pump',
			}),
		).toBe(false);
		const realMax = pendingCompletionsInternals.maxEntries;
		pendingCompletionsInternals.maxEntries = 2;
		try {
			for (let i = 0; i < 3; i++) {
				await park(directory, `ses_native23_cap000${i}`);
			}
			expect(await listPendingCompletions(directory)).toHaveLength(2);
		} finally {
			pendingCompletionsInternals.maxEntries = realMax;
		}
	});
});
