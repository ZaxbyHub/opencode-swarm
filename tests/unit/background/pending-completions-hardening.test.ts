/**
 * Hardening of the pending-completions parking lot (#4094, PR #4114 review):
 *  - F-05: an unparseable or schema-invalid entry file is reaped (unlinked
 *    under the module lock, audited `corrupt-discarded`), so it can neither
 *    hold a capacity slot forever nor block a re-park of the same child;
 *    entry writes are atomic (no temp residue left behind);
 *  - F-06: every refused capture is audited as `capture-refused` with a
 *    static reason (never the completion text);
 *  - F-10: the capture waits at most the short capture lock bound, then
 *    refuses (audited) instead of stalling the serial v2 pump;
 *  - F-11: overlapping reconcile passes for one project root are
 *    single-flighted, so a parked completion is applied (and audited) once;
 *  - F-14: a throwing applyCompletion is retained with an attempt counted.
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
import { withEvidenceLock } from '../../../src/evidence/lock';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PARENT = 'ses_hardening_parent01';
const CHILD = 'ses_hardening_child001';
const OTHER_CHILD = 'ses_hardening_child002';
/** Fixed instant: every capture/reconcile passes `now` explicitly. */
const NOW = 1_800_000_000_000;
const SECRET_TEXT = 'TOP-SECRET-COMPLETION-BODY';

interface PendingCompletionEvent {
	type?: string;
	action?: string;
	reason?: string;
	childSessionId?: string;
	parentSessionId?: string;
}

function events(directory: string): PendingCompletionEvent[] {
	const file = path.join(directory, '.swarm', 'events.jsonl');
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as PendingCompletionEvent)
		.filter((e) => e.type === 'pending_completion');
}

function entriesDir(directory: string): string {
	return path.join(directory, '.swarm', 'pending-completions');
}

function writeRawEntry(directory: string, name: string, body: string): void {
	fs.mkdirSync(entriesDir(directory), { recursive: true });
	fs.writeFileSync(path.join(entriesDir(directory), name), body);
}

async function park(directory: string, child: string): Promise<boolean> {
	return recordPendingCompletion(directory, {
		childSessionId: child,
		parentSessionId: PARENT,
		state: 'completed',
		text: `<task id="${child}" state="completed">\n${SECRET_TEXT}\n</task>`,
		source: 'pump',
		now: NOW,
	});
}

const pendingRow = async () =>
	({ status: 'pending', terminalStatus: null }) as const;

