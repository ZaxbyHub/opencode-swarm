import * as fs from 'node:fs';
import * as path from 'node:path';
import * as archive from '../../src/hooks/knowledge-receipt-archive.js';
import {
	_internals,
	type CommitDisplayedMembershipInput,
	commitDisplayedMembership,
	commitPhaseClosed,
	compactKnowledgeReceiptLedger,
	type ReceiptMembership,
	validateAndCommitTerminalBatch,
} from '../../src/hooks/knowledge-receipt-ledger.js';
import { listReceiptArchiveFileNames } from '../../src/hooks/knowledge-receipt-ledger-storage.js';
import { createIsolatedTestEnv } from './isolated-test-env.js';
import { createSafeTestDir } from './safe-test-dir.js';

const DAY_MS = 86_400_000;
const cleanups: Array<() => void> = [];
const ledgerDefaults = { ..._internals };
const archiveDefaults = { ...archive._internals };

/** Restore every seam and delete the projects of the finished test. */
export function resetReceiptFixture(): void {
	Object.assign(_internals, ledgerDefaults);
	Object.assign(archive._internals, archiveDefaults);
	while (cleanups.length > 0) cleanups.pop()?.();
}

/** A project whose home, data, cache and config folders are empty ones. */
export function receiptProject(prefix: string): string {
	cleanups.push(createIsolatedTestEnv().cleanup);
	const fixture = createSafeTestDir(prefix);
	cleanups.push(fixture.cleanup);
	fs.mkdirSync(path.join(fixture.dir, '.git'));
	return fixture.dir;
}

export function unwrap<T extends { ok: boolean }>(
	result: T,
): Extract<T, { ok: true }> {
	if (!result.ok) throw new Error(JSON.stringify(result));
	return result as Extract<T, { ok: true }>;
}

export function advanceDays(days: number): void {
	const base = _internals.nowMs();
	_internals.nowMs = () => base + days * DAY_MS;
}

export const receiptFile = (directory: string, name: string): string =>
	path.join(directory, '.swarm', name);

export const JOURNAL = 'knowledge-receipts-v2.jsonl';

export const archiveFiles = (directory: string): string[] =>
	listReceiptArchiveFileNames(path.join(directory, '.swarm'));

/** Commit one trace with one entry unless `entries` is given. */
export async function show(
	directory: string,
	input: Partial<CommitDisplayedMembershipInput> & { trace_id: string },
): Promise<ReceiptMembership[]> {
	return unwrap(
		await commitDisplayedMembership(directory, {
			session_id: 'architect',
			exposure_kind: 'delegate_directive',
			entries: [{ entry_id: 'entry', critical: false }],
			...input,
		}),
	).memberships;
}

/** Show, answer and close one phase per round, so each round archives one row. */
export async function archiveRounds(
	directory: string,
	from: number,
	to: number,
): Promise<void> {
	for (let round = from; round < to; round++) {
		const trace_id = `trace-${round}`;
		await show(directory, {
			trace_id,
			phase: `phase-${round}`,
			grace_days: 0,
		});
		unwrap(
			await validateAndCommitTerminalBatch(directory, {
				trace_id,
				session_id: 'architect',
				items: [{ entry_id: 'entry', outcome: 'applied' }],
			}),
		);
		unwrap(await commitPhaseClosed(directory, `phase-${round}`, 'architect'));
	}
}

export const compact = async (directory: string): Promise<void> => {
	unwrap(await compactKnowledgeReceiptLedger(directory));
};
