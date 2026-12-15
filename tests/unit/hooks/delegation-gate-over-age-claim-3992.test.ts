import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	closeAllProjectDbs,
	listCoordinationStateRowsRaw,
} from '../../../src/db';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	clearScopeBindings,
	MAX_SCOPE_BINDING_AGE_MS,
	type ScopeBinding,
} from '../../../src/scope/scope-binding';
import { resolveAuthorizedScopeBindingDetailed } from '../../../src/scope/scope-persistence';
import {
	getAgentSession,
	resetSwarmState,
	resolveDispatchParent,
} from '../../../src/state';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { safeRmAllRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import {
	authoritativeRow,
	CALL,
	CHILD,
	createClock,
	NOW,
	PARENT,
	patchDurableBinding,
	TASK,
} from '../background/scope-binding-renewal-fixtures';
import { makeConfig } from './_delegation-gate-helpers';

const roots: string[] = [];
const clock = createClock();
let directory = '';

function fixture(): string {
	directory = canonicalMkdtemp('delegation-over-age-claim-3992-');
	roots.push(directory);
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	return directory;
}

beforeEach(() => {
	clock.set(NOW);
	resetSwarmState();
	clearScopeBindings();
}, 120_000);

afterEach(() => {
	resetSwarmState();
	clearScopeBindings();
	clock.restore();
	closeAllProjectDbs();
	// safeRmAllRecursive attempts EVERY drained target before aggregating
	// failures, so one EBUSY throw cannot strand the remaining roots (F-004);
	// each target keeps the safeRmRecursive budget, covering the Windows
	// EBUSY class the 4×25 ms removeTreeWithRetry budget cannot (F-013).
	safeRmAllRecursive(roots.splice(0));
}, 120_000);

describe('delegation gate over-age durable claim (#3992)', () => {
	test('taskMetadata refuses a real over-age durable successor and does not activate the child', async () => {
		const root = fixture();
		const plan = await writeApprovedPlan(root, [
			{ id: TASK, files: ['src/feature.ts'] },
		]);
		const hook = createDelegationGateHook(makeConfig(), root);
		await hook.toolBefore(
			{ tool: 'Task', sessionID: PARENT, callID: CALL },
			{
				args: {
					subagent_type: 'coder',
					task_id: TASK,
					prompt: `TASK: ${TASK}\nFILE: src/feature.ts\nACCEPTANCE: implemented`,
				},
			},
		);
		await hook.taskMetadata({
			callID: CALL,
			parentSessionID: PARENT,
			childSessionID: CHILD,
		});
		expect(getAgentSession(CHILD)).toBeDefined();
		expect(
			resolveAuthorizedScopeBindingDetailed({
				directory: root,
				plan,
				taskId: TASK,
				activeSessionId: CHILD,
			}).status,
		).toBe('found');
		const successor = listCoordinationStateRowsRaw(root, 'scope-binding', 20)
			.map((row) => JSON.parse(row.payload) as ScopeBinding)
			.find(
				(row) => row.activation === 'active' && row.ownerSessionId === CHILD,
			);
		if (!successor)
			throw new Error('expected the real durable claim to persist a successor');
		patchDurableBinding(root, successor.generationId, {
			declaredAt: NOW - MAX_SCOPE_BINDING_AGE_MS - 1,
		});
		expect(authoritativeRow(root, successor.generationId)?.declaredAt).toBe(
			NOW - MAX_SCOPE_BINDING_AGE_MS - 1,
		);

		clearScopeBindings();
		closeAllProjectDbs();
		resetSwarmState();
		const restartedHook = createDelegationGateHook(makeConfig(), root);
		let refusal: string | undefined;
		try {
			await restartedHook.taskMetadata({
				callID: CALL,
				parentSessionID: PARENT,
				childSessionID: CHILD,
			});
		} catch (error) {
			refusal = error instanceof Error ? error.message : String(error);
		}
		if (refusal === undefined) {
			expect(getAgentSession(CHILD)?.currentTaskId).toBe(TASK);
			expect(getAgentSession(CHILD)?.declaredCoderScope).toEqual([
				'src/feature.ts',
			]);
			expect(resolveDispatchParent(CHILD)).toBe(PARENT);
		}
		expect(
			refusal ?? 'taskMetadata completed without refusing over-age claim',
		).toContain('SCOPE_BINDING_EXPIRED');
		expect(resolveDispatchParent(CHILD)).toBeUndefined();
		expect(getAgentSession(CHILD)).toBeUndefined();
		expect(
			resolveAuthorizedScopeBindingDetailed({
				directory: root,
				plan,
				taskId: TASK,
				activeSessionId: CHILD,
			}).status,
		).toBe('expired');
	}, 120_000);

	test('O9: the dispatch preflight creates pending scope with dispatch time as declaredAt', async () => {
		const root = fixture();
		await writeApprovedPlan(root, [{ id: '1.1', files: ['src/feature.ts'] }]);
		const hook = createDelegationGateHook(makeConfig(), root);
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'task-call' },
			{
				args: {
					subagent_type: 'coder',
					task_id: '1.1',
					prompt:
						'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented',
				},
			},
		);
		const created = listCoordinationStateRowsRaw(root, 'scope-binding', 20).map(
			(row) => JSON.parse(row.payload) as ScopeBinding,
		);
		const pending = created.find((row) => row.activation === 'pending_child');
		expect(pending?.declaredAt).toBe(NOW);
		expect(pending?.ownerMessageId).toBe('task-call');
	}, 120_000);
});