describe('pending-completions hardening (PR #4114 review)', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('pc-hardening-'));
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	});

	afterEach(() => {
		resetSwarmState();
		closeAllProjectDbs();
		cleanup();
	});

	test('F-05: the reconcile reaps unparseable and schema-invalid entry files and audits each', async () => {
		writeRawEntry(directory, `${CHILD}.json`, '{"schemaVersion":1,"child');
		writeRawEntry(
			directory,
			`${OTHER_CHILD}.json`,
			JSON.stringify({ schemaVersion: 99, childSessionId: OTHER_CHILD }),
		);
		writeRawEntry(directory, 'not-a-session.json', 'garbage');
		const summary = await reconcilePendingCompletions(directory, {
			findRow: pendingRow,
			applyCompletion: async () => true,
			now: NOW,
		});
		expect(summary.discarded).toBe(3);
		expect(summary.applied).toBe(0);
		expect(fs.readdirSync(entriesDir(directory))).toEqual([]);
		const reaped = events(directory).filter(
			(e) => e.action === 'corrupt-discarded',
		);
		expect(reaped).toHaveLength(3);
		expect(reaped.map((e) => e.childSessionId).sort()).toEqual([
			CHILD,
			OTHER_CHILD,
			undefined,
		]);
		for (const e of reaped) {
			expect(e.reason).toBe('unparseable-or-schema-invalid');
		}
	});

	test('F-05: a corrupt entry no longer blocks a re-park of the same child', async () => {
		writeRawEntry(directory, `${CHILD}.json`, '{"truncated');
		expect(await park(directory, CHILD)).toBe(true);
		const listed = await listPendingCompletions(directory);
		expect(listed.map((e) => e.childSessionId)).toEqual([CHILD]);
		expect(
			events(directory).filter((e) => e.action === 'corrupt-discarded'),
		).toHaveLength(1);
	});

	test('F-05: corrupt files cannot defeat the capacity bound permanently', async () => {
		const realMax = pendingCompletionsInternals.maxEntries;
		pendingCompletionsInternals.maxEntries = 1;
		try {
			writeRawEntry(directory, 'ses_hardening_garbage.json', 'not json');
			expect(await park(directory, CHILD)).toBe(true);
			// The real slot is now taken: a second valid capture is refused.
			expect(await park(directory, OTHER_CHILD)).toBe(false);
			const names = fs.readdirSync(entriesDir(directory));
			expect(names).toEqual([`${CHILD}.json`]);
		} finally {
			pendingCompletionsInternals.maxEntries = realMax;
		}
	});

	test('F-05: entry writes are atomic and leave no temp residue', async () => {
		expect(await park(directory, CHILD)).toBe(true);
		await reconcilePendingCompletions(directory, {
			findRow: pendingRow,
			applyCompletion: async () => false,
			now: NOW,
		});
		const names = fs.readdirSync(entriesDir(directory));
		expect(names).toEqual([`${CHILD}.json`]);
		// Entries live directly under .swarm/pending-completions (never nested).
		expect(fs.existsSync(path.join(directory, '.swarm', '.swarm'))).toBe(false);
		const [entry] = await listPendingCompletions(directory);
		expect(entry?.attempts).toBe(1);
	});

	test('F-06: every capture refusal is audited with a static reason and no completion text', async () => {
		// invalid session id — the untrusted ids are never echoed
		expect(
			await recordPendingCompletion(directory, {
				childSessionId: '../../escape',
				parentSessionId: PARENT,
				state: 'completed',
				text: SECRET_TEXT,
				source: 'pump',
				now: NOW,
			}),
		).toBe(false);
		// schema-invalid (text over the mapping bound)
		expect(
			await recordPendingCompletion(directory, {
				childSessionId: CHILD,
				parentSessionId: PARENT,
				state: 'completed',
				text: SECRET_TEXT + 'x'.repeat(131_072),
				source: 'pump',
				now: NOW,
			}),
		).toBe(false);
		// capacity
		const realMax = pendingCompletionsInternals.maxEntries;
		pendingCompletionsInternals.maxEntries = 1;
		try {
			expect(await park(directory, CHILD)).toBe(true);
			expect(await park(directory, OTHER_CHILD)).toBe(false);
		} finally {
			pendingCompletionsInternals.maxEntries = realMax;
		}
		const refused = events(directory).filter(
			(e) => e.action === 'capture-refused',
		);
		expect(refused.map((e) => e.reason)).toEqual([
			'invalid-session-id',
			'schema-invalid',
			'capacity',
		]);
		expect(refused[0]?.childSessionId).toBeUndefined();
		expect(refused[0]?.parentSessionId).toBeUndefined();
		expect(refused[2]?.childSessionId).toBe(OTHER_CHILD);
		const raw = fs.readFileSync(
			path.join(directory, '.swarm', 'events.jsonl'),
			'utf8',
		);
		expect(raw).not.toContain(SECRET_TEXT);
		expect(raw).not.toContain('../../escape');
	});

	test('F-10: a held module lock refuses the capture within the short bound (audited lock-unavailable)', async () => {
		const realTimeout = pendingCompletionsInternals.captureLockTimeoutMs;
		pendingCompletionsInternals.captureLockTimeoutMs = 100;
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let acquired!: () => void;
		const isHeld = new Promise<void>((resolve) => {
			acquired = resolve;
		});
		const holder = withEvidenceLock(
			directory,
			'pending-completions',
			'background',
			'background-pending-completion',
			async () => {
				acquired();
				await held;
			},
		);
		try {
			await isHeld;
			expect(await park(directory, CHILD)).toBe(false);
		} finally {
			release();
			await holder;
			pendingCompletionsInternals.captureLockTimeoutMs = realTimeout;
		}
		expect(
			events(directory)
				.filter((e) => e.action === 'capture-refused')
				.map((e) => e.reason),
		).toEqual(['lock-unavailable']);
		// Production default stays short so the serial pump cannot stall 60 s.
		expect(realTimeout).toBeLessThanOrEqual(2_000);
	});

	test('F-11: overlapping reconcile passes are single-flighted (apply invoked once)', async () => {
		expect(await park(directory, CHILD)).toBe(true);
		let applyCalls = 0;
		let releaseApply!: () => void;
		const applyGate = new Promise<void>((resolve) => {
			releaseApply = resolve;
		});
		const options = {
			findRow: pendingRow,
			applyCompletion: async () => {
				applyCalls++;
				await applyGate;
				return true;
			},
			now: NOW,
		};
		const first = reconcilePendingCompletions(directory, options);
		const second = reconcilePendingCompletions(directory, options);
		releaseApply();
		const [a, b] = await Promise.all([first, second]);
		expect(applyCalls).toBe(1);
		expect(a).toBe(b);
		expect(a.applied).toBe(1);
		expect(
			events(directory).filter((e) => e.action === 'applied'),
		).toHaveLength(1);
		// The in-flight slot is cleared: a later pass runs afresh.
		const later = await reconcilePendingCompletions(directory, options);
		expect(later).not.toBe(a);
		expect(later.applied).toBe(0);
	});

	test('F-11: a presumed-hung in-flight pass does not wedge later reconciles', async () => {
		expect(await park(directory, CHILD)).toBe(true);
		const savedJoinMs = pendingCompletionsInternals.maxInFlightJoinMs;
		let applyCalls = 0;
		try {
			// Every in-flight pass is immediately "too old" to join.
			pendingCompletionsInternals.maxInFlightJoinMs = 0;
			const options = {
				findRow: pendingRow,
				applyCompletion: async () => {
					applyCalls++;
					// The first pass hangs forever; a later pass must still run.
					if (applyCalls === 1) await new Promise<void>(() => {});
					return true;
				},
				now: NOW,
			};
			const hung = reconcilePendingCompletions(directory, options);
			// Bounded: a pass that wrongly joins the hung one fails by name, not by hang.
			const fresh = await Promise.race([
				reconcilePendingCompletions(directory, options),
				new Promise<never>((_, reject) =>
					setTimeout(
						() => reject(new Error('later reconcile joined the hung pass')),
						2_000,
					),
				),
			]);
			expect(fresh).not.toBe(hung);
			expect(applyCalls).toBe(2);
			expect(fresh.applied).toBe(1);
		} finally {
			pendingCompletionsInternals.maxInFlightJoinMs = savedJoinMs;
		}
	});

	test('F-14: a throwing applyCompletion is retained with one attempt counted', async () => {
		expect(await park(directory, CHILD)).toBe(true);
		const summary = await reconcilePendingCompletions(directory, {
			findRow: pendingRow,
			applyCompletion: async () => {
				throw new Error('observer exploded');
			},
			now: NOW,
		});
		expect(summary.retained).toBe(1);
		expect(summary.applied).toBe(0);
		const [entry] = await listPendingCompletions(directory);
		expect(entry?.attempts).toBe(1);
		expect(entry?.lastAttemptAt).toBe(NOW);
	});
});
