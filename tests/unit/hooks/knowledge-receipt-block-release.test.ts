/**
 * Issue #4386, AC5: the architect can end the repair block of a session that has
 * ended, with a substantive reason, and the journal keeps an audit of it. Any
 * doubt about the end of the session refuses.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	_internals,
	commitEmptyRetrieval,
	commitGateReleaseBatch,
	recordPhaseCloseIntent,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { swarmState } from '../../../src/state.js';
import { repair_knowledge_receipt_ledger } from '../../../src/tools/repair-knowledge-receipt-ledger.js';
import {
	answerAs,
	damage,
	foreignBlocks,
	journalLines,
	showDamaged,
	showOpen,
} from '../../helpers/receipt-foreign-block-4386.js';
import {
	archiveText,
	closePhase,
	journalRecords,
	showChild,
} from '../../helpers/receipt-lane-child-4364.js';
import {
	advanceDays,
	archiveFiles,
	compact,
	receiptFile,
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';
import {
	completePhase,
	PHASE,
	phaseProject,
	receiptFiles,
	repair,
} from '../../helpers/receipt-repair-4364.js';

const OTHER = 'session-2';
const REASON = 'the laptop of this session was replaced in May';
const DAY_MS = 86_400_000;
const client = swarmState.opencodeClient;

let directory: string;
let lookups: unknown[];

/** Let the host answer a session lookup with `answer`. */
function host(answer: () => unknown): void {
	swarmState.opencodeClient = {
		session: {
			get: async (args: { path: unknown; query: unknown }) => {
				lookups.push({ path: args.path, query: args.query });
				return answer();
			},
		},
	} as never;
}

const activeDaysAgo = (days: number) => () => ({
	data: { time: { updated: _internals.nowMs() - days * DAY_MS } },
});
const notFound = () => ({ data: undefined, error: { name: 'NotFoundError' } });

const release = async (
	args: Record<string, unknown> = {},
	context: Record<string, unknown> = {},
): Promise<Record<string, unknown>> =>
	JSON.parse(
		String(
			await repair_knowledge_receipt_ledger.execute(
				{
					phase: PHASE,
					session_id: OTHER,
					reason: REASON,
					operation: 'release_ended_session',
					...args,
				} as never,
				{
					directory,
					sessionID: 'architect',
					agent: 'architect',
					...context,
				} as never,
			),
		),
	);

/** `OTHER` repaired the journal and made no recall after it. */
beforeEach(async () => {
	lookups = [];
	directory = phaseProject('receipt-4386-release-');
	await showDamaged(directory);
	damage(directory);
	unwrap(await repair(directory, { session_id: OTHER }));
	expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
});

afterEach(() => {
	swarmState.opencodeClient = client;
	closeAllProjectDbs();
	resetReceiptFixture();
});

