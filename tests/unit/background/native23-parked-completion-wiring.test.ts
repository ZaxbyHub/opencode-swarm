/**
 * Production wiring of the #4094 parked-completion backstop (PR #4114 review):
 *  - F-03: maintainBackgroundDelegations runs the parked-completion reconcile
 *    (Phase D) BEFORE the stale sweep (Phase A), so a real parked completion
 *    for a row that aged past the stale timeout is APPLIED — not retired as
 *    `applied-elsewhere` behind a synthetic stale terminal; a maintenance
 *    point that sweeps WITHOUT the reconcile (admission, observer) spares a
 *    row with a live parked completion, and an exhausted / expired /
 *    mismatched / corrupt entry does not exempt (the swept row then retires
 *    it as `superseded` or reaps it, never as `applied-elsewhere`); an
 *    operator-forced sweep and a non-pending/running row get no exemption;
 *  - retirement is decided on the TERMINAL, not the row status: a post-claim
 *    stale flip keeps the real terminal (`applied-elsewhere`), and a replay
 *    that loses the race to a sweep is never audited as `applied`;
 *  - F-07b: the REAL detached v2 event pump, wired with the SAME capture sink
 *    the v2 setup installs (createPumpCompletionCapture), parks a completion
 *    for a child that is NOT verified (drop point B) while the live mapped
 *    path drops it.
 * Both tests drive the production applier (createParkedCompletionApplier),
 * the closure src/index.ts wires into both maintenance points.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import { createParkedCompletionApplier } from '../../../src/background/parked-completion-applier';
import {
	createPumpCompletionCapture,
	listPendingCompletions,
	pendingCompletionsInternals,
	recordPendingCompletion,
} from '../../../src/background/pending-completions';
import {
	appendDelegationTransition,
	DEFAULT_STALE_DELEGATION_TIMEOUT_MS,
	findDelegationForCompletion,
	maintainBackgroundDelegations,
	recordPendingDelegation,
	sweepStaleDelegations,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { startDeferredEventPump } from '../../../src/host/v2/events';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock';

const PARENT = 'ses_wiring_parent00001';
const CHILD = 'ses_wiring_child000001';
/** Fixed instant the delegation row is recorded at (frozen clock). */
const T0 = 1_700_000_000_000;
/** Default stale-sweep horizon is 30 min; 40 min puts the row past it. */
const PAST_STALE = T0 + 40 * 60_000;

