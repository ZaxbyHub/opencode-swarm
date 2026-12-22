/**
 * Issue #4229 (plan A.1): the shared Stage-B barrier predicate
 * `isStageBBarrierSatisfied`, table-tested. It is pure, so every proof and
 * every fail-closed input is pinned without a fixture:
 *  - route incomplete always refuses, whatever else holds;
 *  - the live projection (both completions) admits;
 *  - the exempt reviewer admits; an exempt test_engineer alone does not;
 *  - durable tests_run admits only in the expected generation; an unbound
 *    generation (`expectedGeneration: undefined`) refuses (fail closed);
 *  - a durable state short of tests_run, or no durable workflow, does not.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	isStageBBarrierSatisfied,
	type StageBBarrierInput,
} from '../../../src/background/stage-b-barrier';
import {
	type AgentSessionState,
	ensureAgentSession,
	recordStageBCompletion,
	resetSwarmState,
} from '../../../src/state';

const TASK = '1.1';
let session: AgentSessionState;

beforeEach(() => {
	resetSwarmState();
	session = ensureAgentSession('barrier-table-4229', 'architect');
});

afterEach(() => {
	resetSwarmState();
});

function input(overrides: Partial<StageBBarrierInput>): StageBBarrierInput {
	return {
		session,
		taskId: TASK,
		routeComplete: true,
		agent: 'reviewer',
		testEngineerExempt: false,
		durableWorkflow: null,
		expectedGeneration: 1,
		...overrides,
	};
}

describe('#4229 isStageBBarrierSatisfied', () => {
	const cases: Array<{
		name: string;
		completions: Array<'reviewer' | 'test_engineer'>;
		overrides: Partial<StageBBarrierInput>;
		expected: boolean;
	}> = [
		{
			name: 'no proof at all refuses',
			completions: [],
			overrides: {},
			expected: false,
		},
		{
			name: 'live projection with both completions admits',
			completions: ['reviewer', 'test_engineer'],
			overrides: {},
			expected: true,
		},
		{
			name: 'live projection with only the reviewer refuses',
			completions: ['reviewer'],
			overrides: {},
			expected: false,
		},
		{
			name: 'route incomplete refuses even with both completions',
			completions: ['reviewer', 'test_engineer'],
			overrides: { routeComplete: false },
			expected: false,
		},
		{
			name: 'exempt reviewer admits',
			completions: [],
			overrides: { testEngineerExempt: true, agent: 'reviewer' },
			expected: true,
		},
		{
			name: 'exempt test_engineer alone refuses',
			completions: [],
			overrides: { testEngineerExempt: true, agent: 'test_engineer' },
			expected: false,
		},
		{
			name: 'route incomplete refuses the exempt reviewer',
			completions: [],
			overrides: {
				testEngineerExempt: true,
				agent: 'reviewer',
				routeComplete: false,
			},
			expected: false,
		},
		{
			name: 'durable tests_run in the expected generation admits',
			completions: ['test_engineer'],
			overrides: {
				agent: 'test_engineer',
				durableWorkflow: { state: 'tests_run', generation: 1 },
			},
			expected: true,
		},
		{
			name: 'durable tests_run from another generation refuses (fail closed)',
			completions: ['test_engineer'],
			overrides: {
				agent: 'test_engineer',
				durableWorkflow: { state: 'tests_run', generation: 1 },
				expectedGeneration: 2,
			},
			expected: false,
		},
		{
			name: 'durable tests_run with no bound generation refuses (fail closed)',
			completions: [],
			overrides: {
				durableWorkflow: { state: 'tests_run', generation: 7 },
				expectedGeneration: undefined,
			},
			expected: false,
		},
		{
			name: 'durable tests_run refuses when the route is incomplete',
			completions: [],
			overrides: {
				durableWorkflow: { state: 'tests_run', generation: 1 },
				routeComplete: false,
			},
			expected: false,
		},
		{
			name: 'durable reviewer_run refuses',
			completions: ['reviewer'],
			overrides: { durableWorkflow: { state: 'reviewer_run', generation: 1 } },
			expected: false,
		},
		{
			name: 'durable complete is not tests_run and refuses',
			completions: [],
			overrides: { durableWorkflow: { state: 'complete', generation: 1 } },
			expected: false,
		},
		{
			name: 'undefined durable workflow refuses',
			completions: [],
			overrides: { durableWorkflow: undefined },
			expected: false,
		},
	];

	for (const testCase of cases) {
		test(testCase.name, () => {
			for (const agent of testCase.completions) {
				recordStageBCompletion(session, TASK, agent);
			}
			expect(isStageBBarrierSatisfied(input(testCase.overrides))).toBe(
				testCase.expected,
			);
		});
	}

	test('the projection is task-scoped: another task’s completions do not admit', () => {
		recordStageBCompletion(session, '1.2', 'reviewer');
		recordStageBCompletion(session, '1.2', 'test_engineer');
		expect(isStageBBarrierSatisfied(input({}))).toBe(false);
		expect(isStageBBarrierSatisfied(input({ taskId: '1.2' }))).toBe(true);
	});
});
