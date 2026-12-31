import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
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
} from '../../../src/scope/scope-persistence';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const cleanups: Array<() => void> = [];

function fixture(): { directory: string; plan: Plan } {
	const created = createSafeTestDir('scope-untrusted-archive-4293-');
	cleanups.push(created.cleanup);
	fs.mkdirSync(path.join(created.dir, '.swarm', 'scopes'), { recursive: true });
	return {
		directory: created.dir,
		plan: {
			schema_version: '1.0.0',
			title: 'Fresh DB untrusted shadow archive 4293',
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
								'archive surviving shadows without importing authority',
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

describe('fresh DB with no deny ledger archives surviving authority files (#4293)', () => {
	test('archives binding and claim receipt shadows without importing live authority', () => {
		const { directory, plan } = fixture();
		const binding = createScopeBinding({
			directory,
			plan,
			taskId: '1.1',
			files: ['src/scope/4293-untrusted-archive-probe.ts'],
			ownerSessionId: 'architect-session',
			ownerMessageId: 'declare-4293-archive',
			source: 'declare_scope',
		});
		if (!binding) throw new Error('declaration binding fixture failed');
		const scopesDir = path.join(directory, '.swarm', 'scopes');
		const shadowPath = path.join(
			scopesDir,
			`binding-${binding.taskId}-${binding.bindingId}-${binding.generationId}.json`,
		);
		fs.writeFileSync(shadowPath, JSON.stringify(binding, null, 2));
		const digest = createHash('sha256')
			.update(`${binding.bindingId}\0${binding.generationId}\0declare-call`)
			.digest('hex')
			.slice(0, 40);
		const claimPath = path.join(scopesDir, `claim-${digest}.json`);
		fs.writeFileSync(
			claimPath,
			JSON.stringify({
				version: 1,
				predecessorGenerationId: randomUUID(),
				winnerGenerationId: binding.generationId,
				childSessionId: binding.ownerSessionId,
				dispatchCallId: 'declare-call',
				createdAt: binding.declaredAt,
			}),
		);

		const input = {
			directory,
			taskId: '1.1',
			plan,
			ownerSessionId: binding.ownerSessionId,
			requireDeclaration: true,
		};
		expect(readScopeBindingFromDisk(input)).toBeNull();
		expect(fs.existsSync(shadowPath)).toBe(false);
		expect(fs.existsSync(`${shadowPath}.imported`)).toBe(true);
		expect(fs.existsSync(claimPath)).toBe(false);
		expect(fs.existsSync(`${claimPath}.imported`)).toBe(true);
		expect(
			getProjectDb(directory)
				.query<{ count: number }, [string]>(
					'SELECT COUNT(*) AS count FROM coordination_state WHERE namespace = ?',
				)
				.get('scope-binding')?.count,
		).toBe(0);
		expect(
			getProjectDb(directory)
				.query<{ count: number }, [string]>(
					'SELECT COUNT(*) AS count FROM coordination_import WHERE source = ?',
				)
				.get('scope-binding-v2')?.count,
		).toBe(0);

		// Idempotent second read: no new archive suffix and still no live row.
		expect(readScopeBindingFromDisk(input)).toBeNull();
		expect(fs.existsSync(`${shadowPath}.imported.1`)).toBe(false);
		expect(fs.existsSync(`${claimPath}.imported.1`)).toBe(false);
	});
});
