import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from 'bun:test';
import { existsSync, mkdirSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import {
	getCoordinationStateRaw,
	transitionCoordinationState,
} from '../../../src/db/coordination-store.js';
import { getProjectDb } from '../../../src/db/project-db.js';
import {
	_test_exports,
	activatePrWorkflow,
	clearPrWorkflowGateState,
	readPrWorkflowGateState,
	withInactivePrWorkflowCheckoutRestoreLock,
} from '../../../src/hooks/pr-workflow-gate.js';
import {
	prWorkflowSessionFileStem,
	WORKFLOW_GATE_SHADOW_RETENTION_DAYS,
	workflowGateStatePath,
} from '../../../src/pr-review/persistence.js';
import { executePreparePrWorkflowCheckout } from '../../../src/tools/prepare-pr-workflow-checkout.js';
import {
	SESSION_ID,
	setupPrWorkflowGateFixtures,
	teardownPrWorkflowGateFixtures,
	tempDir,
} from './pr-workflow-gate.test-fixtures.js';

const OTHER_SESSION_ID = 'session-that-restores';
const ACTIVE = `checkout restoration cannot mutate this project while session "${SESSION_ID}" has an active PR_FEEDBACK workflow`;
const DAY_MS = 24 * 60 * 60 * 1000;
const originalRename = _test_exports.rename;
const originalNowMs = _test_exports.nowMs;
let errorLog: Mock<typeof console.error>;

function shadowPath(): string {
	return workflowGateStatePath(tempDir, SESSION_ID);
}

/** The row is there, its shadow file is not: only SQLite shows the workflow. */
function expectActiveWithoutShadow(): void {
	expect(
		getCoordinationStateRaw(
			tempDir,
			`pr-workflow.state:${prWorkflowSessionFileStem(SESSION_ID)}`,
			'state',
		)?.status,
	).toBe('PR_FEEDBACK');
	expect(existsSync(shadowPath())).toBe(false);
}

function failShadowRenames(): void {
	_test_exports.rename = async (from, to) => {
		if (to !== shadowPath()) return fsp.rename(from, to);
		throw Object.assign(new Error('EPERM: injected'), { code: 'EPERM' });
	};
}

/** Restore as another session. Resolves to 'restored' if the guard lets it in. */
function restoreAsOtherSession(): Promise<string> {
	return withInactivePrWorkflowCheckoutRestoreLock(
		tempDir,
		OTHER_SESSION_ID,
		async () => 'restored',
	);
}

beforeEach(() => {
	setupPrWorkflowGateFixtures();
	errorLog = spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
	_test_exports.rename = originalRename;
	_test_exports.nowMs = originalNowMs;
	_test_exports.removeShadowProjection = undefined;
	errorLog.mockRestore();
	await teardownPrWorkflowGateFixtures();
});

// Previous code listed only the `.json` shadow files, so it let another session
// change the checkout under a workflow that was active in SQLite alone.
describe('checkout restore — regression: an active workflow without a shadow file (ROOT-001, #4315)', () => {
	test('is refused after a first publish that failed, and the tool reports the session', async () => {
		failShadowRenames();
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		expectActiveWithoutShadow();

		await expect(restoreAsOtherSession()).rejects.toThrow(ACTIVE);
		const result = JSON.parse(
			String(
				await executePreparePrWorkflowCheckout(
					{ operation: 'restore' },
					tempDir,
					{ sessionID: OTHER_SESSION_ID },
				),
			),
		);
		expect(result).toMatchObject({
			success: false,
			code: 'CHECKOUT_RESTORE_OTHER_SESSION_ACTIVE',
		});
	});

	test('is refused after a projection marker that could not be written', async () => {
		mkdirSync(`${shadowPath()}.sqlite-projection`, { recursive: true });
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		expect(String(errorLog.mock.calls[0]?.[0])).toContain('publish failed');
		expectActiveWithoutShadow();

		await expect(restoreAsOtherSession()).rejects.toThrow(ACTIVE);
	});

	test('is refused after a repair that archived the file and then failed', async () => {
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		failShadowRenames();
		await readPrWorkflowGateState(tempDir, SESSION_ID);
		expect(existsSync(`${shadowPath()}.imported`)).toBe(true);
		expectActiveWithoutShadow();

		await expect(restoreAsOtherSession()).rejects.toThrow(ACTIVE);
	});

	test('is refused after a clear that removed the file but not its marker', async () => {
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		_test_exports.removeShadowProjection = async (filePath) => {
			if (filePath !== shadowPath()) throw new Error('injected marker unlink');
			await fsp.rm(filePath, { force: true });
		};
		await expect(clearPrWorkflowGateState(tempDir, SESSION_ID)).rejects.toThrow(
			'injected marker unlink',
		);
		expectActiveWithoutShadow();

		await expect(restoreAsOtherSession()).rejects.toThrow(ACTIVE);

		_test_exports.removeShadowProjection = undefined;
		await clearPrWorkflowGateState(tempDir, SESSION_ID);
		expect(await restoreAsOtherSession()).toBe('restored');
	});

	test('is refused after a clear that could not delete the row', async () => {
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		getProjectDb(tempDir).run(
			`CREATE TRIGGER test_fail_pr_state_delete BEFORE DELETE ON coordination_state
			 BEGIN SELECT RAISE(ABORT, 'injected row delete'); END`,
		);
		await expect(clearPrWorkflowGateState(tempDir, SESSION_ID)).rejects.toThrow(
			'injected row delete',
		);
		expectActiveWithoutShadow();

		await expect(restoreAsOtherSession()).rejects.toThrow(ACTIVE);
	});

	test('is refused for a corrupt row, which is named by its state entry', async () => {
		failShadowRenames();
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		getProjectDb(tempDir).run(
			"UPDATE coordination_state SET payload = '{ malformed'",
		);

		await expect(restoreAsOtherSession()).rejects.toThrow(
			`while session "${prWorkflowSessionFileStem(SESSION_ID)}" has an active PR_FEEDBACK workflow`,
		);
	});
});

describe('checkout restore — rows that do not block', () => {
	test('a row counts for the whole shadow retention time, and not longer', async () => {
		failShadowRenames();
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		const updatedAt = Date.parse('2026-01-01T00:00:00.000Z');
		getProjectDb(tempDir).run('UPDATE coordination_state SET updated_at = ?', [
			new Date(updatedAt).toISOString(),
		]);
		const horizonMs = WORKFLOW_GATE_SHADOW_RETENTION_DAYS * DAY_MS;

		_test_exports.nowMs = () => updatedAt + horizonMs;
		await expect(restoreAsOtherSession()).rejects.toThrow(ACTIVE);

		_test_exports.nowMs = () => updatedAt + horizonMs + 1;
		expect(await restoreAsOtherSession()).toBe('restored');
	});

	test('a row of another namespace does not count, also if its name is close', async () => {
		for (const namespace of [
			'pr-workflow.state',
			'pr-workflow.state-other:x',
			'pr-workflow.state;x',
			'pr-workflow.statex:x',
			'scope.binding:x',
		]) {
			transitionCoordinationState(tempDir, {
				namespace,
				entityKey: 'state',
				expectedRevision: null,
				generation: 1,
				status: 'active',
				payload: '{}',
			});
		}

		expect(await restoreAsOtherSession()).toBe('restored');
	});
});
