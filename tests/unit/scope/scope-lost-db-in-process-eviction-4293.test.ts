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
	persistAndRegisterScopeBinding,
	readScopeBindingFromDisk,
	resolveScopeBindingFromDisk,
} from '../../../src/scope/scope-persistence';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const cleanups: Array<() => void> = [];

function fixture(): { directory: string; plan: Plan } {
	const created = createSafeTestDir('scope-in-process-eviction-4293-');
	cleanups.push(created.cleanup);
	fs.mkdirSync(path.join(created.dir, '.swarm', 'scopes'), { recursive: true });
	return {
		directory: created.dir,
		plan: {
			schema_version: '1.0.0',
			title: 'Scope in-process DB eviction 4293',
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
							description:
								'in-process DB loss gives surviving shadow no live authority',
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

describe('in-process DB eviction without closeAllProjectDbs (#4293)', () => {
	// Windows cannot unlink an open DB file; the #4249 handle-eviction path is
	// covered there by project-db-deleted-swarm-followup.test.ts via the seam.
	test.skipIf(process.platform === 'win32')(
		'evicts the stale handle and treats surviving shadows as untrusted',
		async () => {
			const { directory, plan } = fixture();
			const binding = createScopeBinding({
				directory,
				plan,
				taskId: '1.1',
				files: ['src/scope/4293-in-process-eviction-probe.ts'],
				ownerSessionId: 'architect-session',
				ownerMessageId: 'declare-4293-eviction',
				source: 'declare_scope',
			});
			if (!binding) throw new Error('declaration binding fixture failed');
			expect(
				await persistAndRegisterScopeBinding(directory, binding),
			).toMatchObject({ ok: true });
			await flushScopeBindingMaintenance(directory);
			const shadowPath = path.join(
				directory,
				'.swarm',
				'scopes',
				`binding-${binding.taskId}-${binding.bindingId}-${binding.generationId}.json`,
			);
			expect(fs.existsSync(shadowPath)).toBe(true);
			const input = {
				directory,
				taskId: '1.1',
				plan,
				ownerSessionId: binding.ownerSessionId,
				requireDeclaration: true,
			};
			expect(readScopeBindingFromDisk(input)).toMatchObject({
				generationId: binding.generationId,
			});

			// Lose swarm.db in-process while the cached handle is still open (#4249).
			const dbPath = path.join(directory, '.swarm', 'swarm.db');
			for (const suffix of ['', '-wal', '-shm']) {
				const filePath = `${dbPath}${suffix}`;
				if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
			}
			if (fs.existsSync(dbPath)) throw new Error('swarm.db was not deleted');

			expect(resolveScopeBindingFromDisk(input)).toEqual({
				status: 'not_declared',
			});
			expect(readScopeBindingFromDisk(input)).toBeNull();
			expect(fs.existsSync(shadowPath)).toBe(false);
			expect(fs.existsSync(`${shadowPath}.imported`)).toBe(true);
			expect(
				getProjectDb(directory)
					.query<{ count: number }, [string]>(
						'SELECT COUNT(*) AS count FROM coordination_state WHERE namespace = ?',
					)
					.get('scope-binding')?.count,
			).toBe(0);
		},
	);
});
