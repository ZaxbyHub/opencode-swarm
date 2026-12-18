/**
 * #3767 (audit deferred-finding tracker, post-J15 receipt-ledger census):
 * deterministic policy/validation/conflict outcomes must leave the
 * retry-inviting `store_unavailable` store channel (AGENTS.md invariant 9).
 * Each census site class is pinned at the public ledger surface, the
 * validator's agent-visible reason wire, and the production phase-complete
 * gate path for the pending-re-evaluation block. The
 * store-channel-preservation pin (genuine I/O failure still reports
 * `store_unavailable`) lives in knowledge-receipt-empty-trace-conflict.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	commitDisplayedMembership,
	commitPhaseClosed,
	queryLiveMemberships,
	type ReceiptLedgerResult,
	recordPhaseCloseIntent,
	repairKnowledgeReceiptLedger,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { validateReceipt } from '../../../src/hooks/knowledge-receipt-validator.js';
import { evaluatePhaseCriticalDirectives } from '../../../src/hooks/phase-complete-directive-gate.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

const cleanups: Array<() => void> = [];

function project(prefix: string): string {
	const fixture = createSafeTestDir(prefix);
	cleanups.push(fixture.cleanup);
	fs.mkdirSync(path.join(fixture.dir, '.git'));
	return fixture.dir;
}

function unwrap<T>(result: ReceiptLedgerResult<T>): T {
	if (!result.ok) throw new Error(`${result.code}: ${result.detail}`);
	return result;
}

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

function expectUnavailable(
	result: ReceiptLedgerResult<unknown>,
	code: 'receipt_conflict' | 'receipt_policy_rejected',
	detailFragment: string,
): void {
	expect(result.ok).toBe(false);
	if (result.ok) throw new Error('expected an unavailable result');
	expect(result.code).toBe(code);
	expect(result.detail).toContain(detailFragment);
}

describe('knowledge receipt ledger request-rejection codes (#3767 census)', () => {
	test('invalid displayed membership reports receipt_policy_rejected', async () => {
		const directory = project('receipt-reject-invalid-membership-');
		expectUnavailable(
			await commitDisplayedMembership(directory, {
				trace_id: '',
				session_id: 'session-a',
				entries: [{ entry_id: 'entry-a', critical: true }],
			}),
			'receipt_policy_rejected',
			'invalid displayed membership',
		);
	});

	test('out-of-range phase_id reports receipt_policy_rejected', async () => {
		const directory = project('receipt-reject-phase-id-');
		expectUnavailable(
			await commitDisplayedMembership(directory, {
				trace_id: 'trace-a',
				session_id: 'session-a',
				phase: 'phase-a',
				phase_id: 0,
				entries: [{ entry_id: 'entry-a', critical: true }],
			}),
			'receipt_policy_rejected',
			'phase_id must be a safe integer >= 1',
		);
	});

	test('conflicting immutable membership reports receipt_conflict', async () => {
		const directory = project('receipt-reject-immutable-membership-');
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'trace-a',
				session_id: 'session-a',
				entries: [{ entry_id: 'entry-a', critical: true }],
			}),
		);
		const conflicting = await commitDisplayedMembership(directory, {
			trace_id: 'trace-a',
			session_id: 'session-b',
			entries: [{ entry_id: 'entry-a', critical: true }],
		});
		expectUnavailable(
			conflicting,
			'receipt_conflict',
			'conflicting immutable membership',
		);
		// The rejection left no journal mutation behind: the store stays
		// readable and the original membership is intact.
		const live = unwrap(await queryLiveMemberships(directory, {}));
		expect(live.memberships).toHaveLength(1);
		expect(live.memberships[0]?.session_id).toBe('session-a');
	});

	test('membership on a closed lifecycle reports receipt_policy_rejected', async () => {
		const directory = project('receipt-reject-closed-lifecycle-');
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'trace-a',
				session_id: 'session-a',
				phase: 'phase-a',
				entries: [{ entry_id: 'entry-a', critical: true }],
			}),
		);
		unwrap(await commitPhaseClosed(directory, 'phase-a', 'session-a'));
		expectUnavailable(
			await commitDisplayedMembership(directory, {
				trace_id: 'trace-b',
				session_id: 'session-a',
				phase: 'phase-a',
				entries: [{ entry_id: 'entry-b', critical: true }],
			}),
			'receipt_policy_rejected',
			'cannot add receipt membership to closed lifecycle',
		);
	});

	test('invalid terminal payload reports receipt_policy_rejected', async () => {
		const directory = project('receipt-reject-terminal-payload-');
		expectUnavailable(
			await validateAndCommitTerminalBatch(directory, {
				trace_id: 'trace-a',
				session_id: 'session-a',
				items: [
					{
						entry_id: 'entry-a',
						outcome: 'bogus' as never,
					},
				],
			}),
			'receipt_policy_rejected',
			'invalid terminal payload',
		);
	});

	test('conflicting correlation metadata reports receipt_conflict', async () => {
		const directory = project('receipt-reject-correlation-');
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'trace-a',
				session_id: 'session-a',
				cohort_id: 'cohort-a',
				entries: [{ entry_id: 'entry-a', critical: true }],
			}),
		);
		expectUnavailable(
			await validateAndCommitTerminalBatch(directory, {
				trace_id: 'trace-a',
				session_id: 'session-a',
				cohort_id: 'cohort-b',
				items: [{ entry_id: 'entry-a', outcome: 'applied' }],
			}),
			'receipt_conflict',
			'conflicting receipt correlation metadata',
		);
	});

	test('validator surfaces the typed codes on the agent-visible reason wire', async () => {
		const directory = project('receipt-reject-validator-wire-');
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'trace-a',
				session_id: 'session-a',
				cohort_id: 'cohort-a',
				entries: [{ entry_id: 'entry-a', critical: true }],
			}),
		);
		const rejected = await validateReceipt({
			directory,
			trace_id: 'trace-a',
			session_id: 'session-a',
			agent: 'coder',
			source: 'coder',
			cohort_id: 'cohort-b',
			items: [{ id: 'entry-a', outcome: 'applied' }],
			no_relevant_knowledge: false,
		});
		expect(rejected.ok).toBe(false);
		if (rejected.ok) throw new Error('expected a rejection');
		expect(rejected.rejected).toBe(true);
		expect(rejected.reason).toBe('receipt_conflict');
		expect(rejected.detail).toContain('conflicting receipt correlation');
	});

	test('repair preconditions report receipt_policy_rejected', async () => {
		const directory = project('receipt-reject-repair-precondition-');
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'trace-a',
				session_id: 'session-a',
				phase: 'phase-a',
				entries: [{ entry_id: 'entry-a', critical: true }],
			}),
		);
		expectUnavailable(
			await repairKnowledgeReceiptLedger(directory, {
				phase: 'phase-a',
				session_id: 'session-a',
				reason: 'repair',
			}),
			'receipt_policy_rejected',
			'substantive reason',
		);
	});

	test('phase closure guards report receipt_policy_rejected', async () => {
		const directory = project('receipt-reject-phase-closure-');
		expectUnavailable(
			await recordPhaseCloseIntent(directory, '   '),
			'receipt_policy_rejected',
			'phase is required',
		);
		expectUnavailable(
			await recordPhaseCloseIntent(directory, 'phase-unknown'),
			'receipt_policy_rejected',
			'no exact receipt lifecycle scope exists for phase closure',
		);
	});

	test('pending re-evaluation block reports receipt_policy_rejected and the gate fails closed permanently', async () => {
		const directory = project('receipt-reject-pending-reevaluation-');
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'trace-a',
				session_id: 'session-a',
				phase: 'phase-a',
				entries: [{ entry_id: 'entry-a', critical: true }],
			}),
		);
		const journal = path.join(
			directory,
			'.swarm',
			'knowledge-receipts-v2.jsonl',
		);
		fs.appendFileSync(journal, '{"schema_version":2,"seq":');
		const repaired = await repairKnowledgeReceiptLedger(directory, {
			phase: 'phase-a',
			session_id: 'session-a',
			reason: 'repair corrupt tail',
		});
		expect(repaired.ok).toBe(true);

		expectUnavailable(
			await queryLiveMemberships(directory, {
				phase: 'phase-a',
				session_id: 'session-a',
				include_terminal: true,
			}),
			'receipt_policy_rejected',
			'pending re-evaluation',
		);

		// Production gate path (not the synthetic classifier seam): the
		// fail-closed gate must classify the policy rejection as permanent
		// with repair-tool recovery — never the retry-inviting store buckets.
		const gate = await evaluatePhaseCriticalDirectives({
			directory,
			phaseLabel: 'phase-a',
			sessionId: 'session-a',
		});
		expect(gate.blocked).toBe(true);
		expect(gate.failedClosed).toBe(true);
		expect(gate.failure?.code).toBe('RECEIPT_POLICY_REJECTED');
		expect(gate.failure?.action_id).toBe('repair_knowledge_receipt_ledger');
		expect(gate.recovery).toEqual({
			kind: 'tool',
			action: 'repair_knowledge_receipt_ledger',
		});
	});
});
