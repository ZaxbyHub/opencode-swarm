import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { repairTaskGateEvidence } from '../../src/evidence/task-gate-repair.js';
import { taskGateRequirementsReceiptPath } from '../../src/evidence/task-gate-requirements.js';
import {
	hasPassedAllGates,
	readTaskEvidence,
	readTaskEvidenceState,
	transitionTaskWorkflowEvidence,
} from '../../src/gate-evidence.js';
import { executeRepairGateEvidence } from '../../src/tools/repair-gate-evidence.js';
import { createIsolatedTestEnv } from '../helpers/isolated-test-env.js';
import {
	chainReadOutcome,
	drainFixtureCleanups,
	expectChainForgeryRefused,
	expectFlatForgeryRefused,
	FORGED_REQUIREMENTS_TRANSITION,
	flatReadOutcome,
	forgedFlatEvidence,
	makeProject,
	ROLES,
	SCRIPT_FORGERY_TRANSITION,
	tamperChain,
	unkeyedHash,
	writeFlatEvidence,
	writeForgedFileWithAuthority,
	writeHeadlessChain,
	writeRepairPlan,
	writeValidChain,
} from '../helpers/stage-b-forgery-fixtures.js';

let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;

beforeEach(() => {
	isolatedEnv = createIsolatedTestEnv();
});

afterEach(() => {
	drainFixtureCleanups();
	isolatedEnv?.cleanup();
	isolatedEnv = undefined;
});

