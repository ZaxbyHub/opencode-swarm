/**
 * Async-dispatch confirmation skip in collectDelegateAcksAfter
 * (2026-12-05 consumer field incident, 3.22-TE).
 *
 * Field incident, transcript-proven: on async-subagent hosts the subagent/
 * Task tool call COMPLETES at dispatch time — its output is the host's
 * background-dispatch confirmation ("The subagent is working in the
 * background (sessionID: …). You will receive a <subagent> message …"), not
 * the delegate's final transcript. The collector treated that confirmation
 * as a transcript with no ack markers and emitted a premature audit-only
 * `unacknowledged` (reason no_ack_marker) for every shown non-critical —
 * field evidence: marker at 12:02:24.935Z, two seconds BEFORE the delegation
 * record even existed (12:02:27.063Z), while the delegate was still working;
 * 27 minutes later an identical dispatch's delegate filed a proper n_a
 * receipt, contradicting the marker.
 *
 * These tests pin:
 *  - the dispatch confirmation output produces NO unacknowledged emission;
 *  - a real final transcript without ack markers still emits (unchanged
 *    contract for synchronous Task results);
 *  - a real final transcript WITH an ack marker still reconciles (unchanged);
 *  - the skip is ANCHORED to the host shape (exact prefix, length bound, no ack
 *    marker): a delegate-authored final transcript that quotes the host phrases
 *    anywhere else - or is long, or carries ack markers - still reconciles
 *    (PR #4062 review D06: the skip must not be a bypass of critical-violation
 *    enforcement);
 *  - the host's structured-result shape (no `<subagent>` promise) is skipped
 *    too (D07), and every skip emits a diagnostic (D09).
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import {
	collectDelegateAcksAfter,
	type DelegateAckInput,
	type DelegateAckOutput,
	isBackgroundDispatchConfirmation,
} from '../../../src/hooks/delegate-ack-collector.js';
import {
	appendKnowledgeEvent,
	readKnowledgeEvents,
} from '../../../src/hooks/knowledge-events.js';
import { buildDelegateDirectiveBlock } from '../../../src/hooks/knowledge-injector.js';
import type { RankedEntry } from '../../../src/hooks/knowledge-reader.js';
import type { KnowledgeConfig } from '../../../src/hooks/knowledge-types.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const ID_NON_CRITICAL = '9dc8c21f-a9c3-49e0-981c-46fc45647c56';
const FIXED_TRACE_ID = '325864be-ee5c-47ae-924b-194baa18750e';
const SESSION = 'sess-architect-dispatch';

function knowledgeConfig(): KnowledgeConfig {
	return {
		enabled: true,
		swarm_max_entries: 100,
		hive_max_entries: 200,
		auto_promote_days: 90,
		max_inject_count: 5,
		dedup_threshold: 0.6,
		scope_filter: ['global'],
		hive_enabled: true,
		rejected_max_entries: 20,
		validation_enabled: true,
		evergreen_confidence: 0.9,
		evergreen_utility: 0.8,
		low_utility_threshold: 0.3,
		min_retrievals_for_utility: 3,
		schema_version: 1,
		same_project_weight: 1,
		cross_project_weight: 0.5,
		min_encounter_score: 0.1,
		initial_encounter_score: 1,
		encounter_increment: 0.1,
		max_encounter_score: 10,
		default_max_phases: 10,
		receipt_close_grace_days: 7,
		todo_max_phases: 3,
		sweep_enabled: true,
	};
}

function rankedEntry(
	id: string,
	priority: RankedEntry['directive_priority'],
): RankedEntry {
	return {
		id,
		tier: 'swarm',
		lesson: `lesson for ${id}`,
		category: 'process',
		tags: [],
		scope: 'global',
		confidence: 0.8,
		status: 'established',
		confirmed_by: [],
		retrieval_outcomes: {
			applied_count: 0,
			succeeded_after_count: 0,
			failed_after_count: 0,
		},
		schema_version: 2,
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-01T00:00:00.000Z',
		directive_priority: priority,
		relevanceScore: { category: 0, confidence: 0, keywords: 0 },
		finalScore: 0.5,
	} as RankedEntry;
}

/** The host's async-dispatch confirmation, verbatim shape from the field. */
const DISPATCH_CONFIRMATION =
	'The subagent is working in the background (sessionID: ses_child_0001). ' +
	'You will receive a <subagent> message when it goes idle, and again after each later round of work.\n' +
	"DO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.\n" +
	'Work on non-overlapping tasks or wait.';

const cleanups: string[] = [];

