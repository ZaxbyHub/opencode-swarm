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
	const created = createSafeTestDir('scope-shadow-untrusted-4293-');
	cleanups.push(created.cleanup);
	fs.mkdirSync(path.join(created.dir, '.swarm', 'scopes'), { recursive: true });
	return {
		directory: created.dir,
		plan: {
			schema_version: '1.0.0',
			title: 'Scope lost DB shadow untrusted 4293',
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
							description: 'surviving shadow gives no live authority',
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

describe('surviving shadow on a fresh swarm.db (#4293 AC1)', () => {
	test('gives no live authority without rows or a deny ledger', () => {
		// Prior behavior: a fresh DB with no scope-binding rows and no deny ledger
		// imported every surviving binding-*.json shadow as a live row.
		const { directory, plan } = fixture();
		const binding = createScopeBinding({
			directory,
			plan,
			taskId: '1.1',
			files: ['src/scope/4293-shadow-untrusted-probe.ts'],
			ownerSessionId: 'architect-session',
			ownerMessageId: 'declare-4293-ac1',
			source: 'declare_scope',
		});
		if (!binding) throw new Error('declaration binding fixture failed');
		fs.writeFileSync(
			exactPath(directory, binding),
			JSON.stringify(binding, null, 2),
		);
		if (fs.existsSync(path.join(directory, '.swarm', 'swarm.db'))) {
			throw new Error('fixture must not have a database before the read');
		}

		const resolved = readScopeBindingFromDisk({
			directory,
			taskId: '1.1',
			plan,
			ownerSessionId: binding.ownerSessionId,
			requireDeclaration: true,
		});

		const liveRows = getProjectDb(directory)
			.query<{ count: number }, [string, string]>(
				'SELECT COUNT(*) AS count FROM coordination_state WHERE namespace = ? AND status = ?',
			)
			.get('scope-binding', 'live');
		if (!liveRows) throw new Error('live row count query returned no row');
		const liveRowCount = liveRows.count;

		const observed =
			resolved === null && liveRowCount === 0
				? 'NO_LIVE_AUTHORITY_4293_AC1'
				: `LIVE_RESURRECTED_4293_AC1:state=${resolved?.lifecycleState ?? 'null'}:rows=${liveRowCount}:gen=${resolved?.generationId ?? 'none'}`;
		expect(observed).toBe('NO_LIVE_AUTHORITY_4293_AC1');
	});
});
