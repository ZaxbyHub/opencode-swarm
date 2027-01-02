import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	readScopeFromDisk,
	resolveScopeWithFallbacks,
	writeScopeToDisk,
} from '../../../src/scope/scope-persistence';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const cleanups: Array<() => void> = [];

afterEach(() => {
	closeAllProjectDbs();
	while (cleanups.length > 0) cleanups.pop()?.();
});

describe('worktree lane scope projection (#4293 AC6)', () => {
	test('round-trips scope-*.json without any binding shadow', async () => {
		// Stand-in for a worktree lane root. It has no plan.json, so the fallback
		// chain can only be satisfied by the scope-*.json projection.
		const created = createSafeTestDir('scope-worktree-projection-4293-');
		cleanups.push(created.cleanup);
		const directory = created.dir;
		const files = ['src/a.ts', 'src/b.ts'];

		await writeScopeToDisk(directory, '1.1', files);

		expect(readScopeFromDisk(directory, '1.1')).toEqual(files);
		expect(
			resolveScopeWithFallbacks({
				directory,
				taskId: '1.1',
				inMemoryScope: null,
				pendingMapScope: null,
			}),
		).toEqual(files);
		const names = fs.readdirSync(path.join(directory, '.swarm', 'scopes'));
		expect(names).toContain('scope-1.1.json');
		expect(names.filter((name) => name.startsWith('binding-'))).toEqual([]);
	});
});
