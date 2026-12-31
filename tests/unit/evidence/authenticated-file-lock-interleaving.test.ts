import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals } from '../../../src/evidence/authenticated-file.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import {
	authenticatedFileTs,
	awaitChildExit,
	spawnLockChild,
	terminateChild,
	waitFor,
	writeLockChild,
} from '../../helpers/stage-b-lock-fixtures.js';

// #4240 R49: the binding lock is a per-binding SQLite `BEGIN IMMEDIATE` write
// transaction held through the writer body. There is no check-then-rename window
// for a stale observer to slip through: while a holder's transaction is open,
// every other writer's `BEGIN IMMEDIATE` is busy, so no second body can enter.
// These tests drive the real wrappers (async and sync) and prove mutual
// exclusion plus admission-after-release. The crash-recovery and held-through-
// body legs live in authenticated-file-lock-recovery.test.ts; both stay under
// the FR-006 500-line cap.

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

describe('#4240 R49 — held-transaction admission (async)', () => {
	test('a contender cannot enter while the holder body runs; it enters after release', async () => {
		const { cleanup } = createIsolatedTestEnv();
		cleanups.push(cleanup);
		const id = 'admit-async';

		let releaseC: () => void = () => {};
		const cGate = new Promise<void>((resolve) => {
			releaseC = resolve;
		});
		let active = 0;
		let maxActive = 0;
		let cEntered = false;
		const settle = (): void => {
			active--;
		};
		const cPromise = _internals.withBindingLock(id, async () => {
			cEntered = true;
			active++;
			maxActive = Math.max(maxActive, active);
			await cGate;
			settle();
			return 'C';
		});
		await waitFor(() => cEntered);

		// B and D attempt while C's body holds the transaction.
		let bEntered = false;
		let dEntered = false;
		const bPromise = _internals.withBindingLock(id, async () => {
			bEntered = true;
			active++;
			maxActive = Math.max(maxActive, active);
			settle();
			return 'B';
		});
		const dPromise = _internals.withBindingLock(id, async () => {
			dEntered = true;
			active++;
			maxActive = Math.max(maxActive, active);
			settle();
			return 'D';
		});
		await new Promise((resolve) => setTimeout(resolve, 250));

		// Neither contender entered while C holds the lock; only C is active.
		expect(bEntered).toBe(false);
		expect(dEntered).toBe(false);
		expect(maxActive).toBe(1);

		releaseC();
		await cPromise;
		await bPromise;
		await dPromise;

		// After C releases, both contenders are admitted — but never concurrently.
		expect(bEntered).toBe(true);
		expect(dEntered).toBe(true);
		expect(maxActive).toBe(1);
	});
});

describe('#4240 R49 — held-transaction admission (sync)', () => {
	test('a child sync wrapper blocks while the parent holds, enters after release', async () => {
		const { configDir, cleanup } = createIsolatedTestEnv();
		cleanups.push(cleanup);
		const id = 'admit-sync';
		const marker = path.join(configDir, 'body.marker');
		const afTs = authenticatedFileTs();
		const childBody = [
			`import * as fs from 'node:fs';`,
			`import { _internals } from ${JSON.stringify(afTs)};`,
			`const id = process.argv[2];`,
			`const marker = process.argv[3];`,
			`fs.writeFileSync(marker + '.started', '1');`,
			`_internals.withBindingLockSync(id, () => {`,
			`\tfs.writeFileSync(marker, '1');`,
			`});`,
		].join('\n');
		const childFile = writeLockChild(configDir, 'sync-child.ts', childBody);

		// Parent holds the transaction.
		const db = _internals.tryAcquireBindingLock(id);
		expect(db).not.toBeNull();

		const child = spawnLockChild(childFile, [id, marker], 10_000);
		try {
			await waitFor(() => fs.existsSync(marker + '.started'));
			// Give the child a moment to reach the wrapper's blocking wait, then
			// confirm its body has NOT run — it is blocked on the lock the parent
			// holds.
			await new Promise((resolve) => setTimeout(resolve, 75));
			expect(fs.existsSync(marker)).toBe(false);

			_internals.releaseBindingLock(db!);
			const exited = await awaitChildExit(child, 5_000);
			expect(exited).toBe(true);
			// After release the child's body runs.
			expect(fs.existsSync(marker)).toBe(true);
		} finally {
			// Guarantee the child is killed AND reaped on every path — success,
			// assertion failure, timeout, or spawn error — before the isolated dir
			// cleanup runs.
			await terminateChild(child);
		}
	});
});
