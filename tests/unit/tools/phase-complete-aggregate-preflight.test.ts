import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { closeProjectDb } from '../../../src/db/project-db.js';
import { resetSwarmState } from '../../../src/state';
import {
	executePhaseComplete,
	phaseCompleteCommitInternals,
	phaseCompletePreflightInternals,
	phaseCompleteReceiptInternals,
} from '../../../src/tools/phase-complete';
import type { GateResult } from '../../../src/tools/phase-complete/gates/types';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import { writeRetroBundle } from './_phase-complete-test-helpers';

const original = { ...phaseCompletePreflightInternals };
const originalReceipts = { ...phaseCompleteReceiptInternals };
const originalCommit = { ...phaseCompleteCommitInternals };

function pass(): GateResult {
	return {
		blocked: false,
		agentsDispatched: [],
		agentsMissing: [],
		warnings: [],
	};
}

function inventory(root: string): string[] {
	const found: string[] = [];
	const visit = (directory: string): void => {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			const absolute = path.join(directory, entry.name);
			const relative = path.relative(root, absolute).replaceAll('\\', '/');
			if (relative.startsWith('.swarm/locks/')) continue;
			if (entry.isDirectory()) {
				visit(absolute);
			} else if (entry.isFile()) {
				found.push(
					`${relative}:${createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')}`,
				);
			}
		}
	};
	visit(root);
	return found.sort();
}

