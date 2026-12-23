import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	withSettlementArtifactLifecycle,
} from '../../../src/worktree/settlement-artifact-lifecycle';
import { canonicalTmpDir } from '../../helpers/tmpdir.js';

const originals = { ..._internals };
let root: string;

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

function acquiredLock(release: () => Promise<void>) {
	return {
		acquired: true as const,
		lock: {
			filePath: 'locks/coder-settlement-artifacts',
			agent: 'test',
			taskId: 'test',
			timestamp: new Date(0).toISOString(),
			expiresAt: 0,
			_release: release,
		},
	};
}

beforeEach(() => {
	root = fs.realpathSync(
		fs.mkdtempSync(path.join(canonicalTmpDir(), 'settlement-admission-')),
	);
	fs.mkdirSync(path.join(root, '.git'));
});

afterEach(() => {
	Object.assign(_internals, originals);
	fs.rmSync(root, { recursive: true, force: true });
});

describe('settlement artifact lifecycle admission retry regression (#4239)', () => {
	// Before this fix, a lock miss after the ~310 ms inner retry window rejected
	// a dispatch even while the same-root operation was still releasing cleanly.
	test('same-root dispatch waits for an active lifecycle operation to release', async () => {
		let held = false;
		let acquisitionCalls = 0;
		let secondOperationRan = false;
		const firstEntered = deferred();
		const finishFirst = deferred();
		const retryStarted = deferred();
		const finishRetry = deferred();

		_internals.tryAcquireLock = async () => {
			acquisitionCalls += 1;
			if (held) return { acquired: false };
			held = true;
			return acquiredLock(async () => {
				held = false;
			});
		};
		_internals.sleep = async () => {
			retryStarted.resolve();
			await finishRetry.promise;
		};

		const first = withSettlementArtifactLifecycle(root, async () => {
			firstEntered.resolve();
			await finishFirst.promise;
			return 'first';
		});
		await firstEntered.promise;

		const second = withSettlementArtifactLifecycle(root, async () => {
			secondOperationRan = true;
			return 'second';
		});
		await retryStarted.promise;
		expect(secondOperationRan).toBe(false);

		finishFirst.resolve();
		await expect(first).resolves.toBe('first');
		finishRetry.resolve();
		await expect(second).resolves.toBe('second');
		expect(acquisitionCalls).toBe(3);
	});

	// A lock that never releases must not authorize a dispatch after the wait.
	test('a continuously held lifecycle lock fails closed at the wait deadline', async () => {
		let now = 0;
		let acquisitionCalls = 0;
		let operationRan = false;
		_internals.now = () => now;
		_internals.tryAcquireLock = async () => {
			acquisitionCalls += 1;
			return { acquired: false };
		};
		_internals.sleep = async (ms) => {
			now += Math.max(ms, 1_000);
		};

		await expect(
			withSettlementArtifactLifecycle(root, async () => {
				operationRan = true;
			}),
		).rejects.toThrow(
			'CODER_SETTLEMENT_ARTIFACT_UNCERTAIN: lifecycle admission is busy',
		);
		expect(operationRan).toBe(false);
		expect(now).toBe(15_000);
		expect(acquisitionCalls).toBe(16);
	});

	// A stalled clock must still be bounded by the explicit attempt cap.
	test('a stalled monotonic clock cannot make lifecycle admission retry forever', async () => {
		let acquisitionCalls = 0;
		_internals.now = () => 0;
		_internals.tryAcquireLock = async () => {
			acquisitionCalls += 1;
			return { acquired: false };
		};
		_internals.sleep = async () => undefined;

		await expect(
			withSettlementArtifactLifecycle(root, async () => undefined),
		).rejects.toThrow('CODER_SETTLEMENT_ARTIFACT_UNCERTAIN');
		expect(acquisitionCalls).toBe(64);
	});
});
