/**
 * Mutation-driven gap pins for PR #4200 (#4199): branches the PR's own tests
 * leave unobserved — the 24 h boundary and default cap, below-capacity
 * retention, a failed unlink, the foreign-pid guard on a stale claim, the
 * one-resolve-per-listing contract, a failed recovery after the up-front
 * release, the recover.ts wording branches (ttl rounding, mixed force/stale
 * warning, no warning without a release), the status wording, and the
 * epic close/start treatment of a stale vs fresh in-process claim.
 * Every clock is injected (`now` / receivedAt); nothing reads the wall time.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	listPendingCompletions,
	pendingCompletionsInternals,
	recordPendingCompletion,
} from '../../../src/background/pending-completions';
import { handleRecoverCommand } from '../../../src/commands/recover';
import type { PluginConfig } from '../../../src/config';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import {
	closeEpic,
	_internals as closeInternals,
} from '../../../src/epic/close';
import { epicSentinelExists } from '../../../src/epic/lifecycle';
import {
	findInFlightCoderWork,
	_internals as startInternals,
} from '../../../src/epic/start';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import {
	listCoderSettlementWalStates,
	recoverStaleCoderSettlements,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { classifySettlementWalState } from '../../../src/workflow/task-recovery-status';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { openEpicForTest } from '../../helpers/epic-lifecycle';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock, type Restore } from '../../helpers/test-clock';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import { createStartProject } from '../epic/start-fixture';

const HOUR = 60 * 60_000;
const NOW = 1_800_000_000_000;
const TTL_STUB = 2 * HOUR;
const PARENT = 'ses_gap_parent_000001';
const [CH_A, CH_B, CH_C] = [
	'ses_gap_child_aaaa',
	'ses_gap_child_bbbb',
	'ses_gap_child_cccc',
];
const NEW_CHILD = 'ses_gap_child_dddd';

function git(directory: string, args: string[]): void {
	const r = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 10_000,
		windowsHide: true,
	});
	if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}

function eventsOf(
	directory: string,
	type: string,
): Array<Record<string, unknown>> {
	const file = path.join(directory, '.swarm', 'events.jsonl');
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Record<string, unknown>)
		.filter((e) => e.type === type);
}

describe('pending-completions capacity reap: boundary, default cap, retention (#4199)', () => {
	let directory = '';
	let cleanup = (): void => {};
	const realMax = pendingCompletionsInternals.maxEntries;
	const realUnlink = fs.promises.unlink;
	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('gap-pending-'));
		fs.mkdirSync(path.join(directory, '.swarm', 'pending-completions'), {
			recursive: true,
		});
	});
	afterEach(() => {
		pendingCompletionsInternals.maxEntries = realMax;
		fs.promises.unlink = realUnlink;
		resetSwarmState();
		closeAllProjectDbs();
		cleanup();
	});
	const envelope = (c: string) =>
		`<task id="${c}" state="error">\n<task_error>x</task_error>\n</task>`;
	function write(child: string, receivedAt: number, attempts: number): void {
		fs.writeFileSync(
			path.join(directory, '.swarm', 'pending-completions', `${child}.json`),
			`${JSON.stringify({ schemaVersion: 1, childSessionId: child, parentSessionId: PARENT, state: 'error', text: envelope(child), receivedAt, source: 'pump', attempts })}\n`,
		);
	}
	const park = (child: string) =>
		recordPendingCompletion(directory, {
			childSessionId: child,
			parentSessionId: PARENT,
			state: 'error',
			text: envelope(child),
			source: 'pump',
			now: NOW,
		});
	const reaped = () =>
		eventsOf(directory, 'pending_completion').filter(
			(e) => e.action === 'stale-reaped',
		);

	test('the shipped default cap is exactly 24 h; exactly-24 h is kept, 24 h + 1 ms is reaped with its non-zero attempts', async () => {
		expect(pendingCompletionsInternals.maxEntryAgeMs).toBe(24 * HOUR);
		pendingCompletionsInternals.maxEntries = 2;
		write(CH_A, NOW - 24 * HOUR, 0);
		write(CH_B, NOW - 24 * HOUR - 1, 3);
		expect(await park(NEW_CHILD)).toBe(true);
		expect(
			(await listPendingCompletions(directory))
				.map((e) => e.childSessionId)
				.sort(),
		).toEqual([CH_A, NEW_CHILD].sort());
		expect(reaped()).toEqual([
			expect.objectContaining({
				childSessionId: CH_B,
				reason: 'max-age',
				attempts: 3,
				receivedAt: new Date(NOW - 24 * HOUR - 1).toISOString(),
			}),
		]);
	});

	test('below capacity nothing is reaped by age, however old', async () => {
		pendingCompletionsInternals.maxEntries = 3;
		write(CH_A, NOW - 30 * HOUR, 0);
		write(CH_B, NOW + 30 * HOUR, 0);
		expect(await park(NEW_CHILD)).toBe(true);
		expect(
			(await listPendingCompletions(directory))
				.map((e) => e.childSessionId)
				.sort(),
		).toEqual([CH_A, CH_B, NEW_CHILD].sort());
		expect(reaped()).toHaveLength(0);
	});

	test('an expired entry whose unlink fails (EACCES) is neither counted nor audited: the capture is refused', async () => {
		pendingCompletionsInternals.maxEntries = 1;
		write(CH_C, NOW - 48 * HOUR, 0);
		const target = path.join(
			directory,
			'.swarm',
			'pending-completions',
			`${CH_C}.json`,
		);
		fs.promises.unlink = (async (p: fs.PathLike) => {
			if (String(p) === target)
				throw Object.assign(new Error('denied'), { code: 'EACCES' });
			return realUnlink(p);
		}) as typeof fs.promises.unlink;
		expect(await park(NEW_CHILD)).toBe(false);
		expect(fs.existsSync(target)).toBe(true);
		expect(reaped()).toHaveLength(0);
	});
});

describe('stale in-process claim: guards, listing contract, failed recovery, recover surface (#4199)', () => {
	let directory = '';
	let cleanup = (): void => {};
	const realNow = settlementInternals.now;
	const realResolve = settlementInternals.resolveDispatchStaleTtlMs;
	const TTL = 2 * HOUR;
	const cfg = {
		max_iterations: 5,
		qa_retry_limit: 3,
		inject_phase_reminders: true,
		hooks: { delegation_gate: true },
		worktree: { policy: 'disabled' },
	} as PluginConfig;
	const walFile = (id: string) =>
		path.join(directory, '.swarm', 'coder-settlements', `${id}.json`);
	const readWal = (id: string) =>
		JSON.parse(fs.readFileSync(walFile(id), 'utf8')) as Record<string, unknown>;
	// #4240: re-seal the head over the WAL bytes currently on disk for `id`.
	const sealWal = (id: string) =>
		commitWorkflowWalHead(
			'coder-settlement',
			walFile(id),
			id,
			fs.readFileSync(walFile(id)),
		);
	const t0 = () => Date.parse(String(readWal('1.1').recordedAt));
	const releaseEvents = () =>
		eventsOf(directory, 'coder_settlement').filter(
			(e) => e.stage === 'ownership-release',
		);
	const claimed = (id: string, tr: string) =>
		settlementInternals.liveDispatches.has(
			settlementInternals.dispatchKey(directory, id, tr),
		);
	/** Fabricate a sibling WAL cloned from 1.1 (own transition, own recordedAt). */
	function clone(
		id: string,
		transitionId: string,
		recordedAtMs: number,
		claim: boolean,
	): void {
		fs.writeFileSync(
			walFile(id),
			JSON.stringify({
				...readWal('1.1'),
				taskId: id,
				transitionId,
				recordedAt: new Date(recordedAtMs).toISOString(),
			}),
		);
		sealWal(id);
		if (claim)
			settlementInternals.liveDispatches.add(
				settlementInternals.dispatchKey(directory, id, transitionId),
			);
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL;
		({ dir: directory, cleanup } = createSafeTestDir('gap-stale-'));
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 't@example.com']);
		git(directory, ['config', 'user.name', 'T']);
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
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['src/feature.ts'] },
			{ id: '1.2', files: ['src/feature.ts'] },
			{ id: '1.3', files: ['src/feature.ts'] },
		]);
		ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
		await createDelegationGateHook(cfg, directory).toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'gap' },
			{
				args: {
					subagent_type: 'coder',
					task_id: '1.1',
					prompt:
						'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
				},
			},
		);
	});
	afterEach(() => {
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolve;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	test('a non-string project directory resolves to null (disabled), never a TTL', () => {
		expect(realResolve(undefined as never)).toBeNull();
		expect(realResolve(5 as never)).toBeNull();
	});

	test('a stale claim whose WAL pid is a LIVE foreign process is still refused and never released', async () => {
		const wal = readWal('1.1');
		wal.processId = process.ppid;
		fs.writeFileSync(walFile('1.1'), JSON.stringify(wal));
		sealWal('1.1');
		settlementInternals.now = () => t0() + 10 * TTL;
		await expect(
			settlementInternals.recoverCoderSettlement(directory, '1.1'),
		).rejects.toThrow('CODER_DISPATCH_IN_PROGRESS');
		expect(readWal('1.1').state).toBe('DISPATCHED');
		expect(claimed('1.1', String(wal.transitionId))).toBe(true);
		expect(releaseEvents()).toHaveLength(0);
		const { results } = await recoverStaleCoderSettlements(directory);
		expect(results).toEqual([
			expect.objectContaining({
				taskId: '1.1',
				outcome: 'owned_by_live_foreign_pid',
			}),
		]);
	});

	test('the TTL is resolved once per listing, only when a claim exists', async () => {
		let calls = 0;
		settlementInternals.resolveDispatchStaleTtlMs = () => {
			calls++;
			return TTL;
		};
		settlementInternals.liveDispatches.clear();
		await listCoderSettlementWalStates(directory);
		expect(calls).toBe(0);
		settlementInternals.now = () => t0() + HOUR;
		clone('1.2', 'coder:gap-2', t0(), true);
		settlementInternals.liveDispatches.add(
			settlementInternals.dispatchKey(
				directory,
				'1.1',
				String(readWal('1.1').transitionId),
			),
		);
		clone('1.3', 'coder:gap-3', t0(), false);
		const { states } = await listCoderSettlementWalStates(directory);
		expect(calls).toBe(1);
		expect(
			states.map((s) => [s.taskId, s.ownedInProcess, s.inProcessClaimTtlMs]),
		).toEqual([
			['1.1', true, TTL],
			['1.2', true, TTL],
			['1.3', false, undefined],
		]);
	});

	test('a recovery that throws AFTER the up-front release leaves no leaked claim and is not re-audited on retry', async () => {
		const tr = String(readWal('1.1').transitionId);
		settlementInternals.now = () => t0() + TTL + 1;
		fs.rmSync(path.join(directory, '.git'), { recursive: true, force: true });
		await expect(
			settlementInternals.recoverCoderSettlement(directory, '1.1'),
		).rejects.toThrow('CODER_SETTLEMENT_RECOVERY_UNCERTAIN');
		expect(claimed('1.1', tr)).toBe(false);
		expect(readWal('1.1').state).toBe('DISPATCHED');
		expect(releaseEvents()).toHaveLength(1);
		await expect(
			settlementInternals.recoverCoderSettlement(directory, '1.1'),
		).rejects.toThrow('CODER_SETTLEMENT_RECOVERY_UNCERTAIN');
		expect(releaseEvents()).toHaveLength(1);
	});

	test('recover wording: ttl minutes are rounded, non-hour TTLs stay in minutes, the horizon names its formula', async () => {
		settlementInternals.now = () => t0() + 1000;
		settlementInternals.resolveDispatchStaleTtlMs = () => 5_430_000; // 90.5 min
		const rounded = await handleRecoverCommand(directory, []);
		expect(rounded).toContain(
			'older than 91m (the longest coder max_duration_minutes + 30m of any project or worktree lane loaded in this process, at least 2h)',
		);
		settlementInternals.resolveDispatchStaleTtlMs = () => 150 * 60_000;
		expect(await handleRecoverCommand(directory, [])).toContain(
			'older than 150m (',
		);
		settlementInternals.resolveDispatchStaleTtlMs = () => 3 * HOUR;
		expect(await handleRecoverCommand(directory, [])).toContain(
			'older than 3h (',
		);
	});

	test('recover warning: a mixed --force (fresh) + stale-ttl run names --force; a plain dead-owner recovery warns about nothing', async () => {
		settlementInternals.now = () => t0() + TTL + 60_000;
		clone('1.2', 'coder:gap-fresh', t0() + TTL, true);
		const mixed = await handleRecoverCommand(directory, ['--force']);
		expect(mixed).toContain('in-process ownership released by --force');
		expect(mixed).toContain('reclaimed without --force');
		expect(mixed).toContain(
			'--force released in-process ownership, and stale in-process ownership (older than the stale-claim TTL) was reclaimed, before recovery',
		);
		expect(mixed).not.toContain('Stale in-process ownership (older than');
	});

	test('recover warning: no warning or release wording when the recovery needed no ownership release', async () => {
		settlementInternals.liveDispatches.clear();
		const dead = spawnSync(process.execPath, ['--version'], {
			stdin: 'ignore',
			encoding: 'utf8',
			timeout: 15_000,
			windowsHide: true,
		}).pid;
		if (dead === undefined) throw new Error('no pid');
		const wal = readWal('1.1');
		wal.processId = dead;
		fs.writeFileSync(walFile('1.1'), JSON.stringify(wal));
		sealWal('1.1');
		const out = await handleRecoverCommand(directory, []);
		expect(out).toContain('Task 1.1: settlement recovered');
		expect(out).not.toContain('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
		expect(out).not.toContain('released by --force');
		expect(out).not.toContain('released in-process ownership');
		expect(out).not.toContain('reclaimed without --force');
	});
});

describe('classification wording (#4199)', () => {
	const base = {
		taskId: '1.1',
		state: 'DISPATCHED' as const,
		ownedByLiveForeignPid: false,
	};
	test('minutes are rounded, not floored', () => {
		const s = classifySettlementWalState(
			{ ...base, ownedInProcess: true, inProcessClaimTtlMs: 150_000 } as never,
			null,
		);
		expect(s.explanation).toContain('older than 3 minutes');
	});
	test('a dead owner keeps its own wording; a stale claim does not borrow it', () => {
		const dead = classifySettlementWalState(
			{ ...base, ownedInProcess: false } as never,
			null,
		);
		expect(dead.explanation).toContain(
			'settlement whose owning process is gone',
		);
		expect(dead.explanation).not.toContain('stale-claim TTL');
	});
});

describe('epic guards read ownedInProcess only: stale claim does not block, fresh claim does (#4199)', () => {
	let restoreClock: Restore | null = null;
	const real = { ...closeInternals };
	const realStart = { ...startInternals };
	const stub = (states: Array<Record<string, unknown>>) =>
		(async () => ({
			states: states.map((s) => ({
				taskId: '1.1',
				state: 'DISPATCHED',
				ownedInProcess: false,
				ownedByLiveForeignPid: false,
				...s,
			})),
			truncated: false,
		})) as never;
	afterEach(() => {
		Object.assign(closeInternals, real);
		Object.assign(startInternals, realStart);
		restoreClock?.();
		restoreClock = null;
		closeAllProjectDbs();
	});

	test('close --abandon: fresh in-process claim refuses; stale claim does not', async () => {
		restoreClock = freezeClock({ isoNow: '2026-05-01T08:00:00.000Z' });
		const dir = await createStartProject('gap-close-', { git: false });
		try {
			openEpicForTest(dir);
			closeInternals.listCoderSettlementWalStates = stub([
				{ ownedInProcess: true },
			]);
			expect(await closeEpic({ directory: dir, abandon: true })).toMatchObject({
				status: 'refused',
				reason: 'coders-live',
			});
			expect(epicSentinelExists(dir)).toBe(true);
			closeInternals.listCoderSettlementWalStates = stub([
				{ staleInProcessClaim: true, inProcessClaimTtlMs: TTL_STUB },
			]);
			expect(await closeEpic({ directory: dir, abandon: true })).toMatchObject({
				status: 'closed',
			});
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('start: fresh claim is "still owned"; stale claim is reported as stale, never as live', async () => {
		const dir = canonicalMkdtemp('gap-start-');
		try {
			fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
			startInternals.countTrackedWorktreeDispatches = () => 0;
			startInternals.listCoderSettlementWalStates = stub([
				{ ownedInProcess: true },
			]);
			expect(await findInFlightCoderWork(dir)).toEqual([
				expect.stringContaining('still owned by a running dispatch: 1.1'),
			]);
			startInternals.listCoderSettlementWalStates = stub([
				{ staleInProcessClaim: true, inProcessClaimTtlMs: TTL_STUB },
			]);
			const found = await findInFlightCoderWork(dir);
			expect(found).toHaveLength(1);
			expect(found[0]).toContain(
				'stale or unreadable coder settlement(s): 1.1',
			);
			expect(found[0]).not.toContain('still owned');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
