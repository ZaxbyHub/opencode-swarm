import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
	type ConfigRestoreFixture,
	createConfigRestoreFixture,
	runHumanConfigRestoreCli,
	validConfigContent,
} from '../../helpers/config-restore-fixture.js';

let fixture: ConfigRestoreFixture;

beforeEach(() => {
	fixture = createConfigRestoreFixture();
	fixture.writeProjectConfig(validConfigContent({ max_iterations: 4 }));
});

afterEach(() => {
	fixture.cleanup();
});

describe('config restore argument validation (issue #3928 AC5)', () => {
	test('accepts only one bare numeric backup basename and rejects without writes', async () => {
		const backupPath = fixture.writeBackup({ createdAt: 300 });
		const backupName = path.basename(backupPath);
		const beforeProject = readFileSync(fixture.projectConfigPath, 'utf8');
		const beforeSwarm = fixture.snapshotSwarm();
		const invalidArguments = [
			[],
			[backupName, 'extra'],
			['../' + backupName],
			['.swarm/' + backupName],
			[path.resolve(backupPath)],
			['config-backup-latest.json'],
		];

		for (const args of invalidArguments) {
			const result = await runHumanConfigRestoreCli(fixture, [
				'config',
				'restore',
				...args,
			]);
			expect(result.stdout + result.stderr).toContain('Usage');
			expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(
				beforeProject,
			);
			expect(fixture.snapshotSwarm()).toEqual(beforeSwarm);
		}
	});
});
