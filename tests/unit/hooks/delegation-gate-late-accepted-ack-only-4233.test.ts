/**
 * Issue #4233 (R6-1, R8-2, R9-2, R10-2): a late coder completion whose
 * settlement was ALREADY committed accepted (here by a stale-ttl reclaim that
 * saw the in-scope change) and whose workflow tail was rewritten since
 * (stage_a_passed, then a reviewer gate_recorded).
 *
 * Contract: the settle returns `ackOnly`, the foreground accepted session block
 * is skipped (no reset of the session maps, no charge, no evidence write) and
 * exactly one CODER_SETTLEMENT_ALREADY_SETTLED advisory with the fixed ackOnly
 * wording is pushed. It never says "failed to settle" and never pushes
 * CODER_SETTLEMENT_DURABILITY_FAILURE. The catch-path text built by the shared
 * buildAlreadySettledAdvisory helper stays byte-identical to the pre-change
 * template.
 *
 * The fixture is the #4200 late-completion suite's, with the in-scope change
 * made BEFORE the recovery so that recovery commits the WAL accepted.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	buildAlreadySettledAdvisory,
	createDelegationGateHook,
} from '../../../src/hooks/delegation-gate';
import {
	deleteStoredInputArgs,
	setStoredInputArgs,
} from '../../../src/hooks/guardrails/stored-input-args';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import * as settlementModule from '../../../src/workflow/coder-settlement';
import {
	recoverCoderSettlement,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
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

const ACK_ONLY_ADVISORY =
	"CODER_SETTLEMENT_ALREADY_SETTLED: task 1.1 dispatch late completed after its settlement was already committed (its settlement WAL is already COMMITTED), so no new evidence was written and nothing is fenced for this dispatch. If it was reclaimed as stale or recovered before it completed, changes the coder made after that are not attributed to the task and a worktree lane's checkout may already be removed: review the working tree before continuing.";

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

describe('late accepted completion after a committed settlement is ack-only (#4233)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let nowMs = 0;
	let hook: ReturnType<typeof createDelegationGateHook>;

	const snapshot = async () =>
		getTaskWorkflowSnapshot(await readTaskEvidence(directory, '1.1'));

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
		const advisories = [
			...(ensureAgentSession('parent', 'architect', directory)
				.pendingAdvisoryMessages ?? []),
		];
		return { error, advisories };
	}

	/** Reclaim + commit accepted, then move the workflow tail past it. */
	async function settleAcceptedThenAdvanceTail(): Promise<void> {
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = 2;\n',
		);
		await recoverCoderSettlement(directory, '1.1');
		expect(walJson(directory)).toMatchObject({
			state: 'COMMITTED',
			accepted: true,
			settlementFailed: false,
		});
		const accepted = await snapshot();
		expect(accepted.settledTransitionKeys).toEqual([
			'coder:late#accepted_mutation',
		]);
		await transitionTaskWorkflowEvidence(directory, '1.1', {
			type: 'stage_a_passed',
			expectedGeneration: accepted.generation,
			transitionId: 'stage-a:1.1',
		});
		await transitionTaskWorkflowEvidence(directory, '1.1', {
			type: 'gate_recorded',
			gate: 'reviewer',
			sessionId: 'reviewer-session',
			expectedGeneration: accepted.generation,
			transitionId: 'gate:reviewer-call:1.1',
		});
		const tail = await snapshot();
		// The tail moved past the coder settlement: the pre-#4233 step-1
		// replay predicate can no longer recognise the replay.
		expect(tail.lastTransitionId).toBe('gate:reviewer-call:1.1');
		expect(tail.lastOutcome).not.toBe('accepted_mutation');
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
		({ dir: directory, cleanup } = createSafeTestDir('late-ack-only-4233-'));
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		git(directory, ['config', 'commit.gpgsign', 'false']);
		git(directory, ['config', 'core.autocrlf', 'false']);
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
		nowMs = Date.parse(String(walJson(directory).recordedAt)) + TTL_MS + MIN;
		settlementInternals.now = () => nowMs;
		ensureAgentSession('parent', 'architect', directory).lastToolCallTime =
			nowMs;
	});

	afterEach(() => {
		deleteStoredInputArgs('late');
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	test('the late replay charges nothing, leaves the session and the evidence untouched, and pushes exactly the ackOnly advisory', async () => {
		await settleAcceptedThenAdvanceTail();
		const session = ensureAgentSession('parent', 'architect', directory);
		// Parent-session state that an accepted settlement would normally reset.
		session.taskWorkflowStates.set('1.1', 'reviewer_run');
		session.stageBCompletion?.set('1.1', new Set(['reviewer']));
		session.taskCouncilApproved?.set('1.1', {
			verdict: 'APPROVE',
			roundNumber: 1,
			quorumSize: 3,
		});
		session.taskCouncilWorkflowGeneration?.set('1.1', 7);
		const before = await snapshot();
		const evidenceBefore = await readTaskEvidence(directory, '1.1');
		const walBefore = fs.readFileSync(walFile(directory), 'utf8');
		expect(before.retryCount).toBe(0);
		expect(before.retryProvenance).toBeUndefined();

		const describeSpy = spyOn(
			settlementModule,
			'describeSupersededCoderCompletion',
		);
		let result: { error: string; advisories: string[] };
		try {
			result = await lateCompletion();
		} finally {
			// R9-2: the ackOnly path never consults the describe lookup.
			expect(describeSpy).not.toHaveBeenCalled();
			describeSpy.mockRestore();
		}

		expect(result.error).toBe('');
		// No extra charge and no new durable evidence of any kind.
		const after = await snapshot();
		expect(after).toEqual(before);
		expect(after.retryCount).toBe(0);
		expect(after.retryProvenance).toBeUndefined();
		expect(await readTaskEvidence(directory, '1.1')).toEqual(evidenceBefore);
		expect(fs.readFileSync(walFile(directory), 'utf8')).toBe(walBefore);
		// The parent session maps are exactly as seeded.
		expect(session.taskWorkflowStates.get('1.1')).toBe('reviewer_run');
		expect([...(session.stageBCompletion?.get('1.1') ?? [])]).toEqual([
			'reviewer',
		]);
		expect(session.taskCouncilApproved?.get('1.1')).toEqual({
			verdict: 'APPROVE',
			roundNumber: 1,
			quorumSize: 3,
		});
		expect(session.taskCouncilWorkflowGeneration?.get('1.1')).toBe(7);
		// Exactly one advisory, with the fixed ackOnly wording.
		expect(result.advisories).toEqual([ACK_ONLY_ADVISORY]);
		expect(result.advisories.join('\n')).not.toContain('failed to settle');
		expect(result.advisories.join('\n')).not.toContain(
			'CODER_SETTLEMENT_DURABILITY_FAILURE',
		);
		// The describe-derived detail would have said "(accepted true)".
		expect(result.advisories[0]).not.toContain('(accepted true)');
	});

	test('a no-mutation (accepted:false) late replay after the tail moved is silent and charges nothing more', async () => {
		// Recovery settles with no in-scope change: one counted no-mutation charge.
		await recoverCoderSettlement(directory, '1.1');
		expect(walJson(directory)).toMatchObject({
			state: 'COMMITTED',
			accepted: false,
		});
		const settled = await snapshot();
		expect(settled.retryCount).toBe(1);
		expect(settled.retryProvenance).toHaveLength(1);
		// A later verifier dispatch rewrites the tail past the settlement.
		await transitionTaskWorkflowEvidence(directory, '1.1', {
			type: 'dispatch_attempted',
			agentType: 'reviewer',
			expectedGeneration: settled.generation,
			transitionId: 'verifier-dispatch:1.1',
		});
		const before = await snapshot();
		expect(before.lastTransitionId).not.toBe('coder:late');
		const { error, advisories } = await lateCompletion();
		expect(error).toBe('');
		// R9-2 scope: ackOnly with accepted:false pushes no advisory.
		expect(advisories).toEqual([]);
		const after = await snapshot();
		expect(after.retryCount).toBe(1);
		expect(after.retryProvenance).toEqual(before.retryProvenance);
		expect(after).toEqual(before);
	});

	test('control: when the late completion saw different changes than the settlement, the catch path (not ackOnly) answers', async () => {
		await settleAcceptedThenAdvanceTail();
		// The late call now observes no in-scope change at all (reverted), so its
		// flags differ from the committed WAL: IDEMPOTENCY_CONFLICT, catch path.
		git(directory, ['checkout', '--', 'src/feature.ts']);
		// Positive control for the spy used above: the catch path DOES consult it.
		const describeSpy = spyOn(
			settlementModule,
			'describeSupersededCoderCompletion',
		);
		let result: { error: string; advisories: string[] };
		try {
			result = await lateCompletion();
			expect(describeSpy).toHaveBeenCalledTimes(1);
		} finally {
			describeSpy.mockRestore();
		}
		const { error, advisories } = result;
		expect(error).toBe('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
		expect(advisories).toHaveLength(1);
		expect(advisories[0]).toContain(
			'task 1.1 dispatch late failed to settle (CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT), but its settlement WAL is already COMMITTED (accepted true), so nothing is fenced for this dispatch.',
		);
		expect(advisories[0]).not.toContain('no new evidence was written');
	});
});

/**
 * The pre-change template, copied verbatim from
 * `git show HEAD:src/hooks/delegation-gate.ts` (the CODER_SETTLEMENT_ALREADY_SETTLED
 * branch next to the "failed to settle" text).
 */
function headTemplate(
	coderSettleTaskId: string | null,
	callID: string,
	errMessage: string,
	superseded: { replaced: boolean; detail: string },
): string {
	return `CODER_SETTLEMENT_ALREADY_SETTLED: task ${coderSettleTaskId} dispatch ${callID} failed to settle (${errMessage}), but ${superseded.detail}, so nothing is fenced for this dispatch. If it was reclaimed as stale or recovered before it completed, changes the coder made after that ${superseded.replaced ? "may be attributed to the task's new dispatch, or to nothing," : 'are not attributed to the task'} and a worktree lane's checkout may already be removed: review the working tree before continuing.`;
}

describe('buildAlreadySettledAdvisory catch-path output is byte-identical to the pre-change template (#4233 R10-2)', () => {
	const details = [
		'its settlement WAL is already COMMITTED (accepted false)',
		'its settlement WAL is already COMMITTED (accepted true)',
		'its settlement WAL now belongs to transition coder:again (state DISPATCHED)',
	];
	for (const replaced of [false, true]) {
		for (const detail of details) {
			test(`replaced:${String(replaced)} / ${detail.includes('COMMITTED') ? detail : detail.slice(0, 40)}`, () => {
				const errMessage = 'CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT';
				const built = buildAlreadySettledAdvisory({
					taskId: '1.1',
					callID: 'late',
					lead: `failed to settle (${errMessage}), but`,
					middle: '',
					detail,
					replaced,
				});
				expect(built).toBe(
					headTemplate('1.1', 'late', errMessage, { replaced, detail }),
				);
			});
		}
	}

	test('a null task id renders as the literal "null" exactly as the template did', () => {
		const detail = 'its settlement WAL is already COMMITTED (accepted false)';
		expect(
			buildAlreadySettledAdvisory({
				taskId: null,
				callID: 'c',
				lead: 'failed to settle (X), but',
				middle: '',
				detail,
				replaced: false,
			}),
		).toBe(headTemplate(null, 'c', 'X', { replaced: false, detail }));
	});

	test('the ackOnly arguments differ from the catch template only in the lead and the middle', () => {
		const text = buildAlreadySettledAdvisory({
			taskId: '1.1',
			callID: 'late',
			lead: 'completed after its settlement was already committed',
			middle: 'no new evidence was written and ',
			detail: '(its settlement WAL is already COMMITTED)',
			replaced: false,
		});
		expect(text).toBe(ACK_ONLY_ADVISORY);
	});
});
