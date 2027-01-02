import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals } from '../../../src/evidence/authenticated-file.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import {
	authenticatedFileTs,
	runLockChildSync,
	writeLockChild,
} from '../../helpers/stage-b-lock-fixtures.js';

// #4240 R49: the binding lock is a per-binding SQLite `BEGIN IMMEDIATE` write
// transaction held through the writer body. Recovery is not a racy protocol: the
// OS releases the lock when the holder's process exits, so a crashed writer's
// lock is auto-released and the next writer acquires without any steal/put-back.
// These tests prove the transaction is held through the body, that contention is
// reported as busy (null) rather than an error, and that a crashed holder's lock
// is released. The admission legs live in
// authenticated-file-lock-interleaving.test.ts; both stay under the FR-006
// 500-line cap.

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

describe('#4240 R49 — held transaction and busy contention', () => {
	test('the transaction is open through the body and a contender sees busy', () => {
		const { configDir, cleanup } = createIsolatedTestEnv();
		cleanups.push(cleanup);
		const id = 'hold-body';

		const db = _internals.tryAcquireBindingLock(id);
		expect(db).not.toBeNull();
		// The write transaction is open — this is the lock held through the body.
		expect(db!.inTransaction).toBe(true);

		// A second writer on the same database is busy, not an error.
		expect(_internals.tryAcquireBindingLock(id)).toBeNull();

		_internals.releaseBindingLock(db!);
		// After rollback + close the lock is free again.
		const again = _internals.tryAcquireBindingLock(id);
		expect(again).not.toBeNull();
		if (again) _internals.releaseBindingLock(again);
	});

	test('a contended wrapper retries and is admitted once the holder releases', async () => {
		const { configDir, cleanup } = createIsolatedTestEnv();
		cleanups.push(cleanup);
		const id = 'retry-admit';

		const db = _internals.tryAcquireBindingLock(id);
		expect(db).not.toBeNull();

		let entered = false;
		const promise = _internals.withBindingLock(id, async () => {
			entered = true;
			return 'ok';
		});
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(entered).toBe(false); // still blocked on the held transaction

		_internals.releaseBindingLock(db!);
		expect(await promise).toBe('ok');
		expect(entered).toBe(true);
	});
});

describe('#4240 R49 — crash recovery via process exit', () => {
	test('a holder that exits without releasing frees the lock for the next writer', () => {
		const { configDir, cleanup } = createIsolatedTestEnv();
		cleanups.push(cleanup);
		const id = 'crash-exit';
		const afTs = authenticatedFileTs();
		// The child acquires the lock, then exits WITHOUT rolling back — a crash.
		const childBody = [
			`import { _internals } from ${JSON.stringify(afTs)};`,
			`const db = _internals.tryAcquireBindingLock(process.argv[2]);`,
			`if (!db) { process.stderr.write('CHILD-NO-LOCK\\n'); process.exit(2); }`,
			`process.stdout.write('CHILD-ACQUIRED\\n');`,
			`process.exit(0);`,
		].join('\n');
		const childFile = writeLockChild(configDir, 'crash-child.ts', childBody);

		const r = runLockChildSync(childFile, [id]);
		expect(r.status).toBe(0);
		expect(r.stdout).toContain('CHILD-ACQUIRED');

		// The OS released the crashed holder's lock; the parent acquires cleanly.
		const db = _internals.tryAcquireBindingLock(id);
		expect(db).not.toBeNull();
		expect(db!.inTransaction).toBe(true);
		if (db) _internals.releaseBindingLock(db);
	});

	test('the lock database file is stable and never unlinked as recovery', () => {
		const { cleanup } = createIsolatedTestEnv();
		cleanups.push(cleanup);
		const id = 'stable-path';
		const dbPath = _internals.lockDbPath(id);
		expect(
			dbPath.endsWith(path.join('stage-b-evidence-locks', `${id}.lockdb`)),
		).toBe(true);

		const db = _internals.tryAcquireBindingLock(id);
		expect(db).not.toBeNull();
		expect(fs.existsSync(dbPath)).toBe(true);
		_internals.releaseBindingLock(db!);
		// The file persists — it is never renamed or unlinked as recovery.
		expect(fs.existsSync(dbPath)).toBe(true);
	});
});