describe('the block of an ended session (#4386)', () => {
	test('is released with an audit that compaction and a repair keep', async () => {
		host(activeDaysAgo(8));
		const result = await release({ phase: '1', reason: `  ${REASON} ` });
		const audit = {
			release_id: expect.stringMatching(/^repair-release:/),
			released_at: expect.any(String),
			released_by: 'architect',
			reason: REASON,
			evidence: expect.stringContaining('it had no known activity after 20'),
			session_id: OTHER,
			phase: PHASE,
			repair_id: expect.any(String),
		};
		expect(result).toMatchObject({ success: true, releases: [audit] });
		expect(result.message).toContain('also not if the session is opened again');
		expect(result.message).toContain(
			'Only a violation that a repair kept in the journal still needs a later answer "applied" or an authorized override',
		);
		expect(lookups).toEqual([{ path: { id: OTHER }, query: { directory } }]);
		expect(foreignBlocks(directory)).toEqual([]);
		expect(await completePhase(directory, OTHER)).toMatchObject({
			success: true,
		});

		// Released versions know this record and its payload, and no other key.
		const record = journalRecords(directory).find(
			(row) => row.kind === 'repair_uncertainty_cleared',
		);
		expect(Object.keys(record?.payload as object).sort()).toEqual([
			'cleared_by_event_id',
			'cleared_by_kind',
			'cleared_by_trace_id',
			'phase',
			'repair_id',
			'session_id',
		]);
		expect(record?.repair_releases).toEqual([audit]);

		_internals.maxJournalRecords = 1;
		await compact(directory);
		const [checkpoint] = journalRecords(directory);
		expect(checkpoint.kind).toBe('checkpoint');
		expect(checkpoint.repair_releases).toEqual([audit]);

		_internals.maxJournalRecords = 2_000;
		await showDamaged(directory);
		damage(directory);
		unwrap(await repair(directory, { session_id: 'third' }));
		expect(journalRecords(directory)[0].repair_releases).toEqual([audit]);
		expect(foreignBlocks(directory)).toEqual([`third/${PHASE}`]);
	});

	test('the audit keeps 500 characters of a longer reason, as the schema says', async () => {
		host(activeDaysAgo(8));
		const { reason } = repair_knowledge_receipt_ledger.args;
		expect(reason?.description).toContain('at most 500 characters');
		const text = 'the laptop was lost, '.repeat(90);
		const result = await release({ reason: text });
		expect(result).toMatchObject({
			releases: [{ reason: `${text.slice(0, 499)}…` }],
		});
	});

	test('a release ends only the named phase and session', async () => {
		const second = 'Phase 2: Billing';
		await showDamaged(directory);
		await showOpen(directory, OTHER, {
			trace_id: 'second',
			phase: second,
			phase_id: 2,
		});
		await showOpen(directory, 'session-3');
		damage(directory);
		unwrap(await repair(directory));
		expect(foreignBlocks(directory)).toHaveLength(3);
		host(activeDaysAgo(8));
		// The block of phase 1 is from now, so only the time of the host counts.
		expect(await release()).toMatchObject({ success: true });
		expect(foreignBlocks(directory)).toEqual([
			`${OTHER}/${second}`,
			`session-3/${PHASE}`,
		]);
	});

	test('the journal keeps the newest releases up to a limit', async () => {
		Object.assign(_internals, { maxRepairReleases: 2 });
		host(activeDaysAgo(8));
		for (const session_id of [OTHER, 'session-3', 'session-4']) {
			if (session_id !== OTHER) {
				await showDamaged(directory);
				await showOpen(directory, session_id);
				damage(directory);
				unwrap(await repair(directory));
			}
			expect(await release({ session_id })).toMatchObject({ success: true });
		}
		_internals.maxJournalRecords = 1;
		await compact(directory);
		expect(journalRecords(directory)[0].repair_releases).toMatchObject([
			{ session_id: 'session-3' },
			{ session_id: 'session-4' },
		]);
	});

	for (const error of [
		{ name: 'NotFoundError' },
		{ _tag: 'SessionNotFoundError' },
	]) {
		test(`a session that the host does not know waits too: ${JSON.stringify(error)}`, async () => {
			host(() => ({ data: null, error }));
			advanceDays(6);
			const early = await release();
			expect(early).toMatchObject({ success: false });
			expect(JSON.stringify(early)).toContain('OpenCode does not know it');
			advanceDays(2);
			expect(await release()).toMatchObject({
				success: true,
				releases: [
					{ evidence: expect.stringContaining('OpenCode does not know it') },
				],
			});
		});
	}
});

/** The next call moves every answered row above one day of age to the archive. */
const archiveRecentRows = () =>
	Object.assign(_internals, {
		journalHighBytes: 1,
		journalLowBytes: 1,
		pressureRerunBytes: 0,
	});

