/**
 * PR #4200 round 6 (#4199): a coder completion that arrives after its claim
 * was reclaimed as stale, and the identity rules of the liveness veto.
 *
 * - A late completion records nothing. The architect gets
 *   CODER_SETTLEMENT_ALREADY_SETTLED instead of the misleading
 *   CODER_SETTLEMENT_DURABILITY_FAILURE "remains fenced" advisory, and only
 *   when the WAL really is settled: a WAL still in flight for the call keeps
 *   the durability advisory.
 * - A recorded agent on an in-flight entry is trusted over the session.
 * - A session that only ran a coder before (invocation history) counts as a
 *   coder session only while it is active.
 *
 * A real delegation-gate coder dispatch creates the in-process claim; the
 * settlement clock and the TTL come from the coder-settlement `_internals`
 * seams. The fixture is a verbatim copy of the liveness-window suite's.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import type { InFlightToolCallEntry } from '../../../src/hooks/agent-activity';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	deleteStoredInputArgs,
	setStoredInputArgs,
} from '../../../src/hooks/guardrails/stored-input-args';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	abortCoderSettlement,
	describeSupersededCoderCompletion,
	recoverCoderSettlement,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const MIN = 60_000;
const TTL_MS = 2 * 60 * MIN;
const realNow = settlementInternals.now;
const realResolveTtl = settlementInternals.resolveDispatchStaleTtlMs;
const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;
const CODER_ARGS = {
	subagent_type: 'coder',
	task_id: '1.1',
	prompt:
		'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
};

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 10_000,
		maxBuffer: 1024 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0)
		throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
}

function walFile(directory: string): string {
	return path.join(directory, '.swarm', 'coder-settlements', '1.1.json');
}

function walJson(directory: string): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(walFile(directory), 'utf8')) as Record<
		string,
		unknown
	>;
}
// #4240: re-seal the head over the WAL bytes currently on disk.
function sealWal(directory: string): void {
	commitWorkflowWalHead(
		'coder-settlement',
		walFile(directory),
		'1.1',
		fs.readFileSync(walFile(directory)),
	);
}

describe('stale-ttl reclaim: late completion and veto identity (#4200 round 6)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let recordedAtMs = 0;
	let nowMs = 0;
	let hook: ReturnType<typeof createDelegationGateHook>;

	const claimHeld = (): boolean =>
		settlementInternals.liveDispatches.has(
			settlementInternals.dispatchKey(directory, '1.1', 'coder:late'),
		);

	function session(id: string, agent: string, idleMs: number) {
		const s = ensureAgentSession(id, agent, directory);
		s.lastToolCallTime = nowMs - idleMs;
		s.lastAgentEventTime = nowMs - idleMs;
		return s;
	}

	function inFlight(
		sessionID: string,
		startedAgoMs: number,
		agentRole?: string,
	): void {
		const entry: InFlightToolCallEntry = {
			tool: 'bash',
			sessionID,
			callID: `call-${sessionID}`,
			startTime: nowMs - startedAgoMs,
			...(agentRole === undefined ? {} : { agentRole }),
		};
		swarmState.activeToolCalls.set(entry.callID, entry);
	}

	async function recoveryError(): Promise<string> {
		try {
			await recoverCoderSettlement(directory, '1.1');
			return '';
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	async function lateCompletion(): Promise<{
		error: string;
		advisories: string[];
	}> {
		setStoredInputArgs('late', { ...CODER_ARGS });
		let error = '';
		try {
			await hook.toolAfter(
				{ tool: 'Task', sessionID: 'parent', callID: 'late' },
				{ state: 'completed', output: 'implemented feature' },
			);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		}
		const advisories =
			ensureAgentSession('parent', 'architect', directory)
				.pendingAdvisoryMessages ?? [];
		return { error, advisories };
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
		({ dir: directory, cleanup } = createSafeTestDir('late-4200-'));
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
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['src/feature.ts'] },
		]);
		ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
		hook = createDelegationGateHook(config, directory);
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'late' },
			{ args: { ...CODER_ARGS } },
		);
		recordedAtMs = Date.parse(String(walJson(directory).recordedAt));
		nowMs = recordedAtMs + TTL_MS + MIN;
		settlementInternals.now = () => nowMs;
		ensureAgentSession('parent', 'architect', directory).lastToolCallTime =
			nowMs;
		expect(claimHeld()).toBe(true);
	});

	afterEach(() => {
		deleteStoredInputArgs('late');
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	// --- F2: a completion after the stale-ttl reclaim ---

	test('a late completion with a different outcome is refused, the WAL is unchanged, and the advisory says nothing is fenced', async () => {
		await recoverCoderSettlement(directory, '1.1');
		expect(claimHeld()).toBe(false);
		const settled = fs.readFileSync(walFile(directory), 'utf8');
		expect(walJson(directory)).toMatchObject({
			state: 'COMMITTED',
			accepted: false,
		});
		// The coder was still running: it edits after the reclaim, then completes.
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = 2;\n',
		);
		const { error, advisories } = await lateCompletion();
		expect(error).toBe('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
		expect(fs.readFileSync(walFile(directory), 'utf8')).toBe(settled);
		const already = advisories.filter((message) =>
			message.startsWith('CODER_SETTLEMENT_ALREADY_SETTLED:'),
		);
		expect(already).toHaveLength(1);
		expect(already[0]).toContain(
			'task 1.1 dispatch late failed to settle (CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT), but its settlement WAL is already COMMITTED (accepted false), so nothing is fenced for this dispatch.',
		);
		expect(already[0]).toContain(
			'changes the coder made after that are not attributed to the task',
		);
		expect(
			advisories.some((message) =>
				message.includes('CODER_SETTLEMENT_DURABILITY_FAILURE'),
			),
		).toBe(false);
	});

	test('a late completion with the same outcome silently replays the recovered settlement', async () => {
		await recoverCoderSettlement(directory, '1.1');
		const settled = fs.readFileSync(walFile(directory), 'utf8');
		const { error, advisories } = await lateCompletion();
		expect(error).toBe('');
		expect(fs.readFileSync(walFile(directory), 'utf8')).toBe(settled);
		expect(
			advisories.some((message) =>
				/CODER_SETTLEMENT_(?:ALREADY_SETTLED|DURABILITY_FAILURE)/.test(message),
			),
		).toBe(false);
	});

	test('a late completion after the task was dispatched again is refused as WAL_REPLACED and says nothing is fenced', async () => {
		await recoverCoderSettlement(directory, '1.1');
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'again' },
			{ args: { ...CODER_ARGS } },
		);
		expect(walJson(directory)).toMatchObject({
			transitionId: 'coder:again',
			state: 'DISPATCHED',
		});
		const { error, advisories } = await lateCompletion();
		expect(error).toBe('CODER_SETTLEMENT_WAL_REPLACED');
		expect(walJson(directory)).toMatchObject({
			transitionId: 'coder:again',
			state: 'DISPATCHED',
		});
		// #4200 round 7 (L2): after a re-dispatch on the shared root, later edits
		// can land in the new dispatch's baseline diff.
		expect(
			advisories.filter((message) =>
				message.startsWith('CODER_SETTLEMENT_ALREADY_SETTLED:'),
			),
		).toEqual([
			"CODER_SETTLEMENT_ALREADY_SETTLED: task 1.1 dispatch late failed to settle (CODER_SETTLEMENT_WAL_REPLACED), but its settlement WAL now belongs to transition coder:again (state DISPATCHED), so nothing is fenced for this dispatch. If it was reclaimed as stale or recovered before it completed, changes the coder made after that may be attributed to the task's new dispatch, or to nothing, and a worktree lane's checkout may already be removed: review the working tree before continuing.",
		]);
		expect(
			advisories.some((message) =>
				message.includes('CODER_SETTLEMENT_DURABILITY_FAILURE'),
			),
		).toBe(false);
		deleteStoredInputArgs('again');
	});

	test('a settle that fails while the WAL is still in flight for the call keeps the durability advisory', async () => {
		// PREPARED with the opposite outcome: the settle refuses with the same
		// code, but the WAL is not settled, so the output really is fenced.
		const wal = walJson(directory);
		fs.writeFileSync(
			walFile(directory),
			JSON.stringify({
				...wal,
				state: 'PREPARED',
				accepted: false,
				testEngineerExempt: false,
				settlementFailed: false,
			}),
		);
		sealWal(directory);
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = 2;\n',
		);
		const { error, advisories } = await lateCompletion();
		expect(error).toBe('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
		expect(walJson(directory).state).toBe('PREPARED');
		expect(
			advisories.some((message) =>
				message.startsWith(
					'CODER_SETTLEMENT_DURABILITY_FAILURE: task output remains fenced',
				),
			),
		).toBe(true);
		expect(
			advisories.some((message) =>
				message.includes('CODER_SETTLEMENT_ALREADY_SETTLED'),
			),
		).toBe(false);
	});

	test('a COMMITTED WAL with a failure other than a pre-write refusal keeps the durability advisory', async () => {
		// This call's own commit can fail after the WAL says COMMITTED (here: the
		// evidence was never settled, so commitPrepared refuses). A COMMITTED
		// WAL alone must not turn that into "nothing is fenced".
		const wal = walJson(directory);
		fs.writeFileSync(
			walFile(directory),
			JSON.stringify({
				...wal,
				state: 'COMMITTED',
				accepted: true,
				testEngineerExempt: false,
				settlementFailed: false,
			}),
		);
		sealWal(directory);
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = 2;\n',
		);
		const { error, advisories } = await lateCompletion();
		expect(error).toBe('CODER_SETTLEMENT_NOT_PREPARED');
		expect(walJson(directory).state).toBe('COMMITTED');
		expect(
			advisories.some((message) =>
				message.startsWith(
					'CODER_SETTLEMENT_DURABILITY_FAILURE: task output remains fenced',
				),
			),
		).toBe(true);
		expect(
			advisories.some((message) =>
				message.includes('CODER_SETTLEMENT_ALREADY_SETTLED'),
			),
		).toBe(false);
	});

	test('describeSupersededCoderCompletion answers only for a settled or replaced WAL', async () => {
		const ask = (taskId: string, transitionId: string) =>
			describeSupersededCoderCompletion({ directory, taskId, transitionId });
		expect(await ask('9.9', 'coder:late')).toBeNull();
		expect(await ask('1.1', 'coder:late')).toBeNull();
		expect(await ask('1.1', 'coder:other')).toEqual({
			replaced: true,
			detail:
				'its settlement WAL now belongs to transition coder:late (state DISPATCHED)',
		});
		await recoverCoderSettlement(directory, '1.1');
		expect(await ask('1.1', 'coder:late')).toEqual({
			replaced: false,
			detail: 'its settlement WAL is already COMMITTED (accepted false)',
		});
		fs.writeFileSync(walFile(directory), '{not json');
		expect(await ask('1.1', 'coder:late')).toBeNull();
	});

	test('an ABORTED WAL is left to the terminal-abort advisory', async () => {
		await abortCoderSettlement({
			directory,
			taskId: '1.1',
			transitionId: 'coder:late',
			reason: 'probe',
		});
		expect(
			await describeSupersededCoderCompletion({
				directory,
				taskId: '1.1',
				transitionId: 'coder:late',
			}),
		).toBeNull();
		// Also when the ABORTED WAL belongs to another transition.
		expect(
			await describeSupersededCoderCompletion({
				directory,
				taskId: '1.1',
				transitionId: 'coder:other',
			}),
		).toBeNull();
	});

	// --- F6: a recorded agent wins over the session ---

	test('a swept architect session whose in-flight call recorded architect does not veto', async () => {
		inFlight('swept-architect', 5 * MIN, 'architect');
		expect(swarmState.agentSessions.has('swept-architect')).toBe(false);
		expect(await recoveryError()).toBe('');
		expect(claimHeld()).toBe(false);
	});

	test('a recorded architect call does not veto even on a session that is now a coder', async () => {
		session('rebooted', 'coder', 3 * 60 * MIN);
		inFlight('rebooted', 5 * MIN, 'architect');
		expect(await recoveryError()).toBe('');
		expect(claimHeld()).toBe(false);
	});

	test('a swept session with no recorded agent still vetoes', async () => {
		inFlight('ghost', 5 * MIN);
		expect(await recoveryError()).toContain(
			"coder session ghost (not necessarily this task's coder) has a tool call in flight (started 5 min ago)",
		);
		expect(claimHeld()).toBe(true);
	});

	// --- F5: invocation history counts only while the session is active ---

	test('a session that only ran a coder before vetoes while it is active', async () => {
		const s = session('history', 'architect', 5 * MIN);
		s.lastInvocationIdByAgent = { coder: 1 };
		inFlight('history', 5 * MIN);
		expect(await recoveryError()).toContain(
			"coder session history (not necessarily this task's coder) has a tool call in flight (started 5 min ago)",
		);
		expect(claimHeld()).toBe(true);
	});

	test('a session that only ran a coder before, quiet for 30 minutes, no longer vetoes by its activity', async () => {
		const s = session('history', 'architect', 30 * MIN);
		s.lastInvocationIdByAgent = { coder: 1 };
		expect(await recoveryError()).toBe('');
		expect(claimHeld()).toBe(false);
	});

	// #4200 round 7 (N1), flipped from round 6: an in-flight call of a session
	// with coder history vetoes however quiet the session is; the TTL bounds it.
	test('an in-flight call of a session that only ran a coder before vetoes however quiet the session is', async () => {
		const s = session('history', 'architect', 3 * 60 * MIN);
		s.lastInvocationIdByAgent = { coder: 1 };
		inFlight('history', 5 * MIN);
		expect(await recoveryError()).toContain(
			'coder session history (not necessarily',
		);
		expect(claimHeld()).toBe(true);
	});

	test('a session that is a coder now vetoes in flight however long it has been quiet', async () => {
		session('coder-now', 'coder', 3 * 60 * MIN);
		inFlight('coder-now', 5 * MIN);
		expect(await recoveryError()).toContain(
			'coder session coder-now (not necessarily',
		);
		expect(claimHeld()).toBe(true);
	});
});
