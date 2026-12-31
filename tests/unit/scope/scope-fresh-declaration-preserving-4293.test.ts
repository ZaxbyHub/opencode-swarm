import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import {
	closeAllProjectDbs,
	getProjectDb,
} from '../../../src/db/project-db.js';
import { createScopeBinding } from '../../../src/scope/scope-binding';
import {
	flushScopeBindingMaintenance,
	persistAndRegisterScopeBinding,
	readScopeBindingFromDisk,
} from '../../../src/scope/scope-persistence';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const cleanups: Array<() => void> = [];

function fixture(): { directory: string; plan: Plan } {
	const created = createSafeTestDir('scope-fresh-declaration-4293-');
	cleanups.push(created.cleanup);
	fs.mkdirSync(path.join(created.dir, '.swarm', 'scopes'), { recursive: true });
	return {
		directory: created.dir,
		plan: {
			schema_version: '1.0.0',
			title: 'Scope fresh declaration 4293',
			swarm: 'default',
			phases: [
				{
					id: 1,
					name: 'Fix',
					status: 'pending',
					tasks: [
						{
							id: '1.1',
							phase: 1,
							status: 'pending',
							size: 'small',
							description: 'fresh declaration resolves live on a new DB',
							depends: [],
							files_touched: ['src/scope/scope-persistence.ts'],
						},
					],
				},
			],
		},
	};
}

afterEach(async () => {
	await flushScopeBindingMaintenance();
	closeAllProjectDbs();
	while (cleanups.length > 0) cleanups.pop()?.();
});

describe('fresh declaration on a new swarm.db (#4293 AC5)', () => {
	test('persists to SQLite and resolves live', async () => {
		const { directory, plan } = fixture();
		const binding = createScopeBinding({
			directory,
			plan,
			taskId: '1.1',
			files: ['src/scope/4293-fresh-declaration-probe.ts'],
			ownerSessionId: 'architect-session',
			ownerMessageId: 'declare-4293-ac5',
			source: 'declare_scope',
		});
		if (!binding) throw new Error('declaration binding fixture failed');

		expect(
			await persistAndRegisterScopeBinding(directory, binding),
		).toMatchObject({ ok: true });

		expect(
			readScopeBindingFromDisk({
				directory,
				taskId: '1.1',
				plan,
				ownerSessionId: binding.ownerSessionId,
				requireDeclaration: true,
			}),
		).toMatchObject({
			generationId: binding.generationId,
			lifecycleState: 'live',
		});
		expect(
			getProjectDb(directory)
				.query<{ status: string }, [string, string]>(
					'SELECT status FROM coordination_state WHERE namespace = ? AND entity_key = ?',
				)
				.get('scope-binding', binding.generationId),
		).toEqual({ status: 'live' });
	});
});
