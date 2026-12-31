/**
 * Issue #4234 fail-safe: `markCoderSettlementUntrackedAsync` records on a
 * DISPATCHED coder-settlement WAL that its coder was launched as an untracked
 * background subagent, and `recoverCoderSettlement`'s CODER_DISPATCH_IN_PROGRESS
 * refusals then append `untrackedAsyncCoderHint(taskId)` (and only then).
 *
 * R3-7 legs: (a) live foreign pid refuses with the hint, (b) a dead-owner WAL
 * self-heals with no refusal, (c) with stale reclaim disabled and the claim
 * held in-process the refusal persists and carries the hint, (d) the same
 * refusal without the marker is the old text exactly.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot.js';
import { resetSwarmState } from '../../../src/state.js';
import {
	beginCoderSettlement,
	markCoderSettlementUntrackedAsync,
	recoverCoderSettlement,
	_internals as settlementInternals,
	untrackedAsyncCoderHint,
} from '../../../src/workflow/coder-settlement.js';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';
import { git } from '../../helpers/stale-worktree-2236.js';

const TASK_ID = '1.1';
const TID = 'coder:call-untracked-async-4234';
const HINT = untrackedAsyncCoderHint(TASK_ID);

let directory = '';
let cleanup = (): void => {};

const walPath = (): string =>
	path.join(directory, '.swarm', 'coder-settlements', `${TASK_ID}.json`);
const walBytes = (): string => fs.readFileSync(walPath(), 'utf8');
const readWalJson = (): Record<string, unknown> => JSON.parse(walBytes());
const patchWal = (patch: Record<string, unknown>): void => {
	const serialized = JSON.stringify({ ...readWalJson(), ...patch });
	fs.writeFileSync(walPath(), serialized);
	// #4240: re-seal the head over the patched WAL bytes.
	commitWorkflowWalHead(
		'coder-settlement',
		walPath(),
		TASK_ID,
		Buffer.from(serialized),
	);
};

async function begin(transitionId = TID): Promise<void> {
	await beginCoderSettlement({
		directory,
		taskId: TASK_ID,
		transitionId,
		actor: 'architect',
		expectedGeneration: 0,
		context: {
			declaredFiles: ['src/feature.ts'],
			baseline: captureWorkspaceSnapshot(directory),
			workflowGeneration: 0,
		},
	});
}

const mark = (transitionId = TID) =>
	markCoderSettlementUntrackedAsync({
		directory,
		taskId: TASK_ID,
		transitionId,
	});

async function refusalMessage(): Promise<string> {
	try {
		await recoverCoderSettlement(directory, TASK_ID);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error('expected CODER_DISPATCH_IN_PROGRESS, recovery succeeded');
}

function deadPid(): number {
	const dead = spawnSync(process.execPath, ['--version'], {
		stdin: 'ignore',
		encoding: 'utf8',
		timeout: 15_000,
		windowsHide: true,
	});
	expect(typeof dead.pid).toBe('number');
	return dead.pid;
}

beforeEach(() => {
	resetSwarmState();
	settlementInternals.liveDispatches.clear();
	({ dir: directory, cleanup } = createSafeTestDir('coder-untracked-4234-'));
	git(directory, ['init']);
	git(directory, ['config', 'user.email', 'tests@example.com']);
	git(directory, ['config', 'user.name', 'Tests']);
	fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
	fs.writeFileSync(
		path.join(directory, 'src', 'feature.ts'),
		'export const feature = 1;\n',
	);
	git(directory, ['add', '.']);
	git(directory, ['commit', '-m', 'seed']);
	fs.appendFileSync(
		path.join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n',
	);
});

afterEach(() => {
	mock.restore();
	settlementInternals.liveDispatches.clear();
	resetSwarmState();
	cleanup();
});

describe('markCoderSettlementUntrackedAsync (#4234)', () => {
	test('writes untrackedAsync:true for the matching DISPATCHED WAL and changes nothing else', async () => {
		await begin();
		const before = readWalJson();
		expect(before.state).toBe('DISPATCHED');
		expect('untrackedAsync' in before).toBe(false);

		expect(await mark()).toBe(true);

		expect(readWalJson()).toEqual({ ...before, untrackedAsync: true });
		// The WAL stays owned and DISPATCHED: the task stays blocked.
		expect(readWalJson().state).toBe('DISPATCHED');
		expect(
			settlementInternals.liveDispatches.has(
				settlementInternals.dispatchKey(directory, TASK_ID, TID),
			),
		).toBe(true);
	});

	test('is idempotent: a second mark returns true and rewrites nothing', async () => {
		await begin();
		expect(await mark()).toBe(true);
		const afterFirst = walBytes();
		const mtime = fs.statSync(walPath()).mtimeMs;
		expect(await mark()).toBe(true);
		expect(walBytes()).toBe(afterFirst);
		expect(fs.statSync(walPath()).mtimeMs).toBe(mtime);
	});

	test('returns false and creates nothing when there is no WAL', async () => {
		expect(await mark()).toBe(false);
		expect(fs.existsSync(walPath())).toBe(false);
	});

	test('returns false and writes nothing for a replaced WAL (other transitionId)', async () => {
		await begin();
		const before = walBytes();
		expect(await mark('coder:some-other-call')).toBe(false);
		expect(walBytes()).toBe(before);
		expect('untrackedAsync' in readWalJson()).toBe(false);
	});

	for (const state of ['COMMITTED', 'ABORTED', 'PREPARED'] as const) {
		test(`returns false and writes nothing for a ${state} WAL`, async () => {
			await begin();
			patchWal(
				state === 'ABORTED'
					? { state, abortReason: 'test abort', cleanupComplete: true }
					: state === 'PREPARED'
						? { state, accepted: false, testEngineerExempt: false }
						: { state, accepted: false },
			);
			const before = walBytes();
			expect(await mark()).toBe(false);
			expect(walBytes()).toBe(before);
			expect('untrackedAsync' in readWalJson()).toBe(false);
		});
	}
});

describe('recoverCoderSettlement untracked-async hint (#4234 R3-7)', () => {
	test('hint names the config key, the recover command, and the force escape', () => {
		expect(HINT).toContain('hooks.background_subagents: true');
		expect(HINT).toContain(`/swarm recover ${TASK_ID}`);
		expect(HINT).toContain(`/swarm recover ${TASK_ID} --force`);
		expect(untrackedAsyncCoderHint('2.7')).toContain('/swarm recover 2.7');
		expect(untrackedAsyncCoderHint('2.7')).not.toContain(TASK_ID);
		// PR #4247 review F-1: recover is human-only, so the agent asks the user,
		// and a non-force recover waits for the stale-claim TTL.
		expect(HINT).toContain(`ask the user to run \`/swarm recover ${TASK_ID}\``);
		expect(HINT).toContain('human-only');
		expect(HINT).toContain('stale-claim TTL');
		expect(HINT).not.toMatch(/then run `\/swarm recover/);
	});

	test('(a)+(d) live foreign pid: the refusal gains exactly one space plus the hint once the WAL is marked, and is the old text before', async () => {
		await begin();
		settlementInternals.liveDispatches.clear();
		// process.ppid is alive for the whole run and is not this process.
		patchWal({ processId: process.ppid });

		const unmarked = await refusalMessage();
		expect(unmarked).toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(unmarked).toContain(`pid ${process.ppid}`);
		expect(unmarked).not.toContain('background_subagents');
		expect(unmarked.endsWith('do not remove the WAL by hand.')).toBe(true);

		patchWal({ untrackedAsync: true });
		const marked = await refusalMessage();
		expect(marked).toBe(`${unmarked} ${HINT}`);
		expect(marked).toContain('hooks.background_subagents: true');
		expect(marked).toContain(`/swarm recover ${TASK_ID}`);
		expect(readWalJson().state).toBe('DISPATCHED');
	});

	test('an explicit untrackedAsync:false carries no hint', async () => {
		await begin();
		settlementInternals.liveDispatches.clear();
		patchWal({ processId: process.ppid, untrackedAsync: false });
		const message = await refusalMessage();
		expect(message).toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(message).not.toContain('background_subagents');
	});

	test('(b) a dead-owner WAL with untrackedAsync self-heals with no refusal', async () => {
		await begin();
		settlementInternals.liveDispatches.clear();
		patchWal({ processId: deadPid(), untrackedAsync: true });

		const result = await recoverCoderSettlement(directory, TASK_ID);

		expect(result).not.toBeNull();
		expect(result?.accepted).toBe(false);
		expect(readWalJson().state).toBe('COMMITTED');
	}, 30_000);

	test('(c) stale reclaim disabled and the claim held in-process: the refusal persists and carries the hint', async () => {
		const ttl = spyOn(
			settlementInternals,
			'resolveDispatchStaleTtlMs',
		).mockReturnValue(null);
		await begin();
		await mark();
		expect(
			settlementInternals.liveDispatches.has(
				settlementInternals.dispatchKey(directory, TASK_ID, TID),
			),
		).toBe(true);
		// Ancient WAL: still not reclaimable while the reclaim is disabled.
		spyOn(settlementInternals, 'now').mockReturnValue(
			4_102_444_800_000, // fixed instant (2100-01-01), far past any WAL stamp
		);
		const message = await refusalMessage();
		expect(message).toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(message.endsWith(` ${HINT}`)).toBe(true);
		expect(ttl).toHaveBeenCalled();
		expect(readWalJson().state).toBe('DISPATCHED');
		expect(
			settlementInternals.liveDispatches.has(
				settlementInternals.dispatchKey(directory, TASK_ID, TID),
			),
		).toBe(true);
	});

	test('(c, control) the same disabled-reclaim refusal without the marker is the old text exactly', async () => {
		spyOn(settlementInternals, 'resolveDispatchStaleTtlMs').mockReturnValue(
			null,
		);
		await begin();
		const unmarked = await refusalMessage();
		expect(unmarked).toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(unmarked).not.toContain('background_subagents');
		expect(unmarked.endsWith('do not remove the WAL by hand.')).toBe(true);
		await mark();
		expect(await refusalMessage()).toBe(`${unmarked} ${HINT}`);
	});

	test('the live-coder veto refusal (past the stale TTL) also carries the hint', async () => {
		const ttlMs = 2 * 3_600_000;
		spyOn(settlementInternals, 'resolveDispatchStaleTtlMs').mockReturnValue(
			ttlMs,
		);
		spyOn(settlementInternals, 'findLiveCoderActivity').mockReturnValue({
			reason: 'recent-activity',
			sessionId: 'sibling-coder-session',
			sinceMs: 60_000,
		} as never);
		await begin();
		await mark();
		const recordedAt = Date.parse(String(readWalJson().recordedAt));
		spyOn(settlementInternals, 'now').mockReturnValue(recordedAt + ttlMs + 1);
		const message = await refusalMessage();
		expect(message).toContain(
			'reclaim is vetoed while a coder may still be running',
		);
		expect(message).toContain('sibling-coder-session');
		expect(message.endsWith(` ${HINT}`)).toBe(true);
	});
});
