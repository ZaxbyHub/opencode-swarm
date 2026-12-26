import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fsp from 'node:fs/promises';
import {
	createDelegationGateHook,
	_internals as delegationInternals,
} from '../../../src/hooks/delegation-gate.js';
import {
	_test_exports,
	activatePrWorkflow,
	declarePrFeedbackInventory,
	enforcePrFeedbackVerificationOwnership,
	resolvePrFeedbackScopeDeclaration,
} from '../../../src/hooks/pr-workflow-gate.js';
import { workflowGateStatePath } from '../../../src/pr-review/persistence.js';
import { ensureAgentSession, resetSwarmState } from '../../../src/state.js';
import { executePreparePrFeedbackScope } from '../../../src/tools/prepare-pr-feedback-scope.js';
import { makeConfig } from './_delegation-gate-helpers.js';
import {
	HEAD_SHA,
	persistBatch,
	SESSION_ID,
	setupPrWorkflowGateFixtures,
	teardownPrWorkflowGateFixtures,
	tempDir,
} from './pr-workflow-gate.test-fixtures.js';

const originalRename = _test_exports.rename;

async function declareScope(): Promise<void> {
	await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
	await declarePrFeedbackInventory(tempDir, SESSION_ID, ['FB-001'], {
		prHeadSha: HEAD_SHA,
	});
	await enforcePrFeedbackVerificationOwnership(
		tempDir,
		SESSION_ID,
		[{ laneId: 'verify-scope', ownedItemIds: ['FB-001'] }],
		{ batchId: 'verify-scope', prHeadSha: HEAD_SHA },
	);
	await persistBatch(
		'verify-scope',
		'swarm-pr-feedback:verification',
		[{ laneId: 'verify-scope', workflowLane: 'verify-scope' }],
		{ textOverride: '[FEEDBACK-VERIFIED] | FB-001 | CONFIRMED | evidence' },
	);
	const prepared = JSON.parse(
		await executePreparePrFeedbackScope(
			{ task_id: '9.9', files: ['src/index.ts'] },
			tempDir,
			{ sessionID: SESSION_ID },
		),
	) as { success: boolean };
	expect(prepared.success).toBe(true);
}

function taskRunner(): (callID: string) => Promise<void> {
	const delegation = createDelegationGateHook(makeConfig(), tempDir);
	return (callID) =>
		delegation.toolBefore(
			{ tool: 'Task', sessionID: SESSION_ID, callID },
			{
				args: {
					subagent_type: 'coder',
					task_id: '9.9',
					prompt:
						'TASK: 9.9\nFILE: src/index.ts\nACCEPTANCE: close the authenticated feedback item',
				},
			},
		);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function reasonOf(result: PromiseSettledResult<unknown>): string | null {
	return result.status === 'rejected'
		? String((result.reason as Error | undefined)?.message ?? result.reason)
		: null;
}

beforeEach(setupPrWorkflowGateFixtures);
afterEach(async () => {
	_test_exports.rename = originalRename;
	delegationInternals.beforePrFeedbackScopeConsume = undefined;
	await teardownPrWorkflowGateFixtures();
});

describe('PR_FEEDBACK reservation vs a concurrent shadow repair (#2973)', () => {
	beforeEach(() => {
		resetSwarmState();
		ensureAgentSession(SESSION_ID, 'architect', tempDir);
	});

	// CI signature: zero winners, `consumedByCallId` names one of the two calls.
	// The winner commits its reservation to SQLite, then publishes the JSON
	// shadow. The loser reads the committed row inside that window.
	test('the committed winner succeeds while a contender reads its unpublished shadow', async () => {
		await declareScope();
		const runTask = taskRunner();
		const shadowPath = workflowGateStatePath(tempDir, SESSION_ID);
		// The loser has finished every unlocked read when it reaches the seam.
		const loserFinishedReading = deferred();
		const loserWantsToReplace = deferred();
		const loserMayReplace = deferred();
		const loserReplaced = deferred();
		let consumeAttempts = 0;
		delegationInternals.beforePrFeedbackScopeConsume = async () => {
			consumeAttempts += 1;
			if (consumeAttempts === 2) loserFinishedReading.resolve();
		};
		const winnerPublishing = deferred();
		const loser = winnerPublishing.promise.then(() => runTask('loser'));
		// An early failure of the loser must not leave the winner waiting forever.
		const loserSettled = loser.then(
			() => {},
			() => {},
		);
		let winnerPublished = false;
		let loserReplacements = 0;
		_test_exports.rename = async (from, to) => {
			if (to !== shadowPath || consumeAttempts === 0) {
				return fsp.rename(from, to);
			}
			if (!winnerPublished) {
				winnerPublished = true;
				winnerPublishing.resolve();
				await Promise.race([
					loserFinishedReading.promise,
					loserWantsToReplace.promise,
					loserSettled,
				]);
				await fsp.rename(from, to);
				loserMayReplace.resolve();
				if (loserReplacements > 0) await loserReplaced.promise;
				return;
			}
			loserReplacements += 1;
			loserWantsToReplace.resolve();
			await loserMayReplace.promise;
			await fsp.rename(from, to);
			loserReplaced.resolve();
		};

		const [winnerResult] = await Promise.allSettled([runTask('winner')]);
		expect(winnerPublished).toBe(true);
		const [loserResult] = await Promise.allSettled([loser]);

		expect(reasonOf(winnerResult)).toBeNull();
		expect(loserReplacements).toBe(0);
		expect(reasonOf(loserResult)).toMatch(
			/already consumed by another Task call/,
		);
		const declaration = await resolvePrFeedbackScopeDeclaration(
			tempDir,
			SESSION_ID,
			'9.9',
		);
		expect(declaration?.consumedByCallId).toBe('winner');
	});

	// The declaration is already consumed in SQLite when the publish fails, so a
	// rejection would burn the scope with no coder running.
	test('a winner whose shadow publish fails still succeeds, and a later read repairs', async () => {
		await declareScope();
		const errorLog = spyOn(console, 'error').mockImplementation(() => {});
		const shadowPath = workflowGateStatePath(tempDir, SESSION_ID);
		let consuming = false;
		let failedRenames = 0;
		delegationInternals.beforePrFeedbackScopeConsume = async () => {
			consuming = true;
		};
		_test_exports.rename = async (from, to) => {
			if (!consuming || to !== shadowPath || failedRenames === 3) {
				return fsp.rename(from, to);
			}
			failedRenames += 1;
			throw Object.assign(new Error('EPERM: injected'), { code: 'EPERM' });
		};
		try {
			await taskRunner()('winner');
			expect(failedRenames).toBe(3);
			expect(String(errorLog.mock.calls[0]?.[0])).toContain('EPERM: injected');
		} finally {
			errorLog.mockRestore();
		}

		// Still stale here, so it is the read below that repairs the file.
		expect(await fsp.readFile(shadowPath, 'utf8')).not.toContain(
			'consumedByCallId',
		);
		_test_exports.resetTrackedStateCache();
		const declaration = await resolvePrFeedbackScopeDeclaration(
			tempDir,
			SESSION_ID,
			'9.9',
		);
		expect(declaration?.consumedByCallId).toBe('winner');
		expect(await fsp.readFile(shadowPath, 'utf8')).toContain(
			'"consumedByCallId": "winner"',
		);
	});
});
