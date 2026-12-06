import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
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

describe('config restore schema rejection (issue #3928 AC6)', () => {
	test('rejects hash-valid JSON outside PluginConfigSchema before any write', async () => {
		const invalidContent = JSON.stringify({ max_iterations: 'not-a-number' });
		const backupPath = fixture.writeBackup({
			createdAt: 400,
			content: invalidContent,
		});
		const beforeProject = readFileSync(fixture.projectConfigPath, 'utf8');
		const beforeSwarm = fixture.snapshotSwarm();

		const result = await runHumanConfigRestoreCli(fixture, [
			'config',
			'restore',
			'config-backup-400.json',
		]);

		expect(result.stdout + result.stderr).toMatch(/JSON|schema/i);
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(beforeProject);
		expect(fixture.snapshotSwarm()).toEqual(beforeSwarm);
		expect(backupPath).toBeDefined();
	});
	test.each([
		[
			'oversized config',
			JSON.stringify({ max_iterations: 8 }) + ' '.repeat(102_400),
		],
		[
			'loader-refused key',
			JSON.stringify({ max_iterations: 8, prototype: {} }),
		],
	])('rejects %s before any write', async (_, content) => {
		fixture.writeBackup({ createdAt: 401, content });
		const current = readFileSync(fixture.projectConfigPath, 'utf8');
		const before = fixture.snapshotSwarm();
		const result = await runHumanConfigRestoreCli(fixture, [
			'config',
			'restore',
			'config-backup-401.json',
		]);
		expect(result.stdout + result.stderr).toMatch(
			/size|schema|project config/i,
		);
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(current);
		expect(fixture.snapshotSwarm()).toEqual(before);
	});
});
