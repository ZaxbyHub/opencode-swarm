import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { restoreProjectConfigBackup } from '../../../src/services/config-doctor.js';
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

describe('config restore pre-restore safety backup (issue #3928 AC7)', () => {
	test('keeps an occupied same-timestamp backup and writes a distinct safety copy first', async () => {
		const currentConfig = validConfigContent({ max_iterations: 4 });
		const restoredConfig = validConfigContent({ max_iterations: 8 });
		fixture.writeProjectConfig(currentConfig);
		const sourceBackup = fixture.writeBackup({
			createdAt: 500,
			content: restoredConfig,
		});
		const occupiedTimestamp = 1700000000000;
		const occupiedBackup = fixture.writeBackup({
			createdAt: occupiedTimestamp,
			content: validConfigContent({ max_iterations: 2 }),
		});
		const occupiedContents = readFileSync(occupiedBackup, 'utf8');
		const originalDateNow = Date.now;
		Date.now = () => occupiedTimestamp;
		let result:
			| Awaited<ReturnType<typeof runHumanConfigRestoreCli>>
			| undefined;
		try {
			result = await runHumanConfigRestoreCli(fixture, [
				'config',
				'restore',
				path.basename(sourceBackup),
			]);
		} finally {
			Date.now = originalDateNow;
		}

		if (!result) throw new Error('CLI restore did not return a result');
		expect(result.exitCode).toBe(0);
		expect(readFileSync(occupiedBackup, 'utf8')).toBe(occupiedContents);
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(
			restoredConfig,
		);
		const safetyBackup = fixture
			.snapshotSwarm()
			.map(([relative]) => path.join(fixture.swarmDir, relative))
			.find((candidate) => {
				if (candidate === sourceBackup || candidate === occupiedBackup) {
					return false;
				}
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
	});

	test('does not treat a user-global config as the project safety backup', async () => {
		const globalConfig = validConfigContent({ max_iterations: 3 });
		fixture.writeGlobalConfig(globalConfig);
		const sourceBackup = fixture.writeBackup({
			createdAt: 600,
			content: validConfigContent({ max_iterations: 8 }),
		});
		const beforeSwarm = fixture.snapshotSwarm();

		const result = await runHumanConfigRestoreCli(fixture, [
			'config',
			'restore',
			path.basename(sourceBackup),
		]);

		expect(result.stdout + result.stderr).toMatch(/project|backup/i);
		expect(existsSync(fixture.projectConfigPath)).toBe(false);
		expect(readFileSync(fixture.globalConfigPath, 'utf8')).toBe(globalConfig);
		expect(fixture.snapshotSwarm()).toEqual(beforeSwarm);
	});
	test('refuses an absent project config before creating a safety backup', async () => {
		fixture.writeBackup({ createdAt: 601 });
		const before = fixture.snapshotSwarm();
		const result = await runHumanConfigRestoreCli(fixture, [
			'config',
			'restore',
			'config-backup-601.json',
		]);
		expect(result.stdout + result.stderr).toContain('current project config');
		expect(existsSync(fixture.projectConfigPath)).toBe(false);
		expect(fixture.snapshotSwarm()).toEqual(before);
	});

	test('keeps a project config changed during the atomic writer yield', async () => {
		const current = validConfigContent({ max_iterations: 4 });
		const edited = validConfigContent({ max_iterations: 7 });
		fixture.writeProjectConfig(current);
		fixture.writeBackup({ createdAt: 602 });
		const edit = new Promise<void>((resolve) => {
			setImmediate(() => {
				fixture.writeProjectConfig(edited);
				resolve();
			});
		});
		const result = await restoreProjectConfigBackup(
			fixture.directory,
			'config-backup-602.json',
		);
		await edit;
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error('Restore replaced a concurrent edit');
		expect(result.backupPath).toBeDefined();
		expect(
			JSON.parse(readFileSync(result.backupPath ?? '', 'utf8')).content,
		).toBe(current);
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(edited);
	});
});
