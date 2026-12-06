import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { PluginConfigSchema } from '../../../src/config/schema.js';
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

describe('config restore success (issue #3928 AC3)', () => {
	test('restores through the human CLI route and reports both paths and restart notice', async () => {
		const currentConfig = validConfigContent({ max_iterations: 4 });
		const restoredConfig = validConfigContent({ max_iterations: 8 });
		fixture.writeProjectConfig(currentConfig);
		const backupPath = fixture.writeBackup({
			createdAt: 100,
			content: restoredConfig,
		});

		const result = await runHumanConfigRestoreCli(fixture, [
			'config',
			'restore',
			path.basename(backupPath),
		]);

		expect(result.exitCode).toBe(0);
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(
			restoredConfig,
		);
		expect(
			PluginConfigSchema.safeParse(JSON.parse(restoredConfig)).success,
		).toBe(true);
		expect(result.stdout).toContain(fixture.projectConfigPath);
		expect(result.stdout).toContain('Restart');

		const safetyBackup = fixture
			.snapshotSwarm()
			.map(([relative]) => path.join(fixture.swarmDir, relative))
			.find((candidate) => {
				if (candidate === backupPath) return false;
				try {
					const artifact = JSON.parse(readFileSync(candidate, 'utf8'));
					return (
						artifact.configPath === fixture.projectConfigPath &&
						artifact.content === currentConfig
					);
				} catch {
					return false;
				}
			});
		expect(safetyBackup).toBeDefined();
		expect(path.basename(safetyBackup ?? '')).toMatch(
			/^config-backup-\d+\.json$/,
		);
		expect(result.stdout).toContain(safetyBackup ?? '');
		const safetyArtifact = JSON.parse(readFileSync(safetyBackup!, 'utf8'));
		expect(safetyArtifact.contentHash).toBe(
			createHash('sha256').update(currentConfig, 'utf8').digest('hex'),
		);
	});
});
