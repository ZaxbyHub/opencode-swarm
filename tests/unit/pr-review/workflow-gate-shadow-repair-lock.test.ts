import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function writeLock(pid: number): void {
	writeFileSync(
		lockPath(),
		JSON.stringify({ ownerToken: 'other-holder', pid, createdAtMs: 1 }),
	);
}

beforeEach(async () => {
	setupPrWorkflowGateFixtures();
	await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
	writeFileSync(shadowPath(), STALE_SHADOW);
});
afterEach(async () => {
	_test_exports.beforeSessionStateLockWrite = undefined;
	await teardownPrWorkflowGateFixtures();
});

describe('PR workflow shadow repair takes the session mutation lock (#2973)', () => {
	test('a read under a live holder returns the authority and leaves the shadow alone', async () => {
		writeLock(process.pid);

		const state = await readPrWorkflowGateState(tempDir, SESSION_ID);

		expect(state?.mode).toBe('PR_FEEDBACK');
		expect(readFileSync(shadowPath(), 'utf8')).toBe(STALE_SHADOW);
		expect(JSON.parse(readFileSync(lockPath(), 'utf8')).ownerToken).toBe(
			'other-holder',
		);
	});

	test('a read reclaims the lock of a dead holder and repairs', async () => {
		const originalIsProcessAlive = _test_exports.isProcessAlive;
		_test_exports.isProcessAlive = () => false;
		try {
			writeLock(process.pid);
			const state = await readPrWorkflowGateState(tempDir, SESSION_ID);
			expect(JSON.parse(readFileSync(shadowPath(), 'utf8'))).toEqual(
				JSON.parse(JSON.stringify(state)),
			);
		} finally {
			_test_exports.isProcessAlive = originalIsProcessAlive;
		}

		expect(existsSync(lockPath())).toBe(false);
	});

	test('while the lock is held, only the holder repairs, and it does not wait for itself', async () => {
		// Chained outside the lock, so it does not inherit the holder's context.
		let startOutsideRead!: () => void;
		const outsideRead = new Promise<void>((resolve) => {
			startOutsideRead = resolve;
		}).then(() => readPrWorkflowGateState(tempDir, SESSION_ID));

		await withSessionStateMutation(tempDir, SESSION_ID, async () => {
			startOutsideRead();
			expect((await outsideRead)?.mode).toBe('PR_FEEDBACK');
			expect(readFileSync(shadowPath(), 'utf8')).toBe(STALE_SHADOW);

			await readPrWorkflowGateState(tempDir, SESSION_ID);
			expect(readFileSync(shadowPath(), 'utf8')).not.toBe(STALE_SHADOW);
		});
		expect(existsSync(lockPath())).toBe(false);
	});

	test.each([
		'EPERM',
		'EBUSY',
	])('a read returns the authority when the lock file reports %s', async (code) => {
		_test_exports.beforeSessionStateLockWrite = async () => {
			throw Object.assign(new Error(code), { code });
		};

		const state = await readPrWorkflowGateState(tempDir, SESSION_ID);

		expect(state?.mode).toBe('PR_FEEDBACK');
		expect(readFileSync(shadowPath(), 'utf8')).toBe(STALE_SHADOW);
	});

	test('another lock failure is not hidden', async () => {
		_test_exports.beforeSessionStateLockWrite = async () => {
			throw new Error('BLOCKED: lock escaped');
		};

		await expect(readPrWorkflowGateState(tempDir, SESSION_ID)).rejects.toThrow(
			'BLOCKED: lock escaped',
		);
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
