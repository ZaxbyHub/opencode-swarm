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
 * follow-up at the no-row TTL horizon. These tests pin the scheduling
 * semantics (delay, coalescing, bounded follow-up, no-runner fail-open) and
 * BOTH capture wirings (pump capture + completion observer).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	clearParkedCompletionReconcileStateForTests,
	createPumpCompletionCapture,
	listPendingCompletions,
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

describe('parked-completion reconcile scheduling (park→apply latency bound)', () => {
	let directory = '';
	let cleanup = (): void => {};
	const realDelays = {
		parkReconcileDelayMs: pendingCompletionsInternals.parkReconcileDelayMs,
		parkReconcileFollowUpMs:
			pendingCompletionsInternals.parkReconcileFollowUpMs,
	};

	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('parkrec-'));
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		pendingCompletionsInternals.parkReconcileDelayMs = 120;
		pendingCompletionsInternals.parkReconcileFollowUpMs = 240;
	});

	afterEach(() => {
		pendingCompletionsInternals.parkReconcileDelayMs =
			realDelays.parkReconcileDelayMs;
		pendingCompletionsInternals.parkReconcileFollowUpMs =
			realDelays.parkReconcileFollowUpMs;
		clearParkedCompletionReconcileStateForTests();
		resetSwarmState();
		cleanup();
	});

	test('a scheduled reconcile fires after the park delay (no 41-minute dead wait)', async () => {
		pendingCompletionsInternals.parkReconcileFollowUpMs = 60_000;
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		expect(await park(directory, CHILD)).toBe(true);
		expect(runs).toBe(0);
		scheduleParkedCompletionReconcile(directory);
		await sleep(400);
		expect(runs).toBe(1);
	});

	test('the pump capture schedules after parking a completion', async () => {
		pendingCompletionsInternals.parkReconcileFollowUpMs = 60_000;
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
		await sleep(400);
		expect(runs).toBe(1);
	});

	test('the completion observer capture schedules after parking', async () => {
		pendingCompletionsInternals.parkReconcileFollowUpMs = 60_000;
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
		await sleep(400);
		expect(runs).toBe(1);
	});

	test('coalescing: repeated scheduling keeps one run for a burst', async () => {
		pendingCompletionsInternals.parkReconcileFollowUpMs = 60_000;
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		expect(await park(directory, CHILD)).toBe(true);
		expect(await park(directory, CHILD)).toBe(false);
		expect(await park(directory, 'ses_parkrec_child2')).toBe(true);
		scheduleParkedCompletionReconcile(directory);
		scheduleParkedCompletionReconcile(directory);
		await sleep(400);
		expect(runs).toBe(1);
	});

	test('a no-row survivor arms exactly one bounded follow-up, then stops', async () => {
		let runs = 0;
		setParkedCompletionReconcileRunner(directory, async () => {
			runs++;
		});
		await park(directory, CHILD);
		scheduleParkedCompletionReconcile(directory);
		// First run at ~120ms, bounded follow-up at ~120+240ms.
		await sleep(500);
		expect(runs).toBe(2);
		await sleep(350);
		expect(runs).toBe(2);
		expect(await listPendingCompletions(directory)).toHaveLength(1);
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
		await sleep(500);
		expect(runs).toBe(1);
		await sleep(350);
		expect(runs).toBe(1);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	test('no registered runner: scheduling is a no-op and nothing throws', async () => {
		await expect(park(directory, CHILD)).resolves.toBe(true);
		scheduleParkedCompletionReconcile(directory);
		await sleep(400);
		expect(await listPendingCompletions(directory)).toHaveLength(1);
	});
});
