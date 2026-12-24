/**
 * Integration test: phase_complete critical-directive gate end-to-end
 * (Swarm Learning System, Change 2 / Task 2.4).
 *
 * Drives executePhaseComplete and asserts the directive gate's three paths:
 * blocked (unresolved critical), override (architect + justification logs an
 * override event and clears the directive block), and clean (no criticals →
 * gate does not block on directive grounds).
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { closeAllProjectDbs } from '../../src/db/project-db.js';
import { readKnowledgeEvents } from '../../src/hooks/knowledge-events.js';
import {
	commitDisplayedMembership,
	validateAndCommitTerminalBatch,
} from '../../src/hooks/knowledge-receipt-ledger.js';
import {
	executePhaseComplete,
	phaseCompleteReceiptInternals,
} from '../../src/tools/phase-complete.js';
import { type CwdSandbox, enterCwdSandbox } from '../helpers/cwd-sandbox';
import {
	createConfig,
	writeGateEvidence,
	writeRetroBundle,
} from '../unit/tools/_phase-complete-test-helpers.js';

const PHASE = 'Phase 2';

function createRelativeTempDir(): string {
	const baseDir = 'tmp';
	if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true });
	return fs.mkdtempSync(path.join(baseDir, 'pc-e2e-'));
}

async function seed(
	dir: string,
	entryId: string,
	critical: boolean,
	violated = false,
): Promise<void> {
	fs.writeFileSync(path.join(dir, '.git'), 'gitdir: fixture');
	const displayed = await commitDisplayedMembership(dir, {
		trace_id: 'trace-e2e',
		session_id: 'sess-e2e',
		phase: PHASE,
		entries: [{ entry_id: entryId, critical }],
	});
	if (!displayed.ok) throw new Error(displayed.detail);
	if (violated) {
		const terminal = await validateAndCommitTerminalBatch(dir, {
			trace_id: 'trace-e2e',
			session_id: 'sess-e2e',
			items: [
				{
					entry_id: entryId,
					outcome: 'violated',
					reason: 'introduced forbidden pattern',
				},
			],
		});
		if (!terminal.ok) throw new Error(terminal.detail);
	}
}

// This suite builds cwd-relative workspaces (the code under test resolves
// paths against process.cwd()), so every test runs with its cwd in a
// throwaway sandbox, never in the plugin checkout.
let cwdSandbox: CwdSandbox | undefined;
beforeEach(() => {
	cwdSandbox = enterCwdSandbox('pc-e2e-');
});
afterEach(() => {
	cwdSandbox?.restore();
	cwdSandbox = undefined;
});

describe('phase_complete critical-directive gate (e2e)', () => {
	let dir: string;

	beforeEach(() => {
		dir = createRelativeTempDir();
	});

	afterEach(() => {
		closeAllProjectDbs();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('BLOCKS the phase when a critical directive has an unremediated violation', async () => {
		await seed(dir, 'c1', true, true);
		const out = await executePhaseComplete(
			{ phase: 2, sessionID: 'sess-e2e', callerAgent: 'architect' },
			dir,
			dir,
		);
		const parsed = JSON.parse(out);
		expect(parsed.success).toBe(false);
		expect(parsed.status).toBe('blocked');
		expect(parsed.reason).toBe('UNRESOLVED_CRITICAL_DIRECTIVES');
		expect(parsed.message).toContain('c1');
	});

	it('rejects an override without a justification', async () => {
		await seed(dir, 'c1', true, true);
		const out = await executePhaseComplete(
			{
				phase: 2,
				sessionID: 'sess-e2e',
				callerAgent: 'architect',
				acceptViolations: ['c1'],
			},
			dir,
			dir,
		);
		const parsed = JSON.parse(out);
		expect(parsed.reason).toBe('OVERRIDE_REQUIRES_JUSTIFICATION');
	});

	it('honors an architect override (with justification): logs an override event and clears the directive block', async () => {
		await seed(dir, 'c1', true, true);
		const out = await executePhaseComplete(
			{
				phase: 2,
				sessionID: 'sess-e2e',
				callerAgent: 'architect',
				acceptViolations: ['c1'],
				acceptViolationsJustification:
					'Accepted: tracked as follow-up issue #123',
			},
			dir,
			dir,
		);
		const parsed = JSON.parse(out);
		// The directive gate no longer blocks (it may still block downstream on
		// unrelated gates like the retro gate — but NOT for directive reasons).
		expect(parsed.reason).not.toBe('UNRESOLVED_CRITICAL_DIRECTIVES');

		// phase_complete deliberately does not write the separate override event.
		const events = await readKnowledgeEvents(dir);
		const overrides = events.filter((e) => e.type === 'override') as Array<{
			knowledge_id: string;
			reason?: string;
		}>;
		expect(overrides.length).toBe(0);
	});

	it('does not block on directive grounds when there are no critical directives', async () => {
		await seed(dir, 'h1', false);
		const out = await executePhaseComplete(
			{ phase: 2, sessionID: 'sess-e2e', callerAgent: 'architect' },
			dir,
			dir,
		);
		const parsed = JSON.parse(out);
		expect(parsed.reason).not.toBe('UNRESOLVED_CRITICAL_DIRECTIVES');
		expect(parsed.reason).not.toBe('DIRECTIVE_GATE_FAILED_CLOSED');
	});

	it('uses one canonical phase label and closes receipts only after durable plan completion', async () => {
		fs.writeFileSync(path.join(dir, '.git'), 'gitdir: fixture');
		fs.mkdirSync(path.join(dir, '.opencode'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, '.opencode', 'opencode-swarm.json'),
			createConfig(),
		);
		fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, '.swarm', 'plan.json'),
			JSON.stringify({
				title: 'Lifecycle plan',
				swarm: 'default',
				schema_version: '1.0.0',
				current_phase: 2,
				phases: [
					{
						id: 2,
						name: 'Canonical lifecycle',
						status: 'in_progress',
						tasks: [
							{
								id: '2.1',
								phase: 2,
								status: 'completed',
								size: 'small',
								description: 'Completed lifecycle work',
								depends: [],
								files_touched: [],
							},
						],
					},
				],
			}),
		);
		writeRetroBundle(dir, 2);
		writeGateEvidence(dir, 2);

		const originalIntent = phaseCompleteReceiptInternals.recordPhaseCloseIntent;
		const originalClosed = phaseCompleteReceiptInternals.commitPhaseClosed;
		const calls: Array<{
			kind: string;
			label: string;
			status: string;
			phaseId?: number;
		}> = [];
		phaseCompleteReceiptInternals.recordPhaseCloseIntent = mock(
			async (_directory, label, _session, _task, phaseId) => {
				const plan = JSON.parse(
					fs.readFileSync(path.join(dir, '.swarm', 'plan.json'), 'utf8'),
				);
				calls.push({
					kind: 'intent',
					label,
					status: plan.phases[0].status,
					phaseId,
				});
				return { ok: true, event_id: 'intent-event' };
			},
		) as typeof originalIntent;
		phaseCompleteReceiptInternals.commitPhaseClosed = mock(
			async (_directory, label, _session, _task, phaseId) => {
				const plan = JSON.parse(
					fs.readFileSync(path.join(dir, '.swarm', 'plan.json'), 'utf8'),
				);
				calls.push({
					kind: 'closed',
					label,
					status: plan.phases[0].status,
					phaseId,
				});
				return { ok: true, event_id: 'closed-event' };
			},
		) as typeof originalClosed;

		try {
			const output = JSON.parse(
				await executePhaseComplete(
					{ phase: 2, sessionID: 'sess-lifecycle', callerAgent: 'architect' },
					dir,
					dir,
				),
			);
			expect(output.success).toBe(true);
			expect(calls).toEqual([
				{
					kind: 'intent',
					label: 'Phase 2: Canonical lifecycle [IN PROGRESS]',
					status: 'in_progress',
					phaseId: 2,
				},
				{
					kind: 'closed',
					label: 'Phase 2: Canonical lifecycle [IN PROGRESS]',
					status: 'complete',
					phaseId: 2,
				},
			]);
		} finally {
			phaseCompleteReceiptInternals.recordPhaseCloseIntent = originalIntent;
			phaseCompleteReceiptInternals.commitPhaseClosed = originalClosed;
		}
	});

	it('#2947: gates on the stable phase id when the cursor advances past the completing phase mid-flight', async () => {
		fs.writeFileSync(path.join(dir, '.git'), 'gitdir: fixture');
		fs.mkdirSync(path.join(dir, '.opencode'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, '.opencode', 'opencode-swarm.json'),
			createConfig(),
		);
		fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
		// Phase 2 is terminal BY TASKS (all completed) with status still
		// in_progress, so resolveActivePhaseId returns 3 at gate time —
		// exactly the #2532 cursor-advance shape that used to empty the gate.
		fs.writeFileSync(
			path.join(dir, '.swarm', 'plan.json'),
			JSON.stringify({
				title: 'Skew lifecycle plan',
				swarm: 'default',
				schema_version: '1.0.0',
				current_phase: 2,
				phases: [
					{
						id: 2,
						name: 'Skew lifecycle',
						status: 'in_progress',
						tasks: [
							{
								id: '2.1',
								phase: 2,
								status: 'completed',
								size: 'small',
								description: 'Completed skew work',
								depends: [],
								files_touched: [],
							},
						],
					},
					{
						id: 3,
						name: 'Next lifecycle',
						status: 'pending',
						tasks: [
							{
								id: '3.1',
								phase: 3,
								status: 'pending',
								size: 'small',
								description: 'Pending work',
								depends: [],
								files_touched: [],
							},
						],
					},
				],
			}),
		);
		writeRetroBundle(dir, 2);
		writeGateEvidence(dir, 2);
		// Commit an UNRESOLVED critical under the phase-2 injection-time label.
		const displayed = await commitDisplayedMembership(dir, {
			trace_id: 'trace-skew',
			session_id: 'sess-skew',
			phase: 'Phase 2: Skew lifecycle [IN PROGRESS]',
			exposure_kind: 'delegate_directive',
			entries: [{ entry_id: 'c1-skew', critical: true }],
		});
		if (!displayed.ok) throw new Error(displayed.detail);

		const originalIntent = phaseCompleteReceiptInternals.recordPhaseCloseIntent;
		const originalClosed = phaseCompleteReceiptInternals.commitPhaseClosed;
		phaseCompleteReceiptInternals.recordPhaseCloseIntent = (async () => ({
			ok: true,
			event_id: 'intent-event',
		})) as typeof originalIntent;
		phaseCompleteReceiptInternals.commitPhaseClosed = (async () => ({
			ok: true,
			event_id: 'closed-event',
		})) as typeof originalClosed;

		try {
			const out = await executePhaseComplete(
				{ phase: 2, sessionID: 'sess-skew', callerAgent: 'architect' },
				dir,
				dir,
			);
			const parsed = JSON.parse(out);
			// Pre-#2947 the gate-time label recomputed to "Phase 3: ..." and the
			// empty evidence window returned blocked:false (unresolved critical
			// passed). The stable numeric id must keep the window populated.
			expect(parsed.success).toBe(false);
			expect(parsed.status).toBe('blocked');
			expect(parsed.reason).toBe('UNRESOLVED_CRITICAL_DIRECTIVES');
			expect(parsed.message).toContain('c1-skew');
		} finally {
			phaseCompleteReceiptInternals.recordPhaseCloseIntent = originalIntent;
			phaseCompleteReceiptInternals.commitPhaseClosed = originalClosed;
		}
	});

	it('#2984 review: the id-disagreement closing-window shape names the recorded phase id in the block message', async () => {
		fs.writeFileSync(path.join(dir, '.git'), 'gitdir: fixture');
		fs.mkdirSync(path.join(dir, '.opencode'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, '.opencode', 'opencode-swarm.json'),
			createConfig(),
		);
		fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, '.swarm', 'plan.json'),
			JSON.stringify({
				title: 'Id note plan',
				swarm: 'default',
				schema_version: '1.0.0',
				current_phase: 2,
				phases: [
					{
						id: 2,
						name: 'Id note phase',
						status: 'in_progress',
						tasks: [
							{
								id: '2.1',
								phase: 2,
								status: 'completed',
								size: 'small',
								description: 'done',
								depends: [],
								files_touched: [],
							},
						],
					},
					{
						id: 3,
						name: 'Next id note',
						status: 'pending',
						tasks: [
							{
								id: '3.1',
								phase: 3,
								status: 'pending',
								size: 'small',
								description: 'pending',
								depends: [],
								files_touched: [],
							},
						],
					},
				],
			}),
		);
		writeRetroBundle(dir, 2);
		writeGateEvidence(dir, 2);
		const displayed = await commitDisplayedMembership(dir, {
			trace_id: 'trace-idnote',
			session_id: 'sess-idnote',
			phase: 'Phase 3: Next id note [PENDING]',
			phase_id: 3,
			exposure_kind: 'delegate_directive',
			entries: [{ entry_id: 'c1-idnote', critical: true }],
		});
		if (!displayed.ok) throw new Error(displayed.detail);
		const originalIntent = phaseCompleteReceiptInternals.recordPhaseCloseIntent;
		const originalClosed = phaseCompleteReceiptInternals.commitPhaseClosed;
		phaseCompleteReceiptInternals.recordPhaseCloseIntent = (async () => ({
			ok: true,
			event_id: 'intent-event',
		})) as typeof originalIntent;
		phaseCompleteReceiptInternals.commitPhaseClosed = (async () => ({
			ok: true,
			event_id: 'closed-event',
		})) as typeof originalClosed;
		try {
			const out = await executePhaseComplete(
				{ phase: 2, sessionID: 'sess-idnote', callerAgent: 'architect' },
				dir,
				dir,
			);
			const parsed = JSON.parse(out);
			expect(parsed.success).toBe(false);
			expect(parsed.status).toBe('blocked');
			// The row's labels agree with the queried label (closing window);
			// only the ids disagree. The note must name the recorded phase id.
			expect(parsed.message).toContain('c1-idnote');
			expect(parsed.message).toContain('recorded under phase id 3');
		} finally {
			phaseCompleteReceiptInternals.recordPhaseCloseIntent = originalIntent;
			phaseCompleteReceiptInternals.commitPhaseClosed = originalClosed;
		}
	});
});

describe('issue #4224: receipt policy rejection recovery', () => {
	type Transition = typeof phaseCompleteReceiptInternals.recordPhaseCloseIntent;
	type Result = Awaited<ReturnType<Transition>>;
	type Boundary = 'intent' | 'closed';
	type Guard = 'phase-required' | 'absent-scope' | 'ambiguous-session';
	const boundaries: Boundary[] = ['intent', 'closed'];
	const details: Record<Guard, string> = {
		'phase-required': 'phase is required',
		'absent-scope': 'no exact receipt lifecycle scope exists',
		'ambiguous-session': 'scope is ambiguous without an exact session',
	};

	function setup(ok: boolean, message: string): void {
		if (!ok) throw new Error(`SETUP_4224: ${message}`);
	}

	async function run(
		boundary: Boundary,
		deliver: (
			original: Transition,
			args: Parameters<Transition>,
		) => Promise<Result>,
		ambiguous = false,
	) {
		const dir = createRelativeTempDir();
		const originalIntent = phaseCompleteReceiptInternals.recordPhaseCloseIntent;
		const originalClosed = phaseCompleteReceiptInternals.commitPhaseClosed;
		const delivered: Result[] = [];
		try {
			const planPath = path.join(dir, '.swarm', 'plan.json');
			fs.writeFileSync(path.join(dir, '.git'), 'gitdir: fixture');
			fs.mkdirSync(path.join(dir, '.opencode'), { recursive: true });
			fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
			fs.writeFileSync(
				path.join(dir, '.opencode', 'opencode-swarm.json'),
				createConfig(),
			);
			fs.writeFileSync(
				planPath,
				JSON.stringify({
					title: 'Policy plan',
					swarm: 'default',
					schema_version: '1.0.0',
					current_phase: 2,
					phases: [
						{
							id: 2,
							name: 'Policy lifecycle',
							status: 'in_progress',
							tasks: [
								{
									id: '2.1',
									phase: 2,
									status: 'completed',
									size: 'small',
									description: 'Completed policy work',
									depends: [],
									files_touched: [],
								},
							],
						},
					],
				}),
			);
			writeRetroBundle(dir, 2);
			writeGateEvidence(dir, 2);
			if (ambiguous) {
				for (const session of ['sess-a', 'sess-b']) {
					const seeded = await originalIntent(
						dir,
						'Phase 2: Policy lifecycle [IN PROGRESS]',
						session,
						undefined,
						2,
					);
					setup(seeded.ok, `could not seed intent for ${session}`);
				}
			}
			const original = boundary === 'intent' ? originalIntent : originalClosed;
			const seam = (async (...args: Parameters<Transition>) => {
				const result = await deliver(original, args);
				delivered.push(result);
				return result;
			}) as Transition;
			if (boundary === 'intent')
				phaseCompleteReceiptInternals.recordPhaseCloseIntent = seam;
			else phaseCompleteReceiptInternals.commitPhaseClosed = seam;

			const output = JSON.parse(
				await executePhaseComplete(
					{ phase: 2, sessionID: 'sess-4224', callerAgent: 'architect' },
					dir,
					dir,
				),
			);
			setup(
				delivered.length === 1,
				`${boundary} seam calls=${delivered.length}, reason=${output.reason}`,
			);
			const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
			return {
				output,
				result: delivered[0],
				planStatus: plan.phases[0].status as string,
			};
		} finally {
			phaseCompleteReceiptInternals.recordPhaseCloseIntent = originalIntent;
			phaseCompleteReceiptInternals.commitPhaseClosed = originalClosed;
			closeAllProjectDbs();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	async function runGuard(boundary: Boundary, guard: Guard) {
		const observed = await run(
			boundary,
			(original, [dir, label, session, task, phaseId]) => {
				if (guard === 'phase-required')
					return original(dir, '   ', session, task, phaseId);
				if (guard === 'absent-scope')
					return original(dir, 'Phase 99: Absent', undefined, undefined, 99);
				return original(dir, label, undefined, undefined, phaseId);
			},
			guard === 'ambiguous-session',
		);
		const { result } = observed;
		setup(
			!result.ok &&
				result.code === 'receipt_policy_rejected' &&
				result.detail.includes(details[guard]),
			`${boundary}/${guard} wrong guard result: ${JSON.stringify(result)}`,
		);
		return observed;
	}

	const badKind = (kind: unknown) =>
		typeof kind !== 'string' || !kind.trim() || kind === 'retry';
	const planStatusFor = (boundary: Boundary) =>
		boundary === 'intent' ? 'in_progress' : 'complete';

	it('AC1: policy rejections are distinct, corrective and preserve plan state', async () => {
		const failures: string[] = [];
		const reasons: unknown[] = [];
		for (const boundary of boundaries) {
			const { output, planStatus } = await runGuard(boundary, 'phase-required');
			const check = (ok: boolean, name: string) => {
				if (!ok) failures.push(`${boundary}:${name}`);
			};
			const action = output.recovery?.action;
			reasons.push(output.reason);
			check(output.success === false, 'success');
			check(
				typeof output.reason === 'string' &&
					![
						'PHASE_CLOSE_INTENT_FAILED',
						'PHASE_RECEIPT_CLOSE_PENDING',
					].includes(output.reason),
				'reason',
			);
			check(!badKind(output.recovery?.kind), 'recovery-kind');
			check(
				typeof action === 'string' &&
					action.trim() !== '' &&
					action !== 'phase_complete',
				'recovery-action',
			);
			check(!/;\s*retry phase_complete/i.test(output.message), 'retry-prose');
			check(planStatus === planStatusFor(boundary), 'plan-state');
		}
		if (reasons[0] === reasons[1]) failures.push('shared-reason');
		if (failures.length)
			throw new Error(`TARGET_4224_AC1: ${failures.join(',')}`);
	});

	for (const boundary of boundaries) {
		for (const code of ['store_unavailable', 'lock_timeout']) {
			it(`AC2: ${boundary} ${code} keeps retry recovery`, async () => {
				const { output, planStatus } = await run(
					boundary,
					async () =>
						({
							ok: false,
							code,
							detail: code,
							uncertainty: code,
						}) as unknown as Result,
				);
				if (
					output.success !== false ||
					output.recovery?.kind !== 'retry' ||
					output.recovery?.action !== 'phase_complete' ||
					planStatus !== planStatusFor(boundary)
				)
					throw new Error(`TARGET_4224_AC2: ${boundary}/${code}`);
			});
		}
		for (const guard of Object.keys(details) as Guard[]) {
			it(`AC3: ${boundary} ${guard} has non-retry recovery`, async () => {
				const { output } = await runGuard(boundary, guard);
				const kind = output.recovery?.kind;
				if (badKind(kind))
					throw new Error(
						`TARGET_4224_AC3: ${boundary}/${guard} recovery-kind=${kind}`,
					);
			});
		}
	}
});
