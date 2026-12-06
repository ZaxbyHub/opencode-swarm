/**
 * Lifecycle-level wiring of the parent-session ack fallback (PR #4062 review,
 * D01/D14). `reconcileDelegationKnowledgeReceipts` is the production path to
 * `collectLaneDelegateAcks`; it must thread BOTH `parentSessionId` and the
 * dispatch's own trace id (parsed from the recorded prompt) so that:
 *  - a subagent-tool delegation whose memberships are stamped with the PARENT
 *    session still reconciles (fails if `parentSessionId` is not threaded);
 *  - sibling traces under the same parent are never touched (fails if the
 *    trace scope is dropped);
 *  - a record without a recoverable trace id fails closed (no fallback).
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import { reconcileDelegationKnowledgeReceipts } from '../../../src/background/delegation-lifecycle.js';
import type { BackgroundDelegationRecord } from '../../../src/background/pending-delegations.js';
import {
	bindInjectedTraceToCorrelation,
	rememberInjectedTraceId,
} from '../../../src/hooks/delegate-directive-injection.js';
import { readKnowledgeEvents } from '../../../src/hooks/knowledge-events.js';
import { commitDisplayedMembership } from '../../../src/hooks/knowledge-receipt-ledger.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const CHILD = 'ses_child_lifecycle';
const PARENT = 'ses_parent_lifecycle';
const T1 = 'trace-own-0001';
const T2 = 'trace-sibling-0002';
const ENTRY_A = '9dc8c21f-a9c3-49e0-981c-46fc45647c56';
const ENTRY_CR = '33333333-3333-4333-8333-333333333333';

const cleanups: string[] = [];
afterEach(() => {
	for (const dir of cleanups.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

const promptWithTrace = (traceId: string) => {
	const text = `<delegate_knowledge_directives>\ntrace_id: ${traceId}\n</delegate_knowledge_directives>\n\nTASK: x`;
	return { text, chars: text.length, truncated: false, digest: 'd' };
};

const makeRecord = (
	prompt?: BackgroundDelegationRecord['prompt'],
): BackgroundDelegationRecord =>
	({
		schemaVersion: 2,
		correlationId: CHILD,
		jobId: null,
		subagentSessionId: CHILD,
		parentSessionId: PARENT,
		callID: 'call-1',
		normalizedAgent: 'test_engineer',
		swarmPrefixedAgent: 'astra_test_engineer',
		planTaskId: null,
		evidenceTaskId: null,
		status: 'pending',
		createdAt: 1,
		updatedAt: 1,
		...(prompt ? { prompt } : {}),
	}) as BackgroundDelegationRecord;

const seed = async (dir: string) => {
	for (const [trace, task, entry, critical] of [
		[T1, '1.1', ENTRY_A, false],
		[T2, '2.2', ENTRY_CR, true],
	] as const) {
		const committed = await commitDisplayedMembership(dir, {
			trace_id: trace,
			session_id: PARENT,
			task_id: task,
			agent: 'astra_test_engineer',
			exposure_kind: 'delegate_directive',
			entries: [{ entry_id: entry, critical, rank: 1, score: 1 }],
		});
		expect(committed.ok).toBe(true);
	}
};

const ack = `done\nKNOWLEDGE_N_A:${T1}:${ENTRY_A} reason=not applicable here\n`;

const ids = async (dir: string) =>
	(await readKnowledgeEvents(dir)).map((e) => ({
		type: e.type,
		id: (e as { knowledge_id?: string }).knowledge_id,
	}));

describe('reconcileDelegationKnowledgeReceipts parent fallback wiring', () => {
	it('threads parentSessionId + own trace: own ack lands, sibling critical untouched', async () => {
		const dir = canonicalMkdtemp('lane-parent-lifecycle-');
		cleanups.push(dir);
		await seed(dir);

		await reconcileDelegationKnowledgeReceipts(
			dir,
			makeRecord(promptWithTrace(T1)),
			ack,
		);

		const events = await ids(dir);
		// Fails if `parentSessionId: record.parentSessionId ?? undefined` is
		// removed from reconcileLaneKnowledgeReceipts (child query is empty).
		expect(events).toContainEqual({ type: 'n_a', id: ENTRY_A });
		// Sibling trace T2's critical entry must never be touched.
		expect(events.some((e) => e.id === ENTRY_CR)).toBe(false);
	});

	it('uses the trace bound by correlation id when no prompt snapshot exists', async () => {
		const dir = canonicalMkdtemp('lane-parent-lifecycle-');
		cleanups.push(dir);
		await seed(dir);
		// What the gate does at record creation: bind the injector's trace.
		rememberInjectedTraceId('call-bind', T1);
		bindInjectedTraceToCorrelation('call-bind', 'ses_child_bound');

		await reconcileDelegationKnowledgeReceipts(
			dir,
			{ ...makeRecord(), correlationId: 'ses_child_bound' },
			ack,
		);

		const events = await ids(dir);
		expect(events).toContainEqual({ type: 'n_a', id: ENTRY_A });
		expect(events.some((e) => e.id === ENTRY_CR)).toBe(false);
	});

	it('fails closed when the recorded prompt carries no trace id', async () => {
		const dir = canonicalMkdtemp('lane-parent-lifecycle-');
		cleanups.push(dir);
		await seed(dir);

		await reconcileDelegationKnowledgeReceipts(dir, makeRecord(), ack);

		const events = await ids(dir);
		expect(events.some((e) => e.id === ENTRY_A)).toBe(false);
		expect(events.some((e) => e.id === ENTRY_CR)).toBe(false);
	});
});
