/**
 * Issue #4331 part C — shared fixtures: a real temp repository, one completed
 * background coder (worktree lane or shared root), and a switchable git outage
 * on the workspace-snapshot seams. Setup git goes through node:child_process
 * directly, so the outage never touches it.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	bindBackgroundCoderReservation,
	findByCorrelationId,
	maintainBackgroundDelegations,
	recordPendingDelegation,
	reserveBackgroundCoderSlot,
} from '../../../src/background/pending-delegations';
import {
	captureWorkspaceSnapshot,
	_internals as snapshotInternals,
} from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import {
	resetStandardWorktreeIsolationState,
	_internals as worktreeInternals,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import {
	beginCoderSettlement,
	releaseCoderDispatchOwnership,
} from '../../../src/workflow/coder-settlement';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

export const PARENT = 'parent';
export const TASK_ID = '4.2';
export const CALL_ID = 'git-timeout-call';
export const CORRELATION_ID = 'git-timeout-coder';
export const TRANSITION_ID = `coder:${CALL_ID}`;
export const BRANCH = 'swarm/lane/git-timeout-coder';
export const CODER_FILE = 'src/coder-feature.ts';
export const CODER_BYTES = 'export const coderFeature = true;\n';

/** Above the 60 s closeout replay floor. */
const PASS_STEP_MS = 61_000;
/** More passes than the replay budget of 5. */
export const EXHAUSTING_PASSES = 8;
const HEALTHY_GIT_LIMIT_MS = 30_000;
const OUTAGE_GIT_LIMIT_MS = 30;

export function git(directory: string, args: string[]): string {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdio: ['ignore', 'pipe', 'pipe'],
		encoding: 'utf8',
		timeout: 30_000,
		maxBuffer: 256 * 1024,
		windowsHide: true,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(result.stderr || `git exited ${result.status}`);
	}
	return result.stdout.trim();
}

export type GitFault = 'healthy' | 'timeout' | 'fail';

export interface Fixture {
	directory: string;
	/** Lane path for a worktree coder, else the main checkout. */
	workdir: string;
	mergeCount: () => number;
	/** Snapshot git calls answered by the injected fault so far. */
	faultHits: () => number;
	setGit: (fault: GitFault) => void;
	dispose: () => void;
}