let isolated: ReturnType<typeof createIsolatedTestEnv>;
describe('phase_complete aggregate observational preflight', () => {
	let directory: string;

	beforeEach(() => {
		isolated = createIsolatedTestEnv();
		resetSwarmState();
		directory = canonicalMkdtemp('phase-aggregate-preflight-');
		fs.mkdirSync(path.join(directory, '.swarm', 'evidence'), {
			recursive: true,
		});
		fs.mkdirSync(path.join(directory, '.opencode'), { recursive: true });
		fs.writeFileSync(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({
				knowledge: { enabled: false },
				phase_complete: {
					enabled: true,
					required_agents: [],
					require_docs: false,
					policy: 'enforce',
				},
			}),
		);
		writeRetroBundle(directory, 1, 'pass');
		Object.assign(phaseCompletePreflightInternals, original);
		Object.assign(phaseCompleteReceiptInternals, originalReceipts);
		Object.assign(phaseCompleteCommitInternals, originalCommit);
	});

	afterEach(() => {
		try {
			Object.assign(phaseCompletePreflightInternals, original);
			Object.assign(phaseCompleteReceiptInternals, originalReceipts);
			Object.assign(phaseCompleteCommitInternals, originalCommit);
			resetSwarmState();
			closeProjectDb(directory);
			fs.rmSync(directory, { recursive: true, force: true }); // #2480
		} finally {
			isolated.cleanup();
		}
	});

	test('public tool returns all blockers and performs no writes or review dispatch', async () => {
		phaseCompletePreflightInternals.runCompletionVerifyGate = async () => ({
			...pass(),
			blocked: true,
			reason: 'COMPLETION_MISSING',
			message: 'completion missing',
		});
		phaseCompletePreflightInternals.runDriftGate = async () => {
			throw new Error('drift store unavailable');
		};
		phaseCompletePreflightInternals.runFinalReviewGate = async () => ({
			...pass(),
			blocked: true,
			reason: 'FINAL_REVIEW_REQUIRED',
			message: 'phase review missing',
			recovery: { kind: 'tool', action: 'run_phase_review' },
		});
		phaseCompletePreflightInternals.runHallucinationGate = async () => pass();
		phaseCompletePreflightInternals.runMutationGate = async () => pass();
		phaseCompletePreflightInternals.runPhaseCouncilGate = async () => pass();
		phaseCompletePreflightInternals.runArchitectureSupervisorGate = async () =>
			pass();
		phaseCompletePreflightInternals.runFinalCouncilGate = async () => pass();
		const before = inventory(directory);
		let dispatches = 0;

		const raw = await executePhaseComplete(
			{ phase: 1, sessionID: 'aggregate-session' },
			directory,
			undefined,
			{
				reviewModelDispatcher: async () => {
					dispatches++;
					throw new Error('must not dispatch while blocked');
				},
			},
		);
		const result = JSON.parse(raw);

		expect(result.success).toBe(false);
		expect(
			result.gate_report.entries.map((entry: { id: string }) => entry.id),
		).toEqual([
			'critical_directives',
			'retrospective',
			'completion_verify',
			'drift',
			'hallucination',
			'mutation',
			'phase_council',
			'todo_gate',
			'planned_tasks',
			'architecture_supervisor',
			'final_review',
			'final_council',
			'full_auto_approval',
			'lean_turbo_readiness',
			'required_agents',
			'snapshot_identity',
		]);
		expect(
			result.gate_report.entries
				.filter((entry: { outcome: string }) =>
					['block', 'error'].includes(entry.outcome),
				)
				.map((entry: { code: string }) => entry.code),
		).toEqual(['COMPLETION_MISSING', 'DRIFT_ERROR', 'FINAL_REVIEW_REQUIRED']);
		expect(dispatches).toBe(0);
		expect(inventory(directory)).toEqual(before);
	});

	test('rejects a changed evidence snapshot under the commit lock without publishing success', async () => {
		let reads = 0;
		phaseCompletePreflightInternals.runCompletionVerifyGate = async () => ({
			...pass(),
			evidenceRefs: [`generation:${++reads}`],
		});
		phaseCompletePreflightInternals.runDriftGate = async () => pass();
		phaseCompletePreflightInternals.runFinalReviewGate = async () => pass();
		phaseCompletePreflightInternals.runHallucinationGate = async () => pass();
		phaseCompletePreflightInternals.runMutationGate = async () => pass();
		phaseCompletePreflightInternals.runPhaseCouncilGate = async () => pass();
		phaseCompletePreflightInternals.runArchitectureSupervisorGate = async () =>
			pass();
		phaseCompletePreflightInternals.runFinalCouncilGate = async () => pass();
		const before = inventory(directory);

		const raw = await executePhaseComplete(
			{ phase: 1, sessionID: 'stale-snapshot-session' },
			directory,
		);
		const result = JSON.parse(raw);

		expect(result.success).toBe(false);
		expect(result.reason).toBe('PHASE_PREFLIGHT_STALE');
		expect(reads).toBe(2);
		expect(inventory(directory)).toEqual(before);
	});

	function enableReceiptClosure() {
		fs.writeFileSync(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({
				knowledge: { enabled: true },
				phase_complete: {
					enabled: true,
					required_agents: [],
					require_docs: false,
					policy: 'enforce',
				},
			}),
		);
		phaseCompletePreflightInternals.runCompletionVerifyGate = async () =>
			pass();
		phaseCompletePreflightInternals.runDriftGate = async () => pass();
		phaseCompletePreflightInternals.runFinalReviewGate = async () => pass();
		phaseCompletePreflightInternals.runHallucinationGate = async () => pass();
		phaseCompletePreflightInternals.runMutationGate = async () => pass();
		phaseCompletePreflightInternals.runPhaseCouncilGate = async () => pass();
		phaseCompletePreflightInternals.runArchitectureSupervisorGate = async () =>
			pass();
		phaseCompletePreflightInternals.runFinalCouncilGate = async () => pass();
	}

	for (const intent of [true, false]) {
		for (const code of [
			'receipt_policy_rejected',
			'store_unavailable',
			'lock_timeout',
			'journal_full',
		] as const) {
			const stage = intent ? 'intent' : 'closed';
			test(`receipt recovery: ${stage} ${code}`, async () => {
				enableReceiptClosure();
				const detail = `ledger ${stage} detail`;
				const full = code === 'journal_full';
				const failure = async () =>
					({
						ok: false,
						code: full ? 'receipt_policy_rejected' : code,
						detail,
						uncertainty: detail,
						...(full ? { journal_full: true } : {}),
					}) as const;
				phaseCompleteReceiptInternals.recordPhaseCloseIntent = intent
					? failure
					: async () => ({ ok: true, event_id: 'intent' });
				phaseCompleteReceiptInternals.commitPhaseClosed = failure;
				const output = JSON.parse(
					await executePhaseComplete(
						{ phase: 1, sessionID: 'receipt' },
						directory,
					),
				);
				expect(output.success).toBe(false);
				expect(output.status).toBe('incomplete');
				expect(intent ? output.errors : output.warnings).toContain(detail);
				expect((intent ? output.warnings : output.errors) ?? []).not.toContain(
					detail,
				);
				const reasons =
					full || code === 'receipt_policy_rejected'
						? [
								'PHASE_CLOSE_INTENT_POLICY_REJECTED',
								'PHASE_RECEIPT_CLOSE_POLICY_REJECTED',
							]
						: ['PHASE_CLOSE_INTENT_FAILED', 'PHASE_RECEIPT_CLOSE_PENDING'];
				expect(output.reason).toBe(reasons[intent ? 0 : 1] as string);
				if (full) {
					expect(output.message).toBe(
						intent
							? 'Phase completion blocked: the receipt journal is full and cannot record the close intent.'
							: 'Plan phase closed, but the receipt journal is full and cannot record the receipt closure.',
					);
					expect(output.recovery).toEqual({
						kind: 'user_action',
						action: `The phase label is correct. Follow the step in ${intent ? 'errors' : 'warnings'}, then run phase_complete again.`,
					});
				} else if (code === 'receipt_policy_rejected') {
					expect(output.message).toBe(
						intent
							? 'Phase completion blocked: receipt close intent rejected by policy.'
							: 'Plan phase closed, but receipt closure was rejected by policy.',
					);
					expect(output.recovery).toEqual({
						kind: 'user_action',
						action:
							'Check the phase label, identify the exact owning session and reconcile its receipt lifecycle scope.',
					});
				} else {
					expect(output.message).toBe(
						intent
							? 'Phase completion blocked: could not persist receipt phase-close intent.'
							: 'Plan phase closed, but receipt lifecycle closure is pending reconciliation; retry phase_complete.',
					);
					expect(output.recovery).toEqual({
						kind: 'retry',
						action: 'phase_complete',
					});
				}
			});
		}
	}

	test('knowledge close intent is written after locked revalidation without self-invalidating the snapshot', async () => {
		enableReceiptClosure();
		let intents = 0;
		let closes = 0;
		phaseCompleteReceiptInternals.recordPhaseCloseIntent = async () => {
			intents += 1;
			return { ok: true, event_id: 'intent-event' };
		};
		phaseCompleteReceiptInternals.commitPhaseClosed = async () => {
			closes += 1;
			return { ok: true, event_id: 'closed-event' };
		};

		const result = JSON.parse(
			await executePhaseComplete(
				{ phase: 1, sessionID: 'knowledge-close-session' },
				directory,
			),
		);

		expect(result.success).toBe(true);
		expect(result.reason).not.toBe('PHASE_PREFLIGHT_STALE');
		expect(intents).toBe(1);
		expect(closes).toBe(1);
	});

	test('commit-boundary evidence CAS rejects mutation immediately before the authoritative plan write', async () => {
		fs.writeFileSync(
			path.join(directory, '.swarm', 'plan.json'),
			JSON.stringify({
				schema_version: '1.0.0',
				title: 'Commit boundary CAS',
				swarm: 'test-swarm',
				current_phase: 1,
				migration_status: 'migrated',
				phases: [
					{
						id: 1,
						name: 'Phase 1',
						status: 'in_progress',
						tasks: [],
					},
				],
			}),
		);
		phaseCompletePreflightInternals.runCompletionVerifyGate = async () =>
			pass();
		phaseCompletePreflightInternals.runDriftGate = async () => pass();
		phaseCompletePreflightInternals.runFinalReviewGate = async () => pass();
		phaseCompletePreflightInternals.runHallucinationGate = async () => pass();
		phaseCompletePreflightInternals.runMutationGate = async () => pass();
		phaseCompletePreflightInternals.runPhaseCouncilGate = async () => pass();
		phaseCompletePreflightInternals.runArchitectureSupervisorGate = async () =>
			pass();
		phaseCompletePreflightInternals.runFinalCouncilGate = async () => pass();
		phaseCompleteCommitInternals.savePlan = async (root, plan, options) => {
			fs.writeFileSync(
				path.join(root, '.swarm', 'evidence', 'late-gate.json'),
				JSON.stringify({ changed: true }),
			);
			await originalCommit.savePlan(root, plan, options);
		};

		const result = JSON.parse(
			await executePhaseComplete(
				{ phase: 1, sessionID: 'commit-boundary-cas-session' },
				directory,
			),
		);

		expect(result.success).toBe(false);
		expect(result.reason).toBe('PHASE_PREFLIGHT_STALE');
		const plan = JSON.parse(
			fs.readFileSync(path.join(directory, '.swarm', 'plan.json'), 'utf8'),
		);
		expect(plan.phases[0].status).toBe('in_progress');
		expect(fs.existsSync(path.join(directory, '.swarm', 'events.jsonl'))).toBe(
			false,
		);
	});

	test('commit-boundary policy CAS rejects a configuration change before the plan write', async () => {
		fs.writeFileSync(
			path.join(directory, '.swarm', 'plan.json'),
			JSON.stringify({
				schema_version: '1.0.0',
				title: 'Commit boundary policy CAS',
				swarm: 'test-swarm',
				current_phase: 1,
				migration_status: 'migrated',
				phases: [
					{
						id: 1,
						name: 'Phase 1',
						status: 'in_progress',
						tasks: [],
					},
				],
			}),
		);
		phaseCompletePreflightInternals.runCompletionVerifyGate = async () =>
			pass();
		phaseCompletePreflightInternals.runDriftGate = async () => pass();
		phaseCompletePreflightInternals.runFinalReviewGate = async () => pass();
		phaseCompletePreflightInternals.runHallucinationGate = async () => pass();
		phaseCompletePreflightInternals.runMutationGate = async () => pass();
		phaseCompletePreflightInternals.runPhaseCouncilGate = async () => pass();
		phaseCompletePreflightInternals.runArchitectureSupervisorGate = async () =>
			pass();
		phaseCompletePreflightInternals.runFinalCouncilGate = async () => pass();
		phaseCompleteCommitInternals.savePlan = async (root, plan, options) => {
			fs.writeFileSync(
				path.join(root, '.opencode', 'opencode-swarm.json'),
				JSON.stringify({
					knowledge: { enabled: false },
					phase_complete: {
						enabled: true,
						required_agents: ['reviewer'],
						require_docs: false,
						policy: 'enforce',
					},
				}),
			);
			await originalCommit.savePlan(root, plan, options);
		};

		const result = JSON.parse(
			await executePhaseComplete(
				{ phase: 1, sessionID: 'commit-boundary-policy-session' },
				directory,
			),
		);

		expect(result.success).toBe(false);
		expect(result.reason).toBe('PHASE_PREFLIGHT_STALE');
		const plan = JSON.parse(
			fs.readFileSync(path.join(directory, '.swarm', 'plan.json'), 'utf8'),
		);
		expect(plan.phases[0].status).toBe('in_progress');
	});

	test('an incomplete-durability save is disclosed in the tool response warnings', async () => {
		// #2531 (AC5): the manager's PlanSaveDurability outcome must reach the
		// calling agent — a degraded advisory surface (plan.md) may not be
		// silently swallowed by phase_complete.
		fs.writeFileSync(
			path.join(directory, '.swarm', 'plan.json'),
			JSON.stringify({
				schema_version: '1.0.0',
				title: 'Durability disclosure',
				swarm: 'test-swarm',
				current_phase: 1,
				phases: [
					{
						id: 1,
						name: 'Phase 1',
						status: 'in_progress',
						tasks: [],
					},
				],
			}),
		);
		phaseCompletePreflightInternals.runCompletionVerifyGate = async () =>
			pass();
		phaseCompletePreflightInternals.runDriftGate = async () => pass();
		phaseCompletePreflightInternals.runFinalReviewGate = async () => pass();
		phaseCompletePreflightInternals.runHallucinationGate = async () => pass();
		phaseCompletePreflightInternals.runMutationGate = async () => pass();
		phaseCompletePreflightInternals.runPhaseCouncilGate = async () => pass();
		phaseCompletePreflightInternals.runArchitectureSupervisorGate = async () =>
			pass();
		phaseCompletePreflightInternals.runFinalCouncilGate = async () => pass();
		// The seam stub returns the incomplete shape directly (it does not
		// delegate to the real savePlan), so this test exercises only the
		// tool-response wiring and stays immune to cross-file mock pollution
		// from suites that persistently mock the ledger module.
		phaseCompleteCommitInternals.savePlan = async () => ({
			durability: 'incomplete' as const,
			degraded_surfaces: ['plan.md'],
			md_write_error: 'simulated plan.md write failure',
		});

		const result = JSON.parse(
			await executePhaseComplete(
				{ phase: 1, sessionID: 'durability-disclosure-session' },
				directory,
			),
		);

		expect(result.success).toBe(true);
		const durabilityWarning = (result.warnings as string[]).find((warning) =>
			warning.includes('incomplete durability'),
		);
		expect(durabilityWarning).toBeDefined();
		expect(durabilityWarning).toContain('plan.md');
	});
});
