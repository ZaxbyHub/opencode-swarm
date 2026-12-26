import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from 'bun:test';
import { rmSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { getProjectDb } from '../../../src/db/project-db.js';
import {
	_test_exports,
	activatePrWorkflow,
	type PrWorkflowGateState,
	readPrWorkflowGateState,
} from '../../../src/hooks/pr-workflow-gate.js';
import {
	MAX_TRACKED_SESSIONS,
	readPrWorkflowGateStateFromDisk,
	withSessionStateMutation,
	workflowGateStatePath,
	writeStateWhileLocked,
} from '../../../src/pr-review/persistence.js';
import {
	SESSION_ID,
	setupPrWorkflowGateFixtures,
	teardownPrWorkflowGateFixtures,
	tempDir,
} from '../hooks/pr-workflow-gate.test-fixtures.js';

const SECOND_SESSION_ID = 'session-456';
const originalNowMs = _test_exports.nowMs;
const originalRename = _test_exports.rename;
let errorLog: Mock<typeof console.error>;

function fault(code: string, syscall: string): Error {
	return Object.assign(new Error(`${code}: injected ${syscall}`), {
		code,
		syscall,
	});
}

/** Every read then fails its repair. The code must not be a busy-file code. */
function failRepairs(code: string, syscall = 'open'): void {
	_test_exports.openSessionStateLock = async () => {
		throw fault(code, syscall);
	};
}

async function activateWithoutShadow(sessionID: string): Promise<void> {
	await activatePrWorkflow(tempDir, sessionID, 'PR_FEEDBACK');
	rmSync(workflowGateStatePath(tempDir, sessionID));
}

/** Read once and return how many errors this read logged. */
async function logsOfRead(sessionID = SESSION_ID): Promise<number> {
	const before = errorLog.mock.calls.length;
	const state = await readPrWorkflowGateState(tempDir, sessionID);
	expect(state?.sessionID).toBe(sessionID);
	return errorLog.mock.calls.length - before;
}

beforeEach(async () => {
	setupPrWorkflowGateFixtures();
	errorLog = spyOn(console, 'error').mockImplementation(() => {});
	// Frozen: every call below falls into the same cooldown.
	_test_exports.nowMs = () => 1_000_000;
	await activateWithoutShadow(SESSION_ID);
});
afterEach(async () => {
	_test_exports.nowMs = originalNowMs;
	_test_exports.rename = originalRename;
	errorLog.mockRestore();
	await teardownPrWorkflowGateFixtures();
});

describe('shadow failure log: the cooldown hides only a repeated failure', () => {
	test('another code, system call, session or operation is logged at once', async () => {
		await activateWithoutShadow(SECOND_SESSION_ID);
		failRepairs('EACCES');
		expect(await logsOfRead()).toBe(1);
		expect(await logsOfRead()).toBe(0);

		expect(await logsOfRead(SECOND_SESSION_ID)).toBe(1);
		failRepairs('EACCES', 'stat');
		expect(await logsOfRead()).toBe(1);
		failRepairs('ENOSPC');
		expect(await logsOfRead()).toBe(1);

		// The same code and system call as the first repair, but in a publish.
		_test_exports.openSessionStateLock = (lockPath) => fsp.open(lockPath, 'wx');
		_test_exports.rename = async () => {
			throw fault('EACCES', 'open');
		};
		const before = errorLog.mock.calls.length;
		await withSessionStateMutation(tempDir, SESSION_ID, async () => {
			const state = await readPrWorkflowGateStateFromDisk<PrWorkflowGateState>(
				tempDir,
				SESSION_ID,
			);
			if (!state) throw new Error('the workflow is not active');
			await writeStateWhileLocked(tempDir, state);
		});
		expect(errorLog.mock.calls.slice(before).map(String)).toEqual([
			expect.stringContaining('shadow publish failed'),
		]);
	});

	test('the memory holds a fixed number of failures and drops the oldest', async () => {
		for (let index = 0; index < MAX_TRACKED_SESSIONS; index += 1) {
			failRepairs(`E_TEST_${index}`);
			expect(await logsOfRead()).toBe(1);
		}
		failRepairs('E_TEST_0');
		expect(await logsOfRead()).toBe(0);

		failRepairs('E_TEST_ONE_MORE');
		expect(await logsOfRead()).toBe(1);

		failRepairs('E_TEST_2');
		expect(await logsOfRead()).toBe(0);
		failRepairs('E_TEST_0');
		expect(await logsOfRead()).toBe(1);
	}, 60_000);

	test('a cache reset clears it', async () => {
		failRepairs('EACCES');
		expect(await logsOfRead()).toBe(1);

		_test_exports.resetTrackedStateCache();
		failRepairs('EACCES');
		expect(await logsOfRead()).toBe(1);
	});
});

describe('shadow failure log: the text states only what is known', () => {
	test('a repair that finds a corrupt row does not call the SQLite state saved', async () => {
		_test_exports.beforeSessionStateLockWrite = async () => {
			getProjectDb(tempDir).run(
				"UPDATE coordination_state SET payload = '{ malformed'",
			);
		};

		expect(await logsOfRead()).toBe(1);

		const logged = String(errorLog.mock.calls[0]?.[0]);
		expect(logged).toContain('shadow repair failed');
		expect(logged).toContain('a later read tries again');
		expect(logged).not.toMatch(/saved|intact/);
	});

	test('a failed publish says that the change is saved', async () => {
		_test_exports.rename = async () => {
			throw fault('EACCES', 'rename');
		};
		await activatePrWorkflow(tempDir, SECOND_SESSION_ID, 'PR_FEEDBACK');

		expect(errorLog.mock.calls.map(String)).toEqual([
			expect.stringMatching(
				/shadow publish failed.*the change is saved in SQLite and a later read repairs the file: EACCES/,
			),
		]);
	});
});
