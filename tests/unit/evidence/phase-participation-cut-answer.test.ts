/**
 * #4391: a docs receipt proves that the docs agent completed, which the host
 * states in the envelope. It does not prove the text, so an answer that the
 * host cut still counts, but a task that did not complete or has no text does not.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import {
	observePhaseParticipationToolResult,
	readPhaseParticipation,
	reserveApprovedPhaseParticipation,
	resetPhaseParticipationForTests,
} from '../../../src/evidence/phase-participation';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PLAN: Plan = {
	schema_version: '1.0.0',
	title: 'Cut answer',
	swarm: 'test',
	current_phase: 1,
	phases: [
		{
			id: 1,
			name: 'Implementation',
			status: 'in_progress',
			required_agents: ['docs'],
			tasks: [
				{
					id: '1.1',
					phase: 1,
					status: 'pending',
					size: 'small',
					description: 'Document behavior',
					depends: [],
					files_touched: ['docs/a.md'],
				},
			],
		},
	],
};

let directory: string;
let cleanup: () => void;

beforeEach(() => {
	({ dir: directory, cleanup } = createSafeTestDir('docs-cut-answer-'));
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(directory, '.swarm', 'plan.json'),
		JSON.stringify(PLAN),
	);
	resetPhaseParticipationForTests();
});

afterEach(() => {
	resetPhaseParticipationForTests();
	cleanup();
});

test.each([
	[
		'completed, cut before its closing tags',
		'completed',
		'Docs updated.',
		true,
	],
	['completed, cut before its text', 'completed', '', false],
	['failed and cut', 'error', 'Docs updated.', false],
])('a docs answer that is %s', async (_name, state, text, found) => {
	const call = {
		directory,
		tool: 'Task',
		parentSessionId: 'parent',
		callId: 'call',
	};
	await reserveApprovedPhaseParticipation({
		...call,
		args: { subagent_type: 'docs', prompt: 'TASK: 1.1\nUpdate docs' },
		policy: { require_docs: true },
	});
	await observePhaseParticipationToolResult({
		...call,
		output: {
			output: `<task id="child" state="${state}">\n<task_result>\n${text}\n`,
			metadata: { parentSessionId: 'parent', sessionId: 'child' },
		},
	});

	expect((await readPhaseParticipation(directory, PLAN, 1, 'docs')).found).toBe(
		found,
	);
});
