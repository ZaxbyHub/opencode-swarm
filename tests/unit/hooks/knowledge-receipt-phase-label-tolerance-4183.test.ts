import { afterEach, describe, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import {
	commitDisplayedMembership,
	validateAndCommitTerminalBatch,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const directories: string[] = [];

afterEach(() => {
	while (directories.length) {
		const dir = directories.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function scratch(): string {
	const dir = canonicalMkdtemp('receipt-phase-label-4183-');
	writeFileSync(`${dir}/.git`, 'gitdir: fixture');
	directories.push(dir);
	return dir;
}

// The exact composed plan label from the field ledger snapshot (trace
// b2900e2f, 2026-12-14): the exposure side stamps memberships with the full
// label plus phase_id 3, while the receipt tool only accepts a free-form
// `phase` string — the orchestrator filed "3" and was permanently rejected.
const FIELD_LABEL =
	'Phase 3: Mainstream-Audit 2026-11-28 zuerst, dann Prompt-09-Rest bis zur Gesamtfreigabe [PENDING]';

async function seedMembership(
	dir: string,
	opts: { phase_id?: number; phase?: string } = {},
) {
	const committed = await commitDisplayedMembership(dir, {
		trace_id: 't1',
		session_id: 's1',
		phase: opts.phase ?? FIELD_LABEL,
		...(opts.phase_id !== undefined ? { phase_id: opts.phase_id } : {}),
		exposure_kind: 'delegate_directive',
		entries: [{ entry_id: 'e1', critical: true }],
	});
	expect(committed.ok).toBe(true);
}

async function fileReceipt(
	dir: string,
	phase: string | undefined,
	phase_id?: number,
) {
	return validateAndCommitTerminalBatch(dir, {
		trace_id: 't1',
		session_id: 's1',
		...(phase !== undefined ? { phase } : {}),
		...(phase_id !== undefined ? { phase_id } : {}),
		items: [
			{
				entry_id: 'e1',
				outcome: 'applied',
				source: 'architect-ack',
				reason: 'field filing',
			},
		],
	});
}

describe('knowledge_receipt phase-label tolerance (#4183) — orchestrator short forms', () => {
	test('the field case: bare short form "3" against the composed label + phase_id 3 commits instead of permanently rejecting', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, '3');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([]);
			expect(batch.committed.length + batch.idempotent.length).toBe(1);
		}
	});

	test('prefix form "Phase 3" (no name suffix) is id-equivalent and commits', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, 'Phase 3');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([]);
			expect(batch.committed.length + batch.idempotent.length).toBe(1);
		}
	});

	test('membership with a label-parsed id only (no explicit phase_id) accepts the bare short form', async () => {
		const dir = scratch();
		await seedMembership(dir, {});
		const batch = await fileReceipt(dir, '3');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([]);
			expect(batch.committed.length + batch.idempotent.length).toBe(1);
		}
	});
});

describe('knowledge_receipt phase-label tolerance (#4183) — base parity and fences stay red', () => {
	test('the full verbatim composed label still commits (base parity, unchanged)', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, FIELD_LABEL);
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([]);
			expect(batch.committed.length + batch.idempotent.length).toBe(1);
		}
	});

	test('an omitted phase still commits (the delegate-ack collector path, unchanged)', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, undefined);
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([]);
			expect(batch.committed.length + batch.idempotent.length).toBe(1);
		}
	});

	test('cross-phase fence: bare "4" against a phase-3 membership still rejects wrong_phase', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, '4');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([
				{ entry_id: 'e1', reason: 'wrong_phase' },
			]);
			expect(batch.committed.length + batch.idempotent.length).toBe(0);
		}
	});

	test('cross-phase fence: prefixed "Phase 4: Other" still rejects wrong_phase', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, 'Phase 4: Other [PENDING]');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([
				{ entry_id: 'e1', reason: 'wrong_phase' },
			]);
			expect(batch.committed.length + batch.idempotent.length).toBe(0);
		}
	});

	test('unparsable free-text label still rejects wrong_phase (no id, verbatim miss)', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, 'mainstream-audit');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([
				{ entry_id: 'e1', reason: 'wrong_phase' },
			]);
			expect(batch.committed.length + batch.idempotent.length).toBe(0);
		}
	});

	test('a membership with no phase_id and an unparsable label never matches an unparsable filing (no undefined === undefined acceptance)', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase: 'repair re-evaluation' });
		const batch = await fileReceipt(dir, 'mainstream-audit');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([
				{ entry_id: 'e1', reason: 'wrong_phase' },
			]);
			expect(batch.committed.length + batch.idempotent.length).toBe(0);
		}
	});

	test('an explicit phase_id that disagrees with the membership still rejects, even when the label parses to the membership id', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, 'Phase 3: Other [PENDING]', 4);
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([
				{ entry_id: 'e1', reason: 'wrong_phase' },
			]);
			expect(batch.committed.length + batch.idempotent.length).toBe(0);
		}
	});
});

describe('knowledge_receipt phase-label tolerance (#4183) — id parsing edges', () => {
	test('the membership explicit phase_id wins over an unparsable stored label: bare "3" commits', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3, phase: 'repair re-evaluation' });
		const batch = await fileReceipt(dir, '3');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([]);
			expect(batch.committed.length + batch.idempotent.length).toBe(1);
		}
	});

	test('the membership explicit phase_id wins over a skewed stored label: phase_id 3 labelled "Phase 4" rejects bare "4"', async () => {
		const dir = scratch();
		await seedMembership(dir, {
			phase_id: 3,
			phase: 'Phase 4: Skewed [PENDING]',
		});
		const batch = await fileReceipt(dir, '4');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([
				{ entry_id: 'e1', reason: 'wrong_phase' },
			]);
			expect(batch.committed.length + batch.idempotent.length).toBe(0);
		}
	});

	test.each([
		' 3 ',
		'\t3',
		'3\n',
	])('surrounding whitespace %j is trimmed and commits', async (phase) => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, phase);
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([]);
			expect(batch.committed.length + batch.idempotent.length).toBe(1);
		}
	});

	test.each([
		'3.',
		'3e0',
		'0x3',
		'+3',
		'-3',
		'x3',
		'03x',
	])('non-decimal form %j is not id-equivalent and rejects wrong_phase', async (phase) => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, phase);
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([
				{ entry_id: 'e1', reason: 'wrong_phase' },
			]);
			expect(batch.committed.length + batch.idempotent.length).toBe(0);
		}
	});

	test('a composed label whose name or status drifted still matches by id', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, 'Phase 3: Renamed [IN_PROGRESS]');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([]);
			expect(batch.committed.length + batch.idempotent.length).toBe(1);
		}
	});

	test('phase "0" never yields an id and rejects wrong_phase', async () => {
		const dir = scratch();
		await seedMembership(dir, { phase_id: 3 });
		const batch = await fileReceipt(dir, '0');
		expect(batch.ok).toBe(true);
		if (batch.ok) {
			expect(batch.rejected).toEqual([
				{ entry_id: 'e1', reason: 'wrong_phase' },
			]);
			expect(batch.committed.length + batch.idempotent.length).toBe(0);
		}
	});
});