describe('a release that is refused changes nothing (#4386)', () => {
	const refused = async (
		text: string,
		args?: Record<string, unknown>,
		context?: Record<string, unknown>,
	): Promise<void> => {
		const before = receiptFiles(directory);
		const result = await release(args, context);
		expect(result.success).toBe(false);
		expect(JSON.stringify(result)).toContain(text);
		expect(receiptFiles(directory)).toEqual(before);
		expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
	};

	test('a session with activity in the last 7 days', async () => {
		host(activeDaysAgo(6.9));
		await refused('does not count as ended');
		await refused('its last known activity was at 20');
	});

	test('a session whose receipts are newer than the time of the host', async () => {
		advanceDays(30);
		await showOpen(directory, OTHER, { trace_id: 'alive' });
		for (const answer of [activeDaysAgo(20), notFound]) {
			host(answer);
			await refused('does not count as ended');
		}
	});

	for (const { name, prepare, archivedBefore } of [
		{
			name: 'live',
			prepare: async () => {},
			archivedBefore: false,
		},
		{
			name: 'archived',
			prepare: async () => {
				archiveRecentRows();
				await compact(directory);
			},
			archivedBefore: true,
		},
		{
			name: 'archived by the release call itself',
			prepare: async () => archiveRecentRows(),
			archivedBefore: false,
		},
	]) {
		test(`a session whose newest receipt is ${name}`, async () => {
			const isArchived = () => archiveText(directory).includes('"late"');
			advanceDays(20);
			const active = new Date(_internals.nowMs()).toISOString().slice(0, 16);
			await showOpen(directory, OTHER, {
				trace_id: 'late',
				entries: [{ entry_id: 'entry', critical: false }],
			});
			await answerAs(directory, OTHER, 'late');
			advanceDays(2);
			await prepare();
			expect(isArchived()).toBe(archivedBefore);
			for (const answer of [notFound, activeDaysAgo(22)]) {
				host(answer);
				const result = await release();
				expect(result.success).toBe(false);
				expect(JSON.stringify(result)).toContain(
					`its last known activity was at ${active}`,
				);
			}
			expect(isArchived()).toBe(name !== 'live');
			expect(foreignBlocks(directory)).toEqual([`${OTHER}/${PHASE}`]);
			advanceDays(6);
			expect(await release()).toMatchObject({ success: true });
		});
	}

	const later = { phase: 'Phase 9: Later', phase_id: 9 };
	const old = { trace_id: 'old', session_id: OTHER };
	const act: Record<string, () => Promise<unknown>> = {
		'an answer to an old receipt': () => answerAs(directory, OTHER, 'old'),
		'an application marker': async () =>
			expect(
				unwrap(
					await _internals.commitApplicationMarkerBatch(directory, {
						...old,
						items: [{ entry_id: 'entry', outcome: 'applied' }],
					}),
				).committed,
			).toHaveLength(1),
		'a gate release': async () =>
			expect(
				unwrap(
					await commitGateReleaseBatch(directory, {
						...old,
						items: [{ entry_id: 'entry', reason: 'stale' }],
					}),
				).committed,
			).toHaveLength(1),
		'an empty recall': async () =>
			unwrap(
				await commitEmptyRetrieval(directory, {
					trace_id: 'nothing',
					session_id: OTHER,
					exposure_kind: 'architect_directive',
				}),
			),
		'a started phase close': async () =>
			unwrap(await recordPhaseCloseIntent(directory, later.phase, OTHER)),
		'a phase close': () => closePhase(directory, OTHER, later.phase, 9),
	};
	for (const [name, run] of Object.entries(act)) {
		test(`a session whose newest activity is ${name}`, async () => {
			const entries = [{ entry_id: 'entry', critical: false }];
			await showOpen(directory, OTHER, { trace_id: 'old', entries });
			advanceDays(1);
			// A later row with an older answer must not hide the newest time.
			await showOpen(directory, OTHER, { trace_id: 'next', entries });
			await answerAs(directory, OTHER, 'next');
			advanceDays(19);
			const active = new Date(_internals.nowMs()).toISOString().slice(0, 16);
			await run();
			advanceDays(2);
			host(notFound);
			for (const prepare of [() => {}, archiveRecentRows]) {
				prepare();
				const result = await release();
				expect(result.success).toBe(false);
				expect(JSON.stringify(result)).toContain(
					`its last known activity was at ${active}`,
				);
			}
			expect(archiveText(directory)).toContain('"next"');
		});
	}

	test('but a phase close by the parent is no activity of the session', async () => {
		await showChild(directory, OTHER, 'architect', later);
		advanceDays(20);
		await closePhase(directory, 'architect', later.phase, 9);
		expect(journalLines(directory).join()).toContain('parent-close:');
		advanceDays(1);
		host(notFound);
		expect(await release()).toMatchObject({ success: true });
	});

	test('an archive file that cannot be read', async () => {
		await showOpen(directory, OTHER, {
			trace_id: 'late',
			entries: [{ entry_id: 'entry', critical: false }],
		});
		await answerAs(directory, OTHER, 'late');
		advanceDays(30);
		_internals.maxJournalRecords = 1;
		await compact(directory);
		const [archive] = archiveFiles(directory);
		const file = receiptFile(directory, archive);
		const bytes = fs.readFileSync(file);
		fs.writeFileSync(file, `#${bytes.toString('utf8').slice(1)}`);
		host(activeDaysAgo(20));
		await refused('store_corrupt');
		fs.writeFileSync(file, bytes);
		expect(await release()).toMatchObject({ success: true });
	});

	test('no clear answer of the host', async () => {
		advanceDays(30);
		for (const answer of [
			() => ({ data: null }),
			() => undefined,
			() => ({ data: { time: {} } }),
			() => ({ data: null, error: { name: 'UnknownError' } }),
			() => ({ data: null, error: 'NotFoundError' }),
			() => new Promise(() => {}),
			() => {
				throw new Error('offline');
			},
		]) {
			host(answer);
			await refused('OpenCode gave no clear answer');
		}
		swarmState.opencodeClient = null;
		await refused('no connection to OpenCode');
	});

	test('a wrong request', async () => {
		host(activeDaysAgo(8));
		await refused('substantive reason', { reason: 'unknown' });
		await refused('substantive reason', { reason: 'too short' });
		await refused('cannot release its own', { session_id: 'architect' });
		await refused('no repair block for this phase', { phase: 'Phase 2' });
		await refused('no repair block for this phase', {
			session_id: 'session-3',
		});
		await refused('ARCHITECT_ONLY', {}, { agent: 'coder' });
		await refused('RELEASE_SESSION_REQUIRED', {}, { sessionID: undefined });
		await refused('RELEASE_TASK_ID_NOT_SUPPORTED', { task_id: '1.1' });
		// Without the operation the old rule stays.
		await refused('SESSION_MISMATCH', { operation: undefined });
		expect(journalLines(directory).join()).not.toContain('repair_releases');
	});
});
