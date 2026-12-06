/**
 * Empty-receipt schema discoverability (2026-12-05 consumer field incident,
 * 3.22-TE receipt wedge).
 *
 * Field incident, transcript-proven: the delegate could not see this tool's
 * schema (Code Mode catalog listed `knowledge_receipt (1 tool, none shown)`
 * and the fallback search returned zero hits), so it guessed item shapes —
 * `entries: [{id, status}]`, `receipts: [{id, disposition}]`,
 * `entries: [{id, outcome}]` — and every guess landed in the empty-receipt
 * guard, whose message ("provide at least one applied/ignored/n_a/
 * contradicted entry…") never named the accepted top-level FIELD names. Four
 * attempts later the agent abandoned the receipt entirely.
 *
 * These tests pin the guard's diagnostic contract:
 *  - the error names every accepted top-level outcome array with its item
 *    shape;
 *  - unrecognized top-level keys (the schema guesses) are flagged;
 *  - a no-keys empty receipt still gets the shape hint;
 *  - a receipt with a correct item shape is unaffected (no regression).
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { commitDisplayedMembership } from '../../../src/hooks/knowledge-receipt-ledger.js';
import { knowledge_receipt } from '../../../src/tools/knowledge-receipt.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

const SESSION = 'sess-schema-hint';
const TRACE = 'trace-schema-hint-0001';
const ENTRY = 'entry-schema-hint-0001';

const cleanups: Array<() => void> = [];

/** Family-convention fixture: realpath'd tmpdir + `.git` marker + cleanup. */
const fixture = (): string => {
	const { dir, cleanup } = createSafeTestDir('receipt-schema-hint-');
	cleanups.push(cleanup);
	fs.mkdirSync(path.join(dir, '.git'));
	return dir;
};

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const ctx = (directory: string): any => ({
	directory,
	sessionID: SESSION,
	agent: 'astra_test_engineer',
});

/** Seed one live membership so only the guard under test can reject. */
const seed = async (directory: string): Promise<void> => {
	const committed = await commitDisplayedMembership(directory, {
		trace_id: TRACE,
		session_id: SESSION,
		task_id: '3.22',
		agent: 'astra_test_engineer',
		exposure_kind: 'delegate_directive',
		entries: [{ entry_id: ENTRY, critical: false, rank: 1, score: 1 }],
		grace_days: 7,
	});
	if (!committed.ok) {
		throw new Error(`${committed.code}: ${committed.detail}`);
	}
};

const parse = (raw: string): { recorded: boolean; error?: string } =>
	JSON.parse(raw) as { recorded: boolean; error?: string };

