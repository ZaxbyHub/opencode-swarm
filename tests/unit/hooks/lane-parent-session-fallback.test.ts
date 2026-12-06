/**
 * Parent-session fallback in collectLaneDelegateAcks (2026-12-05 consumer
 * field incident, 3.22-TE).
 *
 * Field incident, ledger-proven: subagent-tool dispatches stamp
 * delegate_directive memberships with the PARENT session (the dispatch-side
 * injector runs in the parent's transform context — field record: 5
 * memberships, session = architect, agent = delegate role), while lane
 * dispatches stamp the child. The completion-side reconciliation
 * (delegation-lifecycle → collectLaneDelegateAcks) queried ONLY the child
 * session: for subagent-tool delegations that query returned zero rows and
 * the delegate's textual ACK markers were silently dropped — no receipts,
 * and the premature dispatch-time marker (see the sibling
 * delegate-ack-background-dispatch-skip test) stood uncorrected.
 *
 * These tests pin the fallback:
 *  - child query empty + parent carries delegate_directive memberships → the
 *    parent rows reconcile, with receipts filed under the MEMBERSHIP session
 *    (the parent), never the child;
 *  - child-stamped memberships keep reconciling under the child session
 *    (lane contract unchanged);
 *  - no parentSessionId → zero-row no-op preserved (backwards compat);
 *  - the fallback is scoped to the dispatch's OWN trace_id: sibling traces
 *    under the same parent (incl. a critical entry) are never reconciled
 *    against this delegate's transcript (PR #4062 review D01), and without a
 *    trace id the fallback fails closed.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import { collectLaneDelegateAcks } from '../../../src/hooks/delegate-ack-collector.js';
import {
	type KnowledgeEvent,
	readKnowledgeEvents,
} from '../../../src/hooks/knowledge-events.js';
import {
	commitDisplayedMembership,
	queryLiveMemberships,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const CHILD_SESSION_ID = 'ses_child_subagent_tool';
const PARENT_SESSION_ID = 'ses_dd4d1b5f8ffe';
const TRACE_ID = '325864be-ee5c-47ae-924b-194baa18750e';

const ID_NA = '9dc8c21f-a9c3-49e0-981c-46fc45647c56';
const ID_CRITICAL = '33333333-3333-4333-8333-333333333333';

/** The delegate's final-message ack markers (ACK CONTRACT format). */
const ACK_TRANSCRIPT =
	'DONE: verification complete.\n' +
	`KNOWLEDGE_N_A:${TRACE_ID}:${ID_NA} reason=read-only verification; nothing to background\n`;

const cleanups: string[] = [];

const fixture = (): string => {
	const dir = canonicalMkdtemp('lane-parent-fallback-');
	cleanups.push(dir);
	return dir;
};

