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
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { getProjectDb } from '../../../src/db/project-db.js';
import {
	_test_exports,
	activatePrWorkflow,
	clearPrWorkflowGateState,
	type PrWorkflowGateState,
	readPrWorkflowGateState,
} from '../../../src/hooks/pr-workflow-gate.js';
import {
	readPrWorkflowGateStateFromDisk,
	terminalizePrWorkflowGateForSession,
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

const originalRename = _test_exports.rename;
const originalNowMs = _test_exports.nowMs;
let errorLog: Mock<typeof console.error>;

function shadowPath(): string {
	return workflowGateStatePath(tempDir, SESSION_ID);
}

function stateRowCount(): number {
	return (
		getProjectDb(tempDir)
			.query<{ count: number }, []>(
				"SELECT COUNT(*) AS count FROM coordination_state WHERE namespace LIKE 'pr-workflow.state:%'",
			)
			.get()?.count ?? 0
	);
}

function corruptRow(): void {
	getProjectDb(tempDir).run(
		"UPDATE coordination_state SET payload = '{ malformed' WHERE namespace LIKE 'pr-workflow.state:%'",
	);
}

function archives(): string[] {
	return readdirSync(path.dirname(shadowPath())).filter((name) =>
		name.includes('.json.imported'),
	);
}

/** Leaves a legacy shadow file with no row, no marker and no archive. */
async function seedLegacyFile(): Promise<string> {
	const state = await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
	await clearPrWorkflowGateState(tempDir, SESSION_ID);
	const legacyBytes = JSON.stringify(state);
	writeFileSync(shadowPath(), legacyBytes);
	expect(archives()).toEqual([]);
	return legacyBytes;
}

function loggedErrors(): string[] {
	return errorLog.mock.calls.map((call) => String(call[0]));
}

function replaceShadowAfterRename(): void {
	_test_exports.rename = async (from, to) => {
		await fsp.rename(from, to);
		if (to !== shadowPath()) return;
		// Both files exist at once, so the replacement has another inode.
		await fsp.writeFile(`${to}.foreign`, '{"foreign":true}');
		await fsp.rename(`${to}.foreign`, to);
	};
}

function failNextArchive(): void {
	_test_exports.rename = async (from, to) => {
		if (!to.endsWith('.imported')) return fsp.rename(from, to);
		_test_exports.rename = originalRename;
		throw new Error('injected archive failure');
	};
}

function failShadowRenames(): void {
	_test_exports.rename = async (from, to) => {
		if (to !== shadowPath()) return fsp.rename(from, to);
		throw Object.assign(new Error(`EPERM: ${from}`), { code: 'EPERM' });
	};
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

describe('a shadow failure does not reject the SQLite authority (#2973)', () => {
	test('a containment violation after the commit is logged and the write succeeds', async () => {
		replaceShadowAfterRename();

		const written = await activatePrWorkflow(
			tempDir,
			SESSION_ID,
			'PR_FEEDBACK',
		);

		expect(written.mode).toBe('PR_FEEDBACK');
		expect(stateRowCount()).toBe(1);
		expect(loggedErrors()).toEqual([
			expect.stringMatching(/publish failed.*changed or escaped \.swarm/),
		]);

		_test_exports.rename = originalRename;
		_test_exports.resetTrackedStateCache();
		const state = await readPrWorkflowGateState(tempDir, SESSION_ID);
		expect(JSON.parse(readFileSync(shadowPath(), 'utf8'))).toEqual(
			JSON.parse(JSON.stringify(state)),
		);
	});

	test('a failed repair returns the state and is logged once per cooldown', async () => {
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		rmSync(shadowPath());
		failShadowRenames();
		let now = 1_000_000;
		_test_exports.nowMs = () => now;

		for (let read = 0; read < 2; read += 1) {
			const state = await readPrWorkflowGateState(tempDir, SESSION_ID);
			expect(state?.mode).toBe('PR_FEEDBACK');
		}
		expect(loggedErrors()).toEqual([
			expect.stringMatching(/repair failed.*EPERM/),
		]);

		now += 59_999;
		await readPrWorkflowGateState(tempDir, SESSION_ID);
		expect(loggedErrors()).toHaveLength(1);
		now += 1;
		await readPrWorkflowGateState(tempDir, SESSION_ID);
		expect(loggedErrors()).toHaveLength(2);
	});

	test('a legacy file imported under the lock is archived before it is replaced', async () => {
		const legacyBytes = await seedLegacyFile();

		await withSessionStateMutation(tempDir, SESSION_ID, async () => {
			const imported =
				await readPrWorkflowGateStateFromDisk<PrWorkflowGateState>(
					tempDir,
					SESSION_ID,
				);
			if (!imported) throw new Error('the legacy file was not imported');
			await writeStateWhileLocked(tempDir, imported);
		});

		expect(readFileSync(`${shadowPath()}.imported`, 'utf8')).toBe(legacyBytes);
		expect(JSON.parse(readFileSync(shadowPath(), 'utf8')).revision).toBe(
			JSON.parse(legacyBytes).revision + 1,
		);
	});

	test('repeated publishes that fail after the rename archive a legacy file once', async () => {
		const legacyBytes = await seedLegacyFile();
		replaceShadowAfterRename();

		await withSessionStateMutation(tempDir, SESSION_ID, async () => {
			let state = await readPrWorkflowGateStateFromDisk<PrWorkflowGateState>(
				tempDir,
				SESSION_ID,
			);
			for (let write = 0; write < 4; write += 1) {
				if (!state) throw new Error('the legacy file was not imported');
				state = await writeStateWhileLocked(tempDir, state);
			}
		});

		expect(loggedErrors()).toEqual([
			expect.stringMatching(/publish failed.*changed or escaped \.swarm/),
		]);
		expect(archives()).toEqual([`${path.basename(shadowPath())}.imported`]);
		expect(readFileSync(`${shadowPath()}.imported`, 'utf8')).toBe(legacyBytes);
	});
});

describe('a failed archive does not lose a legacy file', () => {
	test('the publish leaves it in place and the next publish archives it', async () => {
		const legacyBytes = await seedLegacyFile();
		failNextArchive();

		await withSessionStateMutation(tempDir, SESSION_ID, async () => {
			const imported =
				await readPrWorkflowGateStateFromDisk<PrWorkflowGateState>(
					tempDir,
					SESSION_ID,
				);
			if (!imported) throw new Error('the legacy file was not imported');
			const written = await writeStateWhileLocked(tempDir, imported);
			expect(readFileSync(shadowPath(), 'utf8')).toBe(legacyBytes);
			await writeStateWhileLocked(tempDir, written);
		});

		expect(loggedErrors()).toEqual([
			expect.stringMatching(/publish failed.*injected archive failure/),
		]);
		expect(readFileSync(`${shadowPath()}.imported`, 'utf8')).toBe(legacyBytes);
	});

	test('the clear fails and keeps the row and the file', async () => {
		const legacyBytes = await seedLegacyFile();
		failNextArchive();

		await expect(clearPrWorkflowGateState(tempDir, SESSION_ID)).rejects.toThrow(
			'injected archive failure',
		);

		expect(stateRowCount()).toBe(1);
		expect(readFileSync(shadowPath(), 'utf8')).toBe(legacyBytes);
	});
});

describe('a deleted workflow stays deleted', () => {
	test('a reader inside the delete window does not revive it', async () => {
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		let reads = 0;
		_test_exports.removeShadowProjection = async (filePath) => {
			reads += 1;
			await readPrWorkflowGateState(tempDir, SESSION_ID);
			await fsp.rm(filePath, { force: true });
		};

		await clearPrWorkflowGateState(tempDir, SESSION_ID);

		expect(reads).toBeGreaterThan(0);
		_test_exports.resetTrackedStateCache();
		expect(await readPrWorkflowGateState(tempDir, SESSION_ID)).toBeNull();
		expect(stateRowCount()).toBe(0);
	});

	test('a failed unlink keeps the row, and a retry deletes both', async () => {
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		_test_exports.removeShadowProjection = async () => {
			throw new Error('injected unlink failure');
		};

		await expect(clearPrWorkflowGateState(tempDir, SESSION_ID)).rejects.toThrow(
			'injected unlink failure',
		);
		expect(stateRowCount()).toBe(1);

		_test_exports.removeShadowProjection = undefined;
		await clearPrWorkflowGateState(tempDir, SESSION_ID);
		_test_exports.resetTrackedStateCache();
		expect(await readPrWorkflowGateState(tempDir, SESSION_ID)).toBeNull();
		expect(existsSync(shadowPath())).toBe(false);
	});

	test('a legacy file that the clear itself imports keeps an archive copy', async () => {
		const legacyBytes = await seedLegacyFile();

		await clearPrWorkflowGateState(tempDir, SESSION_ID);

		expect(archives()).toEqual([`${path.basename(shadowPath())}.imported`]);
		expect(readFileSync(`${shadowPath()}.imported`, 'utf8')).toBe(legacyBytes);
		expect(existsSync(shadowPath())).toBe(false);
		expect(stateRowCount()).toBe(0);
		_test_exports.resetTrackedStateCache();
		expect(await readPrWorkflowGateState(tempDir, SESSION_ID)).toBeNull();
	});

	// The import under the lock left the file for a later write to archive, but a
	// session that ends without a write went straight to the unlink.
	test('a legacy file that was only imported keeps an archive copy when its session ends', async () => {
		const legacyBytes = await seedLegacyFile();
		await withSessionStateMutation(tempDir, SESSION_ID, async () => {
			await readPrWorkflowGateStateFromDisk(tempDir, SESSION_ID);
		});
		expect(stateRowCount()).toBe(1);
		expect(archives()).toEqual([]);

		await terminalizePrWorkflowGateForSession(tempDir, SESSION_ID);

		expect(readFileSync(`${shadowPath()}.imported`, 'utf8')).toBe(legacyBytes);
		expect(existsSync(shadowPath())).toBe(false);
		expect(stateRowCount()).toBe(0);
	});

	test('the shadow of a normal workflow is not archived when its session ends', async () => {
		await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');

		await terminalizePrWorkflowGateForSession(tempDir, SESSION_ID);

		expect(archives()).toEqual([]);
		expect(existsSync(shadowPath())).toBe(false);
	});

	test('a read that revives a corrupt workflow before the unlink does not outlive the clear', async () => {
		const state = await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		corruptRow();
		const revived: unknown[] = [];
		_test_exports.removeShadowProjection = async (filePath) => {
			if (filePath === shadowPath()) {
				const read = await readPrWorkflowGateState(tempDir, SESSION_ID);
				revived.push(read?.revision, stateRowCount());
			}
			await fsp.rm(filePath, { force: true });
		};

		await clearPrWorkflowGateState(tempDir, SESSION_ID, state.revision, {
			allowSalvagedRead: true,
		});

		expect(revived).toEqual([state.revision, 1]);
		expect(stateRowCount()).toBe(0);
		_test_exports.resetTrackedStateCache();
		expect(await readPrWorkflowGateState(tempDir, SESSION_ID)).toBeNull();
	});

	test('the clear of a corrupt workflow refuses to delete a row of another revision', async () => {
		const state = await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		corruptRow();
		_test_exports.removeShadowProjection = async (filePath) => {
			if (filePath === shadowPath()) {
				await readPrWorkflowGateState(tempDir, SESSION_ID);
				getProjectDb(tempDir).run(
					"UPDATE coordination_state SET generation = generation + 1 WHERE namespace LIKE 'pr-workflow.state:%'",
				);
			}
			await fsp.rm(filePath, { force: true });
		};

		await expect(
			clearPrWorkflowGateState(tempDir, SESSION_ID, state.revision, {
				allowSalvagedRead: true,
			}),
		).rejects.toThrow('changed concurrently');
		expect(stateRowCount()).toBe(1);
	});

	test('a corrupt row is deleted first, so a failed unlink leaves the shadow to recover from', async () => {
		const state = await activatePrWorkflow(tempDir, SESSION_ID, 'PR_FEEDBACK');
		corruptRow();
		_test_exports.removeShadowProjection = async () => {
			throw new Error('injected unlink failure');
		};

		await expect(
			clearPrWorkflowGateState(tempDir, SESSION_ID, state.revision, {
				allowSalvagedRead: true,
			}),
		).rejects.toThrow('injected unlink failure');

		expect(stateRowCount()).toBe(0);
		_test_exports.resetTrackedStateCache();
		const recovered = await readPrWorkflowGateState(tempDir, SESSION_ID);
		expect(recovered?.revision).toBe(state.revision);
	});
});