describe('knowledge_receipt empty-receipt schema hint — field incident 2026-12-05', () => {
	it('regression: names the accepted top-level outcome arrays with item shapes', async () => {
		const dir = fixture();
		await seed(dir);

		const raw = await knowledge_receipt.execute({ trace_id: TRACE }, ctx(dir));
		const parsed = parse(raw);
		// Previous behavior: a bare "provide at least one … entry" message with
		// no field names — the schema-guessing loop the field agent burned four
		// attempts on.
		expect(parsed.recorded).toBe(false);
		expect(parsed.error).toContain('empty receipt');
		for (const field of ['applied', 'ignored', 'n_a', 'contradicted']) {
			expect(parsed.error).toContain(field);
		}
		// Shape notation only the fix emits — the pre-fix message listed the
		// outcome names slash-separated but never as top-level arrays with
		// their item shapes, which is what unblocked the field agent.
		expect(parsed.error).toContain('applied [{id, how');
		expect(parsed.error).toContain('ignored [{id, reason');
		expect(parsed.error).toContain('n_a [{id, reason}');
		expect(parsed.error).toContain(
			'contradicted [{id, proposed_action, evidence}',
		);
		expect(parsed.error).toContain('no_relevant_knowledge:true');
	});

	it('regression: flags unrecognized top-level keys from schema guesses', async () => {
		const dir = fixture();
		await seed(dir);

		// The exact first guess from the field transcript.
		const raw = await knowledge_receipt.execute(
			{
				trace_id: TRACE,
				entries: [
					{
						id: ENTRY,
						status: 'n_a',
						reason: 'read-only verification task',
					},
				],
			},
			ctx(dir),
		);
		const parsed = parse(raw);
		expect(parsed.recorded).toBe(false);
		expect(parsed.error).toContain(
			'unrecognized top-level keys received: entries',
		);
		expect(parsed.error).toContain('applied [{id, how');
	});

	it('flags multiple unrecognized keys, bounded', async () => {
		const dir = fixture();
		await seed(dir);

		const raw = await knowledge_receipt.execute(
			{
				trace_id: TRACE,
				receipts: [{ id: ENTRY, disposition: 'n_a' }],
				items: [{ id: ENTRY, outcome: 'n_a' }],
				directives: [{ id: ENTRY }],
			},
			ctx(dir),
		);
		const parsed = parse(raw);
		expect(parsed.recorded).toBe(false);
		expect(parsed.error).toContain('receipts');
		expect(parsed.error).toContain('items');
		expect(parsed.error).toContain('directives');
	});

	it('a correct n_a item shape is still accepted (no guard regression)', async () => {
		const dir = fixture();
		await seed(dir);

		const raw = await knowledge_receipt.execute(
			{
				trace_id: TRACE,
				task_id: '3.22',
				n_a: [
					{
						id: ENTRY,
						reason: 'read-only static verification; nothing to background',
					},
				],
			},
			ctx(dir),
		);
		const parsed = JSON.parse(raw) as {
			recorded: boolean;
			recorded_events?: unknown[];
		};
		expect(parsed.recorded).toBe(true);
	});
	it('lists the ignore reason enum in the hint', async () => {
		const dir = fixture();
		await seed(dir);
		const parsed = parse(
			await knowledge_receipt.execute({ trace_id: TRACE }, ctx(dir)),
		);
		for (const reason of [
			'stale',
			'superseded',
			'unsafe',
			'too_generic',
			'already_satisfied',
			'other',
		]) {
			expect(parsed.error).toContain(reason);
		}
		expect(parsed.error).toContain('new_lessons [{lesson');
	});

	it('does not flag recognized keys (task_id, phase) as unrecognized', async () => {
		const dir = fixture();
		await seed(dir);
		const parsed = parse(
			await knowledge_receipt.execute(
				{ trace_id: TRACE, task_id: '3.22', phase: 'p1', bogus_key: 1 },
				ctx(dir),
			),
		);
		expect(parsed.error).toContain(
			'unrecognized top-level keys received: bogus_key',
		);
		expect(parsed.error).not.toContain('task_id,');
		expect(parsed.error).not.toMatch(/received:[^\n]*task_id/);
		expect(parsed.error).not.toMatch(/received:[^\n]*phase/);
	});

	it('caps the echoed unrecognized keys at 5 (and 40 chars each)', async () => {
		const dir = fixture();
		await seed(dir);
		const args: Record<string, unknown> = { trace_id: TRACE };
		for (const n of [1, 2, 3, 4, 5, 6, 7]) args[`junk_${n}`] = n;
		args.long_key = 1;
		args[`z${'x'.repeat(60)}`] = 1;
		const parsed = parse(await knowledge_receipt.execute(args, ctx(dir)));
		const echoed = (parsed.error ?? '').split('received: ')[1] ?? '';
		expect(echoed.split(', ')).toHaveLength(5);
		expect(echoed).toContain('junk_5');
		expect(echoed).not.toContain('junk_6');
		const long = { trace_id: TRACE, [`k${'y'.repeat(80)}`]: 1 };
		const parsedLong = parse(await knowledge_receipt.execute(long, ctx(dir)));
		const key = (parsedLong.error ?? '').split('received: ')[1] ?? '';
		expect(key.length).toBe(40);
	});
});
