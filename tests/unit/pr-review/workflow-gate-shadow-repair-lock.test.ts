import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { getProjectDb } from '../../../src/db/project-db.js';
import {
	_test_exports,
	activatePrWorkflow,
	readPrWorkflowGateState,
} from '../../../src/hooks/pr-workflow-gate.js';
import {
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