const fixture = (): string => {
	const dir = canonicalMkdtemp('ack-dispatch-skip-');
	cleanups.push(dir);
	return dir;
};

afterEach(() => {
	for (const dir of cleanups.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

const seed = async (directory: string): Promise<string> => {
	await appendKnowledgeEvent(directory, {
		type: 'retrieved',
		trace_id: FIXED_TRACE_ID,
		session_id: SESSION,
		task_id: '3.22',
		agent: 'astra_test_engineer',
		query: 'TASK: Verifikation Task 3.22',
		retrieval_mode: 'delegate_inject',
		result_ids: [ID_NON_CRITICAL],
		ranks: { [ID_NON_CRITICAL]: 1 },
		scores: { [ID_NON_CRITICAL]: 1 },
		timestamp: '2026-01-01T00:00:00.000Z',
	});
	const block = buildDelegateDirectiveBlock(
		[rankedEntry(ID_NON_CRITICAL, 'medium')],
		knowledgeConfig(),
		FIXED_TRACE_ID,
	);
	if (!block) throw new Error('block render failed');
	return `${block}\n\nTASK: Verifikation Task 3.22`;
};

const unacknowledgedCount = async (directory: string): Promise<number> => {
	const events = await readKnowledgeEvents(directory);
	return events.filter(
		(event: { type?: string; knowledge_id?: string }) =>
			event.type === 'unacknowledged' && event.knowledge_id === ID_NON_CRITICAL,
	).length;
};

describe('collectDelegateAcksAfter async-dispatch confirmation skip — field incident 2026-12-05', () => {
	it('regression: host background-dispatch confirmation emits NO premature unacknowledged marker', async () => {
		const dir = fixture();
		const prompt = await seed(dir);

		const input: DelegateAckInput = {
			tool: 'Task',
			args: { prompt, background: true },
			sessionID: SESSION,
		};
		const output: DelegateAckOutput = { output: DISPATCH_CONFIRMATION };

		await collectDelegateAcksAfter(dir, input, output);

		// Previous behavior: the confirmation text counted as a transcript with
		// no ack markers → a premature `unacknowledged` for the shown
		// non-critical, before the delegate could possibly ack.
		expect(await unacknowledgedCount(dir)).toBe(0);
	});

	it('a real final transcript without ack markers still emits unacknowledged (unchanged)', async () => {
		const dir = fixture();
		const prompt = await seed(dir);

		const input: DelegateAckInput = {
			tool: 'Task',
			args: { prompt },
			sessionID: SESSION,
		};
		const output: DelegateAckOutput = {
			output: 'DONE: verification complete, all checks green.',
		};

		await collectDelegateAcksAfter(dir, input, output);

		expect(await unacknowledgedCount(dir)).toBe(1);
	});

	it('a final transcript that merely mentions background work is NOT skipped', async () => {
		const dir = fixture();
		const prompt = await seed(dir);

		const input: DelegateAckInput = {
			tool: 'Task',
			args: { prompt },
			sessionID: SESSION,
		};
		// Mentions background work but lacks the <subagent> follow-up promise —
		// the conservative two-marker contract must not skip a real transcript.
		const output: DelegateAckOutput = {
			output: 'The build was working in the background. DONE, no acks.',
		};

		await collectDelegateAcksAfter(dir, input, output);

		expect(await unacknowledgedCount(dir)).toBe(1);
	});
	it('a real final transcript WITH an ack marker still reconciles (receipt filed, no unacknowledged)', async () => {
		const dir = fixture();
		const prompt = await seed(dir);

		await collectDelegateAcksAfter(
			dir,
			{ tool: 'Task', args: { prompt }, sessionID: SESSION },
			{
				output: `DONE: verification complete.
KNOWLEDGE_N_A:${FIXED_TRACE_ID}:${ID_NON_CRITICAL} reason=read-only verification
`,
			},
		);

		const events = await readKnowledgeEvents(dir);
		expect(
			events.filter(
				(e: { type?: string; knowledge_id?: string }) =>
					e.type === 'n_a' && e.knowledge_id === ID_NON_CRITICAL,
			),
		).toHaveLength(1);
		expect(await unacknowledgedCount(dir)).toBe(0);
	});

	it('a real final transcript quoting BOTH host phrases still reconciles (no delegate-controlled bypass)', async () => {
		const dir = fixture();
		const prompt = await seed(dir);

		await collectDelegateAcksAfter(
			dir,
			{ tool: 'Task', args: { prompt }, sessionID: SESSION },
			{
				output:
					'DONE: reviewed the dispatch notice. It said "The subagent is working in the background" ' +
					'and promised a <subagent> message; no knowledge acks to file.',
			},
		);

		expect(await unacknowledgedCount(dir)).toBe(1);
	});

	it('the host shape without the <subagent> promise (v2 structured result) is skipped (D07)', async () => {
		const dir = fixture();
		const prompt = await seed(dir);

		await collectDelegateAcksAfter(
			dir,
			{ tool: 'Task', args: { prompt, background: true }, sessionID: SESSION },
			{
				output:
					'The subagent is working in the background (sessionID: ses_child).',
			},
		);

		expect(await unacknowledgedCount(dir)).toBe(0);
	});

	it('emits a diagnostic when the skip fires (D09)', async () => {
		const dir = fixture();
		const prompt = await seed(dir);
		const prevDebug = process.env.OPENCODE_SWARM_DEBUG;
		process.env.OPENCODE_SWARM_DEBUG = '1';
		const spy = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			await collectDelegateAcksAfter(
				dir,
				{
					tool: 'Task',
					args: { prompt, background: true },
					sessionID: SESSION,
				},
				{ output: DISPATCH_CONFIRMATION },
			);
			expect(
				spy.mock.calls.some((call) =>
					String(call[0]).includes('skipped ack reconciliation'),
				),
			).toBe(true);
		} finally {
			spy.mockRestore();
			if (prevDebug === undefined) delete process.env.OPENCODE_SWARM_DEBUG;
			else process.env.OPENCODE_SWARM_DEBUG = prevDebug;
		}
	});
});

describe('skip is bound to host-controlled structure (D06 forged-message case)', () => {
	it('a SYNC dispatch whose final message imitates the host text is NOT skipped', async () => {
		const dir = fixture();
		const prompt = await seed(dir);

		// No background flag in the args and no host running/background state in
		// the result: this text came from the delegate, so it must reconcile.
		await collectDelegateAcksAfter(
			dir,
			{ tool: 'Task', args: { prompt }, sessionID: SESSION },
			{ output: 'The subagent is working in the background.' },
		);

		expect(await unacknowledgedCount(dir)).toBe(1);
	});

	it('host result metadata marking the call running/background is a valid signal', async () => {
		const dir = fixture();
		const prompt = await seed(dir);

		await collectDelegateAcksAfter(
			dir,
			{ tool: 'Task', args: { prompt }, sessionID: SESSION },
			{
				output: 'The subagent is working in the background.',
				metadata: { sessionID: 'ses_child', status: 'running' },
			},
		);

		expect(await unacknowledgedCount(dir)).toBe(0);
	});

	it('an ack marker written with a space before the colon still defeats the skip', async () => {
		const dir = fixture();
		const prompt = await seed(dir);

		await collectDelegateAcksAfter(
			dir,
			{ tool: 'Task', args: { prompt, background: true }, sessionID: SESSION },
			{
				output: `The subagent is working in the background. KNOWLEDGE_N_A :${FIXED_TRACE_ID}:${ID_NON_CRITICAL} reason=x`,
			},
		);

		const events = await readKnowledgeEvents(dir);
		expect(
			events.some(
				(e: { type?: string; knowledge_id?: string }) =>
					e.type === 'n_a' && e.knowledge_id === ID_NON_CRITICAL,
			),
		).toBe(true);
	});
});

describe('isBackgroundDispatchConfirmation anchoring', () => {
	const PREFIX = 'The subagent is working in the background';

	it('matches the exact host prefix, trimmed, with or without the <subagent> promise', () => {
		expect(isBackgroundDispatchConfirmation(DISPATCH_CONFIRMATION)).toBe(true);
		expect(
			isBackgroundDispatchConfirmation(`  ${PREFIX}.
`),
		).toBe(true);
	});

	it('does NOT match when the prefix is not at the start (kills the dropped-prefix mutant)', () => {
		expect(
			isBackgroundDispatchConfirmation(
				'DONE. later: you will receive a <subagent> message',
			),
		).toBe(false);
		expect(isBackgroundDispatchConfirmation(`DONE. ${PREFIX}.`)).toBe(false);
	});

	it('does NOT match past the length bound or when an ack marker is present', () => {
		expect(
			isBackgroundDispatchConfirmation(`${PREFIX}. ${'x'.repeat(700)}`),
		).toBe(false);
		expect(
			isBackgroundDispatchConfirmation(`${PREFIX}. KNOWLEDGE_APPLIED:t:e`),
		).toBe(false);
	});
});
