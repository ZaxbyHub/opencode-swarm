import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	collectPhaseGateReport,
	formatPhaseGateCompatibility,
	type PhaseGateCheck,
} from '../../../src/tools/phase-complete/preflight-report';
import { computePhaseEvidenceSnapshot } from '../../../src/tools/phase-complete/snapshot-identity';
import { TOOL_NAME_SET } from '../../../src/tools/tool-names';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

function check(
	id: string,
	run: PhaseGateCheck['run'],
	applicable = true,
): PhaseGateCheck {
	return { id, responsibleActor: 'architect', applicable, run };
}

describe('phase_complete structured preflight report', () => {
	test('collects every blocker and error in deterministic order', async () => {
		const report = await collectPhaseGateReport({
			phase: 3,
			checks: [
				check('completion_verify', async () => ({
					blocked: true,
					reason: 'COMPLETION_MISSING',
					message: 'completion evidence missing',
					agentsDispatched: ['coder'],
					agentsMissing: ['reviewer'],
					warnings: [],
				})),
				check('drift', async () => {
					throw new Error(`unreadable ${'x'.repeat(5_000)}`);
				}),
				check(
					'turbo_skipped',
					async () => {
						throw new Error('must not execute');
					},
					false,
				),
				check('final_review', async () => ({
					blocked: true,
					reason: 'FINAL_REVIEW_REQUIRED',
					message: 'run phase review',
					agentsDispatched: ['reviewer'],
					agentsMissing: [],
					warnings: ['review warning'],
					recovery: {
						kind: 'tool',
						action: 'run_phase_review',
					},
				})),
			],
		});

		expect(report.schemaVersion).toBe(1);
		expect(report.outcome).toBe('block');
		expect(report.entries.map((entry) => entry.id)).toEqual([
			'completion_verify',
			'drift',
			'turbo_skipped',
			'final_review',
		]);
		expect(report.entries.map((entry) => entry.outcome)).toEqual([
			'block',
			'error',
			'not_applicable',
			'block',
		]);
		expect(report.entries[1].detail?.length).toBeLessThanOrEqual(1024);
		expect(report.entries[3].recovery?.action).toBe('run_phase_review');
	});

	test('a snapshot limit refusal reaches the gate detail untruncated', async () => {
		const fixture = createSafeTestDir('phase-preflight-snapshot-');
		try {
			const journal = path.join(fixture.dir, '.swarm');
			fs.mkdirSync(journal, { recursive: true });
			const handle = fs.openSync(
				path.join(journal, 'knowledge-receipts-v2.jsonl'),
				'w',
			);
			fs.ftruncateSync(handle, 16 * 1024 * 1024 + 1);
			fs.closeSync(handle);

			const report = await collectPhaseGateReport({
				phase: 1,
				checks: [
					check('snapshot_identity', async () => {
						computePhaseEvidenceSnapshot(fixture.dir);
						throw new Error('snapshot unexpectedly within budget');
					}),
				],
			});

			expect(report.entries[0].code).toBe('SNAPSHOT_IDENTITY_ERROR');
			expect(report.entries[0].detail).toContain(
				'.swarm/knowledge-receipts-v2.jsonl=16777217/1/0',
			);
			expect(report.entries[0].detail).toEndWith('later inputs not scanned');
		} finally {
			fixture.cleanup();
		}
	});

	test('compatibility formatter preserves legacy top-level fields', async () => {
		const report = await collectPhaseGateReport({
			phase: 2,
			checks: [
				check('retro', async () => ({
					blocked: true,
					reason: 'RETROSPECTIVE_FAILED',
					message: 'retro verdict failed',
					agentsDispatched: ['architect'],
					agentsMissing: ['docs'],
					warnings: ['truthful failure'],
					phase_council_required: true,
					final_council_required: true,
				})),
			],
		});
		const compat = formatPhaseGateCompatibility(report);

		expect(compat.success).toBe(false);
		expect(compat.status).toBe('blocked');
		expect(compat.reason).toBe('RETROSPECTIVE_FAILED');
		expect(compat.message).toBe('retro verdict failed');
		expect(compat.agentsDispatched).toEqual(['architect']);
		expect(compat.agentsMissing).toEqual(['docs']);
		expect(compat.warnings).toEqual(['truthful failure']);
		expect(compat.phase_council_required).toBe(true);
		expect(compat.final_council_required).toBe(true);
		expect(compat.gate_report).toBe(report);
	});

	test('reports pass when every applicable gate passes', async () => {
		const report = await collectPhaseGateReport({
			phase: 1,
			checks: [
				check('one', async () => ({
					blocked: false,
					agentsDispatched: [],
					agentsMissing: [],
					warnings: [],
				})),
			],
		});

		expect(report.outcome).toBe('pass');
		expect(report.entries[0].outcome).toBe('pass');
	});

	test('bounds a stalled gate and continues collecting later results', async () => {
		const report = await collectPhaseGateReport({
			phase: 4,
			checks: [
				{
					...check('stalled', () => new Promise(() => undefined)),
					timeoutMs: 5,
				},
				check('later', async () => ({
					blocked: true,
					reason: 'LATER_BLOCKED',
					message: 'later gate still ran',
					agentsDispatched: [],
					agentsMissing: [],
					warnings: [],
				})),
			],
		});

		expect(report.entries.map((entry) => entry.code)).toEqual([
			'STALLED_TIMEOUT',
			'LATER_BLOCKED',
		]);
		expect(report.entries.map((entry) => entry.outcome)).toEqual([
			'error',
			'block',
		]);
	});

	test('lean_turbo_readiness recovery names the critic only when the block is critic-specific', async () => {
		const blockedReadiness = (message: string) =>
			check('lean_turbo_readiness', async () => ({
				blocked: true,
				reason: 'LEAN_TURBO_PHASE_NOT_READY',
				message,
				agentsDispatched: [],
				agentsMissing: [],
				warnings: [],
			}));

		const criticReport = await collectPhaseGateReport({
			phase: 6,
			checks: [
				blockedReadiness(
					'Phase 6 cannot be completed: Integrated critic approval missing or rejected',
				),
			],
		});
		expect(criticReport.entries[0].recovery?.action).toBe('lean_turbo_review');
		expect(criticReport.entries[0].recovery?.args).toEqual({
			follow_up_tool: 'lean_turbo_critic',
		});

		const reviewerReport = await collectPhaseGateReport({
			phase: 6,
			checks: [
				blockedReadiness(
					'Phase 6 cannot be completed: Integrated reviewer approval missing or rejected',
				),
			],
		});
		expect(reviewerReport.entries[0].recovery?.action).toBe(
			'lean_turbo_review',
		);
		// No critic hint when only reviewer evidence is missing — pointing the
		// architect at lean_turbo_critic there would misdirect the repair.
		expect(reviewerReport.entries[0].recovery?.args).toBeUndefined();
	});

	test('every advertised recovery resolves to a registered tool or host Task action', async () => {
		const gateIds = [
			'critical_directives',
			'retrospective',
			'completion_verify',
			'drift',
			'hallucination',
			'mutation',
			'phase_council',
			'architecture_supervisor',
			'final_review',
			'final_council',
			'full_auto_approval',
			'lean_turbo_readiness',
			'required_agents',
			'snapshot_identity',
		];
		const report = await collectPhaseGateReport({
			phase: 5,
			checks: gateIds.map((id) =>
				check(id, async () => ({
					blocked: true,
					reason: `${id.toUpperCase()}_BLOCKED`,
					agentsDispatched: [],
					agentsMissing: id === 'required_agents' ? ['docs'] : [],
					warnings: [],
				})),
			),
		});

		for (const entry of report.entries) {
			expect(entry.recovery).toBeDefined();
			const action = entry.recovery?.action ?? '';
			expect(action === 'Task' || TOOL_NAME_SET.has(action as never)).toBe(
				true,
			);
		}
	});
});
