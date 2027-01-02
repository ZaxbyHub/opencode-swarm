/**
 * Real processes for the receipt lock recovery specs (#4388).
 *
 *   hold <dir> <ready>                 take the receipt lock and keep it
 *   recover <dir> <ready> <step>       stop inside a recovery, `before-move` or
 *                                      `after-move` of the lock file
 *   work <dir> <out> <ms> <death>      commit receipts for this time; `death` is
 *                                      `none`, `in-lock` or `in-recovery`
 *
 * The time limits the work on a slow computer. But a worker first gets one
 * accepted receipt, and an `in-lock` worker goes on until it dies.
 *
 * `work` writes `ack <trace>` for every accepted receipt and `overlap ...` when
 * two processes have the lock together. The parent stops the other modes.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { commitDisplayedMembership } from '../../src/hooks/knowledge-receipt-ledger.js';
import {
	_internals,
	withReceiptLedgerLock,
} from '../../src/hooks/knowledge-receipt-ledger-storage.js';

const [mode, directory, file, ...rest] = process.argv.slice(2) as [
	string,
	string,
	string,
	...string[],
];
// Nothing may stay when the parent is gone.
setTimeout(() => process.exit(97), 90_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const die = () => process.kill(process.pid, 'SIGKILL');
const forever = new Promise<never>(() => undefined);

async function stop(): Promise<never> {
	fs.writeFileSync(`${file}.part`, String(process.pid));
	fs.renameSync(`${file}.part`, file);
	return await forever;
}

const report = (line: string) => fs.appendFileSync(file, `${line}\n`);

/** An independent record of the one holder. It is not part of the lock. */
async function checkOnlyHolder(round: number, death: string) {
	const witness = path.join(directory, 'holder');
	const mine = `${process.pid}`;
	if (fs.existsSync(witness)) {
		const other = fs.readFileSync(witness, 'utf8');
		if (await original.isProcessAlive(Number(other))) {
			report(`overlap ${mine} entered while ${other} works`);
		}
	}
	fs.writeFileSync(witness, mine);
	// Longer than the wait of other calls, so that they can come in.
	await sleep(Math.random() * 60);
	const now = fs.existsSync(witness) ? fs.readFileSync(witness, 'utf8') : '';
	if (now !== mine) report(`overlap ${mine} found ${now || 'nothing'}`);
	if (death === 'in-lock' && round >= 1) die();
	fs.rmSync(witness, { force: true, maxRetries: 5, retryDelay: 20 });
}

const original = { ..._internals };

if (mode === 'hold') {
	await withReceiptLedgerLock(directory, stop);
} else if (mode === 'recover') {
	if (rest[0] === 'before-move') _internals.rename = stop;
	else _internals.afterRecoveryRename = stop;
	await withReceiptLedgerLock(directory, async () => undefined);
} else if (mode === 'work') {
	const end = performance.now() + Number(rest[0]);
	const death = rest[1] as string;
	// The normal 500 ms can be too short for every round on a busy computer.
	_internals.lockTimeoutMs = 20_000;
	// Give other processes time between the look at an owner and the next step.
	_internals.isProcessAlive = async (pid) => {
		const alive = await original.isProcessAlive(pid);
		await sleep(Math.random() * 10);
		return alive;
	};
	if (death === 'in-recovery') {
		_internals.afterRecoveryRename = async () => {
			die();
			await forever;
		};
	}
	let accepted = 0;
	for (
		let round = 0;
		death === 'in-lock' || accepted === 0 || performance.now() < end;
		round++
	) {
		try {
			await withReceiptLedgerLock(directory, () =>
				checkOnlyHolder(round, death),
			);
		} catch (error) {
			// The lock was not free in time. Nothing was accepted.
			if ((error as { code?: string }).code !== 'lock_timeout') throw error;
		}
		const trace = `trace-${process.pid}-${round}`;
		const result = await commitDisplayedMembership(directory, {
			trace_id: trace,
			session_id: 'architect',
			exposure_kind: 'delegate_directive',
			entries: [{ entry_id: 'entry', critical: false }],
		});
		if (result.ok) {
			accepted += 1;
			report(`ack ${trace}`);
		} else if (result.code !== 'lock_timeout') {
			throw new Error(JSON.stringify(result));
		}
	}
}
process.exit(0);
