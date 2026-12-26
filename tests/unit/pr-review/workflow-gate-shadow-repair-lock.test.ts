import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from 'bun:test';
import {
	existsSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { getProjectDb } from '../../../src/db/project-db.js';
import {
	_test_exports,
	activatePrWorkflow,
	readPrWorkflowGateState,
} from '../../../src/hooks/pr-workflow-gate.js';
import {
	MAX_TRACKED_SESSIONS,
	withSessionStateMutation,
	workflowGateStateLockRelativePath,
	workflowGateStatePath,
} from '../../../src/pr-review/persistence.js';
import {
	SESSION_ID,
	setupPrWorkflowGateFixtures,
	teardownPrWorkflowGateFixtures,
	tempDir,
} from '../hooks/pr-workflow-gate.test-fixtures.js';

const STALE_SHADOW = '{"stale":true}';
const originalIsProcessAlive = _test_exports.isProcessAlive;
const originalOpenLock = _test_exports.openSessionStateLock;
const originalRemoveLock = _test_exports.removeSessionStateLock;
let errorLog: Mock<typeof console.error>;
let statSpy: { mockRestore(): void } | undefined;

function shadowPath(): string {
	return workflowGateStatePath(tempDir, SESSION_ID);
}

function lockPath(): string {
	return path.join(
		tempDir,
		'.swarm',
		workflowGateStateLockRelativePath(SESSION_ID),
	);
}

function writeLock(): void {
	writeFileSync(
		lockPath(),
		JSON.stringify({
			ownerToken: 'other-holder',
			pid: process.pid,
			createdAtMs: 1,
		}),
	);
}

function failLockWrite(code: string): void {
	_test_exports.beforeSessionStateLockWrite = async () => {
		_test_exports.beforeSessionStateLockWrite = undefined;
		throw Object.assign(new Error(`${code}: injected`), { code });
	};
}

/** Fails the first `failures` calls of one lock-file step; counts all calls. */
function failLockStep(
	step: 'openSessionStateLock' | 'removeSessionStateLock',
	code: string,
	failures: number,
): () => number {
	let calls = 0;
	const failOrPass = () => {
		calls += 1;
		if (calls > failures) return;
		throw Object.assign(new Error(`${code}: injected ${step}`), { code });
	};
	if (step === 'openSessionStateLock') {
		_test_exports.openSessionStateLock = async (target) => {
			failOrPass();
			return originalOpenLock(target);
		};
	} else {
		_test_exports.removeSessionStateLock = async (target) => {
			failOrPass();
			return originalRemoveLock(target);
		};
	}
	return () => calls;
}

function mutate(sessionID = SESSION_ID): Promise<string> {
	return withSessionStateMutation(tempDir, sessionID, async () => 'ran');
}

beforeEach(async () => {
	setupPrWorkflowGateFixtures();
	errorLog = spyOn(console, 'error').mockImplementation(() => {});
	await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
	writeFileSync(shadowPath(), STALE_SHADOW);
});
afterEach(async () => {
	statSpy?.mockRestore();
	statSpy = undefined;
	_test_exports.beforeSessionStateLockWrite = undefined;
	_test_exports.isProcessAlive = originalIsProcessAlive;
	_test_exports.openSessionStateLock = originalOpenLock;
	_test_exports.removeSessionStateLock = originalRemoveLock;
	errorLog.mockRestore();
	await teardownPrWorkflowGateFixtures();
});

describe('PR workflow shadow repair takes the session mutation lock (#2973)', () => {
	test('a read under a live holder returns the authority and leaves the shadow alone', async () => {
		writeLock();

		const state = await readPrWorkflowGateState(tempDir, SESSION_ID);

		expect(state?.mode).toBe('PR_FEEDBACK');
		expect(readFileSync(shadowPath(), 'utf8')).toBe(STALE_SHADOW);
		expect(JSON.parse(readFileSync(lockPath(), 'utf8')).ownerToken).toBe(
			'other-holder',
		);
		expect(errorLog).not.toHaveBeenCalled();
	});

	test('a read reclaims the lock of a dead holder and repairs', async () => {
		_test_exports.isProcessAlive = () => false;
		writeLock();

		const state = await readPrWorkflowGateState(tempDir, SESSION_ID);

		expect(JSON.parse(readFileSync(shadowPath(), 'utf8'))).toEqual(
			JSON.parse(JSON.stringify(state)),
		);
		expect(existsSync(lockPath())).toBe(false);
	});

	test('a read from inside the lock neither waits for itself nor repairs', async () => {
		await withSessionStateMutation(tempDir, SESSION_ID, async () => {
			// The in-process queue must be enough: the lock file is briefly absent
			// between two queued mutations.
			rmSync(lockPath());
			const state = await readPrWorkflowGateState(tempDir, SESSION_ID);
			expect(state?.mode).toBe('PR_FEEDBACK');
			expect(readFileSync(shadowPath(), 'utf8')).toBe(STALE_SHADOW);
		});

		await readPrWorkflowGateState(tempDir, SESSION_ID);
		expect(readFileSync(shadowPath(), 'utf8')).not.toBe(STALE_SHADOW);
	});

	test('a repair publishes the row it reads under the lock, not the one it read before', async () => {
		_test_exports.beforeSessionStateLockWrite = async () => {
			getProjectDb(tempDir).run(
				`UPDATE coordination_state
				 SET revision = revision + 1, generation = generation + 1,
				     payload = json_set(payload, '$.revision', generation + 1)
				 WHERE namespace LIKE 'pr-workflow.state:%'`,
			);
		};

		const before = await readPrWorkflowGateState(tempDir, SESSION_ID);

		expect(before?.revision).toBe(1);
		expect(JSON.parse(readFileSync(shadowPath(), 'utf8')).revision).toBe(2);
	});

	test('a row deleted before the lock is taken does not get its shadow back', async () => {
		_test_exports.beforeSessionStateLockWrite = async () => {
			getProjectDb(tempDir).run(
				"DELETE FROM coordination_state WHERE namespace LIKE 'pr-workflow.state:%'",
			);
			rmSync(shadowPath());
		};

		await readPrWorkflowGateState(tempDir, SESSION_ID);

		expect(existsSync(shadowPath())).toBe(false);
	});
});

/** Fails the first `failures` identity reads of open file handles. */
async function failHandleStats(failures: number): Promise<() => number> {
	const probe = await fsp.open(shadowPath(), 'r');
	const prototype = Object.getPrototypeOf(probe);
	await probe.close();
	const original = prototype.stat;
	let failed = 0;
	statSpy = spyOn(prototype, 'stat').mockImplementation(function (
		this: unknown,
		...args: unknown[]
	) {
		if (failed >= failures) return original.apply(this, args);
		failed += 1;
		return Promise.reject(new Error('injected stat failure'));
	});
	return () => failed;
}

describe('a failed lock write does not leave a lock behind', () => {
	test('a failed identity read of the new lock file is repeated before the handle closes', async () => {
		const failed = await failHandleStats(1);

		await expect(
			withSessionStateMutation(tempDir, SESSION_ID, async () => 'ran'),
		).rejects.toThrow('injected stat failure');

		expect(failed()).toBe(1);
		expect(existsSync(lockPath())).toBe(false);
	});

	test('a lock file that no identity read can prove ours is left alone', async () => {
		const failed = await failHandleStats(2);

		await expect(
			withSessionStateMutation(tempDir, SESSION_ID, async () => 'ran'),
		).rejects.toThrow('injected stat failure');

		expect(failed()).toBe(2);
		expect(readFileSync(lockPath(), 'utf8')).toBe('');
	});

	test.each([
		'EPERM',
		'EBUSY',
	])('a read that meets %s returns the state, and a mutation then succeeds', async (code) => {
		failLockWrite(code);

		const state = await readPrWorkflowGateState(tempDir, SESSION_ID);

		expect(state?.mode).toBe('PR_FEEDBACK');
		expect(String(errorLog.mock.calls[0]?.[0])).toContain(code);
		expect(existsSync(lockPath())).toBe(false);
		expect(
			await withSessionStateMutation(tempDir, SESSION_ID, async () => 'ran'),
		).toBe('ran');
	});

	test('a mutation reports the specific error, and the next one succeeds', async () => {
		failLockWrite('EBUSY');

		await expect(
			withSessionStateMutation(tempDir, SESSION_ID, async () => 'ran'),
		).rejects.toThrow('EBUSY: injected');

		expect(existsSync(lockPath())).toBe(false);
		expect(
			await withSessionStateMutation(tempDir, SESSION_ID, async () => 'ran'),
		).toBe('ran');
	});

	test('a lock file that another process put in place is kept', async () => {
		_test_exports.beforeSessionStateLockWrite = async () => {
			_test_exports.beforeSessionStateLockWrite = undefined;
			// The original stays on disk, so the replacement has another inode.
			await fsp.rename(lockPath(), `${lockPath()}.moved`);
			writeLock();
		};

		await expect(
			withSessionStateMutation(tempDir, SESSION_ID, async () => 'ran'),
		).rejects.toThrow('state mutation lock changed or escaped .swarm');

		expect(JSON.parse(readFileSync(lockPath(), 'utf8')).ownerToken).toBe(
			'other-holder',
		);
	});
});

// Windows reports EPERM or EBUSY for a lock file that another process deletes or
// has open. Previous code retried only EEXIST, so a mutation failed at once.
describe('a busy lock file — regression: EPERM and EBUSY are contention (ROOT-003, #4315)', () => {
	test.each([
		'EPERM',
		'EBUSY',
	])('a mutation retries an open that fails with %s', async (code) => {
		const opens = failLockStep('openSessionStateLock', code, 2);

		expect(await mutate()).toBe('ran');

		expect(opens()).toBe(3);
	});

	test('a mutation retries when the lock of a dead holder cannot be removed yet', async () => {
		_test_exports.isProcessAlive = () => false;
		writeLock();
		failLockStep('removeSessionStateLock', 'EPERM', 1);

		expect(await mutate()).toBe('ran');
	});

	test('a mutation reports the error itself when the open never works', async () => {
		const opens = failLockStep('openSessionStateLock', 'EPERM', Infinity);

		await expect(mutate()).rejects.toThrow(
			'EPERM: injected openSessionStateLock',
		);

		expect(opens()).toBe(50);
	});

	test('a mutation does not retry an open that fails for another reason', async () => {
		const opens = failLockStep('openSessionStateLock', 'EACCES', Infinity);

		await expect(mutate()).rejects.toThrow('EACCES: injected');

		expect(opens()).toBe(1);
	});

	test.each([
		'EPERM',
		'EBUSY',
	])('a read that meets %s skips the repair without a log or a wait', async (code) => {
		const opens = failLockStep('openSessionStateLock', code, 1);

		const state = await readPrWorkflowGateState(tempDir, SESSION_ID);

		expect(state?.mode).toBe('PR_FEEDBACK');
		expect(opens()).toBe(1);
		expect(readFileSync(shadowPath(), 'utf8')).toBe(STALE_SHADOW);
		expect(errorLog).not.toHaveBeenCalled();
		await readPrWorkflowGateState(tempDir, SESSION_ID);
		expect(readFileSync(shadowPath(), 'utf8')).not.toBe(STALE_SHADOW);
	});

	test('a read removes an old empty lock file and repairs', async () => {
		writeFileSync(lockPath(), '');
		await readPrWorkflowGateState(tempDir, SESSION_ID);
		expect(readFileSync(shadowPath(), 'utf8')).toBe(STALE_SHADOW);

		utimesSync(lockPath(), 1, 1);
		await readPrWorkflowGateState(tempDir, SESSION_ID);

		expect(readFileSync(shadowPath(), 'utf8')).not.toBe(STALE_SHADOW);
		expect(existsSync(lockPath())).toBe(false);
	});
});

// Previous code tried the unlink once and ignored a failure. The file then named
// this live process, so every later mutation of the session was refused.
describe('a failed lock release — regression: the session stays usable (ROOT-004, #4315)', () => {
	test('a release that fails once is repeated', async () => {
		const removals = failLockStep('removeSessionStateLock', 'EBUSY', 1);

		expect(await mutate()).toBe('ran');

		expect(removals()).toBe(2);
		expect(existsSync(lockPath())).toBe(false);
	});

	test.each([
		'read',
		'mutation',
	])('the next mutation removes the lock that a %s could not release', async (holder) => {
		const removals = failLockStep('removeSessionStateLock', 'EBUSY', 4);

		if (holder === 'read') await readPrWorkflowGateState(tempDir, SESSION_ID);
		else expect(await mutate()).toBe('ran');

		expect(removals()).toBe(3);
		expect(JSON.parse(readFileSync(lockPath(), 'utf8')).pid).toBe(process.pid);
		expect(errorLog).not.toHaveBeenCalled();
		expect(await mutate()).toBe('ran');
		expect(existsSync(lockPath())).toBe(false);
	});

	test('the memory of failed releases drops the oldest and is cleared by a cache reset', async () => {
		failLockStep('removeSessionStateLock', 'EBUSY', Infinity);
		await mutate();
		const later = Array.from(
			{ length: MAX_TRACKED_SESSIONS },
			(_, index) => `later-${index}`,
		);
		await Promise.all(later.map((sessionID) => mutate(sessionID)));
		_test_exports.removeSessionStateLock = originalRemoveLock;

		await expect(mutate()).rejects.toThrow('mutated by another process');
		expect(await mutate(later[0])).toBe('ran');

		_test_exports.resetTrackedStateCache();
		await expect(mutate(later[1])).rejects.toThrow(
			'mutated by another process',
		);
	}, 60_000);

	test('a failed release gives no right to the lock of a later holder', async () => {
		failLockStep('removeSessionStateLock', 'EBUSY', 3);
		await mutate();
		writeLock();

		await expect(mutate()).rejects.toThrow('mutated by another process');

		expect(JSON.parse(readFileSync(lockPath(), 'utf8')).ownerToken).toBe(
			'other-holder',
		);
	});
});
