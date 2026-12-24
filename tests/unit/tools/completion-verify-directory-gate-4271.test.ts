import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PluginConfigSchema } from '../../../src/config/schema';
import { peekPlanFromLedger } from '../../../src/plan/ledger';
import { updateTaskStatus } from '../../../src/plan/manager';
import { executeCompletionVerify } from '../../../src/tools/completion-verify.js';
import { runCompletionVerifyGate } from '../../../src/tools/phase-complete/gates/completion-verify-gate.js';
import { executeSavePlan } from '../../../src/tools/save-plan';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

let directory = '';

afterEach(() => {
	if (directory) safeRmRecursive(directory);
	directory = '';
});

function writePlan(filesTouched: string[]): void {
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(directory, '.swarm', 'plan.json'),
		JSON.stringify({
			phases: [
				{
					id: 1,
					name: 'implementation',
					tasks: [
						{
							id: '1.1',
							description: 'Implement the requested source change.',
							status: 'completed',
							files_touched: filesTouched,
						},
					],
				},
			],
		}),
	);
}

test('directory-only completed task gets actionable gate guidance', async () => {
	directory = canonicalMkdtemp('completion-verify-directory-gate-4271-');
	fs.mkdirSync(path.join(directory, 'src'));
	writePlan(['src']);

	const gate = await runCompletionVerifyGate({
		phase: 1,
		dir: directory,
		agentsDispatched: [],
		sessionID: 'completion-verify-directory-gate-4271',
		pluginConfig: PluginConfigSchema.parse({}),
		preflightNowMs: Date.now(),
		safeWarn: () => {},
	});

	expect(gate.blocked).toBe(true);
	expect(gate.message).toContain('save_plan');
	expect(gate.message).toContain('files_touched');
});

test('ENOTDIR-class intermediate file path is returned as a per-target diagnostic', async () => {
	directory = canonicalMkdtemp('completion-verify-enotdir-4271-');
	fs.mkdirSync(path.join(directory, 'src'));
	fs.writeFileSync(path.join(directory, 'src', 'regular.ts'), 'export {}');
	writePlan(['src/regular.ts/child.ts']);

	const raw = await executeCompletionVerify(
		{
			phase: 1,
			writeEvidence: false,
			sessionID: 'completion-verify-enotdir-4271',
		},
		directory,
	);
	const result = JSON.parse(raw);

	expect(result.status).toBe('blocked');
	expect(result.blockedTasks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				task_id: '1.1',
				file_path: 'src/regular.ts/child.ts',
				reason: expect.stringContaining('not found'),
			}),
		]),
	);
	expect(raw).toContain('src/regular.ts/child.ts');
});

test('save_plan retains completed status when an explicit verifier file is added to a directory scope', async () => {
	directory = canonicalMkdtemp('completion-verify-plan-4271-');
	fs.mkdirSync(path.join(directory, '.opencode'));
	fs.mkdirSync(path.join(directory, '.swarm'));
	fs.writeFileSync(
		path.join(directory, '.swarm', 'spec.md'),
		'# Feature requirements\n',
	);
	fs.mkdirSync(path.join(directory, 'src', 'features'), { recursive: true });
	fs.writeFileSync(
		path.join(directory, 'src', 'features', 'feature.ts'),
		'export function resolveFeature() {}',
	);
	const scope = 'src/features';
	const file = 'src/features/feature.ts';
	const save = (filesTouched: string[]) =>
		executeSavePlan({
			title: 'Feature resolution verification',
			swarm_id: 'mega',
			working_directory: directory,
			phases: [
				{
					id: 1,
					name: 'Implementation',
					tasks: [
						{
							id: '1.1',
							description: 'Implement resolveFeature',
							files_touched: filesTouched,
						},
					],
				},
			],
		});

	const originalSkipGateSelection = process.env.SWARM_SKIP_GATE_SELECTION;
	try {
		process.env.SWARM_SKIP_GATE_SELECTION = '1';
		expect((await save([scope])).success).toBe(true);
		await updateTaskStatus(directory, '1.1', 'completed');
		expect((await save([scope, file])).success).toBe(true);
	} finally {
		if (originalSkipGateSelection === undefined) {
			delete process.env.SWARM_SKIP_GATE_SELECTION;
		} else {
			process.env.SWARM_SKIP_GATE_SELECTION = originalSkipGateSelection;
		}
	}

	const expected = { status: 'completed', files_touched: [scope, file] };
	const projected = JSON.parse(
		fs.readFileSync(path.join(directory, '.swarm', 'plan.json'), 'utf8'),
	);
	const replayed = await peekPlanFromLedger(directory);
	expect(projected.phases[0].tasks[0]).toMatchObject(expected);
	expect(replayed.plan?.phases[0]?.tasks[0]).toMatchObject(expected);
	expect(
		JSON.parse(
			await executeCompletionVerify(
				{ phase: 1, writeEvidence: false },
				directory,
			),
		),
	).toMatchObject({
		status: 'passed',
		tasksChecked: 1,
	});
});
