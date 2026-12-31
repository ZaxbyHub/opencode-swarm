/**
 * Issue #4331 part C, criterion 3: a late retry must not touch a lane that a
 * newer launch of the same task now uses. A same-task dispatch gets the same
 * path and branch, so the identity of the lane alone proves nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	captureWorkspaceSnapshot,
	_internals as snapshotInternals,
} from '../../../src/background/workspace-snapshot';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import { standardWorktreeByCallID } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { recordWorktreeProvisioningOwner } from '../../../src/hooks/delegation-gate/worktree-provisioning-owner';
import {
	beginCoderSettlement,
	recoverStaleCoderSettlements,
	releaseCoderDispatchOwnership,
} from '../../../src/workflow/coder-settlement';
import {
	BRANCH,
	CODER_BYTES,
	CODER_FILE,
	createFixture,
	createMaintenance,
	deliverCompletion,
	dispatchCoder,
	type Fixture,
	git,
	laneFile,
	mainFile,
	PARENT,
	readRecord,
	TASK_ID,
} from './_settlement-git-timeout-4331-helpers';

const OTHER_CALL = 'other-call';
const HALF_DONE = 'export const halfDone';

describe('#4331 a newer launch of the task took over', () => {
	let fx: Fixture;
	const realSpawn = snapshotInternals.bunSpawn;

	beforeEach(() => {
		fx = createFixture({ worktree: true });
	});
	afterEach(() => {
		snapshotInternals.bunSpawn = realSpawn;
		releaseCoderDispatchOwnership(fx.directory, TASK_ID, `coder:${OTHER_CALL}`);
		fx.dispose();
	});

	/** The owner entry that a dispatch in this process registers. */
	function registerOwner(provisionedAt: number): void {
		standardWorktreeByCallID.set(OTHER_CALL, {
			provisionedAt,
			callID: OTHER_CALL,
			parentSessionID: PARENT,
			taskId: TASK_ID,
			planTaskId: TASK_ID,
			handle: {
				worktreePath: fx.workdir,
				branchName: BRANCH,
				purpose: 'lane',
				id: 'lane-1',
				sessionId: 'newer-coder',
			},
			mergeStrategy: 'merge',
			laneIndex: 0,
		});
	}

	function expectLaneUntouched(merges: number): void {
		expect(fx.mergeCount()).toBe(merges);
		expect(laneFile(fx)).toBe(HALF_DONE);
		expect(git(fx.workdir, ['status', '--porcelain'])).not.toBe('');
		const record = readRecord(fx);
		expect(record.status).toBe('stale');
		expect(record.coderSettlement?.state).toBe('preserved');
		expect(record.advisoryInbox?.message).toMatch(/newer launch/);
		expect(record.advisoryInbox?.message).toContain(fx.workdir);
		expect(record.advisoryInbox?.message).not.toContain('/swarm recover');
	}

	test('after a restart: the settlement log of the newer launch is the proof', async () => {
		await dispatchCoder(fx, { wal: true });
		fx.setGit('timeout');
		await deliverCompletion(fx);
		fx.setGit('healthy');

		await recoverStaleCoderSettlements(fx.directory, {
			taskIds: [TASK_ID],
			force: true,
		});
		expect(mainFile(fx)).toBe(CODER_BYTES);
		git(fx.directory, ['add', CODER_FILE]);
		git(fx.directory, ['commit', '-m', 'test: accept the recovered work']);
		if (fs.existsSync(fx.workdir)) {
			git(fx.directory, ['worktree', 'remove', '--force', fx.workdir]);
		}
		if (git(fx.directory, ['branch', '--list', BRANCH])) {
			git(fx.directory, ['branch', '-D', BRANCH]);
		}
		git(fx.directory, ['worktree', 'add', '-b', BRANCH, fx.workdir, 'HEAD']);
		await launchOther();
		fs.writeFileSync(path.join(fx.workdir, CODER_FILE), HALF_DONE);

		const merges = fx.mergeCount();
		await createMaintenance(fx)();
		expectLaneUntouched(merges);
		expect(mainFile(fx)).toBe(CODER_BYTES);
	}, 60_000);

	function damageOwnerStore(): string {
		const file = path.join(
			fx.directory,
			'.swarm',
			'worktree-provisioning-owners',
			'garbage.json',
		);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, 'x'.repeat(17_000));
		return file;
	}

	function leaveMarker(): void {
		recordWorktreeProvisioningOwner(fx.directory, {
			callID: OTHER_CALL,
			parentSessionId: PARENT,
			worktreeSessionId: PARENT,
			taskId: TASK_ID,
			reservationId: 'older-reservation',
			generation: 1,
			branchName: BRANCH,
		});
	}

	/** Write the settlement log of the other launch, with no owner in memory. */
	async function launchOther(prefix = 'coder'): Promise<void> {
		const generation = getTaskWorkflowSnapshot(
			await readTaskEvidence(fx.directory, TASK_ID),
		).generation;
		await beginCoderSettlement({
			directory: fx.directory,
			taskId: TASK_ID,
			transitionId: `${prefix}:${OTHER_CALL}`,
			actor: PARENT,
			expectedGeneration: generation,
			context: {
				declaredFiles: [CODER_FILE],
				baseline: captureWorkspaceSnapshot(fx.workdir),
				workflowGeneration: generation,
			},
			worktree: {
				callID: OTHER_CALL,
				parentSessionId: PARENT,
				taskId: TASK_ID,
				planTaskId: TASK_ID,
				worktreePath: fx.workdir,
				branchName: BRANCH,
				worktreeId: 'lane-1',
				worktreeSessionId: 'newer-coder',
				mergeStrategy: 'merge',
				laneIndex: 0,
				worktreeDir: null,
			},
		});
	}

	test('a live owner of the lane stops the retry', async () => {
		await dispatchCoder(fx);
		fx.setGit('timeout');
		await deliverCompletion(fx);
		fx.setGit('healthy');
		registerOwner(readRecord(fx).createdAt + 1);
		fs.writeFileSync(path.join(fx.workdir, CODER_FILE), HALF_DONE);

		await createMaintenance(fx)();
		expectLaneUntouched(0);
		expect(mainFile(fx)).toBeNull();
	});

	test('an owner that appears while the lane is read stops the merge', async () => {
		await dispatchCoder(fx);
		fx.setGit('timeout');
		await deliverCompletion(fx);
		fx.setGit('healthy');
		fs.writeFileSync(path.join(fx.workdir, CODER_FILE), HALF_DONE);
		const spawn = snapshotInternals.bunSpawn;
		const later = readRecord(fx).createdAt + 1;
		snapshotInternals.bunSpawn = ((...args: Parameters<typeof spawn>) => {
			registerOwner(later);
			return spawn(...args);
		}) as typeof spawn;

		await createMaintenance(fx)();
		expectLaneUntouched(0);
		expect(mainFile(fx)).toBeNull();
	});

	test('an unreadable owner store keeps the settlement open', async () => {
		await dispatchCoder(fx);
		fx.setGit('timeout');
		await deliverCompletion(fx);
		fx.setGit('healthy');
		const owners = damageOwnerStore();
		const maintain = createMaintenance(fx);
		await maintain();
		expect(fx.mergeCount()).toBe(0);
		expect(readRecord(fx).coderSettlement?.state).toBe('settling');

		fs.unlinkSync(owners);
		await maintain();
		expect(fx.mergeCount()).toBe(1);
		expect(readRecord(fx).coderSettlement?.state).toBe('settled');
	});

	// Leftovers of an OLDER launch of the task must not stop good work.
	const leftovers: [string, () => void | Promise<void>][] = [
		['provisioning marker', () => leaveMarker()],
		['tracking entry', () => registerOwner(1)],
		['settlement log', () => launchOther()],
	];
	for (const [name, leave] of leftovers) {
		test(`an older ${name} does not stop the retry`, async () => {
			await leave();
			await dispatchCoder(fx);
			fx.setGit('timeout');
			await deliverCompletion(fx);
			fx.setGit('healthy');
			await createMaintenance(fx)();
			expect(fx.mergeCount()).toBe(1);
			expect(mainFile(fx)).toBe(CODER_BYTES);
		});
	}

	test('a later dispatch that was refused is not a newer launch', async () => {
		await dispatchCoder(fx);
		fs.rmSync(path.join(fx.workdir, CODER_FILE));
		await launchOther('coder-preflight');
		fs.writeFileSync(path.join(fx.workdir, CODER_FILE), CODER_BYTES);
		fx.setGit('timeout');
		await deliverCompletion(fx);
		fx.setGit('healthy');
		await createMaintenance(fx)();
		expect(fx.mergeCount()).toBe(1);
		expect(mainFile(fx)).toBe(CODER_BYTES);
	});

	test('older leftovers and a damaged marker do not stop a first attempt', async () => {
		leaveMarker();
		registerOwner(1);
		await dispatchCoder(fx);
		damageOwnerStore();
		await deliverCompletion(fx);
		expect(fx.mergeCount()).toBe(1);
		expect(mainFile(fx)).toBe(CODER_BYTES);
	});

	test('a first attempt does not merge the lane of a newer launch', async () => {
		await dispatchCoder(fx);
		registerOwner(readRecord(fx).createdAt + 1);
		fs.writeFileSync(path.join(fx.workdir, CODER_FILE), HALF_DONE);
		await deliverCompletion(fx);
		expectLaneUntouched(0);
	});
});