describe('parked-completion production wiring (#4094, PR #4114 review)', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		({ dir: directory, cleanup } = createSafeTestDir('native23-wiring-'));
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	});

	afterEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		cleanup();
	});

	/** Seed a pending reviewer row stamped at T0 (frozen clock, restored). */
	async function seedRowAtT0(taskId: string): Promise<void> {
		const restore = freezeClock({ fixedNow: T0, tickMs: 1 });
		try {
			const parent = ensureAgentSession(PARENT, 'architect', directory);
			parent.taskWorkflowStates.set(taskId, 'coder_delegated');
			await recordPendingDelegation(directory, {
				correlationId: CHILD,
				jobId: `job-${CHILD}`,
				subagentSessionId: CHILD,
				parentSessionId: PARENT,
				callID: `call-${CHILD}`,
				normalizedAgent: 'reviewer',
				swarmPrefixedAgent: 'reviewer',
				planTaskId: taskId,
				evidenceTaskId: taskId,
				workspace: captureWorkspaceSnapshot(directory),
			});
		} finally {
			restore();
		}
	}

	test('F-03: a parked completion for a row past the stale timeout is applied before the sweep', async () => {
		await seedRowAtT0('2.5');
		expect(
			await recordPendingCompletion(directory, {
				childSessionId: CHILD,
				parentSessionId: PARENT,
				state: 'completed',
				text: `<task id="${CHILD}" state="completed">\n<task_result>APPROVED</task_result>\n</task>`,
				source: 'pump',
				now: T0,
			}),
		).toBe(true);
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		const realApply = createParkedCompletionApplier({ observer, directory });
		let applyCalls = 0;
		const result = await maintainBackgroundDelegations(directory, {
			reason: 'test',
			lockTimeoutMs: 2_000,
			now: PAST_STALE,
			onPendingCompletion: (entry) => {
				applyCalls++;
				return realApply(entry);
			},
		});
		expect(applyCalls).toBe(1);
		expect(result.pendingCompletions?.applied).toBe(1);
		expect(result.pendingCompletions?.appliedElsewhere).toBe(0);
		expect(result.pendingCompletions?.superseded).toBe(0);
		// The real result landed; the sweep had nothing left to burn.
		expect(result.sweptStale).toBe(0);
		const lookup = await findDelegationForCompletion(directory, CHILD);
		expect(lookup?.record.status).not.toBe('stale');
		expect(lookup?.record.terminalResult?.status).toBe('completed');
		expect(lookup?.record.terminalResult?.result.text).toContain('APPROVED');
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	/** Park the APPROVED completion for CHILD at T0 (optionally another parent). */
	async function parkAtT0(parentSessionId = PARENT): Promise<void> {
		expect(
			await recordPendingCompletion(directory, {
				childSessionId: CHILD,
				parentSessionId,
				state: 'completed',
				text: `<task id="${CHILD}" state="completed">\n<task_result>APPROVED</task_result>\n</task>`,
				source: 'pump',
				now: T0,
			}),
		).toBe(true);
	}

	/** A maintenance point that sweeps WITHOUT the reconcile (admission / observer). */
	function sweepOnlyPass(now: number) {
		return maintainBackgroundDelegations(directory, {
			reason: 'test-sweep-only',
			lockTimeoutMs: 2_000,
			now,
		});
	}

	function countingApplier() {
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		const realApply = createParkedCompletionApplier({ observer, directory });
		const counter = { calls: 0 };
		const apply = (entry: Parameters<typeof realApply>[0]) => {
			counter.calls++;
			return realApply(entry);
		};
		return { counter, apply };
	}

	test('F-03: a sweep-only maintenance pass spares a row with a live parked completion; the next reconcile applies it', async () => {
		await seedRowAtT0('2.6');
		await parkAtT0();
		const sweepOnly = await sweepOnlyPass(PAST_STALE);
		expect(sweepOnly.sweptStale).toBe(0);
		expect(sweepOnly.pendingCompletions).toBeUndefined();
		const afterSweep = await findDelegationForCompletion(directory, CHILD);
		expect(afterSweep?.record.status).toBe('pending');
		expect(afterSweep?.record.terminalResult).toBeUndefined();

		const { counter, apply } = countingApplier();
		const result = await maintainBackgroundDelegations(directory, {
			reason: 'test',
			lockTimeoutMs: 2_000,
			now: PAST_STALE + 60_000,
			onPendingCompletion: apply,
		});
		expect(counter.calls).toBe(1);
		expect(result.pendingCompletions?.applied).toBe(1);
		expect(result.pendingCompletions?.appliedElsewhere).toBe(0);
		const lookup = await findDelegationForCompletion(directory, CHILD);
		expect(lookup?.record.terminalResult?.status).toBe('completed');
		expect(lookup?.record.terminalResult?.result.text).toContain('APPROVED');
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	const entryFile = () =>
		path.join(directory, '.swarm', 'pending-completions', `${CHILD}.json`);
	const EXEMPTION_MS = pendingCompletionsInternals.sweepExemptionMaxAgeMs;

	test.each([
		{
			name: 'exhausted',
			sweepAt: PAST_STALE,
			prepare: async () => {
				await parkAtT0();
				const entry = JSON.parse(fs.readFileSync(entryFile(), 'utf-8'));
				entry.attempts = pendingCompletionsInternals.maxAttempts;
				fs.writeFileSync(entryFile(), `${JSON.stringify(entry)}\n`);
			},
			retired: 'superseded' as const,
		},
		{
			name: 'parked beyond the exemption horizon',
			sweepAt: T0 + EXEMPTION_MS + 60_000,
			prepare: () => parkAtT0(),
			retired: 'superseded' as const,
		},
		{
			name: 'parked for another parent',
			sweepAt: PAST_STALE,
			prepare: () => parkAtT0('ses_wiring_other_parent1'),
			retired: 'superseded' as const,
		},
		{
			name: 'corrupt',
			sweepAt: PAST_STALE,
			prepare: async () => {
				fs.mkdirSync(path.dirname(entryFile()), { recursive: true });
				fs.writeFileSync(entryFile(), '{not json');
			},
			retired: 'discarded' as const,
		},
	])('F-03 bound: an entry that is $name does not exempt the row; the swept row retires it without applying', async ({
		sweepAt,
		prepare,
		retired,
	}) => {
		await seedRowAtT0('2.7');
		await prepare();
		const sweepOnly = await sweepOnlyPass(sweepAt);
		expect(sweepOnly.sweptStale).toBe(1);
		const swept = await findDelegationForCompletion(directory, CHILD);
		expect(swept?.record.status).toBe('stale');

		const { counter, apply } = countingApplier();
		const result = await maintainBackgroundDelegations(directory, {
			reason: 'test',
			lockTimeoutMs: 2_000,
			now: sweepAt + 60_000,
			onPendingCompletion: apply,
		});
		expect(counter.calls).toBe(0);
		expect(result.pendingCompletions?.applied).toBe(0);
		// A synthetic stale terminal is never mistaken for a real application.
		expect(result.pendingCompletions?.appliedElsewhere).toBe(0);
		expect(result.pendingCompletions?.[retired]).toBe(1);
		expect(fs.existsSync(entryFile())).toBe(false);
	});

	/** The abort-pr-workflow force-path limits (pr-workflow-gate.ts finalize sweep). */
	const OPERATOR_LIMITS = {
		failureClass: 'operator_cancelled' as const,
		reasonPrefix: 'lane finalized by operator force abort: test',
	};

	/** sweepStaleDelegations reads the wall clock: run it on a frozen clock. */
	async function sweepAt(
		now: number,
		limits: Partial<typeof OPERATOR_LIMITS> = {},
	): Promise<number> {
		const restore = freezeClock({ fixedNow: now, tickMs: 1 });
		try {
			return await sweepStaleDelegations(
				directory,
				DEFAULT_STALE_DELEGATION_TIMEOUT_MS,
				{ includeCorrelationIds: new Set([CHILD]), ...limits },
			);
		} finally {
			restore();
		}
	}

	test.each([
		{ name: 'failureClass + reasonPrefix', limits: OPERATOR_LIMITS },
		{
			name: 'failureClass only',
			limits: { failureClass: OPERATOR_LIMITS.failureClass },
		},
		{
			name: 'reasonPrefix only',
			limits: { reasonPrefix: OPERATOR_LIMITS.reasonPrefix },
		},
	])('F-03 bound: an operator-forced sweep ($name) is not blocked by a live parked completion', async ({
		limits,
	}) => {
		await seedRowAtT0('2.8');
		await parkAtT0();
		// Control: the automatic sweep honours the live entry.
		expect(await sweepAt(PAST_STALE)).toBe(0);
		expect(await sweepAt(PAST_STALE + 1_000, limits)).toBe(1);
		const lookup = await findDelegationForCompletion(directory, CHILD);
		expect(lookup?.record.status).toBe('stale');
		expect(lookup?.record.terminalResult?.status).toBe('stale');
		// The entry was (and still is) live: the bypass, not its absence, let the sweep through.
		expect(await listPendingCompletions(directory)).toHaveLength(1);
	});

	test('F-03 bound: only a pending/running row is exempt; an ingestion_error row with a live parked completion is still swept', async () => {
		await seedRowAtT0('2.9');
		const restore = freezeClock({ fixedNow: T0 + 1_000, tickMs: 1 });
		try {
			await appendDelegationTransition(directory, CHILD, {
				status: 'ingestion_error',
			});
		} finally {
			restore();
		}
		await parkAtT0();
		const sweepOnly = await sweepOnlyPass(PAST_STALE);
		expect(sweepOnly.sweptStale).toBe(1);
		const lookup = await findDelegationForCompletion(directory, CHILD);
		expect(lookup?.record.status).toBe('stale');
		expect(await listPendingCompletions(directory)).toHaveLength(1);
	});

	test('a post-claim stale flip keeps the real terminal: a leftover parked copy retires as applied-elsewhere', async () => {
		await seedRowAtT0('2.10');
		await parkAtT0();
		const [entry] = await listPendingCompletions(directory);
		const live = countingApplier();
		// Live application: the fresh claim also GCs the parked copy.
		expect(await live.apply(entry as NonNullable<typeof entry>)).toBe(true);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
		// completion-observer's Stage-B / coder staleness flip: status only.
		await appendDelegationTransition(directory, CHILD, { status: 'stale' });
		const flipped = await findDelegationForCompletion(directory, CHILD);
		expect(flipped?.record.status).toBe('stale');
		expect(flipped?.record.terminalResult?.status).toBe('completed');
		// A copy that outlived its removal (e.g. the remove lock was unavailable).
		await parkAtT0();
		const { counter, apply } = countingApplier();
		const result = await maintainBackgroundDelegations(directory, {
			reason: 'test',
			lockTimeoutMs: 2_000,
			now: PAST_STALE,
			onPendingCompletion: apply,
		});
		expect(counter.calls).toBe(0);
		expect(result.pendingCompletions?.appliedElsewhere).toBe(1);
		expect(result.pendingCompletions?.superseded).toBe(0);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	test('a row burned by a concurrent sweep during the replay is never audited as applied', async () => {
		await seedRowAtT0('2.11');
		await parkAtT0();
		const { counter, apply } = countingApplier();
		const burnThenApply: typeof apply = async (entry) => {
			// The sweep wins the race: the row is stale-terminal before the replay lands.
			expect(await sweepAt(PAST_STALE, OPERATOR_LIMITS)).toBe(1);
			return apply(entry);
		};
		const first = await maintainBackgroundDelegations(directory, {
			reason: 'test',
			lockTimeoutMs: 2_000,
			now: PAST_STALE,
			onPendingCompletion: burnThenApply,
		});
		expect(counter.calls).toBe(1);
		expect(first.pendingCompletions?.applied).toBe(0);
		expect(first.pendingCompletions?.retained).toBe(1);
		const burned = await findDelegationForCompletion(directory, CHILD);
		expect(burned?.record.terminalResult?.status).toBe('stale');

		const second = await maintainBackgroundDelegations(directory, {
			reason: 'test',
			lockTimeoutMs: 2_000,
			now: PAST_STALE + 60_000,
			onPendingCompletion: apply,
		});
		expect(counter.calls).toBe(1);
		expect(second.pendingCompletions?.superseded).toBe(1);
		expect(second.pendingCompletions?.applied).toBe(0);
		expect(await listPendingCompletions(directory)).toHaveLength(0);
	});

	test('F-07b: the real pump parks an unverified child completion through the setup capture sink', async () => {
		const envelope = {
			type: 'session.inbox.enqueued',
			data: {
				sessionID: PARENT,
				item: {
					type: 'synthetic',
					payload: {
						metadata: { source: 'subagent', childID: CHILD, state: 'error' },
						text: `<subagent sessionID="${CHILD}" state="error">Model unavailable: opencode/nemotron-3-ultra-free</subagent>`,
					},
				},
			},
		};
		const delivered: Array<{ event?: { type?: string } }> = [];
		const hooks = {
			event: async (input: { event?: { type?: string } }): Promise<void> => {
				delivered.push(input);
			},
		};
		let drained = false;
		async function* gen(): AsyncGenerator<Record<string, unknown>> {
			yield envelope;
			drained = true;
		}
		const stop = startDeferredEventPump(
			{ event: { subscribe: async () => gen() } } as never,
			hooks as unknown as Parameters<typeof startDeferredEventPump>[1],
			{ onNativeSubagentCompletion: createPumpCompletionCapture(directory) },
		);
		try {
			const deadline = performance.now() + 5_000;
			while (performance.now() < deadline && !drained) {
				await Bun.sleep(25);
			}
			// The capture is awaited inline before the generator resumes, so a
			// drained pump has already parked; settle the tail regardless.
			await Bun.sleep(50);
		} finally {
			stop();
		}
		expect(drained).toBe(true);
		const parked = await listPendingCompletions(directory);
		expect(parked).toHaveLength(1);
		expect(parked[0]?.childSessionId).toBe(CHILD);
		expect(parked[0]?.parentSessionId).toBe(PARENT);
		expect(parked[0]?.state).toBe('error');
		expect(parked[0]?.source).toBe('pump');
		expect(parked[0]?.text).toContain(`<task id="${CHILD}" state="error">`);
		expect(parked[0]?.text).toContain('Model unavailable');
		// The live mapped path refused the unverified child: nothing delivered.
		expect(
			delivered.filter((e) => e.event?.type === 'message.part.updated'),
		).toHaveLength(0);
	});
});