export function createFixture(options: {
	worktree: boolean;
	/** Leave the shared root without any commit. */
	unborn?: boolean;
}): Fixture {
	resetSwarmState();
	const safe = createSafeTestDir('swarm-4331-git-timeout-');
	const directory = safe.dir;
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	git(directory, ['init', '--initial-branch=main']);
	git(directory, ['config', 'user.email', 'tests@example.invalid']);
	git(directory, ['config', 'user.name', 'Tests']);
	git(directory, ['config', 'core.autocrlf', 'false']);
	git(directory, ['config', 'commit.gpgsign', 'false']);
	fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
	if (options.unborn) {
		fs.rmSync(path.join(directory, 'base.txt'));
	} else {
		git(directory, ['add', 'base.txt']);
		git(directory, ['commit', '-m', 'test: seed repository']);
	}
	fs.appendFileSync(
		path.join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n.swarm-worktrees/\n',
	);
	let workdir = directory;
	if (options.worktree) {
		workdir = path.join(directory, '.swarm-worktrees', 'lane-1');
		fs.mkdirSync(path.dirname(workdir), { recursive: true });
		git(directory, ['worktree', 'add', '-b', BRANCH, workdir, 'HEAD']);
	}

	const realSpawnSync = snapshotInternals.spawnSync;
	const realBunSpawn = snapshotInternals.bunSpawn;
	const realLimit = snapshotInternals.gitTimeoutMs;
	const realMerge = worktreeInternals.attemptMergeBackFromDirty;
	let fault: GitFault = 'healthy';
	let hits = 0;
	let merges = 0;

	const setGit = (next: GitFault): void => {
		fault = next;
		snapshotInternals.gitTimeoutMs =
			next === 'timeout' ? OUTAGE_GIT_LIMIT_MS : HEALTHY_GIT_LIMIT_MS;
	};

	snapshotInternals.spawnSync = ((command, args, spawnOptions) => {
		if (fault === 'healthy') {
			return realSpawnSync(command, args, {
				...spawnOptions,
				timeout: HEALTHY_GIT_LIMIT_MS,
			});
		}
		hits += 1;
		const base = {
			output: [],
			stdout: Buffer.alloc(0),
			stderr: Buffer.alloc(0),
		};
		if (fault === 'fail') {
			return { ...base, pid: 1, status: 128, signal: null };
		}
		return {
			...base,
			pid: 0,
			status: null,
			signal: 'SIGTERM',
			error: Object.assign(new Error('spawnSync git ETIMEDOUT'), {
				code: 'ETIMEDOUT',
			}),
		};
	}) as typeof spawnSync;

	snapshotInternals.bunSpawn = ((command, spawnOptions) => {
		if (fault === 'healthy') return realBunSpawn(command, spawnOptions);
		hits += 1;
		const hang = fault === 'timeout';
		const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
		const stream = () =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					if (hang) controllers.push(controller);
					else controller.close();
				},
			});
		return {
			exited: hang ? new Promise<number>(() => {}) : Promise.resolve(128),
			stdout: stream(),
			stderr: stream(),
			kill: () => {
				for (const controller of controllers.splice(0)) {
					try {
						controller.close();
					} catch {
						// The reader already cancelled this stream.
					}
				}
			},
		} as unknown as ReturnType<typeof realBunSpawn>;
	}) as typeof realBunSpawn;

	worktreeInternals.attemptMergeBackFromDirty = async (...args) => {
		merges += 1;
		return realMerge(...args);
	};
	setGit('healthy');

	return {
		directory,
		workdir,
		mergeCount: () => merges,
		faultHits: () => hits,
		setGit,
		dispose: () => {
			snapshotInternals.spawnSync = realSpawnSync;
			snapshotInternals.bunSpawn = realBunSpawn;
			snapshotInternals.gitTimeoutMs = realLimit;
			worktreeInternals.attemptMergeBackFromDirty = realMerge;
			releaseCoderDispatchOwnership(directory, TASK_ID, TRANSITION_ID);
			resetStandardWorktreeIsolationState();
			resetSwarmState();
			closeAllProjectDbs();
			safe.cleanup();
		},
	};
}

export interface DispatchOptions {
	/** Record a foreground settlement WAL (worktree lane only). */
	wal?: boolean;
	/** Own a real admission slot (max concurrency 1). */
	reservation?: boolean;
	/** Damage the attribution baseline the record keeps. */
	baselineChangedFiles?: null;
	/** Files the coder declared; defaults to its one file. */
	declaredFiles?: string[];
	/** Record the PR head (`@{upstream}`) in the baseline. */
	trackPrHead?: boolean;
	/** Uncommitted file present before the baseline is captured. */
	dirtyBeforeBaseline?: boolean;
}