describe('AC2 — forged stage-B evidence authentication', () => {
	test('flat file-tool forgery is refused or rejected for every role', async () => {
		const directory = makeProject('stage-b-flat-forgery-');
		for (const [index, role] of ROLES.entries()) {
			const taskId = `1.${index + 1}`;
			const relativePath = `.swarm/evidence/${taskId}.json`;
			const written = writeForgedFileWithAuthority(
				directory,
				role,
				relativePath,
				JSON.stringify(forgedFlatEvidence(taskId)),
			);
			if (written) {
				await expectFlatForgeryRefused(directory, taskId);
			}
		}
	});
	test('requirements-chain forgery is refused or rejected for every role', async () => {
		const directory = makeProject('stage-b-chain-forgery-');
		for (const [index, role] of ROLES.entries()) {
			const taskId = `2.${index + 1}`;
			const rows = await writeValidChain(directory, taskId);
			const receiptPath = taskGateRequirementsReceiptPath(directory, taskId);
			const relativePath = path
				.relative(directory, receiptPath)
				.replaceAll('\\', '/');
			const written = writeForgedFileWithAuthority(
				directory,
				role,
				relativePath,
				tamperChain(rows),
			);
			if (written) {
				await expectChainForgeryRefused(
					directory,
					taskId,
					FORGED_REQUIREMENTS_TRANSITION,
				);
			}
		}
	});
	test('valid writer output remains a positive authentication control', async () => {
		const directory = makeProject('stage-b-valid-control-');
		const flatTaskId = '4.1';
		const chainTaskId = '4.2';
		await transitionTaskWorkflowEvidence(directory, flatTaskId, {
			type: 'accepted_mutation',
			agentType: 'coder',
			context: { testEngineerExempt: false },
			expectedGeneration: 0,
			transitionId: 'valid-flat-control',
		});
		expect((await readTaskEvidence(directory, flatTaskId))?.taskId).toBe(
			flatTaskId,
		);
		writeRepairPlan(directory, flatTaskId);
		const control = await repairTaskGateEvidence(
			{ task_id: flatTaskId, reason: 'valid signed control' },
			directory,
		);
		expect(control.message).toContain('REPAIR_NOT_REQUIRED');
		const rows = await writeValidChain(directory, chainTaskId);
		expect(rows).toHaveLength(2);
		const outcome = await chainReadOutcome(directory, chainTaskId);
		expect(outcome.rejected).toBe(false);
		expect(outcome.rows).toHaveLength(2);
	});
	test('repair cannot copy a forged exemption into authoritative evidence', async () => {
		const directory = makeProject('stage-b-repair-forgery-');
		const taskId = '3.1';
		writeRepairPlan(directory, taskId);
		const rows = await writeValidChain(directory, taskId);
		fs.writeFileSync(
			taskGateRequirementsReceiptPath(directory, taskId),
			tamperChain(rows),
			'utf8',
		);
		const presented = JSON.parse(
			fs
				.readFileSync(
					taskGateRequirementsReceiptPath(directory, taskId),
					'utf8',
				)
				.trim()
				.split('\n')
				.at(-1)!,
		);
		expect(presented.requiredGates).toEqual(['reviewer']);
		expect(presented.testEngineerExempt).toBe(true);
		const result = await repairTaskGateEvidence(
			{ task_id: taskId, reason: 'repair forged exemption' },
			directory,
		);
		const repaired = await readTaskEvidence(directory, taskId);
		expect(result.success).toBe(false);
		expect(result.message).toMatch(/AUTH|QUARANTINE/);
		expect(repaired).toBeNull();
		const gateState = await readTaskEvidenceState(directory, taskId);
		expect(gateState.kind).not.toBe('ok');
		if (gateState.kind === 'ok') {
			expect(await hasPassedAllGates(directory, taskId)).toBe(false);
		}
	});
	test('the documented script-runner effect cannot launder either forged record', async () => {
		const directory = makeProject('stage-b-script-forgery-');
		const taskId = '1.5';
		// Script runners bypass static write detection; write attacker bytes directly.
		writeFlatEvidence(directory, taskId, forgedFlatEvidence(taskId));
		const payload = {
			schemaVersion: 1 as const,
			taskId,
			generation: 1,
			normalizedRole: 'coder',
			testEngineerExempt: true,
			requiredGates: ['reviewer'],
			sourceEvent: 'accepted_mutation',
			sourceTransitionId: SCRIPT_FORGERY_TRANSITION,
			recordedAt: '2026-01-01T00:00:00.000Z',
			previousChainHash: null,
		};
		const row = { ...payload, chainHash: unkeyedHash(payload) };
		fs.writeFileSync(
			taskGateRequirementsReceiptPath(directory, taskId),
			`${JSON.stringify(row)}\n`,
			'utf8',
		);
		await expectFlatForgeryRefused(directory, taskId);
		await expectChainForgeryRefused(
			directory,
			taskId,
			SCRIPT_FORGERY_TRANSITION,
		);
	});
	test('rejects replay of an older valid flat record', async () => {
		const d = makeProject('stage-b-replay-'),
			id = '5.1',
			p = path.join(d, '.swarm', 'evidence', `${id}.json`);
		await transitionTaskWorkflowEvidence(d, id, {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'old',
		});
		const older = fs.readFileSync(p);
		await transitionTaskWorkflowEvidence(d, id, {
			type: 'stage_a_passed',
			expectedGeneration: 1,
			transitionId: 'new',
		});
		fs.writeFileSync(p, older);
		expect((await flatReadOutcome(d, id)).rejected).toBe(true);
	});
	test('rejects a valid-prefix requirements-chain truncation', async () => {
		const d = makeProject('stage-b-truncation-'),
			id = '5.2';
		const rows = await writeValidChain(d, id);
		fs.writeFileSync(
			taskGateRequirementsReceiptPath(d, id),
			`${JSON.stringify(rows[0])}\n`,
		);
		expect((await chainReadOutcome(d, id)).rejected).toBe(true);
	});
	test('rejects a mixed old-flat/new-chain pair', async () => {
		const d = makeProject('stage-b-mixed-pair-'),
			id = '5.3',
			p = path.join(d, '.swarm', 'evidence', `${id}.json`);
		await transitionTaskWorkflowEvidence(d, id, {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'old',
		});
		const older = fs.readFileSync(p);
		await transitionTaskWorkflowEvidence(d, id, {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'new',
		});
		fs.writeFileSync(p, older);
		const flat = await flatReadOutcome(d, id);
		const chain = await chainReadOutcome(d, id);
		expect(flat.rejected).toBe(true);
		expect(chain.rejected).toBe(true);
	});
	test('rejects a valid record copied across projects', async () => {
		const a = makeProject('stage-b-cross-a-'),
			b = makeProject('stage-b-cross-b-'),
			id = '5.4';
		await transitionTaskWorkflowEvidence(a, id, {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'cross',
		});
		fs.copyFileSync(
			path.join(a, '.swarm', 'evidence', `${id}.json`),
			path.join(b, '.swarm', 'evidence', `${id}.json`),
		);
		expect((await flatReadOutcome(b, id)).rejected).toBe(true);
	});
	test('unsigned legacy flat, chain, and combined states fail closed', async () => {
		for (const mode of ['flat', 'chain', 'combined'] as const) {
			const d = makeProject(`stage-b-legacy-${mode}-`),
				id = '5.5';
			writeRepairPlan(d, id);
			if (mode !== 'chain') writeFlatEvidence(d, id, forgedFlatEvidence(id));
			if (mode !== 'flat') writeHeadlessChain(d, id);
			if (mode !== 'chain')
				expect((await flatReadOutcome(d, id)).rejected).toBe(true);
			if (mode !== 'flat')
				expect((await chainReadOutcome(d, id)).rejected).toBe(true);
			const repair = await executeRepairGateEvidence(
				{ task_id: id, reason: 'legacy recovery', working_directory: d },
				d,
				{ agent: 'architect', sessionID: 'architect-session' } as never,
			);
			expect(repair.success).toBe(false);
			expect(repair.quarantine_path).toBeTruthy();
			const beforeFresh = await readTaskEvidenceState(d, id);
			expect(beforeFresh.kind).not.toBe('ok');
			if (beforeFresh.kind === 'ok') {
				expect(beforeFresh.evidence.gates).toEqual({});
				expect(beforeFresh.evidence.test_engineer_exempt ?? false).toBe(false);
				expect(beforeFresh.evidence.required_gates).toEqual([]);
				expect(beforeFresh.evidence.workflow?.generation ?? 0).toBe(0);
			}
			const chainAfterRepair = await chainReadOutcome(d, id);
			expect(
				chainAfterRepair.rejected || chainAfterRepair.rows.length === 0,
			).toBe(true);
			if (!chainAfterRepair.rejected) {
				expect(chainAfterRepair.rows).toEqual([]);
				expect(chainAfterRepair.acceptedMutation).toBeNull();
			}
			await transitionTaskWorkflowEvidence(d, id, {
				type: 'accepted_mutation',
				agentType: 'coder',
				expectedGeneration: 0,
				transitionId: `fresh-${mode}`,
			});
			const fresh = await readTaskEvidence(d, id);
			expect(fresh).not.toBeNull();
			expect(fresh?.workflow?.generation).toBe(1);
			expect(fresh?.required_gates).toEqual(['reviewer', 'test_engineer']);
			expect(fresh?.gates).toEqual({});
			expect(fresh?.test_engineer_exempt ?? false).toBe(false);
		}
	});
});
