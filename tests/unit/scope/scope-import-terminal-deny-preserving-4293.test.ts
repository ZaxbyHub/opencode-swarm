import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import {
	closeAllProjectDbs,
	getProjectDb,
} from '../../../src/db/project-db.js';
import {
	createScopeBinding,
	type ScopeBinding,
} from '../../../src/scope/scope-binding';
import {
	flushScopeBindingMaintenance,
	readScopeBindingFromDisk,
} from '../../../src/scope/scope-persistence';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const cleanups: Array<() => void> = [];

function fixture(): { directory: string; plan: Plan } {
	const created = createSafeTestDir('scope-terminal-deny-4293-');
	cleanups.push(created.cleanup);
	fs.mkdirSync(path.join(created.dir, '.swarm', 'scopes'), { recursive: true });
	return {
		directory: created.dir,
		plan: {
			schema_version: '1.0.0',
			title: 'Scope import with terminal deny 4293',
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
							description: 'terminal deny blocks shadow import',
							depends: [],
							files_touched: ['src/scope/scope-persistence.ts'],
						},
					],
				},
			],
		},
	};
}

function exactPath(directory: string, binding: ScopeBinding): string {
	const name = `binding-${binding.taskId}-${binding.bindingId}-${binding.generationId}.json`;
	return path.join(directory, '.swarm', 'scopes', name);
}

afterEach(async () => {
	await flushScopeBindingMaintenance();
	closeAllProjectDbs();
	while (cleanups.length > 0) cleanups.pop()?.();
});

describe('shadow import with a terminal deny entry (#4293 AC4)', () => {
	test('never imports the denied generation live', () => {
		const { directory, plan } = fixture();
		const binding = createScopeBinding({
			directory,
			plan,
			taskId: '1.1',
			files: ['src/scope/4293-terminal-deny-probe.ts'],
			ownerSessionId: 'architect-session',
			ownerMessageId: 'declare-4293-ac4',
			source: 'declare_scope',
		});
		if (!binding) throw new Error('declaration binding fixture failed');
		const shadowPath = exactPath(directory, binding);
		fs.writeFileSync(shadowPath, JSON.stringify(binding, null, 2));
		getProjectDb(directory).run(
			`INSERT INTO coordination_state
			 (namespace, entity_key, revision, generation, status, payload, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[
				'scope-binding-deny',
				'deny-ledger',
				1,
				1,
				'ok',
				JSON.stringify({
					version: 1,
					entries: {
						[binding.generationId]: {
							bindingId: binding.bindingId,
							kind: 'terminal',
							revision: 1,
							at: binding.updatedAt,
							rowExpiresAt: binding.expiresAt,
						},
					},
				}),
				'2026-01-01T00:00:00.000Z',
			],
		);

		const resolved = readScopeBindingFromDisk({
			directory,
			taskId: '1.1',
			plan,
			ownerSessionId: binding.ownerSessionId,
			requireDeclaration: true,
		});

		expect(resolved).toBeNull();
		expect(fs.existsSync(`${shadowPath}.imported`)).toBe(true);
		// The reader also filters denied rows, so check the import itself: a null
		// result alone would not show that no live row was written.
		expect(
			getProjectDb(directory)
				.query<{ count: number }, [string, string]>(
					'SELECT COUNT(*) AS count FROM coordination_state WHERE namespace = ? AND status = ?',
				)
				.get('scope-binding', 'live'),
		).toEqual({ count: 0 });
	});
});