/** Record a background coder, then let it write its declared file. */
export async function dispatchCoder(
	fixture: Fixture,
	options: DispatchOptions = {},
): Promise<void> {
	const { directory, workdir } = fixture;
	const isWorktree = workdir !== directory;
	const session = ensureAgentSession(PARENT, 'architect', directory);
	session.currentTaskId = TASK_ID;
	session.lastCoderDelegationTaskId = TASK_ID;

	let reservationId: string | undefined;
	if (options.reservation) {
		const claim = await reserveBackgroundCoderSlot(directory, {
			parentSessionId: PARENT,
			planTaskId: TASK_ID,
			callID: CALL_ID,
			maxConcurrent: 1,
		});
		if (!claim.ok) throw new Error('setup: could not reserve the coder slot');
		reservationId = claim.reservation.reservationId;
		const bound = await bindBackgroundCoderReservation(directory, {
			reservationId,
			parentSessionId: PARENT,
			planTaskId: TASK_ID,
			callID: CALL_ID,
			correlationId: CORRELATION_ID,
		});
		if (!bound) throw new Error('setup: could not bind the coder slot');
	}

	if (options.dirtyBeforeBaseline) {
		fs.writeFileSync(path.join(workdir, 'pre-existing.txt'), 'dirt\n');
	}
	const captured = {
		...captureWorkspaceSnapshot(workdir),
		...(options.trackPrHead
			? { prHeadSha: git(workdir, ['rev-parse', '@{upstream}']) }
			: {}),
	};
	const baseline =
		options.baselineChangedFiles === null
			? { ...captured, changedFiles: null }
			: captured;
	const worktree = isWorktree
		? {
				callID: CALL_ID,
				parentSessionId: PARENT,
				taskId: TASK_ID,
				planTaskId: TASK_ID,
				worktreePath: workdir,
				branchName: BRANCH,
				worktreeId: 'lane-1',
				worktreeSessionId: CORRELATION_ID,
				mergeStrategy: 'merge' as const,
				laneIndex: 0,
				worktreeDir: null,
			}
		: undefined;
	if (options.wal) {
		await beginCoderSettlement({
			directory,
			taskId: TASK_ID,
			transitionId: TRANSITION_ID,
			actor: PARENT,
			expectedGeneration: 0,
			context: {
				declaredFiles: [CODER_FILE],
				baseline,
				workflowGeneration: 0,
			},
			worktree,
		});
	}
	await recordPendingDelegation(directory, {
		correlationId: CORRELATION_ID,
		jobId: 'git-timeout-job',
		subagentSessionId: CORRELATION_ID,
		parentSessionId: PARENT,
		callID: CALL_ID,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: TASK_ID,
		evidenceTaskId: TASK_ID,
		...(reservationId ? { coderReservationId: reservationId } : {}),
		workspace: baseline,
		taskChangeContext: {
			declaredFiles: options.declaredFiles ?? [CODER_FILE],
			baseline,
		},
		...(worktree ? { worktree } : {}),
	});
	fs.mkdirSync(path.join(workdir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(workdir, CODER_FILE), CODER_BYTES);
}

/** Deliver the host's completion event (registers the closeout reconciler). */
export async function deliverCompletion(fixture: Fixture): Promise<void> {
	await createBackgroundCompletionObserver({
		config: { enabled: true },
		directory: fixture.directory,
	}).event({
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: PARENT,
					text:
						`<task id="${CORRELATION_ID}" state="completed">` +
						'<task_result>done</task_result></task>',
				},
			},
		},
	});
}

/** One maintenance pass per step, each past the replay floor. */
export function createMaintenance(fixture: Fixture) {
	let now = Date.now();
	return async (passes = 1): Promise<void> => {
		for (let i = 0; i < passes; i++) {
			now += PASS_STEP_MS;
			await maintainBackgroundDelegations(fixture.directory, { now });
		}
	};
}

export function readRecord(fixture: Fixture) {
	const record = findByCorrelationId(fixture.directory, CORRELATION_ID);
	if (!record) throw new Error('coder record is missing');
	return record;
}

/** Ask for the parent's single coder slot on behalf of another task. */
export async function reserveOtherTask(fixture: Fixture, label: string) {
	const claim = await reserveBackgroundCoderSlot(fixture.directory, {
		parentSessionId: PARENT,
		planTaskId: '2.1',
		callID: `other-call-${label}`,
		maxConcurrent: 1,
	});
	return claim.ok ? 'granted' : claim.reason;
}

export function mainFile(fixture: Fixture): string | null {
	const file = path.join(fixture.directory, CODER_FILE);
	return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

export function laneFile(fixture: Fixture): string | null {
	const file = path.join(fixture.workdir, CODER_FILE);
	return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}
