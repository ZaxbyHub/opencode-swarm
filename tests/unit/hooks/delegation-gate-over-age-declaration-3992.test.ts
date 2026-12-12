import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import {
	listCoordinationStateRowsRaw,
	transitionCoordinationState,
} from '../../../src/db';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	clearScopeBindings,
	createScopeBinding,
	MAX_SCOPE_BINDING_AGE_MS,
} from '../../../src/scope/scope-binding';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import {
	makeConfig,
	recordPlanCriticApproval,
} from './_delegation-gate-helpers';

const HOUR_MS = 60 * 60 * 1000;
const FIXED_NOW = 1_700_000_000_000;

const plan = {
	schema_version: '1.0.0',
	title: 'Over-age durable declaration',
	swarm: 'test',
	current_phase: 1,
	phases: [
		{
			id: 1,
			name: 'Implementation',
			status: 'in_progress',
			tasks: [
				{
					id: '1.1',
					phase: 1,
					status: 'pending',
					size: 'small',
					description: 'Implement the declared change',
					depends: [],
					files_touched: ['src/a.ts'],
				},
			],
		},
	],
} as const;

let directory = '';
let cleanup = () => {};
let restoreClock = () => {};

beforeEach(() => {
	resetSwarmState();
	clearScopeBindings();
	const created = createSafeTestDir('delegation-gate-over-age-3992-');
	directory = created.dir;
	cleanup = created.cleanup;
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	ensureAgentSession('parent', 'architect', directory);
	const realNow = Date.now;
	Date.now = () => FIXED_NOW;
	restoreClock = () => {
		Date.now = realNow;
	};
});

afterEach(async () => {
	restoreClock();
	resetSwarmState();
	clearScopeBindings();
	closeAllProjectDbs();
	cleanup();
});

describe('delegation gate — regression: durable declaration age ceiling (FB-101)', () => {
	test('refuses a live durable declaration older than 24 hours instead of minting a fresh generation', async () => {
		// Before FB-101, the resolver found this row and the dispatch minted a new generation with a fresh declaredAt.
		fs.writeFileSync(
			path.join(directory, '.swarm', 'plan.json'),
			JSON.stringify(plan),
		);
		await recordPlanCriticApproval(directory, plan as unknown as Plan);

		const declaration = createScopeBinding({
			directory,
			plan: plan as unknown as Plan,
			taskId: '1.1',
			files: ['src/a.ts'],
			ownerSessionId: 'parent',
			ownerMessageId: 'declaration-call',
			source: 'declare_scope',
		});
		if (!declaration) throw new Error('declaration fixture failed');
		const overAge = {
			...declaration,
			declaredAt: FIXED_NOW - 25 * HOUR_MS,
			expiresAt: FIXED_NOW + 30 * 60 * 1000,
		};
		expect(overAge.declaredAt).toBeLessThan(
			FIXED_NOW - MAX_SCOPE_BINDING_AGE_MS,
		);
		expect(overAge.lifecycleState).toBe('live');
		const seeded = transitionCoordinationState(directory, {
			namespace: 'scope-binding',
			entityKey: overAge.generationId,
			generation: 1,
			status: 'live',
			payload: JSON.stringify(overAge),
		});
		if (seeded.outcome !== 'applied')
			throw new Error('durable declaration seed failed');
		closeAllProjectDbs();

		const hook = createDelegationGateHook(makeConfig(), directory);
		await expect(
			hook.toolBefore(
				{ tool: 'Task', sessionID: 'parent', callID: 'dispatch-call' },
				{
					args: {
						subagent_type: 'coder',
						prompt: 'TASK: 1.1\nACCEPTANCE: implement and test the change',
					},
				},
			),
		).rejects.toThrow('SCOPE_BINDING_EXPIRED');

		const dispatchGenerations = listCoordinationStateRowsRaw(
			directory,
			'scope-binding',
			10,
		)
			.map((row) => JSON.parse(row.payload) as { generationId: string })
			.filter((row) => row.generationId !== overAge.generationId);
		expect(
			dispatchGenerations,
			'the gate must not mint a fresh generation from an over-age declaration',
		).toHaveLength(0);
	});
});
