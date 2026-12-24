import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { executeCompletionVerify } from '../../../src/tools/completion-verify';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const TASK_ID = '1.1';
const IDENTIFIER = 'resolveFeature';
const DIRECTORY = 'src/features';
const CONCRETE_FILE = `${DIRECTORY}/feature.ts`;

function makePlan(filesTouched?: string[]) {
	return {
		phases: [
			{
				id: 1,
				name: 'Implementation',
				tasks: [
					{
						id: TASK_ID,
						description: `Implement \`${IDENTIFIER}\` for feature resolution`,
						status: 'completed',
						...(filesTouched ? { files_touched: filesTouched } : {}),
					},
				],
			},
		],
	};
}

function writePlan(directory: string, filesTouched?: string[]): void {
	const swarmDir = join(directory, '.swarm');
	mkdirSync(swarmDir, { recursive: true });
	writeFileSync(
		join(swarmDir, 'plan.json'),
		JSON.stringify(makePlan(filesTouched)),
	);
}

function writeSourceFile(
	directory: string,
	filePath: string,
	content: string,
): void {
	const absolutePath = join(directory, filePath);
	mkdirSync(join(absolutePath, '..'), { recursive: true });
	writeFileSync(absolutePath, content);
}

describe('completion-verify directory scope issue 4271', () => {
	let projectDir: string;
	let cleanup: () => void;

	beforeEach(() => {
		const fixture = createSafeTestDir('completion-verify-directory-4271-');
		projectDir = fixture.dir;
		cleanup = fixture.cleanup;
	});

	afterEach(() => cleanup());

	test('checks identifiers in an explicitly listed file alongside its directory scope', async () => {
		writePlan(projectDir, [DIRECTORY, CONCRETE_FILE]);
		writeSourceFile(
			projectDir,
			CONCRETE_FILE,
			`export function ${IDENTIFIER}() {}`,
		);

		const result = JSON.parse(
			await executeCompletionVerify({ phase: 1 }, projectDir),
		);

		expect(result.status).toBe('passed');
		expect(result.tasksBlocked).toBe(0);
		expect(result.tasksChecked).toBe(1);
	});

	test('does not search unlisted children for a directory-only target and explains how to fix it', async () => {
		writePlan(projectDir, [DIRECTORY]);
		writeSourceFile(
			projectDir,
			`${DIRECTORY}/unlisted.ts`,
			`export function ${IDENTIFIER}() {}`,
		);

		const result = JSON.parse(
			await executeCompletionVerify({ phase: 1 }, projectDir),
		);
		const reason = result.blockedTasks
			.map((task: { reason: string }) => task.reason)
			.join(' ')
			.toLowerCase();

		expect(result.status).toBe('blocked');
		expect(result.tasksBlocked).toBe(1);
		expect(reason).toContain('directory');
		expect(reason).toContain('file');
		expect(reason).not.toContain('not found');
	});

	test('a legacy directory-only task passes after a concrete touched file is added', async () => {
		writePlan(projectDir, [DIRECTORY]);
		writeSourceFile(
			projectDir,
			CONCRETE_FILE,
			`export function ${IDENTIFIER}() {}`,
		);

		const legacyResult = JSON.parse(
			await executeCompletionVerify({ phase: 1 }, projectDir),
		);
		expect(legacyResult.status).toBe('blocked');

		writePlan(projectDir, [DIRECTORY, CONCRETE_FILE]);
		const updatedResult = JSON.parse(
			await executeCompletionVerify({ phase: 1 }, projectDir),
		);

		expect(updatedResult.status).toBe('passed');
		expect(updatedResult.tasksBlocked).toBe(0);
	});

	test('keeps a task blocked when its explicitly listed concrete file is missing', async () => {
		writePlan(projectDir, [DIRECTORY, `${DIRECTORY}/missing.ts`]);

		const result = JSON.parse(
			await executeCompletionVerify({ phase: 1 }, projectDir),
		);

		expect(result.status).toBe('blocked');
		expect(result.tasksBlocked).toBe(1);
		expect(
			result.blockedTasks.some((task: { reason: string }) =>
				task.reason.includes('not found'),
			),
		).toBe(true);
	});

	test('keeps a task blocked when no listed concrete file contains its identifier', async () => {
		writePlan(projectDir, [DIRECTORY, CONCRETE_FILE]);
		writeSourceFile(
			projectDir,
			CONCRETE_FILE,
			'export function anotherFeature() {}',
		);

		const result = JSON.parse(
			await executeCompletionVerify({ phase: 1 }, projectDir),
		);

		expect(result.status).toBe('blocked');
		expect(result.tasksBlocked).toBe(1);
		expect(
			result.blockedTasks.some((task: { reason: string }) =>
				task.reason.includes('No identifiers found'),
			),
		).toBe(true);
	});

	test('skips research tasks with no file targets', async () => {
		writePlan(projectDir);
		const planPath = join(projectDir, '.swarm', 'plan.json');
		const plan = JSON.parse(readFileSync(planPath, 'utf-8'));
		plan.phases[0].tasks[0].description =
			'Inventory the existing deployment workflow';
		writeFileSync(planPath, JSON.stringify(plan));

		const result = JSON.parse(
			await executeCompletionVerify({ phase: 1 }, projectDir),
		);

		expect(result.status).toBe('passed');
		expect(result.tasksSkipped).toBe(1);
		expect(result.tasksBlocked).toBe(0);
	});
});