afterEach(() => {
	for (const dir of cleanups.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

/** Seed the subagent-tool field form: memberships stamped with the PARENT. */
const seedParentStamped = async (directory: string): Promise<void> => {
	const committed = await commitDisplayedMembership(directory, {
		trace_id: TRACE_ID,
		session_id: PARENT_SESSION_ID,
		task_id: '3.22',
		agent: 'astra_test_engineer',
		exposure_kind: 'delegate_directive',
		entries: [
			{ entry_id: ID_NA, critical: false, rank: 1, score: 1 },
			{ entry_id: ID_CRITICAL, critical: true, rank: 2, score: 1 },
		],
	});
	expect(committed.ok).toBe(true);
};

const receiptsOf = (events: KnowledgeEvent[]) =>
	events
		.filter((e) =>
			['applied', 'ignored', 'violated', 'n_a', 'unacknowledged'].includes(
				e.type,
			),
		)
		.map((e) => ({
			id: (e as { knowledge_id?: string }).knowledge_id,
			type: e.type,
			session: (e as { session_id?: string }).session_id,
		}));

describe('collectLaneDelegateAcks parent-session fallback — field incident 2026-12-05', () => {
	it('regression: parent-stamped memberships reconcile via the fallback, filed under the membership session', async () => {
		const dir = fixture();
		await seedParentStamped(dir);

		const result = await collectLaneDelegateAcks({
			directory: dir,
			sessionId: CHILD_SESSION_ID,
			parentSessionId: PARENT_SESSION_ID,
			traceId: TRACE_ID,
			agent: 'astra_test_engineer',
			transcript: ACK_TRANSCRIPT,
		});

		// Previous behavior: the child-session query returned zero rows and the
		// delegate's ack markers were silently dropped — no receipts at all.
		expect(result.emitted).toContainEqual({
			id: ID_NA,
			type: 'n_a',
		});
		const events = await readKnowledgeEvents(dir);
		const receipts = receiptsOf(events);
		expect(receipts).toContainEqual({
			id: ID_NA,
			type: 'n_a',
			session: PARENT_SESSION_ID,
		});
		// Never filed under the child: the validator accepts only the
		// membership's session.
		expect(receipts.some((r) => r.session === CHILD_SESSION_ID)).toBe(false);
	});

	it('child-stamped memberships keep reconciling under the child session (lane contract unchanged)', async () => {
		const dir = fixture();
		const committed = await commitDisplayedMembership(dir, {
			trace_id: TRACE_ID,
			session_id: CHILD_SESSION_ID,
			task_id: '3.22',
			agent: 'astra_test_engineer',
			exposure_kind: 'delegate_directive',
			entries: [{ entry_id: ID_NA, critical: false, rank: 1, score: 1 }],
		});
		expect(committed.ok).toBe(true);

		const result = await collectLaneDelegateAcks({
			directory: dir,
			sessionId: CHILD_SESSION_ID,
			parentSessionId: PARENT_SESSION_ID,
			traceId: TRACE_ID,
			agent: 'astra_test_engineer',
			transcript: ACK_TRANSCRIPT,
		});

		expect(result.emitted).toContainEqual({ id: ID_NA, type: 'n_a' });
		const events = await readKnowledgeEvents(dir);
		expect(receiptsOf(events)).toContainEqual({
			id: ID_NA,
			type: 'n_a',
			session: CHILD_SESSION_ID,
		});
	});

	it('no parentSessionId keeps the zero-row no-op (backwards compat)', async () => {
		const dir = fixture();
		await seedParentStamped(dir);

		const result = await collectLaneDelegateAcks({
			directory: dir,
			sessionId: CHILD_SESSION_ID,
			agent: 'astra_test_engineer',
			transcript: ACK_TRANSCRIPT,
		});

		// Pre-fallback callers (no parentSessionId) see the same empty result
		// they always did for parent-stamped rows.
		expect(result.emitted).toEqual([]);
		expect(result.unacknowledgedNonCritical).toEqual([]);
	});
	it('multi-trace: reconciles ONLY the dispatch trace; a sibling trace critical stays untouched', async () => {
		const dir = fixture();
		const TRACE_2 = 'trace-sibling-0002';
		for (const [trace, task, entry, critical] of [
			[TRACE_ID, '1.1', ID_NA, false],
			[TRACE_2, '2.2', ID_CRITICAL, true],
		] as const) {
			const committed = await commitDisplayedMembership(dir, {
				trace_id: trace,
				session_id: PARENT_SESSION_ID,
				task_id: task,
				agent: 'astra_test_engineer',
				exposure_kind: 'delegate_directive',
				entries: [{ entry_id: entry, critical, rank: 1, score: 1 }],
			});
			expect(committed.ok).toBe(true);
		}

		const result = await collectLaneDelegateAcks({
			directory: dir,
			sessionId: CHILD_SESSION_ID,
			parentSessionId: PARENT_SESSION_ID,
			traceId: TRACE_ID,
			agent: 'astra_test_engineer',
			transcript: ACK_TRANSCRIPT,
		});

		expect(result.emitted).toEqual([{ id: ID_NA, type: 'n_a' }]);
		expect(result.unacknowledgedCriticals).toEqual([]);
		const receipts = receiptsOf(await readKnowledgeEvents(dir));
		// No violated/unacknowledged terminal on the sibling's critical entry.
		expect(receipts.some((r) => r.id === ID_CRITICAL)).toBe(false);
		// The sibling's membership is still open (no terminal committed).
		const live = await queryLiveMemberships(dir, {
			session_id: PARENT_SESSION_ID,
			exposure_kind: 'delegate_directive',
			include_terminal: true,
		});
		if (!live.ok) throw new Error('membership query failed');
		const sibling = live.memberships.find((m) => m.entry_id === ID_CRITICAL);
		expect(sibling).toBeDefined();
		expect(sibling?.terminal).toBeUndefined();
	});

	it('without a traceId the parent fallback fails closed (nothing reconciled)', async () => {
		const dir = fixture();
		await seedParentStamped(dir);

		const result = await collectLaneDelegateAcks({
			directory: dir,
			sessionId: CHILD_SESSION_ID,
			parentSessionId: PARENT_SESSION_ID,
			agent: 'astra_test_engineer',
			transcript: ACK_TRANSCRIPT,
		});

		expect(result.emitted).toEqual([]);
		expect(result.unacknowledgedCriticals).toEqual([]);
		expect(receiptsOf(await readKnowledgeEvents(dir))).toEqual([]);
	});
});
