/**
 * Park→apply reconcile scheduling — the communication-latency bound for the
 * #4094 parking lot (consumer field incident 2026-12-09: a parked completion
 * sat 41 minutes with ZERO reconcile attempts because every standing trigger
 * was long past — post-init and trusted-terminal — and the v1 session-close
 * trigger rides a `session.idle` surface OpenCode 2.4 hosts never emit for a
 * regular session).
 *
 * The park itself now schedules a short delayed reconcile (single-flight per
 * root) through the runner registered by src/index.ts, plus ONE bounded
 * follow-up at the no-row TTL horizon held in a SEPARATE slot. These tests
 * pin the scheduling semantics (delay, coalescing, separate follow-up slot,
 * bounded follow-up, no-runner fail-open, cap refusal, runner rejection,
 * disposer eviction) and BOTH capture wirings (pump capture + completion
 * observer). Margins are deliberately generous (Windows CI): positive waits
 * poll for seconds and negative waits outlast the armed delay several times.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	clearParkedCompletionReconcileStateForTests,
	createPumpCompletionCapture,
	listPendingCompletions,
	parkedCompletionReconcileTimerCountForTests,
	pendingCompletionsInternals,
	recordPendingCompletion,
	removePendingCompletion,
	scheduleParkedCompletionReconcile,
	setParkedCompletionReconcileRunner,
} from '../../../src/background/pending-completions';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PARENT = 'ses_parkrec_parent';
const CHILD = 'ses_parkrec_child';
const CHILD2 = 'ses_parkrec_child2';

function envelope(child: string): string {
	return `<task id="${child}" state="completed">\n<task_result>done</task_result>\n</task>`;
}

async function park(directory: string, child: string): Promise<boolean> {
	return recordPendingCompletion(directory, {
		childSessionId: child,
		parentSessionId: PARENT,
		state: 'completed',
		text: envelope(child),
		source: 'pump',
	});
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(
	cond: () => boolean,
	timeoutMs = 4_000,
): Promise<boolean> {
	const iterations = Math.ceil(timeoutMs / 20);
	for (let i = 0; i < iterations; i++) {
		if (cond()) return true;
		await sleep(20);
	}
	return cond();
}

const timers = parkedCompletionReconcileTimerCountForTests;

// Captured at module load, before any test mutates the seam.
const PRODUCTION = {
	parkReconcileDelayMs: pendingCompletionsInternals.parkReconcileDelayMs,
	parkReconcileFollowUpMs: pendingCompletionsInternals.parkReconcileFollowUpMs,
	noRowTtlMs: pendingCompletionsInternals.noRowTtlMs,
	maxScheduledReconciles: pendingCompletionsInternals.maxScheduledReconciles,
};

describe('parked-completion reconcile production defaults', () => {
	test('pins the shipped delay, follow-up horizon and cap', () => {
		expect(PRODUCTION.parkReconcileDelayMs).toBe(10_000);
		expect(PRODUCTION.parkReconcileFollowUpMs).toBe(
			PRODUCTION.noRowTtlMs + 60_000,
		);
		expect(PRODUCTION.maxScheduledReconciles).toBe(32);
	});
});

describe('parked-completion reconcile scheduling (park→apply latency bound)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let prevDebug: string | undefined;

	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('parkrec-'));
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		pendingCompletionsInternals.parkReconcileDelayMs = 150;
		pendingCompletionsInternals.parkReconcileFollowUpMs = 600;
		prevDebug = process.env.OPENCODE_SWARM_DEBUG;
	});

	afterEach(() => {
		pendingCompletionsInternals.parkReconcileDelayMs =
			PRODUCTION.parkReconcileDelayMs;
		pendingCompletionsInternals.parkReconcileFollowUpMs =
			PRODUCTION.parkReconcileFollowUpMs;
		pendingCompletionsInternals.maxScheduledReconciles =
			PRODUCTION.maxScheduledReconciles;
		if (prevDebug === undefined) delete process.env.OPENCODE_SWARM_DEBUG;
		else process.env.OPENCODE_SWARM_DEBUG = prevDebug;
		clearParkedCompletionReconcileStateForTests();
		resetSwarmState();
		cleanup();
	});

	test('a scheduled reconcile fires after the park delay (no 41-minute dead wait)', async () => {
		pendingCompletionsInternals.parkReconcileFollowUpMs = 600_000;
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		expect(await park(directory, CHILD)).toBe(true);
		expect(runs).toBe(0);
		scheduleParkedCompletionReconcile(directory);
		expect(await waitFor(() => runs === 1)).toBe(true);
	});

	test('the pump capture schedules after parking a completion', async () => {
		pendingCompletionsInternals.parkReconcileFollowUpMs = 600_000;
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		const capture = createPumpCompletionCapture(directory);
		await capture({
			child: CHILD,
			parent: PARENT,
			state: 'completed',
			normalized: envelope(CHILD),
		});
		expect(await listPendingCompletions(directory)).toHaveLength(1);
		expect(await waitFor(() => runs === 1)).toBe(true);
	});

	test('the completion observer capture schedules after parking', async () => {
		pendingCompletionsInternals.parkReconcileFollowUpMs = 600_000;
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: PARENT,
						text: envelope(CHILD),
					},
				},
			},
		});
		expect(await listPendingCompletions(directory)).toHaveLength(1);
		expect(await waitFor(() => runs === 1)).toBe(true);
	});

	test('coalescing: repeated scheduling keeps one run for a burst', async () => {
		pendingCompletionsInternals.parkReconcileFollowUpMs = 600_000;
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		expect(await park(directory, CHILD)).toBe(true);
		expect(await park(directory, CHILD)).toBe(false);
		expect(await park(directory, CHILD2)).toBe(true);
		scheduleParkedCompletionReconcile(directory);
		scheduleParkedCompletionReconcile(directory);
		expect(timers()).toBe(1);
		expect(await waitFor(() => runs === 1)).toBe(true);
		await sleep(600);
		expect(runs).toBe(1);
	});

	test('a no-row survivor arms exactly one bounded follow-up, then stops', async () => {
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		await park(directory, CHILD);
		scheduleParkedCompletionReconcile(directory);
		expect(await waitFor(() => runs === 2)).toBe(true);
		// The follow-up pass must not arm another follow-up.
		await sleep(1_500);
		expect(runs).toBe(2);
		expect(timers()).toBe(0);
		expect(await listPendingCompletions(directory)).toHaveLength(1);
	});

	test('a NEW park after a completed follow-up re-arms the short pass and one more follow-up', async () => {
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		await park(directory, CHILD);
		scheduleParkedCompletionReconcile(directory);
		expect(await waitFor(() => runs === 2)).toBe(true);
		await sleep(300);
		await park(directory, CHILD2);
		scheduleParkedCompletionReconcile(directory);
		expect(await waitFor(() => runs === 4)).toBe(true);
		await sleep(1_500);
		expect(runs).toBe(4);
	});

	test('F-1 regression: a park arriving while the follow-up is pending still gets a short pass', async () => {
		// Follow-up far in the future: it must not occupy the short-pass slot.
		pendingCompletionsInternals.parkReconcileFollowUpMs = 600_000;
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		await park(directory, CHILD); // park A: no durable row -> survives
		scheduleParkedCompletionReconcile(directory);
		expect(await waitFor(() => runs === 1)).toBe(true);
		// First pass left it: exactly the follow-up timer is now armed.
		expect(await waitFor(() => timers() === 1)).toBe(true);
		await park(directory, CHILD2); // park B
		scheduleParkedCompletionReconcile(directory);
		// Short pass for B fires within the short delay, not at the follow-up.
		expect(await waitFor(() => runs === 2)).toBe(true);
		// That pass saw a follow-up already pending and did not stack another.
		await sleep(400);
		expect(timers()).toBe(1);
	});

	test('an emptied parking lot does not arm a follow-up', async () => {
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
			for (const entry of await listPendingCompletions(directory)) {
				await removePendingCompletion(directory, entry.childSessionId);
			}
		});
		await park(directory, CHILD);
		scheduleParkedCompletionReconcile(directory);
		expect(await waitFor(() => runs === 1)).toBe(true);
		await sleep(1_500);
		expect(runs).toBe(1);
		expect(timers()).toBe(0);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	test('no registered runner: scheduling is a no-op, arms no timer, nothing throws', async () => {
		await expect(park(directory, CHILD)).resolves.toBe(true);
		scheduleParkedCompletionReconcile(directory);
		expect(timers()).toBe(0);
		expect(await listPendingCompletions(directory)).toHaveLength(1);
	});

	test('the disposer evicts the runner and clears pending timers (invariant 8)', () => {
		pendingCompletionsInternals.parkReconcileDelayMs = 600_000;
		let runs = 0;
		const dispose = setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		scheduleParkedCompletionReconcile(directory);
		expect(timers()).toBe(1);
		dispose();
		expect(timers()).toBe(0);
		scheduleParkedCompletionReconcile(directory);
		expect(timers()).toBe(0);
		expect(runs).toBe(0);
	});

	test('a stale disposer from a replaced registration does not evict the new runner', () => {
		pendingCompletionsInternals.parkReconcileDelayMs = 600_000;
		const stale = setParkedCompletionReconcileRunner(directory, async () => {});
		setParkedCompletionReconcileRunner(directory, async () => {});
		stale();
		scheduleParkedCompletionReconcile(directory);
		expect(timers()).toBe(1);
	});

	test('cap refusal: arms no timer beyond the cap and logs exactly once', () => {
		pendingCompletionsInternals.parkReconcileDelayMs = 600_000;
		pendingCompletionsInternals.maxScheduledReconciles = 2;
		process.env.OPENCODE_SWARM_DEBUG = '1';
		const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			for (const r of ['root-a', 'root-b', 'root-c', 'root-d']) {
				setParkedCompletionReconcileRunner(r, async () => {});
				scheduleParkedCompletionReconcile(r);
			}
			expect(timers()).toBe(2);
			const refusals = warnSpy.mock.calls.filter((c) =>
				String(c[0]).includes('scheduling refused'),
			);
			expect(refusals).toHaveLength(1);
		} finally {
			warnSpy.mockRestore();
		}
	});

	test('cap counts short AND follow-up timers combined', async () => {
		pendingCompletionsInternals.parkReconcileFollowUpMs = 600_000;
		pendingCompletionsInternals.maxScheduledReconciles = 2;
		let runs = 0;
		await park(directory, CHILD); // survives (no durable row)
		// The short pass leaves exactly one FOLLOW-UP timer armed.
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		scheduleParkedCompletionReconcile(directory);
		expect(await waitFor(() => runs === 1)).toBe(true);
		expect(await waitFor(() => timers() === 1)).toBe(true);
		// One short timer for another root fills the cap (1 follow-up + 1 short).
		pendingCompletionsInternals.parkReconcileDelayMs = 600_000;
		setParkedCompletionReconcileRunner('root-b', async () => {});
		setParkedCompletionReconcileRunner('root-c', async () => {});
		scheduleParkedCompletionReconcile('root-b');
		expect(timers()).toBe(2);
		// A per-map cap would admit this (short map holds only 1).
		scheduleParkedCompletionReconcile('root-c');
		expect(timers()).toBe(2);
	});

	test('a rejecting runner is logged and the follow-up decision is still made', async () => {
		process.env.OPENCODE_SWARM_DEBUG = '1';
		const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			let runs = 0;
			setParkedCompletionReconcileRunner(directory, async () => {
				runs++;
				throw new Error('runner-boom');
			});
			await park(directory, CHILD);
			scheduleParkedCompletionReconcile(directory);
			// Short pass rejects, entry survives -> the follow-up still runs.
			expect(await waitFor(() => runs === 2)).toBe(true);
			const failures = warnSpy.mock.calls.filter((c) =>
				String(c[0]).includes('parked reconcile runner failed'),
			);
			expect(failures.length).toBeGreaterThanOrEqual(1);
			expect(String(failures[0]?.[0])).toContain('runner-boom');
		} finally {
			warnSpy.mockRestore();
		}
	});
});

describe('parked-completion reconcile runner registration (src/index.ts)', () => {
	test('is gated like session-close maintenance and disposed on teardown', () => {
		const src = fs
			.readFileSync(
				path.join(import.meta.dir, '../../../src/index.ts'),
				'utf-8',
			)
			.replace(/\r\n/g, '\n');
		const reg = src.indexOf('setParkedCompletionReconcileRunner(bootstrapRoot');
		expect(reg).toBeGreaterThan(0);
		const gate = src.lastIndexOf('backgroundSubagentsEnabled &&', reg);
		expect(gate).toBeGreaterThan(0);
		expect(reg - gate).toBeLessThan(200);
		expect(src.slice(gate, reg)).toContain('bootstrapStateWritesEnabled');
		expect(src).toContain('disposeParkedReconcileRunner?.();');
	});
});
