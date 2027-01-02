/**
 * #4388 AC2: several real processes commit receipts while others are killed
 * with the receipt lock or inside its recovery. No two processes may have the
 * lock together, and every accepted receipt must stay.
 */
import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	withReceiptLedgerLock,
} from '../../../src/hooks/knowledge-receipt-ledger-storage.js';
import {
	listing,
	lockProject,
	lockToken,
	RIGHT,
	resetReceiptLockTest,
	startChild,
} from '../../helpers/receipt-lock-4388.js';
import { waitFor } from '../../helpers/wait-for.js';

afterEach(resetReceiptLockTest);

const DEATHS = ['none', 'none', 'none', 'in-lock', 'in-lock', 'in-recovery'];
const ROUNDS = 12;

test('processes that are killed never cost a receipt or the order', async () => {
	const { directory, paths } = lockProject();
	const ready = path.join(directory, 'ready');
	const holder = startChild('hold', directory, ready);
	await waitFor(() => fs.existsSync(ready), 60_000, 'the first holder');
	await holder.kill();
	expect(lockToken(paths)).not.toBeNull();

	const lines: string[] = [];
	for (let wave = 0; wave < 3; wave++) {
		const workers = DEATHS.map((death, index) => {
			const out = path.join(directory, `out-${wave}-${index}`);
			return {
				death,
				out,
				child: startChild('work', directory, out, String(ROUNDS), death),
			};
		});
		for (const { death, out, child } of workers) {
			const code = await child.exited;
			const text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
			const own = text.split('\n').filter(Boolean);
			if (death === 'none') {
				expect(code).toBe(0);
				expect(own.length).toBeGreaterThan(0);
			}
			if (death === 'in-lock') expect(code).not.toBe(0);
			lines.push(...own);
		}
	}

	expect(lines.filter((line) => line.startsWith('overlap'))).toEqual([]);
	const journal = fs.readFileSync(paths.journal, 'utf8');
	const lost = lines
		.map((line) => `"${line.replace(/^ack /, '')}"`)
		.filter((trace) => !journal.includes(trace));
	expect(lost).toEqual([]);

	_internals.uninitializedLockStaleMs = 0;
	await withReceiptLedgerLock(directory, async () => undefined);
	expect(
		listing(paths).filter((name) => !/\.(jsonl|json)$/.test(name)),
	).toEqual([RIGHT]);
}, 120_000);
