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
	persistAndRegisterScopeBinding,
	readScopeBindingFromDisk,
} from '../../../src/scope/scope-persistence';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const cleanups: Array<() => void> = [];

function fixture(): { directory: string; plan: Plan } {
	const created = createSafeTestDir('scope-retired-shadow-4293-');
	cleanups.push(created.cleanup);
	fs.mkdirSync(path.join(created.dir, '.swarm', 'scopes'), { recursive: true });
	return {
		directory: created.dir,
		plan: {
			schema_version: '1.0.0',
			title: 'Scope lost DB retired shadow 4293',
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
							description: 'retired generation stays dead after DB loss',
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

describe('retired shadow after swarm.db loss (#4293 AC2)', () => {
	test('does not resolve live when its deny ledger died with the DB', async () => {
		// Prior behavior: the terminal deny entry was lost with swarm.db, so the
		// leftover live shadow of a retired generation was re-imported as live.
		const { directory, plan } = fixture();
		const binding = createScopeBinding({
			directory,
			plan,
			taskId: '1.1',
			files: ['src/scope/4293-retired-shadow-probe.ts'],
			ownerSessionId: 'architect-session',
			ownerMessageId: 'declare-4293-ac2',
			source: 'declare_scope',
		});
		if (!binding) throw new Error('declaration binding fixture failed');
		const result = await persistAndRegisterScopeBinding(directory, binding);
		if (!result.ok) throw new Error(`persist failed: ${result.message}`);
		// Settle the maintenance job scheduled by the persist so it cannot touch
		// the database while the loss is modeled below.
		await flushScopeBindingMaintenance(directory);

		const shadowPath = exactPath(directory, binding);
		const liveShadow = fs.readFileSync(shadowPath);

		// Retire the generation: terminal deny entry plus row deletion. REPLACE,
		// because maintenance may already have written an empty deny ledger.
		const db = getProjectDb(directory);
		db.run(
			`INSERT OR REPLACE INTO coordination_state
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
		db.run(
			"DELETE FROM coordination_state WHERE namespace = 'scope-binding' AND entity_key = ?",
			[binding.generationId],
		);
		// Failed shadow unlink: the old live shadow is still on disk.
		fs.writeFileSync(shadowPath, liveShadow);

		// Lose the database, and the deny ledger with it.
		closeAllProjectDbs();
		const dbPath = path.join(directory, '.swarm', 'swarm.db');
		for (const suffix of ['', '-wal', '-shm']) {
			fs.rmSync(`${dbPath}${suffix}`, { force: true });
		}
		if (fs.existsSync(dbPath)) throw new Error('swarm.db was not deleted');

		const resolved = readScopeBindingFromDisk({
			directory,
			taskId: '1.1',
			plan,
			ownerSessionId: binding.ownerSessionId,
			requireDeclaration: true,
		});

		const observed =
			resolved === null
				? 'RETIRED_SHADOW_DEAD_4293_AC2'
				: `LIVE_RESURRECTED_4293_AC2:state=${resolved.lifecycleState}:gen=${resolved.generationId}`;
		expect(observed).toBe('RETIRED_SHADOW_DEAD_4293_AC2');
	});
});
