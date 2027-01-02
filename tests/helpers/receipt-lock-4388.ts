/** Shared parts of the receipt lock recovery specs (#4388). */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadDatabaseCtor } from '../../src/db/sqlite-loader.js';
import {
	_internals,
	type ReceiptLedgerPaths,
	resolveReceiptLedgerPaths,
	withReceiptLedgerLock,
} from '../../src/hooks/knowledge-receipt-ledger-storage.js';
import { bunSpawn } from '../../src/utils/bun-compat.js';
import { createSafeTestDir } from './safe-test-dir.js';

export const LOCK = 'knowledge-receipts-v2.lock';
export const RIGHT = 'knowledge-receipts-v2.lock-recovery.db';
/** No process has this number: Linux and Windows numbers stay lower. */
export const DEAD_PID = 2_147_483_646;

export const original = { ..._internals };
const cleanups: Array<() => void | Promise<void>> = [];

export async function resetReceiptLockTest(): Promise<void> {
	Object.assign(_internals, original);
	while (cleanups.length > 0) await cleanups.pop()?.();
}

export interface LockProject {
	directory: string;
	paths: ReceiptLedgerPaths;
}

export function lockProject(): LockProject {
	const fixture = createSafeTestDir('receipt-lock-4388-');
	cleanups.push(fixture.cleanup);
	fs.mkdirSync(path.join(fixture.dir, '.git'));
	const paths = resolveReceiptLedgerPaths(fixture.dir);
	fs.mkdirSync(paths.swarmDir);
	// A slow computer must not use up the wait for the lock.
	_internals.lockTimeoutMs = 20_000;
	return { directory: fixture.dir, paths };
}

export function ownerRecord(
	paths: ReceiptLedgerPaths,
	token: string,
	pid: number,
): string {
	return `${JSON.stringify({
		owner_token: token,
		pid,
		created_at_ms: 1_700_000_000_000,
		root_identity: paths.root,
	})}\n`;
}

export function writeOwner(
	paths: ReceiptLedgerPaths,
	token: string,
	pid: number,
	file = paths.lockTarget,
): void {
	fs.writeFileSync(file, ownerRecord(paths, token, pid));
}

export const makeOld = (file: string): void =>
	fs.utimesSync(file, 1_700_000_000, 1_700_000_000);

export const listing = (paths: ReceiptLedgerPaths): string[] =>
	fs.readdirSync(paths.swarmDir).sort();

export function lockToken(paths: ReceiptLedgerPaths): string | null {
	if (!fs.existsSync(paths.lockTarget)) return null;
	return JSON.parse(fs.readFileSync(paths.lockTarget, 'utf8')).owner_token;
}

export function lockError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: injected lock failure`), { code });
}

export const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/** Hold the receipt lock in a real call until `release` is called. */
export async function holdLock(
	directory: string,
): Promise<{ release: () => Promise<void> }> {
	let open: () => void = () => undefined;
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	let call: Promise<void> | undefined;
	await new Promise<void>((resolve, reject) => {
		call = withReceiptLedgerLock(directory, async () => {
			resolve();
			await gate;
		});
		call.catch(reject);
	});
	return {
		release: async () => {
			open();
			await call;
		},
	};
}

/** Take the recovery right as another process would. Null when it is taken. */
export function holdRight(
	paths: ReceiptLedgerPaths,
): { release: () => void } | null {
	const db = new (loadDatabaseCtor())(path.join(paths.swarmDir, RIGHT));
	try {
		db.run('PRAGMA busy_timeout = 0');
		db.run('PRAGMA journal_mode = MEMORY');
		db.run('BEGIN IMMEDIATE');
	} catch {
		db.close();
		return null;
	}
	return {
		release: () => {
			db.run('ROLLBACK');
			db.close();
		},
	};
}

const CHILD = path.resolve(
	import.meta.dir,
	'../fixtures/receipt-lock-4388-child.ts',
);

/** Start a real process. Every one is stopped at the end of the test. */
export function startChild(...args: string[]): {
	pid: number;
	exited: Promise<number>;
	kill: () => Promise<void>;
} {
	const child = bunSpawn([process.execPath, CHILD, ...args], {
		cwd: path.resolve(import.meta.dir, '../..'),
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'inherit',
		timeout: 90_000,
	});
	const kill = async () => {
		child.kill('SIGKILL');
		await child.exited;
	};
	cleanups.push(kill);
	return { pid: child.pid as number, exited: child.exited, kill };
}
