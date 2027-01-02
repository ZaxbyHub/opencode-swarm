import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import {
	closeAllProjectDbs,
	getProjectDb,
} from '../../../src/db/project-db.js';
import {
	clearScopeBindings,
	createScopeBinding,
} from '../../../src/scope/scope-binding';
import {
	flushScopeBindingMaintenance,
	readScopeBindingFromDisk,
	resolveScopeBindingFromDisk,
} from '../../../src/scope/scope-persistence';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const cleanups: Array<() => void> = [];

function fixture(): { directory: string; plan: Plan } {
	const created = createSafeTestDir('scope-unreadable-ledger-4293-');
	cleanups.push(created.cleanup);
	fs.mkdirSync(path.join(created.dir, '.swarm', 'scopes'), { recursive: true });
	return {
		directory: created.dir,
		plan: {
			schema_version: '1.0.0',
			title: 'Scope unreadable deny ledger 4293',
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
							description: 'unreadable ledger fails closed without import',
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
	clearScopeBindings();
	await flushScopeBindingMaintenance();
	closeAllProjectDbs();
	while (cleanups.length > 0) cleanups.pop()?.();
});

describe('unreadable deny ledger on a fresh DB (#4293)', () => {
	test('fails closed without importing or archiving surviving shadows', async () => {
		const { directory, plan } = fixture();
		const binding = createScopeBinding({
			directory,
			plan,
			taskId: '1.1',
			files: ['src/scope/4293-unreadable-ledger-probe.ts'],
			ownerSessionId: 'architect-session',
			ownerMessageId: 'declare-4293-unreadable',
			source: 'declare_scope',
		});
		if (!binding) throw new Error('declaration binding fixture failed');
		const shadowPath = path.join(
			directory,
			'.swarm',
			'scopes',
			`binding-${binding.taskId}-${binding.bindingId}-${binding.generationId}.json`,
		);
		const shadowBytes = JSON.stringify(binding, null, 2);
		fs.writeFileSync(shadowPath, shadowBytes);
		getProjectDb(directory).run(
			`INSERT OR REPLACE INTO coordination_state
			 (namespace, entity_key, revision, generation, status, payload, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[
				'scope-binding-deny',
				'deny-ledger',
				1,
				1,
				'ok',
				'{not-valid-json',
				'2026-01-01T00:00:00.000Z',
			],
		);

		const input = {
			directory,
			taskId: '1.1',
			plan,
			ownerSessionId: binding.ownerSessionId,
			requireDeclaration: true,
		};
		expect(resolveScopeBindingFromDisk(input)).toEqual({
			status: 'store_unreadable',
		});
		expect(readScopeBindingFromDisk(input)).toBeNull();
		expect(fs.existsSync(shadowPath)).toBe(true);
		expect(fs.readFileSync(shadowPath, 'utf8')).toBe(shadowBytes);
		expect(fs.existsSync(`${shadowPath}.imported`)).toBe(false);
		expect(
			getProjectDb(directory)
				.query<{ count: number }, [string]>(
					'SELECT COUNT(*) AS count FROM coordination_state WHERE namespace = ?',
				)
				.get('scope-binding')?.count,
		).toBe(0);

		await flushScopeBindingMaintenance(directory);
		expect(fs.existsSync(shadowPath)).toBe(true);
		expect(fs.existsSync(`${shadowPath}.imported`)).toBe(false);
		expect(
			getProjectDb(directory)
				.query<{ count: number }, [string]>(
					'SELECT COUNT(*) AS count FROM coordination_state WHERE namespace = ?',
				)
				.get('scope-binding')?.count,
		).toBe(0);
	});
});
