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
});

afterEach(() => {
	fixture.cleanup();
});

describe('config restore global target rejection (issue #3928 AC4)', () => {
	test('rejects a user-global backup target without changing either config', async () => {
		const projectConfig = validConfigContent({ max_iterations: 4 });
		const globalConfig = validConfigContent({ max_iterations: 3 });
		const backupContent = validConfigContent({ max_iterations: 9 });
		fixture.writeProjectConfig(projectConfig);
		fixture.writeGlobalConfig(globalConfig);
		const backupPath = fixture.writeBackup({
			createdAt: 200,
			configPath: fixture.globalConfigPath,
			content: backupContent,
		});
		const beforeSwarm = fixture.snapshotSwarm();

		const result = await runHumanConfigRestoreCli(fixture, [
			'config',
			'restore',
			path.basename(backupPath),
		]);

		expect(result.stdout + result.stderr).toContain('project');
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(projectConfig);
		expect(readFileSync(fixture.globalConfigPath, 'utf8')).toBe(globalConfig);
		expect(fixture.snapshotSwarm()).toEqual(beforeSwarm);
	});
});
