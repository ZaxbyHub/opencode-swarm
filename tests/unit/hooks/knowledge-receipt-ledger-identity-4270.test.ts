import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	commitDisplayedMembership,
	commitPhaseClosed,
	compactKnowledgeReceiptLedger,
	queryLiveMemberships,
	type ReceiptLedgerResult,
	recordPhaseCloseIntent,
	repairKnowledgeReceiptLedger,
	validateAndCommitTerminalBatch,
	withValidatedReceiptIdentity,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { receiptRecordHash } from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';
import { freezeClock } from '../../helpers/test-clock.js';

const cleanups: Array<() => void> = [];
const originalNowMs = _internals.nowMs;
const fixedIso = '2026-01-01T00:00:00.000Z';
let restoreClock: (() => void) | undefined;

beforeEach(() => {
	restoreClock = freezeClock({
		fixedNow: Date.parse(fixedIso),
		isoNow: fixedIso,
	});
});

afterEach(() => {
	restoreClock?.();
	restoreClock = undefined;
	_internals.nowMs = originalNowMs;
	while (cleanups.length > 0) cleanups.pop()?.();
});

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

function journalPath(directory: string): string {
	return path.join(directory, '.swarm', 'knowledge-receipts-v2.jsonl');
}

function journalRows(directory: string): Array<Record<string, unknown>> {
	return fs
		.readFileSync(journalPath(directory), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function checkpoint(directory: string): Record<string, unknown> {
	const row = journalRows(directory).find((item) => item.kind === 'checkpoint');
	if (!row) throw new Error('checkpoint missing');
	return row;
}

function checkpointPayload(
	row: Record<string, unknown>,
): Record<string, unknown> {
	return row.payload as Record<string, unknown>;
}

async function seedMembership(
	directory: string,
	traceId: string,
	entryId: string,
): Promise<{ sessionId: string; phase: string; taskId: string }> {
	const sessionId = `${traceId}-session`;
	const phase = `${traceId}-phase`;
	const taskId = `${traceId}-task`;
	unwrap(
		await commitDisplayedMembership(directory, {
			trace_id: traceId,
			session_id: sessionId,
			phase,
			task_id: taskId,
			entries: [{ entry_id: entryId, critical: true }],
		}),
	);
	return { sessionId, phase, taskId };
}

async function closeMembership(
	directory: string,
	traceId: string,
	entryId: string,
): Promise<void> {
	const identity = {
		sessionId: `${traceId}-session`,
		phase: `${traceId}-phase`,
		taskId: `${traceId}-task`,
	};
	unwrap(
		await validateAndCommitTerminalBatch(directory, {
			trace_id: traceId,
			session_id: identity.sessionId,
			items: [{ entry_id: entryId, outcome: 'applied' }],
		}),
	);
	unwrap(
		await recordPhaseCloseIntent(
			directory,
			identity.phase,
			identity.sessionId,
			identity.taskId,
		),
	);
	unwrap(
		await commitPhaseClosed(
			directory,
			identity.phase,
			identity.sessionId,
			identity.taskId,
		),
	);
}

function allowCompaction(): void {
	_internals.nowMs = () => Date.now() + 365 * 86_400_000;
}

function appendValidJournalRecord(
	directory: string,
	kind: string,
	payload: Record<string, unknown>,
	eventId: string,
): void {
	const rows = journalRows(directory);
	const previous = rows.at(-1);
	if (!previous) throw new Error('journal is empty');
	const recordWithoutHash = {
		schema_version: 2,
		cutover_version: 1,
		seq: Number(previous.seq) + 1,
		prev_hash: previous.hash,
		event_id: eventId,
		timestamp: new Date().toISOString(),
		kind,
		payload,
	};
	const record = {
		...recordWithoutHash,
		hash: receiptRecordHash(recordWithoutHash),
	};
	fs.appendFileSync(journalPath(directory), `${JSON.stringify(record)}\n`);
}

describe('knowledge receipt identity (#4270)', () => {
	test('keeps an orphan legacy registry marker in identity through compaction (PC-1)', async () => {
		const directory = project('receipt-identity-orphan-registry-');
		await seedMembership(directory, 'live-trace', 'live-entry');
		await closeMembership(directory, 'live-trace', 'live-entry');
		appendValidJournalRecord(
			directory,
			'cutover_completed',
			{ imported_count: 0, imported_trace_ids: ['orphan-registry-id'] },
			'orphan-registry-event',
		);

		const before = await withValidatedReceiptIdentity(
			directory,
			async (id) => id,
		);
		allowCompaction();
		unwrap(await compactKnowledgeReceiptLedger(directory));
		_internals.nowMs = originalNowMs;
		const after = await withValidatedReceiptIdentity(
			directory,
			async (id) => id,
		);

		expect(before).toMatch(/^[0-9a-f]{64}$/);
		expect(after).toBe(before);
		expect(
			checkpointPayload(checkpoint(directory)).legacy_trace_registry,
		).toContain('orphan-registry-id');
	});

	test('accepts a matching interrupted archive suffix and rejects an unmatched suffix (PC-7)', async () => {
		const directory = project('receipt-identity-archive-suffix-');
		await seedMembership(directory, 'archived-trace', 'archived-entry');
		await closeMembership(directory, 'archived-trace', 'archived-entry');
		allowCompaction();
		unwrap(await compactKnowledgeReceiptLedger(directory));
		_internals.nowMs = originalNowMs;

		const liveIdentity = await seedMembership(
			directory,
			'live-trace',
			'live-entry',
		);
		const live = unwrap(
			await queryLiveMemberships(directory, {
				session_id: liveIdentity.sessionId,
			}),
		).memberships[0];
		if (!live) throw new Error('seeded live membership missing');
		const identityBeforeSuffix = await withValidatedReceiptIdentity(
			directory,
			async (id) => id,
		);
		const archivePath = path.join(
			directory,
			'.swarm',
			'knowledge-receipts-v2-archive.jsonl',
		);
		fs.appendFileSync(archivePath, `${JSON.stringify(live)}\n`);

		const identityWithMatchingSuffix = await withValidatedReceiptIdentity(
			directory,
			async (id) => id,
		);
		expect(identityWithMatchingSuffix).toBe(identityBeforeSuffix);

		const unmatched = {
			...live,
			trace_id: 'unmatched-trace',
			entry_id: 'unmatched-entry',
			membership_event_id: 'unmatched-event',
		};
		fs.appendFileSync(archivePath, `${JSON.stringify(unmatched)}\n`);
		let callbackCalled = false;
		await expect(
			withValidatedReceiptIdentity(directory, async () => {
				callbackCalled = true;
				return 'must not run';
			}),
		).rejects.toMatchObject({ code: 'store_corrupt' });
		expect(callbackCalled).toBe(false);
	});

	test('preserves the archive commitment when repairing a corrupt journal tail', async () => {
		const directory = project('receipt-identity-repair-prefix-');
		await seedMembership(directory, 'repair-trace', 'repair-entry');
		await closeMembership(directory, 'repair-trace', 'repair-entry');
		allowCompaction();
		unwrap(await compactKnowledgeReceiptLedger(directory));
		_internals.nowMs = originalNowMs;

		const committedPrefix = checkpointPayload(
			checkpoint(directory),
		).archive_prefix;
		expect(committedPrefix).toMatchObject({
			count: 1,
			digest: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		fs.appendFileSync(journalPath(directory), '{"schema_version":2,"seq":');

		const repaired = unwrap(
			await repairKnowledgeReceiptLedger(directory, {
				phase: 'repair-trace-phase',
				session_id: 'repair-trace-session',
				task_id: 'repair-trace-task',
				reason: 'preserve the committed archive prefix',
			}),
		);
		expect(repaired.status).toBe('repaired_authority');
		expect(checkpointPayload(checkpoint(directory)).archive_prefix).toEqual(
			committedPrefix,
		);
	});

	test('rejects pre-cutover legacy membership without its registry marker (PC-2)', async () => {
		const directory = project('receipt-identity-legacy-registry-mismatch-');
		const payload = {
			memberships: [
				{
					trace_id: 'legacy-trace',
					entry_id: 'legacy-entry',
					session_id: 'legacy-session',
					phase: 'legacy-phase',
					critical: true,
					committed_at: new Date().toISOString(),
					membership_event_id: 'legacy-membership-event',
					grace_days: 7,
					exposure_kind: 'legacy_unknown',
					origin: 'legacy',
				},
			],
			empty_traces: [],
			cutover_completed: false,
			legacy_unverifiable: false,
			legacy_trace_registry: [],
			legacy_unverifiable_trace_ids: [],
			phase_lifecycle: [],
			repair_uncertainties: [],
			audit_tail: [],
		};
		const recordWithoutHash = {
			schema_version: 2,
			cutover_version: 1,
			seq: 1,
			prev_hash: 'GENESIS',
			event_id: 'legacy-checkpoint-event',
			timestamp: new Date().toISOString(),
			kind: 'checkpoint',
			payload,
		};
		fs.mkdirSync(path.dirname(journalPath(directory)), { recursive: true });
		fs.writeFileSync(
			journalPath(directory),
			`${JSON.stringify({
				...recordWithoutHash,
				hash: receiptRecordHash(recordWithoutHash),
			})}\n`,
		);

		let callbackCalled = false;
		await expect(
			withValidatedReceiptIdentity(directory, async () => {
				callbackCalled = true;
				return 'must not run';
			}),
		).rejects.toMatchObject({ code: 'store_corrupt' });
		expect(callbackCalled).toBe(false);
	});

	test('rejects archived rows when journal authority is missing', async () => {
		const directory = project('receipt-identity-missing-journal-');
		const membershipIdentity = await seedMembership(
			directory,
			'missing-journal-trace',
			'missing-journal-entry',
		);
		const membership = unwrap(
			await queryLiveMemberships(directory, {
				session_id: membershipIdentity.sessionId,
			}),
		).memberships[0];
		const archivePath = path.join(
			directory,
			'.swarm',
			'knowledge-receipts-v2-archive.jsonl',
		);
		fs.writeFileSync(archivePath, `${JSON.stringify(membership)}\n`);
		fs.rmSync(journalPath(directory));
		const archiveBytes = fs.readFileSync(archivePath);

		const write = await commitDisplayedMembership(directory, {
			trace_id: 'unrelated-new-trace',
			session_id: membershipIdentity.sessionId,
			phase: membershipIdentity.phase,
			entries: [{ entry_id: 'new-entry', critical: true }],
		});
		expect(write).toMatchObject({
			ok: false,
			code: 'store_corrupt',
			detail: 'receipt archive exists without journal authority',
		});
		expect(fs.existsSync(journalPath(directory))).toBe(false);
		expect(fs.readFileSync(archivePath)).toEqual(archiveBytes);

		let callbackCalled = false;
		await expect(
			withValidatedReceiptIdentity(directory, async () => {
				callbackCalled = true;
				return 'must not run';
			}),
		).rejects.toMatchObject({ code: 'store_corrupt' });
		expect(callbackCalled).toBe(false);
	});

	test('rethrows a callback exception without receipt-store reclassification', async () => {
		const directory = project('receipt-identity-callback-error-');
		await seedMembership(directory, 'callback-trace', 'callback-entry');
		const marker = new Error('savePlan callback failed');

		await expect(
			withValidatedReceiptIdentity(directory, async () => {
				throw marker;
			}),
		).rejects.toBe(marker);
	});
});
