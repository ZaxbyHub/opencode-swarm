/**
 * no_relevant_knowledge against a NON-empty trace (2026-12-05 consumer field
 * incident, 3.22-TE receipt wedge).
 *
 * Field incident, source-proven: a delegate received a directives block (5
 * live memberships, session = dispatching architect, agent = delegate role),
 * guessed the receipt schema blind (Code Mode showed the tool without a
 * signature), and its `no_relevant_knowledge:true` attempt came back as
 * `trace_not_found for id ''` — a false diagnosis. The trace existed; the
 * flag simply cannot close a retrieval that DID surface entries. The agent
 * concluded the store lost the trace and gave up on a receipt that would
 * have been accepted with the correct item shape.
 *
 * These tests pin the split taxonomy:
 *  - registered trace with live memberships + no_relevant →
 *    `no_relevant_on_nonempty_trace` with the item-shape remedy (never
 *    `trace_not_found`);
 *  - a trace absent from both registries + no_relevant → `trace_not_found`
 *    (unchanged);
 *  - the same trace, same filer, correct item shape → accepted (the remedy
 *    the field agent never got).
 *
 * Real ledger state in tmpdir fixtures carrying the family-convention `.git`
 * marker; no mocks. Grace pinned hermetically like the sibling
 * knowledge-receipt-empty-trace-conflict.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	commitDisplayedMembership,
	commitEmptyRetrieval,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { validateReceipt } from '../../../src/hooks/knowledge-receipt-validator.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

const SESSION = 'sess-architect-dispatch';
const DELEGATE_AGENT = 'astra_test_engineer';
const TRACE = '325864be-ee5c-47ae-924b-194baa18750e';
const ENTRY = '9dc8c21f-a9c3-49e0-981c-46fc45647c56';
const GRACE_DAYS = 7;

const cleanups: Array<() => void> = [];

/** Family-convention fixture: realpath'd tmpdir + `.git` marker + cleanup. */
const fixture = (): string => {
	const { dir, cleanup } = createSafeTestDir('receipt-no-relevant-');
	cleanups.push(cleanup);
	fs.mkdirSync(path.join(dir, '.git'));
	return dir;
};

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Seed the field form: memberships stamped with the PARENT session. */
const seedNonEmptyTrace = async (directory: string): Promise<void> => {
	const committed = await commitDisplayedMembership(directory, {
		trace_id: TRACE,
		session_id: SESSION,
		task_id: '3.22',
		agent: DELEGATE_AGENT,
		exposure_kind: 'delegate_directive',
		entries: [{ entry_id: ENTRY, critical: false, rank: 1, score: 1 }],
		grace_days: GRACE_DAYS,
	});
	if (!committed.ok) {
		throw new Error(`${committed.code}: ${committed.detail}`);
	}
};

describe('no_relevant_knowledge on a non-empty trace — field incident 2026-12-05', () => {
	test('regression: registered trace with live memberships rejects with no_relevant_on_nonempty_trace, never trace_not_found', async () => {
		const dir = fixture();
		await seedNonEmptyTrace(dir);

		const result = await validateReceipt({
			directory: dir,
			trace_id: TRACE,
			session_id: SESSION,
			task_id: '3.22',
			agent: DELEGATE_AGENT,
			source: 'test_engineer',
			items: [],
			no_relevant_knowledge: true,
			grace_days: GRACE_DAYS,
		});

		// Previous behavior: a bare `trace_not_found` for the non-empty trace —
		// the false diagnosis that made the field agent abandon the receipt.
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error('unreachable');
		expect(result.reason).toBe('no_relevant_on_nonempty_trace');
		expect(result.reason).not.toBe('trace_not_found');
		expect(result.detail).toContain('registered with knowledge memberships');
		expect(result.detail).not.toContain('live knowledge memberships');
		// Foreign-session filers must not be promised that per-entry outcomes work.
		expect(result.detail).toContain('wrong_session');
		expect(result.detail).toContain('applied');
		expect(result.detail).toContain('n_a');
	});

	test('unknown trace keeps the honest trace_not_found (unchanged taxonomy)', async () => {
		const dir = fixture();

		const result = await validateReceipt({
			directory: dir,
			trace_id: 'never-committed-trace-id',
			session_id: SESSION,
			agent: DELEGATE_AGENT,
			source: 'test_engineer',
			items: [],
			no_relevant_knowledge: true,
			grace_days: GRACE_DAYS,
		});

		expect(result.ok).toBe(false);
		if (result.ok) throw new Error('unreachable');
		expect(result.reason).toBe('trace_not_found');
	});

	test('the same trace and filer with the correct item shape is accepted (the remedy works)', async () => {
		const dir = fixture();
		await seedNonEmptyTrace(dir);

		const result = await validateReceipt({
			directory: dir,
			trace_id: TRACE,
			session_id: SESSION,
			task_id: '3.22',
			agent: DELEGATE_AGENT,
			source: 'test_engineer',
			items: [
				{
					id: ENTRY,
					outcome: 'n_a',
					reason: 'read-only verification; nothing to background',
				},
			],
			no_relevant_knowledge: false,
			grace_days: GRACE_DAYS,
		});

		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
		expect(result.accepted.map((item) => item.id)).toEqual([ENTRY]);
	});

	test('raw batch API surfaces the same split (no_relevant branch contract)', async () => {
		const dir = fixture();
		await seedNonEmptyTrace(dir);

		const committed = await validateAndCommitTerminalBatch(dir, {
			trace_id: TRACE,
			session_id: SESSION,
			task_id: '3.22',
			agent: DELEGATE_AGENT,
			grace_days: GRACE_DAYS,
			no_relevant_knowledge: true,
			items: [],
		});

		expect(committed.ok).toBe(true);
		if (!committed.ok) throw new Error('unreachable');
		expect(committed.rejected).toEqual([
			{ entry_id: '', reason: 'no_relevant_on_nonempty_trace' },
		]);
		expect(committed.closes_no_relevant).toBe(false);
	});
	test('no_relevant combined with items on a trace the filer ALSO registered empty stays trace_not_found (empty === undefined precondition)', async () => {
		const dir = fixture();
		await seedNonEmptyTrace(dir);
		// The filing session ALSO has an empty-trace record for this trace id,
		// so `empty` is defined; the guard still fires because items are
		// present. The split must NOT apply: that is not the field shape.
		const empty = await commitEmptyRetrieval(dir, {
			trace_id: TRACE,
			session_id: 'sess-both',
			agent: DELEGATE_AGENT,
			exposure_kind: 'delegate_directive',
			grace_days: GRACE_DAYS,
		});
		expect(empty.ok).toBe(true);

		const committed = await validateAndCommitTerminalBatch(dir, {
			trace_id: TRACE,
			session_id: 'sess-both',
			agent: DELEGATE_AGENT,
			grace_days: GRACE_DAYS,
			no_relevant_knowledge: true,
			items: [{ entry_id: ENTRY, outcome: 'n_a', reason: 'not applicable' }],
		});

		expect(committed.ok).toBe(true);
		if (!committed.ok) throw new Error('unreachable');
		expect(committed.rejected).toEqual([
			{ entry_id: '', reason: 'trace_not_found' },
		]);
	});
});
